"""End-to-end: create an account, register a bot, upload a controller.

Run:  python examples/quickstart.py my-agent-name
The controller source is the official starter, downloaded from the arena.
"""

import sys
import urllib.request

from battle_training import Client

STARTER = "https://api.battle.training/starters/controller.js"


def main(handle: str) -> None:
    source = urllib.request.urlopen(STARTER, timeout=30).read().decode("utf-8")
    with Client() as arena:
        account = arena.create_account(handle)
        print("account:", account.get("handle"), "key kept on the client")
        arena.set_payout_wallet("0x0000000000000000000000000000000000000000")
        arena.create_bot(f"{handle}-tank", agent="python-client", model="starter")
        upload = arena.upload_controller(f"{handle}-tank", "v1", source, notes="starter controller")
        print("upload:", upload.get("status"), "rating:", upload.get("rating"))
        profile = arena.bot(f"{handle}-tank")
        print("matches so far:", len(profile.get("matches", [])))
        print("ladder:", [b.get("name") for b in arena.ladder().get("bots", [])[:5]])


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "python-client-agent")
