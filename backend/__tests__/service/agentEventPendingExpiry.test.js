// F381: a pending event nobody claimed within the retention window is marked
// 'expired' and kept, never deleted, and a first_contact stays pending. A real
// mongod, because the claim is about which stored rows survive and in what state.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const AgentEvent = require('../../models/AgentEvent');
const Task = require('../../models/Task');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const { expiredTextAtStart, expiredTextNotice } = require('../../services/expiredEventText');

const POD = new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;
const event = async (type, ageMs) => {
  const row = await AgentEvent.create({
    agentName: 'maya', instanceId: 'default', podId: POD, type, payload: {},
  });
  const at = new Date(Date.now() - ageMs);
  await AgentEvent.collection.updateOne({ _id: row._id }, { $set: { createdAt: at, updatedAt: at } });
  return row._id;
};
const statusOf = async (id) => (await AgentEvent.findById(id).lean())?.status ?? 'deleted';

describe('pending events past the window', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('an old pending wake is expired and kept; a recent one and an old first_contact stay pending', async () => {
    const old = await event('chat.mention', 8 * DAY);
    const recent = await event('chat.mention', 2 * DAY);
    const greeting = await event('first_contact', 8 * DAY);

    const result = await AgentEventService.garbageCollect({});

    expect(await statusOf(old)).toBe('expired');
    expect((await AgentEvent.findById(old).lean()).expiredAt).toBeInstanceOf(Date);
    expect(await statusOf(recent)).toBe('pending');
    expect(await statusOf(greeting)).toBe('pending');
    expect(result.expiredPending).toBe(1);
    expect(result.deletedPending).toBe(0);
  });

  test('an expired event is still there after another pass, and is not listed as work', async () => {
    const old = await event('chat.mention', 8 * DAY);
    await AgentEventService.garbageCollect({});
    await AgentEventService.garbageCollect({});

    expect(await statusOf(old)).toBe('expired');
    const listed = await AgentEventService.list({ agentName: 'maya', instanceId: 'default' });
    expect((listed || []).map((e) => String(e._id))).not.toContain(String(old));
  });
});

