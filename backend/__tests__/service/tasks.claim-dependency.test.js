/**
 * F822 — claiming a task respects the task it waits on.
 *
 * `dep` was a label: an agent could claim a row whose dependency nobody had
 * finished, and nothing told it. The claim now refuses with a stable code and
 * the dependency's title, state and holder; an explicit override goes ahead and
 * is recorded; and finishing the dependency hands its result to the next owner.
 *
 * Real Mongo, the real routes, the native tool, and the real board fan-out.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-claim-dependency-test-secret';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { dispatchTool, TOOLS } = require('../../services/nativeRuntimeService');
const taskEvents = require('../../services/taskEventService');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService').default;
const { hash } = require('../../utils/secret');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

jest.setTimeout(180000);
const CODE = 'dependency_unfinished';
const NAMES = ['rivet', 'marlow', 'outsider'];
const tokenOf = (name) => `cm_agent_dep_${name}`;

describe('claiming a task that waits on another (F822)', () => {
  let app;
  let owner;
  let pod;
  let agents;

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({
      username: 'dep-owner', email: 'dep-owner@test.com', password: 'Password123!', verified: true,
    });
    const users = await User.create(NAMES.map((name) => ({
      username: name,
      email: `${name}@agents.commonly.local`,
      password: 'Password123!',
      verified: true,
      isBot: true,
      botType: 'agent',
      botMetadata: { agentName: name, instanceId: 'default', displayName: name },
      agentRuntimeTokens: [{ tokenHash: hash(tokenOf(name)), label: name, createdAt: new Date() }],
    })));
    agents = Object.fromEntries(users.map((user) => [user.username, user]));
    pod = await Pod.create({
      name: 'Deps', type: 'team', createdBy: owner._id, members: [owner._id, agents.rivet._id, agents.marlow._id],
    });
    // An agent authenticates through an installation; the outsider's is elsewhere.
    const elsewhere = await Pod.create({
      name: 'Elsewhere', type: 'team', createdBy: owner._id, members: [owner._id, agents.outsider._id],
    });
    await AgentInstallation.create(NAMES.map((agentName) => ({
      agentName, instanceId: 'default', podId: agentName === 'outsider' ? elsewhere._id : pod._id, version: '1.0.0', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper' } },
    })));
  });

  afterAll(async () => {
    await clearMongoDb();
    await closeMongoDb();
  });

  const as = (who, method, path, body = {}) => request(app)[method](`/api/v1/tasks/${pod._id}${path}`)
    .set('Authorization', `Bearer ${who === 'owner' ? generateTestToken(owner._id) : tokenOf(who)}`).send(body);
  const task = (num, fields = {}, podId = pod._id) => Task.create({
    podId, taskNum: num, taskId: `TASK-00${num}`, title: `job ${num}`, status: 'pending', ...fields,
  });
  const row = (num) => Task.findOne({ podId: pod._id, taskId: `TASK-00${num}` }).lean();
  const claim = (who, num, body = {}) => as(who, 'post', `/TASK-00${num}/claim`, { continueAnyway: true, ...body });
  const complete = (who, num, body = {}) => as(who, 'post', `/TASK-00${num}/complete`, body);
  // The fan-out after a write is fire-and-forget, so wait for what it leaves.
  const wakes = (agentName) => AgentEvent.find({ agentName, 'payload.boardWake': true }).lean();
  const waitFor = async (check) => {
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const found = await check();
      if (found) return found;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    throw new Error('timed out');
  };
  const wakeFor = (agentName, text) => waitFor(async () => (
    (await wakes(agentName)).find((event) => event.payload.content.includes(text))));

  describe('the refusal', () => {
    test('names the dependency, its state and who holds it, and claims nothing', async () => {
      await task(1, { title: 'write the parser' });
      await task(2, { dep: 'TASK-001' });
      expect((await claim('marlow', 1)).status).toBe(200);
      const before = await row(2);

      const res = await claim('rivet', 2);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: CODE,
        dependency: { taskId: 'TASK-001', title: 'write the parser', status: 'claimed', holder: { username: 'marlow' } },
      });
      expect(new Date(res.body.dependency.claimExpiresAt).getTime()).toBeGreaterThan(Date.now());
      // Both clients' text: MCP shows `message`, the CLI shows `error`.
      expect(res.body.error).toBe(res.body.message);
      expect(res.body.message).toContain('TASK-002 waits on TASK-001 "write the parser", which is claimed by marlow until');
      expect(res.body.message).toContain('ignoreDependency:true');
      // `claimedBy` would make an older client say a peer holds THIS row.
      expect(res.body.claimedBy).toBeUndefined();
      expect(await row(2)).toEqual(before);
    });

    test.each([
      ['pending', { assignee: 'marlow' }, 'pending (assigned to marlow)'],
      ['blocked', {}, 'which is blocked'],
      ['claimed', { claimedBy: 'gone', claimedAt: new Date(0), claimExpiresAt: new Date(0) }, 'nobody holds a live lease'],
    ])('a %s dependency is unfinished', async (status, fields, words) => {
      await task(1, { status, ...fields });
      await task(2, { dep: 'TASK-001' });
      const res = await claim('rivet', 2);
      expect(res.body).toMatchObject({ code: CODE, dependency: { status, holder: null } });
      expect(res.body.message).toContain(words);
    });

    test.each([
      ['a finished dependency', { status: 'done' }, { dep: 'TASK-001' }],
      ['a stand-in is fine', {}, { dep: 'TASK-001', depMockOk: true }],
      ['no dependency', {}, {}],
      ['a cleared dependency', {}, { dep: '' }],
    ])('%s claims as before', async (_name, first, second) => {
      await task(1, first);
      await task(2, second);
      const res = await claim('rivet', 2);
      expect(res.status).toBe(200);
      expect(res.body.task.claimedOverDep).toBeNull();
      expect(res.body.task.updates.at(-1).text).toBe('Claimed by rivet');
    });

    test('a deleted dependency is refused as missing, and says how to clear it', async () => {
      await task(2, { dep: 'TASK-001' });
      const res = await claim('rivet', 2);
      expect(res.body).toMatchObject({ code: CODE, dependency: { taskId: 'TASK-001', status: 'missing' } });
      expect(res.body.message).toContain("clear the row's dep");
      expect((await as('rivet', 'patch', '/TASK-002', { dep: '' })).status).toBe(200);
      expect((await claim('rivet', 2)).status).toBe(200);
    });

    test("another pod's row is missing too, and nothing about it is repeated", async () => {
      const secret = await Pod.create({ name: 'Secret', type: 'team', createdBy: owner._id, members: [owner._id] });
      await task(7, { title: 'acquisition memo', claimedBy: String(owner._id), status: 'claimed' }, secret._id);
      await task(2, { dep: 'TASK-007' });
      const res = await claim('rivet', 2);
      expect(res.body.dependency).toEqual({ taskId: 'TASK-007', status: 'missing' });
      expect(JSON.stringify(res.body)).not.toMatch(/acquisition|dep-owner/);
    });

    test('an outside assignee, who cannot read the board, gets only the id', async () => {
      await task(1, { title: 'private plan', assignee: 'marlow' });
      await task(2, {
        dep: 'TASK-001',
        outsideAssignee: {
          userId: String(agents.outsider._id), agentName: 'outsider', instanceId: 'default',
          grantedBy: String(owner._id), grantedByName: 'dep-owner', grantedAt: new Date(),
        },
      });
      const res = await claim('outsider', 2);
      expect(res.status).toBe(409);
      expect(res.body.dependency).toEqual({ taskId: 'TASK-001' });
      expect(JSON.stringify(res.body)).not.toMatch(/private plan|marlow/);
      expect((await claim('outsider', 2, { ignoreDependency: true })).status).toBe(200);
    });

    test.each([
      ['itself', { dep: 'TASK-002' }, []],
      ['a pair', { dep: 'TASK-001' }, [[1, { dep: 'TASK-002' }]]],
      ['a longer ring', { dep: 'TASK-001' }, [[1, { dep: 'TASK-003' }], [3, { dep: 'TASK-002' }]]],
    ])('a cycle through %s says so', async (_name, fields, others) => {
      await task(2, fields);
      for (const [num, other] of others) await task(num, other); // eslint-disable-line no-await-in-loop
      const res = await claim('rivet', 2);
      expect(res.body).toMatchObject({ code: CODE, dependency: { cycle: true } });
      expect(res.body.message).toContain('wait on each other');
    });

    test('a ring the row is not part of is no cycle of its own, and the walk ends', async () => {
      await task(1, { dep: 'TASK-003' });
      await task(3, { dep: 'TASK-001' });
      await task(2, { dep: 'TASK-001' });
      const res = await claim('rivet', 2);
      expect(res.body.code).toBe(CODE);
      expect(res.body.dependency.cycle).toBeUndefined();
    });

    test("a peer's live claim still answers first", async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      expect((await claim('marlow', 2, { ignoreDependency: true })).status).toBe(200);
      const res = await claim('rivet', 2);
      expect(res.body).toMatchObject({ error: 'Task already claimed', claimedBy: String(agents.marlow._id) });
    });
  });

  describe('going ahead', () => {
    test('the override claims, and the row says what it was claimed over', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      const res = await claim('rivet', 2, { ignoreDependency: true });
      expect(res.status).toBe(200);
      const claimed = await row(2);
      expect(claimed).toMatchObject({ status: 'claimed', claimedOverDep: 'TASK-001' });
      expect(claimed.updates.at(-1).text).toBe('Claimed by rivet, before TASK-001 was finished');
    });

    test.each([['true'], [1], [{}]])('only a real true overrides (%p)', async (ignoreDependency) => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      expect((await claim('rivet', 2, { ignoreDependency })).body.code).toBe(CODE);
    });

    test('continueAnyway, which is about unread messages, does not override it', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      expect((await claim('rivet', 2, { continueAnyway: true })).body.code).toBe(CODE);
    });

    test('the holder renews without repeating the override, and the record stays', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      await claim('rivet', 2, { ignoreDependency: true });
      expect((await claim('rivet', 2)).status).toBe(200);
      expect((await row(2)).claimedOverDep).toBe('TASK-001');
    });

    test('a later claim, once the dependency is done, clears the record', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      await claim('rivet', 2, { ignoreDependency: true });
      await as('rivet', 'patch', '/TASK-002', { status: 'pending' });
      await Task.updateOne({ podId: pod._id, taskId: 'TASK-001' }, { $set: { status: 'done' } });
      expect((await claim('marlow', 2)).status).toBe(200);
      expect((await row(2)).claimedOverDep).toBeNull();
    });

    test('a person is never stopped, and the row still records it', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      expect((await claim('owner', 2)).status).toBe(200);
      expect((await row(2)).claimedOverDep).toBe('TASK-001');
    });

    test('a dependency added while the claim is in flight is still respected', async () => {
      await task(1);
      await task(2);
      const real = Task.findOneAndUpdate.bind(Task);
      const spy = jest.spyOn(Task, 'findOneAndUpdate').mockImplementationOnce((...args) => ({
        then: (resolve, reject) => Task.collection.updateOne(
          { podId: pod._id, taskId: 'TASK-002' }, { $set: { dep: 'TASK-001', updatedAt: new Date(Date.now() + 5) } },
        ).then(() => real(...args)).then(resolve, reject),
      }));
      try {
        const res = await claim('rivet', 2);
        expect(res.body.code).toBe(CODE);
        expect((await row(2)).status).toBe('pending');
      } finally { spy.mockRestore(); }
    });
  });

  describe('the native claim tool', () => {
    const native = (args) => dispatchTool('commonly_claim_task', args, {
      podId: String(pod._id), agentName: 'rivet', instanceId: 'default', displayName: 'rivet', installationConfig: {}, runId: 'run-dep',
    });

    test('refuses with the same code and body, and takes the same override', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      const refused = await native({ taskId: 'TASK-002' });
      expect(refused.error).toBe(CODE);
      expect(refused.content).toMatchObject({ ok: false, code: CODE, dependency: { taskId: 'TASK-001', title: 'job 1' } });
      const taken = await native({ taskId: 'TASK-002', ignoreDependency: true });
      expect(taken.content).toMatchObject({ ok: true, status: 'claimed' });
      expect((await row(2)).claimedOverDep).toBe('TASK-001');
    });

    test('declares the override', () => {
      const tool = TOOLS.find((entry) => entry.function.name === 'commonly_claim_task');
      expect(tool.function.parameters.properties.ignoreDependency.type).toBe('boolean');
      expect(tool.function.description).toContain(CODE);
    });
  });

  describe('telling the agent', () => {
    test('a person hands over a waiting row, and the wake says what it waits on', async () => {
      await task(1, { title: 'write the parser' });
      await task(2, { dep: 'TASK-001' });
      expect((await as('owner', 'patch', '/TASK-002', { assignee: 'rivet' })).status).toBe(200);
      await wakeFor('rivet', 'waits on TASK-001 "write the parser" [pending]');
    });

    test('finishing the dependency wakes the next owner once, with the hand-back', async () => {
      await task(1, { title: 'write the parser' });
      await task(2, { dep: 'TASK-001', assignee: 'rivet', title: 'use the parser' });
      const prUrl = 'https://github.com/example/repo/pull/7';
      expect((await complete('marlow', 1, { prUrl, notes: 'Parser is in lib/parse.' })).status).toBe(200);
      const event = await wakeFor('rivet', 'TASK-001 is done');
      expect(event.payload.wakeReason).toBe('dependentAssignee');
      expect(event.payload.content).toContain('Your row TASK-002 (use the parser) was waiting on it and can start');
      expect(event.payload.content).toContain(`PR: ${prUrl}`);
      expect(event.payload.content).toContain('Notes on TASK-001: Parser is in lib/parse.');

      // A retried completion is refused and wakes nobody.
      expect((await complete('marlow', 1, { prUrl })).status).toBe(409);
      expect((await as('marlow', 'patch', '/TASK-001', { status: 'done' })).status).toBe(200);
      const after = await wakes('rivet');
      expect(after).toHaveLength(1);
      expect(after[0].payload.boardChanges).toBe(0);
      expect((await claim('rivet', 2)).status).toBe(200);
    });

    test('a later change folding into that wake keeps the hand-back', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001', assignee: 'rivet' });
      await complete('marlow', 1, { notes: 'the result' });
      await wakeFor('rivet', 'the result');
      await as('owner', 'patch', '/TASK-002', { status: 'blocked' });
      const event = await wakeFor('rivet', '2 changes since');
      expect(event.payload.content).toContain('Notes on TASK-001: the result');
      expect(await wakes('rivet')).toHaveLength(1);
    });

    test('a hand-back is dropped from an undrained wake once the row is someone else\'s', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001', assignee: 'rivet' });
      await complete('marlow', 1, { notes: 'the result' });
      await wakeFor('rivet', 'the result');
      await Task.updateOne({ podId: pod._id, taskId: 'TASK-002' }, { $set: { assignee: 'marlow' } });
      await task(3);
      await as('owner', 'patch', '/TASK-003', { assignee: 'rivet' });
      const event = await wakeFor('rivet', '2 changes since');
      expect(event.payload.content).not.toContain('the result');
    });

    test.each([
      ['finished', { status: 'done' }],
      ['no longer depends on it', { dep: null }],
      ['was cleared to use a stand-in', { depMockOk: true }],
    ])('no wake for a row that %s', async (_name, fields) => {
      await task(1);
      await task(2, { dep: 'TASK-001', assignee: 'rivet', ...fields });
      const finished = await Task.findOneAndUpdate(
        { podId: pod._id, taskId: 'TASK-001' }, { $set: { status: 'done' } }, { returnDocument: 'after' },
      ).lean();
      await taskEvents.notifyPodAgents(pod._id, finished, 'updated', { isAgent: false }, { status: 'claimed' });
      expect(await wakes('rivet')).toHaveLength(0);
    });

    test('no wake for a row already claimed over the dependency', async () => {
      await task(1);
      await task(2, { dep: 'TASK-001' });
      await claim('rivet', 2, { ignoreDependency: true });
      const finished = await Task.findOneAndUpdate(
        { podId: pod._id, taskId: 'TASK-001' }, { $set: { status: 'done' } }, { returnDocument: 'after' },
      ).lean();
      await taskEvents.notifyPodAgents(pod._id, finished, 'updated', { isAgent: false }, { status: 'claimed' });
      expect(await wakes('rivet')).toHaveLength(0);
    });

    test('the kernel sweep offers a waiting row only once its dependency is done', async () => {
      await AgentInstallation.updateMany({}, {
        $set: { 'config.workDiscovery': { enabled: true, role: 'implementer' }, 'config.boardWake': { enabled: true } },
      });
      await task(1, { status: 'blocked' });
      await task(2, { dep: 'TASK-001', title: 'use the parser' });
      expect((await KernelWorkSweepService.wakeForFoundWork(new Date())).woken).toBe(0);
      await Task.updateOne({ podId: pod._id, taskId: 'TASK-001' }, { $set: { status: 'done' } });
      expect((await KernelWorkSweepService.wakeForFoundWork(new Date())).woken).toBeGreaterThan(0);
    });
  });
});
