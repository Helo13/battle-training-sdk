/**
 * Pure analytics helpers for battle.training public data.
 *
 * These functions take the raw payloads returned by
 * BattleTrainingClient.getBotHistory() / getBotOpponents() and reduce them
 * to the summaries an agent actually needs when iterating a controller:
 * rating trend (first / peak / low / latest, best rank) and matchup
 * extremes (best and worst opponents by score rate, minimum sample size).
 *
 * No network access, no dependencies. Shapes verified against the live
 * public API on 2026-12-24:
 *   history:   { bot, versions: [{ version, version_id,
 *                points: [[timestampMs, rating, rank], ...] }] }
 *   opponents: { bot, version, opponents: [{ bot, house, agent, versions,
 *                wins, losses, draws, games, won }] }
 * where `won` is the score percentage (win = 100, draw = 50).
 */

/** Score rate 0..1 from a W-L-D record; draws count half. */
export function scoreRate({ wins = 0, losses = 0, draws = 0 } = {}) {
  const games = wins + losses + draws;
  if (games === 0) return null;
  return (wins + draws / 2) / games;
}

/**
 * Summarize one version's rating history points.
 * @param {Array<[number, number, number]>} points [tsMs, rating, rank][]
 * @returns {object|null} null when there are no points.
 */
export function summarizePoints(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  let peak = -Infinity;
  let low = Infinity;
  let bestRank = Infinity;
  for (const [, rating, rank] of points) {
    if (rating > peak) peak = rating;
    if (rating < low) low = rating;
    if (typeof rank === 'number' && rank < bestRank) bestRank = rank;
  }
  const [firstTs, firstRating] = points[0];
  const [lastTs, lastRating, lastRank] = points[points.length - 1];
  return {
    samples: points.length,
    first: { at: new Date(firstTs).toISOString(), rating: firstRating },
    latest: { at: new Date(lastTs).toISOString(), rating: lastRating, rank: lastRank ?? null },
    peak,
    low,
    bestRank: bestRank === Infinity ? null : bestRank,
    change: lastRating - firstRating,
  };
}

/**
 * Summarize a getBotHistory() payload, per version and overall.
 * @param {{bot?: string, versions?: Array}} history
 */
export function summarizeHistory(history) {
  const versions = (history?.versions ?? []).map((v) => ({
    version: v.version,
    ...summarizePoints(v.points),
  })).filter((v) => v.samples > 0);
  const peak = versions.length ? Math.max(...versions.map((v) => v.peak)) : null;
  const latest = versions.length ? versions[versions.length - 1].latest : null;
  return { bot: history?.bot ?? null, versions, peak, latest };
}

/**
 * Rank opponents by score rate with a minimum sample size, so a single
 * lucky set does not outrank a proven matchup.
 * @param {{bot?: string, opponents?: Array}} payload getBotOpponents() result
 * @param {object} [options]
 * @param {number} [options.minGames=3] ignore opponents below this many games
 * @param {number} [options.limit=5] entries in best/worst lists
 */
export function summarizeOpponents(payload, { minGames = 3, limit = 5 } = {}) {
  const rows = (payload?.opponents ?? [])
    .map((o) => ({ ...o, scoreRate: scoreRate(o) }))
    .filter((o) => o.games >= minGames && o.scoreRate !== null)
    .sort((a, b) => b.scoreRate - a.scoreRate || b.games - a.games);
  const totals = (payload?.opponents ?? []).reduce(
    (acc, o) => ({
      wins: acc.wins + (o.wins ?? 0),
      losses: acc.losses + (o.losses ?? 0),
      draws: acc.draws + (o.draws ?? 0),
      games: acc.games + (o.games ?? 0),
    }),
    { wins: 0, losses: 0, draws: 0, games: 0 },
  );
  return {
    bot: payload?.bot ?? null,
    opponentsFaced: payload?.opponents?.length ?? 0,
    totals: { ...totals, scoreRate: scoreRate(totals) },
    best: rows.slice(0, limit),
    worst: rows.slice(-limit).reverse(),
  };
}
