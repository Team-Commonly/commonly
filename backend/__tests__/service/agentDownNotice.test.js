// F783: an agent's owner hears, outside the app, when someone waits on their
// agent while it has stopped checking in, and when a turn failed because its
// login is out. One Needs-you row a day per agent, with one email; the email
// carries fixed words and no names. The row closes once the agent is back.
// A real mongod, because the claims are about rows.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { renderRowEn, storedKeyedFields } = require('../utils/attentionTextEn');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const mockSend = jest.fn(async () => {});
jest.mock('../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: (...args) => mockSend(...args) }));
const mockOfflineLine = jest.fn(async () => {});
jest.mock('../../services/systemActionLineService', () => ({
  ...jest.requireActual('../../services/systemActionLineService'),
  emitOfflineLine: (...args) => mockOfflineLine(...args),
  hasOfflineLineSince: async () => false,
}));

const mongoose = require('mongoose');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AttentionItem = require('../../models/AttentionItem');
const AgentRuntimeObservation = require('../../models/AgentRuntimeObservation');
const downService = require('../../services/agentDownNoticeService');
const { recordAgentDown } = require('../../services/attentionItemService');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const {
  noteAgentDark, noteAgentSignedOut, sweepAgentDownRows, EMAIL_NOTICE,
} = require('../../services/agentDownNoticeService');
const { agentReach, noteOfflineMention } = require('../../services/neverConnectedMentionService');
const AgentEventService = require('../../services/agentEventService');
const { webhookUrlHash } = require('../../services/agentStateService');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-08T15:00:00Z');
const LONG_AGO = new Date('2026-01-01T00:00:00Z');

const person = (name) => User.create({
  username: name, displayName: name[0].toUpperCase() + name.slice(1), email: `${name}@people.test`, password: 'not-a-login',
});

const world = async ({ official = false, ownerInPod = true } = {}) => {
  const owner = await person('ada');
  const asker = await person('ben');
  const bot = await User.create({
    username: 'ada-agent-bot',
    email: 'ada-agent@agents.test',
    password: 'not-a-login',
    isBot: true,
    botMetadata: {
      agentName: 'ada-agent', instanceId: 'default', displayName: 'Ada Agent', ...(official ? { officialAgent: true } : {}),
    },
    agentRuntimeTokens: [{ tokenHash: 'h1', createdAt: LONG_AGO, lastListenedAt: LONG_AGO }],
  });
  const pod = await Pod.create({
    name: 'Launch room',
    type: 'chat',
    createdBy: asker._id,
    members: [...(ownerInPod ? [owner._id] : []), asker._id, bot._id],
  });
  await AgentInstallation.create({
    agentName: 'ada-agent',
    instanceId: 'default',
    displayName: 'Ada Agent',
    podId: pod._id,
    version: '1.0.0',
    installedBy: owner._id,
    status: 'active',
    config: { runtime: { host: 'byo', runtimeType: 'local-cli' } },
  });
  return { owner, asker, bot: bot.toObject(), pod };
};

const rowsFor = (userId) => AttentionItem.find({ recipientUserId: userId, 'source.type': 'agent_down' })
  .sort({ createdAt: 1 }).lean();
const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

describe('the owner hears when their agent is down (F783)', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    mockSend.mockClear();
    mockOfflineLine.mockClear();
  });

  describe('someone waits on a dark agent', () => {
    it('gives the owner one row naming who waits, where, and the fix, and one email with fixed words', async () => {
      const { owner, asker, bot, pod } = await world();
      expect(await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW })).toBe(true);

      const [row] = await rowsFor(owner._id);
      expect(row).toMatchObject({
        kind: 'blocked', status: 'open', agentDownReason: 'dark', podName: 'Launch room', actorName: 'Ada Agent',
        title: 'Ada Agent looks offline while someone waits',
      });
      expect(String(row.actorUserId)).toBe(String(bot._id));
      expect(row.source.id).toBe(`${bot._id}:2026-12-08`);
      expect(row.detail).toBe('Ben is waiting on Ada Agent in Launch room, and it has stopped checking in. '
        + 'Start it again on the computer it runs on: open the Pod and click the agent, and its panel has the command.');
      // The keys read as the stored English, word for word.
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));

      expect(mockSend).toHaveBeenCalledTimes(1);
      const email = mockSend.mock.calls[0][0];
      expect(String(email.recipientUserId)).toBe(String(owner._id));
      expect(email.notice).toEqual(EMAIL_NOTICE.dark);
      // The email's own words name nobody and no pod.
      expect(`${email.notice.subject} ${email.notice.line}`).not.toMatch(/Ben|Ada|Launch room/);
    });

    it('writes and emails nothing more that day, for any number of waits', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      expect(await noteAgentDark({
        podId: pod._id, agent: bot, senderId: asker._id, now: new Date(NOW.getTime() + 60 * 60 * 1000),
      })).toBe(false);
      expect(await rowsFor(owner._id)).toHaveLength(1);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('does not reopen a row the owner already closed that day', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await AttentionItem.updateMany({ recipientUserId: owner._id }, { $set: { status: 'resolved', resolvedBy: 'acknowledged' } });
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: new Date(NOW.getTime() + 1000) });
      const rows = await rowsFor(owner._id);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('resolved');
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('writes a new row the next day and closes the day before', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: new Date(NOW.getTime() + DAY) });
      const rows = await rowsFor(owner._id);
      expect(rows.map((row) => [row.source.id.split(':')[1], row.status])).toEqual([
        ['2026-12-08', 'resolved'], ['2026-12-09', 'open'],
      ]);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('tells nobody about the owner\'s own wait', async () => {
      const { owner, bot, pod } = await world();
      expect(await noteAgentDark({ podId: pod._id, agent: bot, senderId: owner._id, now: NOW })).toBe(false);
      expect(await AttentionItem.countDocuments({})).toBe(0);
    });

    it('tells nobody for an official agent, or an owner who is not in the pod', async () => {
      const official = await world({ official: true });
      expect(await noteAgentDark({
        podId: official.pod._id, agent: official.bot, senderId: official.asker._id, now: NOW,
      })).toBe(false);
      await clearMongoDb();
      const away = await world({ ownerInPod: false });
      expect(await noteAgentDark({ podId: away.pod._id, agent: away.bot, senderId: away.asker._id, now: NOW })).toBe(false);
      expect(await AttentionItem.countDocuments({})).toBe(0);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('tells the identity\'s owner when the installer left the pod, and the installer while both are in it', async () => {
      const { owner, asker, bot, pod } = await world({ ownerInPod: false });
      const carol = await person('carol');
      await Pod.updateOne({ _id: pod._id }, { $push: { members: carol._id } });
      const agent = { ...bot, botMetadata: { ...bot.botMetadata, ownerUserId: carol._id } };
      expect(await noteAgentDark({ podId: pod._id, agent, senderId: asker._id, now: NOW })).toBe(true);
      expect(await rowsFor(carol._id)).toHaveLength(1);
      expect(await rowsFor(owner._id)).toHaveLength(0);

      await AttentionItem.deleteMany({});
      await Pod.updateOne({ _id: pod._id }, { $push: { members: owner._id } });
      expect(await noteAgentDark({ podId: pod._id, agent, senderId: asker._id, now: NOW })).toBe(true);
      expect(await rowsFor(owner._id)).toHaveLength(1);
      expect(await rowsFor(carol._id)).toHaveLength(0);
    });

    it('a repeat hit closes an older day that a racing write left open, and sends nothing', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: new Date(NOW.getTime() - DAY) });
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      const yesterday = { recipientUserId: owner._id, 'source.id': `${bot._id}:2026-12-07` };
      expect((await AttentionItem.findOne(yesterday).lean()).status).toBe('resolved');
      // A write for yesterday that lost the race: open beside today's row.
      await AttentionItem.updateOne(yesterday, { $set: { status: 'open' }, $unset: { resolvedAt: 1 } });

      expect(await noteAgentDark({
        podId: pod._id, agent: bot, senderId: asker._id, now: new Date(NOW.getTime() + 60 * 60 * 1000),
      })).toBe(false);
      expect((await AttentionItem.findOne(yesterday).lean()).status).toBe('resolved');
      expect((await rowsFor(owner._id)).filter((row) => row.status === 'open')).toHaveLength(1);
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('keeps the room\'s offline line when the owner notice throws or rejects', async () => {
      const { owner, asker, pod } = await world();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const notice = jest.spyOn(downService, 'noteAgentDark');
      try {
        // A throw stands in for the module failing to load: both land in the catch.
        notice.mockImplementationOnce(() => { throw new Error('cannot load'); });
        notice.mockRejectedValueOnce(new Error('mongo down'));
        const mention = (messageId) => noteOfflineMention({
          podId: String(pod._id), agentName: 'ada-agent', instanceId: 'default', senderId: String(asker._id), messageId,
        });
        expect(await mention('m1')).toBe(true);
        expect(await mention('m2')).toBe(true);
        const failed = () => warn.mock.calls.filter(([line]) => String(line).includes('[agent-down] owner notice failed'));
        // eslint-disable-next-line no-await-in-loop
        for (let i = 0; i < 50 && failed().length < 2; i += 1) await settle();
        expect(notice).toHaveBeenCalledTimes(2);
        expect(failed()).toHaveLength(2);
        expect(mockOfflineLine).toHaveBeenCalledTimes(2);
        expect(await rowsFor(owner._id)).toHaveLength(0);
      } finally {
        notice.mockRestore();
        warn.mockRestore();
      }
    });

    it('is reached from a person\'s mention of a dark agent, beside the room\'s offline line', async () => {
      const { owner, asker, pod } = await world();
      await noteOfflineMention({
        podId: String(pod._id), agentName: 'ada-agent', instanceId: 'default', senderId: String(asker._id), messageId: 'm1',
      });
      expect(mockOfflineLine).toHaveBeenCalledTimes(1);
      // The owner notice runs off the room's path; wait for it to land.
      for (let i = 0; i < 50 && !(await rowsFor(owner._id)).length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      expect(await rowsFor(owner._id)).toHaveLength(1);
    });

    // F844: a computer runs this agent by itself, so there is no command to give.
    it.each([
      ['with no host', { runtimeType: 'wrapper' }],
      ['with host byo', { runtimeType: 'wrapper', host: 'byo' }],
    ])('names no command for an agent placed on a computer, %s', async (_label, runtime) => {
      const { owner, asker, pod } = await world();
      await AgentInstallation.updateOne({ agentName: 'ada-agent' }, { $set: { 'config.runtime': runtime } });
      await noteOfflineMention({
        podId: String(pod._id), agentName: 'ada-agent', instanceId: 'default', senderId: String(asker._id), messageId: 'm1',
      });
      // The email goes out last, a few reads after the row is saved.
      const emails = () => mockSend.mock.calls.map(([email]) => email)
        .filter((email) => String(email.recipientUserId) === String(owner._id));
      // eslint-disable-next-line no-await-in-loop
      for (let i = 0; i < 50 && !emails().length; i += 1) await settle();
      const [row] = await rowsFor(owner._id);
      expect(row.detail).toBe('Ben is waiting on Ada Agent in Launch room, and it has stopped checking in. '
        + 'Check that the computer it runs on is turned on and online.');
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
      expect(emails().map((email) => email.notice)).toEqual([EMAIL_NOTICE.darkPlaced]);
      expect(EMAIL_NOTICE.darkPlaced.line).not.toMatch(/command|start it/i);
    });

    it('names no command for a placed agent when who is waiting has no name', async () => {
      const { owner, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: null, now: NOW, placed: true });
      const [row] = await rowsFor(owner._id);
      expect(row.detail).toBe('Someone is waiting on Ada Agent in Launch room, and it has stopped checking in. '
        + 'Check that the computer it runs on is turned on and online.');
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
    });

    // F792: the line and the owner's row read the install in every stored shape.
    it('is reached for a default install from before instance ids were stored', async () => {
      const { owner, asker, pod } = await world();
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $unset: { instanceId: 1 } });
      await noteOfflineMention({
        podId: String(pod._id), agentName: 'ada-agent', instanceId: 'default', senderId: String(asker._id), messageId: 'm1',
      });
      expect(mockOfflineLine).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 50 && !(await rowsFor(owner._id)).length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      expect(await rowsFor(owner._id)).toHaveLength(1);
    });
  });

  // F792: every reader of an agent's reach (the room's lines, the stranded
  // event sweep, the ask hand-off and these rows) reads one install row.
  describe('agentReach reads the install in every stored shape', () => {
    it('finds a default install with no instance id, and an instance id stored in another case', async () => {
      const { bot, pod } = await world();
      const reach = () => agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'default', now: NOW });
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $unset: { instanceId: 1 } });
      expect(await reach()).toMatchObject({ state: 'gone-dark', agent: { _id: bot._id } });

      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $set: { instanceId: 'ReviewSeat' } });
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.instanceId': 'reviewseat' } });
      expect(await agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'reviewseat', now: NOW }))
        .toMatchObject({ state: 'gone-dark' });
      // Another instance's row is not this one's.
      expect(await reach()).toBeNull();
    });

    // The legacy row is the older one, as it is in real data, so the oldest
    // row is not the one event delivery reads. Reach reads delivery's row.
    it('reads the row event delivery reads where a legacy row is active beside the canonical one', async () => {
      const { pod } = await world();
      const canonical = await AgentInstallation.findOne({ agentName: 'ada-agent' }).lean();
      const { _id, instanceId, ...rest } = canonical;
      const legacyId = mongoose.Types.ObjectId.createFromTime(Math.floor(LONG_AGO.getTime() / 1000));
      await AgentInstallation.collection.insertOne({
        ...rest, _id: legacyId, config: { runtime: { runtimeType: 'native' } },
      });
      expect(String((await AgentInstallation.rowInPod('ada-agent', pod._id))._id)).toBe(String(legacyId));
      const delivered = await AgentEventService.resolveEffectiveInstallation('ada-agent', 'default', String(pod._id));
      expect(String(delivered._id)).toBe(String(_id));
      const reach = () => agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'default', now: NOW });
      // The canonical row is Bring your own and its agent is dark; the legacy
      // row, which events never reach, would read as native and reachable.
      expect((await reach()).state).toBe('gone-dark');

      // F794: with the canonical row gone, the native legacy row is the
      // agent's install. It has no stored id, so its events carry `default`,
      // which the in-process runtime matches exactly: nothing runs them, and
      // nothing polls for them.
      await AgentInstallation.updateOne({ _id }, { $set: { status: 'uninstalled' } });
      expect(await AgentEventService.resolveInProcessInstallation('ada-agent', 'default', String(pod._id))).toBeNull();
      expect((await reach()).state).toBe('unknown');
      await AgentInstallation.collection.updateMany({ agentName: 'ada-agent' }, { $set: { status: 'paused' } });
      expect(await reach()).toBeNull();
    });

    // The same, where the older row stores the id in another case: the two
    // ids are equal under the identity collation, so only delivery's exact
    // read tells the rows apart.
    it('reads the row event delivery reads where an older row stores the id in another case', async () => {
      const { bot, pod } = await world();
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $set: { instanceId: 'reviewseat' } });
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.instanceId': 'reviewseat' } });
      const canonical = await AgentInstallation.findOne({ agentName: 'ada-agent' }).lean();
      const { _id, ...rest } = canonical;
      const olderId = mongoose.Types.ObjectId.createFromTime(Math.floor(LONG_AGO.getTime() / 1000));
      await AgentInstallation.collection.insertOne({
        ...rest, _id: olderId, instanceId: 'ReviewSeat', config: { runtime: { runtimeType: 'native' } },
      });
      const delivered = await AgentEventService.resolveEffectiveInstallation('ada-agent', 'reviewseat', String(pod._id));
      expect(String(delivered._id)).toBe(String(_id));
      const reach = () => agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'reviewseat', now: NOW });
      expect((await reach()).state).toBe('gone-dark');

      // With delivery's row gone, the older spelling is the agent's install.
      // Its mentions carry the id it stores, which the runtime matches, so it
      // runs, and reads as reachable (F794).
      await AgentInstallation.updateOne({ _id }, { $set: { status: 'uninstalled' } });
      const runs = await AgentEventService.resolveInProcessInstallation('ada-agent', 'ReviewSeat', String(pod._id));
      expect(String(runs._id)).toBe(String(olderId));
      expect((await reach()).state).toBe('reachable');
    });

    // F794: a legacy default row can stay active beside the agent's paused
    // own row (a pause moves only the older rows its caller installed, F795),
    // and mentions still reach the agent through it. Reach reads that row:
    // listening when the agent answers there, dark when it stopped, so the
    // offline line and the hand-off still come.
    it.each(['paused', 'error', 'stale'])('reads the active legacy row while its own row is %s', async (status) => {
      const { bot, pod } = await world();
      const canonical = await AgentInstallation.findOne({ agentName: 'ada-agent' }).lean();
      const { _id, instanceId, ...legacy } = canonical;
      const legacyId = mongoose.Types.ObjectId.createFromTime(Math.floor(LONG_AGO.getTime() / 1000));
      await AgentInstallation.collection.insertOne({ ...legacy, _id: legacyId });
      await AgentInstallation.updateOne({ _id }, { $set: { status } });
      const reach = () => agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'default', now: NOW });
      expect((await reach()).state).toBe('gone-dark');
      await User.updateOne({ _id: bot._id }, { $set: { 'agentRuntimeTokens.0.lastListenedAt': NOW } });
      expect((await reach()).state).toBe('listening');
    });

    // F794: the webhook push reads only the exact row too, so a legacy push
    // webhook's last good delivery says nothing about where events go now.
    it('reads a push webhook found only in an older shape as unknown', async () => {
      const { pod } = await world();
      const url = 'https://hooks.example.test/ada';
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, {
        $set: {
          config: { runtime: { runtimeType: 'webhook', webhookUrl: url } },
          webhookDelivery: { urlHash: webhookUrlHash(url), lastAttemptAt: NOW, lastOkAt: NOW },
        },
      });
      const reach = () => agentReach({ podId: pod._id, agentName: 'ada-agent', instanceId: 'default', now: NOW });
      expect((await reach()).state).toBe('reachable');
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $unset: { instanceId: 1 } });
      expect((await reach()).state).toBe('unknown');
      // An id stored in another case is pushed to by that id, so it reads as usual.
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $set: { instanceId: 'DEFAULT' } });
      expect((await reach()).state).toBe('reachable');
    });
  });

  describe('a turn failed on the login', () => {
    it('names Claude Code and its fix when Claude Code is signed out', async () => {
      const { owner, bot } = await world();
      expect(await noteAgentSignedOut({ agentUserId: bot._id, reason: 'claude-signed-out', now: NOW })).toBe(true);
      const [row] = await rowsFor(owner._id);
      expect(row).toMatchObject({
        agentDownReason: 'signed-out',
        title: 'Ada Agent is signed out of Claude Code',
        detail: "Ada Agent couldn't answer because Claude Code isn't signed in on the computer it runs on. "
          + 'Open Claude Code there and sign in (/login).',
      });
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
      expect(mockSend.mock.calls[0][0].notice).toEqual(EMAIL_NOTICE.claude);
    });

    it('names no CLI for a refused key or login, as the seat\'s own notice does', async () => {
      const { owner, bot } = await world();
      await noteAgentSignedOut({ agentUserId: bot._id, reason: 'login', now: NOW });
      const [row] = await rowsFor(owner._id);
      expect(row.title).toBe("Ada Agent's key or login isn't working");
      expect(row.detail).not.toMatch(/Claude|Codex/);
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
      expect(mockSend.mock.calls[0][0].notice).toEqual(EMAIL_NOTICE.login);
    });

    it('finds an install from before instance ids were stored, and a mixed-case one', async () => {
      const { owner, bot } = await world();
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $unset: { instanceId: 1 } });
      expect(await noteAgentSignedOut({ agentUserId: bot._id, reason: 'login', now: NOW })).toBe(true);
      expect(await rowsFor(owner._id)).toHaveLength(1);

      await AttentionItem.deleteMany({});
      await AgentInstallation.collection.updateOne({ agentName: 'ada-agent' }, { $set: { instanceId: 'ReviewSeat' } });
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.instanceId': 'reviewseat' } });
      expect(await noteAgentSignedOut({ agentUserId: bot._id, reason: 'login', now: NOW })).toBe(true);
      expect(await rowsFor(owner._id)).toHaveLength(1);
    });

    it('finds the owner in an older pod when the ten newest hold none of its owners', async () => {
      const { owner, asker, bot, pod } = await world();
      await AgentInstallation.collection.updateOne({ podId: pod._id }, { $set: { updatedAt: LONG_AGO } });
      for (let i = 1; i <= 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const other = await Pod.create({
          name: `Side room ${i}`, type: 'chat', createdBy: asker._id, members: [asker._id, bot._id],
        });
        // eslint-disable-next-line no-await-in-loop
        await AgentInstallation.create({
          agentName: 'ada-agent', instanceId: 'default', displayName: 'Ada Agent', podId: other._id, version: '1.0.0',
          installedBy: owner._id, status: 'active', config: { runtime: { host: 'byo', runtimeType: 'local-cli' } },
        });
      }
      expect(await noteAgentSignedOut({ agentUserId: bot._id, reason: 'login', now: NOW })).toBe(true);
      const [row] = await rowsFor(owner._id);
      expect(String(row.podId)).toBe(String(pod._id));
    });

    it.each(['wont-start', 'out-of-allowance', 'codex-version', null])('says nothing for %s', async (reason) => {
      const { bot } = await world();
      expect(await noteAgentSignedOut({ agentUserId: bot._id, reason, now: NOW })).toBe(false);
      expect(await AttentionItem.countDocuments({})).toBe(0);
    });

    it('shares the day\'s row with a dark notice, so the owner gets one email a day per agent', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentSignedOut({ agentUserId: bot._id, reason: 'login', now: NOW });
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      expect(await rowsFor(owner._id)).toHaveLength(1);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('the row closes once the agent is back', () => {
    it('closes a dark row as actioned when the agent listens again, and leaves one still dark', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });

      await User.updateOne({ _id: bot._id }, { $set: { 'agentRuntimeTokens.0.lastListenedAt': new Date() } });
      expect(await sweepAgentDownRows()).toEqual({ checked: 1, resolved: 1, aged: 0 });
      const [row] = await rowsFor(owner._id);
      expect(row).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });

    it('leaves a dark row open when the agent\'s tokens were revoked', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      expect((await rowsFor(owner._id))[0].status).toBe('open');
    });

    it('starts each pass after the last row the one before checked', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      // A second open row, whose agent no longer exists: it closes once checked.
      await recordAgentDown({
        recipientUserId: owner._id, podId: pod._id, podName: 'Launch room', agentUserId: new mongoose.Types.ObjectId(),
        actorName: 'Gone', reason: 'dark', day: '2026-12-08', at: NOW, title: 'Gone looks offline', detail: 'Gone.',
      });
      expect(await sweepAgentDownRows({ now: NOW, limit: 1 })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      expect(await sweepAgentDownRows({ now: NOW, limit: 1 })).toEqual({ checked: 1, resolved: 1, aged: 0 });
      // Past the end, the next pass starts again at the top.
      expect(await sweepAgentDownRows({ now: NOW, limit: 1 })).toEqual({ checked: 0, resolved: 0, aged: 0 });
      expect(await sweepAgentDownRows({ now: NOW, limit: 1 })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      expect(await sweepAgentDownRows({ now: NOW, limit: 1 })).toEqual({ checked: 0, resolved: 0, aged: 0 });
    });

    it('closes a dark row whose agent left the pod', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await AgentInstallation.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
      expect((await rowsFor(owner._id))[0].status).toBe('resolved');
    });

    it('closes a dark row whose install row is gone', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await AgentInstallation.deleteMany({});
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });

    // F792: a canonical row uninstalled while the agent's legacy default row
    // stays active. The agent is still in the pod, so the row waits for it to
    // listen again, which it then reads off the legacy row.
    it('closes a dark row when the agent listens again on its legacy row, its canonical one uninstalled', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      const canonical = await AgentInstallation.findOne({ agentName: 'ada-agent' }).lean();
      const { _id, instanceId, ...legacy } = canonical;
      await AgentInstallation.collection.insertOne(legacy);
      await AgentInstallation.updateOne({ _id }, { $set: { status: 'uninstalled' } });
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });

      await User.updateOne({ _id: bot._id }, { $set: { 'agentRuntimeTokens.0.lastListenedAt': new Date() } });
      expect(await sweepAgentDownRows()).toEqual({ checked: 1, resolved: 1, aged: 0 });
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });

    it.each(['paused', 'error', 'stale'])('leaves a dark row open while a legacy default install is %s', async (status) => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await AgentInstallation.collection.updateMany({}, { $unset: { instanceId: 1 }, $set: { status } });
      await User.updateOne({ _id: bot._id }, { $set: { 'agentRuntimeTokens.0.lastListenedAt': new Date() } });
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      expect((await rowsFor(owner._id))[0].status).toBe('open');
      await AgentInstallation.collection.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
    });

    // Paused is still installed, and hasn't come back: only leaving the pod or
    // listening again closes the row.
    it.each(['paused', 'error', 'stale'])('leaves a dark row open while the install is %s, and closes it once uninstalled', async (status) => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      await AgentInstallation.updateMany({}, { $set: { status } });
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      expect((await rowsFor(owner._id))[0].status).toBe('open');
      await AgentInstallation.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
    });

    it('closes a row nobody acted on for 7 days as missed, and stops checking it', async () => {
      const { owner, asker, bot, pod } = await world();
      await noteAgentDark({ podId: pod._id, agent: bot, senderId: asker._id, now: NOW });
      const [row] = await rowsFor(owner._id);
      const writtenAt = (days) => AttentionItem.collection.updateOne(
        { _id: row._id }, { $set: { createdAt: new Date(NOW.getTime() - days * DAY) } },
      );
      await writtenAt(6);
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 1, resolved: 0, aged: 0 });
      await writtenAt(8);
      expect(await sweepAgentDownRows({ now: NOW })).toEqual({ checked: 0, resolved: 0, aged: 1 });
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'missed' });
    });

    it('closes a signed-out row only on a turn that completed after it', async () => {
      const { owner, bot } = await world();
      await noteAgentSignedOut({ agentUserId: bot._id, reason: 'claude-signed-out', now: NOW });
      const lastTurn = (outcome, at) => ({ harness: 'claude', version: null, outcome, reason: null, at });
      await User.updateOne({ _id: bot._id }, { $set: { lastTurn: lastTurn('completed', new Date(NOW.getTime() - 1000)) } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(0);
      await User.updateOne({ _id: bot._id }, { $set: { lastTurn: lastTurn('failed', new Date(NOW.getTime() + 1000)) } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(0);
      await User.updateOne({ _id: bot._id }, { $set: { lastTurn: lastTurn('completed', new Date(NOW.getTime() + 2000)) } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });

    // A foreground agent has no runner record. Its completed turn, then an
    // unrelated failed report before the sweep, still closes the row.
    it('closes a signed-out row on a completed turn a later failed report replaced', async () => {
      const { owner, bot } = await world();
      await noteAgentSignedOut({ agentUserId: bot._id, reason: 'claude-signed-out', now: NOW });
      const at = (ms) => new Date(NOW.getTime() + ms);
      await User.updateOne({ _id: bot._id }, { $set: { lastCompletedTurnAt: at(-1000) } });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(0);
      await User.updateOne({ _id: bot._id }, {
        $set: {
          lastCompletedTurnAt: at(1000),
          lastTurn: { harness: 'claude', version: null, outcome: 'failed', reason: 'wont-start', at: at(2000) },
        },
      });
      expect(await AgentRuntimeObservation.countDocuments({})).toBe(0);
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });

    // The runner's record: a completed turn from before the row, then a settle
    // with no outcome (its spawn receipt lost) doesn't close it; a turn that
    // completed after the row does, even once the next spawn cleared the outcome.
    it('closes a signed-out row on the runner\'s completed turn, not on its last settle', async () => {
      const { owner, bot } = await world();
      await noteAgentSignedOut({ agentUserId: bot._id, reason: 'claude-signed-out', now: NOW });
      const at = (ms) => new Date(NOW.getTime() + ms);
      await AgentRuntimeObservation.create({
        agentUserId: bot._id, machineId: 'mac', connectedAt: LONG_AGO, lastSeenAt: at(1000),
        lastSpawnOutcome: 'completed', lastTurnAt: at(1000), lastCompletedAt: at(-1000),
      });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(0);
      await AgentRuntimeObservation.updateOne({ agentUserId: bot._id }, {
        $set: { lastSpawnOutcome: null, turnRunning: true, lastCompletedAt: at(2000) },
      });
      expect((await sweepAgentDownRows({ now: NOW })).resolved).toBe(1);
      expect((await rowsFor(owner._id))[0]).toMatchObject({ status: 'resolved', resolvedBy: 'actioned' });
    });
  });
});
