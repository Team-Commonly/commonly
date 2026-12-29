/**
 * F853 against real rows: a hosted agent that keeps failing is started less
 * often, its owner or the site's admins hear once, and an agent whose message
 * or task it was hears in its next turn. The decisions themselves are held in
 * unit/services/agentRunBackoff.test.js. A real mongod, because the history is
 * read by queries.
 */
const {
  setupMongoDb, closeMongoDb, clearMongoDb, waitFor,
} = require('../utils/testUtils');
const { renderRowEn, storedKeyedFields } = require('../utils/attentionTextEn');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const mockSend = jest.fn(async () => {});
jest.mock('../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: (...args) => mockSend(...args) }));

const mongoose = require('mongoose');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentRun = require('../../models/AgentRun');
const AgentEvent = require('../../models/AgentEvent');
const AttentionItem = require('../../models/AttentionItem');
const Task = require('../../models/Task');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentEventService = require('../../services/agentEventService');
const SchedulerService = require('../../services/schedulerService').constructor;
const { heldAgents, tellFailingAgents } = require('../../services/agentRunBackoffService');
const nativeRuntime = require('../../services/nativeRuntimeService');
const { noteFailedAsk, noteTaskGivenUp, openAsksOf } = require('../../services/failedAskService');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-29T12:00:00Z');
const ago = (ms) => new Date(NOW.getTime() - ms);
const later = (ms) => new Date(NOW.getTime() + ms);

const person = (name, extra = {}) => User.create({
  username: name, email: `${name}@people.test`, password: 'not-a-login', ...extra,
});
const agentIn = async (pod, owner, name, extra = {}) => {
  const bot = await User.create({
    username: `${name}-bot`,
    email: `${name}@agents.test`,
    password: 'not-a-login',
    isBot: true,
    botMetadata: { agentName: name, instanceId: 'default', displayName: name[0].toUpperCase() + name.slice(1), ...extra },
  });
  await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: bot._id } });
  await AgentInstallation.create({
    agentName: name,
    instanceId: 'default',
    podId: pod._id,
    version: '1.0.0',
    installedBy: owner._id,
    status: 'active',
    config: { heartbeat: { enabled: true, everyMinutes: 10 }, runtime: { runtimeType: 'native' } },
  });
  return bot;
};
const ran = (name, at, extra = {}) => AgentRun.create({
  agentName: name,
  instanceId: 'default',
  podId: new mongoose.Types.ObjectId(),
  trigger: 'heartbeat',
  status: 'failed',
  errorKind: 'llm_error',
  errorCode: 'other',
  modelService: 'chat-model',
  startedAt: new Date(at.getTime() - 1000),
  completedAt: at,
  ...extra,
});
/** Five failed runs, ten minutes apart, the last `lastAgo` before now. */
const failFive = async (name, lastAgo = 5 * MINUTE, extra = {}) => {
  for (let i = 4; i >= 0; i -= 1) await ran(name, ago(lastAgo + i * 10 * MINUTE), extra);
};
const works = (name, at, extra = {}) => ran(name, at, {
  status: 'succeeded', errorKind: undefined, errorCode: undefined, ...extra,
});
const isHeld = async (name, now = NOW) => (await heldAgents([{ agentName: name, instanceId: 'default' }], now))({ agentName: name });
const rows = (type) => AttentionItem.find({ 'source.type': type }).sort({ createdAt: 1 }).lean();

let ada;
let pod;
beforeAll(async () => {
  await setupMongoDb();
  await Promise.all([AgentRun.init(), AgentEvent.init(), AttentionItem.init()]);
});
afterAll(closeMongoDb);
beforeEach(async () => {
  await clearMongoDb();
  mockSend.mockClear();
  ada = await person('ada');
  pod = await Pod.create({ name: 'Launch room', type: 'chat', createdBy: ada._id, members: [ada._id] });
});

