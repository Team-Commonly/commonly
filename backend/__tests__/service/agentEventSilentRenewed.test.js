// F846: a client that renews says whether its silence would mean it has stopped.
// If it would, its delivery goes back to pending after 3 silent minutes, on a pass
// that runs every minute. A client that doesn't say so, or never renews, keeps the
// 10-minute requeue, so a slow one is never started twice.
process.env.PG_HOST = '';
jest.mock('../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const AgentEvent = require('../../models/AgentEvent');
const AgentEventService = require('../../services/agentEventService');
const { runAgent } = require('../../services/nativeRuntimeService');

const MINUTE = 60 * 1000;
const podId = new mongoose.Types.ObjectId();
const ago = (minutes) => new Date(Date.now() - minutes * MINUTE);
const saved = (row) => AgentEvent.findById(row._id).lean();
const pass = () => AgentEventService.requeueSilentRenewed();
const renew = (row, nonce, silenceMeansStopped = true) => (
  AgentEventService.renewDelivery(String(row._id), 'wren', 'default', nonce, { silenceMeansStopped })
);
const age = (row, minutes) => AgentEvent.updateOne({ _id: row._id }, { $set: { deliveredAt: ago(minutes) } });
const claim = async () => (await AgentEventService.list({ agentName: 'wren', instanceId: 'default', limit: 10 }))[0];

const delivery = (fields = {}) => AgentEvent.create({
  agentName: 'wren',
  instanceId: 'default',
  podId,
  type: 'chat.mention',
  payload: { content: 'hi @wren' },
  status: 'delivered',
  attempts: 1,
  deliveryNonce: 'first-nonce',
  deliveredAt: new Date(),
  ...fields,
});
// Renewed through the real path, then silent for this long.
const renewedThenSilent = async (minutes, fields = {}) => {
  const row = await delivery(fields);
  expect(await renew(row, 'first-nonce')).toBe(true);
  await age(row, minutes);
  return row;
};

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearMongoDb();
});

test('a renewed delivery silent for 3 minutes is pending again, and the next one gets another nonce', async () => {
  const row = await renewedThenSilent(3.1);
  expect(await pass()).toBe(1);
  expect(await saved(row)).toMatchObject({ status: 'pending', deliveredAt: null, attempts: 1 });
  const next = await claim();
  expect(String(next._id)).toBe(String(row._id));
  expect(next.payload.deliveryId).not.toBe('first-nonce');
});

// A laptop that slept or lost its network for a few minutes, mid-turn.
describe.each([
  ['3 silent minutes', 3.1, () => pass()],
  ['the 10-minute requeue', 10.1, () => AgentEventService.garbageCollect()],
])('a client back after %s', (_name, minutes, putBack) => {
  const id = (row) => String(row._id);
  const ack = (row, nonce) => (
    AgentEventService.acknowledge(id(row), 'wren', 'default', { outcome: 'posted' }, nonce, 'cli'));
  const superseded = (row, nonce) => AgentEventService.isSupersededDelivery(id(row), 'wren', 'default', nonce);
  const backInTheQueue = async () => {
    const row = await renewedThenSilent(minutes);
    await putBack();
    expect((await saved(row)).status).toBe('pending');
    return row;
  };

  test('finishes, and its ack closes the event nobody else was handed', async () => {
    const row = await backInTheQueue();
    expect(await ack(row, 'first-nonce')).toBeTruthy();
    expect(await saved(row)).toMatchObject({ status: 'acked', deliveryNonce: null, delivery: { outcome: 'posted' } });
    expect(await superseded(row, 'first-nonce')).toBe(false);
    expect(await claim()).toBeUndefined();
  });

  test('keeps the event when it renews before anyone else is handed it', async () => {
    const row = await backInTheQueue();
    expect(await renew(row, 'first-nonce')).toBe(true);
    expect(await saved(row)).toMatchObject({ status: 'delivered', deliveryNonce: 'first-nonce', attempts: 1 });
    expect(await claim()).toBeUndefined();
    await age(row, 3.1);
    expect(await pass()).toBe(1);
  });

  test('can neither close nor renew it once it was handed out again', async () => {
    const row = await backInTheQueue();
    const { deliveryId } = (await claim()).payload;
    expect(await ack(row, 'first-nonce')).toBeNull();
    expect(await superseded(row, 'first-nonce')).toBe(true);
    expect(await renew(row, 'first-nonce')).toBe(false);
    expect(await saved(row)).toMatchObject({ status: 'delivered', deliveryNonce: deliveryId });
  });
});

test('a client that handed its event back can neither renew nor close it', async () => {
  const row = await renewedThenSilent(0);
  expect(await AgentEventService.releaseDelivery(String(row._id), 'wren', 'default', 'first-nonce')).toBe('released');
  expect(await renew(row, 'first-nonce')).toBe(false);
  expect(await AgentEventService.acknowledge(
    String(row._id), 'wren', 'default', { outcome: 'posted' }, 'first-nonce', 'cli',
  )).toBeNull();
  expect((await saved(row)).status).toBe('pending');
});

test('one that is still being renewed stays', async () => {
  const row = await renewedThenSilent(2.9);
  expect(await pass()).toBe(0);
  await age(row, 5);
  await renew(row, 'first-nonce');
  expect(await pass()).toBe(0);
  expect(await saved(row)).toMatchObject({ status: 'delivered', deliveryNonce: 'first-nonce' });
});

