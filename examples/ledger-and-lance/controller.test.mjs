// Offline contract tests for controller.js. Run: node --test
// No network, no site-provided code; fixtures come from mock-sim.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import {
  FP, loadController, makeHello, makeMap, makeObs, makeUnit,
  makeContact, makeObjectives, runRoutingScenario,
} from "./mock-sim.mjs";

function started(helloOverrides = {}) {
  const controller = loadController();
  const hello = makeHello(helloOverrides);
  const squad = controller.draft(structuredClone(hello));
  controller.hello(structuredClone(hello));
  return { controller, hello, squad };
}

test("draft is legal on a city map and picks the objective squad", () => {
  const { squad, hello } = started();
  assert.deepEqual([...squad], ["mbt", "apc", "engineer", "scout"]);
  const cost = squad.reduce((s, k) => s + hello.draft.costs[k], 0);
  assert.ok(cost <= hello.draft.budget && squad.length >= 3 && squad.length <= 5);
});

test("draft picks the standoff squad on an open nature map", () => {
  const map = makeMap({ family: "nature" });
  map.terrain.fill(0);
  const objectives = makeObjectives().slice(0, 2);
  const { squad } = started({ map, objectives });
  assert.deepEqual([...squad], ["missile", "mbt", "drone", "scout"]);
});

test("draft refuses to invent units when the roster changes", () => {
  const controller = loadController();
  const hello = makeHello();
  hello.draft.roster = ["scout", "mbt", "artillery"];
  hello.draft.costs = { scout: 2, mbt: 4, artillery: 4 };
  const squad = controller.draft(structuredClone(hello));
  assert.equal(squad, undefined); // falls back to the arena default
});

test("orders are integers and cover every living unit", () => {
  const { controller } = started();
  const units = [
    makeUnit("mbt", 10, 32), makeUnit("apc", 9, 30),
    makeUnit("engineer", 8, 34, { charges: { smoke: 3, mine: 3 } }),
    makeUnit("scout", 12, 32),
  ];
  const result = controller.tick(makeObs({ units, contacts: [makeContact("mbt", 26, 32)] }));
  assert.equal(result.units.length, 4);
  for (const o of result.units) {
    assert.ok(Number.isInteger(o.throttle) && Math.abs(o.throttle) <= FP);
    assert.ok(Number.isInteger(o.steer) && Math.abs(o.steer) <= FP);
    if (o.aimAt) o.aimAt.forEach((v) => assert.ok(Number.isInteger(v)));
    if (Array.isArray(o.fire)) o.fire.forEach((v) => assert.ok(Number.isInteger(v)));
  }
});

test("focus fire: squad aims at the wounded APC, not the fresh MBT", () => {
  const { controller } = started();
  const units = [makeUnit("mbt", 10, 32), makeUnit("scout", 11, 30)];
  const woundedApc = makeContact("apc", 24, 30, { hpFrac: Math.round(FP * 0.2) });
  const freshMbt = makeContact("mbt", 25, 34, { hpFrac: FP });
  const result = controller.tick(makeObs({ units, contacts: [freshMbt, woundedApc] }));
  const mbtOrder = result.units.find((o) => o.id === units[0].id);
  assert.ok(mbtOrder.aimAt, "MBT should be aiming");
  const aimY = mbtOrder.aimAt[1] / FP;
  assert.ok(Math.abs(aimY - 30) < Math.abs(aimY - 34), `aimed at y=${aimY}, expected the APC lane`);
});

test("MBT does not waste its main gun on a drone; the scout takes AA duty", () => {
  const { controller } = started();
  const units = [makeUnit("mbt", 10, 32), makeUnit("scout", 11, 32)];
  const drone = makeContact("drone", 20, 32);
  const result = controller.tick(makeObs({ units, contacts: [drone] }));
  const mbt = result.units.find((o) => o.id === units[0].id);
  const scout = result.units.find((o) => o.id === units[1].id);
  assert.ok(!mbt.fire, "MBT main gun is not anti-air in Season 3");
  assert.ok(scout.aimAt || scout.fire, "scout should engage the drone");
});

test("friendly-fire lane: MBT holds fire with a friend in the lane", () => {
  const { controller } = started();
  const units = [makeUnit("mbt", 10, 32), makeUnit("apc", 17, 32)]; // APC dead ahead
  const enemy = makeContact("mbt", 24, 32);
  const result = controller.tick(makeObs({ units, contacts: [enemy] }));
  const mbt = result.units.find((o) => o.id === units[0].id);
  assert.ok(!mbt.fire, "must not shoot through a friendly hull");
});

