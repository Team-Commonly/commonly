/**
 * F845. Two tasks created at the same moment read the same next number. The
 * unique index lets one in, and the other has to take a fresh number rather than
 * fail. The real route, over an in-memory Mongo.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-create-together-test-secret';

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
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

describe('tasks created at the same moment', () => {
  let app;
  let pod;
  let ana;
  let bo;

  const create = (who, body) => request(app).post(`/api/v1/tasks/${pod._id}`)
    .set('Authorization', `Bearer ${generateTestToken(who._id)}`).send(body);
  const saved = () => Task.find({ podId: pod._id }).sort({ taskNum: 1 }).lean();
  const numbers = (count) => Array.from({ length: count }, (_, i) => i + 1);

  // Every create waits here until `count` of them have picked a number.
  const createInStep = (count) => {
    const real = Task.create.bind(Task);
    let waiting = 0;
    let go;
    const together = new Promise((resolve) => { go = resolve; });
    return jest.spyOn(Task, 'create').mockImplementation(async (doc) => {
      waiting += 1;
      if (waiting === count) go();
      await together;
      return real(doc);
    });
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
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('20 pairs: all 40 are saved, and all 40 numbers are different', async () => {
    const statuses = [];
    for (let i = 0; i < 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const pair = await Promise.all([create(ana, { title: `ana ${i}` }), create(bo, { title: `bo ${i}` })]);
      statuses.push(...pair.map((res) => res.status));
    }
    expect(statuses).toEqual(Array(40).fill(201));
    const rows = await saved();
    expect(rows.map((row) => row.taskNum)).toEqual(numbers(40));
    expect(new Set(rows.map((row) => row.taskId)).size).toBe(40);
    expect(new Set(rows.map((row) => row.title)).size).toBe(40);
  });

  test('two that picked the same number: the answers and the board agree on who got which', async () => {
    const create2 = createInStep(2);
    const answers = await Promise.all([create(ana, { title: 'for ana' }), create(bo, { title: 'for bo' })]);
    expect(answers.map((res) => res.status)).toEqual([201, 201]);
    expect(create2).toHaveBeenCalledTimes(3);
    const rows = await saved();
    expect(rows.map((row) => row.taskId)).toEqual(['TASK-001', 'TASK-002']);
    const onBoard = Object.fromEntries(rows.map((row) => [row.title, row.taskId]));
    answers.forEach((res) => expect(onBoard[res.body.task.title]).toBe(res.body.task.taskId));
    rows.forEach((row) => expect(row.updates).toHaveLength(1));
  });

  test('the same ask twice from one source is still one task, and the other answer says it exists', async () => {
    createInStep(2);
    const ask = { title: 'fix the login', source: 'import', sourceRef: 'external:7' };
    const answers = await Promise.all([create(ana, ask), create(bo, ask)]);
    expect(answers.map((res) => res.status).sort()).toEqual([200, 201]);
    expect(answers.find((res) => res.status === 200).body).toMatchObject({ alreadyExists: true, task: { taskId: 'TASK-001' } });
    expect(await saved()).toHaveLength(1);
  });

  test('it gives up after 5 numbers', async () => {
    const real = Task.create.bind(Task);
    const spy = jest.spyOn(Task, 'create').mockImplementation(async (doc) => {
      // Somebody else takes each number first.
      await Task.collection.insertOne({ podId: pod._id, taskId: doc.taskId, taskNum: doc.taskNum, title: 'first' });
      return real(doc);
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await create(ana, { title: 'unlucky' });
    expect([res.status, spy.mock.calls.length]).toEqual([500, 5]);
    expect((await saved()).some((row) => row.title === 'unlucky')).toBe(false);
  });

  test('any other failure is not tried again', async () => {
    const spy = jest.spyOn(Task, 'create').mockRejectedValue(new Error('no database'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect([(await create(ana, { title: 'x' })).status, spy.mock.calls.length]).toEqual([500, 1]);
  });
});
