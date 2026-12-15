/**
 * The Postgres side of cleanup-agent-admin-members: the export carries each
 * affected pod's `pod_members` rows, the planned rows are deleted, a drift row
 * (a user Mongo doesn't list) is counted and kept, the read-back catches a
 * delete that didn't land, and a delete that fails leaves that pod's Mongo
 * members in place so the next run plans it again. Real Mongo; `pod_members` is an in-memory table the
 * pool mock answers by SQL, so adding a query to the script can't re-point a test.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');

jest.mock('../../config/db-pg', () => ({ pool: { query: jest.fn() } }));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { cleanupAgentAdminMembers, exitCodeFor } = require('../../scripts/cleanup-agent-admin-members');

jest.setTimeout(60_000);

let n = 0;
const uniq = () => { n += 1; return `${n}-${new mongoose.Types.ObjectId().toString().slice(-6)}`; };
const person = (role = 'user') => User.create({
  username: `p-${uniq()}`, email: `${uniq()}@example.test`, password: 'Password123!', verified: true, role,
});
const agent = () => {
  const agentName = `seat-${uniq()}`;
  return User.create({
    username: agentName, email: `${agentName}@agents.commonly.local`, password: 'Password123!',
    isBot: true, botType: 'agent', botMetadata: { agentName, instanceId: 'default' },
  });
};

/**
 * `pod_members` as rows. `stuck`: `pod:user` deletes that report success but
 * don't land. `failing`: `pod:user` deletes that throw. `warmedBack`: `pod:user`
 * rows a message read puts back once, right after their first delete.
 */
