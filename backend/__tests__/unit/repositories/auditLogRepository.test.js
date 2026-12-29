/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
// ADR-034 step 2 for the audit log. The repository's Postgres table is the
// in-memory adapter here; Mongo is real, so validation and defaults are the
// production schema's.
const mockPg = { current: null, options: null };
jest.mock('../../../repositories/dualStore', () => {
  const actual = jest.requireActual('../../../repositories/dualStore');
  const forward = (method) => (...args) => mockPg.current[method](...args);
  return {
    ...actual,
    pgTableAdapter: (options) => {
      mockPg.options = options;
      return {
        ...Object.fromEntries(['upsert', 'remove', 'replace', 'removeAt', 'get', 'getAny', 'scan', 'findWhere']
          .map((m) => [m, forward(m)])),
        tombstones: options.tombstones,
      };
    },
  };
});
const fs = require('fs');
const path = require('path');
const { Types } = require('mongoose');
const AuditLog = require('../../../models/AuditLog');
const { auditLogStore, recordAudit } = require('../../../repositories/auditLogRepository');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');
const { fakePg } = require('../../utils/fakePgAdapter');

const ENV = 'STORE_MODE_AUDIT_LOG';

// What the pod routes pass: an action, a target, a detail, the actor and the request.
const fields = (over = {}) => ({
  action: 'pod.renamed',
  target: new Types.ObjectId().toString(),
  detail: 'name=Test pod previous=Old test pod',
  userId: new Types.ObjectId().toString(),
  ip: '203.0.113.7',
  userAgent: 'test-agent/1.0',
  ...over,
});

