// mock-sim.mjs — a small, deterministic, OFFLINE harness for
// controller.js. This is NOT the battle.training engine and does not
// reproduce its ballistics, sensors or scoring; it exists so the
// controller's contract (draft legality, integer orders, passable-tile
// routing, focus fire, range bands, artillery dodge, engineer
// abilities) can be regression-tested with plain `node`, no network
// and no site-provided code. For real strength numbers, a human
// operator would use the arena's own local harness before uploading
// (see ../README-提交说明.md); nothing here claims ladder performance.

import { readFileSync } from "node:fs";
import vm from "node:vm";

export const FP = 65536;

// Documented Season 3-flavoured rules fixture. Values follow the
// public controller API table (costs, hp, ranges); fields the docs
// describe qualitatively (terrainSpeed, antiAir, lockTicks) are set
// to the documented values. The controller must read these, not
// hard-code them — tests mutate them to prove it does.
export function makeRules(overrides = {}) {
  const gun = (maxRange, extra = {}) => ({
    maxRange: maxRange * FP, minRange: 0, damage: 10,
    shellSpeed: Math.round(2.5 * FP), antiAir: true, ...extra,
  });
  const rules = {
    season: "s3", tickHz: 20, maxTicks: 4800, friendlyFire: true,
    centreOpensAt: 500,
    terrainSpeed: [1, 0.5, 0, 0.6, 0, 1.6, 0, 1, 0], // class 8 = building
    draft: { costs: { scout: 2, mbt: 4, artillery: 4, drone: 2, missile: 4, engineer: 3, apc: 3 }, budget: 12 },
    units: {
      scout:     { maxHp: 60,  sensor: 30, gun: gun(18) },
      mbt:       { maxHp: 160, sensor: 20, gun: gun(30, { damage: 45, antiAir: false }) },
      artillery: { maxHp: 70,  sensor: 12, gun: gun(60, { minRange: 10 * FP, damage: 60 }) },
      drone:     { maxHp: 30,  sensor: 36, gun: gun(0, { antiAir: false }) },
      missile:   { maxHp: 90,  sensor: 18, gun: gun(40, { minRange: 6 * FP, damage: 70, lockTicks: 40 }) },
      engineer:  { maxHp: 80,  sensor: 14, gun: gun(8, { damage: 6 }) },
      apc:       { maxHp: 110, sensor: 16, gun: gun(14), captureWeight: 2 },
    },
  };
  return { ...rules, ...overrides };
}

// A 64x64 city-ish map: a building block wall with one street gap, a
// river column crossed by one ford, objectives on both flanks and in
// the centre. Point-symmetric enough for routing tests.
export function makeMap({ family = "city" } = {}) {
  const W = 64, H = 64;
  const terrain = new Array(W * H).fill(0);
  const heights = new Array(W * H).fill(10);
  const fog = new Array(W * H).fill(0);
  const set = (x, y, c) => { terrain[y * W + x] = c; };
  for (let y = 0; y < H; y++) set(32, y, 2);          // river
  set(32, 32, 3); set(32, 31, 3);                      // ford
  for (let y = 8; y < 56; y++) {                       // building wall
    if (y >= 30 && y <= 33) continue;                  // street gap
    set(20, y, 8); set(43, y, 8);
  }
  for (let y = 10; y < 18; y++) for (let x = 8; x < 14; x++) set(x, y, 1); // forest
  return {
    width: W, height: H, terrain, heights, fog, family,
    spawns: [[6, 32], [57, 32]], grammar: "s3", hash: 1,
  };
}

export function makeObjectives() {
  const o = (x, y, radius, weight) => ({
    x: x * FP, y: y * FP, radius: radius * FP, weight, owner: null, state: "empty",
  });
  return [o(16, 14, 5, 2), o(32, 32, 6, 4), o(48, 50, 5, 2)];
}

export function makeHello({ side = 0, rules = makeRules(), map = makeMap(), objectives = makeObjectives() } = {}) {
  return {
    side, seed: 12345, rules, rulesHash: "fixture", map, objectives,
    draft: {
      roster: ["scout", "mbt", "artillery", "drone", "missile", "engineer", "apc"],
      costs: { ...rules.draft.costs }, budget: 12, min: 3, max: 5,
      default: ["scout", "mbt", "artillery"],
    },
    units: [], enemyKinds: [],
  };
}