describe('its schedule', () => {
  test('five failures hold it for an hour, and one good run, whatever started it, lets it go', async () => {
    await failFive('scout');
    expect(await isHeld('scout')).toBe(true);
    expect(await isHeld('scout', later(56 * MINUTE))).toBe(false);
    await works('scout', ago(MINUTE), { trigger: 'mention' });
    expect(await isHeld('scout')).toBe(false);
  });

  test('four failures, a stop at its spend cap and another agent of that name do not count', async () => {
    for (let i = 1; i <= 4; i += 1) await ran('scout', ago(i * 10 * MINUTE));
    await ran('scout', ago(MINUTE), { errorKind: 'spend_cap', errorCode: 'agent_spend_cap' });
    await ran('scout', ago(MINUTE), { errorKind: 'spend_cap', errorCode: undefined });
    await ran('scout', ago(MINUTE), { instanceId: 'other' });
    await ran('scout', ago(MINUTE), { status: 'interrupted' });
    expect(await isHeld('scout')).toBe(false);
  });

  test('messages that failed neither lengthen the wait nor hide it, however many', async () => {
    await failFive('scout', 3 * HOUR);
    for (let i = 0; i < 120; i += 1) await ran('scout', ago(2 * HOUR - i * 1000), { trigger: 'mention' });
    await ran('scout', ago(90 * MINUTE));
    expect(await isHeld('scout')).toBe(true);
    expect(await isHeld('scout', later(31 * MINUTE))).toBe(false);
  });

  test('the heartbeat dispatch leaves it out, and a dispatch by hand starts it', async () => {
    await agentIn(pod, ada, 'scout');
    await agentIn(pod, ada, 'piper');
    await failFive('scout');
    // Both had their last heartbeat longer ago than their interval, so both are due.
    await AgentEvent.collection.insertMany(['scout', 'piper'].map((agentName) => ({
      agentName, instanceId: 'default', podId: pod._id, type: 'heartbeat', status: 'acked', createdAt: ago(15 * MINUTE),
    })));
    const enqueue = jest.spyOn(AgentEventService, 'enqueue').mockResolvedValue({ _id: 'e' });
    try {
      const started = () => enqueue.mock.calls.map(([event]) => event.agentName).sort();
      await SchedulerService.dispatchAgentHeartbeats({ now: NOW, respectIntervals: true });
      expect(started()).toEqual(['piper']);
      enqueue.mockClear();
      await SchedulerService.dispatchAgentHeartbeats({ now: NOW, respectIntervals: false });
      expect(started()).toEqual(['piper', 'scout']);
    } finally { enqueue.mockRestore(); }
  });

  test('a read that fails holds nobody', async () => {
    await failFive('scout');
    const broken = jest.spyOn(AgentRun, 'aggregate').mockRejectedValue(new Error('down'));
    try { expect(await isHeld('scout')).toBe(false); } finally { broken.mockRestore(); }
  });
});

