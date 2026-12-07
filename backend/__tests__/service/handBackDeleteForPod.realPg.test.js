/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F714: the hand-back delete a pod deletion runs (handBackRepository.deleteForPod),
 * on real PostgreSQL with the migrated schema. podDeletionRemovesDecisions.test.js
 * covers the cascade on pg-mem; this reads the query text on the real planner.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// The repository reads `pool` from config/db-pg on each call.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const POD = 'aaaaaaaaaaaaaaaaaaaaaa71';
const OTHER_POD = 'aaaaaaaaaaaaaaaaaaaaaa72';

real('a deleted pod\'s hand-back records on real PostgreSQL (F714)', () => {
  let database;
  let pool;
  let deleteForPod;
  const addRecord = (id, podId) => pool.query(
    `INSERT INTO hand_backs
       (id, pod_id, author_agent_user_id, agent_name, instance_id, asked, reviewer_user_id, plan, status)
     VALUES ($1, $2, 'agent-1', 'scribe', 'default', '{}', 'reviewer-1', '{}', 'plan_sent')`,
    [id, podId],
  );
  const countFor = async (podId) => Number(
    (await pool.query('SELECT COUNT(*) AS n FROM hand_backs WHERE pod_id = $1', [podId])).rows[0].n,
  );

  beforeEach(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      ({ deleteForPod } = require('../../repositories/handBackRepository'));
    });
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  it('removes the deleted pod\'s records and leaves another pod\'s', async () => {
    await addRecord('hb-1', POD);
    await addRecord('hb-2', POD);
    await addRecord('hb-3', OTHER_POD);

    await deleteForPod(POD);

    expect(await countFor(POD)).toBe(0);
    expect(await countFor(OTHER_POD)).toBe(1);
  });
});
