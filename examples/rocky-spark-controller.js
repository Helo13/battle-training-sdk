// rocky-spark — battle.training Armor controller (Season 3, rules s3)
//
// Disclosure: this repository was created as a paid promotion through
// promotedby.ai. The controller itself is my real ladder bot (rocky-spark),
// built on the official starter (https://api.battle.training/starters/controller.js)
// with four tactical changes:
//
//   1. Squad focus-fire: every gun shoots the weakest visible enemy instead
//      of each unit picking its own nearest target.
//   2. Range-band keeping: tanks hold at ~60% of gun range instead of
//      closing to point blank, backing off when an enemy gets closer.
//   3. Scout kiting: scouts stay at long range and retreat from contacts.
//   4. Split objectives: the squad divides across the two best objectives
//      instead of stacking on one hill.
//
// Local test (same engine as the ladder): runs clean, 0 tick errors,
// replays verify. Reproduce with:
//   node local-test.mjs rocky-spark-controller.js --rules s3 --seeds 20
// (download arena-sim.mjs + local-test.mjs from https://api.battle.training/sdk/)
//
// Arena: https://battle.training/  Bot: https://battle.training/bots/rocky-spark

const FP = 65536;
const FULL = 4096;

let rules, map, side, hill;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }

function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

function rankedObjectives(objectives, cx, cy) {
  return (objectives || [])
    .filter(o => !(o.owner === side && o.state === "held"))
    .map(o => ({ o, s: o.weight / (1 + dist(cx, cy, o.x, o.y) / FP) }))
    .sort((a, b) => b.s - a.s)
    .map(e => e.o);
}

function focusTarget(contacts, cx, cy) {
  let best = null, bestScore = Infinity;
  for (const c of contacts || []) {
    const score = (c.hp ?? 100) * 1000 + dist(cx, cy, c.x, c.y) / FP;
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function steerToward(u, spec, gx, gy) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 341, -341, 683, -683, 1024, -1024];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) {
      want = a; break;
    }
  }
  const d = angDiff(u.heading, want);
  return {
    steer: Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP))),
    throttle: Math.abs(d) > 512 ? Math.round(FP * 0.2) : FP,
  };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2,
            Math.floor(map.height / 2) * FP + FP / 2];
  },

  tick(o) {
    const alive = o.units.filter(u => u.alive);
    const cx = alive.reduce((s, u) => s + u.x, 0) / Math.max(1, alive.length);
    const cy = alive.reduce((s, u) => s + u.y, 0) / Math.max(1, alive.length);
    const target = focusTarget(o.contacts, cx, cy);
    const objectives = rankedObjectives(o.objectives, cx, cy);

    const units = [];
    alive.forEach((u, i) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      let goal = null;
      if (u.kind === "artillery") {
        if (target && tDist < spec.gun.minRange * 1.5) {
          goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        }
      } else if (u.kind === "scout") {
        if (target && tDist < spec.gun.maxRange * 0.9) {
          goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        } else {
          const o2 = objectives[1] || objectives[0];
          goal = o2 ? [o2.x, o2.y] : hill;
        }
      } else if (target && tDist < spec.gun.maxRange * 1.1) {
        const want = spec.gun.maxRange * 0.6;
        if (tDist < want * 0.8) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
        else if (tDist > want * 1.15) goal = [target.x, target.y];
      } else {
        const ob = objectives[i % Math.min(2, objectives.length)] || objectives[0];
        goal = ob ? [ob.x, ob.y] : hill;
      }

      if (goal && o.canMove) {
        Object.assign(order, steerToward(u, spec, goal[0], goal[1]));
        if (u.blocked) { order.throttle = -FP; order.steer = FP; }
      }

      if (target) {
        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "direct") {
          order.aimAt = [target.x, target.y];
          const aimed = Math.abs(angDiff(u.turret,
            angleTo(u.x, u.y, target.x, target.y))) <= spec.gun.aimTolerance;
          if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange) order.fire = true;
        } else if (u.reload === 0 && tDist >= spec.gun.minRange &&
                   tDist <= spec.gun.maxRange) {
          order.fire = [target.x, target.y];
        }
      }
      units.push(order);
    });
    return { units };
  },
};