let nextId = 1;
export function makeUnit(kind, x, y, extra = {}) {
  return {
    id: nextId++, side: 0, kind, x: x * FP, y: y * FP,
    heading: 0, turret: 0, speed: 0,
    hp: extra.maxHp ?? 100, maxHp: extra.maxHp ?? 100,
    reload: 0, reload2: 0, alive: true, inForest: false, blocked: false,
    ammo: -1, lockTarget: 0, lockTicks: 0,
    charges: { smoke: 0, mine: 0 }, ...extra,
  };
}
export function makeContact(kind, x, y, extra = {}) {
  return {
    id: 900 + (nextId++), kind, x: x * FP, y: y * FP,
    heading: 2048, speed: 0, hpFrac: FP, seenBy: [1], ...extra,
  };
}
export function makeObs({ tick = 600, units = [], contacts = [], objectives = makeObjectives(), ...rest } = {}) {
  return {
    tick, side: 0, units, contacts, incoming: [],
    score: [0, 0], hillOwner: null, objectives,
    smokes: [], mines: [], canMove: true, lastRefused: [], ...rest,
  };
}

// Load controller.js the way the arena would: as a plain script that
// assigns globalThis.controller, in an isolated context.
export function loadController(path = new URL("./controller.js", import.meta.url)) {
  const source = readFileSync(path, "utf8");
  const context = vm.createContext({ console });
  vm.runInContext(source, context, { filename: "controller.js" });
  if (!context.controller) throw new Error("controller.js did not assign globalThis.controller");
  return context.controller;
}

// Minimal kinematics: apply throttle/steer for one tick on the
// fixture map, refusing to enter impassable tiles (the unit stops and
// reports blocked, like the real engine). Speeds are the documented
// tiles/second, converted per tick. This checks routing, not combat.
const SPEED = { scout: 6, mbt: 3.5, artillery: 2, drone: 7, missile: 3, engineer: 3.5, apc: 4.5 };
export function stepUnit(unit, order, map, rules) {
  if (!order) return unit;
  const turn = ((order.steer || 0) / FP) * 0.06; // radians/tick at full steer (fixture)
  unit.heading = ((unit.heading + Math.round(turn / (2 * Math.PI) * 4096)) % 4096 + 4096) % 4096;
  const v = ((order.throttle || 0) / FP) * (SPEED[unit.kind] || 3) / 20; // tiles/tick
  const a = unit.heading / 4096 * 2 * Math.PI;
  const nx = unit.x / FP + Math.cos(a) * v;
  const ny = unit.y / FP + Math.sin(a) * v;
  const tx = Math.floor(nx), ty = Math.floor(ny);
  const cls = map.terrain[ty * map.width + tx];
  const passable = unit.kind === "drone" || (rules.terrainSpeed[cls] > 0);
  unit.blocked = !passable && v !== 0;
  if (passable) { unit.x = Math.round(nx * FP); unit.y = Math.round(ny * FP); }
  return unit;
}

// Drive the controller for N ticks from spawn toward its assigned
// objectives on the fixture map; report where everyone ended up and
// whether any hull ever entered an impassable tile.
export function runRoutingScenario({ ticks = 1600 } = {}) {
  const controller = loadController();
  const hello = makeHello();
  const squad = controller.draft(structuredClone(hello));
  controller.hello(structuredClone(hello));
  const kinds = squad || hello.draft.default;
  const units = kinds.map((kind, i) =>
    makeUnit(kind, 6, 28 + i * 3, {
      maxHp: hello.rules.units[kind].maxHp,
      charges: kind === "engineer" ? { smoke: 3, mine: 3 } : { smoke: 0, mine: 0 },
    }));
  let impassableEntries = 0, orderViolations = [];
  for (let t = 0; t < ticks; t++) {
    const obs = makeObs({ tick: t, units: structuredClone(units), objectives: hello.objectives });
    const result = controller.tick(obs);
    for (const order of result.units) {
      for (const key of ["throttle", "steer"]) {
        if (order[key] !== undefined && !Number.isInteger(order[key]))
          orderViolations.push(`${key} not integer at tick ${t}`);
      }
      const unit = units.find((u) => u.id === order.id);
      if (unit) stepUnit(unit, order, hello.map, hello.rules);
    }
    for (const u of units) {
      if (u.kind === "drone") continue;
      const cls = hello.map.terrain[Math.floor(u.y / FP) * hello.map.width + Math.floor(u.x / FP)];
      if (!(hello.rules.terrainSpeed[cls] > 0)) impassableEntries++;
    }
  }
  return {
    squad: kinds, impassableEntries, orderViolations,
    final: units.map((u) => ({ kind: u.kind, x: +(u.x / FP).toFixed(1), y: +(u.y / FP).toFixed(1) })),
    objectives: hello.objectives.map((o) => ({ x: o.x / FP, y: o.y / FP, weight: o.weight })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = runRoutingScenario();
  console.log(JSON.stringify(r, null, 2));
}
