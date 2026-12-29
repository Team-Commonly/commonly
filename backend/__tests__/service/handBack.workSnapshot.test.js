/**
 * F765 (ADR-038 §8): a hand-back keeps the work its agent was observed doing.
 *
 * When an agent hands back while its owner shares work with the pod, the
 * agent's next work report under that same consent is stored on the hand-back:
 * branch, head and, under `files`, the changed paths. The people's read of the
 * pod's hand-backs shows it to members of a pod that is still private, while
 * the install it was taken under stands. Off deletes it, narrowing to `branch`
 * takes the paths out, and an uninstall hides and deletes it.
 *
 * Real Mongo; the real runtime, hand-back, people's-read and work-sharing
 * routes; the shipped hand_backs migrations on pg-mem, or on real Postgres
 * under INTEGRATION_TEST (the Tier 1 job). Only `auth` (a header naming the
 * caller), the socket and the chat message store are stubbed.
 */
const TIER1 = process.env.INTEGRATION_TEST === 'true';
jest.mock('../../config/db-pg', () => {
  if (process.env.INTEGRATION_TEST === 'true') return jest.requireActual('../../config/db-pg');
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  const mw = (req, res, next) => {
    const id = req.headers['x-test-user'];
    // An agent's bearer token goes through the real middleware.
    if (!id) return real(req, res, next);
    req.user = { id: String(id) };
    req.userId = String(id);
    return next();
  };
  mw.touchLastActive = real.touchLastActive || (() => {});
  return mw;
});
jest.mock('../../config/socket', () => ({
  getIO: () => ({
    to: () => ({ emit: () => {} }),
    // Account deletion closes the person's sockets (config/socketRooms).
    in: () => ({ disconnectSockets: () => {}, socketsLeave: () => {}, fetchSockets: async () => [] }),
  }),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { pool } = require('../../config/db-pg');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Machine = require('../../models/Machine');
const AgentCredential = require('../../models/AgentCredential');
const { AgentInstallation } = require('../../models/AgentRegistry');
const PGPod = require('../../models/pg/Pod');
const PGMessage = require('../../models/pg/Message');
const AgentMessageService = require('../../services/agentMessageService');
const threadRootResolver = require('../../services/threadRootResolver');
const decisions = require('../../services/decisionRequestService');
const handBacks = require('../../services/handBackService');
const { hash } = require('../../utils/secret');
const repo = require('../../repositories/handBackRepository');
const mongoose = require('mongoose');
const Observation = require('../../models/AgentRuntimeObservation');
const agentWorkState = require('../../services/agentWorkState');
const { deleteOwnAccount } = require('../../services/accountDeletionService');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// 0048 (F788) and 0050 (F840): the account deletion below also clears agent
// review setters and what the person's connect lines reported.
const MIGRATION = ['0029_hand_backs.sql', '0032_hand_back_overdue.sql', '0041_hand_back_work_snapshot.sql', '0048_agent_reviews.sql',
  '0050_agent_run_reports.sql']
  .map((file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8')).join('\n');
const SHA = 'b'.repeat(40);

describe('a hand-back keeps the work its agent was observed doing (F765)', () => {
  let app;
  let seq = 0;
  let messageSeq = 5000;

  beforeAll(async () => {
    await setupMongoDb();
    if (TIER1) {
      await runPgMigrations(pool);
      await pool.query('DELETE FROM hand_backs');
    } else {
      await pool.query(MIGRATION);
      // The other Postgres tables account deletion writes, at the columns it uses.
      await pool.query(`
        CREATE TABLE pods (id VARCHAR(24) PRIMARY KEY, type VARCHAR(50) NOT NULL);
        CREATE TABLE pod_members (pod_id VARCHAR(24) NOT NULL, user_id VARCHAR(24) NOT NULL);
        CREATE TABLE users (_id VARCHAR(24) PRIMARY KEY, username VARCHAR(100), profile_picture TEXT,
          updated_at TIMESTAMPTZ);
        CREATE TABLE record_openings (id BIGSERIAL PRIMARY KEY, subject TEXT);
        CREATE TABLE agent_turn_usage (pod_id TEXT, owner_user_id TEXT);
      `);
    }
    app = express();
    app.use(express.json());
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/pods', require('../../routes/handBacks').podHandBacksRouter);
    app.use('/api/registry', require('../../routes/registry/work-sharing'));
    handBacks.registerHandBackSubject();
  });
  afterAll(async () => {
    await closeMongoDb();
    if (TIER1) await pool.end();
  });

  beforeEach(() => {
    jest.spyOn(AgentMessageService, 'postMessage').mockImplementation(async () => {
      messageSeq += 1;
      return { success: true, message: { id: String(messageSeq) } };
    });
    jest.spyOn(PGPod, 'findById').mockResolvedValue({ id: 'pg-pod' });
    jest.spyOn(PGMessage, 'create').mockImplementation(async () => { messageSeq += 1; return { id: messageSeq }; });
    jest.spyOn(PGMessage, 'findById').mockImplementation(async (id) => ({ id, content: 'ruling' }));
    jest.spyOn(threadRootResolver, 'resolveThreadRoot').mockResolvedValue(1);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
  });

  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({
      username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused', ...extra,
    });
  };
  /** An agent with a runtime token (hand-backs) and its owner's daemon key (work reports). */
  const agent = async (owner, name) => {
    seq += 1;
    const machineId = `machine-${seq}`;
    const raw = `cm_agent_${String(seq).padStart(4, '0')}${'f'.repeat(60)}`;
    const daemon = `cm_daemon_${String(seq).padStart(4, '0')}${'d'.repeat(28)}`;
    const bot = await User.create({
      // Not "<name>-…": that reads as an instance id (agentTokenIdentity).
      username: `bot${seq}${name}`, email: `${name}-${seq}@agents.example.com`, password: 'unused', isBot: true,
      botMetadata: { agentName: name, instanceId: 'default', machineId, displayName: name },
      agentRuntimeTokens: [{ tokenHash: hash(raw), label: 'test', createdAt: new Date() }],
    });
    await Machine.create({ ownerUserId: owner._id, machineId, name: `Mac ${seq}` });
    await AgentCredential.create({
      tokenHash: hash(daemon), kind: 'daemon', ownerUserId: owner._id, machineId,
      scopes: ['machine:heartbeat', 'agents:adopt'],
    });
    return {
      bot, name, raw, daemon, owner,
    };
  };

  /**
   * alice owns claude; bob reviews; all three are in a private pod. Each team's
   * agent has its own name: two owners of one name own neither.
   */
  const team = async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const claude = await agent(alice, `claude${seq}`);
    const pod = await Pod.create({
      name: `Repo work ${seq}`, type: 'team', createdBy: alice._id, members: [alice._id, bob._id, claude.bot._id],
      publicRead: false, communityListed: false, joinPolicy: 'invite-only',
    });
    await AgentInstallation.create({
      agentName: claude.name, instanceId: 'default', podId: pod._id, installedBy: alice._id,
      version: '1.0.0', status: 'active', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude-code' } },
    });
    return {
      alice, bob, claude, pod,
    };
  };

  const as = (user) => ({ 'x-test-user': String(user._id) });
  const share = async (t, mode) => {
    const listed = await request(app).get(`/api/registry/agents/${t.claude.name}/work-sharing`).set(as(t.alice));
    const expectedVersion = (listed.body?.pods || []).find((row) => row.podId === String(t.pod._id))?.version;
    const res = await request(app).put(`/api/registry/agents/${t.claude.name}/work-sharing/pods/${t.pod._id}`).set(as(t.alice))
      .send({ mode, ...(expectedVersion ? { expectedVersion } : {}) });
    if (res.status !== 200) throw new Error(`share ${mode}: ${res.status} ${JSON.stringify(res.body)}`);
    return res;
  };
  const report = (t, work) => request(app)
    .post('/api/agents/runtime/observation').set('Authorization', `Bearer ${t.claude.daemon}`)
    .send({
      agentName: t.claude.name, instanceId: 'default', event: 'work', podId: String(t.pod._id), work,
    });
  const tree = (paths = ['src/auth.ts', 'src/login.ts'], extra = {}) => ({
    repo: 'github.com/team/app', branch: 'feature/login', headSha: SHA, paths, pathsTruncated: false,
    untrackedCount: 2, ...extra,
  });

  const handedBack = async (t) => {
    const plan = await request(app)
      .post(`/api/agents/runtime/pods/${t.pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${t.claude.raw}`)
      .send({ reviewerUserId: String(t.bob._id), asked: { text: 'Fix the login test' }, plan: 'Pin the clock.' });
    if (plan.status !== 201) throw new Error(`plan-send: ${plan.status} ${JSON.stringify(plan.body)}`);
    const { id, decisionId } = plan.body.handBack;
    const accepted = await decisions.chooseDecision({
      decisionId: String(decisionId), callerUserId: String(t.bob._id), value: 'Accept', reason: 'Go ahead',
    });
    expect(accepted.status).toBe(200);
    const res = await request(app)
      .post(`/api/agents/runtime/hand-backs/${id}/hand-back`)
      .set('Authorization', `Bearer ${t.claude.raw}`)
      .send({ changed: [{ kind: 'file', ref: 'src/auth.ts' }], checked: [], unverified: [] });
    expect(res.status).toBeLessThan(300);
    return id;
  };
  const columns = async (id) => (await pool.query(
    `SELECT work_snapshot, work_snapshot_due_by, work_snapshot_grant, work_snapshot_installation,
       work_snapshot_generation, work_snapshot_giver, work_snapshot_revision FROM hand_backs WHERE id = $1`,
    [id],
  )).rows[0];
  // The read deletes a snapshot it hides without waiting for the write. On real
  // databases under a loaded CI runner that write can take well over 200 ms,
  // so wait up to five seconds for it before asserting it landed.
  const snapshotCleared = async (id) => {
    for (let i = 0; i < 100 && (await columns(id)).work_snapshot; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return (await columns(id)).work_snapshot;
  };
  const shown = async (t, viewer = t.bob) => {
    const res = await request(app).get(`/api/pods/${t.pod._id}/hand-backs`).set(as(viewer));
    expect(res.status).toBe(200);
    return res.body.handBacks;
  };
  const consentOf = async (t) => (await AgentInstallation.findOne({ podId: t.pod._id }).lean()).workSharing;
  // The install row the team's consent is written on, and its revision now.
  const rowOf = async (t) => {
    const row = await AgentInstallation.findOne({ podId: t.pod._id, instanceId: 'default' }).lean();
    return { installationId: String(row._id), revision: Number(row.workSharingRevision) || 0, grant: row.workSharing?.grantId };
  };

  test('the first report after the hand-back is kept: branch, head, paths and untracked count, never the repo', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    const waiting = await columns(id);
    expect(waiting.work_snapshot).toBeNull();
    expect(waiting.work_snapshot_due_by).toBeTruthy();
    expect(waiting.work_snapshot_grant).toBe(String((await consentOf(t)).grantId));

    expect((await report(t, tree())).body).toEqual({ recorded: true });
    const stored = await columns(id);
    expect(stored.work_snapshot).toEqual({
      branch: 'feature/login', headSha: SHA, mode: 'files', observedAt: expect.any(String),
      paths: ['src/auth.ts', 'src/login.ts'], pathsTruncated: false, untrackedCount: 2,
    });
    // The grant stays with it: it shows only while that consent stands.
    expect(stored).toMatchObject({
      work_snapshot_due_by: null,
      work_snapshot_grant: waiting.work_snapshot_grant,
      work_snapshot_generation: 0,
      work_snapshot_giver: String(t.alice._id),
    });

    // A later report changes the live record, never the snapshot.
    expect((await report(t, tree(['README.md']))).body).toEqual({ recorded: true });
    expect((await columns(id)).work_snapshot).toEqual(stored.work_snapshot);

    // Members read it with the record, and never the columns behind it.
    const [record] = await shown(t);
    expect(record.workSnapshot).toEqual(stored.work_snapshot);
    expect(Object.keys(record).filter((key) => /grant|giver|generation|installation/i.test(key))).toEqual([]);
  });

  test('the agent\'s own read of the record never carries it', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    expect((await columns(id)).work_snapshot).not.toBeNull();
    const res = await request(app).get(`/api/agents/runtime/hand-backs/${id}`).set('Authorization', `Bearer ${t.claude.raw}`);
    expect(res.status).toBe(200);
    expect(res.body.handBack).not.toHaveProperty('workSnapshot');
  });

  test('a hand-back filed while sharing is off waits for nothing, and a later report stores nothing', async () => {
    const t = await team();
    const id = await handedBack(t);
    expect(await columns(id)).toMatchObject({ work_snapshot: null, work_snapshot_due_by: null });
    await share(t, 'files');
    expect((await report(t, tree())).body).toEqual({ recorded: true });
    expect((await columns(id)).work_snapshot).toBeNull();
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
  });

  test('a report under a newer consent, or after the window, stores nothing', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    // Off and on again: a new grant, so not the consent it was filed under.
    await share(t, 'off');
    await share(t, 'files');
    expect((await report(t, tree())).body).toEqual({ recorded: true });
    expect((await columns(id)).work_snapshot).toBeNull();

    const late = await team();
    await share(late, 'files');
    const lateId = await handedBack(late);
    await pool.query('UPDATE hand_backs SET work_snapshot_due_by = $2 WHERE id = $1', [lateId, new Date(Date.now() - 1000)]);
    expect((await report(late, tree())).body).toEqual({ recorded: true });
    expect((await columns(lateId)).work_snapshot).toBeNull();
  });

  test('a first report that finds no repo ends the wait', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    expect((await report(t, null)).status).toBe(200);
    expect(await columns(id)).toMatchObject({ work_snapshot: null, work_snapshot_due_by: null });
    await report(t, tree());
    expect((await columns(id)).work_snapshot).toBeNull();
  });

  test('under branch, only the branch and head are kept', async () => {
    const t = await team();
    await share(t, 'branch');
    const id = await handedBack(t);
    await report(t, tree([], { untrackedCount: 0 }));
    expect((await columns(id)).work_snapshot).toEqual({
      branch: 'feature/login', headSha: SHA, mode: 'branch', observedAt: expect.any(String),
    });
  });

  test('narrowing to branch takes the paths out, and Off deletes the snapshot', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    const { observedAt } = (await columns(id)).work_snapshot;

    await share(t, 'branch');
    expect((await columns(id)).work_snapshot).toEqual({
      branch: 'feature/login', headSha: SHA, mode: 'branch', observedAt,
    });

    await share(t, 'off');
    expect(await columns(id)).toEqual({
      work_snapshot: null,
      work_snapshot_due_by: null,
      work_snapshot_grant: null,
      work_snapshot_installation: null,
      work_snapshot_generation: null,
      work_snapshot_giver: null,
      work_snapshot_revision: null,
    });
  });

  test('a save of Off or branch holds on the read even when its cleanup never ran', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    const { observedAt } = (await columns(id)).work_snapshot;

    // The consent changed, but the snapshot columns were not touched.
    await AgentInstallation.updateOne({ podId: t.pod._id }, { $set: { 'workSharing.mode': 'branch' } });
    expect((await shown(t))[0].workSnapshot).toEqual({
      branch: 'feature/login', headSha: SHA, mode: 'branch', observedAt,
    });
    expect((await columns(id)).work_snapshot.paths).toEqual(['src/auth.ts', 'src/login.ts']);

    await AgentInstallation.updateOne({ podId: t.pod._id }, { $set: { 'workSharing.mode': 'off' } });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    expect(await snapshotCleared(id)).toBeNull();
  });

  test('an agent in the pod reading with its own user token gets no snapshot', async () => {
    const t = await team();
    await share(t, 'files');
    await handedBack(t);
    await report(t, tree());
    expect((await shown(t))[0].workSnapshot).toBeTruthy();
    // The agent is a member; the route lets a bot's user token through.
    const asAgent = await request(app).get(`/api/pods/${t.pod._id}/hand-backs`).set(as(t.claude.bot));
    expect(asAgent.status).toBe(200);
    expect(asAgent.body.handBacks[0]).not.toHaveProperty('workSnapshot');
  });

  test('it hides while its giver is out of the pod, and shows again when they are back', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    await Pod.updateOne({ _id: t.pod._id }, { $pull: { members: t.alice._id } });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    // Hidden, not deleted: the consent may stand again.
    expect((await columns(id)).work_snapshot).not.toBeNull();
    await Pod.updateOne({ _id: t.pod._id }, { $push: { members: t.alice._id } });
    expect((await shown(t))[0].workSnapshot).toBeTruthy();
  });

  test('a change of consent ends the wait, and widening keeps a branch snapshot as it was', async () => {
    const t = await team();
    await share(t, 'files');
    const waiting = await handedBack(t);
    await share(t, 'branch');
    expect(await columns(waiting)).toMatchObject({ work_snapshot_due_by: null, work_snapshot_grant: null });
    await report(t, tree());
    expect((await columns(waiting)).work_snapshot).toBeNull();

    // A wait set under the new grant before the change's cleanup ran is kept.
    const raced = await team();
    await share(raced, 'files');
    const racedId = await handedBack(raced);
    const { grantId } = await consentOf(raced);
    const { installationId, revision } = await rowOf(raced);
    await repo.rewriteWorkSnapshots({
      podId: String(raced.pod._id), agentUserIds: [String(raced.claude.bot._id)], mode: 'files',
      replaced: String(new mongoose.Types.ObjectId()), grant: String(grantId), installationId, revision,
    });
    expect(await columns(racedId)).toMatchObject({ work_snapshot_grant: String(grantId) });
    expect((await columns(racedId)).work_snapshot_due_by).toBeTruthy();

    const kept = await team();
    await share(kept, 'branch');
    const id = await handedBack(kept);
    await report(kept, tree([], { untrackedCount: 0 }));
    const branchOnly = (await columns(id)).work_snapshot;
    await share(kept, 'files');
    expect(await columns(id)).toMatchObject({
      work_snapshot: branchOnly, work_snapshot_grant: String((await consentOf(kept)).grantId),
    });
    expect((await shown(kept))[0].workSnapshot).toEqual(branchOnly);
  });

  test('a snapshot a change of consent missed stays hidden, and the sweep deletes it', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    // Narrowed to branch, and the move of its snapshots never ran.
    await AgentInstallation.updateOne({ podId: t.pod._id }, {
      $set: { 'workSharing.mode': 'branch', 'workSharing.grantId': new mongoose.Types.ObjectId() },
    });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    // Widening again moves only what the narrowing held: the paths never come back.
    await share(t, 'files');
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    expect((await columns(id)).work_snapshot.paths).toEqual(['src/auth.ts', 'src/login.ts']);

    // Not while the change could still be moving it, and then it goes.
    await handBacks.sweepHandBacks(new Date());
    expect((await columns(id)).work_snapshot).not.toBeNull();
    await handBacks.sweepHandBacks(new Date(Date.now() + 11 * 60 * 1000));
    expect((await columns(id)).work_snapshot).toBeNull();
  });

  test('the sweep deletes an uninstalled agent\'s snapshots in a pod nobody reads', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    await AgentInstallation.updateOne({ podId: t.pod._id }, { $set: { status: 'uninstalled' } });
    await handBacks.sweepHandBacks(new Date());
    expect((await columns(id)).work_snapshot).toBeNull();
  });

  test('a wrapper that says its committed diff ran is kept on the snapshot, never on the live record', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    expect((await report(t, tree(undefined, { committedRead: 'yes' }))).status).toBe(400);
    expect((await report(t, tree(undefined, { committedRead: true }))).body).toEqual({ recorded: true });
    expect((await columns(id)).work_snapshot.committedRead).toBe(true);
    expect((await Observation.findOne({ agentUserId: t.claude.bot._id }).lean()).work).not.toHaveProperty('committedRead');

    const narrow = await team();
    await share(narrow, 'branch');
    const branchId = await handedBack(narrow);
    await report(narrow, tree([], { committedRead: true }));
    expect((await columns(branchId)).work_snapshot).not.toHaveProperty('committedRead');
  });

  test('Off also ends a wait that no report has filled yet', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await share(t, 'off');
    expect(await columns(id)).toMatchObject({ work_snapshot_due_by: null, work_snapshot_grant: null });
  });

  test('it shows only to members of a pod that is still private', async () => {
    const t = await team();
    await share(t, 'files');
    await handedBack(t);
    await report(t, tree());
    expect((await shown(t))[0].workSnapshot).toBeTruthy();

    // An instance admin who isn't a member reads the pod's records (canViewPod), but no snapshot.
    const admin = await person('admin', { role: 'admin' });
    const asAdmin = await request(app).get(`/api/pods/${t.pod._id}/hand-backs`).set(as(admin));
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.handBacks[0]).not.toHaveProperty('workSnapshot');

    // A pod that opens hides it, and closing again shows it: hidden, not deleted.
    await Pod.updateOne({ _id: t.pod._id }, { $set: { publicRead: true } });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    await Pod.updateOne({ _id: t.pod._id }, { $set: { publicRead: false } });
    expect((await shown(t))[0].workSnapshot).toBeTruthy();
  });

  test('an uninstall hides it and deletes it, and a reinstall does not bring it back', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    await AgentInstallation.updateOne({ podId: t.pod._id }, { $set: { status: 'uninstalled' } });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
    expect(await snapshotCleared(id)).toBeNull();
    await AgentInstallation.updateOne({ podId: t.pod._id }, { $set: { status: 'active' } });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
  });

  test('the consent giver\'s account deletion clears the snapshots taken under their consent', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    const other = await team();
    await share(other, 'files');
    const otherId = await handedBack(other);
    await report(other, tree());

    await deleteOwnAccount(String(t.alice._id), '', 'unused');
    expect((await columns(id)).work_snapshot).toBeNull();
    expect((await columns(otherId)).work_snapshot).not.toBeNull();
  });

  // The installation row that decides an agent's consent in a pod is its
  // oldest active one (agentWorkState.decidingRows). A snapshot taken under a
  // newer duplicate shows only while that duplicate decides.
  test('a snapshot taken under a newer duplicate hides once an older row without consent decides', async () => {
    const t = await team();
    const legacyId = mongoose.Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 3600);
    await AgentInstallation.collection.insertOne({
      _id: legacyId, agentName: t.claude.name, instanceId: 'Default', podId: t.pod._id, installedBy: t.alice._id,
      version: '1.0.0', status: 'paused', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude-code' } },
    });
    await share(t, 'files');
    const id = await handedBack(t);
    await report(t, tree());
    expect((await columns(id)).work_snapshot.paths).toEqual(['src/auth.ts', 'src/login.ts']);
    expect((await shown(t))[0].workSnapshot).toBeTruthy();

    await AgentInstallation.collection.updateOne({ _id: legacyId }, { $set: { status: 'active' } });
    const listed = await shown(t);
    expect(listed[0]).not.toHaveProperty('workSnapshot');
    expect(JSON.stringify(listed)).not.toContain('src/login.ts');
    // Hidden, not deleted: it shows again once the newer row decides again.
    await AgentInstallation.collection.updateOne({ _id: legacyId }, { $set: { status: 'paused' } });
    expect((await shown(t))[0].workSnapshot).toBeTruthy();
  });

  // The pod is read again after the ownership lookups, so a giver who leaves
  // while they run takes the snapshot with them in that same response.
  test('a giver who leaves the pod during the read is caught by the pod read after it', async () => {
    const t = await team();
    await share(t, 'files');
    await handedBack(t);
    await report(t, tree());
    expect((await shown(t))[0].workSnapshot).toBeTruthy();

    const owns = agentWorkState.giverOwnsAgent;
    jest.spyOn(agentWorkState, 'giverOwnsAgent').mockImplementation(async (...args) => {
      await Pod.updateOne({ _id: t.pod._id }, { $pull: { members: t.alice._id } });
      return owns(...args);
    });
    expect((await shown(t))[0]).not.toHaveProperty('workSnapshot');
  });

  // Ownership is read again with the pod, so someone else installing the
  // agent while the first lookup runs hides it in that same response.
  test('a giver who stops owning the agent during the read is caught by the ownership read after it', async () => {
    const t = await team();
    await share(t, 'files');
    await handedBack(t);
    await report(t, tree());
    expect((await shown(t))[0].workSnapshot).toBeTruthy();

    const owns = agentWorkState.giverOwnsAgent;
    let installed = false;
    jest.spyOn(agentWorkState, 'giverOwnsAgent').mockImplementation(async (...args) => {
      const owned = await owns(...args);
      if (!installed) {
        installed = true;
        const elsewhere = await Pod.create({
          name: `Bob's room ${seq}`, type: 'team', createdBy: t.bob._id, members: [t.bob._id, t.claude.bot._id],
          publicRead: false, communityListed: false, joinPolicy: 'invite-only',
        });
        await AgentInstallation.create({
          agentName: t.claude.name, instanceId: 'default', podId: elsewhere._id, installedBy: t.bob._id,
          version: '1.0.0', status: 'active', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude-code' } },
        });
      }
      return owned;
    });
    const listed = await shown(t);
    expect(installed).toBe(true);
    expect(listed[0]).not.toHaveProperty('workSnapshot');
    expect(JSON.stringify(listed)).not.toContain('src/login.ts');
  });

  // The report's receive time is taken before its own live write: one
  // received before the filing never fills the wait, even if it lands after.
  test('a report received before the hand-back was filed never fills it', async () => {
    const t = await team();
    await share(t, 'files');
    const id = await handedBack(t);
    const { handedBackAt } = await repo.findById(id);
    const consent = await consentOf(t);
    const { installationId } = await rowOf(t);
    expect(await repo.fillWorkSnapshots({
      agentUserId: String(t.claude.bot._id), podId: String(t.pod._id), grantId: String(consent.grantId),
      now: new Date(new Date(handedBackAt).getTime() - 1),
      snapshot: { branch: 'old', headSha: SHA, mode: 'files', observedAt: new Date().toISOString(), paths: ['old.ts'] },
      installationId, generation: 0, giver: String(t.alice._id),
    })).toBe(0);
    expect((await columns(id)).work_snapshot_due_by).toBeTruthy();
    await report(t, tree());
    expect((await columns(id)).work_snapshot.paths).toEqual(['src/auth.ts', 'src/login.ts']);
  });

  // A consent change's cleanup runs after its write and can be delayed past
  // later ones. Each wait and snapshot carries the consent revision it was
  // taken under, and a cleanup leaves anything from a later one.
  test('an Off whose cleanup runs late leaves what a later consent stored, and a later Off removes it', async () => {
    const t = await team();
    await share(t, 'files');
    await share(t, 'off');
    const off = await rowOf(t);
    await share(t, 'files');
    const filled = await handedBack(t);
    await report(t, tree());
    const waiting = await handedBack(t);
    expect((await columns(filled)).work_snapshot).not.toBeNull();
    expect((await columns(waiting)).work_snapshot_due_by).toBeTruthy();

    // The first Off's cleanup, arriving only now.
    await repo.rewriteWorkSnapshots({
      podId: String(t.pod._id), agentUserIds: [String(t.claude.bot._id)], mode: 'off',
      replaced: null, grant: null, installationId: off.installationId, revision: off.revision,
    });
    expect((await columns(filled)).work_snapshot).not.toBeNull();
    expect((await columns(waiting)).work_snapshot_due_by).toBeTruthy();
    expect((await shown(t)).find((row) => row.id === filled).workSnapshot).toBeTruthy();

    await share(t, 'off');
    expect(await columns(filled)).toMatchObject({ work_snapshot: null, work_snapshot_revision: null });
    expect(await columns(waiting)).toMatchObject({ work_snapshot_due_by: null, work_snapshot_grant: null });
  });

  test('a change of consent whose cleanup runs late never ends a later consent\'s wait', async () => {
    const t = await team();
    await share(t, 'files');
    const first = (await consentOf(t)).grantId;
    await share(t, 'branch');
    const narrowed = await rowOf(t);
    await share(t, 'files');
    const id = await handedBack(t);
    const later = await rowOf(t);
    expect(await columns(id)).toMatchObject({
      work_snapshot_grant: String(later.grant), work_snapshot_installation: later.installationId,
      work_snapshot_revision: later.revision,
    });

    // The files-to-branch change's cleanup, arriving only now.
    await repo.rewriteWorkSnapshots({
      podId: String(t.pod._id), agentUserIds: [String(t.claude.bot._id)], mode: 'branch',
      replaced: String(first), grant: String(narrowed.grant), installationId: narrowed.installationId,
      revision: narrowed.revision,
    });
    expect((await columns(id)).work_snapshot_due_by).toBeTruthy();
    await report(t, tree());
    expect((await columns(id)).work_snapshot.paths).toEqual(['src/auth.ts', 'src/login.ts']);
  });

  test('a hand-back whose card failed and was undone loses its wait', async () => {
    const t = await team();
    await share(t, 'files');
    const plan = await request(app)
      .post(`/api/agents/runtime/pods/${t.pod._id}/hand-backs`)
      .set('Authorization', `Bearer ${t.claude.raw}`)
      .send({ reviewerUserId: String(t.bob._id), asked: { text: 'Fix the login test' }, plan: 'Pin the clock.' });
    const { id, decisionId } = plan.body.handBack;
    await decisions.chooseDecision({
      decisionId: String(decisionId), callerUserId: String(t.bob._id), value: 'Accept', reason: 'Go ahead',
    });
    jest.spyOn(decisions, 'requestDecision').mockRejectedValueOnce(new Error('card post failed'));
    const res = await request(app)
      .post(`/api/agents/runtime/hand-backs/${id}/hand-back`)
      .set('Authorization', `Bearer ${t.claude.raw}`)
      .send({ changed: [{ kind: 'file', ref: 'src/auth.ts' }], checked: [], unverified: [] });
    expect(res.status).toBe(500);
    expect(await repo.findById(id)).toMatchObject({ status: 'plan_accepted' });
    expect(await columns(id)).toMatchObject({ work_snapshot: null, work_snapshot_due_by: null, work_snapshot_grant: null });
  });
});
