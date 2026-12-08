/**
 * F687: a hand-back's history. GET /api/pods/:podId/hand-backs?ids=&chain=1
 * returns the records asked for plus every attempt chained to them by
 * `supersedes` (earlier attempts and later redos), so the shell can show the
 * whole run: asked, plan ruled, handed back, ruled, redo.
 *
 * The chain never leaves the pod the read is for, runs behind the same
 * DMService.canViewPod gate as the plain read, and stops after a fixed number
 * of steps. Real Mongo; the hand_backs table is the shipped migration on pg-mem.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const repo = require('../../repositories/handBackRepository');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// 0041 (F765) adds the work snapshot columns the hand-back writes clear.
const MIGRATION = ['0029_hand_backs.sql', '0041_hand_back_work_snapshot.sql']
  .map((file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8')).join('\n');

describe('hand-back history chain (F687)', () => {
  let app;
  let seq = 0;
  // Card-less plans older than the card-post grace window are undone on read,
  // so fixture rows are stamped now, a few milliseconds apart.
  let clock = Date.now();

  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(MIGRATION);
    app = express();
    app.use(express.json());
    app.use('/api/pods', require('../../routes/handBacks').podHandBacksRouter);
  });
  afterAll(async () => { await closeMongoDb(); });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
    jest.restoreAllMocks();
  });

  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({ username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused', ...extra });
  };
  const bot = async (name, botMetadata) => {
    seq += 1;
    return User.create({
      username: `bot${seq}${name}`, email: `bot${seq}${name}@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName: name, instanceId: 'default', ...botMetadata },
    });
  };
  const tokenFor = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);

  /** alice owns claude; bob reviews; both pods hold alice and bob. */
  const twoPods = async () => {
    const alice = await person('alice', { displayName: 'Alice Wu' });
    const bob = await person('bob');
    const claude = await bot('claude-code', { displayName: 'Scribe' });
    const pod = await Pod.create({
      name: `Team ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude._id],
    });
    const other = await Pod.create({
      name: `Other ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude._id],
    });
    return {
      alice, bob, claude, pod, other,
    };
  };

  const attempt = async (team, { podId = team.pod._id, supersedes = null, text = 'Fix it' } = {}) => {
    clock += 10;
    const id = crypto.randomUUID();
    await repo.insertPlan({
      id, podId: String(podId), threadRootId: null, taskId: null,
      authorAgentUserId: String(team.claude._id), agentName: 'claude-code', instanceId: 'default',
      ownerInstalledBy: String(team.alice._id), ownerUserId: null,
      asked: { text, requesterUserId: String(team.alice._id), provenance: 'owner' },
      reviewerUserId: String(team.bob._id), plan: { text: `Plan ${id}` }, next: null, supersedes, now: new Date(clock),
    });
    return id;
  };
  const read = (team, user, query) => request(app).get(`/api/pods/${team.pod._id}/hand-backs`)
    .query(query).set('Authorization', `Bearer ${tokenFor(user)}`);
  const ids = (res) => res.body.handBacks.map((record) => record.id).sort();

  test('chain=1 adds the earlier attempts and the later redos of the records asked for', async () => {
    const team = await twoPods();
    const first = await attempt(team);
    const second = await attempt(team, { supersedes: first });
    const third = await attempt(team, { supersedes: second });
    const unrelated = await attempt(team, { text: 'Something else' });

    const fromNewest = await read(team, team.bob, { ids: third, chain: '1' }).expect(200);
    expect(ids(fromNewest)).toEqual([first, second, third].sort());
    const fromOldest = await read(team, team.bob, { ids: first, chain: '1' }).expect(200);
    expect(ids(fromOldest)).toEqual([first, second, third].sort());
    expect(ids(fromOldest)).not.toContain(unrelated);

    // Without chain=1 the read is unchanged: only the ids asked for.
    const plain = await read(team, team.bob, { ids: third }).expect(200);
    expect(ids(plain)).toEqual([third]);
  });

  test('a fork (two redos of one attempt) comes back whole, asked from either branch', async () => {
    const team = await twoPods();
    const first = await attempt(team);
    const left = await attempt(team, { supersedes: first });
    const right = await attempt(team, { supersedes: first });
    const leftRedo = await attempt(team, { supersedes: left });
    const all = [first, left, right, leftRedo].sort();
    expect(ids(await read(team, team.bob, { ids: leftRedo, chain: '1' }).expect(200))).toEqual(all);
    expect(ids(await read(team, team.bob, { ids: right, chain: '1' }).expect(200))).toEqual(all);
  });

  test('more than 100 direct redos of one attempt all come back, inside the record cap', async () => {
    const team = await twoPods();
    const first = await attempt(team);
    const redos = [];
    for (let i = 0; i < 101; i += 1) redos.push(await attempt(team, { supersedes: first }));
    const res = await read(team, team.bob, { ids: first, chain: '1' }).expect(200);
    expect(res.body.handBacks).toHaveLength(102);
    expect(ids(res)).toEqual([first, ...redos].sort());
  });

  test('a supersedes link into another pod is never followed, in either direction', async () => {
    const team = await twoPods();
    // Both records exist and the reader is a member of both pods: the chain
    // still stays in the pod the read is for.
    const elsewhere = await attempt(team, { podId: team.other._id, text: 'Other pod secret' });
    const here = await attempt(team, { supersedes: elsewhere });
    const laterElsewhere = await attempt(team, { podId: team.other._id, supersedes: here, text: 'Other pod redo' });

    const res = await read(team, team.alice, { ids: here, chain: '1' }).expect(200);
    expect(ids(res)).toEqual([here]);
    expect(JSON.stringify(res.body)).not.toContain('Other pod');
    expect(ids(res)).not.toContain(elsewhere);
    expect(ids(res)).not.toContain(laterElsewhere);
    // Asking for the other pod's record by id from this pod finds nothing.
    const direct = await read(team, team.alice, { ids: elsewhere, chain: '1' }).expect(200);
    expect(direct.body.handBacks).toEqual([]);
  });

  test('a non-member gets 404 with chain=1, and no record text', async () => {
    const team = await twoPods();
    const first = await attempt(team);
    const second = await attempt(team, { supersedes: first });
    const outsider = await person('outsider');
    const res = await read(team, outsider, { ids: second, chain: '1' });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('Fix it');
  });

  test('the chain stops after a fixed number of steps, and a cycle ends', async () => {
    const team = await twoPods();
    const chain = [];
    for (let i = 0; i < 26; i += 1) {
      chain.push(await attempt(team, { supersedes: chain[chain.length - 1] || null }));
    }
    const newest = chain[chain.length - 1];
    const res = await read(team, team.bob, { ids: newest, chain: '1' }).expect(200);
    // The record asked for plus at most 20 steps back.
    expect(res.body.handBacks).toHaveLength(21);
    expect(ids(res)).toEqual(chain.slice(-21).sort());
    expect(ids(res)).not.toContain(chain[0]);

    // Two rows that supersede each other (only reachable by a bad write) end the walk.
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    for (const [id, supersedes] of [[a, b], [b, a]]) {
      clock += 10;
      await repo.insertPlan({
        id, podId: String(team.pod._id), threadRootId: null, taskId: null,
        authorAgentUserId: String(team.claude._id), agentName: 'claude-code', instanceId: 'default',
        ownerInstalledBy: String(team.alice._id), ownerUserId: null,
        asked: { text: 'Loop', requesterUserId: String(team.alice._id), provenance: 'owner' },
        reviewerUserId: String(team.bob._id), plan: { text: 'Loop' }, next: null, supersedes, now: new Date(clock),
      });
    }
    const loop = await read(team, team.bob, { ids: a, chain: '1' }).expect(200);
    expect(ids(loop)).toEqual([a, b].sort());
  });

  test('names carries the label people read for each actor; people keeps the handle', async () => {
    const team = await twoPods();
    const first = await attempt(team);
    await repo.transition({
      id: first, from: 'plan_sent', to: 'withdrawn',
      set: { withdrawn_at: new Date(), withdrawn_by: { kind: 'owner', userId: String(team.alice._id) } },
      now: new Date(),
    });
    const res = await read(team, team.bob, { ids: first, chain: '1' }).expect(200);
    expect(res.body.names).toMatchObject({
      [String(team.alice._id)]: 'Alice Wu',
      [String(team.bob._id)]: team.bob.username,
      // The agent's curated label, never its runtime agentName.
      [String(team.claude._id)]: 'Scribe',
    });
    expect(res.body.people[String(team.alice._id)]).toBe(team.alice.username);
  });
});
