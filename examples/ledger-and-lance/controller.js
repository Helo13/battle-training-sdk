// ledger-and-lance — an original battle.training Armor controller.
//
// Written from the public controller API documentation only
// (https://api.battle.training/docs/controller-api.md, read 2026-12-23).
// No starter code was copied. Uploadable as a single file: it assigns
// globalThis.controller = { draft, hello, tick } and uses no network,
// no clock, no filesystem and no Math.random, so its decisions are a
// pure function of the observations it receives.
//
// Design in one paragraph: draft against the map (combined-arms
// objective squad on city/bridge/three-objective maps, missile+drone
// standoff squad on open nature maps), precompute Dijkstra flow fields
// from every objective in hello() over tiles the rules say are passable
// (terrainSpeed[class] > 0 — this is what keeps hulls out of Season 3
// buildings, terrain class 8), remember contacts with a velocity
// estimate after they leave sensor range, focus the whole squad's fire
// on one scored target, hold a range band and halt to shoot (moving
// guns spread in Season 3), keep firing lanes clear of friendly hulls
// (Season 3 friendly fire), dodge announced artillery, and spend the
// engineer's smoke/mines and the APC's double capture weight where
// they change who owns a point.
//
// Every number that the arena owns is read from h.rules / h.draft at
// runtime with a documented fallback, never assumed silently.

"use strict";

var FP = 65536;          // Q16.16 fixed-point tiles
var FULL = 4096;         // angle units per full turn, 0 = east, clockwise
var MEMORY_TICKS = 400;  // 20 s at 20 Hz: how long a lost contact is trusted

// ---------------------------------------------------------------- math
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { var dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) {
  var a = Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) % FULL;
  return a < 0 ? a + FULL : a;
}
function angDiff(from, to) { // signed shortest turn, -2048..2047
  var d = (to - from) % FULL;
  if (d > FULL / 2) d -= FULL;
  if (d < -FULL / 2) d += FULL;
  return d;
}
function int(v) { return Math.round(v); }

// ------------------------------------------------------------- state
var S = null;
function freshState() {
  return {
    side: 0, rules: null, map: null, objectives: [], spawn: null,
    fields: [],          // one Dijkstra distance field per objective
    spawnField: null,
    memory: {},          // enemy id -> {id,kind,x,y,vx,vy,hpFrac,lastSeen}
    unitState: {},       // own id -> {recoverUntil, orbit, smokeAt, mineAt}
    focusId: 0, lastSay: -1000, tick: 0,
  };
}

// ------------------------------------------------- rules accessors
// The docs promise these shapes; each accessor still degrades to the
// documented Season 2/3 table value if a field is absent, so a rules
// patch renames a number instead of crashing the controller.
function unitRules(kind) {
  var u = S && S.rules && S.rules.units && S.rules.units[kind];
  return u || {};
}
function gunOf(kind) { return unitRules(kind).gun || {}; }
function gunRangeTiles(kind, fallback) {
  var g = gunOf(kind);
  if (typeof g.maxRange === "number" && g.maxRange > 0) return g.maxRange / FP;
  return fallback;
}
function gunMinRangeTiles(kind, fallback) {
  var g = gunOf(kind);
  if (typeof g.minRange === "number" && g.minRange > 0) return g.minRange / FP;
  return fallback;
}
function sensorTiles(kind, fallback) {
  var u = unitRules(kind);
  if (typeof u.sensor === "number" && u.sensor > 0) return u.sensor > 256 ? u.sensor / FP : u.sensor;
  if (typeof u.sensorRange === "number" && u.sensorRange > 0)
    return u.sensorRange > 256 ? u.sensorRange / FP : u.sensorRange;
  return fallback;
}
function centreOpensAt() {
  var r = (S && S.rules) || {};
  if (typeof r.centreOpensAt === "number") return r.centreOpensAt;
  if (r.hill && typeof r.hill.centreOpensAt === "number") return r.hill.centreOpensAt;
  if (r.objectives && typeof r.objectives.centreOpensAt === "number") return r.objectives.centreOpensAt;
  // Documented Season 3 value; Season 2 has no deployment window.
  return r.season === "s3" ? 500 : 0;
}
function isSeason3() { return !!(S && S.rules && S.rules.season === "s3"); }

// ------------------------------------------------------------- draft
// Two legal 12-point squads, picked by map shape. Costs are read from
// the draft block and the pick is validated before it is returned; an
// illegal pick falls back to undefined (the arena's default squad)
// rather than being refused.
var SQUAD_OBJECTIVE = ["mbt", "apc", "engineer", "scout"];   // 4+3+3+2
var SQUAD_STANDOFF = ["missile", "mbt", "drone", "scout"];    // 4+4+2+2

