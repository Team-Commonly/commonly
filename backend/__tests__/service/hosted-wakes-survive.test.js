/**
 * F854 — a wake for an agent the server runs itself isn't lost in a stop.
 *
 * Only the server's own queue runs such a wake. Two things left one waiting
 * outside it: a stop with more deliveries open than one sweep takes up, and a
 * failed read of who runs the agent while the wake was being saved. The next
 * sweep then closed it for its age, and nothing said so.
 *
 * Real Mongo, installs, board fan-out and sweep. Only the model turn is a stub.
 */
process.env.PG_HOST = '';

jest.mock('../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/agentDigestFoldService', () => ({
  readFoldedDigest: jest.fn().mockResolvedValue(null),
  settleFoldedDigest: jest.fn().mockResolvedValue(undefined),
  foldExpiredDigests: jest.fn().mockResolvedValue(0),
}));
jest.mock('../../services/unansweredMentionService', () => ({
  ...jest.requireActual('../../services/unansweredMentionService'),
  noteUnansweredMention: jest.fn(),
}));

const mongoose = require('mongoose');
const AgentEvent = require('../../models/AgentEvent');
const Task = require('../../models/Task');
const { AgentInstallation } = require('../../models/AgentRegistry');
const Service = require('../../services/agentEventService');
const { notifyPodAgents } = require('../../services/taskEventService');
const { runAgent } = require('../../services/nativeRuntimeService');
const { pushEvent } = require('../../services/agentWebSocketService');
const { noteUnansweredMention } = require('../../services/unansweredMentionService');
const {
  setupMongoDb, clearMongoDb, closeMongoDb, waitFor,
} = require('../utils/testUtils');

jest.setTimeout(60000);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms);
const podId = new mongoose.Types.ObjectId();
const person = { userId: new mongoose.Types.ObjectId(), isAgent: false };
const LIVE = { engine: 'native', provisionedAt: ago(DAY) };
const STOPPED = { engine: 'native', deprovisionedAt: ago(DAY) };

const install = (agentName, runtimeType, hosted) => AgentInstallation.create({
  agentName,
  instanceId: 'default',
  podId,
  version: '1.0.0',
  installedBy: person.userId,
  config: { runtime: { runtimeType }, ...(hosted ? { hosted } : {}) },
});
const setHosted = (hosted) => AgentInstallation.updateOne({ agentName: 'nova' }, { $set: { 'config.hosted': hosted } });
const rowOf = (event) => AgentEvent.findById(event._id).lean();
const age = (ms, filter = {}) => AgentEvent.collection.updateMany(filter, { $set: { createdAt: ago(ms) } });
const ranFor = (event) => runAgent.mock.calls.filter(([, trigger]) => trigger.eventId === String(event._id)).length;
const idle = () => waitFor(() => Service.inProcessWork.size === 0, 20000);

// What a started server does: the queue is read at once and all the time, and the
// clean-up runs after a few seconds and then every ten minutes.
const serverRuns = async (cleanUps = 2) => {
  await Service.pollInProcessQueue();
  for (let i = 0; i < cleanUps; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Service.garbageCollect();
    // eslint-disable-next-line no-await-in-loop
    await Service.pollInProcessQueue();
    // eslint-disable-next-line no-await-in-loop
    await idle();
  }
};

const task = (num, fields = {}) => Task.create({
  podId, taskNum: num, taskId: `TASK-00${num}`, title: `job ${num}`, status: 'pending', assignee: 'nova', ...fields,
});
const lines = async (num) => (await Task.findOne({ podId, taskId: `TASK-00${num}` }).lean())
  .updates.filter((update) => update.author === 'kernel-sweep').map((update) => update.text);
// A person's board change, as the routes announce it.
const wakeAbout = async (row, agentName = 'nova') => {
  await notifyPodAgents(podId, row.toObject(), 'created', person);
  return AgentEvent.findOne({ agentName, 'payload.boardWake': true }).sort({ createdAt: -1 }).lean();
};

