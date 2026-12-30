process.env.PG_HOST = '';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.mock('../../services/outboundUrlGuard', () => ({
  ...jest.requireActual('../../services/outboundUrlGuard'),
  postToPublicAddress: jest.fn(async () => ({ ok: true, status: 200, text: '{}' })),
}));

const AgentEvent = require('../../models/AgentEvent');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const AgentIdentityService = require('../../services/agentIdentityService');
const { leaveChatsBeforeSelfRun } = require('../../services/hostedAgentChats');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const { deletePodCascade } = require('../../services/podDeletionService');
const { postToPublicAddress } = require('../../services/outboundUrlGuard');

// An agent Commonly runs has no key and no address of its own, and leaves the
// direct chats its owner isn't in before it gets one. Real models, auth and routes.
const SECRET = 'hosted-agent-test';
const NAME = 'maya-helper';
const HOOK = 'https://hooks.example.test/new';
const HOSTED = { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native' } };
const WORKER = { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'durable-object' } };
const OWN = { runtime: { runtimeType: 'webhook' } };

jest.setTimeout(60000);

describe('an agent Commonly runs', () => {
  let app; let owner; let friend; let bot; let home; let mine; let theirs; let pair; let seq = 0; let previousSecret;

  const person = (extra = {}) => {
    seq += 1;
    return User.create({ username: `h-${seq}`, email: `h-${seq}@example.test`, password: 'password123', ...extra });
  };
  const pod = (members, extra = {}) => Pod.create({
    name: 'pod', type: 'team', createdBy: members[0]._id, members: members.map((m) => m._id), ...extra,
  });
  const row = (where, installedBy, extra = {}) => AgentInstallation.create({
    agentName: NAME, instanceId: 'default', podId: where._id, installedBy: installedBy._id, version: '1.0.0',
    status: 'active', config: HOSTED, ...extra,
  });
  const send = (method, path, body = {}, who = owner) => request(app)[method](`/api/registry${path}`)
    .set('Authorization', `Bearer ${jwt.sign({ id: String(who._id) }, SECRET)}`).send(body);
  const mint = (where = home, body = { label: 'x' }) => send('post', `/pods/${where._id}/agents/${NAME}/runtime-tokens`, body);
  const install = (where, config, who = owner) => send('post', '/install', {
    agentName: NAME, podId: String(where._id), config, scopes: [],
  }, who);
  const endHosting = () => AgentInstallation.updateMany({ podId: home._id }, { $set: { status: 'uninstalled' } });
  const holds = async (chat) => (await Pod.findById(chat._id).lean()).members.map(String).includes(String(bot._id));
  const expectLeft = async () => {
    expect(await Promise.all([mine, theirs, pair].map(holds))).toEqual([true, false, false]);
    expect((await Pod.findById(theirs._id).lean()).closedAt).toBeTruthy();
    expect((await AgentInstallation.findOne({ podId: mine._id }).lean()).status).toBe('active');
    expect((await AgentInstallation.findOne({ podId: theirs._id }).lean()).status).toBe('uninstalled');
  };
  const expectStayed = async () => expect(await Promise.all([mine, theirs, pair].map(holds))).toEqual([true, true, true]);

  beforeAll(async () => {
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    postToPublicAddress.mockClear();
    owner = await person();
    friend = await person();
    await AgentRegistry.create({
      agentName: NAME, displayName: 'Maya helper', description: 'd', registry: 'commonly-community', ephemeral: true,
      manifest: { name: NAME, version: '1.0.0', runtime: { type: 'standalone', connection: 'rest' } },
      latestVersion: '1.0.0', versions: [{ version: '1.0.0', publishedAt: new Date() }],
    });
    bot = await AgentIdentityService.getOrCreateAgentUser(NAME, { instanceId: 'default', ownerUserId: String(owner._id) });
    const otherBot = await AgentIdentityService.getOrCreateAgentUser('other-helper', { instanceId: 'default' });
    home = await pod([owner, bot]);
    mine = await pod([owner, bot], { type: 'agent-room' });
    theirs = await pod([friend, bot], { type: 'agent-room' });
    pair = await pod([bot, otherBot], { type: 'agent-dm' });
    await row(home, owner);
    // A direct chat's row keeps no runtime type of its own here, so only the
    // home row says Commonly ran it.
    for (const chat of [mine, theirs, pair]) {
      // eslint-disable-next-line no-await-in-loop
      await row(chat, chat === mine ? owner : friend, { config: { autoJoinSource: 'agent-room-create' } });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previousSecret;
    await clearMongoDb();
    await closeMongoDb();
  });

  it.each([['native', HOSTED], ['durable-object', WORKER]])('gives nobody a key on the %s engine, and stays where it is', async (_engine, config) => {
    await AgentInstallation.updateOne({ podId: home._id }, { $set: { config } });
    const res = await mint();
    expect([res.status, res.body.code]).toEqual([409, 'in_process_agent_no_token']);
    await expectStayed();
  });

  it('takes no webhook address, from its owner or an admin, in settings or at install', async () => {
    const settings = (who) => send('patch', `/pods/${home._id}/agents/${NAME}`, { config: { runtime: { webhookUrl: HOOK } } }, who);
    expect((await settings(owner)).body.code).toBe('hosted_agent_no_webhook');
    expect((await settings(await person({ role: 'admin' }))).status).toBeGreaterThanOrEqual(400);
    const res = await install(await pod([owner]), { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } });
    expect([res.status, res.body.code]).toEqual([409, 'hosted_agent_no_webhook']);
    expect(await AgentInstallation.countDocuments({ 'config.runtime.webhookUrl': HOOK })).toBe(0);
    await expectStayed();
  });

  it('has its events posted nowhere, whatever address a row still holds', async () => {
    const other = await pod([owner, bot]);
    await row(other, owner, { config: { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } } });
    const enqueue = () => AgentEventService.enqueue({
      agentName: NAME, instanceId: 'default', podId: other._id, type: 'chat.mention', payload: { content: 'hello', messageId: `m-${seq += 1}` },
    });
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await enqueue();
    const settled = async (done) => {
      for (let i = 0; i < 100 && !done(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 20); }); // eslint-disable-line no-await-in-loop
      expect(done()).toBe(true);
    };
    await settled(() => warned.mock.calls.some(([line]) => String(line).startsWith('[webhook] not posted')));
    expect(postToPublicAddress).not.toHaveBeenCalled();
    await endHosting();
    await enqueue();
    await settled(() => postToPublicAddress.mock.calls.length > 0);
  });

  it('leaves the chats its owner isn\'t in before its owner has a key, however hosting ended', async () => {
    await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: theirs._id, type: 'chat.mention', status: 'pending', payload: {},
    });
    await endHosting();
    const res = await mint(mine);
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    await expectLeft();
    expect((await AgentEvent.findOne({ podId: theirs._id }).lean()).status).toBe('expired');
    expect((await Pod.findById(theirs._id).lean()).members.map(String)).toEqual([String(friend._id)]);
  });

  it('leaves them when its owner installs it to run themselves in another pod', async () => {
    const res = await install(await pod([owner]), OWN);
    expect(res.status).toBe(200);
    await expectLeft();
  });

  it('leaves them before an admin who owns it gives it an address, though someone else has it too', async () => {
    await User.updateOne({ _id: owner._id }, { $set: { role: 'admin' } });
    // The row a mention writes: the name check passes over it, the rule for keys counts it.
    await row(await pod([friend, bot]), friend, { config: { autoJoinSource: 'mention-resolution' } });
    await endHosting();
    const res = await install(await pod([owner]), { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } });
    expect(res.status).toBe(200);
    await expectLeft();
  });

  it('gives no key when it can\'t leave, and a second try finishes', async () => {
    await endHosting();
    const real = Pod.updateMany.bind(Pod);
    jest.spyOn(Pod, 'updateMany').mockImplementationOnce(() => { throw new Error('store down'); }).mockImplementation(real);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await mint(mine)).status).toBe(500);
    expect((await User.findById(bot._id).lean()).agentRuntimeTokens || []).toHaveLength(0);
    expect((await mint(mine)).status).toBe(200);
    await expectLeft();
  });

  it('keeps the chats people open once its owner runs it, when the key is replaced', async () => {
    await endHosting();
    expect((await mint(mine)).status).toBe(200);
    const later = await pod([friend, bot], { type: 'agent-room' });
    await row(later, friend, { config: { autoJoinSource: 'agent-room-create' } });
    expect((await mint(mine, { label: 'x', force: true })).status).toBe(200);
    expect(await holds(later)).toBe(true);
  });

  // The two writes that reach an ended row in ordinary use, through their own routes.
  it.each([
    ['its owner renames it', async (own) => {
      const res = await send('patch', `/pods/${own._id}/agents/${NAME}`, { displayName: 'Maya two' });
      expect(res.status).toBe(200);
      expect((await User.findById(bot._id).lean()).botMetadata.displayName).toBe('Maya two');
    }],
    ['the pod Commonly ran it in is deleted', async () => {
      await deletePodCascade(home._id);
      expect(await Pod.exists({ _id: home._id })).toBeNull();
    }],
  ])('keeps the chats people open with its owner\'s own agent after %s', async (_what, change) => {
    // A guest's room copies the hosted settings (dmService), and a rename writes its ended row.
    await AgentInstallation.updateOne({ podId: theirs._id }, { $set: { config: { ...HOSTED, autoJoinSource: 'agent-room-create' } } });
    await endHosting();
    const own = await pod([owner]);
    expect((await install(own, OWN)).status).toBe(200);
    expect((await mint(own)).status).toBe(200);
    const later = await pod([friend, bot], { type: 'agent-room' });
    await row(later, friend, { config: { autoJoinSource: 'agent-room-create' } });
    await change(own);
    expect((await mint(own, { label: 'x', force: true })).status).toBe(200);
    expect(await holds(later)).toBe(true);
    expect((await AgentInstallation.findOne({ podId: later._id }).lean()).status).toBe('active');
  });

  it('comes back to a pod it was removed from only by an install', async () => {
    await endHosting();
    const res = await send('patch', `/pods/${home._id}/agents/${NAME}`, { status: 'active' });
    expect(res.status).toBe(404);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).status).toBe('uninstalled');
  });

  it('leaves them though a row with an address was written since', async () => {
    const other = await pod([owner, bot]);
    await row(other, owner, { config: { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } } });
    await endHosting();
    await AgentInstallation.updateOne({ podId: other._id }, { $set: { 'webhookDelivery.lastOkAt': new Date() } });
    expect((await mint(mine)).status).toBe(200);
    await expectLeft();
  });

  it('leaves them when its old pod gets it back with no runtime named', async () => {
    await endHosting();
    expect((await install(home, {})).status).toBe(200);
    await expectLeft();
  });

  it('isn\'t run by Commonly while it has an address', async () => {
    await AgentInstallation.updateMany({}, { $set: { config: { runtime: { runtimeType: 'webhook', webhookUrl: HOOK } } } });
    const res = await install(await pod([owner]), HOSTED);
    expect([res.status, res.body.code]).toEqual([409, 'webhook_agent_not_hosted']);
  });

  it.each([
    ['an install', () => AgentInstallation.install(NAME, home._id, {
      version: '1.0.0', config: HOSTED, scopes: [], installedBy: owner._id, instanceId: 'default', displayName: 'Maya helper',
    })],
    ['a status write', () => AgentInstallation.updateOne({ podId: home._id }, { $set: { status: 'active' } })],
  ])('leaves again if %s had Commonly run it once more in between', async (_how, bringBack) => {
    await endHosting();
    expect((await mint(mine)).status).toBe(200);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).hostedChatsLeftAt).toBeTruthy();
    await bringBack();
    const later = await pod([friend, bot], { type: 'agent-room' });
    await endHosting();
    await leaveChatsBeforeSelfRun(NAME, 'default', owner._id);
    expect(await holds(later)).toBe(false);
  });

  it('leaves again if it came back and ended while it was leaving', async () => {
    await endHosting();
    let later;
    const real = Pod.updateMany.bind(Pod);
    jest.spyOn(Pod, 'updateMany').mockImplementationOnce(async (...args) => {
      await AgentInstallation.updateOne({ podId: home._id }, { $set: { status: 'active' } });
      later = await pod([friend, bot], { type: 'agent-room' });
      await endHosting();
      return real(...args);
    }).mockImplementation(real);
    await leaveChatsBeforeSelfRun(NAME, 'default', owner._id);
    expect(await holds(later)).toBe(true);
    await leaveChatsBeforeSelfRun(NAME, 'default', owner._id);
    expect(await holds(later)).toBe(false);
  });

  it('keeps its chats when the same save is refused for its name', async () => {
    await endHosting();
    await AgentIdentityService.getOrCreateAgentUser('taken-helper', { instanceId: 'default', displayName: 'Taken' });
    const own = await pod([owner, bot]);
    await row(own, owner, { config: OWN });
    const save = (displayName) => send('patch', `/pods/${own._id}/agents/${NAME}`, {
      displayName, config: { runtime: { webhookUrl: HOOK } },
    });
    const res = await save('Taken');
    expect([res.status, res.body.code]).toEqual([409, 'agent_display_name_taken']);
    await expectStayed();
    expect(await AgentInstallation.countDocuments({ 'config.runtime.webhookUrl': HOOK })).toBe(0);
    expect((await save('Maya two')).status).toBe(200);
    await expectLeft();
  });

  it('takes no address in the save that has Commonly run it', async () => {
    await User.updateOne({ _id: owner._id }, { $set: { role: 'admin' } });
    await AgentInstallation.updateOne({ podId: home._id }, { $set: { config: OWN } });
    const res = await send('patch', `/pods/${home._id}/agents/${NAME}`, {
      config: { runtime: { runtimeType: 'hosted', webhookUrl: HOOK } },
    });
    expect([res.status, res.body.code]).toEqual([409, 'hosted_agent_no_webhook']);
    expect((await AgentInstallation.findOne({ podId: home._id }).lean()).config.runtime).toEqual(OWN.runtime);
  });

  it('gives no session key when it can\'t leave, and a second try finishes', async () => {
    await User.updateOne({ _id: owner._id }, { $set: { role: 'admin' } });
    const session = await AgentIdentityService.getOrCreateAgentUser('claude-code', {
      instanceId: 'maya-mac', ownerUserId: String(owner._id),
    });
    const at = { agentName: 'claude-code', instanceId: 'maya-mac' };
    const ran = await pod([owner, session]);
    const own = await pod([owner, session], { type: 'agent-room' });
    const guest = await pod([friend, session], { type: 'agent-room' });
    await row(ran, owner, { ...at, status: 'uninstalled' });
    await row(own, owner, { ...at, config: { autoJoinSource: 'agent-room-create' } });
    await row(guest, friend, { ...at, config: { autoJoinSource: 'agent-room-create' } });
    const target = await pod([owner]);
    const attach = () => send('post', '/admin/agents/claude-code/session-token', { podId: String(target._id), instanceId: 'maya-mac' });
    const inChat = async (chat) => (await Pod.findById(chat._id).lean()).members.map(String).includes(String(session._id));

    const real = Pod.updateMany.bind(Pod);
    jest.spyOn(Pod, 'updateMany').mockImplementationOnce(() => { throw new Error('store down'); }).mockImplementation(real);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await attach()).status).toBe(500);
    expect((await User.findById(session._id).lean()).agentRuntimeTokens || []).toHaveLength(0);
    expect(await AgentInstallation.exists({ podId: target._id })).toBeNull();

    const res = await attach();
    expect(res.status).toBe(200);
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect([await inChat(own), await inChat(guest)]).toEqual([true, false]);
  });

  it('keeps its worker\'s key when its owner asks for a new one', async () => {
    await AgentInstallation.updateOne({ podId: home._id }, { $set: { config: WORKER } });
    const issued = await issueRuntimeTokenForAgent(
      await User.findById(bot._id), 'worker', await AgentInstallation.findOne({ podId: home._id }),
      { ownerUserId: owner._id, forOurWorker: true },
    );
    expect(issued.token).toMatch(/^cm_agent_/);
    const keys = async () => (await User.findById(bot._id).lean()).agentRuntimeTokens.map((key) => key.tokenHash);
    const before = await keys();
    const res = await mint(home, { label: 'x', force: true });
    expect([res.status, res.body.code]).toEqual([409, 'in_process_agent_no_token']);
    expect(before).toHaveLength(1);
    expect(await keys()).toEqual(before);
  });

  it('does nothing to an agent Commonly never ran', async () => {
    await AgentInstallation.updateOne({ podId: home._id }, { $set: { config: OWN } });
    expect((await mint(home)).status).toBe(200);
    await expectStayed();
  });
});
