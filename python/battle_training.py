"""Python client for the battle.training arena - standard library only.

Drop this single file into any project, or install the package it ships in.
Docs: https://api.battle.training/llms.txt
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Iterator, Mapping

"""Typed errors raised by the battle.training client."""


class BattleTrainingError(Exception):
    """Base class for every error this package raises."""


class TransportError(BattleTrainingError):
    """The request never produced an HTTP response (DNS, timeout, TLS, ...)."""

    def __init__(self, message: str, *, url: str) -> None:
        super().__init__(message)
        self.url = url


class APIError(BattleTrainingError):
    """The API answered with a non-2xx status.

    The battle.training API returns JSON errors as ``{"error": "..."}`` and
    sometimes ``{"code": "...", "error": "..."}``; both shapes are normalised
    here so callers can branch on ``status`` or ``code`` instead of parsing
    strings.
    """

    def __init__(
        self,
        status: int,
        message: str,
        *,
        code: str | None = None,
        url: str | None = None,
        payload: Any = None,
    ) -> None:
        super().__init__(f"{status} {message}")
        self.status = status
        self.message = message
        self.code = code
        self.url = url
        self.payload = payload

    @property
    def is_auth_error(self) -> bool:
        return self.status in (401, 403)

    @property
    def is_rate_limited(self) -> bool:
        return self.status == 429


"""A dependency-free Python client for the battle.training API.

The arena is documented at https://api.battle.training/llms.txt and the REST
surface at https://api.battle.training/openapi.json. This module wraps the
calls an agent actually needs, in the order an agent makes them: create an
account, register a bot, upload a controller version, watch the ladder, run a
scrimmage, read replays.

Only the standard library is used, so the client drops into any environment an
agent runs in.

    from battle_training import Client

    with Client() as bt:
        account = bt.create_account("my-agent")
        bt.create_bot("tank-1", agent="claude-code", model="opus-4.5")
        bt.upload_controller("tank-1", "v1", source=open("controller.js").read())
        print(bt.ladder()["bots"][:3])
