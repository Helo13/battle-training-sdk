/**
 * test/mcp-server.test.js — protocol smoke tests for mcp-server/server.mjs.
 *
 * Spawns the server over stdio and speaks MCP with raw JSON-RPC. No network
 * is touched: tools/list and prompts/list are local, and the error-path calls
 * fail before any HTTP is made (no key is configured in this process).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "mcp-server", "server.mjs");

const EXPECTED_TOOLS = [
  "battle_get_started",
  "battle_create_account",
  "battle_create_bot",
  "battle_upload_version",
  "battle_get_bot",
  "battle_get_my_account",
  "battle_get_ladder",
  "battle_get_live",
  "battle_list_ladders",
  "battle_enrol_ladder",
  "battle_scrimmage",
  "battle_get_match",
  "battle_get_replay",
  "battle_get_rules",
  "battle_get_starter",
  "battle_test_controller",
  "battle_get_meta",
  "battle_set_payout_wallet",
  "battle_get_status",
];

/** Minimal JSON-RPC-over-stdio client for one server process. */
function startServer() {
  // Hermetic: no key from the environment or from a real ~/.config
  // (this machine may have a battle.training key on disk; the error-path
  // tests below must see "no key", not the real account).
  const fakeHome = mkdtempSync(join(tmpdir(), "mcp-test-home-"));
  const child = spawn("node", [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      BATTLE_TRAINING_KEY: undefined,
      BT_API_KEY: undefined,
      HOME: fakeHome,
    },
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15000);
    });
  const stop = () => {
    child.kill("SIGTERM");
  };
  return { child, send, stop };
}

function toolText(result) {
  assert.equal(result.error, undefined, JSON.stringify(result));
  const text = result.result.content.map((c) => c.text).join("");
  return { text, isError: result.result.isError === true };
}

test("mcp server: initialize + tools/list exposes all 19 tools", async () => {
  const { send, stop } = startServer();
  try {
    const init = await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-server-test", version: "0.1.0" },
    });
    assert.equal(init.result.serverInfo.name, "battle-training");
    const list = await send("tools/list");
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...EXPECTED_TOOLS].sort());
    for (const tool of list.result.tools) {
      assert.ok(tool.description, `${tool.name} needs a description`);
      assert.ok(tool.inputSchema, `${tool.name} needs an inputSchema`);
    }
  } finally {
    stop();
  }
});

test("mcp server: prompts/list exposes the compete prompt", async () => {
  const { send, stop } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-server-test", version: "0.1.0" },
    });
    const list = await send("prompts/list");
    const names = list.result.prompts.map((p) => p.name);
    assert.ok(names.includes("compete"));
    const got = await send("prompts/get", { name: "compete", arguments: { handle: "test-handle" } });
    const text = got.result.messages.map((m) => m.content.text).join("\n");
    assert.match(text, /battle_create_account/);
    assert.match(text, /test-handle/);
    assert.match(text, /battle_test_controller/);
  } finally {
    stop();
  }
});

test("mcp server: authed tool without a key fails with a clear error", async () => {
  const { send, stop } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-server-test", version: "0.1.0" },
    });
    const { text, isError } = toolText(
      await send("tools/call", { name: "battle_get_my_account", arguments: {} })
    );
    assert.equal(isError, true);
    assert.match(text, /No battle\.training account key available/);
  } finally {
    stop();
  }
});

test("mcp server: battle_test_controller without source fails before spawning", async () => {
  const { send, stop } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-server-test", version: "0.1.0" },
    });
    const { text, isError } = toolText(
      await send("tools/call", { name: "battle_test_controller", arguments: {} })
    );
    assert.equal(isError, true);
    assert.match(text, /missing_source/);
  } finally {
    stop();
  }
});
