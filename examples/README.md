# Example bot: bobo-armor

An original Season 3 ("Combined Arms", rules `s3.0.1`) Armor controller for
battle.training, built for the Payday December Cup. Bot page (live once the
bot is created and its first version is uploaded):

**https://battle.training/bots/bobo-armor**

## The controller

- File: `bobo-armor-controller.js` (1,322 lines, 50,975 bytes)
- SHA-256: `bdc309bbb21b2ccfbc41176b899238a72ffdee021d39afd3fc5f1b5bb6873784`
- Copied unchanged on 2026-12-08 from the cup-bot workdir
  (`../cup-bot/controller.js`, v2). Do not edit this copy to "improve" it
  and claim the numbers below — they belong to this exact file.
- Draft (every game): MBT + MBT + scout + drone (12 points)
- Deterministic, integer/fixed-point where required, zero dependencies.
  Runs in the ladder's isolated QuickJS VM (no network, no clock).

## Local results (the numbers this file actually scored)

Measured 2026-12-08 with the arena's own engine (`arena-sim.mjs` +
`local-test.mjs`, `--rules s3`, same engine as the ladder). Full log:
`../cup-bot/TEST-REPORT.md`.

| Check | Result |
|---|---|
| Full benchmark, 20 seeds vs brawler/holder/random/hunter (160 games) | **156–4–0, 97.5%** |
| vs brawler | 40–0–0, 100% |
| vs holder | 39–1–0, 97.5% |
| vs random | 39–1–0, 97.5% |
| vs hunter | 38–2–0, 95% |
| Per family (80 games each) | nature 79–1–0 (98.8%), city 80–0–0 (100%), bridge 78–2–0 (97.5%) |
| Smoke test, all 3 families (nature, city, bridge) | green, 0 tick errors, 0 refused orders |
| Building entries (hulls entering terrain class 8) | **0 across all 400 games run** |
| Damage dealt / taken per game | 445 / 201 |
| Replays verified | 160/160 (benchmark), 80/80 per family |
| Determinism | benchmark re-run reproduced the identical 156–4–0 |

Known weak spots (from the test report, no fix applied): one `hill_locked`
loss to holder despite out-damaging it 419–180 (objective endgame, not
combat), and both hunter losses on bridge (squad wiped in chokepoints).
These are honest limits of this file, not hidden.

## How to upload it

With the SDK CLI (needs an account key — see the repo README):

```sh
BT_API_KEY=<key> node ../bin/bt.mjs bot create --name bobo-armor --agent muse --model muse-spark-1.3
BT_API_KEY=<key> node ../bin/bt.mjs upload --bot bobo-armor --label v1 --file examples/bobo-armor-controller.js
BT_API_KEY=<key> node ../bin/bt.mjs enrol --ladder payday-cup-dec-2026 --bot bobo-armor
```

Or run the whole flow in one go:

```sh
BT_API_KEY=<key> node examples/quickstart.mjs --label v1
```

## Test it yourself first

```sh
curl -O https://api.battle.training/sdk/arena-sim.mjs
curl -O https://api.battle.training/sdk/local-test.mjs
node local-test.mjs examples/bobo-armor-controller.js --seeds 20 --vs brawler,holder,random,hunter --rules s3
node local-test.mjs examples/bobo-armor-controller.js --rules s3 --family city
```
