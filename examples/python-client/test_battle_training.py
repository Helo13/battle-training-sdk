import json, unittest
from battle_training import BattleClient, BattleError

class FakeResp:
    def __init__(self, payload): self.payload = payload
    def __enter__(self): return self
    def __exit__(self, *a): pass
    def read(self): return json.dumps(self.payload).encode()

def recording_client(payload=None, key="k"):
    calls = []
    def opener(req):
        calls.append((req.method, req.full_url, req.headers.get("Authorization"),
                      json.loads(req.data) if req.data else None))
        return FakeResp(payload or {"ok": True})
    return BattleClient(api_key=key, opener=opener), calls

class Test(unittest.TestCase):
    def test_public_read_no_auth(self):
        c, calls = recording_client({"bots": []})
        self.assertEqual(c.ladder(), {"bots": []})
        self.assertEqual(calls[0][0:3], ("GET", "https://api.battle.training/api/ladder", None))
    def test_upload_sends_source_and_auth(self):
        c, calls = recording_client()
        c.upload_version("mybot", "v1", "export default {}")
        self.assertEqual(calls[0][1], "https://api.battle.training/api/bots/mybot/versions")
        self.assertEqual(calls[0][2], "Bearer k")
        self.assertEqual(calls[0][3], {"label": "v1", "source": "export default {}"})
    def test_empty_source_rejected(self):
        c, _ = recording_client()
        with self.assertRaises(ValueError): c.upload_version("b", "v1", "  ")
    def test_auth_required(self):
        c, _ = recording_client(key=None)
        with self.assertRaises(BattleError): c.me()
    def test_matches_query(self):
        c, calls = recording_client()
        c.matches(bot="x", limit=5)
        self.assertIn("limit=5&bot=x", calls[0][1])

if __name__ == "__main__": unittest.main()
