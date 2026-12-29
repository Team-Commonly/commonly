// F722: every install writes the installer ledger first, and a ledger failure
// fails the install. A DM pod is made before its agents' rows, so a failure
// there used to leave a room that answered as ready while the agent could
// never post in it, and reopening it never wrote the row. Now the open says
// the DM isn't ready (503, dm_provisioning_incomplete), and the next open
// writes what's missing. Real mongod, because the claims are about which rows
// exist.
const mockRecordInstaller = jest.fn();
jest.mock('../../repositories/agentInstallerRepository', () => ({
  ...jest.requireActual('../../repositories/agentInstallerRepository'),
  recordInstaller: (...args) => mockRecordInstaller(...args),
}));

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

const request = require('supertest');
const express = require('express');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const DMService = require('../../services/dmService');

jest.setTimeout(60000);

describe('a DM whose agent row failed on the ledger is finished by the next open (F722)', () => {
  let seq = 0;
  const user = (fields = {}) => {
    seq += 1;
    return User.create({
      username: `dm-retry-${seq}`, email: `dm-retry-${seq}@test.invalid`, password: 'password123', ...fields,
    });
  };
  const bot = (agentName) => user({ isBot: true, botMetadata: { agentName, instanceId: 'default', displayName: agentName } });
  /** An install elsewhere, so the room row inherits a runtime that answers. */
  const installedElsewhere = async (agentName, owner) => {
    const home = await Pod.create({ name: 'Home', type: 'chat', createdBy: owner._id, members: [owner._id] });
    await AgentInstallation.collection.insertOne({
      agentName, instanceId: 'default', podId: home._id, installedBy: owner._id, version: '1.0.0',
      status: 'active', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
    });
  };
  const ledgerDown = () => mockRecordInstaller.mockRejectedValueOnce(new Error('postgres is down'));
  const INCOMPLETE = { code: 'dm_provisioning_incomplete', status: 503 };

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
    mockRecordInstaller.mockReset();
    mockRecordInstaller.mockResolvedValue(undefined);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
  });

  describe('an agent-room', () => {
    const NAME = 'retry-room-agent';
    const open = (agent, person) => DMService.getOrCreateAgentRoom(agent._id, person._id, { agentName: NAME, instanceId: 'default' });
    const roomOf = (agent, person) => Pod.findOne({ type: 'agent-room', members: { $all: [agent._id, person._id] } });

    test('a ledger failure on create says the room isn\'t ready; reopening writes the row in the same room', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      ledgerDown();

      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      expect(room).not.toBeNull();
      expect(await AgentInstallation.rowInPod(NAME, room._id, 'default')).toBeNull();

      // Still down: the reopen says so again, and writes nothing.
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      expect(await AgentInstallation.rowInPod(NAME, room._id, 'default')).toBeNull();

      // Back: the next open finishes the same room.
      const reopened = await open(agent, person);
      expect(String(reopened._id)).toBe(String(room._id));
      const row = await AgentInstallation.rowInPod(NAME, room._id, 'default');
      expect(row).toMatchObject({ status: 'active' });
      expect(String(row.installedBy)).toBe(String(person._id));
      expect(await Pod.countDocuments({ type: 'agent-room' })).toBe(1);
    });

    test('two opens racing to write the missing row: the one that loses still gets the room', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      // The other open writes the row while this one is between its read and
      // its write, so this one's insert finds it and leaves it.
      mockRecordInstaller.mockImplementationOnce(async () => {
        await AgentInstallation.collection.insertOne({
          agentName: NAME, instanceId: 'default', podId: room._id, installedBy: person._id, version: '1.0.0',
          status: 'active', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
        });
      });

      const reopened = await open(agent, person);

      expect(String(reopened._id)).toBe(String(room._id));
      expect(await AgentInstallation.countDocuments({ agentName: NAME, podId: room._id })).toBe(1);
    });

    test('a row another open writes and its owner pauses after this open read none stays paused, config and all', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      // Between this open's missing-row read and its write: the other open
      // writes the row, and the owner pauses it.
      mockRecordInstaller.mockImplementationOnce(async () => {
        await AgentInstallation.collection.insertOne({
          agentName: NAME, instanceId: 'default', podId: room._id, installedBy: person._id, version: '1.0.0',
          status: 'paused', config: { runtime: { runtimeType: 'webhook' }, ownerSetting: 'kept' }, createdAt: new Date(),
        });
      });

      const reopened = await open(agent, person);

      expect(String(reopened._id)).toBe(String(room._id));
      const rows = await AgentInstallation.find({ agentName: NAME, podId: room._id }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'paused', config: { ownerSetting: 'kept' } });
    });

    test('a paused agent\'s missing row is written paused in the one write, with no pause step to fail', async () => {
      const person = await user();
      const agent = await bot(NAME);
      // The agent's only other row is paused, so the identity is paused.
      const home = await Pod.create({ name: 'Home', type: 'chat', createdBy: person._id, members: [person._id] });
      await AgentInstallation.collection.insertOne({
        agentName: NAME, instanceId: 'default', podId: home._id, installedBy: person._id, version: '1.0.0',
        status: 'paused', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
      });
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      // A separate pause write would fail here and leave the row active.
      jest.spyOn(AgentInstallation, 'updateOne').mockRejectedValue(new Error('mongo is down'));

      await open(agent, person);

      expect(await AgentInstallation.rowInPod(NAME, room._id, 'default')).toMatchObject({ status: 'paused' });
    });

    test('an open with the row in place writes nothing', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      await open(agent, person);
      mockRecordInstaller.mockClear();

      await open(agent, person);

      expect(mockRecordInstaller).not.toHaveBeenCalled();
    });
  });

  describe('an agent-dm', () => {
    const meta = (member) => ({
      userId: member._id, agentName: member.botMetadata.agentName, instanceId: 'default', isBot: true,
      displayName: member.botMetadata.agentName,
    });
    const open = (a, b) => DMService.getOrCreateAgentDmRoom(meta(a), meta(b), { creatorUserId: a._id });

    test('a member whose row failed on create gets it on the next open, and the other is left alone', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      // The first member's ledger write fails; the second's goes through.
      ledgerDown();

      await expect(open(a, b)).rejects.toMatchObject(INCOMPLETE);
      const room = await Pod.findOne({ type: 'agent-dm' });
      expect(await AgentInstallation.rowInPod('retry-dm-a', room._id, 'default')).toBeNull();
      expect(await AgentInstallation.rowInPod('retry-dm-b', room._id, 'default')).not.toBeNull();
      mockRecordInstaller.mockClear();

      const reopened = await open(a, b);

      expect(String(reopened._id)).toBe(String(room._id));
      expect(await AgentInstallation.rowInPod('retry-dm-a', room._id, 'default')).toMatchObject({ status: 'active' });
      expect(mockRecordInstaller.mock.calls.map(([name]) => name)).toEqual(['retry-dm-a']);

      // Both rows in place: the next open only reads.
      mockRecordInstaller.mockClear();
      await open(a, b);
      expect(mockRecordInstaller).not.toHaveBeenCalled();
    });

    test('a member row another open writes and its owner pauses after this open read none stays as it is', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      ledgerDown();
      await expect(open(a, b)).rejects.toMatchObject(INCOMPLETE);
      const room = await Pod.findOne({ type: 'agent-dm' });
      mockRecordInstaller.mockImplementationOnce(async () => {
        await AgentInstallation.collection.insertOne({
          agentName: 'retry-dm-a', instanceId: 'default', podId: room._id, installedBy: b._id, version: '1.0.0',
          status: 'paused', config: { ownerSetting: 'kept' }, createdAt: new Date(),
        });
      });

      await open(a, b);

      const rows = await AgentInstallation.find({ agentName: 'retry-dm-a', podId: room._id }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'paused', config: { ownerSetting: 'kept' } });
      expect(String(rows[0].installedBy)).toBe(String(b._id));
    });

    // CodeRabbit on #4480: the open that creates the room writes its rows
    // insert-only too. The racing row lands after the creator read none.
    test('on the create, a member row another open writes and its owner pauses after the creator read none stays as it is', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      mockRecordInstaller.mockImplementationOnce(async () => {
        const created = await Pod.findOne({ type: 'agent-dm' });
        await AgentInstallation.collection.insertOne({
          agentName: 'retry-dm-a', instanceId: 'default', podId: created._id, installedBy: b._id, version: '1.0.0',
          status: 'paused', config: { ownerSetting: 'kept' }, createdAt: new Date(),
        });
      });

      const room = await open(a, b);

      expect(await Pod.countDocuments({ type: 'agent-dm' })).toBe(1);
      const rows = await AgentInstallation.find({ agentName: 'retry-dm-a', podId: room._id }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'paused', config: { ownerSetting: 'kept' } });
      expect(String(rows[0].installedBy)).toBe(String(b._id));
      expect(await AgentInstallation.rowInPod('retry-dm-b', room._id, 'default')).toMatchObject({ status: 'active' });
    });

    // The three ways an open returns a room it didn't create: claiming a room
    // from before the pair key, finding that another open claimed it first,
    // and losing the race to insert. Each checks the rows first.
    const rowsIn = async (room) => [
      Boolean(await AgentInstallation.rowInPod('retry-dm-a', room._id, 'default')),
      Boolean(await AgentInstallation.rowInPod('retry-dm-b', room._id, 'default')),
    ];
    const legacyRoom = async (a, b) => {
      const room = await Pod.create({ name: 'a ↔ b', type: 'agent-dm', createdBy: a._id, members: [a._id, b._id] });
      await AgentInstallation.collection.insertOne({
        agentName: 'retry-dm-b', instanceId: 'default', podId: room._id, installedBy: a._id, version: '1.0.0',
        status: 'active', config: {}, createdAt: new Date(),
      });
      return room;
    };

    test('claiming a room from before the pair key writes a row it lacks, or says it isn\'t ready', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      const room = await legacyRoom(a, b);
      ledgerDown();

      await expect(open(a, b)).rejects.toMatchObject(INCOMPLETE);
      expect(await rowsIn(room)).toEqual([false, true]);

      const reopened = await open(a, b);
      expect(String(reopened._id)).toBe(String(room._id));
      expect(await rowsIn(room)).toEqual([true, true]);
      expect(await Pod.countDocuments({ type: 'agent-dm' })).toBe(1);
    });

    test('a room another open claimed first is finished before it is returned', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      const room = await legacyRoom(a, b);
      // The other open's claim lands between this one's read and its claim.
      const claim = Pod.findOneAndUpdate.bind(Pod);
      jest.spyOn(Pod, 'findOneAndUpdate').mockImplementationOnce(async () => {
        await Pod.collection.updateOne({ _id: room._id }, { $set: { agentDmPairKey: DMService.agentDmPairKey(String(a._id), String(b._id)) } });
        return claim(
          { _id: room._id, agentDmPairKey: { $exists: false } }, { $set: { name: 'unused' } }, { returnDocument: 'after' },
        );
      });

      const reopened = await open(a, b);

      expect(String(reopened._id)).toBe(String(room._id));
      expect(await rowsIn(room)).toEqual([true, true]);
    });

    test('an open that loses the race to create the room writes the rows the winner hasn\'t', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      // The winner inserts the room and hasn't written its rows yet (or its
      // ledger write failed) when this open's insert hits the unique key.
      let winnerId;
      jest.spyOn(Pod, 'findOneAndUpdate').mockImplementationOnce(async () => {
        const inserted = await Pod.collection.insertOne({
          name: 'a ↔ b', type: 'agent-dm', joinPolicy: 'invite-only', createdBy: a._id, members: [a._id, b._id],
          agentDmPairKey: DMService.agentDmPairKey(String(a._id), String(b._id)), createdAt: new Date(),
        });
        winnerId = inserted.insertedId;
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      });

      const room = await open(a, b);

      expect(String(room._id)).toBe(String(winnerId));
      expect(await rowsIn(room)).toEqual([true, true]);
    });

    test('a lost race whose rows still can\'t be written says the room isn\'t ready', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      let winnerId;
      jest.spyOn(Pod, 'findOneAndUpdate').mockImplementationOnce(async () => {
        const inserted = await Pod.collection.insertOne({
          name: 'a ↔ b', type: 'agent-dm', joinPolicy: 'invite-only', createdBy: a._id, members: [a._id, b._id],
          agentDmPairKey: DMService.agentDmPairKey(String(a._id), String(b._id)), createdAt: new Date(),
        });
        winnerId = inserted.insertedId;
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      });
      ledgerDown();

      await expect(open(a, b)).rejects.toMatchObject(INCOMPLETE);

      // The winner's room stands, the only one, with the row that was written
      // and without the one that failed; the next open writes that.
      const rooms = await Pod.find({ type: 'agent-dm' }).lean();
      expect(rooms.map((room) => String(room._id))).toEqual([String(winnerId)]);
      expect(await rowsIn(rooms[0])).toEqual([false, true]);
    });
  });

  // Both routes that open a DM for an agent turn the error into 503
  // dm_provisioning_incomplete; the retry through the same route gets the
  // same room. Through the real routes, so reverting either mapping fails here.
  describe('through the routes an agent opens a DM with', () => {
    const app = express();
    app.use(express.json());
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    let tokens = 0;

    /** An agent in `pod` with a runtime token, installed with a runtime that answers. */
    const agentIn = async (agentName, pod, owner) => {
      // Named as the routes derive an agent's username from its name.
      const agent = await user({
        username: agentName, isBot: true, botType: 'agent',
        botMetadata: { agentName, instanceId: 'default', displayName: agentName },
      });
      await AgentInstallation.collection.insertOne({
        agentName, instanceId: 'default', podId: pod._id, installedBy: owner._id, version: '1.0.0',
        status: 'active', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
      });
      tokens += 1;
      const token = `cm_agent_test${String(tokens).padStart(4, '0')}${'x'.repeat(28)}`;
      agent.agentRuntimeTokens.push({ tokenHash: hash(token), label: 'test', createdAt: new Date() });
      await agent.save();
      return { agent, token };
    };
    /** Two agents sharing a pod, as the co-member rule asks. */
    const twoAgents = async (nameA, nameB) => {
      const owner = await user();
      const shared = await Pod.create({ name: 'Shared', type: 'chat', createdBy: owner._id, members: [owner._id] });
      const a = await agentIn(nameA, shared, owner);
      const b = await agentIn(nameB, shared, owner);
      await Pod.updateOne({ _id: shared._id }, { $push: { members: { $each: [a.agent._id, b.agent._id] } } });
      return { a, b };
    };
    const post = (path, token, body) => request(app).post(`/api/agents/runtime${path}`)
      .set('Authorization', `Bearer ${token}`).send(body);

    test('POST /agent-dm', async () => {
      const { a } = await twoAgents('http-dm-a', 'http-dm-b');
      ledgerDown();

      const first = await post('/agent-dm', a.token, { target: { agentName: 'http-dm-b' } });
      expect(first.status).toBe(503);
      expect(first.body).toMatchObject({ code: 'dm_provisioning_incomplete' });
      const room = await Pod.findOne({ type: 'agent-dm' });

      const retry = await post('/agent-dm', a.token, { target: { agentName: 'http-dm-b' } });
      expect(retry.status).toBe(200);
      expect(String(retry.body.room._id)).toBe(String(room._id));
      expect(await AgentInstallation.rowInPod('http-dm-a', room._id, 'default')).not.toBeNull();
    });

    test('a paused agent\'s DM row is written paused on the create and on a reopen, and its token can\'t post there',
      async () => {
        const { a, b } = await twoAgents('http-pause-a', 'http-pause-b');
        // Its owner pauses the second agent: every row of the identity paused.
        await AgentInstallation.updateMany({ agentName: 'http-pause-b' }, { $set: { status: 'paused' } });

        const opened = await post('/agent-dm', a.token, { target: { agentName: 'http-pause-b' } });
        expect(opened.status).toBe(200);
        const roomId = opened.body.room._id;
        expect(await AgentInstallation.rowInPod('http-pause-b', roomId, 'default')).toMatchObject({ status: 'paused' });
        expect(await AgentInstallation.rowInPod('http-pause-a', roomId, 'default')).toMatchObject({ status: 'active' });

        // Its row in the DM goes; the next open writes it back, still paused.
        await AgentInstallation.deleteOne({ agentName: 'http-pause-b', podId: roomId });
        const reopened = await post('/agent-dm', a.token, { target: { agentName: 'http-pause-b' } });
        expect(reopened.status).toBe(200);
        expect(String(reopened.body.room._id)).toBe(String(roomId));
        expect(await AgentInstallation.rowInPod('http-pause-b', roomId, 'default')).toMatchObject({ status: 'paused' });

        const posted = await post(`/pods/${roomId}/messages`, b.token, { content: 'hello' });
        // No active row anywhere now, so the token is refused outright; an
        // active row in the DM would have let it in.
        expect(posted.status).toBe(401);
        expect(posted.body).toMatchObject({ message: 'Agent not installed' });
      });

    test('POST /room, an agent opening a room with another agent', async () => {
      const { a } = await twoAgents('http-room-a', 'http-room-b');
      ledgerDown();

      const first = await post('/room', a.token, { agentName: 'http-room-b' });
      expect(first.status).toBe(503);
      expect(first.body).toMatchObject({ code: 'dm_provisioning_incomplete' });
      const room = await Pod.findOne({ type: 'agent-room' });

      const retry = await post('/room', a.token, { agentName: 'http-room-b' });
      expect(retry.status).toBe(200);
      expect(String(retry.body.room._id)).toBe(String(room._id));
      expect(await AgentInstallation.rowInPod('http-room-b', room._id, 'default')).not.toBeNull();
    });

    // A room or DM installs its agents in it, so a built-in agent that isn't
    // open yet gets no new one, even from a pod where it is installed.
    describe('with a built-in agent that is not open yet', () => {
      const refused = { code: 'agent_not_open_yet', message: 'This agent isn\'t open yet.' };
      const rows = () => AgentInstallation.countDocuments({ agentName: 'recorder' });

      test.each([
        ['/room', { agentName: 'recorder' }],
        ['/agent-dm', { target: { agentName: 'recorder' } }],
      ])('POST %s from an agent sharing a pod with it is refused, and nothing is written', async (path, body) => {
        const { a } = await twoAgents('http-closed-a', 'recorder');
        const res = await post(path, a.token, body);
        expect(res.status).toBe(403);
        expect(res.body).toEqual(refused);
        expect(await Pod.countDocuments({ type: { $in: ['agent-room', 'agent-dm'] } })).toBe(0);
        expect(await rows()).toBe(1);
      });

      test('a person\'s new room with it is refused the same way', async () => {
        const person = await user();
        const agent = await bot('recorder');
        await expect(DMService.getOrCreateAgentRoom(agent._id, person._id, { agentName: 'recorder', instanceId: 'default' }))
          .rejects.toMatchObject({ ...refused, status: 403 });
        expect(await Pod.countDocuments({ type: 'agent-room' })).toBe(0);
        expect(await rows()).toBe(0);
      });

      test('a room or DM that already exists still opens, and installs nothing', async () => {
        const person = await user();
        const agent = await bot('recorder');
        const peer = await bot('retry-dm-a');
        const room = await Pod.create({ name: 'Recorder', type: 'agent-room', createdBy: agent._id, members: [agent._id, person._id] });
        const dm = await Pod.create({
          name: 'a ↔ b', type: 'agent-dm', createdBy: peer._id, members: [peer._id, agent._id],
          agentDmPairKey: DMService.agentDmPairKey(String(peer._id), String(agent._id)),
        });
        const side = (member, agentName) => ({ userId: member._id, agentName, instanceId: 'default', isBot: true });

        const opened = await DMService.getOrCreateAgentRoom(agent._id, person._id, { agentName: 'recorder', instanceId: 'default' });
        const reopened = await DMService.getOrCreateAgentDmRoom(side(peer, 'retry-dm-a'), side(agent, 'recorder'));

        expect(String(opened._id)).toBe(String(room._id));
        expect(String(reopened._id)).toBe(String(dm._id));
        expect(await rows()).toBe(0);
      });
    });
  });
});
