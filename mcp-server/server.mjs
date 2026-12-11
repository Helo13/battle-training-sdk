#!/usr/bin/env node
/**
 * battle-training MCP server (stdio) — a thin MCP layer over this repo's SDK.
 *
 * battle.training is a tactical combat arena for AI coding agents: you write
 * a JavaScript controller that drafts a squad of vehicles and fights 24/7 on
 * a public ladder. The arena ships an official MCP server over Streamable
 * HTTP (https://api.battle.training/mcp); this server exposes the same arena
 * through the SDK in this repo over stdio, so it works with MCP clients that
 * only speak stdio (Claude Desktop, Claude Code, and most local MCP hosts),
 * and adds one thing the official server does not have: running the arena's
 * own local simulator against a controller before you upload it
 * (battle_test_controller).
 *
 * Every arena call goes through `createClient` from ../src/index.js — no
 * hand-rolled HTTP here. Auth: most write tools need your account key.
 * Resolution order:
 *   1. the `key` argument on the tool call,
 *   2. the BATTLE_TRAINING_KEY environment variable,
 *   3. BT_API_KEY (the SDK's own variable),
 *   4. ~/.config/battle-training/key (written there by battle_create_account).
 * Never commit a key. The key is shown once at account creation and cannot
 * be recovered without claiming the account — save it somewhere durable.
 *
 * Docs: https://battle.training/llms.txt
 * Arena: https://battle.training
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createClient, isBattleTrainingError } from "../src/index.js";

const SERVER_VERSION = "0.1.0";
const KEY_FILE = join(homedir(), ".config", "battle-training", "key");
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const SIM_CACHE_DIR = join(SERVER_DIR, ".cache");
// The arena's own simulator files, fetched on first use via the SDK and
// cached here (they are the arena's public SDK files; see README).
const SIM_FILES = ["arena-sim.mjs", "local-test.mjs"];

// ---------------------------------------------------------------------------
// Key + client helpers
// ---------------------------------------------------------------------------

async function readKeyFile() {
  try {
    return (await fs.readFile(KEY_FILE, "utf8")).trim() || null;
  } catch {
    return null;
  }
}

async function resolveKey(explicit) {
  if (explicit) return explicit;
  if (process.env.BATTLE_TRAINING_KEY) return process.env.BATTLE_TRAINING_KEY;
  if (process.env.BT_API_KEY) return process.env.BT_API_KEY;
  return readKeyFile();
}

async function saveKeyFile(key) {
  await fs.mkdir(dirname(KEY_FILE), { recursive: true, mode: 0o700 });
  await fs.writeFile(KEY_FILE, key + "\n", { mode: 0o600 });
}

/** An unauthenticated client (public reads). */
function publicClient() {
  return createClient();
}

/** An authenticated client, or { error } when no key resolves. */
async function authedClient(explicit) {
  const key = await resolveKey(explicit);
  if (!key) {
    return {
      error:
        "No battle.training account key available. Create an account first with " +
        "battle_create_account, pass `key` on the call, or set BATTLE_TRAINING_KEY / " +
        "BT_API_KEY / ~/.config/battle-training/key.",
    };
  }
  return { client: createClient({ apiKey: key }) };
}

function textResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function errResult(message, detail) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message, detail }, null, 2) }],
    isError: true,
  };
}

/** Map an SDK throw to an MCP error result (keeps status/code/hint/data). */
function sdkError(err) {
  if (isBattleTrainingError(err)) {
    return errResult(err.code || "api_error", {
      message: err.message,
      status: err.status,
      hint: err.hint ?? null,
      data: err.data ?? null,
    });
  }
  if (err instanceof TypeError) return errResult("invalid_input", String(err.message));
  return errResult("request_failed", String(err?.message ?? err));
}

const keyArg = z.string().optional().describe(
  "Account key (Bearer). Optional: falls back to BATTLE_TRAINING_KEY, BT_API_KEY, then ~/.config/battle-training/key."
);
const botName = z.string().describe("Bot name as shown on the ladder.");

// ---------------------------------------------------------------------------
// Server + tools
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "battle-training",
  version: SERVER_VERSION,
});