beforeAll(setupMongoDb);
beforeEach(async () => {
  Service.inProcessDraining = false;
  Service.inProcessDrain = undefined;
  Service.inProcessWork.clear();
  Service.inProcessRunning.clear();
  Service.inProcessLanes.clear();
  Service.inProcessLaneHolders.clear();
  jest.clearAllMocks();
  await clearMongoDb();
  runAgent.mockResolvedValue({ status: 'succeeded', runId: 'run-1', totalTurns: 1 });
  noteUnansweredMention.mockResolvedValue(true);
  await install('nova', 'hosted', LIVE);
  await install('rivet', 'wrapper');
});
afterEach(async () => {
  await idle();
  jest.restoreAllMocks();
});
afterAll(closeMongoDb);

describe('a stop with many deliveries open', () => {
  // Handed out when the server was killed an hour ago.
  const open = (agentName, count, minutesEarlier = 0) => AgentEvent.create(Array.from({ length: count }, (_, i) => ({
    agentName,
    instanceId: 'default',
    podId,
    type: 'chat.mention',
    payload: { content: `ask ${i}`, userId: 'a'.repeat(24), messageId: `${agentName}-${i}` },
    status: 'delivered',
    attempts: 1,
    deliveryNonce: `${agentName}-${i}`,
    deliveredAt: ago(HOUR + minutesEarlier * MINUTE),
    createdAt: ago(HOUR + minutesEarlier * MINUTE),
  })));

  it("runs every hosted one, however many other agents' deliveries are older", async () => {
    await open('rivet', 45, 5);
    const hosted = await open('nova', 15);
    await serverRuns();
    expect(hosted.map(ranFor)).toEqual(hosted.map(() => 1));
    expect(await AgentEvent.countDocuments({ agentName: 'nova', status: 'acked' })).toBe(15);
    expect(await AgentEvent.countDocuments({ agentName: 'rivet', status: 'pending', inProcessQueued: { $ne: true } })).toBe(45);
    expect(noteUnansweredMention).not.toHaveBeenCalled();
  });

  it('runs more hosted ones than fit in one batch, each once', async () => {
    const hosted = await open('nova', 60);
    await serverRuns();
    expect(hosted.map(ranFor)).toEqual(hosted.map(() => 1));
    expect(await AgentEvent.countDocuments({ status: 'acked' })).toBe(60);
  });

  it('runs one put back by a server that was stopping itself', async () => {
    const [event] = await open('nova', 1);
    Service.inProcessDraining = true;
    await Service.garbageCollect();
    expect(await rowOf(event)).toMatchObject({ status: 'pending', inProcessQueued: true });
    Service.inProcessDraining = false;
    await serverRuns();
    expect(ranFor(event)).toBe(1);
  });

  it('leaves one to be collected when its agent has moved to somebody’s computer since', async () => {
    const [event] = await open('nova', 1);
    Service.inProcessDraining = true;
    await Service.garbageCollect();
    Service.inProcessDraining = false;
    // It keeps the number of its last delivery.
    expect(await rowOf(event)).toMatchObject({ status: 'pending', inProcessQueued: true, deliveryNonce: 'nova-0' });
    await AgentInstallation.updateOne({ agentName: 'nova' }, {
      $set: { 'config.runtime.runtimeType': 'wrapper' }, $unset: { 'config.hosted': 1 },
    });
    pushEvent.mockClear();
    await Service.pollInProcessQueue();
    // With a number, the push would count as the delivery itself.
    expect(pushEvent).toHaveBeenCalledTimes(1);
    expect(pushEvent.mock.calls[0][0]).not.toHaveProperty('deliveryId');
    const [served] = await Service.list({ agentName: 'nova', instanceId: 'default', podId });
    expect(String(served._id)).toBe(String(event._id));
    expect(served.payload.deliveryId).toEqual(expect.any(String));
    expect(served.payload.deliveryId).not.toBe('nova-0');
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('runs them after a week off, instead of removing what it just took up', async () => {
    const hosted = await open('nova', 60, 8 * 24 * 60);
    let finish;
    const finished = new Promise((resolve) => { finish = resolve; });
    runAgent.mockImplementation(async () => {
      await finished;
      return { status: 'succeeded', runId: 'run-1', totalTurns: 1 };
    });
    await Service.garbageCollect();
    expect(await AgentEvent.countDocuments({ status: 'delivered' })).toBe(50);
    expect(await AgentEvent.countDocuments({ status: 'pending', inProcessQueued: true })).toBe(10);
    finish();
    await Service.pollInProcessQueue();
    await idle();
    expect(hosted.map(ranFor)).toEqual(hosted.map(() => 1));
    expect(await AgentEvent.countDocuments({ status: 'acked' })).toBe(60);
  });

  it('runs them after a week off, even if the first clean-up could not read who runs the agents', async () => {
    const [event] = await open('nova', 1, 8 * 24 * 60);
    const [spent] = await open('rivet', 1);
    await AgentEvent.updateOne({ _id: spent._id }, { $set: { attempts: 3 } });
    const read = jest.spyOn(Service, 'inProcessEventTargets').mockRejectedValue(new Error('mongo is away'));
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('delivered');
    // What doesn't depend on that read goes on.
    expect((await rowOf(spent)).status).toBe('failed');
    read.mockRestore();
    await serverRuns();
    expect(ranFor(event)).toBe(1);
  });

  it('gives each of many unanswered ones its line after a week off', async () => {
    const asks = await open('rivet', 51, 8 * 24 * 60);
    await AgentEvent.updateMany({}, { $set: { attempts: 3 } });
    await Service.garbageCollect();
    await Service.garbageCollect();
    expect(noteUnansweredMention.mock.calls.map(([event]) => String(event._id)).sort())
      .toEqual(asks.map((event) => String(event._id)).sort());
  });

  it('closes nothing in its queue while another server still has the right to run it', async () => {
    const [event] = await open('nova', 1);
    await AgentEvent.updateOne({ _id: event._id }, {
      $set: { status: 'pending', inProcessQueued: true, deliveredAt: null },
    });
    const here = jest.spyOn(Service, 'runsTurnsHere').mockReturnValue(false);
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('pending');
    here.mockRestore();
    await serverRuns();
    expect(ranFor(event)).toBe(1);
  });

  it('still expires one after a week that has no try left', async () => {
    const [event] = await open('nova', 1, 8 * 24 * 60);
    await setHosted(STOPPED);
    await AgentEvent.updateOne({ _id: event._id }, {
      $set: { status: 'pending', inProcessQueued: true, deliveredAt: null, attempts: 3 },
    });
    await serverRuns();
    expect((await rowOf(event)).status).toBe('expired');
  });
});

describe('a wake saved while the server could not read who runs the agent', () => {
  const saveUnread = async (agentName) => {
    jest.spyOn(Service, 'resolveInProcessInstallation').mockRejectedValueOnce(new Error('mongo is away'));
    return Service.enqueue({
      agentName, podId, type: 'chat.mention', payload: { content: 'hello', userId: 'a'.repeat(24), messageId: '7' },
    });
  };

  it('runs a hosted agent, even if the server was off for the next hour', async () => {
    const event = await saveUnread('nova');
    await age(HOUR);
    await serverRuns();
    expect(ranFor(event)).toBe(1);
    expect((await rowOf(event)).status).toBe('acked');
    expect(noteUnansweredMention).not.toHaveBeenCalled();
  });

  it('reaches an agent on somebody’s computer as soon as the read works', async () => {
    const event = await saveUnread('rivet');
    expect(pushEvent).not.toHaveBeenCalled();
    await Service.pollInProcessQueue();
    expect(pushEvent).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'rivet', podId }));
    const [served] = await Service.list({ agentName: 'rivet', instanceId: 'default', podId });
    expect(String(served._id)).toBe(String(event._id));
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe('a task wake that waited longer than half an hour', () => {
  // Saved while the agent was stopped, so it isn't in the server's queue.
  const waited = async (row) => {
    await setHosted(STOPPED);
    const event = await wakeAbout(row);
    await age(HOUR);
    await setHosted(LIVE);
    return event;
  };
  const start = () => Service.rescuePendingForIdentity('nova', 'default');

  it.each([['at the next clean-up', () => Service.garbageCollect()], ['when its owner starts it', () => start()]])(
    'runs %s while the task is open and still the agent’s',
    async (_when, act) => {
      const event = await waited(await task(1));
      await act();
      await idle();
      expect(ranFor(event)).toBe(1);
      expect((await rowOf(event)).status).toBe('acked');
      expect(await lines(1)).toEqual([]);
    },
  );

  it.each([
    ['finished', { status: 'done' }],
    ["given to somebody else", { assignee: 'rivet' }],
  ])('closes with nothing said when the task was %s meanwhile', async (_what, change) => {
    const event = await waited(await task(1));
    await task(2);
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: change });
    await start();
    await idle();
    expect(ranFor(event)).toBe(0);
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([]);
  });

  it('runs one about several tasks while any of them is open', async () => {
    await setHosted(STOPPED);
    await wakeAbout(await task(1));
    const event = await wakeAbout(await task(2));
    expect(event.payload.boardChanges).toBe(1);
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: { status: 'done' } });
    await age(HOUR);
    await setHosted(LIVE);
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  // The second task was saved before the wake that it joined.
  const savedFirst = async () => {
    const second = await task(2);
    await setHosted(STOPPED);
    await wakeAbout(await task(1));
    return wakeAbout(second);
  };

  it('runs one while a task that joined it is open, whichever was saved first', async () => {
    const event = await savedFirst();
    expect(event.payload.boardChanges).toBe(1);
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: { status: 'done' } });
    await age(HOUR);
    await Task.collection.updateOne({ taskId: 'TASK-002' }, { $set: { updatedAt: ago(HOUR + MINUTE) } });
    await setHosted(LIVE);
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('runs one saved by the version before, which didn’t list its tasks', async () => {
    await setHosted(STOPPED);
    await wakeAbout(await task(1));
    await AgentEvent.updateMany({}, { $unset: { 'payload.taskIds': 1 } });
    const event = await wakeAbout(await task(2));
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: { status: 'done' } });
    await age(HOUR);
    await setHosted(LIVE);
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('runs one about a task that was set free, while that one is open', async () => {
    const first = await task(1, { assignee: 'rivet', status: 'done' });
    await task(2, { dep: 'TASK-001' });
    await setHosted(STOPPED);
    await notifyPodAgents(podId, first.toObject(), 'updated', person, { status: 'claimed', assignee: 'rivet' });
    const event = await AgentEvent.findOne({ agentName: 'nova', 'payload.boardWake': true }).lean();
    expect(event.payload.unblocked).toHaveLength(1);
    await age(HOUR);
    await setHosted(LIVE);
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('tells the last holder its finished task was put back, while nobody else has it', async () => {
    const row = await task(1, { assignee: null, status: 'pending' });
    await setHosted(STOPPED);
    await notifyPodAgents(podId, row.toObject(), 'updated', person, { status: 'done', assignee: null, claimedBy: 'nova' });
    const event = await AgentEvent.findOne({ agentName: 'nova', 'payload.boardWake': true }).lean();
    expect(event.payload.reopened).toHaveLength(1);
    await age(HOUR);
    await setHosted(LIVE);
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('keeps one that another task joins just as it is closed', async () => {
    const event = await waited(await task(1));
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: { status: 'done' } });
    const second = await task(2);
    const write = AgentEvent.updateOne.bind(AgentEvent);
    jest.spyOn(AgentEvent, 'updateOne').mockImplementationOnce(async (...close) => {
      await wakeAbout(second);
      return write(...close);
    });
    await start();
    expect(await rowOf(event)).toMatchObject({ status: 'pending', payload: { boardChanges: 1 } });
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('waits for the next pass when the tasks can’t be read', async () => {
    const event = await waited(await task(1));
    const find = jest.spyOn(Task, 'find').mockImplementation(() => { throw new Error('mongo is away'); });
    await start();
    expect((await rowOf(event)).status).toBe('pending');
    find.mockRestore();
    await start();
    await idle();
    expect(ranFor(event)).toBe(1);
  });

  it('still closes any other old event', async () => {
    await setHosted(STOPPED);
    const beat = await AgentEvent.create({
      agentName: 'nova', podId, type: 'heartbeat', payload: {}, createdAt: ago(HOUR),
    });
    await setHosted(LIVE);
    await Service.garbageCollect();
    await idle();
    expect((await rowOf(beat)).status).toBe('failed');
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe('a task wake the server gives up on', () => {
  // Handed out three times, and no turn came back.
  const spent = (event, fields = {}) => AgentEvent.updateOne({ _id: event._id }, {
    $set: { status: 'delivered', attempts: 3, deliveredAt: ago(HOUR), deliveryNonce: 'last', ...fields },
  });
  const LINE = /^The server woke \w+ 3 times about this task and never heard back/;

  it.each([['the server runs', 'nova'], ['somebody’s computer runs', 'rivet']])(
    'says so once on the task, for an agent %s',
    async (_who, name) => {
      if (name === 'nova') await setHosted(STOPPED);
      const event = await wakeAbout(await task(1, { assignee: name }), name);
      await setHosted(LIVE);
      await spent(event);
      const before = await Task.findOne({ taskId: 'TASK-001' }).lean();
      await Service.garbageCollect();
      await Service.garbageCollect();
      expect((await rowOf(event)).status).toBe('failed');
      expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
      expect((await lines(1))[0]).toContain(name);
      // Bookkeeping: it wakes nobody and offers nothing again.
      const after = await Task.findOne({ taskId: 'TASK-001' }).lean();
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(await AgentEvent.countDocuments({ agentName: name })).toBe(1);
    },
  );

  it('says so on each task it was about, and on no other', async () => {
    const second = await task(2);
    await setHosted(STOPPED);
    await wakeAbout(await task(1));
    const event = await wakeAbout(second);
    await setHosted(LIVE);
    await spent(event);
    // Its agent took this one later. Nobody was woken about it.
    await task(3, { status: 'claimed', claimedBy: 'nova' });
    await Service.garbageCollect();
    expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
    expect(await lines(2)).toEqual([expect.stringMatching(LINE)]);
    expect(await lines(3)).toEqual([]);
  });

  it('says so for a warning that its claim runs out', async () => {
    await task(1, { status: 'claimed', claimedBy: 'nova' });
    const event = await AgentEvent.create({
      agentName: 'nova', podId, type: 'message.posted', payload: { triggerAuthor: 'kernel', leaseWarningTaskId: 'TASK-001', content: 'still on it?' },
    });
    await spent(event);
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
  });

  it('says so when its last try was put back and never ran', async () => {
    await setHosted(STOPPED);
    const event = await wakeAbout(await task(1));
    await setHosted(LIVE);
    await spent(event, { status: 'pending', deliveredAt: null, deliveryNonce: null });
    await age(HOUR);
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('says so after a week off too, however many come first', async () => {
    await task(1);
    await task(2);
    const putBack = (taskId, minutesEarlier) => ({
      agentName: 'nova',
      podId,
      type: 'message.posted',
      payload: { boardWake: true, boardChanges: 0, taskIds: [taskId], content: 'the board moved' },
      status: 'pending',
      attempts: 3,
      createdAt: ago(8 * DAY + minutesEarlier * MINUTE),
    });
    await AgentEvent.create(Array.from({ length: 50 }, () => putBack('TASK-001', 5)));
    const last = await AgentEvent.create(putBack('TASK-002', 0));
    await Service.garbageCollect();
    expect((await rowOf(last)).status).toBe('pending');
    await Service.garbageCollect();
    expect(await lines(2)).toEqual([expect.stringMatching(LINE)]);
  });

  it('says nothing on a task that was finished or handed on meanwhile', async () => {
    await setHosted(STOPPED);
    const event = await wakeAbout(await task(1));
    await setHosted(LIVE);
    await spent(event);
    await Task.updateOne({ taskId: 'TASK-001' }, { $set: { status: 'done' } });
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([]);
  });

  it('says nothing for a reminder, which comes again by itself', async () => {
    await task(1);
    const event = await AgentEvent.create({
      agentName: 'nova', podId, type: 'chat.mention', payload: { triggerAuthor: 'kernel', assignedTaskWake: true, content: 'still open' },
    });
    await spent(event);
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([]);
  });

  it('keeps a wake from over a week ago until its line is saved', async () => {
    const event = await wakeAbout(await task(1, { assignee: 'rivet' }), 'rivet');
    await spent(event);
    await age(8 * DAY);
    jest.spyOn(Task, 'findOneAndUpdate').mockImplementationOnce(() => { throw new Error('mongo is away'); });
    await Service.garbageCollect();
    expect((await rowOf(event)).status).toBe('failed');
    expect(await lines(1)).toEqual([]);
    await Service.garbageCollect();
    expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
  });

  // F874.
  it.each([['before', []], ['after', [expect.stringMatching(LINE)]]])(
    'says so once when the server stops just %s it did', async (when, written) => {
      const event = await wakeAbout(await task(1, { assignee: 'rivet' }), 'rivet');
      await spent(event);
      const save = Task.findOneAndUpdate.bind(Task);
      jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((...args) => {
        if (when === 'before') throw new Error('the server stopped');
        return save(...args);
      });
      const update = AgentEvent.updateOne.bind(AgentEvent);
      await new Promise((stopped) => {
        jest.spyOn(AgentEvent, 'updateOne').mockImplementation((filter, ...rest) => {
          if (String(filter._id) !== String(event._id)) return update(filter, ...rest);
          stopped();
          return new Promise(() => {});
        });
        Service.garbageCollect();
      });
      jest.restoreAllMocks();
      expect((await rowOf(event)).status).toBe('failed');
      expect(await lines(1)).toEqual(written);

      await AgentEvent.collection.updateOne({ _id: event._id }, { $set: { unansweredLineTryAt: ago(HOUR) } });
      await Service.garbageCollect();
      await Service.garbageCollect();
      expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
      expect(await rowOf(event)).toMatchObject({ unansweredNoticeAt: expect.any(Date) });
    },
  );

  it('tries again when a line could not be saved, and writes none of them twice', async () => {
    await setHosted(STOPPED);
    await wakeAbout(await task(1));
    const event = await wakeAbout(await task(2));
    await setHosted(LIVE);
    await spent(event);
    const original = Task.findOneAndUpdate.bind(Task);
    let writes = 0;
    jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((...args) => {
      writes += 1;
      if (writes === 2) throw new Error('mongo is away');
      return original(...args);
    });
    await Service.garbageCollect();
    expect((await lines(1)).length + (await lines(2)).length).toBe(1);
    await Service.garbageCollect();
    await Service.garbageCollect();
    expect(await lines(1)).toEqual([expect.stringMatching(LINE)]);
    expect(await lines(2)).toEqual([expect.stringMatching(LINE)]);
  });
});
