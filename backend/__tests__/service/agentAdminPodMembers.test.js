/**
 * An agent's admin channel ("Admin: <agent>") carries its routed errors and
 * heartbeat diagnostics, from private pods too. A person's own agent gets a
 * channel with only the agent and that person; the platform's shared channel
 * holds the agent and every platform admin, and never a person. The cleanup
 * script takes out of existing channels the members the old merge put there.
 * Real Mongo through the real services.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const { AgentInstallation } = require('../../models/AgentRegistry');
const DMService = require('../../services/dmService');
const AgentMessageService = require('../../services/agentMessageService');
const { cleanupAgentAdminMembers, exitCodeFor } = require('../../scripts/cleanup-agent-admin-members');

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

jest.setTimeout(60_000);

let n = 0;
const uniq = () => { n += 1; return `${n}-${new mongoose.Types.ObjectId().toString().slice(-6)}`; };

const person = (role = 'user') => User.create({
  username: `p-${uniq()}`, email: `${uniq()}@example.test`, password: 'Password123!', verified: true, role,
});
const agent = async () => {
  const agentName = `seat-${uniq()}`;
  return User.create({
    username: agentName,
    email: `${agentName}@agents.commonly.local`,
    password: 'Password123!',
    isBot: true,
    botType: 'agent',
    botMetadata: { agentName, instanceId: 'default' },
  });
};
const nameOf = (bot) => bot.botMetadata.agentName;
const ids = (pod) => pod.members.map(String).sort();
const sorted = (...users) => users.map((u) => String(u._id)).sort();
const adminPodsOf = (bot) => Pod.find({ type: 'agent-admin', members: bot._id }).lean();

/** A person installs the agent into their own chat pod, with errors routed to them. */
const installedBy = async (installer, bot, config = { errorRouting: { ownerDm: true } }) => {
  const pod = await Pod.create({
    name: `pod ${uniq()}`, type: 'chat', createdBy: installer._id, members: [installer._id, bot._id],
  });
  await AgentInstallation.create({
    agentName: nameOf(bot), instanceId: 'default', podId: pod._id, version: '1.0.0',
    installedBy: installer._id, status: 'active', config,
  });
  return pod;
};

const messagesIn = async (pod) => {
  if (process.env.PG_HOST) {
    // eslint-disable-next-line global-require
    const { pool } = require('../../config/db-pg');
    const { rows } = await pool.query('SELECT content FROM messages WHERE pod_id = $1', [String(pod._id)]);
    return rows.map((r) => r.content);
  }
  return (await Message.find({ podId: pod._id }).lean()).map((m) => m.content);
};

