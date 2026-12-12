// The process-wide in-flight cap on in-process (hosted/native) agent turns.
//
// Prod runs on one VM and the backend runs hosted turns in its own process, so
// the cap guards the backend's memory limit. At most N turns run at once; the
// next one WAITS for a free slot, FIFO, and then runs. It is never rejected,
// failed or dropped. While it waits, its pod is told so (an agent_typing_start
// carrying status 'waiting'), and that switches to plain typing once it runs.
//
// Five turns on five different pods, so the per-(agent, instance, pod) lanes do
// not serialize them: only the global cap can hold the fifth back.
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

jest.mock('../../../services/agentMemoryService', () => ({
  buildMemoryDigestBundle: jest.fn(() => ({})),
}));
jest.mock('../../../services/agentIdentityService', () => ({
  getAgentTypeConfig: jest.fn(() => ({ runtime: 'native' })),
  getOrCreateAgentUser: jest.fn(async () => ({ username: 'pixel', botMetadata: { displayName: 'Pixel' } })),
}));
jest.mock('../../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));
jest.mock('../../../services/agentTypingService', () => ({
  emitAgentTypingStart: jest.fn(),
  emitAgentTypingStop: jest.fn(),
}));

let mongod;
let AgentEvent;
let AgentEventService;
let AgentInstallation;

const AGENT = 'pixel';
const INSTANCE = 'default';

async function waitUntil(check, what, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!check()) throw new Error(`timed out waiting for ${what}`);
}

// Let pending database round trips land, so "has not started" means it.
const settleIo = () => new Promise((resolve) => setTimeout(resolve, 150));

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  AgentEvent = require('../../../models/AgentEvent');
  ({ AgentInstallation } = require('../../../models/AgentRegistry'));
  AgentEventService = require('../../../services/agentEventService');
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  await AgentEvent.deleteMany({});
  AgentEventService.inProcessLanes?.clear();
  AgentEventService.inProcessLaneHolders?.clear();
  // Nor its in-flight slots: a fresh pool, so a stale turn's release is inert.
  if (AgentEventService.inProcessInflight) AgentEventService.inProcessInflight = { active: 0, waiters: [] };
});

afterEach(() => { jest.restoreAllMocks(); });