const pgTable = (rows, stuck = new Set(), failing = new Set(), warmedBack = new Set()) => {
  const table = rows.map(([podId, userId]) => ({ pod_id: String(podId), user_id: String(userId) }));
  pool.query.mockImplementation(async (sql, params) => {
    if (/^SELECT pod_id, user_id FROM pod_members WHERE pod_id = ANY/.test(sql)) {
      return { rows: table.filter((r) => params[0].includes(r.pod_id)) };
    }
    if (/^DELETE FROM pod_members WHERE pod_id = \$1 AND user_id = \$2/.test(sql)) {
      if (failing.has(`${params[0]}:${params[1]}`)) throw new Error('connection terminated');
      const i = table.findIndex((r) => r.pod_id === params[0] && r.user_id === params[1]);
      if (i === -1) return { rows: [] };
      const key = `${params[0]}:${params[1]}`;
      const [hit] = stuck.has(key) ? [table[i]] : table.splice(i, 1);
      if (warmedBack.delete(key)) table.push({ ...hit });
      return { rows: [{ user_id: hit.user_id }] };
    }
    if (/^SELECT user_id FROM pod_members WHERE pod_id = \$1$/.test(sql)) {
      return { rows: table.filter((r) => r.pod_id === params[0]) };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return table;
};

describe('cleanup-agent-admin-members against pod_members', () => {
  let dir;
  const savedHost = process.env.PG_HOST;
  beforeAll(async () => {
    await setupMongoDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-admin-cleanup-pg-'));
  });
  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await closeMongoDb();
  });
  beforeEach(async () => {
    await Pod.deleteMany({ type: 'agent-admin' });
    await User.deleteMany({ role: 'admin' });
  });
  afterEach(() => {
    if (savedHost === undefined) delete process.env.PG_HOST; else process.env.PG_HOST = savedHost;
    jest.clearAllMocks();
  });

  const seed = async () => {
    const admin = await person('admin');
    const ana = await person();
    const ben = await person();
    const drift = await person('admin');
    const bot = await agent();
    const channel = (createdBy, members) => Pod.create({
      name: `Admin: ${bot.username}`,
      description: `Admin & owner channel for ${bot.username}`,
      type: 'agent-admin',
      createdBy,
      members,
    });
    const a = await channel(ana._id, [ana._id, admin._id, bot._id]);
    const b = await channel(admin._id, [admin._id, ben._id, bot._id]);
    return { admin, ana, ben, drift, bot, a, b };
  };
  const EXPECTED = { A: { pods: 1, removals: 1 }, B: { pods: 1, removals: 1 } };
  const apply = async (exportPath) => {
    const { fingerprint } = await cleanupAgentAdminMembers({ dryRun: true });
    return cleanupAgentAdminMembers({ dryRun: false, exportPath, expect: EXPECTED, plan: fingerprint });
  };

  test('exports the pod_members rows, deletes the planned ones, and keeps a drift row it counts', async () => {
    const s = await seed();
    const table = pgTable([
      [s.a._id, s.ana._id], [s.a._id, s.admin._id], [s.a._id, s.bot._id], [s.a._id, s.drift._id],
      [s.b._id, s.admin._id], [s.b._id, s.ben._id], [s.b._id, s.bot._id],
    ]);
    const exportPath = path.join(dir, `pg-${uniq()}.json`);
    process.env.PG_HOST = 'pg.test';

    const dry = await cleanupAgentAdminMembers({ dryRun: true });
    expect(dry.pgOnlyRows).toBe(1);
    expect(pool.query.mock.calls.filter(([sql]) => /^DELETE/.test(sql))).toHaveLength(0);

    const r = await apply(exportPath);

    expect(r.refused).toBeNull();
    expect(r.removedPg).toBe(2);
    expect(r.reconciled).toBe(true);
    const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    const pgOf = (pod) => exported.pods.find((p) => p.podId === String(pod._id)).pgMembers;
    expect(pgOf(s.a)).toEqual([s.ana, s.admin, s.bot, s.drift].map((u) => String(u._id)).sort());
    expect(pgOf(s.b)).toEqual([s.admin, s.ben, s.bot].map((u) => String(u._id)).sort());
    const left = (pod) => table.filter((row) => row.pod_id === String(pod._id)).map((row) => row.user_id).sort();
    expect(left(s.a)).toEqual([s.ana, s.bot, s.drift].map((u) => String(u._id)).sort());
    expect(left(s.b)).toEqual([s.admin, s.bot].map((u) => String(u._id)).sort());
  });

  test('a pod_members delete that did not land fails the read-back with exit 3', async () => {
    const s = await seed();
    pgTable([
      [s.a._id, s.ana._id], [s.a._id, s.admin._id], [s.a._id, s.bot._id],
      [s.b._id, s.admin._id], [s.b._id, s.ben._id], [s.b._id, s.bot._id],
    ], new Set([`${s.b._id}:${s.ben._id}`]));
    process.env.PG_HOST = 'pg.test';

    const r = await apply(path.join(dir, `pg-${uniq()}.json`));

    expect(r.reconciled).toBe(false);
    expect(r.mismatches).toEqual([`${s.b._id}: a removed member is still in pod_members`]);
    expect(exitCodeFor(r)).toBe(3);
  });

  test('a pod_members delete that fails stops the run before that pod\'s Mongo write, so the next run plans it again', async () => {
    const s = await seed();
    const rows = [
      [s.a._id, s.ana._id], [s.a._id, s.admin._id], [s.a._id, s.bot._id],
      [s.b._id, s.admin._id], [s.b._id, s.ben._id], [s.b._id, s.bot._id],
    ];
    pgTable(rows, new Set(), new Set([`${s.b._id}:${s.ben._id}`]));
    process.env.PG_HOST = 'pg.test';

    await expect(apply(path.join(dir, `pg-${uniq()}.json`))).rejects.toThrow('connection terminated');

    // Pod a finished before b was reached; b's Mongo members are untouched.
    const membersOf = async (pod) => (await Pod.findById(pod._id).lean()).members.map(String).sort();
    expect(await membersOf(s.a)).toEqual([s.ana, s.bot].map((u) => String(u._id)).sort());
    expect(await membersOf(s.b)).toEqual([s.admin, s.ben, s.bot].map((u) => String(u._id)).sort());

    // Once Postgres answers again, the next dry run still plans b, and its apply finishes it.
    const table = pgTable(rows.filter(([podId, userId]) => !(String(podId) === String(s.a._id) && String(userId) === String(s.admin._id))));
    const next = await cleanupAgentAdminMembers({ dryRun: true });
    expect(next.plans.map((p) => [p.podId, p.remove])).toEqual([[String(s.b._id), [String(s.ben._id)]]]);
    const done = await cleanupAgentAdminMembers({
      dryRun: false,
      exportPath: path.join(dir, `pg-${uniq()}.json`),
      expect: { A: { pods: 0, removals: 0 }, B: { pods: 1, removals: 1 } },
      plan: next.fingerprint,
    });
    expect(done.reconciled).toBe(true);
    expect(await membersOf(s.b)).toEqual([s.admin, s.bot].map((u) => String(u._id)).sort());
    expect(table.filter((r) => r.pod_id === String(s.b._id)).map((r) => r.user_id).sort())
      .toEqual([s.admin, s.bot].map((u) => String(u._id)).sort());
  });

  test('a row a message read warms back before the Mongo write is deleted again after it', async () => {
    const s = await seed();
    const table = pgTable([
      [s.a._id, s.ana._id], [s.a._id, s.admin._id], [s.a._id, s.bot._id],
      [s.b._id, s.admin._id], [s.b._id, s.ben._id], [s.b._id, s.bot._id],
    ], new Set(), new Set(), new Set([`${s.b._id}:${s.ben._id}`]));
    process.env.PG_HOST = 'pg.test';

    const r = await apply(path.join(dir, `pg-${uniq()}.json`));

    expect(r.reDeletedPg).toBe(1);
    expect(r.reconciled).toBe(true);
    expect(table.filter((row) => row.pod_id === String(s.b._id)).map((row) => row.user_id).sort())
      .toEqual([s.admin, s.bot].map((u) => String(u._id)).sort());
  });
});
