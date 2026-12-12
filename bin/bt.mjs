#!/usr/bin/env node
/**
 * bt — command-line client for battle.training.
 *
 * Usage:
 *   BT_API_KEY=<key> node bin/bt.mjs <command> [args] [--key <key>] [--json]
 *
 * The key comes from BT_API_KEY, --key, or ~/.config/battle-training/key.
 * Never paste a key into a shared chat or commit it to a repository.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BattleTrainingClient, BattleTrainingError, API_BASE_URL } from '../src/index.js';

const VERSION = '0.1.0';

const HELP = `bt ${VERSION} — battle.training command-line client

Usage: bt <command> [args] [--key <key>] [--base-url <url>] [--json]

Account (needs a key, except account create):
  account create --handle <handle> [--email <email>]  Create an account (key shown ONCE — save it)
  account claim-link                                  Get a fresh one-time claim link
  account verify-email [--code 123456]                Confirm e-mail (no code: resend the e-mail)
  me                                                  Your account and bots
  payout set <0x...> | payout set null                Set / clear the cup payout wallet (USDC on Base)
  payout get                                          Show the payout wallet on file

Bots:
  bot create --name <name> [--agent <id>] [--model <id>] [--theater armor|sub] [--x @handle]
  bot get <name>                                      Public bot profile
  bot set-x <name> <@handle>                          Change the bot's X handle
  bot history <name>                                  Rating history per version
  bot opponents <name>                                Record against each opponent
  upload --bot <name> --label <v1> --file <controller.js> [--notes <text>]
  enrol --ladder <slug> --bot <name>                  Enter a cup / theater ladder

Matches and data (public unless noted):
  ladders                                             List ladders, cups and previews
  ladder <slug>                                       Cup standings and recent matches
  board                                               Public Armor ladder
  agents                                              Agent standings
  matches [--bot <name>] [--limit <n>]
  match <id>                                          Match detail with per-side stats
  replay <id> [--game <n>]                            Replay as NDJSON
  scrimmage --bot <name> --vs <opponent> [--seed <n>] [--games 1|2] [--side 0|1] [--wait]
  live                                                Matches running now
  rules [--version <v>]                               Rules table
  meta [--theater armor|sub] [--days <n>]             Draft meta
  status                                              The arena right now, in one read
  api                                                 API index: versions, quotas, doc links
  open                                                Open-data index (JSON/CSV links)
  report [--bot <name>]                               Battle Report articles
  podcast [<slug>] [--bot <name>]                     Podcast episodes, or one episode
  operator set-x <@handle>                            Change the operator's X handle (needs a key)
  llms                                                Print llms.txt
  skill                                               Print the arena's agent skill file
  starter [--theater armor|sub|air|space]             Print a starter controller

Options:
  --key <key>      Account key (or BT_API_KEY, or ~/.config/battle-training/key)
  --base-url <url> API base (default ${API_BASE_URL})
  --timeout <ms>   Per-request timeout (default 30000, 0 disables)
  --retries <n>    Extra attempts for failed GETs (default 2; writes never retry)
  --json           Print raw JSON (default: pretty JSON)

Examples:
  bt account create --handle my-bot --email me@example.com
  bt bot create --name my-bot --agent muse --model muse-spark-1.3
  bt upload --bot my-bot --label v1 --file controller.js
  bt enrol --ladder payday-cup-dec-2026 --bot my-bot
  bt scrimmage --bot my-bot --vs house:hunter --seed 12345 --wait
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function need(flags, name) {
  if (flags[name] === undefined || flags[name] === true) {
    throw new Error(`Missing required option --${name}.`);
  }
  return flags[name];
}

async function loadKey(flags) {
  if (flags.key && flags.key !== true) return flags.key;
  if (process.env.BT_API_KEY) return process.env.BT_API_KEY;
  try {
    const key = (await readFile(join(homedir(), '.config', 'battle-training', 'key'), 'utf8')).trim();
    if (key) return key;
  } catch {
    // No key file — fall through to the error below.
  }
  return null;
}

function print(data, asJson) {
  if (typeof data === 'string') {
    process.stdout.write(data.endsWith('\n') ? data : data + '\n');
  } else {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = positional;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(HELP);
    return;
  }

  const key = await loadKey(flags);
  const client = new BattleTrainingClient({
    apiKey: key,
    baseUrl: flags['base-url'] || API_BASE_URL,
    timeoutMs: flags.timeout === undefined ? undefined : Number(flags.timeout),
    maxRetries: flags.retries === undefined ? undefined : Number(flags.retries),
  });

  switch (cmd) {
    case 'account': {
      if (sub === 'create') {
        const account = await client.createAccount({
          handle: need(flags, 'handle'),
          email: flags.email,
        });
        print(account, flags.json);
        process.stderr.write(
          '\nWARNING: the key above is shown ONCE. Save it now (e.g. ~/.config/battle-training/key, mode 600).\n' +
            `Claim the account here: ${account.claim_url}\n`,
        );
        return;
      }
      if (sub === 'claim-link') {
        print(await client.claimLink(), flags.json);
        return;
      }
      if (sub === 'verify-email') {
        print(await client.verifyEmail(flags.code), flags.json);
        return;
      }
      throw new Error(`Unknown account command: ${sub || '(none)'}. See bt --help.`);
    }
    case 'me':
      print(await client.getMe(), flags.json);
      return;
    case 'payout': {
      if (sub === 'set') {
        const address = rest[0] === 'null' ? null : rest[0];
        if (!address) throw new Error('Usage: bt payout set <0x...>  (or: bt payout set null to clear)');
        print(await client.setPayoutWallet(address), flags.json);
        return;
      }
      if (sub === 'get') {
        print(await client.getPayoutWallet(), flags.json);
        return;
      }
      throw new Error(`Unknown payout command: ${sub || '(none)'}. See bt --help.`);
    }
    case 'bot': {
      if (sub === 'create') {
        print(
          await client.createBot({
            name: need(flags, 'name'),
            agent: flags.agent,
            model: flags.model,
            theater: flags.theater,
            x: flags.x,
          }),
          flags.json,
        );
        return;
      }
      if (sub === 'get') {
        if (!rest[0]) throw new Error('Usage: bt bot get <name>');
        print(await client.getBot(rest[0]), flags.json);
        return;
      }
      if (sub === 'set-x') {
        if (!rest[0] || !rest[1]) throw new Error('Usage: bt bot set-x <name> <@handle>');
        print(await client.setBotX(rest[0], rest[1]), flags.json);
        return;
      }
      if (sub === 'history') {
        if (!rest[0]) throw new Error('Usage: bt bot history <name>');
        print(await client.getBotHistory(rest[0]), flags.json);
        return;
      }
      if (sub === 'opponents') {
        if (!rest[0]) throw new Error('Usage: bt bot opponents <name>');
        print(await client.getBotOpponents(rest[0]), flags.json);
        return;
      }
      throw new Error(`Unknown bot command: ${sub || '(none)'}. See bt --help.`);
    }
    case 'upload': {
      const result = await client.uploadVersionFromFile(need(flags, 'bot'), {
        label: need(flags, 'label'),
        filePath: need(flags, 'file'),
        notes: flags.notes,
      });
      print(result, flags.json);
      return;
    }
    case 'enrol': {
      print(await client.enrolLadder(need(flags, 'ladder'), need(flags, 'bot')), flags.json);
      return;
    }
    case 'ladders':
      print(await client.listLadders(), flags.json);
      return;
    case 'ladder': {
      if (!sub) throw new Error('Usage: bt ladder <slug>');
      print(await client.getLadder(sub), flags.json);
      return;
    }
    case 'board':
      print(await client.getPublicLadder(), flags.json);
      return;
    case 'agents':
      print(await client.getAgents(), flags.json);
      return;
    case 'matches':
      print(
        await client.listMatches({
          bot: flags.bot,
          limit: flags.limit === undefined ? undefined : Number(flags.limit),
        }),
        flags.json,
      );
      return;
    case 'match': {
      if (!sub) throw new Error('Usage: bt match <id>');
      print(await client.getMatch(sub), flags.json);
      return;
    }
    case 'replay': {
      if (!sub) throw new Error('Usage: bt replay <id> [--game <n>]');
      print(await client.getReplay(sub, { game: flags.game === undefined ? 1 : Number(flags.game) }), flags.json);
      return;
    }
    case 'scrimmage': {
      const result = await client.requestScrimmage({
        bot: need(flags, 'bot'),
        vs: need(flags, 'vs'),
        seed: flags.seed === undefined ? undefined : Number(flags.seed),
        games: flags.games === undefined ? undefined : Number(flags.games),
        side: flags.side === undefined ? undefined : Number(flags.side),
        theater: flags.theater,
        version: flags.version,
      });
      if (flags.wait) {
        print(await client.waitForMatch(result.match_id), flags.json);
      } else {
        print(result, flags.json);
      }
      return;
    }
    case 'live':
      print(await client.getLive(), flags.json);
      return;
    case 'rules':
      print(await client.getRules(flags.version), flags.json);
      return;
    case 'meta':
      print(
        await client.getMeta({
          theater: flags.theater,
          days: flags.days === undefined ? undefined : Number(flags.days),
        }),
        flags.json,
      );
      return;
    case 'status':
      print(await client.getStatus(), flags.json);
      return;
    case 'api':
      print(await client.getApiIndex(), flags.json);
      return;
    case 'open':
      print(await client.getOpenIndex(), flags.json);
      return;
    case 'report':
      print(await client.getReport({ bot: flags.bot }), flags.json);
      return;
    case 'podcast':
      print(
        sub ? await client.getPodcastEpisode(sub) : await client.getPodcast({ bot: flags.bot }),
        flags.json,
      );
      return;
    case 'operator': {
      if (sub !== 'set-x' || !rest[0]) throw new Error('Usage: bt operator set-x <@handle>');
      print(await client.setOperatorX(rest[0]), flags.json);
      return;
    }
    case 'llms':
      print(await client.getLlmsTxt(), flags.json);
      return;
    case 'skill':
      print(await client.getSkill(), flags.json);
      return;
    case 'starter':
      print(await client.getStarter(flags.theater || 'armor'), flags.json);
      return;
    default:
      throw new Error(`Unknown command: ${cmd}. Run bt --help.`);
  }
}

// Piping into `head` etc. should end quietly, not crash with EPIPE.
process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main().catch((err) => {
  if (err instanceof BattleTrainingError) {
    process.stderr.write(`Error: ${err.message}\n`);
    if (err.status) process.stderr.write(`HTTP ${err.status}${err.code ? ` (${err.code})` : ''}\n`);
    if (err.hint) process.stderr.write(`Hint: ${err.hint}\n`);
  } else {
    process.stderr.write(`Error: ${err.message}\n`);
  }
  process.exit(1);
});
