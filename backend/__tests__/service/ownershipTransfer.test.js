/**
 * F659: handing an agent or a pod to another person.
 *
 * Real Mongo and the real routes: ownership-transfers, pods (leave and remove a
 * member), agent-binding (/assigned, for the old owner's daemon). The handover
 * records are in an in-memory Postgres with migration 0042 applied. Only `auth`
 * is replaced, by a header naming the caller, and the Postgres pod model, so
 * the mirror write of a pod's new creator can be seen.
 */
jest.mock('../../middleware/auth', () => {
  const mw = (req, res, next) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ message: 'no user' });
    req.user = { id: String(id) };
    // An instance admin, for the routes that read the role from the request.
    if (req.headers['x-test-role']) req.user.role = String(req.headers['x-test-role']);
    req.userId = String(id);
    // An agent holding a user token: the real auth sets botCaller for it.
    if (req.headers['x-test-bot']) req.botCaller = { username: String(id) };
    return next();
  };
  mw.touchLastActive = () => {};
  return mw;
});
const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../models/pg/Pod', () => ({
  updateCreator: jest.fn(async () => ({})),
  removeMember: jest.fn(async () => ({})),
  addMember: jest.fn(async () => ({})),
  findById: jest.fn(async () => null),
  create: jest.fn(async () => ({})),
  update: jest.fn(async () => ({})),
}));

// The real-database tier sets PG_HOST for every suite. Here it would switch on
// the Postgres mirror models, which bind their pool when they load, before
// this suite's in-memory store exists; so the suite runs as the unit tier
// does, and the tests that want the mirror set it themselves.
const tierPgHost = process.env.PG_HOST;
delete process.env.PG_HOST;

