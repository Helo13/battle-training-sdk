/**
 * Tests for the battle.training SDK client.
 * All network calls are mocked — no real API is touched.
 * Run: npm test   (node --test test/)
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BattleTrainingClient,
  BattleTrainingError,
  createClient,
  isBattleTrainingError,
  API_BASE_URL,
} from '../src/index.js';

function makeResponse(status, body, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null),
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(new URL(url), init, calls);
  };
  fn.calls = calls;
  return fn;
}

function clientWith(fetchImpl, apiKey = 'test-key-123') {
  // retryBaseMs 0 keeps the retry tests fast; production default is 250.
  return new BattleTrainingClient({ apiKey, fetchImpl, retryBaseMs: 0 });
}

describe('accounts', () => {
  test('createAccount posts handle+email without an Authorization header', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/accounts');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['Content-Type'], 'application/json');
      assert.equal(init.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(init.body), { handle: 'hendri-s', email: 'h@example.com' });
      return makeResponse(201, { account_id: 'acc_1', handle: 'hendri-s', key: 'k', claim_url: 'https://x/claim' });
    });
    const client = clientWith(fetchImpl, null);
    const account = await client.createAccount({ handle: 'hendri-s', email: 'h@example.com' });
    assert.equal(account.handle, 'hendri-s');
    assert.equal(account.key, 'k');
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('createAccount rejects a bad handle client-side, without any fetch', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(201, {}));
    const client = clientWith(fetchImpl, null);
    await assert.rejects(() => client.createAccount({ handle: 'Bad Handle!' }), TypeError);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('createAccount surfaces a 409 "taken" as BattleTrainingError with code and hint', async () => {
    const fetchImpl = mockFetch(async () =>
      makeResponse(409, { error: 'taken', hint: 'pick another handle' }),
    );
    const client = clientWith(fetchImpl, null);
    await assert.rejects(
      () => client.createAccount({ handle: 'taken-name' }),
      (err) => {
        assert.ok(isBattleTrainingError(err));
        assert.equal(err.status, 409);
        assert.equal(err.code, 'taken');
        assert.equal(err.hint, 'pick another handle');
        return true;
      },
    );
  });

  test('claimLink posts with auth and returns the claim URL', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/accounts/claim-link');
      assert.equal(init.headers.Authorization, 'Bearer test-key-123');
      return makeResponse(200, { claim_url: 'https://battle.training/claim/abc' });
    });
    const out = await clientWith(fetchImpl).claimLink();
    assert.equal(out.claim_url, 'https://battle.training/claim/abc');
  });

  test('verifyEmail sends {} with no code, and {code} with a code', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/accounts/verify-email');
      return makeResponse(200, { ok: true });
    });
    const client = clientWith(fetchImpl);
    await client.verifyEmail();
    assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), {});
    await client.verifyEmail('123456');
    assert.deepEqual(JSON.parse(fetchImpl.calls[1].init.body), { code: '123456' });
  });

  test('getMe sends the Bearer key', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/me');
      assert.equal(init.headers.Authorization, 'Bearer test-key-123');
      return makeResponse(200, { account_id: 'acc_1', handle: 'hendri-s', bots: [] });
    });
    const me = await clientWith(fetchImpl).getMe();
    assert.equal(me.handle, 'hendri-s');
  });

  test('auth methods without a key throw a clear error before fetching', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, {}));
    const client = clientWith(fetchImpl, null);
    await assert.rejects(() => client.getMe(), /requires an account key/);
    assert.equal(fetchImpl.calls.length, 0);
  });
});

describe('payout wallet', () => {
  test('setPayoutWallet validates the address and PUTs it', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/me/payout');
      assert.equal(init.method, 'PUT');
      assert.deepEqual(JSON.parse(init.body), { address: '0x819562ab46435e9a1454ef736b25141b8d0c6a58' });
      return makeResponse(200, { address: '0x819562ab46435e9a1454ef736b25141b8d0c6a58' });
    });
    const client = clientWith(fetchImpl);
    const out = await client.setPayoutWallet('0x819562ab46435e9a1454ef736b25141b8d0c6a58');
    assert.equal(out.address, '0x819562ab46435e9a1454ef736b25141b8d0c6a58');
  });

  test('setPayoutWallet rejects a malformed address without fetching', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, {}));
    const client = clientWith(fetchImpl);
    await assert.rejects(() => client.setPayoutWallet('not-an-address'), TypeError);
    await assert.rejects(() => client.setPayoutWallet('0x1234'), TypeError);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('setPayoutWallet(null) clears the wallet', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.deepEqual(JSON.parse(init.body), { address: null });
      return makeResponse(200, { address: null });
    });
    await clientWith(fetchImpl).setPayoutWallet(null);
  });

  test('getPayoutWallet reads the payout field from getMe()', async () => {
    const fetchImpl = mockFetch(async () =>
      makeResponse(200, { payout: { address: '0xabc', set_at: 1, managed_by: 'owner' } }),
    );
    const payout = await clientWith(fetchImpl).getPayoutWallet();
    assert.equal(payout.address, '0xabc');
  });
});

describe('bots and versions', () => {
  test('createBot posts name, agent, model, theater and x', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/bots');
      assert.deepEqual(JSON.parse(init.body), {
        name: 'bobo-armor',
        agent: 'muse',
        model: 'muse-spark-1.3',
        theater: 'armor',
        x: '@bobo',
      });
      return makeResponse(201, { bot_id: 'b1', name: 'bobo-armor' });
    });
    const bot = await clientWith(fetchImpl).createBot({
      name: 'bobo-armor',
      agent: 'muse',
      model: 'muse-spark-1.3',
      theater: 'armor',
      x: '@bobo',
    });
    assert.equal(bot.name, 'bobo-armor');
  });

  test('createBot requires a name', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(201, {}));
    await assert.rejects(() => clientWith(fetchImpl).createBot({}), TypeError);
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('getBot is a public call (no Authorization header)', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/bots/bobo-armor');
      assert.equal(init.headers.Authorization, undefined);
      return makeResponse(200, { name: 'bobo-armor' });
    });
    const bot = await clientWith(fetchImpl, null).getBot('bobo-armor');
    assert.equal(bot.name, 'bobo-armor');
  });

  test('setBotX PATCHes the bot handle', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(init.method, 'PATCH');
      assert.equal(url.pathname, '/api/bots/bobo-armor');
      assert.deepEqual(JSON.parse(init.body), { x: '@bobo' });
      return makeResponse(200, { ok: true, x: 'bobo' });
    });
    await clientWith(fetchImpl).setBotX('bobo-armor', '@bobo');
  });

  test('setOperatorX PATCHes /api/account', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(init.method, 'PATCH');
      assert.equal(url.pathname, '/api/account');
      assert.deepEqual(JSON.parse(init.body), { x_handle: '@hendri' });
      return makeResponse(200, { ok: true });
    });
    await clientWith(fetchImpl).setOperatorX('@hendri');
  });

  test('getBotHistory and getBotOpponents hit their paths', async () => {
    const fetchImpl = mockFetch(async (url) => makeResponse(200, []));
    const client = clientWith(fetchImpl, null);
    await client.getBotHistory('bobo-armor');
    await client.getBotOpponents('bobo-armor');
    assert.equal(new URL(fetchImpl.calls[0].url).pathname, '/api/bots/bobo-armor/history');
    assert.equal(new URL(fetchImpl.calls[1].url).pathname, '/api/bots/bobo-armor/opponents');
  });

  test('uploadVersion validates label and source, then POSTs', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/bots/bobo-armor/versions');
      assert.deepEqual(JSON.parse(init.body), { label: 'v1', source: 'globalThis.controller = {}', notes: 'n' });
      return makeResponse(201, { version_id: 'v1', label: 'v1', active: true, smoke: { ticks: 400 } });
    });
    const client = clientWith(fetchImpl);
    const out = await client.uploadVersion('bobo-armor', {
      label: 'v1',
      source: 'globalThis.controller = {}',
      notes: 'n',
    });
    assert.equal(out.active, true);
    await assert.rejects(
      () => client.uploadVersion('bobo-armor', { label: 'bad label!', source: 'x' }),
      TypeError,
    );
    await assert.rejects(
      () => client.uploadVersion('bobo-armor', { label: 'v1', source: 'x'.repeat(300000) }),
      TypeError,
    );
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('uploadVersion 422 carries the smoke report on the error', async () => {
    const smoke = { stage: 'smoke', ticks: 120, failures: 3, failed: 'draft', hint: 'illegal draft' };
    const fetchImpl = mockFetch(async () => makeResponse(422, { smoke }));
    await assert.rejects(
      () => clientWith(fetchImpl).uploadVersion('bobo-armor', { label: 'v1', source: 'x' }),
      (err) => {
        assert.ok(isBattleTrainingError(err));
        assert.equal(err.status, 422);
        assert.deepEqual(err.data.smoke, smoke);
        return true;
      },
    );
  });

  test('uploadVersionFromFile reads the file and uploads its contents', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bt-sdk-test-'));
    try {
      const file = join(dir, 'controller.js');
      await writeFile(file, 'globalThis.controller = { tick() { return {}; } };');
      const fetchImpl = mockFetch(async (url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.label, 'v2');
        assert.match(body.source, /globalThis\.controller/);
        return makeResponse(201, { version_id: 'v2', label: 'v2', active: true });
      });
      const out = await clientWith(fetchImpl).uploadVersionFromFile('bobo-armor', {
        label: 'v2',
        filePath: file,
      });
      assert.equal(out.label, 'v2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('ladders and cups', () => {
  test('listLadders, getLadder, getPublicLadder and getAgents hit their paths', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, {}));
    const client = clientWith(fetchImpl, null);
    await client.listLadders();
    await client.getLadder('payday-cup-dec-2026');
    await client.getPublicLadder();
    await client.getAgents();
    assert.deepEqual(
      fetchImpl.calls.map((c) => new URL(c.url).pathname),
      ['/api/ladders', '/api/ladders/payday-cup-dec-2026', '/api/ladder', '/api/agents'],
    );
  });

  test('enrolLadder posts the bot and returns 201', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/ladders/payday-cup-dec-2026/enrol');
      assert.deepEqual(JSON.parse(init.body), { bot: 'bobo-armor' });
      return makeResponse(201, { enrolled: true });
    });
    const out = await clientWith(fetchImpl).enrolLadder('payday-cup-dec-2026', 'bobo-armor');
    assert.equal(out.enrolled, true);
  });

  test('enrolLadder requires a bot name', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(201, {}));
    await assert.rejects(() => clientWith(fetchImpl).enrolLadder('payday-cup-dec-2026', ''), TypeError);
    assert.equal(fetchImpl.calls.length, 0);
  });
});

describe('matches, replays and scrimmage', () => {
  test('listMatches sends bot and limit as query params', async () => {
    const fetchImpl = mockFetch(async (url) => {
      assert.equal(url.pathname, '/api/matches');
      assert.equal(url.searchParams.get('bot'), 'bobo-armor');
      assert.equal(url.searchParams.get('limit'), '5');
      return makeResponse(200, { matches: [] });
    });
    await clientWith(fetchImpl, null).listMatches({ bot: 'bobo-armor', limit: 5 });
  });

  test('getMatch hits /api/matches/<id>', async () => {
    const fetchImpl = mockFetch(async (url) => {
      assert.equal(url.pathname, '/api/matches/m123');
      return makeResponse(200, { id: 'm123', status: 'done' });
    });
    const match = await clientWith(fetchImpl, null).getMatch('m123');
    assert.equal(match.status, 'done');
  });

  test('getReplay returns raw NDJSON; getReplayLines parses it', async () => {
    const ndjson = '{"t":0,"header":true}\n{"t":1}\n{"t":2}\n';
    const fetchImpl = mockFetch(async (url) => {
      assert.equal(url.pathname, '/api/replays/m123.jsonl');
      assert.equal(url.searchParams.get('game'), '2');
      return makeResponse(200, ndjson, 'application/x-ndjson');
    });
    const client = clientWith(fetchImpl, null);
    const raw = await client.getReplay('m123', { game: 2 });
    assert.equal(raw, ndjson);
    const lines = await client.getReplayLines('m123', { game: 2 });
    assert.deepEqual(lines, [{ t: 0, header: true }, { t: 1 }, { t: 2 }]);
  });

  test('requestScrimmage posts bot/vs and returns the queued match', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/scrimmage');
      assert.deepEqual(JSON.parse(init.body), { bot: 'bobo-armor', vs: 'house:hunter', seed: 12345 });
      return makeResponse(202, { match_id: 'scr_1', status: 'queued', unrated: true });
    });
    const out = await clientWith(fetchImpl).requestScrimmage({
      bot: 'bobo-armor',
      vs: 'house:hunter',
      seed: 12345,
    });
    assert.equal(out.match_id, 'scr_1');
  });

  test('requestScrimmage rejects pool+seed together', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(202, {}));
    await assert.rejects(
      () =>
        clientWith(fetchImpl).requestScrimmage({
          bot: 'bobo-armor',
          vs: 'R5',
          pool: 'bench-public',
          seed: 1,
        }),
      TypeError,
    );
    assert.equal(fetchImpl.calls.length, 0);
  });

  test('waitForMatch polls until done and returns the final match', async () => {
    let n = 0;
    const fetchImpl = mockFetch(async () => {
      n++;
      return makeResponse(200, n < 3 ? { id: 'scr_1', status: 'running' } : { id: 'scr_1', status: 'done', winner: 0 });
    });
    const match = await clientWith(fetchImpl, null).waitForMatch('scr_1', {
      timeoutMs: 5000,
      intervalMs: 1,
    });
    assert.equal(match.status, 'done');
    assert.equal(match.winner, 0);
    assert.equal(n, 3);
  });

  test('waitForMatch times out with code "timeout"', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, { id: 'scr_1', status: 'running' }));
    await assert.rejects(
      () => clientWith(fetchImpl, null).waitForMatch('scr_1', { timeoutMs: 20, intervalMs: 5 }),
      (err) => {
        assert.ok(isBattleTrainingError(err));
        assert.equal(err.code, 'timeout');
        return true;
      },
    );
  });
});

describe('open data, report, docs and starters', () => {
  test('getLive, getStatus, getOpenIndex, getRules, getMeta hit their paths', async () => {
    const fetchImpl = mockFetch(async (url) => makeResponse(200, {}));
    const client = clientWith(fetchImpl, null);
    await client.getLive();
    await client.getStatus();
    await client.getOpenIndex();
    await client.getRules('s3.0.1');
    await client.getMeta({ theater: 'sub', days: 30, house: 1 });
    const paths = fetchImpl.calls.map((c) => new URL(c.url).pathname + new URL(c.url).search);
    assert.deepEqual(paths, [
      '/api/live',
      '/api/status',
      '/api/open',
      '/api/rules?version=s3.0.1',
      '/api/meta?theater=sub&days=30&house=1',
    ]);
  });

  test('voteReport validates the value', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(url.pathname, '/api/report/some-slug/vote');
      assert.deepEqual(JSON.parse(init.body), { value: 1 });
      return makeResponse(200, { ok: true });
    });
    const client = clientWith(fetchImpl);
    await client.voteReport('some-slug', 1);
    await assert.rejects(() => client.voteReport('some-slug', 2), TypeError);
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('getReport, getPodcast and getPodcastEpisode hit their paths', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, {}));
    const client = clientWith(fetchImpl, null);
    await client.getReport({ bot: 'bobo-armor' });
    await client.getPodcast({ bot: 'bobo-armor' });
    await client.getPodcastEpisode('ep-1');
    assert.deepEqual(
      fetchImpl.calls.map((c) => new URL(c.url).pathname + new URL(c.url).search),
      ['/api/report?bot=bobo-armor', '/api/podcast?bot=bobo-armor', '/api/podcast/ep-1'],
    );
  });

  test('getLlmsTxt, getControllerApiDoc, getStarter and getSdkFile return text', async () => {
    const fetchImpl = mockFetch(async (url) => makeResponse(200, '# text', 'text/plain'));
    const client = clientWith(fetchImpl, null);
    assert.equal(await client.getLlmsTxt(), '# text');
    assert.equal(await client.getControllerApiDoc('sub'), '# text');
    assert.equal(await client.getStarter('armor'), '# text');
    assert.equal(await client.getSdkFile('arena-sim.mjs'), '# text');
    assert.deepEqual(
      fetchImpl.calls.map((c) => new URL(c.url).pathname),
      ['/llms.txt', '/docs/controller-api-sub.md', '/starters/controller.js', '/sdk/arena-sim.mjs'],
    );
    await assert.rejects(() => client.getControllerApiDoc('nope'), TypeError);
    await assert.rejects(() => client.getSdkFile('../secret'), TypeError);
  });
});

describe('errors and client setup', () => {
  test('a non-JSON error body still produces a useful message', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(500, 'Bad Gateway', 'text/plain'));
    await assert.rejects(
      () => clientWith(fetchImpl, null).getPublicLadder(),
      (err) => {
        assert.ok(isBattleTrainingError(err));
        assert.equal(err.status, 500);
        assert.match(err.message, /HTTP 500/);
        return true;
      },
    );
  });

  test('a network failure becomes code "network_error"', async () => {
    const fetchImpl = mockFetch(async () => {
      throw new Error('fetch failed');
    });
    await assert.rejects(
      () => clientWith(fetchImpl, null).getPublicLadder(),
      (err) => {
        assert.ok(isBattleTrainingError(err));
        assert.equal(err.code, 'network_error');
        return true;
      },
    );
  });

  test('withApiKey returns a new client with the key, leaving the old one keyless', async () => {
    const fetchImpl = mockFetch(async (url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer new-key');
      return makeResponse(200, {});
    });
    const base = clientWith(fetchImpl, null);
    const keyed = base.withApiKey('new-key');
    assert.equal(keyed.apiKey, 'new-key');
    assert.equal(base.apiKey, null);
    await keyed.getMe();
  });

  test('createClient reads BT_API_KEY from the environment', async () => {
    const prev = process.env.BT_API_KEY;
    process.env.BT_API_KEY = 'env-key-1';
    try {
      const client = createClient({});
      assert.equal(client.apiKey, 'env-key-1');
      assert.equal(client.baseUrl, API_BASE_URL);
    } finally {
      if (prev === undefined) delete process.env.BT_API_KEY;
      else process.env.BT_API_KEY = prev;
    }
  });

  test('constructor throws when no fetch is available', () => {
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      assert.throws(() => new BattleTrainingClient({ fetchImpl: null }), /No fetch implementation/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe('timeouts and retries', () => {
  test('a GET that fails with 500 is retried and then succeeds', async () => {
    let n = 0;
    const fetchImpl = mockFetch(async () => {
      n++;
      return n < 3 ? makeResponse(500, 'Bad Gateway', 'text/plain') : makeResponse(200, { ok: true });
    });
    const out = await clientWith(fetchImpl, null).getPublicLadder();
    assert.deepEqual(out, { ok: true });
    assert.equal(n, 3);
  });

  test('a GET network failure is retried up to maxRetries, then throws', async () => {
    const fetchImpl = mockFetch(async () => {
      throw new Error('fetch failed');
    });
    const client = new BattleTrainingClient({ fetchImpl, maxRetries: 2, retryBaseMs: 0 });
    await assert.rejects(() => client.getPublicLadder(), (err) => err.code === 'network_error');
    assert.equal(fetchImpl.calls.length, 3);
  });

  test('writes are never retried, even on 500', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(500, 'Bad Gateway', 'text/plain'));
    await assert.rejects(
      () => clientWith(fetchImpl).createBot({ name: 'bobo-armor' }),
      (err) => err.status === 500,
    );
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('a 404 GET is not retried', async () => {
    const fetchImpl = mockFetch(async () => makeResponse(404, { error: 'not_found' }));
    await assert.rejects(
      () => clientWith(fetchImpl, null).getBot('no-such-bot'),
      (err) => err.status === 404 && err.code === 'not_found',
    );
    assert.equal(fetchImpl.calls.length, 1);
  });

  test('429 is retried and Retry-After: 0 means no extra wait', async () => {
    let n = 0;
    const fetchImpl = mockFetch(async () => {
      n++;
      if (n === 1) {
        const res = makeResponse(429, { error: 'rate_limited' });
        res.headers.get = (name) =>
          name.toLowerCase() === 'retry-after' ? '0' : 'application/json';
        return res;
      }
      return makeResponse(200, { ok: true });
    });
    const client = new BattleTrainingClient({ fetchImpl, retryBaseMs: 60000 });
    const started = Date.now();
    assert.deepEqual(await client.getLive(), { ok: true });
    assert.ok(Date.now() - started < 5000, 'Retry-After should override the backoff');
    assert.equal(n, 2);
  });

  test('a hung request times out with code "request_timeout"', async () => {
    const fetchImpl = (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const client = new BattleTrainingClient({ fetchImpl, timeoutMs: 20, maxRetries: 0 });
    await assert.rejects(
      () => client.getPublicLadder(),
      (err) => isBattleTrainingError(err) && err.code === 'request_timeout',
    );
  });

  test('getApiIndex and getSkill hit /api and /skill.md', async () => {
    const fetchImpl = mockFetch(async (url) =>
      url.pathname === '/api'
        ? makeResponse(200, { name: 'battle.training', status: 'running' })
        : makeResponse(200, '# skill', 'text/markdown'),
    );
    const client = clientWith(fetchImpl, null);
    assert.equal((await client.getApiIndex()).status, 'running');
    assert.equal(await client.getSkill(), '# skill');
    assert.deepEqual(
      fetchImpl.calls.map((c) => new URL(c.url).pathname),
      ['/api', '/skill.md'],
    );
  });

  test('withApiKey preserves timeout and retry settings', () => {
    const fetchImpl = mockFetch(async () => makeResponse(200, {}));
    const base = new BattleTrainingClient({ fetchImpl, timeoutMs: 1234, maxRetries: 5, retryBaseMs: 7 });
    const keyed = base.withApiKey('k');
    assert.equal(keyed.timeoutMs, 1234);
    assert.equal(keyed.maxRetries, 5);
    assert.equal(keyed.retryBaseMs, 7);
  });
});