function draftCost(h, squad) {
  var costs = (h.draft && h.draft.costs) ||
    (h.rules && h.rules.draft && h.rules.draft.costs) || {};
  var total = 0;
  for (var i = 0; i < squad.length; i++) {
    if (typeof costs[squad[i]] !== "number") return Infinity;
    total += costs[squad[i]];
  }
  return total;
}
function legalDraft(h, squad) {
  if (!h.draft) return false;
  var roster = h.draft.roster || [];
  if (squad.length < (h.draft.min || 3) || squad.length > (h.draft.max || 5)) return false;
  for (var i = 0; i < squad.length; i++) if (roster.indexOf(squad[i]) < 0) return false;
  return draftCost(h, squad) <= (h.draft.budget || 12);
}
function chooseDraft(h) {
  var terrain = (h.map && h.map.terrain) || [];
  var forest = 0, blocked = 0, i, c;
  for (i = 0; i < terrain.length; i++) {
    c = terrain[i];
    if (c === 1) forest++;
    if (c === 2 || c === 4 || c === 6 || c === 8) blocked++;
  }
  var n = Math.max(1, terrain.length);
  var family = h.map && h.map.family;
  var objectives = (h.objectives || []).length;
  // City streets and the giant bridge punish a standoff squad: sight
  // lines are short, the centre is heavy, and an APC holding a plaza
  // at double weight plus engineer smoke/mines on the approaches is
  // worth more than a missile that cannot see 40 tiles. Three
  // objectives likewise reward the capture squad. Open nature maps
  // with few objectives are where drone-spotted missiles earn their
  // four points. Dense forest shortens every sight line, so it also
  // goes to the objective squad.
  var wantObjective =
    family === "city" || family === "bridge" ||
    objectives >= 3 || forest / n > 0.16 || blocked / n > 0.22;
  var first = wantObjective ? SQUAD_OBJECTIVE : SQUAD_STANDOFF;
  var second = wantObjective ? SQUAD_STANDOFF : SQUAD_OBJECTIVE;
  if (legalDraft(h, first)) return first.slice();
  if (legalDraft(h, second)) return second.slice();
  return undefined; // default squad beats a refused draft
}