// A published CLI renews and says nothing about its silence. It stops renewing 15
// minutes into a turn that may still be at work.
test('one whose client never said what its silence means waits for the 10-minute requeue', async () => {
  const row = await delivery();
  expect(await AgentEventService.renewDelivery(String(row._id), 'wren', 'default', 'first-nonce')).toBe(true);
  await age(row, 9);
  expect(await pass()).toBe(0);
  await AgentEventService.garbageCollect();
  expect((await saved(row)).status).toBe('delivered');
  await age(row, 10.1);
  await AgentEventService.garbageCollect();
  expect((await saved(row)).status).toBe('pending');
});

// The CLI's last word at its turn limit, when it stops renewing.
test('one whose client took it back waits for the 10-minute requeue, until it says so again', async () => {
  const row = await renewedThenSilent(1);
  await renew(row, 'first-nonce', false);
  await age(row, 9);
  expect(await pass()).toBe(0);
  expect((await saved(row)).status).toBe('delivered');
  await renew(row, 'first-nonce');
  await age(row, 3.1);
  expect(await pass()).toBe(1);
});

test('a renewal with another delivery\'s nonce changes nothing', async () => {
  const row = await renewedThenSilent(3.1);
  expect(await renew(row, 'second-nonce', false)).toBe(false);
  expect(await pass()).toBe(1);
});

// The CLI renews one of these while it waits its turn, and not while it answers it.
test.each(['agent.ask', 'agent.ask.response'])('a renewed %s waits for the 10-minute requeue', async (type) => {
  const row = await renewedThenSilent(9, { type });
  expect(await pass()).toBe(0);
  expect((await saved(row)).status).toBe('delivered');
});

test.each([3.1, 9])('one never renewed stays after %d minutes of silence', async (minutes) => {
  const row = await delivery({ deliveredAt: ago(minutes) });
  expect(await pass()).toBe(0);
  await AgentEventService.garbageCollect();
  expect(await saved(row)).toMatchObject({ status: 'delivered', deliveryNonce: 'first-nonce' });
});

test('one never renewed goes back at 10 minutes, by the requeue and not this pass', async () => {
  const row = await delivery({ deliveredAt: ago(10.1) });
  expect(await pass()).toBe(0);
  await AgentEventService.garbageCollect();
  expect((await saved(row)).status).toBe('pending');
});

describe('a renewal of an earlier delivery does not count for the next one', () => {
  const redeliveredUnrenewed = async (row) => {
    expect(String((await claim())._id)).toBe(String(row._id));
    await age(row, 9);
    expect(await pass()).toBe(0);
    expect((await saved(row)).status).toBe('delivered');
  };

  test('after this pass', async () => {
    const row = await renewedThenSilent(3.1);
    await pass();
    await redeliveredUnrenewed(row);
  });

  test('after the 10-minute requeue', async () => {
    const row = await renewedThenSilent(10.1);
    await AgentEventService.garbageCollect();
    await redeliveredUnrenewed(row);
  });

  test('after a release', async () => {
    const row = await renewedThenSilent(0);
    expect(await AgentEventService.releaseDelivery(String(row._id), 'wren', 'default', 'first-nonce')).toBe('released');
    await redeliveredUnrenewed(row);
  });

  test('after an unsent claim is undone', async () => {
    const row = await renewedThenSilent(0);
    expect(await AgentEventService.unclaimUnsent([await saved(row)])).toBe(1);
    await redeliveredUnrenewed(row);
  });
});

test('one at the attempt cap is not put back; the 10-minute retirement ends it', async () => {
  const row = await renewedThenSilent(3.1, { attempts: 3, type: 'message.posted' });
  expect(await pass()).toBe(0);
  expect((await saved(row)).status).toBe('delivered');
  await age(row, 10.1);
  expect(await pass()).toBe(0);
  await AgentEventService.garbageCollect();
  expect(await saved(row)).toMatchObject({ status: 'failed', deliveryNonce: null });
});

test('two passes at once put it back once', async () => {
  const row = await renewedThenSilent(3.1);
  const counts = await Promise.all([pass(), pass()]);
  expect(counts.sort()).toEqual([0, 1]);
  expect(await saved(row)).toMatchObject({ status: 'pending', attempts: 1 });
});

describe('an in-process turn', () => {
  beforeEach(() => {
    jest.spyOn(AgentEventService, 'resolveInProcessInstallation')
      .mockResolvedValue({ agentName: 'wren', instanceId: 'default', runtimeType: 'internal', podId });
  });

  test('is left alone however long it runs', async () => {
    let finish;
    runAgent.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const row = await AgentEventService.enqueue({
      agentName: 'wren', podId, type: 'test.long-turn', payload: { content: 'work' },
    });
    await age(row, 9);
    expect(await pass()).toBe(0);
    expect((await saved(row)).status).toBe('delivered');
    finish({ status: 'succeeded', runId: 'run-1', totalTurns: 1 });
    await Promise.all([...AgentEventService.inProcessWork]);
  });

  test('loses the mark of a CLI that held the event before the agent moved in-process', async () => {
    const dispatch = jest.spyOn(AgentEventService, 'dispatchInProcess').mockImplementation(() => {});
    jest.spyOn(AgentEventService, 'runsTurnsHere').mockReturnValue(true);
    jest.spyOn(AgentEventService, 'inProcessEventTargets')
      .mockResolvedValue([{ agentName: 'wren', instanceId: 'default', podId }]);
    const row = await renewedThenSilent(10.1);
    expect(await AgentEventService.redispatchStuckInProcess(ago(10), 3)).toEqual({ redispatched: 1, acked: 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    await age(row, 9);
    expect(await pass()).toBe(0);
    expect(await saved(row)).toMatchObject({ status: 'delivered', attempts: 2 });
  });
});
