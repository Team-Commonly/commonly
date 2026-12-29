// TASK-716: a never-connected BYO seat carries the command that makes it run,
// for the installer only, and only while it has never polled.
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');

let mockViewer = '6a0000000000000000000002';
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.userId = mockViewer;
  req.user = { id: mockViewer };
  next();
});
jest.mock('../../../services/dmService', () => ({ canViewPod: jest.fn().mockResolvedValue(true) }));

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const AgentIdentityService = require('../../../services/agentIdentityService');
const podAgentsRouter = require('../../../routes/registry/pod-agents');

const app = express();
app.use(express.json());
app.use('/api/registry', podAgentsRouter);

const owner = new mongoose.Types.ObjectId('6a0000000000000000000002');
const other = new mongoose.Types.ObjectId('6a0000000000000000000003');
const podId = new mongoose.Types.ObjectId();
const username = AgentIdentityService.buildAgentUsername('Nova', 'default');

const agentFor = async (viewerId, tokens = []) => {
  mockViewer = String(viewerId);
  await AgentInstallation.create({
    agentName: 'Nova',
    instanceId: 'default',
    podId,
    version: '1.0.0',
    installedBy: owner,
    status: 'active',
    config: { runtime: { runtimeType: 'claude-code', host: 'byo' } },
    runtimeTokens: tokens,
  });
  const res = await request(app).get(`/api/registry/pods/${podId}/agents`);
  expect(res.status).toBe(200);
  return res.body.agents.find((a) => a.name === 'nova');
};

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(async () => {
  await Pod.collection.insertOne({
    _id: podId, name: 'p', type: 'chat', createdBy: owner, members: [owner, other],
  });
  await mongoose.connection.collection('users').insertOne({
    username,
    email: `${username}@agents.commonly.invalid`,
    isBot: true,
    botMetadata: { agentName: 'Nova', instanceId: 'default' },
  });
});
afterEach(async () => {
  await clearMongoDb();
  await mongoose.connection.collection('users').deleteMany({});
});