// -------------------------------------------------------- flow fields
// Dijkstra from a target tile over passable ground. Edge cost is the
// reciprocal of the terrain speed multiplier, so roads are preferred
// and forest is crossed only when it pays. 4-connected only: Season 3
// forbids slipping diagonally between two buildings that touch at a
// corner, and 4-connectivity respects that for free.
function passableAt(x, y) {
  var m = S.map;
  if (x < 0 || y < 0 || x >= m.width || y >= m.height) return false;
  return terrainGrids().pass[y * m.width + x] === 1;
}
function tileCost(x, y) {
  var cls = S.map.terrain[y * S.map.width + x];
  var speeds = S.rules && S.rules.terrainSpeed;
  var s = speeds && typeof speeds[cls] === "number" ? speeds[cls] : 1;
  return s > 0 ? 1 / s : Infinity;
}
function terrainGrids() {
  if (S._grids) return S._grids;
  var m = S.map, n = m.width * m.height;
  var pass = new Uint8Array(n), cost = new Float32Array(n);
  var speeds = S.rules && S.rules.terrainSpeed;
  for (var i = 0; i < n; i++) {
    var cls = m.terrain[i];
    var s = speeds && typeof speeds[cls] === "number" ? speeds[cls]
      : (cls === 2 || cls === 4 || cls === 6 || cls === 8 ? 0 : 1);
    pass[i] = s > 0 ? 1 : 0;
    cost[i] = s > 0 ? 1 / s : Infinity;
  }
  S._grids = { pass: pass, cost: cost };
  return S._grids;
}
function flowField(tx, ty) {
  var m = S.map, W = m.width, H = m.height;
  var grids = terrainGrids(), pass = grids.pass, cost = grids.cost;
  var field = new Float64Array(W * H);
  for (var i = 0; i < field.length; i++) field[i] = Infinity;
  var start = nearestPassable(tx, ty);
  if (!start) return field;
  var heapD = new Float64Array(W * H), heapI = new Int32Array(W * H), heapN = 0;
  function push(d, idx) {
    var c = heapN++;
    heapD[c] = d; heapI[c] = idx;
    while (c > 0) {
      var p = (c - 1) >> 1;
      if (heapD[p] <= heapD[c]) break;
      var td = heapD[p]; heapD[p] = heapD[c]; heapD[c] = td;
      var ti = heapI[p]; heapI[p] = heapI[c]; heapI[c] = ti;
      c = p;
    }
  }
  var startIdx = start[1] * W + start[0];
  field[startIdx] = 0; push(0, startIdx);
  while (heapN > 0) {
    var d = heapD[0], idx = heapI[0];
    heapN--;
    if (heapN > 0) {
      heapD[0] = heapD[heapN]; heapI[0] = heapI[heapN];
      var c = 0;
      for (;;) {
        var l = c * 2 + 1, r = l + 1, s = c;
        if (l < heapN && heapD[l] < heapD[s]) s = l;
        if (r < heapN && heapD[r] < heapD[s]) s = r;
        if (s === c) break;
        var td2 = heapD[s]; heapD[s] = heapD[c]; heapD[c] = td2;
        var ti2 = heapI[s]; heapI[s] = heapI[c]; heapI[c] = ti2;
        c = s;
      }
    }
    if (d > field[idx]) continue;
    var cx = idx % W, cy = (idx / W) | 0;
    if (cx + 1 < W && pass[idx + 1]) { var nd = d + cost[idx + 1]; if (nd < field[idx + 1]) { field[idx + 1] = nd; push(nd, idx + 1); } }
    if (cx > 0 && pass[idx - 1]) { var nd2 = d + cost[idx - 1]; if (nd2 < field[idx - 1]) { field[idx - 1] = nd2; push(nd2, idx - 1); } }
    if (cy + 1 < H && pass[idx + W]) { var nd3 = d + cost[idx + W]; if (nd3 < field[idx + W]) { field[idx + W] = nd3; push(nd3, idx + W); } }
    if (cy > 0 && pass[idx - W]) { var nd4 = d + cost[idx - W]; if (nd4 < field[idx - W]) { field[idx - W] = nd4; push(nd4, idx - W); } }
  }
  return field;
}
function nearestPassable(tx, ty) {
  tx = clamp(Math.round(tx), 0, S.map.width - 1);
  ty = clamp(Math.round(ty), 0, S.map.height - 1);
  if (passableAt(tx, ty)) return [tx, ty];
  for (var r = 1; r <= 6; r++) {
    for (var dy = -r; dy <= r; dy++) {
      for (var dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (passableAt(tx + dx, ty + dy)) return [tx + dx, ty + dy];
      }
    }
  }
  return null;
}
// Waypoint (in tiles) that descends a flow field from (x, y): look a
// few tiles ahead along the gradient so the hull steers smoothly
// instead of jittering tile to tile.
function fieldWaypoint(field, x, y, goalX, goalY) {
  var m = S.map, W = m.width;
  if (dist(x, y, goalX, goalY) < 2.5) return [goalX, goalY];
  var cx = clamp(Math.floor(x), 0, W - 1), cy = clamp(Math.floor(y), 0, m.height - 1);
  var here = field[cy * W + cx];
  if (!isFinite(here)) return [goalX, goalY];
  var candidates = [];
  for (var dy = -3; dy <= 3; dy++) {
    for (var dx = -3; dx <= 3; dx++) {
      var nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= m.height) continue;
      if (!passableAt(nx, ny)) continue;
      var d = field[ny * W + nx];
      if (!isFinite(d)) continue;
      var score = d + 0.02 * dist(nx, ny, goalX, goalY);
      if (score < here) candidates.push([score, nx + 0.5, ny + 0.5]);
    }
  }
  candidates.sort(function (a, b) { return a[0] - b[0]; });
  for (var i = 0; i < candidates.length; i++) {
    var wx = candidates[i][1], wy = candidates[i][2];
    // The straight drive to the waypoint must stay on passable
    // ground — a one-tile building wall must not be "seen through"
    // just because the tile behind it is open.
    var clear = true, steps = Math.ceil(dist(x, y, wx, wy) * 2);
    for (var sStep = 1; sStep < steps; sStep++) {
      var px = x + (wx - x) * sStep / steps;
      var py = y + (wy - y) * sStep / steps;
      if (!passableAt(Math.floor(px), Math.floor(py))) { clear = false; break; }
    }
    if (clear) return [wx, wy];
  }
  return [goalX, goalY];
}
function fieldDistance(field, x, y) {
  var m = S.map;
  var cx = clamp(Math.floor(x), 0, m.width - 1), cy = clamp(Math.floor(y), 0, m.height - 1);
  return field[cy * m.width + cx];
}

// ------------------------------------------------------------- hello
function hello(h) {
  S = freshState();
  S.side = h.side || 0;
  S.rules = h.rules || {};
  S.map = h.map || { width: 128, height: 128, terrain: [], heights: [], spawns: [[8, 64], [120, 64]] };
  S.objectives = h.objectives || [];
  var spawns = S.map.spawns || [[8, 64], [120, 64]];
  S.spawn = spawns[S.side] || spawns[0];
  S.fields = S.objectives.map(function (o) { return flowField(o.x / FP, o.y / FP); });
  S.spawnField = flowField(S.spawn[0], S.spawn[1]);
}

