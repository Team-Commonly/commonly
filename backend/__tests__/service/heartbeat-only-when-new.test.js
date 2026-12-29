// An install with config.heartbeatOnlyWhenNew gets a scheduled heartbeat only
// when its pod has a message from someone else or a task change since its last
// run that worked. Real Mongo (the message store when PG_HOST is unset); only the event
// queue is stubbed, and it writes the row a real enqueue would.
jest.mock('../../services/agentEventService', () => ({ enqueue: jest.fn() }));
jest.mock('../../utils/safeErrorLog', () => ({
  ...jest.requireActual('../../utils/safeErrorLog'),
  logOutboundFailure: jest.fn(),
}));

const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Task = require('../../models/Task');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const AgentMessageService = require('../../services/agentMessageService');
const { logOutboundFailure } = require('../../utils/safeErrorLog');
const { buildInstallationConfig } = require('../../scripts/seed-native-agents');
const { podSummarizerApp } = require('../../config/native-agents/pod-summarizer');
const SchedulerService = require('../../services/schedulerService').constructor;

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const at = (hours) => new Date(T0 + hours * HOUR);

let bot;
let person;
let podId;

const install = (config = {}) => AgentInstallation.create({
  agentName: 'reporter',
  podId,
  version: '1.0.0',
  installedBy: person._id,
  config: { heartbeat: { enabled: true, everyMinutes: 360 }, heartbeatOnlyWhenNew: true, ...config },
});
const heartbeatRow = (when, extra = {}) => AgentEvent.collection.insertOne({
  agentName: 'reporter', instanceId: 'default', podId, type: 'heartbeat', status: 'acked', createdAt: when, ...extra,
});
const say = (when, extra = {}) => Message.create({
  podId, userId: person._id, content: 'hello', createdAt: when, ...extra,
});
const task = (when) => Task.collection.insertOne({
  podId, taskId: 'TASK-001', title: 't', status: 'pending', createdAt: at(-100), updatedAt: when,
});
const run = (now, extra = {}) => SchedulerService.dispatchAgentHeartbeats({ respectIntervals: true, now, ...extra });
const checkedAt = async () => (await AgentInstallation.findOne({ podId }).lean()).heartbeatCheckedAt;

