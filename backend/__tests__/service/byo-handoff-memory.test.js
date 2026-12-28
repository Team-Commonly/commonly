const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { promisify } = require('util');
const { execFile } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentMemory = require('../../models/AgentMemory');
const PodAsset = require('../../models/PodAsset');
const AgentCredential = require('../../models/AgentCredential');
const AgentMessageService = require('../../services/agentMessageService');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const registryRoutes = require('../../routes/registry');
const { appendLongTermMemory } = require('../../services/agentMemoryService');
const { copyInstallHandoffMemory } = require('../../services/installHandoffMemory');
const { hash } = require('../../utils/secret');
const ownerRoutes = require('../../routes/agentMemoryView');
const runtimeRoutes = require('../../routes/agentsRuntime');
const execute = promisify(execFile);
const SECRET = 'handoff-memory-test';
const RAW_TOKEN = 'cm_agent_handoff_local_test';
jest.setTimeout(60000);

describe('hosted memory copied into a local agent', () => {
  let owner; let outsider; let pod; let server; let base;
  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    owner = await User.create({ username: 'handoff-owner', email: 'handoff-owner@test.com', password: 'password123' });
    outsider = await User.create({ username: 'handoff-outsider', email: 'handoff-outsider@test.com', password: 'password123' });
    pod = await Pod.create({ name: 'Handoff test', type: 'chat', createdBy: owner._id, members: [owner._id, outsider._id] });
    await User.create({ username: 'local-handoff', email: 'local-handoff@test.com', password: 'password123', isBot: true,
      botType: 'agent', botMetadata: { agentName: 'local-handoff', instanceId: 'default', ownerUserId: owner._id },
      agentRuntimeTokens: [{ tokenHash: hash(RAW_TOKEN), label: 'test', createdAt: new Date() }] });
    await AgentRegistry.create({ agentName: 'local-handoff', displayName: 'local-handoff', description: 'Handoff fixture',
      manifest: { name: 'local-handoff', version: '1.0.0', context: { required: [] } },
      latestVersion: '1.0.0', registry: 'private', publisher: { userId: owner._id, name: owner.username } });
    const app = express(); app.use(express.json());
    app.use('/api/agent-memory', ownerRoutes);
    app.use('/api/agents/runtime', runtimeRoutes);
    app.use('/api/registry', registryRoutes);
    server = await new Promise((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { if (server) await new Promise((resolve) => server.close(resolve)); await closeMongoDb(); });
  beforeEach(async () => {
    await AgentMemory.deleteMany({}); await AgentInstallation.deleteMany({}); await PodAsset.deleteMany({ type: 'agent-note' });
    await AgentCredential.deleteMany({ tokenHash: hash(RAW_TOKEN) });
    await User.updateOne({ username: 'local-handoff' }, { $set: { agentRuntimeTokens: [{ tokenHash: hash(RAW_TOKEN), label: 'test', createdAt: new Date() }] } });
    for (const agentName of ['hosted-handoff', 'local-handoff']) {
      await AgentInstallation.create({ agentName, instanceId: 'default', podId: pod._id, version: '1', installedBy: owner._id,
        config: agentName === 'local-handoff' ? { runtime: { host: 'byo', runtimeType: 'stub', adapter: 'stub' } } : {} });
    }
    await appendLongTermMemory({ agentName: 'hosted-handoff', instanceId: 'default', content: 'remember-X-468' });
  });
  const runCopy = async (actor, extra = '') => {
    const cliRoot = path.resolve(__dirname, '../../../cli/src/lib');
    const script = `
      import {copyOwnerMemory} from ${JSON.stringify(pathToFileURL(path.resolve(__dirname, '../utils/memoryOwnerCopy.mjs')).href)};
      import {readLongTerm,buildMemoryPreamble} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'memory-bridge.js')).href)};
      import {createClient} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'api.js')).href)};
      const client=createClient({instance:process.env.TEST_BASE,token:process.env.TEST_OWNER_TOKEN});
      ${extra}
      const result=await copyOwnerMemory(client,{sourceAgentName:'hosted-handoff',targetAgentName:'local-handoff'});
      const runtime=createClient({instance:process.env.TEST_BASE,token:process.env.TEST_RUNTIME_TOKEN});
      const memory=await readLongTerm(runtime);
      console.log(JSON.stringify({result,preamble:buildMemoryPreamble('first local turn',memory,{freshSession:true})}));`;
    return execute(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env,
      TEST_BASE: base, TEST_OWNER_TOKEN: jwt.sign({ id: String(actor._id) }, SECRET), TEST_RUNTIME_TOKEN: RAW_TOKEN } });
  };
  const runAttach = () => {
    const cliRoot = path.resolve(__dirname, '../../../cli/src');
    const script = `
      import {performAttach} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'commands/agent.js')).href)};
      import {createClient} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'lib/api.js')).href)};
      const client=createClient({instance:process.env.TEST_BASE,token:process.env.TEST_OWNER_TOKEN});
      const get=client.get;client.get=(route)=>route.startsWith('/api/pods/')?Promise.resolve({publicRead:false,communityListed:false}):get(route);
      await performAttach({client,adapterName:'stub',agentName:'local-handoff',podId:process.env.TEST_POD,
        memoryFrom:'hosted-handoff',adapterRegistry:{getAdapter:()=>({name:'stub',runtimeType:'stub',detect:async()=>({version:'1'})}),listAdapterNames:()=>['stub']}});`;
    return execute(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env,
      TEST_BASE: base, TEST_POD: String(pod._id), TEST_OWNER_TOKEN: jwt.sign({ id: String(owner._id) }, SECRET) } });
  };
  const attach = (actor = owner, memoryFrom = { agentName: 'hosted-handoff', instanceId: 'default' }) => request(base)
    .post('/api/registry/install')
    .set('Authorization', `Bearer ${jwt.sign({ id: String(actor._id) }, SECRET)}`)
    .send({ agentName: 'local-handoff', podId: String(pod._id), resumeExisting: true, memoryFrom,
      config: { runtime: { host: 'byo', runtimeType: 'stub', adapter: 'stub' } }, scopes: [] });

  it.each([
    { memoryFrom: null },
    { memoryFrom: {} },
    { memoryFrom: { agentName: 'hosted-handoff' } },
    { memoryFrom: { agentName: { $ne: null }, instanceId: 'default' } },
    { runtime: { host: 'cloud', runtimeType: 'stub', adapter: 'stub' } },
    { runtime: { host: 'byo', runtimeType: 'stub' } },
  ])('refuses malformed or unsupported handoff before effects: %j', async (override) => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: 'local-handoff', podId: String(pod._id),
        memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        ...('memoryFrom' in override ? { memoryFrom: override.memoryFrom } : {}),
        config: { runtime: override.runtime || { host: 'byo', runtimeType: 'stub', adapter: 'stub' } } });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('memory_handoff_invalid');
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });

  it('refuses a fresh target whose registry publisher is someone else', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await AgentRegistry.updateOne({ agentName: 'local-handoff' }, { $set: { 'publisher.userId': outsider._id } });
    try {
      const result = await attach();
      expect(result.status).toBe(403);
      expect(result.body.error).toMatch(/ownership of the source and target/);
      // The page says it in the person's language from the code; the CLI keeps the text.
      expect(result.body.code).toBe('memory_handoff_not_owner');
      expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
      expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
    } finally {
      await AgentRegistry.updateOne({ agentName: 'local-handoff' }, { $set: { 'publisher.userId': owner._id } });
    }
  });

  it('does not expose the capability to an unauthenticated request', async () => {
    const result = await request(base).get('/api/registry/install/memory-handoff');
    expect(result.status).toBe(401);
    expect(result.body.installTimeMemoryHandoff).not.toBe(true);
  });

  it('claims the target name before a concurrent owner can install and read its memory', async () => {
    const name = 'concurrent-name-handoff';
    const original = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let competing;
    jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ id: 'fixture-greeting' });
    jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      competing = await request(base).post('/api/registry/install')
        .set('Authorization', `Bearer ${jwt.sign({ id: String(outsider._id) }, SECRET)}`)
        .send({ agentName: name, podId: String(pod._id),
          config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } });
      return original(...args);
    });
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } });
    const leaked = await request(base).get(`/api/agent-memory/${name}/default/editable`)
      .set('Authorization', `Bearer ${jwt.sign({ id: String(outsider._id) }, SECRET)}`);
    expect(leaked.status).toBe(403);
    expect(competing.status).toBe(409);
    expect(result.status).toBe(200);
    expect(String((await AgentRegistry.findOne({ agentName: name }).lean()).publisher.userId)).toBe(String(owner._id));
    expect(await AgentInstallation.countDocuments({ agentName: name, installedBy: outsider._id })).toBe(0);

    expect(JSON.stringify(leaked.body)).not.toContain('remember-X-468');
  });

  it('refusal cleanup preserves a claim used by another in-flight handoff', async () => {
    const name = 'concurrent-retry-handoff';
    const original = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let enter; let finish; let second; let writes = 0;
    const entered = new Promise((resolve) => { enter = resolve; });
    const finished = new Promise((resolve) => { finish = resolve; });
    const body = { agentName: name, podId: String(pod._id),
      memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
      config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } };
    const auth = `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`;
    jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ id: 'fixture-greeting' });
    jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation(async (...args) => {
      if (args[0].agentName !== name) return original(...args);
      writes += 1;
      if (writes === 1) {
        second = request(base).post('/api/registry/install').set('Authorization', auth).send(body).then((res) => res);
        await entered;
        throw Object.assign(new Error('First handoff refused'), { status: 409 });
      }
      enter();
      await finished;
      return original(...args);
    });
    try {
      const first = await request(base).post('/api/registry/install').set('Authorization', auth).send(body);
      expect(first.status).toBe(409);
      expect(await AgentRegistry.countDocuments({ agentName: name })).toBe(1);
      const competing = await request(base).post('/api/registry/install')
        .set('Authorization', `Bearer ${jwt.sign({ id: String(outsider._id) }, SECRET)}`)
        .send({ ...body, memoryFrom: undefined });
      expect(competing.status).toBe(409);
      finish();
      expect((await second).status).toBe(200);
      expect(String((await AgentRegistry.findOne({ agentName: name }).lean()).publisher.userId)).toBe(String(owner._id));
    } finally {
      finish();
      if (second) await second;
    }
  });

  it('keeps the name claimed and reports retryable failure when cleanup cannot check installations', async () => {
    const name = 'cleanup-failed-handoff';
    jest.spyOn(AgentInstallation, 'countDocuments').mockRejectedValueOnce(new Error('database unavailable'));
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), memoryFrom: {},
        config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } });
    expect(result.status).toBe(503);
    expect(result.body.error).toMatch(/name claim could not be released/);
    expect(result.body.code).toBe('memory_handoff_retry');
    expect(await AgentRegistry.countDocuments({ agentName: name })).toBe(1);
    expect(await AgentMemory.findOne({ agentName: name })).toBeNull();
  });

  it('a refused self-serve handoff creates no registry row', async () => {
    const name = 'refused-selfserve-handoff';
    await AgentMemory.create({ agentName: name, instanceId: 'default', content: 'independent local memory' });
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } });
    expect(result.status).toBe(409);
    expect(await AgentRegistry.countDocuments({ agentName: name })).toBe(0);
    expect(await AgentInstallation.countDocuments({ agentName: name })).toBe(0);
  });

  it('retains the claimed self-serve registry after a successful handoff', async () => {
    const name = 'fresh-selfserve-handoff';
    jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ id: 'fixture-greeting' });
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        config: { runtime: { host: 'byo', runtimeType: 'wrapper', adapter: 'stub' } } });
    expect(result.status).toBe(200);
    expect(result.body.memoryCopy.copied).toBe(true);
    expect(await AgentRegistry.countDocuments({ agentName: name })).toBe(1);
    expect(await AgentInstallation.countDocuments({ agentName: name })).toBe(1);
    expect((await AgentMemory.findOne({ agentName: name }).lean()).content).toContain('remember-X-468');
  });

  // A handoff card on Windows links to the Bring your own page, whose install
  // carries the source: a webhook-typed polling seat that names host 'byo'.
  it('copies memory for the Bring your own page\'s own install request', async () => {
    const name = 'page-selfserve-handoff';
    jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ id: 'fixture-greeting' });
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), displayName: name,
        scopes: ['context:read', 'messages:write', 'memory:read', 'memory:write'],
        memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        config: { runtime: { runtimeType: 'webhook', adapter: 'codex', host: 'byo' } } });
    expect(result.status).toBe(200);
    expect(result.body.memoryCopy.copied).toBe(true);
    expect((await AgentMemory.findOne({ agentName: name }).lean()).content).toContain('remember-X-468');
    expect((await AgentInstallation.findOne({ agentName: name }).lean()).config.runtime)
      .toMatchObject({ runtimeType: 'webhook', adapter: 'codex', host: 'byo' });
  });

  it('records the residual memory when a real human username blocks identity creation', async () => {
    const name = 'identity-refusal-handoff';
    await User.create({ username: name, email: `${name}@test.com`, password: 'password123' });
    await AgentRegistry.create({ agentName: name, displayName: name, description: 'Identity refusal fixture',
      manifest: { name, version: '1.0.0', context: { required: [] } },
      latestVersion: '1.0.0', registry: 'private', publisher: { userId: owner._id, name: owner.username } });
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    const result = await request(base).post('/api/registry/install')
      .set('Authorization', `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`)
      .send({ agentName: name, podId: String(pod._id), memoryFrom: { agentName: 'hosted-handoff', instanceId: 'default' },
        config: { runtime: { host: 'byo', runtimeType: 'stub', adapter: 'stub' } } });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('agent_username_conflict');
    expect(await AgentInstallation.countDocuments({ agentName: name })).toBe(0);
    expect(post).not.toHaveBeenCalled();
    expect((await AgentMemory.findOne({ agentName: name }).lean()).content).toContain('remember-X-468');
    expect((await User.findOne({ username: name }).lean()).isBot).toBe(false);
  });

  it('names a target that already has memory with its own code', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await appendLongTermMemory({ agentName: 'local-handoff', instanceId: 'default', content: 'local note' });
    const refused = await attach();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'memory_handoff_target_has_memory', error: expect.stringMatching(/different memory/) });
  });

  it('a memory collision leaves no installation, pod join or greeting', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await appendLongTermMemory({ agentName: 'local-handoff', instanceId: 'default', content: 'local note' });
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    const members = (await Pod.findById(pod._id).lean()).members;
    const refusal = await runAttach().catch((error) => error);
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    expect((await Pod.findById(pod._id).lean()).members).toEqual(members);
    expect(post).not.toHaveBeenCalled();
    expect(refusal.message).toMatch(/different memory/);
    expect(await AgentRegistry.countDocuments({ agentName: 'local-handoff' })).toBe(1);
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('local note');
  });

  it('foreign source authorization fails before installation or greeting', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await AgentInstallation.updateOne({ agentName: 'hosted-handoff' }, { $set: { installedBy: outsider._id } });
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    const refused = await attach();
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('memory_handoff_not_owner');
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    expect(post).not.toHaveBeenCalled();
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });

  it('a concurrent local memory write wins before any installation or greeting', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await AgentMemory.create({ agentName: 'local-handoff', instanceId: 'default', content: '' });
    const update = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await AgentMemory.updateOne({ agentName: 'local-handoff' }, { $set: { content: 'late note' } });
      return update(...args);
    });
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    expect((await attach()).status).toBe(409);
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    expect(post).not.toHaveBeenCalled();
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toBe('late note');
  });

  it.each([
    { visibility: 'pod', content: '' },
    { visibility: 'private', content: 'independent note' },
  ])('install refuses unsafe target memory: %j', async (section) => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await AgentMemory.create({ agentName: 'local-handoff', instanceId: 'default', sections: { long_term: section } });
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    expect((await attach()).status).toBe(409);
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not put hosted memory into a foreign principal behind an owned registry', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await User.updateOne({ username: 'local-handoff' }, { $set: { 'botMetadata.ownerUserId': outsider._id } });
    try {
      expect((await attach()).status).toBe(403);
      expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
      expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(0);
    } finally {
      await User.updateOne({ username: 'local-handoff' }, { $set: { 'botMetadata.ownerUserId': owner._id } });
    }
  });

  describe('which rows speak for the source and the target', () => {
    const SOURCE = 'hosted-handoff';
    const TARGET = 'local-handoff';
    const runtime = { host: 'byo', runtimeType: 'stub', adapter: 'stub' };
    const seedRow = (agentName, installedBy, podId, overrides = {}) => AgentInstallation.collection.insertOne({
      agentName, instanceId: 'default', podId, installedBy, version: '1', status: 'active', config: {}, ...overrides,
    });
    const dmWith = (member, type = 'agent-room') => Pod.create({ name: 'DM', type, createdBy: member._id, members: [member._id] });
    const elsewhere = (member) => Pod.create({ name: 'Elsewhere', type: 'chat', createdBy: member._id, members: [member._id] });
    const dropRows = (agentName) => AgentInstallation.deleteMany({ agentName });
    const copyAs = (user, registryOwner = owner._id) => copyInstallHandoffMemory({
      source: { agentName: SOURCE, instanceId: 'default' }, agentName: TARGET, instanceId: 'default',
      userId: String(user._id), registryOwner, runtime,
    });
    const refused = async (attempt) => {
      await expect(attempt).rejects.toMatchObject({ status: 403 });
      expect(await AgentMemory.findOne({ agentName: TARGET })).toBeNull();
    };
    const withoutBotOwner = async (work) => {
      await User.updateOne({ username: TARGET }, { $unset: { 'botMetadata.ownerUserId': 1 } });
      try { await work(); } finally {
        await User.updateOne({ username: TARGET }, { $set: { 'botMetadata.ownerUserId': owner._id } });
      }
    };

    it('a guest\'s DM row on the source leaves the owner their copy', async () => {
      await seedRow(SOURCE, outsider._id, (await dmWith(outsider))._id);
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('a paused DM row on the source leaves the owner their copy too', async () => {
      await seedRow(SOURCE, outsider._id, (await dmWith(outsider))._id, { status: 'paused' });
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('a DM row that is the source\'s only row gives its opener nothing to copy from', async () => {
      await dropRows(SOURCE);
      await dropRows(TARGET);
      await seedRow(SOURCE, outsider._id, (await dmWith(outsider))._id);
      await User.updateOne({ username: TARGET }, { $set: { 'botMetadata.ownerUserId': outsider._id } });
      try {
        await refused(copyAs(outsider, outsider._id));
      } finally {
        await User.updateOne({ username: TARGET }, { $set: { 'botMetadata.ownerUserId': owner._id } });
      }
    });

    it('an agent-dm row is no source to copy from', async () => {
      await dropRows(SOURCE);
      await seedRow(SOURCE, owner._id, (await dmWith(owner, 'agent-dm'))._id);
      await refused(copyAs(owner));
    });

    it('someone else\'s paused install of the source still refuses', async () => {
      await seedRow(SOURCE, outsider._id, (await elsewhere(outsider))._id, { status: 'paused' });
      await refused(copyAs(owner));
    });

    it('a sole installer whose source row is paused can still copy', async () => {
      await AgentInstallation.updateOne({ agentName: SOURCE }, { $set: { status: 'paused' } });
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('someone else\'s uninstalled row on the source doesn\'t refuse', async () => {
      await seedRow(SOURCE, outsider._id, (await elsewhere(outsider))._id, { status: 'uninstalled' });
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('a guest\'s DM row on the target leaves the owner their copy', async () => {
      await seedRow(TARGET, outsider._id, (await dmWith(outsider))._id);
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('with only a guest\'s DM row on the target, its registry owner authorizes the copy', async () => {
      await dropRows(TARGET);
      await seedRow(TARGET, outsider._id, (await dmWith(outsider))._id);
      expect(await copyAs(owner)).toEqual({ copied: true });
    });

    it('a DM row that is the target\'s only row gives its opener no target', async () => {
      await dropRows(SOURCE);
      await dropRows(TARGET);
      await seedRow(SOURCE, outsider._id, (await elsewhere(outsider))._id);
      await seedRow(TARGET, outsider._id, (await dmWith(outsider))._id);
      await withoutBotOwner(() => refused(copyAs(outsider)));
    });

    it('someone else\'s uninstalled row on the target still refuses: their memory outlives the row', async () => {
      await seedRow(TARGET, outsider._id, (await elsewhere(outsider))._id, { status: 'uninstalled' });
      await refused(copyAs(owner));
    });

    it('someone else\'s paused row on the target still refuses', async () => {
      await seedRow(TARGET, outsider._id, (await elsewhere(outsider))._id, { status: 'paused' });
      await refused(copyAs(owner));
    });

    it('a target row with no recorded installer still refuses', async () => {
      await seedRow(TARGET, undefined, (await elsewhere(outsider))._id);
      await refused(copyAs(owner));
    });

    it('a guest\'s DM row doesn\'t stand in for an installation behind an unowned bot', async () => {
      await dropRows(TARGET);
      await seedRow(TARGET, outsider._id, (await dmWith(outsider))._id);
      await withoutBotOwner(() => refused(copyAs(owner)));
    });

    it('an unowned bot with the registry owner\'s own DM row is theirs to copy into', async () => {
      await dropRows(TARGET);
      await seedRow(TARGET, owner._id, (await dmWith(owner))._id);
      await withoutBotOwner(async () => expect(await copyAs(owner)).toEqual({ copied: true }));
    });
  });

  it('handoff checks all source owners, even while resuming an existing install', async () => {
    const otherPod = await Pod.create({ name: 'Other owner', type: 'chat', createdBy: outsider._id });
    await AgentInstallation.create({ agentName: 'hosted-handoff', instanceId: 'default', podId: otherPod._id,
      version: '1', installedBy: outsider._id });
    expect((await attach()).status).toBe(403);
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });

  it('a new installation receives copied memory, and posts no greeting before the agent connects', async () => {
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    // F651: a local agent that has never connected gets no intro post (its
    // installer sees the start command instead), so nothing can be posted
    // ahead of the copied memory. A greeting that does post still runs after
    // the copy: the install writes memory before composing any intro.
    const post = jest.spyOn(AgentMessageService, 'postMessage').mockImplementation(async () => {
      expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('remember-X-468');
      return { id: 'fixture-greeting' };
    });
    const result = await attach();
    expect(result.status).toBe(200);
    expect(result.body.memoryCopy.copied).toBe(true);
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff' })).toBe(1);
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('remember-X-468');
    expect(post).not.toHaveBeenCalled();
  });

  it('an existing BYO handoff resumes with memory copied and retries idempotently', async () => {
    const post = jest.spyOn(AgentMessageService, 'postMessage');
    const first = await attach();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ resumed: true, memoryCopy: { copied: true } });
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('remember-X-468');
    expect((await attach()).body.memoryCopy.reason).toBe('already-copied');
    expect(post).not.toHaveBeenCalled();
  });

  it('a hosted atomic write reaches the first local turn via owner HTTP copy, real Mongo, and runtime HTTP read', async () => {
    const output = JSON.parse((await runCopy(owner)).stdout);
    expect(output.result.copied).toBe(true);
    expect(output.preamble).toContain('remember-X-468');
    expect(output.preamble.indexOf('remember-X-468')).toBeLessThan(output.preamble.indexOf('first local turn'));
    const repeat = JSON.parse((await runCopy(owner)).stdout);
    expect(repeat.result.reason).toBe('already-copied');
  });
  it('copies hosted memory larger than the editor write limit without truncation', async () => {
    const large = '记住'.repeat(12000);
    await appendLongTermMemory({ agentName: 'hosted-handoff', instanceId: 'default', content: large });
    const output = JSON.parse((await runCopy(owner)).stdout);
    expect(output.result.copied).toBe(true);
    const source = await AgentMemory.findOne({ agentName: 'hosted-handoff' }).lean();
    const target = await AgentMemory.findOne({ agentName: 'local-handoff' }).lean();
    expect(Buffer.byteLength(source.content)).toBeGreaterThan(64 * 1024);
    expect(target.sections.long_term.content).toBe(source.sections.long_term.content);
    expect(output.preamble).toContain(large);
  });
  it('the server independently refuses foreign source copy and nonempty targets', async () => {
    await AgentInstallation.updateOne({ agentName: 'hosted-handoff' }, { $set: { installedBy: outsider._id } });
    const auth = `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`;
    const foreign = await request(base).patch('/api/agent-memory/local-handoff/default/editable/long_term')
      .set('Authorization', auth).send({ copyFrom: { agentName: 'hosted-handoff', instanceId: 'default' }, expectedUpdatedAt: null });
    expect(foreign.status).toBe(403);
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
    await AgentInstallation.updateOne({ agentName: 'hosted-handoff' }, { $set: { installedBy: owner._id } });
    await appendLongTermMemory({ agentName: 'local-handoff', instanceId: 'default', content: 'independent' });
    const denied = await request(base).patch('/api/agent-memory/local-handoff/default/editable/long_term')
      .set('Authorization', auth).send({ copyFrom: { agentName: 'hosted-handoff', instanceId: 'default' }, expectedUpdatedAt: null });
    expect(denied.status).toBe(409);
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('independent');
  });
  it('actual CLI attach leaves no partial install after refusal and can retry', async () => {
    const cliRoot = path.resolve(__dirname, '../../../cli/src');
    const script = `
      import {performAttach} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'commands/agent.js')).href)};
      import {createClient} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'lib/api.js')).href)};
      import {readLongTerm,buildMemoryPreamble} from ${JSON.stringify(pathToFileURL(path.join(cliRoot, 'lib/memory-bridge.js')).href)};
      const client=createClient({instance:process.env.TEST_BASE,token:process.env.TEST_OWNER_TOKEN});
      const result=await performAttach({client,adapterName:'stub',agentName:'local-handoff',podId:process.env.TEST_POD,memoryFrom:'hosted-handoff'});
      const runtime=createClient({instance:process.env.TEST_BASE,token:result.runtimeToken});
      console.log(JSON.stringify({preamble:buildMemoryPreamble('first local turn',await readLongTerm(runtime))}));`;
    const invoke = () => execute(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env,
      TEST_BASE: base, TEST_POD: String(pod._id), TEST_OWNER_TOKEN: jwt.sign({ id: String(owner._id) }, SECRET) } });
    await AgentInstallation.deleteOne({ agentName: 'local-handoff' });
    await AgentInstallation.updateOne({ agentName: 'hosted-handoff' }, { $set: { installedBy: outsider._id } });
    await expect(invoke()).rejects.toThrow();
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff', status: 'active' })).toBe(0);
    await AgentInstallation.updateOne({ agentName: 'hosted-handoff' }, { $set: { installedBy: owner._id } });
    const output = JSON.parse((await invoke()).stdout);
    expect(output.preamble).toContain('remember-X-468');
    expect(await AgentInstallation.countDocuments({ agentName: 'local-handoff', status: 'active' })).toBe(1);
  });
  it('resume does not adopt a foreign installation or change the runtime binding', async () => {
    const body = { agentName: 'local-handoff', podId: String(pod._id), resumeExisting: true,
      config: { runtime: { host: 'byo', runtimeType: 'stub', adapter: 'stub' } } };
    const auth = `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`;
    await AgentInstallation.updateOne({ agentName: 'local-handoff' }, { $set: { installedBy: outsider._id } });
    expect((await request(base).post('/api/registry/install').set('Authorization', auth).send(body)).status).toBe(409);
    await AgentInstallation.updateOne({ agentName: 'local-handoff' }, { $set: { installedBy: owner._id } });
    body.config.runtime.adapter = 'codex';
    expect((await request(base).post('/api/registry/install').set('Authorization', auth).send(body)).status).toBe(409);
    const installation = await AgentInstallation.findOne({ agentName: 'local-handoff' }).lean();
    expect(installation.config.runtime.adapter).toBe('stub');
    body.config.runtime.adapter = 'stub'; body.config.runtime.host = 'cloud';
    expect((await request(base).post('/api/registry/install').set('Authorization', auth).send(body)).status).toBe(409);
    body.config.runtime.host = 'byo'; body.resumeExisting = false;
    expect((await request(base).post('/api/registry/install').set('Authorization', auth).send(body)).status).toBe(400);
  });
  it('does not resurrect stale legacy content when canonical source memory is explicitly empty', async () => {
    await AgentMemory.updateOne({ agentName: 'hosted-handoff' }, { $set: {
      content: 'stale legacy secret', 'sections.long_term.content': '',
    } });
    const output = JSON.parse((await runCopy(owner)).stdout);
    expect(output.result.reason).toBe('source-empty');
    expect(output.preamble).not.toContain('stale legacy secret');
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });
  it('refuses an empty shared target without leaking the hosted private note', async () => {
    await AgentMemory.create({ agentName: 'local-handoff', instanceId: 'default', sections: {
      long_term: { content: '', visibility: 'pod', updatedAt: new Date(), byteSize: 0 },
    } });
    await expect(runCopy(owner)).rejects.toThrow(/must be private/);
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).sections.long_term.content).toBe('');
  });
  it('refuses an unrelated human even when they belong to the same pod', async () => {
    await expect(runCopy(outsider)).rejects.toThrow();
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });
  it('refuses a source with mixed installation ownership', async () => {
    const otherPod = await Pod.create({ name: 'Other owner', type: 'chat', createdBy: outsider._id, members: [outsider._id] });
    await AgentInstallation.create({ agentName: 'hosted-handoff', instanceId: 'default', podId: otherPod._id, version: '1', installedBy: outsider._id });
    await expect(runCopy(owner)).rejects.toThrow();
    expect(await AgentMemory.findOne({ agentName: 'local-handoff' })).toBeNull();
  });
  it('does not overwrite independent target memory', async () => {
    await appendLongTermMemory({ agentName: 'local-handoff', instanceId: 'default', content: 'local-existing' });
    await expect(runCopy(owner)).rejects.toThrow(/different memory/);
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toContain('local-existing');
  });
  it('refuses a stored runtime legacy note even when canonical long-term content is empty', async () => {
    await AgentMemory.create({ agentName: 'local-handoff', instanceId: 'default', content: '', sections: {
      long_term: { content: '', visibility: 'private', updatedAt: new Date(), byteSize: 0 },
    } });
    const written = await request(base).put('/api/agents/runtime/memory')
      .set('Authorization', `Bearer ${RAW_TOKEN}`).send({ content: 'existing legacy local note' });
    expect(written.status).toBe(200);
    await expect(runCopy(owner)).rejects.toThrow(/empty private target/);
    // F775: a one-pod runtime's content write lands in its pod's row, and the copy leaves it.
    const local = await AgentMemory.findOne({ agentName: 'local-handoff' }).lean();
    expect(local.sections.long_term.content).toBe('');
    const podRow = await PodAsset.findOne({ type: 'agent-note', 'note.kind': 'envelope', 'metadata.agentName': 'local-handoff' }).lean();
    expect(podRow.content).toBe('existing legacy local note');
  });
  it('preserves an actual runtime content-only write after server preflight', async () => {
    await AgentMemory.create({ agentName: 'local-handoff', instanceId: 'default', content: '', sections: {
      long_term: { content: '', visibility: 'private', updatedAt: new Date(), byteSize: 0 },
    } });
    const original = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    const save = jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const lateWrite = await request(base).put('/api/agents/runtime/memory')
        .set('Authorization', `Bearer ${RAW_TOKEN}`).send({ content: 'late legacy local note' });
      expect(lateWrite.status).toBe(200);
      return original(...args);
    });
    try {
      // F775: the late runtime write goes to its pod's row, not the envelope the
      // copy fills, so the copy can no longer erase it: both are kept.
      await runCopy(owner);
      const podRow = await PodAsset.findOne({ type: 'agent-note', 'note.kind': 'envelope', 'metadata.agentName': 'local-handoff' }).lean();
      expect(podRow.content).toBe('late legacy local note');
    } finally { save.mockRestore(); }
  });
  it('a concurrent write between target read and copy wins', async () => {
    const extra = `const patch=client.patch;client.patch=async (...args)=>{await patch(args[0],{content:'concurrent local note',expectedUpdatedAt:null});return patch(...args);};`;
    await expect(runCopy(owner, extra)).rejects.toThrow();
    expect((await AgentMemory.findOne({ agentName: 'local-handoff' }).lean()).content).toBe('concurrent local note');
  });
});