// ---------------------------------------------------- contact memory
function updateMemory(o) {
  var seen = {};
  (o.contacts || []).forEach(function (c) {
    seen[c.id] = true;
    var prev = S.memory[c.id];
    var vx = 0, vy = 0;
    if (prev && o.tick > prev.lastSeen && o.tick - prev.lastSeen <= 20) {
      var dt = o.tick - prev.lastSeen;
      vx = (c.x - prev.x) / FP / dt;   // tiles per tick
      vy = (c.y - prev.y) / FP / dt;
      // Smooth: one noisy fix should not swing the lead.
      vx = prev.vx * 0.5 + vx * 0.5;
      vy = prev.vy * 0.5 + vy * 0.5;
    }
    S.memory[c.id] = {
      id: c.id, kind: c.kind, x: c.x, y: c.y, vx: vx, vy: vy,
      hpFrac: typeof c.hpFrac === "number" ? c.hpFrac / FP : 1,
      lastSeen: o.tick, seenBy: c.seenBy || [],
    };
  });
  Object.keys(S.memory).forEach(function (id) {
    if (!seen[id] && o.tick - S.memory[id].lastSeen > MEMORY_TICKS) delete S.memory[id];
  });
}
function rememberedEnemies(o) {
  // Predicted positions for contacts no longer in sight.
  return Object.keys(S.memory).map(function (id) {
    var m = S.memory[id], age = o.tick - m.lastSeen;
    return {
      id: m.id, kind: m.kind, hpFrac: m.hpFrac, age: age, seenBy: m.seenBy,
      x: m.x / FP + m.vx * age, y: m.y / FP + m.vy * age, vx: m.vx, vy: m.vy,
      visible: age === 0,
    };
  });
}

// ---------------------------------------------------- target scoring
// One shared focus target keeps four guns from politely distributing
// scratches. Value reflects what a kill removes from the enemy's
// score sheet, not just its hit points: an APC doubles capture, a
// missile/artillery deletes the long arm, an engineer deletes smoke
// and mines, a drone deletes the enemy's eyes.
var KIND_VALUE = { apc: 100, missile: 92, artillery: 90, engineer: 74, mbt: 80, scout: 58, drone: 46 };
function targetScore(enemy, fromX, fromY, objectives) {
  var score = KIND_VALUE[enemy.kind] || 50;
  score += (1 - enemy.hpFrac) * 90;                    // finish the wounded
  if (enemy.hpFrac <= 0.25) score += 40;               // one more shell territory
  var d = dist(fromX, fromY, enemy.x, enemy.y);
  score -= Math.max(0, d - 18) * 1.1;                  // prefer reachable kills
  if (!enemy.visible) score -= 25 + enemy.age * 0.05;  // stale intel is worth less
  for (var i = 0; i < objectives.length; i++) {
    var ob = objectives[i];
    if (dist(enemy.x, enemy.y, ob.x / FP, ob.y / FP) <= ob.radius / FP)
      score += 18 * (ob.weight || 1);                  // evict point-holders first
  }
  return score;
}
function pickFocus(enemies, units, objectives) {
  var ground = units.filter(function (u) { return u.alive && u.kind !== "drone"; });
  if (!ground.length || !enemies.length) return null;
  var cx = 0, cy = 0;
  ground.forEach(function (u) { cx += u.x / FP; cy += u.y / FP; });
  cx /= ground.length; cy /= ground.length;
  var best = null, bestScore = -Infinity;
  enemies.forEach(function (e) {
    var s = targetScore(e, cx, cy, objectives);
    if (e.id === S.focusId) s += 12; // hysteresis: do not flip targets every tick
    if (s > bestScore) { bestScore = s; best = e; }
  });
  S.focusId = best ? best.id : 0;
  return best;
}