describe('scheduled heartbeats that need something new', () => {
  const pgHost = process.env.PG_HOST;

  beforeAll(async () => {
    delete process.env.PG_HOST;
    await setupMongoDb();
  });
  afterAll(async () => {
    if (pgHost !== undefined) process.env.PG_HOST = pgHost;
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    jest.restoreAllMocks();
    logOutboundFailure.mockClear();
    AgentEventService.enqueue.mockReset().mockResolvedValue({ _id: 'evt' });
    podId = new mongoose.Types.ObjectId();
    bot = await User.create({
      username: 'reporter', email: 'reporter@agents.commonly.local', password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: 'reporter', instanceId: 'default' },
    });
    person = await User.create({ username: 'sam', email: 'sam@test.com', password: 'x'.repeat(12) });
  });

  it('skips a pod with nothing since the last run, and counts the check as this interval', async () => {
    await install();
    await heartbeatRow(at(0));
    await say(at(-1));

    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
    expect(await checkedAt()).toEqual(at(6));
    // A message a minute later waits for the next interval, as it always did.
    await say(at(6.01));
    await expect(run(at(6.05))).resolves.toMatchObject({ enqueued: 0, skippedByInterval: 1 });
    await expect(run(at(12))).resolves.toMatchObject({ enqueued: 1 });
  });

  it('runs for a message from a person or from another agent', async () => {
    await install();
    await heartbeatRow(at(0));
    await say(at(1), { userId: new mongoose.Types.ObjectId() });
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1, skippedQuiet: 0 });
  });

  it("doesn't count the agent's own messages or system rows", async () => {
    await install();
    await heartbeatRow(at(0));
    await say(at(1), { userId: bot._id });
    await say(at(1), { messageType: 'system' });
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
  });

  it('runs for a task change, and not for one before the last run', async () => {
    await install();
    await heartbeatRow(at(0));
    await task(at(-1));
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 0 });
    await Task.collection.updateOne({ podId }, { $set: { updatedAt: at(7) } });
    await expect(run(at(12))).resolves.toMatchObject({ enqueued: 1 });
  });

  it('remembers a quiet check after the event rows are cleaned up', async () => {
    await install();
    await heartbeatRow(at(0));
    await run(at(6));
    await AgentEvent.deleteMany({});
    await expect(run(at(12))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
  });

  it('runs again after a run that failed, though nobody has written since', async () => {
    await install();
    await heartbeatRow(at(0));
    await say(at(1));
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1 });
    await heartbeatRow(at(6), { status: 'failed' });

    await expect(run(at(12))).resolves.toMatchObject({ enqueued: 1, skippedQuiet: 0 });
    // Still one interval apart, and quiet again once a run works.
    await heartbeatRow(at(12), { delivery: { outcome: 'acknowledged', reason: 'native-runtime-completed' } });
    await expect(run(at(13))).resolves.toMatchObject({ enqueued: 0, skippedByInterval: 1 });
    await expect(run(at(18))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
  });

  it.each([
    ['failed', { status: 'failed' }, true],
    ['expired unclaimed', { status: 'expired' }, true],
    ['never finished', { status: 'delivered' }, true],
    ['reported an error', { delivery: { outcome: 'error', reason: 'x' } }, true],
    ['was stopped by a spend cap', { delivery: { outcome: 'no_action', reason: 'spend_cap' } }, true],
    ['posted', { delivery: { outcome: 'posted' } }, false],
    ['had nothing to say', { delivery: { outcome: 'no_action' } }, false],
    ['was acked by an older client', {}, false],
  ])('after a last run that %s', async (_name, row, runs) => {
    await install();
    await heartbeatRow(at(0), row);
    await expect(run(at(6))).resolves.toMatchObject(runs ? { enqueued: 1 } : { enqueued: 0, skippedQuiet: 1 });
  });

  it('runs once when there is no earlier run on record', async () => {
    await install({ heartbeat: { enabled: true, everyMinutes: 1 } });
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1 });
    expect(await checkedAt()).toBeUndefined();
  });

  it('runs when the check fails, and leaves the mark alone', async () => {
    await install();
    await heartbeatRow(at(0));
    jest.spyOn(AgentMessageService, 'authorIdsSince').mockRejectedValueOnce(new Error('store down'));
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1, skippedQuiet: 0 });
    expect(logOutboundFailure).toHaveBeenCalledTimes(1);
    expect(await checkedAt()).toBeUndefined();
  });

  it('marks an older install that has no instance id stored', async () => {
    await install();
    await AgentInstallation.collection.updateOne({ podId }, { $unset: { instanceId: 1 } });
    await heartbeatRow(at(0));
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
    expect(await checkedAt()).toEqual(at(6));
  });

  it('finds a message that was still being saved during a quiet check, once', async () => {
    await install();
    await heartbeatRow(at(0));
    await expect(run(at(6))).resolves.toMatchObject({ skippedQuiet: 1 });
    await say(new Date(at(6).getTime() - 1000));
    await expect(run(at(12))).resolves.toMatchObject({ enqueued: 1 });
    await heartbeatRow(at(12));
    await expect(run(at(18))).resolves.toMatchObject({ enqueued: 0, skippedQuiet: 1 });
  });

  it("goes by a fixed pod's own last run, not one the agent had in another pod", async () => {
    await install({ heartbeat: { enabled: true, everyMinutes: 360, global: true, fixedPod: true } });
    await heartbeatRow(at(0));
    await say(at(4));
    await heartbeatRow(at(5), { podId: new mongoose.Types.ObjectId() });
    // The interval still counts from the agent's last run anywhere.
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 0, skippedByInterval: 1 });
    await expect(run(at(11))).resolves.toMatchObject({ enqueued: 1 });
  });

  it('leaves the mark alone when the event could not be queued', async () => {
    await install();
    await heartbeatRow(at(0));
    await say(at(1));
    AgentEventService.enqueue.mockRejectedValueOnce(new Error('queue down'));
    await expect(run(at(6))).rejects.toThrow('queue down');
    expect(await checkedAt()).toBeUndefined();
  });

  it('never skips an install without the option, a manual run, or a global agent', async () => {
    await install({ heartbeatOnlyWhenNew: undefined });
    await heartbeatRow(at(0));
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1 });
    expect(await checkedAt()).toBeUndefined();

    await AgentInstallation.updateOne({ podId }, { $set: { 'config.heartbeatOnlyWhenNew': true } });
    await expect(run(at(6), { respectIntervals: false })).resolves.toMatchObject({ enqueued: 1 });

    await AgentInstallation.updateOne({ podId }, { $set: { 'config.heartbeat.global': true } });
    await expect(run(at(6))).resolves.toMatchObject({ enqueued: 1 });
  });

  it('Pod Summarizer declares it', () => {
    expect(buildInstallationConfig(podSummarizerApp).heartbeatOnlyWhenNew).toBe(true);
  });
});