describe('in-flight cap on in-process turns', () => {
  const { runAgent } = require('../../../services/nativeRuntimeService');
  const typing = require('../../../services/agentTypingService');

  test('the fifth concurrent turn waits for a slot, says so in its pod, then runs and is acknowledged', async () => {
    const savedCap = AgentEventService.inProcessInflightCap;
    AgentEventService.inProcessInflightCap = 4;
    runAgent.mockReset();
    typing.emitAgentTypingStart.mockClear();
    typing.emitAgentTypingStop.mockClear();
    try {
      // The typing signal reads the pod's install label; a select().lean() chain.
      jest.spyOn(AgentInstallation, 'findOne').mockImplementation(() => ({
        select() { return this; },
        lean: () => Promise.resolve({ displayName: 'Pixel' }),
      }));
      const releases = new Map();
      runAgent.mockImplementation((_install, { eventId }) => new Promise((resolve) => {
        releases.set(eventId, () => resolve({ status: 'succeeded', runId: `run-${eventId}`, totalTurns: 1 }));
      }));
      const recordFailure = jest.spyOn(AgentEventService, 'recordFailure');

      const pods = Array.from({ length: 5 }, () => new mongoose.Types.ObjectId());
      const events = [];
      for (const podId of pods) {
        // eslint-disable-next-line no-await-in-loop
        const created = await AgentEvent.create({
          agentName: AGENT,
          instanceId: INSTANCE,
          podId,
          type: 'chat.mention',
          payload: { content: 'hi' },
          status: 'delivered',
          deliveredAt: new Date(),
          attempts: 1,
          deliveryNonce: `nonce-${String(podId)}`,
        });
        events.push(created.toObject());
      }
      const install = { agentName: AGENT, instanceId: INSTANCE, config: { runtime: { runtimeType: 'native' } } };
      events.forEach((event) => {
        AgentEventService.dispatchInProcess(event, { ...install, podId: event.podId }, AGENT, INSTANCE, 'chat.mention');
      });

      // Exactly four start.
      await waitUntil(() => runAgent.mock.calls.length >= 4, 'four turns to start');
      await settleIo();
      expect(runAgent).toHaveBeenCalledTimes(4);
      const started = runAgent.mock.calls.map(([, ctx]) => ctx.eventId);
      const fifth = events.find((event) => !started.includes(String(event._id)));
      expect(fifth).toBeDefined();

      // The fifth has not started, is not failed, and is still its own delivery.
      const waitingRow = await AgentEvent.findById(fifth._id).lean();
      expect(waitingRow.status).toBe('delivered');
      expect(waitingRow.deliveryNonce).toBe(fifth.deliveryNonce);
      expect(recordFailure).not.toHaveBeenCalled();

      // Its pod says it is waiting for a slot, and no other pod does.
      await waitUntil(
        () => typing.emitAgentTypingStart.mock.calls.some(([who]) => who.status === 'waiting'),
        'the waiting signal',
      );
      const waitingSignals = typing.emitAgentTypingStart.mock.calls
        .filter(([who]) => who.status === 'waiting')
        .map(([who]) => who);
      expect(waitingSignals.length).toBeGreaterThan(0);
      waitingSignals.forEach((who) => {
        expect(String(who.podId)).toBe(String(fifth.podId));
        expect(who).toEqual(expect.objectContaining({ agentName: AGENT, instanceId: INSTANCE, displayName: 'Pixel' }));
      });
      const waitingCalls = typing.emitAgentTypingStart.mock.calls.length;

      // One of the four finishes: the fifth takes its slot, runs, and is acked.
      releases.get(started[0])();
      await waitUntil(() => runAgent.mock.calls.length === 5, 'the fifth turn to start');
      expect(runAgent.mock.calls[4][1].eventId).toBe(String(fifth._id));

      // The waiting line is replaced with plain typing for the same pod.
      const afterGrant = typing.emitAgentTypingStart.mock.calls.slice(waitingCalls).map(([who]) => who);
      expect(afterGrant.some((who) => String(who.podId) === String(fifth.podId) && who.status === undefined))
        .toBe(true);
      expect(afterGrant.some((who) => who.status === 'waiting')).toBe(false);

      releases.get(String(fifth._id))();
      let settled;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop
        settled = await AgentEvent.findById(fifth._id).lean();
        if (settled.status !== 'delivered') break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(settled.status).toBe('acked');
      expect(recordFailure).not.toHaveBeenCalled();

      // Free the rest so nothing leaks into the next test.
      started.slice(1).forEach((id) => releases.get(id)());
    } finally {
      AgentEventService.inProcessInflightCap = savedCap;
    }
  });
});

describe('a drain and the in-flight queue', () => {
  const { runAgent } = require('../../../services/nativeRuntimeService');
  const typing = require('../../../services/agentTypingService');

  afterEach(() => {
    AgentEventService.inProcessDraining = false;
    AgentEventService.inProcessDrain = undefined;
  });

  test('gives a turn still queued for a slot back unrun, with its attempt returned', async () => {
    const savedCap = AgentEventService.inProcessInflightCap;
    AgentEventService.inProcessInflightCap = 1;
    runAgent.mockReset();
    typing.emitAgentTypingStop.mockClear();
    let releaseFirst;
    try {
      jest.spyOn(AgentInstallation, 'findOne').mockImplementation(() => ({
        select() { return this; },
        lean: () => Promise.resolve({ displayName: 'Pixel' }),
      }));
      runAgent.mockImplementation(() => new Promise((resolve) => {
        releaseFirst = () => resolve({ status: 'succeeded', runId: 'r', totalTurns: 1 });
      }));
      const make = (podId) => AgentEvent.create({
        agentName: AGENT, instanceId: INSTANCE, podId, type: 'chat.mention', payload: { content: 'hi' },
        status: 'delivered', deliveredAt: new Date(), attempts: 1, deliveryNonce: `n-${String(podId)}`,
      }).then((doc) => doc.toObject());
      const first = await make(new mongoose.Types.ObjectId());
      const second = await make(new mongoose.Types.ObjectId());
      const install = { agentName: AGENT, instanceId: INSTANCE, config: { runtime: { runtimeType: 'native' } } };
      AgentEventService.dispatchInProcess(first, { ...install, podId: first.podId }, AGENT, INSTANCE, 'chat.mention');
      await waitUntil(() => runAgent.mock.calls.length === 1, 'the first turn to start');
      AgentEventService.dispatchInProcess(second, { ...install, podId: second.podId }, AGENT, INSTANCE, 'chat.mention');
      await settleIo();

      await AgentEventService.drainInProcess(300);

      const given = await AgentEvent.findById(second._id).lean();
      expect(given.status).toBe('pending');
      expect(given.attempts).toBe(0);
      expect(runAgent).toHaveBeenCalledTimes(1);
      // Its pod's waiting line is cleared.
      await waitUntil(
        () => typing.emitAgentTypingStop.mock.calls.some(([who]) => String(who.podId) === String(second.podId)),
        'the waiting line to clear',
      );
    } finally {
      releaseFirst?.();
      AgentEventService.inProcessInflightCap = savedCap;
    }
  });
});

