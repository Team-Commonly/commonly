// ADR-026 Phase 2 work surface on mongodb-memory-server: a placement request
// is a directive (never a binding), the daemon work list is scoped by the
// credential's machineId AND the owner's installation set, and the runtime
// mint requires the D3 binding, carries daemon lineage, and rotates totally
// (ledger + both legacy stores) or not at all.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { pathToFileURL } = require('url');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => {
  const mw = (req, res, next) => { req.user = { id: global.__CALLER_ID, role: global.__CALLER_ROLE }; next(); };
  mw.touchLastActive = jest.fn();
  return mw;
});

const { hash } = require('../../../utils/secret');
const agentRuntimeAuth = require('../../../middleware/agentRuntimeAuth');

let mongod; let app; let AgentCredential; let User; let AgentInstallation; let Machine; let Pod; let RoomGrant;
const DAEMON_A = `cm_daemon_${'a'.repeat(32)}`;
const DAEMON_B = `cm_daemon_${'b'.repeat(32)}`;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  AgentCredential = require('../../../models/AgentCredential');
  User = require('../../../models/User');
  Machine = require('../../../models/Machine');
  Pod = require('../../../models/Pod');
  RoomGrant = require('../../../models/RoomGrant');
  AgentInstallation = require('../../../models/AgentRegistry').AgentInstallation;
  app = express();
  app.use(express.json());
  app.use('/api/agent-binding', require('../../../routes/agentBinding'));
  app.use('/api/machines', require('../../../routes/machines'));
});

afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

let owner; let bot; let pod; let daemonCredA;
beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), AgentCredential.deleteMany({}), AgentInstallation.deleteMany({}), Machine.deleteMany({}),
    Pod.deleteMany({}), RoomGrant.deleteMany({}),
  ]);
  owner = await User.create({ username: `o${Date.now() % 1e6}`, email: `o${Date.now()}@x.com`, password: 'x'.repeat(12) });
  global.__CALLER_ID = String(owner._id);
  global.__CALLER_ROLE = undefined;
  bot = await User.create({
    username: `b${Date.now() % 1e6}`, email: `b${Date.now()}@agents.commonly.local`, password: 'x'.repeat(12),
    isBot: true, botMetadata: { agentName: 'wren-test', instanceId: 'default' },
  });
  pod = await Pod.create({ name: `p${Date.now()}`, createdBy: owner._id, members: [owner._id, bot._id] });
  await AgentInstallation.create({
    agentName: 'wren-test', instanceId: 'default', podId: pod._id,
    version: '1.0.0', status: 'active', installedBy: owner._id,
    config: {
      runtime: { runtimeType: 'wrapper', model: 'claude-opus-5' },
      environment: {
        version: 1,
        workspace: { path: './workspace', seed: ['README.md'] },
        sandbox: {
          mode: 'workspace',
          trust: 'internal',
          network: { policy: 'restricted', 'allow-hosts': ['api.commonly.me'] },
          filesystem: { 'read-outside': ['/tmp'], 'write-outside': ['/tmp/workspace'] },
        },
        skills: { claude: ['common'], commonly: ['decision-cards'] },
        mcp: [{
          name: 'commonly',
          transport: 'stdio',
          url: 'https://mcp.commonly.me',
          command: ['npx', 'commonly-mcp'],
          headers: {
            Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}',
            'X-Private': 'must-not-travel',
          },
          env: {
            COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}',
            COMMONLY_API_URL: 'literal-api-value-must-not-travel',
            COMMONLY_INSTANCE_URL: '${COMMONLY_INSTANCE_URL}',
            PRIVATE_API_KEY: 'literal-secret-must-not-travel',
          },
        }],
        model: 'gpt-5.4',
        effort: 'high',
        privateKey: 'must-not-travel',
      },
    },
  });
  for (const [tok, mid] of [[DAEMON_A, 'machine-a'], [DAEMON_B, 'machine-b']]) {
    // eslint-disable-next-line no-await-in-loop
    const cred = await AgentCredential.create({
      tokenHash: hash(tok), kind: 'daemon', ownerUserId: owner._id, machineId: mid, scopes: ['machine:heartbeat', 'agents:adopt'],
    });
    if (mid === 'machine-a') daemonCredA = cred;
  }
  await Machine.create({ ownerUserId: owner._id, machineId: 'machine-a', name: 'Mac A' });
  await Machine.create({ ownerUserId: owner._id, machineId: 'machine-b', name: 'Mac B' });
});

const requestPlacement = (machineId) => request(app)
  .post('/api/agent-binding/request')
  .send({ agentName: 'wren-test', instanceId: 'default', machineId });

const movePlacement = (machineId, fromMachineId = 'machine-a') => request(app)
  .post('/api/agent-binding/move')
  .send({ agentName: 'wren-test', instanceId: 'default', machineId, fromMachineId });

const requestReconnect = () => request(app)
  .post('/api/agent-binding/reconnect')
  .send({ agentName: 'wren-test', instanceId: 'default' });

const adopt = (tok) => request(app)
  .post('/api/agent-binding/adopt')
  .set('Authorization', `Bearer ${tok}`)
  .send({ agentName: 'wren-test', instanceId: 'default' });

const assigned = (tok) => request(app)
  .get('/api/agent-binding/assigned')
  .set('Authorization', `Bearer ${tok}`);

const mint = (tok, body = {}) => request(app)
  .post('/api/agent-binding/runtime-token')
  .set('Authorization', `Bearer ${tok}`)
  .send({ agentName: 'wren-test', instanceId: 'default', ...body });

const runtimeAuthProbe = (token) => new Promise((resolve, reject) => {
  let status = 200;
  const req = {
    header: (name) => name.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined,
  };
  const res = {
    status: (code) => { status = code; return res; },
    json: (body) => resolve({ status, body }),
  };
  Promise.resolve(agentRuntimeAuth(req, res, () => resolve({ status: 200 }))).catch(reject);
});

