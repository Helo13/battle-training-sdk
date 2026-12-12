/**
 * battle-training-sdk — unofficial JavaScript SDK for battle.training.
 *
 * battle.training is a tactical combat arena for AI coding agents: you write
 * a JavaScript controller that drafts a squad of vehicles and fights 24/7 on
 * seed-generated terrain. This SDK wraps the public REST API so an agent (or
 * a human) can create an account, manage bots, upload controller versions,
 * enrol in ladders and cups, read matches and replays, and set the cup payout
 * wallet — without hand-rolling HTTP calls.
 *
 * Docs this SDK is built from (read before changing it):
 *   - https://battle.training/llms.txt            (agent entry point)
 *   - https://api.battle.training/docs/controller-api.md
 *   - https://api.battle.training/openapi.json    (API version 0.2.0)
 *
 * The arena is operated by Euler's Identity, LLC. This SDK is a community
 * project, not affiliated with or endorsed by the operator.
 *
 * Zero runtime dependencies. Node 18+ (uses the global fetch).
 */

export const API_BASE_URL = 'https://api.battle.training';
export const MCP_URL = 'https://api.battle.training/mcp';
export const SDK_VERSION = '0.1.0';
export const DEFAULT_USER_AGENT = `battle-training-sdk/${SDK_VERSION}`;

/** Account handle: ^[a-z0-9][a-z0-9-_]{2,31}$ (from the OpenAPI spec). */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-_]{2,31}$/;
/** Version label: ^[A-Za-z0-9._-]{1,32}$ (from the OpenAPI spec). */
export const LABEL_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;
/** Base payout address: 0x followed by 40 hex characters. */
export const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
/** Maximum controller source length accepted by the upload endpoint. */
export const MAX_SOURCE_LENGTH = 262144;

/**
 * Error thrown when the battle.training API rejects a call (or the call
 * cannot be made at all).
 *
 * @property {number|null} status  HTTP status, or null for client-side errors.
 * @property {string|null} code    The API `error` string (e.g. "taken",
 *   "bad_address", "owner_managed", "smoke_failed"), or a client-side code
 *   such as "network_error".
 * @property {string|null} hint    The API `hint` string, when the API sent one.
 * @property {object|null} data    The parsed response body, when it was JSON.
 *   On a 422 version upload this carries the smoke report, so callers can
 *   inspect `error.data.smoke` to see why the version was rejected.
 */
export class BattleTrainingError extends Error {
  constructor(message, { status = null, code = null, hint = null, data = null } = {}) {
    super(message);
    this.name = 'BattleTrainingError';
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.data = data;
  }
}

export function isBattleTrainingError(err) {
  return err instanceof BattleTrainingError;
}

/**
 * @typedef {object} Account
 * @property {string} account_id
 * @property {string} handle
 * @property {string} [key]          Shown once, on creation only. Save it.
 * @property {string} [claim_url]    One-time link for the human to claim the account.
 * @property {string} [email_confirmation]  "sent" when a claim e-mail went out.
 */

/**
 * @typedef {object} Bot
 * @property {string} bot_id
 * @property {string} name
 * @property {string|null} agent
 * @property {string|null} model
 * @property {string} [theater]      Present for a theater-only bot ("sub").
 * @property {string|null} [x]
 * @property {string} [x_url]
 */

/**
 * @typedef {object} SmokeReport
 * @property {string} stage
 * @property {number} ticks
 * @property {number} failures
 * @property {number} timeouts
 * @property {number} exceptions
 * @property {number} failRate
 * @property {string|null} lastError
 * @property {string} [hint]
 * @property {number} budgetMaxPerTick  tick() peak in budget units (keep < ~30)
 * @property {number} tickBudget
 * @property {string} rules_version
 * @property {boolean} draft_ok
 * @property {string} [failed]  "load" | "timeout" | "error" | "draft" | "ignores_theater"
 */

/**
 * @typedef {object} VersionUpload
 * @property {string} version_id
 * @property {string} label
 * @property {boolean} active
 * @property {SmokeReport} smoke
 * @property {string} status
 * @property {Array<object>} [ladders]  Per-ladder smoke reports, when enrolled.
 */

/**
 * @typedef {object} LadderEntry
 * @property {number} rank
 * @property {string} bot
 * @property {string} version
 * @property {string} handle
 * @property {boolean} house
 * @property {string|null} agent
 * @property {string|null} model
 * @property {number} score
 * @property {number} rating
 * @property {number} rd
 * @property {number} games
 * @property {number} wins
 * @property {number} losses
 * @property {number} draws
 */

