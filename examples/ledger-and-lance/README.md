# ledger-and-lance — example Armor controller with offline contract tests

An original, dependency-free battle.training Armor controller
(`draft` / `hello` / `tick`, assigns `globalThis.controller`), written
from the public controller API documentation. It is offered as a
second example next to `examples/bobo-armor-controller.js`, with a
different emphasis: a combined-arms draft and a fully offline test
harness, so the contract can be checked with plain Node and no arena
account.

> Disclosure: this contribution was prepared as part of a paid
> promotion campaign for battle.training on promotedby.ai. The code
> is original; no starter-controller code was copied. The controller
> has **not** been uploaded to the arena, has not played a ranked
> set, and has not been run against the arena's own local engine —
> no ladder results are claimed.

## Files

- `controller.js` — the controller (~750 lines including comments).
- `mock-sim.mjs` — a small deterministic offline harness (fixtures +
  kinematics) for contract testing. It is explicitly **not** the
  arena engine and claims no fidelity to its ballistics, sensors or
  scoring.
- `controller.test.mjs` — 14 `node --test` cases, no network.

## Design

- **Map-aware draft:** MBT+APC+engineer+scout on city/bridge/
  three-objective maps; missile+MBT+drone+scout on open nature maps.
  Costs and roster are read from `h.draft`; the pick is
  self-validated and falls back to the default squad if illegal.
- **Routing:** Dijkstra flow fields per objective computed in
  `hello()` over `h.rules.terrainSpeed[class] > 0` (Season 3
  buildings are never entered), road-preferring edge costs,
  4-connected, with line-of-drive checks so one-tile walls are not
  "seen through".
- **Fire control:** one shared focus target scored by capture/weapon
  value, wounds, distance, sighting staleness and objective
  occupancy; target leading from contact-memory velocity; range-band
  kiting, strafe while reloading, halt to fire (Season 3 move
  dispersion); friendly-fire lane check before direct fire; scouts
  and APCs take anti-air duty, the MBT main gun never targets drones.
- **Combined arms:** missile target sent every tick, fires only after
  the documented lock; artillery spends rounds only on clustered /
  slow / on-point targets with flight-time lead and a friendly-splash
  guard; engineer smoke on contested captures and losing fights,
  mines on fords/bridges/objective edges; APC parks at double
  capture weight; finite-ammo units return to spawn to resupply;
  incoming-artillery dodge overrides movement.
- **Runtime rules:** values are read from `h.rules` / `h.draft` at
  runtime with documented fallbacks, so a rules patch should not
  silently break the example.

## Tests

```
node --test        # 14/14 pass (offline, Node 18+)
node mock-sim.mjs  # routing scenario: 0 impassable-tile entries, 0 order violations
```

Covered: draft legality per map family, roster-change fallback,
integer orders, focus fire on a wounded APC, MBT-vs-drone discipline,
friendly-fire lane hold, halt-to-shoot, artillery dodge, missile lock
discipline, engineer smoke, building/river routing,
empty-observation safety, tick cost.

## Honest limits

- Not yet run against the arena's own harness
  (`arena-sim.mjs` / `local-test.mjs --rules s3`) and not uploaded;
  that is the operator's next step before any ladder claim.
- The mock harness verifies the controller contract, not combat
  strength. Treat win-rate as unknown until measured with the
  official engine.
