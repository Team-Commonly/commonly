/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F659 on real PostgreSQL: a pod delete removes the pod's Postgres row in a
 * transaction that commits only once Mongo's guarded delete removed the pod.
 * A delete whose guard refuses at the end (its claim ran out while the
 * Postgres delete waited) keeps the mirror row and its members, so the pod
 * that stays still has them. Row locks and ON DELETE CASCADE are engine
 * behaviour, so this runs on a real server.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// The cascade and the Postgres models read `pool` from config/db-pg; this
// holder is filled with the test schema's pool before they're required.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const PERSON = 'bbbbbbbbbbbbbbbbbbbbbb01';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbb02';

real('a pod delete refused at its last write keeps the Postgres mirror (F659)', () => {
  let database;
  let pool;
  let deletePodCascade;
  let DeleteClaimLost;
  let Pod;

  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    ({ deletePodCascade, DeleteClaimLost } = require('../../services/podDeletionService'));
    Pod = require('../../models/Pod');
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    if (database) await database.close();
    await closeMongoDb();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await pool.query('TRUNCATE pods, pod_members RESTART IDENTITY CASCADE');
  });

  const mirrored = async (podId) => ({
    pod: (await pool.query('SELECT id FROM pods WHERE id = $1', [podId])).rowCount,
    members: (await pool.query('SELECT user_id FROM pod_members WHERE pod_id = $1 ORDER BY user_id', [podId]))
      .rows.map((row) => row.user_id),
  });
  /** A pod in Mongo and its Postgres mirror, with this delete's claim on it. */
  const claimedPod = async () => {
    const pod = await Pod.create({
      name: 'Team', type: 'chat', createdBy: PERSON, members: [PERSON, OTHER],
      deletingAt: new Date(), deleteClaimId: 'this-delete',
    });
    const podId = String(pod._id);
    await pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Team', 'chat', $2)", [podId, PERSON]);
    await pool.query('INSERT INTO pod_members (pod_id, user_id) VALUES ($1, $2), ($1, $3)', [podId, PERSON, OTHER]);
    return podId;
  };
  const stillHeld = (write) => write({ deleteClaimId: 'this-delete' });

  it('keeps the row and its members when the claim runs out while the Postgres delete waits', async () => {
    const podId = await claimedPod();
    const realDeleteOne = Pod.deleteOne;
    // The claim runs out (another delete takes the pod over) just before
    // Mongo's guarded delete, after the Postgres delete was issued.
    jest.spyOn(Pod, 'deleteOne').mockImplementation(async function takenOver(...args) {
      await Pod.updateOne({ _id: podId }, { $set: { deleteClaimId: 'another-delete' } });
      return realDeleteOne.apply(Pod, args);
    });

    await expect(deletePodCascade(podId, { stillHeld })).rejects.toBeInstanceOf(DeleteClaimLost);

    expect(await Pod.exists({ _id: podId })).not.toBeNull();
    expect(await mirrored(podId)).toEqual({ pod: 1, members: [PERSON, OTHER] });
  });

  it('removes the row and its members when Mongo\'s pod was already deleted (a solo pod\'s close)', async () => {
    const pod = await Pod.create({ name: 'Solo', type: 'chat', createdBy: PERSON, members: [PERSON] });
    const podId = String(pod._id);
    await pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Solo', 'chat', $2)", [podId, PERSON]);
    await pool.query('INSERT INTO pod_members (pod_id, user_id) VALUES ($1, $2)', [podId, PERSON]);
    // The solo-pod close deletes Mongo's pod itself, then runs the cascade
    // with no copy (soloPodService.deleteSoloPod).
    await Pod.deleteOne({ _id: podId });

    await deletePodCascade(podId, { requireAll: true, withLeftovers: true });

    expect(await mirrored(podId)).toEqual({ pod: 0, members: [] });
  });

  it('removes the row and its members with the pod when the guard holds', async () => {
    const podId = await claimedPod();

    await deletePodCascade(podId, { stillHeld });

    expect(await Pod.exists({ _id: podId })).toBeNull();
    expect(await mirrored(podId)).toEqual({ pod: 0, members: [] });
  });
});
