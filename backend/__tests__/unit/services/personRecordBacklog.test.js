/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F850's one-time step: it counts by default, and deletes only what an earlier
 * count listed. Mongo is real; the Postgres-only tables are in
 * personRecordRetention.realPg.test.js.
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
const { Types } = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const AccountDeletion = require('../../../models/AccountDeletion');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AttentionItem = require('../../../models/AttentionItem');
const AuditLog = require('../../../models/AuditLog');
const InvitationCode = require('../../../models/InvitationCode');
const NeedsYouEmail = require('../../../models/NeedsYouEmail');
const Pod = require('../../../models/Pod');
const StalledConnectEpisode = require('../../../models/StalledConnectEpisode');
const User = require('../../../models/User');
const { countPersonRecordBacklog, deletePersonRecordBacklog } = require('../../../services/personRecordBacklog');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const CUTOFF = ago(90);
const oid = () => new Types.ObjectId();
const put = async (Model, doc) => (await Model.collection.insertOne({ ...doc })).insertedId;
const audit = (over) => put(AuditLog, { action: 'pod.renamed', userId: oid(), createdAt: ago(91), ...over });
const stall = (over) => put(StalledConnectEpisode, {
  installationId: oid(), installedBy: oid(), tokenIssuedAt: ago(100), createdAt: ago(100), status: 'resolved', resolvedAt: ago(91), ...over,
});
const email = (attentionItemId) => put(NeedsYouEmail, {
  attentionItemId, recipientUserId: oid(), clickToken: String(oid()), status: 'sent', createdAt: ago(91),
});
const code = (note) => put(InvitationCode, { code: String(oid()), createdBy: oid(), note });
const receipt = (over) => put(AccountDeletion, { createdAt: ago(50), ...over });
const ids = async (Model) => (await Model.collection.find({}).toArray()).map((doc) => String(doc._id)).sort();
const sorted = (...list) => list.map(String).sort();

