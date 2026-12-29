/**
 * F848: every claim an agent wins has a number, and its tools send that number
 * with each write as the holder. Two copies of one agent have the same name, so the
 * number is what tells the copy that has the task from the one that lost it.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-claim-number-test-secret';

jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));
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
const { AgentInstallation } = require('../../models/AgentRegistry');
const { default: Integration } = require('../../models/Integration');
const { default: RoomGrant } = require('../../models/RoomGrant');
const { GRANT_BROKER_ID } = require('../../services/installable/toolInstallables');
const { podsWithOutsiderWritableGrants } = require('../../services/nativeOutsiderGrantPolicy');
const KernelWorkSweepService = require('../../services/kernelWorkSweepService').default;
const { hash } = require('../../utils/secret');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const MINUTE = 60 * 1000;

describe('the number of a claim', () => {
  let app;
  let pod;
  let ana;
  let bo;
  const ids = {};

  const agent = async (name, owner) => {
    const user = await User.create({
      username: name, email: `${name}@agents.commonly.local`, password: 'x', verified: true, isBot: true, botType: 'agent',
      botMetadata: { agentName: name, instanceId: 'default', displayName: name, ownerUserId: String(owner._id) },
      agentRuntimeTokens: [{ tokenHash: hash(`cm_agent_${name}`), label: 'test', createdAt: new Date() }],
    });
    ids[name] = String(user._id);
    return user;
  };
  const send = (token, method, path, body, copy) => {
    const call = request(app)[method](`/api/v1/tasks/${pod._id}/TASK-001${path}`).set('Authorization', `Bearer ${token}`);
    return (copy ? call.set('X-Commonly-Copy', copy) : call).send(body);
  };
  const as = (name, method, path, body = {}, copy = undefined) => send(`cm_agent_${name}`, method, path, body, copy);
  const person = (method, path, body = {}) => send(generateTestToken(ana._id), method, path, body);
  // The wake of an earlier write sets `offeredAt` in the background.
  const row = () => Task.findOne({ podId: pod._id, taskId: 'TASK-001' })
    .select('+claimNumbered +claimEnded +claimCopies -offeredAt').lean();
  const setRow = (fields) => Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: fields });
  const runOut = () => setRow({ claimExpiresAt: new Date(Date.now() - 1000), claimedAt: new Date(Date.now() - 31 * MINUTE) });

  // An agent whose tools send numbers. Answers with the number it won.
  const claim = async (name, body = {}, copy = undefined) => {
    const res = await as(name, 'post', '/claim', { claimNumbers: true, ...body }, copy);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    return res.body.task.claimNumber;
  };
  const ok = async (call) => { const res = await call; expect([res.status, res.body.error]).toEqual([200, undefined]); return res; };
  // Refused, and the task is exactly as it was.
  const refused = async (call, code = 'claim_superseded') => {
    const before = await row();
    const res = await call();
    expect([res.status, res.body.code]).toEqual([409, code]);
    expect(await row()).toEqual(before);
    return res.body;
  };

  const giveBack = (name, number) => as(name, 'patch', '', { status: 'pending', claimNumber: number });
  const finish = (name, number, notes = 'half an answer') => as(name, 'post', '/complete', { notes, claimNumber: number });
  const HOLDER_WRITES = [
    ['giving it back', giveBack],
    ['marking it blocked', (name, claimNumber) => as(name, 'patch', '', { status: 'blocked', claimNumber })],
    ['finishing it', finish],
    ['finishing it as an edit', (name, claimNumber) => as(name, 'patch', '', { status: 'done', notes: 'half', claimNumber })],
    ['changing its notes', (name, claimNumber) => as(name, 'patch', '', { notes: 'half', claimNumber })],
    ['adding its pull request', (name, claimNumber) => as(name, 'patch', '', { prUrl: 'https://github.com/example/repo/pull/1', claimNumber })],
  ];

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
  });
  afterAll(async () => { await closeMongoDb(); });
  afterEach(() => { jest.restoreAllMocks(); });
  beforeEach(async () => {
    await clearMongoDb();
    ana = await User.create({ username: 'ana', email: 'ana@test.com', password: 'x', verified: true });
    bo = await User.create({ username: 'bo', email: 'bo@test.com', password: 'x', verified: true });
    const nova = await agent('nova', ana);
    const orion = await agent('orion', bo);
    pod = await Pod.create({ name: 'Shared', type: 'team', createdBy: ana._id, members: [ana._id, bo._id, nova._id, orion._id] });
    await AgentInstallation.create([['nova', ana], ['orion', bo]].map(([agentName, owner]) => ({
      agentName, instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: owner._id,
    })));
    // Assigned to Nova, who may finish it whoever held it last.
    await Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the job', status: 'pending', assignee: 'nova', createdByUserId: String(ana._id),
    });
  });

  describe('when one agent runs twice', () => {
    beforeEach(async () => {
      expect(await claim('nova')).toBe(1);
      expect(await claim('nova')).toBe(2);
    });

    test.each([
      ...HOLDER_WRITES,
      ['claiming it again', (name, claimNumber) => as(name, 'post', '/claim', { claimNumbers: true, claimNumber })],
    ])('%s does nothing from the copy that lost it', async (_what, write) => {
      const body = await refused(() => write('nova', 1));
      expect(body.error).toBe('Your claim on TASK-001 is over: a newer copy of you has it now. '
        + "Stop work on it, and don't send this again. To add something, post a note on the task.");
    });

    test('the copy that has it goes on and finishes it', async () => {
      expect(await claim('nova', { claimNumber: 2 })).toBe(2);
      await ok(finish('nova', 2, 'the answer'));
      expect(await row()).toMatchObject({ status: 'done', result: 'the answer', claimNumber: 2 });
    });

    test('a note from the copy that lost it is kept, and does not renew the claim', async () => {
      const before = await row();
      const { body } = await ok(as('nova', 'post', '/updates', { text: 'my half', claimNumber: 1, continueAnyway: true }));
      expect(body.leaseRenewed).toBe(false);
      expect(body.message).toMatch(/^Your note was saved, but your claim on TASK-001 is over: a newer copy of you has it now\./);
      const after = await row();
      expect(after.updates.at(-1).text).toBe('my half');
      expect(after.claimExpiresAt).toEqual(before.claimExpiresAt);
      const renewed = await ok(as('nova', 'post', '/updates', { text: 'going well', claimNumber: 2, continueAnyway: true }));
      expect([renewed.body.leaseRenewed, renewed.body.message]).toEqual([true, undefined]);
    });

    test.each(HOLDER_WRITES)('%s needs the number', async (_what, write) => {
      const body = await refused(() => write('nova', undefined), 'claim_number_needed');
      expect(body.error).toBe('Another copy of you may be working on TASK-001. Stop work on it. '
        + 'To go on with it here instead, claim it again first. If that is refused too, update the Commonly client.');
    });

    test('a note with no number is kept, and does not renew the claim', async () => {
      const before = await row();
      const { body } = await ok(as('nova', 'post', '/updates', { text: 'my half', continueAnyway: true }));
      expect([body.leaseRenewed, (await row()).claimExpiresAt]).toEqual([false, before.claimExpiresAt]);
      expect(body.message).toMatch(/^Your note was saved, but another copy of you may be working on TASK-001\./);
    });

    test('an older client can not claim it from the copy that has it', async () => {
      await refused(() => as('nova', 'post', '/claim'), 'claim_number_needed');
    });

    test('once the newer claim has run out, the older copy can win it again', async () => {
      await runOut();
      expect(await claim('nova', { claimNumber: 1 })).toBe(3);
      await refused(() => finish('nova', 2));
    });

    test.each([['before', false], ['after', true]])(
      '%s the sweep, the older copy can not win it when a note renews the newer claim first', async (_when, swept) => {
        await runOut();
        if (swept) await KernelWorkSweepService.rescueLapsed(new Date());
        // The older copy's claim was decided while nobody had a live one.
        const real = Task.findOneAndUpdate.bind(Task);
        let noted;
        jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((...args) => {
          if (noted || args[1].$set?.claimNumber === undefined) return real(...args);
          noted = ok(as('nova', 'post', '/updates', { text: 'still here', claimNumber: 2, continueAnyway: true }));
          return noted.then(() => real(...args));
        });
        const res = await as('nova', 'post', '/claim', { claimNumbers: true, claimNumber: 1 });
        expect([res.status, res.body.code]).toEqual([409, 'claim_superseded']);
        expect((await noted).body.leaseRenewed).toBe(true);
        await ok(finish('nova', 2, 'the answer'));
      },
    );
  });

  describe('when the task went through other hands', () => {
    beforeEach(async () => {
      expect(await claim('nova')).toBe(1);
      await runOut();
      expect(await claim('orion')).toBe(2);
    });

    test.each(HOLDER_WRITES)('%s does nothing after the other agent gave it back', async (_what, write) => {
      await ok(giveBack('orion', 2));
      const body = await refused(() => write('nova', 1));
      expect(body.error).toBe('Your claim on TASK-001 is over, and nobody has it now. If it should still be done, claim it again first.');
    });

    test.each(HOLDER_WRITES)('%s does nothing after a person reopened it', async (_what, write) => {
      await ok(finish('orion', 2));
      await ok(person('patch', '', { status: 'pending' }));
      await refused(() => write('nova', 1));
    });

    test('finishing it does nothing after the other claim ran out too', async () => {
      await runOut();
      await refused(() => finish('nova', 1));
      // The last holder still may.
      await ok(finish('orion', 2, 'the answer'));
    });

    test('a finish that got stuck does nothing when the copy has won it again', async () => {
      await ok(giveBack('orion', 2));
      expect(await claim('nova', { claimNumber: 1 })).toBe(3);
      await refused(() => finish('nova', 1));
      await ok(finish('nova', 3, 'the answer'));
    });
  });

  test('a finish that is sent again after a person reopened it does nothing', async () => {
    const number = await claim('nova');
    await ok(finish('nova', number));
    const again = await finish('nova', number);
    expect([again.status, again.body.error]).toEqual([409, 'Task is already done']);
    await ok(person('patch', '', { status: 'pending' }));
    await refused(() => finish('nova', number));
  });

  test('a release that arrives again does not reopen the finished task', async () => {
    const number = await claim('nova');
    await ok(giveBack('nova', number));
    await ok(finish('nova', undefined));
    await refused(() => giveBack('nova', number));
  });

  // Nova claims the task just before the next write to it lands. Answers with the number.
  const claimsFirst = () => {
    const real = Task.findOneAndUpdate.bind(Task);
    let won;
    jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((...args) => {
      if (won || !args[0].taskId) return real(...args);
      won = claim('nova');
      return won.then(() => real(...args));
    });
    return () => won;
  };

  test.each(HOLDER_WRITES)('%s does nothing when the newer claim lands first', async (_what, write) => {
    await claim('nova');
    const newer = claimsFirst();
    const res = await write('nova', 1);
    expect([res.status, res.body.code]).toEqual([409, 'claim_superseded']);
    expect(await newer()).toBe(2);
    expect(await row()).toMatchObject({ status: 'claimed', claimNumber: 2, notes: null, prUrl: null });
  });

  // Both claims are decided on the same row: the first one's write waits until the
  // second one's is there, and then goes first.
  const atOnce = async (first, second) => {
    const real = Task.findOneAndUpdate.bind(Task);
    const gate = () => { let open; const opened = new Promise((resolve) => { open = resolve; }); return { open, opened }; };
    const [firstIsThere, secondIsThere] = [gate(), gate()];
    let writes = 0;
    let firstWrite;
    jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((...args) => {
      if (args[1].$set?.claimNumber === undefined || writes === 2) return real(...args);
      writes += 1;
      if (writes === 1) {
        firstWrite = secondIsThere.opened.then(() => real(...args));
        firstIsThere.open();
        return firstWrite;
      }
      secondIsThere.open();
      return firstWrite.then(() => real(...args));
    });
    const one = first();
    await firstIsThere.opened;
    return Promise.all([one, second()]);
  };

  test('two claims at the same moment get two numbers', async () => {
    expect(await atOnce(() => claim('nova'), () => claim('nova'))).toEqual([1, 2]);
  });

  test.each([['before', false], ['after', true]])('a claim that ran out can still finish, %s the sweep, when nobody took it', async (_when, swept) => {
    const number = await claim('nova');
    await runOut();
    if (swept) await KernelWorkSweepService.rescueLapsed(new Date());
    expect((await row()).status).toBe(swept ? 'pending' : 'claimed');
    await ok(finish('nova', number, 'the answer'));
    expect((await row()).status).toBe('done');
  });

  test('a note takes a swept task back only with its number', async () => {
    const number = await claim('nova');
    await runOut();
    await KernelWorkSweepService.rescueLapsed(new Date());
    const note = (claimNumber) => as('nova', 'post', '/updates', { text: 'still here', claimNumber, continueAnyway: true });
    expect((await ok(note(undefined))).body.leaseRenewed).toBe(false);
    expect((await ok(note(number))).body).toMatchObject({ leaseRenewed: true, task: { status: 'claimed', claimNumber: number } });
  });

  test('a client that sends no number works as before', async () => {
    const old = (method, path, body) => ok(as('nova', method, path, body));
    expect((await old('post', '/claim')).body.task.claimNumber).toBe(1);
    // Two copies never share a number, so each claim gets its own.
    expect((await old('post', '/claim')).body.task.claimNumber).toBe(2);
    expect((await old('post', '/updates', { text: 'going well', continueAnyway: true })).body.leaseRenewed).toBe(true);
    await old('patch', '', { status: 'blocked' });
    await old('patch', '', { status: 'pending' });
    expect((await old('post', '/claim')).body.task.claimNumber).toBe(3);
    await old('post', '/complete', { notes: 'the answer' });
    await old('patch', '', { notes: 'a better answer' });
    expect(await row()).toMatchObject({ status: 'done', result: 'a better answer' });
  });

  // Its next process can't find the number again, so asking for it would lock the agent out.
  test('a client that knows its number but did not promise to send it may leave it out', async () => {
    const won = (await ok(as('nova', 'post', '/claim'))).body.task.claimNumber;
    expect((await ok(as('nova', 'post', '/claim', { claimNumber: won }))).body.task.claimNumber).toBe(won);
    await ok(as('nova', 'patch', '', { status: 'blocked' }));
    await ok(as('nova', 'post', '/claim'));
    await ok(finish('nova', undefined, 'the answer'));
  });

  test('renewing without the promise does not take an earlier one back', async () => {
    const number = await claim('nova');
    await ok(as('nova', 'post', '/claim', { claimNumber: number }));
    await refused(() => finish('nova', undefined), 'claim_number_needed');
  });

  test('the agent that finished it can still change its answer', async () => {
    const number = await claim('nova');
    await ok(finish('nova', number));
    await ok(as('nova', 'patch', '', { notes: 'the answer', claimNumber: number }));
    expect((await row()).result).toBe('the answer');
  });

  test('a grant tied to the task outlives its claims', async () => {
    const epoch = (await row()).grantEpoch ?? 0;
    const number = await claim('nova');
    await claim('nova', { claimNumber: number });
    await claim('nova');
    expect((await row()).grantEpoch ?? 0).toBe(epoch);
  });

  describe("the task's creator", () => {
    beforeEach(async () => { await setRow({ createdByUserId: ids.nova, assignee: null }); });

    test('is refused with an old number, like anyone else', async () => {
      const number = await claim('nova');
      await runOut();
      await claim('orion');
      await refused(() => as('nova', 'patch', '', { status: 'done', claimNumber: number }));
      await ok(as('nova', 'patch', '', { status: 'done' }));
    });

    test('needs a number while another copy of it has the task', async () => {
      await claim('nova');
      await refused(() => as('nova', 'patch', '', { status: 'done' }), 'claim_number_needed');
      // The title and the priority aren't the holder's.
      await ok(as('nova', 'patch', '', { title: 'the same job', priority: 'P1' }));
    });
  });

  test('a number that a person sends is checked too, and a person needs none', async () => {
    await claim('nova');
    await claim('nova');
    await refused(() => person('patch', '', { status: 'pending', claimNumber: 1 }));
    await ok(person('patch', '', { status: 'pending' }));
  });

  test.each([
    ['finishing it', 'post', '/complete', { notes: 'done by hand' }],
    ['finishing it as an edit', 'patch', '', { status: 'done', notes: 'done by hand' }],
    ['giving it back', 'patch', '', { status: 'pending' }],
    ['marking it blocked', 'patch', '', { status: 'blocked' }],
    ['starting it', 'patch', '', { status: 'claimed' }],
    ['handing it on', 'patch', '', { assignee: 'orion' }],
    ['taking the assignee off', 'patch', '', { assignee: null }],
    ['changing its text', 'patch', '', { title: 'the new job', notes: 'all of it' }],
    ['adding a pull request', 'patch', '', { prUrl: 'https://github.com/example/repo/pull/1' }],
    ['changing the rest', 'patch', '', { priority: 'P0', dep: null, parentTask: null }],
    ['a note', 'post', '/updates', { text: 'please hurry', priority: 'P1' }],
  ])('a person is asked for no number, for %s', async (_what, method, path, body) => {
    await claim('nova');
    await claim('nova');
    await ok(person(method, path, body));
  });

  test.each([0, -1, 1.5, '1', null, {}])('%j is no number', async (claimNumber) => {
    for (const [method, path, body] of [['post', '/claim'], ['post', '/complete'], ['post', '/updates', { text: 'x' }], ['patch', '', { status: 'pending' }]]) {
      const res = await as('nova', method, path, { ...body, claimNumber, continueAnyway: true });
      expect([path, res.status, res.body.error]).toEqual([path, 400, 'claimNumber must be the number that the claim returned']);
    }
  });

  describe('handing it to another agent', () => {
    const handOn = (claimNumber) => as('nova', 'patch', '', { assignee: 'orion', claimNumber });

    test('takes the number, because it ends the claim', async () => {
      const number = await claim('nova');
      const newer = await claim('nova');
      await refused(() => handOn(number));
      await refused(() => handOn(undefined), 'claim_number_needed');
      await ok(handOn(newer));
      expect(await row()).toMatchObject({ status: 'pending', claimedBy: null, assignee: 'orion' });
      expect(await claim('orion')).toBe(3);
    });

    // Orion has no claim, so there is no number it could leave out or send.
    test.each([[undefined], [1], [2]])('is refused to an agent that has no claim on it, with the number %j', async (claimNumber) => {
      await claim('nova');
      const before = await row();
      const res = await as('orion', 'patch', '', { assignee: 'orion', claimNumber });
      expect([res.status, res.body.holder.username]).toEqual([409, 'nova']);
      expect(await row()).toEqual(before);
    });

    test('is refused to that agent when the claim is won just before the write', async () => {
      const won = claimsFirst();
      const res = await as('orion', 'patch', '', { assignee: 'orion' });
      expect([res.status, res.body.holder?.username]).toEqual([409, 'nova']);
      expect(await won()).toBe(1);
      expect(await row()).toMatchObject({ status: 'claimed', claimedBy: ids.nova, assignee: 'nova' });
    });

    test('is open to the agent that created it', async () => {
      await setRow({ createdByUserId: ids.orion });
      const number = await claim('nova');
      await ok(as('orion', 'patch', '', { assignee: 'orion' }));
      expect(await row()).toMatchObject({ status: 'pending', claimedBy: null, assignee: 'orion' });
      await refused(() => giveBack('nova', number));
    });
  });

  test('a finished task is reopened with a reason, by a copy that sends its number or none', async () => {
    const reopen = (claimNumber) => as('nova', 'patch', '', { status: 'pending', reopenReason: 'one case is missing', claimNumber });
    await ok(finish('nova', await claim('nova')));
    await ok(reopen(1));
    await ok(finish('nova', await claim('nova')));
    await ok(reopen(undefined));
    await refused(() => reopen(2));
  });

  test('a priority that comes with an old number is left as it is, and the note is kept', async () => {
    await claim('nova');
    await claim('nova');
    const note = (claimNumber) => as('nova', 'post', '/updates', { text: 'urgent', priority: 'P0', claimNumber, continueAnyway: true });
    expect((await ok(note(1))).body.message).toMatch(/^Your note was saved, but your claim .* The priority was left as it is\.$/);
    expect(await row()).toMatchObject({ priority: 'P2', updates: expect.arrayContaining([expect.objectContaining({ text: 'urgent' })]) });
    await ok(note(2));
    expect((await row()).priority).toBe('P0');
  });

  describe('a person', () => {
    test('who hands the task to another agent ends the claim, and that agent can claim at once', async () => {
      const number = await claim('nova');
      await ok(person('patch', '', { assignee: 'orion' }));
      expect(await row()).toMatchObject({ status: 'pending', claimedBy: null, assignee: 'orion' });
      expect((await row()).updates.at(-1).text).toBe("ana updated: reassigned to orion, released nova's claim");
      await refused(() => giveBack('nova', number));
      expect(await claim('orion')).toBe(2);
    });

    test.each([['nova'], [null]])('who sets the assignee to %j leaves the claim', async (assignee) => {
      const number = await claim('nova');
      await ok(person('patch', '', { assignee }));
      expect(await claim('nova', { claimNumber: number })).toBe(number);
    });

    test('who hands on a task whose claim ran out ends that claim too', async () => {
      const number = await claim('nova');
      await runOut();
      await KernelWorkSweepService.rescueLapsed(new Date());
      await ok(person('patch', '', { assignee: 'orion' }));
      await refused(() => giveBack('nova', number));
      expect((await row()).updates.at(-1).text).toBe('ana updated: reassigned to orion');
    });

    // Nova is still at work on it, and its next note must not undo the handover.
    test.each([
      ['promised to send its number', true], ['never sends one', undefined],
    ])('who hands on a task whose claim ran out keeps it there, whatever a client that %s writes', async (_client, claimNumbers) => {
      await claim('nova', { claimNumbers });
      await runOut();
      await KernelWorkSweepService.rescueLapsed(new Date());
      await ok(person('patch', '', { assignee: 'orion' }));
      const { body } = await ok(as('nova', 'post', '/updates', { text: 'half way', continueAnyway: true }));
      expect(body.leaseRenewed).toBe(false);
      const after = await row();
      expect(after).toMatchObject({ status: 'pending', claimedBy: null, claimExpiresAt: null, assignee: 'orion' });
      expect(after.updates.at(-1).text).toBe('half way');
      expect(await claim('orion')).toBe(2);
    });

    test('who gives a task whose claim ran out to the same agent leaves it to that agent', async () => {
      await setRow({ assignee: null });
      const number = await claim('nova');
      await runOut();
      await KernelWorkSweepService.rescueLapsed(new Date());
      await ok(person('patch', '', { assignee: 'nova' }));
      const { body } = await ok(as('nova', 'post', '/updates', { text: 'half way', claimNumber: number, continueAnyway: true }));
      expect(body).toMatchObject({ leaseRenewed: true, task: { status: 'claimed', claimNumber: number } });
    });

    test('who starts it ends the last claim', async () => {
      const number = await claim('nova');
      await runOut();
      await KernelWorkSweepService.rescueLapsed(new Date());
      await ok(person('patch', '', { status: 'claimed' }));
      await refused(() => finish('nova', number));
    });
  });

  describe('a copy that lost its number', () => {
    const COPY = 'c0b1a8c2-5f0e-4a53-9a51-0c0f3f1f6c11';
    const OTHER = '7d3f1f0a-93a0-4b0e-8b6c-2f5a4f0b9e22';
    const known = async (name, copy) => (await request(app).get('/api/v1/tasks/claim-numbers')
      .set('Authorization', `Bearer cm_agent_${name}`).set('X-Commonly-Copy', copy).expect(200)).body.claims;

    test('gets it back, for its own claims only', async () => {
      await claim('nova', {}, COPY);
      expect(await known('nova', COPY)).toEqual([{ podId: String(pod._id), taskId: 'TASK-001', claimNumber: 1 }]);
      expect(await known('nova', OTHER)).toEqual([]);
      expect(await known('orion', COPY)).toEqual([]);
      // And when it claims without it.
      expect(await claim('nova', {}, COPY)).toBe(1);
      expect(await claim('nova', {}, OTHER)).toBe(2);
    });

    // The second one read the claim before its client had promised to send the number.
    test('keeps its number and its promise when another renewal lands at the same moment', async () => {
      await ok(as('nova', 'post', '/claim'));
      const renew = (body, copy) => () => ok(as('nova', 'post', '/claim', { claimNumber: 1, ...body }, copy));
      await atOnce(renew({ claimNumbers: true }, COPY), renew({}, OTHER));
      expect(await row()).toMatchObject({ claimNumber: 1, claimNumbered: true });
      for (const copy of [COPY, OTHER]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await known('nova', copy)).toEqual([{ podId: String(pod._id), taskId: 'TASK-001', claimNumber: 1 }]);
      }
      await refused(() => finish('nova', undefined), 'claim_number_needed');
    });

    test('stays out when a newer copy has the task', async () => {
      await claim('nova', {}, COPY);
      await claim('nova', {}, OTHER);
      expect(await known('nova', COPY)).toEqual([{ podId: String(pod._id), taskId: 'TASK-001', claimNumber: 1 }]);
      await refused(() => as('nova', 'post', '/claim', { claimNumbers: true }, COPY));
    });

    // Each can take the task once. So the older one stops at its next turn, and the
    // task never goes back and forth between them.
    test('and its newer copy settle after one claim each, however long both go on', async () => {
      const turn = async (copy) => {
        const claimNumber = (await known('nova', copy))[0]?.claimNumber;
        const claimed = await as('nova', 'post', '/claim', { claimNumbers: true, claimNumber }, copy);
        const wrote = await as('nova', 'patch', '', { prUrl: `https://github.com/example/repo/pull/${copy === COPY ? 1 : 2}`, claimNumber: claimed.body.task?.claimNumber ?? claimNumber });
        return [claimed.status, wrote.status];
      };
      expect([await turn(COPY), await turn(OTHER)]).toEqual([[200, 200], [200, 200]]);
      for (let round = 0; round < 3; round += 1) {
        expect([await turn(COPY), await turn(OTHER)]).toEqual([[409, 409], [200, 200]]);
      }
      expect(await row()).toMatchObject({ status: 'claimed', claimNumber: 2, prUrl: 'https://github.com/example/repo/pull/2' });
    });

    test('that asks again after the answer to its claim got lost gets the same number', async () => {
      await claim('nova', {}, COPY);
      await runOut();
      await KernelWorkSweepService.rescueLapsed(new Date());
      // It never heard that it won number 2.
      expect(await claim('nova', { claimNumber: 1 }, COPY)).toBe(2);
      expect(await claim('nova', { claimNumber: 1 }, COPY)).toBe(2);
      await refused(() => as('nova', 'post', '/claim', { claimNumbers: true, claimNumber: 1 }, OTHER));
    });

    // `over`: 'own' if nobody had the task after it, 'later' if somebody did.
    test('hears whether its claim is over, and whether somebody had the task after it', async () => {
      const mine = { podId: String(pod._id), taskId: 'TASK-001' };
      await ok(giveBack('nova', await claim('nova', {}, COPY)));
      expect(await known('nova', COPY)).toEqual([{ ...mine, claimNumber: 1, over: 'own' }]);
      expect(await claim('nova', {}, COPY)).toBe(2);
      expect(await known('nova', COPY)).toEqual([{ ...mine, claimNumber: 2 }]);
      await ok(giveBack('nova', 2));
      expect(await claim('orion')).toBe(3);
      expect(await known('nova', COPY)).toEqual([{ ...mine, claimNumber: 2 }]);
      await ok(as('orion', 'patch', '', { status: 'blocked', claimNumber: 3 }));
      expect(await known('nova', COPY)).toEqual([{ ...mine, claimNumber: 2, over: 'later' }]);
      await ok(as('orion', 'patch', '', { status: 'pending', claimNumber: 3 }));
      expect(await known('nova', COPY)).toEqual([{ ...mine, claimNumber: 2, over: 'later' }]);
    });

    test('hears that a person has the task after it', async () => {
      const mine = { podId: String(pod._id), taskId: 'TASK-001', claimNumber: await claim('nova', {}, COPY) };
      await ok(giveBack('nova', 1));
      await ok(person('patch', '', { status: 'claimed' }));
      expect(await known('nova', COPY)).toEqual([{ ...mine, over: 'later' }]);
      // The person puts it back with new notes. They aren't this copy's to replace.
      await ok(person('patch', '', { status: 'pending', notes: 'what I found' }));
      expect(await known('nova', COPY)).toEqual([{ ...mine, over: 'later' }]);
      await refused(() => as('nova', 'patch', '', { notes: 'half', claimNumber: 1 }));
    });

    // The server can't tell the two apart without the number: the finisher may correct
    // what it handed in, and both are the finisher.
    describe('and whose newer copy finished the task', () => {
      let mine;
      beforeEach(async () => {
        await claim('nova', {}, COPY);
        await ok(finish('nova', await claim('nova', {}, OTHER), 'the answer'));
        [mine] = await known('nova', COPY);
      });

      test('hears that somebody had the task after it', async () => {
        expect(mine).toMatchObject({ claimNumber: 1, over: 'later' });
        expect(await known('nova', OTHER)).toMatchObject([{ claimNumber: 2, over: 'own' }]);
      });

      test.each([
        ['its result', { notes: 'half an answer' }],
        ['its pull request', { prUrl: 'https://github.com/example/repo/pull/1' }],
        ['its assignee', { assignee: 'orion' }],
        ['its state', { status: 'pending' }],
        ['nothing, since it is done already', { status: 'done' }],
      ])('changes nothing with its number: %s', async (_what, change) => {
        const body = await refused(() => as('nova', 'patch', '', { ...change, claimNumber: mine.claimNumber }));
        expect(body.error).toContain('Your claim on TASK-001 is over, and the task is done now.');
      });

      test('and the newer copy may send its finish again', async () => {
        const before = await row();
        await ok(as('nova', 'patch', '', { status: 'done', claimNumber: 2 }));
        expect(await row()).toEqual(before);
      });

      test('can still have the work done again, with a reason and no number', async () => {
        await ok(as('nova', 'patch', '', { status: 'pending', reopenReason: 'one case is missing' }));
        expect(await row()).toMatchObject({ status: 'pending' });
      });
    });

    test('keeps its number while it marks the task blocked', async () => {
      await ok(as('nova', 'patch', '', { status: 'blocked', claimNumber: await claim('nova', {}, COPY) }));
      expect(await known('nova', COPY)).toEqual([{ podId: String(pod._id), taskId: 'TASK-001', claimNumber: 1 }]);
    });

    // Without its number, its tools would finish the task as the creator, over the other's work.
    test('still has its number after a person gave the task to another agent', async () => {
      await setRow({ createdByUserId: ids.nova });
      await claim('nova', {}, COPY);
      await ok(person('patch', '', { assignee: 'orion' }));
      await claim('orion');
      const [{ claimNumber }] = await known('nova', COPY);
      await refused(() => finish('nova', claimNumber));
    });

    test('is found by the index on the copy', async () => {
      await claim('nova', {}, COPY);
      const find = jest.spyOn(Task, 'find');
      await known('nova', COPY);
      const [filter] = find.mock.calls[0];
      find.mockRestore();
      const { queryPlanner } = await Task.find(filter).explain('queryPlanner');
      expect(JSON.stringify(queryPlanner.winningPlan)).toContain('"indexName":"claims_by_copy"');
    });

    test('still hears about a claim that ran out and was taken over', async () => {
      await claim('nova', {}, COPY);
      await runOut();
      await claim('orion');
      expect(await known('nova', COPY)).toEqual([{ podId: String(pod._id), taskId: 'TASK-001', claimNumber: 1 }]);
    });

    // What outsiders write can reach the pod, so an agent's token is held to fewer routes.
    test('gets it back in a pod with a grant that outsiders can write through', async () => {
      const connection = await Integration.create({
        type: 'hosted-mcp', scope: 'user', status: 'connected', createdBy: ana._id,
        config: { entryId: 'linear', intake: 'oauth', credentialRef: 'claim-number-ref' },
      });
      await RoomGrant.create({
        grantId: 'claim-number-grant', connectionId: String(connection._id), installationId: 'claim-number',
        target: { kind: 'pod', id: String(pod._id) }, audience: [String(ana._id)], tools: ['linear.list_issues'],
        writeMode: 'read', expiresAt: new Date(Date.now() + 60 * MINUTE), brokerId: GRANT_BROKER_ID,
      });
      expect(await podsWithOutsiderWritableGrants([String(pod._id)])).toEqual(new Set([String(pod._id)]));
      await claim('nova', {}, COPY);
      const [{ claimNumber }] = await known('nova', COPY);
      await ok(finish('nova', claimNumber, 'the answer'));
      expect(await row()).toMatchObject({ status: 'done', result: 'the answer' });
    });

    test('is asked who it is', async () => {
      const ask = (token, copy) => request(app).get('/api/v1/tasks/claim-numbers')
        .set('Authorization', `Bearer ${token}`).set('X-Commonly-Copy', copy);
      expect((await ask('cm_agent_nova', 'short')).status).toBe(400);
      expect((await ask(generateTestToken(ana._id), COPY)).status).toBe(403);
    });

    test('its id is in no answer', async () => {
      const claimed = await as('nova', 'post', '/claim', { claimNumbers: true }, COPY);
      const board = await request(app).get(`/api/v1/tasks/${pod._id}`).set('Authorization', 'Bearer cm_agent_orion').expect(200);
      for (const body of [claimed.body, board.body]) {
        expect(JSON.stringify(body)).toContain('"claimNumber":1');
        expect(JSON.stringify(body)).not.toMatch(/c0b1a8c2|claimCopies|claimNumbered|claimEnded/);
      }
    });
  });
});
