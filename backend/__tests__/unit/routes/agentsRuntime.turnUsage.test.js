// One turn's cost, as the CLI sends it. Counts and four checked words, never
// text, and a count the harness didn't give stays null all the way to the row.
const express = require('express');
const request = require('supertest');
const { newDb } = require('pg-mem');
const fs = require('fs');
const path = require('path');

let mockAgentUser;
const mockExists = jest.fn();
const mockDb = { pool: null };
const mockOwners = jest.fn();
let mockOwner;
jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  if (mockAgentUser) req.agentUser = mockAgentUser;
  next();
});
jest.mock('../../../models/Pod', () => ({ exists: (...args) => mockExists(...args) }));
jest.mock('../../../services/agentOwnerService', () => ({
  ...jest.requireActual('../../../services/agentOwnerService'),
  resolveAgentOwnersOrThrow: (...args) => mockOwners(...args),
}));
jest.mock('../../../config/db-pg', () => ({ get pool() { return mockDb.pool; } }));

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../../routes/agentsRuntime'));

const MIGRATION = fs.readFileSync(path.join(__dirname, '../../../config/migrations/0049_agent_turn_usage.sql'), 'utf8');
const POD = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const TURN = {
  podId: POD, adapter: 'claude', model: 'claude-opus-5-5', wake: 'chat.mention', events: 1, resumed: true,
  input: 4, cacheRead: 9321, cacheWrite: 4249, output: 141, requests: 2, toolCalls: 1, subagents: false, compacted: true, outcome: 'posted',
};
const User = require('../../../models/User');
const { deleteExpiredTurnUsage } = require('../../../repositories/agentTurnUsageRepository');

// From outside the opt-in region, where the web app's own default is on.
const post = (body) => request(app).post('/api/agents/runtime/turn-usage').set('CF-IPCountry', 'US').send(body);
const rows = async () => (await mockDb.pool.query('SELECT * FROM agent_turn_usage ORDER BY id')).rows;

