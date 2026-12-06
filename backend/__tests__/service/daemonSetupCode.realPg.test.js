/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F693: the setup-code store on real PostgreSQL. daemonSetupCode.test.js runs
 * the routes on pg-mem, which has passed SQL that broke on Postgres before, and
 * runs one query at a time, so it can't show the mint lock. Here the shipped
 * migrations run on a private schema and the service's queries run as written:
 * mint and reuse, two mints at once, reports in arrival order, the newest 20,
 * and the week.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// The repository reads `pool` from config/db-pg on each call.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const SAM = 'aaaaaaaaaaaaaaaaaaaaaa93';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbb93';
const DAY = 24 * 60 * 60 * 1000;

real('the setup-code store on real PostgreSQL (F693)', () => {
  let database;
  let pool;
  let service;
  const age = (code, ms) => pool.query(
    'UPDATE daemon_setup_codes SET created_at = $2 WHERE code = $1', [code, new Date(Date.now() - ms)],
  );
  const codesOf = async (userId) => (await pool.query(
    'SELECT code FROM daemon_setup_codes WHERE user_id = $1', [userId],
  )).rows.map((row) => row.code);

  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      service = require('../../services/daemonSetupCode');
    });
  });
  afterEach(async () => {
    mockDbPg.pool = undefined;
    if (database) await database.close();
  });

  it('mints one code per person for a day, then a new one, and sweeps codes past the week', async () => {
    const first = await service.currentSetupCode(SAM);
    expect(first).toMatch(service.SETUP_CODE_PATTERN);
    await expect(service.currentSetupCode(SAM)).resolves.toBe(first);
    await expect(service.currentSetupCode(OTHER)).resolves.not.toBe(first);

    await age(first, 8 * DAY);
    const next = await service.currentSetupCode(SAM);
    expect(next).not.toBe(first);
    expect(await codesOf(SAM)).toEqual([next]);
  });

  // Two mints for one person at once, each held where the race is: both read
  // an empty table before the mint (findRecentCode, on pool.query), then both
  // enter the mint transaction. `withoutLock` swaps the advisory lock for a
  // no-op, so the negative control below shows the harness catches its loss.
  const mintTwiceAtOnce = async ({ withoutLock = false } = {}) => {
    const realConnect = pool.connect.bind(pool);
    const realPoolQuery = pool.query;
    // Fails loudly instead of hanging the hook after it.
    const barrier = (count) => {
      let seen = 0;
      let open;
      const opened = new Promise((resolve) => { open = resolve; });
      return async () => {
        seen += 1;
        if (seen >= count) open();
        let timer;
        const stuck = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`only ${seen} of ${count} callers arrived`)), 5000);
        });
        try { await Promise.race([opened, stuck]); } finally { clearTimeout(timer); }
      };
    };
    const bothReadFirst = barrier(2);
    // Each read runs before it waits, so both have seen the empty table before
    // either goes on to mint: a slow read can't see the other's code.
    pool.query = async (text, values) => {
      const result = await realPoolQuery.call(pool, text, values);
      if (String(text).startsWith('SELECT code FROM daemon_setup_codes')) await bothReadFirst();
      return result;
    };
    const bothReadInMint = barrier(2);
    let enteredMint = 0;
    let arrived = 0;
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
    // pg's pool.query connects with a callback, and queries with one: pass
    // those straight through (an async stand-in never calls them back, and the
    // read before the mint hung). Only the mint's own transaction, which
    // connects without one, is held at its read.
    pool.connect = (callback) => (typeof callback === 'function' ? realConnect(callback) : (async () => {
      const client = await realConnect();
      const realQuery = client.query.bind(client);
      client.query = async (text, values) => {
        if (text === 'BEGIN') enteredMint += 1;
        if (withoutLock && String(text).includes('pg_advisory_xact_lock')) return realQuery('SELECT 1');
        if (String(text).startsWith('SELECT code FROM daemon_setup_codes')) {
          // Read first, then count: each transaction's read has run before
          // either goes on, so neither can see the other's commit.
          const result = await realQuery(text, values);
          if (withoutLock) {
            // Nothing holds the second back, so the first waits for its read
            // however slow it is, and a deadline fails the test rather than
            // letting the first go on: one that commits before the second
            // reads hands it the same code, a valid schedule this control
            // must not fail on. Both read no code, and both store one.
            await bothReadInMint();
            return result;
          }
          arrived += 1;
          if (arrived >= 2) openGate();
          // With the lock the second is held before its read until the first
          // commits, so it never reads in time: the first waits for it, or
          // 500 ms, then goes on.
          await Promise.race([gate, new Promise((resolve) => { setTimeout(resolve, 500); })]);
          return result;
        }
        return realQuery(text, values);
      };
      const realRelease = client.release.bind(client);
      client.release = (destroy) => {
        client.query = realQuery;
        client.release = realRelease;
        return realRelease(destroy);
      };
      return client;
    })());
    try {
      const [a, b] = await Promise.all([service.currentSetupCode(SAM), service.currentSetupCode(SAM)]);
      return { a, b, enteredMint };
    } finally {
      pool.connect = realConnect;
      pool.query = realPoolQuery;
    }
  };

  // Without the lock each would store its own; with it, the second waits and
  // reads the first's.
  it('two mints for one person at once agree on one code', async () => {
    const { a, b, enteredMint } = await mintTwiceAtOnce();
    expect(enteredMint).toBe(2);
    expect(a).toBe(b);
    expect(await codesOf(SAM)).toEqual([a]);
  });

  it('the same two mints without the lock each store a code, so the test above needs it', async () => {
    const { a, b, enteredMint } = await mintTwiceAtOnce({ withoutLock: true });
    expect(enteredMint).toBe(2);
    expect(a).not.toBe(b);
    expect((await codesOf(SAM)).sort()).toEqual([a, b].sort());
  });

  it('keeps reports in arrival order, the newest 20, and reads them only for the owner', async () => {
    const code = await service.currentSetupCode(SAM);
    const base = Date.now() - 60_000;
    // Stored newest first, so the row ids run against arrival order.
    for (let i = 24; i >= 0; i -= 1) {
      // eslint-disable-next-line no-await-in-loop
      await service.recordSetupReport(code, {
        stage: i === 24 ? 'stopped' : 'started',
        ...(i === 24 ? { reason: 'login-failed' } : {}),
        platform: 'darwin',
        nodeMajor: 22,
        at: new Date(base + i * 1000),
      });
    }
    const reports = await service.setupReportsFor(SAM, code);
    expect(reports).toHaveLength(20);
    expect(reports.map((r) => r.at.getTime())).toEqual(Array.from({ length: 20 }, (_, i) => base + (i + 5) * 1000));
    expect(reports[19]).toEqual({
      stage: 'stopped', reason: 'login-failed', platform: 'darwin', nodeMajor: 22, at: new Date(base + 24 * 1000),
    });
    await expect(service.setupReportsFor(OTHER, code)).resolves.toBeNull();
  });

  it('a code past its week takes no report, and its owner reads it as gone', async () => {
    const code = await service.currentSetupCode(SAM);
    await service.recordSetupReport(code, { stage: 'started', at: new Date() });
    await age(code, 8 * DAY);
    await service.recordSetupReport(code, { stage: 'done', at: new Date() });
    await expect(service.setupReportsFor(SAM, code)).resolves.toBeNull();
    const { rows } = await pool.query('SELECT stage FROM daemon_setup_reports WHERE code = $1', [code]);
    expect(rows.map((row) => row.stage)).toEqual(['started']);
  });
});
