/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F850: which records about a person end after 90 days, which stay because
 * they stop us telling someone twice, and what goes with an account. Mongo is
 * real; the Postgres-only tables are personRecordRetention.realPg.test.js's.
 */
const mockPgRecords = {
  AGED_RECORDS: ['podVisits'],
  expireAged: jest.fn(),
  listOldReadPoints: jest.fn(),
  deleteReadPoints: jest.fn(),
  clearPersonRows: jest.fn(),
  countPersonRows: jest.fn(),
};
jest.mock('../../../repositories/personRecordRepository', () => mockPgRecords);
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const AccountDeletion = require('../../../models/AccountDeletion');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AttentionItem = require('../../../models/AttentionItem');
const AuditLog = require('../../../models/AuditLog');
const HookLedgerEvent = require('../../../models/HookLedgerEvent');
const InvitationCode = require('../../../models/InvitationCode');
const NeedsYouEmail = require('../../../models/NeedsYouEmail');
const NeedsYouEmailQuota = require('../../../models/NeedsYouEmailQuota');
const OnboardingSilenceEpisode = require('../../../models/OnboardingSilenceEpisode');
const Pod = require('../../../models/Pod');
const StalledConnectEpisode = require('../../../models/StalledConnectEpisode');
const WaitlistRequest = require('../../../models/WaitlistRequest');
const {
  deleteInvitationRequestsOf, deletePersonRecords, expirePersonRecords, personRecordsEndFrom,
} = require('../../../services/personRecordRetention');

const { Types } = mongoose;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const OLD = ago(91);
const RECENT = ago(89);
// Before every record here, so a pass with it deletes whatever is past 90 days.
const FROM = ago(400);
const slice = (from, to) => ({ cutoff: ago(90), from, to });
const oid = () => new Types.ObjectId();

// Raw inserts: they set createdAt, and leave out fields these rules don't read.
const put = async (Model, doc) => (await Model.collection.insertOne({ ...doc })).insertedId;
const audit = (over) => put(AuditLog, { action: 'pod.renamed', userId: oid(), createdAt: OLD, ...over });
const alert = (over) => put(OnboardingSilenceEpisode, {
  userId: oid(), podId: String(oid()), status: 'open', detectedAt: OLD, ...over,
});
const stall = (over) => put(StalledConnectEpisode, {
  installationId: oid(), installedBy: oid(), tokenIssuedAt: ago(100), createdAt: ago(100), status: 'resolved', resolvedAt: OLD, ...over,
});
const installation = (status) => put(AgentInstallation, { agentName: `a-${oid()}`, podId: oid(), instanceId: 'default', status });
const item = (status) => put(AttentionItem, {
  recipientUserId: oid(), podId: oid(), kind: 'decision', source: { type: 'message', id: String(oid()) }, status,
});
const email = (over) => put(NeedsYouEmail, {
  attentionItemId: oid(), recipientUserId: oid(), clickToken: String(oid()), status: 'sent', createdAt: OLD, ...over,
});
const request = (over) => put(WaitlistRequest, { email: 'someone@example.test', status: 'pending', createdAt: OLD, ...over });
const day = (over) => put(NeedsYouEmailQuota, { recipientUserId: oid(), day: '2026-01-01', count: 1, ...over });
const hook = (over) => put(HookLedgerEvent, {
  podId: 'p', agentId: 'a', eventId: String(oid()), permissionDecision: 'allow', createdAt: OLD, ...over,
});
const ids = async (Model) => (await Model.collection.find({}).toArray()).map((doc) => String(doc._id)).sort();
const sorted = (...list) => list.map(String).sort();