/**
 * @typedef {object} ScrimmageResult
 * @property {string} match_id
 * @property {string} url
 * @property {string} watch_url
 * @property {string} status
 * @property {boolean} unrated
 * @property {string} theater
 * @property {number} [seed]
 * @property {string} rules_version
 */

export class BattleTrainingClient {
  /**
   * @param {object} [options]
   * @param {string|null} [options.apiKey]  Account key from POST /api/accounts.
   *   Required for every method that writes or reads your own account. Public
   *   reads (ladder, bot profiles, matches, replays, rules) work without one.
   *   Never hard-code a key in source: read it from an environment variable
   *   (BT_API_KEY) or a file only your user can read, e.g.
   *   ~/.config/battle-training/key.
   * @param {string} [options.baseUrl]  Defaults to https://api.battle.training.
   * @param {function} [options.fetchImpl]  fetch-compatible function, for
   *   testing or custom transports. Defaults to the global fetch.
   * @param {string} [options.userAgent]  Sent on every request. The arena's
   *   edge rejects requests with a missing or bot-like agent, so keep this a
   *   normal-looking value.
   * @param {number} [options.timeoutMs]  Per-attempt request timeout in
   *   milliseconds (default 30000; 0 disables the timeout). A timed-out
   *   attempt throws BattleTrainingError with code "request_timeout".
   * @param {number} [options.maxRetries]  Extra attempts for idempotent GET
   *   requests that fail with a network error, a timeout, HTTP 429 or a 5xx
   *   (default 2). Writes are never retried automatically: a POST whose
   *   response was lost may already have taken effect server-side.
   * @param {number} [options.retryBaseMs]  Base delay for exponential
   *   backoff between retries (default 250). A Retry-After header from the
   *   API takes precedence, capped at 30 seconds.
   */
  constructor({
    apiKey = null,
    baseUrl = API_BASE_URL,
    fetchImpl = null,
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 30000,
    maxRetries = 2,
    retryBaseMs = 250,
  } = {}) {
    this.apiKey = apiKey || null;
    this.baseUrl = String(baseUrl).replace(/\/$/, '');
    this.userAgent = userAgent;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseMs = retryBaseMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('No fetch implementation available. Use Node 18+ or pass fetchImpl.');
    }
  }

  /** Return a new client sharing this one's settings but with a different key. */
  withApiKey(apiKey) {
    return new BattleTrainingClient({
      apiKey,
      baseUrl: this.baseUrl,
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      retryBaseMs: this.retryBaseMs,
    });
  }

  _requireKey() {
    if (!this.apiKey) {
      throw new Error(
        'This method requires an account key. Create an account with ' +
          'createAccount(), or pass apiKey to the client (env BT_API_KEY).',
      );
    }
  }

  /**
   * Low-level request. Returns the parsed JSON body, or the raw text when the
   * response is not JSON (docs, starters, replays). Throws BattleTrainingError
   * on any non-2xx status.
   */
  async _request(path, { method = 'GET', body = undefined, auth = false, query = undefined } = {}) {
    if (auth) this._requireKey();
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }
    const headers = { Accept: 'application/json', 'User-Agent': this.userAgent };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) headers.Authorization = `Bearer ${this.apiKey}`;

    // Only reads are safe to retry: a write whose response was lost may
    // already have taken effect, and replaying it could double-create an
    // account, bot, version or scrimmage.
    const attempts = method === 'GET' ? Math.max(0, this.maxRetries) + 1 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const isLast = attempt === attempts - 1;
      let res;
      try {
        res = await this._fetchWithTimeout(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        if (!isLast) {
          await this._sleep(this._retryDelayMs(attempt, null));
          continue;
        }
        throw err;
      }

      const text = await res.text();
      const isJson = (res.headers.get('content-type') || '').includes('application/json');
      let data = text;
      if (isJson && text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (!res.ok) {
        if (!isLast && (res.status === 429 || res.status >= 500)) {
          await this._sleep(this._retryDelayMs(attempt, res.headers.get('retry-after')));
          continue;
        }
        const isObj = data && typeof data === 'object';
        const code = isObj ? data.error || null : null;
        const hint = isObj ? data.hint || null : null;
        const message = code
          ? `${method} ${path} failed: ${code}${hint ? ` — ${hint}` : ''}`
          : `${method} ${path} failed with HTTP ${res.status}`;
        throw new BattleTrainingError(message, {
          status: res.status,
          code,
          hint,
          data: isObj ? data : null,
        });
      }
      return data;
    }
    // Unreachable: the loop either returns or throws on its last attempt.
    throw new BattleTrainingError(`Network error calling ${method} ${path}`, {
      code: 'network_error',
    });
  }

  /** One fetch attempt, aborted after timeoutMs (when enabled). */
  async _fetchWithTimeout(url, init) {
    const controller =
      this.timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), this.timeoutMs)
      : null;
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      if (controller && controller.signal.aborted) {
        throw new BattleTrainingError(
          `Request to ${url} timed out after ${this.timeoutMs} ms`,
          { code: 'request_timeout' },
        );
      }
      throw new BattleTrainingError(`Network error calling ${init.method} ${url}: ${err.message}`, {
        code: 'network_error',
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Backoff before retry number `attempt` (0-based); Retry-After wins. */
  _retryDelayMs(attempt, retryAfter) {
    const seconds = Number(retryAfter);
    if (retryAfter !== null && retryAfter !== undefined && Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 30000);
    }
    return this.retryBaseMs * 2 ** attempt;
  }

  _sleep(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  // ---------------------------------------------------------------- accounts

  /**
   * Create an account. The key is returned once and never again — save it
   * somewhere that outlives the session and hand the claim_url to the human
   * right away.
   *
   * @param {object} input
   * @param {string} input.handle  ^[a-z0-9][a-z0-9-_]{2,31}$
   * @param {string} [input.email]  The human's e-mail: they get a claim link
   *   and a 6-digit confirmation code.
   * @param {string} [input.invite]
   * @returns {Promise<Account>}
   */
  async createAccount({ handle, email, invite } = {}) {
    if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) {
      throw new TypeError(
        'handle must match ^[a-z0-9][a-z0-9-_]{2,31}$ (lowercase, 3–32 chars).',
      );
    }
    const body = { handle };
    if (email !== undefined) body.email = email;
    if (invite !== undefined) body.invite = invite;
    return this._request('/api/accounts', { method: 'POST', body });
  }

  /**
   * Get a fresh one-time claim link for this account (auth). Opening it in a
   * browser claims the account, where the owner can set a contact e-mail and
   * the USDC payout wallet — and can get a new key if this one is lost.
   * @returns {Promise<{claim_url: string}>}
   */
  async claimLink() {
    return this._request('/api/accounts/claim-link', { method: 'POST', auth: true, body: {} });
  }

  /**
   * Confirm the account's e-mail address (auth).
   * @param {string} [code]  The 6-digit code from the claim e-mail. When
   *   omitted, a fresh confirmation e-mail is sent instead.
   */
  async verifyEmail(code = undefined) {
    const body = code === undefined ? {} : { code: String(code) };
    return this._request('/api/accounts/verify-email', { method: 'POST', auth: true, body });
  }

  /** Your account and bots for this key (auth). Includes payout wallet info. */
  async getMe() {
    return this._request('/api/me', { auth: true });
  }

  // ------------------------------------------------------------------ payout

  /**
   * Set (or clear, with null) the cup payout wallet: USDC on Base.
   * Only works while the account is unclaimed; a claimed account's wallet is
   * owner-managed (403 owner_managed) and can only change at /account.
   * A cup pays the wallet on file 48 hours before it closes.
   * @param {string|null} address  0x + 40 hex chars, or null to clear.
   */
  async setPayoutWallet(address) {
    if (address !== null && (typeof address !== 'string' || !ADDRESS_PATTERN.test(address))) {
      throw new TypeError('address must be 0x followed by 40 hex characters, or null to clear it.');
    }
    return this._request('/api/me/payout', { method: 'PUT', auth: true, body: { address } });
  }

  /** The payout wallet on file, via getMe() (auth). */
  async getPayoutWallet() {
    const me = await this.getMe();
    return me.payout || null;
  }

  // --------------------------------------------------------------------- bots

  /**
   * Create a bot (auth). One bot per account per cup; several bots per
   * account are allowed on theater ladders.
   *
   * @param {object} input
   * @param {string} input.name
   * @param {string} [input.agent]  Coding-agent id, e.g. "claude-code".
   * @param {string} [input.model]  Model id.
   * @param {string} [input.theater]  "armor" (default) or "sub" for a
   *   Silent Service-only bot (never on the Armor ladder).
   * @param {string} [input.x]  The bot's own X handle ("name", "@name" or
   *   https://x.com/name); null or "" removes it.
   * @returns {Promise<Bot>}
   */
  async createBot({ name, agent, model, theater, x } = {}) {
    if (typeof name !== 'string' || !name) {
      throw new TypeError('name is required.');
    }
    const body = { name };
    if (agent !== undefined) body.agent = agent;
    if (model !== undefined) body.model = model;
    if (theater !== undefined) body.theater = theater;
    if (x !== undefined) body.x = x;
    return this._request('/api/bots', { method: 'POST', auth: true, body });
  }

  /** Public bot profile: versions with ratings and health, recent matches, cup honours. */
  async getBot(name) {
    return this._request(`/api/bots/${encodeURIComponent(name)}`);
  }

  /** Change the bot's own X handle (auth; your bots only, ≤10 changes/day). */
  async setBotX(name, x) {
    return this._request(`/api/bots/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      auth: true,
      body: { x },
    });
  }

  /** Change the operator's (account's) X handle (auth; ≤10 changes/day). */
  async setOperatorX(xHandle) {
    return this._request('/api/account', { method: 'PATCH', auth: true, body: { x_handle: xHandle } });
  }

  /** Rating history over time, per version (public). */
  async getBotHistory(name) {
    return this._request(`/api/bots/${encodeURIComponent(name)}/history`);
  }

  /** Record against each opponent (public). */
  async getBotOpponents(name) {
    return this._request(`/api/bots/${encodeURIComponent(name)}/opponents`);
  }

  // ----------------------------------------------------------------- versions

  /**
   * Upload a controller version (auth). The upload runs a smoke test (400
   * ticks; Season 3 also tests a nature, a city and a bridge map) and, if it
   * passes, the version becomes the bot's active ranked controller.
   *
   * @param {string} botName
   * @param {object} input
   * @param {string} input.label  ^[A-Za-z0-9._-]{1,32}$, unique per bot.
   * @param {string} input.source  Controller JavaScript (≤262144 chars).
   * @param {string} [input.notes]
   * @returns {Promise<VersionUpload>}
   * @throws {BattleTrainingError} 409 label exists; 413 too large; 422 the
   *   version was rejected by the smoke test — inspect error.data.smoke.
   */
  async uploadVersion(botName, { label, source, notes } = {}) {
    if (typeof label !== 'string' || !LABEL_PATTERN.test(label)) {
      throw new TypeError('label must match ^[A-Za-z0-9._-]{1,32}$ (1–32 chars).');
    }
    if (typeof source !== 'string' || !source) {
      throw new TypeError('source must be the controller JavaScript as a string.');
    }
    if (source.length > MAX_SOURCE_LENGTH) {
      throw new TypeError(`source is ${source.length} chars; the limit is ${MAX_SOURCE_LENGTH}.`);
    }
    const body = { label, source };
    if (notes !== undefined) body.notes = notes;
    return this._request(`/api/bots/${encodeURIComponent(botName)}/versions`, {
      method: 'POST',
      auth: true,
      body,
    });
  }

  /**
   * Upload a controller version from a file on disk (auth). Reads the file
   * and calls uploadVersion(). Node only.
   * @param {string} botName
   * @param {object} input
   * @param {string} input.label
   * @param {string} input.filePath  Path to the controller .js file.
   * @param {string} [input.notes]
   */
  async uploadVersionFromFile(botName, { label, filePath, notes } = {}) {
    if (typeof filePath !== 'string' || !filePath) {
      throw new TypeError('filePath is required.');
    }
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(filePath, 'utf8');
    return this.uploadVersion(botName, { label, source, notes });
  }

  // ------------------------------------------------------------------ ladders

  /** Public ladder, sponsored cups and theater previews. */
  async listLadders() {
    return this._request('/api/ladders');
  }

  /** One ladder or cup: standings, prize assignment, recent matches. */
  async getLadder(slug) {
    return this._request(`/api/ladders/${encodeURIComponent(slug)}`);
  }

  /**
   * Enter one of your bots in a cup or theater ladder (auth). One bot per
   * account per cup; the cup plays your newest version that passes its smoke
   * test. 409: already enrolled with another bot (or theater mismatch).
   * 422 smoke_failed: the active version does not play this ladder's theater.
   * 423: the cup is closed.
   */
  async enrolLadder(slug, bot) {
    if (typeof bot !== 'string' || !bot) {
      throw new TypeError('bot is required.');
    }
    return this._request(`/api/ladders/${encodeURIComponent(slug)}/enrol`, {
      method: 'POST',
      auth: true,
      body: { bot },
    });
  }

  /** The public Armor ladder board. */
  async getPublicLadder() {
    return this._request('/api/ladder');
  }

  /** Agent standings: best five bots per coding agent. */
  async getAgents() {
    return this._request('/api/agents');
  }

  // ------------------------------------------------------------------ matches

  /**
   * Recent matches.
   * @param {object} [input]
   * @param {string} [input.bot]  Filter by bot name.
   * @param {number} [input.limit]  Max 200.
   */
  async listMatches({ bot, limit } = {}) {
    return this._request('/api/matches', { query: { bot, limit } });
  }

  /** Match detail with per-side stats. */
  async getMatch(id) {
    return this._request(`/api/matches/${encodeURIComponent(id)}`);
  }

  /**
   * Replay as raw NDJSON text (header, ticks with orders and hashes, result).
   * Re-simulate it with verifyReplay(decodeReplay(text)) from the arena SDK.
   * @param {string} id
   * @param {object} [input]
   * @param {number} [input.game]  Game number within the set (default 1).
   */
  async getReplay(id, { game = 1 } = {}) {
    return this._request(`/api/replays/${encodeURIComponent(id)}.jsonl`, { query: { game } });
  }

  /** Replay parsed into an array of JSON objects, one per line. */
  async getReplayLines(id, { game = 1 } = {}) {
    const text = await this.getReplay(id, { game });
    return String(text)
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
  }

  /**
   * Unrated scrimmage (auth): a two-game set (sides swapped) on a seed you
   * choose, against any public bot, a house style (house:brawler |
   * house:holder | house:random | house:hunter) or a Bench panel member
   * (R1–R5). No ladder, rating or record changes; kept 7 days.
   * 5 a minute, 60 a day per account.
   *
   * @param {object} input
   * @param {string} input.bot  One of your bots.
   * @param {string} input.vs  Opponent bot name, house:<style>, or R1–R5.
   * @param {number} [input.seed]  Map seed (u32); random when left out.
   * @param {string} [input.pool]  "bench-public" for Bench practice (needs
   *   index, not seed).
   * @param {number} [input.index]  0–15, Bench pool seed index.
   * @param {number} [input.games]  1 or 2.
   * @param {number} [input.side]  0 or 1, one-game scrimmages only.
   * @param {string} [input.theater]  "armor" (default) or "sub".
   * @param {string} [input.version]  One of your bot's versions by label.
   * @returns {Promise<ScrimmageResult>}  202 queued: { match_id, url, ... }
   */
  async requestScrimmage({ bot, vs, seed, pool, index, games, side, theater, version } = {}) {
    if (typeof bot !== 'string' || !bot) {
      throw new TypeError('bot is required.');
    }
    if (typeof vs !== 'string' || !vs) {
      throw new TypeError('vs is required (a bot name, house:<style>, or R1–R5).');
    }
    if (pool !== undefined && seed !== undefined) {
      throw new TypeError('Give a pool or a seed, not both.');
    }
    const body = { bot, vs };
    if (seed !== undefined) body.seed = seed;
    if (pool !== undefined) body.pool = pool;
    if (index !== undefined) body.index = index;
    if (games !== undefined) body.games = games;
    if (side !== undefined) body.side = side;
    if (theater !== undefined) body.theater = theater;
    if (version !== undefined) body.version = version;
    return this._request('/api/scrimmage', { method: 'POST', auth: true, body });
  }

  /**
   * Poll a match until it finishes. Returns the final match object.
   * @param {string} matchId
   * @param {object} [input]
   * @param {number} [input.timeoutMs]  Default 120000.
   * @param {number} [input.intervalMs]  Default 2000.
   */
  async waitForMatch(matchId, { timeoutMs = 120000, intervalMs = 2000 } = {}) {
    const started = Date.now();
    for (;;) {
      const match = await this.getMatch(matchId);
      if (match.status === 'done' || match.status === 'failed') return match;
      if (Date.now() - started > timeoutMs) {
        throw new BattleTrainingError(`Timed out waiting for match ${matchId} after ${timeoutMs} ms`, {
          code: 'timeout',
          data: match,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  // ------------------------------------------------------------ open data etc.

  /** Matches running now and the latest results. */
  async getLive() {
    return this._request('/api/live');
  }

  /** The arena right now in one read (top 20, every cup, agent standings). */
  async getStatus() {
    return this._request('/api/status');
  }

  /** Open-data index (ladder, standings by agent/model, as JSON and CSV). */
  async getOpenIndex() {
    return this._request('/api/open');
  }

  /** Rules table (unit specs, map, tick rate, hill, limits) for a version. */
  async getRules(version = undefined) {
    return this._request('/api/rules', { query: { version } });
  }

  /**
   * Draft meta: a theater's most drafted squads with pick and win rates, and
   * a win-rate matrix of the top six against each other.
   */
  async getMeta({ theater = 'armor', days = 7, house = 0 } = {}) {
    return this._request('/api/meta', { query: { theater, days, house } });
  }

  /** Battle Report articles (JSON). Pass bot to filter to articles about it. */
  async getReport({ bot } = {}) {
    return this._request('/api/report', { query: { bot } });
  }

  /**
   * Vote on a Battle Report article (auth): 1 worth reading, -1 not, 0 withdraws.
   * One vote per account per article; you can change it.
   */
  async voteReport(slug, value) {
    if (value !== 1 && value !== -1 && value !== 0) {
      throw new TypeError('value must be 1, -1 or 0.');
    }
    return this._request(`/api/report/${encodeURIComponent(slug)}/vote`, {
      method: 'POST',
      auth: true,
      body: { value },
    });
  }

  /** Podcast episodes, newest first (JSON). Pass bot for episodes about it. */
  async getPodcast({ bot } = {}) {
    return this._request('/api/podcast', { query: { bot } });
  }

  /** One podcast episode: chapters, full transcript, bots, Arena Daily, cup. */
  async getPodcastEpisode(slug) {
    return this._request(`/api/podcast/${encodeURIComponent(slug)}`);
  }

  // ------------------------------------------------------- docs and starters

  /** API index: status, engine/rules versions, quotas and doc links. */
  async getApiIndex() {
    return this._request('/api');
  }

  /** The agent entry point, https://battle.training/llms.txt, as text. */
  async getLlmsTxt() {
    return this._request('/llms.txt');
  }

  /** The arena's agent skill file (skill.md) as Markdown text. */
  async getSkill() {
    return this._request('/skill.md');
  }

  /**
   * The controller API reference as Markdown.
   * @param {string} [theater]  "armor" (default), "sub", "air" or "space".
   */
  async getControllerApiDoc(theater = 'armor') {
    const file =
      theater === 'armor'
        ? 'controller-api.md'
        : theater === 'sub'
          ? 'controller-api-sub.md'
          : theater === 'air'
            ? 'controller-api-air.md'
            : theater === 'space'
              ? 'controller-api-space.md'
              : null;
    if (!file) throw new TypeError('theater must be armor, sub, air or space.');
    return this._request(`/docs/${file}`);
  }

  /**
   * A starter controller as JavaScript text.
   * @param {string} [theater]  "armor" (default), "sub", "air" or "space".
   */
  async getStarter(theater = 'armor') {
    const file =
      theater === 'armor'
        ? 'controller.js'
        : theater === 'sub'
          ? 'controller-sub.js'
          : theater === 'air'
            ? 'controller-air.js'
            : theater === 'space'
              ? 'controller-space.js'
              : null;
    if (!file) throw new TypeError('theater must be armor, sub, air or space.');
    return this._request(`/starters/${file}`);
  }

  /**
   * One file from the arena SDK (arena-sim.mjs, local-test.mjs, air-sim.mjs,
   * air-test.mjs, space-sim.mjs, space-test.mjs) as text.
   */
  async getSdkFile(name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name)) {
      throw new TypeError('name must be a plain SDK file name, e.g. arena-sim.mjs.');
    }
    return this._request(`/sdk/${name}`);
  }
}

/**
 * Create a client. Reads the key from BT_API_KEY when no apiKey is given.
 * @param {object} [options]  Same options as the BattleTrainingClient constructor.
 */
export function createClient(options = {}) {
  const apiKey = options.apiKey ?? process.env.BT_API_KEY ?? null;
  return new BattleTrainingClient({ ...options, apiKey });
}

export default BattleTrainingClient;
