/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F850 on real PostgreSQL, on the schema every shipped migration builds: the
 * age and read-point queries, what a deleted person's rows become, the 90-day
 * tool trail, and in dual mode a tombstone for each copy the pass deletes.
 */
const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: (...args) => mockDb.pool.query(...args),
    connect: (...args) => mockDb.pool.connect(...args),
  },
}));

const { Types } = require('mongoose');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const Pod = require('../../models/Pod');
const ToolCall = require('../../models/ToolCall');
const { auditLogStore, recordAudit } = require('../../repositories/auditLogRepository');
const { needsYouEmailStore, claimNeedsYouEmail } = require('../../repositories/needsYouEmailRepository');
const { emailQuotaStore, claimEmailSlot } = require('../../repositories/needsYouEmailQuotaRepository');
const { waitlistRequestStore, createWaitlistRequest } = require('../../repositories/waitlistRequestRepository');
const {
  stalledConnectEpisodeStore, claimStalledConnectEpisode, resolveStalledConnectEpisode,
} = require('../../repositories/stalledConnectEpisodeRepository');
const { clearPersonRows, countPersonRows, listOldReadPoints } = require('../../repositories/personRecordRepository');
const { expirePersonRecords } = require('../../services/personRecordRetention');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const id = () => String(new Types.ObjectId());
const MODES = ['AUDIT_LOG', 'NEEDS_YOU_EMAIL', 'NEEDS_YOU_EMAIL_QUOTA', 'WAITLIST_REQUEST', 'STALLED_CONNECT_EPISODE']
  .map((name) => `STORE_MODE_${name}`);

