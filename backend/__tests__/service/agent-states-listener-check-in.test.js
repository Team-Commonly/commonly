// /agent-states reads listener check-ins (TASK-721), through the real models and
// the real route. The unit suite builds token rows by hand and so cannot see a
// dropped projection field or a stamp written to the wrong store: this one
// writes with `recordListenerCheckIn` and reads back over HTTP.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const podsRouter = require('../../routes/pods');
const { recordListenerCheckIn, resetListenerCheckInThrottle } = require('../../services/agentListenerCheckIn');

const SECRET = 'agent-states-listener-test';
const WRAPPER = { runtimeType: 'webhook', host: 'byo' };

describe('GET /api/pods/:podId/agent-states reads listener check-ins', () => {
  let app; let owner; let pod; let authHeader;

  const install = (agentName, runtimeTokens = []) => AgentInstallation.create({
    agentName,
    instanceId: 'default',
    podId: pod._id,
    version: '1',
    installedBy: owner._id,
    config: new Map([['runtime', WRAPPER]]),
    runtimeTokens,
  });
  const botUser = (agentName, agentRuntimeTokens) => User.create({
    username: agentName,
    email: `${agentName}@test.com`,
    password: 'password123',
    isBot: true,
    botMetadata: { agentName, instanceId: 'default' },
    agentRuntimeTokens,
  });
  const states = async () => {
    const res = await request(app).get(`/api/pods/${pod._id}/agent-states`).set('Authorization', authHeader);
    expect(res.status).toBe(200);
    return Object.fromEntries(res.body.agents.map((a) => [a.agentName, a]));
  };
  // The check-in writes are fire-and-forget, so wait until the stamp is in the
  // database, then read the route once. A fixed 150 ms wait failed in the
  // merge queue under load (two of five runs on 11-04, the file's first test,
  // while a new AgentEvent index built). Polling the route instead runs into
  // its rate limit. A write that never lands still fails the route assertion.
  const landed = async (model, filter) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await model.exists(filter)) return;
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/pods', podsRouter);
    owner = await User.create({ username: 'states-owner', email: 'states-owner@test.com', password: 'password123' });
    pod = await Pod.create({
      name: 'States', type: 'chat', createdBy: owner._id, members: [owner._id], 
    });
    authHeader = `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`;
  });

  afterAll(async () => closeMongoDb());
  beforeEach(() => resetListenerCheckInThrottle());

  it('an MCP call alone is never-connected; a check-in on the User token flips it to listening', async () => {
    const used = new Date();
    await install('mcp-only');
    await botUser('mcp-only', [{ tokenHash: 'h-user', lastUsedAt: used }]);
    expect((await states())['mcp-only'].state).toBe('never-connected');

    recordListenerCheckIn((await User.findOne({ username: 'mcp-only' }))._id, 'h-user');
    await landed(User, { username: 'mcp-only', 'agentRuntimeTokens.lastListenedAt': { $ne: null } });
    expect((await states())['mcp-only'].state).toBe('listening');
  });

  it('a check-in on an installation-only token flips it to listening', async () => {
    await install('install-only', [{ tokenHash: 'h-install', lastUsedAt: new Date() }]);
    expect((await states())['install-only'].state).toBe('never-connected');

    recordListenerCheckIn(null, 'h-install');
    await landed(AgentInstallation, { agentName: 'install-only', 'runtimeTokens.lastListenedAt': { $ne: null } });
    expect((await states())['install-only'].state).toBe('listening');
  });

  // F515: a first run that stopped before waiting told the instance why, by
  // code. The pod's "isn't connected yet" notice reads it from this row, and a
  // check-in after the report takes it off.
  it('a never-connected agent carries why its first run stopped, until it checks in', async () => {
    await install('signed-out');
    const seat = await botUser('signed-out', [{ tokenHash: 'h-signed-out', lastUsedAt: new Date() }]);
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.listenBlocked': { reason: 'harness-signed-out', harness: 'claude', at: new Date() } },
    });
    expect((await states())['signed-out']).toMatchObject({
      state: 'never-connected', listenReason: { reason: 'harness-signed-out', harness: 'claude' },
    });

    // The other report the same check-in clears.
    await User.updateOne({ _id: seat._id }, { $set: { 'botMetadata.harnessMissing': { harness: 'claude', at: new Date() } } });
    recordListenerCheckIn(seat._id, 'h-signed-out');
    await landed(User, { username: 'signed-out', 'agentRuntimeTokens.lastListenedAt': { $ne: null } });
    expect((await states())['signed-out']).not.toHaveProperty('listenReason');
    // The privacy page says the reason itself goes, not only the notice (F840).
    const kept = await User.findById(seat._id).lean();
    expect(kept.botMetadata.listenBlocked).toBeUndefined();
    expect(kept.botMetadata.harnessMissing).toBeUndefined();
  });

  // F689: a first run that found its harness below the version its turns need.
  it('a harness-too-old stop reaches the pod as its reason, with the harness', async () => {
    await install('old-codex');
    const seat = await botUser('old-codex', []);
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.listenBlocked': { reason: 'harness-too-old', harness: 'codex', at: new Date() } },
    });
    expect((await states())['old-codex']).toMatchObject({
      state: 'never-connected', listenReason: { reason: 'harness-too-old', harness: 'codex' },
    });
  });

  // F571: the two sandbox stops ride the same field; the schema keeps them.
  it.each(['sandbox-unavailable', 'unsandboxed-refused'])('a %s stop reaches the pod as its reason', async (reason) => {
    await install(`sbx-${reason}`);
    const seat = await botUser(`sbx-${reason}`, []);
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.listenBlocked': { reason, harness: null, at: new Date() } },
    });
    expect((await states())[`sbx-${reason}`]).toMatchObject({
      state: 'never-connected', listenReason: { reason, harness: null },
    });
  });

  it('a missing harness reads as its own reason, and the newer report wins', async () => {
    await install('no-harness');
    const seat = await botUser('no-harness', []);
    await User.updateOne({ _id: seat._id }, {
      $set: {
        'botMetadata.listenBlocked': { reason: 'node-too-old', harness: null, at: new Date(Date.now() - 60_000) },
        'botMetadata.harnessMissing': { harness: 'codex', at: new Date() },
      },
    });
    expect((await states())['no-harness'].listenReason).toEqual({ reason: 'harness-missing', harness: 'codex' });
  });
});