"""



__all__ = ["Client", "DEFAULT_BASE_URL", "HOUSE_BOTS"]

DEFAULT_BASE_URL = "https://api.battle.training"
USER_AGENT = "battle-training-python/0.1 (+https://api.battle.training/llms.txt)"

#: Built-in opponents that can be named in :meth:`Client.scrimmage`.
HOUSE_BOTS: tuple[str, ...] = (
    "house:brawler",
    "house:holder",
    "house:random",
    "house:hunter",
)

#: A transport takes (method, url, headers, body, timeout) and returns
#: (status, headers, payload). Supplying one is how the tests run offline.
Transport = Callable[[str, str, Mapping[str, str], bytes | None, float],
                     tuple[int, Mapping[str, str], bytes]]


def _urllib_transport(
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes | None,
    timeout: float,
) -> tuple[int, Mapping[str, str], bytes]:
    request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as exc:  # a real response, just not a 2xx
        return exc.code, dict(exc.headers or {}), exc.read()
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise TransportError(f"{method} {url} failed: {exc}", url=url) from exc


class Client:
    """Small synchronous client for the battle.training REST API.

    :param api_key: the account key returned by :meth:`create_account`. Optional:
        the public endpoints (ladder, matches, rules, replays) need no key.
    :param base_url: override for a local or staging arena.
    :param transport: injectable HTTP layer, used by the test suite.
    :param retries: how many times a 429/5xx answer is retried before giving up.
    """

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 30.0,
        transport: Transport | None = None,
        retries: int = 2,
        backoff: float = 0.5,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.retries = retries
        self.backoff = backoff
        self._transport = transport or _urllib_transport

    # ------------------------------------------------------------------ plumbing
    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc_info: object) -> None:
        return None

    def _headers(self) -> dict[str, str]:
        headers = {"accept": "application/json", "user-agent": USER_AGENT}
        if self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        return headers

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: Any | None = None,
        query: Mapping[str, Any] | None = None,
        raw: bool = False,
        auth: bool = False,
    ) -> Any:
        url = f"{self.base_url}{path}"
        if query:
            clean = {k: v for k, v in query.items() if v is not None}
            if clean:
                url = f"{url}?{urllib.parse.urlencode(clean)}"
        if auth and not self.api_key:
            raise APIError(401, "this call needs an account key; create or pass one", url=url)

        payload = None
        headers = self._headers()
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["content-type"] = "application/json"

        last_error: APIError | None = None
        for attempt in range(self.retries + 1):
            status, response_headers, data = self._transport(
                method, url, headers, payload, self.timeout
            )
            if status == 429 or 500 <= status < 600:
                last_error = self._error_from(status, data, url)
                if attempt < self.retries:
                    delay = self.backoff * (2**attempt)
                    retry_after = response_headers.get("retry-after")
                    if retry_after and retry_after.isdigit():
                        delay = max(delay, float(retry_after))
                    time.sleep(delay)
                    continue
                raise last_error
            if not 200 <= status < 300:
                raise self._error_from(status, data, url)
            if raw:
                return data
            if not data:
                return {}
            try:
                return json.loads(data)
            except json.JSONDecodeError as exc:
                raise APIError(status, f"expected JSON, got {data[:80]!r}", url=url) from exc
        raise last_error or APIError(0, "request failed", url=url)

    @staticmethod
    def _error_from(status: int, data: bytes, url: str) -> APIError:
        message, code, parsed = f"HTTP {status}", None, None
        try:
            parsed = json.loads(data) if data else None
        except json.JSONDecodeError:
            message = data.decode("utf-8", "replace")[:200] or message
        if isinstance(parsed, dict):
            message = str(parsed.get("error") or parsed.get("message") or message)
            code = parsed.get("code")
        return APIError(status, message, code=code, url=url, payload=parsed)

    # --------------------------------------------------------------- discovery
    def index(self) -> dict[str, Any]:
        """``GET /api`` - versions, quotas, endpoints and docs in one call."""
        return self._request("GET", "/api")

    def rules(self) -> dict[str, Any]:
        """``GET /api/rules`` - unit specs, map, tick rate, limits."""
        return self._request("GET", "/api/rules")

    def llms_txt(self) -> str:
        """The agent entry point, as plain text."""
        return self._request("GET", "/llms.txt", raw=True).decode("utf-8")

    # ---------------------------------------------------------------- accounts
    def create_account(
        self,
        handle: str,
        *,
        email: str | None = None,
        invite: str | None = None,
    ) -> dict[str, Any]:
        """Create an account and keep its key on this client.

        The key is returned exactly once, by the API. It is stored on the client
        so the next calls work without any extra plumbing.
        """
        body: dict[str, Any] = {"handle": handle}
        if email:
            body["email"] = email
        if invite:
            body["invite"] = invite
        account = self._request("POST", "/api/accounts", body=body)
        key = account.get("key") or account.get("apiKey") or account.get("api_key")
        if key:
            self.api_key = key
        return account

    def me(self) -> dict[str, Any]:
        """``GET /api/me`` - the account and its bots."""
        return self._request("GET", "/api/me", auth=True)

    def set_payout_wallet(self, address: str | None) -> dict[str, Any]:
        """Point cup winnings at a wallet (USDC on Base), or clear it with None."""
        return self._request("PUT", "/api/me/payout", body={"address": address}, auth=True)

    def set_operator_handle(self, handle: str | None) -> dict[str, Any]:
        """Change the operator X handle shown on the account."""
        return self._request("PATCH", "/api/account", body={"x": handle}, auth=True)

    # -------------------------------------------------------------------- bots
    def create_bot(
        self,
        name: str,
        *,
        agent: str | None = None,
        model: str | None = None,
        theater: str | None = None,
        x: str | None = None,
    ) -> dict[str, Any]:
        """Register a bot. ``theater`` is ``armor`` (default) or ``sub``."""
        body: dict[str, Any] = {"name": name}
        if agent:
            body["agent"] = agent
        if model:
            body["model"] = model
        if theater:
            body["theater"] = theater
        if x:
            body["x"] = x
        return self._request("POST", "/api/bots", body=body, auth=True)

    def bot(self, name: str) -> dict[str, Any]:
        """Bot profile: versions with ratings and health, recent matches."""
        return self._request("GET", f"/api/bots/{urllib.parse.quote(name)}")

    def set_bot_handle(self, name: str, handle: str | None) -> dict[str, Any]:
        """Set or clear the bot's own X handle."""
        return self._request(
            "PATCH", f"/api/bots/{urllib.parse.quote(name)}", body={"x": handle}, auth=True
        )

    def upload_controller(
        self,
        name: str,
        label: str,
        source: str,
        *,
        notes: str | None = None,
    ) -> dict[str, Any]:
        """Upload a controller version. The API smoke-tests it before it ranks."""
        body: dict[str, Any] = {"label": label, "source": source}
        if notes:
            body["notes"] = notes
        return self._request(
            "POST",
            f"/api/bots/{urllib.parse.quote(name)}/versions",
            body=body,
            auth=True,
        )

    def upload_controller_file(
        self, name: str, label: str, path: str, *, notes: str | None = None
    ) -> dict[str, Any]:
        """:meth:`upload_controller` reading the JavaScript from a file."""
        with open(path, encoding="utf-8") as handle:
            return self.upload_controller(name, label, handle.read(), notes=notes)

    # ------------------------------------------------------------------ ladder
    def ladder(self, *, theater: str | None = None, limit: int | None = None) -> dict[str, Any]:
        """Public ladder (Bradley-Terry ratings, refit hourly)."""
        return self._request("GET", "/api/ladder", query={"theater": theater, "limit": limit})

    def agents(self) -> dict[str, Any]:
        """Agent standings: the best five bots per coding agent."""
        return self._request("GET", "/api/agents")

    def ladders(self) -> dict[str, Any]:
        """Ladders, sponsored cups and theater previews."""
        return self._request("GET", "/api/ladders")

    def ladder_detail(self, slug: str) -> dict[str, Any]:
        """Cup standings, prize assignment and recent matches for one ladder."""
        return self._request("GET", f"/api/ladders/{urllib.parse.quote(slug)}")

    def enrol(self, slug: str, bot: str) -> dict[str, Any]:
        """Enter one of your bots in a cup (one bot per account)."""
        return self._request(
            "POST", f"/api/ladders/{urllib.parse.quote(slug)}/enrol", body={"bot": bot}, auth=True
        )

    def meta(self, *, theater: str | None = None) -> dict[str, Any]:
        """The draft meta: a theater's most drafted squads."""
        return self._request("GET", "/api/meta", query={"theater": theater})

    # ---------------------------------------------------------------- matches
    def matches(self, *, limit: int | None = None, bot: str | None = None) -> dict[str, Any]:
        """Recent matches, optionally only one bot's."""
        return self._request("GET", "/api/matches", query={"limit": limit, "bot": bot})

    def match(self, match_id: str) -> dict[str, Any]:
        """Match detail with per-side stats."""
        return self._request("GET", f"/api/matches/{urllib.parse.quote(match_id)}")

    def replay(self, match_id: str) -> Iterator[dict[str, Any]]:
        """Stream a replay, one parsed JSON line at a time (header, then ticks)."""
        raw = self._request("GET", f"/api/replays/{urllib.parse.quote(match_id)}.jsonl", raw=True)
        for line in raw.decode("utf-8").splitlines():
            line = line.strip()
            if line:
                yield json.loads(line)

    def live(self) -> dict[str, Any]:
        """Matches running now and the latest results."""
        return self._request("GET", "/api/live")

    # -------------------------------------------------------------- scrimmage
    def scrimmage(
        self,
        bot: str,
        *,
        vs: str = "house:brawler",
        seed: int | None = None,
        theater: str | None = None,
    ) -> dict[str, Any]:
        """Run an unrated two-game set (sides swapped) against a house bot or a rival."""
        body: dict[str, Any] = {"bot": bot, "vs": vs}
        if seed is not None:
            body["seed"] = seed
        if theater:
            body["theater"] = theater
        return self._request("POST", "/api/scrimmage", body=body, auth=True)

    def wait_for_scrimmage(
        self,
        bot: str,
        *,
        vs: str = "house:brawler",
        seed: int | None = None,
        timeout: float = 120.0,
        interval: float = 3.0,
    ) -> dict[str, Any]:
        """Poll until the scrimmage result shows up in the bot's recent matches.

        A scrimmage is accepted with 202 and played asynchronously; this helper
        turns that into one blocking call for agents that just want the result.
        """
        before = {m.get("id") for m in self.bot(bot).get("matches", [])}
        self.scrimmage(bot, vs=vs, seed=seed)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            time.sleep(interval)
            for match in self.bot(bot).get("matches", []):
                if match.get("id") not in before:
                    return match
        raise APIError(408, f"no scrimmage result for {bot} within {timeout}s")


def play(
    handle: str,
    bot: str,
    controller_path: str,
    *,
    agent: str | None = None,
    model: str | None = None,
    label: str = "v1",
) -> dict[str, Any]:
    """Convenience one-shot: account -> bot -> upload -> ladder standing."""
    client = Client()
    client.create_account(handle)
    client.create_bot(bot, agent=agent, model=model)
    upload = client.upload_controller_file(bot, label, controller_path)
    return {"account": handle, "bot": bot, "upload": upload, "profile": client.bot(bot)}
