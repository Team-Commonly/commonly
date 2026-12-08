// F749: "Run it here" in a pod where the person's own agent already has the
// name. The install route's "already installed" answer says whether that
// install is the caller's own hosted one, the only one "Run it here" may go
// on to provision (its retry after a provision failed). A BYO agent's name,
// or another person's hosted agent, is not, so the page picks another name
// instead of provisioning into a 409.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../../services/agentMessageService', () => ({ postMessage: jest.fn().mockResolvedValue(true) }));
jest.mock('../../services/firstContactService', () => ({ maybeFireFirstContact: jest.fn().mockResolvedValue(false) }));
jest.mock('../../services/starterTaskService', () => ({
  ...jest.requireActual('../../services/starterTaskService'),
  completeConnectAgentStarterTask: jest.fn().mockResolvedValue(undefined),
}));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const installRouter = require('../../routes/registry/install');

const SECRET = 'install-already-installed-test';
const NAME = 'walk-claude';
const bearer = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, SECRET)}`;

describe('install: an agent already in the pod', () => {
  let app; let owner; let other; let pod;
  const saved = {};

  const seedRow = (installedBy, runtimeType) => AgentInstallation.collection.insertOne({
    agentName: NAME,
    instanceId: 'default',
    podId: pod._id,
    installedBy,
    version: '1.0.0',
    status: 'active',
    displayName: NAME,
    config: { runtime: runtimeType === 'hosted' ? { runtimeType } : { runtimeType, host: 'byo', adapter: 'claude' } },
  });
  const seedRegistry = () => AgentRegistry.create({
    agentName: NAME,
    displayName: NAME,
    description: 'A connected agent.',
    manifest: { name: NAME, version: '1.0.0', description: 'A connected agent.', capabilities: [], context: { required: [], optional: [] }, runtime: { type: 'standalone', connection: 'rest' } },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', manifest: { name: NAME, version: '1.0.0', description: 'A connected agent.', runtime: { type: 'standalone', connection: 'rest' } }, publishedAt: new Date() }],
    registry: 'private',
    publisher: { userId: owner._id, name: 'owner' },
    ephemeral: true,
  });
  const installHosted = (user) => request(app).post('/api/registry/install')
    .set('Authorization', bearer(user))
    .send({ agentName: NAME, podId: String(pod._id), scopes: [], displayName: NAME, config: { runtime: { runtimeType: 'hosted' } } });

  beforeAll(async () => {
    saved.JWT_SECRET = process.env.JWT_SECRET;
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', installRouter);
    owner = await User.create({ username: 'walk', email: 'walk@test.com', password: 'password123' });
    other = await User.create({ username: 'walk-other', email: 'walk-other@test.com', password: 'password123' });
    pod = await Pod.create({ name: 'Team', type: 'chat', createdBy: owner._id, members: [owner._id, other._id] });
  });

  afterAll(async () => {
    if (saved.JWT_SECRET === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = saved.JWT_SECRET;
    await closeMongoDb();
  });

  beforeEach(async () => {
    await AgentInstallation.deleteMany({});
    await AgentRegistry.deleteMany({});
    await seedRegistry();
  });

  it('says a BYO install of the caller\'s is not theirs to run here', async () => {
    await seedRow(owner._id, 'webhook');
    const res = await installHosted(owner);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Agent already installed in this pod', code: 'already_installed', hostedByYou: false });
    // Nothing changed: the BYO install is still the only row, still a webhook.
    const rows = await AgentInstallation.find({ agentName: NAME }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].config.runtime.runtimeType).toBe('webhook');
  });

  it('says the caller\'s own hosted install is theirs, so a retry can provision it', async () => {
    await seedRow(owner._id, 'hosted');
    const res = await installHosted(owner);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'already_installed', hostedByYou: true });
  });

  it('says another person\'s hosted install is not the caller\'s', async () => {
    await seedRow(other._id, 'hosted');
    const res = await installHosted(owner);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'already_installed', hostedByYou: false });
  });

  // The page reads the code to ask for another pod. These are the payloads it
  // gets, so its tests stub these, not another route's.
  // A refusal writes nothing. The whole records are compared, not counts, so
  // a refusal that updated a row, or made a pod, fails as one that added a row.
  const all = (Model, select = '') => Model.find({}).select(select).sort({ _id: 1 }).lean();
  const snapshot = async () => ({
    installations: await all(AgentInstallation),
    agents: await all(AgentRegistry),
    // Every field but lastActive: the auth middleware stamps it on any signed-in
    // request, throttled and not awaited, so the request's own stamp can land
    // after `before` was read. The install never writes it.
    users: await all(User, '-lastActive'),
    pods: await all(Pod),
  });

  it('refuses a pod the caller has left with pod_membership_required', async () => {
    const left = await Pod.create({ name: 'Left', type: 'chat', createdBy: other._id, members: [other._id] });
    const before = await snapshot();
    const res = await request(app).post('/api/registry/install')
      .set('Authorization', bearer(owner))
      .send({ agentName: NAME, podId: String(left._id), scopes: [], displayName: NAME, config: { runtime: { runtimeType: 'hosted' } } });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'You must be a member of this pod', code: 'pod_membership_required' });
    expect(await snapshot()).toEqual(before);
    expect(before.pods.find((p) => String(p._id) === String(left._id)).members.map(String)).toEqual([String(other._id)]);
  });

  it('refuses a pod that is gone with pod_not_found', async () => {
    const gone = await Pod.create({ name: 'Gone', type: 'chat', createdBy: owner._id, members: [owner._id] });
    await Pod.deleteOne({ _id: gone._id });
    const before = await snapshot();
    const res = await request(app).post('/api/registry/install')
      .set('Authorization', bearer(owner))
      .send({ agentName: NAME, podId: String(gone._id), scopes: [], displayName: NAME, config: { runtime: { runtimeType: 'hosted' } } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Pod not found', code: 'pod_not_found' });
    // Every pod as it was, so no pod was made under any id, the gone one's
    // included.
    expect(await snapshot()).toEqual(before);
    expect(before.pods.some((p) => String(p._id) === String(gone._id))).toBe(false);
  });
});
