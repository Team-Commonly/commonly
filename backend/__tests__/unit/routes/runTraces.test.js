jest.mock('../../../config/db-pg', () => {
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  if (!req.get('x-user')) return res.sendStatus(401);
  req.user = { id: req.get('x-user') };
  if (req.get('x-bot')) req.botCaller = { username: 'a-bot' };
  return next();
});
const AgentRun = require('../../../models/AgentRun');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const ToolCall = require('../../../models/ToolCall');
const { pool } = require('../../../config/db-pg');
const { applyTable } = require('../../utils/schemaTable');
const { boundRunValue, RUN_TRACE_BYTES } = require('../../../services/agentRunLimits');
const { BSON } = require('mongodb');
const MEMBER = new mongoose.Types.ObjectId();
const POD = new mongoose.Types.ObjectId();
const OTHER = new mongoose.Types.ObjectId();
let mongo;
let app;
let run;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  // The trail table comes from the shipped migration (0001), not the model.
  await applyTable(pool, 'tool_calls');
  app = express();
  app.use('/api/pods', require('../../../routes/runTraces'));
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
beforeEach(async () => {
  await AgentRun.deleteMany({});
  await Pod.deleteMany({});
  await User.deleteMany({});
  await Pod.create({ _id: POD, name: 'Trace pod', type: 'team', members: [MEMBER], createdBy: MEMBER });
  run = await AgentRun.create({
    podId: POD, agentName: 'trace-seat', instanceId: 'default', trigger: 'mention', status: 'succeeded',
    startedAt: new Date('2020-01-01'),
    turns: [{ turnIndex: 0, model: 'model', elapsedMs: 1, llmResponseText: 'private prompt',
      toolCalls: [{ name: 'vendor.read', args: { secret: 'PRIVATE_ARGS' }, result: 'PRIVATE_RESULT', callId: 'trace-call', outcome: 'ok' }] }],
  });
  await ToolCall.create({ callId: `unused-${run.id}`, grantId: 'grant', podId: String(POD), agentUserId: 'seat', tool: 'vendor.read', argsDigest: 'a'.repeat(64), outcome: 'ok' });
  await pool.query('DELETE FROM tool_calls WHERE call_id IN ($1, $2)', ['trace-call', 'foreign-call']);
  await ToolCall.create({ callId: 'trace-call', grantId: 'grant', podId: String(POD), credentialOwnerId: 'owner', agentUserId: 'seat', tool: 'vendor.read', argsDigest: 'a'.repeat(64), outcome: 'ok' });
  await ToolCall.create({ callId: 'foreign-call', grantId: 'foreign-grant', podId: String(OTHER), credentialOwnerId: 'foreign-owner', agentUserId: 'seat', tool: 'vendor.read', argsDigest: 'a'.repeat(64), outcome: 'failed' });
});
const get = (pod = POD, id = run.id, user = MEMBER) => request(app).get(`/api/pods/${pod}/runs/${id}`).set('x-user', String(user));