test("halt to shoot: ready MBT in range stops instead of firing on the move", () => {
  const { controller } = started();
  const units = [makeUnit("mbt", 10, 32, { reload: 0 })];
  const enemy = makeContact("mbt", 24, 32);
  const result = controller.tick(makeObs({ units, contacts: [enemy] }));
  assert.equal(result.units[0].throttle, 0);
  assert.ok(result.units[0].fire, "and fires from the halt");
});

test("incoming artillery makes ground units move", () => {
  const { controller } = started();
  const units = [makeUnit("mbt", 16, 14)]; // parked on the flank objective
  const obs = makeObs({ units, contacts: [] });
  obs.incoming = [{ x: 16 * FP, y: 14 * FP, ticks: 20 }];
  const result = controller.tick(obs);
  assert.notEqual(result.units[0].throttle, 0);
});

test("missile sends target every tick and fires only when locked", () => {
  const map = makeMap({ family: "nature" }); map.terrain.fill(0);
  const { controller } = started({ map, objectives: makeObjectives().slice(0, 2) });
  const enemy = makeContact("mbt", 40, 32);
  const unlocked = makeUnit("missile", 10, 32, { lockTicks: 10, ammo: 6 });
  let result = controller.tick(makeObs({ tick: 600, units: [unlocked], contacts: [enemy] }));
  assert.equal(result.units[0].target, enemy.id);
  assert.ok(!result.units[0].fire, "no fire before the 40-tick lock");
  const locked = makeUnit("missile", 10, 32, { lockTicks: 40, ammo: 6 });
  result = controller.tick(makeObs({ tick: 601, units: [locked], contacts: [enemy] }));
  assert.equal(result.units[0].target, enemy.id);
  assert.equal(result.units[0].fire, true);
});

test("engineer smokes a contested capture", () => {
  const { controller } = started();
  const objectives = makeObjectives();
  objectives[0].state = "contested"; objectives[0].owner = 1;
  const engineer = makeUnit("engineer", 16, 14, { charges: { smoke: 3, mine: 3 } });
  const apc = makeUnit("apc", 16, 15);
  const enemy = makeContact("mbt", 22, 14);
  const result = controller.tick(makeObs({ units: [engineer, apc], contacts: [enemy], objectives }));
  const order = result.units.find((o) => o.id === engineer.id);
  assert.equal(order.ability, "smoke");
});

test("routing: hulls reach objectives without entering buildings or the river", () => {
  const r = runRoutingScenario({ ticks: 1600 });
  assert.deepEqual(r.orderViolations, []);
  assert.equal(r.impassableEntries, 0, JSON.stringify(r.final));
  // At least the APC/MBT should end near an objective, not at spawn.
  const nearObjective = r.final.filter((u) =>
    r.objectives.some((o) => Math.hypot(u.x - o.x, u.y - o.y) < 8));
  assert.ok(nearObjective.length >= 2, JSON.stringify(r.final));
});

test("tick before hello and empty observations do not throw", () => {
  const controller = loadController();
  assert.doesNotThrow(() => controller.tick(makeObs({ units: [makeUnit("mbt", 5, 5)] })));
  const { controller: c2 } = started();
  assert.doesNotThrow(() => c2.tick(makeObs({ units: [], contacts: [] })));
});

test("performance: 200 ticks stay well inside the arena budget shape", () => {
  const { controller } = started();
  const units = [
    makeUnit("mbt", 10, 32), makeUnit("apc", 9, 30),
    makeUnit("engineer", 8, 34, { charges: { smoke: 3, mine: 3 } }),
    makeUnit("scout", 12, 32),
  ];
  const contacts = [makeContact("mbt", 26, 32), makeContact("scout", 24, 28)];
  const start = performance.now();
  for (let t = 600; t < 800; t++)
    controller.tick(makeObs({ tick: t, units: structuredClone(units), contacts }));
  const perTick = (performance.now() - start) / 200;
  // Arena budget is ~10 ms in QuickJS (~0.5 ms in Node). Assert with
  // generous headroom so CI noise does not flake the suite.
  assert.ok(perTick < 2, `per-tick ${perTick.toFixed(3)} ms`);
});