describe('audit log repository (ADR-034 step 2)', () => {
  beforeAll(async () => {
    await setupMongoDb();
    await AuditLog.init();
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await AuditLog.deleteMany({});
    mockPg.current = fakePg({ tombstones: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The store's 5-second flag cache outlives a test; a repair pass on an
    // empty collection resets it, so each test starts unflagged.
    process.env[ENV] = 'dual';
    await auditLogStore().repair();
    delete process.env[ENV];
    mockPg.current.calls.length = 0;
  });
  afterEach(() => {
    delete process.env[ENV];
    jest.restoreAllMocks();
  });

  const byDetail = (detail) => AuditLog.findOne({ detail }).lean();
  const upserts = () => mockPg.current.calls.filter((call) => call === 'upsert').length;
  const STORE_FIELDS = ['_id', 'createdAt', 'pgVersion', 'pgPending', 'pgDeleted'];
  const payload = (doc) => Object.fromEntries(Object.entries(doc).filter(([key]) => !STORE_FIELDS.includes(key)));
  // The pre-step-2 write, as every caller made it.
  const oldWrite = (input) => AuditLog.create(input);

  it('declares the table and the id, and no JSON column', () => {
    auditLogStore();
    expect(mockPg.options).toMatchObject({ table: 'audit_logs', idColumn: 'id' });
    expect(mockPg.options.jsonColumns).toBeUndefined();
  });

  it('names the columns 0040 creates, and nothing else', () => {
    auditLogStore();
    const sql = fs.readFileSync(path.join(__dirname, '../../../config/migrations/0040_audit_logs.sql'), 'utf8');
    const created = [...sql.matchAll(/^\s+([a-z_]+) (?:TEXT|INTEGER|TIMESTAMPTZ)/gm)].map((m) => m[1]);
    expect([mockPg.options.idColumn, ...mockPg.options.columns, 'pg_version'].sort()).toEqual(created.sort());
  });

  describe('mongo (the default)', () => {
    it('stores the same document the old create() stored, with no markers and no Postgres call', async () => {
      const input = fields();
      await oldWrite({ ...input, detail: 'old' });
      await expect(recordAudit({ ...input, detail: 'new' })).resolves.toBeUndefined();

      const before = await byDetail('old');
      const after = await byDetail('new');
      expect({ ...payload(after), detail: 'old' }).toEqual(payload(before));
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
      expect(after.createdAt).toBeInstanceOf(Date);
      expect(after.pgVersion).toBeUndefined();
      expect(after.pgPending).toBeUndefined();
      expect(mockPg.current.calls).toEqual([]);
    });

    it('defaults every field a caller leaves out to null, as before', async () => {
      await recordAudit({ action: 'agent_connect_code_redeem', detail: 'unknown' });
      expect(await byDetail('unknown')).toMatchObject({
        fileName: null, target: null, userId: null, ip: null, userAgent: null,
      });
    });

    it('rejects a missing action, or a userId that is not an id, as create() does, and writes nothing', async () => {
      const missing = fields({ action: undefined });
      const oldError = await oldWrite(missing).catch((error) => error);
      const newError = await recordAudit(missing).catch((error) => error);
      expect(newError.name).toBe('ValidationError');
      expect(Object.keys(newError.errors)).toEqual(Object.keys(oldError.errors));

      const badId = fields({ userId: 'not-an-id' });
      expect((await recordAudit(badId).catch((error) => error)).name)
        .toBe((await oldWrite(badId).catch((error) => error)).name);
      expect(await AuditLog.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });
  });

  describe.each(['dual', 'pg-read'])('%s', (mode) => {
    beforeEach(() => { process.env[ENV] = mode; });

    it('stores the same document as mongo, and copies the insert once', async () => {
      const input = fields();
      delete process.env[ENV];
      await recordAudit({ ...input, detail: 'in mongo' });
      process.env[ENV] = mode;

      await recordAudit({ ...input, detail: 'in dual' });
      const mongoDoc = await byDetail('in mongo');
      const doc = await byDetail('in dual');
      expect({ ...payload(doc), detail: 'in mongo' }).toEqual(payload(mongoDoc));
      expect(doc.pgVersion).toBe(1);
      expect(doc.pgPending).toBeUndefined();
      expect(upserts()).toBe(1);
      expect(mockPg.current.rows.get(String(doc._id))).toEqual({
        row: {
          id: String(doc._id),
          action: 'pod.renamed',
          file_name: null,
          target: input.target,
          detail: 'in dual',
          user_id: input.userId,
          ip: '203.0.113.7',
          user_agent: 'test-agent/1.0',
          created_at: doc.createdAt,
        },
        version: 1,
      });
      // The mongo-mode document was never copied.
      expect(await auditLogStore().verify()).toMatchObject({
        mongo: 2, pg: 1, missing: 1, differs: 0, extra: 0,
      });
    });

    // Postgres TEXT refuses NUL, so the fake adapter does too, as Postgres
    // words it. A pod name with one passes the route's checks.
    it('a NUL in a free-form field is stored in Postgres as U+FFFD, kept in Mongo, and verify agrees', async () => {
      const { upsert } = mockPg.current;
      mockPg.current.upsert = (row, version) => (
        Object.values(row).some((value) => typeof value === 'string' && value.includes('\u0000'))
          ? Promise.reject(new Error('invalid byte sequence for encoding "UTF8": 0x00'))
          : upsert(row, version));
      await recordAudit(fields({ detail: 'name=A\u0000B previous=Old', userAgent: 'agent\u0000x' }));
      const doc = await AuditLog.findOne({ action: 'pod.renamed' }).lean();
      expect(doc.detail).toBe('name=A\u0000B previous=Old');
      expect(doc.userAgent).toBe('agent\u0000x');
      expect(doc.pgPending).toBeUndefined();
      expect(mockPg.current.rows.get(String(doc._id)).row).toMatchObject({
        detail: 'name=A\uFFFDB previous=Old', user_agent: 'agent\uFFFDx',
      });
      const verified = await auditLogStore().verify();
      expect(verified).toMatchObject({
        mongo: 1, pg: 1, missing: 0, differs: 0, extra: 0,
      });
      expect(verified.checksumPg).toBe(verified.checksumMongo);
    });

    it('each insert is its own document and its own copy', async () => {
      await Promise.all([1, 2, 3].map((n) => recordAudit(fields({ detail: `change ${n}` }))));
      expect(await AuditLog.countDocuments({})).toBe(3);
      expect(mockPg.current.rows.size).toBe(3);
      expect(upserts()).toBe(3);
      expect(await auditLogStore().verify()).toMatchObject({
        mongo: 3, pg: 3, missing: 0, differs: 0, extra: 0,
      });
    });

    it('rejects a missing action as create() does, before any write or copy', async () => {
      const error = await recordAudit(fields({ action: undefined })).catch((e) => e);
      expect(error.name).toBe('ValidationError');
      expect(Object.keys(error.errors)).toEqual(['action']);
      expect(await AuditLog.countDocuments({})).toBe(0);
      expect(mockPg.current.calls).toEqual([]);
    });

    it('a failed copy still resolves, keeps the marker, and repair finishes it', async () => {
      mockPg.current.failNext('upsert');
      await expect(recordAudit(fields({ detail: 'flaky' }))).resolves.toBeUndefined();
      expect(await byDetail('flaky')).toMatchObject({ pgVersion: 1, pgPending: 1 });
      expect(mockPg.current.rows.size).toBe(0);

      expect(await auditLogStore().repair()).toMatchObject({ copied: 1, failed: 0 });
      const doc = await byDetail('flaky');
      expect(doc.pgPending).toBeUndefined();
      expect(mockPg.current.rows.get(String(doc._id))).toMatchObject({ row: { detail: 'flaky' }, version: 1 });
      expect(await auditLogStore().verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    });

    it('a Postgres that throws on every call never fails the caller', async () => {
      mockPg.current.failNext('upsert', 100);
      mockPg.current.failNext('get', 100);
      await expect(recordAudit(fields({ detail: 'down' }))).resolves.toBeUndefined();
      expect(await byDetail('down')).toMatchObject({ pgVersion: 1, pgPending: 1 });
    });

    it('backfill copies entries written before dual, and verify agrees', async () => {
      delete process.env[ENV];
      await recordAudit(fields({ detail: 'before dual' }));
      process.env[ENV] = mode;
      // A pre-dual document written directly, with no defaults and no createdAt.
      await AuditLog.collection.insertOne({ action: 'attachment.token.mint', detail: 'bare' });
      const store = auditLogStore();
      expect(await store.verify()).toMatchObject({ mongo: 2, pg: 0, missing: 2 });
      expect(await store.backfill({ dryRun: false })).toMatchObject({ scanned: 2, inserted: 2 });
      const bare = await byDetail('bare');
      expect(mockPg.current.rows.get(String(bare._id))).toEqual({
        row: {
          id: String(bare._id),
          action: 'attachment.token.mint',
          file_name: null,
          target: null,
          detail: 'bare',
          user_id: null,
          ip: null,
          user_agent: null,
          created_at: null,
        },
        version: 0,
      });
      const verified = await store.verify();
      expect(verified).toMatchObject({
        mongo: 2, pg: 2, missing: 0, differs: 0, extra: 0,
      });
      expect(verified.checksumPg).toBe(verified.checksumMongo);
    });
  });

  it('the store reads a row back in the shape a lean Mongo read returns', async () => {
    process.env[ENV] = 'dual';
    await recordAudit(fields({ detail: 'round trip' }));
    await recordAudit({ action: 'attachment.token.mint', fileName: 'test.png', detail: 'sparse' });
    process.env[ENV] = 'pg-read';
    for (const detail of ['round trip', 'sparse']) {
      // eslint-disable-next-line no-await-in-loop
      const doc = await byDetail(detail);
      // eslint-disable-next-line no-await-in-loop
      const read = await auditLogStore().findById(doc._id);
      const { pgVersion, pgPending, __v, ...lean } = doc;
      expect(read).toEqual(lean);
    }
  });

  it('pg: refuses until step 4, before any write', async () => {
    process.env[ENV] = 'pg';
    await expect(recordAudit(fields())).rejects.toThrow(/not supported in pg mode until step 4/);
    expect(await AuditLog.countDocuments({})).toBe(0);
    expect(mockPg.current.calls).toEqual([]);
  });
});
