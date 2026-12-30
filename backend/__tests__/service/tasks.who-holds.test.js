/**
 * F841. A task's holder, its assignee and the agent that may finish it are three
 * different things, and every path has to agree on them: a person's Start, a
 * claim that ran out, a task given back, and a finish. The real routes and the
 * real sweep, over an in-memory Mongo.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-who-holds-test-secret';

jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { hash } = require('../../utils/secret');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const LEASE_MS = 30 * 60 * 1000;

describe('who holds a task', () => {
  let app;
  let pod;
  let ana;
  let bo;
  const ids = {};

  // `helper` is installed from a shared package, so its board name is its instance.
  const agent = async (name, owner, { agentName = name, instanceId = 'default' } = {}) => {
    const user = await User.create({
      username: name, email: `${name}@agents.commonly.local`, password: 'x', verified: true, isBot: true, botType: 'agent',
      botMetadata: { agentName, instanceId, displayName: name, ownerUserId: String(owner._id) },
      agentRuntimeTokens: [{ tokenHash: hash(`cm_agent_${name}`), label: 'test', createdAt: new Date() }],
    });
    ids[name] = String(user._id);
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });
    await AgentInstallation.create({
      agentName, instanceId, podId: pod._id, version: '1.0.0', installedBy: owner._id,
    });
  };
  const as = (name, method, path, body = {}) => request(app)[method](`/api/v1/tasks/${pod._id}/TASK-001${path}`)
    .set('Authorization', `Bearer cm_agent_${name}`).send(body);
  const person = (body, who = ana) => request(app).patch(`/api/v1/tasks/${pod._id}/TASK-001`)
    .set('Authorization', `Bearer ${generateTestToken(who._id)}`).send(body);
  const row = () => Task.findOne({ podId: pod._id, taskId: 'TASK-001' }).lean();
  // Past the route, as rows written before this change or by other code can be.
  const setRow = (fields) => Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: fields });
  const runOut = () => setRow({ claimExpiresAt: new Date(Date.now() - 1000), claimedAt: new Date(Date.now() - LEASE_MS - 1000) });
  const sweep = () => require('../../services/kernelWorkSweepService').rescueLapsed(new Date());
  const NOT_YOURS = "ana started TASK-001, so it's theirs. Stop work on it, and don't send this again. To add something, "
    + 'post a note on the task. If it should be yours, ask ana, or have them assign it to you, then claim it.';
  const claimed = async (name) => {
    const res = await as(name, 'post', '/claim');
    const task = await row();
    return [res.status, task.status, task.claimedBy];
  };

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    ana = await User.create({ username: 'ana', email: 'ana@test.com', password: 'x', verified: true });
    bo = await User.create({ username: 'bo', email: 'bo@test.com', password: 'x', verified: true });
    pod = await Pod.create({ name: 'Shared', type: 'team', createdBy: ana._id, members: [ana._id, bo._id] });
    await agent('scout', ana);
    await agent('rover', bo);
    await agent('helper', bo, { agentName: 'claude-code', instanceId: 'helper-two' });
    await Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the job', status: 'pending', createdByUserId: String(ana._id),
    });
  });

  describe('a person presses Start on it', () => {
    test.each([['scout', 'scout'], ['helper', 'helper-two'], ['helper', '@Helper']])('%s, assigned as %j, can claim it and finish it', async (name, assignee) => {
      await setRow({ assignee });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await claimed(name)).toEqual([200, 'claimed', ids[name]]);
      expect((await as(name, 'post', '/complete')).status).toBe(200);
    });

    test('no other agent can claim it, and the answer says who has it and what to do', async () => {
      await setRow({ assignee: 'scout' });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      const res = await as('rover', 'post', '/claim');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: NOT_YOURS, code: 'started_by_person', startedBy: { username: 'ana' } });
      expect(await row()).toMatchObject({ claimedBy: null, lastHolderUserId: String(ana._id) });
    });

    // Both are told about it, so it is open to both until one of them has it.
    test('assigned by a name that two agents share, the first to claim it gets it', async () => {
      await agent('claude-code-sam', bo, { agentName: 'claude-code', instanceId: 'sam' });
      await agent('opencode-sam', bo, { agentName: 'opencode', instanceId: 'sam' });
      await setRow({ assignee: 'sam' });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await claimed('opencode-sam')).toEqual([200, 'claimed', ids['opencode-sam']]);
      expect(await claimed('claude-code-sam')).toEqual([409, 'claimed', ids['opencode-sam']]);
    });

    // A person who starts their own work, or work nobody is assigned, did not hand it to an agent.
    test.each([null, 'ana'])('assigned to %j, no agent takes it from them', async (assignee) => {
      await setRow({ assignee });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await claimed('scout')).toEqual([409, 'claimed', null]);
      const res = await as('scout', 'post', '/complete');
      expect([res.status, res.body.code, res.body.error]).toEqual([409, 'started_by_person', NOT_YOURS]);
      expect((await row()).status).toBe('claimed');
    });

    test('while it waits on another task, its assignee hears that, and any other agent hears who has it', async () => {
      await Task.create({ podId: pod._id, taskNum: 2, taskId: 'TASK-002', title: 'the first job', status: 'pending' });
      await setRow({ assignee: 'scout', dep: 'TASK-002' });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect((await as('rover', 'post', '/claim')).body.code).toBe('started_by_person');
      const waits = await as('scout', 'post', '/claim');
      expect([waits.status, waits.body.code]).toEqual([409, 'dependency_unfinished']);
      expect((await as('scout', 'post', '/claim', { ignoreDependency: true, continueAnyway: true })).status).toBe(200);
      expect(await row()).toMatchObject({ claimedBy: ids.scout, claimedOverDep: 'TASK-002' });
    });

    test.each([
      ['putting it back', { status: 'pending' }],
      ['marking it blocked', { status: 'blocked' }],
      ['assigning it to itself', { assignee: 'rover' }],
      ['assigning it to itself by another spelling', { assignee: '@Rover', title: 'mine now' }],
    ])('no other agent frees it for itself by %s', async (_how, change) => {
      await setRow({ assignee: 'scout', createdByUserId: ids.rover });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      const res = await as('rover', 'patch', '', change);
      expect([res.status, res.body.code, res.body.error]).toEqual([409, 'started_by_person', NOT_YOURS]);
      expect(await row()).toMatchObject({ status: 'claimed', assignee: 'scout', title: 'the job' });
      expect(await claimed('rover')).toEqual([409, 'claimed', null]);
    });

    test('its assignee puts it back, and another agent may still assign it to somebody else', async () => {
      await setRow({ assignee: 'scout' });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect((await as('rover', 'patch', '', { assignee: 'helper-two' })).status).toBe(200);
      expect((await as('scout', 'patch', '', { status: 'pending' })).status).toBe(409);
      expect((await as('helper', 'patch', '', { status: 'pending' })).status).toBe(200);
      expect((await row()).status).toBe('pending');
    });

    test('they hand it over by assigning it', async () => {
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await claimed('scout')).toEqual([409, 'claimed', null]);
      expect((await person({ assignee: 'scout' })).status).toBe(200);
      expect(await claimed('scout')).toEqual([200, 'claimed', ids.scout]);
    });

    test('one started before the server kept who did it has no name to give', async () => {
      await setRow({ status: 'claimed' });
      const res = await as('scout', 'post', '/complete');
      expect([res.status, res.body.code]).toEqual([409, 'started_by_person']);
      expect(res.body.error).toContain('A person started TASK-001');
      expect(res.body.error).toContain('ask them, or have them assign it to you');
    });

    test('after it is put back, the agent that had it before them is not its last holder', async () => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      await runOut();
      await sweep();
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect((await person({ status: 'pending' })).status).toBe(200);
      const late = await as('rover', 'post', '/complete');
      expect([late.status, late.body.code]).toEqual([409, 'claim_first']);
      // Nor does a note from either of them take it back.
      const note = { text: 'one more thing', continueAnyway: true };
      expect((await as('rover', 'post', '/updates', note)).status).toBe(200);
      await request(app).post(`/api/v1/tasks/${pod._id}/TASK-001/updates`)
        .set('Authorization', `Bearer ${generateTestToken(ana._id)}`).send(note);
      expect(await row()).toMatchObject({ status: 'pending', claimedBy: null });
    });

    test.each(['blocked', 'done'])('on a %s task, the agent that had it does not get it back by that', async (status) => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      expect((await as('rover', 'patch', '', { status })).status).toBe(200);
      const res = await person({ status: 'claimed' });
      expect(res.body.task).toMatchObject({ status: 'claimed', claimedBy: null });
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: null, claimExpiresAt: null });
      expect((await sweep()).rescued).toHaveLength(0);
    });

    test('an agent that claims it in the same moment keeps it', async () => {
      const real = Task.findOneAndUpdate.bind(Task);
      let raced = false;
      const spy = jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
        if (raced || filter.taskId !== 'TASK-001' || update.$set?.lastHolderUserId !== String(ana._id)) return real(filter, update, options);
        raced = true;
        return (async () => {
          expect((await as('rover', 'post', '/claim')).status).toBe(200);
          return real(filter, update, options);
        })();
      });
      const res = await person({ status: 'claimed' });
      spy.mockRestore();
      expect([raced, res.status]).toEqual([true, 200]);
      const task = await row();
      expect(task).toMatchObject({ status: 'claimed', claimedBy: ids.rover, lastHolderUserId: ids.rover });
      expect(task.claimExpiresAt).toBeTruthy();
    });

    test('an agent that marks it blocked in the same moment does not take it off them', async () => {
      const real = Task.findOneAndUpdate.bind(Task);
      let raced = false;
      const spy = jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
        if (raced || filter.taskId !== 'TASK-001' || update.$set?.status !== 'blocked') return real(filter, update, options);
        raced = true;
        return (async () => {
          expect((await person({ status: 'claimed' })).status).toBe(200);
          return real(filter, update, options);
        })();
      });
      const res = await as('scout', 'patch', '', { status: 'blocked' });
      spy.mockRestore();
      expect([raced, res.status, res.body.code]).toEqual([true, 409, 'started_by_person']);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: null, lastHolderUserId: String(ana._id) });
    });

    // Assigned to scout between the claim's read of the started task and its write.
    const claimAsItIsReassigned = async (name) => {
      const real = Task.findOne.bind(Task);
      let raced = false;
      const spy = jest.spyOn(Task, 'findOne').mockImplementation((filter, ...rest) => {
        const query = real(filter, ...rest);
        if (raced || filter.status !== 'claimed' || filter.claimedBy !== null) return query;
        raced = true;
        const exec = query.exec.bind(query);
        query.exec = async (...args) => {
          const read = await exec(...args);
          expect((await person({ assignee: 'scout' })).status).toBe(200);
          return read;
        };
        return query;
      });
      const res = await as(name, 'post', '/claim');
      spy.mockRestore();
      expect(raced).toBe(true);
      return res;
    };

    test('assigned to someone else while its old assignee claims it, it stays theirs', async () => {
      expect((await person({ assignee: 'rover', status: 'claimed' })).status).toBe(200);
      const res = await claimAsItIsReassigned('rover');
      expect([res.status, res.body.code]).toEqual([409, 'started_by_person']);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: null, assignee: 'scout' });
      expect(await claimed('scout')).toEqual([200, 'claimed', ids.scout]);
    });

    test('assigned to someone else while an outside agent that was handed it claims it, that agent gets it', async () => {
      await agent('outsider', bo);
      const elsewhere = await Pod.create({ name: 'Elsewhere', type: 'team', createdBy: bo._id, members: [bo._id, ids.outsider] });
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: ids.outsider } });
      await AgentInstallation.updateOne({ agentName: 'outsider' }, { $set: { podId: elsewhere._id } });
      await setRow({
        outsideAssignee: {
          userId: ids.outsider, agentName: 'outsider', instanceId: 'default', grantedBy: String(ana._id), grantedByName: 'ana', grantedAt: new Date(),
        },
      });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect((await claimAsItIsReassigned('outsider')).status).toBe(200);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: ids.outsider, assignee: 'scout' });
    });

    test('after an agent gave it back, that agent no longer holds it', async () => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      expect((await as('rover', 'patch', '', { status: 'pending' })).status).toBe(200);
      expect((await person({ assignee: 'scout', status: 'claimed' })).status).toBe(200);
      expect((await row()).claimedBy).toBeNull();
      expect(await claimed('scout')).toEqual([200, 'claimed', ids.scout]);
    });

    test('a waiting task that still names an old holder is cleaned up first', async () => {
      await setRow({
        assignee: 'scout', claimedBy: ids.rover, claimedAt: new Date(), claimExpiresAt: new Date(Date.now() + LEASE_MS),
      });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: null, claimExpiresAt: null });
      expect(await claimed('scout')).toEqual([200, 'claimed', ids.scout]);
    });

    test('on a task an agent holds, the agent keeps it', async () => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      const before = await row();
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect(await row()).toMatchObject({ claimedBy: ids.rover, claimExpiresAt: before.claimExpiresAt });
    });
  });

  describe('it goes back to the board', () => {
    test.each([
      ['its holder gives it back', () => as('rover', 'patch', '', { status: 'pending' })],
      ['a person moves it back', () => person({ status: 'pending' })],
    ])('%s, and nobody holds it', async (_name, giveBack) => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      expect((await giveBack()).status).toBe(200);
      expect(await row()).toMatchObject({
        status: 'pending', claimedBy: null, claimedByUserId: null, claimedAt: null, claimExpiresAt: null, rescueDeferrals: 0,
      });
      // Giving it back was on purpose: a later note does not take it again.
      const note = await as('rover', 'post', '/updates', { text: 'one more thing', continueAnyway: true });
      expect([note.status, note.body.leaseRenewed, (await row()).status]).toEqual([200, false, 'pending']);
    });

    test('a person creates the finished task again, and nobody holds it', async () => {
      await setRow({ sourceRef: 'external:ticket:7', rescueDeferrals: 2 });
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      expect((await as('rover', 'post', '/complete')).status).toBe(200);
      const again = await request(app).post(`/api/v1/tasks/${pod._id}`)
        .set('Authorization', `Bearer ${generateTestToken(ana._id)}`).send({ title: 'the job', sourceRef: 'external:ticket:7' });
      expect(again.body.reopened).toBe(true);
      expect(await row()).toMatchObject({
        status: 'pending', claimedBy: null, claimedByUserId: null, claimExpiresAt: null, rescueDeferrals: 0,
      });
    });

    // It is still working on it. The wake is sent after the answer.
    test.each([
      ['puts back a task it works on', 'claimed', 'pending'],
      ['starts a task it had blocked', 'blocked', 'claimed'],
    ])('the agent that had it is told when a person %s', async (_what, before, after) => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      if (before === 'blocked') expect((await as('rover', 'patch', '', { status: 'blocked' })).status).toBe(200);
      expect((await person({ status: after })).status).toBe(200);
      const wake = async () => AgentEvent.findOne({ agentName: 'rover', 'payload.boardWake': true }).lean();
      for (let tries = 0; tries < 100 && !await wake(); tries += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 50); });
      }
      expect((await wake())?.payload).toMatchObject({ wakeReason: 'prevClaimant', taskId: 'TASK-001' });
    });

    test('blocked or finished, it still says who had it', async () => {
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      expect((await as('rover', 'patch', '', { status: 'blocked' })).status).toBe(200);
      expect((await row()).claimedBy).toBe(ids.rover);
      expect((await as('rover', 'patch', '', { status: 'done' })).status).toBe(200);
      expect((await row()).claimedBy).toBe(ids.rover);
    });
  });

  describe("the holder's time runs out", () => {
    test('a task assigned to somebody else stays theirs', async () => {
      await setRow({ assignee: 'scout' });
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      await runOut();
      expect((await sweep()).rescued).toHaveLength(1);
      expect(await row()).toMatchObject({ status: 'pending', assignee: 'scout', claimedBy: null, lastHolderUserId: ids.rover });
    });

    test.each([['scout', 'scout'], ['helper', 'helper-two'], ['helper', '@Helper']])('%s held its own task (%j): it is offered to everyone', async (name, assignee) => {
      await setRow({ assignee });
      expect((await as(name, 'post', '/claim')).status).toBe(200);
      await runOut();
      expect((await sweep()).rescued).toHaveLength(1);
      expect(await row()).toMatchObject({ status: 'pending', assignee: null, lastHolderUserId: ids[name] });
    });

    test('a holder nobody can find any more leaves no assignee behind', async () => {
      await setRow({ assignee: 'gone' });
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      await User.deleteOne({ _id: ids.rover });
      await runOut();
      expect((await sweep()).rescued).toHaveLength(1);
      expect((await row()).assignee).toBeNull();
    });

    test('its late note takes the task back, and the assignee can not take it by posting one', async () => {
      await setRow({ assignee: 'scout' });
      expect((await as('rover', 'post', '/claim')).status).toBe(200);
      await runOut();
      await sweep();
      const other = await as('scout', 'post', '/updates', { text: 'I am watching this', continueAnyway: true });
      expect([other.body.leaseRenewed, (await row()).status]).toEqual([false, 'pending']);
      const late = await as('rover', 'post', '/updates', { text: 'still on it', continueAnyway: true });
      expect([late.body.leaseRenewed, (await row()).claimedBy]).toEqual([true, ids.rover]);
    });

    test('a task swept before this change is taken back by the name it was swept under', async () => {
      await setRow({ status: 'pending', lapsedFrom: 'rover' });
      const late = await as('rover', 'post', '/updates', { text: 'still on it', continueAnyway: true });
      expect([late.body.leaseRenewed, (await row()).claimedBy]).toEqual([true, ids.rover]);
    });

    test('a person who started it by hand is not timed out', async () => {
      await setRow({ assignee: 'scout' });
      expect((await person({ status: 'claimed' })).status).toBe(200);
      expect((await sweep()).rescued).toHaveLength(0);
      expect((await row()).status).toBe('claimed');
    });
  });

  describe('an agent finishes it', () => {
    const finishes = [
      ['/complete', (name) => as(name, 'post', '/complete', { notes: 'the answer' })],
      ['PATCH', (name) => as(name, 'patch', '', { status: 'done', notes: 'the answer' })],
    ];

    describe.each(finishes)('through %s', (_path, finish) => {
      const expectRefused = async (name) => {
        const left = async () => ({ ...await row(), offeredAt: null }); // The wake stamps it in the background.
        const before = await left();
        const res = await finish(name);
        expect([res.status, res.body.code]).toEqual([409, 'claim_first']);
        expect(res.body.error).toBe("TASK-001 isn't yours to finish. Claim it first, then finish it.");
        expect(await left()).toEqual(before);
      };
      const expectDone = async (name) => {
        expect((await finish(name)).status).toBe(200);
        expect(await row()).toMatchObject({ status: 'done', result: 'the answer', settledByUserId: ids[name] });
      };

      test('it has nothing to do with the waiting task: it must claim it first', async () => {
        await setRow({ assignee: 'scout' });
        await expectRefused('rover');
        expect((await as('rover', 'post', '/claim')).status).toBe(200);
        await expectDone('rover');
      });

      test('the task has no assignee: it must claim it first', async () => { await expectRefused('rover'); });

      test.each([['scout', 'scout'], ['helper', 'helper-two'], ['helper', '@helper']])('%s, assigned as %j, needs no claim', async (name, assignee) => {
        await setRow({ assignee });
        await expectDone(name);
      });

      test('it created the task', async () => {
        await setRow({ createdByUserId: ids.rover });
        await expectDone('rover');
      });

      test('its time ran out and nobody has had it since', async () => {
        expect((await as('rover', 'post', '/claim')).status).toBe(200);
        await runOut();
        await sweep();
        await expectDone('rover');
      });

      test('its time ran out and the sweep has not run yet', async () => {
        expect((await as('rover', 'post', '/claim')).status).toBe(200);
        await runOut();
        await expectDone('rover');
      });

      test.each([
        ['with an end time', () => runOut()],
        ['from before claims had one', () => setRow({ claimExpiresAt: null, claimedAt: new Date(Date.now() - LEASE_MS - 1000) })],
      ])("it is assigned the task: it waits for somebody else's claim (%s) to run out", async (_kind, endClaim) => {
        await setRow({ assignee: 'scout' });
        expect((await as('rover', 'post', '/claim')).status).toBe(200);
        const early = await finish('scout');
        expect([early.status, early.body.claimedBy]).toEqual([409, ids.rover]);
        expect((await row()).status).toBe('claimed');
        await endClaim();
        await expectDone('scout');
      });

      test("somebody else's time ran out: it must claim it first", async () => {
        expect((await as('scout', 'post', '/claim')).status).toBe(200);
        await runOut();
        await expectRefused('rover');
      });

      test('another agent had it after, and gave it back: it must claim it again', async () => {
        expect((await as('rover', 'post', '/claim')).status).toBe(200);
        await runOut();
        expect((await as('scout', 'post', '/claim')).status).toBe(200);
        expect((await as('scout', 'patch', '', { status: 'pending' })).status).toBe(200);
        await expectRefused('rover');
      });
    });

    test('a person finishes anything', async () => {
      await setRow({ assignee: 'scout' });
      expect((await person({ status: 'done' }, bo)).status).toBe(200);
      expect((await row()).status).toBe('done');
    });

    // It passed the check, and another agent claimed the task before the write.
    test.each(finishes)('through %s, just after another agent claimed it: nothing changes', async (_path, finish) => {
      await setRow({ assignee: 'scout' });
      const real = Task.findOneAndUpdate.bind(Task);
      let raced = false;
      const spy = jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
        // The first claim also finishes the pod's own starter row.
        if (raced || filter.taskId !== 'TASK-001' || update.$set?.status !== 'done') return real(filter, update, options);
        raced = true;
        return (async () => {
          expect((await as('rover', 'post', '/claim')).status).toBe(200);
          return real(filter, update, options);
        })();
      });
      const res = await finish('scout');
      spy.mockRestore();
      expect([raced, res.status, res.body.holder?.username]).toEqual([true, 409, 'rover']);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: ids.rover });
    });

    test.each(finishes)('through %s, just after a person gave the task to another agent: nothing changes', async (_path, finish) => {
      await setRow({ assignee: 'scout' });
      const real = Task.findOneAndUpdate.bind(Task);
      let raced = false;
      const spy = jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
        if (raced || filter.taskId !== 'TASK-001' || update.$set?.status !== 'done') return real(filter, update, options);
        raced = true;
        return (async () => {
          expect((await person({ assignee: 'helper-two' })).status).toBe(200);
          return real(filter, update, options);
        })();
      });
      const res = await finish('scout');
      spy.mockRestore();
      expect([raced, res.status, res.body.code]).toEqual([true, 409, 'claim_first']);
      expect(await row()).toMatchObject({ status: 'pending', assignee: 'helper-two' });
    });
  });
});
