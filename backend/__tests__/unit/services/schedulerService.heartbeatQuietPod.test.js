/**
 * A built-in agent's heartbeat runs on this server's own model. Unless a person
 * set it in Settings, it must not send a pod's messages to a model when no person has
 * written there since the last one that worked.
 */
jest.mock('jsonwebtoken', () => ({ sign: jest.fn(), verify: jest.fn(), decode: jest.fn() }));
const mockAuthors = jest.fn();
jest.mock('../../../services/agentMessageService', () => ({ authorIdsSince: (...args) => mockAuthors(...args) }));

const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const AgentEventService = require('../../../services/agentEventService');
const AgentEvent = require('../../../models/AgentEvent');
const User = require('../../../models/User');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const SchedulerService = require('../../../services/schedulerService').constructor;

const HOUR = 60 * 60 * 1000;
const now = new Date('2026-12-28T12:00:00Z');
const hoursAgo = (hours) => new Date(now.getTime() - hours * HOUR);
const podId = new mongoose.Types.ObjectId();
const otherPod = new mongoose.Types.ObjectId();
let person;
let bot;
let oldAgent;

const install = (runtimeType, extra = {}) => AgentInstallation.collection.insertOne({
  agentName: 'pod-summarizer',
  instanceId: 'default',
  podId,
  status: 'active',
  config: { heartbeat: { enabled: true, everyMinutes: 360 }, runtime: { runtimeType } },
  ...extra,
});
const heartbeat = (hours, status = 'acked', delivery = undefined) => AgentEvent.collection.insertOne({
  agentName: 'pod-summarizer', instanceId: 'default', podId, type: 'heartbeat', status, delivery, createdAt: hoursAgo(hours),
});
const dispatch = (options = {}) => SchedulerService.dispatchAgentHeartbeats({ respectIntervals: true, now, ...options });
const since = () => mockAuthors.mock.calls[0][1];

describe('scheduled heartbeat of a built-in agent', () => {
  let enqueue;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    enqueue = jest.spyOn(AgentEventService, 'enqueue').mockResolvedValue({ _id: 'evt' });
    jest.spyOn(SchedulerService, 'buildHeartbeatActivityHint').mockResolvedValue(null);
    mockAuthors.mockReset().mockResolvedValue([]);
    const rows = await User.collection.insertMany([
      { username: 'person', email: 'person@test.com' },
      { username: 'bot', email: 'bot@agents.commonly.local', isBot: true },
      { username: 'old', email: 'old@test.com', botMetadata: { agentName: 'old' } },
    ]);
    [person, bot, oldAgent] = [0, 1, 2].map((i) => String(rows.insertedIds[i]));
  });
  afterEach(() => jest.restoreAllMocks());

  test('waits when nobody has written since the last one', async () => {
    await install('native');
    await heartbeat(7);
    expect(await dispatch()).toMatchObject({ enqueued: 0, skippedQuiet: 1 });
    expect(String(mockAuthors.mock.calls[0][0])).toBe(String(podId));
    expect(since()).toEqual(hoursAgo(7));
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('waits when only agents have written, an older account with no isBot included', async () => {
    await install('native');
    await heartbeat(7);
    mockAuthors.mockResolvedValue([bot, oldAgent]);
    expect(await dispatch()).toMatchObject({ enqueued: 0, skippedQuiet: 1 });
  });

  test('runs once a person has written, whatever else is in the author list', async () => {
    await install('native');
    await heartbeat(7);
    mockAuthors.mockResolvedValue([bot, 'not-an-id', person]);
    expect((await dispatch()).enqueued).toBe(1);
  });

  test.each(['failed', 'expired'])('a heartbeat that %s does not use up what a person wrote before it', async (status) => {
    await install('native');
    await heartbeat(20);
    await heartbeat(7, status);
    await dispatch();
    expect(since()).toEqual(hoursAgo(20));
  });

  test.each(['native-no-turn', 'spend_cap', 'user_ceiling', 'cloud_agents_not_entitled'])('neither does one stopped before it ran (%s)', async (reason) => {
    await install('native');
    await heartbeat(20);
    await heartbeat(7, 'acked', { outcome: 'no_action', reason });
    await dispatch();
    expect(since()).toEqual(hoursAgo(20));
  });

  test('one that ran and had its post refused does use it up', async () => {
    await install('native');
    await heartbeat(20);
    await heartbeat(7, 'acked', { outcome: 'no_action', reason: 'consecutive_run_cap' });
    await dispatch();
    expect(since()).toEqual(hoursAgo(7));
  });

  test('a built-in agent whose heartbeat a person set runs as they set it', async () => {
    await install('native', {
      config: { heartbeat: { enabled: true, everyMinutes: 360, setByPerson: true }, runtime: { runtimeType: 'native' } },
    });
    await heartbeat(7);
    expect((await dispatch()).enqueued).toBe(1);
    expect(mockAuthors).not.toHaveBeenCalled();
  });

  test('with no heartbeat on record, looks back the week they are kept for', async () => {
    await install('native');
    // Make this minute the one per interval a seat with no history is due.
    jest.spyOn(SchedulerService, 'resolveHeartbeatStaggerOffset')
      .mockImplementation((key, interval) => Math.floor(now.getTime() / 60000) % interval);
    await dispatch();
    expect(since()).toEqual(hoursAgo(7 * 24));
  });

  test('a pod whose messages cannot be read is skipped, and the others still run', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await install('native');
    await heartbeat(7);
    await install('claude-code', { agentName: 'owned', podId: otherPod });
    await AgentEvent.collection.insertOne({
      agentName: 'owned', instanceId: 'default', podId: otherPod, type: 'heartbeat', status: 'acked', createdAt: hoursAgo(7),
    });
    mockAuthors.mockRejectedValue(new Error('store down'));
    expect(await dispatch()).toMatchObject({ enqueued: 1, skippedQuiet: 1 });
    expect(enqueue.mock.calls[0][0].agentName).toBe('owned');
  });

  test.each(['claude-code', undefined])('a seat whose owner turned it on (%s) runs as before', async (runtimeType) => {
    await install(runtimeType);
    await heartbeat(7);
    expect((await dispatch()).enqueued).toBe(1);
    expect(mockAuthors).not.toHaveBeenCalled();
  });

  test('a run started by hand is not held back', async () => {
    await install('native');
    expect((await dispatch({ respectIntervals: false })).enqueued).toBe(1);
    expect(mockAuthors).not.toHaveBeenCalled();
  });
});