real('records about a person on real PostgreSQL (F850)', () => {
  let database;
  const q = async (sql, params) => (await database.pool.query(sql, params)).rows;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await runPgMigrations(database.pool);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    MODES.forEach((name) => { delete process.env[name]; });
    jest.restoreAllMocks();
    await clearMongoDb();
    if (database) await database.close();
  });

  const call = (over = {}) => ToolCall.create({
    callId: id(), grantId: 'g1', agentUserId: 'seat', tool: 'linear.list_issues', argsDigest: 'a'.repeat(64), outcome: 'ok', ...over,
  });

  it('counts, then deletes, the visits, windows, sends, read points and calls past 90 days', async () => {
    const [person, pod] = [id(), id()];
    // Never read over HTTP: its age is the newest stamp it has.
    await q('INSERT INTO pod_visits (user_id, pod_id, opened_at, created_at) VALUES ($1, $2, $3, $4)', [person, pod, ago(91), ago(200)]);
    await q('INSERT INTO pod_visits (user_id, pod_id, closed_at, created_at) VALUES ($1, $2, $3, $4)', [person, id(), ago(5), ago(200)]);
    await q('INSERT INTO mention_email_state (recipient_user_id, pod_id, last_email_at) VALUES ($1, $2, $3), ($1, $4, $5), ($1, $6, NULL)',
      [person, pod, ago(91), id(), ago(5), id()]);
    await q("INSERT INTO email_sends (send_id, kind, recipient_user_id, sent_at) VALUES ('s1', 'mention', $1, $2), ('s2', 'mention', $1, $3)",
      [person, ago(91), ago(5)]);
    await call({ at: ago(91) });
    await call({ at: ago(5) });
    await Pod.collection.insertOne({ _id: new Types.ObjectId(pod), name: 'p', type: 'chat', members: [new Types.ObjectId(person)] });
    const left = id();
    await q(`INSERT INTO pod_read_points (pod_id, user_id, last_read_at, updated_at)
      VALUES ($1, $2, $3, $3), ($1, $4, $3, $3), ($5, $4, $6, $6)`, [pod, person, ago(91), left, id(), ago(5)]);

    const expected = { podVisits: 1, mentionEmailWindows: 1, emailSends: 1, toolCalls: 1, readPoints: 1, refusedAccess: 0 };
    expect(await expirePersonRecords({ now: NOW })).toMatchObject({ deleted: {}, waiting: expected, failed: [] });
    expect((await q('SELECT 1 FROM pod_visits')).length).toBe(2);
    // Made before the start date: counted, and still there. The visit was made 200 days ago.
    expect(await expirePersonRecords({ from: ago(90.5), now: NOW }))
      .toMatchObject({ deleted: { podVisits: 0, emailSends: 0, readPoints: 0 }, waiting: expected, failed: [] });
    expect(await expirePersonRecords({ from: ago(150), now: NOW })).toMatchObject({
      deleted: { ...expected, podVisits: 0 },
      waiting: { podVisits: 1, mentionEmailWindows: 0, emailSends: 0, toolCalls: 0, readPoints: 0, refusedAccess: 0 },
      failed: [],
    });
    expect(await expirePersonRecords({ from: ago(300), now: NOW })).toMatchObject({ deleted: { podVisits: 1 }, failed: [] });
    expect((await q('SELECT 1 FROM pod_visits')).length).toBe(1);
    expect((await q('SELECT 1 FROM mention_email_state')).length).toBe(2);
    expect(await q('SELECT send_id FROM email_sends')).toEqual([{ send_id: 's2' }]);
    expect((await q('SELECT 1 FROM tool_calls')).length).toBe(1);
    // The member's old point stays; the one of the person who left goes.
    expect(await q('SELECT user_id FROM pod_read_points WHERE pod_id = $1', [pod])).toEqual([{ user_id: person }]);
  });

  it('pages read points in key order without a gap or a repeat', async () => {
    for (const [pod, user] of [['a', '1'], ['a', '2'], ['b', '1'], ['b', '3'], ['c', '1']]) {
      // eslint-disable-next-line no-await-in-loop
      await q('INSERT INTO pod_read_points (pod_id, user_id, last_read_at, updated_at) VALUES ($1, $2, $3, $3)', [pod, user, ago(91)]);
    }
    const seen = [];
    let after = null;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const page = await listOldReadPoints({ cutoff: ago(90), from: null, to: null }, after, 2);
      if (!page.length) break;
      seen.push(...page.map((key) => key.podId + key.userId));
      after = page[page.length - 1];
    }
    expect(seen).toEqual(['a1', 'a2', 'b1', 'b3', 'c1']);
  });

  it('a deleted person\'s rows go; a tool call stays and names nobody', async () => {
    const [person, other, pod] = [id(), id(), id()];
    await q("INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'p', 'chat', $2)", [pod, other]);
    const [{ id: root }] = await q("INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, 'x') RETURNING id", [pod, other]);
    for (const who of [person, other]) {
      /* eslint-disable no-await-in-loop */
      await q('INSERT INTO pod_visits (user_id, pod_id, read_at) VALUES ($1, $2, now())', [who, pod]);
      await q('INSERT INTO mention_email_state (recipient_user_id, pod_id) VALUES ($1, $2)', [who, pod]);
      await q("INSERT INTO email_sends (send_id, kind, recipient_user_id, sent_at) VALUES ($1, 'mention', $1, now())", [who]);
      await q('INSERT INTO pod_read_points (pod_id, user_id, last_read_at) VALUES ($1, $2, now())', [pod, who]);
      await q('INSERT INTO thread_user_state (thread_root_id, user_id, pod_id) VALUES ($1, $2, $3)', [root, who, pod]);
      /* eslint-enable no-await-in-loop */
    }
    await call({
      callId: 'theirs', credentialOwnerId: person, onBehalfOfUserId: person, vendorError: 'no access for ada',
      vendorStatus: 403, providerRepo: 'ada/notes', providerRef: 'ada/fix',
    });
    await call({ callId: 'asked', credentialOwnerId: other, onBehalfOfUserId: person, providerRepo: 'ben/app' });
    await call({ callId: 'lent', credentialOwnerId: person, onBehalfOfUserId: other });
    const rows = {
      podVisits: 1, mentionEmailWindows: 1, emailSends: 1, readPoints: 1, threadStates: 1, refusedAccess: 0, toolCalls: 3,
    };
    expect(await countPersonRows(person)).toEqual(rows);
    expect(await clearPersonRows(person)).toEqual(rows);
    const none = Object.fromEntries(Object.keys(rows).map((name) => [name, 0]));
    expect(await clearPersonRows(person)).toEqual(none); // every sweep round runs it again
    expect(await countPersonRows(person)).toEqual(none);
    for (const [table, column] of [['pod_visits', 'user_id'], ['mention_email_state', 'recipient_user_id'],
      ['email_sends', 'recipient_user_id'], ['pod_read_points', 'user_id'], ['thread_user_state', 'user_id']]) {
      // eslint-disable-next-line no-await-in-loop
      expect({ table, rows: await q(`SELECT ${column} AS who FROM ${table}`) }).toEqual({ table, rows: [{ who: other }] });
    }
    expect(await q(`SELECT call_id, tool, outcome, vendor_status, credential_owner_id, on_behalf_of_user_id,
      vendor_error, provider_repo, provider_ref FROM tool_calls ORDER BY call_id`)).toEqual([
      {
        call_id: 'asked', tool: 'linear.list_issues', outcome: 'ok', vendor_status: null, credential_owner_id: other,
        on_behalf_of_user_id: null, vendor_error: null, provider_repo: 'ben/app', provider_ref: null,
      },
      {
        call_id: 'lent', tool: 'linear.list_issues', outcome: 'ok', vendor_status: null, credential_owner_id: null,
        on_behalf_of_user_id: other, vendor_error: null, provider_repo: null, provider_ref: null,
      },
      {
        call_id: 'theirs', tool: 'linear.list_issues', outcome: 'ok', vendor_status: 403, credential_owner_id: null,
        on_behalf_of_user_id: null, vendor_error: null, provider_repo: null, provider_ref: null,
      },
    ]);
  });

  it('the tool trail lists and counts only calls since the date it is given', async () => {
    await call({ callId: 'old', at: ago(91), outcome: 'refused' });
    await call({ callId: 'new', at: ago(5) });
    expect((await ToolCall.listForGrant('g1', 100, ago(90))).map((line) => line.callId)).toEqual(['new']);
    expect(await ToolCall.countsForGrant('g1', ago(90))).toMatchObject({ total: 1, ok: 1, refused: 0 });
    expect(await ToolCall.countsForGrant('g1')).toMatchObject({ total: 2, ok: 1, refused: 1 });
  });

  it('dual: each deleted record leaves an empty tombstone, and both stores agree', async () => {
    MODES.forEach((name) => { process.env[name] = 'dual'; });
    const person = id();
    await recordAudit({ action: 'pod.renamed', userId: person, detail: 'name=A' });
    await claimNeedsYouEmail({
      attentionItemId: new Types.ObjectId(), recipientUserId: new Types.ObjectId(person), clickToken: 'e'.repeat(48),
    });
    await claimEmailSlot(person, '2020-01-01', 5);
    await createWaitlistRequest({
      email: 'someone@example.test', name: '', organization: '', useCase: '', note: '',
    });
    const episode = await claimStalledConnectEpisode({
      installationId: new Types.ObjectId(), podId: id(), installedBy: new Types.ObjectId(person),
      installerUsername: 'someone', agentName: 'a', instanceId: 'default', displayName: 'A',
      tokenIssuedAt: ago(1), tokenSource: null, producer: 'timer', nudgedAt: NOW, status: 'open',
    });
    await resolveStalledConnectEpisode(episode._id, { status: 'resolved', resolvedAt: NOW });
    const report = await expirePersonRecords({ from: new Date('2019-01-01T00:00:00Z'), now: new Date(Date.now() + 91 * DAY) });
    expect(report.failed).toEqual([]);
    expect(report.deleted).toMatchObject({
      securityLog: 1, needsYouEmails: 1, needsYouEmailDays: 1, invitationRequests: 1, stalledConnects: 1,
    });
    for (const [table, store] of [['audit_logs', auditLogStore()], ['needs_you_emails', needsYouEmailStore()],
      ['needs_you_email_quotas', emailQuotaStore()], ['waitlist_requests', waitlistRequestStore()],
      ['stalled_connect_episodes', stalledConnectEpisodeStore()]]) {
      // eslint-disable-next-line no-await-in-loop
      const [row, ...rest] = await q(`SELECT * FROM ${table}`);
      const { id: rowId, pg_version: version, pg_deleted: deleted, deleted_at: at, ...payload } = row;
      expect({ table, rest, deleted, stamped: Boolean(at), hasId: Boolean(rowId), versioned: Number(version) > 1 })
        .toEqual({ table, rest: [], deleted: true, stamped: true, hasId: true, versioned: true });
      expect(Object.values(payload).every((value) => value === null)).toBe(true);
      // eslint-disable-next-line no-await-in-loop
      expect(await store.verify()).toMatchObject({ missing: 0, differs: 0, extra: 0 });
    }
  });
});
