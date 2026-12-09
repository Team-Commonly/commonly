/**
 * F762: a reader that needs a few columns asks for them with `?fields=` and
 * gets no history, and a write's response and its task_updated event carry a
 * row the way the list does: its newest updates and their count, never all.
 *
 * After F761 the worst prod board still read 1.2 MB on every header, inspector
 * and chat-card load, and a write on its longest row answered with 395 updates.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-row-fields-test-secret';

jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const tasksApiRoutes = require('../../routes/tasksApi');
const { bindSocketIO } = require('../../services/taskEventService');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

describe('task reads by field, and writes that answer with a list row (F762)', () => {
  let app;
  let owner;
  let outsider;
  let pod;
  let token;
  let emitted;

  const note = (text, author, authorId, minute) => ({
    text, author, authorId, createdAt: new Date(Date.UTC(2026, 11, 8, 12, minute)),
  });
  const get = (path) => request(app).get(`/api/v1/tasks/${pod._id}${path}`).set('Authorization', `Bearer ${token}`);
  const post = (path, body) => request(app).post(`/api/v1/tasks/${pod._id}${path}`)
    .set('Authorization', `Bearer ${token}`).send(body);

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', tasksApiRoutes);
    bindSocketIO({ to: () => ({ emit: (event, payload) => emitted.push({ event, payload }) }) });
  });
  afterAll(async () => {
    bindSocketIO(null);
    await closeMongoDb();
  });

  beforeEach(async () => {
    emitted = [];
    await clearMongoDb();
    const person = (username) => User.create({
      username, email: `${username}@test.com`, password: 'Password123!', verified: true,
    });
    owner = await person('fields-owner');
    outsider = await person('fields-out');
    pod = await Pod.create({ name: 'Fields', type: 'chat', createdBy: owner._id, members: [owner._id] });
    token = generateTestToken(owner._id);
    // Inserted raw, so the timestamps the write routes read are set here.
    const stamps = {
      createdAt: new Date(Date.UTC(2026, 11, 8, 11)), updatedAt: new Date(Date.UTC(2026, 11, 8, 12, 5)),
    };
    await Task.collection.insertMany([
      {
        ...stamps,
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'Long history', status: 'claimed', priority: 'P2',
        claimedBy: 'nova-instance', claimedByUserId: 'agent-user-1', sourceRef: 'onboarding:first-task',
        claimedAt: new Date(), claimExpiresAt: new Date(Date.now() + 60_000), watchers: [],
        updates: [
          note('created', 'fields-owner', String(owner._id), 0),
          note('nova claimed', 'Nova', 'agent-user-1', 1),
          note('nova: progress', 'Nova (renamed)', 'agent-user-1', 2),
          note('owner note', 'fields-owner', String(owner._id), 3),
          note('reviewer note', 'Rex', 'someone-else', 4),
        ],
      },
      {
        ...stamps, podId: pod._id, taskNum: 2, taskId: 'TASK-002',
        title: 'Urgent', status: 'pending', priority: 'P0', watchers: [],
      },
      {
        ...stamps, podId: pod._id, taskNum: 3, taskId: 'TASK-003',
        title: 'Done', status: 'done', priority: 'P2', watchers: [], completedAt: new Date(Date.UTC(2026, 11, 8, 12)),
      },
    ]);
  });

  test('the list returns just the fields asked for, in the board\'s order, and no history', async () => {
    const res = await get('?fields=title,status,sourceRef');
    expect(res.status).toBe(200);
    // P0 first, then by number, as the whole list sorts; a field the row lacks is left out.
    expect(res.body.tasks).toEqual([
      { title: 'Urgent', status: 'pending' },
      { title: 'Long history', status: 'claimed', sourceRef: 'onboarding:first-task' },
      { title: 'Done', status: 'done' },
    ]);
    expect(res.body.permissions).toMatchObject({ canWrite: true });
    expect(res.text).not.toContain('owner note');

    const claimed = await get('?status=claimed&fields=taskId,claimedBy');
    expect(claimed.body.tasks).toEqual([{ taskId: 'TASK-001', claimedBy: 'nova-instance' }]);
  });

  test('when a task was finished is a field, on the list and on one row (F781)', async () => {
    const list = await get('?status=done&fields=taskId,status,completedAt');
    expect(list.status).toBe(200);
    expect(list.body.tasks).toEqual([{ taskId: 'TASK-003', status: 'done', completedAt: '2026-12-08T12:00:00.000Z' }]);
    const one = await get('/TASK-003?fields=completedAt');
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ task: { completedAt: '2026-12-08T12:00:00.000Z' } });
  });

  test('an unknown field is refused with the list of fields, and the history is never a field', async () => {
    const updates = await get('?fields=title,updates');
    expect(updates.status).toBe(400);
    expect(updates.body.error).toContain('updates');
    expect(updates.body.error).toContain('taskId, taskNum, title, status');
    const proto = await get('?fields=__proto__');
    expect(proto.status).toBe(400);
    const one = await get('/TASK-001?fields=notes');
    expect(one.status).toBe(400);
  });

  test('without fields, or with a value that isn\'t one string, the list is the whole row', async () => {
    for (const query of ['', '?fields=', '?fields=,', '?fields=%20,%20', '?fields=title&fields=status']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await get(query);
      expect(res.status).toBe(200);
      expect(res.body.tasks.find((task) => task.taskId === 'TASK-001'))
        .toMatchObject({ updateCount: 5, title: 'Long history' });
    }
  });

  test('the one-row read returns just the fields asked for, to a member, and 404s a missing row', async () => {
    const res = await get('/TASK-001?fields=title,status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ task: { title: 'Long history', status: 'claimed' } });
    expect((await get('/TASK-999?fields=title')).status).toBe(404);
    const stranger = await request(app).get(`/api/v1/tasks/${pod._id}/TASK-001?fields=title`)
      .set('Authorization', `Bearer ${generateTestToken(outsider._id)}`);
    expect(stranger.status).toBe(403);
    expect(stranger.text).not.toContain('Long history');
  });

  test('a write answers with the newest updates and their count, and so does its socket event', async () => {
    const res = await post('/TASK-001/updates', { text: 'one more' });
    expect(res.status).toBe(200);
    expect(res.body.task.updates.map((update) => update.text)).toEqual(['reviewer note', 'one more']);
    expect(res.body.task).toMatchObject({ taskId: 'TASK-001', updateCount: 6, claimAuthor: 'Nova (renamed)' });
    expect(res.text).not.toContain('nova claimed');

    const events = emitted.filter((item) => item.event === 'task_updated');
    expect(events.length).toBeGreaterThan(0);
    events.forEach(({ payload }) => {
      expect(payload.task.updates.length).toBeLessThanOrEqual(2);
      expect(JSON.stringify(payload)).not.toContain('nova claimed');
    });
    expect(events.at(-1).payload.task).toMatchObject({ taskId: 'TASK-001', updateCount: 6 });

    // The stored row keeps every update.
    const full = await get('/TASK-001');
    expect(full.body.task.updates).toHaveLength(6);
  });

  test('a write that changes no update still answers with a trimmed row', async () => {
    const res = await post('/TASK-001/watch', { following: true });
    expect(res.status).toBe(200);
    expect(res.body.task).toMatchObject({ taskId: 'TASK-001', updateCount: 5, claimAuthor: 'Nova (renamed)' });
    expect(res.body.task.updates.map((update) => update.text)).toEqual(['owner note', 'reviewer note']);
    expect(emitted.at(-1).payload.task.updates).toHaveLength(2);
  });
});
