/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F837's two queries on real PostgreSQL: the line as it is written, and the read
 * that keeps it to once a day. requestNotTaken.test.js covers who is told what.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// The service reads `pool` from config/db-pg on each call.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const { emitRequestNotTakenLine, hasRequestNotTakenLineSince } = require('../../services/systemActionLineService');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const POD = 'aaaaaaaaaaaaaaaaaaaaaa37';
const HOUR = 60 * 60 * 1000;

real('the line for a request one agent did not take, on real PostgreSQL (F837)', () => {
  let database;
  let pool;

  beforeAll(async () => {
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    await pool.query("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Team', 'chat', 'ana')", [POD]);
  });
  afterAll(async () => {
    if (database) await database.close();
  });

  it('is found for the pair that day, and not for another pair, pod or day', async () => {
    const { rows: [{ id }] } = await pool.query(
      "INSERT INTO messages (pod_id, user_id, content) VALUES ($1, 'scout-user', '@builder please') RETURNING id", [POD],
    );
    await emitRequestNotTakenLine({
      podId: POD, actorUserId: 'builder-user', actorUsername: 'builder', actorIsBot: true,
      agentLabel: 'Builder', agentKey: 'builder:default', askerLabel: 'Scout', askerKey: 'scout:default',
      ownerName: 'Bo', open: false, messageId: String(id),
    });

    const { rows } = await pool.query("SELECT * FROM messages WHERE message_type = 'system'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pod_id: POD, reply_to_message_id: id, thread_root_id: null, payload: { action: 'request-not-taken', ownerName: 'Bo' },
    });

    const since = new Date(Date.now() - HOUR);
    const found = (podId, agentKey, askerKey, from = since) => hasRequestNotTakenLineSince(podId, agentKey, askerKey, from);
    expect(await found(POD, 'builder:default', 'scout:default')).toBe(true);
    expect(await found(POD, 'builder:default', 'helper:default')).toBe(false);
    expect(await found(POD, 'scout:default', 'builder:default')).toBe(false);
    expect(await found('aaaaaaaaaaaaaaaaaaaaaa38', 'builder:default', 'scout:default')).toBe(false);
    expect(await found(POD, 'builder:default', 'scout:default', new Date(Date.now() + HOUR))).toBe(false);
  });
});
