// battle.training Armor Season 3 ("Combined Arms", s3.0.1) controller — v2
// Deterministic, integer/fixed-point where required, zero external dependencies.

(() => {
  "use strict";

  const FP = 65536;
  const FP_SHIFT = 16;
  const FULL = 4096;
  const HALF = 2048;
  const MASK = 4095;
  const TWO_PI = Math.PI * 2;
  const FRONT_ARC = 682;

  // Match-scoped state (re-initialized cleanly in hello)
  let R, M, SIDE, W, H, N;
  let PASSABLE;     // Uint8Array(N)
  let CLEARANCE;    // Uint8Array(N): 0=blocked, 1=adjacent to blocked, 2=open
  let MOVE_COST;    // Int32Array(N)
  let COMP_ID;      // Int32Array(N): connected component id per passable tile
  let CENTER_XY;    // [x, y] in FP
  let SPAWN_ME, SPAWN_EN;
  let OBJ_FLOWS;    // { obj, comp, dist: Int32Array(N) }[]
  let HOME_FLOW;    // Int32Array(N)
  let ENEMY_FLOW;   // Int32Array(N)

  // Tactical state
  let MEMORY;       // Map<id, { id, kind, x, y, heading, speed, hpFrac, tick, seenBy }>
  let BACKOFF;      // Map<unitId, { until, steer, dir }>
  let NAV_CACHE;    // Map<unitId, { gx, gy, path: Int32Array|number[], idx, tick }>
  let CLEAR_CACHE;  // Map<unitId, { tick, pt }>
  let PREV_POS;     // Map<unitId, { x, y, stuckTicks }>
  let LAST_SMOKE_TICK;
  let LAST_MINE_POS;
  let ENEMY_MINE_ZONES; // { x, y, tick }[] where enemy engineer lingered
  let FOCUS_TARGET_ID;
  let FOCUS_UNTIL;

  // Reusable scratch buffers (zero GC in tick/hello)
  let A_G, A_PARENT, A_STAMP, A_CUR_STAMP;
  let HEAP_N, HEAP_F, HEAP_LEN, POP_N, POP_F;
  let BFS_Q;

  const DX8 = [1, -1, 0, 0, 1, 1, -1, -1];
  const DY8 = [0, 0, 1, -1, 1, -1, 1, -1];

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function distFP(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
  function angleTo(ax, ay, bx, by) {
    if (ax === bx && ay === by) return 0;
    return Math.round((Math.atan2(by - ay, bx - ax) / TWO_PI) * FULL) & MASK;
  }
  function angDiff(a, b) {
    let d = (b - a) & MASK;
    if (d > HALF) d -= FULL;
    return d;
  }
  function tileCenter(t) { return (t << FP_SHIFT) + 32768; }
  function clampCoord(x, y, margin = FP) {
    return [
      clamp(Math.round(x), margin, (W << FP_SHIFT) - margin),
      clamp(Math.round(y), margin, (H << FP_SHIFT) - margin),
    ];
  }
  function passableTile(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
    return PASSABLE[ty * W + tx] === 1;
  }
  function passableFP(x, y) {
    return passableTile(x >> FP_SHIFT, y >> FP_SHIFT);
  }
  function terrainAtFP(x, y) {
    const tx = clamp(x >> FP_SHIFT, 0, W - 1);
    const ty = clamp(y >> FP_SHIFT, 0, H - 1);
    return M.terrain[ty * W + tx];
  }
  function heightAtFP(x, y) {
    const tx = clamp(x >> FP_SHIFT, 0, W - 1);
    const ty = clamp(y >> FP_SHIFT, 0, H - 1);
    return M.heights[ty * W + tx];
  }
  function groundAtFP(x, y) {
    const tx = clamp(x >> FP_SHIFT, 0, W - 1);
    const ty = clamp(y >> FP_SHIFT, 0, H - 1);
    const g = M.ground || M.heights;
    return g[ty * W + tx];
  }
  function blocksSightTerrain(t) {
    return t === 6 || t === 8;
  }

  function nearestPassableTile(tx0, ty0, wantComp = 0) {
    tx0 = clamp(tx0, 0, W - 1);
    ty0 = clamp(ty0, 0, H - 1);
    const i0 = ty0 * W + tx0;
    if (PASSABLE[i0] && (wantComp === 0 || COMP_ID[i0] === wantComp)) return [tx0, ty0];
    for (let r = 1; r < 32; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
          const nx = tx0 + dx, ny = ty0 + dy;
          if (nx >= 0 && ny >= 0 && nx < W && ny < H) {
            const j = ny * W + nx;
            if (PASSABLE[j] && (wantComp === 0 || COMP_ID[j] === wantComp)) {
              return [nx, ny];
            }
          }
        }
      }
    }
    return [tx0, ty0];
  }

  // Zero-allocation min-heap operations
  function heapPush(node, cost) {
    if (HEAP_LEN >= HEAP_N.length) return;
    let i = HEAP_LEN++;
    HEAP_N[i] = node;
    HEAP_F[i] = cost;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (HEAP_F[p] <= HEAP_F[i]) break;
      const tn = HEAP_N[p], tf = HEAP_F[p];
      HEAP_N[p] = HEAP_N[i]; HEAP_F[p] = HEAP_F[i];
      HEAP_N[i] = tn; HEAP_F[i] = tf;
      i = p;
    }
  }
  function heapPop() {
    POP_N = HEAP_N[0];
    POP_F = HEAP_F[0];
    HEAP_LEN--;
    if (HEAP_LEN > 0) {
      HEAP_N[0] = HEAP_N[HEAP_LEN];
      HEAP_F[0] = HEAP_F[HEAP_LEN];
      let i = 0;
      const len = HEAP_LEN;
      while (true) {
        let l = (i << 1) + 1, r = l + 1, m = i;
        if (l < len && HEAP_F[l] < HEAP_F[m]) m = l;
        if (r < len && HEAP_F[r] < HEAP_F[m]) m = r;
        if (m === i) break;
        const tn = HEAP_N[m], tf = HEAP_F[m];
        HEAP_N[m] = HEAP_N[i]; HEAP_F[m] = HEAP_F[i];
        HEAP_N[i] = tn; HEAP_F[i] = tf;
        i = m;
      }
    }
  }

  function computeComponents() {
    COMP_ID = new Int32Array(N);
    let comp = 0;
    for (let i = 0; i < N; i++) {
      if (!PASSABLE[i] || COMP_ID[i] !== 0) continue;
      comp++;
      COMP_ID[i] = comp;
      let qh = 0, qt = 0;
      BFS_Q[qt++] = i;
      while (qh < qt) {
        const u = BFS_Q[qh++];
        const ux = u % W, uy = (u - ux) / W;
        for (let k = 0; k < 8; k++) {
          const dx = DX8[k], dy = DY8[k];
          const nx = ux + dx, ny = uy + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const v = ny * W + nx;
          if (!PASSABLE[v] || COMP_ID[v] !== 0) continue;
          if (dx !== 0 && dy !== 0 && (!PASSABLE[uy * W + nx] || !PASSABLE[ny * W + ux])) continue;
          COMP_ID[v] = comp;
          BFS_Q[qt++] = v;
        }
      }
    }
  }

  function buildDijkstra(startTileX, startTileY) {
    const dist = new Int32Array(N);
    dist.fill(0x3fffffff);
    const [sx, sy] = nearestPassableTile(startTileX, startTileY, 0);
    const startIdx = sy * W + sx;
    dist[startIdx] = 0;
    HEAP_LEN = 0;
    heapPush(startIdx, 0);
    while (HEAP_LEN > 0) {
      heapPop();
      const u = POP_N, d = POP_F;
      if (d > dist[u]) continue;
      const ux = u % W, uy = (u - ux) / W;
      for (let k = 0; k < 8; k++) {
        const dx = DX8[k], dy = DY8[k];
        const nx = ux + dx, ny = uy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const v = ny * W + nx;
        if (!PASSABLE[v]) continue;
        if (dx !== 0 && dy !== 0 && (!PASSABLE[uy * W + nx] || !PASSABLE[ny * W + ux])) continue;
        const step = dx !== 0 && dy !== 0 ? ((MOVE_COST[v] * 1414) / 1000) | 0 : MOVE_COST[v];
        const nd = d + step;
        if (nd < dist[v]) {
          dist[v] = nd;
          heapPush(v, nd);
        }
      }
    }
    return dist;
  }

  function findPathAStar(sx0, sy0, gx0, gy0, maxExpansions = 700) {
    const start0 = clamp(sy0, 0, H - 1) * W + clamp(sx0, 0, W - 1);
    const comp = PASSABLE[start0] ? COMP_ID[start0] : 0;
    const [sx, sy] = nearestPassableTile(sx0, sy0, comp);
    const [gx, gy] = nearestPassableTile(gx0, gy0, COMP_ID[sy * W + sx]);
    const start = sy * W + sx;
    const goal = gy * W + gx;
    if (start === goal) return [goal];

    A_CUR_STAMP++;
    const stamp = A_CUR_STAMP;
    A_G[start] = 0;
    A_PARENT[start] = start;
    A_STAMP[start] = stamp;

    const hCost = (x, y) => Math.max(Math.abs(gx - x), Math.abs(gy - y)) * 42;
    HEAP_LEN = 0;
    heapPush(start, hCost(sx, sy));
    let exp = 0;
    let bestNode = start;
    let bestH = hCost(sx, sy);

    while (HEAP_LEN > 0 && exp < maxExpansions) {
      heapPop();
      const u = POP_N;
      if (u === goal) { bestNode = goal; break; }
      exp++;
      const ux = u % W, uy = (u - ux) / W;
      const uh = hCost(ux, uy);
      if (uh < bestH) { bestH = uh; bestNode = u; }
      const ug = A_G[u];

      for (let k = 0; k < 8; k++) {
        const dx = DX8[k], dy = DY8[k];
        const nx = ux + dx, ny = uy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const v = ny * W + nx;
        if (!PASSABLE[v]) continue;
        if (dx !== 0 && dy !== 0 && (!PASSABLE[uy * W + nx] || !PASSABLE[ny * W + ux])) continue;
        const step = dx !== 0 && dy !== 0 ? ((MOVE_COST[v] * 1414) / 1000) | 0 : MOVE_COST[v];
        const ng = ug + step;
        if (A_STAMP[v] !== stamp || ng < A_G[v]) {
          A_STAMP[v] = stamp;
          A_G[v] = ng;
          A_PARENT[v] = u;
          heapPush(v, ng + hCost(nx, ny));
        }
      }
    }

    const path = [];
    let cur = bestNode;
    let guard = 0;
    while (cur !== start && guard++ < 512) {
      path.push(cur);
      cur = A_PARENT[cur];
    }
    path.reverse();
    return path;
  }

  function clearGroundCorridor(ax, ay, bx, by, checkClearance = false) {
    const dist = distFP(ax, ay, bx, by);
    const steps = Math.max(2, Math.ceil(dist / (FP * 0.45)));
    let px = ax >> FP_SHIFT, py = ay >> FP_SHIFT;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = ax + (bx - ax) * t;
      const y = ay + (by - ay) * t;
      const tx = x >> FP_SHIFT, ty = y >> FP_SHIFT;
      if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
      const idx = ty * W + tx;
      if (!PASSABLE[idx]) return false;
      if (checkClearance && CLEARANCE[idx] < 2 && i > 1 && i < steps) return false;
      if (tx !== px && ty !== py) {
        if (!PASSABLE[py * W + tx] || !PASSABLE[ty * W + px]) return false;
      }
      px = tx; py = ty;
    }
    return true;
  }

  function checkDirectShot(shooter, spec, tx, ty, aliveUnits, ignoreUnitId = -1) {
    const dx = tx - shooter.x, dy = ty - shooter.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return { clear: false, friendlyBlocked: false };
    const ang = Math.atan2(dy, dx);
    const sx = shooter.x + (spec.radius + FP * 0.2) * Math.cos(ang);
    const sy = shooter.y + (spec.radius + FP * 0.2) * Math.sin(ang);
    const z0 = heightAtFP(shooter.x, shooter.y) + spec.eyeHeight;
    const zt = groundAtFP(tx, ty) + 3;
    const targetTile = clamp(ty >> FP_SHIFT, 0, H - 1) * W + clamp(tx >> FP_SHIFT, 0, W - 1);

    const segDx = tx - sx, segDy = ty - sy;
    const segLenSq = segDx * segDx + segDy * segDy;
    for (const f of aliveUnits) {
      if (f.id === shooter.id || f.id === ignoreUnitId) continue;
      const fs = R.units[f.kind];
      if (fs.air && !spec.gun.antiAir) continue;
      const fx0 = f.x - sx, fy0 = f.y - sy;
      let t = segLenSq > 0 ? (fx0 * segDx + fy0 * segDy) / segLenSq : 0;
      if (t < 0 || t > 1.05) continue;
      t = clamp(t, 0, 1);
      const cx = sx + segDx * t, cy = sy + segDy * t;
      const d = Math.hypot(f.x - cx, f.y - cy);
      if (d <= fs.radius + FP * 0.35) {
        const zAt = z0 + (zt - z0) * t;
        if (fs.air || zAt <= heightAtFP(f.x, f.y) + fs.eyeHeight + 4) {
          return { clear: false, friendlyBlocked: true };
        }
      }
    }

    const steps = Math.max(2, Math.ceil(dist / (FP * 0.4)));
    let lastTile = -1;
    let forestCount = 0;
    const forestStop = R.forestStopsShellsAfter ?? 4;
    let prevX = sx >> FP_SHIFT, prevY = sy >> FP_SHIFT;

    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const px = sx + (tx - sx) * t;
      const py = sy + (ty - sy) * t;
      const ix = clamp(px >> FP_SHIFT, 0, W - 1);
      const iy = clamp(py >> FP_SHIFT, 0, H - 1);
      const tile = iy * W + ix;
      if (tile === targetTile) break;

      const zAt = z0 + (zt - z0) * t;
      if (ix !== prevX && iy !== prevY) {
        const c1 = prevY * W + ix, c2 = iy * W + prevX;
        if ((blocksSightTerrain(M.terrain[c1]) || M.heights[c1] > zAt) &&
            (blocksSightTerrain(M.terrain[c2]) || M.heights[c2] > zAt)) {
          return { clear: false, friendlyBlocked: false };
        }
      }
      prevX = ix; prevY = iy;

      if (tile !== lastTile) {
        lastTile = tile;
        const terr = M.terrain[tile];
        if (blocksSightTerrain(terr) || M.heights[tile] > zAt) {
          return { clear: false, friendlyBlocked: false };
        }
        if (terr === 1 && forestStop > 0) {
          forestCount++;
          if (forestCount >= forestStop) return { clear: false, friendlyBlocked: false };
        }
      }
    }

    return { clear: true, friendlyBlocked: false };
  }

  function hasPointLOS(obsUnit, tx, ty, smokes) {
    const spec = R.units[obsUnit.kind];
    const dist = distFP(obsUnit.x, obsUnit.y, tx, ty);
    let effRange = spec.sensorRange;
    if (dist > effRange) return false;

    if (smokes && smokes.length && (!spec.air || R.smokeBlocksAir)) {
      const dx = tx - obsUnit.x, dy = ty - obsUnit.y;
      const lenSq = dx * dx + dy * dy;
      for (const sm of smokes) {
        const t = lenSq > 0 ? clamp(((sm.x - obsUnit.x) * dx + (sm.y - obsUnit.y) * dy) / lenSq, 0, 1) : 0;
        const cx = obsUnit.x + dx * t, cy = obsUnit.y + dy * t;
        if (Math.hypot(sm.x - cx, sm.y - cy) <= sm.radius) return false;
      }
    }

    const h0 = heightAtFP(obsUnit.x, obsUnit.y) + spec.eyeHeight;
    const h1 = heightAtFP(tx, ty) + 3;
    const steps = Math.max(2, Math.ceil(dist / (FP * 0.6)));
    let lastTile = -1;
    const forestFactor = (R.forestSensorFactor ?? 55706) / FP;
    const fogFactor = (R.fogSensorFactor ?? 32768) / FP;
    let fogged = false;
    if (M.fog && M.fog[clamp(obsUnit.y >> FP_SHIFT, 0, H - 1) * W + clamp(obsUnit.x >> FP_SHIFT, 0, W - 1)]) {
      fogged = true;
      effRange *= fogFactor;
      if (dist > effRange) return false;
    }

    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const px = obsUnit.x + (tx - obsUnit.x) * t;
      const py = obsUnit.y + (ty - obsUnit.y) * t;
      const ix = clamp(px >> FP_SHIFT, 0, W - 1);
      const iy = clamp(py >> FP_SHIFT, 0, H - 1);
      const tile = iy * W + ix;
      if (tile !== lastTile) {
        lastTile = tile;
        const terr = M.terrain[tile];
        if (blocksSightTerrain(terr) || M.heights[tile] > h0 + (h1 - h0) * t) return false;
        if (terr === 1) {
          effRange *= forestFactor;
          if (dist > effRange) return false;
        }
        if (!fogged && M.fog && M.fog[tile]) {
          fogged = true;
          effRange *= fogFactor;
          if (dist > effRange) return false;
        }
      }
    }
    return true;
  }

  function predictPos(c, ticks) {
    const rad = (c.heading / FULL) * TWO_PI;
    let px = c.x + Math.round(c.speed * ticks * Math.cos(rad));
    let py = c.y + Math.round(c.speed * ticks * Math.sin(rad));
    [px, py] = clampCoord(px, py);
    const spec = R.units[c.kind];
    if (!spec?.air && !passableFP(px, py)) return [c.x, c.y];
    return [px, py];
  }

  function effectiveDirectRange(u, spec, aimX, aimY) {
    let range = spec.gun.maxRange;
    const ha = R.heightAdvantage;
    if (ha) {
      const myH = groundAtFP(u.x, u.y);
      const farH = groundAtFP(clamp(aimX, 0, (W << FP_SHIFT) - 1), clamp(aimY, 0, (H << FP_SHIFT) - 1));
      if (myH - farH >= ha.minDelta) {
        range = Math.trunc((range * ha.rangeBonus) / FP);
      }
    }
    return range;
  }

  function followFlowWaypoint(u, distField) {
    const ux = clamp(u.x >> FP_SHIFT, 0, W - 1);
    const uy = clamp(u.y >> FP_SHIFT, 0, H - 1);
    let cur = uy * W + ux;
    if (distField[cur] >= 0x3fffffff) return null;

    const chain = [cur];
    for (let step = 0; step < 10; step++) {
      const cx = cur % W, cy = (cur - cx) / W;
      let nextTile = -1, bestVal = distField[cur];
      for (let k = 0; k < 8; k++) {
        const dx = DX8[k], dy = DY8[k];
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const v = ny * W + nx;
        if (!PASSABLE[v]) continue;
        if (dx !== 0 && dy !== 0 && (!PASSABLE[cy * W + nx] || !PASSABLE[ny * W + cx])) continue;
        const val = distField[v] + (CLEARANCE[v] < 2 ? 12 : 0);
        if (val < bestVal) {
          bestVal = val;
          nextTile = v;
        }
      }
      if (nextTile < 0 || nextTile === cur) break;
      cur = nextTile;
      chain.push(cur);
    }

    let bestTile = chain.length > 1 ? chain[1] : chain[0];
    for (let i = chain.length - 1; i >= 2; i--) {
      const t = chain[i];
      const wx = tileCenter(t % W), wy = tileCenter((t / W) | 0);
      if (clearGroundCorridor(u.x, u.y, wx, wy, i > 2)) {
        bestTile = t;
        break;
      }
    }
    return [tileCenter(bestTile % W), tileCenter((bestTile / W) | 0)];
  }

  // Per-tick A* budget state
  let ASTAR_USED_THIS_TICK = false;

  function navigateTo(u, gx, gy, tick) {
    const spec = R.units[u.kind];
    if (spec.air) return clampCoord(gx, gy, spec.radius + FP * 0.5);

    for (const f of OBJ_FLOWS) {
      if (distFP(gx, gy, f.obj.x, f.obj.y) < FP * 2) {
        const wp = followFlowWaypoint(u, f.dist);
        if (wp) return wp;
      }
    }
    if (distFP(gx, gy, tileCenter(SPAWN_ME[0]), tileCenter(SPAWN_ME[1])) < FP * 2) {
      const wp = followFlowWaypoint(u, HOME_FLOW);
      if (wp) return wp;
    }
    if (distFP(gx, gy, tileCenter(SPAWN_EN[0]), tileCenter(SPAWN_EN[1])) < FP * 2) {
      const wp = followFlowWaypoint(u, ENEMY_FLOW);
      if (wp) return wp;
    }

    if (distFP(u.x, u.y, gx, gy) < FP * 22 && clearGroundCorridor(u.x, u.y, gx, gy, true)) {
      return [gx, gy];
    }

    const ux = u.x >> FP_SHIFT, uy = u.y >> FP_SHIFT;
    const gtx = clamp(gx >> FP_SHIFT, 0, W - 1), gty = clamp(gy >> FP_SHIFT, 0, H - 1);
    let cache = NAV_CACHE.get(u.id);
    const needReplan =
      !cache ||
      tick - cache.tick > 22 + (u.id % 7) ||
      Math.max(Math.abs(cache.gx - gtx), Math.abs(cache.gy - gty)) >= 4 ||
      (u.blocked && tick - cache.tick > 6) ||
      cache.idx >= cache.path.length;

    if (needReplan && !ASTAR_USED_THIS_TICK) {
      ASTAR_USED_THIS_TICK = true;
      const path = findPathAStar(ux, uy, gtx, gty, 700);
      cache = { gx: gtx, gy: gty, path, idx: 0, tick };
      NAV_CACHE.set(u.id, cache);
    }

    if (cache && cache.idx < cache.path.length) {
      while (cache.idx < cache.path.length) {
        const t = cache.path[cache.idx];
        const wx = tileCenter(t % W), wy = tileCenter((t / W) | 0);
        if (distFP(u.x, u.y, wx, wy) < FP * 1.15) cache.idx++;
        else break;
      }
      if (cache.idx < cache.path.length) {
        const lim = Math.min(cache.path.length - 1, cache.idx + 7);
        for (let i = lim; i >= cache.idx + 1; i--) {
          const t = cache.path[i];
          const wx = tileCenter(t % W), wy = tileCenter((t / W) | 0);
          if (clearGroundCorridor(u.x, u.y, wx, wy, true)) return [wx, wy];
        }
        const t0 = cache.path[cache.idx];
        return [tileCenter(t0 % W), tileCenter((t0 / W) | 0)];
      }
    }
    return [gx, gy];
  }

  function driveSteer(u, spec, wx, wy, aliveUnits, tick, options = {}) {
    const {
      allowReverse = false,
      threatPos = null,
      maxThrottle = FP,
      avoidAllies = true,
    } = options;

    let want = angleTo(u.x, u.y, wx, wy);
    const distToWp = distFP(u.x, u.y, wx, wy);

    if (!spec.air) {
      let repX = 0, repY = 0;
      if (avoidAllies) {
        for (const a of aliveUnits) {
          if (a.id === u.id) continue;
          const as = R.units[a.kind];
          if (as.air) continue;
          const d = distFP(u.x, u.y, a.x, a.y);
          const minSep = spec.radius + as.radius + FP * 1.15;
          if (d > 0 && d < minSep) {
            const w = ((minSep - d) / minSep) * 2.4;
            repX += ((u.x - a.x) / d) * w;
            repY += ((u.y - a.y) / d) * w;
          }
        }
      }
      // Avoid suspected enemy engineer mine zones
      for (const mz of ENEMY_MINE_ZONES) {
        if (tick - mz.tick > 1600) continue;
        const d = distFP(u.x, u.y, mz.x, mz.y);
        const minSep = spec.radius + FP * 2.2;
        if (d > 0 && d < minSep) {
          const w = ((minSep - d) / minSep) * 2.8;
          repX += ((u.x - mz.x) / d) * w;
          repY += ((u.y - mz.y) / d) * w;
        }
      }

      if (repX !== 0 || repY !== 0) {
        const rad = (want / FULL) * TWO_PI;
        const bx = Math.cos(rad) + repX;
        const by = Math.sin(rad) + repY;
        if (bx !== 0 || by !== 0) {
          const cand = Math.round((Math.atan2(by, bx) / TWO_PI) * FULL) & MASK;
          if (clearGroundCorridor(u.x, u.y, u.x + Math.cos((cand / FULL) * TWO_PI) * FP * 1.4, u.y + Math.sin((cand / FULL) * TWO_PI) * FP * 1.4)) {
            want = cand;
          }
        }
      }

      const isClear = (ang) => {
        const r = (ang / FULL) * TWO_PI;
        const c = Math.cos(r), s = Math.sin(r);
        let px = u.x >> FP_SHIFT, py = u.y >> FP_SHIFT;
        for (const d of [0.75, 1.35]) {
          const nx = u.x + Math.round(c * FP * d);
          const ny = u.y + Math.round(s * FP * d);
          const tx = nx >> FP_SHIFT, ty = ny >> FP_SHIFT;
          if (!passableTile(tx, ty)) return false;
          if (tx !== px && ty !== py && (!passableTile(tx, py) || !passableTile(px, ty))) return false;
          px = tx; py = ty;
        }
        return true;
      };

      if (!isClear(want)) {
        const offs = [256, -256, 512, -512, 768, -768, 1024, -1024, 1365, -1365];
        for (const off of offs) {
          const a = (want + off) & MASK;
          if (isClear(a)) { want = a; break; }
        }
      }
    }

    const bo = BACKOFF.get(u.id);
    if (bo && tick < bo.until) {
      return {
        steer: bo.steer,
        throttle: bo.dir * Math.round(FP * 0.8),
      };
    }
    const prev = PREV_POS.get(u.id);
    const stuckTicks = u.blocked ? (prev ? prev.stuckTicks + 1 : 1) : 0;
    PREV_POS.set(u.id, { x: u.x, y: u.y, stuckTicks });
    if (stuckTicks >= 3 && (!bo || tick >= bo.until + 8)) {
      const steer = ((u.id + (tick >> 3)) & 1) ? FP : -FP;
      BACKOFF.set(u.id, { until: tick + 10, steer, dir: -1 });
      return { steer, throttle: -Math.round(FP * 0.8) };
    }

    const fwdDiff = angDiff(u.heading, want);
    const revDiff = angDiff(u.heading, (want + HALF) & MASK);

    let useReverse = false;
    if (allowReverse && threatPos && Math.abs(revDiff) < 550 && Math.abs(fwdDiff) > 1200) {
      const thAng = angleTo(u.x, u.y, threatPos[0], threatPos[1]);
      if (Math.abs(angDiff(u.heading, thAng)) <= FRONT_ARC) {
        useReverse = true;
      }
    }

    if (useReverse) {
      const steer = clamp(Math.round((revDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
      const thr = Math.abs(revDiff) > 450 ? -Math.round(maxThrottle * 0.4) : -maxThrottle;
      return { steer, throttle: thr };
    }

    const d = fwdDiff;
    const steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
    const ad = Math.abs(d);
    let throttle = maxThrottle;
    if (ad > 1024) throttle = 0;
    else if (ad > 640) throttle = Math.round(maxThrottle * 0.25);
    else if (ad > 320) throttle = Math.round(maxThrottle * 0.65);
    if (distToWp < FP * 0.6) throttle = Math.min(throttle, Math.round(FP * 0.35));
    return { steer, throttle };
  }

  function updateMemory(o) {
    const aliveIds = new Set();
    for (const c of o.contacts) {
      aliveIds.add(c.id);
      const prev = MEMORY.get(c.id);
      MEMORY.set(c.id, { ...c, tick: o.tick });
      // Track stationary enemy engineer near objective/choke as potential mine zone
      if (c.kind === "engineer" && Math.abs(c.speed) < 600 && prev && distFP(prev.x, prev.y, c.x, c.y) < FP * 0.6) {
        if (!ENEMY_MINE_ZONES.some((z) => distFP(z.x, z.y, c.x, c.y) < FP * 2)) {
          ENEMY_MINE_ZONES.push({ x: c.x, y: c.y, tick: o.tick });
        }
      }
    }
    const aliveOwn = o.units.filter((u) => u.alive);
    for (const [id, m] of MEMORY) {
      if (aliveIds.has(id)) continue;
      if (o.tick - m.tick > 450) {
        MEMORY.delete(id);
        continue;
      }
      if (R.units[m.kind]?.hp >= (R.wreckSmoke?.minMaxHp ?? 70) && o.tick - m.tick <= 250) {
        const hasWreck = o.smokes.some((sm) => sm.side !== SIDE && distFP(sm.x, sm.y, m.x, m.y) < FP * 1.2);
        if (hasWreck) {
          MEMORY.delete(id);
          continue;
        }
      }
      if (o.tick - m.tick > 35 && (o.tick % 4 === (id & 3))) {
        let cleared = false;
        for (const u of aliveOwn) {
          const sp = R.units[u.kind];
          if (distFP(u.x, u.y, m.x, m.y) < sp.sensorRange * 0.8 && hasPointLOS(u, m.x, m.y, o.smokes)) {
            cleared = true;
            break;
          }
        }
        if (cleared) MEMORY.delete(id);
      }
    }
  }

  function scoreTargetForUnit(u, spec, c, aliveUnits, focusId) {
    const cs = R.units[c.kind];
    if (cs.air && !spec.gun.antiAir && !spec.gun.lockTicks && !spec.secondary?.antiAir) {
      return -1e9;
    }
    const d = distFP(u.x, u.y, c.x, c.y);
    let score = 0;

    if (spec.gun.mode === "direct") {
      if (d > spec.gun.maxRange * 1.15) score -= ((d - spec.gun.maxRange) / FP) * 5;
      if (spec.gun.minRange && d < spec.gun.minRange) score -= 500;
    } else if (spec.gun.mode === "indirect") {
      if (d < spec.gun.minRange || d > spec.gun.maxRange) return -1e8;
    }

    if (cs.air && (spec.gun.antiAir || spec.secondary?.antiAir)) {
      score += 240; // Kill drones ASAP to blind enemy missiles/artillery
    }
    if (u.kind === "apc" && c.kind === "mbt") {
      score -= 45;
    }

    const hpRemain = (c.hpFrac / FP) * cs.hp;
    score += (1 - c.hpFrac / FP) * 165;
    if (hpRemain <= spec.gun.damage) score += 145;

    const threatPri = { missile: 105, mbt: 95, artillery: 80, apc: 75, scout: 65, engineer: 55, drone: 75 };
    score += threatPri[c.kind] ?? 50;
    score -= (d / FP) * 2.2;
    if (c.id === focusId) score += 85;

    if (spec.gun.mode === "direct" && !spec.gun.lockTicks) {
      const chk = checkDirectShot(u, spec, c.x, c.y, aliveUnits);
      if (chk.clear) score += 310;
      else if (chk.friendlyBlocked) score -= 120;
      else score -= 420;
    }

    if (spec.gun.lockTicks && u.lockTarget === c.id) {
      score += 180 + u.lockTicks * 4;
    }

    if (spec.gun.mode === "indirect") {
      if (Math.abs(c.speed) < 800) score += 120;
      if (c.kind === "artillery" || c.kind === "missile" || c.kind === "apc") score += 60;
    }

    return score;
  }

  function pickObjectiveForUnit(u, o) {
    const objs = o.objectives || [];
    if (!objs.length) return CENTER_XY;
    const opensAt = R.objectives?.centreOpensAt ?? 0;

    let bestObj = null;
    let bestScore = -1e9;
    for (const ob of objs) {
      const isCentre = ob.x === CENTER_XY[0] && ob.y === CENTER_XY[1];
      const ticksUntilOpen = isCentre && o.tick < opensAt ? opensAt - o.tick : 0;
      const dTiles = distFP(u.x, u.y, ob.x, ob.y) / FP;
      const travelTicks = dTiles / Math.max(0.08, R.units[u.kind].maxSpeed / FP);

      let w = ob.weight;
      if (u.kind === "apc") w *= (R.units.apc.captureWeight ?? 2);
      if (ob.owner === SIDE && ob.state === "held") {
        w *= 0.25;
      } else if (ob.state === "contested") {
        w *= 1.4;
      } else if (ob.owner !== null && ob.owner !== SIDE) {
        w *= 1.5;
      }

      // Strongly prefer early flank objectives before centre opens at tick 500
      const waitPenalty = ticksUntilOpen > travelTicks ? (ticksUntilOpen - travelTicks) * 0.1 : 0;
      const s = (w * 42) / (8 + dTiles) - waitPenalty;
      if (s > bestScore) {
        bestScore = s;
        bestObj = ob;
      }
    }
    return bestObj ? [bestObj.x, bestObj.y] : CENTER_XY;
  }

  function checkArtilleryDodge(u, spec, o) {
    if (!o.incoming || !o.incoming.length) return null;
    const splashR = R.units.artillery?.gun?.splash ?? FP * 3;
    const dangerR = splashR + spec.radius + FP * 0.9;
    let worst = null, minD = Infinity;
    for (const inc of o.incoming) {
      if (inc.ticks > 30) continue;
      const d = distFP(u.x, u.y, inc.x, inc.y);
      if (d < dangerR && d < minD) {
        minD = d;
        worst = inc;
      }
    }
    if (!worst) return null;

    const awayAng = angleTo(worst.x, worst.y, u.x, u.y);
    let bestPt = null, bestScore = -1e9;
    for (const off of [0, 341, -341, 682, -682, 1024, -1024, 1536]) {
      const a = (awayAng + off) & MASK;
      const r = (a / FULL) * TWO_PI;
      const gx = u.x + Math.round(Math.cos(r) * FP * 6);
      const gy = u.y + Math.round(Math.sin(r) * FP * 6);
      const [cx, cy] = clampCoord(gx, gy);
      if (!spec.air && !clearGroundCorridor(u.x, u.y, cx, cy)) continue;
      const turnPen = Math.abs(angDiff(u.heading, a)) / FULL;
      const awayDist = distFP(cx, cy, worst.x, worst.y) / FP;
      const sc = awayDist - turnPen * 2.5;
      if (sc > bestScore) {
        bestScore = sc;
        bestPt = [cx, cy];
      }
    }
    return bestPt;
  }

  function findClearShotPosition(u, targetPos, aliveUnits, tick) {
    const cached = CLEAR_CACHE.get(u.id);
    if (cached && tick - cached.tick < 6 && cached.pt) return cached.pt;

    const spec = R.units[u.kind];
    const angToTgt = angleTo(u.x, u.y, targetPos[0], targetPos[1]);
    let bestPt = null, bestDist = Infinity;
    for (const sideAng of [1024, -1024, 682, -682]) {
      for (const tiles of [2.8, 5.0]) {
        const a = (angToTgt + sideAng) & MASK;
        const r = (a / FULL) * TWO_PI;
        const [px, py] = clampCoord(u.x + Math.round(Math.cos(r) * FP * tiles), u.y + Math.round(Math.sin(r) * FP * tiles));
        if (!clearGroundCorridor(u.x, u.y, px, py)) continue;
        const fake = { id: u.id, x: px, y: py };
        if (checkDirectShot(fake, spec, targetPos[0], targetPos[1], aliveUnits).clear) {
          const d = distFP(u.x, u.y, px, py);
          if (d < bestDist) {
            bestDist = d;
            bestPt = [px, py];
          }
        }
      }
    }
    CLEAR_CACHE.set(u.id, { tick, pt: bestPt });
    return bestPt;
  }

  globalThis.controller = {
    draft(h) {
      const d = h.draft;
      if (!d) return undefined;
      const budget = d.budget ?? 12;
      const roster = d.roster || [];
      const costs = d.costs || {};
      const ok = (arr) => {
        if (arr.length < (d.min ?? 3) || arr.length > (d.max ?? 5)) return false;
        if (!arr.every((k) => roster.includes(k))) return false;
        return arr.reduce((s, k) => s + (costs[k] ?? 99), 0) <= budget;
      };
      const candidates = [
        ["mbt", "mbt", "scout", "drone"],
        ["mbt", "apc", "scout", "drone"],
        ["mbt", "mbt", "scout", "scout"],
        ["mbt", "apc", "scout"],
      ];
      for (const c of candidates) {
        if (ok(c)) return c;
      }
      return undefined;
    },

    hello(h) {
      R = h.rules;
      M = h.map;
      SIDE = h.side;
      W = M.width;
      H = M.height;
      N = W * H;

      PASSABLE = new Uint8Array(N);
      CLEARANCE = new Uint8Array(N);
      MOVE_COST = new Int32Array(N);

      for (let i = 0; i < N; i++) {
        const spd = R.terrainSpeed[M.terrain[i]] ?? 0;
        if (spd > 0) {
          PASSABLE[i] = 1;
          MOVE_COST[i] = Math.max(20, Math.round((FP * 64) / spd));
        } else {
          PASSABLE[i] = 0;
          MOVE_COST[i] = 0;
        }
      }

      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          if (!PASSABLE[i]) continue;
          let adjBlocked = false;
          for (let k = 0; k < 8; k++) {
            const nx = x + DX8[k], ny = y + DY8[k];
            if (nx < 0 || ny < 0 || nx >= W || ny >= H || !PASSABLE[ny * W + nx]) {
              adjBlocked = true;
              break;
            }
          }
          CLEARANCE[i] = adjBlocked ? 1 : 2;
          if (adjBlocked) MOVE_COST[i] += 24;
        }
      }

      CENTER_XY = [Math.floor(W / 2) * FP + 32768, Math.floor(H / 2) * FP + 32768];
      SPAWN_ME = M.spawns[SIDE];
      SPAWN_EN = M.spawns[1 - SIDE];

      A_G = new Int32Array(N);
      A_PARENT = new Int32Array(N);
      A_STAMP = new Int32Array(N);
      A_CUR_STAMP = 1;
      HEAP_N = new Int32Array(N * 4);
      HEAP_F = new Int32Array(N * 4);
      BFS_Q = new Int32Array(N);

      computeComponents();

      OBJ_FLOWS = [];
      for (const ob of h.objectives || []) {
        OBJ_FLOWS.push({
          obj: ob,
          dist: buildDijkstra(ob.x >> FP_SHIFT, ob.y >> FP_SHIFT),
        });
      }
      HOME_FLOW = buildDijkstra(SPAWN_ME[0], SPAWN_ME[1]);
      ENEMY_FLOW = buildDijkstra(SPAWN_EN[0], SPAWN_EN[1]);

      MEMORY = new Map();
      BACKOFF = new Map();
      NAV_CACHE = new Map();
      CLEAR_CACHE = new Map();
      PREV_POS = new Map();
      LAST_SMOKE_TICK = -1000;
      LAST_MINE_POS = [];
      ENEMY_MINE_ZONES = [];
      FOCUS_TARGET_ID = 0;
      FOCUS_UNTIL = -1;
    },

    tick(o) {
      ASTAR_USED_THIS_TICK = false;
      updateMemory(o);
      const aliveUnits = o.units.filter((u) => u.alive);
      const enemiesLive = o.contacts;
      const enemiesAll = enemiesLive.length ? enemiesLive : Array.from(MEMORY.values());

      if (o.tick > FOCUS_UNTIL || !enemiesLive.some((c) => c.id === FOCUS_TARGET_ID)) {
        let bestFocus = 0, bestFScore = -1e9;
        for (const c of enemiesLive) {
          const cs = R.units[c.kind];
          let sc = (1 - c.hpFrac / FP) * 145 + (cs.air ? 105 : cs.hp * 0.4);
          if (c.kind === "missile" || c.kind === "mbt") sc += 65;
          if (sc > bestFScore) { bestFScore = sc; bestFocus = c.id; }
        }
        FOCUS_TARGET_ID = bestFocus;
        FOCUS_UNTIL = o.tick + 25;
      }

      const orders = [];
      const myHomeXY = [tileCenter(SPAWN_ME[0]), tileCenter(SPAWN_ME[1])];
      const enemyHomeXY = [tileCenter(SPAWN_EN[0]), tileCenter(SPAWN_EN[1])];
      const nearSpawn = (u) => distFP(u.x, u.y, myHomeXY[0], myHomeXY[1]) < FP * 8;

      // Nearest alive MBT/APC position (used to keep scout/drone tethered so they don't solo-feed early)
      const anchorUnits = aliveUnits.filter((u) => u.kind === "mbt" || u.kind === "apc");
      const nearestAnchor = (u) => {
        let best = null, bd = Infinity;
        for (const a of anchorUnits) {
          const d = distFP(u.x, u.y, a.x, a.y);
          if (d < bd) { bd = d; best = a; }
        }
        return [best, bd];
      };

      for (let ui = 0; ui < o.units.length; ui++) {
        const u = o.units[ui];
        if (!u.alive) continue;
        const spec = R.units[u.kind];
        const order = { id: u.id };

        let bestLive = null, bestLiveScore = -1e9;
        for (const c of enemiesLive) {
          const s = scoreTargetForUnit(u, spec, c, aliveUnits, FOCUS_TARGET_ID);
          if (s > bestLiveScore) { bestLiveScore = s; bestLive = c; }
        }
        if (bestLive && bestLiveScore < -1e7) bestLive = null;

        let bestMem = bestLive;
        if (!bestMem && enemiesAll.length) {
          let bms = -1e9;
          for (const c of enemiesAll) {
            const s = scoreTargetForUnit(u, spec, c, aliveUnits, FOCUS_TARGET_ID);
            if (s > bms) { bms = s; bestMem = c; }
          }
          if (bestMem && bms < -1e7) bestMem = null;
        }

        const target = bestLive ?? bestMem;
        const distTgt = target ? distFP(u.x, u.y, target.x, target.y) : Infinity;

        // Resupply only if safe & worthwhile (don't abandon winning objective as last unit)
        const onHeldObj = (o.objectives || []).some((ob) => distFP(u.x, u.y, ob.x, ob.y) <= ob.radius && ob.owner === SIDE);
        const needResupply =
          spec.ammo > 0 &&
          (u.ammo === 0 || (u.ammo <= 2 && distFP(u.x, u.y, myHomeXY[0], myHomeXY[1]) < FP * 20)) &&
          R.maxTicks - o.tick > 900 &&
          aliveUnits.length > 1 &&
          !(onHeldObj && o.score[SIDE] <= o.score[1 - SIDE] + 400);

        let goal = null;
        let allowReverse = false;
        let holdSteadyToFire = false;
        let maxThrottle = FP;

        const dodgeGoal = o.canMove ? checkArtilleryDodge(u, spec, o) : null;
        if (dodgeGoal) {
          goal = dodgeGoal;
        } else if (needResupply) {
          goal = myHomeXY;
        } else if (u.kind === "drone") {
          let nearestThreat = null, nd = Infinity;
          for (const c of enemiesAll) {
            const d = distFP(u.x, u.y, c.x, c.y);
            if (d < nd) { nd = d; nearestThreat = c; }
          }
          if (nearestThreat) {
            const cs = R.units[nearestThreat.kind];
            const dangerR = cs.gun?.antiAir
              ? cs.gun.maxRange + FP * 9
              : cs.secondary?.antiAir
              ? cs.secondary.maxRange + FP * 8
              : FP * 22;
            const idealR = Math.min(spec.sensorRange * 0.88, Math.max(dangerR, FP * 26));
            if (nd < idealR - FP * 2) {
              const ang = angleTo(nearestThreat.x, nearestThreat.y, u.x, u.y);
              const r = (ang / FULL) * TWO_PI;
              goal = clampCoord(u.x + Math.cos(r) * FP * 10, u.y + Math.sin(r) * FP * 10, FP * 2);
            } else if (nd > idealR + FP * 3) {
              goal = [nearestThreat.x, nearestThreat.y];
            } else {
              const tang = (angleTo(nearestThreat.x, nearestThreat.y, u.x, u.y) + 768) & MASK;
              const r = (tang / FULL) * TWO_PI;
              goal = clampCoord(u.x + Math.cos(r) * FP * 5, u.y + Math.sin(r) * FP * 5, FP * 2);
            }
          } else {
            // Sweep objectives cautiously ahead of our anchors (don't fly solo into enemy spawn!)
            const [anc, ancD] = nearestAnchor(u);
            const objs = o.objectives || [];
            if (anc && ancD > FP * 24 && o.tick < 900) {
              goal = [anc.x, anc.y];
            } else {
              const idx = (Math.floor(o.tick / 150) + u.id) % Math.max(1, objs.length);
              goal = objs.length ? [objs[idx].x, objs[idx].y] : enemyHomeXY;
            }
          }
          for (const sm of o.smokes) {
            if (distFP(u.x, u.y, sm.x, sm.y) < sm.radius + FP * 1.5) {
              const ang = angleTo(sm.x, sm.y, u.x, u.y);
              const r = (ang / FULL) * TWO_PI;
              goal = clampCoord(u.x + Math.cos(r) * FP * 6, u.y + Math.sin(r) * FP * 6, FP * 2);
              break;
            }
          }
        } else if (u.kind === "artillery") {
          if (target && distTgt < spec.gun.minRange + FP * 5) {
            const ang = angleTo(target.x, target.y, u.x, u.y);
            const r = (ang / FULL) * TWO_PI;
            goal = clampCoord(u.x + Math.cos(r) * FP * 10, u.y + Math.sin(r) * FP * 10);
          } else {
            const obj = pickObjectiveForUnit(u, o);
            const postX = Math.round(myHomeXY[0] * 0.72 + obj[0] * 0.28);
            const postY = Math.round(myHomeXY[1] * 0.72 + obj[1] * 0.28);
            const [nx, ny] = nearestPassableTile(postX >> FP_SHIFT, postY >> FP_SHIFT);
            goal = [tileCenter(nx), tileCenter(ny)];
            if (distFP(u.x, u.y, goal[0], goal[1]) < FP * 2) goal = null;
          }
        } else if (u.kind === "missile") {
          if (bestLive && distTgt >= spec.gun.minRange + FP * 2 && distTgt <= spec.gun.maxRange - FP * 2) {
            goal = null;
          } else if (target && distTgt < spec.gun.minRange + FP * 2) {
            const ang = angleTo(target.x, target.y, u.x, u.y);
            const r = (ang / FULL) * TWO_PI;
            goal = clampCoord(u.x + Math.cos(r) * FP * 8, u.y + Math.sin(r) * FP * 8);
          } else if (target) {
            goal = [target.x, target.y];
          } else {
            const obj = pickObjectiveForUnit(u, o);
            goal = [Math.round(myHomeXY[0] * 0.4 + obj[0] * 0.6), Math.round(myHomeXY[1] * 0.4 + obj[1] * 0.6)];
          }
        } else if (u.kind === "scout") {
          const obj = pickObjectiveForUnit(u, o);
          const [anc, ancD] = nearestAnchor(u);
          if (bestLive && bestLive.kind === "drone" && distTgt <= spec.gun.maxRange * 1.35) {
            // Hunt enemy drone if we aren't running point-blank into an enemy MBT
            const enemyMbtNear = enemiesLive.some((e) => e.kind === "mbt" && distFP(u.x, u.y, e.x, e.y) < FP * 14);
            if (enemyMbtNear && distTgt > spec.gun.maxRange) {
              goal = anc ? [anc.x, anc.y] : obj;
            } else {
              goal = distTgt > spec.gun.maxRange * 0.72 ? [bestLive.x, bestLive.y] : null;
            }
          } else if (bestLive && (bestLive.kind === "mbt" || bestLive.kind === "apc") && distTgt < FP * 15) {
            const ang = angleTo(bestLive.x, bestLive.y, u.x, u.y);
            const r = (ang / FULL) * TWO_PI;
            goal = clampCoord(u.x + Math.cos(r) * FP * 9, u.y + Math.sin(r) * FP * 9);
          } else if (bestLive && distTgt <= spec.gun.maxRange * 0.9 && !checkDirectShot(u, spec, bestLive.x, bestLive.y, aliveUnits).clear) {
            goal = findClearShotPosition(u, [bestLive.x, bestLive.y], aliveUnits, o.tick) ?? obj;
          } else if (anc && ancD > FP * 17 && distFP(u.x, u.y, obj[0], obj[1]) > FP * 8) {
            // Don't outrun MBTs into un-scouted center ambush; hover near objective or screen ahead of MBT
            goal = obj;
            if (distFP(anc.x, anc.y, obj[0], obj[1]) > FP * 18) {
              maxThrottle = Math.round(FP * 0.65);
            }
          } else {
            goal = obj;
          }
        } else if (u.kind === "apc") {
          const obj = pickObjectiveForUnit(u, o);
          if (bestLive && bestLive.kind === "drone" && distTgt <= spec.gun.maxRange * 1.3) {
            goal = distTgt > spec.gun.maxRange * 0.75 ? [bestLive.x, bestLive.y] : null;
          } else if (bestLive && bestLive.kind === "mbt" && distTgt < FP * 11) {
            goal = distFP(u.x, u.y, obj[0], obj[1]) < FP * 4.5 ? null : obj;
          } else {
            goal = obj;
          }
        } else if (u.kind === "engineer") {
          const obj = pickObjectiveForUnit(u, o);
          goal = distFP(u.x, u.y, obj[0], obj[1]) < FP * 2 ? null : obj;
        } else {
          // MBT
          const obj = pickObjectiveForUnit(u, o);
          if (bestLive) {
            const shotCheck = checkDirectShot(u, spec, bestLive.x, bestLive.y, aliveUnits);
            const effRange = effectiveDirectRange(u, spec, bestLive.x, bestLive.y);
            if (shotCheck.clear && distTgt <= effRange * 0.94) {
              if (distTgt < FP * 13 && (bestLive.kind === "mbt" || bestLive.kind === "apc")) {
                if (u.reload <= 10) {
                  holdSteadyToFire = true;
                  goal = null;
                } else {
                  const ang = angleTo(bestLive.x, bestLive.y, u.x, u.y);
                  const r = (ang / FULL) * TWO_PI;
                  goal = clampCoord(u.x + Math.cos(r) * FP * 5, u.y + Math.sin(r) * FP * 5);
                  allowReverse = true;
                }
              } else if (u.reload <= 14 || distTgt < effRange * 0.85) {
                holdSteadyToFire = true;
                goal = null;
                const onObj = (o.objectives || []).some((ob) => distFP(u.x, u.y, ob.x, ob.y) <= ob.radius);
                const enemyScoring = (o.objectives || []).some((ob) => ob.owner !== SIDE && ob.owner !== null);
                if (!onObj && enemyScoring && distTgt > FP * 19 && u.reload > 16) {
                  goal = obj;
                  holdSteadyToFire = false;
                }
              } else {
                goal = obj;
              }
            } else if (!shotCheck.clear && distTgt <= effRange) {
              goal = findClearShotPosition(u, [bestLive.x, bestLive.y], aliveUnits, o.tick) ?? [bestLive.x, bestLive.y];
            } else {
              goal = distTgt < FP * 36 ? [bestLive.x, bestLive.y] : obj;
            }
          } else if (bestMem) {
            const onObj = (o.objectives || []).some((ob) => distFP(u.x, u.y, ob.x, ob.y) <= ob.radius && (ob.owner !== SIDE || ob.state !== "held"));
            goal = onObj ? null : (o.tick - bestMem.tick < 220 ? [bestMem.x, bestMem.y] : obj);
          } else {
            goal = obj;
          }
        }

        if (o.canMove && goal && !spec.air && o.tick < 90 && nearSpawn(u)) {
          const myD = distFP(u.x, u.y, goal[0], goal[1]);
          let blockedByFrontAlly = false;
          for (const a of aliveUnits) {
            if (a.id === u.id || R.units[a.kind].air) continue;
            const d = distFP(u.x, u.y, a.x, a.y);
            if (d < FP * 2.4 && distFP(a.x, a.y, goal[0], goal[1]) < myD) {
              blockedByFrontAlly = true;
              break;
            }
          }
          if (blockedByFrontAlly) maxThrottle = Math.round(FP * 0.25);
        }

        let plannedSteer = 0;
        if (o.canMove) {
          if (holdSteadyToFire) {
            order.throttle = 0;
            if (u.reload > 8 && bestLive && u.kind === "mbt") {
              const thAng = angleTo(u.x, u.y, bestLive.x, bestLive.y);
              const dArmor = angDiff(u.heading, thAng);
              if (Math.abs(dArmor) > 256) {
                plannedSteer = clamp(Math.round((dArmor / spec.turnRate) * FP), -FP, FP);
                order.steer = plannedSteer;
              }
            }
          } else if (goal) {
            const wp = navigateTo(u, goal[0], goal[1], o.tick);
            const drv = driveSteer(u, spec, wp[0], wp[1], aliveUnits, o.tick, {
              allowReverse,
              threatPos: bestLive ? [bestLive.x, bestLive.y] : null,
              maxThrottle,
            });
            order.throttle = drv.throttle;
            order.steer = drv.steer;
            plannedSteer = drv.steer;
          } else {
            order.throttle = 0;
            if (bestLive && (u.kind === "mbt" || u.kind === "apc") && u.reload > 6) {
              const thAng = angleTo(u.x, u.y, bestLive.x, bestLive.y);
              const dArmor = angDiff(u.heading, thAng);
              if (Math.abs(dArmor) > 256) {
                plannedSteer = clamp(Math.round((dArmor / spec.turnRate) * FP), -FP, FP);
                order.steer = plannedSteer;
              }
            }
          }
        }

        if (spec.abilities) {
          if (
            u.charges.smoke > 0 &&
            o.tick - LAST_SMOKE_TICK > 180 &&
            bestLive &&
            distTgt < FP * 22 &&
            (u.hp < spec.hp * 0.7 || bestLive.kind === "missile" || enemiesLive.length >= 2)
          ) {
            order.ability = "smoke";
            LAST_SMOKE_TICK = o.tick;
          } else if (u.charges.mine > 0 && o.canMove && passableFP(u.x, u.y)) {
            const nearObj = (o.objectives || []).some((ob) => distFP(u.x, u.y, ob.x, ob.y) < ob.radius + FP * 2.5);
            const nearFordOrBridge = [3, 7].includes(terrainAtFP(u.x, u.y));
            const farFromOtherMines =
              !o.mines.some((m) => distFP(u.x, u.y, m.x, m.y) < FP * 2.4) &&
              !LAST_MINE_POS.some((m) => distFP(u.x, u.y, m[0], m[1]) < FP * 2.4);
            if ((nearObj || nearFordOrBridge) && farFromOtherMines) {
              order.ability = "mine";
              LAST_MINE_POS.push([u.x, u.y]);
            }
          }
        }

        if (spec.gun.lockTicks) {
          if (bestLive && distTgt >= spec.gun.minRange && distTgt <= spec.gun.maxRange) {
            order.target = bestLive.id;
            order.aimAt = [bestLive.x, bestLive.y];
            if (u.lockTarget === bestLive.id && u.lockTicks + 1 >= spec.gun.lockTicks && u.reload === 0 && u.ammo !== 0) {
              order.fire = true;
            }
          }
        } else if (spec.gun.mode === "direct") {
          if (bestLive) {
            const flight = Math.max(1, Math.round(distTgt / Math.max(1, spec.gun.shellSpeed)));
            const [px, py] = predictPos(bestLive, flight);
            order.aimAt = [px, py];

            const effRange = effectiveDirectRange(u, spec, px, py);
            const aimAng = angleTo(u.x, u.y, px, py);
            const slewDelta = clamp(angDiff(u.turret, aimAng), -spec.turretRate, spec.turretRate);
            const hullDelta = u.kind === "scout" && o.canMove ? Math.trunc((plannedSteer * spec.turnRate) / FP) : 0;
            const curAligned = Math.abs(angDiff(u.turret, aimAng)) <= Math.floor(spec.gun.aimTolerance);
            const postTurret = (u.turret + slewDelta + hullDelta) & MASK;
            const postAligned = Math.abs(angDiff(postTurret, aimAng)) <= Math.floor(spec.gun.aimTolerance);

            if (u.reload === 0 && u.ammo !== 0 && distTgt <= effRange && (curAligned || postAligned)) {
              const chk = checkDirectShot(u, spec, px, py, aliveUnits, bestLive.id);
              const tooMuchSpread = u.kind === "mbt" && distTgt > FP * 11 && (Math.abs(u.speed) > 1500 || plannedSteer !== 0) && !dodgeGoal;
              if (chk.clear && !tooMuchSpread) {
                order.fire = true;
              }
            }
          } else if (target) {
            order.aimAt = [target.x, target.y];
          }
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && u.ammo !== 0 && bestLive && distTgt >= spec.gun.minRange && distTgt <= spec.gun.maxRange) {
            const flight = Math.round(2 * R.tickHz + (distTgt / FP) * (R.tickHz * 0.05));
            const [px, py] = clampCoord(...predictPos(bestLive, flight));
            const safeSplash = (spec.gun.splash ?? FP * 3) + FP * 1.4;
            const friendlyNear = aliveUnits.some((f) => !R.units[f.kind].air && distFP(f.x, f.y, px, py) < safeSplash);
            const pd = distFP(u.x, u.y, px, py);
            if (!friendlyNear && pd >= spec.gun.minRange && pd <= spec.gun.maxRange) {
              order.fire = [px, py];
            }
          } else if (spec.secondary && bestLive && distTgt <= spec.secondary.maxRange && u.reload2 === 0) {
            const want = angleTo(u.x, u.y, bestLive.x, bestLive.y);
            const d = angDiff(u.heading, want);
            if (Math.abs(d) <= Math.floor(spec.secondary.aimTolerance)) {
              if (checkDirectShot(u, { ...spec, gun: spec.secondary }, bestLive.x, bestLive.y, aliveUnits, bestLive.id).clear) {
                order.fire = true;
              }
            } else if (o.canMove && !dodgeGoal) {
              order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
            }
          }
        } else if (spec.gun.mode === "none" && spec.secondary && bestLive && distTgt <= spec.secondary.maxRange && u.reload2 === 0) {
          const want = angleTo(u.x, u.y, bestLive.x, bestLive.y);
          const d = angDiff(u.heading, want);
          if (Math.abs(d) <= Math.floor(spec.secondary.aimTolerance)) {
            if (checkDirectShot(u, { ...spec, gun: spec.secondary }, bestLive.x, bestLive.y, aliveUnits, bestLive.id).clear) {
              order.fire = true;
            }
          } else if (o.canMove && !dodgeGoal) {
            order.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
          }
        }

        orders.push(order);
      }

      return { units: orders };
    },
  };
})();