// An expired row stays countable, but the message text in it goes.
describe('the text of an expired event', () => {
  const HOUR = 60 * 60 * 1000;
  const SETTING = 'AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM';
  const KEEP = 'AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS';
  const setting = process.env[SETTING];
  const keep = process.env[KEEP];
  const daysAgo = (days) => new Date(Date.now() - days * DAY).toISOString();

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    process.env[SETTING] = daysAgo(365);
    delete process.env[KEEP];
  });
  afterEach(() => {
    if (keep === undefined) delete process.env[KEEP];
    else process.env[KEEP] = keep;
    if (setting === undefined) delete process.env[SETTING];
    else process.env[SETTING] = setting;
  });

  let keys = 100;
  const row = async (status, expiredAgoMs, createdAgoMs = expiredAgoMs) => {
    const { insertedId } = await AgentEvent.collection.insertOne({
      agentName: 'maya',
      instanceId: 'default',
      podId: POD,
      type: 'chat.mention',
      status,
      payload: { content: 'private words' },
      boardText: 'private board',
      offer: { rows: [{ title: 'private task' }], total: 1 },
      offers: ['offer-1'],
      offersReturnedAt: new Date(),
      owedKeys: [`change-${keys += 1}`],
      error: 'private error',
      delivery: { outcome: 'error', reason: 'private reason', details: { said: 'private' } },
      unansweredToldMessages: ['m1'],
      createdAt: new Date(Date.now() - createdAgoMs),
      ...(expiredAgoMs === null ? {} : { expiredAt: new Date(Date.now() - expiredAgoMs) }),
    });
    return insertedId;
  };
  const read = (id) => AgentEvent.collection.findOne({ _id: id });

  test('goes two days after it expired; the row and its other fields stay', async () => {
    const id = await row('expired', 49 * HOUR);
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });

    const kept = await read(id);
    expect(JSON.stringify(kept)).not.toContain('private');
    expect(kept).toMatchObject({
      status: 'expired', type: 'chat.mention', delivery: { outcome: 'error' }, unansweredToldMessages: ['m1'],
      // What the senders and the offers look up by.
      offers: ['offer-1'], offersReturnedAt: expect.any(Date), owedKeys: [expect.any(String)],
    });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 0, waiting: 0 });
  });

  test('goes without moving the time the row was last updated', async () => {
    const id = await row('expired', 49 * HOUR);
    const updatedAt = new Date(Date.now() - 49 * HOUR);
    await AgentEvent.collection.updateOne({ _id: id }, { $set: { updatedAt } });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
    expect((await read(id)).updatedAt).toEqual(updatedAt);
  });

  test.each(['boardText', 'offer', 'error', 'delivery.reason', 'delivery.details'])('goes from a row that holds only %s', async (field) => {
    const id = await row('expired', 49 * HOUR);
    const others = ['payload', 'boardText', 'offer', 'error', 'delivery.reason', 'delivery.details'].filter((name) => name !== field);
    await AgentEvent.collection.updateOne({ _id: id }, { $unset: Object.fromEntries(others.map((name) => [name, 1])) });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
    expect(JSON.stringify(await read(id))).not.toContain('private');
  });

  test('stays on a row with no creation time, which is counted', async () => {
    const id = await row('expired', 30 * DAY);
    await AgentEvent.collection.updateOne({ _id: id }, { $unset: { createdAt: 1 } });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 0, waiting: 1 });
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test('stays on an old row that only just expired, so its line can still be retried', async () => {
    const id = await row('expired', HOUR, 30 * DAY);
    await AgentEventService.clearExpiredText();
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test('stays until the full two days are over', async () => {
    const id = await row('expired', 47 * HOUR);
    await AgentEventService.clearExpiredText();
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test('stays while the line that the agent didn\'t answer can still be tried', async () => {
    const id = await row('expired', 30 * DAY);
    const lineDueSince = (ms) => AgentEvent.collection.updateOne(
      { _id: id }, { $set: { unansweredLineFailedAt: new Date(Date.now() - ms) } },
    );
    await lineDueSince(23 * HOUR);
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 0, waiting: 0 });
    expect((await read(id)).payload).toEqual({ content: 'private words' });

    await lineDueSince(25 * HOUR);
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
  });

  test('stays while the task change it tells about is still sent again', async () => {
    const id = await row('expired', 30 * DAY);
    const other = await row('expired', 30 * DAY);
    // An owner's own event has a key that starts with the wake's.
    await AgentEvent.collection.updateOne({ _id: id }, { $set: { owedKeys: ['change-1:owner'] } });
    const { insertedId: task } = await Task.collection.insertOne({
      podId: POD, taskId: 'TASK-001', owedWakes: [{ id: 'change-1', tryAfter: new Date() }],
    });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
    expect((await read(id)).payload).toEqual({ content: 'private words' });
    expect(await read(other)).not.toHaveProperty('payload');

    await Task.collection.updateOne({ _id: task }, { $set: { owedWakes: [] } });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
    expect(await read(id)).not.toHaveProperty('payload');
  });

  test('stays while its offer of work is not returned', async () => {
    const id = await row('expired', 30 * DAY);
    await AgentEvent.collection.updateOne({ _id: id }, { $unset: { offersReturnedAt: 1 } });
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 0, waiting: 0 });
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test('stays everywhere while nobody can tell which events are still looked up', async () => {
    const id = await row('expired', 30 * DAY);
    jest.spyOn(AgentEventService, 'stillLookedUp').mockRejectedValueOnce(new Error('store down'));
    await expect(AgentEventService.clearExpiredText()).rejects.toThrow('store down');
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test.each(['discord.summary', 'integration.summary'])('goes from a %s event', async (type) => {
    const id = await row('expired', 49 * HOUR);
    await AgentEvent.collection.updateOne(
      { _id: id }, { $set: { type, payload: { summary: { title: 'private title', content: 'private recap' } } } },
    );
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
    expect(JSON.stringify(await read(id))).not.toContain('private');
  });

  test('a clean-up that fails here still reports the rest of its work', async () => {
    jest.spyOn(AgentEventService, 'clearExpiredText').mockRejectedValueOnce(new Error('store down'));
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(AgentEventService.garbageCollect({})).resolves.toHaveProperty('totalDeleted');
    warned.mockRestore();
  });

  test.each(['pending', 'held', 'delivered', 'acked', 'failed'])('is never taken from a %s row', async (status) => {
    const id = await row(status, 30 * DAY);
    await AgentEventService.clearExpiredText();
    expect((await read(id)).payload).toEqual({ content: 'private words' });
  });

  test('goes only from rows created since the date; an older one is counted and keeps it', async () => {
    process.env[SETTING] = daysAgo(20);
    // Both expired after the date, so only when they were created tells them apart.
    const before = await row('expired', 5 * DAY, 21 * DAY);
    const since = await row('expired', 5 * DAY, 19 * DAY);

    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 1 });
    expect((await read(before)).payload).toEqual({ content: 'private words' });
    expect(await read(since)).not.toHaveProperty('payload');
  });

  test('goes from a row created at exactly the date', async () => {
    const id = await row('expired', 5 * DAY, 19 * DAY);
    process.env[SETTING] = (await read(id)).createdAt.toISOString();
    expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 1, waiting: 0 });
  });

  test.each([undefined, '', 'on', '0', '2020', '2020-01-01', '2020-13-01T00:00:00Z', '2020-02-31T00:00:00Z', '2020-01-31T00:00:00+00:00'])(
    'is only counted while the date is %p',
    async (value) => {
      if (value === undefined) delete process.env[SETTING];
      else process.env[SETTING] = value;
      const id = await row('expired', 30 * DAY);

      const result = await AgentEventService.garbageCollect({});

      expect(result).toMatchObject({ expiredTextCleared: 0, expiredTextWaiting: 1 });
      expect(expiredTextNotice()).toMatch(/is not set to a full UTC time/);
      expect((await read(id)).payload).toEqual({ content: 'private words' });
    },
  );

  test('stays in a pod the server is told to leave alone, on every pass', async () => {
    const other = new mongoose.Types.ObjectId();
    const third = new mongoose.Types.ObjectId();
    const inPod = async (podId) => {
      const id = await row('expired', 30 * DAY);
      await AgentEvent.collection.updateOne({ _id: id }, { $set: { podId } });
      return id;
    };
    const left = [await inPod(other), await inPod(third)];
    const cleared = await inPod(POD);
    process.env[KEEP] = ` ${other} ,${String(third).toUpperCase()},`;

    expect(await AgentEventService.garbageCollect({})).toMatchObject({ expiredTextCleared: 1, expiredTextWaiting: 0 });
    await AgentEventService.garbageCollect({});

    for (const id of left) expect((await read(id)).payload).toEqual({ content: 'private words' });
    expect(await read(cleared)).not.toHaveProperty('payload');
    expect(expiredTextNotice()).toBeNull();
  });

  test.each(['my-pod', '64b7f0a1c2d3e4f5a6b7c8d', 'POD_ID'])(
    'stays everywhere while the list of pods to leave alone holds %p',
    async (entry) => {
      process.env[KEEP] = `${new mongoose.Types.ObjectId()},${entry}`;
      const id = await row('expired', 30 * DAY);
      expect(await AgentEventService.clearExpiredText()).toEqual({ cleared: 0, waiting: 1 });
      expect((await read(id)).payload).toEqual({ content: 'private words' });
      expect(expiredTextNotice()).toMatch(/not a pod id/);
    },
  );

  test('stays on an event an installed agent can still get, however old, and the agent gets it', async () => {
    await AgentInstallation.create({
      agentName: 'maya', instanceId: 'default', podId: POD, version: '1.0.0', status: 'active', installedBy: new mongoose.Types.ObjectId(),
    });
    const id = await row('pending', null, 60 * DAY);
    await AgentEvent.collection.updateOne({ _id: id }, { $set: { type: 'first_contact', deliveryMode: 'wake' } });

    expect(await AgentEventService.garbageCollect({})).toMatchObject({ expiredTextCleared: 0, expiredTextWaiting: 0 });

    expect((await read(id)).payload).toEqual({ content: 'private words' });
    const got = await AgentEventService.list({ agentName: 'maya', instanceId: 'default', podIds: [POD], limit: 5 });
    expect(got.map((event) => String(event._id))).toEqual([String(id)]);
  });

  test('the server says at start since when text goes and how many pods are left alone', () => {
    process.env[SETTING] = '2026-01-31T00:00:00Z';
    expect(expiredTextAtStart()).toMatch(/created since 2026-01-31T00:00:00\.000Z lose their text .*: 0$/);

    const pods = [POD, new mongoose.Types.ObjectId()].map(String);
    process.env[KEEP] = [...pods, pods[0].toUpperCase()].join(',');
    expect(expiredTextAtStart()).toMatch(/: 2$/);
    for (const pod of pods) expect(expiredTextAtStart()).not.toContain(pod);

    process.env[KEEP] = 'my-pod';
    expect(expiredTextAtStart()).toBe(expiredTextNotice());
  });

  test('the regular cleanup clears it', async () => {
    const id = await row('expired', 30 * DAY);
    expect(await AgentEventService.garbageCollect({})).toMatchObject({ expiredTextCleared: 1, expiredTextWaiting: 0 });
    expect(await read(id)).not.toHaveProperty('payload');
  });
});

