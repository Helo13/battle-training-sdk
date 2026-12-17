/**
 * Human-readable table formatters for the bt CLI.
 *
 * Every command prints pretty JSON by default, which is great for piping
 * into jq and painful for eyeballing standings in a terminal. These pure
 * functions turn the documented API shapes (see the typedefs in
 * src/index.js) into aligned plain-text tables. They never throw on
 * partial data: missing fields render as "-", empty lists render as a
 * single "(no rows)" line.
 *
 * Used by `bt board --table`, `bt ladder <slug> --table`,
 * `bt matches --table` and `bt bot opponents <name> --table`.
 */

const MISSING = '-';

/** Render a cell value; null/undefined/'' become "-". */
function cell(value) {
  if (value === null || value === undefined || value === '') return MISSING;
  return String(value);
}

/** Render a number with fixed decimals when finite, else "-". */
function num(value, digits = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : MISSING;
}

/**
 * Align rows of string cells into a table. `align` is one entry per
 * column: 'l' (default) or 'r' for right-aligned numbers.
 */
function table(headers, rows, align = []) {
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => row[i].length)),
  );
  const render = (row) =>
    row
      .map((value, i) => (align[i] === 'r' ? value.padStart(widths[i]) : value.padEnd(widths[i])))
      .join('  ')
      .trimEnd();
  const lines = [render(headers), widths.map((w) => '-'.repeat(w)).join('  ')];
  if (rows.length === 0) {
    lines.push('(no rows)');
  } else {
    for (const row of rows) lines.push(render(row));
  }
  return lines.join('\n');
}

/** Bot display name with the house-bot marker, e.g. "house-starter*". */
function botName(entry) {
  const name = cell(entry?.bot ?? entry?.name);
  return entry?.house ? `${name}*` : name;
}

/** "W-L-D" record from wins/losses/draws, "-" when any part is missing. */
function record(entry) {
  const { wins, losses, draws } = entry ?? {};
  if ([wins, losses, draws].some((v) => typeof v !== 'number')) return MISSING;
  return `${wins}-${losses}-${draws}`;
}

/**
 * Ladder standings (public board `entries`, cup `standings`).
 * Accepts the entry array directly, or the whole API payload object.
 *
 * @param {Array<object>|object} input  LadderEntry[] or { entries } / { standings }.
 * @returns {string} Aligned table; house bots are marked with "*".
 */
export function formatLadderTable(input) {
  const entries = Array.isArray(input) ? input : (input?.entries ?? input?.standings ?? []);
  const rows = entries.map((entry, i) => [
    cell(entry?.rank ?? i + 1),
    botName(entry),
    cell(entry?.version),
    cell(entry?.handle),
    num(entry?.score),
    entry?.rating === undefined || entry?.rating === null
      ? MISSING
      : `${num(entry.rating)}±${num(entry.rd)}`,
    record(entry),
    num(entry?.games),
    cell(entry?.agent),
  ]);
  const out = table(
    ['#', 'BOT', 'VERSION', 'HANDLE', 'SCORE', 'RATING', 'W-L-D', 'GAMES', 'AGENT'],
    rows,
    ['r', 'l', 'l', 'l', 'r', 'r', 'r', 'r', 'l'],
  );
  return entries.some((entry) => entry?.house) ? `${out}\n* house bot` : out;
}

/** Short UTC timestamp from epoch ms, "-" when absent/invalid. */
function when(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return MISSING;
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Recent matches (`matches` payload or a ladder's `recent` list).
 * Accepts the match array directly, or the whole API payload object.
 *
 * @param {Array<object>|object} input  Match[] or { matches } / { recent }.
 * @returns {string} Aligned table; the winner's name is marked with ">".
 */
export function formatMatchesTable(input) {
  const matches = Array.isArray(input) ? input : (input?.matches ?? input?.recent ?? []);
  const rows = matches.map((match) => {
    const a = botName(match?.a);
    const b = botName(match?.b);
    const versus =
      match?.winner === 0 ? `> ${a} vs ${b}` : match?.winner === 1 ? `${a} vs ${b} <` : `${a} vs ${b}`;
    const score = Array.isArray(match?.score) ? match.score.map((s) => num(s)).join('-') : MISSING;
    return [
      when(match?.finished_at ?? match?.created_at),
      cell(match?.ladder),
      versus,
      cell(match?.reason),
      score,
      cell(match?.id),
    ];
  });
  return table(['FINISHED (UTC)', 'LADDER', 'MATCH', 'RESULT', 'SCORE', 'ID'], rows, [
    'l',
    'l',
    'l',
    'l',
    'r',
    'l',
  ]);
}

/**
 * Per-opponent record for one bot (`opponents` payload).
 * Accepts the opponent array directly, or the whole API payload object.
 * `won` is the API's score percentage (a draw counts as half).
 *
 * @param {Array<object>|object} input  Opponent[] or { opponents }.
 * @returns {string} Aligned table; house bots are marked with "*".
 */
export function formatOpponentsTable(input) {
  const opponents = Array.isArray(input) ? input : (input?.opponents ?? []);
  const rows = opponents.map((opponent) => [
    botName(opponent),
    cell(opponent?.agent),
    record(opponent),
    num(opponent?.games),
    opponent?.won === undefined || opponent?.won === null ? MISSING : `${num(opponent.won, 1)}%`,
    Array.isArray(opponent?.versions) && opponent.versions.length
      ? opponent.versions.join(', ')
      : MISSING,
  ]);
  const out = table(['OPPONENT', 'AGENT', 'W-L-D', 'GAMES', 'WON', 'VERSIONS'], rows, [
    'l',
    'l',
    'r',
    'r',
    'r',
    'l',
  ]);
  return opponents.some((opponent) => opponent?.house) ? `${out}\n* house bot` : out;
}
