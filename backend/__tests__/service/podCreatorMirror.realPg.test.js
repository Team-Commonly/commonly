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
const LATER_OWNER = 'bbbbbbbbbbbbbbbbbbbbbb03';

real('a pod\'s new creator on real PostgreSQL (F659)', () => {
  let database;
  let PGPod;
  let mirror;
  const addPod = (id) => database.pool.query(
    "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Team', 'chat', $2)",
    [id, OLD_OWNER],
  );
  const creatorOf = async (id) => (await database.pool.query('SELECT created_by FROM pods WHERE id = $1', [id])).rows[0]?.created_by;

  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDbPg.pool = database.pool;
    await runPgMigrations(database.pool);
    // A fresh registry each time, not an isolated one: the mirror write loads
    // the PG model lazily, at call time, and must get this test's pool.
    jest.resetModules();
    // eslint-disable-next-line global-require -- loaded after the pool holder is filled
    PGPod = require('../../models/pg/Pod');
    // eslint-disable-next-line global-require -- same: reads the filled pool holder
    mirror = require('../../services/pgMirrorWrite');
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  it('moves created_by on that pod only', async () => {
    await addPod(POD);
    await addPod(OTHER_POD);
    const row = await PGPod.updateCreator(POD, NEW_OWNER, 1);
    expect(row).toMatchObject({ id: POD, created_by: NEW_OWNER });
    expect(await creatorOf(POD)).toBe(NEW_OWNER);
    expect(await creatorOf(OTHER_POD)).toBe(OLD_OWNER);
  });

  it('answers nothing for a pod the mirror doesn\'t have', async () => {
    expect(await PGPod.updateCreator(POD, NEW_OWNER, 1)).toBeUndefined();
  });

  it('a slow write from an earlier handover never puts back the creator a later one wrote', async () => {
    await addPod(POD);
    // The later handover's write lands first; the earlier one's, held up, after.
    expect(await PGPod.updateCreator(POD, LATER_OWNER, 8)).toMatchObject({ created_by: LATER_OWNER });
    expect(await PGPod.updateCreator(POD, NEW_OWNER, 5)).toBeUndefined();
    expect(await creatorOf(POD)).toBe(LATER_OWNER);
    // The same handover writing again (a retry) still lands, and so does a later one.
    expect(await PGPod.updateCreator(POD, LATER_OWNER, 8)).toMatchObject({ created_by: LATER_OWNER });
    expect(await PGPod.updateCreator(POD, OLD_OWNER, 9)).toMatchObject({ created_by: OLD_OWNER });
    expect(await creatorOf(POD)).toBe(OLD_OWNER);
  });

  describe('the mirror write a handover makes', () => {
    let warn;
    beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => warn.mockRestore());

    it('reports a pod the mirror doesn\'t have as not mirrored, and writes no row', async () => {
      expect(await mirror.mirrorPodOwnerChanged(POD, NEW_OWNER, 1)).toBe(false);
      expect((await database.pool.query('SELECT 1 FROM pods WHERE id = $1', [POD])).rowCount).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.any(String), `owner pod=${POD}`, expect.stringMatching(/no row/));
    });

    it('writes over a row a pod sync inserted after the write missed, instead of calling it newer', async () => {
      const realUpdate = PGPod.updateCreator;
      let inserted = false;
      // The write misses: no row yet. A pod sync then inserts one from an
      // older copy, with the old creator and no generation.
      const spy = jest.spyOn(PGPod, 'updateCreator').mockImplementation(async (...args) => {
        const row = await realUpdate.apply(PGPod, args);
        if (!row && !inserted) {
          inserted = true;
          await addPod(POD);
        }
        return row;
      });
      try {
        expect(await mirror.mirrorPodOwnerChanged(POD, NEW_OWNER, 5)).toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(inserted).toBe(true);
      expect(await creatorOf(POD)).toBe(NEW_OWNER);
    });

    it('reports a row that keeps an older creator under no newer generation as not mirrored', async () => {
      await addPod(POD);
      // Every write misses, as if the row kept changing under it.
      const spy = jest.spyOn(PGPod, 'updateCreator').mockResolvedValue(undefined);
      try {
        expect(await mirror.mirrorPodOwnerChanged(POD, NEW_OWNER, 5)).toBe(false);
      } finally {
        spy.mockRestore();
      }
      expect(warn).toHaveBeenCalledWith(expect.any(String), `owner pod=${POD}`, expect.stringMatching(/changed under/));
    });

    it('reports a write a later handover superseded as mirrored, and keeps the later creator', async () => {
      await addPod(POD);
      expect(await mirror.mirrorPodOwnerChanged(POD, LATER_OWNER, 8)).toBe(true);
      expect(await mirror.mirrorPodOwnerChanged(POD, NEW_OWNER, 5)).toBe(true);
      expect(await creatorOf(POD)).toBe(LATER_OWNER);
      expect((await database.pool.query('SELECT owner_generation FROM pods WHERE id = $1', [POD])).rows[0].owner_generation)
        .toBe('8');
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
