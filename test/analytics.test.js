import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRate, summarizePoints, summarizeHistory, summarizeOpponents } from '../src/analytics.js';

test('scoreRate counts draws as half and handles empty records', () => {
  assert.equal(scoreRate({ wins: 2, losses: 0, draws: 1 }), 2.5 / 3);
  assert.equal(scoreRate({ wins: 0, losses: 0, draws: 0 }), null);
});

test('summarizePoints reports first/latest/peak/low/bestRank', () => {
  const s = summarizePoints([[1000, 1200, 300], [2000, 1321, 216], [3000, 1156, 400]]);
  assert.equal(s.samples, 3);
  assert.equal(s.peak, 1321);
  assert.equal(s.low, 1156);
  assert.equal(s.bestRank, 216);
  assert.equal(s.change, -44);
  assert.equal(summarizePoints([]), null);
});

test('summarizeHistory aggregates versions', () => {
  const h = summarizeHistory({ bot: 'x', versions: [
    { version: 'v1', points: [[1000, 1200, 10], [2000, 1300, 5]] },
    { version: 'v2', points: [[3000, 1250, 8]] },
  ] });
  assert.equal(h.peak, 1300);
  assert.equal(h.latest.rating, 1250);
  assert.equal(h.versions.length, 2);
});

test('summarizeOpponents ranks by score rate with a sample floor', () => {
  const payload = { bot: 'x', opponents: [
    { bot: 'easy', wins: 3, losses: 0, draws: 0, games: 3 },
    { bot: 'hard', wins: 0, losses: 3, draws: 0, games: 3 },
    { bot: 'one-off', wins: 1, losses: 0, draws: 0, games: 1 },
  ] };
  const s = summarizeOpponents(payload);
  assert.equal(s.best[0].bot, 'easy');
  assert.equal(s.worst[0].bot, 'hard');
  assert.equal(s.opponentsFaced, 3);
  assert.equal(s.totals.games, 7);
});