describe('its owner', () => {
  test('hears once when it starts and once when it works again, with one email each', async () => {
    await agentIn(pod, ada, 'scout');
    await failFive('scout', 5 * MINUTE, { errorKind: 'turn_cap', errorCode: 'run_too_long' });
    await tellFailingAgents(NOW);
    await tellFailingAgents(later(5 * MINUTE));
    const [row, ...more] = await rows('agent_failing');
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      kind: 'blocked', status: 'open', stillFailing: true, title: 'Scout keeps failing', podName: 'Launch room',
    });
    expect(String(row.recipientUserId)).toBe(String(ada._id));
    expect(row.detail).toContain('too many steps, too much text or too long. You can fix this');
    expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
    expect(mockSend).toHaveBeenCalledTimes(1);
    const { subject, line } = mockSend.mock.calls[0][0].notice;
    expect(`${subject} ${line}`).not.toMatch(/scout|ada|launch room/i);

    await works('scout', later(6 * MINUTE));
    await tellFailingAgents(later(10 * MINUTE));
    await tellFailingAgents(later(15 * MINUTE));
    const [failing, working, ...rest] = await rows('agent_failing');
    expect(rest).toEqual([]);
    expect(failing).toMatchObject({ status: 'resolved' });
    expect(failing.stillFailing).toBeUndefined();
    expect(working).toMatchObject({ status: 'open', title: 'Scout works again' });
    expect(renderRowEn(working)).toEqual(storedKeyedFields(working));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('is not told again after handling the row, and hears of the next streak', async () => {
    await agentIn(pod, ada, 'scout');
    await failFive('scout');
    await tellFailingAgents(NOW);
    await AttentionItem.updateMany({}, { $set: { status: 'resolved', resolvedBy: 'acknowledged' } });
    await ran('scout', later(HOUR));
    await tellFailingAgents(later(HOUR + MINUTE));
    expect(await rows('agent_failing')).toHaveLength(1);
    await works('scout', later(2 * HOUR));
    await tellFailingAgents(later(2 * HOUR + MINUTE));
    for (let i = 1; i <= 5; i += 1) await ran('scout', later(3 * HOUR + i * MINUTE));
    await tellFailingAgents(later(4 * HOUR));
    expect((await rows('agent_failing')).map((row) => row.title))
      .toEqual(['Scout keeps failing', 'Scout works again', 'Scout keeps failing']);
  });

  test('gets one row for several agents, which closes with the last of them', async () => {
    await agentIn(pod, ada, 'scout');
    await agentIn(pod, ada, 'piper');
    await failFive('scout');
    await failFive('piper', 5 * MINUTE, { errorCode: 'guard_stopped' });
    await tellFailingAgents(NOW);
    let [row] = await rows('agent_failing');
    expect(row.title).toBe('Piper, Scout keep failing');
    expect(row.detail).toContain('they failed for different reasons.');
    await works('piper', later(MINUTE));
    await tellFailingAgents(later(2 * MINUTE));
    [row] = await rows('agent_failing');
    expect(row).toMatchObject({ status: 'open', stillFailing: true });
    await works('scout', later(3 * MINUTE));
    await tellFailingAgents(later(4 * MINUTE));
    [row] = await rows('agent_failing');
    expect(row.status).toBe('resolved');
  });

  test('for an official agent the admins stand in: one notice each for the site, and one when it works', async () => {
    const admins = [await person('root', { role: 'admin' }), await person('ivy', { role: 'admin' })];
    await Pod.create({ name: 'Ops', type: 'chat', createdBy: admins[0]._id, members: admins.map((one) => one._id) });
    await agentIn(pod, ada, 'helper', { officialAgent: true });
    await agentIn(pod, ada, 'scout');
    const other = await Pod.create({ name: 'Second', type: 'chat', createdBy: ada._id, members: [ada._id] });
    await AgentInstallation.create({
      agentName: 'helper', instanceId: 'default', podId: other._id, version: '1.0.0', installedBy: ada._id, status: 'active',
    });
    for (let i = 0; i < 5; i += 1) await ran('helper', ago((6 - i) * MINUTE), { podId: i % 2 ? pod._id : other._id });
    await works('scout', ago(MINUTE));
    await tellFailingAgents(NOW);
    await tellFailingAgents(later(5 * MINUTE));
    const told = await rows('agent_failing');
    expect(told.map((row) => String(row.recipientUserId)).sort()).toEqual(admins.map((one) => String(one._id)).sort());
    told.forEach((row) => {
      expect(row).toMatchObject({ title: 'Helper keeps failing', podName: 'Ops', status: 'open' });
      expect(row.detail).toContain('The server log may say more.');
      expect(renderRowEn(row)).toEqual(storedKeyedFields(row));
    });
    expect(mockSend).toHaveBeenCalledTimes(2);

    await works('helper', later(6 * MINUTE));
    await tellFailingAgents(later(7 * MINUTE));
    await tellFailingAgents(later(12 * MINUTE));
    expect((await rows('agent_failing')).map((row) => [row.title, row.status]).sort()).toEqual([
      ['Helper keeps failing', 'resolved'], ['Helper keeps failing', 'resolved'],
      ['Helper works again', 'open'], ['Helper works again', 'open'],
    ]);
  });

  test('hears nothing about an agent that has left every pod', async () => {
    await agentIn(pod, ada, 'scout');
    await failFive('scout');
    await AgentInstallation.updateMany({ agentName: 'scout' }, { $set: { status: 'uninstalled' } });
    await tellFailingAgents(NOW);
    expect(await rows('agent_failing')).toEqual([]);
  });

  test('good news nobody handles leaves the queue after a week', async () => {
    await agentIn(pod, ada, 'scout');
    await failFive('scout');
    await tellFailingAgents(NOW);
    await works('scout', later(MINUTE));
    await tellFailingAgents(later(2 * MINUTE));
    await tellFailingAgents(new Date(Date.now() + 8 * DAY));
    expect(await AttentionItem.countDocuments({ status: 'open' })).toBe(0);
  });
});

