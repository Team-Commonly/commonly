/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * Refused sign-ins and file links on real PostgreSQL, on the schema every
 * shipped migration builds: one row an hour with a count, gone after 90 days
 * and with the account.
 */
const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockDb.pool.query(...args) } }));

const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { addRefusals } = require('../../repositories/refusedAccessRepository');
const { clearPersonRows, countPersonRows, expireAged } = require('../../repositories/personRecordRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const HOUR = new Date('2026-12-29T10:00:00Z');
const NEXT = new Date('2026-12-29T11:00:00Z');
const one = () => new Map([['', 1]]);

real('refused access on real PostgreSQL', () => {
  let database;
  const rows = async () => (await database.pool.query(
    'SELECT account_id, kind, target, hour, refusals FROM refused_access ORDER BY account_id, kind, hour, target',
  )).rows;

  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await runPgMigrations(database.pool);
  });
  afterEach(async () => { if (database) await database.close(); });

  it('groups by account, target and hour, and counts refusals that arrive together', async () => {
    await Promise.all(Array.from({ length: 10 }, () => addRefusals('u1', 'sign_in', one(), HOUR)));
    await addRefusals('u1', 'sign_in', one(), NEXT);
    await addRefusals('', 'sign_in', one(), HOUR);
    await Promise.all([
      addRefusals('u1', 'file_link', new Map([['f1', 1], ['f2', 1], ['', 3]]), HOUR),
      addRefusals('u1', 'file_link', new Map([['f2', 1], ['f1', 1]]), HOUR),
    ]);
    const row = (who, kind, target, hour, refusals) => ({
      account_id: who, kind, target, hour, refusals,
    });
    expect(await rows()).toEqual([
      row('', 'sign_in', '', HOUR, 1),
      row('u1', 'file_link', '', HOUR, 3), row('u1', 'file_link', 'f1', HOUR, 2), row('u1', 'file_link', 'f2', HOUR, 2),
      row('u1', 'sign_in', '', HOUR, 10), row('u1', 'sign_in', '', NEXT, 1),
    ]);
  });

  it('has no column that could hold an address, a browser or an email', async () => {
    const { rows: columns } = await database.pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'refused_access' AND table_schema = current_schema()",
    );
    expect(columns.map((column) => column.column_name).sort()).toEqual(['account_id', 'hour', 'kind', 'refusals', 'target']);
  });

  it('goes by age, and with the account', async () => {
    await addRefusals('u1', 'sign_in', one(), HOUR);
    await addRefusals('u1', 'sign_in', one(), NEXT);
    await addRefusals('u2', 'sign_in', one(), NEXT);
    const slice = { cutoff: NEXT, from: null, to: null };
    expect(await expireAged('refusedAccess', slice, false)).toBe(1);
    expect(await expireAged('refusedAccess', slice, true)).toBe(1);
    expect(await countPersonRows('u1')).toMatchObject({ refusedAccess: 1 });
    expect(await clearPersonRows('u1')).toMatchObject({ refusedAccess: 1 });
    expect((await rows()).map((row) => row.account_id)).toEqual(['u2']);
  });
});