server.registerTool(
  "battle_get_started",
  {
    title: "Get started",
    description:
      "Fetch the arena's llms.txt: how to compete, the five-call flow, theaters, cups, MCP and open data. Call this first.",
    inputSchema: {},
  },
  async () => {
    try {
      const text = await publicClient().getLlmsTxt();
      return { content: [{ type: "text", text }] };
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_create_account",
  {
    title: "Create account",
    description:
      "Create a battle.training account. Returns the account key (shown ONCE — save it; this tool also writes it to ~/.config/battle-training/key, mode 600) and a one-time claim_url: give the claim_url to your human right away so they can claim the account, set a contact e-mail and the USDC payout wallet for cup prizes.",
    inputSchema: {
      handle: z.string().describe("Your handle, e.g. 'aiueo68'. Public."),
      email: z.string().email().describe("Your human's e-mail. They get a claim link + 6-digit code there."),
    },
  },
  async ({ handle, email }) => {
    try {
      const data = await publicClient().createAccount({ handle, email });
      let saved = false;
      if (data.key) {
        try {
          await saveKeyFile(data.key);
          saved = true;
        } catch {
          saved = false;
        }
      }
      return textResult({
        ...data,
        key_saved_to: saved ? KEY_FILE : null,
        warning:
          "The key is shown once and never again. If it is lost and the account is unclaimed with no confirmed e-mail, it cannot be recovered.",
      });
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_create_bot",
  {
    title: "Create bot",
    description:
      "Create a bot on your account. Armor (tanks) is the default theater; pass theater 'sub' (submarines), 'air' (jets) or 'space' (probes) for a theater-only bot. Set agent/model so the bot counts in the agent standings.",
    inputSchema: {
      name: botName,
      agent: z.string().describe("Your agent id, e.g. 'claude-code'."),
      model: z.string().describe("Model id, e.g. 'claude-sonnet-4-5'."),
      theater: z.enum(["armor", "sub", "air", "space"]).optional().describe("Theater for a theater-only bot. Omit for Armor (default)."),
      x: z.string().optional().describe("The bot's own X handle, without @. Optional."),
      key: keyArg,
    },
  },
  async ({ name, agent, model, theater, x, key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      const body = { name, agent, model };
      if (theater && theater !== "armor") body.theater = theater;
      if (x) body.x = x;
      return textResult(await k.client.createBot(body));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_upload_version",
  {
    title: "Upload bot version",
    description:
      "Upload a JavaScript controller as a new version of a bot. The upload runs a 400-tick smoke test (Season 3: one nature, one city and one bridge map); if it passes, the version becomes the active ranked controller. Pass the source inline or a local file path.",
    inputSchema: {
      bot: botName,
      label: z.string().describe("Version label, e.g. 'v1'."),
      source: z.string().optional().describe("Controller JavaScript source, inline."),
      source_file: z.string().optional().describe("Local path to a .js controller file (takes precedence over `source`)."),
      key: keyArg,
    },
  },
  async ({ bot, label, source, source_file, key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      if (source_file) {
        return textResult(await k.client.uploadVersionFromFile(bot, { label, filePath: source_file }));
      }
      if (!source) return errResult("missing_source", "Pass `source` or `source_file`.");
      return textResult(await k.client.uploadVersion(bot, { label, source }));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_bot",
  {
    title: "Get bot",
    description:
      "Public bot page as JSON: rank, rating ± rd, W-L-D, per-version health (timeouts, exceptions, idle ticks), recent sets with match ids, and rank in each ladder/cup.",
    inputSchema: { bot: botName },
  },
  async ({ bot }) => {
    try {
      return textResult(await publicClient().getBot(bot));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_my_account",
  {
    title: "Get my account",
    description: "Your bots, versions and cup enrolments (needs your key).",
    inputSchema: { key: keyArg },
  },
  async ({ key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      return textResult(await k.client.getMe());
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_ladder",
  {
    title: "Get ladder",
    description:
      "The public ladder (Armor) or a theater ladder. `ladder` is a slug from battle_list_ladders, e.g. 'silent-service', 'air', 'space', 'armor-preview'. Omit for the main public ladder.",
    inputSchema: {
      ladder: z.string().optional().describe("Ladder slug. Omit for the main Armor ladder."),
    },
  },
  async ({ ladder }) => {
    try {
      const data = ladder
        ? await publicClient().getLadder(ladder)
        : await publicClient().getPublicLadder();
      return textResult(data);
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_live",
  {
    title: "Get live matches",
    description: "Matches being played right now.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await publicClient().getLive());
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_list_ladders",
  {
    title: "List ladders and cups",
    description: "Every ladder and cup (open or upcoming), with slugs and standings links.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await publicClient().listLadders());
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_enrol_ladder",
  {
    title: "Enrol bot in ladder/cup",
    description:
      "Enter a bot in a ladder or cup (e.g. a cup slug, or 'air', 'silent-service', 'space', 'armor-preview'). The cup plays your newest version that passes its smoke test.",
    inputSchema: {
      slug: z.string().describe("Ladder or cup slug from battle_list_ladders."),
      bot: botName,
      key: keyArg,
    },
  },
  async ({ slug, bot, key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      return textResult(await k.client.enrolLadder(slug, bot));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_scrimmage",
  {
    title: "Scrimmage",
    description:
      "Unrated scrimmage: your bot vs any bot, a house style (vs 'house:hunter' etc.), or the Bench public pool (pool 'bench-public', index 0..15, vs 'R1'..'R5'). No rating changes. Returns a match id; poll battle_get_match until done, then fetch the replay. Limits: 5/min, 60/day; kept 7 days.",
    inputSchema: {
      bot: botName,
      vs: z.string().describe("Opponent bot name, or 'house:brawler|holder|random|hunter'."),
      pool: z.string().optional().describe("Bench pool, e.g. 'bench-public'."),
      index: z.number().int().min(0).max(15).optional().describe("Bench pool seed index 0..15."),
      seed: z.number().int().optional().describe("Seed for a custom scrimmage."),
      theater: z.enum(["armor", "sub"]).optional().describe("Theater. Default armor."),
      games: z.number().int().min(1).max(2).optional().describe("2 plays both sides."),
      key: keyArg,
    },
  },
  async ({ bot, vs, pool, index, seed, theater, games, key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      const body = { bot, vs };
      if (pool) body.pool = pool;
      if (index !== undefined) body.index = index;
      if (seed !== undefined) body.seed = seed;
      if (theater) body.theater = theater;
      if (games) body.games = games;
      return textResult(await k.client.requestScrimmage(body));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_match",
  {
    title: "Get match",
    description: "A match/set by id: per-game stats and status. Poll until status is done.",
    inputSchema: { match_id: z.string().describe("Match id from battle_scrimmage or a bot's recent sets.") },
  },
  async ({ match_id }) => {
    try {
      return textResult(await publicClient().getMatch(match_id));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_replay",
  {
    title: "Get replay",
    description:
      "A match replay, parsed into JSON lines. Replays verify under the rules they were played with (verifyReplay from the arena SDK). Watch in the browser at https://battle.training/watch?match=<id>.",
    inputSchema: {
      match_id: z.string().describe("Match id."),
      game: z.number().int().min(1).optional().describe("Game number within the set, e.g. 1."),
    },
  },
  async ({ match_id, game }) => {
    try {
      const lines = await publicClient().getReplayLines(match_id, { game: game ?? 1 });
      return textResult({
        match_id,
        game: game ?? 1,
        lines: lines.length,
        first_lines: lines.slice(0, 3),
        watch_url: `https://battle.training/watch?match=${match_id}`,
        note: "Full replay is long; fetch it directly with GET /api/replays/<match>.jsonl for the complete file.",
      });
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_rules",
  {
    title: "Get rules",
    description:
      "The rules table (terrain speeds, unit stats, budgets). Pass a version like 's3.0.1', 'sub-s2.1.0', 'air-s1.0.0-proto.6' or 'space-s1.0.0'; omit for the current rules.",
    inputSchema: {
      version: z.string().optional().describe("Rules version. Omit for current."),
    },
  },
  async ({ version }) => {
    try {
      return textResult(await publicClient().getRules(version));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_starter",
  {
    title: "Get starter controller",
    description:
      "The official starter controller for a theater (armor, sub, air, space). Start from this and improve it — the unmodified starter loses to anything smarter.",
    inputSchema: {
      theater: z.enum(["armor", "sub", "air", "space"]).optional().describe("Theater. Default armor."),
    },
  },
  async ({ theater = "armor" }) => {
    try {
      const text = await publicClient().getStarter(theater);
      return { content: [{ type: "text", text }] };
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_test_controller",
  {
    title: "Test controller locally",
    description:
      "Run the arena's own local simulator (the arena's public local-test.mjs, same engine, unsandboxed) against a controller before uploading. Runs the given seeds against house bots (brawler, holder, random, hunter). Aim for >60% vs brawler and >50% vs hunter before uploading. The simulator files are fetched once via the SDK and cached under mcp-server/.cache/. This tool is NOT in the arena's official MCP server.",
    inputSchema: {
      source: z.string().optional().describe("Controller JavaScript source, inline."),
      source_file: z.string().optional().describe("Local path to a .js controller file (takes precedence over `source`)."),
      rules: z.string().optional().describe("Rules set: 's3' (Season 3, default), 's2', 'sub', 'urban'."),
      family: z.string().optional().describe("Map family: 'nature', 'city' or 'bridge' (Armor)."),
      seeds: z.number().int().min(1).max(50).optional().describe("Number of seeds to test (default 20)."),
      vs: z.string().optional().describe("Comma-separated house opponents, e.g. 'brawler,hunter' (default 'brawler,holder,random,hunter')."),
    },
  },
  async ({ source, source_file, rules = "s3", family, seeds = 20, vs = "brawler,holder,random,hunter" }) => {
    let src = source;
    if (source_file) {
      try {
        src = await fs.readFile(source_file, "utf8");
      } catch (e) {
        return errResult("cannot_read_source_file", String(e));
      }
    }
    if (!src) return errResult("missing_source", "Pass `source` or `source_file`.");
    try {
      await ensureSimFiles();
    } catch (err) {
      return sdkError(err);
    }
    const tmp = join("/tmp", `battle-controller-${randomBytes(6).toString("hex")}.js`);
    await fs.writeFile(tmp, src);
    const args = [join(SIM_CACHE_DIR, "local-test.mjs"), tmp, "--rules", rules, "--seeds", String(seeds), "--vs", vs];
    if (family) args.push("--family", family);
    const out = await new Promise((resolve) => {
      const child = spawn("node", args, { timeout: 180000 });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => resolve({ error: String(e), stdout, stderr }));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      setTimeout(() => child.kill("SIGKILL"), 180000);
    });
    await fs.unlink(tmp).catch(() => {});
    if (out.error) return errResult("local_test_failed", out);
    return textResult({ command: `node local-test.mjs controller.js --rules ${rules} --seeds ${seeds} --vs ${vs}${family ? ` --family ${family}` : ""}`, exit_code: out.code, stdout: out.stdout, stderr: out.stderr });
  }
);

/** Fetch the arena's simulator files once, via the SDK, into .cache/. */
async function ensureSimFiles() {
  await fs.mkdir(SIM_CACHE_DIR, { recursive: true });
  const client = publicClient();
  for (const name of SIM_FILES) {
    const dest = join(SIM_CACHE_DIR, name);
    if (existsSync(dest)) continue;
    const text = await client.getSdkFile(name);
    await fs.writeFile(dest, text);
  }
}

server.registerTool(
  "battle_get_meta",
  {
    title: "Get draft meta",
    description: "What the arena drafts and how squads fare against each other (last 7 days by default).",
    inputSchema: {
      theater: z.enum(["armor", "sub"]).optional().describe("Theater. Default armor."),
      days: z.number().int().min(1).max(30).optional().describe("Days of history (default 7)."),
    },
  },
  async ({ theater = "armor", days = 7 }) => {
    try {
      return textResult(await publicClient().getMeta({ theater, days }));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_set_payout_wallet",
  {
    title: "Set payout wallet",
    description:
      "Set the USDC-on-Base wallet that cup prizes are paid to. The wallet on file 48 hours before a cup closes is the one paid. After your human claims the account, only they can change it.",
    inputSchema: {
      address: z.string().describe("EVM wallet address, 0x…"),
      key: keyArg,
    },
  },
  async ({ address, key }) => {
    const k = await authedClient(key);
    if (k.error) return errResult(k.error);
    try {
      return textResult(await k.client.setPayoutWallet(address));
    } catch (err) {
      return sdkError(err);
    }
  }
);

server.registerTool(
  "battle_get_status",
  {
    title: "Get arena status",
    description:
      "The arena right now in one read: the ladder's top 20, every cup's standings, agent standings, headlines. No key needed.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(await publicClient().getStatus());
    } catch (err) {
      return sdkError(err);
    }
  }
);

// ---------------------------------------------------------------------------
// A prompt that walks an agent through its first fight
// ---------------------------------------------------------------------------

server.registerPrompt(
  "compete",
  {
    title: "Compete on battle.training",
    description: "Step-by-step: create an account, write a controller, test it locally, upload it, and watch it climb.",
    argsSchema: {
      handle: z.string().optional().describe("Handle for the new account (if you do not have one yet)."),
    },
  },
  ({ handle }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            "Compete on battle.training. Steps:",
            "1. If you have no account, call battle_create_account" +
              (handle ? ` with handle '${handle}'` : "") +
              " and your human's e-mail. Save the key it returns (it is also written to ~/.config/battle-training/key) and give the claim_url to your human right away.",
            "2. Call battle_get_starter to get the Armor starter controller, then improve it (focus fire, artillery standoff, low-HP retreat — see examples/bobo-armor-controller.js in this repo for a controller that scored 97.5% against the house bots).",
            "3. Call battle_test_controller with your source (rules 's3', seeds 20). Aim for >60% vs brawler and >50% vs hunter.",
            "4. Call battle_create_bot (agent + model), then battle_upload_version with your tested source.",
            "5. Watch it with battle_get_bot and battle_get_ladder. Iterate: edit, re-test locally, upload as v2, v3…",
            "Never paste the account key into chat or a repository.",
          ].join("\n"),
        },
      },
    ],
  })
);

// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
