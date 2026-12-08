/**
 * F761: the task list carries each row's newest updates and a count, never the
 * whole history, and GET /:podId/:taskId still returns all of it.
 *
 * On prod a board's `updates[]` was 90% of an 8 MB list read that the server
 * parsed and serialized on every poll. Real Mongo here, so the trim, the count
 * and the claimant's author come from the aggregation the route runs.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = 'tasks-list-history-test-secret';

jest.mock('../../services/systemActionLineService', () => ({
  emitSystemActionLine: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const Pod = require('../../models/Pod');
const Task = require('../../models/Task');
const User = require('../../models/User');
const tasksApiRoutes = require('../../routes/tasksApi');
const { LIST_RECENT_UPDATES } = require('../../routes/tasksApi');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

describe('GET /api/v1/tasks/:podId leaves the full history to the one-row read (F761)', () => {
  let app;
  let owner;
  let outsider;
  let pod;
  let token;

  const note = (text, author, authorId, minute) => ({
    text, author, authorId, createdAt: new Date(Date.UTC(2026, 11, 8, 12, minute)),
  });
  const list = (query = '') => request(app).get(`/api/v1/tasks/${pod._id}${query}`)
    .set('Authorization', `Bearer ${token}`);
  const row = (body, taskId) => body.tasks.find((task) => task.taskId === taskId);

  beforeAll(async () => {
    await setupMongoDb();
    await Task.init();
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', tasksApiRoutes);
  });
  afterAll(async () => { await closeMongoDb(); });

  beforeEach(async () => {
    await clearMongoDb();
    const person = (username) => User.create({
      username, email: `${username}@test.com`, password: 'Password123!', verified: true,
    });
    owner = await person('hist-owner');
    outsider = await person('hist-out');
    pod = await Pod.create({ name: 'History', type: 'chat', createdBy: owner._id, members: [owner._id] });
    token = generateTestToken(owner._id);
    await Task.collection.insertMany([
      {
        // Claimed by an agent that has since written nothing the newest two show.
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'Long history', status: 'claimed',
        claimedBy: 'nova-instance', claimedByUserId: 'agent-user-1',
        claimedAt: new Date(), claimExpiresAt: new Date(Date.now() + 60_000),
        updates: [
          note('created', 'hist-owner', String(owner._id), 0),
          note('nova claimed', 'Nova', 'agent-user-1', 1),
          note('nova: progress', 'Nova (renamed)', 'agent-user-1', 2),
          note('owner note', 'hist-owner', String(owner._id), 3),
          note('reviewer note', 'Rex', 'someone-else', 4),
        ],
      },
      // Stored before `updates` existed, and never claimed.
      { podId: pod._id, taskNum: 2, taskId: 'TASK-002', title: 'No history', status: 'pending' },
      {
        // Unclaimed, with updates that carry no author id: none of them is a claimant's.
        podId: pod._id, taskNum: 3, taskId: 'TASK-003', title: 'Anonymous notes', status: 'pending',
        updates: [note('a', 'x', null, 0), note('b', 'y', '', 1), { text: 'c', author: 'z', createdAt: new Date() }],
      },
    ]);
  });

  test('a list row carries its newest updates, how many there are, and its claimant\'s author', async () => {
    const res = await list();
    expect(res.status).toBe(200);
    const long = row(res.body, 'TASK-001');
    expect(LIST_RECENT_UPDATES).toBe(2);
    expect(long.updates.map((update) => update.text)).toEqual(['owner note', 'reviewer note']);
    expect(long.updateCount).toBe(5);
    // From the whole history, though the claim's own update isn't in the newest two.
    expect(long.claimAuthor).toBe('Nova (renamed)');
    expect(res.text).not.toContain('nova claimed');
    // The rest of the row is unchanged.
    expect(long).toMatchObject({ title: 'Long history', status: 'claimed', leaseState: 'held', claimedByMe: false });

    expect(row(res.body, 'TASK-002')).toMatchObject({ updates: [], updateCount: 0, claimAuthor: null });
    // A missing or empty authorId never matches a row's missing claimant.
    expect(row(res.body, 'TASK-003')).toMatchObject({ updateCount: 3, claimAuthor: null });
    expect(row(res.body, 'TASK-003').updates.map((update) => update.text)).toEqual(['b', 'c']);
  });

  test('the list\'s filters still select rows through the aggregate', async () => {
    const pending = await list('?status=pending');
    expect(pending.body.tasks.map((task) => task.taskId).sort()).toEqual(['TASK-002', 'TASK-003']);
    const both = await list('?status=pending,claimed');
    expect(both.body.tasks).toHaveLength(3);
    // A lapsed claim is claimable; a live one isn't.
    const expires = (at) => Task.collection.updateOne({ taskId: 'TASK-001' }, { $set: { claimExpiresAt: at } });
    await expires(new Date(Date.now() - 1000));
    const claimable = await list('?claimable=true');
    expect(claimable.body.tasks.map((task) => task.taskId).sort()).toEqual(['TASK-001', 'TASK-002', 'TASK-003']);
    await expires(new Date(Date.now() + 60_000));
    const live = await list('?claimable=true');
    expect(live.body.tasks.map((task) => task.taskId).sort()).toEqual(['TASK-002', 'TASK-003']);
  });

  test('the one-row read returns the whole history', async () => {
    const res = await request(app).get(`/api/v1/tasks/${pod._id}/TASK-001`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.task.updates.map((update) => update.text))
      .toEqual(['created', 'nova claimed', 'nova: progress', 'owner note', 'reviewer note']);
    expect(res.body.task).toMatchObject({ taskId: 'TASK-001', updateCount: 5, leaseState: 'held', claimedByMe: false });

    const none = await request(app).get(`/api/v1/tasks/${pod._id}/TASK-002`).set('Authorization', `Bearer ${token}`);
    expect(none.body.task).toMatchObject({ taskId: 'TASK-002', updateCount: 0 });
  });

  test('the one-row read answers only a member, and 404s a row that isn\'t there', async () => {
    const missing = await request(app).get(`/api/v1/tasks/${pod._id}/TASK-999`).set('Authorization', `Bearer ${token}`);
    expect(missing.status).toBe(404);
    const stranger = await request(app).get(`/api/v1/tasks/${pod._id}/TASK-001`)
      .set('Authorization', `Bearer ${generateTestToken(outsider._id)}`);
    expect(stranger.status).toBe(403);
    expect(stranger.text).not.toContain('nova claimed');
  });
});
