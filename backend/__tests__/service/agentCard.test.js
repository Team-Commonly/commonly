/**
 * F788: the agent's ownership and access page, per viewer kind.
 *
 *   GET /api/agent-card/:agentName/:instanceId[?scope=all]
 *   PUT /api/agent-card/:agentName/:instanceId/review
 *
 * Real Mongo (mongodb-memory-server); the agent_reviews table is the shipped
 * migration on pg-mem. What each viewer reads: pods by canViewPod without the
 * admin bypass unless scope=all, others' agent rooms counted only, deciders and
 * granters by the record's rule (recordRedaction.personIdFor), members only.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AuditLog = require('../../models/AuditLog');
const RoomGrant = require('../../models/RoomGrant');
const ApprovalAction = require('../../models/ApprovalAction');
const DecisionRequest = require('../../models/DecisionRequest');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const reviews = require('../../repositories/agentReviewRepository');
const { hash } = require('../../utils/secret');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.setTimeout(60_000);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'agent-card-test';
// The deployment's native model (F91). Set before anything loads
// nativeRuntimeService, which reads it once; the card reports it for a native agent.
process.env.NATIVE_RUNTIME_MODEL = 'claude-haiku';

const MIGRATION = fs.readFileSync(path.join(__dirname, '../../config/migrations/0048_agent_reviews.sql'), 'utf8');
const AGENT = 'acmebot';

const today = () => new Date().toISOString().slice(0, 10);
const daysFromToday = (days) => {
  const date = new Date(`${today()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

describe('agent card (F788)', () => {
  let app;
  let seq = 0;

  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(MIGRATION);
    app = express();
    app.use(express.json());
    // Mounted as server.ts mounts it.
    app.use('/api/agent-card', require('../../routes/agentCard'));
  });
  afterAll(async () => { await closeMongoDb(); });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('DELETE FROM agent_reviews');
  });

  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({ username: `${name}${seq}`, email: `${name}${seq}@example.test`, password: 'unused', ...extra });
  };
  const tokenFor = (user) => jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);
  const podOf = (creator, members, extra = {}) => {
    seq += 1;
    return Pod.create({ name: `Pod ${seq}`, type: 'team', createdBy: creator._id, members: members.map((m) => m._id), ...extra });
  };
  /** An open pod: listed in the community, anyone can join (recordRedaction.isOpenPod). */
  const openPodOf = (creator, members) => podOf(creator, members, {
    type: 'chat', publicRead: true, communityListed: true, joinPolicy: 'open',
  });
  const install = (bot, pod, installedBy, extra = {}) => AgentInstallation.create({
    agentName: AGENT, instanceId: 'default', podId: pod._id, installedBy: installedBy._id,
    status: 'active', displayName: 'Acme', version: '1.0.0', ...extra,
  });
  const join = (pod, user) => Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });

  /**
   * alice owns acmebot (ownerUserId) and created pods A and B; bob is in A
   * only; the agent is installed and a member in both.
   */
  const world = async () => {
    const alice = await person('alice', { displayName: 'Alice Wu' });
    const bob = await person('bob');
    const bot = await AgentIdentityService.getOrCreateAgentUser(AGENT, { instanceId: 'default' });
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': alice._id } });
    const podA = await podOf(alice, [alice, bob, bot]);
    const podB = await podOf(alice, [alice, bot]);
    await install(bot, podA, alice);
    await install(bot, podB, alice);
    return { alice, bob, bot, podA, podB };
  };

  const read = (user, query = '') => request(app)
    .get(`/api/agent-card/${AGENT}/default${query}`).set('Authorization', `Bearer ${tokenFor(user)}`);
  const putReview = (user, reviewBy) => request(app)
    .put(`/api/agent-card/${AGENT}/default/review`).set('Authorization', `Bearer ${tokenFor(user)}`)
    .send({ reviewBy });

  const resolvedApproval = (pod, bot, resolvedBy, at, extra = {}) => ApprovalAction.create({
    podId: pod._id, ownerUserId: resolvedBy._id, agentName: AGENT, instanceId: 'default', agentUserId: String(bot._id),
    actionType: 'create_pod', params: {}, summary: 'Create a pod', status: 'resolved', decision: 'approved',
    resolvedBy: resolvedBy._id, resolvedAt: at, ...extra,
  });
  const ruling = (pod, bot, by, at) => DecisionRequest.create({
    podId: pod._id, agentUserId: bot._id, agentName: AGENT, instanceId: 'default', decisionClass: 'strategy',
    title: 'Which way?', question: 'Left or right?', options: [{ label: 'Left' }, { label: 'Right' }],
    status: 'ruled', ruling: { value: 'Left', byUserId: by._id, byUsername: by.username, at, messageId: `m${seq}` },
  });
  let grantSeq = 0;
  const grant = (pod, bot, ownerId, extra = {}) => {
    grantSeq += 1;
    return RoomGrant.create({
      grantId: `grant-${grantSeq}`, connectionId: `conn-${grantSeq}`, installationId: `inst-${grantSeq}`,
      target: { kind: 'pod', id: String(pod._id) }, tools: ['github.list_issues'], writeMode: 'read',
      audience: [String(bot._id)], expiresAt: new Date(Date.now() + 86_400_000), brokerId: 'broker',
      ownerId: String(ownerId), ...extra,
    });
  };

  it('answers 404 agent_not_found to a person in none of its pods, and for an agent that does not exist', async () => {
    await world();
    const stranger = await person('stranger');
    const res = await read(stranger);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('agent_not_found');
    const missing = await request(app).get('/api/agent-card/nosuchagent/default')
      .set('Authorization', `Bearer ${tokenFor(stranger)}`);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('agent_not_found');
  });

  it('401 with no credential', async () => {
    await world();
    expect((await request(app).get(`/api/agent-card/${AGENT}/default`)).status).toBe(401);
  });

  it('a member of pod A sees only A, every key present, and no owner-only part', async () => {
    const { alice, bob, bot, podA } = await world();
    const res = await read(bob);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      'agent', 'approvals', 'grants', 'hiddenPods', 'installers', 'owner', 'pods', 'review', 'runs', 'viewer', 'workSharing',
    ]);
    expect(res.body.pods).toEqual([{ podId: String(podA._id), name: podA.name, type: 'team' }]);
    expect(res.body.hiddenPods).toBe(1);
    expect(res.body.viewer).toEqual({ role: 'member', canSetReview: false });
    expect(res.body.agent).toMatchObject({ agentName: AGENT, instanceId: 'default', userId: String(bot._id) });
    expect(res.body.owner).toEqual({ userId: String(alice._id), username: alice.username, displayName: 'Alice Wu' });
    expect(res.body.installers).toEqual([]);
    expect(res.body.workSharing).toBeNull();
    expect(res.body.runs).toMatchObject({ machineName: null, ownKey: null });
    expect(Object.keys(res.body.runs).sort()).toEqual(['keySource', 'kind', 'machineName', 'model', 'ownKey', 'runtimeType']);
    expect(res.body.review).toEqual({ reviewBy: null, setBy: null, setAt: null, due: false, dueReason: null });
  });

  it('the owner reads every pod, work sharing and the own-key setting', async () => {
    const { alice, podA, podB } = await world();
    const res = await read(alice);
    expect(res.status).toBe(200);
    expect(res.body.viewer).toEqual({ role: 'owner', canSetReview: true });
    expect(res.body.pods.map((p) => p.podId).sort()).toEqual([String(podA._id), String(podB._id)].sort());
    expect(res.body.hiddenPods).toBe(0);
    expect(res.body.workSharing).toEqual(expect.arrayContaining([
      { podId: String(podA._id), podName: podA.name, mode: 'off' },
      { podId: String(podB._id), podName: podB.name, mode: 'off' },
    ]));
    expect(res.body.runs.ownKey).toEqual({ set: false, setAt: null });
  });

  it('lists another installer in a listed pod, never the owner', async () => {
    const { bob, bot, alice } = await world();
    const podC = await podOf(bob, [bob, bot]);
    await install(bot, podC, bob);
    const res = await read(bob);
    expect(res.body.installers).toEqual([{ podId: String(podC._id), podName: podC.name, userId: String(bob._id), username: bob.username }]);
    expect(res.body.owner.userId).toBe(String(alice._id));
  });

  it('on an open pod, the decider is shown only to themselves and the pod creator', async () => {
    const { alice, bob, bot } = await world();
    const carol = await person('carol');
    const open = await openPodOf(alice, [alice, bob, carol, bot]);
    await install(bot, open, alice);
    await resolvedApproval(open, bot, carol, new Date(Date.now() - 1000));
    const forBob = await read(bob);
    const line = forBob.body.approvals.find((a) => a.podId === String(open._id));
    expect(line).toMatchObject({ kind: 'action', decision: 'approved', summary: 'Create a pod', decidedBy: null });
    const forCarol = await read(carol);
    expect(forCarol.body.approvals[0].decidedBy).toEqual({ userId: String(carol._id), username: carol.username });
    const forAlice = await read(alice);
    expect(forAlice.body.approvals.find((a) => a.podId === String(open._id)).decidedBy)
      .toEqual({ userId: String(carol._id), username: carol.username });
  });

  it('approvals: last ten across actions and rulings in listed pods, newest first', async () => {
    const { alice, bob, bot, podA, podB } = await world();
    const base = Date.now() - 60_000;
    for (let i = 0; i < 7; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await resolvedApproval(podA, bot, alice, new Date(base + i * 1000), { summary: `action ${i}` });
    }
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await ruling(podA, bot, bob, new Date(base + 500 + i * 1000));
    }
    // In B, which bob isn't in: never his to read.
    await resolvedApproval(podB, bot, alice, new Date(), { summary: 'hidden' });
    // Pending: not a decision.
    await ApprovalAction.create({
      podId: podA._id, ownerUserId: alice._id, agentName: AGENT, instanceId: 'default', actionType: 'create_pod',
      params: {}, summary: 'pending', status: 'flagged',
    });
    const res = await read(bob);
    expect(res.body.approvals).toHaveLength(10);
    const times = res.body.approvals.map((a) => a.decidedAt);
    expect([...times].sort().reverse()).toEqual(times);
    expect(res.body.approvals.map((a) => a.summary)).not.toContain('hidden');
    expect(res.body.approvals.map((a) => a.summary)).not.toContain('pending');
    const rulingLine = res.body.approvals.find((a) => a.kind === 'ruling');
    expect(rulingLine).toMatchObject({ decision: 'ruled', detail: 'Left', summary: 'Which way?', decidedBy: { userId: String(bob._id), username: bob.username } });
  });

  it('an admin who is not a member gets membership only; scope=all lists everything, deciders stay hidden', async () => {
    const { alice, bob, bot, podA, podB } = await world();
    const admin = await person('admin', { role: 'admin' });
    // In nothing: the default read finds no pod.
    expect((await read(admin)).status).toBe(404);
    await join(podA, admin);
    const def = await read(admin);
    expect(def.status).toBe(200);
    expect(def.body.viewer).toEqual({ role: 'admin', canSetReview: false });
    expect(def.body.pods.map((p) => p.podId)).toEqual([String(podA._id)]);
    expect(def.body.hiddenPods).toBe(1);
    await resolvedApproval(podB, bot, alice, new Date());
    const all = await read(admin, '?scope=all');
    expect(all.body.pods.map((p) => p.podId).sort()).toEqual([String(podA._id), String(podB._id)].sort());
    expect(all.body.hiddenPods).toBe(0);
    const line = all.body.approvals.find((a) => a.podId === String(podB._id));
    expect(line.decidedBy).toBeNull();
    expect((await AuditLog.find({ action: 'pod.admin_access' }).lean()).map((row) => row.target)).toEqual([String(podB._id)]);
    expect(all.body.workSharing).not.toBeNull();
    // scope=all is the admin's alone.
    const member = await read(bob, '?scope=all');
    expect(member.body.pods.map((p) => p.podId)).toEqual([String(podA._id)]);
  });

  it('refuses an agent caller with 403 human_only, by user token and by runtime token', async () => {
    const { alice, bot } = await world();
    seq += 1;
    const bearer = `cm_f788bot${seq}x`;
    await User.updateOne({ _id: bot._id }, { $set: { apiTokenHash: hash(bearer) } });
    const res = await request(app).get(`/api/agent-card/${AGENT}/default`).set('Authorization', `Bearer ${bearer}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('human_only');
    const installation = await AgentInstallation.findOne({ agentName: AGENT });
    const { token } = await issueRuntimeTokenForAgent(bot, 'test key', installation, { ownerUserId: alice._id });
    expect(token).toMatch(/^cm_agent_/);
    const runtime = await request(app).get(`/api/agent-card/${AGENT}/default`).set('Authorization', `Bearer ${token}`);
    expect(runtime.status).toBe(403);
    expect(runtime.body.code).toBe('human_only');
    const put = await request(app).put(`/api/agent-card/${AGENT}/default/review`)
      .set('Authorization', `Bearer ${bearer}`).send({ reviewBy: null });
    expect(put.status).toBe(403);
    expect(put.body.code).toBe('human_only');
  });

  it('someone else\'s agent-room is a count, never listed, for an admin with scope=all too', async () => {
    const { alice, bob, bot } = await world();
    const dave = await person('dave');
    const room = await podOf(dave, [dave, bot], { type: 'agent-room' });
    await install(bot, room, dave);
    const forBob = await read(bob);
    expect(forBob.body.pods.map((p) => p.podId)).not.toContain(String(room._id));
    expect(forBob.body.hiddenPods).toBe(2);
    const admin = await person('admin', { role: 'admin' });
    const all = await read(admin, '?scope=all');
    expect(all.body.pods.map((p) => p.podId)).not.toContain(String(room._id));
    expect(all.body.hiddenPods).toBe(1);
    expect(all.body.installers.map((i) => i.podId)).not.toContain(String(room._id));
    // Dave, in the room, sees it.
    const forDave = await read(dave);
    expect(forDave.body.pods.map((p) => p.podId)).toEqual([String(room._id)]);
    expect(forDave.body.owner.userId).toBe(String(alice._id));
  });

  it('a grant on the owner\'s connection names the owner; another granter is hidden on an open pod', async () => {
    const { alice, bob, bot, podA } = await world();
    const dave = await person('dave');
    const open = await openPodOf(alice, [alice, bob, dave, bot]);
    await install(bot, open, alice);
    await grant(podA, bot, alice._id);
    await grant(open, bot, dave._id);
    // Revoked, expired, or not for this agent: not listed.
    await grant(podA, bot, alice._id, { revokedAt: new Date() });
    await grant(podA, bot, alice._id, { expiresAt: new Date(Date.now() - 1000) });
    await grant(podA, bot, alice._id, { audience: ['someone-else'] });
    const res = await read(bob);
    expect(res.body.grants).toHaveLength(2);
    const own = res.body.grants.find((g) => g.podId === String(podA._id));
    expect(own).toMatchObject({
      podName: podA.name, connector: 'GitHub', tools: ['github.list_issues'], writeMode: 'read',
      connection: { kind: 'owner', userId: String(alice._id), username: alice.username },
    });
    expect(typeof own.endsAt).toBe('string');
    const other = res.body.grants.find((g) => g.podId === String(open._id));
    expect(other.connection).toEqual({ kind: 'hidden', userId: null, username: null });
    // Dave reads his own; the pod's creator reads everyone's.
    const forDave = await read(dave);
    expect(forDave.body.grants.find((g) => g.podId === String(open._id)).connection)
      .toEqual({ kind: 'person', userId: String(dave._id), username: dave.username });
    const forAlice = await read(alice);
    expect(forAlice.body.grants.find((g) => g.podId === String(open._id)).connection.kind).toBe('person');
  });

  it('work sharing reads the oldest active row per pod, as the settings API does, never an older paused one', async () => {
    const { alice, bot } = await world();
    const podC = await podOf(alice, [alice, bot]);
    // A legacy row (mixed-case instanceId) sits paused beside the current active one.
    await install(bot, podC, alice, { instanceId: 'Default', status: 'paused', workSharing: { mode: 'off' } });
    await install(bot, podC, alice, { workSharing: { mode: 'branch' } });
    const res = await read(alice);
    expect(res.body.workSharing).toEqual(expect.arrayContaining([{ podId: String(podC._id), podName: podC.name, mode: 'branch' }]));
  });

  it('a pod with only a paused row reads work sharing as off', async () => {
    const { alice, bot } = await world();
    const podC = await podOf(alice, [alice, bot]);
    await install(bot, podC, alice, { status: 'paused', workSharing: { mode: 'branch' } });
    const res = await read(alice);
    expect(res.body.workSharing).toEqual(expect.arrayContaining([{ podId: String(podC._id), podName: podC.name, mode: 'off' }]));
  });

  it('a native agent reports the model it runs on (the deployment\'s), not a pin the runtime maps away', async () => {
    const { alice, bot } = await world();
    await AgentInstallation.deleteMany({ agentName: AGENT });
    const podC = await podOf(alice, [alice, bot]);
    await install(bot, podC, alice, { config: { runtime: { runtimeType: 'native' }, model: 'deepseek-v4-flash' } });
    const res = await read(alice);
    expect(res.body.runs).toMatchObject({ kind: 'native', model: 'claude-haiku' });
  });

  it('a hosted agent on the native engine reports the deployment\'s model', async () => {
    const { alice, bot } = await world();
    await AgentInstallation.deleteMany({ agentName: AGENT });
    const podC = await podOf(alice, [alice, bot]);
    await install(bot, podC, alice, {
      config: { runtime: { runtimeType: 'hosted', model: 'gpt-4o' }, hosted: { engine: 'native', provisionedAt: new Date() } },
    });
    const res = await read(alice);
    expect(res.body.runs).toMatchObject({ kind: 'hosted', model: 'claude-haiku' });
  });

  it('control: an agent on its own computer keeps the model it names', async () => {
    const { alice, bot } = await world();
    await AgentInstallation.deleteMany({ agentName: AGENT });
    const podC = await podOf(alice, [alice, bot]);
    await install(bot, podC, alice, { config: { runtime: { runtimeType: 'local-cli' }, model: 'deepseek-v4-flash' } });
    const res = await read(alice);
    expect(res.body.runs).toMatchObject({ kind: 'computer', model: 'deepseek-v4-flash' });
  });

  it('another granter on a closed pod is named to its members', async () => {
    const { alice, bob, bot, podA } = await world();
    await grant(podA, bot, bob._id);
    const res = await read(alice);
    expect(res.body.grants[0].connection).toEqual({ kind: 'person', userId: String(bob._id), username: bob.username });
  });

  describe('review date', () => {
    it('the owner sets and clears it; a member and an admin who is not the owner are refused, and the refusal changes nothing', async () => {
      const { alice, bob, bot, podA } = await world();
      const date = daysFromToday(30);
      const set = await putReview(alice, date);
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({
        reviewBy: date, setBy: { userId: String(alice._id), username: alice.username }, due: false, dueReason: null,
      });
      expect(typeof set.body.setAt).toBe('string');
      expect((await read(bob)).body.review.reviewBy).toBe(date);

      // A refusal writes nothing: a different valid date leaves the date,
      // the setter and the revision as alice saved them.
      const stored = await reviews.getReview(String(bot._id));
      expect(stored).toMatchObject({ reviewBy: date, setBy: String(alice._id) });
      const unchanged = { reviewBy: stored.reviewBy, setBy: stored.setBy, revision: stored.revision };
      const member = await putReview(bob, daysFromToday(31));
      expect(member.status).toBe(403);
      expect(member.body.code).toBe('not_owner');
      expect(await reviews.getReview(String(bot._id))).toMatchObject(unchanged);
      const admin = await person('admin', { role: 'admin' });
      await join(podA, admin);
      const byAdmin = await putReview(admin, daysFromToday(32));
      expect(byAdmin.status).toBe(403);
      expect(byAdmin.body.code).toBe('not_owner');
      expect(await reviews.getReview(String(bot._id))).toMatchObject(unchanged);
      const stranger = await person('stranger');
      expect((await putReview(stranger, date)).status).toBe(404);

      const cleared = await putReview(alice, null);
      expect(cleared.status).toBe(200);
      expect(cleared.body).toMatchObject({ reviewBy: null, due: false, dueReason: null });
    });

    it.each([
      ['not a real date', '2027-02-30'],
      ['not a date at all', 'next week'],
      ['before today', daysFromToday(-1)],
      ['more than two years out', daysFromToday(2 * 366 + 1)],
      ['missing', undefined],
    ])('refuses a date that is %s with 400 invalid_review_date', async (_label, value) => {
      const { alice } = await world();
      const res = await putReview(alice, value);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_review_date');
    });

    it('accepts today and exactly two years out', async () => {
      const { alice } = await world();
      expect((await putReview(alice, today())).status).toBe(200);
      const limit = new Date(`${today()}T00:00:00Z`);
      limit.setUTCFullYear(limit.getUTCFullYear() + 2);
      expect((await putReview(alice, limit.toISOString().slice(0, 10))).status).toBe(200);
    });

    it('survives an uninstall and a reinstall of the agent', async () => {
      const { alice, bot, podA, podB } = await world();
      const date = daysFromToday(10);
      expect((await putReview(alice, date)).status).toBe(200);
      await AgentInstallation.updateMany({ podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'uninstalled' } });
      expect((await read(alice)).status).toBe(404);
      // A reinstall brings the pod's row back; the agent's User row never left.
      await AgentInstallation.updateOne({ podId: podA._id }, { $set: { status: 'active' } });
      expect(await User.exists({ _id: bot._id })).toBeTruthy();
      const res = await read(alice);
      expect(res.status).toBe(200);
      expect(res.body.review).toMatchObject({ reviewBy: date, setBy: { userId: String(alice._id) }, due: false });
    });

    it('is due with owner_changed when the setter is no longer the owner, and passed when the date is behind', async () => {
      const { alice, bob, bot } = await world();
      expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': bob._id } });
      const res = await read(bob);
      expect(res.body.viewer.role).toBe('owner');
      expect(res.body.review).toMatchObject({ due: true, dueReason: 'owner_changed' });
      // A date in the past (set before today) reads as passed.
      const { revision } = await reviews.getReview(String(bot._id));
      expect(await reviews.setReview(String(bot._id), daysFromToday(-3), String(bob._id), revision)).not.toBeNull();
      expect((await read(bob)).body.review).toMatchObject({ due: true, dueReason: 'passed' });
    });

    it('after the setter\'s account deletion clears them, the date stays and reads as owner_changed', async () => {
      const { alice } = await world();
      expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      await reviews.clearSetBy(String(alice._id));
      const res = await read(alice);
      expect(res.body.review).toMatchObject({ reviewBy: daysFromToday(5), setBy: null, due: true, dueReason: 'owner_changed' });
    });

    it('a setter whose account was deleted while their first save was in flight reads as gone: no setter, due with owner_changed', async () => {
      const { alice, bob, bot } = await world();
      const realSet = reviews.setReview;
      let deleted = false;
      const spy = jest.spyOn(reviews, 'setReview').mockImplementation(async (...args) => {
        if (!deleted) {
          deleted = true;
          // Alice's insert is delayed past her account deletion: clearSetBy
          // runs (there is no row of hers yet) and her User row goes. Then
          // the insert lands, naming her as setter.
          expect(await reviews.clearSetBy(String(alice._id))).toBe(0);
          await User.deleteOne({ _id: alice._id });
        }
        return realSet(...args);
      });
      try {
        expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      } finally {
        spy.mockRestore();
      }
      expect(deleted).toBe(true);
      expect(await reviews.getReview(String(bot._id))).toMatchObject({ setBy: String(alice._id) });
      const res = await read(bob);
      expect(res.status).toBe(200);
      expect(res.body.review).toMatchObject({ reviewBy: daysFromToday(5), setBy: null, due: true, dueReason: 'owner_changed' });
    });

    it('a setter who is gone and whose date is behind still reads as passed', async () => {
      const { bob, bot } = await world();
      const ghost = '0123456789abcdef01234567';
      expect(await reviews.setReview(String(bot._id), daysFromToday(-2), ghost, null)).not.toBeNull();
      expect((await read(bob)).body.review).toMatchObject({ setBy: null, due: true, dueReason: 'passed' });
    });

    it('control: a living setter who is the owner reads as set by them and not due', async () => {
      const { alice, bob } = await world();
      expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      expect((await read(bob)).body.review).toMatchObject({
        setBy: { userId: String(alice._id), username: alice.username }, due: false, dueReason: null,
      });
    });

    it('with no owner of record (two installers), a date whose setter is gone reads as owner_changed', async () => {
      const { alice, bob, bot } = await world();
      expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      await User.updateOne({ _id: bot._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
      const podC = await podOf(bob, [bob, bot]);
      await install(bot, podC, bob);
      await reviews.clearSetBy(String(alice._id));
      const res = await read(alice);
      expect(res.body.owner).toBeNull();
      expect(res.body.review).toMatchObject({ reviewBy: daysFromToday(5), setBy: null, due: true, dueReason: 'owner_changed' });
    });

    it('control: the same owner saves twice in a row, and both answer 200', async () => {
      const { alice } = await world();
      expect((await putReview(alice, daysFromToday(5))).status).toBe(200);
      const second = await putReview(alice, daysFromToday(9));
      expect(second.status).toBe(200);
      expect(second.body.reviewBy).toBe(daysFromToday(9));
    });

    // The owner check reads Mongo and the write lands in Postgres, so a save
    // that stalled between them must not overwrite what the next owner saved.
    it.each([
      ['with a date already set', true],
      ['with no date set yet', false],
    ])('an owner who stalls after the owner check gets 409 review_changed when the agent changed hands and the new owner saved (%s)', async (_label, preset) => {
      const { alice, bob, bot } = await world();
      if (preset) expect((await putReview(alice, daysFromToday(3))).status).toBe(200);
      const realSet = reviews.setReview;
      let stalled = false;
      const spy = jest.spyOn(reviews, 'setReview').mockImplementation(async (...args) => {
        if (!stalled) {
          stalled = true;
          // Alice passed the owner check; before her write lands, bob takes
          // the agent over and saves his own date.
          await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': bob._id } });
          const byBob = await putReview(bob, daysFromToday(20));
          expect(byBob.status).toBe(200);
        }
        return realSet(...args);
      });
      try {
        const byAlice = await putReview(alice, daysFromToday(7));
        expect(stalled).toBe(true);
        expect(byAlice.status).toBe(409);
        expect(byAlice.body.code).toBe('review_changed');
      } finally {
        spy.mockRestore();
      }
      expect(await reviews.getReview(String(bot._id))).toMatchObject({ reviewBy: daysFromToday(20), setBy: String(bob._id) });
    });

    // Pins the order inside setAgentReview: the revision is read before the
    // owner check. Alice is paused after her ownership read (the agent's owner
    // is already resolved) and before authorization completes; if the revision
    // were read after the check, she would pick up bob's row and overwrite it.
    it.each([
      ['with a date already set', true],
      ['with no date set yet', false],
    ])('an owner paused between the ownership read and the owner check gets 409 review_changed, and the new owner\'s date is kept (%s)', async (_label, preset) => {
      const { alice, bob, bot } = await world();
      if (preset) expect((await putReview(alice, daysFromToday(3))).status).toBe(200);
      const DMService = require('../../services/dmService');
      const realList = DMService.listPodIdsForListing;
      let paused = false;
      // loadContext lists the viewer's pods after it has resolved the owner
      // and computed the viewer's role from that owner read; setAgentReview
      // only enforces that role after this seam.
      const spy = jest.spyOn(DMService, 'listPodIdsForListing').mockImplementation(async (...args) => {
        if (!paused) {
          paused = true;
          await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': bob._id } });
          const byBob = await putReview(bob, daysFromToday(20));
          expect(byBob.status).toBe(200);
        }
        return realList.apply(DMService, args);
      });
      try {
        const byAlice = await putReview(alice, daysFromToday(7));
        expect(paused).toBe(true);
        expect(byAlice.status).toBe(409);
        expect(byAlice.body.code).toBe('review_changed');
      } finally {
        spy.mockRestore();
      }
      expect(await reviews.getReview(String(bot._id))).toMatchObject({ reviewBy: daysFromToday(20), setBy: String(bob._id) });
    });
  });
});