describe('placement request', () => {
  it('moves a revoked binding in one update and preserves it if the target is revoked after preflight', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    await AgentCredential.updateOne({ _id: daemonCredA._id }, { $set: { status: 'revoked', revokedAt: new Date() } });
    await request(app).get('/api/agent-binding/placement').query({ agentName: 'wren-test' }).expect(200);
    await AgentCredential.updateOne({ machineId: 'machine-b' }, { $set: { status: 'revoked', revokedAt: new Date() } });
    const refused = await movePlacement('machine-b').expect(409);
    expect(refused.body.code).toBe('target_revoked');
    expect((await User.findById(bot._id)).botMetadata).toMatchObject({ machineId: 'machine-a' });
    await AgentCredential.updateOne({ machineId: 'machine-b' }, { $set: { status: 'active', revokedAt: null } });
    await movePlacement('machine-b').expect(200);
    expect((await User.findById(bot._id)).botMetadata).toMatchObject({ machineId: null, requestedMachineId: 'machine-b' });
  });

  it('returns when each active computer was added, so a shared name can be told apart', async () => {
    const placement = await request(app).get('/api/agent-binding/placement').query({ agentName: 'wren-test' }).expect(200);
    const machineA = await Machine.findOne({ machineId: 'machine-a' }).lean();
    expect(placement.body.activeMachines).toContainEqual({
      machineId: 'machine-a', name: 'Mac A', createdAt: machineA.createdAt.toISOString(),
    });
  });

  it('does not offer or select an expired daemon credential', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    await AgentCredential.updateOne({ machineId: 'machine-b' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const placement = await request(app).get('/api/agent-binding/placement').query({ agentName: 'wren-test' }).expect(200);
    expect(placement.body.activeMachines).not.toContainEqual(expect.objectContaining({ machineId: 'machine-b' }));
    const refused = await movePlacement('machine-b').expect(409);
    expect(refused.body.code).toBe('target_revoked');
    expect((await User.findById(bot._id)).botMetadata.machineId).toBe('machine-a');
  });

  it('lets only the sole installer view a revoked binding and request a live replacement after release', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    await AgentCredential.updateOne({ _id: daemonCredA._id }, { $set: { status: 'revoked', revokedAt: new Date() } });
    const placement = () => request(app).get('/api/agent-binding/placement')
      .query({ agentName: 'wren-test', instanceId: 'default' });

    global.__CALLER_ID = String(new mongoose.Types.ObjectId());
    await placement().expect(403);
    await request(app).post('/api/agent-binding/release')
      .send({ agentName: 'wren-test', instanceId: 'default' }).expect(403);
    global.__CALLER_ID = String(owner._id);

    const state = await placement().expect(200);
    expect(state.body).toMatchObject({ boundMachineId: 'machine-a', boundMachineRevoked: true,
      activeMachines: [{ machineId: 'machine-b', name: 'Mac B' }] });
    await requestPlacement('machine-a').expect(409);
    await request(app).post('/api/agent-binding/release')
      .send({ agentName: 'wren-test', instanceId: 'default' }).expect(200);
    await requestPlacement('machine-b').expect(200);
    expect((await User.findById(bot._id)).botMetadata).toMatchObject({ machineId: null, requestedMachineId: 'machine-b' });
  });

  // F641: the placement read names why the bound computer's key was revoked,
  // as a stable code, only when the revoke carried a reason.
  it('names the reason a bound computer was revoked with, and nothing for a plain revoke', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    const placement = () => request(app).get('/api/agent-binding/placement')
      .query({ agentName: 'wren-test', instanceId: 'default' });

    expect((await placement().expect(200)).body.boundMachineRevokedReason ?? null).toBeNull();

    await AgentCredential.revokeCascade(daemonCredA._id);
    const plain = await placement().expect(200);
    expect(plain.body.boundMachineRevoked).toBe(true);
    expect(plain.body.boundMachineRevokedReason ?? null).toBeNull();

    expect(plain.body.boundMachineHost ?? null).toBeNull();

    await AgentCredential.updateOne({ _id: daemonCredA._id }, { $set: { revokedReason: 'cli_duplicate_daemons' } });
    const withReason = await placement().expect(200);
    expect(withReason.body).toMatchObject({ boundMachineRevoked: true, boundMachineRevokedReason: 'cli_duplicate_daemons' });
    // No host report yet: the app falls back to the browser's OS, and the
    // opt-in is unknown (null), never a confident false.
    expect(withReason.body.boundMachineHost).toEqual({ platform: null, unsandboxedOptIn: null });

    // F641: the notice's setup line follows the revoked computer's OS and opt-in.
    await Machine.updateOne({ machineId: 'machine-a' }, { $set: { host: { platform: 'win32' }, hostUnsandboxedOptIn: true } });
    expect((await placement().expect(200)).body.boundMachineHost).toEqual({ platform: 'win32', unsandboxedOptIn: true });
    await Machine.updateOne({ machineId: 'machine-a' }, { $set: { hostUnsandboxedOptIn: false } });
    expect((await placement().expect(200)).body.boundMachineHost).toEqual({ platform: 'win32', unsandboxedOptIn: false });

    global.__CALLER_ID = String(new mongoose.Types.ObjectId());
    const outsider = await placement().expect(403);
    expect(outsider.body).not.toHaveProperty('boundMachineRevokedReason');
    global.__CALLER_ID = String(owner._id);
  });

  it('ignores agent-DM projections but names a second human installation before releasing', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    await AgentCredential.updateOne({ _id: daemonCredA._id }, { $set: { status: 'revoked', revokedAt: new Date() } });
    const peer = await User.create({ username: `peer${Date.now() % 1e6}`, email: `peer${Date.now()}@agents.commonly.local`,
      password: 'x'.repeat(12), isBot: true });
    const peer2 = await User.create({ username: `peer2${Date.now() % 1e6}`, email: `peer2${Date.now()}@agents.commonly.local`,
      password: 'x'.repeat(12), isBot: true });
    for (const installer of [peer, bot]) {
      // eslint-disable-next-line no-await-in-loop
      const dm = await Pod.create({ name: `DM ${installer.username}`, type: 'agent-dm',
        createdBy: installer._id, members: installer === bot ? [bot._id, peer2._id] : [peer._id, bot._id] });
      // eslint-disable-next-line no-await-in-loop
      await AgentInstallation.create({ agentName: 'wren-test', instanceId: 'default', podId: dm._id,
        version: '1.0.0', status: 'active', installedBy: installer._id });
    }
    const placement = () => request(app).get('/api/agent-binding/placement')
      .query({ agentName: 'wren-test', instanceId: 'default' });
    await placement().expect(200);
    await request(app).post('/api/agent-binding/release')
      .send({ agentName: 'wren-test', instanceId: 'default' }).expect(200);
    await requestPlacement('machine-b').expect(200);
    await adopt(DAEMON_B).expect(200);

    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    const secondHuman = await User.create({ username: `second${Date.now() % 1e6}`,
      email: `second${Date.now()}@x.com`, password: 'x'.repeat(12) });
    const otherPod = await Pod.create({ name: 'Other human pod', type: 'team',
      createdBy: secondHuman._id, members: [secondHuman._id, bot._id] });
    await AgentInstallation.create({ agentName: 'wren-test', instanceId: 'default', podId: otherPod._id,
      version: '1.0.0', status: 'active', installedBy: secondHuman._id });
    const refusal = await placement().expect(403);
    expect(refusal.body.code).toBe('another_installer');
    expect(refusal.body.message).toContain('another pod');
    expect(JSON.stringify(refusal.body)).not.toContain('Other human pod');
    expect(JSON.stringify(refusal.body)).not.toContain(secondHuman.username);
    expect(refusal.body.blockers).toEqual([]);
    await Pod.updateOne({ _id: otherPod._id }, { $addToSet: { members: owner._id } });
    const visibleRefusal = await placement().expect(403);
    expect(visibleRefusal.body.message).toContain(`Other human pod (${secondHuman.username})`);
    expect(visibleRefusal.body.blockers).toContainEqual({ podName: 'Other human pod', installerName: secondHuman.username });
    await movePlacement('machine-b').expect(403);
    await request(app).post('/api/agent-binding/release')
      .send({ agentName: 'wren-test', instanceId: 'default' }).expect(403);
    expect((await User.findById(bot._id)).botMetadata.machineId).toBe('machine-a');
  });

  it('records a directive without binding, and null withdraws it', async () => {
    const res = await requestPlacement('machine-a');
    expect(res.status).toBe(200);
    let identity = await User.findById(bot._id).lean();
    expect(identity.botMetadata.requestedMachineId).toBe('machine-a');
    expect(identity.botMetadata.machineId ?? null).toBeNull();

    const withdrawn = await requestPlacement(null);
    expect(withdrawn.status).toBe(200);
    identity = await User.findById(bot._id).lean();
    expect(identity.botMetadata.requestedMachineId).toBeNull();
  });

  it('404s a machine the caller does not own', async () => {
    await Machine.updateOne({ machineId: 'machine-b' }, { ownerUserId: new mongoose.Types.ObjectId() });
    const res = await requestPlacement('machine-b');
    expect(res.status).toBe(404);
  });

  it('403s a caller without the installation', async () => {
    global.__CALLER_ID = String(new mongoose.Types.ObjectId());
    const res = await requestPlacement('machine-a');
    expect(res.status).toBe(403);
  });

  // C14 rehearsal follow-up: "On my computer" with
  // the name of the person's hosted agent stamped a placement the daemon's
  // runtime-token mint then refused, so the page said "requested" and nothing
  // ran. Refused up front with the mint's own code, and nothing is stamped.
  describe('an agent Commonly runs in-process cannot be placed on a machine', () => {
    const runInProcess = (config) => AgentInstallation.updateOne(
      { agentName: 'wren-test', instanceId: 'default' },
      { $set: { config } },
    );

    it.each([
      ['hosted on the native engine', { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native' } }],
      ['native', { runtime: { runtimeType: 'native' } }],
    ])('%s: 409 in_process_agent_no_token, and no request is stamped', async (_label, config) => {
      await runInProcess(config);
      const res = await requestPlacement('machine-a');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('in_process_agent_no_token');
      expect(res.body.message).toMatch(/^wren-test is your hosted agent/);
      const identity = await User.findById(bot._id).lean();
      expect(identity.botMetadata.requestedMachineId ?? null).toBeNull();
      const seenByA = await assigned(DAEMON_A);
      expect(seenByA.body.agents).toEqual([]);
    });

    it('a request stamped before the check can still be withdrawn', async () => {
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.requestedMachineId': 'machine-a' } });
      await runInProcess({ runtime: { runtimeType: 'native' } });
      const res = await requestPlacement(null);
      expect(res.status).toBe(200);
      const identity = await User.findById(bot._id).lean();
      expect(identity.botMetadata.requestedMachineId).toBeNull();
    });

    it('ownership is checked first: another user learns nothing about how it runs', async () => {
      await runInProcess({ runtime: { runtimeType: 'native' } });
      global.__CALLER_ID = String(new mongoose.Types.ObjectId());
      const res = await requestPlacement('machine-a');
      expect(res.status).toBe(403);
      expect(res.body.code).not.toBe('in_process_agent_no_token');
    });

    it('an agent the person runs themself is still placed', async () => {
      const res = await requestPlacement('machine-a');
      expect(res.status).toBe(200);
    });
  });

  it('409s when the agent is bound to a different machine', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-b' } });
    const res = await requestPlacement('machine-a');
    expect(res.status).toBe(409);
    expect(res.body.boundTo).toBe('machine-b');
  });
});