describe('a turn that never ends', () => {
  const { runAgent } = require('../../../services/nativeRuntimeService');

  test('gives its slot back after the hold bound, so the next turn still runs', async () => {
    const saved = [AgentEventService.inProcessInflightCap, AgentEventService.inProcessInflightHoldMs];
    AgentEventService.inProcessInflightCap = 1;
    AgentEventService.inProcessInflightHoldMs = 300;
    runAgent.mockReset();
    try {
      jest.spyOn(AgentInstallation, 'findOne').mockImplementation(() => ({
        select() { return this; },
        lean: () => Promise.resolve({ displayName: 'Pixel' }),
      }));
      // The first turn hangs for good; the second would settle at once.
      runAgent.mockImplementationOnce(() => new Promise(() => {}));
      runAgent.mockImplementation(async () => ({ status: 'succeeded', runId: 'r2', totalTurns: 1 }));
      const make = (podId) => AgentEvent.create({
        agentName: AGENT, instanceId: INSTANCE, podId, type: 'chat.mention', payload: { content: 'hi' },
        status: 'delivered', deliveredAt: new Date(), attempts: 1, deliveryNonce: `h-${String(podId)}`,
      }).then((doc) => doc.toObject());
      const hung = await make(new mongoose.Types.ObjectId());
      const next = await make(new mongoose.Types.ObjectId());
      const install = { agentName: AGENT, instanceId: INSTANCE, config: { runtime: { runtimeType: 'native' } } };
      AgentEventService.dispatchInProcess(hung, { ...install, podId: hung.podId }, AGENT, INSTANCE, 'chat.mention');
      await waitUntil(() => runAgent.mock.calls.length === 1, 'the hung turn to start');
      AgentEventService.dispatchInProcess(next, { ...install, podId: next.podId }, AGENT, INSTANCE, 'chat.mention');
      await settleIo();
      expect(runAgent).toHaveBeenCalledTimes(1);
      await waitUntil(() => runAgent.mock.calls.length === 2, 'the next turn to run after the hold bound');
      expect(runAgent.mock.calls[1][1].eventId).toBe(String(next._id));
    } finally {
      [AgentEventService.inProcessInflightCap, AgentEventService.inProcessInflightHoldMs] = saved;
    }
  });
});

describe('NATIVE_TURN_INFLIGHT_CAP parse', () => {
  test('defaults to 4, takes a positive integer, and falls back to 4 on garbage', () => {
    const parse = AgentEventService.parseInflightCap;
    expect(parse(undefined)).toBe(4);
    expect(parse('')).toBe(4);
    expect(parse('6')).toBe(6);
    expect(parse('1')).toBe(1);
    expect(parse('0')).toBe(4);
    expect(parse('-3')).toBe(4);
    expect(parse('abc')).toBe(4);
    expect(parse('2.5')).toBe(4);
    expect(parse('Infinity')).toBe(4);
  });
});