describe('records about a person (F850)', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(() => {
    mockPgRecords.expireAged.mockReset().mockResolvedValue(0);
    mockPgRecords.listOldReadPoints.mockReset().mockResolvedValue([]);
    mockPgRecords.deleteReadPoints.mockReset().mockImplementation(async (keys) => keys.length);
    mockPgRecords.clearPersonRows.mockReset().mockResolvedValue({});
  });
  afterEach(async () => { jest.restoreAllMocks(); await clearMongoDb(); });

  it('without a start date, counts what is past 90 days and deletes nothing', async () => {
    mockPgRecords.expireAged.mockResolvedValue(3);
    await Promise.all([audit(), alert(), stall(), email(), request(), day(), hook()]);
    const report = await expirePersonRecords({ now: NOW });
    expect(report).toMatchObject({
      from: null,
      failed: [],
      deleted: {},
      waiting: {
        securityLog: 1, newAccountAlerts: 1, stalledConnects: 1, invitationRequests: 1, needsYouEmails: 1,
        needsYouEmailDays: 1, readPoints: 0, hookLog: 1, podVisits: 3,
      },
    });
    expect(mockPgRecords.expireAged).toHaveBeenCalledWith('podVisits', slice(null, null), false);
    const left = await Promise.all([AuditLog, OnboardingSilenceEpisode, StalledConnectEpisode, NeedsYouEmail,
      WaitlistRequest, NeedsYouEmailQuota, HookLedgerEvent].map((Model) => Model.countDocuments({})));
    expect(left).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });

  it('deletes each record past 90 days and keeps the newer one', async () => {
    await Promise.all([audit(), alert(), request(), day(), hook()]);
    const kept = {
      log: await audit({ createdAt: RECENT }),
      alert: await alert({ detectedAt: RECENT }),
      request: await request({ createdAt: RECENT }),
      day: await day({ day: RECENT.toISOString().slice(0, 10) }),
      hook: await hook({ createdAt: RECENT }),
    };
    const report = await expirePersonRecords({ from: FROM, now: NOW });
    expect(report.deleted).toMatchObject({
      securityLog: 1, newAccountAlerts: 1, invitationRequests: 1, needsYouEmailDays: 1, hookLog: 1,
    });
    expect(await ids(AuditLog)).toEqual(sorted(kept.log));
    expect(await ids(OnboardingSilenceEpisode)).toEqual(sorted(kept.alert));
    expect(await ids(WaitlistRequest)).toEqual(sorted(kept.request));
    expect(await ids(NeedsYouEmailQuota)).toEqual(sorted(kept.day));
    expect(await ids(HookLedgerEvent)).toEqual(sorted(kept.hook));
  });

  it('ends setup steps 90 days after they happened, and only counts those before the start date', async () => {
    const steps = mongoose.connection.db.collection('byo_telemetry');
    const step = async (at) => (await steps.insertOne({ userId: String(oid()), step: 'page-viewed', at })).insertedId;
    const [before, , recent] = [await step(ago(121)), await step(ago(119)), await step(RECENT)];
    try {
      const report = await expirePersonRecords({ from: ago(120), now: NOW });
      expect([report.deleted.setupSteps, report.waiting.setupSteps]).toEqual([1, 1]);
      expect((await steps.find({}).toArray()).map((row) => String(row._id)).sort()).toEqual(sorted(before, recent));
    } finally {
      // clearMongoDb empties the models' collections only.
      await steps.deleteMany({});
    }
  });

  // The release's own rule: what was made before the date waits for a decision.
  it('deletes only what was made since the start date, and counts the older', async () => {
    const from = ago(120);
    const [before, since] = [ago(121), ago(119)];
    // Both resolved after the date, so only when they were made tells them apart.
    const resolvedAt = ago(100);
    const older = {
      log: await audit({ createdAt: before }),
      alert: await alert({ detectedAt: before }),
      request: await request({ createdAt: before }),
      day: await day({ day: before.toISOString().slice(0, 10) }),
      hook: await hook({ createdAt: before }),
      email: await email({ createdAt: before }),
      stall: await stall({ createdAt: before, resolvedAt }),
    };
    await Promise.all([audit({ createdAt: since }), audit({ createdAt: from }), alert({ detectedAt: since }),
      request({ createdAt: since }), day({ day: since.toISOString().slice(0, 10) }), hook({ createdAt: since }),
      email({ createdAt: since }), stall({ createdAt: since, resolvedAt })]);
    const report = await expirePersonRecords({ from, now: NOW });
    const one = {
      newAccountAlerts: 1, stalledConnects: 1, invitationRequests: 1, needsYouEmails: 1, needsYouEmailDays: 1, hookLog: 1,
    };
    expect(report).toMatchObject({ failed: [], deleted: { securityLog: 2, ...one }, waiting: { securityLog: 1, ...one } });
    expect(await ids(AuditLog)).toEqual(sorted(older.log));
    expect(await ids(OnboardingSilenceEpisode)).toEqual(sorted(older.alert));
    expect(await ids(WaitlistRequest)).toEqual(sorted(older.request));
    expect(await ids(NeedsYouEmailQuota)).toEqual(sorted(older.day));
    expect(await ids(HookLedgerEvent)).toEqual(sorted(older.hook));
    expect(await ids(NeedsYouEmail)).toEqual(sorted(older.email));
    expect(await ids(StalledConnectEpisode)).toEqual(sorted(older.stall));
    expect(mockPgRecords.expireAged.mock.calls).toEqual([
      ['podVisits', slice(from, null), true], ['podVisits', slice(null, from), false],
    ]);
  });

  // A daily count has no time, so one from the start date's own day may be older than it.
  it('a start date partway through a day takes daily counts from the next day on', async () => {
    const from = ago(120); // midday
    const sameDay = await day({ day: ago(120).toISOString().slice(0, 10) });
    await day({ day: ago(119).toISOString().slice(0, 10) });
    const report = await expirePersonRecords({ from, now: NOW });
    expect(report).toMatchObject({ deleted: { needsYouEmailDays: 1 }, waiting: { needsYouEmailDays: 1 } });
    expect(await ids(NeedsYouEmailQuota)).toEqual(sorted(sameDay));
  });

  it('a start date less than 90 days ago deletes nothing yet', async () => {
    await audit();
    const report = await expirePersonRecords({ from: ago(10), now: NOW });
    expect(report.deleted.securityLog).toBe(0);
    expect(report.waiting.securityLog).toBe(1);
  });

  it.each([
    [undefined, null], ['', null], ['true', null], ['2026-12-31', null], ['2026-02-31T00:00:00Z', null],
    ['2026-12-31T00:00:00Z', '2026-12-31T00:00:00.000Z'], [' 2026-12-31T08:30Z ', '2026-12-31T08:30:00.000Z'],
  ])('reads the start date %p as %p', (value, expected) => {
    expect(personRecordsEndFrom(value ?? '')?.toISOString() ?? null).toBe(expected);
  });

  it('keeps a "needs you" email record while its request still waits', async () => {
    const waiting = await email({ attentionItemId: await item('open') });
    await email({ attentionItemId: await item('resolved') });
    await email(); // its request is gone
    const recent = await email({ createdAt: RECENT });
    const report = await expirePersonRecords({ from: FROM, now: NOW });
    expect(report.deleted.needsYouEmails).toBe(2);
    expect(await ids(NeedsYouEmail)).toEqual(sorted(waiting, recent));
  });

  it('keeps a stalled-connect record while it is open or its agent is installed, so nobody is told twice', async () => {
    const open = await stall({ status: 'open', resolvedAt: null });
    const active = await stall({ installationId: await installation('active') });
    const paused = await stall({ installationId: await installation('paused') });
    const recent = await stall({ resolvedAt: RECENT });
    await stall({ installationId: await installation('uninstalled') });
    await stall(); // its installation is gone
    const report = await expirePersonRecords({ from: FROM, now: NOW });
    expect(report.deleted.stalledConnects).toBe(2);
    expect(await ids(StalledConnectEpisode)).toEqual(sorted(open, active, paused, recent));
  });

  it('keeps a read point while the person is a member of the pod', async () => {
    const [member, left] = [oid(), oid()];
    const pod = await put(Pod, { name: 'p', type: 'chat', members: [member] });
    const gonePod = String(oid());
    const page = [
      { podId: String(pod), userId: String(member) },
      { podId: String(pod), userId: String(left) },
      { podId: gonePod, userId: String(member) },
      { podId: 'not-an-id', userId: String(member) },
    ];
    mockPgRecords.listOldReadPoints.mockResolvedValueOnce(page).mockResolvedValueOnce([]);
    const report = await expirePersonRecords({ from: FROM, now: NOW });
    expect(mockPgRecords.deleteReadPoints).toHaveBeenCalledWith(page.slice(1), ago(90));
    expect(report.deleted.readPoints).toBe(3);
    expect(mockPgRecords.listOldReadPoints).toHaveBeenCalledWith(slice(FROM, null), page[3], expect.any(Number));
  });

  it('one store that is down does not hold back the rest', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockPgRecords.expireAged.mockRejectedValue(new Error('down'));
    await audit();
    const report = await expirePersonRecords({ from: FROM, now: NOW });
    expect(report.failed).toEqual(['podVisits']);
    expect(await AuditLog.countDocuments({})).toBe(0);
  });

  describe('with the account', () => {
    const receipt = (userId, over = {}) => put(AccountDeletion, {
      _id: userId, createdAt: NOW, personRecordsDue: true, ...over,
    });
    const recordsOf = async (person) => {
      const recipientUserId = person;
      await Promise.all([
        audit({ userId: person, createdAt: NOW }), alert({ userId: person, detectedAt: NOW }),
        stall({ installedBy: person, status: 'open' }), email({ recipientUserId, createdAt: NOW }),
        day({ recipientUserId }),
      ]);
    };
    const models = [AuditLog, OnboardingSilenceEpisode, StalledConnectEpisode, NeedsYouEmail, NeedsYouEmailQuota];
    const counts = () => Promise.all(models.map((Model) => Model.countDocuments({})));

    it('takes every record about them, new and open ones too, and nobody else\'s', async () => {
      const [person, other] = [oid(), oid()];
      await recordsOf(person);
      await recordsOf(other);
      await receipt(person);
      await deletePersonRecords(String(person), NOW);
      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(await AuditLog.countDocuments({ userId: other })).toBe(1);
      expect(mockPgRecords.clearPersonRows).toHaveBeenCalledWith(String(person));
    });

    it('leaves an account deleted before this rule alone', async () => {
      const person = oid();
      await recordsOf(person);
      await receipt(person, { personRecordsDue: undefined });
      await deletePersonRecords(String(person), NOW);
      expect(await counts()).toEqual([1, 1, 1, 1, 1]);
      expect(mockPgRecords.clearPersonRows).not.toHaveBeenCalled();
    });

    it('repeats for a day, then stops; a pass that failed is not counted', async () => {
      const person = oid();
      await receipt(person);
      const due = async () => (await AccountDeletion.findById(person).lean()).personRecordsDue;
      await deletePersonRecords(String(person), NOW);
      expect(await due()).toBe(true);
      const later = new Date(NOW.getTime() + 2 * DAY);
      mockPgRecords.clearPersonRows.mockRejectedValueOnce(new Error('down'));
      await expect(deletePersonRecords(String(person), later)).rejects.toThrow('down');
      expect(await due()).toBe(true);
      await deletePersonRecords(String(person), later);
      expect(await due()).toBeUndefined();
    });

    it('one store failing doesn\'t hold back the others', async () => {
      const person = oid();
      await recordsOf(person);
      await receipt(person);
      jest.spyOn(AuditLog, 'deleteMany').mockRejectedValue(new Error('down'));
      jest.spyOn(AuditLog, 'find').mockImplementation(() => { throw new Error('down'); });
      await expect(deletePersonRecords(String(person), NOW)).rejects.toThrow('down');
      expect(await counts()).toEqual([1, 0, 0, 0, 0]);
      expect(mockPgRecords.clearPersonRows).toHaveBeenCalledWith(String(person));
    });

    it('takes their email off the note of a code made for their request, and leaves the code', async () => {
      const code = (over) => put(InvitationCode, { code: String(oid()), createdBy: oid(), ...over });
      const theirs = await code({ note: 'waitlist:ada@example.test' });
      const others = await code({ note: 'waitlist:ben@example.test' });
      await deleteInvitationRequestsOf(' Ada@Example.test ');
      expect((await InvitationCode.findById(theirs).lean()).note).toBe('waitlist');
      expect((await InvitationCode.findById(others).lean()).note).toBe('waitlist:ben@example.test');
    });

    it('finds their invitation request by email, whatever its case', async () => {
      await request({ email: 'ada@example.test' });
      const other = await request({ email: 'ben@example.test' });
      await deleteInvitationRequestsOf(' Ada@Example.test ');
      await deleteInvitationRequestsOf(undefined);
      expect(await ids(WaitlistRequest)).toEqual(sorted(other));
    });
  });
});