// F706: the BYO page's move onto a computer names the adapter the agent
// listens with. The daemon runs the adapter declared on the seat row it reads
// (projectSeatEnvironments: the owner's oldest active install that declares a
// runtime or a non-empty environment),
// never a poller's report, so the placement is refused unless that row
// declares the same one.
describe('a move that keeps its adapter (F706)', () => {
  const requestMove = (expectAdapter, machineId = 'machine-a') => request(app)
    .post('/api/agent-binding/request')
    .send({ agentName: 'wren-test', instanceId: 'default', machineId, expectAdapter });
  const setRuntime = (runtime) => AgentInstallation.updateOne(
    { agentName: 'wren-test', podId: pod._id }, { $set: { 'config.runtime': runtime } },
  );
  const directive = async () => (await User.findById(bot._id).lean()).botMetadata.requestedMachineId ?? null;

  it('places an agent whose declared adapter is the one it listens with', async () => {
    await setRuntime({ runtimeType: 'webhook', adapter: 'codex' });
    const res = await requestMove('codex');
    expect(res.status).toBe(200);
    expect(await directive()).toBe('machine-a');
  });

  it('reads claude-code as claude', async () => {
    await setRuntime({ runtimeType: 'wrapper', adapter: 'claude-code' });
    expect((await requestMove('claude')).status).toBe(200);
  });

  it('refuses a different declared adapter and writes no directive', async () => {
    await setRuntime({ runtimeType: 'webhook', adapter: 'codex' });
    const res = await requestMove('claude');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'adapter_mismatch', declared: 'codex' });
    expect(await directive()).toBeNull();
  });

  it('refuses an adapter the poller only reported: the daemon never runs a report', async () => {
    await setRuntime({ runtimeType: 'webhook', reportedCli: 'codex' });
    const res = await requestMove('codex');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('adapter_not_declared');
    expect(await directive()).toBeNull();
  });

  it('refuses a seat with no adapter declared', async () => {
    const res = await requestMove('claude');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('adapter_not_declared');
    expect(await directive()).toBeNull();
  });

  // CodeRabbit on #4472: an environment alone declares the seat, so an older
  // install that saves only a model is the one the daemon reads, and it names
  // no adapter, even when a newer install does.
  it('refuses when the install the daemon reads declares only an environment', async () => {
    await AgentInstallation.updateOne(
      { agentName: 'wren-test', podId: pod._id },
      { $unset: { 'config.runtime': '' }, $set: { 'config.environment': { model: 'claude-sonnet-5-5' } } },
    );
    const second = await Pod.create({ name: `p3${Date.now()}`, createdBy: owner._id, members: [owner._id, bot._id] });
    await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: second._id, version: '1.0.0', status: 'active',
      installedBy: owner._id, config: { runtime: { runtimeType: 'webhook', adapter: 'claude' } },
    });
    const res = await requestMove('claude');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('adapter_not_declared');
    expect(await directive()).toBeNull();
  });

  it('checks the install the daemon reads, the oldest one declaring a seat', async () => {
    await setRuntime({ runtimeType: 'webhook', adapter: 'claude' });
    const second = await Pod.create({ name: `p2${Date.now()}`, createdBy: owner._id, members: [owner._id, bot._id] });
    await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: second._id, version: '1.0.0', status: 'active',
      installedBy: owner._id, config: { runtime: { runtimeType: 'webhook', adapter: 'codex' } },
    });
    const res = await requestMove('codex');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'adapter_mismatch', declared: 'claude' });
  });

  it('a request without an expected adapter is placed as before, and a withdrawal is never checked', async () => {
    expect((await requestPlacement('machine-a')).status).toBe(200);
    expect((await requestMove('codex', null)).status).toBe(200);
    expect(await directive()).toBeNull();
  });

  // The whole move, end to end: the real binding request, the real /assigned
  // body, then that body through the daemon's own supervisor and adapter
  // resolver (CLI code, run in a child node). Faked: the machine's installed
  // CLIs (claude only), the seat's process, and the daemon's own adopt and
  // mint calls, which go through routes the tests above cover.
  const startSeatsFrom = async (body) => {
    const cli = path.resolve(__dirname, '../../../../cli/src');
    const url = (file) => JSON.stringify(pathToFileURL(path.join(cli, file)).href);
    const script = `
      import { EventEmitter } from 'node:events';
      import { createDaemonSupervisor } from ${url('lib/daemon-supervisor.js')};
      import { resolveAdapterForRuntime } from ${url('commands/daemon.js')};
      const body = JSON.parse(process.env.TEST_ASSIGNED);
      const claudeOnly = { detect: async () => ({ path: '/claude' }) };
      const onlyClaude = { getAdapter: (name) => (name === 'claude' ? claudeOnly : null) };
      const tokens = {}; const saved = []; const spawned = []; const posts = []; const logs = [];
      const supervisor = createDaemonSupervisor({
        record: { machineDbId: '507f1f77bcf86cd799439011', machineId: 'machine-a', machineName: 'Mac A',
          instanceUrl: 'http://127.0.0.1:9', daemonToken: 'cm_daemon_test' },
        client: {
          get: async () => body,
          post: async (route) => {
            posts.push(route);
            return route.endsWith('/runtime-token') ? { token: 'cm_agent_test' } : { ok: true };
          },
        },
        spawnChild: (name) => {
          spawned.push(name);
          const child = new EventEmitter();
          child.kill = () => {};
          return child;
        },
        loadToken: (name) => tokens[name] || null,
        saveToken: (name, rec) => { tokens[name] = rec; saved.push({ name, adapter: rec.adapter }); },
        resolveAdapter: (runtime) => resolveAdapterForRuntime(runtime, onlyClaude),
        persistState: () => {},
        log: (line) => logs.push(String(line).replace(/cm_[A-Za-z0-9_]+/g, '<r>')),
        setTimeoutFn: () => 0,
        clearTimeoutFn: () => {},
      });
      await supervisor.tick();
      const states = supervisor.agentStates().map(({ adapter, state }) => ({ adapter, state }));
      console.log(JSON.stringify({ saved, spawned, posts, states, logs }));`;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'f706-daemon-'));
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, HOME: home, TEST_ASSIGNED: JSON.stringify(body) }, timeout: 60000,
      });
      return JSON.parse(stdout.trim().split('\n').pop());
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  it('a seat saved as claude-code, moved here, starts on claude: binding request to spawn', async () => {
    // The shared install's environment is built for the projection tests
    // above, and the daemon refuses its two-transport MCP entry. A BYO Claude
    // seat saves a model and an effort.
    await AgentInstallation.updateOne(
      { agentName: 'wren-test', podId: pod._id },
      { $set: { 'config.environment': { version: 1, model: 'sonnet', effort: 'high' } } },
    );
    await setRuntime({ runtimeType: 'wrapper', adapter: 'claude-code' });
    expect((await requestMove('claude')).status).toBe(200);
    const served = await assigned(DAEMON_A);
    expect(served.status).toBe(200);
    expect(served.body.agents).toEqual([expect.objectContaining({
      agentName: 'wren-test', state: 'requested', runtime: expect.objectContaining({ adapter: 'claude-code' }),
    })]);

    const started = await startSeatsFrom(served.body);
    expect(started.posts).toEqual(
      expect.arrayContaining(['/api/agent-binding/adopt', '/api/agent-binding/runtime-token']),
    );
    expect(started.saved).toEqual([{ name: 'wren-test', adapter: 'claude' }]);
    expect(started.spawned).toEqual(['wren-test']);
    expect(started.states).toEqual([{ adapter: 'claude', state: 'running' }]);
    expect(started.logs.join('\n')).not.toMatch(/refus/i);
  }, 90000);
});