// ------------------------------------------------------- fire control
function leadPoint(shooter, enemy, kind) {
  var g = gunOf(kind);
  var shellTilesPerTick = (typeof g.shellSpeed === "number" && g.shellSpeed > 0)
    ? g.shellSpeed / FP : 2.5; // documented shells move 2-3 tiles/tick
  var d = dist(shooter.x / FP, shooter.y / FP, enemy.x, enemy.y);
  var flight = d / Math.max(0.5, shellTilesPerTick);
  return [enemy.x + enemy.vx * flight, enemy.y + enemy.vy * flight];
}
// Season 3: a direct shell hits friendly ground hulls in the line of
// fire. Hold the shot if a friend is standing in the lane.
function laneBlocked(shooter, tx, ty, units) {
  if (!isSeason3() && !(S.rules && S.rules.friendlyFire)) return false;
  var sx = shooter.x / FP, sy = shooter.y / FP;
  var dx = tx - sx, dy = ty - sy, len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (var i = 0; i < units.length; i++) {
    var u = units[i];
    if (!u.alive || u.id === shooter.id || u.kind === "drone") continue;
    var px = u.x / FP - sx, py = u.y / FP - sy;
    var t = (px * dx + py * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    var closest = dist(sx + dx * t, sy + dy * t, u.x / FP, u.y / FP);
    if (closest < 1.3) return true;
  }
  return false;
}
function canHitAir(kind) {
  var g = gunOf(kind);
  if (typeof g.antiAir === "boolean") return g.antiAir;
  // Documented Season 3: scout/APC/missile/secondary MG yes, MBT main gun no.
  return kind !== "mbt" && kind !== "artillery";
}

// ------------------------------------------------------------ driving
function driveOrder(unit, wx, wy, speedFrac) {
  var ux = unit.x / FP, uy = unit.y / FP;
  var want = angleTo(ux, uy, wx, wy);
  var diff = angDiff(unit.heading || 0, want);
  var steer = clamp(int(diff * 220), -FP, FP);
  var throttle = int(FP * clamp(speedFrac, 0, 1));
  if (Math.abs(diff) > 700) throttle = int(throttle * 0.25);      // turn first
  else if (Math.abs(diff) > 350) throttle = int(throttle * 0.6);
  if (dist(ux, uy, wx, wy) < 0.7) throttle = 0;
  return { throttle: throttle, steer: steer };
}
function orbitPoint(unit, cx, cy, radius, dir) {
  var ux = unit.x / FP, uy = unit.y / FP;
  var a = Math.atan2(uy - cy, ux - cx) + dir * 0.45;
  return [cx + Math.cos(a) * radius, cy + Math.sin(a) * radius];
}

// -------------------------------------------------- objective choice
function assignObjectives(o, units) {
  // Greedy: APC takes the heaviest reachable point (double capture),
  // then each remaining ground unit takes the best weight-per-travel
  // point, with a bonus for points we do not already hold alone.
  var assignment = {}; // unit id -> objective index
  var ground = units.filter(function (u) { return u.alive && u.kind !== "drone"; });
  var opens = centreOpensAt();
  var centreIdx = -1, centreD = Infinity;
  S.objectives.forEach(function (ob, i) {
    var d = dist(ob.x / FP, ob.y / FP, S.map.width / 2, S.map.height / 2);
    if (d < centreD) { centreD = d; centreIdx = i; }
  });
  function objectiveValue(i, unit) {
    var ob = (o.objectives && o.objectives[i]) || S.objectives[i];
    var w = ob.weight || 1;
    if (i === centreIdx && o.tick < opens) return -1; // centre is locked early in S3
    var travel = fieldDistance(S.fields[i], unit.x / FP, unit.y / FP);
    if (!isFinite(travel)) travel = dist(unit.x / FP, unit.y / FP, ob.x / FP, ob.y / FP) + 40;
    var value = w * 60 - travel * 0.9;
    if (ob.owner === S.side && ob.state === "held") value -= 14;   // already ours
    if (ob.owner !== null && ob.owner !== undefined && ob.owner !== S.side) value += 16;
    if (ob.state === "contested") value += 12;
    return value;
  }
  var order = ground.slice().sort(function (a, b) {
    var rank = { apc: 0, mbt: 1, engineer: 2, scout: 3, missile: 4, artillery: 5 };
    return (rank[a.kind] === undefined ? 6 : rank[a.kind]) -
           (rank[b.kind] === undefined ? 6 : rank[b.kind]);
  });
  var taken = {};
  order.forEach(function (unit) {
    var best = -1, bestV = -Infinity;
    S.objectives.forEach(function (ob, i) {
      var v = objectiveValue(i, unit);
      if (taken[i]) v -= unit.kind === "scout" ? 30 : 10; // scouts spread, heavies may stack
      if (v > bestV) { bestV = v; best = i; }
    });
    if (best >= 0) { assignment[unit.id] = best; taken[best] = true; }
  });
  return assignment;
}

// --------------------------------------------------------------- tick
function tick(o) {
  if (!S) { // tick before hello should not happen; stay harmless
    return { units: (o.units || []).map(function (u) { return { id: u.id, throttle: 0 }; }) };
  }
  S.tick = o.tick;
  updateMemory(o);
  var units = o.units || [];
  var enemies = rememberedEnemies(o);
  var visible = enemies.filter(function (e) { return e.visible; });
  var focus = pickFocus(visible.length ? visible : enemies, units, o.objectives || S.objectives);
  if (!S._assignment || o.tick - S._assignmentTick >= 20) {
    S._assignment = assignObjectives(o, units);
    S._assignmentTick = o.tick;
  }
  var assignment = S._assignment;
  var score = o.score || [0, 0];
  var myScore = score[S.side] || 0, theirScore = score[1 - S.side] || 0;
  var maxTicks = (S.rules && S.rules.maxTicks) || 4800;
  var lateGame = o.tick > maxTicks - 900;
  var orders = [];

  units.forEach(function (unit) {
    if (!unit.alive) return;
    var st = S.unitState[unit.id] ||
      (S.unitState[unit.id] = { recoverUntil: 0, orbit: unit.id % 2 ? 1 : -1, lastSmoke: -999, lastMine: -999 });
    var ux = unit.x / FP, uy = unit.y / FP;
    var order = { id: unit.id, throttle: 0, steer: 0 };
    var range = gunRangeTiles(unit.kind, { scout: 18, mbt: 30, apc: 14, missile: 40, artillery: 60, engineer: 8 }[unit.kind] || 12);
    var minRange = gunMinRangeTiles(unit.kind, unit.kind === "missile" ? 6 : unit.kind === "artillery" ? 10 : 0);

    // --- pick this unit's target: shared focus, with anti-air duty
    // for the guns that can actually hit a drone.
    var target = focus;
    if ((unit.kind === "scout" || unit.kind === "apc") && canHitAir(unit.kind)) {
      var drone = null, droneD = Infinity;
      visible.forEach(function (e) {
        if (e.kind !== "drone") return;
        var d = dist(ux, uy, e.x, e.y);
        if (d < droneD) { droneD = d; drone = e; }
      });
      if (drone && droneD <= range * 1.15) target = drone;
    }
    if (target && target.kind === "drone" && !canHitAir(unit.kind)) target = null;
    var targetDist = target ? dist(ux, uy, target.x, target.y) : Infinity;

    // --- where does this unit want to be?
    var goal = null, goalField = null, holdRadius = 0;
    var objIdx = assignment[unit.id];
    var objective = objIdx !== undefined ? S.objectives[objIdx] : null;

    if (unit.kind === "drone") {
      // Eyes, not a capture unit (Season 3 drones cannot capture):
      // orbit the focus or the heaviest objective at sensor range,
      // staying outside scout/APC anti-air reach.
      var anchor = focus && focus.visible ? [focus.x, focus.y]
        : objective ? [objective.x / FP, objective.y / FP]
        : [S.map.width / 2, S.map.height / 2];
      var orbitR = Math.max(16, sensorTiles("drone", 36) * 0.62);
      goal = orbitPoint(unit, anchor[0], anchor[1], orbitR, st.orbit);
      visible.forEach(function (e) {
        if ((e.kind === "scout" || e.kind === "apc") && dist(ux, uy, e.x, e.y) < 17) {
          goal = [ux + (ux - e.x), uy + (uy - e.y)]; // sheer away from AA
        }
      });
    } else if ((unit.kind === "artillery" || unit.kind === "missile") &&
               typeof unit.ammo === "number" && unit.ammo === 0) {
      goal = [S.spawn[0], S.spawn[1]]; goalField = S.spawnField; // go home and resupply
    } else if (unit.kind === "mbt" && typeof unit.ammo === "number" &&
               unit.ammo >= 0 && unit.ammo <= 2 && !visible.length && !lateGame) {
      goal = [S.spawn[0], S.spawn[1]]; goalField = S.spawnField; // Season 3: 18 rounds, top up while quiet
    } else if (unit.kind === "artillery" || unit.kind === "missile") {
      // Standoff: keep the focus (or the assigned objective) inside
      // the weapon envelope, never inside minimum range.
      var anchor2 = focus ? [focus.x, focus.y]
        : objective ? [objective.x / FP, objective.y / FP] : [S.map.width / 2, S.map.height / 2];
      var want = unit.kind === "missile" ? range * 0.78 : Math.min(range * 0.7, 42);
      var dAnchor = dist(ux, uy, anchor2[0], anchor2[1]);
      if (dAnchor < minRange + 4) goal = [ux + (ux - anchor2[0]), uy + (uy - anchor2[1])];
      else if (dAnchor > want) { goal = anchor2; goalField = objective ? S.fields[objIdx] : null; }
      else goal = orbitPoint(unit, anchor2[0], anchor2[1], Math.max(want, dAnchor), st.orbit);
    } else if (objective) {
      goal = [objective.x / FP, objective.y / FP];
      goalField = S.fields[objIdx];
      holdRadius = Math.max(1.5, (objective.radius / FP) * (unit.kind === "apc" ? 0.35 : 0.55));
      // Late and behind: points, not pride — leave a held point to
      // contest theirs. Late and ahead: sit on what we own.
      if (lateGame && myScore < theirScore && target && target.visible &&
          unit.kind !== "apc") {
        goal = [target.x, target.y]; goalField = null; holdRadius = range * 0.6;
      }
    } else if (focus) {
      goal = [focus.x, focus.y]; holdRadius = range * 0.6;
    } else {
      goal = [S.map.width / 2, S.map.height / 2];
    }

    // Engineer shadows the APC/MBT it supports instead of wandering
    // to its own point alone, unless it is the only unit that can
    // reach an unheld objective.
    if (unit.kind === "engineer") {
      var ward = null;
      units.forEach(function (u) {
        if (u.alive && (u.kind === "apc" || u.kind === "mbt") && !ward) ward = u;
      });
      if (ward && dist(ux, uy, ward.x / FP, ward.y / FP) > 7) {
        goal = [ward.x / FP, ward.y / FP]; goalField = null; holdRadius = 5;
      }
    }

    // --- artillery dodge overrides everything else this tick
    var dodge = null;
    (o.incoming || []).forEach(function (shell) {
      var sx = shell.x / FP, sy = shell.y / FP;
      if (dist(ux, uy, sx, sy) < 4.5) {
        var away = Math.atan2(uy - sy, ux - sx) + (st.orbit > 0 ? 0.7 : -0.7);
        dodge = [ux + Math.cos(away) * 8, uy + Math.sin(away) * 8];
      }
    });

    // --- movement: range-band kiting in a fight, flow-field travel
    // otherwise, halted while a ready gun is on target.
    var inFight = target && target.visible && targetDist <= range * 1.25 && unit.kind !== "drone";
    var readyToFire = (unit.reload || 0) <= 0;
    if (o.canMove === false) {
      order.throttle = 0;
    } else if (dodge && unit.kind !== "drone") {
      var dd = driveOrder(unit, dodge[0], dodge[1], 1);
      order.throttle = dd.throttle; order.steer = dd.steer;
    } else if (o.tick < st.recoverUntil) {
      order.throttle = -int(FP * 0.7); order.steer = st.orbit * int(FP * 0.8);
    } else if (inFight && unit.kind !== "artillery") {
      var bandLo = Math.max(minRange + 1.5, range * 0.42);
      var bandHi = range * 0.82;
      if (readyToFire && targetDist >= minRange && targetDist <= range && unit.kind !== "missile") {
        order.throttle = 0; // halted gun: zero move dispersion in Season 3
        order.steer = clamp(int(angDiff(unit.heading || 0, angleTo(ux, uy, target.x, target.y)) * 160), -FP, FP);
        if (unit.kind === "scout" || unit.kind === "engineer") {
          // Their guns ride the hull: face the target to shoot it.
          order.steer = clamp(int(angDiff(unit.heading || 0, angleTo(ux, uy, target.x, target.y)) * 300), -FP, FP);
        }
      } else if (targetDist < bandLo) {
        var back = orbitPoint(unit, target.x, target.y, bandLo + 3, st.orbit);
        var bd = driveOrder(unit, back[0], back[1], 0.9);
        order.throttle = bd.throttle; order.steer = bd.steer;
      } else if (targetDist > bandHi) {
        var cd = driveOrder(unit, target.x, target.y, 1);
        order.throttle = cd.throttle; order.steer = cd.steer;
      } else {
        var strafe = orbitPoint(unit, target.x, target.y, targetDist, st.orbit);
        var sd = driveOrder(unit, strafe[0], strafe[1], 0.55);
        order.throttle = sd.throttle; order.steer = sd.steer;
      }
    } else if (goal) {
      var wp;
      if (goalField && st.wp && o.tick - st.wpTick < 8 && dist(ux, uy, st.wp[0], st.wp[1]) > 0.8) {
        wp = st.wp;
      } else if (goalField) {
        wp = fieldWaypoint(goalField, ux, uy, goal[0], goal[1]);
        st.wp = wp; st.wpTick = o.tick;
      } else wp = goal;
      var gd = dist(ux, uy, goal[0], goal[1]);
      if (gd <= holdRadius && unit.kind !== "drone") {
        order.throttle = 0;
        // Parked on a point: face the likeliest approach (the focus,
        // else the map centre) so armour and turret start aligned.
        var face = focus ? [focus.x, focus.y] : [S.map.width / 2, S.map.height / 2];
        order.steer = clamp(int(angDiff(unit.heading || 0, angleTo(ux, uy, face[0], face[1])) * 160), -FP, FP);
      } else {
        var md = driveOrder(unit, wp[0], wp[1], unit.kind === "scout" || unit.kind === "drone" ? 1 : 0.92);
        order.throttle = md.throttle; order.steer = md.steer;
      }
    }
    if (unit.blocked && o.tick >= st.recoverUntil) {
      st.recoverUntil = o.tick + 14; // back up and re-route; flip orbit side
      st.orbit = -st.orbit;
    }

    // --- weapons
    if (target) {
      var lead = leadPoint(unit, target, unit.kind);
      if (unit.kind === "missile") {
        order.target = target.id; // every tick, including the firing tick
        var lockNeeded = (gunOf("missile").lockTicks) || 40;
        var worthIt = target.kind !== "drone" &&
          !(target.kind === "scout" && target.hpFrac > 0.75 && !lateGame);
        if (target.visible && readyToFire && worthIt &&
            (unit.lockTicks || 0) >= lockNeeded &&
            targetDist >= minRange && targetDist <= range &&
            (typeof unit.ammo !== "number" || unit.ammo !== 0)) {
          order.fire = true;
        }
      } else if (unit.kind === "artillery") {
        // Indirect: fire at where the focus will be when the shell
        // lands (2 s + 0.05 s/tile), only at targets worth a round —
        // clustered, slow, or sitting on a point — and never splash
        // our own hulls.
        var flightTicks = 40 + targetDist;
        var aimX = target.x + target.vx * flightTicks;
        var aimY = target.y + target.vy * flightTicks;
        var speed = Math.sqrt(target.vx * target.vx + target.vy * target.vy) * 20; // tiles/s
        var clustered = visible.filter(function (e) { return dist(e.x, e.y, target.x, target.y) < 3.5; }).length >= 2;
        var onPoint = (o.objectives || []).some(function (ob) {
          return dist(target.x, target.y, ob.x / FP, ob.y / FP) <= ob.radius / FP;
        });
        var friendlyNear = units.some(function (u) {
          return u.alive && u.kind !== "drone" && dist(u.x / FP, u.y / FP, aimX, aimY) < 4;
        });
        if (target.visible && readyToFire && targetDist >= minRange && targetDist <= range &&
            (clustered || onPoint || speed < 1.2 || target.hpFrac <= 0.3) && !friendlyNear &&
            (typeof unit.ammo !== "number" || unit.ammo !== 0)) {
          order.fire = [int(aimX * FP), int(aimY * FP)];
        }
      } else if (unit.kind === "engineer") {
        var facing = Math.abs(angDiff(unit.heading || 0, angleTo(ux, uy, target.x, target.y))) < 220;
        if (target.visible && (unit.reload2 || 0) <= 0 && targetDist <= range && facing &&
            !laneBlocked(unit, lead[0], lead[1], units)) {
          order.fire = true; // MG fires straight ahead along the hull
        }
      } else if (unit.kind !== "drone") {
        order.aimAt = [int(lead[0] * FP), int(lead[1] * FP)];
        var hullAligned = unit.kind !== "scout" ||
          Math.abs(angDiff(unit.heading || 0, angleTo(ux, uy, target.x, target.y))) < 260;
        if (target.visible && readyToFire && targetDist <= range && hullAligned &&
            !laneBlocked(unit, lead[0], lead[1], units) &&
            (typeof unit.ammo !== "number" || unit.ammo !== 0)) {
          order.fire = [int(lead[0] * FP), int(lead[1] * FP)];
        }
      }
    }

    // --- engineer abilities: smoke to break a losing fight or cover
    // a contested capture; mines on the objective approach and on
    // fords/bridges we are leaving behind.
    if (unit.kind === "engineer" && unit.charges) {
      var hpFrac = unit.maxHp ? unit.hp / unit.maxHp : 1;
      var contested = (o.objectives || []).some(function (ob) {
        return ob.state === "contested" &&
          dist(ux, uy, ob.x / FP, ob.y / FP) <= ob.radius / FP + 3;
      });
      if ((unit.charges.smoke || 0) > 0 && o.tick - st.lastSmoke > 240 &&
          visible.length && ((hpFrac < 0.45 && targetDist < 16) || contested)) {
        order.ability = "smoke"; st.lastSmoke = o.tick;
      } else if ((unit.charges.mine || 0) > 0 && o.tick - st.lastMine > 160) {
        var tileCls = S.map.terrain[clamp(Math.floor(uy), 0, S.map.height - 1) * S.map.width +
                                    clamp(Math.floor(ux), 0, S.map.width - 1)];
        var atObjectiveEdge = objective &&
          Math.abs(dist(ux, uy, objective.x / FP, objective.y / FP) - objective.radius / FP) < 2.5;
        if (tileCls === 3 || tileCls === 7 || atObjectiveEdge) {
          order.ability = "mine"; st.lastMine = o.tick;
        }
      }
    }

    orders.push(order);
  });

  var result = { units: orders };
  if (o.tick - S.lastSay >= 400 && focus) {
    S.lastSay = o.tick;
    result.say = ("focus " + focus.kind + " #" + focus.id +
      " | score " + myScore + "-" + theirScore).slice(0, 80);
  }
  return result;
}

globalThis.controller = {
  draft: function (h) { S = freshState(); S.rules = h.rules || {}; S.map = h.map; S.side = h.side || 0; return chooseDraft(h); },
  hello: hello,
  tick: tick,
};

// Node test hook (inert in the arena VM, which has no module system).
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    controller: globalThis.controller,
    _internals: {
      chooseDraft: chooseDraft, legalDraft: legalDraft, angDiff: angDiff,
      angleTo: angleTo, targetScore: targetScore, laneBlocked: laneBlocked,
      leadPoint: leadPoint, FP: FP,
      _setState: function (s) { S = s; },
      _getState: function () { return S; },
    },
  };
}
