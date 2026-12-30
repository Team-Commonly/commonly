/**
 * F818: an owner deletes their agent in one action.
 *
 * Real Mongo and the real registry router. The handover records are in an
 * in-memory Postgres, as in ownershipTransfer.test.js. Only `auth` is replaced,
 * by a header naming the caller.
 */
jest.mock('../../middleware/auth', () => {
  const mw = (req, res, next) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ message: 'no user' });
    req.user = { id: String(id) };
    req.userId = String(id);
    if (req.headers['x-test-bot']) req.botCaller = { username: String(id) };
    return next();
  };
  mw.touchLastActive = () => {};
  return mw;
});
const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);

// See ownershipTransfer.test.js: the mirror models bind their pool when they load.
const tierPgHost = process.env.PG_HOST;
delete process.env.PG_HOST;

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const Machine = require('../../models/Machine');
const AgentCredential = require('../../models/AgentCredential');
const AgentEvent = require('../../models/AgentEvent');
const AgentMemory = require('../../models/AgentMemory');
const AgentProfile = require('../../models/AgentProfile');
const AgentProviderKey = require('../../models/AgentProviderKey');
const ConnectorSecret = require('../../models/ConnectorSecret');
const AuditLog = require('../../models/AuditLog');
const RoomGrant = require('../../models/RoomGrant');
const transferRepo = require('../../repositories/ownershipTransferRepository');
const { recordInstaller } = require('../../repositories/agentInstallerRepository');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const AgentEventService = require('../../services/agentEventService');
const { appendLongTermMemory } = require('../../services/agentMemoryService');
const { autoJoinAgentToPod } = require('../../services/agentMentionService');
const roomGrantService = require('../../services/roomGrantService');
const {
  recordAgentDmConclusion, recordAgentDmLoopTrip, recordTaskCompleted,
} = require('../../services/systemExchangeTriggers');
const tokens = require('../../routes/registry/tokens');
const { hash } = require('../../utils/secret');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { startOwnershipTransferStore } = require('../utils/ownershipTransferStore');

jest.setTimeout(60_000);

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days) => new Date(Date.now() - days * DAY);