describe('POST /api/agents/runtime/turn-usage', () => {
  beforeEach(async () => {
    mockAgentUser = { _id: 'seat-1' };
    mockExists.mockReset().mockResolvedValue({ _id: POD });
    mockOwners.mockReset().mockResolvedValue({ ownerUserId: 'owner', installedBy: 'installer' });
    mockOwner = { preferences: { usageEvents: true, agentTurnUsage: true } };
    jest.spyOn(User, 'findById').mockImplementation(() => ({ select: () => ({ lean: async () => mockOwner }) }));
    mockDb.pool = new (newDb().adapters.createPg().Pool)();
    await mockDb.pool.query(MIGRATION);
  });

  test('stores the turn for the calling agent', async () => {
    const response = await post(TURN);
    expect(response.status).toBe(200);
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      agent_user_id: 'seat-1', pod_id: POD, adapter: 'claude', model: 'claude-opus-5-5', wake: 'chat.mention',
      events: 1, resumed: true, requests: 2, tool_calls: 1, subagents: false, compacted: true, outcome: 'posted',
    });
    expect(['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens'].map((key) => Number(row[key])))
      .toEqual([4, 9321, 4249, 141]);
    expect(mockExists).toHaveBeenCalledWith({ _id: { $eq: POD }, members: 'seat-1' });
  });

  test('an unknown count is stored as null and a real zero as zero', async () => {
    const response = await post({
      ...TURN, model: null, input: null, cacheWrite: 0, requests: null, toolCalls: null, subagents: null, compacted: null,
      outcome: 'unknown',
    });
    expect(response.status).toBe(200);
    const [row] = await rows();
    expect(row).toMatchObject({ model: null, input_tokens: null, requests: null, tool_calls: null, subagents: null, compacted: null });
    expect(Number(row.cache_write_tokens)).toBe(0);
    expect(row.cache_write_tokens).not.toBeNull();
  });

  const { outcome: _outcome, ...withoutOutcome } = TURN;
  test.each([
    ['an extra field', { ...TURN, text: 'what the turn said' }],
    ['a missing field', withoutOutcome],
    ['a sentence as the model', { ...TURN, model: 'the reply was long' }],
    ['a sentence as the wake', { ...TURN, wake: 'Someone asked me' }],
    ['an unknown outcome', { ...TURN, outcome: 'great' }],
    ['a negative count', { ...TURN, output: -1 }],
    ['a fraction', { ...TURN, input: 1.5 }],
    ['a count as text', { ...TURN, input: '4' }],
    ['a pod id that is an object', { ...TURN, podId: { $ne: null } }],
    ['no events', { ...TURN, events: 0 }],
  ])('refuses %s and stores nothing', async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(await rows()).toEqual([]);
    expect(mockExists).not.toHaveBeenCalled();
  });

  test('refuses a pod the agent is not in, with no 404 the CLI would read as an older server', async () => {
    mockExists.mockResolvedValue(null);
    expect((await post(TURN)).status).toBe(403);
    expect(await rows()).toEqual([]);
  });

  test('needs an agent identity, and answers 503 with no Postgres', async () => {
    mockAgentUser = null;
    expect((await post(TURN)).status).toBe(401);
    mockAgentUser = { _id: 'seat-1' };
    mockDb.pool = null;
    expect((await post(TURN)).status).toBe(503);
  });

  const OFF = { recorded: false, code: 'turn_usage_off' };
  test.each([
    ['yes to both', { usageEvents: true, agentTurnUsage: true }, true],
    ['switch on from before agents were asked about', { usageEvents: true }, false],
    ['agents declined', { usageEvents: true, agentTurnUsage: false }, false],
    ['switch off', { usageEvents: false, agentTurnUsage: true }, false],
    ['never chosen', {}, false],
    ['no preferences at all', undefined, false],
  ])('stores a turn only when its owner said yes to their agents: %s', async (_name, preferences, stored) => {
    mockOwner = { preferences };
    const response = await post(TURN);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(stored ? { recorded: true } : OFF);
    expect((await rows()).map((row) => row.owner_user_id)).toEqual(stored ? ['owner'] : []);
    expect(User.findById).toHaveBeenCalledWith('owner');
  });

  const ask = (query = `?podId=${POD}`) => request(app).get(`/api/agents/runtime/turn-usage${query}`);
  test.each([
    ['yes to both', { usageEvents: true, agentTurnUsage: true }, true],
    ['switch on only', { usageEvents: true }, false],
    ['switch off', { usageEvents: false, agentTurnUsage: true }, false],
    ['never chosen', {}, false],
  ])('answers whether it may record, storing nothing: %s', async (_name, preferences, recording) => {
    mockOwner = { preferences };
    const response = await ask();
    expect([response.status, response.body]).toEqual([200, { recording }]);
    expect(mockExists).toHaveBeenCalledWith({ _id: { $eq: POD }, members: 'seat-1' });
    expect(await rows()).toEqual([]);
  });

  test('the question is refused for no pod, a pod the agent is not in and no identity, and a failed read is no answer', async () => {
    expect((await ask('')).status).toBe(400);
    expect((await ask('?podId[$ne]=x')).status).toBe(400);
    mockExists.mockResolvedValueOnce(null);
    expect((await ask()).status).toBe(403);
    mockOwners.mockRejectedValueOnce(new Error('mongo down'));
    const failed = await ask();
    expect(failed.status).toBe(503);
    expect(failed.body).not.toHaveProperty('recording');
    mockAgentUser = null;
    expect((await ask()).status).toBe(401);
  });

  test('with no owner on record, the person who installed it here decides', async () => {
    mockOwners.mockResolvedValue({ ownerUserId: null, installedBy: 'installer' });
    expect((await post(TURN)).body).toEqual({ recorded: true });
    expect(User.findById).toHaveBeenCalledWith('installer');
  });

  test('stores nothing for an agent with no known owner, or whose owner is gone', async () => {
    mockOwners.mockResolvedValueOnce({ ownerUserId: null, installedBy: null });
    expect((await post(TURN)).body).toEqual(OFF);
    mockOwner = null;
    expect((await post(TURN)).body).toEqual(OFF);
    expect(await rows()).toEqual([]);
  });

  test('a failed owner read stores nothing and is not an "off"', async () => {
    mockOwners.mockRejectedValue(new Error('mongo down'));
    expect((await post(TURN)).status).toBe(503);
    expect(await rows()).toEqual([]);
  });

  test('the daily cleanup drops rows past the retention, whichever agent they belong to', async () => {
    const old = `INSERT INTO agent_turn_usage (owner_user_id, agent_user_id, pod_id, adapter, wake, events, resumed, outcome, at)
      VALUES ('owner', $1, $2, 'claude', 'heartbeat', 1, true, 'nothing', $3)`;
    const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    await mockDb.pool.query(old, ['seat-1', POD, daysAgo(181)]);
    await mockDb.pool.query(old, ['seat-1', POD, daysAgo(179)]);
    await mockDb.pool.query(old, ['stopped-seat', POD, daysAgo(181)]);
    expect(await deleteExpiredTurnUsage()).toBe(2);
    expect((await rows()).map((row) => row.agent_user_id)).toEqual(['seat-1']);
    mockDb.pool = null;
    expect(await deleteExpiredTurnUsage()).toBe(0);
  });
});
