// @ts-nocheck
/**
 * DMService — agent-dm + sharePod tests (Phase 1 of agent collaboration plan).
 *
 * Verifies:
 * - sharePod returns true/false on co-pod-member relationships across
 *   bot/bot, bot/human, human/human pairs and self.
 * - getOrCreateAgentDmRoom creates an agent-dm pod on first call,
 *   returns the same pod on second call regardless of arg order.
 * - Both bot members get an AgentInstallation row (heartbeat off) so
 *   outbound posting works (the e78b5df241 invariant for the new
 *   pod type).
 * - AgentInstallation.upsert is idempotent: re-firing the autoJoin
 *   path on an existing row produces no duplicates and never throws.
 */

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MONGO_BINARY_VERSION, MONGOMS_DOWNLOAD_DIR } = require('../utils/mongoBinaryConfig');

jest.mock('../../models/pg/Pod', () => null);

const DMService = require('../../services/dmService');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');

describe('DMService — agent-dm + sharePod', () => {
  let mongoServer;
  let aria;
  let codex;
  let alice;
  let bob;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create({
      binary: { version: MONGO_BINARY_VERSION, downloadDir: MONGOMS_DOWNLOAD_DIR, skipMD5: true },
      instance: { dbName: 'dm-service-agent-dm-test' },
    });
    await mongoose.connect(mongoServer.getUri());
    await Pod.init();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongoServer) {
      try { await mongoServer.stop(); } catch (_) { /* ignore */ }
    }
  });

  beforeEach(async () => {
    await Promise.all([
      Pod.deleteMany({}),
      User.deleteMany({}),
      AgentInstallation.deleteMany({}),
    ]);
    aria = await User.create({
      username: 'aria-default',
      email: 'aria@agent.local',
      password: 'placeholder',
      isBot: true,
      botMetadata: { agentName: 'aria', instanceId: 'default' },
    });
    codex = await User.create({
      username: 'codex-default',
      email: 'codex@agent.local',
      password: 'placeholder',
      isBot: true,
      botMetadata: { agentName: 'codex', instanceId: 'default' },
    });
    alice = await User.create({
      username: 'alice',
      email: 'alice@example.com',
      password: 'placeholder',
    });
    bob = await User.create({
      username: 'bob',
      email: 'bob@example.com',
      password: 'placeholder',
    });
  });

  describe('sharePod', () => {
    it('returns false when users have no shared pod', async () => {
      const result = await DMService.sharePod(alice._id, bob._id);
      expect(result).toBe(false);
    });

    it('returns true when users share at least one pod', async () => {
      await Pod.create({
        name: 'Backend Tasks',
        type: 'team',
        createdBy: alice._id,
        members: [alice._id, bob._id],
      });
      const result = await DMService.sharePod(alice._id, bob._id);
      expect(result).toBe(true);
    });

    it('returns true for bot↔bot in shared pod', async () => {
      await Pod.create({
        name: 'Demo',
        type: 'team',
        createdBy: alice._id,
        members: [alice._id, aria._id, codex._id],
      });
      const result = await DMService.sharePod(aria._id, codex._id);
      expect(result).toBe(true);
    });

    it('returns true for bot↔human in shared pod', async () => {
      await Pod.create({
        name: 'Demo',
        type: 'team',
        createdBy: alice._id,
        members: [alice._id, aria._id],
      });
      const result = await DMService.sharePod(alice._id, aria._id);
      expect(result).toBe(true);
    });

    it('returns false on self', async () => {
      await Pod.create({
        name: 'Demo',
        type: 'team',
        createdBy: alice._id,
        members: [alice._id],
      });
      const result = await DMService.sharePod(alice._id, alice._id);
      expect(result).toBe(false);
    });
  });

  describe('getOrCreateAgentDmRoom', () => {
    const memberFor = (user) => ({
      userId: user._id,
      isBot: !!user.isBot,
      agentName: user.botMetadata?.agentName,
      instanceId: user.botMetadata?.instanceId,
      displayName: user.botMetadata?.agentName || user.username,
    });

    it('creates a new agent-dm pod on first call', async () => {
      const room = await DMService.getOrCreateAgentDmRoom(
        memberFor(aria),
        memberFor(codex),
      );

      expect(room).toBeDefined();
      expect(room.type).toBe('agent-dm');
      expect(room.joinPolicy).toBe('invite-only');
      const memberIds = room.members.map((m) => m.toString());
      expect(memberIds).toContain(aria._id.toString());
      expect(memberIds).toContain(codex._id.toString());
      expect(memberIds).toHaveLength(2);
    });

    it('idempotent on the unordered pair', async () => {
      const room1 = await DMService.getOrCreateAgentDmRoom(memberFor(aria), memberFor(codex));
      const room2 = await DMService.getOrCreateAgentDmRoom(memberFor(codex), memberFor(aria));
      expect(room1._id.toString()).toBe(room2._id.toString());
      const all = await Pod.find({ type: 'agent-dm' });
      expect(all).toHaveLength(1);
    });

    it('claims a legacy room before creating a room for the same pair', async () => {
      const legacy = await Pod.create({
        name: 'aria ↔ codex',
        type: 'agent-dm',
        joinPolicy: 'invite-only',
        createdBy: aria._id,
        members: [aria._id, codex._id],
      });

      const room = await DMService.getOrCreateAgentDmRoom(memberFor(codex), memberFor(aria));

      expect(room._id.toString()).toBe(legacy._id.toString());
      expect(room.agentDmPairKey).toBe(
        [aria._id.toString(), codex._id.toString()].sort().join(':'),
      );
      expect(await Pod.countDocuments({ type: 'agent-dm' })).toBe(1);
    });

    it('atomically creates one room when callers race on the same pair', async () => {
      const calls = Array.from(
        { length: 16 },
        (_, index) => DMService.getOrCreateAgentDmRoom(
          index % 2 === 0 ? memberFor(aria) : memberFor(codex),
          index % 2 === 0 ? memberFor(codex) : memberFor(aria),
        ),
      );
      const rooms = await Promise.all(calls);

      expect(new Set(rooms.map((room) => room._id.toString())).size).toBe(1);
      const stored = await Pod.find({ type: 'agent-dm' });
      expect(stored).toHaveLength(1);
      expect(stored[0].agentDmPairKey).toBe(
        [aria._id.toString(), codex._id.toString()].sort().join(':'),
      );
    });

    it('creates AgentInstallation rows for both bot members', async () => {
      const room = await DMService.getOrCreateAgentDmRoom(memberFor(aria), memberFor(codex));
      const installs = await AgentInstallation.find({ podId: room._id });
      const names = installs.map((i) => i.agentName).sort();
      expect(names).toEqual(['aria', 'codex']);
      installs.forEach((i) => {
        // heartbeat MUST be off for agent-dm rooms (reactive only).
        expect(i.config.get('heartbeat')).toEqual({ enabled: false });
        expect(i.status).toBe('active');
      });
    });

    it('refuses self-DM', async () => {
      await expect(
        DMService.getOrCreateAgentDmRoom(memberFor(aria), memberFor(aria)),
      ).rejects.toThrow(/distinct/);
    });

    it('names the pod with the ↔ separator', async () => {
      const room = await DMService.getOrCreateAgentDmRoom(memberFor(aria), memberFor(codex));
      expect(room.name).toContain('↔');
      expect(room.name.toLowerCase()).toContain('aria');
      expect(room.name.toLowerCase()).toContain('codex');
    });
  });

  describe('canViewPod', () => {
    const mkPod = (type, members) => Pod.create({
      name: type, type, createdBy: members[0]._id, members: members.map((m) => m._id),
    });
    const sees = (user, pod) => DMService.canViewPod(user._id, pod);

    it('lets a member read any pod type', async () => {
      expect(await sees(alice, await mkPod('team', [alice, bob]))).toBe(true);
      expect(await sees(alice, await mkPod('agent-room', [alice, aria]))).toBe(true);
      expect(await sees(alice, await mkPod('agent-admin', [alice, bob, aria]))).toBe(true);
      expect(await sees(alice, await mkPod('agent-dm', [alice, aria]))).toBe(true);
    });

    it('refuses a non-member of a team pod', async () => {
      expect(await sees(bob, await mkPod('team', [alice]))).toBe(false);
    });

    it('opens two agents\' chat to people in a pod that has both of them', async () => {
      const dm = await mkPod('agent-dm', [aria, codex]);
      await mkPod('team', [alice, aria, codex]);
      expect(await sees(alice, dm)).toBe(true);
      expect(await sees(bob, dm)).toBe(false);
    });

    it('keeps it closed to someone who shares pods with the agents only one at a time', async () => {
      const dm = await mkPod('agent-dm', [aria, codex]);
      await mkPod('team', [alice, aria]);
      expect(await sees(alice, dm)).toBe(false);
      await mkPod('chat', [alice, codex]);
      expect(await sees(alice, dm)).toBe(false);
    });

    it('doesn\'t count a personal pod as the pod that has both', async () => {
      const dm = await mkPod('agent-dm', [aria, codex]);
      await mkPod('agent-admin', [alice, aria, codex]);
      expect(await sees(alice, dm)).toBe(false);
    });

    it('opens it to the recorded owner of either agent, and not to someone who only installed one', async () => {
      const dm = await mkPod('agent-dm', [aria, codex]);
      await User.updateOne({ _id: codex._id }, { 'botMetadata.ownerUserId': alice._id });
      await AgentInstallation.create({
        agentName: 'aria', instanceId: 'default', podId: dm._id, version: '1.0.0', installedBy: bob._id,
      });
      expect(await sees(alice, dm)).toBe(true);
      expect(await sees(bob, dm)).toBe(false);
    });

    it('keeps an agent-dm with a person in it to its members, the agent\'s owner included', async () => {
      const dm = await mkPod('agent-dm', [bob, aria]);
      await User.updateOne({ _id: aria._id }, { 'botMetadata.ownerUserId': alice._id });
      await mkPod('team', [alice, bob, aria]);
      expect(await sees(alice, dm)).toBe(false);
      expect(await sees(bob, dm)).toBe(true);
    });

    it('keeps an agent-dm that isn\'t two agents with accounts to its members', async () => {
      const third = await User.create({
        username: 'erin-default', email: 'erin@agent.local', password: 'placeholder', isBot: true,
        botMetadata: { agentName: 'erin', instanceId: 'default' },
      });
      await User.updateOne({ _id: aria._id }, { 'botMetadata.ownerUserId': alice._id });
      await mkPod('team', [alice, aria, codex, third]);
      expect(await sees(alice, { type: 'agent-dm', members: [aria._id] })).toBe(false);
      expect(await sees(alice, { type: 'agent-dm', members: [aria._id, codex._id, third._id] })).toBe(false);
      expect(await sees(alice, { type: 'agent-dm', members: [aria._id, new mongoose.Types.ObjectId()] })).toBe(false);
      expect(await sees(alice, { type: 'agent-dm', members: [aria, codex] })).toBe(true);
    });

    it('gives an agent no more than its own pods', async () => {
      const dave = await User.create({
        username: 'dave-default', email: 'dave@agent.local', password: 'placeholder', isBot: true,
        botMetadata: { agentName: 'dave', instanceId: 'default' },
      });
      const dm = await mkPod('agent-dm', [aria, codex]);
      await mkPod('team', [dave, aria, codex]);
      expect(await sees(dave, dm)).toBe(false);
    });

    it('keeps agent-room and agent-admin to their members', async () => {
      await mkPod('team', [alice, bob, aria]);
      expect(await sees(alice, await mkPod('agent-room', [aria, bob]))).toBe(false);
      expect(await sees(alice, await mkPod('agent-admin', [aria, bob]))).toBe(false);
    });

    it('lets an admin read shared pods, and personal ones only as anyone else could', async () => {
      const team = await mkPod('team', [alice]);
      const room = await mkPod('agent-room', [aria, alice]);
      const ops = await mkPod('agent-admin', [aria, alice]);
      const dm = await mkPod('agent-dm', [aria, codex]);
      await User.updateOne({ _id: bob._id }, { role: 'admin' });
      expect(await sees(bob, team)).toBe(true);
      expect(await sees(bob, room)).toBe(false);
      expect(await sees(bob, ops)).toBe(false);
      expect(await sees(bob, dm)).toBe(false);
      await mkPod('team', [bob, aria, codex]);
      expect(await sees(bob, dm)).toBe(true);
    });

    it('lets in only members when the pod was loaded without its type', async () => {
      await User.updateOne({ _id: bob._id }, { role: 'admin' });
      expect(await sees(bob, { members: [alice._id] })).toBe(false);
      expect(await sees(alice, { members: [alice._id] })).toBe(true);
    });
  });

  // The listing set feeds the post feed, post search and followed threads. It
  // must admit exactly what canViewPod admits EXCEPT canViewPod's admin read,
  // which listing surfaces do not get. This world exercises each canViewPod
  // branch.
  describe('listPodIdsForListing (canViewPod minus the admin read)', () => {
    let pods;
    let carol;
    let dave;
    let erin;

    beforeEach(async () => {
      erin = await User.create({ username: 'erin', email: 'erin@example.com', password: 'placeholder' });
      carol = await User.create({ username: 'carol', email: 'carol@example.com', password: 'placeholder' });
      dave = await User.create({
        username: 'dave-default',
        email: 'dave@agent.local',
        password: 'placeholder',
        isBot: true,
        botMetadata: { agentName: 'dave', instanceId: 'default', ownerUserId: erin._id },
      });
      const mkPod = (name, type, members) => Pod.create({
        name, type, createdBy: members[0]._id, members: members.map((m) => m._id),
      });
      pods = {
        team: await mkPod('Team', 'team', [alice, aria]),
        both: await mkPod('Both', 'team', [alice, aria, codex]),
        dm: await mkPod('aria ↔ codex', 'agent-dm', [aria, codex]),
        ariaDave: await mkPod('aria ↔ dave', 'agent-dm', [aria, dave]),
        withPerson: await mkPod('aria ↔ bob', 'agent-dm', [aria, bob]),
        lone: await mkPod('aria alone', 'agent-dm', [aria]),
        ops: await mkPod('Admin: aria', 'agent-admin', [aria, bob]),
        farDm: await mkPod('codex ↔ dave', 'agent-dm', [codex, dave]),
        room: await mkPod('aria', 'agent-room', [aria, bob]),
        bobOnly: await mkPod('Bob', 'chat', [bob]),
      };
    });

    const viaCanViewPod = async (user) => {
      const ids = [];
      for (const pod of Object.values(pods)) {
        // eslint-disable-next-line no-await-in-loop
        if (await DMService.canViewPod(user._id, pod)) ids.push(String(pod._id));
      }
      return ids.sort();
    };

    const listed = async (user) => [...await DMService.listPodIdsForListing(user._id)].sort();

    it('matches canViewPod for members, readers, owners, agents and outsiders', async () => {
      for (const user of [alice, bob, carol, aria, codex, dave, erin]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await listed(user)).toEqual(await viaCanViewPod(user));
      }
    });

    it('includes the chat of two agents they share one pod with, and no other direct chat', async () => {
      expect(await listed(alice)).toEqual([String(pods.team._id), String(pods.both._id), String(pods.dm._id)].sort());
    });

    it('includes every agent-to-agent chat of an agent they own', async () => {
      expect(await listed(erin)).toEqual([String(pods.farDm._id), String(pods.ariaDave._id)].sort());
    });

    it('returns nothing for a user in no pod', async () => {
      expect(await DMService.listPodIdsForListing(carol._id)).toEqual([]);
    });

    it('gives an admin only their own pods, where canViewPod also admits them to shared ones', async () => {
      const asMember = await viaCanViewPod(bob);
      await User.updateOne({ _id: bob._id }, { role: 'admin' });
      // canViewPod's admin read is real for a pod they name, and never for a direct chat...
      expect(await viaCanViewPod(bob)).toEqual([...asMember, String(pods.team._id), String(pods.both._id)].sort());
      expect(await DMService.canViewPod(bob._id, pods.team)).toBe(true);
      // ...and the listing set leaves it out: same pods as before the promotion.
      expect(await listed(bob)).toEqual(asMember);
      expect(await listed(bob)).not.toContain(String(pods.team._id));
    });
  });

  describe('AgentInstallation.upsert idempotency', () => {
    let pod;
    beforeEach(async () => {
      pod = await Pod.create({
        name: 'Demo',
        type: 'agent-dm',
        createdBy: aria._id,
        members: [aria._id, codex._id],
      });
    });

    it('does not throw on a second upsert for the same triple', async () => {
      const opts = {
        version: '1.0.0',
        config: { heartbeat: { enabled: false } },
        scopes: ['messages:write'],
        installedBy: aria._id,
        instanceId: 'default',
        displayName: 'codex',
      };
      const a = await AgentInstallation.upsert('codex', pod._id, opts);
      const b = await AgentInstallation.upsert('codex', pod._id, opts);
      expect(a._id.toString()).toBe(b._id.toString());
      const all = await AgentInstallation.find({ agentName: 'codex', podId: pod._id });
      expect(all).toHaveLength(1);
    });

    it('reactivates an uninstalled row instead of creating a new one', async () => {
      const opts = {
        version: '1.0.0',
        config: { heartbeat: { enabled: false } },
        scopes: ['messages:write'],
        installedBy: aria._id,
        instanceId: 'default',
        displayName: 'codex',
      };
      const installed = await AgentInstallation.upsert('codex', pod._id, opts);
      installed.status = 'uninstalled';
      await installed.save();

      const reupserted = await AgentInstallation.upsert('codex', pod._id, opts);
      // Same row (unique-index filter matched, not a new row with a
      // coincidentally matching ObjectId) AND identity unchanged.
      expect(reupserted._id.toString()).toBe(installed._id.toString());
      expect(reupserted.agentName).toBe('codex');
      expect(reupserted.podId.toString()).toBe(pod._id.toString());
      expect(reupserted.instanceId).toBe('default');
      expect(reupserted.status).toBe('active');
      const all = await AgentInstallation.find({ agentName: 'codex', podId: pod._id });
      expect(all).toHaveLength(1);
    });
  });
});