describe('an owner deletes their agent (F818)', () => {
  let app;
  let seq = 0;
  const ledgerStarted = async (installers, pods = installers) => {
    await mockDbPg.pool.query('UPDATE agent_installers_since SET started_at = $1', [installers]);
    await mockDbPg.pool.query('UPDATE agent_install_pods_since SET started_at = $1', [pods]);
  };

  beforeAll(async () => {
    await setupMongoDb();
    mockDbPg.pool = await startOwnershipTransferStore();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
    app.use('/api/ownership-transfers', require('../../routes/ownershipTransfers'));
  });
  afterAll(async () => {
    await closeMongoDb();
    if (tierPgHost !== undefined) process.env.PG_HOST = tierPgHost;
  });
  // The ledger started before any agent a test makes, unless it says otherwise.
  beforeEach(() => ledgerStarted(daysAgo(30)));
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await mockDbPg.pool.query('DELETE FROM ownership_transfers');
    await mockDbPg.pool.query('DELETE FROM agent_installers');
    await mockDbPg.pool.query('DELETE FROM agent_install_pods');
  });

  const as = (user) => ({ 'x-test-user': String(user._id) });
  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({
      username: `${name}-${seq}`, email: `${name}-${seq}@example.com`, password: 'unused', ...extra,
    });
  };
  const teamPod = (creator, members, extra = {}) => Pod.create({
    name: `Team ${seq += 1}`, type: 'team', createdBy: creator._id, members: members.map((m) => m._id), ...extra,
  });
  const dmPod = (someone, bot, type = 'agent-room') => Pod.create({
    name: `DM ${seq += 1}`, type, createdBy: bot._id, members: [bot._id, someone._id],
  });
  const agent = async (owner, { name = 'scout', instanceId = 'default', recorded = true } = {}) => {
    const username = AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(name), instanceId);
    seq += 1;
    const machineId = `mach-${seq}`;
    const bot = await User.create({
      username,
      email: `${username}@agents.commonly.local`,
      password: 'unused',
      isBot: true,
      apiTokenHash: hash(`cm_user_${seq}`),
      botMetadata: {
        agentName: name, instanceId, displayName: 'Scout', machineId, ...(recorded ? { ownerUserId: owner._id } : {}),
      },
    });
    await Machine.create({ ownerUserId: owner._id, machineId, name: `Mac ${seq}` });
    const runtime = await AgentCredential.create({
      tokenHash: hash(`cm_agent_${String(seq).padStart(40, '0')}`), kind: 'runtime',
      ownerUserId: owner._id, agentUserId: bot._id, scopes: ['agent:runtime'],
    });
    await AgentMemory.create({
      agentName: name,
      instanceId,
      content: 'what it learned',
      sections: { long_term: { content: 'what it learned', history: [{ content: 'older', replacedAt: new Date() }] } },
    });
    return { bot, name, instanceId, runtime };
  };
  const install = (seat, pod, installer, { status = 'active', config = {} } = {}) => AgentInstallation.create({
    agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, installedBy: installer._id,
    version: '1.0.0', status, config: { runtime: { runtimeType: 'wrapper', adapter: 'claude' }, ...config },
  });
  /** The unlisted entry an agent somebody connects on the web gets. */
  const register = (owner, { name = 'scout', ...extra } = {}) => AgentRegistry.create({
    agentName: name, displayName: 'Scout', description: 'Ana\'s agent', registry: 'private', ephemeral: true,
    publisher: { userId: owner._id }, latestVersion: '1.0.0',
    manifest: { name, version: '1.0.0', runtime: { type: 'standalone', connection: 'rest' } },
    ...extra,
  });
  const waiting = (seat, pod, type = 'chat.mention') => AgentEvent.create({
    agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, type, payload: { content: 'hi' },
  });

  /** Ana's Scout: two team pods (one paused), her DM and Ben's with it, and work waiting in three of them. */
  const scene = async (options = {}) => {
    const ana = await person('ana');
    const ben = await person('ben');
    const seat = await agent(ana, options);
    const podA = await teamPod(ana, [ana, ben, seat.bot]);
    const podB = await teamPod(ben, [ben, ana, seat.bot]);
    const dm = await dmPod(ana, seat.bot);
    const benDm = await dmPod(ben, seat.bot);
    await install(seat, podA, ana);
    await install(seat, podB, ana, { status: 'paused' });
    await install(seat, dm, ana, { config: { autoJoinSource: 'agent-room-create' } });
    await install(seat, benDm, ben, { config: { autoJoinSource: 'agent-room-create' } });
    await waiting(seat, podA);
    await waiting(seat, podB, 'first_contact');
    await waiting(seat, benDm);
    return { ana, ben, seat, podA, podB, dm, benDm };
  };
  const look = (user, seat) => request(app).get(`/api/registry/agents/${seat.name}/deletion`)
    .query({ instanceId: seat.instanceId }).set(as(user));
  const remove = (user, seat, body = {}, headers = {}) => request(app).post(`/api/registry/agents/${seat.name}/delete`)
    .set({ ...as(user), ...headers }).send({ instanceId: seat.instanceId, ...body });
  const offer = (from, seat, to) => request(app).post('/api/ownership-transfers').set(as(from)).send({
    kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(to._id),
  });
  const rowsOf = (seat) => AgentInstallation.find({ agentName: seat.name, instanceId: seat.instanceId }).lean();
  const statusesOf = async (seat) => [...new Set((await rowsOf(seat)).map((row) => row.status))];
  const memoryOf = (seat) => AgentMemory.findOne({ agentName: seat.name, instanceId: seat.instanceId }).lean();
  const liveKeys = (seat) => AgentCredential.countDocuments({ agentUserId: seat.bot._id, status: 'active' });
  const waitingFor = (seat) => AgentEvent.countDocuments({ agentName: seat.name, status: { $in: ['pending', 'delivered', 'held'] } });
  const isMember = async (pod, seat) => Boolean(await Pod.exists({ _id: pod._id, members: seat.bot._id }));

  describe('who can', () => {
    test('the owner reads what it would touch', async () => {
      const { ana, seat } = await scene();
      const res = await look(ana, seat);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ agentName: 'scout', instanceId: 'default', pods: 2, dms: 2 });
    });

    test.each([
      ['someone in its pod', async ({ ben }) => ben],
      ['an instance admin who does not own it', async () => person('root', { role: 'admin' })],
    ])('%s can neither read nor delete, and nothing changes', async (_label, pick) => {
      const s = await scene();
      const caller = await pick(s);
      expect((await look(caller, s.seat)).status).toBe(403);
      const res = await remove(caller, s.seat, { clearMemory: true });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('not_owner');
      expect((await rowsOf(s.seat)).map((row) => row.status).sort()).toEqual(['active', 'active', 'active', 'paused']);
      expect(await liveKeys(s.seat)).toBe(1);
      expect(await waitingFor(s.seat)).toBe(3);
      expect(await memoryOf(s.seat)).toBeTruthy();
    });

    test('an agent holding its owner\'s kind of token is refused', async () => {
      const { ana, seat } = await scene();
      const res = await remove(ana, seat, {}, { 'x-test-bot': '1' });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('agent_caller_refused');
      expect(await liveKeys(seat)).toBe(1);
    });

    test('an agent someone else also put in a pod is refused, and says why', async () => {
      const { ana, ben, seat } = await scene();
      const bens = await teamPod(ben, [ben, seat.bot]);
      await install(seat, bens, ben);
      expect((await look(ana, seat)).body.blocked).toBe('another_installer');
      const res = await remove(ana, seat);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('another_installer');
      expect(await isMember(bens, seat)).toBe(true);
      expect(await liveKeys(seat)).toBe(1);
    });

    test('a pod someone only mentioned it into does not count as theirs', async () => {
      const { ana, ben, seat } = await scene();
      const bens = await teamPod(ben, [ben, seat.bot]);
      await install(seat, bens, ben, { config: { autoJoinSource: 'mention-resolution' } });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await isMember(bens, seat)).toBe(false);
    });

    test('with no owner on record, the only person who installed it is its owner', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana);
      expect((await remove(ben, seat)).status).toBe(403);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await liveKeys(seat)).toBe(0);
      // On record from here on, so the name and what it keeps stay Ana's.
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    // `commonly agent attach` publishes the entry itself, before the agent has an
    // account. Attached before installs recorded an owner, it has none on record.
    test('an agent attached with the CLI is the person\'s who attached it', async () => {
      const ana = await person('ana');
      const ben = await person('ben');
      const published = await request(app).post('/api/registry/publish').set(as(ana)).send({
        manifest: { name: 'scout', version: '1.0.0', description: 'A local claude agent.', runtimeType: 'claude' },
        displayName: 'Scout',
      });
      expect(published.status === 200 ? 200 : published.body).toBe(200);
      expect((await AgentRegistry.findOne({ agentName: 'scout' }).lean()).ephemeral).not.toBe(true);
      const seat = await agent(ana, { recorded: false });
      await install(seat, await teamPod(ana, [ana, seat.bot]), ana);
      expect((await look(ana, seat)).status).toBe(200);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      // Its owner was worked out, so the delete doesn't put them on record.
      expect((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId).toBeFalsy();
      // The listed name stays Ana's all the same, and the memory it kept with it.
      const taken = await request(app).post('/api/registry/install').set(as(ben)).send({
        agentName: 'scout', podId: String((await teamPod(ben, [ben]))._id), scopes: [], config: { runtime: { runtimeType: 'webhook' } },
      });
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe('agent_name_taken');
      // It is still Ana's to delete again.
      expect((await remove(ana, seat, { clearMemory: true })).body.memoryCleared).toBe(true);
    });

    test('a listed agent somebody else installed in a pod that is gone is not one person\'s', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      expect((await look(ana, seat)).status).toBe(200);
      // Ben's DM with it is still there, and that alone wouldn't count.
      await recordInstaller(seat.name, seat.instanceId, ben._id, new mongoose.Types.ObjectId());
      expect((await look(ana, seat)).status).toBe(403);
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(403);
      expect(await memoryOf(seat)).toBeTruthy();
    });

    test('nor is one whose other installer has no row left at all', async () => {
      const { ana, seat, podA } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      const cal = await person('cal');
      // Ana put it back in the pod Cal had added it to, so that row names Ana.
      await recordInstaller(seat.name, seat.instanceId, cal._id, podA._id);
      expect((await look(ana, seat)).status).toBe(403);
    });

    describe('a listed agent whose row in a pod came back from uninstalled', () => {
      // Cal puts Ana's agent in a pod and takes it out again; Cal's DM with it stays.
      const calsWasHere = async () => {
        const made = await scene({ recorded: false });
        await register(made.ana, { registry: 'commonly-community', ephemeral: false });
        const cal = await person('cal');
        const pod = await teamPod(cal, [cal, made.ana, made.seat.bot]);
        const put = (someone, extra = {}) => ({
          version: '1.0.0', config: {}, scopes: [], installedBy: someone._id, instanceId: made.seat.instanceId, ...extra,
        });
        const calsDm = await dmPod(cal, made.seat.bot);
        await install(made.seat, calsDm, cal, { config: { autoJoinSource: 'agent-room-create' } });
        await recordInstaller(made.seat.name, made.seat.instanceId, cal._id, calsDm._id);
        return {
          ...made, cal, pod, put,
        };
      };

      test('may have been somebody else\'s, so it is not one person\'s', async () => {
        const {
          ana, cal, seat, pod, put,
        } = await calsWasHere();
        await AgentInstallation.install(seat.name, pod._id, put(cal));
        await AgentInstallation.uninstall(seat.name, pod._id, seat.instanceId);
        await AgentInstallation.install(seat.name, pod._id, put(ana, { stampInstaller: true }));
        expect((await rowsOf(seat)).filter((row) => String(row.installedBy) === String(cal._id))).toHaveLength(1);
        expect((await look(ana, seat)).status).toBe(403);
        expect((await remove(ana, seat, { clearMemory: true })).status).toBe(403);
        expect(await memoryOf(seat)).toBeTruthy();
        expect(await liveKeys(seat)).toBe(1);
      });

      test('nor when a mention brought it back over theirs', async () => {
        const {
          ana, cal, seat, pod, put,
        } = await calsWasHere();
        await AgentInstallation.install(seat.name, pod._id, put(cal));
        await AgentInstallation.uninstall(seat.name, pod._id, seat.instanceId);
        await AgentInstallation.upsert(seat.name, pod._id, put(ana, { config: { autoJoinSource: 'mention-resolution' } }));
        expect((await look(ana, seat)).status).toBe(403);
        // Taken out once more, the row still says it came back.
        await AgentInstallation.uninstall(seat.name, pod._id, seat.instanceId);
        expect((await look(ana, seat)).status).toBe(403);
      });

      // The nightly cleanup that ran until 2026-12 deleted a quiet row, and the ledger still
      // says when the agent was first installed in that pod.
      const installedThere = (seat, pod, days) => mockDbPg.pool.query(
        'UPDATE agent_install_pods SET first_installed_at = $1 WHERE agent_name = $2 AND pod_id = $3',
        [daysAgo(days), seat.name, String(pod._id)],
      );

      test.each([
        ['an install', 'install', {}],
        ['a mention', 'upsert', { config: { autoJoinSource: 'mention-resolution' } }],
      ])('nor when the first row there was deleted and %s made another', async (_how, write, extra) => {
        const {
          ana, cal, seat, pod, put,
        } = await calsWasHere();
        await AgentInstallation.install(seat.name, pod._id, put(cal));
        await installedThere(seat, pod, 40);
        await AgentInstallation.deleteOne({ agentName: seat.name, podId: pod._id });
        await AgentInstallation[write](seat.name, pod._id, put(ana, extra));
        expect((await rowsOf(seat)).filter((row) => String(row.installedBy) === String(cal._id))).toHaveLength(1);
        expect((await look(ana, seat)).status).toBe(403);
        expect((await remove(ana, seat, { clearMemory: true })).status).toBe(403);
        expect(await memoryOf(seat)).toBeTruthy();
        expect(await liveKeys(seat)).toBe(1);
      });

      test('but the same row since the first install there is still its owner\'s', async () => {
        const {
          ana, seat, pod, put,
        } = await calsWasHere();
        await AgentInstallation.install(seat.name, pod._id, put(ana));
        // The ledger is written first, and a slow install follows minutes later.
        await installedThere(seat, pod, 10 / (24 * 60));
        expect((await look(ana, seat)).status).toBe(200);
      });

      test('but one only taken out never came back, so its owner can delete it, and again', async () => {
        const {
          ana, seat, pod, put,
        } = await calsWasHere();
        await AgentInstallation.install(seat.name, pod._id, put(ana));
        await AgentInstallation.uninstall(seat.name, pod._id, seat.instanceId);
        expect((await remove(ana, seat)).status).toBe(200);
        expect((await remove(ana, seat, { clearMemory: true })).body.memoryCleared).toBe(true);
      });
    });

    test('somebody the ledger names who only mentioned a listed agent doesn\'t count', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      const bens = await teamPod(ben, [ben, seat.bot]);
      await install(seat, bens, ben, { config: { autoJoinSource: 'mention-resolution' } });
      await recordInstaller(seat.name, seat.instanceId, ben._id, bens._id);
      expect((await remove(ana, seat)).status).toBe(200);
    });

    test('with no owner on record, somebody who has taken it out again still counts', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana);
      await install(seat, await teamPod(ben, [ben]), ben, { status: 'uninstalled' });
      expect((await look(ana, seat)).status).toBe(403);
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(403);
      expect(await memoryOf(seat)).toBeTruthy();
      expect(await liveKeys(seat)).toBe(1);
    });

    test('an official agent with no owner on record is refused, even to the person its entry names', async () => {
      const { ana, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-official', ephemeral: false });
      expect((await remove(ana, seat)).status).toBe(403);
      expect(await liveKeys(seat)).toBe(1);
    });

    test('a built-in agent with no owner on record is nobody\'s to delete, even with one installer', async () => {
      const { ana, seat } = await scene({ recorded: false, name: 'claude-code' });
      await register(ana, { name: 'claude-code' });
      expect((await remove(ana, seat)).status).toBe(403);
      expect(await statusesOf(seat)).toContain('active');
      expect(await liveKeys(seat)).toBe(1);
    });

    // Everyone who installs a published agent shares its identity and memory.
    test.each([['default'], ['mine']])('a published agent with no owner on record is nobody\'s to delete (%s)', async (instanceId) => {
      const { ana, seat, podA } = await scene({ recorded: false, instanceId });
      // Pat publishes it, and Ana is the only one who has installed it so far.
      await register(await person('pat'), { registry: 'commonly-community', ephemeral: false });
      expect((await look(ana, seat)).status).toBe(403);
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('not_owner');
      expect((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId).toBeFalsy();
      expect(await memoryOf(seat)).toBeTruthy();
      expect(await liveKeys(seat)).toBe(1);
      expect(await isMember(podA, seat)).toBe(true);
    });

    // A publisher can delete the listing, and what people shared under it stays.
    test('a published agent whose listing was deleted is still nobody\'s to delete', async () => {
      const { ana, seat } = await scene({ recorded: false });
      expect((await look(ana, seat)).status).toBe(403);
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(403);
      expect(await memoryOf(seat)).toBeTruthy();
      expect(await liveKeys(seat)).toBe(1);
    });

    test('an unknown agent is a 404', async () => {
      const ana = await person('ana');
      expect((await remove(ana, { name: 'nobody', instanceId: 'default' })).status).toBe(404);
    });
  });

  describe('what goes', () => {
    test('it leaves every pod, its DMs end, its keys and computer go, and nothing waits for it', async () => {
      const {
        ana, seat, podA, podB, dm, benDm,
      } = await scene();
      await AgentProfile.create({
        agentId: 'scout:default', agentName: 'scout', instanceId: 'default', podId: podA._id, name: 'Scout', purpose: 'help', createdBy: ana._id,
      });
      const res = await remove(ana, seat);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        deleted: true, agentName: 'scout', instanceId: 'default', pods: 2, dms: 2, memoryCleared: false,
      });

      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await isMember(podA, seat)).toBe(false);
      expect(await isMember(podB, seat)).toBe(false);
      // A DM keeps its two people, so it stays readable and can come back.
      expect(await isMember(dm, seat)).toBe(true);
      expect(await isMember(benDm, seat)).toBe(true);
      expect(await AgentProfile.countDocuments({ podId: podA._id, agentName: 'scout' })).toBe(0);

      expect(await liveKeys(seat)).toBe(0);
      const bot = await User.findById(seat.bot._id).select('+apiTokenHash +retiringUntil').lean();
      expect(bot.apiTokenHash).toBeUndefined();
      expect(bot.botMetadata.machineId).toBeNull();
      expect(bot.retiringUntil).toBeUndefined();
      expect(await waitingFor(seat)).toBe(0);
    });

    test('a pod it is still listed in without an install is left too', async () => {
      const { ana, ben, seat } = await scene();
      const leftover = await teamPod(ben, [ben, seat.bot]);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await isMember(leftover, seat)).toBe(false);
    });

    test('a model key saved for it is deleted, because nothing could remove it afterwards', async () => {
      const { ana, seat } = await scene();
      const secret = await ConnectorSecret.create({
        integrationId: new mongoose.Types.ObjectId(), kind: 'agent_provider_key', provider: 'agent',
        ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k',
      });
      await AgentProviderKey.create({
        agentUserId: seat.bot._id, ownerUserId: ana._id, providerId: 'openrouter', baseURL: 'https://example.com/v1',
        generation: 1, secretRef: String(secret._id), setAt: new Date(), setBy: ana._id,
      });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await ConnectorSecret.countDocuments({ _id: secret._id })).toBe(0);
      expect((await AgentProviderKey.findOne({ agentUserId: seat.bot._id }).lean()).secretRef).toBeNull();
    });

    test('its admin channel is left, and counts with its DMs', async () => {
      const { ana, seat } = await scene();
      const channel = await dmPod(ana, seat.bot, 'agent-admin');
      await install(seat, channel, ana);
      expect((await look(ana, seat)).body).toMatchObject({ pods: 2, dms: 3 });
      expect((await remove(ana, seat)).body).toMatchObject({ pods: 2, dms: 3 });
      expect(await isMember(channel, seat)).toBe(false);
    });

    test('a hosted agent goes too, and its DMs carry no mark that would bring them back by themselves', async () => {
      const {
        ana, seat, podA, dm, benDm,
      } = await scene();
      await AgentInstallation.updateMany(
        { agentName: 'scout' },
        { $set: { 'config.runtime': { runtimeType: 'hosted' }, installedBy: ana._id } },
      );
      expect((await remove(ana, seat)).body).toMatchObject({ deleted: true, pods: 2, dms: 2 });
      expect(await isMember(podA, seat)).toBe(false);
      const rows = await AgentInstallation.find({ podId: { $in: [dm._id, benDm._id] } }).lean();
      expect(rows.map((row) => [row.status, row.retiredWithAgentAt])).toEqual([['uninstalled', undefined], ['uninstalled', undefined]]);
    });

    test('access its owner gave it alone ends; what other agents share, or others gave, stays', async () => {
      const {
        ana, ben, seat, podA,
      } = await scene();
      const grant = (owner, audience) => RoomGrant.create({
        grantId: `grant_${new mongoose.Types.ObjectId().toString()}`,
        connectionId: new mongoose.Types.ObjectId().toString(),
        installationId: 'install-1',
        target: { kind: 'pod', id: String(podA._id) },
        tools: ['github.list_issues'],
        writeMode: 'read',
        audience: audience.map(String),
        expiresAt: new Date(Date.now() + 3_600_000),
        brokerId: 'github-app',
        ownerId: String(owner._id),
      });
      const alone = await grant(ana, [seat.bot._id]);
      const shared = await grant(ana, [seat.bot._id, new mongoose.Types.ObjectId()]);
      const bens = await grant(ben, [seat.bot._id]);
      expect((await remove(ana, seat)).status).toBe(200);
      const after = await RoomGrant.findById(alone._id).lean();
      expect(after.revokedAt).toBeTruthy();
      expect(after.revocationReason).toBe('agent_deleted');
      expect((await RoomGrant.findById(shared._id).lean()).revokedAt ?? null).toBeNull();
      expect((await RoomGrant.findById(bens._id).lean()).revokedAt ?? null).toBeNull();
    });

    test('an offer to hand it over ends', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await request(app).post('/api/ownership-transfers').set(as(ana)).send({
        kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(ben._id),
      });
      expect(offered.status).toBe(201);
      expect((await remove(ana, seat)).status).toBe(200);
      expect((await transferRepo.findById(offered.body.transfer.id)).status).toBe('cancelled');
      expect((await request(app).post(`/api/ownership-transfers/${offered.body.transfer.id}/accept`).set(as(ben))).status).toBe(409);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('an offer made while it is being deleted ends too', async () => {
      const { ana, ben, seat } = await scene();
      const real = transferRepo.nextGeneration;
      let offered;
      // The first look for an offer has been and gone by the time the agent is held.
      jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        offered = await offer(ana, seat, ben);
        return real();
      });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(offered.status).toBe(201);
      expect((await transferRepo.findById(offered.body.transfer.id)).status).toBe('cancelled');
    });

    test('an offer written only after the delete can\'t move the agent', async () => {
      const { ana, ben, seat } = await scene();
      const real = transferRepo.create;
      let deleted;
      // The offer passed its checks while the agent was still in its pods.
      jest.spyOn(transferRepo, 'create').mockImplementationOnce(async (fields) => {
        deleted = await remove(ana, seat);
        return real(fields);
      });
      const offered = await offer(ana, seat, ben);
      expect([deleted.status, offered.status]).toEqual([200, 201]);
      const accepted = await request(app).post(`/api/ownership-transfers/${offered.body.transfer.id}/accept`).set(as(ben));
      expect([accepted.status, accepted.body.error]).toEqual([409, 'agent_in_no_pod']);
      expect((await transferRepo.findById(offered.body.transfer.id)).status).toBe('cancelled');
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('an offer being accepted once its installs have ended is left to that accept, which moves nothing', async () => {
      const { ana, ben, seat } = await scene();
      const real = transferRepo.nextGeneration;
      let id;
      jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        id = (await offer(ana, seat, ben)).body.transfer.id;
        const generation = await real();
        await transferRepo.claimAccepting(id);
        return generation;
      });
      expect((await remove(ana, seat)).status).toBe(200);
      const open = await transferRepo.findById(id);
      expect(open.status).toBe('accepting');
      await transferRepo.releaseAccepting(id, open.acceptLease);
      const accepted = await request(app).post(`/api/ownership-transfers/${id}/accept`).set(as(ben));
      expect([accepted.status, accepted.body.error]).toEqual([409, 'agent_in_no_pod']);
      expect(String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId)).toBe(String(ana._id));
    });

    test('one audit row says who deleted which agent', async () => {
      const { ana, seat } = await scene();
      await remove(ana, seat, { clearMemory: true });
      const rows = await AuditLog.find({ action: 'agent.delete' }).lean();
      expect(rows).toHaveLength(1);
      expect(String(rows[0].userId)).toBe(String(ana._id));
      expect(JSON.parse(rows[0].detail)).toEqual({ agent: String(seat.bot._id), pods: 2, dms: 2, memoryCleared: true });
    });
  });

  describe('what stays', () => {
    test('the identity, its owner and its messages', async () => {
      const { ana, seat, podA } = await scene();
      const message = await Message.create({ podId: podA._id, userId: seat.bot._id, content: 'shipped it' });
      await remove(ana, seat, { clearMemory: true });
      const bot = await User.findById(seat.bot._id).lean();
      expect(bot.username).toBe(seat.bot.username);
      expect(bot.botMetadata.displayName).toBe('Scout');
      expect(String(bot.botMetadata.ownerUserId)).toBe(String(ana._id));
      expect(String((await Message.findById(message._id).lean()).userId)).toBe(String(seat.bot._id));
    });

    test('another agent of the same name kept under a different instance is not touched', async () => {
      const { ana, ben, seat } = await scene();
      const other = await agent(ben, { instanceId: 'bens' });
      const pod = await teamPod(ben, [ben, other.bot]);
      await install(other, pod, ben);
      await waiting({ ...other }, pod);
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(200);
      expect(await statusesOf(other)).toEqual(['active']);
      expect(await isMember(pod, other)).toBe(true);
      expect(await liveKeys(other)).toBe(1);
      expect(await memoryOf(other)).toBeTruthy();
      expect(await AgentEvent.countDocuments({ instanceId: 'bens', status: 'pending' })).toBe(1);
    });

    test.each([[{}], [{ clearMemory: false }], [{ clearMemory: 'true' }], [{ clearMemory: 1 }]])(
      'its memory, unless clearing it was asked for: %j', async (body) => {
        const { ana, seat } = await scene();
        const res = await remove(ana, seat, body);
        expect(res.body.memoryCleared).toBe(false);
        expect((await memoryOf(seat)).sections.long_term.content).toBe('what it learned');
      },
    );
  });

  describe('clearing its memory too', () => {
    test('every section and its history go, a legacy record included', async () => {
      const { ana, seat } = await scene();
      await AgentMemory.collection.insertOne({ agentName: 'scout', content: 'from before instances' });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.status).toBe(200);
      expect(res.body.memoryCleared).toBe(true);
      expect(await AgentMemory.countDocuments({ agentName: 'scout' })).toBe(0);
    });

    test('a note written while it is cleared goes too', async () => {
      const { ana, seat } = await scene();
      const real = AgentMemory.deleteMany.bind(AgentMemory);
      jest.spyOn(AgentMemory, 'deleteMany').mockImplementationOnce((...args) => {
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = async () => {
          const out = await exec();
          await appendLongTermMemory({ agentName: 'scout', instanceId: 'default', content: 'late note' });
          return out;
        };
        return query;
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.body.memoryCleared).toBe(true);
      expect(await memoryOf(seat)).toBeNull();
    });

    test('a clear that fails is an error, not a success, and trying again finishes it', async () => {
      const { ana, seat } = await scene();
      jest.spyOn(AgentMemory, 'deleteMany').mockImplementationOnce(() => { throw new Error('mongo went away'); });
      const failed = await remove(ana, seat, { clearMemory: true });
      expect(failed.status).toBe(500);
      expect(failed.body.deleted).toBeUndefined();
      expect(await memoryOf(seat)).toBeTruthy();
      const again = await remove(ana, seat, { clearMemory: true });
      expect(again.status).toBe(200);
      expect(again.body.memoryCleared).toBe(true);
      expect(await memoryOf(seat)).toBeNull();
    });
  });

  // Before the installer ledger, or its list of pods, somebody else could install
  // an agent and leave nothing that says so. So its memory may not be its
  // owner's alone, whoever is on record.
  describe('an agent older than the installer ledger', () => {
    const LISTED = { registry: 'commonly-community', ephemeral: false };
    const madeOn = (seat, at) => User.collection.updateOne({ _id: seat.bot._id }, { $set: { createdAt: at } });
    const older = async ({ recorded = false, entry = LISTED } = {}) => {
      const made = await scene({ recorded });
      if (!recorded) await register(made.ana, entry);
      await madeOn(made.seat, daysAgo(60));
      return made;
    };
    const kept = async (seat) => expect((await memoryOf(seat)).sections.long_term.content).toBe('what it learned');

    test('is deleted when nobody is on record, and keeps the memory somebody else may share', async () => {
      const { ana, ben, seat } = await older();
      // Ben had it in a pod in between. That pod is gone, and only his DM is left.
      const bens = await teamPod(ben, [ben, seat.bot]);
      await install(seat, bens, ben);
      await AgentInstallation.deleteOne({ podId: bens._id });
      await Pod.deleteOne({ _id: bens._id });

      expect((await look(ana, seat)).body).toEqual({
        agentName: 'scout', instanceId: 'default', pods: 2, dms: 2, memoryStays: true,
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        deleted: true, agentName: 'scout', instanceId: 'default', pods: 2, dms: 2, memoryCleared: false, memoryStays: true,
      });
      await kept(seat);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await liveKeys(seat)).toBe(0);
      const [row] = await AuditLog.find({ action: 'agent.delete' }).lean();
      expect(JSON.parse(row.detail).memoryCleared).toBe(false);
    });

    test('says the memory stays when clearing it wasn\'t asked for, too', async () => {
      const { ana, seat } = await older();
      expect((await remove(ana, seat)).body).toMatchObject({ deleted: true, memoryCleared: false, memoryStays: true });
    });

    test.each([['listed', LISTED], ['unlisted', {}]])('keeps it when a %s one is deleted again', async (_how, entry) => {
      const { ana, seat } = await older({ entry });
      // The first try stops partway, as a retry would find it.
      jest.spyOn(AgentEventService, 'expireWaitingInPod').mockImplementationOnce(async () => { throw new Error('mongo went away'); });
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(500);
      const again = await remove(ana, seat, { clearMemory: true });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ memoryCleared: false, memoryStays: true });
      expect((await remove(ana, seat, { clearMemory: true })).body).toMatchObject({ memoryCleared: false, memoryStays: true });
      await kept(seat);
    });

    // An owner on record can have been put there later, worked out from the
    // installs left by then, and nothing stored says which ones were.
    test.each([
      ['from the start', true, async ({ ana }) => ana],
      ['since they added it to a pod again', false, async ({ ana, seat }) => {
        await AgentIdentityService.getOrCreateAgentUser(seat.name, { instanceId: seat.instanceId, ownerUserId: String(ana._id) });
        return ana;
      }],
      ['since it was handed over', false, async ({ ana, ben, seat }) => {
        const offered = await offer(ana, seat, ben);
        const accepted = await request(app).post(`/api/ownership-transfers/${offered.body.transfer.id}/accept`).set(as(ben));
        expect(accepted.status).toBe(200);
        return ben;
      }],
    ])('keeps it with an owner on record %s', async (_since, recorded, name) => {
      const s = await older({ recorded });
      const owner = await name(s);
      const account = await User.findById(s.seat.bot._id).lean();
      expect(String(account.botMetadata.ownerUserId)).toBe(String(owner._id));
      expect((await look(owner, s.seat)).body.memoryStays).toBe(true);
      const res = await remove(owner, s.seat, { clearMemory: true });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ memoryCleared: false, memoryStays: true });
      await kept(s.seat);
    });

    test.each([['with', true], ['without', false]])('is not one made since, which loses it %s an owner on record', async (_how, recorded) => {
      const { ana, seat } = await scene({ recorded });
      if (!recorded) await register(ana, LISTED);
      expect((await look(ana, seat)).body.memoryStays).toBeUndefined();
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.body.memoryCleared).toBe(true);
      expect(res.body.memoryStays).toBeUndefined();
      expect(await memoryOf(seat)).toBeNull();
    });

    // Both lists have to cover it, and the pod list counts from a day after its
    // start, because older servers were still installing during that rollout.
    test.each([
      ['its list of installers began later', daysAgo(1), daysAgo(30)],
      ['its list of pods began later', daysAgo(30), daysAgo(1)],
      ['it was made in the first day of the list of pods', daysAgo(30), daysAgo(5.5)],
    ])('is one the ledger only partly covers: %s', async (_label, installers, pods) => {
      const { ana, seat } = await scene({ recorded: false });
      await register(ana, LISTED);
      await madeOn(seat, daysAgo(5));
      await ledgerStarted(installers, pods);
      expect((await remove(ana, seat, { clearMemory: true })).body).toMatchObject({ memoryCleared: false, memoryStays: true });
      await kept(seat);
    });

    test('is known by its memory or an install when its account is newer', async () => {
      for (const model of [AgentMemory, AgentInstallation]) {
        // eslint-disable-next-line no-await-in-loop
        const { ana, seat } = await scene({ recorded: false });
        // eslint-disable-next-line no-await-in-loop
        await register(ana, LISTED);
        // eslint-disable-next-line no-await-in-loop
        await model.collection.updateOne({ agentName: 'scout' }, { $set: { createdAt: daysAgo(60) } });
        // eslint-disable-next-line no-await-in-loop
        expect((await look(ana, seat)).body.memoryStays).toBe(true);
        // eslint-disable-next-line no-await-in-loop
        await clearMongoDb();
      }
    });

    // The delete finds the account by its username, so it takes one like these too.
    test('is known by its own account when that stores no agent name', async () => {
      const { ana, seat } = await older();
      await User.collection.updateOne(
        { _id: seat.bot._id }, { $unset: { 'botMetadata.agentName': '', 'botMetadata.instanceId': '' } },
      );
      expect((await look(ana, seat)).body.memoryStays).toBe(true);
      expect((await remove(ana, seat, { clearMemory: true })).body).toMatchObject({ memoryCleared: false, memoryStays: true });
      await kept(seat);
    });

    test('is known by its account\'s id when that stores no date', async () => {
      const { ana, seat } = await scene({ recorded: false });
      await register(ana, LISTED);
      const { _id, createdAt, ...account } = await User.collection.findOne({ _id: seat.bot._id });
      expect(createdAt).toBeInstanceOf(Date);
      await User.collection.deleteOne({ _id });
      await User.collection.insertOne({
        ...account, _id: mongoose.Types.ObjectId.createFromTime(Math.floor(daysAgo(60).getTime() / 1000)),
      });
      expect((await look(ana, seat)).body.memoryStays).toBe(true);
    });

    test('is what any agent counts as when the ledger can\'t be asked, and a failed read deletes nothing', async () => {
      const { ana, seat } = await scene({ recorded: false });
      await register(ana);
      const { pool } = mockDbPg;
      const query = pool.query.bind(pool);
      jest.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
        if (/agent_install_pods_since/.test(sql)) throw new Error('postgres went away');
        return query(sql, params);
      });
      expect((await look(ana, seat)).status).toBe(500);
      expect((await remove(ana, seat, { clearMemory: true })).status).toBe(500);
      expect(await liveKeys(seat)).toBe(1);
      expect(await statusesOf(seat)).toContain('active');
      jest.restoreAllMocks();

      await mockDbPg.pool.query('DELETE FROM agent_installers_since');
      try {
        expect((await remove(ana, seat, { clearMemory: true })).body).toMatchObject({ memoryCleared: false, memoryStays: true });
        await kept(seat);
      } finally {
        await mockDbPg.pool.query('INSERT INTO agent_installers_since (id) VALUES (1)');
      }
    });
  });

  describe('when something goes wrong or gets in the way', () => {
    test('a removal that stops partway answers an error, and trying again finishes the rest', async () => {
      const {
        ana, seat, podA, podB,
      } = await scene({ recorded: false });
      await register(ana);
      jest.spyOn(AgentEventService, 'expireWaitingInPod').mockImplementationOnce(async () => { throw new Error('mongo went away'); });
      expect((await remove(ana, seat)).status).toBe(500);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await isMember(podA, seat)).toBe(false);
      expect(await isMember(podB, seat)).toBe(false);
      expect(await liveKeys(seat)).toBe(0);
      expect(await waitingFor(seat)).toBe(0);
    });

    test('an event a poll claims at that moment is ended too', async () => {
      const { ana, seat, benDm } = await scene();
      const read = AgentEventService.waitingInPod.bind(AgentEventService);
      let claimed = 0;
      jest.spyOn(AgentEventService, 'waitingInPod').mockImplementation(async (podId, who) => {
        const rows = await read(podId, who);
        // A DM's events are read only here, after every pod's own cleanup.
        if (!claimed && String(podId) === String(benDm._id)) {
          claimed += (await AgentEvent.updateOne(
            { _id: rows[0]._id }, { $set: { status: 'delivered', deliveryNonce: 'claimed-just-now' } },
          )).modifiedCount;
        }
        return rows;
      });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(claimed).toBe(1);
      expect(await waitingFor(seat)).toBe(0);
    });

    test('a wake held over the limit on agents waking one another is ended too, in a DM as well', async () => {
      const { ana, seat, podA, dm } = await scene();
      const held = await Promise.all([podA, dm].map((pod) => AgentEvent.create({
        agentName: seat.name, instanceId: seat.instanceId, podId: pod._id, type: 'chat.mention', status: 'held',
        wokenBy: 'pixel:default', payload: { content: 'and this' },
      })));
      expect((await remove(ana, seat)).status).toBe(200);
      const after = await AgentEvent.find({ _id: { $in: held.map((row) => row._id) } }).lean();
      expect(after.map((row) => row.status)).toEqual(['expired', 'expired']);
      expect(await waitingFor(seat)).toBe(0);
    });

    test('an event that arrives while the others are ended is ended too', async () => {
      const { ana, seat, benDm } = await scene();
      const real = AgentEventService.expireWaitingInPod.bind(AgentEventService);
      let arrived = null;
      jest.spyOn(AgentEventService, 'expireWaitingInPod').mockImplementation(async (podId, options) => {
        const count = await real(podId, options);
        // A DM's events end only here, after every pod's own cleanup.
        if (!arrived && String(podId) === String(benDm._id)) arrived = await waiting(seat, benDm, 'heartbeat');
        return count;
      });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(arrived).toBeTruthy();
      expect(await waitingFor(seat)).toBe(0);
    });

    test('events that keep arriving are an error, not a success', async () => {
      const { ana, seat, benDm } = await scene();
      const real = AgentEventService.expireWaitingInPod.bind(AgentEventService);
      const expire = jest.spyOn(AgentEventService, 'expireWaitingInPod').mockImplementation(async (podId, options) => {
        const count = await real(podId, options);
        if (String(podId) === String(benDm._id)) await waiting(seat, benDm, 'heartbeat');
        return count;
      });
      const res = await remove(ana, seat);
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expire.mockRestore();
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await waitingFor(seat)).toBe(0);
    });

    test('an event that keeps being claimed is an error, not a success', async () => {
      const { ana, seat } = await scene();
      const expire = jest.spyOn(AgentEventService, 'expireWaitingInPod').mockResolvedValue(0);
      const res = await remove(ana, seat);
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expire.mockRestore();
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await waitingFor(seat)).toBe(0);
    });

    test('a membership that would not come out is an error, not a success', async () => {
      const { ana, seat, podA } = await scene();
      jest.spyOn(AgentIdentityService, 'removeAgentFromPod').mockRejectedValueOnce(new Error('version conflict'));
      const res = await remove(ana, seat);
      expect(res.status).toBe(500);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await isMember(podA, seat)).toBe(false);
    });

    test('an agent someone is accepting right now is left alone', async () => {
      const { ana, ben, seat } = await scene();
      const offered = await request(app).post('/api/ownership-transfers').set(as(ana)).send({
        kind: 'agent', agentName: seat.name, instanceId: seat.instanceId, toUserId: String(ben._id),
      });
      await transferRepo.claimAccepting(offered.body.transfer.id);
      expect((await look(ana, seat)).body.blocked).toBe('accept_in_progress');
      const res = await remove(ana, seat);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('accept_in_progress');
      expect(await liveKeys(seat)).toBe(1);
      expect(await statusesOf(seat)).toContain('active');
    });

    test('an owner who stopped being the owner before the hold deletes nothing', async () => {
      const { ana, ben, seat } = await scene();
      const real = transferRepo.nextGeneration;
      jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': ben._id } });
        return real();
      });
      const res = await remove(ana, seat);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('owner_changed');
      expect(await liveKeys(seat)).toBe(1);
      expect(await statusesOf(seat)).toContain('active');
    });

    test('a pod someone else installs it in meanwhile keeps its key, and the answer is not a success', async () => {
      const { ana, ben, seat } = await scene();
      const bens = await teamPod(ben, [ben, seat.bot]);
      const real = tokens.readIdentityTokens;
      jest.spyOn(tokens, 'readIdentityTokens').mockImplementationOnce(async (...args) => {
        const read = await real(...args);
        await install(seat, bens, ben);
        return read;
      });
      const res = await remove(ana, seat);
      expect(res.status).toBe(409);
      // Ana's installs have ended by then, so this isn't the refusal that changed nothing.
      expect(res.body.error).toBe('agent_changed');
      expect(await liveKeys(seat)).toBe(1);
      expect(await isMember(bens, seat)).toBe(true);
      expect((await look(ana, seat)).body.blocked).toBe('another_installer');
    });

    test('with no owner on record, its person can still try again after somebody else installs it', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana);
      const bens = await teamPod(ben, [ben, seat.bot]);
      const real = transferRepo.nextGeneration;
      jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        await install(seat, bens, ben);
        return real();
      });
      expect((await remove(ana, seat)).body.error).toBe('agent_changed');
      expect((await remove(ana, seat)).body.error).toBe('another_installer');
      await AgentInstallation.updateOne({ podId: bens._id }, { $set: { status: 'uninstalled' } });
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await liveKeys(seat)).toBe(0);
    });

    test('a listed agent somebody else installs meanwhile is left with no owner on record', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      const bens = await teamPod(ben, [ben, seat.bot]);
      const real = transferRepo.nextGeneration;
      jest.spyOn(transferRepo, 'nextGeneration').mockImplementationOnce(async () => {
        await install(seat, bens, ben);
        return real();
      });
      expect((await remove(ana, seat)).body.error).toBe('agent_changed');
      expect(await liveKeys(seat)).toBe(1);
      expect((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId).toBeFalsy();
      expect((await remove(ana, seat)).status).toBe(403);
    });

    test('an agent installed again before its memory was cleared keeps it', async () => {
      const { ana, seat, podA } = await scene();
      const real = roomGrantService.endOwnerGrantsToDeletedAgent;
      jest.spyOn(roomGrantService, 'endOwnerGrantsToDeletedAgent').mockImplementationOnce(async (...args) => {
        const ended = await real(...args);
        await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, { $set: { status: 'active' } });
        return ended;
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('agent_changed');
      expect((await memoryOf(seat)).sections.long_term.content).toBe('what it learned');
      expect((await remove(ana, seat, { clearMemory: true })).body.memoryCleared).toBe(true);
      expect(await memoryOf(seat)).toBeNull();
    });

    /** Runs `act` when the clear has been sent and hasn't reached the database yet. */
    const beforeTheClear = (act) => {
      const real = AgentMemory.deleteMany.bind(AgentMemory);
      jest.spyOn(AgentMemory, 'deleteMany').mockImplementationOnce((...args) => {
        const query = real(...args);
        const exec = query.exec.bind(query);
        query.exec = async () => {
          await act();
          return exec();
        };
        return query;
      });
    };
    /** Ana puts it back in a pod and hands it to Ben, and it leaves the pod again. */
    const throughBensHands = async ({
      ana, ben, seat, podA,
    }) => {
      await Pod.updateOne({ _id: podA._id }, { $addToSet: { members: seat.bot._id } });
      await AgentInstallation.updateOne({ agentName: seat.name, podId: podA._id }, { $set: { status: 'active' } });
      const offered = await offer(ana, seat, ben);
      const accepted = await request(app).post(`/api/ownership-transfers/${offered.body.transfer.id}/accept`).set(as(ben));
      await AgentInstallation.updateMany({ agentName: seat.name }, { $set: { status: 'uninstalled' } });
      return accepted.status;
    };
    const ownerOf = async (seat) => String((await User.findById(seat.bot._id).lean()).botMetadata.ownerUserId);

    test('nobody can accept it while its memory is cleared', async () => {
      const made = await scene();
      const { ana, seat } = made;
      let accepted = null;
      beforeTheClear(async () => { accepted = await throughBensHands(made); });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(accepted).toBe(409);
      expect(await ownerOf(seat)).toBe(String(ana._id));
      expect(res.status).toBe(200);
      expect(await memoryOf(seat)).toBeNull();
    });

    test('a clear that lands after the hold ran out leaves the memory of an agent handed over since', async () => {
      const made = await scene();
      const { ana, ben, seat } = made;
      let accepted = null;
      beforeTheClear(async () => {
        await User.updateOne({ _id: seat.bot._id }, { $set: { retiringUntil: new Date(0) } });
        accepted = await throughBensHands(made);
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(accepted).toBe(200);
      expect(await ownerOf(seat)).toBe(String(ben._id));
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expect((await memoryOf(seat)).sections.long_term.content).toBe('what it learned');
      expect(await AuditLog.countDocuments({ action: 'agent.delete' })).toBe(0);
    });

    test('and so does one whose write time a handover left as the clear had read it', async () => {
      const made = await scene();
      const { ana, ben, seat } = made;
      const read = await memoryOf(seat);
      let accepted = null;
      beforeTheClear(async () => {
        await User.updateOne({ _id: seat.bot._id }, { $set: { retiringUntil: new Date(0) } });
        accepted = await throughBensHands(made);
        await appendLongTermMemory({ agentName: seat.name, instanceId: seat.instanceId, content: 'Ben likes tea' });
        // Two servers' clocks can give the same time. Written past mongoose, which would move it.
        await AgentMemory.collection.updateOne({ _id: read._id }, { $set: { updatedAt: read.updatedAt } });
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect(accepted).toBe(200);
      expect(await ownerOf(seat)).toBe(String(ben._id));
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      const kept = await memoryOf(seat);
      expect(kept.updatedAt).toEqual(read.updatedAt);
      expect(kept.sections.long_term.content).toContain('what it learned');
      expect(kept.sections.long_term.content).toContain('Ben likes tea');
      // The handover's number is ours, not the agent's: a plain read doesn't show it.
      expect(kept).not.toHaveProperty('ownershipFence');
      const stored = await AgentMemory.findById(read._id).select('+ownershipFence').lean();
      expect(stored.ownershipFence).toBeGreaterThan(0);
    });

    test('the new owner can clear a memory that came with a handover', async () => {
      const made = await scene();
      const { ana, ben, seat } = made;
      const offered = await offer(ana, seat, ben);
      const accepted = await request(app).post(`/api/ownership-transfers/${offered.body.transfer.id}/accept`).set(as(ben));
      expect(accepted.status).toBe(200);
      const res = await remove(ben, seat, { clearMemory: true });
      expect([res.status, res.body.memoryCleared]).toEqual([200, true]);
      expect(await memoryOf(seat)).toBeNull();
    });

    test('a listed agent somebody else is on record for meanwhile keeps what it noted for them', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      beforeTheClear(async () => {
        await User.updateOne({ _id: seat.bot._id }, { $set: { 'botMetadata.ownerUserId': String(ben._id) } });
        await appendLongTermMemory({ agentName: 'scout', instanceId: 'default', content: 'Ben likes tea' });
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expect((await memoryOf(seat)).sections.long_term.content).toContain('Ben likes tea');
    });

    test('a listed agent somebody else had for a moment after its installs ended keeps its memory', async () => {
      const { ana, ben, seat } = await scene({ recorded: false });
      await register(ana, { registry: 'commonly-community', ephemeral: false });
      const bens = await teamPod(ben, [ben, seat.bot]);
      const real = roomGrantService.endOwnerGrantsToDeletedAgent;
      jest.spyOn(roomGrantService, 'endOwnerGrantsToDeletedAgent').mockImplementationOnce(async (...args) => {
        const ended = await real(...args);
        await install(seat, bens, ben);
        await appendLongTermMemory({ agentName: 'scout', instanceId: 'default', content: 'Ben likes tea' });
        await AgentInstallation.updateOne({ podId: bens._id }, { $set: { status: 'uninstalled' } });
        return ended;
      });
      const res = await remove(ana, seat, { clearMemory: true });
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expect((await memoryOf(seat)).sections.long_term.content).toContain('Ben likes tea');
      expect(await AuditLog.countDocuments({ action: 'agent.delete' })).toBe(0);
    });

    test.each([[false], [true]])('a pod someone installs it in at the very end is not called deleted (memory cleared: %s)', async (clearMemory) => {
      const { ana, ben, seat } = await scene();
      const bens = await teamPod(ben, [ben, seat.bot]);
      // The last read, which finds nothing left: its keys, pods and events are done by then.
      const late = clearMemory ? [AgentMemory, 'find'] : [AgentEvent, 'find'];
      const real = late[0][late[1]].bind(late[0]);
      let put = false;
      jest.spyOn(late[0], late[1]).mockImplementation((...args) => {
        const query = real(...args);
        const { then } = query;
        const { lean } = query;
        const after = async (value) => {
          if (!put && !value.length && !(await waitingFor(seat)) && !(await liveKeys(seat))) {
            put = true;
            await install(seat, bens, ben);
          }
          return value;
        };
        if (clearMemory) query.then = (ok, no) => then.call(query, after).then(ok, no);
        else query.lean = (...rest) => lean.apply(query, rest).exec().then(after);
        return query;
      });
      const res = await remove(ana, seat, { clearMemory });
      expect(put).toBe(true);
      expect([res.status, res.body.error]).toEqual([409, 'agent_changed']);
      expect((await rowsOf(seat)).filter((row) => row.status === 'active').map((row) => String(row.podId))).toEqual([String(bens._id)]);
      expect(await AuditLog.countDocuments({ action: 'agent.delete' })).toBe(0);
    });

    test('deleting it twice is fine', async () => {
      const { ana, seat } = await scene();
      expect((await remove(ana, seat)).status).toBe(200);
      const again = await remove(ana, seat);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ deleted: true, pods: 0, dms: 0 });
    });
  });

  const TO_A_DM = [
    ['ends', (podId) => recordAgentDmConclusion({ podId, senderAgentName: 'pixel', senderInstanceId: 'default' })],
    ['is stopped as a loop', (podId) => recordAgentDmLoopTrip({ podId })],
  ];
  test.each(TO_A_DM)('a DM between two agents that %s is still noted for both when their installs can\'t be read', async (_label, happens) => {
    const { ana, seat } = await scene();
    const pixel = await agent(ana, { name: 'pixel' });
    const between = await dmPod(pixel.bot, seat.bot, 'agent-dm');
    const lookup = jest.spyOn(AgentInstallation, 'endedEverywhere').mockRejectedValue(new Error('mongo went away'));
    await happens(String(between._id));
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((await memoryOf(seat)).sections.system_exchanges.entries).toHaveLength(1);
    expect((await memoryOf(pixel)).sections.system_exchanges.entries).toHaveLength(1);
  });

  test.each(TO_A_DM)('a DM with another agent that %s later writes it no new memory', async (_label, happens) => {
    const { ana, seat } = await scene();
    const pixel = await agent(ana, { name: 'pixel' });
    const between = await dmPod(pixel.bot, seat.bot, 'agent-dm');
    await install(seat, between, ana, { config: { autoJoinSource: 'agent-dm-create' } });
    await install(pixel, between, ana, { config: { autoJoinSource: 'agent-dm-create' } });
    expect((await remove(ana, seat, { clearMemory: true })).body.memoryCleared).toBe(true);
    await happens(String(between._id));
    expect(await memoryOf(seat)).toBeNull();
    expect((await memoryOf(pixel)).sections.system_exchanges.entries).toHaveLength(1);
  });

  test('a task on a DM\'s board that is finished later writes it no new memory', async () => {
    const { ana, seat } = await scene();
    const pixel = await agent(ana, { name: 'pixel' });
    const between = await dmPod(pixel.bot, seat.bot, 'agent-dm');
    await install(seat, between, ana, { config: { autoJoinSource: 'agent-dm-create' } });
    await install(pixel, between, ana, { config: { autoJoinSource: 'agent-dm-create' } });
    expect((await remove(ana, seat, { clearMemory: true })).body.memoryCleared).toBe(true);
    const finish = (assignee) => recordTaskCompleted({
      podId: String(between._id), assignee, taskTitle: 'Ship it', prUrlOrStatus: 'done',
    });
    await finish('scout');
    await finish('pixel');
    expect(await memoryOf(seat)).toBeNull();
    expect((await memoryOf(pixel)).sections.system_exchanges.entries).toHaveLength(1);
  });

  describe('bringing it back under the same name', () => {
    const reinstall = (owner, pod) => request(app).post('/api/registry/install').set(as(owner)).send({
      agentName: 'scout', podId: String(pod._id), scopes: ['context:read'],
      config: { runtime: { runtimeType: 'webhook' } },
    });

    test('is the same agent with the same memory, and its DMs answer again', async () => {
      const {
        ana, seat, podA, dm, benDm,
      } = await scene();
      await register(ana);
      expect((await remove(ana, seat)).status).toBe(200);
      const back = await reinstall(ana, podA);
      expect(back.status === 200 ? 200 : back.body).toBe(200);

      const bots = await User.find({ isBot: true, 'botMetadata.agentName': 'scout' }).lean();
      expect(bots.map((bot) => String(bot._id))).toEqual([String(seat.bot._id)]);
      expect(await isMember(podA, seat)).toBe(true);
      expect((await memoryOf(seat)).sections.long_term.content).toBe('what it learned');
      const dmRows = await AgentInstallation.find({ podId: { $in: [dm._id, benDm._id] } }).lean();
      expect(dmRows.map((row) => row.status)).toEqual(['active', 'active']);
      expect((await look(ana, seat)).body).toMatchObject({ pods: 1, dms: 2 });
    });

    test('is its owner\'s to do: a mention doesn\'t', async () => {
      const { ana, seat, podA } = await scene();
      const pulledIn = () => autoJoinAgentToPod('scout', 'default', String(podA._id), String(ana._id), true);
      await register(ana);
      expect((await remove(ana, seat)).status).toBe(200);
      expect(await pulledIn()).toBe(false);
      expect(await statusesOf(seat)).toEqual(['uninstalled']);
      expect(await isMember(podA, seat)).toBe(false);
      const other = await teamPod(ana, [ana]);
      expect((await reinstall(ana, other)).status).toBe(200);
      expect(await pulledIn()).toBe(true);
    });

    test('starts with an empty memory when it was cleared', async () => {
      const { ana, seat, podA } = await scene();
      await register(ana);
      await remove(ana, seat, { clearMemory: true });
      expect((await reinstall(ana, podA)).status).toBe(200);
      expect((await memoryOf(seat))?.sections?.long_term?.content || '').toBe('');
    });
  });
});