const express = require('express');
const rateLimit = require('express-rate-limit');
const request = require('supertest');
const mongoose = require('mongoose');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentCredential = require('../../models/AgentCredential');
const Machine = require('../../models/Machine');
const AgentMemory = require('../../models/AgentMemory');
const AttentionItem = require('../../models/AttentionItem');
const AuditLog = require('../../models/AuditLog');
const RoomGrant = require('../../models/RoomGrant');
const transferRepo = require('../../repositories/ownershipTransferRepository');
const PGPod = require('../../models/pg/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { ownsRuntimeIdentity, setIdentityDmRowsStatus } = require('../../services/runtimeIdentityOwnership');
const AgentEventService = require('../../services/agentEventService');
const DMService = require('../../services/dmService');
const outboundUrlGuard = require('../../services/outboundUrlGuard');
const attentionItemService = require('../../services/attentionItemService');
const ownershipTransferService = require('../../services/ownershipTransferService');
const { hash } = require('../../utils/secret');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { startOwnershipTransferStore, setDatabaseClockAhead } = require('../utils/ownershipTransferStore');

/** Every handover record, or those with this status, as the repository reads them. */
const transferRecords = async (status) => {
  const { rows } = status
    ? await mockDbPg.pool.query('SELECT id FROM ownership_transfers WHERE status = $1', [status])
    : await mockDbPg.pool.query('SELECT id FROM ownership_transfers');
  return Promise.all(rows.map((row) => transferRepo.findById(row.id)));
};
const transferStatus = async (id) => (await transferRepo.findById(String(id))).status;
const setTransfer = (id, column, value) => mockDbPg.pool.query(
  `UPDATE ownership_transfers SET ${column} = $2 WHERE id = $1`, [String(id), value],
);

const podDeletion = require('../../services/podDeletionService');

const claimTiming = { ...podDeletion.deleteClaimTiming };
// A delete claim's renewal: it asks for a claim still in force and moves the stamp.
// A delete claim's renewal, told by its shape (the claim's own id in the
// filter, only the time in the update), not by the live-claim predicate a
// renewal's filter carries: that predicate is what some tests here pin.
const isRenewal = (args) => Boolean(args[0]?.deleteClaimId && args[1]?.$set?.deletingAt
  && Object.keys(args[1]).length === 1 && Object.keys(args[1].$set).length === 1);

describe('handing an agent or a pod to another person (F659)', () => {
  let app;
  let seq = 0;

  beforeAll(async () => {
    await setupMongoDb();
    mockDbPg.pool = await startOwnershipTransferStore();
    await RoomGrant.syncIndexes();
    app = express();
    app.use(express.json());
    app.use('/api/ownership-transfers', require('../../routes/ownershipTransfers'));
    app.use('/api/pods', require('../../routes/pods'));
    app.use('/api/agent-binding', require('../../routes/agentBinding'));
    app.use('/api/registry', require('../../routes/registry/agent-tokens'));
    app.use('/api/registry', require('../../routes/registry/agent-config'));
    app.use('/api/registry', require('../../routes/registry/provision'));
    app.use('/api/registry', require('../../routes/registry/install'));
  });
  afterAll(async () => {
    await closeMongoDb();
    if (tierPgHost !== undefined) process.env.PG_HOST = tierPgHost;
  });
  afterEach(async () => {
    Object.assign(podDeletion.deleteClaimTiming, claimTiming);
    setDatabaseClockAhead(0);
    await clearMongoDb();
    await mockDbPg.pool.query('DELETE FROM ownership_transfers');
    await mockDbPg.pool.query('DELETE FROM agent_installers');
    await mockDbPg.pool.query('DELETE FROM agent_install_pods');
    jest.clearAllMocks();
  });

  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({
      username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused', ...extra,
    });
  };
  /** People whose deletion can't be taken back any more: the request marker and the cleanup receipt. */
  const deleting = async (...people) => {
    const AccountDeletion = require('../../models/AccountDeletion');
    await User.updateMany({ _id: { $in: people.map((one) => one._id) } }, { $set: { accountDeletionRequestedAt: new Date() } });
    await Promise.all(people.map((one) => AccountDeletion.updateOne(
      { _id: one._id }, { $setOnInsert: { createdAt: new Date() } }, { upsert: true },
    )));
  };
  const as = (user) => ({ 'x-test-user': String(user._id) });
  const post = (user, path, body = {}) => request(app).post(`/api/ownership-transfers${path}`).set(as(user)).send(body);

  const teamPod = (creator, members, extra = {}) => Pod.create({
    name: `Team ${seq += 1}`, type: 'team', createdBy: creator._id, members: members.map((m) => m._id),
    publicRead: false, communityListed: false, joinPolicy: 'invite-only', ...extra,
  });
  const dmPod = (person1, bot) => Pod.create({
    name: `DM ${seq += 1}`, type: 'agent-room', createdBy: person1._id, members: [person1._id, bot._id],
  });

  /** An agent owned by `owner`, bound to the owner's computer, with a runtime key. */
  const agent = async (owner, name = 'claude', instanceId = 'default') => {
    const username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(name), instanceId);
    const bot = await User.create({
      username, email: `${username}@agents.commonly.local`, password: 'unused', isBot: true,
      botMetadata: {
        agentName: name, instanceId, displayName: 'Scout', ownerUserId: owner._id,
        machineId: `mach-${seq}`, requestedMachineId: null,
      },
    });
    seq += 1;
    const daemon = `cm_daemon_${String(seq).padStart(4, '0')}${'d'.repeat(28)}`;
    await Machine.create({ ownerUserId: owner._id, machineId: bot.botMetadata.machineId, name: `Mac ${seq}` });
    await AgentCredential.create({
      tokenHash: hash(daemon), kind: 'daemon', ownerUserId: owner._id, machineId: bot.botMetadata.machineId,
      scopes: ['machine:heartbeat', 'agents:adopt'],
    });
    const runtime = await AgentCredential.create({
      tokenHash: hash(`cm_agent_${String(seq).padStart(40, '0')}`), kind: 'runtime',
      ownerUserId: owner._id, agentUserId: bot._id, scopes: ['agent:runtime'],
    });
    await AgentMemory.create({ agentName: name, instanceId, content: 'what it learned' });
    return { bot, name, instanceId, runtime, daemon };
  };
  const install = (seat, pod, installer, status = 'active') => AgentInstallation.create({
    agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: installer._id,
    version: '1.0.0', status, config: { runtime: { runtimeType: 'wrapper', adapter: 'claude' } },
  });
  const grant = (owner, seat, pod) => RoomGrant.create({
    grantId: `grant_${new mongoose.Types.ObjectId().toString()}`,
    connectionId: new mongoose.Types.ObjectId().toString(),
    installationId: 'install-1',
    target: { kind: 'pod', id: String(pod._id) },
    tools: ['github.list_issues'],
    writeMode: 'read',
    audience: [String(seat.bot._id)],
    expiresAt: new Date(Date.now() + 3_600_000),
    brokerId: 'github-app',
    ownerId: String(owner._id),
  });

  /** Ana owns Scout, installed in two team pods Ben is in, plus Ana's DM with it. */
  const scene = async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const cy = await person('cy');
    const seat = await agent(ana);
    const podA = await teamPod(ana, [ana, ben, cy, seat.bot]);
    const podB = await teamPod(cy, [cy, ana, ben, seat.bot]);
    const dm = await dmPod(ana, seat.bot);
    const benDm = await dmPod(ben, seat.bot);
    await install(seat, podA, ana);
    await install(seat, podB, ana);
    await install(seat, dm, ana);
    await install(seat, benDm, ben);
    return { ana, ben, cy, seat, podA, podB, dm, benDm };
  };
  const offerTo = async (from, seat, to) => {
    const res = await post(from, '', { kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(to._id) });
    expect(res.status).toBe(201);
    return res.body.transfer;
  };
  const rowsOf = async (seat) => AgentInstallation.find({ agentName: seat.name, instanceId: seat.instanceId }).lean();
  /**
   * Wakes the agent in a pod and returns once the wake's webhook lookup has
   * run and every delivery it started has reached the endpoint, rather than
   * after a fixed wait. The lookup runs after enqueue returns; each delivery
   * starts with the digest step, and posts once that settles.
   */
  const wakeAndSettle = async (podId) => {
    const realFind = AgentInstallation.find;
    const realDigest = AgentEventService.attachLegacyDigest;
    let lookup;
    const started = [];
    const finds = jest.spyOn(AgentInstallation, 'find').mockImplementation(function keepLookup(...args) {
      const query = realFind.apply(AgentInstallation, args);
      if (!lookup && args[0]?.status === 'active' && args[0]?.podId) {
        const lean = query.lean.bind(query);
        // One promise for the query, so enqueue's handler and this wait share
        // a single run of it.
        query.lean = (...leanArgs) => {
          lookup = lean(...leanArgs).exec();
          return lookup;
        };
      }
      return query;
    });
    const digests = jest.spyOn(AgentEventService, 'attachLegacyDigest').mockImplementation((...args) => {
      const done = realDigest.apply(AgentEventService, args);
      started.push(done);
      return done;
    });
    try {
      await AgentEventService.enqueue({ agentName: 'claude', instanceId: 'default', podId, type: 'chat.message' });
      expect(lookup).toBeDefined();
      // Enqueue's own handler on the lookup runs before this await resumes.
      await lookup;
      await Promise.allSettled(started);
      // What's left of each delivery before its post is promise steps only.
      await new Promise((resolve) => { setImmediate(resolve); });
    } finally {
      finds.mockRestore();
      digests.mockRestore();
    }
    return started.length;
  };

  describe('an agent', () => {
    test('the recipient is asked, and accepting moves the owner, the pod rows and nothing else', async () => {
      const { ana, ben, cy, seat, podA, podB, dm, benDm } = await scene();
      const anaGrant = await grant(ana, seat, podA);
      const cyGrant = await grant(cy, seat, podB);
      // A DM it opened with another agent.
      const peer = await agent(cy, 'codex');
      const agentDm = await Pod.create({
        name: 'DM claude codex', type: 'agent-dm', createdBy: seat.bot._id, members: [seat.bot._id, peer.bot._id],
        agentDmPairKey: DMService.agentDmPairKey(String(seat.bot._id), String(peer.bot._id)),
      });
      await install(seat, agentDm, seat.bot);
      // Cy's room with it, whose row was already uninstalled: the agent is still a member.
      const cyDm = await dmPod(cy, seat.bot);
      await install(seat, cyDm, cy, 'uninstalled');
      // Ana's endpoint and keys on its row in pod A, and her admin channel with it.
      const secrets = {
        webhookUrl: 'https://ana.example.com/hook?secret=s1', webhookSecret: 'whsec-ana',
        authProfiles: { anthropic: { key: 'ana-provider-key' } }, skillEnv: [{ name: 'ANA_KEY', value: 'v' }],
      };
      await AgentInstallation.updateOne({ podId: podA._id, agentName: 'claude' }, {
        $set: { config: { runtime: { runtimeType: 'webhook', ...secrets } } },
      });
      // Ben's own room with it carries Ana's endpoint too, and names her, as a
      // hosted room names the agent's owner.
      await AgentInstallation.updateOne({ podId: benDm._id, agentName: 'claude' }, {
        $set: { installedBy: ana._id, config: { runtime: { runtimeType: 'webhook', ...secrets } } },
      });
      const adminPod = await Pod.create({
        name: 'Admin: claude', description: 'Admin & owner channel for claude', type: 'agent-admin',
        createdBy: ana._id, members: [seat.bot._id, ana._id],
      });
      const posted = jest.spyOn(outboundUrlGuard, 'postToPublicAddress')
        .mockResolvedValue({ ok: false, status: 503, text: '' });
      const wake = () => wakeAndSettle(podA._id);
      // Before the handover, pod A's events go to Ana's endpoint.
      await wake();
      expect(posted).toHaveBeenCalledTimes(1);
      expect(posted.mock.calls[0][0]).toBe(secrets.webhookUrl);

      const assigned = async () => {
        const res = await request(app).get('/api/agent-binding/assigned').set('Authorization', `Bearer ${seat.daemon}`);
        expect(res.status).toBe(200);
        return res.body.agents.map((row) => row.agentName);
      };
      expect(await assigned()).toContain('claude');

      const offered = await offerTo(ana, seat, ben);
      expect(offered).toMatchObject({
        kind: 'agent', agentName: 'claude', instanceId: 'default', agentLabel: 'Scout', starter: 'owner',
        from: { id: String(ana._id) }, to: { id: String(ben._id) },
      });
      // Nothing moved yet.
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      const row = await AttentionItem.findOne({ recipientUserId: ben._id, 'source.type': 'ownership_transfer' }).lean();
      expect(row).toMatchObject({
        kind: 'approval', status: 'open', source: { id: offered.id }, actorName: ana.username,
        i18n: {
          title: { key: 'ownershipOfferAgent', params: { name: ana.username, agent: 'Scout' } },
          detail: { key: 'ownershipOfferAgentDetail' },
        },
      });
      expect([String(podA._id), String(podB._id)]).toContain(String(row.podId));
      const listed = await request(app).get('/api/ownership-transfers').set(as(ben));
      expect(listed.body.incoming.map((t) => t.id)).toEqual([offered.id]);
      expect((await request(app).get('/api/ownership-transfers').set(as(ana))).body.outgoing.map((t) => t.id))
        .toEqual([offered.id]);

      const accepted = await post(ben, `/${offered.id}/accept`);
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({
        // Pod A, pod B, and Ben's room, whose row named Ana.
        transfer: { status: 'accepted' }, rowsRewritten: 3, configCleared: 1, dmsKept: 1, dmsEnded: 2, dmsLeft: 3, adminPodsLeft: 1,
        grantsEnded: 1, bindingReleased: true,
      });

      const bot = await User.findById(seat.bot._id).lean();
      expect(String(bot.botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(bot.botMetadata.machineId).toBeNull();
      expect(bot.username).toBe(seat.bot.username);
      const rows = await rowsOf(seat);
      const byPod = (pod) => rows.find((r) => String(r.podId) === String(pod._id));
      expect(String(byPod(podA).installedBy)).toBe(String(ben._id));
      expect(String(byPod(podB).installedBy)).toBe(String(ben._id));
      // Ben's own room carries on, names him, and loses Ana's endpoint.
      expect(byPod(benDm)).toMatchObject({ status: 'active' });
      expect(String(byPod(benDm).installedBy)).toBe(String(ben._id));
      for (const key of Object.keys(secrets)) expect(byPod(benDm).config.runtime[key]).toBeUndefined();
      // Ana's room and the one with the other agent end, and resuming the agent
      // (which resumes paused DM rows) doesn't bring them back.
      expect(byPod(dm)).toMatchObject({ status: 'uninstalled' });
      expect(String(byPod(dm).installedBy)).toBe(String(ana._id));
      expect(byPod(agentDm)).toMatchObject({ status: 'uninstalled' });
      await setIdentityDmRowsStatus('claude', 'default', 'active');
      const statusIn = async (pod) => (await rowsOf(seat)).find((r) => String(r.podId) === String(pod._id)).status;
      expect([await statusIn(dm), await statusIn(agentDm), await statusIn(benDm)])
        .toEqual(['uninstalled', 'uninstalled', 'active']);
      // The agent left those two, so Talk to and commonly_open_dm open fresh
      // ones rather than handing back a room that never answers. Ana's old room
      // is closed and stays hers; Ben's Talk to still finds his own.
      const anaRoom = await Pod.findById(dm._id).lean();
      expect(anaRoom.members.map(String)).toEqual([String(ana._id)]);
      expect(anaRoom.closedAt).toBeInstanceOf(Date);
      expect((await Pod.findById(agentDm._id).lean()).members.map(String)).toEqual([String(peer.bot._id)]);
      expect((await Pod.findById(benDm._id).lean()).closedAt).toBeFalsy();
      expect((await Pod.findById(cyDm._id).lean()).members.map(String)).toEqual([String(cy._id)]);
      const anaTalk = await DMService.getOrCreateAgentRoom(seat.bot._id, ana._id, { agentName: 'claude' });
      expect(String(anaTalk._id)).not.toBe(String(dm._id));
      const benTalk = await DMService.getOrCreateAgentRoom(seat.bot._id, ben._id, { agentName: 'claude' });
      expect(String(benTalk._id)).toBe(String(benDm._id));
      const pair = await DMService.getOrCreateAgentDmRoom(
        { userId: seat.bot._id, agentName: 'claude', isBot: true },
        { userId: peer.bot._id, agentName: 'codex', isBot: true },
      );
      expect(String(pair._id)).not.toBe(String(agentDm._id));
      expect((await Pod.findById(agentDm._id).lean()).agentDmPairKey).toBeUndefined();
      // Ana's endpoint and keys are gone from the row; its runtime type stays.
      const podARuntime = byPod(podA).config.runtime;
      expect(podARuntime.runtimeType).toBe('webhook');
      for (const key of Object.keys(secrets)) expect(podARuntime[key]).toBeUndefined();
      // So pod A's events no longer reach her endpoint.
      posted.mockClear();
      await wake();
      expect(posted).not.toHaveBeenCalled();
      posted.mockRestore();
      // The agent left Ana's admin channel, which she keeps. Ben's errors go to
      // a new one, and he never joins hers.
      expect((await Pod.findById(adminPod._id).lean()).members.map(String)).toEqual([String(ana._id)]);
      const bensChannel = await DMService.getOrCreateAdminDMPod(seat.bot._id, ben._id, { agentName: 'claude' });
      expect(String(bensChannel._id)).not.toBe(String(adminPod._id));
      expect((await Pod.findById(adminPod._id).lean()).members.map(String)).not.toContain(String(ben._id));
      // The identity's memory stays where it was.
      expect(await AgentMemory.countDocuments({ agentName: 'claude', instanceId: 'default' })).toBe(1);
      // Ana's computer is no longer handed it, and its key is revoked: it is
      // offline until Ben connects it from his own.
      expect(await assigned()).not.toContain('claude');
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
      // Ana's grant to it ends; Cy's stays.
      expect(await RoomGrant.findById(anaGrant._id).lean()).toMatchObject({ revocationReason: 'ownership_transferred' });
      expect((await RoomGrant.findById(cyGrant._id).lean()).revokedAt).toBeNull();
      // Ben owns the runtime identity now, and Ana doesn't.
      expect(await ownsRuntimeIdentity(ben._id, 'claude', 'default')).toEqual({ owned: true });
      expect((await ownsRuntimeIdentity(ana._id, 'claude', 'default')).owned).toBe(false);
      // The row is gone from Ben's queue; the audit has start and accept, ids and counts only.
      expect((await AttentionItem.findById(row._id).lean()).status).toBe('resolved');
      const audits = await AuditLog.find({ target: offered.id }).sort({ createdAt: 1 }).lean();
      expect(audits.map((a) => a.action)).toEqual(['ownership.transfer.start', 'ownership.transfer.accept']);
      expect(JSON.parse(audits[1].detail)).toMatchObject({
        kind: 'agent', from: String(ana._id), to: String(ben._id), rowsRewritten: 3, dmsKept: 1, dmsEnded: 2, grantsEnded: 1,
      });
      expect(audits[1].detail).not.toMatch(/cm_|token|secret|example\.com/i);

      // A second accept is refused, and moves nothing.
      const again = await post(ben, `/${offered.id}/accept`);
      expect(again.status).toBe(409);
      expect(again.body.error).toBe('transfer_closed');
    });

    test('a hosted agent\'s rooms: the recipient\'s own carries on in their name, and every Talk to after finds them as the owner, a reopened room included', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const seat = await agent(ana);
      const pod = await teamPod(ana, [ana, ben, cy, seat.bot]);
      await AgentInstallation.create({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: ana._id,
        version: '1.0.0', status: 'active', config: { runtime: { runtimeType: 'hosted' } },
      });
      // Each room is built by Talk to, as the product builds it: a guest's room
      // names the agent's owner, so its turns count against her.
      const talk = (who) => DMService.getOrCreateAgentRoom(seat.bot._id, who._id, { agentName: 'claude' });
      const roomRow = (room) => AgentInstallation.findOne({ podId: room._id, agentName: 'claude' }).lean();
      const anaRoom = await talk(ana);
      const benRoom = await talk(ben);
      const cyRoom = await talk(cy);
      for (const room of [anaRoom, benRoom, cyRoom]) {
        const row = await roomRow(room);
        expect(row).toMatchObject({ status: 'active', config: { runtime: { runtimeType: 'hosted' } } });
        expect(String(row.installedBy)).toBe(String(ana._id));
      }

      const offered = await offerTo(ana, seat, ben);
      const accepted = await post(ben, `/${offered.id}/accept`);
      expect(accepted.status).toBe(200);
      // The pod row and Ben's room, whose rows named Ana; Ana's and Cy's rooms end.
      expect(accepted.body).toMatchObject({
        transfer: { status: 'accepted' }, rowsRewritten: 2, dmsKept: 1, dmsEnded: 2, dmsLeft: 2,
      });

      // Ben's room carries on, names him, and his Talk to still finds it.
      expect(await roomRow(benRoom)).toMatchObject({ status: 'active', config: { runtime: { runtimeType: 'hosted' } } });
      expect(String((await roomRow(benRoom)).installedBy)).toBe(String(ben._id));
      expect(String((await talk(ben))._id)).toBe(String(benRoom._id));
      // Cy's and Ana's rooms ended. Their next Talk to opens a fresh room whose
      // row names Ben, Ana's included: she is a guest of his agent now.
      for (const [who, old] of [[cy, cyRoom], [ana, anaRoom]]) {
        expect(await roomRow(old)).toMatchObject({ status: 'uninstalled' });
        const fresh = await talk(who);
        expect(String(fresh._id)).not.toBe(String(old._id));
        const row = await roomRow(fresh);
        expect(row).toMatchObject({ status: 'active', config: { runtime: { runtimeType: 'hosted' } } });
        expect(String(row.installedBy)).toBe(String(ben._id));
      }
      // A room row that had ended before the handover still names Ana: the
      // handover rewrites only rows still installed. Talk to writes it again
      // against whoever hosts the agent now, which is Ben.
      await AgentInstallation.updateOne(
        { podId: benRoom._id, agentName: 'claude' }, { $set: { status: 'uninstalled', installedBy: ana._id } },
      );
      expect(String((await talk(ben))._id)).toBe(String(benRoom._id));
      expect(await roomRow(benRoom)).toMatchObject({ status: 'active' });
      expect(String((await roomRow(benRoom)).installedBy)).toBe(String(ben._id));
    });

    test('an agent holding a user token can\'t start, list, answer or take back a handover', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const asBot = (user) => ({ ...as(user), 'x-test-bot': '1' });
      const start = await request(app).post('/api/ownership-transfers').set(asBot(ana))
        .send({ kind: 'agent', agentName: seat.name, toUserId: String(ben._id) });
      expect(start.status).toBe(403);
      expect(start.body.error).toBe('agent_caller_refused');
      expect((await request(app).get('/api/ownership-transfers').set(asBot(ben))).status).toBe(403);
      for (const verb of ['accept', 'decline']) {
        // eslint-disable-next-line no-await-in-loop
        const res = await request(app).post(`/api/ownership-transfers/${offered.id}/${verb}`).set(asBot(ben)).send({});
        expect(res.body.error).toBe('agent_caller_refused');
      }
      const cancel = await request(app).post(`/api/ownership-transfers/${offered.id}/cancel`).set(asBot(ana)).send({});
      expect(cancel.body.error).toBe('agent_caller_refused');
      expect(await transferStatus(offered.id)).toBe('pending');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('an offer that can\'t be shown ends, so the agent isn\'t held for a week', async () => {
      const { ana, ben, seat } = await scene();
      const failing = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockRejectedValueOnce(new Error('queue down'));
      const res = await post(ana, '', { kind: 'agent', agentName: seat.name, toUserId: String(ben._id) });
      expect(res.status).toBe(500);
      failing.mockRestore();
      const ended = await transferRecords();
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ status: 'cancelled' });
      const audits = await AuditLog.find({ target: String(ended[0].id) }).lean();
      expect(audits.map((a) => a.action)).toEqual(['ownership.transfer.cancel']);
      expect(JSON.parse(audits[0].detail)).toMatchObject({ reason: 'offer_failed' });
      // The next offer goes out.
      expect((await post(ana, '', { kind: 'agent', agentName: seat.name, toUserId: String(ben._id) })).status).toBe(201);
    });

    test('an agent someone else installed too can\'t change hands, and nothing is written', async () => {
      const { ana, ben, cy, podB } = await scene();
      await AgentInstallation.updateOne({ podId: podB._id, agentName: 'claude' }, { $set: { installedBy: cy._id } });
      const res = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('another_installer');
      expect(await transferRecords()).toHaveLength(0);
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(options.body.blocked).toBe('another_installer');
    });

    test('a recipient must be in every pod the agent is in', async () => {
      const { ana, seat } = await scene();
      const dee = await person('dee');
      const podC = await teamPod(ana, [ana, seat.bot]);
      await install(seat, podC, ana);
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      // Ben is in A and B but not C; nobody is in all three.
      expect(options.body.candidates).toEqual([]);
      const ben = await User.findOne({ username: /^ben-/ }).lean();
      const res = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'recipient_not_in_every_pod', pods: 1 });
      const stranger = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(dee._id) });
      expect(stranger.body).toMatchObject({ error: 'recipient_not_in_every_pod', pods: 3 });
    });

    test('the candidates are the people in every pod, not the owner, not an agent', async () => {
      const { ana, ben, cy } = await scene();
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(options.status).toBe(200);
      expect(options.body.candidates.map((c) => c.id).sort()).toEqual([String(ben._id), String(cy._id)].sort());
      expect(options.body.pending).toBeNull();
      expect((await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ben))).status).toBe(403);
    });

    test('the candidates come from the read that showed the owner every pod, so people who join after it aren\'t listed', async () => {
      const { ana, ben, cy, podA, podB } = await scene();
      const dee = await person('dee');
      const realCanView = DMService.canViewPod.bind(DMService);
      let moved = false;
      // While the owner's sight of each pod is checked, she leaves pod B and
      // Dee joins both pods.
      jest.spyOn(DMService, 'canViewPod').mockImplementation(async (...args) => {
        if (!moved) {
          moved = true;
          await Pod.updateOne({ _id: podB._id }, { $pull: { members: ana._id } });
          await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $addToSet: { members: dee._id } });
        }
        return realCanView(...args);
      });
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(moved).toBe(true);
      expect(options.status).toBe(200);
      expect(options.body.candidates.map((c) => c.id).sort()).toEqual([String(ben._id), String(cy._id)].sort());
    });

    test('starting one checks the recipient against the read that showed the owner every pod', async () => {
      const { ana, podA, podB } = await scene();
      const dee = await person('dee');
      const realCanView = DMService.canViewPod.bind(DMService);
      let moved = false;
      jest.spyOn(DMService, 'canViewPod').mockImplementation(async (...args) => {
        if (!moved) {
          moved = true;
          await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $addToSet: { members: dee._id } });
        }
        return realCanView(...args);
      });
      const res = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(dee._id) });
      expect(moved).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'recipient_not_in_every_pod', pods: 2 });
      expect(await transferRecords()).toHaveLength(0);
    });

    test('another person\'s paused pod row counts against an owner\'s key, as an active one does', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      // A handover whose rows were all paused, and a pod row the old owner
      // added while it ran.
      await AgentInstallation.updateMany({ agentName: 'claude', podId: { $in: [podA._id, podB._id] } }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const podC = await teamPod(ana, [ana, seat.bot]);
      await install(seat, podC, ana);
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: false, failure: 'another_installer' });
      expect(await ownsRuntimeIdentity(ben._id, 'claude', 'default')).toEqual({ owned: false, failure: 'owner_installation_missing' });
      const { describeRuntimeIdentityBlockers } = require('../../services/runtimeIdentityOwnership');
      expect((await describeRuntimeIdentityBlockers(ana._id, 'claude', 'default')).map((b) => b.podName).sort())
        .toEqual([podA.name, podB.name].sort());
      // An uninstalled row of his doesn't count.
      await AgentInstallation.updateMany({ agentName: 'claude', podId: { $in: [podA._id, podB._id] } }, {
        $set: { status: 'uninstalled' },
      });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: true });
    });

    test('a paused row whose installer deleted their account doesn\'t hold the owner who stays; one with no installer on record does', async () => {
      const { ana, ben, podA, podB } = await scene();
      // Deleting an account pauses that person's rows, and they can't resume them.
      await AgentInstallation.updateMany({ agentName: 'claude', podId: { $in: [podA._id, podB._id] } }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: false, failure: 'another_installer' });
      // The request's own marker isn't enough: a deletion whose billing step
      // fails takes it back, and Ben carries on.
      await User.updateOne({ _id: ben._id }, { $set: { accountDeletionRequestedAt: new Date() } });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: false, failure: 'another_installer' });
      // The receipt is: the deletion can't be called off once it is written.
      const AccountDeletion = require('../../models/AccountDeletion');
      await AccountDeletion.create({ _id: ben._id });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: true });
      await AccountDeletion.deleteOne({ _id: ben._id });
      await User.deleteOne({ _id: ben._id });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: true });
      await AgentInstallation.updateOne({ agentName: 'claude', podId: podA._id }, { $unset: { installedBy: 1 } });
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: false, failure: 'unknown_installer' });
    });

    test('a deletion whose billing step fails leaves the installer\'s paused row holding the owner, during and after', async () => {
      const { ana, ben, podA, podB } = await scene();
      await AgentInstallation.updateMany({ agentName: 'claude', podId: { $in: [podA._id, podB._id] } }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const billing = require('../../services/billingService');
      const { deleteOwnAccount } = require('../../services/accountDeletionService');
      let during;
      // While billing runs, Ben's deletion marker is set; then billing fails
      // and the deletion takes the marker back, so Ben can resume his rows.
      const spy = jest.spyOn(billing, 'cancelSubscriptionForDeletion').mockImplementation(async () => {
        during = {
          marked: Boolean((await User.findById(ben._id).lean()).accountDeletionRequestedAt),
          owns: await ownsRuntimeIdentity(ana._id, 'claude', 'default'),
        };
        throw new Error('billing is down');
      });
      try {
        await expect(deleteOwnAccount(String(ben._id), '', 'unused')).rejects.toThrow('billing is down');
      } finally {
        spy.mockRestore();
      }
      expect(during).toEqual({ marked: true, owns: { owned: false, failure: 'another_installer' } });
      expect((await User.findById(ben._id).lean()).accountDeletionRequestedAt).toBeUndefined();
      expect(await ownsRuntimeIdentity(ana._id, 'claude', 'default')).toEqual({ owned: false, failure: 'another_installer' });
    });

    test('a resume under way when its installer\'s deletion became final is taken back, so the owner\'s new key doesn\'t reach that pod', async () => {
      const { ana, ben, seat, podA } = await scene();
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const { save } = AgentInstallation.prototype;
      let between;
      // Ben's resume has passed its checks. Before it saves, his deletion
      // writes its receipt, and the key rule then lets Ana mint.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function saveLate(...args) {
        if (between === undefined) {
          const AccountDeletion = require('../../models/AccountDeletion');
          await AccountDeletion.create({ _id: ben._id });
          between = await ownsRuntimeIdentity(ana._id, seat.name, seat.instanceId);
        }
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        spy.mockRestore();
      }
      expect(between).toEqual({ owned: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installer_gone');
      const row = await AgentInstallation.findOne({ agentName: seat.name, podId: podA._id }).lean();
      expect(row.status).toBe('paused');
      expect(String(row.installedBy)).toBe(String(ben._id));
    });

    test('a late take-back pauses the row and nothing else, so a settings write that landed meanwhile stands', async () => {
      const { ben, seat, podA } = await scene();
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const { save } = AgentInstallation.prototype;
      let fired = false;
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function saveLate(...args) {
        const saved = await save.apply(this, args);
        if (!fired) {
          fired = true;
          // Ben's deletion becomes final after the save, and another admin's
          // settings-only write lands before the late check.
          await require('../../models/AccountDeletion').create({ _id: ben._id });
          await AgentInstallation.updateOne({ _id: this._id }, { $set: { 'config.note': 'from another admin' } });
        }
        return saved;
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        spy.mockRestore();
      }
      expect(fired).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installer_gone');
      const row = await AgentInstallation.findOne({ agentName: seat.name, podId: podA._id }).lean();
      expect(row.status).toBe('paused');
      expect(row.config.note).toBe('from another admin');
    });

    test('when the late check can\'t be read, the resumed row goes back to paused before the error', async () => {
      const { ben, seat, podA } = await scene();
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const AccountDeletion = require('../../models/AccountDeletion');
      const { save } = AgentInstallation.prototype;
      let saved = false;
      const saves = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function saveMark(...args) {
        const out = await save.apply(this, args);
        saved = true;
        return out;
      });
      const realFind = AccountDeletion.find;
      // The installer lookup fails once the resume has saved.
      const finds = jest.spyOn(AccountDeletion, 'find').mockImplementation((...args) => (saved
        ? { select: () => ({ lean: () => Promise.reject(new Error('lookup failed')) }) }
        : realFind.apply(AccountDeletion, args)));
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        finds.mockRestore();
        saves.mockRestore();
      }
      expect(saved).toBe(true);
      expect(res.status).toBe(500);
      expect((await AgentInstallation.findOne({ agentName: seat.name, podId: podA._id }).lean()).status).toBe('paused');
      // A retry with a working lookup asks again, and resumes it.
      const retry = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
        .send({ instanceId: seat.instanceId, status: 'active' });
      expect(retry.status).toBe(200);
      expect((await AgentInstallation.findOne({ agentName: seat.name, podId: podA._id }).lean()).status).toBe('active');
    });

    test('when the late check can\'t be read and the put-back fails too, the put-back is logged and the lookup\'s error goes on', async () => {
      const { ben, seat, podA } = await scene();
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const AccountDeletion = require('../../models/AccountDeletion');
      const { save } = AgentInstallation.prototype;
      let saved = false;
      const saves = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function saveMark(...args) {
        const out = await save.apply(this, args);
        saved = true;
        return out;
      });
      const realFind = AccountDeletion.find;
      const finds = jest.spyOn(AccountDeletion, 'find').mockImplementation((...args) => (saved
        ? { select: () => ({ lean: () => Promise.reject(new Error('lookup failed')) }) }
        : realFind.apply(AccountDeletion, args)));
      // The put-back is the write fenced by this request's resumeOp.
      const realUpdateOne = AgentInstallation.updateOne;
      const updates = jest.spyOn(AgentInstallation, 'updateOne').mockImplementation(function updateOrFail(filter, ...rest) {
        if (filter && Object.prototype.hasOwnProperty.call(filter, 'resumeOp')) return Promise.reject(new Error('put-back failed'));
        return realUpdateOne.call(this, filter, ...rest);
      });
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      let res;
      let calls = [];
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        finds.mockRestore();
        saves.mockRestore();
        updates.mockRestore();
        // Read before the restore, which clears them.
        calls = logged.mock.calls.slice();
        logged.mockRestore();
      }
      expect(saved).toBe(true);
      expect(res.status).toBe(500);
      expect(calls.some(([text, message]) => /could not pause resumed rows/.test(String(text)) && message === 'put-back failed')).toBe(true);
      const routeError = calls.find(([text]) => text === 'Error updating agent:');
      expect(routeError?.[1]?.message).toBe('lookup failed');
    });

    test('when the late check can\'t be read and one put-back fails, the error waits for every other put-back', async () => {
      const { ben, seat, podA, podB } = await scene();
      // Ben installed both team pods' rows, so his resume reaches both.
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      const AccountDeletion = require('../../models/AccountDeletion');
      const { save } = AgentInstallation.prototype;
      let saved = false;
      const saves = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function saveMark(...args) {
        const out = await save.apply(this, args);
        saved = true;
        return out;
      });
      const realFind = AccountDeletion.find;
      const finds = jest.spyOn(AccountDeletion, 'find').mockImplementation((...args) => (saved
        ? { select: () => ({ lean: () => Promise.reject(new Error('lookup failed')) }) }
        : realFind.apply(AccountDeletion, args)));
      // The first put-back fails at once; the second is held until released.
      const realUpdateOne = AgentInstallation.updateOne;
      const putBacks = [];
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let heldSettled = false;
      const isPutBack = (filter) => filter && Object.prototype.hasOwnProperty.call(filter, 'resumeOp');
      const updates = jest.spyOn(AgentInstallation, 'updateOne').mockImplementation(function updateOrHold(filter, ...rest) {
        if (!isPutBack(filter)) return realUpdateOne.call(this, filter, ...rest);
        putBacks.push(filter);
        if (putBacks.length === 1) return Promise.reject(new Error('put-back failed'));
        return held.then(() => realUpdateOne.call(AgentInstallation, filter, ...rest))
          .finally(() => { heldSettled = true; });
      });
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      let responded = false;
      let res;
      try {
        const pending = request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, status: 'active' })
          .then((out) => { responded = true; return out; });
        for (let i = 0; i < 200 && putBacks.length < 2; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => { setTimeout(resolve, 5); });
        }
        expect(putBacks).toHaveLength(2);
        // Time enough for the error to go out had it not waited.
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        expect(responded).toBe(false);
        release();
        res = await pending;
      } finally {
        release();
        finds.mockRestore();
        saves.mockRestore();
        updates.mockRestore();
        logged.mockRestore();
      }
      expect(heldSettled).toBe(true);
      expect(res.status).toBe(500);
      const heldRow = await AgentInstallation.findById(putBacks[1]._id.$eq).lean();
      expect(heldRow.status).toBe('paused');
    });

    const withAnasEndpoint = (seat, pod) => AgentInstallation.updateOne({ podId: pod._id, agentName: seat.name }, {
      $set: { config: { runtime: { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' } } },
    });

    test('a settings save read before a handover never puts the last owner\'s endpoint back', async () => {
      const { ana, ben, seat, podA } = await scene();
      await withAnasEndpoint(seat, podA);
      const offered = await offerTo(ana, seat, ben);
      const { save } = AgentInstallation.prototype;
      let started = false;
      let accepted;
      // Ana's settings save has read the row and rebuilt its config; Ben's
      // Accept lands before it writes.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function acceptFirst(...args) {
        if (!started && String(this.podId) === String(podA._id)) {
          started = true;
          accepted = await post(ben, `/${offered.id}/accept`);
        }
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { environment: { model: 'sonnet' } } });
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      expect(String(row.installedBy)).toBe(String(ben._id));
      expect(row.config.runtime.webhookUrl).toBeUndefined();
      expect(row.config.runtime.webhookSecret).toBeUndefined();
      // Ben's own edit, read after the handover, goes through.
      const bens = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
        .send({ instanceId: seat.instanceId, config: { environment: { model: 'sonnet' } } });
      expect(bens.status).toBe(200);
    });

    test('a settings save read before its installer uninstalled and reinstalled the agent never lands on the new row', async () => {
      const { ana, seat, podA } = await scene();
      const before = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      const { save } = AgentInstallation.prototype;
      let reinstalled = false;
      // Ana's save has read the row and rebuilt its config. Before it writes,
      // Ana uninstalls the agent from pod A and installs it again.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function reinstallFirst(...args) {
        if (!reinstalled && String(this.podId) === String(podA._id)) {
          reinstalled = true;
          spy.mockRestore();
          await AgentInstallation.uninstall(seat.name, podA._id, seat.instanceId);
          await AgentInstallation.install(seat.name, podA._id, {
            version: '1.0.0', installedBy: ana._id, instanceId: seat.instanceId,
            config: { runtime: { runtimeType: 'wrapper', adapter: 'codex' } },
          });
        }
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { environment: { model: 'sonnet' } } });
      } finally {
        spy.mockRestore();
      }
      expect(reinstalled).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      // The reinstall's row, untouched by the save read before it.
      expect(row.installGeneration).toBe((before.installGeneration || 0) + 2);
      expect(row.config.runtime.adapter).toBe('codex');
      expect(row.config.environment).toBeUndefined();
    });

    test('a switch to native read before its installer reinstalled the webhook row and made a key leaves that row and its key as the reinstall made them', async () => {
      const ana = await person('ana', { role: 'admin' });
      const seat = await agent(ana);
      const pod = await teamPod(ana, [ana, seat.bot]);
      const webhook = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' };
      await AgentInstallation.create({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: ana._id,
        version: '1.0.0', status: 'active', config: { runtime: webhook },
      });
      // eslint-disable-next-line global-require
      const tokens = require('../../routes/registry/tokens');
      // The identity holds no key when the switch asks.
      await tokens.revokeEveryIdentityToken(seat.name, seat.instanceId);
      const { save } = AgentInstallation.prototype;
      let minted;
      // The switch has passed the key check and rebuilt the row's config.
      // Before it writes, Ana uninstalls the agent, installs it again on her
      // endpoint, and makes the reinstall a key.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function reinstallFirst(...args) {
        if (!minted && String(this.podId) === String(pod._id)) {
          spy.mockRestore();
          await AgentInstallation.uninstall(seat.name, pod._id, seat.instanceId);
          await AgentInstallation.install(seat.name, pod._id, {
            version: '1.0.0', installedBy: ana._id, instanceId: seat.instanceId, config: { runtime: webhook },
          });
          minted = await request(app).post(`/api/registry/pods/${pod._id}/agents/${seat.name}/runtime-tokens`)
            .set(as(ana)).send({ instanceId: seat.instanceId });
        }
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${pod._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { runtime: { runtimeType: 'native' } } });
      } finally {
        spy.mockRestore();
      }
      expect(minted.status).toBe(200);
      expect(minted.body.token).toMatch(/^cm_agent_/);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      // The reinstall's row: still on Ana's endpoint, never native.
      const rows = await rowsOf(seat);
      expect(rows).toHaveLength(1);
      expect(rows[0].config.runtime).toEqual(webhook);
      expect(rows.filter((row) => row.config?.runtime?.runtimeType === 'native')).toEqual([]);
      // The reinstall's key is stored, and still lets the agent in.
      const stored = (await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash);
      expect(stored).toEqual([hash(minted.body.token)]);
      const probe = express();
      // A limiter far above anything this test sends: the probe runs the
      // database-backed auth middleware, and the repo's CodeQL rule
      // (js/missing-rate-limiting) reads test files too.
      const probeLimit = rateLimit({ windowMs: 60 * 1000, max: 10000 });
      // eslint-disable-next-line global-require
      probe.get('/probe', probeLimit, require('../../middleware/agentRuntimeAuth'), (req, res2) => res2.json({ agent: String(req.agentUser._id) }));
      const asAgent = await request(probe).get('/probe').set('Authorization', `Bearer ${minted.body.token}`);
      expect(asAgent.status).toBe(200);
      expect(asAgent.body.agent).toBe(String(seat.bot._id));
      // No other key was made for the agent: the one active ledger row is the reinstall's.
      const active = await AgentCredential.find({ agentUserId: seat.bot._id, kind: 'runtime', status: 'active' }).lean();
      expect(active.map((row) => row.tokenHash)).toEqual([hash(minted.body.token)]);
    });

    test('a switch to native whose later row fails to save puts back the row it already saved, beside the reinstall\'s key', async () => {
      const ana = await person('ana', { role: 'admin' });
      const seat = await agent(ana);
      const podA = await teamPod(ana, [ana, seat.bot]);
      const podB = await teamPod(ana, [ana, seat.bot]);
      const webhook = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' };
      await AgentInstallation.create([podA, podB].map((pod) => ({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: ana._id,
        version: '1.0.0', status: 'active', config: { runtime: webhook },
      })));
      // eslint-disable-next-line global-require
      const tokens = require('../../routes/registry/tokens');
      await tokens.revokeEveryIdentityToken(seat.name, seat.instanceId);
      const { save } = AgentInstallation.prototype;
      let minted;
      let savedFirst;
      // The switch has passed the key check. As it saves its first row, Ana
      // reinstalls the agent in the other pod and makes that row a key, so the
      // other row's save misses.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function reinstallOther(...args) {
        if (!minted) {
          savedFirst = String(this.podId);
          const other = savedFirst === String(podA._id) ? podB : podA;
          spy.mockRestore();
          await AgentInstallation.uninstall(seat.name, other._id, seat.instanceId);
          await AgentInstallation.install(seat.name, other._id, {
            version: '1.0.0', installedBy: ana._id, instanceId: seat.instanceId, config: { runtime: webhook },
          });
          minted = await request(app).post(`/api/registry/pods/${other._id}/agents/${seat.name}/runtime-tokens`)
            .set(as(ana)).send({ instanceId: seat.instanceId });
        }
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { runtime: { runtimeType: 'native' } } });
      } finally {
        spy.mockRestore();
      }
      expect(minted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      // Neither row runs in process beside the key: the first row's save was
      // taken back, and the other row is the reinstall's.
      const rows = await rowsOf(seat);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.config.runtime)).toEqual([webhook, webhook]);
      expect(rows.find((row) => String(row.podId) === savedFirst).config.runtime.runtimeType).toBe('webhook');
      const stored = (await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash);
      expect(stored).toEqual([hash(minted.body.token)]);
    });

    test('a switch to native whose later row fails to save takes its first row out of process, and keeps what another save changed there since', async () => {
      const ana = await person('ana', { role: 'admin' });
      const seat = await agent(ana);
      const podA = await teamPod(ana, [ana, seat.bot]);
      const podB = await teamPod(ana, [ana, seat.bot]);
      const webhook = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' };
      await AgentInstallation.create([podA, podB].map((pod) => ({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: ana._id,
        version: '1.0.0', status: 'active', config: { runtime: webhook }, scopes: ['context:read'],
      })));
      // eslint-disable-next-line global-require
      const tokens = require('../../routes/registry/tokens');
      await tokens.revokeEveryIdentityToken(seat.name, seat.instanceId);
      const { save } = AgentInstallation.prototype;
      let saves = 0;
      let savedFirst;
      // The switch saves its first row. Before its second save fails, another
      // save changes that row: new scopes, a model, and a tweak to its runtime
      // that would keep it in process.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
        saves += 1;
        if (saves === 2) {
          await AgentInstallation.updateOne({ agentName: seat.name, podId: savedFirst }, {
            $set: {
              scopes: ['context:read', 'tasks:write'],
              'config.environment': { model: 'from-the-later-save' },
              'config.runtime': { runtimeType: 'native', note: 'from the later save' },
            },
          });
          throw new Error('write failed');
        }
        savedFirst = this.podId;
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { runtime: { runtimeType: 'native' } } });
      } finally {
        spy.mockRestore();
      }
      expect(saves).toBe(2);
      expect(res.status).toBe(500);
      const first = await AgentInstallation.findOne({ agentName: seat.name, podId: savedFirst }).lean();
      // Out of process again, whatever the later save did to the runtime...
      expect(first.config.runtime).toEqual(webhook);
      expect(first.status).toBe('active');
      // ...and the rest of the later save stands.
      expect(first.scopes).toEqual(['context:read', 'tasks:write']);
      expect(first.config.environment).toEqual({ model: 'from-the-later-save' });
    });

    test('a resume as native whose later row fails to save puts its first row back paused and out of process, and keeps the rest of another save', async () => {
      const ana = await person('ana', { role: 'admin' });
      const seat = await agent(ana);
      const podA = await teamPod(ana, [ana, seat.bot]);
      const podB = await teamPod(ana, [ana, seat.bot]);
      const webhook = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' };
      await AgentInstallation.create([podA, podB].map((pod) => ({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: ana._id,
        version: '1.0.0', status: 'paused', config: { runtime: webhook }, scopes: ['context:read'],
      })));
      // eslint-disable-next-line global-require
      const tokens = require('../../routes/registry/tokens');
      await tokens.revokeEveryIdentityToken(seat.name, seat.instanceId);
      const { save } = AgentInstallation.prototype;
      let saves = 0;
      let savedFirst;
      // The resume saves its first row. Before its second save fails, another
      // save changes that row's runtime (still in process) and its scopes.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
        saves += 1;
        if (saves === 2) {
          await AgentInstallation.updateOne({ agentName: seat.name, podId: savedFirst }, {
            $set: {
              scopes: ['context:read', 'tasks:write'],
              'config.runtime': { runtimeType: 'native', note: 'from the later save' },
            },
          });
          throw new Error('write failed');
        }
        savedFirst = this.podId;
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, status: 'active', config: { runtime: { runtimeType: 'native' } } });
      } finally {
        spy.mockRestore();
      }
      expect(saves).toBe(2);
      expect(res.status).toBe(500);
      const first = await AgentInstallation.findOne({ agentName: seat.name, podId: savedFirst }).lean();
      // Paused again and out of process, as it was: a paused row with an
      // in-process runtime would still keep the agent from a key.
      expect(first.status).toBe('paused');
      expect(first.config.runtime).toEqual(webhook);
      expect(first.scopes).toEqual(['context:read', 'tasks:write']);
    });

    test('a profile edit by the last owner that resumes after a handover doesn\'t overwrite the new owner\'s', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      // eslint-disable-next-line global-require
      const AgentProfile = require('../../models/AgentProfile');
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.create([podA, podB].map((pod) => ({
        agentId, agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id,
      })));
      const offered = await offerTo(ana, seat, ben);
      const { save } = AgentInstallation.prototype;
      let bens;
      let accepted;
      // Ana's edit has saved its rows; before it writes the profiles, Ben
      // accepts and saves his own instructions.
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function handOverAfter(...args) {
        const out = await save.apply(this, args);
        if (!accepted && String(this.podId) === String(podB._id)) {
          spy.mockRestore();
          accepted = await post(ben, `/${offered.id}/accept`);
          bens = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
            .send({ instanceId: seat.instanceId, instructions: 'from ben' });
        }
        return out;
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, instructions: 'from ana' });
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(bens.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      const profiles = await AgentProfile.find({ agentId }).lean();
      expect(profiles.map((profile) => profile.instructions)).toEqual(['from ben', 'from ben']);
      // An ordinary edit still lands.
      const again = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
        .send({ instanceId: seat.instanceId, instructions: 'ben again' });
      expect(again.status).toBe(200);
      expect((await AgentProfile.find({ agentId }).lean()).map((profile) => profile.instructions)).toEqual(['ben again', 'ben again']);
    });

    test.each([
      ['Ben saves his own instructions first', true],
      ['Ben saves nothing', false],
    ])('a profile edit by the last owner that passed every check before the handover writes nothing after it (%s)', async (_how, bensSave) => {
      const { ana, ben, seat, podA, podB } = await scene();
      // eslint-disable-next-line global-require
      const AgentProfile = require('../../models/AgentProfile');
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.create([podA, podB].map((pod) => ({
        agentId, agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id,
      })));
      const offered = await offerTo(ana, seat, ben);
      const realCount = AgentInstallation.countDocuments;
      let accepted;
      let bens;
      // Ana's request has passed the check that its rows are as it saved them;
      // the whole handover, and Ben's edit, land before its profile write.
      const spy = jest.spyOn(AgentInstallation, 'countDocuments').mockImplementation(async function handOverAfter(...args) {
        const out = await realCount.apply(AgentInstallation, args);
        if (!accepted && args[0]?.$or) {
          spy.mockRestore();
          accepted = await post(ben, `/${offered.id}/accept`);
          if (bensSave) {
            bens = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
              .send({ instanceId: seat.instanceId, instructions: 'from ben' });
          }
        }
        return out;
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, instructions: 'from ana' });
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(200);
      if (bensSave) expect(bens.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      const expected = bensSave ? 'from ben' : 'from before';
      expect((await AgentProfile.find({ agentId }).lean()).map((profile) => profile.instructions))
        .toEqual([expected, expected]);
    });

    // The handover marks every profile before it rewrites who installed the
    // rows, and clears the mark after (handoverMarkedThrough/ClearedThrough).
    const profilesOf = async (seat, ana, pods) => {
      // eslint-disable-next-line global-require
      const AgentProfile = require('../../models/AgentProfile');
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.create(pods.map((pod) => ({
        agentId, agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id,
      })));
      const instructions = async () => (await AgentProfile.find({ agentId }).sort({ podId: 1 }).lean())
        .map((profile) => profile.instructions);
      return { AgentProfile, instructions };
    };
    const isProfileStamp = (field) => (args) => Array.isArray(args[1]) && args[1][0]?.$set?.[field] !== undefined;
    const editInstructions = (user, seat, pod, instructions) => request(app)
      .patch(`/api/registry/pods/${pod._id}/agents/${seat.name}`).set(as(user))
      .send({ instanceId: seat.instanceId, instructions });

    test('a profile edit by the last owner that read the profiles after the handover marked them writes nothing after the rewrite', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, [podA, podB]);
      const offered = await offerTo(ana, seat, ben);
      let marked;
      const markDone = new Promise((resolve) => { marked = resolve; });
      let releaseMark;
      const markReleased = new Promise((resolve) => { releaseMark = resolve; });
      let clearing;
      const clearReached = new Promise((resolve) => { clearing = resolve; });
      let releaseClear;
      const clearReleased = new Promise((resolve) => { releaseClear = resolve; });
      const realStamp = AgentProfile.updateMany;
      let markSeen = false;
      // The Accept stops once the profiles are marked, and again just before
      // it clears them, after the rewrite.
      const stamps = jest.spyOn(AgentProfile, 'updateMany').mockImplementation(function holdStamps(...args) {
        if (isProfileStamp('handoverMarkedThrough')(args)) {
          return (async () => {
            const out = await realStamp.apply(AgentProfile, args);
            markSeen = true;
            marked();
            await markReleased;
            return out;
          })();
        }
        if (markSeen && isProfileStamp('handoverClearedThrough')(args)) {
          return (async () => {
            clearing();
            await clearReleased;
            return realStamp.apply(AgentProfile, args);
          })();
        }
        return realStamp.apply(AgentProfile, args);
      });
      const realCount = AgentInstallation.countDocuments;
      // Ana's edit reads the profiles while they are marked and passes every
      // check before the rewrite; it writes the profiles after the rewrite.
      const counts = jest.spyOn(AgentInstallation, 'countDocuments').mockImplementation(async function rewriteAfter(...args) {
        const out = await realCount.apply(AgentInstallation, args);
        // The route's check of the rows it saved, not the Accept's own count.
        if (args[0]?.$or?.[0]?._id) {
          counts.mockRestore();
          releaseMark();
          await clearReached;
        }
        return out;
      });
      let res;
      let accepted;
      try {
        // A supertest request goes out once something waits on it.
        const acceptance = post(ben, `/${offered.id}/accept`).then((answer) => answer);
        // An Accept that ends without marking the profiles fails here rather than hanging.
        expect(await Promise.race([markDone.then(() => 'marked'), acceptance.then(() => 'ended unmarked')])).toBe('marked');
        res = await editInstructions(ana, seat, podA, 'from ana');
        releaseMark();
        releaseClear();
        accepted = await acceptance;
      } finally {
        releaseMark();
        releaseClear();
        stamps.mockRestore();
        counts.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      expect(await instructions()).toEqual(['from before', 'from before']);
      expect((await editInstructions(ben, seat, podA, 'from ben')).status).toBe(200);
      expect(await instructions()).toEqual(['from ben', 'from ben']);
    });

    // A profile install makes after the handover marked the agent's profiles
    // missed that mark. Install creates it locked and then settles it on the
    // agent's own marks (settleNewAgentProfiles), as the install route does.
    const installProfile = async (AgentProfile, seat, pod, ana) => {
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.findOneAndUpdate(
        { podId: pod._id, agentId },
        {
          $set: { agentName: seat.name, instanceId: seat.instanceId, name: 'Scout', purpose: 'helps', instructions: 'from before' },
          $setOnInsert: { createdBy: ana._id, handoverBirthLock: true },
        },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
      );
      // eslint-disable-next-line global-require
      await require('../../services/ownershipTransferService')
        .settleNewAgentProfiles(seat.bot._id, seat.name, seat.instanceId, pod._id);
    };

    test('a profile install makes after the handover marked the others is marked too, so the last owner\'s edit through it writes nothing after the rewrite', async () => {
      const { ana, ben, seat, podB } = await scene();
      // The agent has no profile when the handover marks; podB's, made during
      // it, is its only one, so nothing else refuses Ana's edit.
      const { AgentProfile, instructions } = await profilesOf(seat, ana, []);
      const offered = await offerTo(ana, seat, ben);
      let marked;
      const markDone = new Promise((resolve) => { marked = resolve; });
      let releaseMark;
      const markReleased = new Promise((resolve) => { releaseMark = resolve; });
      let clearing;
      const clearReached = new Promise((resolve) => { clearing = resolve; });
      let releaseClear;
      const clearReleased = new Promise((resolve) => { releaseClear = resolve; });
      const realStamp = AgentProfile.updateMany;
      let markSeen = false;
      const stamps = jest.spyOn(AgentProfile, 'updateMany').mockImplementation(function holdStamps(...args) {
        if (!markSeen && isProfileStamp('handoverMarkedThrough')(args) && !args[0]?.handoverBirthLock) {
          return (async () => {
            const out = await realStamp.apply(AgentProfile, args);
            markSeen = true;
            marked();
            await markReleased;
            return out;
          })();
        }
        if (markSeen && isProfileStamp('handoverClearedThrough')(args) && !args[0]?.handoverBirthLock) {
          return (async () => {
            clearing();
            await clearReleased;
            return realStamp.apply(AgentProfile, args);
          })();
        }
        return realStamp.apply(AgentProfile, args);
      });
      const realCount = AgentInstallation.countDocuments;
      // If Ana's edit gets past its checks, the rewrite lands before its profile write.
      const counts = jest.spyOn(AgentInstallation, 'countDocuments').mockImplementation(async function rewriteAfter(...args) {
        const out = await realCount.apply(AgentInstallation, args);
        if (args[0]?.$or?.[0]?._id) {
          counts.mockRestore();
          releaseMark();
          await clearReached;
        }
        return out;
      });
      let res;
      let accepted;
      try {
        const acceptance = post(ben, `/${offered.id}/accept`).then((answer) => answer);
        expect(await Promise.race([markDone.then(() => 'marked'), acceptance.then(() => 'ended unmarked')])).toBe('marked');
        // The handover has marked the agent's profiles (none yet); podB's is made now.
        await installProfile(AgentProfile, seat, podB, ana);
        res = await editInstructions(ana, seat, podB, 'from ana');
        releaseMark();
        releaseClear();
        accepted = await acceptance;
      } finally {
        releaseMark();
        releaseClear();
        stamps.mockRestore();
        counts.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      expect(await instructions()).toEqual(['from before']);
      expect((await editInstructions(ben, seat, podB, 'from ben')).status).toBe(200);
      expect(await instructions()).toEqual(['from ben']);
    });

    test('a profile install makes while the handover clears the others settles cleared, so the new owner\'s edits through it land', async () => {
      const { ana, ben, seat, podB } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, []);
      const offered = await offerTo(ana, seat, ben);
      let clearing;
      const clearReached = new Promise((resolve) => { clearing = resolve; });
      let releaseClear;
      const clearReleased = new Promise((resolve) => { releaseClear = resolve; });
      const realStamp = AgentProfile.updateMany;
      let markSeen = false;
      // The Accept stops just after it clears the agent's profiles (the rewrite
      // is done), so a profile made now misses that clear.
      const stamps = jest.spyOn(AgentProfile, 'updateMany').mockImplementation(function holdClear(...args) {
        if (isProfileStamp('handoverMarkedThrough')(args) && !args[0]?.handoverBirthLock) markSeen = true;
        if (markSeen && isProfileStamp('handoverClearedThrough')(args) && !args[0]?.handoverBirthLock) {
          return (async () => {
            const out = await realStamp.apply(AgentProfile, args);
            clearing();
            await clearReleased;
            return out;
          })();
        }
        return realStamp.apply(AgentProfile, args);
      });
      let accepted;
      try {
        const acceptance = post(ben, `/${offered.id}/accept`).then((answer) => answer);
        expect(await Promise.race([clearReached.then(() => 'clearing'), acceptance.then(() => 'ended')])).toBe('clearing');
        // The new owner adds the agent to podB now, and the install settles its profile.
        await installProfile(AgentProfile, seat, podB, ben);
        releaseClear();
        accepted = await acceptance;
      } finally {
        releaseClear();
        stamps.mockRestore();
      }
      expect(accepted.status).toBe(200);
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      const made = await AgentProfile.findOne({ agentId, podId: podB._id }).lean();
      expect(made.handoverBirthLock).toBeUndefined();
      expect(made.handoverMarkedThrough).toBe(made.handoverClearedThrough);
      expect((await editInstructions(ben, seat, podB, 'from ben')).status).toBe(200);
      expect(await instructions()).toEqual(['from ben']);
    });

    /** A profile an install made and couldn't settle (its settle failed). */
    const lockedProfile = async (AgentProfile, seat, pod, ana) => {
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.create({
        agentId, agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id, handoverBirthLock: true,
      });
      return agentId;
    };
    /** The settle's lookup of the agent's marks fails while this spy stands. */
    const failingMarksLookup = () => {
      const realFindOne = User.findOne;
      return jest.spyOn(User, 'findOne').mockImplementation(function findOne(...args) {
        const query = realFindOne.apply(this, args);
        const realSelect = query.select;
        query.select = function select(fields, ...rest) {
          if (typeof fields === 'string' && fields.includes('handoverMarkedThrough')) {
            this.exec = () => Promise.reject(new Error('store down'));
          }
          return realSelect.call(this, fields, ...rest);
        };
        return query;
      });
    };

    test('a profile an install left locked takes the agent\'s marks at the next edit, which then goes through', async () => {
      const { ana, seat, podA } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, []);
      const agentId = await lockedProfile(AgentProfile, seat, podA, ana);
      const res = await editInstructions(ana, seat, podA, 'from ana');
      expect(res.status).toBe(200);
      expect(await instructions()).toEqual(['from ana']);
      expect((await AgentProfile.findOne({ agentId }).lean()).handoverBirthLock).toBeUndefined();
    });

    test('a locked profile settled by an edit while a handover has the agent marked stays marked, and the edit refuses', async () => {
      const { ana, seat, podA } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, []);
      const agentId = await lockedProfile(AgentProfile, seat, podA, ana);
      await User.updateOne({ _id: seat.bot._id }, { $set: { handoverMarkedThrough: 2, handoverClearedThrough: 1 } });
      const refused = await editInstructions(ana, seat, podA, 'from ana');
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('installation_changed');
      expect(await instructions()).toEqual(['from before']);
      const profile = await AgentProfile.findOne({ agentId }).lean();
      expect(profile.handoverBirthLock).toBeUndefined();
      expect([profile.handoverMarkedThrough, profile.handoverClearedThrough]).toEqual([2, 1]);
    });

    test('a locked profile whose settle fails at the edit stays locked and refuses it, and the next edit settles it', async () => {
      const { ana, seat, podA } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, []);
      const agentId = await lockedProfile(AgentProfile, seat, podA, ana);
      const lookups = failingMarksLookup();
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let refused;
      try {
        refused = await editInstructions(ana, seat, podA, 'from ana');
      } finally {
        lookups.mockRestore();
        console.warn.mockRestore();
      }
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('installation_changed');
      expect(await instructions()).toEqual(['from before']);
      expect((await AgentProfile.findOne({ agentId }).lean()).handoverBirthLock).toBe(true);
      expect((await editInstructions(ana, seat, podA, 'from ana')).status).toBe(200);
      expect(await instructions()).toEqual(['from ana']);
    });

    test('a profile in a pod the edit can\'t write never holds it up, even marked by a handover', async () => {
      const { ana, cy, seat, podA } = await scene();
      // Cy's own pod, which Ana isn't in, with Cy's row and a marked profile.
      const podC = await teamPod(cy, [cy, seat.bot]);
      await install(seat, podC, cy);
      const { AgentProfile, instructions } = await profilesOf(seat, ana, [podA, podC]);
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      await AgentProfile.updateOne({ agentId, podId: podC._id }, { $set: { handoverMarkedThrough: 2, handoverClearedThrough: 1 } });
      const res = await editInstructions(ana, seat, podA, 'from ana');
      expect(res.status).toBe(200);
      // Pod A's profile took the edit; Cy's pod's is as it was.
      const byPod = new Map((await AgentProfile.find({ agentId }).lean()).map((row) => [String(row.podId), row.instructions]));
      expect(byPod.get(String(podA._id))).toBe('from ana');
      expect(byPod.get(String(podC._id))).toBe('from before');
      expect((await instructions()).sort()).toEqual(['from ana', 'from before']);
    });

    test('a rename that read the agent before a handover finished writes nothing, and leaves the new owner\'s owner and binding', async () => {
      const { ben, seat } = await scene();
      const realFind = User.find;
      let movedOn = false;
      // The handover finishes while the rename looks for a peer with its name.
      const finds = jest.spyOn(User, 'find').mockImplementation(function findAfterHandover(...args) {
        const query = realFind.apply(this, args);
        if (!movedOn && args[0]?.['botMetadata.displayName']) {
          movedOn = true;
          const realExec = query.exec;
          query.exec = async function execAfterHandover(...execArgs) {
            await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': ben._id, 'botMetadata.machineId': 'mach-ben' } });
            return realExec.apply(this, execArgs);
          };
        }
        return query;
      });
      let renamed;
      try {
        renamed = AgentIdentityService.renameAgentDisplayName(seat.name, seat.instanceId, 'Ana\'s name');
        await expect(renamed).rejects.toMatchObject({ code: 'agent_identity_changed' });
      } finally {
        finds.mockRestore();
      }
      expect(movedOn).toBe(true);
      const after = await User.findById(seat.bot._id).lean();
      expect(String(after.botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(after.botMetadata.machineId).toBe('mach-ben');
      expect(after.botMetadata.displayName).toBe('Scout');
      // A rename with nothing in between goes through, and changes only the label.
      jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValueOnce(true);
      expect(await AgentIdentityService.renameAgentDisplayName(seat.name, seat.instanceId, 'Ben\'s name'))
        .toEqual({ displayName: 'Ben\'s name', mirrorSynced: true });
      const renamedRow = await User.findById(seat.bot._id).lean();
      expect(renamedRow.botMetadata.displayName).toBe('Ben\'s name');
      expect(String(renamedRow.botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(renamedRow.botMetadata.machineId).toBe('mach-ben');
    });

    test('a rename checked before a handover finished, which reads the agent after it, writes nothing', async () => {
      const { ben, seat } = await scene();
      // The settings route reads the agent's ownership before its installer check...
      const asChecked = await AgentIdentityService.readIdentityOwnership(seat.name, seat.instanceId);
      // ...and the handover finishes before the rename's first read.
      await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': ben._id, ownershipFence: 7 } });
      await expect(AgentIdentityService.renameAgentDisplayName(seat.name, seat.instanceId, 'Ana\'s name', asChecked))
        .rejects.toMatchObject({ code: 'agent_identity_changed' });
      // A caller that found no identity can't rename one made since.
      await expect(AgentIdentityService.renameAgentDisplayName(seat.name, seat.instanceId, 'Ana\'s name', null))
        .rejects.toMatchObject({ code: 'agent_identity_changed' });
      expect((await User.findById(seat.bot._id).lean()).botMetadata.displayName).toBe('Scout');
      // Ben's rename, checked after the handover, goes through.
      jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL').mockResolvedValueOnce(true);
      const bens = await AgentIdentityService.readIdentityOwnership(seat.name, seat.instanceId);
      expect({ ...bens, ownerUserId: String(bens.ownerUserId) }).toEqual({ ownerUserId: String(ben._id), ownershipFence: 7 });
      expect(await AgentIdentityService.renameAgentDisplayName(seat.name, seat.instanceId, 'Ben\'s name', bens))
        .toEqual({ displayName: 'Ben\'s name', mirrorSynced: true });
    });

    test('a clear\'s settle settles only the profiles locked before it read the agent, so a stale run\'s clear never unlocks one made during a newer run', async () => {
      const { ana, seat, podA, podB } = await scene();
      const { AgentProfile } = await profilesOf(seat, ana, []);
      // eslint-disable-next-line global-require
      const service = require('../../services/ownershipTransferService');
      // eslint-disable-next-line global-require
      const agentId = require('../../routes/registry/helpers').buildAgentProfileId(seat.name, seat.instanceId);
      // A profile an install left locked, for the stale clear to settle; the
      // agent's last run (1) has marked and cleared.
      await AgentProfile.create({
        agentId, agentName: seat.name, instanceId: seat.instanceId, podId: podB._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id, handoverBirthLock: true,
      });
      await User.updateOne({ _id: seat.bot._id }, { $set: { handoverMarkedThrough: 1, handoverClearedThrough: 1 } });
      // The stale clear's settle is held right after it reads the agent.
      const realFindById = User.findById;
      let reached;
      const paused = new Promise((resolve) => { reached = resolve; });
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const reads = jest.spyOn(User, 'findById').mockImplementationOnce(function heldRead(...args) {
        const query = realFindById.apply(User, args);
        const lean = query.lean.bind(query);
        query.lean = () => lean().then(async (agent) => { reached(); await gate; return agent; });
        return query;
      });
      let stale;
      try {
        stale = service.settleNewAgentProfiles(seat.bot._id, seat.name, seat.instanceId);
        await paused;
        // A newer run (2) marks the agent, and install makes podA's profile.
        await User.updateOne({ _id: seat.bot._id }, { $set: { handoverMarkedThrough: 2 } });
        await AgentProfile.findOneAndUpdate(
          { podId: podA._id, agentId },
          {
            $set: { agentName: seat.name, instanceId: seat.instanceId, name: 'Scout', purpose: 'helps', instructions: 'from before' },
            $setOnInsert: { createdBy: ana._id, handoverBirthLock: true },
          },
          { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
        );
      } finally {
        release();
        await stale;
        reads.mockRestore();
      }
      const older = await AgentProfile.findOne({ agentId, podId: podB._id }).lean();
      expect(older.handoverBirthLock).toBeUndefined();
      expect([older.handoverMarkedThrough, older.handoverClearedThrough]).toEqual([1, 1]);
      // The stale read is from before run 2's mark, so podA's profile stays locked.
      expect((await AgentProfile.findOne({ agentId, podId: podA._id }).lean()).handoverBirthLock).toBe(true);
      // Install's own settle reads the agent after the profile exists: marked through run 2.
      await service.settleNewAgentProfiles(seat.bot._id, seat.name, seat.instanceId, podA._id);
      const made = await AgentProfile.findOne({ agentId, podId: podA._id }).lean();
      expect(made.handoverBirthLock).toBeUndefined();
      expect([made.handoverMarkedThrough, made.handoverClearedThrough]).toEqual([2, 1]);
    });

    // The Commonly Bot a pod gets is installed by the pod's creator, so a
    // person can own it and hand it over; its profile is locked and settled
    // the same way.
    const commonlyBotProfile = async (podId) => {
      // eslint-disable-next-line global-require
      const AgentProfile = require('../../models/AgentProfile');
      return AgentProfile.findOne({ podId, agentName: 'commonly-bot' }).lean();
    };

    test('the Commonly Bot a new pod gets has its profile settled, not left locked', async () => {
      const ana = await person('ana');
      // Pods get the Commonly Bot only where the instance turns it on.
      const was = process.env.AUTO_INSTALL_DEFAULT_AGENT;
      process.env.AUTO_INSTALL_DEFAULT_AGENT = '1';
      let made;
      try {
        made = await request(app).post('/api/pods').set(as(ana)).send({ name: 'Notes', type: 'chat' });
      } finally {
        if (was === undefined) delete process.env.AUTO_INSTALL_DEFAULT_AGENT;
        else process.env.AUTO_INSTALL_DEFAULT_AGENT = was;
      }
      expect([200, 201]).toContain(made.status);
      const profile = await commonlyBotProfile(made.body._id);
      expect(profile).toBeTruthy();
      expect(profile.handoverBirthLock).toBeUndefined();
      expect([profile.handoverMarkedThrough, profile.handoverClearedThrough]).toEqual([0, 0]);
    });

    test('the Commonly Bot a curated pod gets has its profile settled, not left locked', async () => {
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      // eslint-disable-next-line global-require
      await require('../../services/podCurationService').ensureSummaryAgentInstalled({ pod, userId: ana._id });
      const profile = await commonlyBotProfile(pod._id);
      expect(profile).toBeTruthy();
      expect(profile.handoverBirthLock).toBeUndefined();
      expect([profile.handoverMarkedThrough, profile.handoverClearedThrough]).toEqual([0, 0]);
    });

    test('a handover that stops after marking the profiles and before the rewrite refuses every profile edit until it is carried on', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const { instructions } = await profilesOf(seat, ana, [podA, podB]);
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany;
      // Other calls get the query back as is: some chain `.collation()` on it.
      const rewrite = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(function failRewrite(...args) {
        if (args[1]?.$set?.installedBy !== undefined) {
          rewrite.mockRestore();
          return Promise.reject(new Error('store down'));
        }
        return realUpdateMany.apply(AgentInstallation, args);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let stopped;
      try {
        stopped = await post(ben, `/${offered.id}/accept`);
      } finally {
        rewrite.mockRestore();
        console.error.mockRestore();
      }
      expect(stopped.status).toBe(500);
      expect(await transferStatus(offered.id)).toBe('accepting');
      // Ana still installed the rows, so she passes the installer check; the
      // mark refuses her profile write.
      const anas = await editInstructions(ana, seat, podA, 'from ana');
      expect(anas.status).toBe(409);
      expect(anas.body.code).toBe('installation_changed');
      expect(await instructions()).toEqual(['from before', 'from before']);
      // Carried on: the rerun rewrites the rows and clears the mark.
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      expect((await editInstructions(ana, seat, podA, 'from ana')).status).toBe(403);
      expect((await editInstructions(ben, seat, podA, 'from ben')).status).toBe(200);
      expect(await instructions()).toEqual(['from ben', 'from ben']);
    });

    test('a handover that stops after the rewrite and before clearing the mark refuses every profile edit until it is carried on', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, [podA, podB]);
      const offered = await offerTo(ana, seat, ben);
      const realStamp = AgentProfile.updateMany;
      const clear = jest.spyOn(AgentProfile, 'updateMany').mockImplementation(function failClear(...args) {
        if (isProfileStamp('handoverClearedThrough')(args)) {
          clear.mockRestore();
          return Promise.reject(new Error('store down'));
        }
        return realStamp.apply(AgentProfile, args);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let stopped;
      try {
        stopped = await post(ben, `/${offered.id}/accept`);
      } finally {
        clear.mockRestore();
        console.error.mockRestore();
      }
      expect(stopped.status).toBe(500);
      expect(await transferStatus(offered.id)).toBe('accepting');
      // The rows are Ben's now; the mark refuses his profile write too, and
      // Ana is no longer an installer.
      const bens = await editInstructions(ben, seat, podA, 'from ben');
      expect(bens.status).toBe(409);
      expect(bens.body.code).toBe('installation_changed');
      expect((await editInstructions(ana, seat, podA, 'from ana')).status).toBe(403);
      expect(await instructions()).toEqual(['from before', 'from before']);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      expect((await editInstructions(ben, seat, podA, 'from ben')).status).toBe(200);
      expect(await instructions()).toEqual(['from ben', 'from ben']);
    });

    test('retiring an agent whose handover stopped with its profiles marked clears the mark', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, [podA, podB]);
      const admin = await person('admin', { role: 'admin' });
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany;
      // Other calls get the query back as is: some chain `.collation()` on it.
      const rewrite = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(function failRewrite(...args) {
        if (args[1]?.$set?.installedBy !== undefined) {
          rewrite.mockRestore();
          return Promise.reject(new Error('store down'));
        }
        return realUpdateMany.apply(AgentInstallation, args);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(500);
      } finally {
        rewrite.mockRestore();
        console.error.mockRestore();
      }
      const marked = (profile) => (profile.handoverMarkedThrough || 0) > (profile.handoverClearedThrough || 0);
      expect((await AgentProfile.find({ agentId: `${seat.name}:${seat.instanceId}` }).lean()).every(marked)).toBe(true);
      // The agent is Ben's now, and Ben leaves before the handover is carried on.
      await deleting(ben);
      expect((await post(admin, '/retire-agent', { agentName: seat.name })).status).toBe(200);
      const profiles = await AgentProfile.find({ agentId: `${seat.name}:${seat.instanceId}` }).lean();
      expect(profiles).toHaveLength(2);
      expect(profiles.some(marked)).toBe(false);
      // The profiles take an edit again.
      expect((await editInstructions(ana, seat, podA, 'from ana')).status).toBe(200);
      expect(await instructions()).toEqual(['from ana', 'from ana']);
    });

    test('a profile edit by the last owner under an older name of the agent writes nothing after the handover', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const seat = await agent(ana, 'commonly-bot');
      const pod = await teamPod(ana, [ana, ben, seat.bot]);
      // Installed, and its profile kept, under the agent's older name.
      await install({ ...seat, name: 'commonly-summarizer' }, pod, ana);
      // eslint-disable-next-line global-require
      const AgentProfile = require('../../models/AgentProfile');
      const aliasId = 'commonly-summarizer:default';
      await AgentProfile.create({
        agentId: aliasId, agentName: 'commonly-summarizer', instanceId: 'default', podId: pod._id, name: 'Scout',
        purpose: 'helps', instructions: 'from before', createdBy: ana._id,
      });
      const offered = await offerTo(ana, seat, ben);
      const realCount = AgentInstallation.countDocuments;
      let accepted;
      // Ana's edit, made under the older name, has passed every check; the
      // whole handover lands before its profile write.
      const counts = jest.spyOn(AgentInstallation, 'countDocuments').mockImplementation(async function handOverAfter(...args) {
        const out = await realCount.apply(AgentInstallation, args);
        if (!accepted && args[0]?.$or?.[0]?._id) {
          counts.mockRestore();
          accepted = await post(ben, `/${offered.id}/accept`);
        }
        return out;
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${pod._id}/agents/commonly-summarizer`).set(as(ana))
          .send({ instanceId: 'default', instructions: 'from ana' });
      } finally {
        counts.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      expect((await AgentProfile.findOne({ agentId: aliasId }).lean()).instructions).toBe('from before');
    });

    test('the new installer\'s save while the handover still has the profiles marked is refused before it saves anything', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const { AgentProfile, instructions } = await profilesOf(seat, ana, [podA, podB]);
      const offered = await offerTo(ana, seat, ben);
      let clearing;
      const clearReached = new Promise((resolve) => { clearing = resolve; });
      let releaseClear;
      const clearReleased = new Promise((resolve) => { releaseClear = resolve; });
      const realStamp = AgentProfile.updateMany;
      // The Accept has rewritten who installed the rows and stops before it
      // clears the mark.
      const stamps = jest.spyOn(AgentProfile, 'updateMany').mockImplementation(function holdClear(...args) {
        if (isProfileStamp('handoverClearedThrough')(args)) {
          return (async () => {
            clearing();
            await clearReleased;
            return realStamp.apply(AgentProfile, args);
          })();
        }
        return realStamp.apply(AgentProfile, args);
      });
      const before = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      let res;
      let accepted;
      try {
        // A supertest request goes out once something waits on it.
        const acceptance = post(ben, `/${offered.id}/accept`).then((answer) => answer);
        expect(await Promise.race([clearReached.then(() => 'held'), acceptance.then(() => 'ended')])).toBe('held');
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
          .send({ instanceId: seat.instanceId, instructions: 'from ben', config: { environment: { model: 'sonnet' } } });
        releaseClear();
        accepted = await acceptance;
      } finally {
        releaseClear();
        stamps.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      // Nothing of Ben's save landed: not the row, not the profiles.
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      expect(String(row.installedBy)).toBe(String(ben._id));
      expect(row.config.environment).toEqual(before.config.environment);
      expect(await instructions()).toEqual(['from before', 'from before']);
      // Once the handover clears the mark, the same save goes through.
      expect(accepted.status).toBe(200);
      const again = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ben))
        .send({ instanceId: seat.instanceId, instructions: 'from ben', config: { environment: { model: 'sonnet' } } });
      expect(again.status).toBe(200);
      expect(await instructions()).toEqual(['from ben', 'from ben']);
      expect((await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean()).config.environment)
        .toEqual({ model: 'sonnet' });
    });

    test('a settings save read before the endpoint is cleared and written after it is refused by the fence alone', async () => {
      const { ana, ben, seat, podA } = await scene();
      await withAnasEndpoint(seat, podA);
      const offered = await offerTo(ana, seat, ben);
      let reachMove;
      const moveReached = new Promise((resolve) => { reachMove = resolve; });
      let releaseMove;
      const moveReleased = new Promise((resolve) => { releaseMove = resolve; });
      const realUpdateOne = User.updateOne;
      let held = false;
      // The Accept stops just before the owner moves: the endpoint is cleared
      // and the fence moved, and the row still names Ana as its installer.
      const moves = jest.spyOn(User, 'updateOne').mockImplementation(async function holdMove(...args) {
        if (!held && String(args[1]?.$set?.['botMetadata.ownerUserId'] || '') === String(ben._id)) {
          held = true;
          reachMove();
          await moveReleased;
        }
        return realUpdateOne.apply(User, args);
      });
      const { save } = AgentInstallation.prototype;
      let acceptance;
      // Ana's save has read the row (old fence) and writes once the Accept is held.
      const saves = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function writeInWindow(...args) {
        if (!acceptance && String(this.podId) === String(podA._id)) {
          acceptance = post(ben, `/${offered.id}/accept`);
          // An Accept that ends before the owner move must not hang the save.
          await Promise.race([moveReached, acceptance]);
          try {
            return await save.apply(this, args);
          } finally {
            releaseMove();
          }
        }
        return save.apply(this, args);
      });
      let res;
      let accepted;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
          .send({ instanceId: seat.instanceId, config: { environment: { model: 'sonnet' } } });
        accepted = await acceptance;
      } finally {
        releaseMove();
        saves.mockRestore();
        moves.mockRestore();
      }
      // The Accept was held at the owner move while the save wrote: still Ana's
      // installer then, so only the fence refused it.
      expect(held).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_changed');
      expect(accepted.status).toBe(200);
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      expect(String(row.installedBy)).toBe(String(ben._id));
      expect(row.config?.runtime?.webhookUrl).toBeUndefined();
    });

    test('a settings save that lands after the endpoint is cleared, before the rows name the recipient, doesn\'t survive the handover', async () => {
      const { ana, ben, seat, podA } = await scene();
      await withAnasEndpoint(seat, podA);
      const offered = await offerTo(ana, seat, ben);
      const realUpdateOne = User.updateOne;
      let saved;
      // The endpoint is cleared and the owner is about to move: Ana's save
      // reads the row now (still hers, under this run's fence) and writes.
      const moves = jest.spyOn(User, 'updateOne').mockImplementation(async function saveFirst(...args) {
        if (!saved && String(args[1]?.$set?.['botMetadata.ownerUserId'] || '') === String(ben._id)) {
          saved = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(ana))
            .send({ instanceId: seat.instanceId, config: { runtime: { webhookUrl: 'https://ana.example.com/late' } } });
        }
        return realUpdateOne.apply(User, args);
      });
      let accepted;
      try {
        accepted = await post(ben, `/${offered.id}/accept`);
      } finally {
        moves.mockRestore();
      }
      expect(saved.status).toBe(200);
      expect(accepted.status).toBe(200);
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      expect(String(row.installedBy)).toBe(String(ben._id));
      expect(row.config?.runtime?.webhookUrl).toBeUndefined();
      expect(row.config?.runtime?.webhookSecret).toBeUndefined();
    });

    test('an undo after the token check fails doesn\'t undo a handover that landed since', async () => {
      const { ana, ben, seat, podA } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await withAnasEndpoint(seat, podA);
      const offered = await offerTo(ana, seat, ben);
      const { save } = AgentInstallation.prototype;
      let saved = false;
      let started = false;
      let accepted;
      const saves = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function markSaved(...args) {
        const out = await save.apply(this, args);
        saved = true;
        return out;
      });
      // The admin's move to native has saved its rows. Ben's Accept lands as
      // the token check after the save starts, and that check can't be read.
      const realExists = User.exists;
      const exists = jest.spyOn(User, 'exists').mockImplementation(async function acceptThenFail(...args) {
        if (saved && !started && args[0]?.$or?.some((clause) => clause['agentRuntimeTokens.0'])) {
          started = true;
          accepted = await post(ben, `/${offered.id}/accept`);
          throw new Error('lookup failed');
        }
        return realExists.apply(User, args);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(admin))
          .send({ instanceId: seat.instanceId, config: { runtime: { runtimeType: 'native' } } });
      } finally {
        saves.mockRestore();
        exists.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(500);
      const row = await AgentInstallation.findOne({ podId: podA._id, agentName: seat.name }).lean();
      // Not Ana's again, and not her endpoint.
      expect(String(row.installedBy)).toBe(String(ben._id));
      expect(row.config.runtime.webhookUrl).toBeUndefined();
      expect(row.config.runtime.webhookSecret).toBeUndefined();
    });

    test('putting a resumed row back after a failed save leaves a reinstall that landed meanwhile', async () => {
      const { cy, seat, podA, podB } = await scene();
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'paused' } });
      const { save } = AgentInstallation.prototype;
      let saves = 0;
      let first;
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
        saves += 1;
        if (saves === 2) {
          // Its installer uninstalls and reinstalls the first row before the second save, which fails.
          await AgentInstallation.updateOne({ _id: first }, { $set: { status: 'uninstalled' } });
          await AgentInstallation.updateOne({ _id: first }, { $set: { status: 'active' } });
          throw new Error('write failed');
        }
        first = this._id;
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        spy.mockRestore();
      }
      expect(saves).toBe(2);
      expect(res.status).toBe(500);
      const reinstalled = await AgentInstallation.findById(first).lean();
      expect(reinstalled.installGeneration).toBe(1);
      expect(reinstalled.status).toBe('active');
    });

    test('an admin\'s resume here goes through when another pod\'s row has a gone installer, and that row stays paused', async () => {
      const { ben, cy, seat, podA, podB } = await scene();
      const AgentProfile = require('../../models/AgentProfile');
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'paused' } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podB._id }, { $set: { installedBy: ben._id } });
      const agentId = `${seat.name.toLowerCase()}:${seat.instanceId}`;
      await AgentProfile.create([podA, podB].map((pod) => ({
        agentId, agentName: seat.name, podId: pod._id, name: seat.name, purpose: 'help', status: 'paused', createdBy: cy._id,
      })));
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      const res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
        .send({ instanceId: seat.instanceId, status: 'active', instructions: 'from the admin' });
      expect(res.status).toBe(200);
      const statusIn = async (pod) => (await AgentInstallation.findOne({ agentName: seat.name, podId: pod._id }).lean()).status;
      expect(await statusIn(podA)).toBe('active');
      expect(await statusIn(podB)).toBe('paused');
      const profileIn = async (pod) => AgentProfile.findOne({ agentId, podId: pod._id }).lean();
      expect((await profileIn(podA)).status).toBe('active');
      // Pod B's profile keeps its status and takes the rest of the write.
      expect((await profileIn(podB)).status).toBe('paused');
      expect((await profileIn(podB)).instructions).toBe('from the admin');
    });

    test('an admin\'s resume brings the agent\'s older row back here, and leaves it paused where the own row stays paused', async () => {
      const { ana, ben, cy, seat, podA, podB } = await scene();
      const AgentProfile = require('../../models/AgentProfile');
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'paused' } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podB._id }, { $set: { installedBy: ben._id } });
      // A row in an older shape in each pod, with no instance id, paused with the
      // rest. Pod B's has a live installer, so only its pod's own row keeps it paused.
      const longAgo = Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000);
      await AgentInstallation.collection.insertMany([[podA, ana], [podB, ana]].map(([pod, installer], index) => ({
        _id: mongoose.Types.ObjectId.createFromTime(longAgo + index),
        agentName: seat.name, podId: pod._id, version: '1', installedBy: installer._id, status: 'paused', config: {},
      })));
      const agentId = `${seat.name.toLowerCase()}:${seat.instanceId}`;
      await AgentProfile.create([podA, podB].map((pod) => ({
        agentId, agentName: seat.name, podId: pod._id, name: seat.name, purpose: 'help', status: 'paused', createdBy: cy._id,
      })));
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      const res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
        .send({ instanceId: seat.instanceId, status: 'active' });
      expect(res.status).toBe(200);
      const olderIn = async (pod) => (await AgentInstallation.collection.findOne({
        agentName: seat.name, podId: pod._id, instanceId: { $exists: false },
      })).status;
      expect(await olderIn(podA)).toBe('active');
      // Pod B's own row stays paused, its installer gone, and so does its older row.
      expect(await olderIn(podB)).toBe('paused');
    });

    test('an admin\'s resume leaves paused an older row whose own installer is gone, in a pod whose own row comes back', async () => {
      const { ana, ben, cy, seat, podA } = await scene();
      const AgentProfile = require('../../models/AgentProfile');
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, { $set: { status: 'paused' } });
      // Two older rows in pod A: one with no instance id that Ana installed,
      // and one with the id in another case that Ben installed.
      const longAgo = Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000);
      await AgentInstallation.collection.insertMany([
        {
          _id: mongoose.Types.ObjectId.createFromTime(longAgo), agentName: seat.name, podId: podA._id,
          version: '1', installedBy: ana._id, status: 'paused', config: {},
        },
        {
          _id: mongoose.Types.ObjectId.createFromTime(longAgo + 1), agentName: seat.name, instanceId: 'Default',
          podId: podA._id, version: '1', installedBy: ben._id, status: 'paused', config: {},
        },
      ]);
      await AgentProfile.create({
        agentId: `${seat.name.toLowerCase()}:${seat.instanceId}`, agentName: seat.name, podId: podA._id,
        name: seat.name, purpose: 'help', status: 'paused', createdBy: cy._id,
      });
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      const res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
        .send({ instanceId: seat.instanceId, status: 'active' });
      expect(res.status).toBe(200);
      const rowsHere = await AgentInstallation.collection.find({ agentName: seat.name, podId: podA._id })
        .sort({ _id: 1 }).toArray();
      expect(rowsHere.map((row) => [row.instanceId ?? '(none)', row.status])).toEqual([
        ['(none)', 'active'], ['Default', 'paused'], [seat.instanceId, 'active'],
      ]);
    });

    test('resuming the agent leaves paused a DM row whose own installer is gone, and brings the others back', async () => {
      const { ana, ben, seat, dm, benDm } = await scene();
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [dm._id, benDm._id] } }, { $set: { status: 'paused' } });
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      await setIdentityDmRowsStatus(seat.name, seat.instanceId, 'active');
      const statusIn = async (pod) => (await AgentInstallation.findOne({ agentName: seat.name, podId: pod._id }).lean()).status;
      expect(String((await AgentInstallation.findOne({ podId: dm._id }).lean()).installedBy)).toBe(String(ana._id));
      expect([await statusIn(dm), await statusIn(benDm)]).toEqual(['active', 'paused']);
    });

    test('an admin\'s resume alone isn\'t held up by the locked profile of a pod whose row stays paused; a write that would reach it is', async () => {
      const { ben, cy, seat, podA, podB } = await scene();
      const AgentProfile = require('../../models/AgentProfile');
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'paused' } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podB._id }, { $set: { installedBy: ben._id } });
      const agentId = `${seat.name.toLowerCase()}:${seat.instanceId}`;
      await AgentProfile.create([podA, podB].map((pod) => ({
        agentId, agentName: seat.name, podId: pod._id, name: seat.name, purpose: 'help', status: 'paused', createdBy: cy._id,
      })));
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      // Pod B's profile is locked by an install that couldn't settle it, and
      // settling it fails again now.
      await AgentProfile.updateOne({ agentId, podId: podB._id }, { $set: { handoverBirthLock: true } });
      jest.spyOn(ownershipTransferService, 'settleNewAgentProfiles').mockRejectedValue(new Error('store down'));
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const patch = (body) => request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
        .send({ instanceId: seat.instanceId, ...body });
      // With instructions too, pod B's profile would be written, so it waits.
      const withInstructions = await patch({ status: 'active', instructions: 'from the admin' });
      expect(withInstructions.status).toBe(409);
      expect(withInstructions.body.code).toBe('installation_changed');
      const statusIn = async (pod) => (await AgentInstallation.findOne({ agentName: seat.name, podId: pod._id }).lean()).status;
      expect(await statusIn(podA)).toBe('paused');
      // The resume alone doesn't write pod B's profile, so it goes through.
      expect((await patch({ status: 'active' })).status).toBe(200);
      expect(await statusIn(podA)).toBe('active');
      expect(await statusIn(podB)).toBe('paused');
      expect((await AgentProfile.findOne({ agentId, podId: podA._id }).lean()).status).toBe('active');
      expect((await AgentProfile.findOne({ agentId, podId: podB._id }).lean()).status).toBe('paused');
    });

    test('a resume whose second save fails puts the first row it resumed back to paused before the error', async () => {
      const { cy, seat, podA, podB } = await scene();
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateMany({ agentName: seat.name, podId: { $in: [podA._id, podB._id] } }, { $set: { status: 'paused' } });
      const { save } = AgentInstallation.prototype;
      let saves = 0;
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
        saves += 1;
        if (saves === 2) throw new Error('write failed');
        return save.apply(this, args);
      });
      let res;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        spy.mockRestore();
      }
      expect(saves).toBe(2);
      expect(res.status).toBe(500);
      const statusIn = async (pod) => (await AgentInstallation.findOne({ agentName: seat.name, podId: pod._id }).lean()).status;
      expect(await statusIn(podA)).toBe('paused');
      expect(await statusIn(podB)).toBe('paused');
    });

    test('an admin\'s resume of a row whose installer is gone is refused before anything is saved', async () => {
      const { ben, cy, seat, podA } = await scene();
      await User.updateOne({ _id: cy._id }, { $set: { role: 'admin' } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, {
        $set: { installedBy: ben._id, status: 'paused' },
      });
      await require('../../models/AccountDeletion').create({ _id: ben._id });
      const saves = jest.spyOn(AgentInstallation.prototype, 'save');
      let res;
      let saved;
      try {
        res = await request(app).patch(`/api/registry/pods/${podA._id}/agents/${seat.name}`).set(as(cy))
          .send({ instanceId: seat.instanceId, status: 'active' });
      } finally {
        // Read before the restore, which clears the record of calls.
        saved = saves.mock.calls.length;
        saves.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installer_gone');
      expect(saved).toBe(0);
      expect((await AgentInstallation.findOne({ agentName: seat.name, podId: podA._id }).lean()).status).toBe('paused');
    });

    test('only the owner starts one; an admin only once the owner is gone', async () => {
      const { ana, ben, cy } = await scene();
      const admin = await person('admin', { role: 'admin' });
      const byBen = await post(ben, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(byBen.status).toBe(403);
      expect(byBen.body.error).toBe('not_owner');
      const early = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(early.status).toBe(403);
      // A deletion request alone isn't enough: a failed billing step takes it
      // back with the account intact. Only the cleanup receipt makes it final.
      await User.updateOne({ _id: ana._id }, { $set: { accountDeletionRequestedAt: new Date() } });
      expect((await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) })).status).toBe(403);
      await deleting(ana);
      const late = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(late.status).toBe(201);
      expect(late.body.transfer).toMatchObject({ starter: 'admin', from: { id: String(ana._id) }, to: { id: String(cy._id) } });
    });

    test('an admin\'s offer for an owner who left every pod doesn\'t name its recipient to that owner', async () => {
      const { ana, cy, podA, podB } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $pull: { members: ana._id } });
      const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(started.status).toBe(201);
      const { id } = started.body.transfer;
      expect(started.body.transfer).toMatchObject({ starter: 'admin', to: { id: String(cy._id) } });
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(options.status).toBe(200);
      expect(options.body.candidates).toEqual([]);
      expect(options.body.pending).toMatchObject({ id, starter: 'admin', from: { id: String(ana._id) }, to: null });
      const listed = await request(app).get('/api/ownership-transfers').set(as(ana));
      expect(listed.body.outgoing).toEqual([expect.objectContaining({ id, to: null })]);
      const seenByOwner = JSON.stringify([options.body, listed.body]);
      expect(seenByOwner).not.toContain(String(cy._id));
      expect(seenByOwner).not.toContain(cy.username);
      // The recipient still sees whose it is and who it's for, and the owner can take it back.
      const theirs = await request(app).get('/api/ownership-transfers').set(as(cy));
      expect(theirs.body.incoming).toEqual([expect.objectContaining({ id, to: { id: String(cy._id), name: expect.any(String) } })]);
      expect((await post(ana, `/${id}/cancel`)).status).toBe(200);
    });

    test('after a handover the new owner\'s DM reads none of the old owner\'s private notes, and the agent\'s soul is still there (F775)', async () => {
      const { ana, ben, cy, seat, podA, dm, benDm } = await scene();
      const PodAsset = require('../../models/PodAsset');
      const { composeScopedMemory, loadPodForMemory, scopeForPod } = require('../../services/agentMemoryScope');
      await AgentMemory.updateOne({ agentName: seat.name, instanceId: seat.instanceId }, {
        $set: {
          'sections.soul': { content: 'SOUL-stays', visibility: 'private' },
          'sections.owner_notes': { visibility: 'private', entries: [{ id: 'n1', ts: new Date(), content: 'ANA-owner-note', status: 'current' }] },
          'sections.owner_dm': { long_term: { content: 'ANA-dm-sections' } },
          'sections.nopod': { long_term: { content: 'ANA-nopod' } },
          'sections.cycles': {
            visibility: 'private',
            entries: [
              { ts: new Date(), content: 'ANA-nopod-cycle', noPod: true },
              { ts: new Date(), content: 'POD-A-cycle', podId: String(podA._id) },
            ],
          },
        },
      });
      await PodAsset.create({
        podId: dm._id, type: 'agent-note', title: 'note', content: 'ANA-room-note',
        metadata: { scope: 'agent', agentName: seat.name, instanceId: seat.instanceId },
        createdByType: 'agent', status: 'active',
        note: { kind: 'note', status: 'current', label: 'private', dmPersonId: ana._id, causedByKind: 'owner' },
      });
      // A note the agent saved in a shared pod has no DM person, and it moves with the agent.
      await PodAsset.create({
        podId: podA._id, type: 'agent-note', title: 'note', content: 'POD-A-note',
        metadata: { scope: 'agent', agentName: seat.name, instanceId: seat.instanceId },
        createdByType: 'agent', status: 'active',
        note: { kind: 'note', status: 'current', label: 'stays', causedByKind: 'agent' },
      });
      // A note in a third person's own room with the agent names that person, not the old owner: it stays theirs.
      const cyDm = await dmPod(cy, seat.bot);
      await PodAsset.create({
        podId: cyDm._id, type: 'agent-note', title: 'note', content: 'CY-room-note',
        metadata: { scope: 'agent', agentName: seat.name, instanceId: seat.instanceId },
        createdByType: 'agent', status: 'active',
        note: { kind: 'note', status: 'current', label: 'private', dmPersonId: cy._id, causedByKind: 'person' },
      });
      const offered = await offerTo(ana, seat, ben);
      const accepted = await post(ben, `/${offered.id}/accept`);
      expect(accepted.status).toBe(200);

      const envelope = await AgentMemory.findOne({ agentName: seat.name, instanceId: seat.instanceId }).lean();
      expect(envelope.sections.owner_notes).toBeUndefined();
      expect(envelope.sections.owner_dm).toBeUndefined();
      expect(envelope.sections.nopod).toBeUndefined();
      expect(envelope.sections.soul.content).toBe('SOUL-stays');
      expect(envelope.sections.cycles.entries.map((entry) => entry.content)).toEqual(['POD-A-cycle']);
      expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'ANA-room-note' })).toBe(0);
      expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'POD-A-note' })).toBe(1);
      expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'CY-room-note', 'note.dmPersonId': cy._id })).toBe(1);

      // Ben is the sole owner now: his room with it is the owner's DM, which reads owner-private memory.
      const identity = { agentName: seat.name, instanceId: seat.instanceId };
      const scope = await scopeForPod(identity, await loadPodForMemory(String(benDm._id)));
      expect(scope.kind).toBe('owner');
      const read = JSON.stringify(await composeScopedMemory(identity, scope));
      expect(read).toContain('SOUL-stays');
      expect(read).not.toMatch(/ANA-/);
    });

    test('a handover keeps the held notes placement saved and drops the old owner\'s own DM notes (F775)', async () => {
      const { ana, ben, seat } = await scene();
      await AgentMemory.updateOne({ agentName: seat.name, instanceId: seat.instanceId }, {
        $set: {
          'sections.owner_notes': {
            visibility: 'private',
            entries: [
              { id: 'n1', ts: new Date(), content: 'ANA-owner-note', status: 'current' },
              { id: 'p1', ts: new Date(), content: 'HELD-from-before-pods', status: 'pending', causedByKind: 'unknown', via: 'placement' },
            ],
          },
        },
      });
      const offered = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      const envelope = await AgentMemory.findOne({ agentName: seat.name, instanceId: seat.instanceId }).lean();
      expect(envelope.sections.owner_notes.entries.map((entry) => entry.content)).toEqual(['HELD-from-before-pods']);
    });

    test('a handover removes the old owner\'s DM note for an instance id stored in another case (F775)', async () => {
      const PodAsset = require('../../models/PodAsset');
      const { ana, ben, seat, dm } = await scene();
      // Placement and a native append keep the instance id as they found it.
      await PodAsset.create({
        podId: dm._id, type: 'agent-note', title: 'note', content: 'ANA-room-note-cased',
        metadata: { scope: 'agent', agentName: seat.name, instanceId: 'Default' },
        createdByType: 'agent', status: 'active',
        note: { kind: 'note', status: 'current', label: 'private', dmPersonId: ana._id, causedByKind: 'owner' },
      });
      const offered = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'ANA-room-note-cased' })).toBe(0);
    });

    test('a handover clears the old owner\'s private memory kept under the agent\'s older name too (F775)', async () => {
      const PodAsset = require('../../models/PodAsset');
      const ana = await person('ana');
      const ben = await person('ben');
      const seat = await agent(ana, 'commonly-bot');
      const podA = await teamPod(ana, [ana, ben, seat.bot]);
      const dm = await dmPod(ana, seat.bot);
      await install(seat, podA, ana);
      await install(seat, dm, ana);
      // An install under the older name keeps its memory under that name.
      await install({ ...seat, name: 'commonly-summarizer' }, podA, ana);
      await AgentMemory.create({
        agentName: 'commonly-summarizer', instanceId: 'default',
        sections: {
          owner_dm: { long_term: { content: 'ALIAS-DM' } },
          owner_notes: { visibility: 'private', entries: [{ id: 'a', ts: new Date(), content: 'ALIAS-NOTE', status: 'current', causedByKind: 'owner' }] },
        },
      });
      await PodAsset.create({
        podId: dm._id, type: 'agent-note', title: 'note', content: 'ALIAS-room-note',
        metadata: { scope: 'agent', agentName: 'commonly-summarizer', instanceId: 'default' },
        createdByType: 'agent', status: 'active',
        note: { kind: 'note', status: 'current', label: 'private', dmPersonId: ana._id, causedByKind: 'owner' },
      });
      await AgentMemory.updateOne({ agentName: 'commonly-bot', instanceId: 'default' }, {
        $set: { 'sections.owner_notes': { visibility: 'private', entries: [{ id: 'c', ts: new Date(), content: 'CANON-NOTE', status: 'current' }] } },
      });
      const offered = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);

      const alias = await AgentMemory.findOne({ agentName: 'commonly-summarizer', instanceId: 'default' }).lean();
      expect(alias.sections.owner_dm).toBeUndefined();
      expect(alias.sections.owner_notes).toBeUndefined();
      expect(await PodAsset.countDocuments({ type: 'agent-note', content: 'ALIAS-room-note' })).toBe(0);
      const canonical = await AgentMemory.findOne({ agentName: 'commonly-bot', instanceId: 'default' }).lean();
      expect(canonical.sections.owner_notes).toBeUndefined();
    });

    test('a handover removes the cycles and exchanges the agent logged in the old owner\'s DM, and keeps a shared pod\'s (F775)', async () => {
      const { ana, ben, seat, podA, dm, benDm } = await scene();
      await AgentMemory.updateOne({ agentName: seat.name, instanceId: seat.instanceId }, {
        $set: {
          'sections.cycles': {
            visibility: 'private',
            entries: [
              { ts: new Date(), content: 'ANA-DM-cycle', podId: String(dm._id) },
              { ts: new Date(), content: 'POD-A-cycle', podId: String(podA._id) },
              // The recipient's own room with the agent is not the giver's DM.
              { ts: new Date(), content: 'BEN-DM-cycle', podId: String(benDm._id) },
            ],
          },
          'sections.system_exchanges': {
            visibility: 'private',
            entries: [
              { ts: new Date(), kind: 'task-completed', surfacePodId: String(dm._id), surfaceLabel: 'dm', peers: [], takeaway: 'ANA-DM-exchange' },
              { ts: new Date(), kind: 'task-completed', surfacePodId: String(podA._id), surfaceLabel: 'team', peers: [], takeaway: 'POD-A-exchange' },
            ],
          },
        },
      });
      const offered = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      const envelope = await AgentMemory.findOne({ agentName: seat.name, instanceId: seat.instanceId }).lean();
      expect(envelope.sections.cycles.entries.map((entry) => entry.content)).toEqual(['POD-A-cycle', 'BEN-DM-cycle']);
      expect(envelope.sections.system_exchanges.entries.map((entry) => entry.takeaway)).toEqual(['POD-A-exchange']);
    });

    test('a rerun of an accept that already cleared the old owner\'s private notes clears nothing else (F775)', async () => {
      const { clearOwnerPrivateMemory } = require('../../services/agentMemoryAccountDeletion');
      const ana = await person('ana');
      const seat = await agent(ana);
      await AgentMemory.updateOne({ agentName: seat.name, instanceId: seat.instanceId }, {
        $set: {
          'sections.soul': { content: 'SOUL-stays' },
          'sections.owner_notes': { entries: [{ id: 'n1', content: 'x' }, { id: 'p1', content: 'held', via: 'placement' }] },
          'sections.nopod': { long_term: { content: 'ANA-nopod' } },
        },
      });
      await clearOwnerPrivateMemory({ agentName: seat.name, instanceId: seat.instanceId });
      const once = await AgentMemory.findOne({ agentName: seat.name }).lean();
      // The first clear did clear: only what placement held is left.
      expect(once.sections.owner_notes.entries.map((entry) => entry.id)).toEqual(['p1']);
      expect(once.sections.nopod).toBeUndefined();
      await clearOwnerPrivateMemory({ agentName: seat.name, instanceId: seat.instanceId });
      const twice = await AgentMemory.findOne({ agentName: seat.name }).lean();
      expect(twice.sections).toEqual(once.sections);
      expect(twice.sections.soul.content).toBe('SOUL-stays');
      expect(twice.content).toBe('what it learned');
    });

    describe('an admin reads the options under the rule that lets them start one (F788)', () => {
      const optionsAs = (user) => request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(user));
      const ids = (res) => res.body.candidates.map((c) => c.id).sort();

      test('someone who is neither the owner nor an admin is refused', async () => {
        const { ana, ben, podA, podB } = await scene();
        await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $pull: { members: ana._id } });
        const res = await optionsAs(ben);
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('not_owner');
        expect(res.body.candidates).toBeUndefined();
      });

      test('an admin is refused while the owner is still in one of its pods', async () => {
        const { ana, podA } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await Pod.updateOne({ _id: podA._id }, { $pull: { members: ana._id } });
        const res = await optionsAs(admin);
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('not_owner');
        expect(res.body.candidates).toBeUndefined();
      });

      test('an admin is refused for an agent in no pod whose owner is still here, and starts nothing for it', async () => {
        // An agent left only in DMs is in no pod, so "left every pod" can't
        // count as the owner being away: there was no pod to leave.
        const { ana, ben, seat, podA, podB } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await AgentInstallation.deleteMany({ podId: { $in: [podA._id, podB._id] } });
        const res = await optionsAs(admin);
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('not_owner');
        expect(res.body).not.toHaveProperty('asAdmin');
        const start = await post(admin, '', { kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(ben._id) });
        expect(start.status).toBe(403);
        expect(start.body.error).toBe('not_owner');
        // The refusal wrote nothing: no handover record and no audit row.
        expect(await transferRecords()).toEqual([]);
        expect(await AuditLog.countDocuments({ action: /^ownership\.transfer\./ })).toBe(0);
        // The owner keeps their own answer: the agent isn't in a pod, and nothing is pending.
        const own = await optionsAs(ana);
        expect(own.status).toBe(200);
        expect(own.body.blocked).toBe('agent_in_no_pod');
        expect(own.body.pending).toBeNull();
      });

      test('an admin is refused for an agent with no owner on record', async () => {
        // No owner on the bot, and two people installed it in its pods: no
        // single owner, so nobody's absence lets an admin reassign it.
        const { ana, ben, seat, podA, podB } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await User.updateOne({ _id: seat.bot._id }, { $unset: { 'botMetadata.ownerUserId': '' } });
        await AgentInstallation.updateOne({ podId: podB._id }, { $set: { installedBy: ben._id } });
        await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $pull: { members: { $in: [ana._id, ben._id] } } });
        const res = await optionsAs(admin);
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('not_owner');
      });

      test('an admin gets the people in every pod, marked asAdmin, once the owner left every pod', async () => {
        const { ana, ben, cy, podA, podB } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $pull: { members: ana._id } });
        const res = await optionsAs(admin);
        expect(res.status).toBe(200);
        expect(res.body.asAdmin).toBe(true);
        expect(res.body.blocked).toBeUndefined();
        expect(ids(res)).toEqual([String(ben._id), String(cy._id)].sort());
        expect(res.body.pending).toBeNull();
      });

      test('an admin gets them once the owner is gone, still in every pod', async () => {
        const { ana, ben, cy } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await deleting(ana);
        const res = await optionsAs(admin);
        expect(res.status).toBe(200);
        expect(res.body.asAdmin).toBe(true);
        expect(ids(res)).toEqual([String(ben._id), String(cy._id)].sort());
      });

      test('the owner\'s options carry no asAdmin, an admin owner\'s included', async () => {
        const { ana, ben, cy } = await scene();
        const own = await optionsAs(ana);
        expect(own.status).toBe(200);
        expect(own.body).not.toHaveProperty('asAdmin');
        expect(ids(own)).toEqual([String(ben._id), String(cy._id)].sort());
        await User.updateOne({ _id: ana._id }, { $set: { role: 'admin' } });
        const adminOwner = await optionsAs(ana);
        expect(adminOwner.status).toBe(200);
        expect(adminOwner.body).not.toHaveProperty('asAdmin');
      });

      test('an admin starts it for a listed candidate, as the starter, and the owner is told as for any handover', async () => {
        const { ana, cy, podA, podB } = await scene();
        const admin = await person('admin', { role: 'admin' });
        await Pod.updateMany({ _id: { $in: [podA._id, podB._id] } }, { $pull: { members: ana._id } });
        const options = await optionsAs(admin);
        expect(options.status).toBe(200);
        const pick = options.body.candidates.find((c) => c.id === String(cy._id));
        expect(pick).toBeDefined();
        const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: pick.id });
        expect(started.status).toBe(201);
        const { id } = started.body.transfer;
        expect(started.body.transfer).toMatchObject({ starter: 'admin', from: { id: String(ana._id) }, to: { id: pick.id } });
        const record = await transferRepo.findById(id);
        expect(record).toMatchObject({ starter: 'admin', status: 'pending' });
        expect(String(record.startedBy)).toBe(String(admin._id));
        // The owner of record finds it among their own handovers, as with one
        // they started, and the recipient gets the same Needs-you row, in the
        // owner's name.
        const listed = await request(app).get('/api/ownership-transfers').set(as(ana));
        expect(listed.body.outgoing).toEqual([expect.objectContaining({ id, starter: 'admin', from: { id: String(ana._id), name: expect.any(String) } })]);
        const row = await AttentionItem.findOne({ recipientUserId: cy._id, 'source.type': 'ownership_transfer' }).lean();
        expect(row).toMatchObject({
          kind: 'approval', status: 'open', source: { id }, actorName: ana.username,
          i18n: { title: { key: 'ownershipOfferAgent', params: { name: ana.username, agent: 'Scout' } } },
        });
        // The options now show it waiting, to the admin too.
        const after = await optionsAs(admin);
        expect(after.body.pending).toMatchObject({ id, starter: 'admin' });
      });
    });

    test('an offer the owner started still names its recipient to them', async () => {
      const { ana, ben, seat } = await scene();
      const offer = await offerTo(ana, seat, ben);
      const listed = await request(app).get('/api/ownership-transfers').set(as(ana));
      expect(listed.body.outgoing).toEqual([expect.objectContaining({ id: offer.id, to: { id: String(ben._id), name: expect.any(String) } })]);
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(options.body.pending.to).toEqual({ id: String(ben._id), name: expect.any(String) });
    });

    test('one waits at a time; the recipient declines, the owner cancels, and others can\'t', async () => {
      const { ana, ben, cy, seat } = await scene();
      const first = await offerTo(ana, seat, ben);
      const second = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(second.status).toBe(409);
      expect(second.body.error).toBe('transfer_pending');
      expect((await post(cy, `/${first.id}/accept`)).body.error).toBe('not_recipient');
      expect((await post(ben, `/${first.id}/cancel`)).body.error).toBe('not_owner');
      expect((await post(ana, `/${first.id}/decline`)).body.error).toBe('not_recipient');
      expect((await post(ben, `/${first.id}/decline`)).status).toBe(200);
      expect((await transferStatus(first.id))).toBe('declined');
      const next = await offerTo(ana, seat, cy);
      expect((await post(ana, `/${next.id}/cancel`)).status).toBe(200);
      expect((await transferStatus(next.id))).toBe('cancelled');
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer', status: 'open' })).toBe(0);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('one past its date can\'t be accepted, and the sweep ends it', async () => {
      const { ana, ben, cy, seat } = await scene();
      const late = await offerTo(ana, seat, ben);
      await setTransfer(late.id, 'expires_at', new Date(Date.now() - 1000));
      const res = await post(ben, `/${late.id}/accept`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('transfer_closed');
      expect((await transferStatus(late.id))).toBe('expired');
      const swept = await offerTo(ana, seat, cy);
      await setTransfer(swept.id, 'expires_at', new Date(Date.now() - 1000));
      expect(await ownershipTransferService.expireTransfers()).toBe(1);
      expect((await transferStatus(swept.id))).toBe('expired');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('an offer that ends between the accept\'s date check and its claim isn\'t taken', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // The date check passes; the deadline passes before the claim's write.
      const realClaim = transferRepo.claimAccepting;
      const claim = jest.spyOn(transferRepo, 'claimAccepting').mockImplementationOnce(async (...args) => {
        await setTransfer(offered.id, 'expires_at', new Date(Date.now() - 1000));
        return realClaim(...args);
      });
      let res;
      try {
        res = await post(ben, `/${offered.id}/accept`);
      } finally {
        claim.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('transfer_closed');
      expect((await transferStatus(offered.id))).toBe('expired');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('a claim whose query reaches the database after the offer\'s date takes nothing, whatever time the app read', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // The app reads its time, the deadline passes, and only then does the
      // claim's query run, still carrying the earlier time.
      const realClaim = transferRepo.claimAccepting;
      const claim = jest.spyOn(transferRepo, 'claimAccepting').mockImplementationOnce(async (id) => {
        const appTime = new Date();
        await setTransfer(offered.id, 'expires_at', new Date(appTime.getTime() + 1));
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        return realClaim(id, appTime);
      });
      let res;
      try {
        res = await post(ben, `/${offered.id}/accept`);
      } finally {
        claim.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('transfer_closed');
      expect(await transferStatus(offered.id)).toBe('expired');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('the sweep reads every open card, so an ended offer\'s card past the first 500 is taken out', async () => {
      const { ana, ben, cy, seat } = await scene();
      const openCards = (user) => AttentionItem.countDocuments({
        recipientUserId: user._id, 'source.type': 'ownership_transfer', status: 'open',
      });
      // 500 open cards whose records can't be found (so they stay) come
      // first, by id and as stored; the ended offer's card comes after them.
      const live = await offerTo(ana, seat, cy);
      const template = await AttentionItem.findOne({ 'source.type': 'ownership_transfer', 'source.id': String(live.id) }).lean();
      const { randomUUID } = require('crypto');
      // Ids from an hour back, one second apart, so each sorts before the
      // ended offer's card whatever order ids made in one second take.
      const hourAgo = Math.floor(Date.now() / 1000) - 3600;
      await AttentionItem.collection.insertMany(Array.from({ length: 500 }, (_unused, i) => {
        const { _id, ...rest } = template;
        return {
          ...rest,
          _id: mongoose.Types.ObjectId.createFromTime(hourAgo + i),
          source: { ...rest.source, id: randomUUID() },
        };
      }));
      await setTransfer(live.id, 'status', 'cancelled');
      await AttentionItem.updateOne({ _id: template._id }, { $set: { status: 'resolved' } });
      const ended = await offerTo(ana, seat, ben);
      await setTransfer(ended.id, 'status', 'expired');
      expect(await openCards(ben)).toBe(1);
      await ownershipTransferService.expireTransfers();
      expect(await openCards(ben)).toBe(0);
      expect(await openCards(cy)).toBe(500);
    });

    test('a card left open after its offer ended is taken out by the sweep, or by an answer to it, and stays while the record can\'t be read', async () => {
      const { ana, ben, cy, seat } = await scene();
      const openCards = (user) => AttentionItem.countDocuments({
        recipientUserId: user._id, 'source.type': 'ownership_transfer', status: 'open',
      });
      // The offer ended, and taking its card out failed at the time.
      const ended = await offerTo(ana, seat, ben);
      await setTransfer(ended.id, 'status', 'expired');
      expect(await openCards(ben)).toBe(1);
      const realFind = transferRepo.findById;
      const down = jest.spyOn(transferRepo, 'findById').mockImplementation(async (id) => {
        if (String(id) === String(ended.id)) throw new Error('lookup down');
        return realFind(id);
      });
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        down.mockRestore();
      }
      expect(await openCards(ben)).toBe(1);
      await ownershipTransferService.expireTransfers();
      expect(await openCards(ben)).toBe(0);

      // Accept, or Decline, on an ended offer takes its card out too.
      for (const action of ['accept', 'decline']) {
        // eslint-disable-next-line no-await-in-loop
        const next = await offerTo(ana, seat, cy);
        // eslint-disable-next-line no-await-in-loop
        await setTransfer(next.id, 'status', 'cancelled');
        // eslint-disable-next-line no-await-in-loop
        expect(await openCards(cy)).toBe(1);
        // eslint-disable-next-line no-await-in-loop
        const res = await post(cy, `/${next.id}/${action}`);
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('transfer_closed');
        // eslint-disable-next-line no-await-in-loop
        expect(await openCards(cy)).toBe(0);
      }
    });

    test('an owner who changed since the offer stops the accept, and nothing moves', async () => {
      const { ana, ben, cy, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': cy._id } });
      const res = await post(ben, `/${offered.id}/accept`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('owner_changed');
      const rows = await rowsOf(seat);
      expect(rows.filter((r) => String(r.installedBy) === String(ben._id))).toHaveLength(1); // only Ben's own DM
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
      expect((await transferStatus(offered.id))).toBe('cancelled');
    });

    test('a recipient who left one of its pods since the offer can\'t accept, and nothing moves', async () => {
      const { ana, ben, seat, podB } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await Pod.updateOne({ _id: podB._id }, { $pull: { members: ben._id } });
      const res = await post(ben, `/${offered.id}/accept`);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: 'recipient_not_in_every_pod', pods: 1 });
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
      expect((await transferStatus(offered.id))).toBe('cancelled');
    });

    test('two accepts that both read it pending move it once: the claim refuses the second', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // The second accept's read lands before the first one's claim, as in a race.
      const stale = await transferRepo.findById(offered.id);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      const read = jest.spyOn(transferRepo, 'findById').mockResolvedValueOnce(stale);
      try {
        const again = await post(ben, `/${offered.id}/accept`);
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('transfer_closed');
      } finally {
        read.mockRestore();
      }
      expect((await transferStatus(offered.id))).toBe('accepted');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
    });

    test('a step that fails after the owner moved leaves it accepting; the next Accept finishes it, and a key the new owner made since stays', async () => {
      const { ana, ben, seat, dm } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // Only the step that hands the pod rows to Ben fails; everything before
      // it runs for real.
      const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
      const failing = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation((filter, update, ...rest) => (
        update?.$set?.installedBy ? Promise.reject(new Error('db down')) : realUpdateMany(filter, update, ...rest)
      ));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(500);
      } finally {
        failing.mockRestore();
        console.error.mockRestore();
      }
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).not.toBe('active');
      // Ana's room ended before the owner moved: the agent, Ben's now, can't
      // read it although the handover isn't finished.
      const room = await Pod.findById(dm._id).lean();
      expect(room.members.map(String)).not.toContain(String(seat.bot._id));
      expect(room.closedAt).toBeTruthy();
      expect(await transferStatus(offered.id)).toBe('accepting');
      expect((await AuditLog.find({ target: offered.id }).lean()).map((row) => row.action).sort())
        .toEqual(['ownership.transfer.accept_incomplete', 'ownership.transfer.start']);
      // Ben's Activity row stays, so he can press Accept again.
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer', status: 'open' })).toBe(1);
      // Ben connects it from his computer before the handover finishes.
      const bens = await AgentCredential.create({
        tokenHash: hash(`cm_agent_${'b'.repeat(40)}`), kind: 'runtime',
        ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
      });
      const again = await post(ben, `/${offered.id}/accept`);
      expect(again.status).toBe(200);
      expect(again.body.resumed).toBe(true);
      expect(await transferStatus(offered.id)).toBe('accepted');
      const rows = await rowsOf(seat);
      expect(rows.filter((r) => r.status !== 'uninstalled' && String(r.installedBy) === String(ana._id))).toHaveLength(0);
      // The finish skips the steps that end the last owner's access.
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer', status: 'open' })).toBe(0);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
    });

    test.each([
      ['revoking its keys', () => jest.spyOn(require('../../routes/registry/tokens'), 'revokeIdentityTokensRead')],
      ['ending its grants', () => jest.spyOn(require('../../services/roomGrantService'), 'endOwnerGrantsToAgent')],
    ])('a failure while %s leaves the owner where it was; the sweep finishes it', async (_step, spyOnStep) => {
      const {
        ana, ben, cy, seat, podA,
      } = await scene();
      const anaGrant = await grant(ana, seat, podA);
      // Ana's endpoint on its row in pod A receives the pod's events.
      await AgentInstallation.updateOne({ podId: podA._id, agentName: 'claude' }, {
        $set: { config: { runtime: { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' } } },
      });
      const posted = jest.spyOn(outboundUrlGuard, 'postToPublicAddress').mockResolvedValue({ ok: false, status: 503, text: '' });
      const wake = () => wakeAndSettle(podA._id);
      await wake();
      expect(posted).toHaveBeenCalledTimes(1);
      const offered = await offerTo(ana, seat, ben);
      const failing = spyOnStep().mockRejectedValueOnce(new Error('store down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      // The owner never moved, so the last owner's access can't outlive a handover.
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect(await transferStatus(offered.id)).toBe('accepting');
      // Accepting still holds the agent: no second handover starts meanwhile.
      const second = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
      expect(second.body.error).toBe('transfer_pending');
      // The failed run let go of it, so the next pass carries it on.
      expect(await ownershipTransferService.expireTransfers()).toBe(0);
      console.error.mockRestore();
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
      expect(await RoomGrant.findById(anaGrant._id).lean()).toMatchObject({ revocationReason: 'ownership_transferred' });
      // Ana's endpoint is gone from the row, and the pod's next event doesn't reach it.
      expect((await AgentInstallation.findOne({ podId: podA._id, agentName: 'claude' }).lean()).config.runtime.webhookUrl).toBeUndefined();
      posted.mockClear();
      await wake();
      expect(posted).not.toHaveBeenCalled();
    });

    test('a Postgres delete that fails keeps the agent in that pod, so the retry finds it and deletes again', async () => {
      const { ana, ben, seat } = await scene();
      const adminPod = await Pod.create({
        name: 'Admin: claude', description: 'Admin & owner channel for claude', type: 'agent-admin',
        createdBy: ana._id, members: [seat.bot._id, ana._id],
      });
      const failedPod = String(adminPod._id);
      const offered = await offerTo(ana, seat, ben);
      // eslint-disable-next-line global-require
      const PGPod = require('../../models/pg/Pod');
      const savedHost = process.env.PG_HOST;
      process.env.PG_HOST = 'mirror-under-test';
      let failed = false;
      // The admin channel's Postgres delete fails once.
      const removed = jest.spyOn(PGPod, 'removeMember').mockImplementation(async (podId) => {
        if (String(podId) === failedPod && !failed) {
          failed = true;
          throw new Error('mirror down');
        }
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let first;
      let stillIn;
      let calls;
      try {
        first = await post(ben, `/${offered.id}/accept`);
        stillIn = await Pod.exists({ _id: failedPod, members: seat.bot._id });
        await ownershipTransferService.expireTransfers();
        calls = removed.mock.calls.map(([podId]) => String(podId));
      } finally {
        if (savedHost === undefined) delete process.env.PG_HOST;
        else process.env.PG_HOST = savedHost;
        removed.mockRestore();
        console.error.mockRestore();
      }
      expect(failed).toBe(true);
      expect(first.status).toBe(500);
      // The failed delete came before the Mongo pull, so the pod still lists the agent.
      expect(stillIn).toBeTruthy();
      expect(calls.filter((podId) => podId === failedPod)).toHaveLength(2);
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(await Pod.exists({ _id: failedPod, members: seat.bot._id })).toBeNull();
    });

    test('an Accept while another run holds the handover is told to wait', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await setTransfer(offered.id, 'status', 'accepting');
      await setTransfer(offered.id, 'accept_lease', 'another-run');
      await setTransfer(offered.id, 'updated_at', new Date());
      const res = await post(ben, `/${offered.id}/accept`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('accept_in_progress');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      // Accepted, so neither side can end it now; it's told the same.
      expect((await post(ben, `/${offered.id}/decline`)).body.error).toBe('accept_in_progress');
      expect((await post(ana, `/${offered.id}/cancel`)).body.error).toBe('accept_in_progress');
      expect(await transferStatus(offered.id)).toBe('accepting');
    });

    test('the last owner\'s computer can\'t mint a key while the handover runs, and one stored before the last step ends with it', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const grants = require('../../services/roomGrantService');
      const realEndGrants = grants.endOwnerGrantsToAgent;
      let mint;
      let inFlight;
      // Between the key revoke and the owner moving, the agent is still Ana's.
      jest.spyOn(grants, 'endOwnerGrantsToAgent').mockImplementationOnce(async (...args) => {
        mint = await request(app).post('/api/agent-binding/runtime-token')
          .set('Authorization', `Bearer ${seat.daemon}`).send({ agentName: 'claude', instanceId: 'default' });
        // A mint that checked the binding before it was released lands now.
        inFlight = await AgentCredential.create({
          tokenHash: hash(`cm_agent_${'f'.repeat(40)}`), kind: 'runtime',
          ownerUserId: ana._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
        });
        return realEndGrants(...args);
      });
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      // The binding was released before the revoke, so her daemon is refused.
      expect(mint.status).toBe(409);
      expect((await AgentCredential.findById(inFlight._id).lean()).status).toBe('revoked');
      expect(await AgentCredential.countDocuments({ agentUserId: seat.bot._id, kind: 'runtime', status: 'active' })).toBe(0);
    });

    test('a run that stalls after its last lease check ends only the keys it read before that check', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realHolds = transferRepo.holdsAccepting;
      const realFind = AgentCredential.find.bind(AgentCredential);
      let later;
      // The last step reads Ana's active runtime keys, then checks its lease.
      // That read is the only one of its shape in the accept, so it marks the
      // step without reading a stack trace: under coverage, the source-mapped
      // frame there is named after the call (holdsAccepting), not endLateKeys.
      let lastStepRead = false;
      jest.spyOn(AgentCredential, 'find').mockImplementation((filter, ...rest) => {
        if (filter && filter.kind === 'runtime' && filter.status === 'active'
          && String(filter.ownerUserId) === String(ana._id)
          && String(filter.agentUserId) === String(seat.bot._id)) lastStepRead = true;
        return realFind(filter, ...rest);
      });
      // The last step's check passes and the run stalls. Meanwhile another run
      // finishes, Ben hands the agent back, and Ana's computer makes a new key.
      jest.spyOn(transferRepo, 'holdsAccepting').mockImplementation(async (...args) => {
        const lastStep = lastStepRead;
        lastStepRead = false;
        const held = await realHolds(...args);
        if (held && lastStep && !later) {
          later = await AgentCredential.create({
            tokenHash: hash(`cm_agent_${'e'.repeat(40)}`), kind: 'runtime',
            ownerUserId: ana._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
          });
        }
        return held;
      });
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      expect(later).toBeTruthy();
      expect((await AgentCredential.findById(later._id).lean()).status).toBe('active');
      // The key she held before the handover still ended with it.
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
    });

    // The last owner asks for keys from the browser, which checks who installed
    // the agent in the pod, not the computer binding.
    const browserKey = (owner, pod) => request(app).post(`/api/registry/pods/${pod._id}/agents/claude/runtime-tokens`)
      .set(as(owner)).send({ instanceId: 'default' });
    const browserUserToken = (owner, pod) => request(app).post(`/api/registry/pods/${pod._id}/agents/claude/user-token`)
      .set(as(owner)).send({ instanceId: 'default' });
    const activeKeysOf = (seat, owner) => AgentCredential.countDocuments({
      agentUserId: seat.bot._id, kind: 'runtime', status: 'active', ownerUserId: owner._id,
    });
    const userTokenOf = async (seat) => (await User.findById(seat.bot._id).select('+apiTokenHash').lean()).apiTokenHash;

    test('keys the last owner makes from the browser while the pod rows change hands end with the handover', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
      const asked = {};
      let fired = false;
      // Other calls get the query back as is: some chain `.collation()` on it.
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementation((filter, update, ...rest) => {
        if (!update?.$set?.installedBy || fired) return realUpdateMany(filter, update, ...rest);
        fired = true;
        return (async () => {
          // The keys revoked, the owner moved, the rows not yet the recipient's.
          asked.key = await browserKey(ana, podA);
          asked.user = await browserUserToken(ana, podA);
          return realUpdateMany(filter, update, ...rest);
        })();
      });
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      expect(asked.key.status).toBe(200);
      expect(asked.key.body.token).toMatch(/^cm_agent_/);
      expect(asked.user.status).toBe(200);
      expect(asked.user.body.token).toBeTruthy();
      expect(await activeKeysOf(seat, ana)).toBe(0);
      expect(await userTokenOf(seat)).toBeUndefined();
      // Once the rows are Ben's, Ana is refused outright.
      expect((await browserKey(ana, podA)).status).toBe(403);
    });

    // The runtime issuer reads the caller's rule only once its key is stored,
    // so a handover inside ensureAgentInPod reaches that check.
    test.each([
      ['a browser key', (ana, podA) => browserKey(ana, podA)],
    ])('%s whose check ran before the handover and whose write lands after it is taken back', async (_kind, ask) => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // The issuers place the agent in the pod after the owner check and before
      // the write: the whole handover runs there.
      const realEnsure = AgentIdentityService.ensureAgentInPod.bind(AgentIdentityService);
      let accepted;
      jest.spyOn(AgentIdentityService, 'ensureAgentInPod').mockImplementationOnce(async (...args) => {
        accepted = await post(ben, `/${offered.id}/accept`);
        return realEnsure(...args);
      });
      const res = await ask(ana, podA);
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect(res.body.token).toBeUndefined();
      expect(await activeKeysOf(seat, ana)).toBe(0);
      expect(await userTokenOf(seat)).toBeUndefined();
    });

    // The user-token issuer also reads the caller's rule before it writes, so
    // these pause at the write itself.
    const pauseUserTokenWrite = (around) => {
      const realMint = User.mintApiTokenIfAbsent.bind(User);
      const seen = {};
      jest.spyOn(User, 'mintApiTokenIfAbsent').mockImplementationOnce(async (...args) => around(() => realMint(...args), seen));
      return seen;
    };

    test('a user token whose first look ran before the handover and whose write lands after it is taken back', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      let accepted;
      const seen = pauseUserTokenWrite(async (write, notes) => {
        accepted = await post(ben, `/${offered.id}/accept`);
        const minted = await write();
        notes.stored = await userTokenOf(seat);
        return minted;
      });
      const res = await browserUserToken(ana, podA);
      expect(accepted.status).toBe(200);
      // The write happened, after the handover; the issuer took it back.
      expect(seen.stored).toBeTruthy();
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect(res.body.token).toBeUndefined();
      expect(await userTokenOf(seat)).toBeUndefined();
    });

    test('a refused user token is the only one taken back: a token the new owner made meanwhile stays', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      let accepted;
      let bens;
      let bensToken;
      pauseUserTokenWrite(async (write) => {
        // Ana's token A is stored; then the handover runs and Ben makes B.
        const minted = await write();
        accepted = await post(ben, `/${offered.id}/accept`);
        bens = await browserUserToken(ben, podA);
        bensToken = await userTokenOf(seat);
        return minted;
      });
      const res = await browserUserToken(ana, podA);
      expect(accepted.status).toBe(200);
      expect(bens.status).toBe(200);
      expect(bens.body.token).toBeTruthy();
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect(await userTokenOf(seat)).toBe(bensToken);
      expect(bensToken).toBe(hash(bens.body.token));
    });

    describe('a scope change on a user token that already exists', () => {
      const issue = (seat, podA, scopes, answers) => {
        const tokens = require('../../routes/registry/tokens');
        let call = 0;
        return tokens.issueUserTokenForInstallation({
          agentName: 'claude', instanceId: 'default', displayName: 'Scout', podId: podA._id, scopes,
          stillAuthorized: async () => {
            const answer = answers[call];
            call += 1;
            return typeof answer === 'function' ? answer() : answer;
          },
        });
      };
      const stored = async (seat) => User.findById(seat.bot._id).select('+apiTokenHash apiTokenScopes').lean();
      const start = async (seat) => {
        const first = await User.mintApiTokenIfAbsent(seat.bot._id, { apiTokenScopes: ['agent:events:read'] });
        return hash(first.token);
      };

      test('is written while the caller holds the agent', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        const res = await issue(seat, podA, ['agent:messages:read'], [true, true, true]);
        expect(res).toMatchObject({ token: null, requiresRotation: true, existing: true });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:messages:read'] });
        // A settled edit holds nothing: the next one lands at once.
        await issue(seat, podA, ['agent:context:read'], [true, true, true]);
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:context:read'] });
      });

      test('is not written once the caller lost it, and the token stays', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        await expect(issue(seat, podA, ['agent:messages:read'], [true, false])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
      });

      test('is put back when the caller lost it during the write, and the token stays', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        await expect(issue(seat, podA, ['agent:messages:read'], [true, true, false])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
      });

      test('never lands on a token made after it read the stored one, and says so', async () => {
        const { seat, podA } = await scene();
        await start(seat);
        let newer;
        // Between the read and the write, the token is replaced with one
        // that has scopes of its own.
        await expect(issue(seat, podA, ['agent:messages:write'], [true, async () => {
          const agentUser = await User.findById(seat.bot._id);
          newer = hash(agentUser.generateApiToken());
          agentUser.apiTokenScopes = ['agent:context:read'];
          await agentUser.save();
          return true;
        }, true])).rejects.toMatchObject({ code: 'token_changed', status: 409 });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: newer, apiTokenScopes: ['agent:context:read'] });
      });

      test('a put-back leaves scopes another write set after it alone', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // The caller's write lands, then another write sets different scopes
        // on the same token before the caller's second look refuses it.
        await expect(issue(seat, podA, ['agent:messages:read'], [true, true, async () => {
          await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenScopes: ['agent:context:read'] } });
          return false;
        }])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:context:read'] });
      });

      test('never overwrites scopes another request set after it read them, and says so', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // Between this request's read and its write, another request sets
        // its own scopes on the same token, all the way through.
        await expect(issue(seat, podA, ['agent:messages:read'], [true, async () => {
          await issue(seat, podA, ['agent:context:read'], [true, true, true]);
          return true;
        }, true])).rejects.toMatchObject({ code: 'token_changed', status: 409 });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:context:read'] });
      });

      test('a second edit while one is under way is refused, the first one\'s put-back restores the scopes from before it, and the next edit lands', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // This request writes; another edit arrives before this one settles,
        // and is refused without writing; then this one is refused too.
        let second;
        await expect(issue(seat, podA, ['agent:messages:read'], [true, true, async () => {
          second = await issue(seat, podA, ['agent:context:read'], [true, true, true]).catch((error) => error);
          return false;
        }])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(second).toMatchObject({ code: 'token_changed', status: 409 });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
        await issue(seat, podA, ['agent:context:read'], [true, true, true]);
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:context:read'] });
      });

      test('two overlapping edits both refused leave the scopes from before both', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // The first writes every scope (`[]`); the second asks for narrower
        // ones while the first is under way; both callers then lose the agent.
        let second;
        await expect(issue(seat, podA, [], [true, true, async () => {
          second = await issue(seat, podA, ['agent:messages:read'], [true, true, false]).catch((error) => error);
          return false;
        }])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(second).toMatchObject({ code: 'token_changed', status: 409 });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
        const marker = await User.findById(seat.bot._id).select('+apiTokenScopesPending').lean();
        expect(marker.apiTokenScopesPending).toBeUndefined();
      });

      test('an edit that read while another\'s hold had run out is refused once that one settles, and can\'t widen what it set', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // Every scope, as a token minted without any.
        await User.updateOne({ _id: seat.bot._id }, { $unset: { apiTokenScopes: 1 } });
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let reachedRead;
        const read = new Promise((resolve) => { reachedRead = resolve; });
        let second;
        // The first edit narrows the token, and its hold runs out before it
        // settles. The second reads then (taking the first's put-back value,
        // every scope, as its own) and stops before its write. The first
        // settles; then the second writes, and its caller loses the agent.
        const first = issue(seat, podA, ['agent:messages:read'], [true, true, async () => {
          await User.updateOne({ _id: seat.bot._id }, { $set: { 'apiTokenScopesPending.until': new Date(Date.now() - 1000) } });
          second = issue(seat, podA, ['agent:context:read'], [true, async () => { reachedRead(); await gate; return true; }, false])
            .catch((error) => error);
          await read;
          return true;
        }]);
        await expect(first).resolves.toMatchObject({ scopes: ['agent:messages:read'] });
        release();
        expect(await second).toMatchObject({ code: 'token_changed', status: 409 });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:messages:read'] });
        const marker = await User.findById(seat.bot._id).select('+apiTokenScopesPending').lean();
        expect(marker.apiTokenScopesPending).toBeUndefined();
      });

      test('an edit whose request ended without settling never becomes what a later put-back restores', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // An earlier edit wrote every scope and its request stopped before it
        // settled; its hold has run out.
        await User.updateOne({ _id: seat.bot._id }, {
          $set: {
            apiTokenScopes: [],
            apiTokenScopesRev: 'stopped',
            apiTokenScopesPending: {
              rev: 'stopped', for: before, until: new Date(Date.now() - 1000), had: true, scopes: ['agent:events:read'],
            },
          },
        });
        await expect(issue(seat, podA, ['agent:messages:read'], [true, true, false])).rejects.toMatchObject({ code: 'mint_authority_lost' });
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
      });

      test('is put back when the caller\'s rule can\'t be read after the write, and the error goes on', async () => {
        const { seat, podA } = await scene();
        const before = await start(seat);
        // The token had narrow scopes; `[]` means every scope.
        await expect(issue(seat, podA, [], [true, true, async () => { throw new Error('lookup down'); }]))
          .rejects.toThrow('lookup down');
        expect(await stored(seat)).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:events:read'] });
      });

      test('a token minted here is taken back when the caller\'s rule can\'t be read once it is stored', async () => {
        const { seat, podA } = await scene();
        await expect(issue(seat, podA, ['agent:messages:read'], [true, async () => { throw new Error('lookup down'); }]))
          .rejects.toThrow('lookup down');
        expect((await stored(seat)).apiTokenHash).toBeUndefined();
      });

      test('a token stores who it was made for, and a later mint that doesn\'t say clears it', async () => {
        const { ana, seat, podA } = await scene();
        const tokens = require('../../routes/registry/tokens');
        await tokens.issueUserTokenForInstallation({
          agentName: 'claude', instanceId: 'default', displayName: 'Scout', podId: podA._id, scopes: [],
          issuedBy: ana._id,
        });
        const issuer = async () => (await User.findById(seat.bot._id).select('apiTokenIssuedBy').lean()).apiTokenIssuedBy;
        expect(String(await issuer())).toBe(String(ana._id));
        await tokens.issueUserTokenForInstallation({
          agentName: 'claude', instanceId: 'default', displayName: 'Scout', podId: podA._id, scopes: [], force: true,
        });
        expect(await issuer()).toBeUndefined();
      });
    });

    describe('a default identity stored both ways (instanceId \'default\' and none)', () => {
      const legacyRow = async (seat, pod, installer) => {
        const { insertedId } = await AgentInstallation.collection.insertOne({
          agentName: seat.name, instanceId: null, podId: pod._id, installedBy: installer._id,
          version: '1.0.0', status: 'active', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude' } },
          createdAt: new Date(), updatedAt: new Date(),
        });
        return insertedId;
      };

      test('an admin starts it for an owner who left every pod, one of them holding both rows, and not while they stay in one', async () => {
        const { ana, cy, seat, podA, podB } = await scene();
        await legacyRow(seat, podA, ana);
        const admin = await person('admin', { role: 'admin' });
        await Pod.updateOne({ _id: podA._id }, { $pull: { members: ana._id } });
        const stillInB = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
        expect(stillInB.status).toBe(403);
        expect(stillInB.body.error).toBe('not_owner');
        await Pod.updateOne({ _id: podB._id }, { $pull: { members: ana._id } });
        const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(cy._id) });
        expect(started.status).toBe(201);
        expect(started.body.transfer).toMatchObject({ starter: 'admin', to: { id: String(cy._id) } });
      });

      test('a recipient who isn\'t in the pod of the row with no instanceId can\'t be offered it', async () => {
        const { ana, ben, cy, seat } = await scene();
        const podC = await teamPod(ana, [ana, cy, seat.bot]);
        await legacyRow(seat, podC, ana);
        const res = await post(ana, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ error: 'recipient_not_in_every_pod', pods: 1 });
      });

      test('an eligible recipient gets that row too', async () => {
        const { ana, ben, cy, seat } = await scene();
        const podC = await teamPod(ana, [ana, ben, cy, seat.bot]);
        const legacy = await legacyRow(seat, podC, ana);
        const offered = await offerTo(ana, seat, ben);
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
        expect(String((await AgentInstallation.collection.findOne({ _id: legacy })).installedBy)).toBe(String(ben._id));
      });
    });

    test('a key the last owner\'s computer asked for before the handover, stored after it, is taken back', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // Her daemon's request passed the owner and binding checks; it looks up
      // its own credential next, and the whole handover runs there.
      const realFindOne = AgentCredential.findOne.bind(AgentCredential);
      let accepted;
      jest.spyOn(AgentCredential, 'findOne').mockImplementation((filter, ...rest) => {
        if (filter?.kind === 'daemon' && !filter.tokenHash && !accepted) {
          accepted = post(ben, `/${offered.id}/accept`);
          const query = realFindOne(filter, ...rest);
          const { lean } = query;
          query.lean = (...a) => accepted.then(() => lean.apply(query, a));
          return query;
        }
        return realFindOne(filter, ...rest);
      });
      const res = await request(app).post('/api/agent-binding/runtime-token')
        .set('Authorization', `Bearer ${seat.daemon}`).send({ agentName: 'claude', instanceId: 'default' });
      expect((await accepted).status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect(await activeKeysOf(seat, ana)).toBe(0);
    });

    test('a rotation the last owner\'s computer asked for before the handover doesn\'t revoke the key the new owner made since', async () => {
      const { ana, ben, seat } = await scene();
      const tokens = require('../../routes/registry/tokens');
      await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ana', null, { ownerUserId: ana._id });
      const offered = await offerTo(ana, seat, ben);
      // Her daemon passed the owner and binding checks and reads the keys
      // there are; the handover, and Ben's first key, land there.
      const realFind = AgentInstallation.find.bind(AgentInstallation);
      let fired = false;
      let accepted;
      let bens;
      jest.spyOn(AgentInstallation, 'find').mockImplementation((...args) => {
        const query = realFind(...args);
        const { select } = query;
        query.select = (fields, ...rest) => {
          const selected = select.call(query, fields, ...rest);
          if (fields !== 'runtimeTokens' || fired) return selected;
          fired = true;
          const { lean } = selected;
          selected.lean = async (...a) => {
            accepted = await post(ben, `/${offered.id}/accept`);
            bens = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ben', null, { ownerUserId: ben._id });
            return lean.apply(selected, a);
          };
          return selected;
        };
        return query;
      });
      const res = await request(app).post('/api/agent-binding/runtime-token')
        .set('Authorization', `Bearer ${seat.daemon}`).send({ agentName: 'claude', instanceId: 'default', rotate: true });
      expect(fired).toBe(true);
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect((await AgentCredential.findOne({ tokenHash: hash(bens.token) }).lean()).status).toBe('active');
      expect((await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash)).toContain(hash(bens.token));
    });

    test.each([
      ['runtime-tokens', 'claude'],
      ['provision', 'claude-code'],
    ])('a forced %s from the browser reads the keys before its last check, so a key the recipient makes once that check has passed stays', async (route, agentName) => {
      const ana = await person('ana');
      const ben = await person('ben');
      const seat = await agent(ana, agentName);
      const podA = await teamPod(ana, [ana, ben, seat.bot]);
      await install(seat, podA, ana);
      const tokens = require('../../routes/registry/tokens');
      const rowInA = () => AgentInstallation.findOne({ agentName, podId: podA._id });
      await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ana', await rowInA(), { ownerUserId: ana._id });
      const offered = await offerTo(ana, seat, ben);
      // The rotation reads the keys there are, then asks again whether Ana
      // may hold one. That last check reads the rows as hers; the handover,
      // and Ben's first key, land right after it.
      const realCredentialFind = AgentCredential.find.bind(AgentCredential);
      let snapshotRead = false;
      jest.spyOn(AgentCredential, 'find').mockImplementation((filter, ...rest) => {
        if (filter?.kind === 'runtime' && filter?.status === 'active' && filter?.agentUserId) snapshotRead = true;
        return realCredentialFind(filter, ...rest);
      });
      const realFind = AgentInstallation.find.bind(AgentInstallation);
      let fired = false;
      let accepted;
      let bens;
      jest.spyOn(AgentInstallation, 'find').mockImplementation((...args) => {
        const query = realFind(...args);
        const { select } = query;
        query.select = (fields, ...rest) => {
          const selected = select.call(query, fields, ...rest);
          if (fields !== 'installedBy podId' || !snapshotRead || fired) return selected;
          fired = true;
          const { lean } = selected;
          selected.lean = async (...a) => {
            const rows = await lean.apply(selected, a);
            accepted = await post(ben, `/${offered.id}/accept`);
            bens = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ben', await rowInA(), { ownerUserId: ben._id });
            return rows;
          };
          return selected;
        };
        return query;
      });
      const res = await request(app).post(`/api/registry/pods/${podA._id}/agents/${agentName}/${route}`)
        .set(as(ana)).send({ instanceId: 'default', force: true });
      jest.restoreAllMocks();
      expect(fired).toBe(true);
      expect(accepted.status).toBe(200);
      // Ana's keys were ended, and nothing was minted for her: Ben's key is
      // the agent's now, and her answer carries none of its details.
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('rotation_superseded');
      expect(JSON.stringify(res.body)).not.toMatch(/Ben|cm_agent_|createdAt/);
      expect((await AgentCredential.findOne({ tokenHash: hash(bens.token) }).lean()).status).toBe('active');
      expect(await activeKeysOf(seat, ana)).toBe(0);
      expect((await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash)).toEqual([hash(bens.token)]);
      expect(((await rowInA()).runtimeTokens || []).map((row) => row.tokenHash)).toContain(hash(bens.token));
    });

    test('a daemon rotation that stalls after its last check ends only the keys it read, and the recipient\'s first key stays', async () => {
      const { ana, ben, seat, podA } = await scene();
      const tokens = require('../../routes/registry/tokens');
      // Each key also has an installation copy, the store an install route writes.
      const rowInA = () => AgentInstallation.findOne({ agentName: 'claude', podId: podA._id });
      const anas = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ana', await rowInA(), { ownerUserId: ana._id });
      const copies = async () => (await AgentInstallation.find({ agentName: 'claude' }).lean())
        .flatMap((row) => (row.runtimeTokens || []).map((record) => record.tokenHash));
      expect(await copies()).toContain(hash(anas.token));
      const offered = await offerTo(ana, seat, ben);
      // Her daemon's rotation passes its last check (still hers, still bound
      // here), then stalls. The handover, and Ben's first key, land before
      // its revoke.
      const realExists = User.exists.bind(User);
      let fired = false;
      let accepted;
      let bens;
      jest.spyOn(User, 'exists').mockImplementation(async (filter, ...rest) => {
        const found = await realExists(filter, ...rest);
        if (fired || !filter?.['botMetadata.machineId']) return found;
        fired = true;
        accepted = await post(ben, `/${offered.id}/accept`);
        bens = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ben', await rowInA(), { ownerUserId: ben._id });
        return found;
      });
      const res = await request(app).post('/api/agent-binding/runtime-token')
        .set('Authorization', `Bearer ${seat.daemon}`).send({ agentName: 'claude', instanceId: 'default', rotate: true });
      expect(fired).toBe(true);
      expect(accepted.status).toBe(200);
      expect(bens.token).toMatch(/^cm_agent_/);
      // Nothing was minted for her daemon, and Ben's key is live everywhere.
      expect(res.status).toBe(409);
      expect(res.body.token).toBeUndefined();
      expect(res.body.code).toBe('rotation_superseded');
      expect((await AgentCredential.findOne({ tokenHash: hash(bens.token) }).lean()).status).toBe('active');
      const stored = (await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash);
      expect(stored).toEqual([hash(bens.token)]);
      expect(await copies()).toEqual([hash(bens.token)]);
      expect((await AgentCredential.findOne({ tokenHash: hash(anas.token) }).lean()).status).toBe('revoked');
    });

    test('a rotation\'s new key is added to the stored list, so a key stored after its revoke stays', async () => {
      const { ana, seat } = await scene();
      const tokens = require('../../routes/registry/tokens');
      const anas = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Ana', null, { ownerUserId: ana._id });
      const owner = { agentUser: await User.findById(seat.bot._id), agentName: 'claude', instanceId: 'default' };
      const read = await tokens.readRuntimeTokens(owner);
      const { agentUser } = await tokens.revokeRuntimeTokensRead(owner, read);
      // A key is stored after the revoke, before this rotation's issue saves
      // the document it holds.
      const otherHash = hash(`cm_agent_${'f'.repeat(40)}`);
      await User.updateOne({ _id: seat.bot._id }, {
        $push: { agentRuntimeTokens: { tokenHash: otherHash, label: 'other', createdAt: new Date() } },
      });
      const minted = await tokens.issueRuntimeTokenForAgent(agentUser, 'Rotated', null, { ownerUserId: ana._id });
      expect(minted.token).toMatch(/^cm_agent_/);
      const stored = (await User.findById(seat.bot._id).lean()).agentRuntimeTokens.map((row) => row.tokenHash);
      expect(stored).toEqual(expect.arrayContaining([otherHash, hash(minted.token)]));
      expect(stored).not.toContain(hash(anas.token));
      expect((await AgentCredential.findOne({ tokenHash: hash(anas.token) }).lean()).status).toBe('revoked');
    });

    test('a key stored between the read\'s two looks is ended everywhere, its copies with its ledger row', async () => {
      const { ana, seat } = await scene();
      const tokens = require('../../routes/registry/tokens');
      await tokens.revokeEveryIdentityToken('claude', 'default');
      const owner = { agentUser: await User.findById(seat.bot._id), agentName: 'claude', instanceId: 'default' };
      // The identity holds no key at the read's first look (the copies); one is
      // issued before its second (the ledger).
      let late = null;
      const realFind = AgentCredential.find;
      const finds = jest.spyOn(AgentCredential, 'find').mockImplementationOnce((...args) => ({
        select: (fields) => ({
          lean: async () => {
            late = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Late', null, { ownerUserId: ana._id });
            return realFind.apply(AgentCredential, args).select(fields).lean();
          },
        }),
      }));
      let read;
      try {
        read = await tokens.readRuntimeTokens(owner);
      } finally {
        finds.mockRestore();
      }
      expect(late.token).toMatch(/^cm_agent_/);
      await tokens.revokeRuntimeTokensRead(owner, read);
      // Its ledger row and its copy on the User row both end, so a rotation's
      // issue that follows can't find the copy and answer "existing" with no key.
      expect((await AgentCredential.findOne({ tokenHash: hash(late.token) }).lean()).status).toBe('revoked');
      const stored = (await User.findById(seat.bot._id).lean()).agentRuntimeTokens || [];
      expect(stored.map((row) => row.tokenHash)).not.toContain(hash(late.token));
      const minted = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'Rotated', null, { ownerUserId: ana._id });
      expect(minted.token).toMatch(/^cm_agent_/);
    });

    test('the issuer takes a key back when the caller\'s rule no longer holds once it is stored', async () => {
      const { ana, seat } = await scene();
      const tokens = require('../../routes/registry/tokens');
      await tokens.revokeEveryIdentityToken('claude', 'default');
      const agentUser = await User.findById(seat.bot._id);
      await expect(tokens.issueRuntimeTokenForAgent(agentUser, 'k', null, {
        ownerUserId: ana._id, stillAuthorized: async () => false,
      })).rejects.toMatchObject({ code: 'mint_authority_lost', status: 409 });
      expect(await activeKeysOf(seat, ana)).toBe(0);
      expect((await User.findById(seat.bot._id).lean()).agentRuntimeTokens || []).toHaveLength(0);
      const kept = await tokens.issueRuntimeTokenForAgent(await User.findById(seat.bot._id), 'k', null, {
        ownerUserId: ana._id, stillAuthorized: async () => true,
      });
      expect(kept.token).toMatch(/^cm_agent_/);
      expect(await activeKeysOf(seat, ana)).toBe(1);
    });

    // A run that stalls past its lease while it ends the last owner's access.
    const stallInGrants = (during) => {
      const grants = require('../../services/roomGrantService');
      const realEndGrants = grants.endOwnerGrantsToAgent;
      jest.spyOn(grants, 'endOwnerGrantsToAgent').mockImplementationOnce(async (...args) => {
        const ended = await realEndGrants(...args);
        await during();
        return ended;
      });
    };
    const leaseRunsOut = (id) => mockDbPg.pool.query('UPDATE ownership_transfers SET updated_at = $2 WHERE id = $1', [id, new Date(0)]);

    test('a run that outlived its lease touches nothing once another run has finished the handover', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      let second;
      let bens;
      stallInGrants(async () => {
        await leaseRunsOut(offered.id);
        // Ben's next Accept takes the record over and finishes it, and Ben
        // connects the agent from his computer.
        second = await post(ben, `/${offered.id}/accept`);
        await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.machineId': 'ben-mac' } });
        bens = await AgentCredential.create({
          tokenHash: hash(`cm_agent_${'e'.repeat(40)}`), kind: 'runtime',
          ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
        });
      });
      const first = await post(ben, `/${offered.id}/accept`);
      expect(second.status).toBe(200);
      // Another run finished it, so this one answers with the record as it is.
      expect(first.status).toBe(200);
      expect(first.body.transfer.status).toBe('accepted');
      expect(await transferStatus(offered.id)).toBe('accepted');
      const bot = await User.findById(seat.bot._id).lean();
      expect(String(bot.botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(bot.botMetadata.machineId).toBe('ben-mac');
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
    });

    test('a refusal from a run that outlived its lease doesn\'t cancel the record another run holds', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      stallInGrants(async () => {
        await leaseRunsOut(offered.id);
        // Another run takes the record over. This run's next step is refused,
        // and that refusal mustn't cancel a record it no longer holds.
        expect(await transferRepo.leaseAccepting(offered.id, new Date(Date.now() - 120_000))).not.toBeNull();
      });
      const first = await post(ben, `/${offered.id}/accept`);
      expect(first.status).toBe(409);
      expect(await transferStatus(offered.id)).toBe('accepting');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
      // Nor does it take the offer out of Ben's Activity: the run holding the
      // record may still finish it.
      expect(await AttentionItem.countDocuments({
        recipientUserId: ben._id, 'source.type': 'ownership_transfer', status: 'open',
      })).toBe(1);
    });

    test('a run that finds the agent already the recipient\'s skips the steps that end the last owner\'s access', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // A run that took every step first moved it, and Ben bound his computer,
      // before this one (still holding the record) reached the next step.
      stallInGrants(async () => {
        await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': ben._id, 'botMetadata.machineId': 'ben-mac' } });
      });
      const res = await post(ben, `/${offered.id}/accept`);
      expect(res.status).toBe(200);
      expect(res.body.grantsEnded).toBeDefined();
      expect(res.body.configCleared).toBeUndefined();
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect((await User.findById(seat.bot._id).lean()).botMetadata.machineId).toBe('ben-mac');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
    });

    test('a run lets go of the record only while it holds it', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const staleBefore = () => new Date(Date.now() - 120_000);
      await expect(transferRepo.transition(offered.id, ['pending'], 'accepting')).rejects.toThrow(/lease/);
      const first = await transferRepo.claimAccepting(offered.id);
      await leaseRunsOut(offered.id);
      const second = await transferRepo.leaseAccepting(offered.id, staleBefore());
      expect(second.acceptLease).not.toBe(first.acceptLease);
      // The first run fails late: its release and its cancel leave the second run's hold alone.
      expect(await transferRepo.releaseAccepting(offered.id, first.acceptLease)).toBe(false);
      expect(await transferRepo.finishAccepting(offered.id, first.acceptLease, 'cancelled')).toBeNull();
      expect(await transferRepo.leaseAccepting(offered.id, staleBefore())).toBeNull();
      expect(await transferRepo.holdsAccepting(offered.id, second.acceptLease)).toBe(true);
      expect(await transferRepo.holdsAccepting(offered.id, first.acceptLease)).toBe(false);
      // The holder fails: the next run takes it at once.
      expect(await transferRepo.releaseAccepting(offered.id, second.acceptLease)).toBe(true);
      const third = await transferRepo.leaseAccepting(offered.id, staleBefore());
      expect(third).not.toBeNull();
      expect(await transferRepo.finishAccepting(offered.id, third.acceptLease, 'accepted')).toMatchObject({ status: 'accepted' });
    });

    test('a run that stalls after its last check moves nothing once a later run has refused and ended the handover', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdate = User.updateOne;
      let stalled = false;
      let second;
      // The first run has passed every check and is about to move the owner.
      // Its lease runs out, Ben leaves a pod, and Ben's next Accept takes the
      // record over, is refused, and ends it. Then the first run's move goes on.
      const spy = jest.spyOn(User, 'updateOne').mockImplementation(async function stallBeforeMove(...args) {
        if (!stalled && args[1]?.$set?.['botMetadata.ownerUserId']) {
          stalled = true;
          await leaseRunsOut(offered.id);
          await Pod.updateOne({ _id: podA._id }, { $pull: { members: ben._id } });
          second = await post(ben, `/${offered.id}/accept`);
        }
        return realUpdate.apply(User, args);
      });
      let first;
      try {
        first = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
      }
      expect(stalled).toBe(true);
      expect(second.status).toBe(409);
      expect(second.body.error).toBe('recipient_not_in_every_pod');
      // The first run answers with the ended handover, and moved nothing.
      expect(first.status).toBe(409);
      expect(first.body.error).toBe('transfer_closed');
      expect(await transferStatus(offered.id)).toBe('cancelled');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect(await AgentInstallation.countDocuments({
        agentName: seat.name, podId: { $in: [podA._id, podB._id] }, installedBy: ana._id,
      })).toBe(2);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(0);
    });

    test('a run that takes the record over reads the agent after its stamp, so a move that landed first is finished, not cancelled', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdate = User.updateOne;
      let firstAtMove = false;
      let secondAtStamp = false;
      let reachedStamp;
      const atStamp = new Promise((resolve) => { reachedStamp = resolve; });
      let resumeSecond;
      const gate = new Promise((resolve) => { resumeSecond = resolve; });
      let second;
      // The first run has passed every check and is about to move the owner.
      // Its lease runs out, Ben leaves pod A, and Ben's next Accept takes the
      // record over and stops just before its stamp. The first run's move
      // lands, its fence still standing; then the second run goes on.
      const spy = jest.spyOn(User, 'updateOne').mockImplementation(async function interleave(...args) {
        const set = args[1]?.$set || {};
        if (!firstAtMove && set['botMetadata.ownerUserId']) {
          firstAtMove = true;
          await leaseRunsOut(offered.id);
          await Pod.updateOne({ _id: podA._id }, { $pull: { members: ben._id } });
          const pending = post(ben, `/${offered.id}/accept`).then((response) => response);
          await atStamp;
          const moved = await realUpdate.apply(User, args);
          resumeSecond();
          second = await pending;
          return moved;
        }
        if (firstAtMove && !secondAtStamp && set.ownershipFence !== undefined && !set.retiringUntil) {
          secondAtStamp = true;
          reachedStamp();
          await gate;
        }
        return realUpdate.apply(User, args);
      });
      let first;
      try {
        first = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
      }
      expect(secondAtStamp).toBe(true);
      // The second run found the agent already Ben's and finished the handover.
      expect(second.status).toBe(200);
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(first.status).toBe(200);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(await AgentInstallation.countDocuments({
        agentName: seat.name, podId: { $in: [podA._id, podB._id] }, installedBy: ben._id,
      })).toBe(2);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
    });

    test.each([
      // Its last check passed, and it is about to end the keys it read.
      ['after its last check, before it ends the keys', (during) => {
        const real = AgentCredential.updateMany;
        let done = false;
        return jest.spyOn(AgentCredential, 'updateMany').mockImplementation(async function stall(...args) {
          if (!done) {
            done = true;
            await during();
          }
          return real.apply(AgentCredential, args);
        });
      }],
      // Its check before the step passed, and it is about to read the keys.
      ['before it reads the keys', (during) => {
        const tokens = require('../../routes/registry/tokens');
        const real = tokens.readIdentityTokens;
        let done = false;
        return jest.spyOn(tokens, 'readIdentityTokens').mockImplementation(async (...args) => {
          if (!done) {
            done = true;
            await during();
          }
          return real(...args);
        });
      }],
    ])('a run that stalls %s never ends a key the recipient made since', async (_when, stallAt) => {
      const { ana, ben, seat } = await scene();
      await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenHash: hash('ana-user-token'), apiTokenIssuedBy: ana._id } });
      const offered = await offerTo(ana, seat, ben);
      const sockets = require('../../services/agentWebSocketService');
      const disconnects = jest.spyOn(sockets, 'disconnectIdentity');
      let second;
      let bens;
      let disconnectsBeforeResume;
      let disconnectsAtEnd;
      // While the first run is stalled its lease runs out; Ben's next Accept
      // takes the record over and finishes; Ben makes a runtime key and a user token.
      const spy = stallAt(async () => {
        await leaseRunsOut(offered.id);
        second = await post(ben, `/${offered.id}/accept`);
        bens = await AgentCredential.create({
          tokenHash: hash(`cm_agent_${'b'.repeat(40)}`), kind: 'runtime',
          ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
        });
        await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenHash: hash('ben-user-token'), apiTokenIssuedBy: ben._id } });
        disconnectsBeforeResume = disconnects.mock.calls.length;
      });
      let first;
      try {
        first = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
        disconnectsAtEnd = disconnects.mock.calls.length;
        disconnects.mockRestore();
      }
      expect(second.status).toBe(200);
      expect(first.status).toBe(200);
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      // Ana's keys ended; Ben's, made after, are untouched.
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect((await User.findById(seat.bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBe(hash('ben-user-token'));
      // And the stalled run left Ben's connection alone.
      expect(disconnectsAtEnd).toBe(disconnectsBeforeResume);
    });

    test('a run that stalls before rewriting the rows hands nothing back after the agent went to Ben and back to Ana', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany;
      let stalled = false;
      let second;
      let back;
      // The first run has moved the agent and is about to rewrite who installed
      // its rows. Its lease runs out; Ben's next Accept finishes the handover,
      // then Ben hands the agent back to Ana, who accepts. Then the first run's
      // rewrite goes on, finding the rows naming Ana again.
      const spy = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(async function stallBeforeRewrite(...args) {
        if (!stalled && args[1]?.$set?.installedBy) {
          stalled = true;
          await leaseRunsOut(offered.id);
          second = await post(ben, `/${offered.id}/accept`);
          const returned = await offerTo(ben, seat, ana);
          back = await post(ana, `/${returned.id}/accept`);
        }
        return realUpdateMany.apply(AgentInstallation, args);
      });
      let first;
      try {
        first = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
      }
      expect(stalled).toBe(true);
      expect(second.status).toBe(200);
      expect(back.status).toBe(200);
      expect(first.status).toBe(200);
      // The agent is Ana's again, and so are its pod rows.
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect(await AgentInstallation.countDocuments({
        agentName: seat.name, podId: { $in: [podA._id, podB._id] }, installedBy: ana._id,
      })).toBe(2);
    });

    test('a person\'s message the moment their room closes doesn\'t open it again with the agent in it', async () => {
      const { ana, ben, seat, dm } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const { reopenIfClosed } = require('../../services/agentRoomCloseService');
      const realUpdateMany = Pod.updateMany;
      let wrote = false;
      // Ana writes in her room with the agent right as the handover closes it.
      const spy = jest.spyOn(Pod, 'updateMany').mockImplementation(async function writeAfterClose(...args) {
        const result = await realUpdateMany.apply(Pod, args);
        if (!wrote && args[1]?.$set?.closedAt) {
          wrote = true;
          await reopenIfClosed(dm._id);
        }
        return result;
      });
      let res;
      try {
        res = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
      }
      expect(wrote).toBe(true);
      expect(res.status).toBe(200);
      const room = await Pod.findById(dm._id).lean();
      expect(room.closedAt).toBeInstanceOf(Date);
      expect(room.members.map(String)).not.toContain(String(seat.bot._id));
      expect(room.members.map(String)).toContain(String(ana._id));
    });

    test('a room closed before the handover, opened again by a message as the handover reaches it, ends closed without the agent', async () => {
      const { ana, ben, seat, dm } = await scene();
      await Pod.updateOne({ _id: dm._id }, { $set: { closedAt: new Date(Date.now() - 60_000) } });
      const offered = await offerTo(ana, seat, ben);
      const { reopenIfClosed } = require('../../services/agentRoomCloseService');
      const realUpdateMany = Pod.updateMany;
      let wrote = false;
      // Ana writes in her closed room right as the handover's room write lands.
      const spy = jest.spyOn(Pod, 'updateMany').mockImplementation(async function writeAfterClose(...args) {
        const result = await realUpdateMany.apply(Pod, args);
        if (!wrote && args[1]?.$set?.closedAt) {
          wrote = true;
          await reopenIfClosed(dm._id);
        }
        return result;
      });
      let res;
      try {
        res = await post(ben, `/${offered.id}/accept`);
      } finally {
        spy.mockRestore();
      }
      expect(wrote).toBe(true);
      expect(res.status).toBe(200);
      const room = await Pod.findById(dm._id).lean();
      expect(room.closedAt).toBeInstanceOf(Date);
      expect(room.members.map(String)).not.toContain(String(seat.bot._id));
      expect(room.members.map(String)).toContain(String(ana._id));
    });

    test('the sweep takes the accepts tried longest ago first, so ones that keep failing never crowd out the rest', async () => {
      const ago = (minutes) => new Date(Date.now() - minutes * 60_000);
      const make = (n) => transferRepo.create({
        kind: 'pod', targetKey: `pod:${'c'.repeat(23)}${n}`, podId: `${'c'.repeat(23)}${n}`, fromUserId: 'from', toUserId: 'to',
        starter: 'system', noticePodId: `${'c'.repeat(23)}${n}`,
      });
      const abandoned = await make(1);
      const failing = await make(2);
      // One run stopped partway and never let go; the other failed and let go.
      await transferRepo.claimAccepting(abandoned.id, ago(30));
      const run = await transferRepo.claimAccepting(failing.id, ago(20));
      expect(await transferRepo.releaseAccepting(failing.id, run.acceptLease, ago(19))).toBe(true);
      const staleBefore = ago(2);
      const line = async () => (await transferRepo.listStalledAccepting(staleBefore)).map((record) => record.id);
      expect(await line()).toEqual([abandoned.id, failing.id]);
      // The sweep takes the first, and it fails too: now it waits behind the other.
      const again = await transferRepo.leaseAccepting(abandoned.id, staleBefore, ago(1));
      expect(again.acceptGeneration).toBeGreaterThan(run.acceptGeneration);
      expect(await transferRepo.releaseAccepting(abandoned.id, again.acceptLease, ago(1))).toBe(true);
      expect(await line()).toEqual([failing.id, abandoned.id]);
    });

    test('a run that outlived its lease after the owner moved stops, and a user token the recipient made since stays', async () => {
      const { ana, ben, cy, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
      let stalled = false;
      let second;
      let bens;
      let bensToken;
      // This run stalls while it hands the pod rows over. Meanwhile Ben's next
      // Accept takes the record over and finishes it, and Ben makes a user token.
      // Other calls get the query back as is: some chain `.collation()` on it.
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementation((filter, update, ...rest) => {
        if (stalled || !update?.$set?.installedBy) return realUpdateMany(filter, update, ...rest);
        stalled = true;
        return (async () => {
          await leaseRunsOut(offered.id);
          second = await post(ben, `/${offered.id}/accept`);
          bens = await browserUserToken(ben, podA);
          bensToken = await userTokenOf(seat);
          // And pod A's row has changed hands again since this run read it.
          await AgentInstallation.updateOne({ podId: podA._id, agentName: 'claude' }, { $set: { installedBy: cy._id } });
          return realUpdateMany(filter, update, ...rest);
        })();
      });
      const first = await post(ben, `/${offered.id}/accept`);
      expect(second.status).toBe(200);
      expect(bens.status).toBe(200);
      expect(bensToken).toBeTruthy();
      expect(first.status).toBe(200);
      expect(first.body.transfer.status).toBe('accepted');
      expect(await userTokenOf(seat)).toBe(bensToken);
      expect(String((await AgentInstallation.findOne({ podId: podA._id, agentName: 'claude' }).lean()).installedBy)).toBe(String(cy._id));
      expect(await transferStatus(offered.id)).toBe('accepted');
      const actions = (await AuditLog.find({ target: offered.id }).lean()).map((row) => row.action).sort();
      expect(actions).toEqual(['ownership.transfer.accept', 'ownership.transfer.start']);
    });

    test('a user token the recipient makes while the run that moved the rows is still finishing stays', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
      let stalled = false;
      let bens;
      let bensToken;
      // The rows now name Ben, and this run still holds the record: Ben makes
      // a user token before the run reads the stored one to end it.
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementation((filter, update, ...rest) => {
        if (stalled || !update?.$set?.installedBy) return realUpdateMany(filter, update, ...rest);
        stalled = true;
        return (async () => {
          const done = await realUpdateMany(filter, update, ...rest);
          bens = await browserUserToken(ben, podA);
          bensToken = await userTokenOf(seat);
          return done;
        })();
      });
      const res = await post(ben, `/${offered.id}/accept`);
      expect(stalled).toBe(true);
      expect(bens.status).toBe(200);
      expect(bensToken).toBeTruthy();
      expect(res.status).toBe(200);
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(await userTokenOf(seat)).toBe(bensToken);
    });

    test('a refusal from a run that outlived its lease, after another run finished, answers with the finished handover', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const grants = require('../../services/roomGrantService');
      const { OwnershipTransferError } = require('../../services/ownershipTransferService');
      const realEndGrants = grants.endOwnerGrantsToAgent;
      let second;
      let resolvedBySecond;
      const resolves = jest.spyOn(attentionItemService, 'resolveActioned');
      jest.spyOn(grants, 'endOwnerGrantsToAgent').mockImplementationOnce(async (...args) => {
        await realEndGrants(...args);
        await leaseRunsOut(offered.id);
        second = await post(ben, `/${offered.id}/accept`);
        resolvedBySecond = resolves.mock.calls.length;
        // This run's next step is then refused for a reason of its own.
        throw new OwnershipTransferError(409, 'owner_changed', 'The agent\'s owner changed since this was offered');
      });
      const first = await post(ben, `/${offered.id}/accept`);
      const resolvedInAll = resolves.mock.calls.length;
      resolves.mockRestore();
      expect(second.status).toBe(200);
      expect(first.status).toBe(200);
      expect(first.body.transfer.status).toBe('accepted');
      expect(await transferStatus(offered.id)).toBe('accepted');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
      // The finished run took the offer out of Activity; the stale run's
      // answer resolves nothing more.
      expect(resolvedBySecond).toBeGreaterThan(0);
      expect(resolvedInAll).toBe(resolvedBySecond);
    });

    // A run that stalls inside the late-key sweep, after its lease check: it
    // has read the last owner's keys and the user token, and the check that
    // follows has passed. The stall is the next lease check after that read.
    const stallInLateKeys = (during) => {
      const realFind = AgentCredential.find.bind(AgentCredential);
      const realHolds = transferRepo.holdsAccepting;
      let readLate = false;
      let stalled = false;
      jest.spyOn(AgentCredential, 'find').mockImplementation((filter, ...rest) => {
        if (filter?.kind === 'runtime' && filter.ownerUserId) readLate = true;
        return realFind(filter, ...rest);
      });
      jest.spyOn(transferRepo, 'holdsAccepting').mockImplementation(async (...args) => {
        const holds = await realHolds(...args);
        if (!readLate || stalled || !holds) return holds;
        stalled = true;
        await during();
        return holds;
      });
    };
    const lastOwnersLateToken = (seat) => stallInGrants(async () => {
      // Ana's browser stored a user token after the keys were revoked.
      await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenHash: hash(`cm_${'a'.repeat(64)}`), apiTokenLast4: 'aaaa' } });
    });

    test('a late-key sweep that stalls past its lease ends only the last owner\'s token, not one the recipient made since', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      lastOwnersLateToken(seat);
      let second;
      let bens;
      let bensToken;
      stallInLateKeys(async () => {
        await leaseRunsOut(offered.id);
        second = await post(ben, `/${offered.id}/accept`);
        bens = await browserUserToken(ben, podA);
        bensToken = await userTokenOf(seat);
      });
      const first = await post(ben, `/${offered.id}/accept`);
      expect(second.status).toBe(200);
      expect(bens.status).toBe(200);
      expect(bensToken).toBe(hash(bens.body.token));
      expect(await userTokenOf(seat)).toBe(bensToken);
      // Finished by the other run: this one answers with it, and writes no second audit.
      expect(first.status).toBe(200);
      expect(first.body.transfer.status).toBe('accepted');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(1);
    });

    test('a run that took every step but lost its lease to a run still working says so, and leaves the record', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      stallInLateKeys(async () => {
        await leaseRunsOut(offered.id);
        expect(await transferRepo.leaseAccepting(offered.id, new Date(Date.now() - 120_000))).not.toBeNull();
      });
      const first = await post(ben, `/${offered.id}/accept`);
      expect(first.status).toBe(409);
      expect(first.body.error).toBe('accept_in_progress');
      expect(await transferStatus(offered.id)).toBe('accepting');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept' })).toBe(0);
      // The offer stays in Ben's Activity, with its Accept, while the record
      // is still being finished.
      expect(await AttentionItem.countDocuments({
        recipientUserId: ben._id, 'source.type': 'ownership_transfer', status: 'open',
      })).toBe(1);
    });

    test('a run that outlived its lease and then fails writes no audit row, and leaves the record to the run holding it', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      let other;
      const grants = require('../../services/roomGrantService');
      jest.spyOn(grants, 'endOwnerGrantsToAgent').mockImplementationOnce(async () => {
        await leaseRunsOut(offered.id);
        other = await transferRepo.leaseAccepting(offered.id, new Date(Date.now() - 120_000));
        throw new Error('db down');
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let res;
      try {
        res = await post(ben, `/${offered.id}/accept`);
      } finally {
        console.error.mockRestore();
      }
      // It answers with the record as it stands: another run holds it.
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('accept_in_progress');
      expect(other).not.toBeNull();
      expect(await transferRepo.holdsAccepting(offered.id, other.acceptLease)).toBe(true);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.accept_incomplete' })).toBe(0);
    });

    test('a recipient who added it to a pod after the offer can\'t accept, and nothing of theirs is revoked', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const podC = await teamPod(ben, [ben, ana, seat.bot]);
      await install(seat, podC, ben);
      const bens = await AgentCredential.create({
        tokenHash: hash(`cm_agent_${'f'.repeat(40)}`), kind: 'runtime',
        ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
      });
      const res = await post(ben, `/${offered.id}/accept`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('another_installer');
      expect(await transferStatus(offered.id)).toBe('cancelled');
      const bot = await User.findById(seat.bot._id).lean();
      expect(String(bot.botMetadata.ownerUserId)).toBe(String(ana._id));
      expect(bot.botMetadata.machineId).toBe(seat.bot.botMetadata.machineId);
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
    });

    test('a failure while closing the last owner\'s room leaves it for the next run, which still finds it', async () => {
      const { ana, ben, seat, dm } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realPodUpdateMany = Pod.updateMany.bind(Pod);
      let failed = false;
      const failing = jest.spyOn(Pod, 'updateMany').mockImplementation((filter, update, ...rest) => {
        if (!failed && update?.$set?.closedAt) {
          failed = true;
          return Promise.reject(new Error('db down'));
        }
        return realPodUpdateMany(filter, update, ...rest);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(500);
      } finally {
        failing.mockRestore();
        console.error.mockRestore();
      }
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
      const room = await Pod.findById(dm._id).lean();
      expect(room.closedAt).toBeTruthy();
      expect(room.members.map(String)).not.toContain(String(seat.bot._id));
    });

    test('an owner who left one of its pods gets no candidates and can\'t offer it', async () => {
      const { ana, ben, seat, podA, podB } = await scene();
      await Pod.updateOne({ _id: podB._id }, { $pull: { members: ana._id } });
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(options.status).toBe(200);
      expect(options.body.blocked).toBe('owner_not_in_every_pod');
      expect(options.body.candidates).toEqual([]);
      const res = await post(ana, '', { kind: 'agent', agentName: seat.name, toUserId: String(ben._id) });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('owner_not_in_every_pod');
      expect(await transferRecords()).toHaveLength(0);
      // Someone else installed it too: that stays the reason shown, since the
      // owner can act on it first.
      await AgentInstallation.updateOne({ podId: podA._id, agentName: 'claude' }, { $set: { installedBy: ben._id } });
      const both = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'agent', agentName: 'claude' }).set(as(ana));
      expect(both.body.blocked).toBe('another_installer');
      expect(both.body.candidates).toEqual([]);
    });

    test.each([
      ['key', (who, pod) => browserKey(who, pod), async (seat, ben) => activeKeysOf(seat, ben)],
      ['user token', (who, pod) => browserUserToken(who, pod), async (seat) => userTokenOf(seat)],
    ])('a forced %s request the last owner started before the handover leaves the new owner\'s alone', async (_kind, ask, held) => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realEnsure = AgentIdentityService.ensureAgentInPod.bind(AgentIdentityService);
      let bensAsk;
      let before;
      jest.spyOn(AgentIdentityService, 'ensureAgentInPod').mockImplementationOnce(async (...args) => {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
        bensAsk = await ask(ben, podA);
        before = await held(seat, ben);
        return realEnsure(...args);
      });
      const kind = _kind === 'key' ? 'runtime-tokens' : 'user-token';
      const res = await request(app).post(`/api/registry/pods/${podA._id}/agents/claude/${kind}`)
        .set(as(ana)).send({ instanceId: 'default', force: true });
      expect(bensAsk.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect(await held(seat, ben)).toEqual(before);
      expect(before).toBeTruthy();
    });

    test('an offer whose row and undo both fail waits for the sweep, which writes the row', async () => {
      const { ana, ben, seat } = await scene();
      const noRow = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockRejectedValueOnce(new Error('queue down'));
      const noUndo = jest.spyOn(transferRepo, 'transition').mockRejectedValueOnce(new Error('store down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await post(ana, '', { kind: 'agent', agentName: seat.name, toUserId: String(ben._id) });
        expect(res.status).toBe(500);
      } finally {
        noRow.mockRestore();
        noUndo.mockRestore();
        console.error.mockRestore();
      }
      const [held] = await transferRecords();
      expect(held).toMatchObject({ status: 'pending', noticeShownAt: null });
      // No cancel is recorded for an offer that didn't end.
      expect(await AuditLog.countDocuments({ target: held.id, action: 'ownership.transfer.cancel' })).toBe(0);
      // Inside the grace the sweep leaves it; after it, the row is written.
      await ownershipTransferService.expireTransfers();
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id })).toBe(0);
      await setTransfer(held.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      await ownershipTransferService.expireTransfers();
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, status: 'open' })).toBe(1);
      const shown = await transferRepo.findById(held.id);
      expect(shown.status).toBe('pending');
      expect(shown.noticeShownAt).toBeInstanceOf(Date);
      expect((await post(ben, `/${held.id}/accept`)).status).toBe(200);
    });

    test('an offer the sweep still can\'t show ends, and says why', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // Never delivered: no Activity row, and no stamp.
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      await setTransfer(offered.id, 'notice_shown_at', null);
      await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      const noRow = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockRejectedValueOnce(new Error('queue down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        noRow.mockRestore();
        console.error.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('cancelled');
      const cancel = await AuditLog.findOne({ target: offered.id, action: 'ownership.transfer.cancel' }).lean();
      expect(JSON.parse(cancel.detail)).toMatchObject({ reason: 'offer_not_shown' });
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer', status: 'open' })).toBe(0);
    });

    test.each([
      ['its row is there', () => {}],
      ['the look for its row fails too', () => jest.spyOn(AttentionItem, 'exists').mockRejectedValueOnce(new Error('store down'))],
    ])('a delivered offer whose stamp failed stays open when writing its row again fails and %s', async (_case, lookFails) => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // The card reached Ben; only the stamp failed.
      await setTransfer(offered.id, 'notice_shown_at', null);
      await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      const noRow = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockRejectedValueOnce(new Error('queue down'));
      const look = lookFails();
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        noRow.mockRestore();
        look?.mockRestore?.();
        console.error.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('pending');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, status: 'open' })).toBe(1);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
    });

    test('an offer whose row the sweep wrote stays open when stamping it fails, and the next pass stamps it', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await setTransfer(offered.id, 'notice_shown_at', null);
      await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      const noStamp = jest.spyOn(transferRepo, 'markNoticeShown').mockRejectedValueOnce(new Error('store down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        noStamp.mockRestore();
        console.error.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('pending');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.cancel' })).toBe(0);
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, status: 'open' })).toBe(1);
      expect((await transferRepo.findById(offered.id)).noticeShownAt).toBeNull();
      await ownershipTransferService.expireTransfers();
      expect((await transferRepo.findById(offered.id)).noticeShownAt).toBeInstanceOf(Date);
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, status: 'open' })).toBe(1);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
    });

    test('an offer whose date passes while the sweep writes its card again leaves no card open', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      await setTransfer(offered.id, 'notice_shown_at', null);
      await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      const realRecord = attentionItemService.recordOwnershipOffer;
      let written = false;
      // The sweep checked the date; it passes while the card is being written.
      const record = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockImplementation(async (offer) => {
        await setTransfer(offered.id, 'expires_at', new Date(Date.now() - 1000));
        written = true;
        return realRecord(offer);
      });
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        record.mockRestore();
      }
      expect(written).toBe(true);
      expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(0);
      // The read-back expired it, once; Accept would have refused it anyway.
      expect(await transferStatus(offered.id)).toBe('expired');
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.expire' })).toBe(1);
    });

    test('an Accept that claims an offer just before its date, while its card is read back, keeps the card', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      const realFind = transferRepo.findById;
      // The read-back reads it pending before its date; an Accept claims it;
      // by the time the read-back decides, the date has passed. The Accept
      // then stops partway, as on a retryable error, so the claim stands.
      const find = jest.spyOn(transferRepo, 'findById').mockImplementationOnce(async (id) => {
        const read = await realFind(id);
        expect(await transferRepo.claimAccepting(String(id))).not.toBeNull();
        return { ...read, expiresAt: new Date(Date.now() - 1000) };
      });
      try {
        await attentionItemService.recordOwnershipOffer({
          recipientUserId: ben._id, podId: offered.podId || (await rowsOf(seat))[0].podId, transferId: offered.id,
          title: 't', detail: 'd', i18n: { title: { key: 'x' } },
        });
      } finally {
        find.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('accepting');
      expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(1);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.expire' })).toBe(0);
    });

    test('a read-back whose clock runs ahead of the database\'s leaves the offer and its card open', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      const realFind = transferRepo.findById;
      // This clock reads the offer as past its date; the database's hasn't reached it.
      const find = jest.spyOn(transferRepo, 'findById').mockImplementationOnce(async (id) => (
        { ...(await realFind(id)), expiresAt: new Date(Date.now() - 1000) }));
      try {
        await attentionItemService.recordOwnershipOffer({
          recipientUserId: ben._id, podId: offered.podId || (await rowsOf(seat))[0].podId, transferId: offered.id,
          title: 't', detail: 'd', i18n: { title: { key: 'x' } },
        });
      } finally {
        find.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('pending');
      expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(1);
      expect(await AuditLog.countDocuments({ target: offered.id, action: 'ownership.transfer.expire' })).toBe(0);
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
    });

    describe('an answer read as past its date, while an Accept claims the offer', () => {
      // The answer reads the offer pending; an Accept claims it before its date;
      // by the time the answer decides, its clock has passed the date. The
      // Accept stops partway, as on a retryable error, so the claim stands.
      const staleRead = () => {
        const realFind = transferRepo.findById;
        return jest.spyOn(transferRepo, 'findById').mockImplementationOnce(async (id) => {
          const read = await realFind(id);
          expect(await transferRepo.claimAccepting(String(id))).not.toBeNull();
          return { ...read, expiresAt: new Date(Date.now() - 1000) };
        });
      };

      test.each([
        ['an Accept', 'accept'],
        ['a Decline', 'decline'],
      ])('%s answers that the handover is still being finished, and leaves it to that run', async (_label, verb) => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        const find = staleRead();
        let res;
        try {
          res = await post(ben, `/${offered.id}/${verb}`);
        } finally {
          find.mockRestore();
        }
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('accept_in_progress');
        expect(await transferStatus(offered.id)).toBe('accepting');
        expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(1);
      });

      test('an Accept whose own claim lost to another run answers the same', async () => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        const realFind = transferRepo.findById;
        // Its read finds the offer pending; another Accept claims it before
        // this one's claim, which then misses for real.
        const find = jest.spyOn(transferRepo, 'findById').mockImplementationOnce(async (id) => {
          const read = await realFind(id);
          expect(await transferRepo.claimAccepting(String(id))).not.toBeNull();
          return read;
        });
        let res;
        try {
          res = await post(ben, `/${offered.id}/accept`);
        } finally {
          find.mockRestore();
        }
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('accept_in_progress');
        expect(await transferStatus(offered.id)).toBe('accepting');
        expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(1);
      });

      test('an Accept whose claim finds the offer ended takes its card out again', async () => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        const realFind = transferRepo.findById;
        // Its read finds the offer pending; a cancel then ends the record but
        // fails to take out the card, so this Accept's claim misses.
        const find = jest.spyOn(transferRepo, 'findById').mockImplementationOnce(async (id) => {
          const read = await realFind(id);
          await setTransfer(id, 'status', 'cancelled');
          return read;
        });
        let res;
        try {
          res = await post(ben, `/${offered.id}/accept`);
        } finally {
          find.mockRestore();
        }
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('transfer_closed');
        expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id), status: 'open' })).toBe(0);
      });
    });

    describe('when the database\'s clock and the app\'s disagree', () => {
      const openCards = (id) => AttentionItem.countDocuments({ 'source.id': String(id), status: 'open' });

      test('an Accept whose claim misses on the database\'s clock ends the offer there, and its card', async () => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        // Its date is still ahead on the app's clock and passed on the database's.
        await setTransfer(offered.id, 'expires_at', new Date(Date.now() + 30_000));
        setDatabaseClockAhead(60_000);
        const res = await post(ben, `/${offered.id}/accept`);
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('transfer_closed');
        expect(await transferStatus(offered.id)).toBe('expired');
        expect(await openCards(offered.id)).toBe(0);
        // A new offer for the same agent isn't held back by it.
        expect((await offerTo(ana, seat, ben)).status).toBe('pending');
      });

      test('an Accept that reads the offer past its date on an app clock running ahead goes on to claim it', async () => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        // Its date has passed on the app's clock, not on the database's.
        await setTransfer(offered.id, 'expires_at', new Date(Date.now() - 30_000));
        setDatabaseClockAhead(-60_000);
        const res = await post(ben, `/${offered.id}/accept`);
        expect(res.status).toBe(200);
        expect(await transferStatus(offered.id)).toBe('accepted');
      });

      test('a Decline or Cancel on an app clock running ahead goes ahead as for an open offer', async () => {
        const { ana, ben, seat } = await scene();
        const declined = await offerTo(ana, seat, ben);
        await setTransfer(declined.id, 'expires_at', new Date(Date.now() - 30_000));
        setDatabaseClockAhead(-60_000);
        expect((await post(ben, `/${declined.id}/decline`)).status).toBe(200);
        expect(await transferStatus(declined.id)).toBe('declined');
        const cancelled = await offerTo(ana, seat, ben);
        await setTransfer(cancelled.id, 'expires_at', new Date(Date.now() - 30_000));
        expect((await post(ana, `/${cancelled.id}/cancel`)).status).toBe(200);
        expect(await transferStatus(cancelled.id)).toBe('cancelled');
      });

      test('the sweep and a new offer\'s cleanup leave an offer the database\'s clock still holds open', async () => {
        const { ana, ben, seat } = await scene();
        const offered = await offerTo(ana, seat, ben);
        await setTransfer(offered.id, 'expires_at', new Date(Date.now() - 30_000));
        setDatabaseClockAhead(-60_000);
        expect(await ownershipTransferService.expireTransfers()).toBe(0);
        const again = await post(ana, '', { kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(ben._id) });
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('transfer_pending');
        expect(await transferStatus(offered.id)).toBe('pending');
        expect(await openCards(offered.id)).toBe(1);
        // Once the database's clock passes the date too, the sweep ends it.
        setDatabaseClockAhead(0);
        expect(await ownershipTransferService.expireTransfers()).toBe(1);
        expect(await transferStatus(offered.id)).toBe('expired');
      });
    });

    test('an offer the sweep can\'t show goes behind the rest, so it never keeps another from being shown', async () => {
      const { ana, ben, seat, podA } = await scene();
      const peer = await agent(ana, 'codex');
      await install(peer, podA, ana);
      const stuck = await offerTo(ana, seat, ben);
      const next = await offerTo(ana, peer, ben);
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      for (const [offer, ago] of [[stuck, 2000], [next, 1000]]) {
        // eslint-disable-next-line no-await-in-loop
        await setTransfer(offer.id, 'notice_shown_at', null);
        // eslint-disable-next-line no-await-in-loop
        await setTransfer(offer.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - ago));
      }
      // One offer a pass, as when a full batch is ahead. The older one's row
      // can't be written, nor its absence confirmed.
      const realList = transferRepo.listUnshown;
      const list = jest.spyOn(transferRepo, 'listUnshown').mockImplementation((before) => realList(before, 1));
      const realRecord = attentionItemService.recordOwnershipOffer;
      const record = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockImplementation(async (offer) => {
        if (String(offer.transferId) === String(stuck.id)) throw new Error('queue down');
        return realRecord(offer);
      });
      const realExists = AttentionItem.exists;
      const look = jest.spyOn(AttentionItem, 'exists').mockImplementation(function lookFails(filter, ...rest) {
        if (String(filter?.['source.id']) === String(stuck.id)) return Promise.reject(new Error('store down'));
        return realExists.call(AttentionItem, filter, ...rest);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await ownershipTransferService.expireTransfers();
        expect((await transferRepo.findById(next.id)).noticeShownAt).toBeNull();
        await ownershipTransferService.expireTransfers();
      } finally {
        list.mockRestore();
        record.mockRestore();
        look.mockRestore();
        console.error.mockRestore();
      }
      expect((await transferRepo.findById(next.id)).noticeShownAt).toBeInstanceOf(Date);
      expect(await transferStatus(stuck.id)).toBe('pending');
      expect(await AttentionItem.countDocuments({ 'source.id': String(next.id), status: 'open' })).toBe(1);
    });

    test('an agent offer\'s card stays when the pod it was shown in is deleted, and Accept still works', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const { noticePodId } = await transferRepo.findById(offered.id);
      await podDeletion.deletePodCascade(String(noticePodId));
      expect(await Pod.exists({ _id: noticePodId })).toBeNull();
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, 'source.id': String(offered.id), status: 'open' })).toBe(1);
      // Ben's Activity queue still lists it, with no pod to open.
      const queue = await attentionItemService.getOpenQueue(ben._id);
      const card = queue.items.find((item) => item.id === String(offered.id));
      expect(card).toEqual(expect.objectContaining({ podUnavailable: true }));
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
    });

    test('an expiry that fails holds back no other expiry, nor the sweep\'s other passes', async () => {
      const { ana, ben, seat, podA } = await scene();
      const peer = await agent(ana, 'codex');
      await install(peer, podA, ana);
      const third = await agent(ana, 'gemini');
      await install(third, podA, ana);
      const due = await offerTo(ana, seat, ben);
      const alsoDue = await offerTo(ana, third, ben);
      const unshown = await offerTo(ana, peer, ben);
      // The one whose expiry fails is the first the sweep reaches.
      await setTransfer(due.id, 'expires_at', new Date(Date.now() - 2000));
      await setTransfer(alsoDue.id, 'expires_at', new Date(Date.now() - 1000));
      await AttentionItem.deleteMany({ 'source.id': String(unshown.id) });
      await setTransfer(unshown.id, 'notice_shown_at', null);
      await setTransfer(unshown.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      const realTransition = transferRepo.transition;
      const ends = jest.spyOn(transferRepo, 'transition').mockImplementation((id, from, to, ...rest) => (
        to === 'expired' && String(id) === String(due.id)
          ? Promise.reject(new Error('store down')) : realTransition(id, from, to, ...rest)));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let expired;
      let tried;
      try {
        expired = await ownershipTransferService.expireTransfers();
        tried = ends.mock.calls.filter(([, , to]) => to === 'expired').map(([id]) => String(id));
      } finally {
        ends.mockRestore();
        console.error.mockRestore();
      }
      // Only the second ended, in the same sweep, and the count says so.
      expect(tried).toEqual([String(due.id), String(alsoDue.id)]);
      expect(expired).toBe(1);
      expect(await transferStatus(due.id)).toBe('pending');
      expect(await transferStatus(alsoDue.id)).toBe('expired');
      // The unshown offer was still shown.
      expect((await transferRepo.findById(unshown.id)).noticeShownAt).toBeInstanceOf(Date);
      // The next pass ends the one that failed.
      expect(await ownershipTransferService.expireTransfers()).toBe(1);
      expect(await transferStatus(due.id)).toBe('expired');
    });

    test('an unshown offer whose date passes while an earlier one is being shown isn\'t shown', async () => {
      const { ana, ben, seat, podA } = await scene();
      const third = await agent(ana, 'gemini');
      await install(third, podA, ana);
      const fourth = await agent(ana, 'codex');
      await install(fourth, podA, ana);
      const first = await offerTo(ana, seat, ben);
      const second = await offerTo(ana, third, ben);
      // A control whose date is still days away when the second's has passed.
      const control = await offerTo(ana, fourth, ben);
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      for (const [offered, ago] of [[first, 3000], [second, 2000], [control, 1000]]) {
        // eslint-disable-next-line no-await-in-loop
        await setTransfer(offered.id, 'notice_shown_at', null);
        // eslint-disable-next-line no-await-in-loop
        await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - ago));
      }
      // The second's date is still ahead when the sweep starts, and its record
      // isn't touched again: the clock passes it while the first card is
      // written, so a sweep that compared it only with its start would show it.
      const secondEnds = new Date(Date.now() + 1500);
      await setTransfer(second.id, 'expires_at', secondEnds);
      const realRecord = attentionItemService.recordOwnershipOffer;
      const record = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockImplementation(async (input, ...rest) => {
        if (String(input.transferId) === String(first.id)) {
          await new Promise((resolve) => { setTimeout(resolve, secondEnds.getTime() - Date.now() + 50); });
        }
        return realRecord.call(attentionItemService, input, ...rest);
      });
      try {
        await ownershipTransferService.expireTransfers();
      } finally {
        record.mockRestore();
      }
      expect(Date.now()).toBeGreaterThan(secondEnds.getTime());
      expect((await transferRepo.findById(first.id)).noticeShownAt).toBeInstanceOf(Date);
      // Ben gets no card for the second, which he could only be refused on.
      expect(await AttentionItem.countDocuments({ 'source.id': String(second.id) })).toBe(0);
      expect((await transferRepo.findById(second.id)).noticeShownAt).toBeNull();
      expect(await transferStatus(second.id)).toBe('pending');
      // The control, listed after it, is shown.
      expect((await transferRepo.findById(control.id)).noticeShownAt).toBeInstanceOf(Date);
      expect(await AttentionItem.countDocuments({ 'source.id': String(control.id) })).toBe(1);
      // The second's expiry ends it on the next pass; the control stays open.
      expect(await ownershipTransferService.expireTransfers()).toBe(1);
      expect(await transferStatus(second.id)).toBe('expired');
      expect(await transferStatus(control.id)).toBe('pending');
    });

    test('an unshown offer past its date whose expiry fails is never shown', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      await AttentionItem.deleteMany({ 'source.id': String(offered.id) });
      await setTransfer(offered.id, 'notice_shown_at', null);
      await setTransfer(offered.id, 'created_at', new Date(Date.now() - ownershipTransferService.NOTICE_GRACE_MS - 1000));
      await setTransfer(offered.id, 'expires_at', new Date(Date.now() - 1000));
      const realTransition = transferRepo.transition;
      const ends = jest.spyOn(transferRepo, 'transition').mockImplementation((id, from, to, ...rest) => (
        to === 'expired' ? Promise.reject(new Error('store down')) : realTransition(id, from, to, ...rest)));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(await ownershipTransferService.expireTransfers()).toBe(0);
      } finally {
        ends.mockRestore();
        console.error.mockRestore();
      }
      // Still pending, and Ben has no card he could only be refused on.
      expect(await transferStatus(offered.id)).toBe('pending');
      expect((await transferRepo.findById(offered.id)).noticeShownAt).toBeNull();
      expect(await AttentionItem.countDocuments({ 'source.id': String(offered.id) })).toBe(0);
      expect(await ownershipTransferService.expireTransfers()).toBe(1);
      expect(await transferStatus(offered.id)).toBe('expired');
    });

    test('a row written after its offer ended is closed at once', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      expect((await post(ana, `/${offered.id}/cancel`)).status).toBe(200);
      // A slow writer lands after the cancel found no row to close.
      await AttentionItem.deleteMany({ 'source.type': 'ownership_transfer' });
      await attentionItemService.recordOwnershipOffer({
        recipientUserId: ben._id, podId: offered.podId || (await rowsOf(seat))[0].podId, transferId: offered.id,
        title: 't', detail: 'd', i18n: { title: { key: 'x' } },
      });
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer', status: 'open' })).toBe(0);
      // Ben never answered it, so it doesn't count as acted on.
      expect((await AttentionItem.findOne({ 'source.type': 'ownership_transfer' }).lean()).resolvedBy).toBeUndefined();
    });

    test('a decline that loses its write, and whose second look fails, answers a server error the card can retry', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realTransition = transferRepo.transition;
      const realFind = transferRepo.findById;
      let missed = false;
      // An Accept claims it before the decline's write; the look after fails.
      const claimFirst = jest.spyOn(transferRepo, 'transition').mockImplementation(async (id, from, to, ...rest) => {
        if (to === 'declined') {
          await transferRepo.claimAccepting(id);
          missed = true;
        }
        return realTransition(id, from, to, ...rest);
      });
      const look = jest.spyOn(transferRepo, 'findById').mockImplementation(
        (id) => (missed ? Promise.reject(new Error('store down')) : realFind(id)),
      );
      let declined;
      try {
        declined = await post(ben, `/${offered.id}/decline`);
      } finally {
        claimFirst.mockRestore();
        look.mockRestore();
      }
      expect(declined.status).toBe(500);
      expect(declined.body.error).toBe('server_error');
      expect(await transferStatus(offered.id)).toBe('accepting');
    });

    test('a decline or cancel that loses to an Accept still being carried out answers that it is, not that the offer ended', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const realTransition = transferRepo.transition;
      // Each reads the offer as pending; an Accept claims it before their write.
      const claimFirst = jest.spyOn(transferRepo, 'transition').mockImplementation(async (id, from, to, ...rest) => {
        if (['declined', 'cancelled'].includes(to)) await transferRepo.claimAccepting(id);
        return realTransition(id, from, to, ...rest);
      });
      let declined;
      let cancelled;
      try {
        declined = await post(ben, `/${offered.id}/decline`);
        await setTransfer(offered.id, 'status', 'pending');
        cancelled = await post(ana, `/${offered.id}/cancel`);
      } finally {
        claimFirst.mockRestore();
      }
      expect(declined.status).toBe(409);
      expect(declined.body.error).toBe('accept_in_progress');
      expect(cancelled.status).toBe(409);
      expect(cancelled.body.error).toBe('accept_in_progress');
      // A record that really ended still answers as ended.
      await setTransfer(offered.id, 'status', 'declined');
      expect((await post(ben, `/${offered.id}/decline`)).body.error).toBe('transfer_closed');
    });

    test('an offer\'s card closes as acted on only when the recipient answered it', async () => {
      const { ana, ben, seat } = await scene();
      const cardOf = async (id) => AttentionItem.findOne({ 'source.type': 'ownership_transfer', 'source.id': String(id) }).lean();
      const cancelled = await offerTo(ana, seat, ben);
      expect((await post(ana, `/${cancelled.id}/cancel`)).status).toBe(200);
      expect((await cardOf(cancelled.id)).status).toBe('resolved');
      expect((await cardOf(cancelled.id)).resolvedBy).toBeUndefined();
      const declined = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${declined.id}/decline`)).status).toBe(200);
      expect((await cardOf(declined.id)).resolvedBy).toBe('actioned');
      const accepted = await offerTo(ana, seat, ben);
      expect((await post(ben, `/${accepted.id}/accept`)).status).toBe(200);
      expect((await cardOf(accepted.id)).resolvedBy).toBe('actioned');
    });

    test('the recipient keeps seeing an offer after leaving the pod it was shown in, while it stands', async () => {
      const { ana, ben, seat, podA } = await scene();
      const offered = await offerTo(ana, seat, ben);
      const row = await AttentionItem.findOne({ recipientUserId: ben._id, 'source.type': 'ownership_transfer' }).lean();
      expect(String(row.podId)).toBe(String(podA._id));
      // The agent leaves pod A, and so does Ben. He's still in every pod it's in.
      await AgentInstallation.updateOne({ podId: podA._id, agentName: 'claude' }, { $set: { status: 'uninstalled' } });
      await Pod.updateOne({ _id: podA._id }, { $pull: { members: ben._id } });
      const queue = await attentionItemService.getOpenQueue(ben._id);
      const card = queue.items.find((item) => item.id === offered.id);
      // The pod still exists, but Ben can't open it now: the card says so.
      expect(card).toEqual(expect.objectContaining({ podUnavailable: true }));
      // Hiding Open doesn't stop him accepting.
      expect((await post(ben, `/${offered.id}/accept`)).status).toBe(200);
    });

    test('an alias and its name are one agent: a second offer under the other name waits', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const seat = await agent(ana, 'commonly-bot');
      const pod = await teamPod(ana, [ana, ben, cy, seat.bot]);
      await install(seat, pod, ana);
      const first = await post(ana, '', { kind: 'agent', agentName: 'commonly-summarizer', toUserId: String(ben._id) });
      expect(first.status).toBe(201);
      const second = await post(ana, '', { kind: 'agent', agentName: 'commonly-bot', toUserId: String(cy._id) });
      expect(second.status).toBe(409);
      expect(second.body.error).toBe('transfer_pending');
      expect(first.body.transfer.agentName).toBe('commonly-bot');
    });

    test('an agent\'s accept carried on after its recipient asked to be deleted ends before the agent moves', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await offerTo(ana, seat, ben);
      // eslint-disable-next-line global-require
      const grants = require('../../services/roomGrantService');
      // The first run stops partway, before the owner moves.
      const failing = jest.spyOn(grants, 'endOwnerGrantsToAgent').mockRejectedValueOnce(new Error('store down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${offered.id}/accept`)).status).toBe(500);
        expect(await transferStatus(offered.id)).toBe('accepting');
        // Ben's account is set to be deleted; the hourly job carries the accept on.
        await deleting(ben);
        await ownershipTransferService.expireTransfers();
      } finally {
        failing.mockRestore();
        console.error.mockRestore();
      }
      expect(await transferStatus(offered.id)).toBe('cancelled');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      const cancel = await AuditLog.findOne({ target: offered.id, action: 'ownership.transfer.cancel' }).lean();
      expect(JSON.parse(cancel.detail).reason).toBe('recipient_not_eligible');
    });

    test('the new owner of a self-serve agent can install it again; nobody else can, nor under another instance', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const podA = await teamPod(ana, [ana, ben, cy]);
      const podB = await teamPod(ben, [ben, cy]);
      const name = 'anas-helper';
      const installAs = (user, pod, extra = {}) => request(app).post('/api/registry/install').set(as(user))
        .send({ agentName: name, podId: String(pod._id), config: { runtime: { runtimeType: 'webhook' } }, scopes: [], ...extra });
      const made = await installAs(ana, podA);
      expect(made.status === 200 ? 200 : made.body).toBe(200);
      const offered = await post(ana, '', { kind: 'agent', agentName: name, instanceId: 'default', toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      expect((await post(ben, `/${offered.body.transfer.id}/accept`)).status).toBe(200);

      const again = await installAs(ben, podB);
      expect(again.status).toBe(200);
      expect(await AgentInstallation.exists({ agentName: name, podId: podB._id, installedBy: ben._id, status: 'active' })).not.toBeNull();
      // The registry entry still names the person who made it.
      // eslint-disable-next-line global-require
      const { AgentRegistry } = require('../../models/AgentRegistry');
      expect(String((await AgentRegistry.findOne({ agentName: name }).lean()).publisher.userId)).toBe(String(ana._id));
      // Cy owns nothing of it.
      const cys = await installAs(cy, podB);
      expect(cys.status).toBe(409);
      expect(cys.body.code).toBe('agent_name_taken');
      // Owning this instance isn't owning the name: another instance stays refused.
      const other = await installAs(ben, podB, { instanceId: 'second' });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe('agent_name_taken');
    });

    test('the new owner can install it again past a row the last owner uninstalled before the handover; a live row of someone else still refuses', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const podA = await teamPod(ana, [ana, ben, cy]);
      const podB = await teamPod(ben, [ben, cy]);
      const podC = await teamPod(ana, [ana]);
      const name = 'anas-helper';
      const installAs = (user, pod) => request(app).post('/api/registry/install').set(as(user))
        .send({ agentName: name, podId: String(pod._id), config: { runtime: { runtimeType: 'webhook' } }, scopes: [] });
      expect((await installAs(ana, podA)).status).toBe(200);
      expect((await installAs(ana, podC)).status).toBe(200);
      // Ana takes it out of pod C before she hands it over; that row keeps her name.
      await AgentInstallation.uninstall(name, podC._id, 'default');
      const offered = await post(ana, '', { kind: 'agent', agentName: name, instanceId: 'default', toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      expect((await post(ben, `/${offered.body.transfer.id}/accept`)).status).toBe(200);
      expect(String((await AgentInstallation.findOne({ agentName: name, podId: podC._id }).lean()).installedBy)).toBe(String(ana._id));

      const again = await installAs(ben, podB);
      expect(again.status).toBe(200);
      expect(await AgentInstallation.exists({ agentName: name, podId: podB._id, installedBy: ben._id, status: 'active' })).not.toBeNull();
      // A live row someone else installed is not history.
      await AgentInstallation.updateOne({ agentName: name, podId: podA._id }, { $set: { installedBy: cy._id } });
      await AgentInstallation.uninstall(name, podB._id, 'default');
      const blocked = await installAs(ben, podB);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('agent_name_taken');
    });

    test('a retirement under another name and instance that builds the same username leaves that agent alone', async () => {
      const ana = await person('ana');
      const admin = await person('admin', { role: 'admin' });
      // foo-bar:default, with no owner on record and a live installer.
      const seat = await agent(ana, 'foo-bar');
      await User.updateOne({ _id: seat.bot._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
      const pod = await teamPod(ana, [ana, seat.bot]);
      await install(seat, pod, ana);
      // foo:bar builds the username foo-bar too, and has no installer.
      expect(AgentIdentityService.buildAgentUsername('foo', 'bar')).toBe(seat.bot.username);
      const res = await post(admin, '/retire-agent', { agentName: 'foo', instanceId: 'bar' });
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('agent_not_found');
      const after = await User.findById(seat.bot._id).lean();
      expect(after.botMetadata.machineId).toBe(seat.bot.botMetadata.machineId);
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
      // Under its own name it is refused: the one person who installed it is its owner, and still here.
      expect((await post(admin, '/retire-agent', { agentName: 'foo-bar' })).body.error).toBe('owner_present');
    });

    test('an admin can\'t retire a shared agent whose owner isn\'t on record while an installer is here', async () => {
      const { ana, cy, seat, podB } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await User.updateOne({ _id: seat.bot._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
      await AgentInstallation.updateOne({ podId: podB._id, agentName: 'claude' }, { $set: { installedBy: cy._id } });
      const refused = await post(admin, '/retire-agent', { agentName: 'claude' });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe('owner_unknown');
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
      // Once everyone who installed it is gone, it can be retired.
      await deleting(ana, cy);
      expect((await post(admin, '/retire-agent', { agentName: 'claude' })).status).toBe(200);
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
    });

    test('a retirement whose agent changed hands after its check leaves the new owner\'s computer and keys alone', async () => {
      const { ana, ben, seat } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await deleting(ana);
      const realNext = transferRepo.nextGeneration;
      let bens;
      // The retirement has found the owner gone. Before it holds the agent, an
      // admin's offer to Ben is accepted, and Ben connects the agent.
      const spy = jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
        expect(started.status).toBe(201);
        expect((await post(ben, `/${started.body.transfer.id}/accept`)).status).toBe(200);
        await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.machineId': 'ben-mac' } });
        bens = await AgentCredential.create({
          tokenHash: hash(`cm_agent_${'f'.repeat(40)}`), kind: 'runtime',
          ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
        });
        return realNext();
      });
      let res;
      try {
        res = await post(admin, '/retire-agent', { agentName: 'claude' });
      } finally {
        spy.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('owner_changed');
      const bot = await User.findById(seat.bot._id).select('+retiringUntil').lean();
      expect(String(bot.botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(bot.botMetadata.machineId).toBe('ben-mac');
      expect(bot.retiringUntil).toBeUndefined();
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect(await AuditLog.countDocuments({ action: 'ownership.agent.retire' })).toBe(0);
    });

    test('a retirement that starts while a later Accept is under way is refused, and the Accept finishes', async () => {
      const { ana, ben, seat } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await deleting(ana);
      const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
      expect(started.status).toBe(201);
      const { id } = started.body.transfer;
      let reached;
      const atGrants = new Promise((resolve) => { reached = resolve; });
      let resume;
      const gate = new Promise((resolve) => { resume = resolve; });
      stallInGrants(async () => { reached(); await gate; });
      const realNext = transferRepo.nextGeneration;
      let accepting;
      // The retirement takes its generation; then Ben's Accept starts (with a
      // later one) and stops partway, before the retirement holds the agent.
      const spy = jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        const generation = await realNext();
        accepting = post(ben, `/${id}/accept`).then((response) => response);
        await atGrants;
        return generation;
      });
      let res;
      let accepted;
      try {
        res = await post(admin, '/retire-agent', { agentName: 'claude' });
      } finally {
        spy.mockRestore();
        // Let the Accept finish whatever the retirement answered, so a failure
        // here never leaves a request open.
        resume();
        accepted = await accepting;
      }
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('accept_in_progress');
      expect(accepted.status).toBe(200);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      expect(await AuditLog.countDocuments({ action: 'ownership.agent.retire' })).toBe(0);
    });

    test('an Accept while an admin retires the agent waits for the retirement, and goes through after it', async () => {
      const { ana, ben, seat } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await deleting(ana);
      const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
      expect(started.status).toBe(201);
      const { id } = started.body.transfer;
      const tokens = require('../../routes/registry/tokens');
      const realRevoke = tokens.revokeIdentityTokensRead;
      let during;
      // Ben presses Accept while the retirement holds the agent and is ending its keys.
      const spy = jest.spyOn(tokens, 'revokeIdentityTokensRead').mockImplementationOnce(async (...args) => {
        during = await post(ben, `/${id}/accept`);
        return realRevoke(...args);
      });
      let res;
      try {
        res = await post(admin, '/retire-agent', { agentName: 'claude' });
      } finally {
        spy.mockRestore();
      }
      expect(res.status).toBe(200);
      expect(during.status).toBe(409);
      expect(during.body.error).toBe('agent_busy');
      expect(await transferStatus(id)).toBe('accepting');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
      expect((await User.findById(seat.bot._id).select('+retiringUntil').lean()).retiringUntil).toBeUndefined();
      // The run let go when it stopped, so Ben's next Accept carries it on at once.
      const after = await post(ben, `/${id}/accept`);
      expect(after.status).toBe(200);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
    });

    test('a retirement that stalls after its hold check until the hold runs out ends only the keys it read', async () => {
      const { ana, ben, seat } = await scene();
      const admin = await person('admin', { role: 'admin' });
      await deleting(ana);
      await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenHash: hash('ana-user-token'), apiTokenIssuedBy: ana._id } });
      const started = await post(admin, '', { kind: 'agent', agentName: 'claude', toUserId: String(ben._id) });
      expect(started.status).toBe(201);
      const { id } = started.body.transfer;
      const sockets = require('../../services/agentWebSocketService');
      const disconnects = jest.spyOn(sockets, 'disconnectIdentity');
      const realExists = User.exists;
      let stalled = false;
      let accepted;
      let bens;
      let disconnectsBeforeResume;
      let disconnectsAtEnd;
      // The retirement has read the keys and found its hold standing. It
      // stalls until the hold runs out; Ben's Accept goes through, and Ben
      // makes a runtime key and a user token. Then the retirement goes on.
      const spy = jest.spyOn(User, 'exists').mockImplementation(async function stallAfterHoldCheck(...args) {
        const standing = await realExists.apply(User, args);
        if (!stalled && args[0]?.retiringUntil?.$gt) {
          stalled = true;
          await User.collection.updateOne({ _id: seat.bot._id }, { $set: { retiringUntil: new Date(Date.now() - 1000) } });
          accepted = await post(ben, `/${id}/accept`);
          bens = await AgentCredential.create({
            tokenHash: hash(`cm_agent_${'c'.repeat(40)}`), kind: 'runtime',
            ownerUserId: ben._id, agentUserId: seat.bot._id, scopes: ['agent:runtime'],
          });
          await User.updateOne({ _id: seat.bot._id }, { $set: { apiTokenHash: hash('ben-user-token'), apiTokenIssuedBy: ben._id } });
          disconnectsBeforeResume = disconnects.mock.calls.length;
        }
        return standing;
      });
      let res;
      try {
        res = await post(admin, '/retire-agent', { agentName: 'claude' });
      } finally {
        spy.mockRestore();
        disconnectsAtEnd = disconnects.mock.calls.length;
        disconnects.mockRestore();
      }
      expect(stalled).toBe(true);
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(200);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ben._id));
      // The keys it read, Ana's, are gone; Ben's, made after, are untouched.
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
      expect((await AgentCredential.findById(bens._id).lean()).status).toBe('active');
      expect((await User.findById(seat.bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBe(hash('ben-user-token'));
      expect(disconnectsAtEnd).toBe(disconnectsBeforeResume);
    });

    test('an admin retires an agent whose owner is gone; it stops running and stays', async () => {
      const { ana, seat } = await scene();
      const admin = await person('admin', { role: 'admin' });
      const early = await post(admin, '/retire-agent', { agentName: 'claude' });
      expect(early.status).toBe(409);
      expect(early.body.error).toBe('owner_present');
      expect((await post(ana, '/retire-agent', { agentName: 'claude' })).status).toBe(403);
      // A deletion request whose billing step hasn't passed (no receipt yet) can
      // still be taken back, so the owner isn't gone and nothing is revoked.
      await User.updateOne({ _id: ana._id }, { $set: { accountDeletionRequestedAt: new Date() } });
      const pending = await post(admin, '/retire-agent', { agentName: 'claude' });
      expect(pending.status).toBe(409);
      expect(pending.body.error).toBe('owner_present');
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('active');
      await deleting(ana);
      const res = await post(admin, '/retire-agent', { agentName: 'claude' });
      expect(res.status).toBe(200);
      const bot = await User.findById(seat.bot._id).lean();
      expect(bot.botMetadata.machineId).toBeNull();
      expect((await AgentCredential.findById(seat.runtime._id).lean()).status).toBe('revoked');
      expect(await AgentMemory.countDocuments({ agentName: 'claude' })).toBe(1);
      expect(await AuditLog.countDocuments({ action: 'ownership.agent.retire', target: String(seat.bot._id) })).toBe(1);
    });
  });

  describe('a pod', () => {
    test('an offer recorded after its pod was deleted ends before anyone sees its card', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const realDue = transferRepo.listDueFor;
      // The offer has checked the pod. It's deleted, and its delete's cleanup
      // finds no offer to end, before the offer is recorded.
      const deleteFirst = jest.spyOn(transferRepo, 'listDueFor').mockImplementationOnce(async (...args) => {
        await Pod.deleteOne({ _id: pod._id });
        await ownershipTransferService.endOfferForDeletedPod(pod._id);
        return realDue(...args);
      });
      let offered;
      try {
        offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      } finally {
        deleteFirst.mockRestore();
      }
      expect(offered.status).toBe(404);
      expect(offered.body.error).toBe('pod_not_found');
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, 'source.type': 'ownership_transfer', status: 'open' })).toBe(0);
      const { rows } = await mockDbPg.pool.query('SELECT status FROM ownership_transfers WHERE target_key = $1', [`pod:${pod._id}`]);
      expect(rows.map((row) => row.status)).toEqual(['cancelled']);
    });

    test.each([
      ['Ben leaving', (pod, ana, ben) => request(app).post(`/api/pods/${pod._id}/leave`).set(as(ben))],
      ['Ana removing Ben', (pod, ana, ben) => request(app).delete(`/api/pods/${pod._id}/members/${ben._id}`).set(as(ana))],
    ])('%s while Ben\'s Accept lands never leaves the pod\'s new creator outside it', async (_who, membershipChange) => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const pod = await teamPod(ana, [ana, ben, cy]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const realSave = Pod.prototype.save;
      let accepted;
      // The membership change has read Ana as the creator and passed its
      // checks; Ben's Accept lands before its write.
      const spy = jest.spyOn(Pod.prototype, 'save').mockImplementation(async function acceptFirst(...args) {
        if (!accepted && String(this._id) === String(pod._id)) {
          accepted = await post(ben, `/${offered.body.transfer.id}/accept`);
        }
        return realSave.apply(this, args);
      });
      let res;
      try {
        res = await membershipChange(pod, ana, ben);
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      const after = await Pod.findById(pod._id).lean();
      expect(String(after.createdBy)).toBe(String(ben._id));
      expect(after.members.map(String)).toContain(String(ben._id));
    });

    test('a pod\'s pending offer ends when the pod is deleted, and its card is taken out', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const { id } = offered.body.transfer;
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, 'source.id': String(id), status: 'open' })).toBe(1);
      const res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      expect(res.status).toBe(200);
      expect(await transferStatus(id)).toBe('cancelled');
      expect(await AttentionItem.countDocuments({ recipientUserId: ben._id, 'source.id': String(id), status: 'open' })).toBe(0);
      const cancel = await AuditLog.findOne({ target: id, action: 'ownership.transfer.cancel' }).lean();
      expect(JSON.parse(cancel.detail)).toMatchObject({ reason: 'pod_deleted' });
    });

    test('a delete whose creator handed the pod over before it claimed it deletes nothing', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      let accepted;
      // Ana's delete has checked she's the creator; Ben's Accept lands before its claim.
      const realClaim = Pod.findOneAndUpdate;
      const spy = jest.spyOn(Pod, 'findOneAndUpdate').mockImplementation(function acceptFirst(...args) {
        // The claim is a one-stage pipeline that stamps deletingAt.
        const claimStage = Array.isArray(args[1]) ? args[1][0] : null;
        if (accepted || !claimStage?.$set?.deletingAt) return realClaim.apply(Pod, args);
        return {
          lean: async () => {
            accepted = await post(ben, `/${offered.body.transfer.id}/accept`);
            return realClaim.apply(Pod, args).lean();
          },
        };
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_changed');
      const after = await Pod.findById(pod._id).select('+deletingAt').lean();
      expect(String(after.createdBy)).toBe(String(ben._id));
      expect(after.deletingAt).toBeUndefined();
    });

    test('an Accept while the pod\'s delete is under way is refused, and the delete finishes', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const realUpdateMany = Pod.updateMany;
      let accepted;
      // The delete has claimed the pod and its cascade has started.
      const spy = jest.spyOn(Pod, 'updateMany').mockImplementation(async function acceptDuring(...args) {
        if (!accepted && args[0]?.parentPod) {
          accepted = await post(ben, `/${offered.body.transfer.id}/accept`);
        }
        return realUpdateMany.apply(Pod, args);
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(409);
      expect(accepted.body.error).toBe('pod_being_deleted');
      expect(res.status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
      expect(await transferStatus(offered.body.transfer.id)).toBe('cancelled');
    });

    test('a second delete while the first one\'s claim holds is refused, and leaves that claim as it is', async () => {
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      // Another delete of the pod is under way.
      const claimedAt = new Date();
      await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: claimedAt } });

      const res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_being_deleted');
      const after = await Pod.findById(pod._id).select('+deletingAt').lean();
      expect(after.deletingAt.getTime()).toBe(claimedAt.getTime());
      // A claim from a delete that stopped long ago doesn't hold.
      await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date(Date.now() - 11 * 60 * 1000) } });
      expect((await request(app).delete(`/api/pods/${pod._id}`).set(as(ana))).status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('a delete renews its claim while it runs, so an Accept late in a long delete is still refused', async () => {
      // A claim holds for 300 ms unless renewed; a running delete renews it every 30 ms.
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 300, renewMs: 30 });
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const realUpdateMany = Pod.updateMany;
      let accepted;
      // The cascade takes longer than the claim's hold before Ben presses Accept.
      const spy = jest.spyOn(Pod, 'updateMany').mockImplementation(async function slowCascade(...args) {
        if (!accepted && args[0]?.parentPod) {
          await new Promise((resolve) => { setTimeout(resolve, 400); });
          accepted = await post(ben, `/${offered.body.transfer.id}/accept`);
        }
        return realUpdateMany.apply(Pod, args);
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        spy.mockRestore();
      }
      expect(accepted.status).toBe(409);
      expect(accepted.body.error).toBe('pod_being_deleted');
      expect(res.status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    /**
     * A delete whose claim runs out while its cascade is still going (every
     * renewal fails), stalled for 400 ms on a 300 ms hold: during setup
     * (`in: 'setup'`) or inside its first pass, after that pass's check
     * (`in: 'pass'`). Ben presses Accept once the claim is out. With
     * `recover`, renewals work again from then on. Returns what each side
     * answered.
     */
    const deleteThatStalls = async (headers, pod, ben, offerId, { in: where = 'setup', recover = false } = {}) => {
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 300, renewMs: 30 });
      let renewalsWork = false;
      const realUpdateOne = Pod.updateOne;
      // What each renewal made once they work again.
      const recovered = [];
      let reachRecovered;
      const recoveredReached = new Promise((resolve) => { reachRecovered = resolve; });
      const renewals = jest.spyOn(Pod, 'updateOne').mockImplementation(function failRenewal(...args) {
        if (!renewalsWork && isRenewal(args)) {
          return Promise.reject(new Error('renewal write failed'));
        }
        const out = realUpdateOne.apply(Pod, args);
        if (renewalsWork && isRenewal(args)) {
          return Promise.resolve(out).then((result) => {
            recovered.push(result);
            reachRecovered();
            return result;
          });
        }
        return out;
      });
      let accepted;
      const stall = async () => {
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        accepted = await post(ben, `/${offerId}/accept`);
        if (recover) {
          renewalsWork = true;
          // The cascade goes on only once a renewal has reached Mongo since.
          await recoveredReached;
        }
      };
      // eslint-disable-next-line global-require
      const Message = require('../../models/Message');
      const realUpdateMany = Pod.updateMany;
      const realDeleteMany = Message.deleteMany;
      const spies = where === 'setup'
        ? [jest.spyOn(Pod, 'updateMany').mockImplementation(async function stallInSetup(...args) {
          if (!accepted && args[0]?.parentPod) await stall();
          return realUpdateMany.apply(Pod, args);
        })]
        : [jest.spyOn(Message, 'deleteMany').mockImplementation(async function stallInPass(...args) {
          if (!accepted && args[0]?.podId) await stall();
          return realDeleteMany.apply(Message, args);
        })];
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(headers);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
        renewals.mockRestore();
        console.warn.mockRestore();
      }
      return { res, accepted, recovered };
    };

    /** Ana's pod with Ben in it, one message, and Ana's offer of it to Ben. */
    const offeredPod = async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      // eslint-disable-next-line global-require
      const Message = require('../../models/Message');
      await Message.create({ podId: pod._id, userId: ben._id, content: 'still here' });
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      return {
        ana, ben, pod, offerId: offered.body.transfer.id, messages: () => Message.countDocuments({ podId: pod._id }),
      };
    };

    test.each([
      ['the creator\'s', (ana) => ({ createdBy: ana._id })],
      ['an admin\'s', () => ({})],
    ])('%s delete whose renewal failed doesn\'t let go of a claim another delete stamped at the same moment', async (_who, matchFor) => {
      const {
        ana, ben, pod, offerId,
      } = await offeredPod();
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 300, renewMs: 20 });
      // The clock stands still unless the test moves it, so a renewal and a
      // claim made while it stands carry the same time.
      jest.useFakeTimers({
        doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
          'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
      });
      const t0 = Date.now();
      jest.setSystemTime(t0);
      const realUpdateOne = Pod.updateOne;
      let renewalsFail = false;
      let failed = 0;
      const renewals = jest.spyOn(Pod, 'updateOne').mockImplementation(function failRenewal(...args) {
        if (renewalsFail && isRenewal(args)) {
          failed += 1;
          return Promise.reject(new Error('renewal write failed'));
        }
        return realUpdateOne.apply(Pod, args);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let first;
      let second;
      try {
        first = await podDeletion.claimPodForDelete(pod._id, matchFor(ana));
        expect(first).not.toBeNull();
        // The first delete's claim runs out, and its renewal fails at the
        // moment the second delete takes the pod over.
        jest.setSystemTime(t0 + 400);
        renewalsFail = true;
        while (!failed) await new Promise((resolve) => { setTimeout(resolve, 5); }); // eslint-disable-line no-await-in-loop
        second = await podDeletion.claimPodForDelete(pod._id, matchFor(ana));
        expect(second).not.toBeNull();
        expect((await Pod.findById(pod._id).select('+deletingAt').lean()).deletingAt.getTime()).toBe(t0 + 400);

        // The first delete's own checks no longer pass: its claim was taken over.
        expect(await first.whileHeld((held) => Pod.exists({ _id: pod._id, ...held }))).toBeNull();
        // Its cascade stops, so it lets go.
        await first.release();

        // The second delete's claim is still on the pod, and still its own.
        expect((await Pod.findById(pod._id).select('+deletingAt').lean()).deletingAt.getTime()).toBe(t0 + 400);
        expect(await second.whileHeld((held) => Pod.exists({ _id: pod._id, ...held }))).not.toBeNull();
      } finally {
        if (second) await second.end();
        if (first) await first.end();
        renewals.mockRestore();
        console.warn.mockRestore();
        jest.useRealTimers();
      }
      expect((await post(ben, `/${offerId}/accept`)).body.error).toBe('pod_being_deleted');
    });

    test('a renewal that lands while the delete checks its claim doesn\'t stop a healthy delete', async () => {
      // Renewals run back to back; each write lands at once and its answer
      // comes back 40 ms later, so most checks happen with one in flight.
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 60 * 1000, renewMs: 5 });
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      const realUpdateOne = Pod.updateOne;
      let renewals = 0;
      const lateAnswer = jest.spyOn(Pod, 'updateOne').mockImplementation(async function answerLate(...args) {
        const result = await realUpdateOne.apply(Pod, args);
        if (isRenewal(args)) {
          renewals += 1;
          await new Promise((resolve) => { setTimeout(resolve, 40); });
        }
        return result;
      });
      const realUpdateMany = Pod.updateMany;
      const slow = jest.spyOn(Pod, 'updateMany').mockImplementation(async function slowStart(...args) {
        if (args[0]?.parentPod) await new Promise((resolve) => { setTimeout(resolve, 60); });
        return realUpdateMany.apply(Pod, args);
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        slow.mockRestore();
        lateAnswer.mockRestore();
      }
      expect(renewals).toBeGreaterThan(0);
      expect(res.status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('a renewal whose write landed but whose answer was lost doesn\'t stop the delete', async () => {
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 60 * 1000, renewMs: 20 });
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      const realUpdateOne = Pod.updateOne;
      let lost = 0;
      const lostAnswer = jest.spyOn(Pod, 'updateOne').mockImplementation(async function loseAnswer(...args) {
        const result = await realUpdateOne.apply(Pod, args);
        if (!lost && isRenewal(args)) {
          lost += 1;
          throw new Error('connection reset after the write');
        }
        return result;
      });
      const realUpdateMany = Pod.updateMany;
      // The cascade waits until the lost answer is behind it.
      const slow = jest.spyOn(Pod, 'updateMany').mockImplementation(async function waitForLoss(...args) {
        if (args[0]?.parentPod) {
          while (!lost) await new Promise((resolve) => { setTimeout(resolve, 5); }); // eslint-disable-line no-await-in-loop
        }
        return realUpdateMany.apply(Pod, args);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        slow.mockRestore();
        lostAnswer.mockRestore();
        console.warn.mockRestore();
      }
      expect(lost).toBe(1);
      expect(res.status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('an Accept whose move missed on a delete stamp that went before it read the pod again moves the pod', async () => {
      const { ben, pod, offerId } = await offeredPod();
      // A delete that stopped left its stamp, past its hold.
      await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date(Date.now() - 11 * 60 * 1000), deleteClaimId: 'stalled' } });
      const realUpdateOne = Pod.updateOne;
      let letGo = false;
      // The move misses on the stamp; that delete lets go before the Accept reads why.
      const moves = jest.spyOn(Pod, 'updateOne').mockImplementation(async function letGoAfterMiss(...args) {
        const out = await realUpdateOne.apply(Pod, args);
        if (!letGo && args[0]?.deletingAt === null && args[1]?.$set?.createdBy) {
          letGo = true;
          await realUpdateOne.call(Pod, { _id: pod._id }, { $unset: { deletingAt: 1, deleteClaimId: 1 } });
        }
        return out;
      });
      let accepted;
      try {
        accepted = await post(ben, `/${offerId}/accept`);
      } finally {
        moves.mockRestore();
      }
      expect(letGo).toBe(true);
      expect(accepted.status).toBe(200);
      expect(await transferStatus(offerId)).toBe('accepted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ben._id));
    });

    test('an Accept whose every move misses on a delete stamp that goes before it reads the pod lets go with pod_busy, and a later Accept moves it', async () => {
      const { ana, ben, pod, offerId } = await offeredPod();
      const realUpdateOne = Pod.updateOne;
      let misses = 0;
      // Before each move a delete stamps the pod; it lets go before the
      // Accept reads why the move missed. Every try, past the limit.
      const moves = jest.spyOn(Pod, 'updateOne').mockImplementation(async function stampEachTry(...args) {
        const isMove = args[0]?.deletingAt === null && args[1]?.$set?.createdBy;
        if (isMove) {
          await realUpdateOne.call(Pod, { _id: pod._id }, { $set: { deletingAt: new Date(), deleteClaimId: `stamp-${misses}` } });
        }
        const out = await realUpdateOne.apply(Pod, args);
        if (isMove) {
          misses += 1;
          await realUpdateOne.call(Pod, { _id: pod._id }, { $unset: { deletingAt: 1, deleteClaimId: 1 } });
        }
        return out;
      });
      let busy;
      try {
        busy = await post(ben, `/${offerId}/accept`);
      } finally {
        moves.mockRestore();
      }
      expect(misses).toBe(3);
      expect(busy.status).toBe(409);
      expect(busy.body.error).toBe('pod_busy');
      // Nothing moved, the offer is still open on Ben's Activity, and no run holds it.
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
      const held = await transferRepo.findById(offerId);
      expect(held.status).toBe('accepting');
      expect(held.acceptLease).toBeNull();
      expect(await AttentionItem.countDocuments({ 'source.id': String(offerId), status: 'open' })).toBe(1);
      // With nothing in the way, the next Accept moves it.
      const accepted = await post(ben, `/${offerId}/accept`);
      expect(accepted.status).toBe(200);
      expect(await transferStatus(offerId)).toBe('accepted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ben._id));
    });

    test('a creator\'s delete whose claim runs out mid-cascade still keeps the pod from moving, and stops before its next write', async () => {
      const {
        ana, ben, pod, offerId, messages,
      } = await offeredPod();

      const { res, accepted } = await deleteThatStalls(as(ana), pod, ben, offerId);

      expect(accepted.status).toBe(409);
      expect(accepted.body.error).toBe('pod_being_deleted');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_delete_interrupted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
      // It stopped before the pass that removes the pod's rows.
      expect(await messages()).toBe(1);
      // A refused Accept ends the handover, as any refusal does.
      expect(await transferStatus(offerId)).toBe('cancelled');
      // It let go once it had stopped.
      expect((await Pod.findById(pod._id).select('+deletingAt').lean()).deletingAt).toBeUndefined();
    });

    test('an admin\'s delete whose claim runs out mid-cascade keeps the pod from moving too, though it never asks who created it', async () => {
      const {
        ana, ben, pod, offerId, messages,
      } = await offeredPod();
      const admin = await person('admin', { role: 'admin' });

      const { res, accepted } = await deleteThatStalls({ ...as(admin), 'x-test-role': 'admin' }, pod, ben, offerId);

      expect(accepted.status).toBe(409);
      expect(accepted.body.error).toBe('pod_being_deleted');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_delete_interrupted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
      expect(await messages()).toBe(1);
    });

    test('an Accept while a pass stalls past the claim\'s hold is refused, so that pass\'s writes land on a pod still the deleter\'s', async () => {
      const {
        ana, ben, pod, offerId, messages,
      } = await offeredPod();

      const { res, accepted } = await deleteThatStalls(as(ana), pod, ben, offerId, { in: 'pass' });

      expect(accepted.status).toBe(409);
      expect(accepted.body.error).toBe('pod_being_deleted');
      // The stalled pass went on and removed the message, from Ana's pod.
      expect(await messages()).toBe(0);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_delete_interrupted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
    });

    test('a renewal that works again after the claim ran out doesn\'t bring it back, for the creator\'s delete or an admin\'s', async () => {
      const admin = await person('admin', { role: 'admin' });
      for (const headersFor of [(ana) => as(ana), () => ({ ...as(admin), 'x-test-role': 'admin' })]) {
        const {
          ana, ben, pod, offerId, messages,
        } = await offeredPod(); // eslint-disable-line no-await-in-loop

        // eslint-disable-next-line no-await-in-loop
        const { res, accepted, recovered } = await deleteThatStalls(headersFor(ana), pod, ben, offerId, { recover: true });

        // A renewal ran once they worked again, and matched nothing.
        expect(recovered.length).toBeGreaterThan(0);
        expect(recovered[0].matchedCount).toBe(0);
        expect(accepted.status).toBe(409);
        // The claim stayed out, so the cascade stopped at its next check.
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('pod_delete_interrupted');
        expect(await Pod.exists({ _id: pod._id })).not.toBeNull();
        expect(await messages()).toBe(1); // eslint-disable-line no-await-in-loop
      }
    });

    test.each([
      ['its own id', 'stalled-delete'],
      ['no id (written before claims had one)', undefined],
    ])('a delete that took over a stalled delete\'s stamp with %s puts it back when it lets go, so the pod still can\'t move', async (_label, stalledId) => {
      const {
        ana, ben, pod, offerId,
      } = await offeredPod();
      // A delete that stalled past its hold; it may still be writing.
      const stalledAt = new Date(Date.now() - 11 * 60 * 1000);
      await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: stalledAt, ...(stalledId && { deleteClaimId: stalledId }) } });
      // Ana deletes again, and this cascade fails at its first pass.
      // eslint-disable-next-line global-require
      const Message = require('../../models/Message');
      const failing = jest.spyOn(Message, 'deleteMany').mockRejectedValue(new Error('store down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        failing.mockRestore();
        console.error.mockRestore();
      }
      expect(res.status).toBe(500);
      const after = await Pod.findById(pod._id).select('+deletingAt +deleteClaimId').lean();
      expect(after.deletingAt.getTime()).toBe(stalledAt.getTime());
      // The stalled delete can still find its claim, and let go of it.
      expect(after.deleteClaimId).toBe(stalledId);
      expect((await post(ben, `/${offerId}/accept`)).body.error).toBe('pod_being_deleted');
    });

    test('a delete whose claim has less than half its hold left stops before its next write, with no handover', async () => {
      Object.assign(podDeletion.deleteClaimTiming, { holdMs: 300, renewMs: 30 });
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      // eslint-disable-next-line global-require
      const Message = require('../../models/Message');
      await Message.create({ podId: pod._id, userId: ana._id, content: 'still here' });
      const realUpdateOne = Pod.updateOne;
      const renewals = jest.spyOn(Pod, 'updateOne').mockImplementation(function failRenewal(...args) {
        if (isRenewal(args)) return Promise.reject(new Error('renewal write failed'));
        return realUpdateOne.apply(Pod, args);
      });
      const realUpdateMany = Pod.updateMany;
      // 200 ms in: past half the hold, short of all of it.
      const slow = jest.spyOn(Pod, 'updateMany').mockImplementation(async function pastHalf(...args) {
        if (args[0]?.parentPod) await new Promise((resolve) => { setTimeout(resolve, 200); });
        return realUpdateMany.apply(Pod, args);
      });
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        slow.mockRestore();
        renewals.mockRestore();
        console.warn.mockRestore();
      }
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_delete_interrupted');
      expect(await Pod.exists({ _id: pod._id })).not.toBeNull();
      expect(await Message.countDocuments({ podId: pod._id })).toBe(1);
      // The stop lets go of the claim, so deleting again finishes.
      expect((await request(app).delete(`/api/pods/${pod._id}`).set(as(ana))).status).toBe(200);
      expect(await Pod.exists({ _id: pod._id })).toBeNull();
    });

    test('a delete that finds the pod already gone (another delete finished it) answers deleted', async () => {
      const ana = await person('ana');
      const pod = await teamPod(ana, [ana]);
      const realUpdateMany = Pod.updateMany;
      const slow = jest.spyOn(Pod, 'updateMany').mockImplementation(async function finishedElsewhere(...args) {
        if (args[0]?.parentPod) await Pod.collection.deleteOne({ _id: pod._id });
        return realUpdateMany.apply(Pod, args);
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        slow.mockRestore();
      }
      expect(res.status).toBe(200);
      expect(res.body.msg).toBe('Pod deleted');
    });

    test('a pod that changes hands while its delete runs keeps its record, and the delete says so', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const realUpdateMany = Pod.updateMany;
      let moved = false;
      // The claim ran out mid-cascade (a stalled process) and the pod went to Ben.
      const spy = jest.spyOn(Pod, 'updateMany').mockImplementation(async function handedOver(...args) {
        if (!moved && args[0]?.parentPod) {
          moved = true;
          await Pod.collection.updateOne({ _id: pod._id }, { $set: { createdBy: ben._id }, $unset: { deletingAt: 1 } });
        }
        return realUpdateMany.apply(Pod, args);
      });
      let res;
      try {
        res = await request(app).delete(`/api/pods/${pod._id}`).set(as(ana));
      } finally {
        spy.mockRestore();
      }
      expect(moved).toBe(true);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_changed');
      const after = await Pod.findById(pod._id).select('+deletingAt').lean();
      expect(String(after.createdBy)).toBe(String(ben._id));
      expect(after.deletingAt).toBeUndefined();
    });

    test('an Accept that moved the pod and stopped is finished by the next one, even once the recipient is deleting it', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const { id } = offered.body.transfer;
      // The first run moves the pod, then fails at its mirror write.
      const mirror = jest.spyOn(require('../../services/pgMirrorWrite'), 'mirrorPodOwnerChanged')
        .mockRejectedValueOnce(new Error('postgres down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const first = await post(ben, `/${id}/accept`);
      expect(first.status).toBe(500);
      expect(await transferStatus(id)).toBe('accepting');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ben._id));
      // Ben, now the creator, has started a delete of the pod.
      await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date() } });

      const again = await post(ben, `/${id}/accept`);

      expect(again.status).toBe(200);
      expect(await transferStatus(id)).toBe('accepted');
      expect(mirror).toHaveBeenCalledTimes(2);
      mirror.mockRestore();
    });

    test('a mirror write that fails leaves the handover accepting, and the next Accept writes it and finishes', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const { id } = offered.body.transfer;
      // The mirror is configured and its write fails (the write reports it, it doesn't throw).
      const mirror = jest.spyOn(require('../../services/pgMirrorWrite'), 'mirrorPodOwnerChanged')
        .mockResolvedValueOnce(false);
      jest.spyOn(console, 'error').mockImplementation(() => {});
      let first;
      try {
        first = await post(ben, `/${id}/accept`);
      } finally {
        console.error.mockRestore();
      }
      expect(first.status).toBe(500);
      expect(await transferStatus(id)).toBe('accepting');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ben._id));
      expect(await AttentionItem.countDocuments({ 'source.id': String(id), status: 'open' })).toBe(1);

      const again = await post(ben, `/${id}/accept`);
      expect(again.status).toBe(200);
      expect(await transferStatus(id)).toBe('accepted');
      expect(mirror).toHaveBeenCalledTimes(2);
      mirror.mockRestore();
    });

    test('a pod\'s accept carried on after its recipient was suspended ends without moving it', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      const { id } = offered.body.transfer;
      const realUpdate = Pod.updateOne;
      let failed = false;
      // The first run stops at its move.
      const spy = jest.spyOn(Pod, 'updateOne').mockImplementation(async function failMove(...args) {
        if (!failed && args[1]?.$set?.createdBy) {
          failed = true;
          throw new Error('store down');
        }
        return realUpdate.apply(Pod, args);
      });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect((await post(ben, `/${id}/accept`)).status).toBe(500);
        expect(await transferStatus(id)).toBe('accepting');
        // Ben is suspended; the hourly job carries the accept on.
        await User.updateOne({ _id: ben._id }, { $set: { banned: true } });
        await ownershipTransferService.expireTransfers();
      } finally {
        spy.mockRestore();
        console.error.mockRestore();
      }
      expect(await transferStatus(id)).toBe('cancelled');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
      expect(await AuditLog.countDocuments({ target: id, action: 'ownership.transfer.cancel' })).toBe(1);
    });

    describe('a delete that took over another\'s claim (F659)', () => {
      const claimOf = (pod) => Pod.findById(pod._id)
        .select('+deletingAt +deleteClaimId +displacedDeleteClaims +releasedDeleteClaimIds').lean();
      /** A delete that stalled past its hold, and one that took the pod over from it. */
      const stalledThenTakenOver = async () => {
        const ana = await person('ana');
        const pod = await teamPod(ana, [ana]);
        const stalled = await podDeletion.claimPodForDelete(pod._id, { createdBy: ana._id });
        const stalledClaim = (await claimOf(pod)).deleteClaimId;
        await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date(Date.now() - 11 * 60 * 1000) } });
        const later = await podDeletion.claimPodForDelete(pod._id, { createdBy: ana._id });
        expect(later).not.toBeNull();
        expect((await claimOf(pod)).deleteClaimId).not.toBe(stalledClaim);
        return { pod, stalled, later, stalledClaim };
      };
      const expectNoClaim = async (pod) => {
        const after = await claimOf(pod);
        expect(after.deletingAt).toBeUndefined();
        expect(after.deleteClaimId).toBeUndefined();
        expect(after.displacedDeleteClaims).toBeUndefined();
        expect(after.releasedDeleteClaimIds).toBeUndefined();
      };

      test('the delete taken over lets go first: the one that took over then puts nothing back', async () => {
        const { pod, stalled, later } = await stalledThenTakenOver();
        await stalled.release();
        // The later delete still holds the pod.
        expect((await claimOf(pod)).deletingAt).toBeInstanceOf(Date);
        await later.release();
        await expectNoClaim(pod);
      });

      test('the delete taken over lets go second: its stamp is put back for it, and it lets go of that', async () => {
        const { pod, stalled, later, stalledClaim } = await stalledThenTakenOver();
        await later.release();
        // The stalled delete may still be writing, so its claim is back.
        const between = await claimOf(pod);
        expect(between.deleteClaimId).toBe(stalledClaim);
        expect(between.deletingAt).toBeInstanceOf(Date);
        await stalled.release();
        await expectNoClaim(pod);
      });

      // A, B and C: B took the pod over from A, then C from B. Any of them may
      // still be writing until it lets go, so in every order of letting go
      // the pod keeps a stamp held by one that hasn't, and ends with none.
      test.each([
        ['A', 'B', 'C'], ['A', 'C', 'B'], ['B', 'A', 'C'],
        ['B', 'C', 'A'], ['C', 'A', 'B'], ['C', 'B', 'A'],
      ])('after two takeovers in a row, letting go in the order %s %s %s keeps the pod stamped until the last', async (...order) => {
        const { pod, stalled, later, stalledClaim } = await stalledThenTakenOver();
        const laterClaim = (await claimOf(pod)).deleteClaimId;
        // B stalls past its hold too, and C takes over.
        await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date(Date.now() - 11 * 60 * 1000) } });
        const third = await podDeletion.claimPodForDelete(pod._id, { createdBy: (await Pod.findById(pod._id).lean()).createdBy });
        expect(third).not.toBeNull();
        const thirdClaim = (await claimOf(pod)).deleteClaimId;
        const deletes = {
          A: { claim: stalled, id: stalledClaim },
          B: { claim: later, id: laterClaim },
          C: { claim: third, id: thirdClaim },
        };
        const stillOut = new Set(['A', 'B', 'C']);
        for (const name of order) {
          await deletes[name].claim.release();
          stillOut.delete(name);
          if (!stillOut.size) break;
          const now = await claimOf(pod);
          expect(now.deletingAt).toBeInstanceOf(Date);
          expect([...stillOut].map((one) => deletes[one].id)).toContain(now.deleteClaimId);
        }
        await expectNoClaim(pod);
      });

      test('B lets go while C holds the pod: C puts back A\'s stamp, since A may still be writing', async () => {
        const { pod, stalled, later, stalledClaim } = await stalledThenTakenOver();
        await Pod.updateOne({ _id: pod._id }, { $set: { deletingAt: new Date(Date.now() - 11 * 60 * 1000) } });
        const third = await podDeletion.claimPodForDelete(pod._id, { createdBy: (await Pod.findById(pod._id).lean()).createdBy });
        await later.release();
        await third.release();
        const between = await claimOf(pod);
        expect(between.deleteClaimId).toBe(stalledClaim);
        expect(between.deletingAt).toBeInstanceOf(Date);
        // So a handover's accept still refuses until A lets go.
        expect(between.displacedDeleteClaims).toBeUndefined();
        await stalled.release();
        await expectNoClaim(pod);
      });
    });

    test('the creator hands it to a member, who then holds the creator\'s powers', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const pod = await teamPod(ana, [ana, ben, cy]);
      const res = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(res.status).toBe(201);
      const row = await AttentionItem.findOne({ recipientUserId: ben._id, 'source.type': 'ownership_transfer' }).lean();
      expect(row.i18n.title).toEqual({ key: 'ownershipOfferPod', params: { name: ana.username, pod: pod.name } });
      // Ana can't leave while she owns it.
      expect((await request(app).post(`/api/pods/${pod._id}/leave`).set(as(ana))).status).toBe(409);

      // The mirror writes only where Postgres is configured.
      process.env.PG_HOST = 'pg.test';
      try {
        expect((await post(ben, `/${res.body.transfer.id}/accept`)).status).toBe(200);
      } finally {
        delete process.env.PG_HOST;
      }
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ben._id));
      expect(PGPod.updateCreator).toHaveBeenCalledWith(String(pod._id), String(ben._id), expect.any(Number));
      // Ana now can't remove a member; Ben can; and Ana can leave.
      expect((await request(app).delete(`/api/pods/${pod._id}/members/${cy._id}`).set(as(ana))).status).toBe(403);
      expect((await request(app).post(`/api/pods/${pod._id}/leave`).set(as(ana))).status).toBe(200);
      expect((await request(app).delete(`/api/pods/${pod._id}/members/${cy._id}`).set(as(ben))).status).toBe(200);
    });

    test('the recipient must be a member, and must still be one when they accept', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const dee = await person('dee');
      const pod = await teamPod(ana, [ana, ben]);
      const stranger = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(dee._id) });
      expect(stranger.status).toBe(400);
      expect(stranger.body.error).toBe('recipient_not_eligible');
      const res = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: ben._id } });
      const accept = await post(ben, `/${res.body.transfer.id}/accept`);
      expect(accept.status).toBe(409);
      expect(accept.body.error).toBe('recipient_not_eligible');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
    });

    test('a run that stalls before its move never moves a pod a later handover has moved on', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      const offered = await post(ana, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(offered.status).toBe(201);
      const { id } = offered.body.transfer;
      PGPod.updateCreator.mockClear();
      const realUpdate = Pod.updateOne;
      let stalled = false;
      // The first run stalls before its move. Its lease runs out, Ben's next
      // Accept finishes the handover, Ben hands the pod back, and Ana accepts.
      // Then the first run's move goes on.
      const spy = jest.spyOn(Pod, 'updateOne').mockImplementation(async function stallBeforeMove(...args) {
        if (!stalled && args[1]?.$set?.createdBy) {
          stalled = true;
          await setTransfer(id, 'updated_at', new Date(0));
          expect((await post(ben, `/${id}/accept`)).status).toBe(200);
          const back = await post(ben, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ana._id) });
          expect(back.status).toBe(201);
          expect((await post(ana, `/${back.body.transfer.id}/accept`)).status).toBe(200);
        }
        return realUpdate.apply(Pod, args);
      });
      let res;
      process.env.PG_HOST = 'pg.test';
      try {
        res = await post(ben, `/${id}/accept`);
      } finally {
        delete process.env.PG_HOST;
        spy.mockRestore();
      }
      expect(stalled).toBe(true);
      // It answers with the handover the other run finished, and moved nothing.
      expect(res.status).toBe(200);
      expect(res.body.transfer.status).toBe('accepted');
      expect(String((await Pod.findById(pod._id).lean()).createdBy)).toBe(String(ana._id));
      expect(await AuditLog.countDocuments({ target: id, action: 'ownership.transfer.accept' })).toBe(1);
      // The mirror heard the two handovers that moved it, in order, and nothing from the stalled run.
      const calls = PGPod.updateCreator.mock.calls;
      expect(calls.map(([, createdBy]) => createdBy)).toEqual([String(ben._id), String(ana._id)]);
      expect(calls[1][2]).toBeGreaterThan(calls[0][2]);
    });

    test('a deleted creator\'s pod is offered to the earliest-joined person still in it, once', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const cy = await person('cy');
      const gone = await person('gone', { accountDeletionRequestedAt: new Date() });
      const bot = await person('bot', { isBot: true });
      // Join order: ana, bot, gone, cy, ben. Ana is leaving; the bot and a
      // deleting account are skipped, so Cy is offered it.
      const pod = await teamPod(ana, [ana, bot, gone, cy, ben]);
      await teamPod(ana, [ana]);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(0);
      const offers = await transferRecords();
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ kind: 'pod', starter: 'system', status: 'pending' });
      expect(String(offers[0].podId)).toBe(String(pod._id));
      expect(String(offers[0].toUserId)).toBe(String(cy._id));
      const row = await AttentionItem.findOne({ recipientUserId: cy._id }).lean();
      expect(row.i18n.title).toEqual({ key: 'ownershipOfferPodOrphaned', params: { pod: pod.name } });
      expect(row.actorName).toBeUndefined();
    });

    test('a deleted creator\'s pod skips a suspended member for the next one, and nobody can offer to a suspended account', async () => {
      const ana = await person('ana');
      const sus = await person('sus', { banned: true });
      const cy = await person('cy');
      // Sus joined first, but can neither accept nor decline.
      const pod = await teamPod(ana, [ana, sus, cy]);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      const [offer] = await transferRecords('pending');
      expect(String(offer.podId)).toBe(String(pod._id));
      expect(String(offer.toUserId)).toBe(String(cy._id));
      // An owner's own offer to a suspended account is refused too.
      const own = await teamPod(ana, [ana, sus]);
      const res = await post(ana, '', { kind: 'pod', podId: String(own._id), toUserId: String(sus._id) });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('recipient_not_eligible');
      expect(await transferRecords('pending')).toHaveLength(1);
      // And the owner isn't offered them as a choice.
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'pod', podId: String(own._id) }).set(as(ana));
      expect(options.body.candidates).toEqual([]);
    });

    test('an admin hands on a pod whose creator left; not before', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const admin = await person('admin', { role: 'admin' });
      const pod = await teamPod(ana, [ana, ben]);
      const early = await post(admin, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(early.status).toBe(403);
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: ana._id } });
      const late = await post(admin, '', { kind: 'pod', podId: String(pod._id), toUserId: String(ben._id) });
      expect(late.status).toBe(201);
      expect(late.body.transfer.starter).toBe('admin');
    });

    test('a creator who left the pod doesn\'t get its member list', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const pod = await teamPod(ana, [ana, ben]);
      await Pod.updateOne({ _id: pod._id }, { $pull: { members: ana._id } });
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'pod', podId: String(pod._id) }).set(as(ana));
      expect(options.status).toBe(403);
      expect(options.body.error).toBe('not_member');
      expect(options.body.candidates).toBeUndefined();
    });

    test('someone who declined a deleted creator\'s pod isn\'t offered it again; the next person is', async () => {
      const ana = await person('ana');
      const cy = await person('cy');
      const ben = await person('ben');
      await teamPod(ana, [ana, cy, ben]);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      const [first] = await transferRecords('pending');
      expect(String(first.toUserId)).toBe(String(cy._id));
      expect((await post(cy, `/${first.id}/decline`)).status).toBe(200);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      const [next] = await transferRecords('pending');
      expect(String(next.toUserId)).toBe(String(ben._id));
      // With Ben declining too, nobody is left to offer it to.
      expect((await post(ben, `/${next.id}/decline`)).status).toBe(200);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(0);
    });

    test('a DM has no owner to hand over', async () => {
      const ana = await person('ana');
      const seat = await agent(ana);
      const dm = await dmPod(ana, seat.bot);
      const res = await post(ana, '', { kind: 'pod', podId: String(dm._id), toUserId: String(seat.bot._id) });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('pod_not_transferable');
      // The refusal wrote nothing: no record, and no Activity row.
      expect(await transferRecords()).toHaveLength(0);
      expect(await AttentionItem.countDocuments({ 'source.type': 'ownership_transfer' })).toBe(0);
    });

    test('an agent\'s admin channel has no owner to hand over, and a deletion doesn\'t offer it', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const seat = await agent(ana);
      const admin = await Pod.create({
        name: 'Admin: claude', type: 'agent-admin', createdBy: ana._id, members: [seat.bot._id, ana._id, ben._id],
      });
      const res = await post(ana, '', { kind: 'pod', podId: String(admin._id), toUserId: String(ben._id) });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('pod_not_transferable');
      const options = await request(app).get('/api/ownership-transfers/options')
        .query({ kind: 'pod', podId: String(admin._id) }).set(as(ana));
      expect(options.body.blocked).toBe('pod_not_transferable');
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(0);
      expect(await transferRecords()).toHaveLength(0);
    });

    test('a deleted creator\'s pod whose offer can\'t be shown is offered again next round; the others go out', async () => {
      const ana = await person('ana');
      const cy = await person('cy');
      const first = await teamPod(ana, [ana, cy]);
      const second = await teamPod(ana, [ana, cy]);
      const failing = jest.spyOn(attentionItemService, 'recordOwnershipOffer').mockRejectedValueOnce(new Error('queue down'));
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      failing.mockRestore();
      const byStatus = async (status) => (await transferRecords(status)).map((o) => String(o.podId));
      expect(await byStatus('cancelled')).toHaveLength(1);
      expect(await byStatus('pending')).toHaveLength(1);
      // The next round offers the one that failed.
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      expect((await byStatus('pending')).sort()).toEqual([String(first._id), String(second._id)].sort());
    });

    test('a deleted creator\'s pod whose record can\'t be written doesn\'t stop the round', async () => {
      const ana = await person('ana');
      const cy = await person('cy');
      await teamPod(ana, [ana, cy]);
      await teamPod(ana, [ana, cy]);
      const failing = jest.spyOn(transferRepo, 'create').mockRejectedValueOnce(new Error('write failed'));
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      failing.mockRestore();
      expect(await transferRecords('pending')).toHaveLength(1);
      expect(await ownershipTransferService.offerOrphanedPods(String(ana._id))).toBe(1);
      expect(await transferRecords('pending')).toHaveLength(2);
    });

    test('the routes are rate limited per session outside tests', async () => {
      const ana = await person('ana');
      const env = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const statuses = [];
        for (let i = 0; i < 31; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          statuses.push((await request(app).get('/api/ownership-transfers').set('Authorization', 'Bearer limiter-a')
            .set(as(ana))).status);
        }
        expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
        expect(statuses[30]).toBe(429);
        // Another session has its own budget.
        expect((await request(app).get('/api/ownership-transfers').set('Authorization', 'Bearer limiter-b')
          .set(as(ana))).status).toBe(200);
      } finally {
        process.env.NODE_ENV = env;
      }
    });
  });
});