describe('the older records about a person, once (F850)', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(() => {
    mockPgRecords.expireAged.mockReset().mockResolvedValue(0);
    mockPgRecords.listOldReadPoints.mockReset().mockResolvedValue([]);
    mockPgRecords.deleteReadPoints.mockReset().mockImplementation(async (keys) => keys.length);
    mockPgRecords.clearPersonRows.mockReset().mockResolvedValue({ podVisits: 2 });
    mockPgRecords.countPersonRows.mockReset().mockResolvedValue({ podVisits: 2 });
  });
  afterEach(async () => { jest.restoreAllMocks(); await clearMongoDb(); });

  it('counts each part, says what stays and why, and writes nothing', async () => {
    const [member, left, gone] = [oid(), oid(), oid()];
    const pod = await put(Pod, { name: 'p', type: 'chat', members: [member] });
    mockPgRecords.listOldReadPoints
      .mockResolvedValueOnce([member, left].map((user) => ({ podId: String(pod), userId: String(user) }))).mockResolvedValueOnce([]);
    await receipt({ _id: gone });
    await Promise.all([
      audit(), audit({ createdAt: ago(89) }), audit({ userId: gone, createdAt: ago(1) }), stall(), stall({ status: 'open', resolvedAt: null }),
      stall({ installationId: await put(AgentInstallation, { agentName: 'a', podId: oid(), instanceId: 'default', status: 'active' }) }),
      email(oid()), email(await put(AttentionItem, {
        recipientUserId: oid(), podId: oid(), kind: 'decision', source: { type: 'message', id: 'm' }, status: 'open',
      })),
      code('waitlist:ada@example.test'), code('waitlist'), code('waitlist: spring batch'),
    ]);
    const count = await countPersonRecordBacklog(CUTOFF);
    expect(count).toEqual({
      cutoff: CUTOFF,
      accounts: 1,
      counts: {
        'past90.securityLog': 1, 'past90.stalledConnects': 1, 'past90.needsYouEmails': 1, 'past90.readPoints': 1,
        'deletedAccounts.securityLog': 1, 'deletedAccounts.podVisits': 2, invitationNotes: 1,
      },
      kept: {
        'stalledConnects: connection still stalled': 1, 'stalledConnects: agent still installed': 1,
        'needsYouEmails: request still open': 1, 'readPoints: person still in the pod': 1,
      },
    });
    expect(await Promise.all([AuditLog, StalledConnectEpisode, NeedsYouEmail].map((Model) => Model.countDocuments({})))).toEqual([3, 3, 2]);
    expect(await InvitationCode.countDocuments({ note: 'waitlist:ada@example.test' })).toBe(1);
    expect(mockPgRecords.expireAged).toHaveBeenCalledWith('podVisits', { cutoff: CUTOFF, from: null, to: null }, false);
    expect(mockPgRecords.deleteReadPoints).not.toHaveBeenCalled();
    expect(mockPgRecords.clearPersonRows).not.toHaveBeenCalled();
  });

  it('deletes what the count listed; newer records and live accounts keep theirs', async () => {
    const [gone, live, sweeping] = [oid(), oid(), oid()];
    await put(User, { _id: live, username: 'live', email: 'live@example.test' });
    // A receipt with its user still there, and one the sweep is still working on.
    await Promise.all([receipt({ _id: gone }), receipt({ _id: live }), receipt({ _id: sweeping, personRecordsDue: true })]);
    await audit();
    await audit({ userId: gone, createdAt: ago(1) });
    const kept = await Promise.all([live, sweeping, oid()].map((userId) => audit({ userId, createdAt: ago(1) })));
    const theirs = await code('waitlist:ada@example.test');
    const { counts } = await countPersonRecordBacklog(CUTOFF);
    // Made since the count, so past its cutoff: not a reason to stop.
    kept.push(await audit({ createdAt: ago(89.9) }));
    const result = await deletePersonRecordBacklog({ cutoff: CUTOFF, expected: counts, now: ago(-1) });
    expect(result).toMatchObject({ applied: true, accounts: 1 });
    expect(result.deleted).toEqual(counts);
    expect(await ids(AuditLog)).toEqual(sorted(...kept));
    expect(mockPgRecords.clearPersonRows.mock.calls).toEqual([[String(gone)]]);
    expect((await InvitationCode.findById(theirs).lean()).note).toBe('waitlist');
    mockPgRecords.countPersonRows.mockResolvedValue({ podVisits: 0 });
    expect((await countPersonRecordBacklog(CUTOFF)).counts).toEqual({});
  });

  it('takes one kind and leaves the rest, uncounted and in place', async () => {
    const gone = oid();
    await receipt({ _id: gone });
    await Promise.all([audit(), audit({ userId: gone, createdAt: ago(1) }), stall(), code('waitlist:ada@example.test')]);
    const only = ['past90.stalledConnects'];
    const { counts } = await countPersonRecordBacklog(CUTOFF, only);
    expect(counts).toEqual({ 'past90.stalledConnects': 1 });
    // A number that moved in another kind is not this run's business.
    await audit();
    expect(await deletePersonRecordBacklog({ cutoff: CUTOFF, expected: counts, only, now: NOW })).toMatchObject({ applied: true, deleted: counts });
    expect(await StalledConnectEpisode.countDocuments({})).toBe(0);
    expect(await AuditLog.countDocuments({})).toBe(3);
    expect(await InvitationCode.countDocuments({ note: /@/ })).toBe(1);
    expect(mockPgRecords.clearPersonRows).not.toHaveBeenCalled();
    expect(mockPgRecords.expireAged).not.toHaveBeenCalled();
    // The counts of another kind never delete it.
    expect(await deletePersonRecordBacklog({
      cutoff: CUTOFF, expected: { 'past90.securityLog': 2 }, only: ['invitationNotes'], now: NOW,
    })).toMatchObject({ applied: false });
    await expect(countPersonRecordBacklog(CUTOFF, ['securityLog'])).rejects.toThrow('Unknown kind: securityLog');
    await expect(countPersonRecordBacklog(CUTOFF, [])).rejects.toThrow('Unknown kind');
  });

  it('stops with nothing deleted when a number moved, up, down or new', async () => {
    await audit();
    await code('waitlist:ada@example.test');
    const { counts } = await countPersonRecordBacklog(CUTOFF);
    expect(counts).toEqual({ 'past90.securityLog': 1, invitationNotes: 1 });
    for (const [expected, moved] of [
      [{ ...counts, 'past90.securityLog': 2 }, ['past90.securityLog']],
      [{ invitationNotes: 1 }, ['past90.securityLog']],
      [{ ...counts, 'past90.hookLog': 4 }, ['past90.hookLog']],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await deletePersonRecordBacklog({ cutoff: CUTOFF, expected, now: NOW })).toMatchObject({ applied: false, moved });
    }
    expect(await AuditLog.countDocuments({})).toBe(1);
    expect(await InvitationCode.countDocuments({ note: /@/ })).toBe(1);
  });

  it('refuses a cutoff less than 90 days ago, or none', async () => {
    await audit();
    for (const cutoff of [ago(89), new Date('no'), undefined]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(deletePersonRecordBacklog({ cutoff, expected: { 'past90.securityLog': 1 }, now: NOW })).rejects.toThrow('at least 90 days ago');
    }
    expect(await AuditLog.countDocuments({})).toBe(1);
  });

  it('a store that is down fails the count, and so deletes nothing', async () => {
    await audit();
    mockPgRecords.countPersonRows.mockRejectedValue(new Error('down'));
    await receipt({ _id: oid() });
    await expect(countPersonRecordBacklog(CUTOFF)).rejects.toThrow('down');
    await expect(deletePersonRecordBacklog({ cutoff: CUTOFF, expected: { 'past90.securityLog': 1 }, now: NOW })).rejects.toThrow('down');
    expect(await AuditLog.countDocuments({})).toBe(1);
  });
});