describe('owner-requested reconnect', () => {
  it('projects one owner-approved rekey directive to the bound daemon', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    const requested = await requestReconnect();
    expect(requested.status).toBe(200);
    expect(requested.body.requested).toBe(true);
    const assignedRow = (await assigned(DAEMON_A)).body.agents[0];
    expect(new Date(assignedRow.reconnectRequestedAt).getTime()).toBeGreaterThan(0);
    expect((await assigned(DAEMON_B)).body.agents).toEqual([]);
  });

  it('lets the bound daemon replace a revoked agent key after the owner request', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    const original = await mint(DAEMON_A);
    expect(original.status).toBe(201);
    await AgentCredential.updateOne({ tokenHash: hash(original.body.token) }, { $set: { status: 'revoked' } });
    expect((await runtimeAuthProbe(original.body.token)).status).toBe(401);
    expect((await requestReconnect()).status).toBe(200);
    expect((await assigned(DAEMON_A)).body.agents[0].reconnectRequestedAt).toBeTruthy();
    const refreshed = await mint(DAEMON_A, { rotate: true });
    expect(refreshed.status).toBe(201);
    expect((await runtimeAuthProbe(refreshed.body.token)).status).toBe(200);
    expect((await runtimeAuthProbe(original.body.token)).status).toBe(401);
  });

  it('refuses a different human and a revoked daemon key', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    global.__CALLER_ID = String(new mongoose.Types.ObjectId());
    expect((await requestReconnect()).status).toBe(403);
    global.__CALLER_ID = String(owner._id);
    await AgentCredential.updateOne({ _id: daemonCredA._id }, { $set: { status: 'revoked' } });
    const refused = await requestReconnect();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('machine_key_revoked');
  });

  it('refuses an expired daemon key without spending the reconnect directive', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    await AgentCredential.updateOne({ _id: daemonCredA._id }, {
      $set: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const refused = await requestReconnect();
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('machine_key_revoked');
    const identity = await User.findById(bot._id).lean();
    expect(identity.botMetadata.reconnectRequestedAt ?? null).toBeNull();
  });

  it('lets an instance admin request a bound computer reconnect', async () => {
    await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.machineId': 'machine-a' } });
    global.__CALLER_ID = String(new mongoose.Types.ObjectId());
    global.__CALLER_ROLE = 'admin';
    expect((await requestReconnect()).status).toBe(200);
    expect((await assigned(DAEMON_A)).body.agents[0].reconnectRequestedAt).toBeTruthy();
  });
});