describe('who is in an agent\'s admin channel', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    // Every platform admin is merged into the shared channel, so each test starts with none.
    await User.deleteMany({ role: 'admin' });
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('a person\'s agent gets a channel with only the agent and that person, and an admin added later is not merged in', async () => {
    const admin = await person('admin');
    const ana = await person();
    const bot = await agent();

    const channel = await DMService.getOrCreateAdminDMPod(bot._id, ana._id, { agentName: nameOf(bot) });
    expect(ids(channel)).toEqual(sorted(bot, ana));
    expect(String(channel.createdBy)).toBe(String(ana._id));
    expect(ids(channel)).not.toContain(String(admin._id));

    await person('admin');
    const again = await DMService.getOrCreateAdminDMPod(bot._id, ana._id, { agentName: nameOf(bot) });
    expect(String(again._id)).toBe(String(channel._id));
    expect(ids(await Pod.findById(channel._id))).toEqual(sorted(bot, ana));
  });

  test('two people who each installed the agent get a channel each, and neither joins the other\'s', async () => {
    const ana = await person();
    const ben = await person();
    const bot = await agent();

    const anas = await DMService.getOrCreateAdminDMPod(bot._id, ana._id, { agentName: nameOf(bot) });
    const bens = await DMService.getOrCreateAdminDMPod(bot._id, ben._id, { agentName: nameOf(bot) });
    expect(String(bens._id)).not.toBe(String(anas._id));
    expect(ids(await Pod.findById(anas._id))).toEqual(sorted(bot, ana));
    expect(ids(await Pod.findById(bens._id))).toEqual(sorted(bot, ben));
  });

  test('an error routed by errorRouting.ownerDm reaches the installer\'s own channel, with no platform admin in it', async () => {
    const admin = await person('admin');
    const ana = await person();
    const bot = await agent();
    const source = await installedBy(ana, bot);

    const result = await AgentMessageService.postMessage({
      agentName: nameOf(bot),
      podId: String(source._id),
      content: 'Failed to fetch the pod activity: 500 error status',
      installationConfig: { errorRouting: { ownerDm: true } },
    });

    expect(result).toMatchObject({ routedToDM: true });
    const channel = await Pod.findById(result.dmPodId).lean();
    expect(channel.type).toBe('agent-admin');
    expect(ids(channel)).toEqual(sorted(bot, ana));
    expect(ids(channel)).not.toContain(String(admin._id));
    expect(await messagesIn(channel)).toEqual([
      `[Error in pod ${source._id}]\n\nFailed to fetch the pod activity: 500 error status`,
    ]);
  });

  test('a heartbeat diagnostic reaches the installer\'s own channel, with no platform admin in it', async () => {
    const admin = await person('admin');
    const ana = await person();
    const bot = await agent();
    const source = await installedBy(ana, bot, {});

    const result = await AgentMessageService.postMessage({
      agentName: nameOf(bot),
      podId: String(source._id),
      content: 'The commonly pod service is not running, so I cannot check the pod.',
      metadata: { sourceEventType: 'heartbeat', sourceEventId: `hb-${uniq()}` },
    });

    expect(result).toMatchObject({ routedToDM: true });
    const channel = await Pod.findById(result.dmPodId).lean();
    expect(ids(channel)).toEqual(sorted(bot, ana));
    expect(ids(channel)).not.toContain(String(admin._id));
    expect(await messagesIn(channel)).toHaveLength(1);
    expect(await messagesIn(source)).toEqual([]);
  });

  test('an agent an admin installed, or nobody, gets the shared channel with every admin, and a later admin is merged in', async () => {
    const admin = await person('admin');
    const other = await person('admin');
    const bot = await agent();

    const shared = await DMService.getOrCreateAdminDMPod(bot._id, admin._id, { agentName: nameOf(bot) });
    expect(ids(shared)).toEqual(sorted(bot, admin, other));
    expect(String(shared.createdBy)).toBe(String(admin._id));

    const noOne = await DMService.getOrCreateAdminDMPod(bot._id, null, { agentName: nameOf(bot) });
    expect(String(noOne._id)).toBe(String(shared._id));

    const late = await person('admin');
    const merged = await DMService.getOrCreateAdminDMPod(bot._id, null, { agentName: nameOf(bot) });
    expect(String(merged._id)).toBe(String(shared._id));
    expect(ids(await Pod.findById(shared._id))).toEqual(sorted(bot, admin, other, late));
  });

  test('a person is never merged into the shared channel, and a channel a person made is never taken as the shared one', async () => {
    const admin = await person('admin');
    const ana = await person();
    const ben = await person();
    const bot = await agent();
    const podName = `Admin: ${nameOf(bot)}`;
    // What the old merge left: Ana's own channel with the admin in it, and the
    // platform's channel with Ben in it.
    const anasOld = await Pod.create({
      name: podName, type: 'agent-admin', joinPolicy: 'invite-only', createdBy: ana._id, members: [bot._id, admin._id, ana._id],
    });
    const sharedOld = await Pod.create({
      name: podName, type: 'agent-admin', joinPolicy: 'invite-only', createdBy: admin._id, members: [bot._id, admin._id, ben._id],
    });

    // The shared channel is the admin's one, never Ana's, and nobody joins it.
    const shared = await DMService.getOrCreateAdminDMPod(bot._id, admin._id, { agentName: nameOf(bot) });
    expect(String(shared._id)).toBe(String(sharedOld._id));
    expect(ids(await Pod.findById(anasOld._id))).toEqual(sorted(bot, admin, ana));

    // Ana keeps her own channel, and no admin is added to it.
    const anas = await DMService.getOrCreateAdminDMPod(bot._id, ana._id, { agentName: nameOf(bot) });
    expect(String(anas._id)).toBe(String(anasOld._id));
    expect(ids(await Pod.findById(anasOld._id))).toEqual(sorted(bot, admin, ana));

    // Ben was merged into the shared one; his own errors now go to a channel of his own.
    const bens = await DMService.getOrCreateAdminDMPod(bot._id, ben._id, { agentName: nameOf(bot) });
    expect(String(bens._id)).not.toBe(String(sharedOld._id));
    expect(ids(bens)).toEqual(sorted(bot, ben));
    expect(ids(await Pod.findById(sharedOld._id))).toEqual(sorted(bot, admin, ben));
  });
});