describe('a cause only the admins can mend', () => {
  const down = { errorCode: 'our_key_refused' };
  let root;
  beforeEach(async () => {
    root = await person('root', { role: 'admin' });
    await Pod.create({ name: 'Ops', type: 'chat', createdBy: root._id, members: [root._id] });
    for (const name of ['scout', 'piper', 'wren']) await agentIn(pod, ada, name);
  });

  test('admins hear once and once when it is over; owners only after a day', async () => {
    for (const name of ['scout', 'piper', 'wren']) await failFive(name, 5 * MINUTE, down);
    await tellFailingAgents(NOW);
    await tellFailingAgents(later(5 * MINUTE));
    let told = await rows('model_outage');
    expect(told).toHaveLength(1);
    expect(String(told[0].recipientUserId)).toBe(String(root._id));
    expect(told[0]).toMatchObject({ status: 'open', podName: 'Ops' });
    expect(told[0].detail).toContain('refused this instance\'s key. The model is chat-model.');
    expect(renderRowEn(told[0])).toEqual(storedKeyedFields(told[0]));
    expect(await rows('agent_failing')).toEqual([]);

    await tellFailingAgents(later(25 * HOUR));
    expect((await rows('agent_failing')).map((row) => row.title)).toEqual(['Piper, Scout, Wren keep failing']);

    await works('scout', later(26 * HOUR));
    await tellFailingAgents(later(26 * HOUR + MINUTE));
    told = await rows('model_outage');
    expect(told.map((row) => [row.title, row.status])).toEqual([
      ['Several agents fail for the same reason', 'resolved'], ['Agent runs work again', 'open'],
    ]);
  });

  test('after a pause the first agents to fail again keep waiting out the day that had begun', async () => {
    const all = ['scout', 'piper', 'wren'];
    for (const name of all) await failFive(name, 5 * MINUTE, down);
    await tellFailingAgents(NOW);
    await works('zed', later(10 * HOUR));
    // One fails again, then a second, then the third that makes it an outage: a pass after each.
    for (const [i, name] of all.entries()) {
      await ran(name, later(10 * HOUR + (5 + i * 10) * MINUTE), down);
      await tellFailingAgents(later(10 * HOUR + (6 + i * 10) * MINUTE));
      expect(await rows('agent_failing')).toEqual([]);
    }
    await tellFailingAgents(later(23 * HOUR));
    expect(await rows('agent_failing')).toEqual([]);
    await tellFailingAgents(later(25 * HOUR));
    expect((await rows('agent_failing')).map((row) => row.title)).toEqual(['Piper, Scout, Wren keep failing']);
  });

  test('admins hear of an official agent only through the shared cause, even after a day', async () => {
    await User.updateMany({ isBot: true }, { $set: { 'botMetadata.officialAgent': true } });
    for (const name of ['scout', 'piper', 'wren']) await failFive(name, 5 * MINUTE, down);
    await tellFailingAgents(NOW);
    await tellFailingAgents(later(25 * HOUR));
    expect(await rows('model_outage')).toHaveLength(1);
    expect(await rows('agent_failing')).toEqual([]);
  });

  test('one of the waiting agents tries for all, once an hour', async () => {
    for (const name of ['scout', 'piper', 'wren']) await failFive(name, 5 * MINUTE, down);
    const due = ['scout', 'piper', 'wren'].map((agentName) => ({ agentName, instanceId: 'default' }));
    const free = async (at) => { const held = await heldAgents(due, at); return due.filter((one) => !held(one)); };
    for (const name of ['scout', 'piper', 'wren']) {
      for (let i = 0; i < 3; i += 1) await ran(name, later(i * MINUTE), down);
    }
    const at = later(55 * MINUTE);
    expect(await free(at)).toHaveLength(1);
    // Its run hasn't started yet: the next minute sends no second one.
    expect(await free(new Date(at.getTime() + MINUTE))).toHaveLength(0);
  });

  test('missing model settings are one cause for the whole site, and any good run ends it', async () => {
    const settings = { errorKind: 'config', errorCode: 'site_settings' };
    for (const [i, name] of ['scout', 'piper', 'wren'].entries()) {
      await ran(name, ago(5 * MINUTE), { ...settings, modelService: `model-${i}` });
    }
    await tellFailingAgents(NOW);
    expect(await rows('model_outage')).toHaveLength(1);
    await works('wren', later(MINUTE), { modelService: 'model-9' });
    await tellFailingAgents(later(2 * MINUTE));
    expect((await rows('model_outage')).map((row) => row.status)).toEqual(['resolved', 'open']);
  });

  test('failures from before F853, with a code or not, slow nobody down and tell nobody', async () => {
    // As the old runs are stored: a code was filled in later, and no model service.
    for (const name of ['scout', 'piper', 'wren']) {
      await agentIn(pod, ada, `${name}-too`);
      for (let i = 0; i < 10; i += 1) {
        await ran(`${name}-too`, ago((i + 1) * 10 * MINUTE), { ...down, modelService: undefined });
      }
    }
    expect(await AgentRun.countDocuments({ modelService: { $exists: true } })).toBe(0);
    await tellFailingAgents(NOW);
    expect(await rows('agent_failing')).toEqual([]);
    expect(await rows('model_outage')).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();
    expect(await isHeld('scout-too')).toBe(false);
    // Four more since then are four in a row, not fourteen.
    for (let i = 4; i >= 1; i -= 1) await ran('scout-too', ago(i * MINUTE), { errorCode: 'other' });
    expect(await isHeld('scout-too')).toBe(false);
    await ran('scout-too', ago(1000), { errorCode: 'other' });
    expect(await isHeld('scout-too')).toBe(true);
  });
});