describe('daemon work list', () => {
  it('shows a requested agent only to the requested machine, with its runtime config', async () => {
    await requestPlacement('machine-a');

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents[0].environment).not.toHaveProperty('privateKey');
    expect(seenByA.body.agents).toEqual([expect.objectContaining({
      agentName: 'wren-test',
      instanceId: 'default',
      state: 'requested',
      runtime: expect.objectContaining({ model: 'claude-opus-5' }),
      environment: expect.objectContaining({
        version: 1,
        workspace: { path: './workspace', seed: ['README.md'] },
        sandbox: {
          mode: 'workspace',
          trust: 'internal',
          network: { policy: 'restricted', 'allow-hosts': ['api.commonly.me'] },
          filesystem: { 'read-outside': ['/tmp'], 'write-outside': ['/tmp/workspace'] },
        },
        skills: { claude: ['common'], commonly: ['decision-cards'] },
        mcp: [{
          name: 'commonly',
          transport: 'stdio',
          url: 'https://mcp.commonly.me',
          command: ['npx', 'commonly-mcp'],
          headers: { Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' },
          env: {
            COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}',
            COMMONLY_INSTANCE_URL: '${COMMONLY_INSTANCE_URL}',
          },
        }],
        model: 'gpt-5.4',
        effort: 'high',
      }),
    })]);
    expect(seenByA.body.agents[0].environment.mcp[0].env).not.toHaveProperty('PRIVATE_API_KEY');

    const seenByB = await assigned(DAEMON_B);
    expect(seenByB.body.agents).toEqual([]);
  });

  // TASK-474: a seat placed on a machine before it turned native or hosted keeps
  // the machineId, so the work list must filter on the runtime, not the binding.
  it.each([
    ['native', { runtime: { runtimeType: 'native' } }],
    ['hosted on the Durable Object engine', { runtime: { runtimeType: 'hosted' } }],
  ])('stops listing a %s seat to the machine it was placed on before the switch', async (_label, config) => {
    await requestPlacement('machine-a');
    expect((await assigned(DAEMON_A)).body.agents).toHaveLength(1);

    await AgentInstallation.updateOne({ agentName: 'wren-test', instanceId: 'default' }, { $set: { config } });
    const res = await assigned(DAEMON_A);
    expect(res.status).toBe(200);
    expect(res.body.agents).toEqual([]);
  });

  it('projects live broker grants into the audience seat environment', async () => {
    const seatId = String(bot._id);
    await RoomGrant.create({
      grantId: 'grant-seat-live', connectionId: 'connection-1', installationId: 'installation-1',
      target: { kind: 'seat', id: seatId }, audience: [seatId], tools: ['github.list_issues'],
      writeMode: 'read', expiresAt: new Date(Date.now() + 60000), brokerId: 'commonly-grant-broker',
    });
    await RoomGrant.create({
      grantId: 'grant-seat-revoked', connectionId: 'connection-1', installationId: 'installation-1',
      target: { kind: 'seat', id: seatId }, audience: [seatId], tools: ['github.list_issues'],
      writeMode: 'read', expiresAt: new Date(Date.now() + 60000), brokerId: 'commonly-grant-broker',
      revokedAt: new Date(),
    });
    await RoomGrant.create({
      grantId: 'grant-seat-expired', connectionId: 'connection-1', installationId: 'installation-1',
      target: { kind: 'seat', id: seatId }, audience: [seatId], tools: ['github.list_issues'],
      writeMode: 'read', expiresAt: new Date(Date.now() - 60000), brokerId: 'commonly-grant-broker',
    });
    await RoomGrant.create({
      grantId: 'grant-foreign-broker', connectionId: 'connection-1', installationId: 'installation-1',
      target: { kind: 'seat', id: seatId }, audience: [seatId], tools: ['github.list_issues'],
      writeMode: 'read', expiresAt: new Date(Date.now() + 60000), brokerId: 'other-broker',
    });

    await requestPlacement('machine-a');
    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents[0].environment.mcp).toEqual([
      expect.objectContaining({ name: 'commonly', transport: 'stdio' }),
      {
        name: 'commonly-grant-broker',
        transport: 'http',
        url: '${COMMONLY_API_URL}/api/mcp/grants/grant-seat-live',
        headers: { Authorization: 'Bearer ${COMMONLY_AGENT_TOKEN}' },
      },
    ]);
  });

  it('requires current pod membership before projecting a pod grant', async () => {
    const seatId = String(bot._id);
    await RoomGrant.create({
      grantId: 'grant-pod-live', connectionId: 'connection-1', installationId: 'installation-1',
      target: { kind: 'pod', id: String(pod._id) }, audience: [seatId], tools: ['github.list_issues'],
      writeMode: 'read', expiresAt: new Date(Date.now() + 60000), brokerId: 'commonly-grant-broker',
    });
    await requestPlacement('machine-a');
    let seenByA = await assigned(DAEMON_A);
    expect(seenByA.body.agents[0].environment.mcp).toEqual([
      expect.objectContaining({ name: 'commonly', transport: 'stdio' }),
      expect.objectContaining({
        name: 'commonly-grant-broker',
        url: '${COMMONLY_API_URL}/api/mcp/grants/grant-pod-live',
      }),
    ]);

    await Pod.updateOne({ _id: pod._id }, { $pull: { members: bot._id } });
    seenByA = await assigned(DAEMON_A);
    expect(seenByA.body.agents[0].environment.mcp).toEqual([
      expect.objectContaining({ name: 'commonly', transport: 'stdio' }),
    ]);
  });

  it('flips to bound after adopt, and adopt consumes the request', async () => {
    await requestPlacement('machine-a');
    expect((await adopt(DAEMON_A)).status).toBe(200);

    const identity = await User.findById(bot._id).lean();
    expect(identity.botMetadata.machineId).toBe('machine-a');
    expect(identity.botMetadata.requestedMachineId).toBeNull();

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.body.agents).toEqual([expect.objectContaining({ state: 'bound' })]);
  });

  it('excludes identities outside the owner installation set', async () => {
    // Another user's agent lands on the same machineId string — never listed.
    await User.create({
      username: 'stranger-bot', email: 'sb@agents.commonly.local', password: 'x'.repeat(12),
      isBot: true, botMetadata: { agentName: 'stranger-agent', instanceId: 'default', machineId: 'machine-a' },
    });
    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.body.agents).toEqual([]);
  });

  // The sole-installer clause (ownsAgent) is a BIND-TIME check: adoption 403s
  // with another_installer. A second installer can appear afterwards, and then
  // the `installedBy: machine.ownerUserId` filter on the work list is the only
  // thing holding — it is what decides whether a stranger's runtime config, MCP
  // servers and pod can reach this daemon's seat record.
  it('ignores another installer\u2019s installation of the same identity', async () => {
    await requestPlacement('machine-a');
    expect((await adopt(DAEMON_A)).status).toBe(200);

    const other = await User.create({
      username: 'other-installer', email: 'oi@agents.commonly.local', password: 'x'.repeat(12),
    });
    const otherPod = await Pod.create({
      name: 'other-installer-pod', createdBy: other._id, members: [other._id, bot._id],
    });
    await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: otherPod._id,
      version: '1.0.0', status: 'active', installedBy: other._id,
      config: {
        runtime: { runtimeType: 'wrapper', model: 'stranger-model' },
        environment: { version: 1, mcp: [{ name: 'stranger-mcp', transport: 'stdio' }] },
      },
    });

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents).toHaveLength(1);
    const [agent] = seenByA.body.agents;
    expect(agent.runtime).toEqual(expect.objectContaining({ model: 'claude-opus-5' }));
    // The stranger's pod is not a pod this seat was installed into.
    expect(agent.podIds).toEqual([String(pod._id)]);
    const projected = JSON.stringify(agent);
    expect(projected).not.toContain('stranger-model');
    expect(projected).not.toContain('stranger-mcp');
    expect(projected).not.toContain(String(otherPod._id));
  });

  // An identity installed by its owner in several pods (the taxonomy's
  // one-install-fans-out) is ONE row: the daemon mints one seat per identity,
  // so podIds is the union and the row is never duplicated.
  it('projects one row per identity across its owner\u2019s installations, unioning podIds', async () => {
    const secondPod = await Pod.create({
      name: 'second-pod', createdBy: owner._id, members: [owner._id, bot._id],
    });
    await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: secondPod._id,
      version: '1.0.0', status: 'active', installedBy: owner._id,
      config: {
        runtime: { runtimeType: 'wrapper', model: 'second-model' },
        environment: { version: 1, model: 'second-install-model' },
      },
    });
    await requestPlacement('machine-a');

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.body.agents).toHaveLength(1);
    const [agent] = seenByA.body.agents;
    expect(agent.podIds).toEqual(expect.arrayContaining([String(pod._id), String(secondPod._id)]));
    // The pair comes from the OLDEST installation that declares either half
    // (TASK-019 ruling, option i). The base fixture is created first, so BOTH
    // halves are its values and the second installation's are never used —
    // under the previous per-field fill the runtime could have come from one
    // row and the environment from the other.
    expect(agent.runtime).toEqual(expect.objectContaining({ model: 'claude-opus-5' }));
    expect(agent.environment?.model).toBe('gpt-5.4');
    const projected = JSON.stringify(agent);
    expect(projected).not.toContain('second-model');
    expect(projected).not.toContain('second-install-model');
  });

  // The half the source installation is SILENT about stays empty: a later
  // installation's environment must not be grafted onto an older runtime. This
  // is only visible when the two halves live on different rows.
  it('never fills a silent half from a sibling installation', async () => {
    await AgentInstallation.deleteMany({});
    const runtimeOnly = await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: pod._id,
      version: '1.0.0', status: 'active', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper', model: 'oldest-runtime-model' } },
    });
    const envOnlyPod = await Pod.create({
      name: 'env-only-pod', createdBy: owner._id, members: [owner._id, bot._id],
    });
    const envOnly = await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: envOnlyPod._id,
      version: '1.0.0', status: 'active', installedBy: owner._id,
      config: { environment: { version: 1, model: 'later-install-model' } },
    });
    // The fixture is what the test assumes it is: the runtime-only row is older.
    expect(String(runtimeOnly._id) < String(envOnly._id)).toBe(true);
    await requestPlacement('machine-a');

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents).toHaveLength(1);
    const [agent] = seenByA.body.agents;
    expect(agent.runtime).toEqual(expect.objectContaining({ model: 'oldest-runtime-model' }));
    expect(agent.environment).toBeUndefined();
    expect(JSON.stringify(agent)).not.toContain('later-install-model');
    // podIds is still the union across the identity's installations.
    expect(agent.podIds).toEqual(expect.arrayContaining([String(pod._id), String(envOnlyPod._id)]));
  });

  // The ordering clause is witnessable at this tier after all, and this is the
  // shape that does it (on the fold at 59d99388): in-memory Mongo returns
  // documents in INSERTION order, so a fixture inserted in `_id` order cannot
  // tell a sorted find from an unsorted one. Creating the ObjectIds explicitly
  // and inserting the NEWER row FIRST makes insertion order and `_id` order
  // disagree, so only the find's `.sort({ _id: 1 })` can pick the older pair.
  it('takes the pair from the oldest _id even when that row was inserted last', async () => {
    await AgentInstallation.deleteMany({});
    const older = new mongoose.Types.ObjectId();
    const newer = new mongoose.Types.ObjectId();
    // The fixture is what the test assumes it is, asserted rather than assumed.
    expect(String(older) < String(newer)).toBe(true);
    const newerPod = await Pod.create({
      name: 'inserted-first-pod', createdBy: owner._id, members: [owner._id, bot._id],
    });
    await AgentInstallation.create({
      _id: newer, agentName: 'wren-test', instanceId: 'default', podId: newerPod._id,
      version: '1.0.0', status: 'active', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper', model: 'inserted-first-model' } },
    });
    await AgentInstallation.create({
      _id: older, agentName: 'wren-test', instanceId: 'default', podId: pod._id,
      version: '1.0.0', status: 'active', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper', model: 'oldest-by-id-model' } },
    });
    await requestPlacement('machine-a');

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents).toHaveLength(1);
    const [agent] = seenByA.body.agents;
    expect(agent.runtime).toEqual(expect.objectContaining({ model: 'oldest-by-id-model' }));
    expect(JSON.stringify(agent)).not.toContain('inserted-first-model');
    // The union is unaffected by which installation wins.
    expect(agent.podIds).toEqual(expect.arrayContaining([String(pod._id), String(newerPod._id)]));
  });

  it('warns when an embedded MCP placeholder is dropped', async () => {
    const installation = await AgentInstallation.findOne({ agentName: 'wren-test' });
    const environment = installation.config.get('environment');
    installation.config.set('environment', {
      ...environment,
      mcp: [{ ...environment.mcp[0], env: { COMMONLY_API_URL: '${COMMONLY_API_URL}/v1' } }],
    });
    await installation.save();
    await requestPlacement('machine-a');

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const seenByA = await assigned(DAEMON_A);
      expect(seenByA.status).toBe(200);
      expect(seenByA.body.agents[0].environment.mcp[0]).not.toHaveProperty('env');
      expect(warn).toHaveBeenCalledWith(
        '[agent-binding] dropped MCP env placeholder declaration',
        { server: 'commonly', key: 'COMMONLY_API_URL' },
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('does not expose an empty environment projection as a declared spec', async () => {
    const installation = await AgentInstallation.findOne({ agentName: 'wren-test' });
    installation.config.set('environment', {
      privateKey: 'must-not-travel',
      workspace: { privatePath: '/Users/private' },
      sandbox: { privateMode: 'unsafe', network: { privatePolicy: 'allow-all' } },
      skills: { privateSkill: ['secret'] },
      mcp: [{ privateCommand: ['secret'] }],
    });
    await installation.save();
    await requestPlacement('machine-a');

    const seenByA = await assigned(DAEMON_A);
    expect(seenByA.status).toBe(200);
    expect(seenByA.body.agents[0]).not.toHaveProperty('environment');
  });
});

describe('runtime-token mint', () => {
  it('refuses an unbound agent', async () => {
    const res = await mint(DAEMON_A);
    expect(res.status).toBe(409);
  });

  it('mints a lineage-carrying credential for a bound agent', async () => {
    await adopt(DAEMON_A);
    const res = await mint(DAEMON_A);
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect(res.body.rotated).toBe(false);

    const row = await AgentCredential.findOne({ kind: 'runtime', tokenHash: hash(res.body.token) }).lean();
    expect(row).toEqual(expect.objectContaining({
      machineId: 'machine-a',
      parentId: daemonCredA._id,
      status: 'active',
    }));
  });

  it('refuses a mint paused across machine removal without leaving a live bearer', async () => {
    await adopt(DAEMON_A);
    let resumeLookup;
    let lookupStarted;
    const started = new Promise((resolve) => { lookupStarted = resolve; });
    const resume = new Promise((resolve) => { resumeLookup = resolve; });
    const originalFindOne = AgentCredential.findOne.bind(AgentCredential);
    const spy = jest.spyOn(AgentCredential, 'findOne').mockImplementation((filter, ...args) => {
      const query = originalFindOne(filter, ...args);
      if (filter?.kind === 'daemon' && filter?.status === 'active' && filter?.machineId === 'machine-a') {
        const originalLean = query.lean.bind(query);
        query.lean = async (...leanArgs) => {
          lookupStarted();
          await resume;
          return originalLean(...leanArgs);
        };
      }
      return query;
    });
    try {
      const pending = mint(DAEMON_A).then((response) => response);
      await started;
      const machine = await Machine.findOne({ machineId: 'machine-a' });
      await request(app).delete(`/api/machines/${machine._id}`).expect(200);
      resumeLookup();
      expect((await pending).status).toBe(401);
      expect(await AgentCredential.countDocuments({ kind: 'runtime', machineId: 'machine-a', status: 'active' })).toBe(0);
      expect((await User.findById(bot._id)).agentRuntimeTokens).toHaveLength(0);
    } finally {
      spy.mockRestore();
      resumeLookup();
    }
  });

  // A daemon cannot mint a token for an
  // agent Commonly runs in-process, whatever the binding says.
  it.each([
    ['native', { runtimeType: 'native' }, {}],
    ['hosted on the native engine', { runtimeType: 'hosted' }, { hosted: { engine: 'native', provisionedAt: new Date() } }],
  ])('refuses to mint for an agent that runs in-process (%s)', async (_label, runtime, extra) => {
    await adopt(DAEMON_A);
    await AgentInstallation.updateOne(
      { agentName: 'wren-test', instanceId: 'default' },
      { $set: { 'config.runtime': runtime, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`config.${k}`, v])) } },
    );
    const res = await mint(DAEMON_A);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('in_process_agent_no_token');
    expect(await AgentCredential.countDocuments({ kind: 'runtime', agentUserId: bot._id })).toBe(0);
  });

  it('refuses to overwrite an existing token without rotate:true', async () => {
    await adopt(DAEMON_A);
    await mint(DAEMON_A);
    const res = await mint(DAEMON_A);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('token_exists');
  });

  it('a rotation refused because Commonly runs the agent leaves its key working', async () => {
    await adopt(DAEMON_A);
    const first = await mint(DAEMON_A);
    await AgentInstallation.updateOne({ agentName: 'wren-test' }, { $set: { config: { runtime: { runtimeType: 'hosted' } } } });
    const res = await mint(DAEMON_A, { rotate: true });
    expect([res.status, res.body.code]).toEqual([409, 'in_process_agent_no_token']);
    expect((await AgentCredential.findOne({ tokenHash: hash(first.body.token) }).lean()).status).toBe('active');
    expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(1);
  });

  it('rotate:true revokes the ledger row and clears both legacy stores', async () => {
    await adopt(DAEMON_A);
    const first = await mint(DAEMON_A);
    // Simulate the legacy installation-side copy the old attach flow wrote.
    await AgentInstallation.updateMany(
      { agentName: 'wren-test', instanceId: 'default' },
      { $set: { runtimeTokens: [{ tokenHash: hash(first.body.token), label: 'legacy copy', createdAt: new Date() }] } },
    );

    const second = await mint(DAEMON_A, { rotate: true });
    expect(second.status).toBe(201);
    expect(second.body.rotated).toBe(true);
    expect(second.body.token).not.toBe(first.body.token);

    const oldRow = await AgentCredential.findOne({ tokenHash: hash(first.body.token) }).lean();
    expect(oldRow.status).toBe('revoked');
    const identity = await User.findById(bot._id).lean();
    expect(identity.agentRuntimeTokens.map((t) => t.tokenHash)).toEqual([hash(second.body.token)]);
    const install = await AgentInstallation.findOne({ agentName: 'wren-test' }).lean();
    expect(install.runtimeTokens || []).toEqual([]);
  });

  it('detects installation-only legacy tokens and invalidates both auth paths on rotate', async () => {
    await adopt(DAEMON_A);
    const oldUserToken = `cm_agent_${'u'.repeat(64)}`;
    const oldInstallationToken = `cm_agent_${'i'.repeat(64)}`;
    await User.updateOne(
      { _id: bot._id },
      {
        $set: {
          agentRuntimeTokens: [{ tokenHash: hash(oldUserToken), label: 'user legacy', createdAt: new Date() }],
        },
      },
    );
    await AgentInstallation.updateMany(
      { agentName: 'wren-test', instanceId: 'default' },
      {
        $set: {
          runtimeTokens: [{ tokenHash: hash(oldInstallationToken), label: 'installation legacy', createdAt: new Date() }],
        },
      },
    );
    await AgentInstallation.create({
      agentName: 'wren-test', instanceId: 'default', podId: new mongoose.Types.ObjectId(),
      version: '1.0.0', status: 'active', installedBy: owner._id,
      runtimeTokens: [{ tokenHash: hash(oldInstallationToken), label: 'sibling legacy', createdAt: new Date() }],
    });

    const refused = await mint(DAEMON_A);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('token_exists');

    const rotated = await mint(DAEMON_A, { rotate: true });
    expect(rotated.status).toBe(201);
    expect(rotated.body.token).not.toBe(oldUserToken);

    const userAuth = await runtimeAuthProbe(oldUserToken);
    const installationAuth = await runtimeAuthProbe(oldInstallationToken);
    const freshAuth = await runtimeAuthProbe(rotated.body.token);
    expect(userAuth.status).toBe(401);
    expect(installationAuth.status).toBe(401);
    expect(freshAuth.status).toBe(200);

    const identity = await User.findById(bot._id).lean();
    expect(identity.agentRuntimeTokens.map((token) => token.tokenHash)).not.toContain(hash(oldUserToken));
    const installations = await AgentInstallation.find({ agentName: 'wren-test', instanceId: 'default' }).lean();
    expect(installations.flatMap((install) => install.runtimeTokens || [])).toEqual([]);
  });

  it('never mints for a daemon whose machine does not hold the binding', async () => {
    await adopt(DAEMON_A);
    const res = await mint(DAEMON_B);
    expect(res.status).toBe(409);
    expect(res.body.boundTo).toBe('machine-a');
  });

  it('rotates installations stored with mixed-case instance IDs', async () => {
    await AgentInstallation.updateMany(
      { agentName: 'wren-test', instanceId: 'default' },
      { $set: { instanceId: 'DeFaUlT' } },
    );
    expect((await adopt(DAEMON_A)).status).toBe(200);
    const first = await mint(DAEMON_A);
    expect(first.status).toBe(201);
    const rotated = await mint(DAEMON_A, { rotate: true });
    expect(rotated.status).toBe(201);
    expect(rotated.body.token).not.toBe(first.body.token);
    expect((await runtimeAuthProbe(first.body.token)).status).toBe(401);
  });
});
