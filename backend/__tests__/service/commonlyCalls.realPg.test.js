/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * TASK-513 slice 3, end to end on real MongoDB and PostgreSQL: an agent's
 * `commonly_*` call, named in the X-Commonly-Tool header, goes on the record
 * as one tool.call line, the chain still verifies, and the agent's owner
 * reads it back from the registry view.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'commonly-calls-test-secret';

jest.mock('../../services/taskEventService', () => {
  const actual = jest.requireActual('../../services/taskEventService');
  return { ...actual, notifyPodAgents: jest.fn().mockResolvedValue(undefined) };
});
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { hash } = require('../../utils/secret');
const { pool } = require('../../config/db-pg');
const repository = require('../../repositories/recordChainRepository');
const { flushRecordWrites, emitRecord, agentActor } = require('../../services/recordService');
const { commonlyCallRecord, commonlyCallLine } = require('../../middleware/commonlyCallRecord');
const { verifyRecord, readRecord } = require('../../vendor/seats/src/record/format');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, generateTestToken,
} = require('../utils/testUtils');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const AGENT_TOKEN = 'cm_agent_commonly_calls_route';

real('commonly_* calls on the record, real PostgreSQL and MongoDB', () => {
  let app;
  let owner;
  let member;
  let agent;
  let pod;

  beforeAll(async () => {
    await setupMongoDb();
    await setupPgDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use(commonlyCallRecord);
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
    app.use('/api/registry', require('../../routes/registry/commonly-calls'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    const stamp = Date.now();
    const person = (name, over = {}) => User.create({
      username: `${name}-${stamp}`, email: `${name}-${stamp}@test.com`, password: 'Password123!', verified: true, ...over,
    });
    owner = await person('calls-owner');
    member = await person('calls-member');
    agent = await person('calls-agent', {
      username: 'calls-agent',
      email: `calls-agent-${stamp}@agents.commonly.local`,
      isBot: true,
      botType: 'agent',
      botMetadata: { agentName: 'calls-agent', instanceId: 'default', ownerUserId: String(owner._id) },
      agentRuntimeTokens: [{ tokenHash: hash(AGENT_TOKEN), label: 'calls', createdAt: new Date() }],
    });
    pod = await Pod.create({
      name: 'Calls pod', type: 'team', createdBy: owner._id, members: [owner._id, member._id, agent._id],
    });
    await AgentInstallation.create({
      agentName: 'calls-agent', instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: owner._id,
    });
    await Task.create({ podId: pod._id, taskNum: 1, taskId: 'TASK-1', title: 'a task', status: 'pending' });
    process.env.RECORD_V1_PODS = String(pod._id);
  });

  afterEach(async () => {
    await flushRecordWrites();
    const pods = [String(pod._id)];
    await pool.query('DELETE FROM record_openings WHERE chain_id IN (SELECT id FROM record_chains WHERE pod_id = ANY($1))', [pods]);
    await pool.query('DELETE FROM record_lines WHERE chain_id IN (SELECT id FROM record_chains WHERE pod_id = ANY($1))', [pods]);
    await pool.query('DELETE FROM record_chains WHERE pod_id = ANY($1)', [pods]);
    delete process.env.RECORD_V1_PODS;
  });

  afterAll(async () => {
    await clearMongoDb();
    await closeMongoDb();
    await closePgDb();
  });

  const asAgent = (req, tool) => {
    const sent = req.set('Authorization', `Bearer ${AGENT_TOKEN}`);
    return tool ? sent.set('X-Commonly-Tool', tool) : sent;
  };
  const chainText = async (ref) => {
    const chain = await repository.readChain(ref);
    return chain ? `${chain.lines.join('\n')}\n` : '';
  };

  it('records each named call once, on the pod or task chain, and the owner reads them back', async () => {
    expect((await asAgent(request(app).get(`/api/v1/tasks/${pod._id}`), 'commonly_get_tasks')).status).toBe(200);
    expect((await asAgent(request(app).post(`/api/v1/tasks/${pod._id}/TASK-1/claim`), 'commonly_claim_task')
      .send({ continueAnyway: true })).status).toBe(200);
    // Not recorded: no header, a tool the route doesn't list, and a person's own request.
    expect((await asAgent(request(app).get(`/api/v1/tasks/${pod._id}`))).status).toBe(200);
    expect((await asAgent(request(app).get(`/api/v1/tasks/${pod._id}`), 'commonly_claim_task')).status).toBe(200);
    expect((await request(app).get(`/api/v1/tasks/${pod._id}`)
      .set('Authorization', `Bearer ${generateTestToken(member._id)}`)
      .set('X-Commonly-Tool', 'commonly_get_tasks')).status).toBe(200);
    await flushRecordWrites();

    const podText = await chainText({ podId: String(pod._id) });
    expect(verifyRecord(podText)).toMatchObject({ ok: true, entries: 1 });
    const [podCall] = readRecord(podText);
    expect(podCall).toMatchObject({
      kind: 'tool.call',
      actor: { type: 'agent', id: String(agent._id) },
      data: { title: 'commonly_get_tasks', name: 'commonly_get_tasks', surface: 'commonly', status: 'completed' },
    });
    expect(podCall.data.argsDigest).toBeUndefined();

    const taskText = await chainText({ podId: String(pod._id), taskId: 'TASK-1' });
    expect(verifyRecord(taskText)).toMatchObject({ ok: true, entries: 2 });
    expect(readRecord(taskText).map((entry) => [entry.kind, entry.data.title])).toEqual([
      ['task.claimed', undefined],
      ['tool.call', 'commonly_claim_task'],
    ]);

    // A key that differs only where LIKE's `_` sits: an unescaped prefix would match it.
    emitRecord({ podId: String(pod._id) }, `commonlyXcall/${agent._id}/decoy`, [
      commonlyCallLine(agentActor(agent), 'commonly_decoy', 'decoy', true),
    ]);
    await flushRecordWrites();

    const view = await request(app).get('/api/registry/agents/calls-agent/instances/default/commonly-calls')
      .set('Authorization', `Bearer ${generateTestToken(owner._id)}`);
    expect(view.status).toBe(200);
    expect(view.body.enabled).toBe(true);
    expect(view.body.calls.map((call) => [call.tool, call.taskId, call.status, call.podName])).toEqual([
      ['commonly_claim_task', 'TASK-1', 'completed', 'Calls pod'],
      ['commonly_get_tasks', null, 'completed', 'Calls pod'],
    ]);

    const outsider = await request(app).get('/api/registry/agents/calls-agent/instances/default/commonly-calls')
      .set('Authorization', `Bearer ${generateTestToken(member._id)}`);
    expect(outsider.status).toBe(403);
  });

  it('a refused call is recorded as failed, on the pod chain', async () => {
    const res = await asAgent(request(app).post(`/api/v1/tasks/${pod._id}/TASK-404/claim`), 'commonly_claim_task')
      .send({ continueAnyway: true });
    expect(res.status).toBeGreaterThanOrEqual(400);
    await flushRecordWrites();
    const lines = readRecord(await chainText({ podId: String(pod._id) }));
    expect(lines.map((entry) => [entry.kind, entry.data.title, entry.data.status])).toEqual([
      ['tool.call', 'commonly_claim_task', 'failed'],
    ]);
    expect(await repository.readChain({ podId: String(pod._id), taskId: 'TASK-404' })).toBeNull();
  });
});
