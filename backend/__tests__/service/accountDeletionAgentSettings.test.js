// The webhook address and keys a departed person put in an agent's settings go
// with their account; the agent and everyone else's keys stay. Saved through
// the real settings route, because the record of whose each key is comes from it.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockLines = [];
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: async (sql, params) => {
      if (!/INSERT INTO messages/.test(sql)) return { rows: [], rowCount: 0 };
      if (mockLines.some((line) => line.key === params[4])) throw Object.assign(new Error('already said'), { code: '23505' });
      const line = { podId: params[0], content: params[2], ...JSON.parse(params[3]) };
      // Out of the comparisons below: it says the same as the rest of the line.
      mockLines.push(Object.defineProperty(line, 'key', { value: params[4], enumerable: false }));
      return { rows: [{ id: mockLines.length, created_at: new Date() }] };
    },
  },
}));
jest.mock('../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: async () => 0 }));
jest.mock('../../services/objectStore', () => ({ getObjectStore: () => ({ deletePrefix: async () => 0 }) }));
const mockMails = [];
jest.mock('../../services/emailService', () => ({ sendEmail: async (mail) => { mockMails.push(mail); return { data: {} }; } }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const DMService = require('../../services/dmService');
const { deleteOwnAccount, sweepAccountDeletions } = require('../../services/accountDeletionService');
const agentConfig = require('../../routes/registry/agent-config');
const adminUsers = require('../../routes/admin/users');

const PASSWORD = 'Gone-person-123!';
const HOOK = 'https://agent.example.com/hook';
const MCP = { name: 'theirs', transport: 'stdio', command: ['node', 'mcp.js'] };
const PROFILE = { 'openai:default': { type: 'api_key', provider: 'openai', key: 'their-key' } };

describe('keys a departed person put in an agent\'s settings', () => {
  let app; let gone; let other; let pod; let secret; let platform;

  beforeAll(async () => {
    secret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'departed-settings-test';
    // Two people can both set an address or a tool on one of the platform's own agents, as admins.
    platform = process.env.COMMONLY_PLATFORM_AGENTS;
    process.env.COMMONLY_PLATFORM_AGENTS = 'forge';
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', agentConfig);
    app.use('/api/admin/users', adminUsers);
  });
  afterAll(async () => {
    if (secret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = secret;
    if (platform === undefined) delete process.env.COMMONLY_PLATFORM_AGENTS; else process.env.COMMONLY_PLATFORM_AGENTS = platform;
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    mockLines.length = 0;
    mockMails.length = 0;
    // Only an admin may edit an agent somebody else installed.
    gone = await User.create({ username: 'gone-person', email: 'gone@example.com', password: PASSWORD, role: 'admin' });
    other = await User.create({ username: 'kept-person', email: 'kept@example.com', password: 'Kept-person-123!', role: 'admin' });
    pod = await Pod.create({ name: 'Shared', type: 'chat', createdBy: other._id, members: [other._id, gone._id] });
  });

  const seat = (installedBy, config = {}, extra = {}) => AgentInstallation.create({
    agentName: 'forge', instanceId: 'default', displayName: 'Forge', podId: pod._id, version: '1', installedBy, status: 'active',
    config: new Map(Object.entries({ runtime: { runtimeType: 'webhook', host: 'byo' }, ...config })), ...extra,
  });
  const save = async (user, config) => {
    const res = await request(app).patch(`/api/registry/pods/${pod._id}/agents/forge`)
      .set('Authorization', `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}`)
      .send({ instanceId: 'default', config });
    return res;
  };
  const read = async (row) => (await AgentInstallation.findById(row._id).lean()).config;
  const deleteAccount = async () => {
    // An admin gives up the role before deleting their account.
    await User.updateOne({ _id: gone._id }, { $set: { role: 'user' } });
    await deleteOwnAccount(String(gone._id), '', PASSWORD);
  };
  const leave = async () => {
    await deleteAccount();
    await sweepAccountDeletions();
    await sweepAccountDeletions();
  };

  it('go from someone else\'s agent, whose owner\'s own keys stay, and its pod is told what stopped', async () => {
    const row = await seat(other._id);
    expect((await save(other, { runtime: { skillEnv: { search: { apiKey: 'makers-key' } } } })).status).toBe(200);
    expect((await save(gone, {
      runtime: { webhookUrl: HOOK, webhookSecret: 'their-secret', authProfiles: PROFILE }, environment: { mcp: [MCP] },
    })).status).toBe(200);
    expect((await read(row)).runtime).toMatchObject({ webhookUrl: HOOK, authProfiles: PROFILE });

    await leave();

    const config = await read(row);
    expect(config.runtime).toEqual({ runtimeType: 'webhook', host: 'byo', skillEnv: { search: { apiKey: 'makers-key' } } });
    expect(config.environment.mcp).toEqual([]);
    expect(config.suppliedBy).toEqual([{ key: 'runtime.skillEnv.search', by: String(other._id) }]);
    expect((await AgentInstallation.findById(row._id).lean()).status).toBe('active');
    expect(mockLines.map((line) => line.action).sort()).toEqual(['agent-keys-ended', 'agent-webhook-ended']);
    const said = JSON.stringify(mockLines);
    ['gone-person', 'their-key', 'their-secret', HOOK, 'openai'].forEach((word) => expect(said).not.toContain(word));
    expect(mockLines.every((line) => line.content.includes('Forge'))).toBe(true);
    expect(await AccountDeletion.findById(gone._id).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('take a tool with them that also held someone else\'s key, and that person hears it once', async () => {
    const row = await seat(gone._id, {}, { displayName: 'Forge <b>' });
    const tool = (env) => ({ environment: { mcp: [{ ...MCP, env }] } });
    expect((await save(gone, tool({ API_KEY: 'their-key-1' }))).status).toBe(200);
    expect((await save(other, tool({ API_KEY: 'their-key-1', OTHER_TOKEN: 'makers-key-1' }))).status).toBe(200);

    await leave();

    expect((await read(row)).environment.mcp).toEqual([]);
    const told = mockMails.filter(({ to }) => to === 'kept@example.com');
    expect(told).toHaveLength(1);
    expect(told[0].textBody).toMatch(/A tool or other setting on the agent Forge <b> in the pod Shared was removed.*add it again with your own key/);
    expect(told[0].htmlBody).toContain('Forge &lt;b&gt;');
    ['gone-person', 'gone@example.com', 'their-key-1', 'makers-key-1'].forEach((word) => expect(JSON.stringify(told)).not.toContain(word));
    expect((await AccountDeletion.findById(gone._id).lean())?.connectionsToAnnounce).toBeUndefined();
  });

  it('stay once the owner replaced them, and still go when the owner saved something else', async () => {
    const row = await seat(other._id);
    await save(gone, { runtime: { webhookUrl: HOOK, webhookSecret: 'their-secret' } });
    await save(other, { runtime: { webhookUrl: 'https://owner.example.com/hook' } });
    await leave();
    expect((await read(row)).runtime).toEqual({ runtimeType: 'webhook', host: 'byo', webhookUrl: 'https://owner.example.com/hook' });
    expect(mockLines.map((line) => line.action)).toEqual(['agent-keys-ended']);
  });

  it('still go when the owner only edited another field beside the key', async () => {
    const row = await seat(other._id);
    const tool = (region) => ({ ...MCP, env: { CRM_TOKEN: 'their-key', REGION: region } });
    await save(gone, { environment: { mcp: [tool('a')] } });
    expect((await save(other, { environment: { mcp: [tool('b')] } })).status).toBe(200);
    await leave();
    expect((await read(row)).environment.mcp).toEqual([]);
    expect(mockLines.map((line) => line.action)).toEqual(['agent-keys-ended']);
  });

  it('stay once the owner replaced the key, with the plain settings beside it left as they were', async () => {
    const row = await seat(other._id);
    const tool = (key) => ({ ...MCP, env: { API_KEY: key, MAX_TOKENS: '4096', AUTH_MODE: 'token', USE_AUTH: '1' } });
    expect((await save(gone, { environment: { mcp: [tool('their-key')] } })).status).toBe(200);
    expect((await save(other, { environment: { mcp: [tool('makers-key')] } })).status).toBe(200);
    await leave();
    expect((await read(row)).environment.mcp).toEqual([tool('makers-key')]);
    expect(mockLines).toEqual([]);
  });

  it('get no line when the owner replaces them before a later round could take them out', async () => {
    const row = await seat(other._id);
    await save(gone, { runtime: { webhookUrl: HOOK, webhookSecret: 'their-secret' } });
    await deleteAccount();
    const write = AgentInstallation.updateOne.bind(AgentInstallation);
    const removal = jest.spyOn(AgentInstallation, 'updateOne').mockImplementation((filter, ...rest) => {
      if (filter && 'updatedAt' in filter) throw new Error('db blip');
      return write(filter, ...rest);
    });
    await expect(sweepAccountDeletions()).rejects.toThrow();
    removal.mockRestore();
    const own = { webhookUrl: 'https://owner.example.com/hook', webhookSecret: 'makers-secret' };
    expect((await save(other, { runtime: own })).status).toBe(200);
    await sweepAccountDeletions();
    expect((await read(row)).runtime).toMatchObject(own);
    expect(mockLines).toEqual([]);
    expect(await AccountDeletion.findById(gone._id).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('get no line, and the owner\'s own stay, when the owner replaces them while they are being taken out', async () => {
    const row = await seat(other._id);
    await save(gone, { runtime: { webhookUrl: HOOK, webhookSecret: 'their-secret' } });
    await deleteAccount();
    const own = { webhookUrl: 'https://owner.example.com/hook', webhookSecret: 'makers-secret' };
    // The owner's save lands after the clean-up read the row and before it writes.
    const write = AgentInstallation.updateOne.bind(AgentInstallation);
    let asked = false;
    let saved;
    const removal = jest.spyOn(AgentInstallation, 'updateOne').mockImplementation(async (filter, ...rest) => {
      if (filter && 'updatedAt' in filter && !asked) {
        asked = true;
        saved = (await save(other, { runtime: own })).status;
      }
      return write(filter, ...rest);
    });
    await expect(sweepAccountDeletions()).rejects.toThrow();
    removal.mockRestore();
    expect(saved).toBe(200);
    expect((await read(row)).runtime).toMatchObject(own);
    await sweepAccountDeletions();
    expect((await read(row)).runtime).toMatchObject(own);
    expect(mockLines).toEqual([]);
    expect(await AccountDeletion.findById(gone._id).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('go from a DM\'s copy too, with no line in it', async () => {
    const bot = await User.create({
      username: 'forge', email: 'forge@agents.example.com', password: PASSWORD, isBot: true, botMetadata: { agentName: 'forge', instanceId: 'default' },
    });
    await seat(gone._id);
    await save(gone, { runtime: { webhookUrl: HOOK } });
    const room = await DMService.getOrCreateAgentRoom(bot._id, other._id, { agentName: 'forge', instanceId: 'default' });
    const copy = await AgentInstallation.findOne({ podId: room._id });
    expect(copy.config.get('runtime').webhookUrl).toBe(HOOK);
    await leave();
    expect((await read(copy)).runtime.webhookUrl).toBeUndefined();
    expect(mockLines).toEqual([]);
  });

  it('can\'t have their record written by a request', async () => {
    const row = await seat(other._id);
    const res = await save(gone, { suppliedBy: [{ key: 'runtime.webhookUrl', by: String(other._id) }] });
    expect(res.status).toBe(403);
    expect((await read(row)).suppliedBy).toBeUndefined();
  });

  describe('saved before anyone was recorded', () => {
    const OLD = { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } };
    const elsewhere = () => Pod.create({ name: 'Elsewhere', type: 'chat', createdBy: other._id, members: [other._id] });

    it('go when they are the only installer, also once an admin added a key beside theirs', async () => {
      const tool = (env) => ({ environment: { mcp: [{ ...MCP, env }] } });
      const row = await seat(gone._id, tool({ API_KEY: 'their-key-1' }));
      expect((await save(other, tool({ API_KEY: 'their-key-1', OTHER_TOKEN: 'makers-key-1' }))).status).toBe(200);
      await leave();
      expect((await read(row)).environment.mcp).toEqual([]);
      expect(mockMails.filter(({ to }) => to === 'kept@example.com')).toHaveLength(1);
    });

    it('go when they are the only installer, from a copy a mention made as well', async () => {
      const mine = await seat(gone._id, OLD);
      const copy = await seat(other._id, { ...OLD, autoJoinSource: 'mention-resolution' }, { podId: (await elsewhere())._id });
      await leave();
      expect((await read(mine)).runtime).toEqual({ runtimeType: 'webhook' });
      expect((await read(copy)).runtime).toEqual({ runtimeType: 'webhook' });
      expect(mockLines).toEqual([]);
    });

    it.each(['their own request', 'an admin'])('go from a DM\'s copy once the pod that named them is gone (%s)', async (who) => {
      const bot = await User.create({
        username: 'forge', email: 'forge@agents.example.com', password: PASSWORD, isBot: true, botMetadata: { agentName: 'forge', instanceId: 'default' },
      });
      const mine = await seat(gone._id, OLD);
      const room = await DMService.getOrCreateAgentRoom(bot._id, other._id, { agentName: 'forge', instanceId: 'default' });
      const copy = await AgentInstallation.findOne({ podId: room._id });
      expect((await read(copy)).runtime.webhookUrl).toBe(HOOK);
      if (who === 'an admin') {
        await request(app).delete(`/api/admin/users/${gone._id}`)
          .set('Authorization', `Bearer ${jwt.sign({ id: String(other._id) }, process.env.JWT_SECRET)}`).expect(200);
      } else {
        await deleteAccount();
      }
      const receipt = () => AccountDeletion.findById(gone._id).lean();
      expect((await receipt()).agentsToClear).toEqual([{ agentName: 'forge', instanceId: 'default' }]);

      const write = AgentInstallation.updateOne.bind(AgentInstallation);
      const removal = jest.spyOn(AgentInstallation, 'updateOne').mockImplementation((filter, ...rest) => {
        if (filter && 'updatedAt' in filter) throw new Error('db blip');
        return write(filter, ...rest);
      });
      await expect(sweepAccountDeletions()).rejects.toThrow();
      removal.mockRestore();
      // As when a pod nobody else used is deleted with its rows.
      await AgentInstallation.deleteOne({ _id: mine._id });
      await AccountDeletion.updateOne({ _id: gone._id }, { $set: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } });
      await sweepAccountDeletions();
      expect((await read(copy)).runtime.webhookUrl).toBeUndefined();
      expect(await receipt()).not.toHaveProperty('agentsToClear');
    });

    it('stay when somebody else installed the agent after the account was deleted', async () => {
      const mine = await seat(gone._id, OLD);
      await deleteAccount();
      await AgentInstallation.deleteOne({ _id: mine._id });
      const theirs = await seat(other._id, OLD);
      await sweepAccountDeletions();
      expect((await read(theirs)).runtime.webhookUrl).toBe(HOOK);
    });

    it.each(['active', 'uninstalled'])('stay when someone else installed the agent too (%s)', async (status) => {
      const mine = await seat(gone._id, OLD);
      await seat(other._id, {}, { podId: (await elsewhere())._id, status });
      await leave();
      expect((await read(mine)).runtime.webhookUrl).toBe(HOOK);
    });

    it('stay on an agent they never installed', async () => {
      const row = await seat(other._id, OLD);
      await leave();
      expect((await read(row)).runtime.webhookUrl).toBe(HOOK);
    });
  });

  it('stay when the account was deleted before settings went with it', async () => {
    const row = await seat(other._id);
    await save(gone, { runtime: { webhookUrl: HOOK } });
    await AccountDeletion.create({ _id: gone._id });
    await User.deleteOne({ _id: gone._id });
    await sweepAccountDeletions();
    expect((await read(row)).runtime.webhookUrl).toBe(HOOK);
  });
});
