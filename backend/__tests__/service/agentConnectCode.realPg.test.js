/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F782: the connect-code store's replace-only-older on real PostgreSQL. The
 * move suite runs it on pg-mem, which returns the kept row when an
 * `ON CONFLICT ... DO UPDATE ... WHERE` skips its update; Postgres returns no
 * row. Here the shipped migrations run on a private schema and the
 * repository's statement runs as written.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// The repository reads `pool` from config/db-pg on each call.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const AGENT = 'aaaaaaaaaaaaaaaaaaaaaa82';
const MINUTE = 60 * 1000;

real('the connect-code store on real PostgreSQL (F782)', () => {
  let database;
  let pool;
  let codes;
  const row = (codeHash) => ({
    codeHash,
    agentUserId: AGENT,
    tokenHash: `token-of-${codeHash}`,
    sealed: 'c2VhbGVk',
    iv: 'aXY=',
    tag: 'dGFn',
    expiresAt: new Date(Date.now() + 30 * MINUTE),
  });
  const stored = async () => (await pool.query(
    'SELECT code_hash FROM agent_connect_codes WHERE agent_user_id = $1', [AGENT],
  )).rows.map((entry) => entry.code_hash);

  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      codes = require('../../repositories/agentConnectCodeRepository');
    });
  });
  afterEach(async () => {
    mockDbPg.pool = undefined;
    if (database) await database.close();
  });

  it('keeps a code made after the cutoff, and says this one was not stored', async () => {
    const made = new Date();
    await expect(codes.replaceForAgent(row('newer'), made)).resolves.toBe(true);

    await expect(codes.replaceForAgent(row('older-move'), new Date(made.getTime() + MINUTE), {
      replacesOnlyBefore: new Date(made.getTime() - MINUTE),
    })).resolves.toBe(false);

    expect(await stored()).toEqual(['newer']);
  });

  it('replaces a code made before the cutoff', async () => {
    const made = new Date(Date.now() - 2 * MINUTE);
    await codes.replaceForAgent(row('older'), made);

    await expect(codes.replaceForAgent(row('move'), new Date(), {
      replacesOnlyBefore: new Date(made.getTime() + MINUTE),
    })).resolves.toBe(true);

    expect(await stored()).toEqual(['move']);
  });

  it('without a cutoff, always replaces', async () => {
    const made = new Date();
    await codes.replaceForAgent(row('first'), made);

    await expect(codes.replaceForAgent(row('second'), new Date(made.getTime() - MINUTE))).resolves.toBe(true);

    expect(await stored()).toEqual(['second']);
  });
});
