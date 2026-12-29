/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * ADR-034 step 2 for AuditLog on real PostgreSQL: migration 0040, and dual
 * inserts through the real pgTableAdapter SQL, with verify finding both
 * stores equal and pg-read reading a row back in the lean Mongo shape.
 */
const fs = require('fs');
const path = require('path');
const { Types } = require('mongoose');

const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({
  pool: { query: (...args) => mockDb.pool.query(...args) },
}));

const { createRealPgSchema } = require('../utils/realPgSchema');
const { tombstoneSqlFor } = require('../utils/personRecordTombstones');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const AuditLog = require('../../models/AuditLog');
const { auditLogStore, recordAudit } = require('../../repositories/auditLogRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
// With 0051's part for this table (F850): its stores delete through tombstones.
const MIGRATION = `${fs.readFileSync(path.join(__dirname, '../../config/migrations/0040_audit_logs.sql'), 'utf8')}
${tombstoneSqlFor('audit_logs')}`;
const ENV = 'STORE_MODE_AUDIT_LOG';

real('AuditLog on real PostgreSQL (ADR-034 step 2)', () => {
  let database;

  beforeAll(async () => {
    await setupMongoDb();
    await AuditLog.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
    await AuditLog.deleteMany({});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    delete process.env[ENV];
    jest.restoreAllMocks();
    if (database) await database.close();
  });

  it('0040 is a no-op on a second run, with the action and created_at indexes', async () => {
    await database.pool.query(MIGRATION);
    const { rows } = await database.pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
        AND tablename = 'audit_logs' ORDER BY indexname`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      'audit_logs_action', 'audit_logs_created_at', 'audit_logs_deleted', 'audit_logs_pkey',
    ]);
  });

  it('dual: a NUL in a pod name copies as U+FFFD, which Postgres accepts, and verify agrees', async () => {
    process.env[ENV] = 'dual';
    await recordAudit({ action: 'pod.renamed', detail: 'name=A\u0000B previous=Old' });
    const doc = await AuditLog.findOne({ action: 'pod.renamed' }).lean();
    expect(doc.detail).toBe('name=A\u0000B previous=Old');
    expect(doc.pgPending).toBeUndefined();
    const { rows } = await database.pool.query('SELECT detail FROM audit_logs WHERE id = $1', [String(doc._id)]);
    expect(rows).toEqual([{ detail: 'name=A\uFFFDB previous=Old' }]);
    expect(await auditLogStore().verify()).toMatchObject({
      mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0,
    });
  });

  it('dual: each insert lands once in both stores, verify finds them equal, and pg-read reads one back', async () => {
    process.env[ENV] = 'dual';
    const userId = new Types.ObjectId();
    const target = new Types.ObjectId().toString();
    await recordAudit({
      action: 'pod.join_policy_changed',
      target,
      detail: 'joinPolicy=invite previous=legacy-open',
      userId: userId.toString(),
      ip: '203.0.113.7',
      userAgent: 'test-agent/1.0',
    });
    await recordAudit({ action: 'agent_connect_code_redeem', detail: 'unknown' });

    const docs = await AuditLog.find({}).sort({ action: -1 }).lean();
    expect(docs.map((d) => d.pgVersion)).toEqual([1, 1]);
    const { rows } = await database.pool.query('SELECT * FROM audit_logs ORDER BY action DESC');
    expect(rows).toEqual([
      {
        id: String(docs[0]._id),
        action: 'pod.join_policy_changed',
        file_name: null,
        target,
        detail: 'joinPolicy=invite previous=legacy-open',
        user_id: String(userId),
        ip: '203.0.113.7',
        user_agent: 'test-agent/1.0',
        created_at: docs[0].createdAt,
        pg_version: 1,
        pg_deleted: false,
        deleted_at: null,
      },
      {
        id: String(docs[1]._id),
        action: 'agent_connect_code_redeem',
        file_name: null,
        target: null,
        detail: 'unknown',
        user_id: null,
        ip: null,
        user_agent: null,
        created_at: docs[1].createdAt,
        pg_version: 1,
        pg_deleted: false,
        deleted_at: null,
      },
    ]);
    const verified = await auditLogStore().verify();
    expect(verified).toMatchObject({
      mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0,
    });
    expect(verified.checksumPg).toBe(verified.checksumMongo);

    process.env[ENV] = 'pg-read';
    for (const doc of docs) {
      const { pgVersion, pgPending, __v, ...lean } = doc;
      // eslint-disable-next-line no-await-in-loop
      expect(await auditLogStore().findById(doc._id)).toEqual(lean);
    }
  });
});