test('requires authentication and current pod access, not knowledge of a run ID', async () => {
  expect((await request(app).get(`/api/pods/${POD}/runs/${run.id}`)).status).toBe(401);
  expect((await get(POD, run.id, OTHER)).status).toBe(404);
  expect((await get(OTHER)).status).toBe(404);
  expect((await get(POD, 'bad-id')).status).toBe(404);
});
test('returns durable turn + PG attribution after card retention without content', async () => {
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body.run.turns[0].toolCalls[0].trail).toMatchObject({ callId: 'trace-call', grantId: 'grant', credentialOwnerId: 'owner', outcome: 'ok' });
  expect(JSON.stringify(res.body)).not.toMatch(/PRIVATE_|private prompt|argsDigest/);
  expect(res.body.retention).toEqual({ cardDefaultDays: 30, traceExpiresAt: null });
});
test('an agent member reads the trail without the grant or the credential owner', async () => {
  const res = await get().set('x-bot', '1');
  expect(res.status).toBe(200);
  const trail = res.body.run.turns[0].toolCalls[0].trail;
  expect(trail).toMatchObject({ callId: 'trace-call', outcome: 'ok' });
  expect(trail).not.toHaveProperty('grantId');
  expect(trail).not.toHaveProperty('credentialOwnerId');
});
describe('on a pod anyone can join (F265)', () => {
  const OWNER_MEMBER = new mongoose.Types.ObjectId();
  beforeEach(async () => {
    await Pod.updateOne({ _id: POD }, {
      publicRead: true, communityListed: true, joinPolicy: 'open', createdBy: new mongoose.Types.ObjectId(), $addToSet: { members: OWNER_MEMBER },
    });
    await pool.query('UPDATE tool_calls SET credential_owner_id = $1 WHERE call_id = $2', [String(OWNER_MEMBER), 'trace-call']);
  });
  test('a member other than the credential owner gets the trail without the owner id', async () => {
    const res = await get();
    const { trail } = res.body.run.turns[0].toolCalls[0];
    expect(trail).toMatchObject({ callId: 'trace-call', grantId: 'grant', outcome: 'ok' });
    expect(trail).not.toHaveProperty('credentialOwnerId');
    expect(JSON.stringify(res.body)).not.toContain(String(OWNER_MEMBER));
  });
  test('the pod\'s creator sees it too', async () => {
    const creator = new mongoose.Types.ObjectId();
    await Pod.updateOne({ _id: POD }, { createdBy: creator, $addToSet: { members: creator } });
    const res = await get(POD, run.id, creator);
    expect(res.body.run.turns[0].toolCalls[0].trail.credentialOwnerId).toBe(String(OWNER_MEMBER));
  });
  test('the credential owner still sees their own id', async () => {
    const res = await get(POD, run.id, OWNER_MEMBER);
    expect(res.body.run.turns[0].toolCalls[0].trail.credentialOwnerId).toBe(String(OWNER_MEMBER));
  });
});
test('a turn keeps the model that answered beside the one requested, through save and read (TASK-028)', async () => {
  run.turns = [
    { turnIndex: 0, model: 'openrouter/nvidia/nemotron-3-super-120b-a12b:free', servedModel: 'deepseek-v4-flash', fallbacks: 1, elapsedMs: 1 },
    { turnIndex: 1, model: 'deepseek-v4-flash', servedModel: 'deepseek-v4-flash', elapsedMs: 1 },
    { turnIndex: 2, model: 'model', elapsedMs: 1 },
  ];
  await run.save();
  const res = await get();
  expect(res.body.run.turns.map(({ model, servedModel, fallbacks }) => ({ model, servedModel, fallbacks }))).toEqual([
    { model: 'openrouter/nvidia/nemotron-3-super-120b-a12b:free', servedModel: 'deepseek-v4-flash', fallbacks: 1 },
    { model: 'deepseek-v4-flash', servedModel: 'deepseek-v4-flash' },
    { model: 'model' },
  ]);
});
test.each(['global admin', 'agent-dm observer'])(
  'returns trace metadata without authorization identities to a non-member %s', async (viewerType) => {
    if (viewerType === 'global admin') {
      await User.create({ _id: OTHER, username: 'trace-admin', email: 'trace-admin@example.test',
        role: 'admin', authProviders: [{ provider: 'github', providerId: 'trace-admin' }] });
    } else {
      const PEER = new mongoose.Types.ObjectId();
      const user = (_id, username, isBot) => ({ _id, username, email: `${username}@example.test`, isBot,
        authProviders: [{ provider: 'github', providerId: username }] });
      await User.create([user(MEMBER, 'trace-agent', true), user(PEER, 'trace-peer', true), user(OTHER, 'trace-viewer', false)]);
      await Pod.updateOne({ _id: POD }, { $set: { type: 'agent-dm', members: [MEMBER, PEER] } });
      await Pod.create({ name: 'Shared team', type: 'team', members: [MEMBER, PEER, OTHER], createdBy: OTHER });
    }
    const res = await get(POD, run.id, OTHER);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const call = res.body.run.turns[0].toolCalls[0];
    expect(call.outcome).toBe('ok');
    expect(call.trail).toEqual({ callId: 'trace-call', tool: 'vendor.read', outcome: 'ok',
      at: expect.any(String), durationMs: null });
    expect(JSON.stringify(res.body)).not.toMatch(/grantId|credentialOwnerId|PRIVATE_|private prompt|argsDigest/);
  },
);
test('cross-pod references never join a foreign trail', async () => {
  run.turns[0].toolCalls[0].callId = 'foreign-call';
  await run.save();
  const res = await get();
  expect(res.status).toBe(200);
  expect(res.body.run.turns[0].toolCalls[0]).toMatchObject({ outcome: 'unavailable', trail: null });
  expect(JSON.stringify(res.body)).not.toMatch(/foreign-owner|foreign-grant/);
});
test('PG failure is explicit instead of an empty audit', async () => {
  jest.spyOn(ToolCall, 'listRunReferences').mockRejectedValueOnce(new Error('db offline'));
  expect((await get()).status).toBe(503);
});
test('save caps UTF-8 args/results, response text and aggregate BSON size', async () => {
  const huge = '界'.repeat(10000);
  run.turns = Array.from({ length: 140 }, (_, turnIndex) => ({
    turnIndex, model: 'm', elapsedMs: 1, llmResponseText: huge,
    toolCalls: Array.from({ length: turnIndex === 0 ? 70 : 0 }, () => ({ name: 'read', elapsedMs: 1, args: huge, result: huge })),
  }));
  await run.save();
  const stored = await AgentRun.findById(run.id).lean();
  expect(stored.traceTruncated).toBe(true);
  expect(stored.turns[0].toolCalls[0].args).toEqual({ truncated: true, originalBytes: Buffer.byteLength(JSON.stringify(huge)) });
  expect(stored.omittedTurns).toBeGreaterThan(0);
  expect(stored.omittedToolCalls).toBeGreaterThan(0);
  expect(Buffer.byteLength(JSON.stringify(stored.turns))).toBeLessThan(RUN_TRACE_BYTES);
  expect(BSON.calculateObjectSize(JSON.parse(JSON.stringify(stored)))).toBeLessThan(8 * 1024 * 1024);
  expect(boundRunValue({ small: 'kept' })).toEqual({ small: 'kept' });
  expect(boundRunValue([...[...Array(300)].map(() => 0)])).toMatchObject({ truncated: true });
  await run.save();
  expect(run.omittedTurns).toBe(stored.omittedTurns);
});


test('aggregate budget caps many individually valid values before Mongo insert', async () => {
  run.turns = Array.from({ length: 80 }, (_, turnIndex) => ({
    turnIndex, model: 'm', elapsedMs: 1,
    toolCalls: Array.from({ length: 10 }, () => ({ name: 'read', elapsedMs: 1,
      args: 'x'.repeat(4000), result: 'y'.repeat(4000) })),
  }));
  await run.save();
  const stored = await AgentRun.findById(run.id).lean();
  expect(stored.omittedToolCalls).toBeGreaterThan(0);
  expect(BSON.calculateObjectSize(JSON.parse(JSON.stringify(stored.turns)))).toBeLessThan(RUN_TRACE_BYTES);
});


test('limits repeated trace reads before authentication and database work', async () => {
  let status;
  for (let attempt = 0; attempt < 125 && status !== 429; attempt += 1) {
    status = (await request(app).get(`/api/pods/${POD}/runs/bad-id`)).status;
  }
  expect(status).toBe(429);
});
