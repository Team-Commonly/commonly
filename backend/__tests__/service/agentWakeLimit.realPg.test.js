/**
 * The wake limit across servers (ADR-018 D6.6), on real Postgres
 * (0052_agent_wake_limits.sql): the check and the count are one step in the
 * database. A second copy of the store stands in for the second server, so
 * nothing the first keeps in memory can help it.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockDb.pool.query(...args) } }));

const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const wakeLimitRows = require('../../repositories/agentWakeLimitRepository');

const { emptyPodWakes } = require('../../services/agentWakeLimit');
const first = require('../../services/agentWakeLimitStore');

const secondServer = () => {
  let copy;
  jest.isolateModules(() => {
    // The same models, its own memory. Both read and write the one database.
    jest.doMock('../../models/Pod', () => Pod);
    jest.doMock('../../models/User', () => User);
    // eslint-disable-next-line global-require
    copy = require('../../services/agentWakeLimitStore');
  });
  return copy;
};

const MIGRATION = fs.readFileSync(path.join(__dirname, '../../config/migrations/0052_agent_wake_limits.sql'), 'utf8');
const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

const id = () => String(new mongoose.Types.ObjectId());
const seat = (agentName) => ({ agentName, instanceId: 'default' });

real('the wake limit, saved', () => {
  let database;
  let podId;
  let second;
  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
    // Where the table is there already, it does nothing.
    await database.pool.query(MIGRATION);
  }, 60000);
  afterAll(async () => {
    await closeMongoDb();
    if (database) await database.close();
  });
  beforeEach(async () => {
    await clearMongoDb();
    await database.pool.query('DELETE FROM agent_wake_limits');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    second = secondServer();
    podId = id();
  });
  afterEach(() => jest.restoreAllMocks());

  const saved = async () => (await wakeLimitRows.findRow(podId)).state;
  const ago = (ms) => new Date(Date.now() - ms);

  const wake = (server, from, to, kind = 'addressed') => server.admitWake({
    podId, id: id(), from: seat(from), to: seat(to), kind,
  });

  // Neither server's write goes to the database before both have read the count and
  // decided. The rev is the last value of the write; the same one means the same count.
  const bothDecide = async (one, other) => {
    const { pool } = database;
    const waiting = [];
    const revs = [];
    mockDb.pool = {
      query: async (sql, values) => {
        if (sql.startsWith('UPDATE agent_wake_limits SET since') && revs.length < 2) {
          revs.push(values[values.length - 1]);
          await new Promise((resolve) => {
            waiting.push(resolve);
            if (waiting.length === 2) waiting.forEach((go) => go());
          });
        }
        return pool.query(sql, values);
      },
    };
    try {
      const answers = await Promise.all([one(), other()]);
      expect(revs).toHaveLength(2);
      expect(revs[0]).toBe(revs[1]);
      return answers;
    } finally {
      mockDb.pool = pool;
    }
  };

  it('really has two servers', () => expect(second.admitWake).not.toBe(first.admitWake));

  it('gives the last place of a pair to one of two servers', async () => {
    await wake(first, 'a', 'b');
    await wake(second, 'a', 'b');
    await wake(first, 'a', 'b');
    const both = await bothDecide(() => wake(first, 'a', 'b'), () => wake(second, 'a', 'b'));
    expect(both.filter((held) => held === null)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ limit: 'pair', began: true });
  });

  it('gives the last place of a pod to one of two pairs', async () => {
    for (let i = 0; i < 11; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await wake(i % 2 ? first : second, `a${i}`, `b${i}`)).toBeNull();
    }
    const both = await bothDecide(() => wake(first, 'x', 'y'), () => wake(second, 'p', 'q'));
    expect(both.filter((held) => held === null)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ limit: 'pod' });
  });

  it('keeps to four and twelve under thirty wakes at once, on a pod with no row yet', async () => {
    const answers = await Promise.all(Array.from({ length: 30 }, (_, i) => (
      wake(i % 2 ? first : second, `a${i % 5}`, 'b')
    )));
    expect(answers.filter((held) => held === null)).toHaveLength(12);
    const row = await saved();
    expect(row.pod.recent).toHaveLength(12);
    row.pairs.forEach((pair) => expect(pair.recent.length).toBeLessThanOrEqual(4));
  });

  it('goes on with the pod when one decision never hears from the database', async () => {
    jest.spyOn(database.pool, 'query').mockImplementationOnce(() => new Promise(() => {}));
    // Its time limit is a second here; every other timer is as it was.
    const realTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((run, ms, ...args) => (
      realTimeout(run, ms === first.TURN_MS ? 1000 : ms, ...args)));
    const lost = wake(first, 'a', 'b');
    const next = wake(first, 'c', 'd');
    await expect(lost).rejects.toThrow('got no answer');
    expect(await next).toBeNull();
    expect((await saved()).pod.recent).toHaveLength(1);
  });

  it.each([
    ['its pod has no row yet', async () => {}, 0],
    ['its pod has a row', () => wake(first, 'x', 'y'), 1],
  ])('counts nothing for a decision whose answer came too late, when %s', async (_name, before, counted) => {
    await before();
    const query = database.pool.query.bind(database.pool);
    let answer;
    const answered = new Promise((resolve) => { answer = resolve; });
    jest.spyOn(database.pool, 'query').mockImplementationOnce(async (...args) => {
      await answered;
      return query(...args);
    });
    const realTimeout = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((run, ms, ...args) => (
      realTimeout(run, ms === first.TURN_MS ? 1000 : ms, ...args)));
    await expect(wake(first, 'a', 'b')).rejects.toThrow('got no answer');
    answer();
    // Time enough for the late one to read, decide and save, if it did.
    await new Promise((resolve) => { realTimeout(resolve, 500); });
    expect((await wakeLimitRows.findRow(podId))?.state.pod.recent || []).toHaveLength(counted);
    expect(await wake(first, 'c', 'd')).toBeNull();
    expect((await saved()).pod.recent).toHaveLength(counted + 1);
  });

  it('sends what is held for an agent from one of two servers', async () => {
    // The pod has its row already, so both servers write over the same one.
    await wake(first, 'x', 'y');
    const rows = [{ id: id(), pair: 'a:default>b:default', free: false }, { id: id(), pair: 'c:default>b:default', free: false }];
    const both = await bothDecide(
      () => first.startRelease(podId, seat('b'), rows), () => second.startRelease(podId, seat('b'), rows),
    );
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(both.find(Boolean)).toMatchObject({ lead: rows[0].id, ids: rows.map((row) => row.id) });
    await first.endRelease(podId, both.find(Boolean));
    expect((await saved()).releases).toEqual([]);
  });

  it('is cleared for every pair when a person acts, whichever server hears it', async () => {
    for (let i = 0; i < 5; i += 1) await wake(first, 'a', 'b'); // eslint-disable-line no-await-in-loop
    expect(await wake(second, 'a', 'b')).toMatchObject({ limit: 'pair' });
    await second.clearWakeLimit(podId);
    expect(await wake(first, 'a', 'b')).toBeNull();
  });

  it('is not cleared a second time for a person whose act was already counted in', async () => {
    const other = id();
    await wake(first, 'a', 'b');
    const [{ since }] = await second.countedPods([podId, other]);
    await second.clearWakeLimit(podId);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    for (let i = 0; i < 4; i += 1) await wake(first, 'a', 'b'); // eslint-disable-line no-await-in-loop
    await second.clearWakeLimit(podId, since);
    expect(await wake(first, 'a', 'b')).toMatchObject({ limit: 'pair' });

    const [now, ...none] = await second.countedPods([podId, other]);
    expect(none).toEqual([]);
    expect(now.since.getTime()).toBeGreaterThan(since.getTime());
    await first.clearWakeLimit(podId, now.since);
    expect(await second.countedPods([podId])).toEqual([]);
    expect(await wake(first, 'a', 'b')).toBeNull();
  });

  it('writes nothing for a person in a pod where no agent woke another', async () => {
    await first.clearWakeLimit(podId);
    expect(await wakeLimitRows.findRow(podId)).toBeNull();
  });

  it('knows a private chat by its two agents, and an ordinary pod is none', async () => {
    const owner = await User.create({ username: 'olive', email: 'olive@example.test', password: 'x'.repeat(12) });
    const agents = await Promise.all(['a', 'b'].map((name) => User.create({
      username: name, email: `${name}@example.test`, password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: name, instanceId: 'Main' },
    })));
    const members = agents.map((agent) => agent._id);
    const chat = await Pod.create({ name: 'a and b', type: 'agent-dm', createdBy: owner._id, members });
    const team = await Pod.create({ name: 'team', type: 'chat', createdBy: owner._id, members: [owner._id, ...members] });
    for (const pod of [chat, team]) {
      // eslint-disable-next-line no-await-in-loop
      await first.admitWake({
        podId: pod._id, id: id(), from: seat('a'), to: seat('b'), kind: 'addressed',
      });
    }
    expect(await second.privateChatsOf(['a:main'])).toEqual([{ podId: String(chat._id), agents: ['a:main', 'b:main'] }]);
    expect(await second.privateChatsOf(['z:main'])).toEqual([]);
  });

  it('holds the eighth message in half an hour in a private chat, and not in a team pod', async () => {
    const owner = await User.create({ username: 'olive', email: 'olive@example.test', password: 'x'.repeat(12) });
    const agents = await Promise.all(['a', 'b'].map((name) => User.create({
      username: name, email: `${name}@example.test`, password: 'x'.repeat(12), isBot: true, botMetadata: { agentName: name },
    })));
    const members = agents.map((agent) => agent._id);
    const chat = await Pod.create({ name: 'a and b', type: 'agent-dm', createdBy: owner._id, members });
    const team = await Pod.create({ name: 'team', type: 'chat', createdBy: owner._id, members: [owner._id, ...members] });
    const eight = async (pod) => {
      const answers = [];
      for (let i = 0; i < 8; i += 1) {
        const [from, to] = i % 2 ? ['b', 'a'] : ['a', 'b'];
        // eslint-disable-next-line no-await-in-loop
        answers.push(await (i % 3 ? first : second).admitWake({
          podId: pod._id, id: id(), from: seat(from), to: seat(to), kind: 'addressed',
        }));
      }
      return answers.map((held) => held?.limit || null);
    };
    expect(await eight(chat)).toEqual([null, null, null, null, null, null, null, 'pod']);
    expect(await eight(team)).toEqual(Array(8).fill(null));
  });

  it('says what of the held wakes may go, without taking a place for it', async () => {
    for (let i = 0; i < 5; i += 1) await wake(first, 'a', 'b'); // eslint-disable-line no-await-in-loop
    const before = await wakeLimitRows.findRow(podId);
    const rows = ['a', 'c'].map((from) => ({ id: id(), pair: `${from}:default>b:default`, free: false }));
    expect(await second.nextRelease(podId, seat('b'), rows.slice(0, 1))).toBeNull();
    expect(await second.nextRelease(podId, seat('b'), rows)).toEqual([rows[1].id]);
    expect((await wakeLimitRows.findRow(podId)).rev).toBe(before.rev);
  });

  it('finds what a server began to send and never finished, once its minute is over', async () => {
    const rows = [{ id: id(), pair: 'a:default>b:default', free: false }];
    await first.startRelease(podId, seat('b'), rows);
    expect(await second.unfinishedReleases()).toEqual([]);
    const { rev, state } = await wakeLimitRows.findRow(podId);
    await wakeLimitRows.saveRow(podId, rev, { ...state, releases: [{ ...state.releases[0], at: ago(61_000) }] });
    expect(await second.unfinishedReleases()).toEqual([{ podId, target: 'b:default' }]);
    // The same event with the same parts, whatever is held by now.
    expect(await second.startRelease(podId, seat('b'), [])).toMatchObject({ lead: rows[0].id, ids: [rows[0].id] });
    expect(await first.unfinishedReleases()).toEqual([]);
  });

  const stopped = () => wakeLimitRows.insertRow(podId, {
    ...emptyPodWakes(),
    lineDue: true,
    pairs: [{
      key: 'a:default>b:default', recent: [], total: 0, waits: 5, stopped: true,
    }],
  }, []);
  const minuteLater = () => database.pool.query(
    'UPDATE agent_wake_limits SET line_at = $2 WHERE pod_id = $1', [podId, ago(61_000)],
  );

  it('owes the line again when it could not be posted, unless a person acted since', async () => {
    await stopped();
    await first.endLine(await first.takeLineDue(), null);
    const line = await second.takeLineDue();
    expect(line).toMatchObject({ podId });
    await second.clearWakeLimit(podId);
    await second.endLine(line, null);
    expect(await first.takeLineDue()).toBeNull();
  });

  it('does not count a line as told when a person acted while it was being posted', async () => {
    await stopped();
    const line = await first.takeLineDue();
    await second.clearWakeLimit(podId);
    await first.endLine(line, 'posted');
    expect((await saved()).told).toBe(false);
  });

  it("gives a pod's one line to one of two servers, and to the other when the first stops before posting it", async () => {
    await stopped();
    const lines = (await Promise.all([first.takeLineDue(), second.takeLineDue()])).filter(Boolean);
    expect(lines).toEqual([{
      podId, agents: ['a:default', 'b:default'], scope: 'pair', at: expect.any(Date),
    }]);
    expect(await second.takeLineDue()).toBeNull();
    await minuteLater();
    const again = await second.takeLineDue();
    expect(again).toMatchObject({ podId });
    await second.endLine(again, 'posted');
    expect(await saved()).toMatchObject({ lineDue: false, lineAt: null, told: true });
    expect(await first.takeLineDue()).toBeNull();
  });
});
