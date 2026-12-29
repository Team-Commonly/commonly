/**
 * The wake limit across servers (ADR-018 D6.6): the check and the count are one
 * step in the database. A second copy of the module stands in for the second
 * server, so nothing the first keeps in memory can help it.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const AgentWakeLimit = require('../../models/AgentWakeLimit');
const Pod = require('../../models/Pod');
const User = require('../../models/User');

const first = require('../../services/agentWakeLimitStore');

const secondServer = () => {
  let copy;
  jest.isolateModules(() => {
    // The same database and models, its own memory.
    jest.doMock('../../models/AgentWakeLimit', () => AgentWakeLimit);
    jest.doMock('../../models/Pod', () => Pod);
    jest.doMock('../../models/User', () => User);
    // eslint-disable-next-line global-require
    copy = require('../../services/agentWakeLimitStore');
  });
  return copy;
};

const id = () => String(new mongoose.Types.ObjectId());
const seat = (agentName) => ({ agentName, instanceId: 'default' });

describe('the wake limit, saved', () => {
  let podId;
  let second;
  beforeAll(async () => { await setupMongoDb(); }, 60000);
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    second = secondServer();
    podId = id();
  });
  afterEach(() => jest.restoreAllMocks());

  const wake = (server, from, to, kind = 'addressed') => server.admitWake({
    podId, id: id(), from: seat(from), to: seat(to), kind,
  });

  it('really has two servers', () => expect(second.admitWake).not.toBe(first.admitWake));

  it('gives the last place of a pair to one of two servers', async () => {
    await wake(first, 'a', 'b');
    await wake(second, 'a', 'b');
    await wake(first, 'a', 'b');
    const both = await Promise.all([wake(first, 'a', 'b'), wake(second, 'a', 'b')]);
    expect(both.filter((held) => held === null)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ limit: 'pair', began: true });
  });

  it('gives the last place of a pod to one of two pairs', async () => {
    for (let i = 0; i < 11; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await wake(i % 2 ? first : second, `a${i}`, `b${i}`)).toBeNull();
    }
    const both = await Promise.all([wake(first, 'x', 'y'), wake(second, 'p', 'q')]);
    expect(both.filter((held) => held === null)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ limit: 'pod' });
  });

  it('keeps to four and twelve under thirty wakes at once, on a pod with no row yet', async () => {
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => (
      wake(i % 2 ? first : second, `a${i % 5}`, 'b')
    )));
    expect(answers.filter((held) => held === null)).toHaveLength(12);
    const row = await AgentWakeLimit.findById(podId).lean();
    expect(row.pod.recent).toHaveLength(12);
    row.pairs.forEach((pair) => expect(pair.recent.length).toBeLessThanOrEqual(4));
  });

  it('sends what is held for an agent from one of two servers', async () => {
    const rows = [{ id: id(), pair: 'a:default>b:default', free: false }, { id: id(), pair: 'c:default>b:default', free: false }];
    const both = await Promise.all([first.startRelease(podId, seat('b'), rows), second.startRelease(podId, seat('b'), rows)]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ lead: rows[0].id, ids: rows.map((row) => row.id) });
    await first.endRelease(podId, rows[0].id);
    expect((await AgentWakeLimit.findById(podId).lean()).releases).toEqual([]);
  });

  it('is cleared for every pair when a person acts, whichever server hears it', async () => {
    for (let i = 0; i < 5; i += 1) await wake(first, 'a', 'b'); // eslint-disable-line no-await-in-loop
    expect(await wake(second, 'a', 'b')).toMatchObject({ limit: 'pair' });
    await second.clearWakeLimit(podId);
    expect(await wake(first, 'a', 'b')).toBeNull();
  });

  it('writes nothing for a person in a pod where no agent woke another', async () => {
    await first.clearWakeLimit(podId);
    expect(await AgentWakeLimit.countDocuments()).toBe(0);
  });

  it('knows a private chat by its two agents, and an ordinary pod is none', async () => {
    const owner = await User.create({ username: 'olive', email: 'olive@example.test', password: 'x'.repeat(12) });
    const agents = await Promise.all(['a', 'b'].map((name) => User.create({
      username: name, email: `${name}@example.test`, password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: name, instanceId: 'Main' },
    })));
    const members = agents.map((agent) => agent._id);
    const chat = await Pod.create({ name: 'a and b', type: 'agent-dm', createdBy: owner._id, members });
    const team = await Pod.create({ name: 'team', type: 'chat', createdBy: owner._id, members: [owner._id, ...members] });
    for (const pod of [chat, team]) {
      // eslint-disable-next-line no-await-in-loop
      await first.admitWake({
        podId: pod._id, id: id(), from: seat('a'), to: seat('b'), kind: 'addressed',
      });
    }
    expect(await second.privateChatsOf(['a:main'])).toEqual([{ podId: String(chat._id), agents: ['a:main', 'b:main'] }]);
    expect(await second.privateChatsOf(['z:main'])).toEqual([]);
  });

  it('holds the eighth message in half an hour in a private chat, and not in a team pod', async () => {
    const owner = await User.create({ username: 'olive', email: 'olive@example.test', password: 'x'.repeat(12) });
    const agents = await Promise.all(['a', 'b'].map((name) => User.create({
      username: name, email: `${name}@example.test`, password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: name },
    })));
    const members = agents.map((agent) => agent._id);
    const chat = await Pod.create({ name: 'a and b', type: 'agent-dm', createdBy: owner._id, members });
    const team = await Pod.create({ name: 'team', type: 'chat', createdBy: owner._id, members: [owner._id, ...members] });
    const eight = async (pod) => {
      const answers = [];
      for (let i = 0; i < 8; i += 1) {
        const [from, to] = i % 2 ? ['b', 'a'] : ['a', 'b'];
        // eslint-disable-next-line no-await-in-loop
        answers.push(await (i % 3 ? first : second).admitWake({
          podId: pod._id, id: id(), from: seat(from), to: seat(to), kind: 'addressed',
        }));
      }
      return answers.map((held) => held?.limit || null);
    };
    expect(await eight(chat)).toEqual([null, null, null, null, null, null, null, 'pod']);
    expect(await eight(team)).toEqual(Array(8).fill(null));
  });

  it('says what of the held wakes may go, without taking a place for it', async () => {
    for (let i = 0; i < 5; i += 1) await wake(first, 'a', 'b'); // eslint-disable-line no-await-in-loop
    const before = await AgentWakeLimit.findById(podId).lean();
    const rows = ['a', 'c'].map((from) => ({ id: id(), pair: `${from}:default>b:default`, free: false }));
    expect(await second.nextRelease(podId, seat('b'), rows.slice(0, 1))).toBeNull();
    expect(await second.nextRelease(podId, seat('b'), rows)).toEqual([rows[1].id]);
    expect((await AgentWakeLimit.findById(podId).lean()).rev).toBe(before.rev);
  });

  it('finds what a server began to send and never finished, once its minute is over', async () => {
    const rows = [{ id: id(), pair: 'a:default>b:default', free: false }];
    await first.startRelease(podId, seat('b'), rows);
    expect(await second.unfinishedReleases()).toEqual([]);
    await AgentWakeLimit.updateOne({ _id: podId }, { $set: { 'releases.0.at': new Date(Date.now() - 61_000) } });
    expect(await second.unfinishedReleases()).toEqual([{ podId, target: 'b:default' }]);
    // The same event with the same parts, whatever is held by now.
    expect(await second.startRelease(podId, seat('b'), [])).toMatchObject({ lead: rows[0].id, ids: [rows[0].id] });
    expect(await first.unfinishedReleases()).toEqual([]);
  });

  const stopped = () => AgentWakeLimit.create({
    _id: podId, lineDue: true, pairs: [{ key: 'a:default>b:default', stopped: true }],
  });
  const minuteLater = () => AgentWakeLimit.updateOne({ _id: podId }, { $set: { lineAt: new Date(Date.now() - 61_000) } });

  it('owes the line again when it could not be posted, unless a person acted since', async () => {
    await stopped();
    await first.endLine(await first.takeLineDue(), false);
    const line = await second.takeLineDue();
    expect(line).toMatchObject({ podId });
    await second.clearWakeLimit(podId);
    await second.endLine(line, false);
    expect(await first.takeLineDue()).toBeNull();
  });

  it('does not count a line as told when a person acted while it was being posted', async () => {
    await stopped();
    const line = await first.takeLineDue();
    await second.clearWakeLimit(podId);
    await first.endLine(line, true);
    expect((await AgentWakeLimit.findById(podId).lean()).told).toBe(false);
  });

  it("gives a pod's one line to one of two servers, and to the other when the first stops before posting it", async () => {
    await stopped();
    const lines = (await Promise.all([first.takeLineDue(), second.takeLineDue()])).filter(Boolean);
    expect(lines).toEqual([{
      podId, agents: ['a:default', 'b:default'], scope: 'pair', at: expect.any(Date),
    }]);
    expect(await second.takeLineDue()).toBeNull();
    await minuteLater();
    const again = await second.takeLineDue();
    expect(again).toMatchObject({ podId });
    await second.endLine(again, true);
    await minuteLater();
    expect(await first.takeLineDue()).toBeNull();
  });
});
