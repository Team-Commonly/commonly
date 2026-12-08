/** The person a call acted for (F658, migration 0038) through the real PostgreSQL model. */
// eslint-disable-next-line import/no-unresolved, import/extensions
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

// As toolCallCallerConfinement.test.js: the model binds `pool` at require time,
// so this stand-in forwards to a private schema the shipped migrations built.
jest.mock('../../config/db-pg', () => {
  const target = { pool: null };
  return {
    target,
    pool: {
      query: (...args) => target.pool.query(...args),
      connect: (...args) => target.pool.connect(...args),
    },
  };
});
// eslint-disable-next-line import/no-unresolved, import/extensions
const ToolCall = require('../../models/ToolCall');

const run = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const GRANT_ID = `f658-on-behalf-of-${Date.now()}`;
const ASKER = '507f1f77bcf86cd799439017';

run('ToolCall on-behalf-of on real PostgreSQL', () => {
  let database;
  let observer;

  beforeAll(async () => {
    database = await createRealPgSchema();
    observer = database.pool;
    // eslint-disable-next-line global-require, import/no-unresolved, import/extensions
    require('../../config/db-pg').target.pool = observer;
    await runPgMigrations(observer);
    await ToolCall.create({
      callId: `${GRANT_ID}-asked`,
      grantId: GRANT_ID,
      agentUserId: 'seat-a',
      tool: 'linear.list_issues',
      argsDigest: 'a'.repeat(64),
      outcome: 'ok',
      onBehalfOfUserId: ASKER,
    });
    // A run no person started records no one.
    await ToolCall.create({
      callId: `${GRANT_ID}-unasked`,
      grantId: GRANT_ID,
      agentUserId: 'seat-a',
      tool: 'linear.list_issues',
      argsDigest: 'b'.repeat(64),
      outcome: 'ok',
    });
  });

  afterAll(async () => {
    if (database) await database.close();
  });

  test('insert and list keep the asker, and leave a call no person asked for null', async () => {
    const { rows } = await observer.query(
      'SELECT call_id, on_behalf_of_user_id FROM tool_calls WHERE grant_id = $1 ORDER BY call_id',
      [GRANT_ID],
    );
    expect(rows).toEqual([
      { call_id: `${GRANT_ID}-asked`, on_behalf_of_user_id: ASKER },
      { call_id: `${GRANT_ID}-unasked`, on_behalf_of_user_id: null },
    ]);
    const lines = await ToolCall.listForGrant(GRANT_ID);
    expect(lines.find((line) => line.callId === `${GRANT_ID}-asked`).onBehalfOfUserId).toBe(ASKER);
    expect(lines.find((line) => line.callId === `${GRANT_ID}-unasked`).onBehalfOfUserId).toBeUndefined();
  });
});
