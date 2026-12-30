/**
 * F843: finishing a task with notes used to replace the task's notes, which are
 * the request: what was asked was gone as soon as somebody answered it. A result
 * has its own field now. Published clients still send it as `notes`.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-result-test-secret';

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
const { hash } = require('../../utils/secret');
const { LIST_RECENT_UPDATES } = require('../../utils/taskRowHistory');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const ASK = 'Find out why the export drops rows. Start from the CSV in the pod.';
const ANSWER = 'The writer closes early. Fixed, with a test.';

describe('the result of a task', () => {
  let app;
  let pod;
  let ana;
  let scout;

  const bearer = { agent: () => 'cm_agent_scout', person: () => generateTestToken(ana._id) };
  const as = (who, method, path, body = {}) => request(app)[method](`/api/v1/tasks/${pod._id}${path}`)
    .set('Authorization', `Bearer ${bearer[who]()}`).send(body);
  const row = () => Task.findOne({ podId: pod._id, taskId: 'TASK-001' }).lean();
  const history = async () => (await row()).updates.map((u) => u.text);
  const text = (task) => ({ status: task.status, notes: task.notes, result: task.result });

  const finishes = [
    ['/complete', (who, body = { notes: ANSWER }) => as(who, 'post', '/TASK-001/complete', body)],
    ['PATCH', (who, body = { notes: ANSWER }) => as(who, 'patch', '/TASK-001', { status: 'done', ...body })],
  ];
  const [[, complete]] = finishes;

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
    scout = await User.create({
      username: 'scout', email: 'scout@agents.commonly.local', password: 'x', verified: true, isBot: true, botType: 'agent',
      botMetadata: { agentName: 'scout', instanceId: 'default', displayName: 'scout', ownerUserId: String(ana._id) },
      agentRuntimeTokens: [{ tokenHash: hash('cm_agent_scout'), label: 'test', createdAt: new Date() }],
    });
    pod = await Pod.create({ name: 'Shared', type: 'team', createdBy: ana._id, members: [ana._id, scout._id] });
    await AgentInstallation.create({
      agentName: 'scout', instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: ana._id,
    });
    await Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the export', status: 'pending', assignee: 'scout',
      source: 'human', sourceRef: 'external:ticket:7', createdByUserId: String(ana._id), notes: ASK,
    });
  });

  describe.each(finishes)('finished through %s', (_path, finish) => {
    test.each(['agent', 'person'])('by an %s: the request stays, and the result is beside it', async (who) => {
      if (who === 'agent') expect((await as('agent', 'post', '/TASK-001/claim')).status).toBe(200);
      const res = await finish(who);
      expect(res.status).toBe(200);
      const both = { status: 'done', notes: ASK, result: ANSWER };
      expect(text(res.body.task)).toEqual(both);
      expect(text(await row())).toEqual(both);
      const [listed] = (await as('person', 'get', '')).body.tasks;
      expect(text(listed)).toEqual(both);
      expect(text((await as('person', 'get', '/TASK-001')).body.task)).toEqual(both);
    });

    test('with nothing to say, it has no result', async () => {
      expect((await finish('agent', {})).status).toBe(200);
      expect(text(await row())).toEqual({ status: 'done', notes: ASK, result: null });
    });
  });

  test('notes sent to a finished task change its result, and the one before stays in the history', async () => {
    await complete('agent');
    const res = await as('agent', 'patch', '/TASK-001', { notes: 'Fixed in 2.1.' });
    expect(text(res.body.task)).toEqual({ status: 'done', notes: ASK, result: 'Fixed in 2.1.' });
    // Finishing it again is the same edit.
    await as('agent', 'patch', '/TASK-001', { status: 'done', notes: 'Fixed in 2.2.' });
    expect(text(await row())).toEqual({ status: 'done', notes: ASK, result: 'Fixed in 2.2.' });
    const lines = [
      `Previous result:\n${ANSWER}`, 'scout updated: result updated',
      'Previous result:\nFixed in 2.1.', 'scout updated: result updated',
    ];
    expect((await history()).slice(-4)).toEqual(lines);
    // The same result sent again adds nothing.
    expect((await as('agent', 'patch', '/TASK-001', { status: 'done', notes: 'Fixed in 2.2.' })).status).toBe(200);
    expect((await history()).slice(-4)).toEqual(lines);
  });

  test('notes sent to an unfinished task are still the request', async () => {
    const res = await as('person', 'patch', '/TASK-001', { notes: 'Only the CSV export.' });
    expect(text(res.body.task)).toEqual({ status: 'pending', notes: 'Only the CSV export.', result: null });
  });

  describe('when the work is to be done again', () => {
    beforeEach(async () => { await complete('agent'); });

    const inHistory = `Previous result:\n${ANSWER}`;

    test.each([
      ['a person moves it back', () => as('person', 'patch', '/TASK-001', { status: 'pending' }), 'pending', ASK],
      ['a person starts it again', () => as('person', 'patch', '/TASK-001', { status: 'claimed' }), 'claimed', ASK],
      ['the agent that finished it puts it back, with a new request', () => as('agent', 'patch', '/TASK-001', { status: 'pending', notes: 'Do the PDF too.' }), 'pending', 'Do the PDF too.'],
      ['a person sends the same request again', () => as('person', 'post', '', { title: 'the export', sourceRef: 'external:ticket:7' }), 'pending', ASK],
    ])('%s: the old result moves to the history', async (_what, reopen, status, notes) => {
      const res = await reopen();
      expect(res.status).toBe(200);
      expect(text(await row())).toEqual({ status, notes, result: null });
      expect((await history()).filter((line) => line.includes(ANSWER))).toEqual([inHistory]);
      // An answer carries the latest lines only, each with the id it is saved with.
      const lineIds = (task) => task.updates.slice(-LIST_RECENT_UPDATES).map((update) => String(update._id));
      expect(lineIds(res.body.task)).toEqual(lineIds(await row()));
      expect(res.body.task.updates).toHaveLength(LIST_RECENT_UPDATES);
    });

    test.each([
      ['a person moves it back', 'person', () => as('person', 'patch', '/TASK-001', { status: 'pending' })],
      ['its agent puts it back', 'agent', () => as('agent', 'patch', '/TASK-001', { status: 'pending' })],
      ['a person sends the same request again', 'person', () => as('person', 'post', '', { title: 'the export', sourceRef: 'external:ticket:7' })],
    ])('%s: every line this adds is by them', async (_what, _who, reopen) => {
      const before = (await row()).updates.length;
      expect((await reopen()).status).toBe(200);
      const added = (await row()).updates.slice(before);
      expect(added[0].text).toBe(inHistory);
      expect(added.length).toBeGreaterThan(1);
      expect(added.every((line) => line.authorId && line.authorId === added[added.length - 1].authorId)).toBe(true);
      expect(new Set(added.map((line) => line.author)).size).toBe(1);
    });

    test('a task finished before results had a place keeps its notes', async () => {
      await Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: { notes: ANSWER }, $unset: { result: '' } });
      expect((await as('person', 'post', '', { title: 'the export', sourceRef: 'external:ticket:7' })).status).toBe(200);
      expect(await row()).toMatchObject({ status: 'pending', notes: ANSWER });
      expect((await history()).filter((line) => line.startsWith('Previous result'))).toEqual([]);
    });
  });

  // The row changes between the check and the write.
  const justBeforeTheWrite = (change) => {
    const real = Task.findOneAndUpdate.bind(Task);
    let once = false;
    jest.spyOn(Task, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      if (once || filter.taskId !== 'TASK-001') return real(filter, update, options);
      once = true;
      return (async () => {
        await Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: { ...change, updatedAt: new Date() } });
        return real(filter, update, options);
      })();
    });
  };

  test('a new request that arrives as the task is finished replaces neither', async () => {
    justBeforeTheWrite({ status: 'done', result: ANSWER });
    const res = await as('person', 'patch', '/TASK-001', { notes: 'Only the CSV export.' });
    expect(res.status).toBe(409);
    expect(text(await row())).toEqual({ status: 'done', notes: ASK, result: ANSWER });
  });

  test('of two new results at the same moment, the second is refused', async () => {
    await complete('agent');
    justBeforeTheWrite({ result: 'Fixed in 2.1.' });
    const res = await as('person', 'patch', '/TASK-001', { status: 'done', notes: 'Fixed in 2.2.' });
    expect([res.status, (await row()).result]).toEqual([409, 'Fixed in 2.1.']);
  });

  test('a result that changes as the task goes back is not lost', async () => {
    await complete('agent');
    justBeforeTheWrite({ result: 'Fixed in 2.1.' });
    const res = await as('person', 'patch', '/TASK-001', { status: 'pending' });
    const after = await row();
    const kept = [after.result, ...after.updates.map((u) => u.text)].filter((t) => String(t).includes('Fixed in 2.1.'));
    expect([res.status, kept.length]).toEqual([409, 1]);
    expect(after.status).toBe('done');
  });
});
