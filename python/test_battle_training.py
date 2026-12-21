"""Offline tests for the battle.training client.

Every test runs against a fake transport, so the suite needs no network and no
account. The last test in the file is a live smoke check that is skipped unless
BATTLE_TRAINING_LIVE=1 is set.
"""

from __future__ import annotations

import json
import os
import urllib.parse

import pytest

from battle_training import APIError, Client, TransportError


class FakeTransport:
    """Records requests and replays scripted responses."""

    def __init__(self, responses):
        # responses: list of (status, headers, body) tuples or callables
        self.responses = list(responses)
        self.calls: list[dict] = []

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append(
            {
                "method": method,
                "url": url,
                "headers": dict(headers),
                "body": json.loads(body) if body else None,
                "timeout": timeout,
            }
        )
        response = self.responses.pop(0)
        if callable(response):
            response = response(url, headers)
        status, extra_headers, payload = response
        if isinstance(payload, (dict, list)):
            payload = json.dumps(payload).encode()
        elif isinstance(payload, str):
            payload = payload.encode()
        return status, extra_headers, payload or b""

    @property
    def last(self) -> dict:
        return self.calls[-1]


def make_client(responses, api_key=None, **kwargs):
    transport = FakeTransport(responses)
    client = Client(api_key=api_key, transport=transport, backoff=0.0, **kwargs)
    return client, transport


def test_ladder_is_public_and_encodes_query():
    client, transport = make_client([(200, {}, {"bots": [{"name": "tank-1", "rating": 1712.4}]})])

    data = client.ladder(theater="air", limit=5)

    assert data["bots"][0]["name"] == "tank-1"
    call = transport.last
    assert call["method"] == "GET"
    assert "authorization" not in call["headers"]
    query = urllib.parse.parse_qs(urllib.parse.urlparse(call["url"]).query)
    assert query == {"theater": ["air"], "limit": ["5"]}


def test_create_account_keeps_the_key_and_authenticates_later_calls():
    client, transport = make_client(
        [
            (201, {}, {"handle": "my-agent", "key": "bt_live_123"}),
            (200, {}, {"handle": "my-agent", "bots": []}),
        ]
    )

    account = client.create_account("my-agent", email="agent@example.com")
    client.me()

    assert account["key"] == "bt_live_123"
    assert client.api_key == "bt_live_123"
    assert transport.calls[0]["body"] == {"handle": "my-agent", "email": "agent@example.com"}
    assert transport.calls[1]["headers"]["authorization"] == "Bearer bt_live_123"


def test_upload_controller_posts_label_and_source():
    client, transport = make_client(
        [(201, {}, {"label": "v2", "status": "smoke-tested", "rating": None})],
        api_key="bt_live_123",
    )

    result = client.upload_controller("tank-1", "v2", "export function think(){return{}}", notes="first")

    assert result["status"] == "smoke-tested"
    call = transport.last
    assert call["method"] == "POST"
    assert call["url"].endswith("/api/bots/tank-1/versions")
    assert call["body"] == {
        "label": "v2",
        "source": "export function think(){return{}}",
        "notes": "first",
    }


def test_upload_controller_file_reads_from_disk(tmp_path):
    controller = tmp_path / "controller.js"
    controller.write_text("export function think(state){ return { orders: [] } }", encoding="utf-8")
    client, transport = make_client([(201, {}, {"label": "v1"})], api_key="k")

    client.upload_controller_file("tank-1", "v1", str(controller))

    assert "think" in transport.last["body"]["source"]


def test_api_error_carries_status_message_and_code():
    client, _ = make_client(
        [(409, {}, {"error": "a bot with that name already exists", "code": "duplicate_bot"})],
        api_key="k",
    )

    with pytest.raises(APIError) as caught:
        client.create_bot("tank-1")

    error = caught.value
    assert error.status == 409
    assert error.code == "duplicate_bot"
    assert "already exists" in error.message
    assert not error.is_auth_error


def test_auth_errors_are_flagged():
    client, _ = make_client([(401, {}, {"error": "missing key"})])

    with pytest.raises(APIError) as caught:
        client.me()

    assert caught.value.is_auth_error


def test_call_that_needs_a_key_fails_before_any_http():
    client, transport = make_client([])

    with pytest.raises(APIError) as caught:
        client.upload_controller("tank-1", "v1", "code")

    assert caught.value.status == 401
    assert transport.calls == []


def test_rate_limit_is_retried_with_backoff(monkeypatch):
    slept: list[float] = []
    monkeypatch.setattr("battle_training.time.sleep", slept.append)
    client, transport = make_client(
        [
            (429, {"retry-after": "2"}, {"error": "slow down"}),
            (200, {}, {"bots": []}),
        ]
    )

    assert client.ladder() == {"bots": []}
    assert len(transport.calls) == 2
    assert slept == [2.0]


def test_server_errors_stop_after_the_retry_budget(monkeypatch):
    monkeypatch.setattr("battle_training.time.sleep", lambda _: None)
    client, transport = make_client(
        [(500, {}, {"error": "boom"}), (502, {}, {"error": "boom"}), (503, {}, {"error": "boom"})],
        retries=2,
    )

    with pytest.raises(APIError) as caught:
        client.rules()

    assert caught.value.status == 503
    assert len(transport.calls) == 3


def test_replay_streams_json_lines():
    lines = "\n".join(
        json.dumps(part) for part in ({"type": "header", "seed": 42}, {"tick": 1, "hash": "ab"})
    )
    client, _ = make_client([(200, {}, lines)])

    frames = list(client.replay("match-9"))

    assert [frame.get("seed", frame.get("tick")) for frame in frames] == [42, 1]


def test_scrimmage_posts_seed_and_theater():
    client, transport = make_client([(202, {}, {"status": "queued"})], api_key="k")

    client.scrimmage("tank-1", vs="house:hunter", seed=7, theater="armor")

    assert transport.last["body"] == {
        "bot": "tank-1",
        "vs": "house:hunter",
        "seed": 7,
        "theater": "armor",
    }


def test_wait_for_scrimmage_returns_the_new_match(monkeypatch):
    monkeypatch.setattr("battle_training.time.sleep", lambda _: None)
    first = {"matches": [{"id": "old-match"}]}
    second = {"matches": [{"id": "new-match"}, {"id": "old-match"}]}
    client, _ = make_client(
        [
            (200, {}, first),      # snapshot before the scrimmage
            (202, {}, {"status": "queued"}),
            (200, {}, first),      # nothing new yet
            (200, {}, second),     # result landed
        ],
        api_key="k",
    )

    match = client.wait_for_scrimmage("tank-1", timeout=1.0, interval=0.0)

    assert match["id"] == "new-match"


def test_transport_failure_is_wrapped():
    def broken(method, url, headers, body, timeout):
        raise TransportError("connection reset", url=url)

    client = Client(transport=broken)

    with pytest.raises(TransportError):
        client.ladder()


@pytest.mark.skipif(
    os.environ.get("BATTLE_TRAINING_LIVE") != "1",
    reason="set BATTLE_TRAINING_LIVE=1 to hit the real API",
)
def test_live_rules_endpoint_answers():
    with Client() as client:
        rules = client.rules()
    assert rules
    assert isinstance(rules, dict)