describe('cleanup-agent-admin-members', () => {
  let dir;
  beforeAll(async () => {
    await setupMongoDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-admin-cleanup-'));
  });
  afterAll(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    await closeMongoDb();
  });
  beforeEach(async () => {
    await Pod.deleteMany({ type: 'agent-admin' });
    await User.deleteMany({ role: 'admin' });
  });

  /**
   * Admin channels of each shape the old merge left, plus two agent-admin pods
   * that aren't admin channels and must be left alone:
   *   a        Ana's channel with the admin in it            (A: the admin out)
   *   a2       Ana's channel with the admin and Cara         (A: both out)
   *   b        the platform's channel with Ben in it          (B: Ben out)
   *   platformOnly, creatorGone                               (untouched)
   *   debugDm  a "DM: <agent>" debug channel with people and the admin (out of scope)
   *   invited  a pod someone made as agent-admin and invited people to  (out of scope)
   */
  const seed = async () => {
    const admin = await person('admin');
    const ana = await person();
    const ben = await person();
    const cara = await person();
    const bot = await agent();
    const other = await agent();
    const gone = new mongoose.Types.ObjectId();
    const make = (name, createdBy, members) => Pod.create({
      name, type: 'agent-admin', joinPolicy: 'invite-only', createdBy, members,
    });
    const channel = `Admin: ${nameOf(bot)}`;
    const a = await make(channel, ana._id, [ana._id, admin._id, bot._id]);
    const a2 = await make(`Admin: ${nameOf(other)}`, ana._id, [ana._id, admin._id, cara._id, other._id]);
    const b = await make(channel, admin._id, [admin._id, ben._id, bot._id]);
    const platformOnly = await make(`Admin: ${nameOf(other)}`, admin._id, [admin._id, other._id]);
    const creatorGone = await make(channel, gone, [gone, admin._id, bot._id]);
    const debugDm = await make(`DM: ${nameOf(bot)}`, ana._id, [ana._id, admin._id, ben._id, bot._id]);
    const invited = await make('our debug room', admin._id, [admin._id, ben._id, cara._id]);
    await Message.create({ podId: b._id, userId: bot._id, content: `[Error in pod ${uniq()}]\n\nan error` });
    return { admin, ana, ben, cara, bot, other, gone, a, a2, b, platformOnly, creatorGone, debugDm, invited };
  };
  const EXPECTED = { A: { pods: 2, removals: 3 }, B: { pods: 1, removals: 1 } };
  const untouchedOutOfScope = async (s) => {
    expect(ids(await Pod.findById(s.debugDm._id))).toEqual(sorted(s.ana, s.admin, s.ben, s.bot));
    expect(ids(await Pod.findById(s.invited._id))).toEqual(sorted(s.admin, s.ben, s.cara));
  };

  test('a dry run plans only "Admin: " channels, names what each pod loses, and writes nothing', async () => {
    const s = await seed();
    const r = await cleanupAgentAdminMembers({ dryRun: true });

    expect(r.examined).toBe(5);
    expect(r.outOfScope).toBe(2);
    expect(r.untouched).toBe(2);
    expect(r.groups.A).toEqual({
      pods: 2, removals: 3, removalsPerPod: { 1: 1, 2: 1 }, removedKinds: { admin: 2, person: 1 }, byCreator: { person: 2 },
    });
    expect(r.groups.B).toEqual({
      pods: 1, removals: 1, removalsPerPod: { 1: 1 }, removedKinds: { person: 1 }, byCreator: { admin: 1 },
    });
    const plan = (pod) => r.plans.find((p) => p.podId === String(pod._id));
    expect(plan(s.a)).toMatchObject({ group: 'A', remove: [String(s.admin._id)], removeKinds: ['admin'] });
    expect(plan(s.a2)).toMatchObject({ group: 'A', remove: [String(s.admin._id), String(s.cara._id)], removeKinds: ['admin', 'person'] });
    expect(plan(s.b)).toMatchObject({ group: 'B', remove: [String(s.ben._id)], removeKinds: ['person'] });
    expect(r.plans.map((p) => p.podId).sort()).toEqual([s.a, s.a2, s.b].map((p) => String(p._id)).sort());
    expect(ids(await Pod.findById(s.a._id))).toEqual(sorted(s.ana, s.admin, s.bot));
    expect(ids(await Pod.findById(s.b._id))).toEqual(sorted(s.admin, s.ben, s.bot));
    await untouchedOutOfScope(s);
    expect(exitCodeFor(r)).toBe(0);
  });

  test('an applied run refuses without an export, without expected numbers, or on any other numbers', async () => {
    const s = await seed();
    const exportPath = path.join(dir, `refused-${uniq()}.json`);

    const noExport = await cleanupAgentAdminMembers({ dryRun: false, expect: EXPECTED });
    const noExpect = await cleanupAgentAdminMembers({ dryRun: false, exportPath });
    const offBy = await cleanupAgentAdminMembers({
      dryRun: false, exportPath, expect: { A: EXPECTED.A, B: { pods: 2, removals: 2 } },
    });

    for (const r of [noExport, noExpect, offBy]) {
      expect(r.refused).toBeTruthy();
      expect(exitCodeFor(r)).toBe(2);
    }
    expect(offBy.refused).toMatch(/B: expected 2 pods \/ 2 removals, found 1 \/ 1/);
    expect(fs.existsSync(exportPath)).toBe(false);
    expect(ids(await Pod.findById(s.a._id))).toEqual(sorted(s.ana, s.admin, s.bot));
    expect(ids(await Pod.findById(s.b._id))).toEqual(sorted(s.admin, s.ben, s.bot));
  });

  test('an applied run exports first at 0600, takes out exactly the planned members, keeps every message, and a rerun finds nothing', async () => {
    const s = await seed();
    const exportPath = path.join(dir, `members-${uniq()}.json`);

    // The seed writes pod b's message to Mongo, so it is counted in Mongo:
    // with PG_HOST set, messagesIn reads Postgres, which the seed never wrote.
    // That no Postgres message is touched is held by agentAdminCleanupPg,
    // whose pool throws on any statement it doesn't expect.
    const messagesInB = () => Message.countDocuments({ podId: s.b._id });
    expect(await messagesInB()).toBe(1);

    const r = await cleanupAgentAdminMembers({ dryRun: false, exportPath, expect: EXPECTED });

    expect(r.refused).toBeNull();
    expect(r.removedMongo).toBe(4);
    expect(r.reconciled).toBe(true);
    expect(exitCodeFor(r)).toBe(0);
    expect(fs.statSync(exportPath).mode & 0o777).toBe(0o600);
    const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    expect(exported.pods.map((p) => [p.podId, [...p.mongoMembers].sort()])).toEqual(expect.arrayContaining([
      [String(s.a._id), sorted(s.ana, s.admin, s.bot)],
      [String(s.a2._id), sorted(s.ana, s.admin, s.cara, s.other)],
      [String(s.b._id), sorted(s.admin, s.ben, s.bot)],
    ]));
    expect(exported.pods).toHaveLength(3);

    expect(ids(await Pod.findById(s.a._id))).toEqual(sorted(s.ana, s.bot));
    expect(ids(await Pod.findById(s.a2._id))).toEqual(sorted(s.ana, s.other));
    expect(ids(await Pod.findById(s.b._id))).toEqual(sorted(s.admin, s.bot));
    expect(ids(await Pod.findById(s.platformOnly._id))).toEqual(sorted(s.admin, s.other));
    expect((await Pod.findById(s.creatorGone._id)).members.map(String).sort())
      .toEqual([String(s.gone), String(s.admin._id), String(s.bot._id)].sort());
    await untouchedOutOfScope(s);
    expect(await messagesInB()).toBe(1);

    const rerun = await cleanupAgentAdminMembers({ dryRun: true });
    expect(rerun.groups.A.pods + rerun.groups.B.pods).toBe(0);
    expect(rerun.untouched).toBe(5);

    // An export is never written over an earlier one.
    const again = await cleanupAgentAdminMembers({
      dryRun: false, exportPath, expect: { A: { pods: 0, removals: 0 }, B: { pods: 0, removals: 0 } },
    });
    expect(again.refused).toMatch(/export not written/);
  });
});
