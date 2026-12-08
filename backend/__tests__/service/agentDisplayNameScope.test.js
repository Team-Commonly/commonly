// F730 on real Mongo. A new agent's label is suffixed only for a same-named
// agent it shows beside: one that shares a pod with it (the pod it is being
// installed into counts), or a first-party agent's default instance, whose label
// is reserved on the whole instance. The F643 walk saw a BYO "Claude Code" turn
// into "Claude Code (Default)" in a pod where no other Claude Code was.
process.env.PG_HOST = '';

const model = (m) => m.default || m;
const User = model(require('../../models/User'));
const Pod = model(require('../../models/Pod'));
const AgentIdentityService = model(require('../../services/agentIdentityService'));
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');

jest.setTimeout(60000);

describe('an agent label collides only where both agents show (F730)', () => {
  let owner;
  let podA;
  let podB;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);

  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({ username: 'owner', email: 'owner@example.com', password: 'x'.repeat(12) });
    podA = await Pod.create({ name: 'Pod A', createdBy: owner._id, members: [owner._id] });
    podB = await Pod.create({ name: 'Pod B', createdBy: owner._id, members: [owner._id] });
  });

  // Install the way install.ts does: the identity first (told the pod), then the join.
  const install = async (agentName, pod, extra = {}) => {
    const user = await AgentIdentityService.getOrCreateAgentUser(agentName, {
      instanceId: 'default', displayName: 'Claude Code', podId: pod._id, ...extra,
    });
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });
    return user;
  };

  test('a same-named agent in another pod leaves a new install its name', async () => {
    const first = await install('claude-code', podA);
    const walk = await install('f643-claude', podB);
    expect(first.botMetadata.displayName).toBe('Claude Code');
    expect(walk.botMetadata.displayName).toBe('Claude Code');
  });

  test('in the pod they share, the agent that ranks lower takes the suffix', async () => {
    await install('claude-code', podA);
    const second = await install('f643-claude', podA);
    expect(second.botMetadata.displayName).toBe('Claude Code (Default)');
  });

  test('a first-party default keeps its label reserved in every pod', async () => {
    await AgentIdentityService.getOrCreateAgentUser('scout', { instanceId: 'default', podId: podA._id });
    const lookalike = await install('helper', podB, { displayName: 'Scout' });
    expect(lookalike.botMetadata.displayName).toBe('Scout (Default)');
  });

  test('the platform bot\'s label is reserved in every pod, as a first-party one is', async () => {
    await AgentIdentityService.getOrCreateAgentUser('commonly-bot', { instanceId: 'default', podId: podA._id });
    const lookalike = await install('aaa', podB, { displayName: 'Commonly Bot' });
    expect(lookalike.botMetadata.displayName).toBe('Commonly Bot (Default)');
  });

  test('a runtime label such as "Codex" is not reserved: a lookalike alone in its pod keeps it', async () => {
    await AgentIdentityService.getOrCreateAgentUser('codex', { instanceId: 'default', podId: podA._id });
    const own = await install('my-codex', podB, { displayName: 'Codex' });
    expect(own.botMetadata.displayName).toBe('Codex');
  });

  test('a user token issued for a new identity labels it with the pod it is issued into', async () => {
    // Provision and reprovision reach the identity through this issuer before the agent joins.
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    await install('claude-code', podA);
    await issueUserTokenForInstallation({
      agentName: 'f643-claude', instanceId: 'default', displayName: 'Claude Code', podId: podA._id,
      scopes: ['agent:context:read'],
    });
    const issued = await User.findOne({ isBot: true, 'botMetadata.agentName': 'f643-claude' }).lean();
    expect(issued.botMetadata.displayName).toBe('Claude Code (Default)');
  });

  test('an agent relabelled on a refresh is checked against the pods it already belongs to', async () => {
    await install('claude-code', podA);
    // An existing member of pod A with no stored label (the refresh branch writes one).
    const member = await AgentIdentityService.getOrCreateAgentUser('yy-claude', { instanceId: 'default' });
    await User.updateOne({ _id: member._id }, { $unset: { 'botMetadata.displayName': 1 } });
    await Pod.updateOne({ _id: podA._id }, { $addToSet: { members: member._id } });
    const refreshed = await AgentIdentityService.getOrCreateAgentUser('yy-claude', {
      instanceId: 'default', displayName: 'Claude Code',
    });
    expect(refreshed.botMetadata.displayName).toBe('Claude Code (Default)');
  });
});

// The same rule through POST /api/registry/install, the bring-your-own path. The
// route makes the identity before the agent joins, so it must name the pod.
describe('the install route checks the label against the pod it installs into (F730)', () => {
  const express = require('express');
  const request = require('supertest');
  const jwt = require('jsonwebtoken');
  const registryRoutes = require('../../routes/registry');
  const JWT_SECRET = 'test-jwt-secret-display-name-scope';
  let app;
  let ownerToken;
  let podA;
  let podB;

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
  });
  afterAll(closeMongoDb);

  beforeEach(async () => {
    await clearMongoDb();
    const owner = await User.create({
      username: 'byo-owner', email: 'byo-owner@example.com', password: 'x'.repeat(12),
    });
    ownerToken = jwt.sign({ id: owner._id.toString() }, JWT_SECRET);
    podA = await Pod.create({ name: 'Pod A', type: 'chat', createdBy: owner._id, members: [owner._id] });
    podB = await Pod.create({ name: 'Pod B', type: 'chat', createdBy: owner._id, members: [owner._id] });
  });

  const byo = async (agentName, pod) => {
    const res = await request(app)
      .post('/api/registry/install')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        agentName, instanceId: 'default', displayName: 'Claude Code', podId: pod._id.toString(),
        config: { runtime: { runtimeType: 'webhook' } }, scopes: [],
      });
    expect({ status: res.status, body: res.status === 200 ? null : res.body }).toEqual({ status: 200, body: null });
    const user = await User.findOne({ isBot: true, 'botMetadata.agentName': agentName }).lean();
    return user.botMetadata.displayName;
  };

  test('a bring-your-own "Claude Code" keeps its name in its own pod, and is told apart in a shared one', async () => {
    // `claude-code` itself is a built-in name the install route keeps for that agent.
    expect(await byo('alpha-claude', podA)).toBe('Claude Code');
    expect(await byo('f643-claude', podB)).toBe('Claude Code');
    expect(await byo('zz-claude', podA)).toBe('Claude Code (Default)');
  });
});
