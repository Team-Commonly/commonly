/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F840: the run-report store on real PostgreSQL. agentRunReport.test.js runs the
 * routes on pg-mem, which has passed SQL that broke on Postgres before. Here the
 * shipped migrations run on a private schema and the store's queries run as
 * written: ids on the first row, the newest 20, the newest line, 90 days, deletion.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// The repository reads `pool` from config/db-pg on each call.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const OWNER = 'aaaaaaaaaaaaaaaaaaaaa840';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbb840';
const AGENT = 'cccccccccccccccccccc840a';
const DAY = 24 * 60 * 60 * 1000;
const EPOCH = new Date(0);

real('the run-report store on real PostgreSQL (F840)', () => {
  let database;
  let pool;
  let store;
  const remember = (codeHash, ownerUserId = OWNER, agentUserId = AGENT) => (
    store.rememberCode({ codeHash, agentUserId, ownerUserId })
  );
  const rows = async () => (await pool.query('SELECT * FROM agent_run_reports ORDER BY at, id')).rows;

  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      store = require('../../repositories/agentRunReportRepository');
    });
  });
  afterEach(async () => {
    mockDbPg.pool = undefined;
    if (database) await database.close();
  });

  it('keeps the person and agent ids from the first report, and nothing for a code nobody made', async () => {
    await remember('one');
    const at = new Date();
    await expect(store.appendReport('one', { stage: 'stopped', reason: 'node-too-old', platform: 'linux', nodeMajor: 18, at }, EPOCH, 20))
      .resolves.toBe(true);
    await expect(store.appendReport('nobody', { stage: 'started', at }, EPOCH, 20)).resolves.toBe(false);
    expect(await rows()).toMatchObject([{
      owner_user_id: OWNER, agent_user_id: AGENT, stage: 'stopped', reason: 'node-too-old', platform: 'linux', node_major: 18,
    }]);
    expect(await store.reportsForOwner(OWNER, EPOCH, 50)).toEqual([
      { codeHash: 'one', agentUserId: AGENT, stage: 'stopped', reason: 'node-too-old', at },
    ]);
    expect(await store.reportsForOwner(OTHER, EPOCH, 50)).toEqual([]);
  });

  it('keeps the newest 20 by arrival, ids breaking a tie, and leaves another code alone', async () => {
    await remember('one');
    await remember('two');
    const at = new Date();
    await store.appendReport('two', { stage: 'started', at: new Date(at.getTime() - DAY) }, EPOCH, 20);
    for (let i = 0; i < 23; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- in order: the ids break the tie
      await store.appendReport('one', { stage: 'started', nodeMajor: i, at }, EPOCH, 20);
    }
    const kept = await rows();
    expect(kept.filter((r) => r.code_hash === 'one').map((r) => r.node_major)).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
    expect(kept.filter((r) => r.code_hash === 'two')).toHaveLength(1);
  });

  it('finds each agent\'s newest line, among this person\'s only', async () => {
    await remember('old');
    await pool.query('UPDATE agent_run_codes SET created_at = $1', [new Date(Date.now() - DAY)]);
    await remember('new');
    await remember('theirs', OTHER);
    const newest = await store.newestCodes(OWNER, [AGENT, 'dddddddddddddddddddd840d']);
    expect([...newest].map(([agent, line]) => [agent, line.codeHash])).toEqual([[AGENT, 'new']]);
    expect((await store.newestCodes(OWNER, [])).size).toBe(0);
  });

  it('sweeps both tables by age, and deletion takes one person\'s rows only', async () => {
    await remember('one');
    await remember('two', OTHER);
    await store.appendReport('one', { stage: 'started', at: new Date(Date.now() - 91 * DAY) }, EPOCH, 20);
    await store.appendReport('one', { stage: 'started', at: new Date(Date.now() - 89 * DAY) }, EPOCH, 20);
    await store.appendReport('two', { stage: 'started', at: new Date() }, EPOCH, 20);
    await store.sweepBefore(new Date(Date.now() - 90 * DAY));
    expect((await rows()).map((r) => r.code_hash)).toEqual(['one', 'two']);
    await store.removeForOwner(OWNER);
    expect((await rows()).map((r) => r.owner_user_id)).toEqual([OTHER]);
    expect((await pool.query('SELECT owner_user_id FROM agent_run_codes')).rows).toEqual([{ owner_user_id: OTHER }]);
  });
});
