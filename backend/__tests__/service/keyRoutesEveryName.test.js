/**
 * An agent and its older names are one identity with one key, so the key routes
 * ask who holds it under every name it goes by. The platform's own agent is an
 * instance admin's to manage, and a row a mention wrote makes nobody an owner.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentCredential = require('../../models/AgentCredential').default || require('../../models/AgentCredential');
const AgentIdentityService = require('../../services/agentIdentityService');
const { ownsRuntimeIdentity, ownsIdentityCountingPaused } = require('../../services/runtimeIdentityOwnership');
const agentTokensRouter = require('../../routes/registry/agent-tokens');

const JWT_SECRET = 'test-jwt-secret-key-routes-every-name';
const OLDER = 'commonly-summarizer';
const CURRENT = 'commonly-bot';

jest.setTimeout(60000);

// Read off the router, so a route added later is asked the same question.
const KEY_ROUTES = agentTokensRouter.stack
  .filter((layer) => layer.route)
  .flatMap((layer) => Object.keys(layer.route.methods).map((method) => [method, layer.route.path]));

describe('key routes check every name an agent goes by', () => {
  let app;
  let member;
  let other;
  let admin;
  let memberPod;
  let otherPod;
  let previousSecret;

  const person = (username, extra = {}) => User.create({
    username, email: `${username}@test.com`, password: 'password123', ...extra,
  });
  const bearer = (user) => `Bearer ${jwt.sign({ id: user._id.toString() }, JWT_SECRET)}`;
  const podOf = (user) => Pod.create({
    name: `${user.username} pod`, type: 'chat', createdBy: user._id, members: [user._id],
  });
  const row = (agentName, pod, installedBy, overrides = {}) => AgentInstallation.create({
    agentName, podId: pod._id, instanceId: 'default', version: '1.0.0', status: 'active', installedBy: installedBy._id, ...overrides,
  });
  const bot = () => User.findOne({ username: CURRENT, isBot: true }).select('+apiTokenHash').lean();
  const keyed = async () => {
    const user = await AgentIdentityService.getOrCreateAgentUser(CURRENT, { instanceId: 'default' });
    user.agentRuntimeTokens.push({ tokenHash: 'held-key', label: 'held', createdAt: new Date() });
    user.apiTokenHash = 'held-user-token';
    user.apiTokenScopes = ['agent:events:read'];
    user.set('botMetadata.hostUnconfined', true);
    await user.save();
    return user;
  };
  const call = async (user, method, path, name) => {
    const holder = await bot();
    const url = path.replace(':podId', memberPod._id).replace(':name', name)
      .replace(':tokenId', holder.agentRuntimeTokens[0]._id);
    return request(app)[method](`/api/registry${url}`).set('Authorization', bearer(user)).send({ force: true });
  };
  const held = (user) => ({
    keys: user.agentRuntimeTokens.map((token) => token.tokenHash),
    userToken: user.apiTokenHash,
    scopes: user.apiTokenScopes,
  });

  beforeAll(async () => {
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
    app.use('/api/credentials', require('../../routes/credentials'));
    app.use('/api/ownership-transfers', require('../../routes/ownershipTransfers'));
  });

  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    await closeMongoDb();
  });

  beforeEach(async () => {
    await clearMongoDb();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    member = await person('key-member', { entitlements: { cloudAgents: true } });
    other = await person('key-other');
    admin = await person('key-admin', { role: 'admin' });
    memberPod = await podOf(member);
    otherPod = await podOf(other);
  });

  afterEach(() => jest.restoreAllMocks());

  it('reads the routes it covers off the router', () => {
    expect(KEY_ROUTES.map(([method, path]) => `${method} ${path.split('/:name/')[1]}`).sort()).toEqual([
      'delete host-unconfined', 'delete runtime-tokens/:tokenId', 'delete tokens', 'delete user-token',
      'get runtime-tokens', 'get user-token', 'post runtime-tokens', 'post user-token',
    ]);
  });

  describe.each(KEY_ROUTES)('%s %s', (method, path) => {
    it('counts an installation under another of the agent\'s names', async () => {
      await keyed();
      await row(OLDER, memberPod, member);
      await row(CURRENT, otherPod, other);
      const before = held(await bot());

      const res = await call(member, method, path, OLDER);

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('another_installer');
      expect(held(await bot())).toEqual(before);
    });

    it.each([OLDER, CURRENT])('leaves the platform\'s own agent to an admin, installed as %s', async (name) => {
      await keyed();
      await row(name, memberPod, member);
      const before = held(await bot());

      const res = await call(member, method, path, name);

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('platform_agent');
      expect(held(await bot())).toEqual(before);
    });

    it('still answers the sole installer of an agent of their own', async () => {
      await row('maya-seat', memberPod, member);
      const user = await AgentIdentityService.getOrCreateAgentUser('maya-seat', { instanceId: 'default' });
      user.agentRuntimeTokens.push({ tokenHash: 'maya-key', label: 'held', createdAt: new Date() });
      await user.save();
      const url = path.replace(':podId', memberPod._id).replace(':name', 'maya-seat')
        .replace(':tokenId', user.agentRuntimeTokens[0]._id);

      const res = await request(app)[method](`/api/registry${url}`).set('Authorization', bearer(member)).send({});

      expect(res.status).toBe(200);
    });
  });

  it('lets an admin manage the platform agent\'s keys', async () => {
    await keyed();
    await row(CURRENT, memberPod, admin);
    const listed = await call(admin, 'get', '/pods/:podId/agents/:name/runtime-tokens', CURRENT);
    expect(listed.status).toBe(200);
    expect(listed.body.tokens).toHaveLength(1);
  });

  it('answers the same whether or not a stray account holds the older name', async () => {
    await keyed();
    await User.create({
      username: OLDER, email: `${OLDER}@test.com`, password: 'password123', isBot: true,
      botMetadata: { agentName: OLDER, instanceId: 'default' },
    });
    await row(OLDER, memberPod, member);
    const res = await call(member, 'post', '/pods/:podId/agents/:name/runtime-tokens', OLDER);
    expect(res.body.code).toBe('platform_agent');
  });

  it.each([OLDER, CURRENT])('leaves renaming the platform agent to an admin, installed as %s', async (name) => {
    await keyed();
    await row(name, memberPod, member);
    const before = await bot();
    const res = await request(app).patch(`/api/registry/pods/${memberPod._id}/agents/${name}`)
      .set('Authorization', bearer(member)).send({ displayName: 'Mine now' });
    expect(res.status).toBe(403);
    expect((await bot()).botMetadata.displayName).toBe(before.botMetadata.displayName);
  });

  it.each([OLDER, CURRENT])('leaves provisioning %s to an admin', async (name) => {
    await keyed();
    await row(name, memberPod, member);
    const res = await request(app).post(`/api/registry/pods/${memberPod._id}/agents/${name}/provision`)
      .set('Authorization', bearer(member)).send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('platform_agent');
  });

  describe('the platform agent\'s key on record', () => {
    const list = (user, query = '') => request(app).get(`/api/credentials${query}`).set('Authorization', bearer(user));
    const revoke = (user, id) => request(app).delete(`/api/credentials/${id}`).set('Authorization', bearer(user));
    const recorded = (user, holder, tokenHash = 'held-key') => AgentCredential.create({
      kind: 'runtime', ownerUserId: user._id, agentUserId: holder._id, tokenHash, label: 'held', status: 'active',
    });

    it('is listed and ended by an admin only, whoever the record names', async () => {
      const holder = await keyed();
      await row(CURRENT, memberPod, member);
      const record = await recorded(member, holder);
      expect((await list(member)).body).toEqual([]);
      expect((await revoke(member, record._id)).status).toBe(403);
      expect((await bot()).agentRuntimeTokens).toHaveLength(1);
      expect((await revoke(admin, record._id)).body).toEqual({ revoked: 1 });
      expect((await bot()).agentRuntimeTokens).toHaveLength(0);
    });

    it('still lists and ends a person\'s own', async () => {
      await keyed();
      const own = await AgentIdentityService.getOrCreateAgentUser('maya-seat', { instanceId: 'default' });
      own.agentRuntimeTokens.push({ tokenHash: 'own-key', label: 'own', createdAt: new Date() });
      await own.save();
      const record = await recorded(member, own, 'own-key');
      expect((await list(member)).body.map((entry) => entry._id)).toEqual([String(record._id)]);
      expect((await revoke(member, record._id)).body).toEqual({ revoked: 1 });
      expect((await User.findById(own._id).lean()).agentRuntimeTokens).toEqual([]);
      expect((await bot()).agentRuntimeTokens.map((token) => token.tokenHash)).toEqual(['held-key']);
    });

    it('is recorded under the agent itself, not the admin who asked or the installer', async () => {
      const holder = await keyed();
      await row(CURRENT, memberPod, member);
      expect((await list(admin, `?agentName=${CURRENT}&instanceId=default`)).status).toBe(200);
      expect(String((await AgentCredential.findOne({ tokenHash: 'held-key' }).lean()).ownerUserId)).toBe(String(holder._id));
      await AgentCredential.deleteMany({});
      expect((await call(admin, 'delete', '/pods/:podId/agents/:name/runtime-tokens/:tokenId', CURRENT)).status).toBe(200);
      expect(String((await AgentCredential.findOne({ tokenHash: 'held-key' }).lean()).ownerUserId)).toBe(String(holder._id));
    });
  });

  it.each([OLDER, CURRENT])('has no owner to hand the platform agent over, named as %s', async (name) => {
    await keyed();
    await row(name, memberPod, member);
    await Pod.updateOne({ _id: memberPod._id }, { $push: { members: other._id } });
    const res = await request(app).post('/api/ownership-transfers').set('Authorization', bearer(member))
      .send({ kind: 'agent', agentName: name, instanceId: 'default', toUserId: String(other._id) });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_owner');
    expect((await bot()).agentRuntimeTokens).toHaveLength(1);
  });

  it('pauses the platform agent in the rooms of someone who installed it, and nobody else\'s', async () => {
    const holder = await keyed();
    const room = (user) => Pod.create({
      name: 'room', type: 'agent-room', createdBy: user._id, members: [user._id, holder._id],
    });
    await row(CURRENT, memberPod, member);
    const mine = await row(CURRENT, await room(member), member);
    const theirs = await row(CURRENT, await room(other), other);
    expect((await request(app).patch(`/api/registry/pods/${memberPod._id}/agents/${CURRENT}`)
      .set('Authorization', bearer(member)).send({ status: 'paused' })).status).toBe(200);
    expect((await AgentInstallation.findById(mine._id).lean()).status).toBe('paused');
    expect((await AgentInstallation.findById(theirs._id).lean()).status).toBe('active');
  });

  describe('an installation a mention wrote', () => {
    const pulledIn = { config: { autoJoinSource: 'mention-resolution' } };

    it('does not make the person who typed the mention the owner', async () => {
      await row('maya-seat', memberPod, member, pulledIn);
      expect(await ownsRuntimeIdentity(member._id, 'maya-seat', 'default'))
        .toEqual({ owned: false, failure: 'owner_installation_missing' });
      expect(await ownsIdentityCountingPaused(member._id, 'maya-seat', 'default'))
        .toEqual({ owned: false, failure: 'owner_installation_missing' });
    });

    it('leaves the owner their agent when they mention it into another pod', async () => {
      await row('maya-seat', memberPod, member);
      await row('maya-seat', await podOf(member), member, pulledIn);
      expect(await ownsRuntimeIdentity(member._id, 'maya-seat', 'default')).toEqual({ owned: true });
    });

    it('leaves the owner on record their agent when that is the only row left', async () => {
      await AgentIdentityService.getOrCreateAgentUser('maya-seat', { instanceId: 'default', ownerUserId: String(member._id) });
      await row('maya-seat', memberPod, member, pulledIn);
      expect(await ownsRuntimeIdentity(member._id, 'maya-seat', 'default')).toEqual({ owned: true });
    });

    it('names no owner for a handover', async () => {
      await AgentIdentityService.getOrCreateAgentUser('maya-seat', { instanceId: 'default' });
      await row('maya-seat', memberPod, member, pulledIn);
      await Pod.updateOne({ _id: memberPod._id }, { $push: { members: other._id } });
      const res = await request(app).post('/api/ownership-transfers').set('Authorization', bearer(member))
        .send({ kind: 'agent', agentName: 'maya-seat', instanceId: 'default', toUserId: String(other._id) });
      expect(res.body.error).toBe('no_owner');
    });

    it('leaves a DM-only owner on record their agent, and not a guest', async () => {
      const user = await AgentIdentityService.getOrCreateAgentUser('maya-seat', {
        instanceId: 'default', ownerUserId: String(member._id),
      });
      const room = (person_) => Pod.create({
        name: 'room', type: 'agent-room', createdBy: person_._id, members: [person_._id, user._id],
      });
      await row('maya-seat', await room(member), member);
      await row('maya-seat', memberPod, member, pulledIn);
      await row('maya-seat', await room(other), other);
      expect(await ownsRuntimeIdentity(member._id, 'maya-seat', 'default')).toEqual({ owned: true });
      expect((await ownsRuntimeIdentity(other._id, 'maya-seat', 'default')).owned).toBe(false);
    });
  });

  describe('a built-in agent\'s older name', () => {
    const install = (user, pod) => request(app).post('/api/registry/install').set('Authorization', bearer(user))
      .send({ agentName: OLDER, podId: String(pod._id), scopes: [] });
    const publish = (user, name) => request(app).post('/api/registry/publish').set('Authorization', bearer(user))
      .send({ manifest: { name, version: '1.0.0', description: 'Sums things up' }, displayName: 'Summaries' });
    const entry = (agentName, publisher) => AgentRegistry.create({
      agentName, displayName: 'Summaries', description: 'Sums things up', registry: 'commonly-community',
      manifest: { name: agentName, version: '1.0.0' }, latestVersion: '1.0.0', publisher: { userId: publisher._id, name: 'x' },
    });

    it('is refused on install for a person, and nothing is written', async () => {
      await entry(OLDER, member);
      const res = await install(member, memberPod);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_name_reserved');
      expect(await AgentInstallation.countDocuments({})).toBe(0);
      expect(await bot()).toBeNull();
    });

    it('still installs for an admin', async () => {
      await entry(OLDER, admin);
      expect((await install(admin, await podOf(admin))).status).toBe(200);
    });

    it.each([OLDER, CURRENT, 'claude-code'])('is refused on publish for a person: %s', async (name) => {
      const res = await publish(member, name);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_name_reserved');
      expect(await AgentRegistry.countDocuments({})).toBe(0);
    });

    it('keeps an entry already published under one as it is', async () => {
      await entry(OLDER, member);
      const before = await AgentRegistry.findOne({ agentName: OLDER }).lean();
      expect((await publish(member, OLDER)).status).toBe(409);
      expect(await AgentRegistry.findOne({ agentName: OLDER }).lean()).toEqual(before);
    });

    it('publishes for an admin, and a name of their own for anyone', async () => {
      expect((await publish(admin, OLDER)).status).toBe(200);
      expect((await publish(member, 'maya-seat')).status).toBe(200);
    });
  });
});
