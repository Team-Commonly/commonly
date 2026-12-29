// Deleting an account ends every connection that person made and every provider
// key they saved, in pods that stay too. One case per connection type. Accounts
// are deleted through the real writers (the person's own request, the admin
// route), because the receipt they write is what the lines are posted from.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockLines = [];
let mockLineError = null;
// The lines table, as far as these lines go. The query itself runs on pg-mem in
// systemActionLineService.test.js.
const mockLineKeys = new Set();
jest.mock('../../config/db-pg', () => ({
  pool: {
    query: async (sql, params) => {
      if (!/INSERT INTO messages/.test(sql)) return { rows: [], rowCount: 0 };
      if (mockLineError) throw mockLineError;
      if (mockLineKeys.has(params[4])) throw Object.assign(new Error('already said'), { code: '23505' });
      mockLineKeys.add(params[4]);
      mockLines.push({ podId: params[0], userId: params[1], content: params[2] });
      return { rows: [{ id: mockLines.length, created_at: new Date() }] };
    },
  },
}));
jest.mock('../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: async () => 0 }));
jest.mock('../../services/objectStore', () => ({ getObjectStore: () => ({ deletePrefix: async () => 0 }) }));
const mockRemoveHosted = jest.fn();
jest.mock('../../services/connectionRemovalService', () => ({
  ...jest.requireActual('../../services/connectionRemovalService'),
  removeConnection: (...args) => mockRemoveHosted(...args),
}));
const mockCopyPod = jest.fn();
jest.mock('../../services/pgMirrorWrite', () => ({
  ...jest.requireActual('../../services/pgMirrorWrite'), mirrorPodCreated: (...args) => mockCopyPod(...args),
}));
const mockSendEmail = jest.fn();
jest.mock('../../services/emailService', () => ({ sendEmail: (...args) => mockSendEmail(...args) }));
jest.mock('../../services/adminUserMutationService', () => ({
  withAdminUserMutation: (_actor, operation) => operation(() => {}),
  AdminUserMutationError: class extends Error {},
}));

const axios = require('axios');
const express = require('express');
const rateLimit = require('express-rate-limit');
const request = require('supertest');
const mongoose = require('mongoose');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Integration = require('../../models/Integration');
const DiscordIntegration = require('../../models/DiscordIntegration');
const ConnectorSecret = require('../../models/ConnectorSecret');
const RoomGrant = require('../../models/RoomGrant');
const AgentEvent = require('../../models/AgentEvent');
const App = require('../../models/App');
const AppInstallation = require('../../models/AppInstallation');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentProviderKey = require('../../models/AgentProviderKey');
const InstallableInstallation = require('../../models/InstallableInstallation');
const AccountDeletion = require('../../models/AccountDeletion');
const { deleteOwnAccount, sweepAccountDeletions } = require('../../services/accountDeletionService');
const { CONNECTION_REMOVALS } = require('../../services/departedConnections');
const { syncExternalFeeds } = require('../../services/externalFeedService');
const { sweep: reconcileInstallables } = require('../../services/installable/installableReconciler');
const { get: readSecret } = require('../../services/connectorSecrets');
const integrationRoutes = require('../../routes/integrations');
const adminUserRoutes = require('../../routes/admin/users');
const auth = require('../../middleware/auth');
const AppService = require('../../services/appService');
const mockPost = jest.fn();
jest.mock('../../services/outboundUrlGuard', () => ({
  ...jest.requireActual('../../services/outboundUrlGuard'), postToPublicAddress: (...args) => mockPost(...args),
}));
const PodInvite = require('../../models/PodInvite').default;
const { redeemPodInvite } = require('../../services/podInviteRedemption');
const { upsertGithubGigBinding, findGithubGigBinding } = require('../../repositories/githubGigBindingRepository');

// The real route and its real token checks.
const http = express();
http.use(rateLimit({ windowMs: 60_000, limit: 10_000, standardHeaders: false, legacyHeaders: false }));
http.use(express.json());
http.use('/api/integrations', integrationRoutes);
http.get('/signed-in', auth, (req, res) => res.json({ id: req.userId }));

const TYPES = Integration.schema.path('type').enumValues;
const id = () => new mongoose.Types.ObjectId();
const PASSWORD = 'Gone-person-123!';
const DAY = 24 * 60 * 60 * 1000;

const call = async (router, method, path, req) => {
  const layer = router.stack.find((entry) => entry.route?.path === path && entry.route.methods[method]);
  const res = { statusCode: 200 };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  await layer.route.stack[layer.route.stack.length - 1].handle(req, res);
  return res;
};
const LEAVE = {
  'their own request': (userId) => deleteOwnAccount(String(userId), '', PASSWORD),
  'an admin': async (userId) => {
    const res = await call(adminUserRoutes, 'delete', '/:userId', { params: { userId: String(userId) }, user: { id: String(id()) } });
    if (res.statusCode !== 200) throw new Error(JSON.stringify(res.body));
  },
};
const leave = LEAVE['their own request'];
/** The receipt's writes, stopped once `when` says so, as if the worker died there. */
const stopOnce = (when) => {
  const write = AccountDeletion.updateOne.bind(AccountDeletion);
  const seen = { stopped: false };
  jest.spyOn(AccountDeletion, 'updateOne').mockImplementation((...args) => {
    if (!seen.stopped && when()) { seen.stopped = true; throw new Error('stopped'); }
    return write(...args);
  });
  return seen;
};

const secretFor = (integrationId, kind = 'slack-bot-token') => ConnectorSecret.create({
  integrationId, kind, provider: 'test', ciphertext: 'c', iv: 'i', tag: 't', keyId: 'k',
});
const grantOn = (connection, ownerId, podId, extra = {}) => RoomGrant.create({
  grantId: `grant_${id()}`,
  connectionId: String(connection._id),
  connectionRowId: String(connection._id),
  installationId: String(connection._id),
  target: { kind: 'pod', id: String(podId) },
  tools: ['test.read'],
  writeMode: 'read',
  audience: [String(id())],
  expiresAt: new Date(Date.now() + 3_600_000),
  brokerId: 'github-app',
  ownerId: String(ownerId),
  ...extra,
});
const INGEST_LINE = 'An incoming-message token on GroupMe stopped working, because the person who made it deleted their account.';
const TOKEN_LINE = {
  groupme: /^Agents here can no longer read the GroupMe group, because the person who saved its access token/,
  x: /^The X feed stopped, because the person who saved its access token/,
  instagram: /^The Instagram feed stopped, because the person who saved its access token/,
};
const BOT_LINE = /^The GroupMe connector here needs a new bot ID/;
const INVITE_LINE = /^Some invite links to this pod stopped working/;
const lineFor = (label) => `${label} is no longer connected to this pod, because the person who connected it deleted their account.`;

describe('an account deletion ends the person\'s connections and provider keys', () => {
  let gone;
  let other;
  let pod;

  const keyEnv = { keys: process.env.CONNECTOR_SECRET_KEYS, active: process.env.CONNECTOR_SECRET_ACTIVE_KEY };
  beforeAll(async () => {
    await setupMongoDb();
    process.env.CONNECTOR_SECRET_KEYS = `test:${Buffer.alloc(32, 7).toString('base64')}`;
    process.env.CONNECTOR_SECRET_ACTIVE_KEY = 'test';
  });
  afterAll(async () => {
    for (const [name, value] of [['CONNECTOR_SECRET_KEYS', keyEnv.keys], ['CONNECTOR_SECRET_ACTIVE_KEY', keyEnv.active]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await closeMongoDb();
  });
  afterEach(() => jest.restoreAllMocks());
  beforeEach(async () => {
    await clearMongoDb();
    mockLines.length = 0;
    mockLineKeys.clear();
    mockLineError = null;
    mockSendEmail.mockReset().mockResolvedValue({ data: {} });
    mockCopyPod.mockReset().mockResolvedValue(true);
    mockPost.mockReset().mockResolvedValue({ ok: true, status: 200 });
    mockRemoveHosted.mockReset().mockImplementation(async ({ connection }) => {
      await Integration.deleteOne({ _id: connection._id });
      return { removed: true };
    });
    gone = (await User.create({ username: 'gone-person', email: 'gone@example.com', password: PASSWORD }))._id;
    other = await User.create({ username: 'kept-person', email: 'kept@example.com', password: 'Kept-person-123!' });
    pod = await Pod.create({ name: 'Shared', type: 'chat', createdBy: other._id, members: [other._id, gone] });
  });

  // Hosted tools and GitHub belong to the person and carry no pod: a grant is
  // what takes them into one.
  const PERSONAL = {
    'hosted-mcp': () => ({ entryId: 'linear', intake: 'oauth', authGeneration: 1 }),
    'github-app': (createdBy) => ({
      app: 'connect', installationId: '4242', owner: 'acme', repo: `r-${createdBy}`, repoKey: `acme/r-${createdBy}`,
    }),
  };
  const connect = (type, createdBy, extra = {}) => Integration.create({
    type,
    ...(PERSONAL[type] ? { scope: 'user', config: PERSONAL[type](createdBy) } : { scope: 'pod', podId: pod._id }),
    status: 'connected',
    isActive: true,
    createdBy,
    ...extra,
  });

  // The receipt a deletion wrote before any of this ended with it.
  const deletedEarlier = async () => {
    await AccountDeletion.create({ _id: gone });
    await User.deleteOne({ _id: gone });
  };

  it('has a removal for every connection type the model allows', () => {
    expect(TYPES.length).toBeGreaterThan(0);
    expect(Object.keys(CONNECTION_REMOVALS).sort()).toEqual([...TYPES].sort());
  });

  it.each(TYPES)('ends a %s connection in a pod that stays, says so once, and leaves someone else\'s alone', async (type) => {
    const mine = await connect(type, gone);
    const theirs = await connect(type, other._id);
    if (type !== 'hosted-mcp') {
      await secretFor(mine._id);
      await secretFor(theirs._id);
    }
    const myGrant = await grantOn(mine, gone, pod._id);
    const theirGrant = await grantOn(theirs, other._id, pod._id);

    await leave(gone);
    await sweepAccountDeletions();
    await sweepAccountDeletions();

    expect(await Integration.exists({ _id: mine._id })).toBeNull();
    expect((await RoomGrant.findById(myGrant._id).lean()).revokedAt).toBeInstanceOf(Date);
    const kept = await Integration.findById(theirs._id).lean();
    expect(kept).toMatchObject({ isActive: true, status: 'connected' });
    expect((await RoomGrant.findById(theirGrant._id).lean()).revokedAt).toBeNull();
    if (type !== 'hosted-mcp' && type !== 'github-app') {
      expect(await ConnectorSecret.countDocuments({ integrationId: mine._id })).toBe(0);
      expect(await ConnectorSecret.countDocuments({ integrationId: theirs._id })).toBe(1);
    }
    expect(mockLines).toEqual([{
      podId: String(pod._id),
      userId: String(gone),
      content: lineFor(type === 'hosted-mcp' ? 'Linear' : CONNECTION_REMOVALS[type].label),
    }]);
    expect(mockSendEmail).not.toHaveBeenCalled();
    // What the lines were posted from goes once they are.
    expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('removes the Discord record and ends the install behind a marketplace connector', async () => {
    const install = await InstallableInstallation.collection.insertOne({
      installableId: 'telegram', installedBy: gone, targetType: 'user', targetId: gone, status: 'active', components: [],
    });
    await connect('telegram', gone, { installationId: String(install.insertedId) });
    const discord = await connect('discord', gone);
    await DiscordIntegration.collection.insertOne({ integrationId: discord._id });

    await leave(gone);
    await sweepAccountDeletions();

    expect((await InstallableInstallation.findById(install.insertedId).lean()).status).toBe('uninstalled');
    expect(await DiscordIntegration.countDocuments({ integrationId: discord._id })).toBe(0);
  });

  it('says it in each pod a personal connection was switched on for, and only those', async () => {
    const on = await Pod.create({ name: 'On', type: 'chat', createdBy: other._id, members: [other._id] });
    const off = await Pod.create({ name: 'Off', type: 'chat', createdBy: other._id, members: [other._id] });
    await connect('slack', gone, {
      scope: 'user',
      config: {
        gates: {
          [String(on._id)]: { enabled: true, since: new Date() },
          [String(off._id)]: { enabled: false, since: new Date() },
          [String(id())]: { enabled: true, since: new Date() },
        },
      },
    });

    await leave(gone);
    await sweepAccountDeletions();

    expect(mockLines.map((line) => line.podId).sort()).toEqual([String(pod._id), String(on._id)].sort());
  });

  it('says it in each pod a live grant took a connected tool into, and only those', async () => {
    const [second, ended, expired] = await Promise.all(['Second', 'Ended', 'Expired']
      .map((name) => Pod.create({ name, type: 'chat', createdBy: other._id, members: [other._id] })));
    const tool = await connect('hosted-mcp', gone);
    await grantOn(tool, gone, pod._id);
    await grantOn(tool, gone, second._id);
    await grantOn(tool, gone, second._id);
    await grantOn(tool, gone, ended._id, { revokedAt: new Date() });
    await grantOn(tool, gone, expired._id, { expiresAt: new Date(Date.now() - 1000) });

    await leave(gone);
    await sweepAccountDeletions();

    expect(mockLines.map((line) => line.podId).sort()).toEqual([String(pod._id), String(second._id)].sort());
  });

  it.each(Object.keys(LEAVE))('saves which connections were on and where in the receipt, as ids and types only (%s)', async (by) => {
    const github = await connect('github-app', gone);
    await grantOn(github, gone, pod._id);
    const feed = await connect('x', gone, { config: { globalAgentAccess: true, username: 'their-handle' } });
    await connect('telegram', gone, { status: 'pending' });

    await LEAVE[by](gone);

    const { connectionsToAnnounce } = await AccountDeletion.findById(gone).lean();
    expect(connectionsToAnnounce).toHaveLength(2);
    expect(connectionsToAnnounce).toEqual(expect.arrayContaining([
      { connectionId: String(github._id), type: 'github-app', podIds: [String(pod._id)] },
      { connectionId: String(feed._id), type: 'x', podIds: [String(pod._id)], siteWide: true },
    ]));

    await sweepAccountDeletions();
    expect(mockLines.map((line) => line.content).sort()).toEqual([lineFor('GitHub'), lineFor('X')]);
  });

  it.each(Object.keys(LEAVE))('deletes nothing when the connections can\'t be read, and a later try does (%s)', async (by) => {
    const github = await connect('github-app', gone);
    const grant = await grantOn(github, gone, pod._id);
    const find = jest.spyOn(RoomGrant, 'find').mockImplementationOnce(() => { throw new Error('db blip'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(LEAVE[by](gone)).rejects.toThrow();
    expect(await AccountDeletion.exists({ _id: gone })).toBeNull();
    expect(await User.exists({ _id: gone })).toBeTruthy();
    expect((await RoomGrant.findById(grant._id).lean()).revokedAt).toBeNull();
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toContain(String(gone));
    find.mockRestore();

    // The admin tries again; the person's own request is picked up by the sweep.
    if (by === 'an admin') await LEAVE[by](gone);
    else await User.updateOne({ _id: gone }, { $set: { accountDeletionRequestedAt: new Date(Date.now() - 600_000) } });
    await sweepAccountDeletions();
    expect(await Integration.exists({ _id: github._id })).toBeNull();
    expect(mockLines.map((line) => line.content)).toEqual([lineFor('GitHub')]);
  });

  it('still tells the pod and the admins when the feed sync runs before the connections end', async () => {
    await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    const feed = await connect('x', gone, { config: { globalAgentAccess: true } });
    await leave(gone);
    await syncExternalFeeds();
    expect((await Integration.findById(feed._id).lean()).status).toBe('error');

    await sweepAccountDeletions();

    expect(await Integration.exists({ _id: feed._id })).toBeNull();
    expect(mockLines.map((line) => line.content)).toEqual([lineFor('X')]);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('still tells the pod when the gate clean-up runs before the connections end', async () => {
    const mine = await connect('slack', gone, {
      scope: 'user', config: { gates: { [String(pod._id)]: { enabled: true, since: new Date() } } },
    });
    await leave(gone);
    await reconcileInstallables();
    expect((await Integration.findById(mine._id).lean()).podId).toBeUndefined();

    await sweepAccountDeletions();

    expect(mockLines.map((line) => line.content)).toEqual([lineFor('Slack')]);
  });

  it.each(['slack', 'hosted-mcp'])('ends a %s connection at once when the line can\'t be posted, and posts it on a later round', async (type) => {
    const mine = await connect(type, gone);
    if (type === 'slack') await secretFor(mine._id);
    await grantOn(mine, gone, pod._id);
    await leave(gone);
    mockLineError = new Error('postgres is down');

    await expect(sweepAccountDeletions()).rejects.toThrow();
    expect(await Integration.exists({ _id: mine._id })).toBeNull();
    expect(await ConnectorSecret.countDocuments({ integrationId: mine._id })).toBe(0);

    mockLineError = null;
    await sweepAccountDeletions();
    expect(mockLines).toHaveLength(1);
  });

  it('doesn\'t repeat the line when the round stops right after posting it', async () => {
    // Two of one kind in one pod still get a line each.
    await connect('slack', gone);
    await connect('slack', gone);
    await leave(gone);
    const seen = stopOnce(() => mockLines.length === 1);

    await expect(sweepAccountDeletions()).rejects.toThrow();
    await sweepAccountDeletions();
    await sweepAccountDeletions();

    expect(seen.stopped).toBe(true);
    expect(mockLines).toHaveLength(2);
  });

  it('leaves a feed someone else took over while it was ending with its secrets and grants, and says nothing', async () => {
    const feed = await connect('x', gone);
    await secretFor(feed._id, 'x-feed-access-token');
    await leave(gone);
    const grant = await grantOn(feed, other._id, pod._id);
    const write = Integration.updateOne.bind(Integration);
    jest.spyOn(Integration, 'updateOne').mockImplementationOnce(async (...args) => {
      await Integration.collection.updateOne({ _id: feed._id }, { $set: { createdBy: other._id } });
      return write(...args);
    });

    await sweepAccountDeletions();
    await sweepAccountDeletions();

    expect(await Integration.findById(feed._id).lean()).toMatchObject({ isActive: true, status: 'connected' });
    expect(await ConnectorSecret.countDocuments({ integrationId: feed._id })).toBe(1);
    expect((await RoomGrant.findById(grant._id).lean()).revokedAt).toBeNull();
    expect(mockLines).toEqual([]);
    expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  describe('a token they saved on a connector someone else made', () => {
    const TOKEN_REF = { groupme: 'accessTokenRef', x: 'feedAccessTokenRef', instagram: 'feedAccessTokenRef' };
    const FIELDS = { groupme: { botId: 'b', groupId: 'g' }, x: { username: 'team', userId: '1' }, instagram: { username: 'team', igUserId: '1' } };
    const save = (connection, userId, accessToken) => call(integrationRoutes, 'patch', '/:id', {
      params: { id: String(connection._id) }, user: { id: String(userId) }, body: { config: { accessToken, agentAccessEnabled: true } },
    });
    const theirs = async (type) => {
      // The pod's creator can edit every connector in it.
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: gone } });
      return connect(type, other._id, { config: { ...FIELDS[type], agentAccessEnabled: true } });
    };
    const read = (connection) => Integration.findById(connection._id).lean();

    it.each(Object.keys(TOKEN_REF))('goes from a %s connector, which stays its maker\'s with agent access off', async (type) => {
      const connection = await theirs(type);
      expect((await save(connection, gone, 'their-token')).statusCode).toBe(200);
      expect(await readSecret((await read(connection)).config[TOKEN_REF[type]])).toBe('their-token');
      // Something else the connector holds is not theirs.
      await secretFor(connection._id, 'discord-webhook-url');

      await leave(gone);
      await sweepAccountDeletions();
      await sweepAccountDeletions();

      const kept = await read(connection);
      expect((await ConnectorSecret.find({ integrationId: connection._id }).lean()).map((row) => row.kind)).toEqual(['discord-webhook-url']);
      expect(kept.config[TOKEN_REF[type]]).toBeUndefined();
      expect(kept.config.agentAccessEnabled).toBe(false);
      expect(String(kept.createdBy)).toBe(String(other._id));
      expect(kept.isActive).toBe(true);
      expect(mockLines).toEqual([{ podId: String(pod._id), userId: String(gone), content: expect.stringMatching(TOKEN_LINE[type]) }]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [mail] = mockSendEmail.mock.calls[0];
      expect(mail.to).toBe('kept@example.com');
      expect(mail.textBody).toContain(`The access token on your ${CONNECTION_REMOVALS[type].label} connector was removed`);
      ['gone-person', 'gone@example.com', String(gone), 'their-token'].forEach((secret) => expect(JSON.stringify(mail)).not.toContain(secret));
    });

    it('leaves the connector alone when its maker saves a token while theirs is being removed', async () => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await leave(gone);
      const find = ConnectorSecret.find.bind(ConnectorSecret);
      jest.spyOn(ConnectorSecret, 'find').mockImplementation((filter, ...rest) => {
        if (!filter?.suppliedBy) return find(filter, ...rest);
        return { select: () => ({ lean: async () => {
          const found = await find(filter).lean();
          if (found.length) await save(connection, other._id, 'makers-token');
          return found;
        } }) };
      });

      await sweepAccountDeletions();

      const { config } = await read(connection);
      expect(await readSecret(config.accessTokenRef)).toBe('makers-token');
      expect(config.agentAccessEnabled).toBe(true);
      expect(mockLines).toEqual([]);
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('says nothing until both of its tokens are gone', async () => {
      const connection = await theirs('x');
      await call(integrationRoutes, 'patch', '/:id', {
        params: { id: String(connection._id) }, user: { id: String(gone) }, body: { config: { accessToken: 'their-token', refreshToken: 'their-refresh' } },
      });
      await leave(gone);
      const remove = ConnectorSecret.deleteOne.bind(ConnectorSecret);
      jest.spyOn(ConnectorSecret, 'deleteOne').mockImplementationOnce(() => { throw new Error('db blip'); }).mockImplementation(remove);
      await expect(sweepAccountDeletions()).rejects.toThrow();
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(1);
      expect(mockLines).toEqual([]);

      await sweepAccountDeletions();
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(0);
      expect((await read(connection)).config).toMatchObject({ agentAccessEnabled: false });
      expect((await read(connection)).config.feedRefreshTokenRef).toBeUndefined();
      expect(mockLines.map((line) => line.content)).toEqual([expect.stringMatching(TOKEN_LINE.x)]);
    });

    it('finishes on a later round when one stops right after the token is deleted', async () => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await leave(gone);
      const write = Integration.updateOne.bind(Integration);
      jest.spyOn(Integration, 'updateOne').mockImplementation(() => { throw new Error('stopped'); });
      await expect(sweepAccountDeletions()).rejects.toThrow();
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(0);
      expect(mockLines).toEqual([]);

      Integration.updateOne.mockImplementation(write);
      await sweepAccountDeletions();
      const { config } = await read(connection);
      expect(config.accessTokenRef).toBeUndefined();
      expect(config.agentAccessEnabled).toBe(false);
      expect(mockLines).toHaveLength(1);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    describe('on an X feed, when only an access token is saved over a whole sign-in', () => {
      const X_ENV = { X_OAUTH_CLIENT_ID: process.env.X_OAUTH_CLIENT_ID, X_OAUTH_CLIENT_SECRET: process.env.X_OAUTH_CLIENT_SECRET };
      beforeEach(() => {
        process.env.X_OAUTH_CLIENT_ID = 'test-client';
        delete process.env.X_OAUTH_CLIENT_SECRET;
        // X gives a new pair for any refresh token, and an empty timeline.
        jest.spyOn(axios, 'post').mockResolvedValue({ data: { access_token: 'refreshed-token', refresh_token: 'refreshed-refresh', expires_in: 7200 } });
        jest.spyOn(axios, 'get').mockResolvedValue({ data: { data: [] } });
      });
      afterEach(() => {
        for (const [name, value] of Object.entries(X_ENV)) {
          if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
      });
      const saveBoth = (connection, userId, whose) => call(integrationRoutes, 'patch', '/:id', {
        params: { id: String(connection._id) },
        user: { id: String(userId) },
        body: { config: { accessToken: `${whose}-token`, refreshToken: `${whose}-refresh`, agentAccessEnabled: true } },
      });
      const expired = (connection) => Integration.updateOne({ _id: connection._id },
        { $set: { 'config.tokenExpiresAt': new Date(Date.now() - 1000) } });
      const kinds = async (connection) => (await ConnectorSecret.find({ integrationId: connection._id }).lean()).map((row) => row.kind);

      it.each([
        ['them, the feed runs on their token until they leave', true],
        ['its maker, the feed stays on the maker\'s token after they leave', false],
      ])('by %s', async (_, byThem) => {
        const connection = await theirs('x');
        await saveBoth(connection, byThem ? other._id : gone, 'first');
        await expired(connection);
        await save(connection, byThem ? gone : other._id, 'second-token');
        const { config: saved } = await read(connection);
        expect(saved.feedRefreshTokenRef).toBeUndefined();
        expect(saved.tokenExpiresAt).toBeNull();
        expect(await kinds(connection)).toEqual(['x-feed-access-token']);

        await syncExternalFeeds();
        expect(axios.get.mock.calls.map(([, options]) => options.headers.Authorization)).toEqual(['Bearer second-token']);
        expect(axios.post).not.toHaveBeenCalled();
        expect(await readSecret((await read(connection)).config.feedAccessTokenRef)).toBe('second-token');

        await leave(gone);
        await sweepAccountDeletions();
        const { config } = await read(connection);
        if (byThem) {
          expect(config.feedAccessTokenRef).toBeUndefined();
          expect(mockLines).toHaveLength(1);
        } else {
          expect(await readSecret(config.feedAccessTokenRef)).toBe('second-token');
          expect(mockLines).toEqual([]);
        }
      });

      it('keeps nothing from a refresh that comes back after their tokens ended', async () => {
        const connection = await theirs('x');
        await saveBoth(connection, gone, 'first');
        await expired(connection);
        axios.post.mockImplementationOnce(async () => {
          await leave(gone);
          await sweepAccountDeletions();
          return { data: { access_token: 'late-token', refresh_token: 'late-refresh', expires_in: 7200 } };
        });
        await syncExternalFeeds();
        expect(axios.post).toHaveBeenCalledTimes(1);
        expect(await kinds(connection)).toEqual([]);
        const { config } = await read(connection);
        expect(config.feedAccessTokenRef).toBeUndefined();
        expect(config.feedRefreshTokenRef).toBeUndefined();
      });

      it('keeps the saved token when an earlier sign-in\'s refresh comes back after it', async () => {
        const connection = await theirs('x');
        await saveBoth(connection, other._id, 'first');
        await expired(connection);
        axios.post.mockImplementationOnce(async () => {
          await save(connection, gone, 'second-token');
          return { data: { access_token: 'late-token', refresh_token: 'late-refresh', expires_in: 7200 } };
        });
        await syncExternalFeeds();
        expect(axios.post).toHaveBeenCalledTimes(1);
        const { config } = await read(connection);
        expect(await readSecret(config.feedAccessTokenRef)).toBe('second-token');
        expect(config.feedRefreshTokenRef).toBeUndefined();
        expect(config.tokenExpiresAt).toBeNull();
        expect(await kinds(connection)).toEqual(['x-feed-access-token']);
      });

      it('still ends a refreshed token as theirs', async () => {
        const connection = await theirs('x');
        await saveBoth(connection, gone, 'first');
        await expired(connection);
        await syncExternalFeeds();
        expect(await readSecret((await read(connection)).config.feedAccessTokenRef)).toBe('refreshed-token');
        await leave(gone);
        await sweepAccountDeletions();
        expect(await kinds(connection)).toEqual([]);
      });

      it('keeps the refresh token when the save leaves the access token blank', async () => {
        const connection = await theirs('x');
        await saveBoth(connection, other._id, 'first');
        await save(connection, gone, '  ');
        expect((await read(connection)).config.feedRefreshTokenRef).toBeTruthy();
        expect(await kinds(connection)).toHaveLength(2);
      });
    });

    it('leaves a feed running, with no notice, once its maker saved an access token over theirs', async () => {
      const connection = await theirs('x');
      await call(integrationRoutes, 'patch', '/:id', {
        params: { id: String(connection._id) }, user: { id: String(gone) }, body: { config: { accessToken: 'their-token', refreshToken: 'their-refresh' } },
      });
      await save(connection, other._id, 'makers-token');
      // Their refresh token went with the save.
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id, suppliedBy: gone })).toBe(0);
      expect((await read(connection)).config.feedRefreshTokenRef).toBeUndefined();
      await leave(gone);
      await sweepAccountDeletions();
      const { config } = await read(connection);
      expect(await readSecret(config.feedAccessTokenRef)).toBe('makers-token');
      expect(config.agentAccessEnabled).toBe(true);
      expect(mockLines).toEqual([]);
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['the connector is off', { isActive: false }],
      ['agents couldn\'t read through it', { 'config.agentAccessEnabled': false }],
    ])('tells only the owner when %s', async (_, state) => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await Integration.updateOne({ _id: connection._id }, { $set: state });
      await leave(gone);
      await sweepAccountDeletions();
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(0);
      expect(mockLines).toEqual([]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('tells the admins about a site-wide feed too, and an owner who is one only once', async () => {
      await User.updateOne({ _id: other._id }, { $set: { role: 'admin' } });
      await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
      const connection = await theirs('x');
      await Integration.updateOne({ _id: connection._id }, { $set: { 'config.globalAgentAccess': true } });
      await save(connection, gone, 'their-token');
      await leave(gone);
      await sweepAccountDeletions();
      const mails = mockSendEmail.mock.calls.map(([mail]) => mail);
      expect(mails.map((mail) => mail.to).sort()).toEqual(['admin@example.com', 'kept@example.com']);
      expect(mails.find((mail) => mail.to === 'admin@example.com').textBody).toContain('the account that saved its access token was deleted');
    });

    it.each(Object.keys(TOKEN_REF))('stays on a %s connector once its maker replaced it', async (type) => {
      const connection = await theirs(type);
      await save(connection, gone, 'their-token');
      await save(connection, other._id, 'makers-token');

      await leave(gone);
      await sweepAccountDeletions();

      const kept = await read(connection);
      expect(await readSecret(kept.config[TOKEN_REF[type]])).toBe('makers-token');
      expect(kept.config.agentAccessEnabled).toBe(true);
      expect(mockLines).toEqual([]);
    });

    it('still counts as theirs after a save that leaves the token blank', async () => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await save(connection, other._id, '   ');
      await leave(gone);
      await sweepAccountDeletions();
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(0);
    });

    it('is left, with no line, when its maker replaces it after they left', async () => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await leave(gone);
      await save(connection, other._id, 'makers-token');
      await sweepAccountDeletions();
      expect(await readSecret((await read(connection)).config.accessTokenRef)).toBe('makers-token');
      expect(mockLines).toEqual([]);
    });

    it('stays when the account was deleted before tokens went with it', async () => {
      const connection = await theirs('groupme');
      await save(connection, gone, 'their-token');
      await deletedEarlier();
      await sweepAccountDeletions();
      expect(await readSecret((await read(connection)).config.accessTokenRef)).toBe('their-token');
      expect(mockLines).toEqual([]);
    });
  });

  describe('an ingest token they made on a connector someone else owns', () => {
    const push = (token) => request(http).post('/api/integrations/ingest')
      .set('Authorization', `Bearer ${token}`).send({ messages: [{ content: 'hello', authorName: 'app' }] });
    const mint = async (connection, userId) => (await call(integrationRoutes, 'post', '/:id/ingest-tokens', {
      params: { id: String(connection._id) }, user: { id: String(userId) }, body: { label: 'their-app' },
    })).body.token;
    const setUp = async (extra) => {
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: gone } });
      const connection = await connect('groupme', other._id, { config: { botId: 'b', groupId: 'g', agentAccessEnabled: true }, ...extra });
      return { connection, theirs: await mint(connection, gone), makers: await mint(connection, other._id) };
    };

    it.each(Object.keys(LEAVE))('is refused, everything else on the connector stays, and the pod and the owner are told once (%s)', async (by) => {
      const { connection, theirs, makers } = await setUp();
      const second = await mint(connection, gone);
      expect((await push(theirs)).status).toBe(200);
      expect((await push(makers)).status).toBe(200);
      const before = await Integration.findById(connection._id).lean();

      await LEAVE[by](gone);
      await sweepAccountDeletions();
      const after = await Integration.findById(connection._id).lean();
      await sweepAccountDeletions();

      expect((await push(theirs)).status).toBe(401);
      expect((await push(second)).status).toBe(401);
      expect((await push(makers)).status).toBe(200);
      const keptToken = before.ingestTokens.filter((token) => String(token.createdBy) === String(other._id));
      expect(after).toEqual({ ...before, ingestTokens: keptToken });
      expect(mockLines).toEqual([{ podId: String(pod._id), userId: String(gone), content: INGEST_LINE }]);

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [mail] = mockSendEmail.mock.calls[0];
      expect(mail.to).toBe('kept@example.com');
      expect(mail.textBody).toContain('no longer work');
      expect(mail.textBody).toContain('A new ingest token has to be made');
      expect(mail.textBody).not.toContain('you can');
      const said = JSON.stringify(mail);
      ['gone-person', 'gone@example.com', String(gone), 'their-app', 'cm_int_',
        ...before.ingestTokens.map((token) => token.tokenHash)].forEach((secret) => expect(said).not.toContain(secret));
      expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
    });

    it('is refused on a connector that is off and in no pod, whose owner is still told', async () => {
      const { connection, theirs } = await setUp();
      await Integration.updateOne({ _id: connection._id }, { $set: { isActive: false }, $unset: { podId: 1 } });
      expect((await push(theirs)).status).toBe(200);
      await leave(gone);
      await sweepAccountDeletions();
      expect((await push(theirs)).status).toBe(401);
      expect(mockLines).toEqual([]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('tells the owner on a later round when the mail fails, and the pod only once', async () => {
      const { theirs } = await setUp();
      await leave(gone);
      mockSendEmail.mockRejectedValueOnce(new Error('mail is down'));
      await expect(sweepAccountDeletions()).rejects.toThrow();
      expect((await push(theirs)).status).toBe(401);
      await sweepAccountDeletions();
      await sweepAccountDeletions();
      expect(mockSendEmail).toHaveBeenCalledTimes(2);
      expect(mockLines).toHaveLength(1);
    });

    it('doesn\'t mail the owner again when the round stops right after the mail', async () => {
      await setUp();
      await leave(gone);
      const seen = stopOnce(() => mockSendEmail.mock.calls.length > 0);
      await expect(sweepAccountDeletions()).rejects.toThrow();
      await sweepAccountDeletions();
      expect(seen.stopped).toBe(true);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
    });

    it('gives up on a mail that has kept failing for days', async () => {
      await setUp();
      await leave(gone);
      await AccountDeletion.collection.updateOne({ _id: gone }, { $set: { createdAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000) } });
      mockSendEmail.mockRejectedValue(new Error('address refused'));
      await sweepAccountDeletions();
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
    });

    it('finishes without a mail when no mail server is set up', async () => {
      await setUp();
      await leave(gone);
      mockSendEmail.mockRejectedValue(Object.assign(new Error('not set up'), { code: 'EMAIL_NOT_CONFIGURED' }));
      await sweepAccountDeletions();
      expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
    });

    it.each([
      ['gone', () => User.deleteOne({ _id: other._id })],
      ['leaving too', () => User.updateOne({ _id: other._id }, { $set: { accountDeletionRequestedAt: new Date() } })],
    ])('is refused with no notice when the owner is %s', async (_, go) => {
      const { theirs } = await setUp();
      await go();
      await leave(gone);
      await sweepAccountDeletions();
      expect((await push(theirs)).status).toBe(401);
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('goes with their platform token on the same connector, with a line for each and one email', async () => {
      const { connection, theirs } = await setUp();
      await call(integrationRoutes, 'patch', '/:id', {
        params: { id: String(connection._id) }, user: { id: String(gone) }, body: { config: { accessToken: 'their-token' } },
      });
      await leave(gone);
      await sweepAccountDeletions();
      expect((await push(theirs)).status).toBe(401);
      expect(await ConnectorSecret.countDocuments({ integrationId: connection._id })).toBe(0);
      expect(mockLines.map((line) => line.content)).toEqual([expect.stringMatching(TOKEN_LINE.groupme), INGEST_LINE]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [{ textBody }] = mockSendEmail.mock.calls[0];
      expect(textBody).toContain('The access token on your GroupMe connector was removed');
      expect(textBody).toContain('ingest tokens on your GroupMe connector no longer work');
    });

    it('still works when the account was deleted before ingest tokens went with it', async () => {
      const { theirs } = await setUp();
      await deletedEarlier();
      await sweepAccountDeletions();
      expect((await push(theirs)).status).toBe(200);
    });
  });

  it('refuses the user token they made for an agent, and keeps one someone else made', async () => {
    const elsewhere = await Pod.create({ name: 'Elsewhere', type: 'chat', createdBy: other._id, members: [other._id] });
    const install = (agentName, installedBy, podId) => AgentInstallation.create({
      agentName, instanceId: 'default', podId, version: '1', installedBy, status: 'active',
    });
    const agent = async (name, issuedBy, ownerUserId) => {
      const bot = await User.create({
        username: name, email: `${name}@agents.example.com`, password: PASSWORD, isBot: true, botMetadata: { agentName: name, ownerUserId: String(ownerUserId) },
      });
      const minted = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: [], apiTokenIssuedBy: issuedBy });
      return minted.token;
    };
    const signIn = async (token) => (await request(http).get('/signed-in').set('Authorization', `Bearer ${token}`)).status;
    const made = await agent('made-by-them', gone, other._id);
    const unrecorded = await agent('theirs-from-before', undefined, gone);
    await install('theirs-from-before', gone, pod._id);
    // Someone else installed this one too, so whoever made its token isn't known.
    const shared = await agent('shared-from-before', undefined, gone);
    await install('shared-from-before', gone, pod._id);
    await install('shared-from-before', other._id, elsewhere._id);
    const kept = await agent('made-by-other', other._id, gone);
    await install('made-by-other', gone, pod._id);
    // Nobody else ever installed these: one is only in a DM, and one's pods are gone.
    const inDm = await agent('only-in-a-dm', undefined, gone);
    const dm = await Pod.create({ name: 'DM', type: 'agent-room', createdBy: gone, members: [gone] });
    await install('only-in-a-dm', gone, dm._id);
    const podless = await agent('pods-gone', undefined, gone);
    // Only the other person installed this one.
    const othersInstall = await agent('installed-by-other', undefined, gone);
    await install('installed-by-other', other._id, elsewhere._id);
    const all = [made, unrecorded, shared, kept, inDm, podless, othersInstall];
    expect(await Promise.all(all.map(signIn))).toEqual([200, 200, 200, 200, 200, 200, 200]);

    await leave(gone);
    await sweepAccountDeletions();

    expect(await Promise.all(all.map(signIn))).toEqual([401, 401, 200, 200, 401, 401, 200]);
  });

  it('refuses the token of an app they installed, and keeps one someone else installed', async () => {
    const app = await App.collection.insertOne({ name: 'app', type: 'webhook', status: 'active', ownerId: other._id });
    const install = async (createdBy, token) => {
      await AppInstallation.create({
        appId: app.insertedId, targetType: 'pod', targetId: pod._id, tokenHash: require('../../utils/secret').hash(token), createdBy,
      });
    };
    await install(gone, 'their-app-token');
    await install(other._id, 'kept-app-token');
    expect(await AppService.validateToken('their-app-token')).toBeTruthy();

    await leave(gone);
    await sweepAccountDeletions();

    expect(await AppService.validateToken('their-app-token')).toBeNull();
    expect(await AppService.validateToken('kept-app-token')).toBeTruthy();
  });

  it('says once in each pod that an app they installed there can no longer use it', async () => {
    const second = await Pod.create({ name: 'Second', type: 'chat', createdBy: other._id, members: [other._id] });
    const app = async (name) => (await App.collection.insertOne({ name, clientId: name, type: 'webhook', status: 'active', ownerId: other._id })).insertedId;
    const install = (appId, podId, extra = {}) => AppInstallation.create({
      appId, targetType: 'pod', targetId: podId, tokenHash: String(id()), createdBy: gone, ...extra,
    });
    const [standup, notes] = [await app('Standup'), await app('Notes')];
    await install(standup, pod._id);
    await install(standup, second._id);
    await install(notes, pod._id);
    // Neither of these could use the pod any more.
    await install(await app('Ended'), pod._id, { status: 'revoked' });
    await install(await app('Expired'), pod._id, { tokenExpiresAt: new Date(Date.now() - 1000) });
    await install(await app('Personal'), other._id, { targetType: 'user' });
    await leave(gone);
    mockLineError = new Error('postgres is down');
    await expect(sweepAccountDeletions()).rejects.toThrow();
    expect(await AppInstallation.countDocuments({ status: 'active' })).toBe(0);
    mockLineError = null;
    await sweepAccountDeletions();
    await sweepAccountDeletions();

    const line = (name) => `${name} can no longer use this pod, because the person who installed it deleted their account. Install it again if you still need it.`;
    const said = (podId) => mockLines.filter((each) => each.podId === String(podId)).map((each) => each.content).sort();
    expect(said(pod._id)).toEqual([line('Notes'), line('Standup')]);
    expect(said(second._id)).toEqual([line('Standup')]);
    expect(mockLines).toHaveLength(3);
  });

  it.each(Object.keys(LEAVE))('stops sending to the webhook of an app they own, which others can still install and remove (%s)', async (by) => {
    const app = (ownerId, clientId) => App.create({
      name: clientId, webhookUrl: `https://${clientId}.example.com/hook`, webhookSecretHash: 's', clientId, clientSecretHash: 'c', ownerId, allowedEvents: ['app.installed', 'app.uninstalled'],
    });
    const mine = await app(gone, 'mine');
    const kept = await app(other._id, 'kept');
    await LEAVE[by](gone);
    await sweepAccountDeletions();

    for (const { _id } of [mine, kept]) {
      const { installationId } = await AppService.installApp(_id, pod._id, other._id);
      expect((await AppInstallation.findById(installationId).lean()).status).toBe('active');
      await AppService.uninstallApp(installationId, other._id);
    }
    expect([...new Set(mockPost.mock.calls.map(([url]) => url))]).toEqual(['https://kept.example.com/hook']);
    expect(await App.findById(mine._id).lean()).toMatchObject({ webhookUrl: '', status: 'active' });
  });

  it('still needs a webhook address to register an app', async () => {
    await expect(App.create({
      name: 'a', webhookUrl: '', webhookSecretHash: 's', clientId: 'a', clientSecretHash: 'c', ownerId: other._id,
    })).rejects.toThrow(/webhookUrl/);
  });

  describe('GitHub activity posted into a pod', () => {
    const key = (repo) => ({ installationId: '4242', owner: 'acme', repo });
    const bind = (repo, createdBy) => upsertGithubGigBinding(key(repo), pod._id, new mongoose.Types.ObjectId(String(createdBy)));

    it('ends with the connection it ran on, whoever bound it, and the pod is told once', async () => {
      const mine = await connect('github-app', gone);
      // On another installation, so it carries nothing of theirs.
      await connect('github-app', other._id, { config: { ...PERSONAL['github-app'](other._id), installationId: '5151' } });
      await bind(mine.config.repo, other._id);
      await leave(gone);
      await sweepAccountDeletions();
      await sweepAccountDeletions();
      expect(await findGithubGigBinding(key(mine.config.repo))).toBeNull();
      expect(mockLines.map((line) => line.content)).toEqual([lineFor('GitHub')]);
    });

    it('stays when somebody else bound it and another person\'s connection is on the same installation', async () => {
      await connect('github-app', gone);
      await connect('github-app', other._id);
      // Bound by a third person, for a repository neither connection names.
      await bind('third-repo', id());
      await leave(gone);
      await sweepAccountDeletions();
      expect(await findGithubGigBinding(key('third-repo'))).toBeTruthy();
      expect(mockLines).toEqual([]);
    });

    it('ends when they bound it and nobody\'s live connection carries it', async () => {
      await bind('orphan', gone);
      await leave(gone);
      await sweepAccountDeletions();
      expect(await findGithubGigBinding(key('orphan'))).toBeNull();
    });

    it('stays when they bound it on someone else\'s live connection', async () => {
      const theirs = await connect('github-app', other._id);
      await bind(theirs.config.repo, gone);
      await leave(gone);
      await sweepAccountDeletions();
      expect(await findGithubGigBinding(key(theirs.config.repo))).toBeTruthy();
      expect(mockLines).toEqual([]);
    });

    it('stays when the account was deleted before activity went with it', async () => {
      await bind('orphan', gone);
      await deletedEarlier();
      await sweepAccountDeletions();
      expect(await findGithubGigBinding(key('orphan'))).toBeTruthy();
    });
  });

  describe('a GroupMe bot id they entered on a connector someone else made', () => {
    const save = (connection, userId, config) => call(integrationRoutes, 'patch', '/:id', {
      params: { id: String(connection._id) }, user: { id: String(userId) }, body: { config },
    });
    const setUp = async () => {
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: gone } });
      return connect('groupme', other._id, { config: { botId: 'makers-bot', groupId: 'g' } });
    };
    const read = (connection) => Integration.findById(connection._id).lean();

    it('goes, and the connector waits for a new one, still its maker\'s', async () => {
      const connection = await setUp();
      const saved = await save(connection, gone, { botId: 'their-bot' });
      expect(saved.statusCode).toBe(200);
      expect(JSON.stringify(saved.body)).not.toContain('botIdSuppliedBy');
      await leave(gone);
      await sweepAccountDeletions();
      await sweepAccountDeletions();
      const kept = await read(connection);
      expect(kept.config.botId).toBeUndefined();
      expect(kept.config.groupId).toBe('g');
      expect(kept.status).toBe('pending');
      expect(String(kept.createdBy)).toBe(String(other._id));
      expect(mockLines.map((line) => line.content)).toEqual([expect.stringMatching(BOT_LINE)]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      const [mail] = mockSendEmail.mock.calls[0];
      expect(mail.to).toBe('kept@example.com');
      expect(mail.textBody).toContain('The bot ID on your GroupMe connector was removed');
      expect(JSON.stringify(mail)).not.toContain('their-bot');
    });

    it('goes from a connector that is off and in no pod, whose owner is still told', async () => {
      const connection = await setUp();
      await save(connection, gone, { botId: 'their-bot' });
      await Integration.updateOne({ _id: connection._id }, { $set: { isActive: false }, $unset: { podId: 1 } });
      await leave(gone);
      await sweepAccountDeletions();
      expect((await read(connection)).config.botId).toBeUndefined();
      expect(mockLines).toEqual([]);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['its maker replaced it', (connection) => save(connection, other._id, { botId: 'new-bot' }), 'new-bot'],
      ['its maker saved it unchanged', (connection) => save(connection, other._id, { botId: 'their-bot' }), undefined],
    ])('is judged by who last changed it: %s', async (_, then, left) => {
      const connection = await setUp();
      await save(connection, gone, { botId: 'their-bot' });
      // Only the pod's creator points a connector at another bot.
      await Pod.updateOne({ _id: pod._id }, { $set: { createdBy: other._id } });
      expect((await then(connection)).statusCode).toBe(200);
      await leave(gone);
      await sweepAccountDeletions();
      expect((await read(connection)).config.botId).toBe(left);
    });

    it('stays when they only saved another field', async () => {
      const connection = await setUp();
      await save(connection, gone, { groupId: 'g2', botId: 'makers-bot' });
      await leave(gone);
      await sweepAccountDeletions();
      expect(await read(connection)).toMatchObject({ status: 'connected', config: { botId: 'makers-bot' } });
      expect(mockLines).toEqual([]);
    });
  });

  describe('an invite link they made', () => {
    let seq = 0;
    const invite = (createdBy, extra = {}) => {
      seq += 1;
      return PodInvite.create({ token: String(seq).padStart(32, '0'), podId: pod._id, createdBy, ...extra });
    };
    const guest = () => User.create({ username: `guest-${seq}`, email: `guest-${seq}@example.com`, password: 'Guest-person-123!' });

    it.each(Object.keys(LEAVE))('stops working, and its pod is told once (%s)', async (by) => {
      const first = await invite(gone);
      const second = await invite(gone);
      const kept = await invite(other._id);
      await LEAVE[by](gone);
      await sweepAccountDeletions();
      await sweepAccountDeletions();
      const joiner = await guest();
      expect((await redeemPodInvite(first.token, joiner._id)).ok).toBe(false);
      expect((await redeemPodInvite(second.token, joiner._id)).ok).toBe(false);
      expect((await redeemPodInvite(kept.token, joiner._id)).ok).toBe(true);
      expect(mockLines).toEqual([{ podId: String(pod._id), userId: String(gone), content: expect.stringMatching(INVITE_LINE) }]);
    });

    it('gets no line when it had already stopped working', async () => {
      await invite(gone, { revokedAt: new Date() });
      await invite(gone, { expiresAt: new Date(Date.now() - 1000) });
      await invite(gone, { maxUses: 1, useCount: 1 });
      await leave(gone);
      await sweepAccountDeletions();
      expect(mockLines).toEqual([]);
    });

    it('is told on a later round when the line can\'t be posted', async () => {
      const mine = await invite(gone);
      await leave(gone);
      mockLineError = new Error('postgres is down');
      await expect(sweepAccountDeletions()).rejects.toThrow();
      expect((await PodInvite.findById(mine._id).lean()).revokedAt).toBeInstanceOf(Date);
      mockLineError = null;
      await sweepAccountDeletions();
      expect(mockLines).toHaveLength(1);
    });

    it('stays when the account was deleted before links went with it', async () => {
      const mine = await invite(gone);
      await deletedEarlier();
      await sweepAccountDeletions();
      expect((await PodInvite.findById(mine._id).lean()).revokedAt).toBeNull();
    });
  });

  it.each([
    ['switched off', { isActive: false, status: 'connected' }],
    ['never finished', { status: 'pending' }],
  ])('ends a connection that was %s with no line', async (_, state) => {
    const mine = await connect('slack', gone, state);
    await leave(gone);
    await sweepAccountDeletions();
    expect(await Integration.exists({ _id: mine._id })).toBeNull();
    expect(mockLines).toEqual([]);
  });

  it('ends in a pod Postgres doesn\'t have yet, and says so once the pod is copied there', async () => {
    const mine = await connect('slack', gone);
    await leave(gone);
    mockLineError = Object.assign(new Error('no such pod'), { code: '23503' });
    mockCopyPod.mockResolvedValueOnce(false);
    await expect(sweepAccountDeletions()).rejects.toThrow();
    expect(await Integration.exists({ _id: mine._id })).toBeNull();
    expect(mockLines).toEqual([]);

    mockCopyPod.mockImplementationOnce(async () => { mockLineError = null; return true; });
    await sweepAccountDeletions();
    expect(mockCopyPod).toHaveBeenLastCalledWith(String(pod._id));
    expect(mockLines).toHaveLength(1);
    expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it.each(['x', 'instagram'])('ends a site-wide %s feed and tells the current admins once', async (type) => {
    const admin = await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    const feed = await connect(type, gone, { config: { globalAgentAccess: true, username: 'their-handle' } });
    // A mail server that is down doesn't keep the row.
    mockSendEmail.mockRejectedValueOnce(new Error('mail is down'));

    await leave(gone);
    await sweepAccountDeletions();
    await sweepAccountDeletions();

    expect(await Integration.exists({ _id: feed._id })).toBeNull();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const [mail] = mockSendEmail.mock.calls[0];
    expect(mail.to).toBe(admin.email);
    expect(mail.textBody).toContain(`site-wide ${CONNECTION_REMOVALS[type].label} feed has stopped`);
    expect(mail.textBody).not.toContain('their-handle');
  });

  it('mails the admins once about a site-wide feed while its line can\'t be posted', async () => {
    await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    await connect('x', gone, { config: { globalAgentAccess: true } });
    await leave(gone);
    mockLineError = new Error('postgres is down');
    await expect(sweepAccountDeletions()).rejects.toThrow();
    await expect(sweepAccountDeletions()).rejects.toThrow();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    mockLineError = null;
    await sweepAccountDeletions();
    expect(mockLines).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('mails the admins in a later round when they couldn\'t be looked up', async () => {
    await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    await connect('x', gone, { config: { globalAgentAccess: true } });
    await leave(gone);
    const find = User.find.bind(User);
    let failed = 0;
    const lookup = jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.role === 'admin' && !failed) {
        failed += 1;
        throw new Error('db blip');
      }
      return find(filter, ...rest);
    });
    await expect(sweepAccountDeletions()).rejects.toThrow();
    expect(failed).toBe(1);
    expect(mockSendEmail).not.toHaveBeenCalled();
    await sweepAccountDeletions();
    lookup.mockRestore();
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockLines).toHaveLength(1);
    expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('ends a feed whose own token names them as one thing', async () => {
    await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    const feed = await connect('x', gone, { config: { globalAgentAccess: true } });
    const secret = await secretFor(feed._id, 'x-feed-access-token');
    await ConnectorSecret.updateOne({ _id: secret._id }, { $set: { suppliedBy: gone } });
    await Integration.updateOne({ _id: feed._id }, { $set: { 'config.feedAccessTokenRef': String(secret._id) } });
    await leave(gone);
    await sweepAccountDeletions();
    await sweepAccountDeletions();
    expect(await Integration.exists({ _id: feed._id })).toBeNull();
    expect(await ConnectorSecret.countDocuments({ integrationId: feed._id })).toBe(0);
    expect(mockLines).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('doesn\'t mail the admins again when the round stops right after the mail', async () => {
    await User.create({ username: 'admin-now', email: 'admin@example.com', password: 'Admin-person-123!', role: 'admin' });
    await connect('x', gone, { config: { globalAgentAccess: true } });
    await leave(gone);
    const seen = stopOnce(() => mockSendEmail.mock.calls.length > 0);
    await expect(sweepAccountDeletions()).rejects.toThrow();
    await sweepAccountDeletions();
    expect(seen.stopped).toBe(true);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(await AccountDeletion.findById(gone).lean()).not.toHaveProperty('connectionsToAnnounce');
  });

  it('deletes the provider keys they saved, and no one else\'s', async () => {
    const mySecret = await secretFor(id(), 'agent-provider-key');
    const theirSecret = await secretFor(id(), 'agent-provider-key');
    const key = (ownerUserId, secret) => AgentProviderKey.create({
      agentUserId: id(), ownerUserId, providerId: 'p', baseURL: 'https://api.example.com/v1', generation: 1, secretRef: String(secret._id),
    });
    const mine = await key(gone, mySecret);
    const theirs = await key(other._id, theirSecret);

    await leave(gone);
    await sweepAccountDeletions();
    await sweepAccountDeletions();

    expect(await ConnectorSecret.exists({ _id: mySecret._id })).toBeNull();
    // Cleared once: a later round finds nothing to do.
    expect(await AgentProviderKey.findById(mine._id).lean()).toMatchObject({ secretRef: null, generation: 2 });
    expect(await ConnectorSecret.exists({ _id: theirSecret._id })).toBeTruthy();
    expect((await AgentProviderKey.findById(theirs._id).lean()).secretRef).toBe(String(theirSecret._id));
  });

  it('drops a greeting still waiting for them, and no one else\'s', async () => {
    const greeting = (userId) => AgentEvent.create({
      agentName: 'forge', instanceId: 'default', podId: pod._id, type: 'first_contact', payload: { content: 'hi', userId: String(userId) },
    });
    const mine = await greeting(gone);
    const theirs = await greeting(other._id);
    await leave(gone);
    await sweepAccountDeletions();
    expect(await AgentEvent.exists({ _id: mine._id })).toBeNull();
    expect(await AgentEvent.exists({ _id: theirs._id })).toBeTruthy();
  });

  it('keeps looking for greetings until a pass a day later has worked, and then stops', async () => {
    const greeting = () => AgentEvent.create({
      agentName: 'forge', instanceId: 'default', podId: pod._id, type: 'first_contact', payload: { content: 'hi', userId: String(gone) },
    });
    const first = await greeting();
    await leave(gone);
    // The server was off for longer than a day, and its first try fails.
    await AccountDeletion.updateOne({ _id: gone }, { $set: { createdAt: new Date(Date.now() - 2 * DAY) } }, { timestamps: false });
    const drop = jest.spyOn(AgentEvent, 'deleteMany').mockRejectedValue(new Error('db blip'));
    await expect(sweepAccountDeletions()).rejects.toThrow();
    drop.mockRestore();
    expect(await AgentEvent.exists({ _id: first._id })).toBeTruthy();
    await sweepAccountDeletions();
    expect(await AgentEvent.exists({ _id: first._id })).toBeNull();
    expect((await AccountDeletion.findById(gone).lean()).greetingsDroppedAt).toBeInstanceOf(Date);
    const late = await greeting();
    await sweepAccountDeletions();
    expect(await AgentEvent.exists({ _id: late._id })).toBeTruthy();
  });

  it('leaves what an earlier deletion left behind as it is', async () => {
    const earlier = id();
    await AccountDeletion.create({ _id: earlier });
    const slack = await connect('slack', earlier);
    const secret = await secretFor(slack._id);
    const key = await AgentProviderKey.create({
      agentUserId: id(), ownerUserId: earlier, providerId: 'p', baseURL: 'https://api.example.com/v1', generation: 1, secretRef: String(secret._id),
    });
    const hosted = await connect('hosted-mcp', earlier);
    const bot = await User.create({
      username: 'earlier-agent', email: 'earlier@agents.example.com', password: PASSWORD, isBot: true, botMetadata: { ownerUserId: String(earlier) },
    });
    await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: [], apiTokenIssuedBy: earlier });

    await sweepAccountDeletions();

    expect(await Integration.findById(slack._id).lean()).toMatchObject({ isActive: true, status: 'connected' });
    expect(await ConnectorSecret.exists({ _id: secret._id })).toBeTruthy();
    expect((await AgentProviderKey.findById(key._id).lean()).secretRef).toBe(String(secret._id));
    expect((await User.findById(bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBeTruthy();
    // The two types it always covered still go, with no line.
    expect(await Integration.exists({ _id: hosted._id })).toBeNull();
    expect(mockLines).toEqual([]);
  });
});
