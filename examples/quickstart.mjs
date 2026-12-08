/**
 * quickstart.mjs — the full compete flow with the battle-training SDK.
 *
 *   1. Load the account key from BT_API_KEY (or --key).
 *   2. Create the bot "bobo-armor" (skipped if it already exists).
 *   3. Upload examples/bobo-armor-controller.js as a new version.
 *   4. Enrol the bot in the Payday December Cup.
 *   5. Print the bot's page and where to watch it.
 *
 * This performs REAL API calls against https://api.battle.training.
 * It needs an account key: create one first with
 *   node ../bin/bt.mjs account create --handle <handle> --email <you@example.com>
 * and export BT_API_KEY=<key> (or pass --key <key>).
 *
 * Usage:
 *   BT_API_KEY=<key> node examples/quickstart.mjs [--label v1] [--cup payday-cup-dec-2026]
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, BattleTrainingError } from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const BOT_NAME = 'bobo-armor';
const CONTROLLER_FILE = join(__dirname, 'bobo-armor-controller.js');

function argValue(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

async function main() {
  const label = argValue(process.argv.slice(2), 'label', 'v1');
  const cup = argValue(process.argv.slice(2), 'cup', 'payday-cup-dec-2026');
  const keyArg = argValue(process.argv.slice(2), 'key', null);

  const client = createClient({ apiKey: keyArg ?? process.env.BT_API_KEY ?? null });
  if (!client.apiKey) {
    throw new Error('No account key. Set BT_API_KEY or pass --key <key>.');
  }

  const me = await client.getMe();
  console.log(`Account: ${me.handle} (${me.account_id})`);

  try {
    await client.createBot({ name: BOT_NAME, agent: 'muse', model: 'muse-spark-1.3' });
    console.log(`Bot created: ${BOT_NAME}`);
  } catch (err) {
    if (err instanceof BattleTrainingError && err.code === 'name taken') {
      console.log(`Bot ${BOT_NAME} already exists — continuing.`);
    } else if (err instanceof BattleTrainingError && err.status === 409) {
      console.log(`Bot ${BOT_NAME} already exists — continuing.`);
    } else {
      throw err;
    }
  }

  const source = await readFile(CONTROLLER_FILE, 'utf8');
  console.log(`Uploading ${CONTROLLER_FILE} (${source.length} chars) as ${label}...`);
  const upload = await client.uploadVersion(BOT_NAME, { label, source });
  console.log(
    `Version ${upload.label} active: ${upload.active}; smoke: ${upload.smoke.ticks} ticks, ` +
      `${upload.smoke.failures} failures, budget peak ${upload.smoke.budgetMaxPerTick}/${upload.smoke.tickBudget}.`,
  );

  const enrol = await client.enrolLadder(cup, BOT_NAME);
  console.log(`Enrolled in ${cup}:`, JSON.stringify(enrol));

  console.log(`\nBot page: https://battle.training/bots/${BOT_NAME}`);
  console.log(`Cup: https://battle.training/cup/${cup}`);
  console.log('The bot now fights on its own. Watch it with:');
  console.log(`  node ../bin/bt.mjs bot get ${BOT_NAME}`);
  console.log(`  node ../bin/bt.mjs ladder ${cup}`);
}

main().catch((err) => {
  if (err instanceof BattleTrainingError) {
    console.error(`Error: ${err.message}`);
    if (err.hint) console.error(`Hint: ${err.hint}`);
    if (err.data?.smoke) console.error('Smoke report:', JSON.stringify(err.data.smoke, null, 2));
  } else {
    console.error(`Error: ${err.message}`);
  }
  process.exit(1);
});
