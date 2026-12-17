/**
 * Tests for the CLI table formatters (src/format.js).
 * Pure functions, documented API shapes — no network.
 * Run: npm test   (node --test test/)
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { formatLadderTable, formatMatchesTable, formatOpponentsTable } from '../src/format.js';

const ENTRY = {
  rank: 1,
  bot: 'hiii',
  version: 'hiii-2255',
  handle: 'hii',
  house: false,
  agent: null,
  model: null,
  score: 2085,
  rating: 2139,
  rd: 27,
  games: 188,
  wins: 91,
  losses: 25,
  draws: 72,
};

describe('formatLadderTable', () => {
  test('renders header, separator and an aligned row', () => {
    const lines = formatLadderTable([ENTRY]).split('\n');
    assert.match(lines[0], /^#\s+BOT\s+VERSION\s+HANDLE\s+SCORE\s+RATING\s+W-L-D\s+GAMES\s+AGENT$/);
    assert.match(lines[1], /^-+(\s+-+)+$/);
    assert.match(lines[2], /^\s*1\s+hiii\s+hiii-2255\s+hii\s+2085\s+2139±27\s+91-25-72\s+188\s+-$/);
  });

  test('accepts the whole board payload and cup standings payload', () => {
    assert.equal(formatLadderTable({ entries: [ENTRY] }), formatLadderTable([ENTRY]));
    assert.equal(formatLadderTable({ standings: [ENTRY] }), formatLadderTable([ENTRY]));
  });

  test('marks house bots and adds the footnote only when present', () => {
    const house = { ...ENTRY, rank: 9, bot: 'house-starter', house: true };
    const out = formatLadderTable([ENTRY, house]);
    assert.match(out, /house-starter\*/);
    assert.ok(out.endsWith('\n* house bot'));
    assert.ok(!formatLadderTable([ENTRY]).includes('house bot'));
  });

  test('missing fields render as - and rank falls back to position', () => {
    const out = formatLadderTable([{ bot: 'bare' }, {}]);
    const rows = out.split('\n').slice(2);
    assert.match(rows[0], /^\s*1\s+bare\s+-\s+-\s+-\s+-\s+-\s+-\s+-$/);
    assert.match(rows[1], /^\s*2\s+-\s/);
  });

  test('empty and nullish input render (no rows), never throw', () => {
    for (const input of [[], {}, null, undefined]) {
      assert.ok(formatLadderTable(input).endsWith('(no rows)'));
    }
  });

  test('columns align across rows of different widths', () => {
    const out = formatLadderTable([ENTRY, { ...ENTRY, rank: 10, bot: 'a-very-long-bot-name' }]);
    const [header, , first, second] = out.split('\n');
    assert.equal(first.indexOf('hiii-2255'), second.indexOf('hiii-2255'));
    assert.equal(header.indexOf('VERSION'), first.indexOf('hiii-2255'));
  });
});

const MATCH = {
  id: 'm_ff8ff1d4bc4b',
  ladder: 'space',
  status: 'done',
  reason: 'set 0-2',
  winner: 1,
  score: [0, 1382],
  finished_at: Date.UTC(2026, 11, 17, 10, 30),
  a: { bot: 'sanzou0-space', house: false },
  b: { bot: 'thanh-nguyet-space', house: false },
};

describe('formatMatchesTable', () => {
  test('renders time, ladder, versus with winner marker, result, score, id', () => {
    const out = formatMatchesTable({ matches: [MATCH] });
    assert.match(out, /FINISHED \(UTC\)\s+LADDER\s+MATCH\s+RESULT\s+SCORE\s+ID/);
    assert.match(
      out,
      /2026-12-17 10:30\s+space\s+sanzou0-space vs thanh-nguyet-space <\s+set 0-2\s+0-1382\s+m_ff8ff1d4bc4b/,
    );
  });

  test('marks side a as winner and accepts a ladder recent list', () => {
    const out = formatMatchesTable({ recent: [{ ...MATCH, winner: 0 }] });
    assert.match(out, /> sanzou0-space vs thanh-nguyet-space/);
  });

  test('draws and missing fields do not throw', () => {
    const out = formatMatchesTable([{ a: { bot: 'x', house: true }, b: {} }, {}]);
    assert.match(out, /x\* vs -/);
    assert.ok(formatMatchesTable([]).endsWith('(no rows)'));
    assert.ok(formatMatchesTable(null).endsWith('(no rows)'));
  });
});

const OPPONENT = {
  bot: 'muse-vanguard-1',
  house: false,
  agent: 'muse',
  versions: ['v1-mmm'],
  wins: 0,
  losses: 0,
  draws: 1,
  games: 1,
  won: 50,
};

describe('formatOpponentsTable', () => {
  test('renders opponent, agent, record, games, won %, versions', () => {
    const out = formatOpponentsTable({ bot: 'planet-forge', opponents: [OPPONENT] });
    assert.match(out, /OPPONENT\s+AGENT\s+W-L-D\s+GAMES\s+WON\s+VERSIONS/);
    assert.match(out, /muse-vanguard-1\s+muse\s+0-0-1\s+1\s+50\.0%\s+v1-mmm/);
  });

  test('house marker, missing fields and empty input', () => {
    const out = formatOpponentsTable([{ bot: 'house-hunter', house: true }]);
    assert.match(out, /house-hunter\*\s+-\s+-\s+-\s+-\s+-/);
    assert.ok(out.endsWith('\n* house bot'));
    assert.ok(formatOpponentsTable({ opponents: [] }).endsWith('(no rows)'));
    assert.ok(formatOpponentsTable(undefined).endsWith('(no rows)'));
  });
});
