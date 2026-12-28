/**
 * F775 native runtime: a note belongs to the pod it was written in.
 * Rows 1 (cross-pod leak), 4 (no notes where strangers are, native half),
 * 5 (non-owner notes are pending; the cause is the event's, never the model's),
 * 6 (labelled recall), 7 (DMs) and 11 (concurrent appends).
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));
// A pod delete removes the pod's Postgres messages too, when PG_HOST is set
// (the real-DB tier).
jest.mock('../../models/pg/Message', () => ({
  findByPodId: jest.fn().mockResolvedValue([]),
  deleteByPodId: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../services/agentTypingService', () => ({
  emitAgentTypingStart: jest.fn(), emitAgentTypingStop: jest.fn(),
}));
jest.mock('../../services/agentMessageService', () => ({
  postMessage: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('../../services/messageClaimService', () => ({
  claim: jest.fn().mockResolvedValue({ claimed: true }),
  release: jest.fn().mockResolvedValue({ released: true }),
}));
jest.mock('../../services/nativeOutsiderGrantPolicy', () => ({
  podHasOutsiderWritableGrant: jest.fn().mockResolvedValue(false),
  // The CAP route's auth reads the same policy: no grant narrows the token.
  podsWithOutsiderWritableGrants: jest.fn().mockResolvedValue(new Set()),
}));
jest.mock('../../services/agentComputerBroker', () => ({ agentComputerBroker: {}, agentComputerEnabled: false }));

const Pod = require('../../models/Pod');
const User = require('../../models/User');
const PodAsset = require('../../models/PodAsset');
const AgentMemory = require('../../models/AgentMemory');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { dispatchTool, runAgent, MEMORY_TOOLS } = require('../../services/nativeRuntimeService');
const { scopeForPod, loadPodForMemory } = require('../../services/agentMemoryScope');
const { GivenAddresses } = require('../../services/webAddressProvenance');
const axios = require('axios').default;

jest.setTimeout(60000);

const AGENT = 'scoped';
const INSTANCE = 'default';
const PRIVATE = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };

describe('native memory is scoped to the pod', () => {
  let ana;
  let ben;
  let bot;
  let podA;
  let podB;
  const env = {};

  beforeAll(async () => {
    await setupMongoDb();
    ['LITELLM_BASE_URL', 'LITELLM_MASTER_KEY', 'HOSTED_TURNS_PER_DAY'].forEach((key) => { env[key] = process.env[key]; });
    process.env.LITELLM_BASE_URL = 'http://litellm.test';
    process.env.LITELLM_MASTER_KEY = 'test-only';
    delete process.env.HOSTED_TURNS_PER_DAY;
  });
  afterAll(async () => {
    Object.entries(env).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
    await closeMongoDb();
  });

  const makePod = (fields) => Pod.create({
    name: `pod ${Math.random()}`, type: 'team', createdBy: ana._id, members: [ana._id, ben._id, bot._id], ...fields,
  });
  const install = (pod, installedBy = ana._id) => AgentInstallation.create({
    agentName: AGENT, instanceId: INSTANCE, podId: pod._id, version: '1.0.0', installedBy, status: 'active',
  });

  beforeEach(async () => {
    await clearMongoDb();
    axios.post.mockReset();
    ana = await User.create({ username: 'ana', email: 'ana@test.com', password: 'Password123!' });
    ben = await User.create({ username: 'ben', email: 'ben@test.com', password: 'Password123!' });
    bot = await User.create({
      username: 'scoped-bot', email: 'scoped-bot@test.com', password: 'Password123!', isBot: true,
      botMetadata: { agentName: AGENT, instanceId: INSTANCE },
    });
    podA = await makePod(PRIVATE);
    podB = await makePod(PRIVATE);
    await install(podA);
    await install(podB);
  });

  const ctxFor = async (pod, extra = {}) => ({
    installation: {},
    podId: String(pod._id),
    agentName: AGENT,
    instanceId: INSTANCE,
    displayName: 'Scoped',
    installationConfig: {},
    givenAddresses: new GivenAddresses(),
    ownUserId: null,
    memoryScope: await scopeForPod({ agentName: AGENT, instanceId: INSTANCE }, await loadPodForMemory(pod._id)),
    ...extra,
  });
  const read = async (pod, extra) => (await dispatchTool('commonly_read_memory', {}, await ctxFor(pod, extra))).content;
  const write = async (pod, content, extra, args = {}) => (
    dispatchTool('commonly_write_memory', { content, ...args }, await ctxFor(pod, extra))
  );

  const modelWrites = (content) => {
    axios.post
      .mockResolvedValueOnce({ data: { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
        id: 'w', type: 'function', function: { name: 'commonly_write_memory', arguments: JSON.stringify({ content }) },
      }] } }] } })
      .mockResolvedValueOnce({ data: { choices: [{ message: { role: 'assistant', content: 'Saved.' } }] } });
  };
  const turn = (pod, payload, type = 'chat.mention') => runAgent({
    podId: pod._id, agentName: AGENT, instanceId: INSTANCE, installedBy: ana._id, displayName: 'Scoped',
    config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } },
  }, { type, payload });
  const mentionFrom = (user, content) => ({ content, messageId: String(new mongoose.Types.ObjectId()), userId: String(user._id) });

  describe('row 1: a note written in pod A is never read in pod B', () => {
    it('a native turn in A saves; a read in B lacks it; a read in A has it', async () => {
      modelWrites('A-only plan: launch on Friday');
      const result = await turn(podA, mentionFrom(ana, 'remember the launch day'));
      expect(result).toEqual(expect.objectContaining({ status: 'succeeded' }));

      const rows = await PodAsset.find({ type: 'agent-note' }).lean();
      expect(rows).toHaveLength(1);
      expect(String(rows[0].podId)).toBe(String(podA._id));
      // Nothing lands on the shared envelope.
      expect(await AgentMemory.findOne({ agentName: AGENT }).lean()).toBeNull();

      const inB = await read(podB);
      expect(JSON.stringify(inB)).not.toMatch(/A-only plan/);
      const inA = await read(podA);
      expect(inA.content).toMatch(/A-only plan: launch on Friday/);
      expect(inA.notes).toHaveLength(1);
    });

    it('legacy memory of an identity in two pods is read in neither pod', async () => {
      await AgentMemory.create({ agentName: AGENT, instanceId: INSTANCE, content: 'LEGACY', sections: { long_term: { content: 'LEGACY', visibility: 'private', byteSize: 6 } } });
      expect(JSON.stringify(await read(podA))).not.toMatch(/LEGACY/);
      expect(JSON.stringify(await read(podB))).not.toMatch(/LEGACY/);
    });

    it('legacy memory of an identity in one pod is read there', async () => {
      await AgentInstallation.deleteMany({ podId: podB._id });
      await AgentMemory.create({ agentName: AGENT, instanceId: INSTANCE, content: 'LEGACY', sections: { long_term: { content: 'LEGACY', visibility: 'private', byteSize: 6 } } });
      expect((await read(podA)).content).toMatch(/LEGACY/);
    });

    it('legacy memory saved as content only (v1) is read there too; an explicit empty long_term reads empty', async () => {
      await AgentInstallation.deleteMany({ podId: podB._id });
      await AgentMemory.create({ agentName: AGENT, instanceId: INSTANCE, content: 'CAP marker' });
      expect((await read(podA)).content).toMatch(/CAP marker/);

      await AgentMemory.updateOne({ agentName: AGENT }, { $set: { content: 'x', 'sections.long_term': { content: '', visibility: 'private' } } });
      expect((await read(podA)).content).toBe('');
    });
  });

  describe('a CAP write, then a native read in the same pod', () => {
    it('a content-only (v1) write through the route, with no long_term, is what commonly_read_memory returns there', async () => {
      // eslint-disable-next-line global-require
      const express = require('express');
      // eslint-disable-next-line global-require
      const request = require('supertest');
      // eslint-disable-next-line global-require
      const { hash } = require('../../utils/secret');
      const app = express();
      app.use(express.json());
      // eslint-disable-next-line global-require
      app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
      const RAW = 'cm_agent_native_read_after_cap_write';
      // A username the token's identity reads as (scoped, default), as a provisioned bot's is.
      await User.updateOne({ _id: bot._id }, { $set: {
        username: AGENT, agentRuntimeTokens: [{ tokenHash: hash(RAW), label: 'cap', createdAt: new Date() }],
      } });

      const saved = await request(app).put('/api/agents/runtime/memory')
        .set('Authorization', `Bearer ${RAW}`).send({ podId: String(podA._id), content: 'CAP v1 plan for A' });
      expect(saved.status).toBe(200);
      expect(saved.body.scope).toMatchObject({ kind: 'pod', podId: String(podA._id) });

      expect((await read(podA)).content).toMatch(/CAP v1 plan for A/);
      expect(JSON.stringify(await read(podB))).not.toMatch(/CAP v1 plan for A/);
    });
  });

  describe('row 4: no notes where strangers are', () => {
    it.each([
      ['public-read', { publicRead: true, communityListed: false }],
      ['public-read and listed', { publicRead: true, communityListed: true }],
    ])('%s pod: memory tools not offered, cued off, forced calls refused, nothing stored', async (_label, fields) => {
      const open = await makePod(fields);
      await install(open);
      axios.post.mockResolvedValueOnce({ data: { choices: [{ message: { role: 'assistant', content: 'Hi.' } }] } });
      await turn(open, mentionFrom(ana, 'hello'));
      const body = axios.post.mock.calls[0][1];
      const offered = (body.tools || []).map((tool) => tool.function.name);
      expect(offered.length).toBeGreaterThan(0);
      MEMORY_TOOLS.forEach((name) => expect(offered).not.toContain(name));
      expect(JSON.stringify(body.messages)).toMatch(/Your notes are off in this pod because it is public or listed/);
      // Only its notes in this pod: the cue never says none of its memory is kept.
      expect(JSON.stringify(body.messages)).toMatch(/you can't read or save notes here/);
      expect(JSON.stringify(body.messages)).not.toMatch(/nothing you read or save here is kept/);

      const forced = await write(open, 'should not land', { computerRequesterId: String(ana._id) });
      expect(forced.error).toBe('memory_off_in_pod');
      expect((await dispatchTool('commonly_read_memory', {}, await ctxFor(open))).error).toBe('memory_off_in_pod');
      expect(await PodAsset.countDocuments({ type: 'agent-note' })).toBe(0);
      expect(await AgentMemory.countDocuments({})).toBe(0);
    });

    it('an open, unlisted, non-public pod keeps notes (joiners can read its history anyway)', async () => {
      const open = await makePod({ publicRead: false, communityListed: false, joinPolicy: 'open' });
      await install(open);
      expect((await write(open, 'open-pod note', { computerRequesterId: String(ana._id) })).content.ok).toBe(true);
    });

    it('agent-room and agent-dm keep notes by type, with the fields missing', async () => {
      for (const type of ['agent-room', 'agent-dm']) {
        // eslint-disable-next-line no-await-in-loop
        const dm = await Pod.create({ name: type, type, createdBy: ben._id, members: [ben._id, bot._id] });
        // eslint-disable-next-line no-await-in-loop
        await Pod.collection.updateOne({ _id: dm._id }, { $unset: { publicRead: '', communityListed: '', joinPolicy: '' } });
        // eslint-disable-next-line no-await-in-loop
        expect((await write(dm, `${type} note`, { computerRequesterId: String(ben._id) })).content.ok).toBe(true);
      }
    });

    it('a pod the scope read fails on keeps memory off', async () => {
      const res = await dispatchTool('commonly_write_memory', { content: 'x' }, { ...(await ctxFor(podA)), memoryScope: undefined });
      expect(res.error).toBe('memory_off_in_pod');
    });
  });

  describe('row 5: who caused a note comes from the event', () => {
    it('owner → current; member → pending; heartbeat → agent; several authors → unknown; a model-given cause changes nothing', async () => {
      await write(podA, 'from ana', { computerRequesterId: String(ana._id), triggerType: 'mention' });
      await write(podA, 'from ben', { computerRequesterId: String(ben._id), triggerType: 'mention' }, { causedBy: String(ana._id), status: 'current' });
      await write(podA, 'on heartbeat', { triggerType: 'heartbeat' });
      await write(podA, 'from a rollup', { triggerType: 'mention' });
      const rows = await PodAsset.find({ type: 'agent-note' }).sort({ createdAt: 1, _id: 1 }).lean();
      const by = Object.fromEntries(rows.map((row) => [row.content, row.note]));
      expect(by['from ana']).toMatchObject({ status: 'current', causedByKind: 'owner' });
      expect(String(by['from ana'].causedBy)).toBe(String(ana._id));
      expect(by['from ben']).toMatchObject({ status: 'pending', causedByKind: 'person' });
      expect(String(by['from ben'].causedBy)).toBe(String(ben._id));
      expect(by['on heartbeat']).toMatchObject({ status: 'pending', causedByKind: 'agent', causedBy: null });
      expect(by['from a rollup']).toMatchObject({ status: 'pending', causedByKind: 'unknown', causedBy: null });
      // The solo test counts the person who caused a note as a writer of the pod.
      expect(rows.find((row) => row.content === 'from ben').writers.map(String)).toEqual([String(ben._id)]);
    });

    it('a member\'s mention through runAgent is pending under that member', async () => {
      modelWrites('ben says the budget is 10k');
      await turn(podA, mentionFrom(ben, 'remember the budget'));
      const row = await PodAsset.findOne({ type: 'agent-note' }).lean();
      expect(row.note).toMatchObject({ status: 'pending', causedByKind: 'person' });
      expect(String(row.note.causedBy)).toBe(String(ben._id));
    });
  });

  describe('row 6: recall carries labels', () => {
    it('each note says its scope, status, source and date; content stays a string', async () => {
      await write(podA, 'confirmed fact', { computerRequesterId: String(ana._id) });
      await write(podA, 'member claim', { computerRequesterId: String(ben._id) });
      const result = await read(podA);
      expect(typeof result.content).toBe('string');
      expect(result.scope).toBe('pod');
      expect(result.notes).toEqual([
        expect.objectContaining({ text: 'confirmed fact', status: 'confirmed', from: 'your owner', scope: 'pod', date: expect.any(String) }),
        expect.objectContaining({ text: 'member claim', status: 'unconfirmed', from: '@ben, not your owner', scope: 'pod' }),
      ]);
      expect(result.content).toMatch(/\(from @ben, not your owner, unconfirmed\) member claim/);
    });
  });

  describe('row 7: DMs', () => {
    let anaRoom;
    let benRoom;
    beforeEach(async () => {
      anaRoom = await Pod.create({ name: 'ana dm', type: 'agent-room', createdBy: ana._id, members: [ana._id, bot._id] });
      benRoom = await Pod.create({ name: 'ben dm', type: 'agent-room', createdBy: ben._id, members: [ben._id, bot._id] });
      await install(anaRoom);
      await install(benRoom, ben._id);
      await AgentMemory.create({ agentName: AGENT, instanceId: INSTANCE, content: 'LEGACY', sections: { long_term: { content: 'LEGACY', visibility: 'private', byteSize: 6 } } });
    });

    it('a note in the owner\'s DM is owner-private, read only there with held memory', async () => {
      const saved = await write(anaRoom, 'ana private', { computerRequesterId: String(ana._id) });
      expect(saved.content).toMatchObject({ scope: 'owner-private', status: 'confirmed' });
      expect(await PodAsset.countDocuments({ type: 'agent-note' })).toBe(0);
      const envelope = await AgentMemory.findOne({ agentName: AGENT }).lean();
      expect(envelope.sections.owner_notes.entries).toEqual([expect.objectContaining({ content: 'ana private', status: 'current', causedByKind: 'owner' })]);

      const inOwnerDm = JSON.stringify(await read(anaRoom));
      expect(inOwnerDm).toMatch(/ana private/);
      expect(inOwnerDm).toMatch(/LEGACY/);
      for (const pod of [podA, benRoom]) {
        // eslint-disable-next-line no-await-in-loop
        const elsewhere = JSON.stringify(await read(pod));
        expect(elsewhere).not.toMatch(/ana private/);
        expect(elsewhere).not.toMatch(/LEGACY/);
      }
    });

    it('a native (and hosted: same tool) note in the owner\'s DM never reaches the pod left once the DMs are gone', async () => {
      // eslint-disable-next-line global-require
      const { deletePodCascade } = require('../../services/podDeletionService');
      await write(anaRoom, 'ana-native-dm-secret', { computerRequesterId: String(ana._id) });
      await deletePodCascade(String(anaRoom._id));
      await deletePodCascade(String(benRoom._id));
      await deletePodCascade(String(podB._id));
      const inA = JSON.stringify(await read(podA));
      // Held memory from before pods had memory is now the one pod's; the DM note isn't.
      expect(inA).toMatch(/LEGACY/);
      expect(inA).not.toMatch(/ana-native-dm-secret/);
    });

    it('a note in another person\'s DM stays in that DM, private and marked with that person', async () => {
      await write(benRoom, 'ben dm note', { computerRequesterId: String(ben._id) });
      const row = await PodAsset.findOne({ type: 'agent-note' }).lean();
      expect(String(row.podId)).toBe(String(benRoom._id));
      expect(row.note).toMatchObject({ label: 'private', status: 'pending' });
      expect(String(row.note.dmPersonId)).toBe(String(ben._id));
      expect(JSON.stringify(await read(anaRoom))).not.toMatch(/ben dm note/);
      expect(JSON.stringify(await read(benRoom))).toMatch(/ben dm note/);
    });
  });

  describe('row 11: concurrent appends', () => {
    it('20 concurrent writes in one pod leave 20 notes', async () => {
      const ctx = await ctxFor(podA, { computerRequesterId: String(ana._id) });
      await Promise.all(Array.from({ length: 20 }, (_, i) => dispatchTool('commonly_write_memory', { content: `note ${i}` }, ctx)));
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podA._id })).toBe(20);
      expect((await read(podA)).notes).toHaveLength(20);
    });
  });

  describe('review round 4: agent-wide memory in a read', () => {
    it('a native memory read in a private pod returns the agent\'s soul when nothing else is saved', async () => {
      await AgentMemory.create({ agentName: AGENT, instanceId: INSTANCE, sections: { soul: { content: 'SOUL: careful reviewer', visibility: 'private' } } });
      const inA = await read(podA);
      expect(inA.identity).toBe('SOUL: careful reviewer');
      expect(inA.content).toBe('');
      const { TOOLS } = require('../../services/nativeRuntimeService');
      expect(TOOLS.find((tool) => tool.function.name === 'commonly_read_memory').function.description).toMatch(/`identity`/);
    });
  });
});
