/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * TASK-513 slice 3: the owner's view of their agent's `commonly_*` calls
 * (routes/registry/commonly-calls.ts). The owner sees calls only from pods the
 * record is on for and they are an actual member of; no one else sees any.
 */
const express = require('express');
const request = require('supertest');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  const id = req.get('x-test-user');
  if (!id) return res.status(401).json({ error: 'Unauthorized' });
  req.userId = id;
  req.user = { id, role: req.get('x-test-role') || 'user' };
  return next();
});
jest.mock('../../../models/Pod', () => ({ find: jest.fn() }));
jest.mock('../../../models/User', () => ({ findOne: jest.fn() }));
jest.mock('../../../services/agentIdentityService', () => ({ buildAgentUsername: () => 'agent-nib' }));
jest.mock('../../../routes/registry/helpers', () => ({
  getUserId: (req) => req.userId,
  normalizeInstanceId: (id) => id || 'default',
}));
jest.mock('../../../repositories/recordChainRepository', () => {
  const actual = jest.requireActual('../../../repositories/recordChainRepository');
  return { ...actual, readNewestLinesByKey: jest.fn() };
});

const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const { readNewestLinesByKey, RecordStoreUnavailableError } = require('../../../repositories/recordChainRepository');

const AGENT = '6a920d43b08dee6c42a81c9e';
const OWNER = '6a920d43b08dee6c42a81c9f';
const POD = '64b0000000000000000000a1';
const OFF_POD = '64b0000000000000000000a2';

const app = express();
app.use('/api/registry', require('../../../routes/registry/commonly-calls'));
const URL = '/api/registry/agents/nib/instances/default/commonly-calls';

const line = (over = {}) => JSON.stringify({
  v: 1,
  runId: 'srv-run',
  podId: POD,
  seq: 3,
  ts: '2026-12-08T10:00:00.000Z',
  kind: 'tool.call',
  actor: { type: 'agent', id: AGENT },
  data: {
    toolCallId: 'c1', title: 'commonly_get_messages', name: 'commonly_get_messages', surface: 'commonly', status: 'completed',
  },
  ...over,
});

const saved = process.env.RECORD_V1_PODS;
afterAll(() => {
  if (saved === undefined) delete process.env.RECORD_V1_PODS;
  else process.env.RECORD_V1_PODS = saved;
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RECORD_V1_PODS = POD;
  User.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: AGENT, botMetadata: { ownerUserId: OWNER } }) }) });
  Pod.find.mockReturnValue({ select: () => ({ lean: async () => [
    { _id: POD, name: 'Work', members: [OWNER, AGENT] },
    { _id: OFF_POD, name: 'Not recorded', members: [OWNER, AGENT] },
  ] }) });
  readNewestLinesByKey.mockResolvedValue([
    { podId: POD, taskId: '', seq: 3, line: line() },
    {
      podId: POD,
      taskId: 'TASK-2',
      seq: 1,
      line: line({ ts: '2026-12-08T09:00:00.000Z', data: { toolCallId: 'c0', title: 'commonly_claim_task', status: 'failed' } }),
    },
  ]);
});

test('the owner gets the newest calls from the recorded pods they are a member of, and nothing else', async () => {
  const res = await request(app).get(URL).set('x-test-user', OWNER);
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(readNewestLinesByKey).toHaveBeenCalledWith([POD], `commonly_call/${AGENT}/`, 50);
  expect(Pod.find).toHaveBeenCalledWith({ members: OWNER });
  expect(res.body).toEqual({
    enabled: true,
    calls: [
      {
        podId: POD, podName: 'Work', taskId: null, seq: 3, at: '2026-12-08T10:00:00.000Z', tool: 'commonly_get_messages', status: 'completed',
      },
      {
        podId: POD, podName: 'Work', taskId: 'TASK-2', seq: 1, at: '2026-12-08T09:00:00.000Z', tool: 'commonly_claim_task', status: 'failed',
      },
    ],
  });
});

test('a line that is not a call, or does not parse, is skipped', async () => {
  readNewestLinesByKey.mockResolvedValue([
    { podId: POD, taskId: '', seq: 1, line: '{not json' },
    { podId: POD, taskId: '', seq: 2, line: line({ kind: 'tool.update' }) },
    { podId: POD, taskId: '', seq: 3, line: line() },
  ]);
  const res = await request(app).get(URL).set('x-test-user', OWNER);
  expect(res.body.calls.map((call) => call.seq)).toEqual([3]);
});

test('anyone but the owner is refused before any record is read, an admin included', async () => {
  for (const [user, role] of [['6a920d43b08dee6c42a81caa', 'user'], ['6a920d43b08dee6c42a81cab', 'admin']]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await request(app).get(URL).set('x-test-user', user).set('x-test-role', role);
    expect(res.status).toBe(403);
  }
  // An agent with no owner on record has no one to show its calls to.
  User.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: AGENT, botMetadata: {} }) }) });
  expect((await request(app).get(URL).set('x-test-user', OWNER)).status).toBe(403);
  expect(readNewestLinesByKey).not.toHaveBeenCalled();
  expect((await request(app).get(URL)).status).toBe(401);
});

test('an unknown agent is a 404', async () => {
  User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
  expect((await request(app).get(URL).set('x-test-user', OWNER)).status).toBe(404);
});

test('with the record off, or on for none of the owner\'s pods, the view says so instead of listing nothing', async () => {
  delete process.env.RECORD_V1_PODS;
  expect((await request(app).get(URL).set('x-test-user', OWNER)).body).toEqual({ enabled: false, calls: [] });
  process.env.RECORD_V1_PODS = '64b0000000000000000000ff';
  expect((await request(app).get(URL).set('x-test-user', OWNER)).body).toEqual({ enabled: false, calls: [] });
  expect(readNewestLinesByKey).not.toHaveBeenCalled();
});

test('a pod whose members do not include the owner is not theirs to read', async () => {
  Pod.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: POD, name: 'Work', members: [AGENT] }] }) });
  expect((await request(app).get(URL).set('x-test-user', OWNER)).body).toEqual({ enabled: false, calls: [] });
});

test('a record store outage is a 503, never an empty list', async () => {
  readNewestLinesByKey.mockRejectedValue(new RecordStoreUnavailableError());
  const res = await request(app).get(URL).set('x-test-user', OWNER);
  expect(res.status).toBe(503);
  expect(res.body.calls).toBeUndefined();
});
