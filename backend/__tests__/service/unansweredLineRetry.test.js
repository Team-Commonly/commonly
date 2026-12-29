/**
 * #4393. A retired row's "didn't answer" line that throws is posted by a later
 * pass, once. Real Mongo for the queue and users; pg-mem for the messages
 * table the line is written to.
 */
const { newDb } = require('pg-mem');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const pg = newDb();
pg.public.none(`CREATE TABLE messages (
  id SERIAL PRIMARY KEY, pod_id TEXT NOT NULL, user_id TEXT NOT NULL,
  content TEXT NOT NULL, message_type TEXT NOT NULL DEFAULT 'text', payload JSONB,
  thread_root_id INTEGER, reply_to_message_id INTEGER, top_level_answer BOOLEAN,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
pg.public.none('CREATE TABLE system_line_keys (key TEXT PRIMARY KEY, message_id INTEGER NOT NULL)');
const { Pool } = pg.adapters.createPg();
const mockPool = new Pool();
jest.mock('../../config/db-pg', () => ({ pool: mockPool }));
jest.mock('../../config/socket', () => ({ getIO: () => null }));
jest.mock('../../services/nativeRuntimeService', () => ({ runAgent: jest.fn() }));

const User = require('../../models/User');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');

const POD = new mongoose.Types.ObjectId();
const HOUR = 60 * 60 * 1000;
const ago = (ms) => new Date(Date.now() - ms);
let person;
let agent;

const lines = async () => (
  await mockPool.query("SELECT * FROM messages WHERE message_type = 'system' ORDER BY id")
).rows;
const collect = () => AgentEventService.garbageCollect({ requeueDeliveredMinutes: 10, requeueMaxAttempts: 3 });
const saved = (event) => AgentEvent.findById(event._id).lean();
const failInserts = () => {
  const real = mockPool.query.bind(mockPool);
  return jest.spyOn(mockPool, 'query').mockImplementation((sql, ...rest) => (
    /INSERT/.test(sql) ? Promise.reject(new Error('pg down')) : real(sql, ...rest)
  ));
};

const row = async (fields, { age = HOUR } = {}) => {
  const event = await AgentEvent.create({
    agentName: 'otto',
    instanceId: 'default',
    podId: POD,
    type: 'chat.mention',
    payload: { messageId: '41', userId: String(person._id), content: '@otto?' },
    ...fields,
  });
  await AgentEvent.collection.updateOne({ _id: event._id }, { $set: { createdAt: ago(age), updatedAt: ago(age) } });
  return event;
};
// A mention delivered up to the cap and never acked, so the next pass retires it.
const capped = (fields = {}) => row({
  status: 'delivered', attempts: 3, deliveredAt: ago(HOUR), deliveryNonce: 'n', ...fields,
});

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await Promise.all([User.deleteMany({}), AgentEvent.deleteMany({}), AgentInstallation.deleteMany({})]);
  await mockPool.query('DELETE FROM messages');
  await mockPool.query('DELETE FROM system_line_keys');
  person = await User.create({ username: 'asker', email: 'asker@example.test', password: 'test-password' });
  agent = await User.create({
    username: 'otto',
    email: 'otto@agents.commonly.local',
    password: 'test-password',
    isBot: true,
    botMetadata: { agentName: 'otto', instanceId: 'default', displayName: 'Otto' },
  });
});
afterEach(() => jest.restoreAllMocks());

describe('a line that threw as its row was retired', () => {
  const ways = [
    ['delivered up to the cap', () => capped(), 'failed'],
    ['pending past the retention window', () => row({ status: 'pending' }, { age: 8 * 24 * HOUR }), 'expired'],
    ['stranded on an in-process agent', async () => {
      jest.spyOn(AgentEventService, 'inProcessEventTargets')
        .mockResolvedValue([{ agentName: 'otto', instanceId: 'default' }]);
      return row({ status: 'pending' });
    }, 'failed'],
  ];

  test.each(ways)('%s: the next pass posts it, and no pass posts it again', async (_name, retire, status) => {
    const event = await retire();
    const down = failInserts();
    await collect();
    down.mockRestore();
    expect(await saved(event)).toMatchObject({ status, unansweredLineFailedAt: expect.any(Date) });
    expect((await saved(event)).unansweredNoticeAt).toBeNull();
    expect(await lines()).toHaveLength(0);

    await collect();
    await collect();
    expect((await lines()).map((line) => line.reply_to_message_id)).toEqual([41]);
    const told = await saved(event);
    expect(told.unansweredNoticeAt).toBeInstanceOf(Date);
    expect(told.unansweredLineFailedAt).toBeUndefined();
    expect(told.status).toBe(status);
  });
});

test('a line that never failed is marked posted, and is not one to retry', async () => {
  const event = await capped();
  await collect();
  expect(await lines()).toHaveLength(1);
  const told = await saved(event);
  expect(told.unansweredNoticeAt).toBeInstanceOf(Date);
  expect(told.unansweredLineFailedAt).toBeUndefined();
});

test('a line that was saved with its answer lost is not written again', async () => {
  const event = await capped();
  const real = mockPool.query.bind(mockPool);
  const cut = jest.spyOn(mockPool, 'query').mockImplementation(async (sql, ...rest) => {
    const result = await real(sql, ...rest);
    if (/INSERT/.test(sql)) throw new Error('the connection was cut');
    return result;
  });
  await collect();
  cut.mockRestore();
  expect(await lines()).toHaveLength(1);
  expect((await saved(event)).unansweredNoticeAt).toBeNull();

  await collect();
  expect(await lines()).toHaveLength(1);
  const told = await saved(event);
  expect(told.unansweredNoticeAt).toBeInstanceOf(Date);
  expect(told.unansweredLineFailedAt).toBeUndefined();
});

test('a row with no line due is not one to retry', async () => {
  const event = await capped({ payload: { messageId: '41', userId: String(agent._id), content: 'from an agent' } });
  await collect();
  const silent = await saved(event);
  expect(silent.status).toBe('failed');
  expect(silent.unansweredLineFailedAt).toBeUndefined();
  expect(await AgentEventService.retryUnansweredLines()).toBe(0);
});

test('a retry that finds the agent has answered since posts nothing and is done', async () => {
  const event = await capped();
  const down = failInserts();
  await collect();
  down.mockRestore();
  await mockPool.query('INSERT INTO messages (pod_id, user_id, content) VALUES ($1, $2, $3)', [
    String(POD), String(agent._id), 'Here it is.',
  ]);
  await collect();
  expect(await lines()).toHaveLength(0);
  expect((await saved(event)).unansweredLineFailedAt).toBeUndefined();
});

test('a retry that throws again keeps when it first failed, and stops after a day', async () => {
  const event = await capped();
  const down = failInserts();
  await collect();
  const first = (await saved(event)).unansweredLineFailedAt;
  await collect();
  expect((await saved(event)).unansweredLineFailedAt).toEqual(first);
  down.mockRestore();

  await AgentEvent.collection.updateOne({ _id: event._id }, { $set: { unansweredLineFailedAt: ago(25 * HOUR) } });
  await collect();
  expect(await lines()).toHaveLength(0);
});

test('a clean-up while the line is being written leaves the row to be tried again', async () => {
  const event = await row({ status: 'failed', unansweredLineFailedAt: ago(HOUR) }, { age: 8 * 24 * HOUR });
  const real = mockPool.query.bind(mockPool);
  let fail;
  const held = new Promise((resolve) => {
    jest.spyOn(mockPool, 'query').mockImplementation((sql, ...rest) => {
      if (!/INSERT/.test(sql)) return real(sql, ...rest);
      return new Promise((_done, reject) => { fail = reject; resolve(); });
    });
  });
  const retry = AgentEventService.retryUnansweredLines();
  await held;
  // Another server's.
  await collect();
  fail(new Error('pg down'));
  await retry;

  expect(await saved(event)).toMatchObject({ status: 'failed', unansweredLineFailedAt: event.unansweredLineFailedAt });
  jest.restoreAllMocks();
  await collect();
  expect(await lines()).toHaveLength(1);
});

test.each([
  ['before', "didn't answer this", false, {}],
  ['after', "didn't answer this", true, {}],
  ['before', "couldn't start", false, { notStartedAt: ago(HOUR) }],
  ['after', "couldn't start", true, { notStartedAt: ago(HOUR) }],
])(
  'a server that stops just %s it wrote the line again (%s) leaves one line', async (_when, says, written, fields) => {
    const event = await row({ status: 'failed', unansweredLineFailedAt: ago(HOUR), ...fields }, { age: 24 * HOUR });
    const real = mockPool.query.bind(mockPool);
    const stopped = new Promise((resolve) => {
      jest.spyOn(mockPool, 'query').mockImplementation(async (sql, ...rest) => {
        if (!/INSERT/.test(sql)) return real(sql, ...rest);
        if (!written) throw new Error('the server stopped');
        return real(sql, ...rest);
      });
      // Nothing it would save on the row after that arrives.
      jest.spyOn(AgentEvent, 'updateOne').mockImplementation(() => {
        resolve();
        return new Promise(() => {});
      });
    });
    AgentEventService.retryUnansweredLines();
    await stopped;
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    // A pass right after leaves the row to whoever has it.
    await collect();
    expect(await lines()).toHaveLength(written ? 1 : 0);
    await AgentEvent.collection.updateOne({ _id: event._id }, { $set: { unansweredLineTryAt: ago(HOUR) } });
    // Past the hour in which messages an agent couldn't start on share one line (F873).
    await mockPool.query('UPDATE messages SET created_at = $1', [ago(2 * HOUR)]);
    await collect();
    await collect();

    expect(await lines()).toHaveLength(1);
    expect((await lines())[0].content).toContain(says);
    const told = await saved(event);
    expect(told.unansweredNoticeAt).toBeInstanceOf(Date);
    expect(told).not.toHaveProperty('unansweredLineFailedAt');
    expect(told).not.toHaveProperty('unansweredLineTryAt');
  },
);

test('two replicas retrying one row post one line', async () => {
  await capped();
  const down = failInserts();
  await collect();
  down.mockRestore();
  await Promise.all([AgentEventService.retryUnansweredLines(), AgentEventService.retryUnansweredLines()]);
  expect(await lines()).toHaveLength(1);
});

test('rows that keep failing do not hold up the rest', async () => {
  await AgentEvent.insertMany(Array.from({ length: 50 }, (_, i) => ({
    agentName: 'otto', podId: POD, type: 'chat.mention', status: 'failed',
    unansweredLineFailedAt: ago(2 * HOUR), payload: { messageId: String(1000 + i), userId: String(person._id) },
  })));
  const down = failInserts();
  await AgentEventService.retryUnansweredLines();
  down.mockRestore();
  const late = await row({ status: 'failed', unansweredLineFailedAt: ago(HOUR) });
  await AgentEventService.retryUnansweredLines();
  expect((await saved(late)).unansweredNoticeAt).toBeInstanceOf(Date);
});

// One row carrying two people's messages, and the second one's line throws.
describe('a row whose line posted for one person and threw for the next', () => {
  const both = async () => {
    const other = await User.create({ username: 'second', email: 'second@example.test', password: 'test-password' });
    return {
      messageId: '41', userId: String(person._id), content: '@otto?',
      coalesced: [{ messageId: '42', userId: String(other._id), createdAt: ago(HOUR).toISOString() }],
    };
  };
  const failSecond = () => {
    const real = mockPool.query.bind(mockPool);
    let inserts = 0;
    return jest.spyOn(mockPool, 'query').mockImplementation((sql, ...rest) => {
      if (/INSERT/.test(sql)) { inserts += 1; if (inserts === 2) return Promise.reject(new Error('pg down')); }
      return real(sql, ...rest);
    });
  };
  const notices = async () => (await lines()).map((line) => line.reply_to_message_id);

  test.each([
    ['retired at the cap', (payload) => capped({ payload })],
    ['handed back past the cap', (payload) => row({ status: 'pending', attempts: 4, releasedAt: ago(HOUR), payload })],
    ['handed back below the cap', (payload) => row({ status: 'pending', attempts: 2, releasedAt: ago(HOUR), payload })],
  ])('%s: the retry tells only the one left', async (_name, make) => {
    const event = await make(await both());
    const down = failSecond();
    await collect();
    down.mockRestore();
    expect(await notices()).toEqual([41]);

    await AgentEvent.collection.updateOne({ _id: event._id }, { $set: { updatedAt: ago(HOUR) } });
    await collect();
    await collect();
    expect(await notices()).toEqual([41, 42]);
    expect((await saved(event)).unansweredNoticeAt).toBeInstanceOf(Date);
  });
});