describe('never-connected seat command (TASK-716)', () => {
  it('gives the installer the run command while the seat has never polled', async () => {
    const agent = await agentFor(owner);
    expect(agent.connection.state).toBe('never');
    expect(agent.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run nova');
  });

  it('gives another member no command', async () => {
    const agent = await agentFor(other);
    expect(agent.connection.state).toBe('never');
    expect(agent.fixCommand).toBeUndefined();
  });

  it("gives a guest no command on the room row that names them", async () => {
    await agentFor(owner);
    const roomId = new mongoose.Types.ObjectId();
    await Pod.collection.insertOne({
      _id: roomId, name: 'Nova', type: 'agent-room', createdBy: other, members: [other],
    });
    await AgentInstallation.create({
      agentName: 'Nova', instanceId: 'default', podId: roomId, version: '1.0.0', installedBy: other,
      status: 'active', config: { runtime: { runtimeType: 'claude-code', host: 'byo' } },
    });
    mockViewer = String(other);
    const res = await request(app).get(`/api/registry/pods/${roomId}/agents`);
    const agent = res.body.agents.find((a) => a.name === 'nova');
    expect(agent.connection.state).toBe('never');
    expect(agent.fixCommand).toBeUndefined();
  });

  it('reads a room the same for a guest as for any other member', async () => {
    const url = 'https://example.com/hook';
    const config = { runtime: { runtimeType: 'webhook', host: 'byo', webhookUrl: url } };
    await AgentInstallation.create({
      agentName: 'Nova', instanceId: 'default', podId, version: '1.0.0', installedBy: owner, status: 'active', config,
    });
    const roomId = new mongoose.Types.ObjectId();
    await Pod.collection.insertOne({
      _id: roomId, name: 'Nova', type: 'agent-room', createdBy: other, members: [other],
    });
    await AgentInstallation.create({
      agentName: 'Nova', instanceId: 'default', podId: roomId, version: '1.0.0', installedBy: other, status: 'active', config,
    });
    mockViewer = String(other);
    const list = await request(app).get(`/api/registry/pods/${roomId}/agents`);
    const one = await request(app).get(`/api/registry/pods/${roomId}/agents/nova`);
    expect(list.body.agents.map((a) => a.name)).toContain('nova');
    expect(one.body.agent.name).toBe('nova');
    expect(JSON.stringify(list.body)).not.toContain(url);
    expect(JSON.stringify(one.body)).not.toContain(url);

    const standing = new mongoose.Types.ObjectId();
    await Pod.collection.insertOne({
      _id: standing, name: 'Theirs', type: 'chat', createdBy: other, members: [other],
    });
    await AgentInstallation.create({
      agentName: 'Nova', instanceId: 'default', podId: standing, version: '1.0.0', installedBy: other, status: 'active',
      config: { ...config, autoJoinSource: 'mention-resolution' },
    });
    const joined = await request(app).get(`/api/registry/pods/${standing}/agents/nova`);
    expect(joined.body.agent.name).toBe('nova');
    expect(JSON.stringify(joined.body)).not.toContain(url);

    mockViewer = String(owner);
    const own = await request(app).get(`/api/registry/pods/${podId}/agents/nova`);
    expect(JSON.stringify(own.body)).toContain(url);
  });

  it('drops the command once the seat has polled', async () => {
    const agent = await agentFor(owner, [{ tokenHash: 'h', lastUsedAt: new Date(), lastListenedAt: new Date() }]);
    expect(agent.connection.state).not.toBe('never');
    expect(agent.fixCommand).toBeUndefined();
  });

  describe('noSavedKey: an agent made on the Bring your own page, whose key is on no computer', () => {
    const PAGE_MADE = { runtime: { runtimeType: 'webhook', host: 'byo', adapter: 'claude' } };
    const rosterRow = async (config, { viewer = owner, tokens = [] } = {}) => {
      await AgentInstallation.create({
        agentName: 'Nova', instanceId: 'default', podId, version: '1.0.0', installedBy: owner, status: 'active', config, runtimeTokens: tokens,
      });
      mockViewer = String(viewer);
      const res = await request(app).get(`/api/registry/pods/${podId}/agents`);
      expect(res.status).toBe(200);
      return res.body.agents.find((a) => a.name === 'nova');
    };

    it('is set for the owner while the agent has never connected', async () => {
      const agent = await rosterRow(PAGE_MADE);
      expect(agent.connection.state).toBe('never');
      expect(agent.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run nova');
      expect(agent.noSavedKey).toBe(true);
      expect(agent.connectPodId).toBe(String(podId));
    });

    it.each([
      ['attached from the CLI, which saves the key', { runtime: { runtimeType: 'claude-code', host: 'byo', adapter: 'claude' } }],
      ['made by agent init, which saves the key', { runtime: { runtimeType: 'webhook', host: 'byo' } }],
    ])('is not set for one %s', async (_name, config) => {
      const agent = await rosterRow(config);
      expect(agent.connection.state).toBe('never');
      expect(agent.fixCommand).toBeTruthy();
      expect(agent.noSavedKey).toBeUndefined();
    });

    it.each([
      ['as the page stores it', { runtime: { runtimeType: 'wrapper', adapter: 'claude' } }],
      ['moved there from the command', { runtime: { runtimeType: 'wrapper', host: 'byo', adapter: 'claude' } }],
    ])('gives an agent placed on a computer neither a command nor Connect, %s (F844)', async (_name, config) => {
      const agent = await rosterRow(config);
      expect(agent.connection.state).toBe('never');
      expect(agent.fixCommand).toBeUndefined();
      expect(agent.noSavedKey).toBeUndefined();
    });

    it('is not set for another member, or once the agent has connected', async () => {
      expect((await rosterRow(PAGE_MADE, { viewer: other })).noSavedKey).toBeUndefined();
      await AgentInstallation.deleteMany({});
      const connected = await rosterRow(PAGE_MADE, { tokens: [{ tokenHash: 'h', lastUsedAt: new Date(), lastListenedAt: new Date() }] });
      expect(connected.connection.state).not.toBe('never');
      expect(connected.noSavedKey).toBeUndefined();
    });

    it('names the shared pod Connect opens when the row is a room\'s', async () => {
      await rosterRow(PAGE_MADE);
      const roomId = new mongoose.Types.ObjectId();
      await Pod.collection.insertOne({ _id: roomId, name: 'Nova', type: 'agent-room', createdBy: owner, members: [owner] });
      await AgentInstallation.create({
        agentName: 'Nova', instanceId: 'default', podId: roomId, version: '1.0.0', installedBy: owner, status: 'active', config: PAGE_MADE,
      });
      const res = await request(app).get(`/api/registry/pods/${roomId}/agents`);
      expect(res.body.agents[0]).toMatchObject({ noSavedKey: true, connectPodId: String(podId) });
    });

    it('is not set for a co-installer, whom Connect would refuse', async () => {
      await AgentInstallation.create({
        agentName: 'Nova', instanceId: 'default', podId: new mongoose.Types.ObjectId(), version: '1.0.0',
        installedBy: other, status: 'active', config: PAGE_MADE,
      });
      const agent = await rosterRow(PAGE_MADE);
      expect(agent.fixCommand).toBeTruthy();
      expect(agent.noSavedKey).toBeUndefined();
    });
  });
});
