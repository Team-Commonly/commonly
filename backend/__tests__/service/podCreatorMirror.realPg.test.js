/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F659: accepting a pod moves its creator, and the Postgres mirror follows
 * (PGPod.updateCreator). The transfer suite mocks the method; this runs its SQL
 * on real PostgreSQL with the migrated schema.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const POD = 'aaaaaaaaaaaaaaaaaaaaaa91';
const OTHER_POD = 'aaaaaaaaaaaaaaaaaaaaaa92';
const OLD_OWNER = 'bbbbbbbbbbbbbbbbbbbbbb01';
const NEW_OWNER = 'bbbbbbbbbbbbbbbbbbbbbb02';

real('a pod\'s new creator on real PostgreSQL (F659)', () => {
  let database;
  let PGPod;
  const addPod = (id) => database.pool.query(
    "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Team', 'chat', $2)",
    [id, OLD_OWNER],
  );
  const creatorOf = async (id) => (await database.pool.query('SELECT created_by FROM pods WHERE id = $1', [id])).rows[0]?.created_by;

  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDbPg.pool = database.pool;
    await runPgMigrations(database.pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      PGPod = require('../../models/pg/Pod');
    });
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  it('moves created_by on that pod only', async () => {
    await addPod(POD);
    await addPod(OTHER_POD);
    const row = await PGPod.updateCreator(POD, NEW_OWNER);
    expect(row).toMatchObject({ id: POD, created_by: NEW_OWNER });
    expect(await creatorOf(POD)).toBe(NEW_OWNER);
    expect(await creatorOf(OTHER_POD)).toBe(OLD_OWNER);
  });

  it('answers nothing for a pod the mirror doesn\'t have', async () => {
    expect(await PGPod.updateCreator(POD, NEW_OWNER)).toBeUndefined();
  });
});