describe('an agent whose ask failed', () => {
  let piper;
  let scoutEvent;
  beforeEach(async () => {
    piper = await agentIn(pod, ada, 'piper');
    await agentIn(pod, ada, 'scout');
    await Task.create({
      podId: pod._id, taskNum: 7, taskId: 'TASK-007', title: 'Write the notes', createdByUserId: String(piper._id),
    });
    scoutEvent = (payload, extra = {}) => AgentEvent.create({
      agentName: 'scout', instanceId: 'default', podId: pod._id, type: 'chat.mention', status: 'failed', payload, ...extra,
    });
  });
  const wake = (extra = {}) => AgentEvent.create({
    agentName: 'piper', instanceId: 'default', podId: pod._id, type: 'heartbeat', payload: { content: 'Your turn.' }, ...extra,
  });
  const poll = async () => (await AgentEventService.list({ agentName: 'piper', instanceId: 'default', limit: 10 }))
    .map((event) => event.payload.content);

  test('is told once, in its next turn, and nothing is queued for it', async () => {
    await noteFailedAsk(await scoutEvent({ userId: String(piper._id), content: 'hello' }));
    expect(await AgentEvent.countDocuments({ agentName: 'piper' })).toBe(0);
    const first = await wake();
    const [content] = await poll();
    expect(content).toMatch(/^\[Scout couldn't answer you: its run failed \(.* UTC\)\. It won't be tried again .*\]\n\nYour turn\.$/);
    expect((await AgentEvent.findById(first._id).lean()).payload.content).toBe('Your turn.');
    await AgentEvent.updateOne({ _id: first._id }, { $set: { status: 'acked' } });
    await wake();
    expect(await poll()).toEqual(['Your turn.']);
  });

  test('is told by the next event when the one that carried it failed', async () => {
    await noteFailedAsk(await scoutEvent({ userId: String(piper._id), content: 'hello' }));
    const first = await wake();
    await poll();
    await AgentEvent.updateOne({ _id: first._id }, { $set: { status: 'failed' } });
    await wake();
    expect((await poll())[0]).toContain('couldn\'t answer you');
  });

  test('its task gets one line, however often it fails', async () => {
    const payload = { taskId: 'TASK-007', boardWake: true, dmKind: 'agent-agent', content: 'TASK-007' };
    await noteFailedAsk(await scoutEvent(payload));
    await noteFailedAsk(await scoutEvent(payload));
    const task = await Task.findOne({ taskId: 'TASK-007' }).lean();
    expect(task.updates.map(({ author, text }) => [author, text])).toEqual([
      ['system', 'Scout tried to work on this, and its run failed.'],
    ]);
    await wake();
    expect((await poll())[0]).toContain('Scout\'s run for TASK-007 failed');
  });

  test('a task the server tries again: both wait until it gives up', async () => {
    await Task.updateOne({ taskId: 'TASK-007' }, { $set: { assignee: 'scout', status: 'pending' } });
    // Scout has finished a turn before, so the assigned-task wake will try this again.
    await scoutEvent({ content: 'earlier' }, { status: 'acked', delivery: { outcome: 'posted', updatedAt: NOW } });
    await noteFailedAsk(await scoutEvent({ taskId: 'TASK-007', boardWake: true, dmKind: 'agent-agent', content: 'x' }));
    expect((await Task.findOne({ taskId: 'TASK-007' }).lean()).updates).toHaveLength(0);
    const early = await wake();
    expect(await poll()).toEqual(['Your turn.']);
    await AgentEvent.updateOne({ _id: early._id }, { $set: { status: 'acked' } });
    await noteTaskGivenUp({ agentName: 'scout', instanceId: 'default', podId: pod._id }, 'TASK-007');
    await wake();
    expect((await poll())[0]).toContain('Scout\'s run for TASK-007 failed');
  });

  test('looking for them reads their own small index, not every event', async () => {
    await AgentEvent.init();
    const plan = await AgentEvent.find(openAsksOf('piper', 'default')).sort({ createdAt: 1 }).explain('queryPlanner');
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('failed_asks_to_tell');
  });

  test('the whole way through hosted runs: one fails, and the other\'s next run reads the line', async () => {
    const cues = [];
    const runAgent = jest.spyOn(nativeRuntime, 'runAgent').mockImplementation(async (install, trigger) => {
      cues.push([install.agentName, trigger.payload.content]);
      return install.agentName === 'scout'
        ? { status: 'failed', errorKind: 'llm_error', errorMessage: 'Model chat-model: HTTP 503' }
        : { status: 'succeeded', runId: 'r', totalTurns: 1 };
    });
    const send = async (agentName, type, payload) => {
      await AgentEventService.enqueue({
        agentName, instanceId: 'default', podId: pod._id, type, payload,
      });
      await waitFor(() => AgentEventService.inProcessWork.size === 0);
    };
    try {
      await send('scout', 'chat.mention', { userId: String(piper._id), content: 'hello', messageId: '1' });
      expect(cues.map(([name]) => name)).toEqual(['scout']);
      await send('piper', 'heartbeat', { content: 'Your turn.' });
      await send('piper', 'heartbeat', { content: 'Your next turn.' });
      expect(cues[1][1]).toMatch(/^\[Scout couldn't answer you: .*\]\n\nYour turn\.$/);
      expect(cues[2][1]).toBe('Your next turn.');
    } finally { runAgent.mockRestore(); }
  });

  test('a person\'s message marks nothing', async () => {
    const event = await scoutEvent({ userId: String(ada._id), content: 'hello' });
    await noteFailedAsk(event);
    expect((await AgentEvent.findById(event._id).lean()).failedFor).toBeUndefined();
  });
});