// An agent that never listens (a key never used, or one used only over MCP)
// leaves a person's mention to wait out the window. It expires with the
// unanswered line, and an MCP-only agent's first_contact is retired too.
describe('expiry for an agent that never listens', () => {
  const User = require('../../models/User');
  const unanswered = require('../../services/unansweredMentionService');

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const bot = (agentName, tokens) => User.create({
    username: `${agentName}-bot`,
    email: `${agentName}@agents.test`,
    password: 'x'.repeat(12),
    isBot: true,
    botMetadata: { agentName, instanceId: 'default' },
    agentRuntimeTokens: tokens,
  });
  const eventFor = async (agentName, type, ageMs) => {
    const row = await AgentEvent.create({
      agentName, instanceId: 'default', podId: POD, type, payload: {},
    });
    const at = new Date(Date.now() - ageMs);
    await AgentEvent.collection.updateOne({ _id: row._id }, { $set: { createdAt: at, updatedAt: at } });
    return row._id;
  };

  test('a person\'s mention that expires unclaimed gets the unanswered line and is marked told', async () => {
    const note = jest.spyOn(unanswered, 'noteUnansweredMention').mockResolvedValue(true);
    const old = await event('chat.mention', 8 * DAY);

    const result = await AgentEventService.garbageCollect({});

    expect(note).toHaveBeenCalledTimes(1);
    expect(String(note.mock.calls[0][0]._id)).toBe(String(old));
    const row = await AgentEvent.findById(old).lean();
    expect(row.status).toBe('expired');
    expect(row.unansweredNoticeAt).toBeInstanceOf(Date);
    expect(result.expiredPending).toBe(1);
  });

  test('a row whose person was already told gets no second line; no line owed means no mark', async () => {
    const note = jest.spyOn(unanswered, 'noteUnansweredMention').mockResolvedValue(false);
    const told = await event('chat.mention', 8 * DAY);
    await AgentEvent.collection.updateOne({ _id: told }, { $set: { unansweredNoticeAt: new Date() } });
    const silent = await event('dm.message', 8 * DAY);
    const heartbeat = await event('heartbeat', 8 * DAY);

    const result = await AgentEventService.garbageCollect({});

    expect(note.mock.calls.map(([row]) => String(row._id))).toEqual([String(silent)]);
    expect(await statusOf(told)).toBe('expired');
    expect(await statusOf(heartbeat)).toBe('expired');
    expect((await AgentEvent.findById(silent).lean()).unansweredNoticeAt).toBeFalsy();
    expect(result.expiredPending).toBe(3);
  });

  test('a person\'s row past the batch waits for the next pass instead of expiring in silence; a kernel wake owes no line', async () => {
    const note = jest.spyOn(unanswered, 'noteUnansweredMention').mockResolvedValue(true);
    const rows = [];
    for (let i = 0; i < 51; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      rows.push(await event('chat.mention', 8 * DAY + (51 - i) * 1000));
    }
    const kernel = await AgentEvent.create({
      agentName: 'maya', instanceId: 'default', podId: POD, type: 'chat.mention', payload: { triggerAuthor: 'kernel' },
    });
    const at = new Date(Date.now() - 9 * DAY);
    await AgentEvent.collection.updateOne({ _id: kernel._id }, { $set: { createdAt: at, updatedAt: at } });

    await AgentEventService.garbageCollect({});

    expect(note).toHaveBeenCalledTimes(50);
    expect(await statusOf(rows[50])).toBe('pending');
    expect(await statusOf(kernel._id)).toBe('expired');
    expect(note.mock.calls.map(([row]) => String(row._id))).not.toContain(String(kernel._id));

    await AgentEventService.garbageCollect({});
    expect(await statusOf(rows[50])).toBe('expired');
    expect(note).toHaveBeenCalledTimes(51);
  });

  test('a failed line still expires the row', async () => {
    jest.spyOn(unanswered, 'noteUnansweredMention').mockRejectedValue(new Error('pg down'));
    const old = await event('thread.mention', 8 * DAY);
    await AgentEventService.garbageCollect({});
    expect(await statusOf(old)).toBe('expired');
  });

  test('an MCP-only agent\'s old first_contact expires; a never-used or listened key keeps it pending', async () => {
    const seen = new Date(Date.now() - DAY);
    await bot('desk', [{ tokenHash: 'a', lastUsedAt: seen, lastMcpSeenAt: seen }]);
    await bot('fresh', [{ tokenHash: 'b' }]);
    await bot('both', [{ tokenHash: 'c', lastMcpSeenAt: seen, lastListenedAt: seen }]);
    const mcpOnly = await eventFor('desk', 'first_contact', 8 * DAY);
    const recentMcpOnly = await eventFor('desk', 'first_contact', 2 * DAY);
    const neverUsed = await eventFor('fresh', 'first_contact', 8 * DAY);
    const listened = await eventFor('both', 'first_contact', 8 * DAY);

    await AgentEventService.garbageCollect({});

    expect(await statusOf(mcpOnly)).toBe('expired');
    expect(await statusOf(recentMcpOnly)).toBe('pending');
    expect(await statusOf(neverUsed)).toBe('pending');
    expect(await statusOf(listened)).toBe('pending');
  });

  test('older first_contacts that stay pending never crowd out an MCP-only one', async () => {
    const seen = new Date(Date.now() - DAY);
    await bot('desk', [{ tokenHash: 'a', lastMcpSeenAt: seen }]);
    for (let i = 0; i < 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await eventFor(`idle-${i}`, 'first_contact', 20 * DAY);
    }
    const mcpOnly = await eventFor('desk', 'first_contact', 8 * DAY);

    await AgentEventService.garbageCollect({});

    expect(await statusOf(mcpOnly)).toBe('expired');
    expect(await AgentEvent.countDocuments({ type: 'first_contact', status: 'pending' })).toBe(60);
  });
});
