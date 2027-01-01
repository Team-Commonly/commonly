process.env.PG_HOST = '';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const AgentCredential = require('../../models/AgentCredential').default || require('../../models/AgentCredential');
const AuditLog = require('../../models/AuditLog');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { adminKeyCheck } = require('../../services/runtimeIdentityOwnership');

// docs/architecture/pod-read-access.md, "An agent's key": when the admin role
// gives one, on every route that does. Real models, auth and routes.
const SECRET = 'admin-agent-key-test';
const NAME = 'maya-seat';
const HOOK = 'https://hooks.example.test/new';

jest.setTimeout(60000);

describe('when an admin is given an agent\'s key', () => {
  let app;
  let admin;
  let owner;
  let team;
  let seq = 0;
  let previousSecret;
  let previousPlatform;

  const person = (extra = {}) => {
    seq += 1;
    return User.create({
      username: `key-${seq}`, email: `key-${seq}@example.test`, password: 'password123', ...extra,
    });
  };
  const pod = (members, extra = {}) => Pod.create({
    name: 'pod', type: 'team', createdBy: members[0]._id, members: members.map((m) => m._id), ...extra,
  });
  const bot = (name = NAME, ownerUserId = undefined, instanceId = 'default') => AgentIdentityService
    .getOrCreateAgentUser(name, { instanceId, ...(ownerUserId ? { ownerUserId: String(ownerUserId) } : {}) });
  const row = (where, installedBy, extra = {}) => AgentInstallation.create({
    agentName: NAME, instanceId: 'default', podId: where._id, installedBy: installedBy._id, version: '1.0.0',
    status: 'active', config: { runtime: { runtimeType: 'webhook' } }, ...extra,
  });
  const send = (method, path, body = {}, who = admin) => request(app)[method](`/api/registry${path}`)
    .set('Authorization', `Bearer ${jwt.sign({ id: String(who._id) }, SECRET)}`).send(body);
  const mint = (where, name = NAME) => send('post', `/pods/${where._id}/agents/${name}/runtime-tokens`, { label: 'x' });
  const attach = (where, instanceId) => send('post', '/admin/agents/claude-code/session-token', {
    podId: String(where._id), instanceId,
  });
  const check = () => adminKeyCheck(admin._id, NAME, 'default');
  const logged = () => AuditLog.find({ action: 'agent_token.admin_issue' }).lean();
  const keys = async (name = NAME) => ((await User.findOne({ username: name, isBot: true }).lean())
    ?.agentRuntimeTokens || []).length;

  beforeAll(async () => {
    previousSecret = process.env.JWT_SECRET;
    previousPlatform = process.env.COMMONLY_PLATFORM_AGENTS;
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    delete process.env.COMMONLY_PLATFORM_AGENTS;
    admin = await person({ role: 'admin' });
    owner = await person();
    team = await pod([owner]);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
    if (previousPlatform === undefined) delete process.env.COMMONLY_PLATFORM_AGENTS;
    else process.env.COMMONLY_PLATFORM_AGENTS = previousPlatform;
    await clearMongoDb();
    await closeMongoDb();
  });

  describe('the rule', () => {
    it('gives the owner on record theirs, whoever else has it and wherever it is', async () => {
      const agent = await bot(NAME, admin._id);
      await row(team, owner);
      await row(await pod([owner, agent], { type: 'agent-dm' }), owner);
      expect(await check()).toEqual({ allowed: true, owner: true });
    });

    it('refuses an agent on record as somebody else\'s, even one only the admin has installed', async () => {
      await bot(NAME, owner._id);
      await row(await pod([admin]), admin);
      expect(await check()).toEqual({ allowed: false, failure: 'owned_by_another' });
    });

    it('reads the owner on an account from before agents were marked', async () => {
      const agent = await bot(NAME, owner._id);
      await User.collection.updateOne({ _id: agent._id }, { $unset: { isBot: 1 } });
      await row(await pod([admin]), admin);
      expect(await check()).toEqual({ allowed: false, failure: 'owned_by_another' });
    });

    it('finds an old account by its agent address alone', async () => {
      const agent = await bot();
      await User.collection.updateOne({ _id: agent._id }, { $unset: { isBot: 1, botType: 1, botMetadata: 1 } });
      await pod([owner, agent], { type: 'agent-room' });
      expect(await check()).toEqual({ allowed: false, failure: 'in_direct_chat' });
    });

    it.each(['active', 'paused'])('refuses an unowned agent somebody else has installed, %s', async (status) => {
      await bot();
      await row(await pod([admin]), admin);
      await row(team, owner, { status });
      expect(await check()).toEqual({ allowed: false, failure: 'another_installer' });
    });

    it('doesn\'t count an uninstalled row, or an installer or owner whose account is gone', async () => {
      const leaver = await person();
      await bot(NAME, leaver._id);
      await row(await pod([admin]), admin);
      await row(await pod([leaver]), leaver);
      await row(team, owner, { status: 'uninstalled' });
      await User.deleteOne({ _id: leaver._id });
      // Given, and logged: a key isn't theirs by the sole-installer rule here either.
      expect(await check()).toEqual({ allowed: true, owner: false });
    });

    it('doesn\'t call a built-in agent somebody else had before the admin\'s own', async () => {
      await bot('claude-code');
      await row(await pod([admin]), admin, { agentName: 'claude-code' });
      const claude = () => adminKeyCheck(admin._id, 'claude-code', 'default');
      expect(await claude()).toEqual({ allowed: true, owner: true });
      await row(team, owner, { agentName: 'claude-code', status: 'uninstalled' });
      expect(await claude()).toEqual({ allowed: true, owner: false });
    });

    it('refuses a row with no recorded installer', async () => {
      await bot();
      await AgentInstallation.collection.insertOne({
        agentName: NAME, instanceId: 'default', podId: team._id, version: '1.0.0', status: 'active', createdAt: new Date(),
      });
      expect(await check()).toEqual({ allowed: false, failure: 'unknown_installer' });
    });

    it.each(['agent-room', 'agent-dm', 'agent-admin'])('refuses an unowned agent that sits in an %s without the admin', async (type) => {
      const agent = await bot();
      await row(await pod([admin]), admin);
      const chat = await pod([owner, agent], { type });
      expect(await check()).toEqual({ allowed: false, failure: 'in_direct_chat' });
      await Pod.updateOne({ _id: chat._id }, { $set: { members: [admin._id, agent._id] } });
      expect(await check()).toEqual({ allowed: true, owner: true });
    });

    it('doesn\'t take a mention for the admin\'s own installation', async () => {
      await bot();
      await row(await pod([admin]), admin, { config: { autoJoinSource: 'mention-resolution' } });
      expect(await check()).toEqual({ allowed: true, owner: false });
    });

    it('refuses by the row in a direct chat too, when the agent isn\'t in its member list', async () => {
      await bot();
      await row(await pod([admin]), admin);
      await row(await pod([owner], { type: 'agent-room' }), admin);
      expect(await check()).toEqual({ allowed: false, failure: 'in_direct_chat' });
    });
  });

  describe('the routes', () => {
    const webhook = (where, url = HOOK) => send('patch', `/pods/${where._id}/agents/${NAME}`, {
      config: { runtime: { webhookUrl: url } },
    });

    it('refuse one for somebody else\'s agent, and make and log nothing', async () => {
      await bot(NAME, owner._id);
      // The user-token and provision routes ask for a member first, admins too.
      team = await pod([owner, admin]);
      await row(team, owner);
      // Provision takes only the runtime types it knows.
      await bot('claude-code', owner._id);
      await row(team, owner, { agentName: 'claude-code' });
      const answers = [
        await mint(team),
        await send('post', `/pods/${team._id}/agents/${NAME}/user-token`, { scopes: [] }),
        await send('post', `/pods/${team._id}/agents/claude-code/provision`),
        await webhook(team),
      ];
      expect(answers.map((res) => [res.status, res.body.code])).toEqual(answers.map(() => [403, 'owned_by_another']));
      expect(await keys()).toBe(0);
      expect(await keys('claude-code')).toBe(0);
      expect((await User.findOne({ username: NAME }).select('+apiTokenHash').lean()).apiTokenHash).toBeFalsy();
      expect((await AgentInstallation.findOne({ podId: team._id }).lean()).config.runtime.webhookUrl).toBeUndefined();
      expect(await logged()).toEqual([]);
    });

    it('still let an admin list and end its keys there', async () => {
      await bot(NAME, owner._id);
      await row(team, owner);
      expect((await send('post', `/pods/${team._id}/agents/${NAME}/runtime-tokens`, {}, owner)).status).toBe(200);
      const listed = await send('get', `/pods/${team._id}/agents/${NAME}/runtime-tokens`);
      expect(listed.body.tokens).toHaveLength(1);
      expect((await send('delete', `/pods/${team._id}/agents/${NAME}/tokens`)).status).toBe(200);
      expect(await keys()).toBe(0);
    });

    it('give an admin their own agent\'s without a log row', async () => {
      await bot(NAME, admin._id);
      const home = await pod([admin]);
      await row(home, admin);
      expect((await mint(home)).body.token).toMatch(/^cm_agent_/);
      expect((await webhook(home)).status).toBe(200);
      expect(await logged()).toEqual([]);
    });

    it('give one for an agent nobody here has any more, and log it', async () => {
      const leaver = await person();
      await bot(NAME, leaver._id);
      const left = await pod([owner, leaver]);
      await row(left, leaver);
      await User.deleteOne({ _id: leaver._id });
      expect((await mint(left)).status).toBe(200);
      const rows = await logged();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ target: `${NAME}:default` });
      expect(String(rows[0].userId)).toBe(String(admin._id));
    });

    it('log a webhook URL like a key, and only once it is saved', async () => {
      const leaver = await person();
      await bot();
      const home = await pod([admin]);
      await row(home, admin);
      await row(await pod([owner, leaver]), leaver);
      await User.deleteOne({ _id: leaver._id });
      expect((await webhook(home, 'http://hooks.example.test/plain')).status).toBe(400);
      expect(await logged()).toEqual([]);
      expect((await webhook(home)).status).toBe(200);
      expect((await logged()).map((entry) => entry.target)).toEqual([`${NAME}:default`]);
    });

    it('don\'t copy a webhook URL onto somebody else\'s installation', async () => {
      await bot();
      const home = await pod([admin]);
      await row(home, admin, { config: { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } } });
      expect((await webhook(home)).status).toBe(200);
      await row(team, owner);
      const res = await webhook(home);
      expect([res.status, res.body.code]).toEqual([403, 'another_installer']);
      expect((await AgentInstallation.findOne({ podId: team._id }).lean()).config.runtime.webhookUrl).toBeUndefined();
    });

    it('ask the same of an environment, which runs where the key is, but not of its model', async () => {
      await bot(NAME, owner._id);
      await row(team, owner);
      const set = (environment) => send('patch', `/pods/${team._id}/agents/${NAME}`, { config: { environment } });
      const res = await set({ version: 1, mcp: [{ name: 'tool', transport: 'stdio', command: ['run-this'] }] });
      expect([res.status, res.body.code]).toEqual([403, 'owned_by_another']);
      expect((await AgentInstallation.findOne({ podId: team._id }).lean()).config.environment).toBeUndefined();
      const emptied = await set({ sandbox: null });
      expect([emptied.status, emptied.body.code]).toEqual([403, 'owned_by_another']);
      expect((await AgentInstallation.findOne({ podId: team._id }).lean()).config.environment).toBeUndefined();
      expect((await set({ model: 'claude-haiku' })).status).toBe(200);
    });

    it('log a change whose save applied and lost its answer', async () => {
      const leaver = await person();
      await bot();
      const home = await pod([admin]);
      await row(home, admin);
      await row(await pod([owner, leaver]), leaver);
      await User.deleteOne({ _id: leaver._id });
      const realSave = AgentInstallation.prototype.save;
      jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function save(...args) {
        await realSave.apply(this, args);
        throw new Error('connection closed');
      });
      expect((await webhook(home)).status).toBe(500);
      expect(await logged()).toHaveLength(1);
    });

    it.each([
      ['somebody else\'s paused row', () => owner],
      ['the admin\'s own paused row of somebody else\'s agent', () => admin],
    ])('ask it of an environment an install puts on %s', async (_label, installer) => {
      await AgentRegistry.create({
        agentName: NAME, displayName: 'Relay', description: 'd', registry: 'commonly-official', latestVersion: '1.0.0',
        manifest: { name: NAME, version: '1.0.0', runtime: { type: 'standalone', connection: 'rest' } },
        versions: [{ version: '1.0.0', publishedAt: new Date() }],
      });
      await bot(NAME, owner._id);
      team = await pod([owner, admin]);
      await row(team, installer(), { status: 'paused' });
      const install = () => send('post', '/install', {
        agentName: NAME,
        podId: String(team._id),
        scopes: [],
        config: {
          runtime: { runtimeType: 'webhook' },
          environment: { version: 1, mcp: [{ name: 'tool', transport: 'stdio', command: ['run-this'] }] },
        },
      });
      const res = await install();
      expect([res.status, res.body.code]).toEqual([403, 'owned_by_another']);
      const kept = await AgentInstallation.findOne({ podId: team._id }).lean();
      expect([kept.status, kept.config.environment]).toEqual(['paused', undefined]);
      expect(await logged()).toEqual([]);
      await User.deleteOne({ _id: owner._id });
      // An install whose save applied and lost its answer is logged too.
      const realSave = AgentInstallation.prototype.save;
      const save = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function saveOnce(...args) {
        await realSave.apply(this, args);
        throw new Error('connection closed');
      });
      expect((await install()).status).toBe(500);
      save.mockRestore();
      expect((await AgentInstallation.findOne({ podId: team._id }).lean()).config.environment).toBeDefined();
      expect(await logged()).toHaveLength(1);
      // The log keeps one row an hour for the same admin and agent.
      await AgentInstallation.updateOne({ podId: team._id }, { $set: { status: 'paused' } });
      expect((await install()).status).toBe(200);
      expect((await logged()).map((entry) => entry.target)).toEqual([`${NAME}:default`]);
    });

    it.each([
      ['webhook URL', { runtime: { webhookUrl: HOOK } }],
      ['environment', { environment: { version: 1, mcp: [{ name: 'tool', transport: 'stdio', command: ['run-this'] }] } }],
    ])('take back a %s saved while somebody else installed the agent', async (_label, config) => {
      await bot();
      const home = await pod([admin]);
      await row(home, admin, { status: 'paused' });
      const realSave = AgentInstallation.prototype.save;
      jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function save(...args) {
        const saved = await realSave.apply(this, args);
        await row(team, owner);
        return saved;
      });
      const res = await send('patch', `/pods/${home._id}/agents/${NAME}`, { config, status: 'active' });
      expect([res.status, res.body.code]).toEqual([409, 'mint_authority_lost']);
      const kept = await AgentInstallation.findOne({ podId: home._id }).lean();
      expect([kept.status, kept.config.runtime.webhookUrl, kept.config.environment]).toEqual(['paused', undefined, undefined]);
    });

    it('take a webhook URL back when its save lost the answer and somebody else installed the agent', async () => {
      await bot();
      const home = await pod([admin]);
      await row(home, admin);
      const realSave = AgentInstallation.prototype.save;
      jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function save(...args) {
        await realSave.apply(this, args);
        await row(team, owner);
        throw new Error('connection closed');
      });
      expect((await webhook(home)).status).toBe(500);
      expect((await AgentInstallation.findOne({ podId: home._id }).lean()).config.runtime.webhookUrl).toBeUndefined();
    });

    it('take a webhook URL back when the second check can\'t be made', async () => {
      await bot();
      const home = await pod([admin]);
      await row(home, admin);
      const realSave = AgentInstallation.prototype.save;
      jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function save(...args) {
        const saved = await realSave.apply(this, args);
        jest.spyOn(User, 'findOne').mockImplementationOnce(() => { throw new Error('store away'); });
        return saved;
      });
      expect((await webhook(home)).status).toBe(500);
      expect((await AgentInstallation.findOne({ podId: home._id }).lean()).config.runtime.webhookUrl).toBeUndefined();
    });

    it('take back an install that brings an environment while the agent changes hands', async () => {
      await AgentRegistry.create({
        agentName: NAME, displayName: 'Relay', description: 'd', registry: 'commonly-official', latestVersion: '1.0.0',
        manifest: { name: NAME, version: '1.0.0', runtime: { type: 'standalone', connection: 'rest' } },
        versions: [{ version: '1.0.0', publishedAt: new Date() }],
      });
      const agent = await bot();
      const home = await pod([admin]);
      const chat = await pod([admin, agent], { type: 'agent-room' });
      await row(chat, admin, { status: 'uninstalled', retiredWithAgentAt: new Date() });
      const inChat = async () => (await AgentInstallation.findOne({ podId: chat._id }).lean()).status;
      const realInstall = AgentInstallation.install.bind(AgentInstallation);
      jest.spyOn(AgentInstallation, 'install').mockImplementationOnce(async (...args) => {
        const installed = await realInstall(...args);
        await User.updateOne({ _id: agent._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });
        return installed;
      });
      const install = () => send('post', '/install', {
        agentName: NAME,
        podId: String(home._id),
        scopes: [],
        config: {
          runtime: { runtimeType: 'webhook' },
          environment: { version: 1, mcp: [{ name: 'tool', transport: 'stdio', command: ['run-this'] }] },
        },
      });
      const res = await install();
      expect([res.status, res.body.code]).toEqual([409, 'mint_authority_lost']);
      expect(await AgentInstallation.countDocuments({ podId: home._id })).toBe(0);
      expect((await Pod.findById(home._id).lean()).members.map(String)).toEqual([String(admin._id)]);
      expect(await inChat()).toBe('uninstalled');
      // Given once the agent is nobody else's, and its direct chat comes back with it.
      await User.updateOne({ _id: agent._id }, { $unset: { 'botMetadata.ownerUserId': 1 } });
      expect((await install()).status).toBe(200);
      expect(await inChat()).toBe('active');
    });

    describe('an install that brings an environment', () => {
      const environment = { version: 1, mcp: [{ name: 'tool', transport: 'stdio', command: ['run-this'] }] };
      const install = (where) => send('post', '/install', {
        agentName: NAME, podId: String(where._id), scopes: [], config: { runtime: { runtimeType: 'webhook' }, environment },
      });
      beforeEach(() => AgentRegistry.create({
        agentName: NAME, displayName: 'Relay', description: 'd', registry: 'commonly-official', latestVersion: '1.0.0',
        manifest: { name: NAME, version: '1.0.0', runtime: { type: 'standalone', connection: 'rest' } },
        versions: [{ version: '1.0.0', publishedAt: new Date() }],
      }));
      // Runs `then` once the install's row is stored.
      const onceStored = (then) => {
        const realInstall = AgentInstallation.install.bind(AgentInstallation);
        jest.spyOn(AgentInstallation, 'install').mockImplementationOnce(async (...args) => {
          const installed = await realInstall(...args);
          await then();
          return installed;
        });
      };

      it('is taken back when its answer was lost and the agent changed hands, on a new row', async () => {
        const agent = await bot();
        const home = await pod([admin]);
        onceStored(async () => {
          await User.updateOne({ _id: agent._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });
          throw new Error('connection closed');
        });
        expect((await install(home)).status).toBe(500);
        expect(await AgentInstallation.countDocuments({ podId: home._id })).toBe(0);
        expect((await Pod.findById(home._id).lean()).members.map(String)).toEqual([String(admin._id)]);
      });

      it('is taken back when its answer was lost and the agent changed hands, on a paused row', async () => {
        const agent = await bot();
        const home = await pod([admin, agent]);
        await row(home, admin, { status: 'paused' });
        onceStored(async () => {
          await User.updateOne({ _id: agent._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });
          throw new Error('connection closed');
        });
        expect((await install(home)).status).toBe(500);
        const kept = await AgentInstallation.findOne({ podId: home._id }).lean();
        expect([kept.status, kept.config.environment, kept.resumeOp]).toEqual(['paused', undefined, undefined]);
        expect((await Pod.findById(home._id).lean()).members).toHaveLength(2);
      });

      it('is taken back when its answer was lost, and settings saved since stand', async () => {
        const agent = await bot();
        const home = await pod([admin, agent]);
        await row(home, admin, { status: 'paused', scopes: ['context:read'], config: { runtime: { runtimeType: 'webhook' } } });
        onceStored(async () => {
          await AgentInstallation.collection.updateOne({ podId: home._id }, {
            $set: {
              displayName: 'Renamed since', scopes: ['context:read', 'tasks:write'], 'config.addedSince': { on: true },
              'config.environment.model': 'chosen-since', 'config.runtime.adapter': 'codex',
            },
          });
          await User.updateOne({ _id: agent._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });
          throw new Error('connection closed');
        });
        expect((await install(home)).status).toBe(500);
        const kept = await AgentInstallation.findOne({ podId: home._id }).lean();
        expect(kept).toMatchObject({ status: 'paused', displayName: 'Renamed since', scopes: ['context:read', 'tasks:write'] });
        expect(kept.config).toEqual({
          runtime: { runtimeType: 'webhook', adapter: 'codex' }, environment: { model: 'chosen-since' }, addedSince: { on: true },
        });
      });

      it('stands when its answer was lost and a handover had made the row the new owner\'s', async () => {
        const agent = await bot();
        const home = await pod([admin, agent]);
        await row(home, admin, { status: 'paused' });
        onceStored(async () => {
          await User.updateOne({ _id: agent._id }, { $set: { 'botMetadata.ownerUserId': String(owner._id) } });
          await AgentInstallation.updateOne({ podId: home._id }, { $set: { installedBy: owner._id, ownershipFence: 1 } });
          throw new Error('connection closed');
        });
        expect((await install(home)).status).toBe(500);
        const kept = await AgentInstallation.findOne({ podId: home._id }).lean();
        expect([kept.status, String(kept.installedBy)]).toEqual(['active', String(owner._id)]);
      });

      it('records whose tool it is, and the admin list leaves that out', async () => {
        await bot(NAME, admin._id);
        const home = await pod([admin]);
        const key = 'environment.mcp.tool';
        const stored = async () => (await AgentInstallation.findOne({ podId: home._id }).lean()).config;
        expect((await install(home)).status).toBe(200);
        expect((await stored()).suppliedBy).toEqual([{ key, by: String(admin._id) }]);
        // Installed again with the same tool, it stays with whoever is on record for it.
        await AgentInstallation.collection.updateOne({ podId: home._id }, {
          $set: { status: 'paused', 'config.suppliedBy': [{ key, by: String(owner._id) }] },
        });
        expect((await install(home)).status).toBe(200);
        expect((await stored()).suppliedBy).toEqual([{ key, by: String(owner._id) }]);

        const res = await send('get', '/admin/installations');
        expect(res.status).toBe(200);
        expect(res.body.installations).toHaveLength(1);
        expect(res.body.installations[0].config.environment.mcp).toHaveLength(1);
        expect(res.body.installations[0].config).not.toHaveProperty('suppliedBy');
      });

      it('brings no direct chat back once the agent was removed meanwhile', async () => {
        const agent = await bot(NAME, admin._id);
        const home = await pod([admin]);
        const chat = await pod([admin, agent], { type: 'agent-room' });
        await row(chat, admin, { status: 'uninstalled', retiredWithAgentAt: new Date() });
        onceStored(() => AgentInstallation.updateOne({ podId: home._id }, { $set: { status: 'uninstalled' } }));
        const res = await install(home);
        expect([res.status, res.body.code]).toEqual([409, 'installation_changed']);
        expect((await AgentInstallation.findOne({ podId: chat._id }).lean()).status).toBe('uninstalled');
      });
    });

    it('take back a key made while somebody else installed the agent', async () => {
      await bot();
      const home = await pod([admin]);
      await row(home, admin);
      // The credential row is written between the first check and the key.
      const realCreate = AgentCredential.create.bind(AgentCredential);
      jest.spyOn(AgentCredential, 'create').mockImplementationOnce(async (...args) => {
        await row(team, owner);
        return realCreate(...args);
      });
      const res = await mint(home);
      expect([res.status, res.body.code]).toEqual([409, 'mint_authority_lost']);
      expect(await keys()).toBe(0);
    });
  });

  it('gives an existing Claude Code session\'s key only under the same rule', async () => {
    const home = await pod([admin]);
    expect((await attach(home, 'mine')).status).toBe(200);
    expect((await attach(home, 'mine')).status).toBe(200);
    await bot('claude-code', owner._id, 'theirs');
    const refused = await attach(home, 'theirs');
    expect([refused.status, refused.body.code]).toEqual([403, 'owned_by_another']);
    expect(await AgentInstallation.countDocuments({ instanceId: 'theirs' })).toBe(0);
    expect(await logged()).toEqual([]);
  });

  it('takes a session\'s key back when somebody else took the agent up meanwhile', async () => {
    const home = await pod([admin]);
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    // The attach writes its row between the first check and the key.
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await row(team, owner, { agentName: 'claude-code', instanceId: 'raced' });
      return realUpsert(...args);
    });
    const res = await attach(home, 'raced');
    expect([res.status, res.body.code, res.body.token]).toEqual([409, 'mint_authority_lost', undefined]);
    expect(await keys('claude-code-raced')).toBe(0);
    expect(await logged()).toEqual([]);
    // Nothing of the refused attach stands in the other person's way.
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('uninstalled');
    expect((await AgentInstallation.findOne({ podId: team._id }).lean()).status).toBe('active');
    expect((await Pod.findById(home._id).lean()).members.map(String)).toEqual([String(admin._id)]);
  });

  it.each([
    ['quiet', 'stale', false],
    ['paused', 'paused', true],
  ])('makes a %s place so again when a session\'s key is refused', async (_label, status, inPod) => {
    const agent = await bot('claude-code', undefined, 'quiet');
    const before = inPod ? [admin, agent] : [admin];
    const home = await pod(before);
    await row(home, admin, { agentName: 'claude-code', instanceId: 'quiet', status });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await row(team, owner, { agentName: 'claude-code', instanceId: 'quiet' });
      return realUpsert(...args);
    });
    expect((await attach(home, 'quiet')).body.code).toBe('mint_authority_lost');
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe(status);
    expect((await Pod.findById(home._id).lean()).members.map(String)).toEqual(before.map((m) => String(m._id)));
  });

  it.each(['stale', 'paused', 'uninstalled'])('leaves a %s place a second session has since made active', async (status) => {
    const agent = await bot('claude-code', undefined, 'twice');
    const home = await pod([admin]);
    await row(home, admin, { agentName: 'claude-code', instanceId: 'twice', status });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    let second;
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const before = await realUpsert(...args);
      second = await attach(home, 'twice');
      jest.spyOn(User, 'findOne').mockImplementationOnce(() => { throw new Error('store away'); });
      return before;
    });
    expect((await attach(home, 'twice')).status).toBe(500);
    expect(second.status).toBe(200);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('active');
    expect((await Pod.findById(home._id).lean()).members.map(String)).toContain(String(agent._id));
    expect((await User.findById(agent._id).lean()).agentRuntimeTokens).toHaveLength(1);
  });

  it('leaves a paused place somebody resumed while a session\'s key was refused', async () => {
    const home = await pod([admin]);
    await row(home, admin, { agentName: 'claude-code', instanceId: 'resumed', status: 'paused' });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await row(team, owner, { agentName: 'claude-code', instanceId: 'resumed' });
      const before = await realUpsert(...args);
      await AgentInstallation.updateOne({ podId: home._id }, { $set: { resumeOp: 'a-later-resume' } });
      return before;
    });
    expect((await attach(home, 'resumed')).body.code).toBe('mint_authority_lost');
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('active');
  });

  it('brings back the agent\'s direct chats with a session\'s key, and none when it is refused', async () => {
    const agent = await bot('claude-code', undefined, 'chats');
    const home = await pod([admin]);
    const chat = await pod([admin, agent], { type: 'agent-room' });
    await row(chat, admin, {
      agentName: 'claude-code', instanceId: 'chats', status: 'uninstalled', retiredWithAgentAt: new Date(),
    });
    const inChat = async () => (await AgentInstallation.findOne({ podId: chat._id }).lean()).status;
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await row(team, owner, { agentName: 'claude-code', instanceId: 'chats' });
      return realUpsert(...args);
    });
    expect((await attach(home, 'chats')).body.code).toBe('mint_authority_lost');
    expect(await inChat()).toBe('uninstalled');
    await AgentInstallation.deleteOne({ podId: team._id });
    expect((await attach(home, 'chats')).status).toBe(200);
    expect(await inChat()).toBe('active');
  });

  it.each([
    ['removed', async () => undefined],
    ['removed and installed again', (home) => AgentInstallation.install('claude-code', home._id, {
      version: '1.0.0', installedBy: admin._id, instanceId: 'gone', config: {}, leaveDmRows: true,
    })],
  ])('gives no key and brings no direct chat back when the agent was %s meanwhile', async (_label, then) => {
    const agent = await bot('claude-code', admin._id, 'gone');
    const home = await pod([admin]);
    const chat = await pod([admin, agent], { type: 'agent-room' });
    await row(chat, admin, {
      agentName: 'claude-code', instanceId: 'gone', status: 'uninstalled', retiredWithAgentAt: new Date(),
    });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const before = await realUpsert(...args);
      await AgentInstallation.updateOne({ podId: home._id }, { $set: { status: 'uninstalled' } });
      await then(home);
      return before;
    });
    const res = await attach(home, 'gone');
    expect([res.status, res.body.code, res.body.token]).toEqual([409, 'installation_changed', undefined]);
    expect(await keys('claude-code-gone')).toBe(0);
    expect((await AgentInstallation.findOne({ podId: chat._id }).lean()).status).toBe('uninstalled');
  });

  it('ends the keys other people made when a session wakes its quiet place', async () => {
    const home = await pod([admin]);
    const agent = await bot('claude-code', undefined, 'woken');
    await row(home, admin, { agentName: 'claude-code', instanceId: 'woken', status: 'stale' });
    await User.updateOne({ _id: agent._id }, { $push: { agentRuntimeTokens: { tokenHash: 'made-by-another', label: 'x' } } });
    await AgentCredential.create({
      agentUserId: agent._id, ownerUserId: owner._id, kind: 'runtime', status: 'active', tokenHash: 'made-by-another',
    });
    expect((await attach(home, 'woken')).status).toBe(200);
    const held = (await User.findById(agent._id).lean()).agentRuntimeTokens;
    expect(held.map((key) => key.label)).toEqual(['Session: woken']);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('active');
  });

  it('leaves a row another admin has put their name on when a session\'s key is refused', async () => {
    const home = await pod([admin]);
    const other = await person({ role: 'admin' });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      const before = await realUpsert(...args);
      await AgentInstallation.updateOne({ podId: home._id }, { $set: { installedBy: other._id } });
      return before;
    });
    expect((await attach(home, 'shared')).body.code).toBe('mint_authority_lost');
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('active');
    expect((await Pod.findById(home._id).lean()).members).toHaveLength(2);
  });

  it('keeps the agent in the pod when another attach comes in while a refused one is undone', async () => {
    const home = await pod([admin]);
    const other = await person({ role: 'admin' });
    const realUpsert = AgentInstallation.findOneAndUpdate.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      await row(team, owner, { agentName: 'claude-code', instanceId: 'back' });
      return realUpsert(...args);
    });
    const realUpdate = AgentInstallation.updateOne.bind(AgentInstallation);
    let undone = 0;
    jest.spyOn(AgentInstallation, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (update?.$set?.status !== 'uninstalled') return realUpdate(filter, update, ...rest);
      return realUpdate(filter, update, ...rest).then(async (result) => {
        undone += 1;
        await AgentInstallation.collection.updateOne(
          { podId: home._id }, { $set: { status: 'active', installedBy: other._id } },
        );
        return result;
      });
    });
    expect((await attach(home, 'back')).body.code).toBe('mint_authority_lost');
    expect(undone).toBe(1);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('active');
    expect((await Pod.findById(home._id).lean()).members).toHaveLength(2);
  });

  it('logs a key for a Claude Code session that has an account and no rows left', async () => {
    await bot('claude-code', undefined, 'left');
    expect((await attach(await pod([admin]), 'left')).status).toBe(200);
    expect((await logged()).map((entry) => entry.target)).toEqual(['claude-code:left']);
  });

  describe('the platform\'s own agents', () => {
    const support = (where, installedBy) => row(where, installedBy, { agentName: 'support-desk' });

    it('are named by the setting, and an admin\'s key for one is logged', async () => {
      await bot('support-desk');
      await support(team, owner);
      expect((await mint(team, 'support-desk')).body.code).toBe('another_installer');
      process.env.COMMONLY_PLATFORM_AGENTS = 'other-one, Support-Desk';
      expect((await mint(team, 'support-desk')).status).toBe(200);
      expect((await logged()).map((entry) => entry.target)).toEqual(['support-desk:default']);
    });

    it('never belong to whoever installed them', async () => {
      process.env.COMMONLY_PLATFORM_AGENTS = 'support-desk';
      await bot('support-desk');
      await support(team, owner);
      const res = await send('post', `/pods/${team._id}/agents/support-desk/runtime-tokens`, {}, owner);
      expect([res.status, res.body.code]).toEqual([403, 'platform_agent']);
    });
  });
});
