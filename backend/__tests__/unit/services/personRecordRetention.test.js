/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F850: which records about a person end after 90 days, which stay because
 * they stop us telling someone twice, and what goes with an account. Mongo is
 * real; the Postgres-only tables are personRecordRetention.realPg.test.js's.
 */
const mockPgRecords = {
  AGED_RECORDS: ['podVisits'],
  expireAged: jest.fn(),
  listReadPointsBefore: jest.fn(),
  deleteReadPoints: jest.fn(),
  clearPersonRows: jest.fn(),
};
jest.mock('../../../repositories/personRecordRepository', () => mockPgRecords);
const { Types } = require('mongoose');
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
  deleteInvitationRequestsOf, deletePersonRecords, expirePersonRecords,
} = require('../../../services/personRecordRetention');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const OLD = ago(91);
const RECENT = ago(89);
const oid = () => new Types.ObjectId();

// Raw inserts: they set createdAt, and leave out fields these rules don't read.
const put = async (Model, doc) => (await Model.collection.insertOne({ ...doc })).insertedId;
const audit = (over) => put(AuditLog, { action: 'pod.renamed', userId: oid(), createdAt: OLD, ...over });
const alert = (over) => put(OnboardingSilenceEpisode, {
  userId: oid(), podId: String(oid()), status: 'open', detectedAt: OLD, ...over,
});
const stall = (over) => put(StalledConnectEpisode, {
  installationId: oid(), installedBy: oid(), tokenIssuedAt: ago(100), status: 'resolved', resolvedAt: OLD, ...over,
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
    mockPgRecords.listReadPointsBefore.mockReset().mockResolvedValue([]);
    mockPgRecords.deleteReadPoints.mockReset().mockImplementation(async (keys) => keys.length);
    mockPgRecords.clearPersonRows.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => { jest.restoreAllMocks(); await clearMongoDb(); });

  it('counts what is past 90 days and deletes nothing unless told to', async () => {
    mockPgRecords.expireAged.mockResolvedValue(3);
    await Promise.all([audit(), alert(), stall(), email(), request(), day(), hook()]);
    const report = await expirePersonRecords({ now: NOW });
    expect(report).toMatchObject({
      applied: false,
      failed: [],
      counts: {
        securityLog: 1, newAccountAlerts: 1, stalledConnects: 1, invitationRequests: 1, needsYouEmails: 1,
        needsYouEmailDays: 1, readPoints: 0, hookLog: 1, podVisits: 3,
      },
    });
    expect(mockPgRecords.expireAged).toHaveBeenCalledWith('podVisits', ago(90), false);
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
    const report = await expirePersonRecords({ apply: true, now: NOW });
    expect(report.counts).toMatchObject({
      securityLog: 1, newAccountAlerts: 1, invitationRequests: 1, needsYouEmailDays: 1, hookLog: 1,
    });
    expect(await ids(AuditLog)).toEqual(sorted(kept.log));
    expect(await ids(OnboardingSilenceEpisode)).toEqual(sorted(kept.alert));
    expect(await ids(WaitlistRequest)).toEqual(sorted(kept.request));
    expect(await ids(NeedsYouEmailQuota)).toEqual(sorted(kept.day));
    expect(await ids(HookLedgerEvent)).toEqual(sorted(kept.hook));
  });

  it('keeps a "needs you" email record while its request still waits', async () => {
    const waiting = await email({ attentionItemId: await item('open') });
    await email({ attentionItemId: await item('resolved') });
    await email(); // its request is gone
    const recent = await email({ createdAt: RECENT });
    const report = await expirePersonRecords({ apply: true, now: NOW });
    expect(report.counts.needsYouEmails).toBe(2);
    expect(await ids(NeedsYouEmail)).toEqual(sorted(waiting, recent));
  });

  it('keeps a stalled-connect record while it is open or its agent is installed, so nobody is told twice', async () => {
    const open = await stall({ status: 'open', resolvedAt: null });
    const active = await stall({ installationId: await installation('active') });
    const paused = await stall({ installationId: await installation('paused') });
    const recent = await stall({ resolvedAt: RECENT });
    await stall({ installationId: await installation('uninstalled') });
    await stall(); // its installation is gone
    const report = await expirePersonRecords({ apply: true, now: NOW });
    expect(report.counts.stalledConnects).toBe(2);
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
    mockPgRecords.listReadPointsBefore.mockResolvedValueOnce(page).mockResolvedValueOnce([]);
    const report = await expirePersonRecords({ apply: true, now: NOW });
    expect(mockPgRecords.deleteReadPoints).toHaveBeenCalledWith(page.slice(1), ago(90));
    expect(report.counts.readPoints).toBe(3);
    expect(mockPgRecords.listReadPointsBefore).toHaveBeenLastCalledWith(ago(90), page[3], expect.any(Number));
  });

  it('one store that is down does not hold back the rest', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockPgRecords.expireAged.mockRejectedValue(new Error('down'));
    await audit();
    const report = await expirePersonRecords({ apply: true, now: NOW });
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
