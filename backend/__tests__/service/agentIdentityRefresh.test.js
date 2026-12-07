// F739 on real Mongo. getOrCreateAgentUser's refresh arm used to run on every
// call for every stored bot: its test read botMetadata.runtime, a field the User
// schema does not keep. Each run re-resolved the STORED label against the
// agent's pods, so a same-named agent that came to share a pod was renamed by
// whichever of the two made the next runtime call, and one install's options
// overwrote the stored description and capabilities.
process.env.PG_HOST = '';

const model = (m) => m.default || m;
const User = model(require('../../models/User'));
const Pod = model(require('../../models/Pod'));
const AgentIdentityService = model(require('../../services/agentIdentityService'));
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');

jest.setTimeout(60000);

describe('a stored agent identity is kept as written (F739)', () => {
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

  afterEach(() => jest.restoreAllMocks());

  const join = (user, pod) => Pod.updateOne({ _id: pod._id }, { $addToSet: { members: user._id } });
  const label = async (agentName) => (await User.findOne({ 'botMetadata.agentName': agentName }).lean())
    .botMetadata.displayName;

  test('a stored bare name stays when a same-named agent later comes to share a pod', async () => {
    const alpha = await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podA._id,
    });
    await join(alpha, podA);
    const beta = await AgentIdentityService.getOrCreateAgentUser('beta-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podB._id,
    });
    await join(beta, podB);
    expect([await label('alpha-agent'), await label('beta-agent')]).toEqual(['Helper', 'Helper']);

    // beta joins alpha's pod; then each makes an ordinary runtime call with no pod.
    await join(beta, podA);
    await AgentIdentityService.getOrCreateAgentUser('beta-agent', { instanceId: 'default' });
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', { instanceId: 'default' });
    expect([await label('alpha-agent'), await label('beta-agent')]).toEqual(['Helper', 'Helper']);
  });

  // The calls above have nothing to repair, so they never reach the arm that
  // names. This one does: beta now shares a pod with another 'Helper', and its
  // row has no owner yet. The repair records the owner and keeps the label it
  // stored, where re-resolving it would have renamed beta 'Helper (Default)'.
  test('a repair made while a same-named agent shares the pod keeps the stored label', async () => {
    const alpha = await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podA._id,
    });
    await join(alpha, podA);
    const beta = await AgentIdentityService.getOrCreateAgentUser('beta-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podB._id,
    });
    await join(beta, podB);
    await join(beta, podA);
    expect(beta.botMetadata.ownerUserId).toBeUndefined();

    const repaired = await AgentIdentityService.getOrCreateAgentUser('beta-agent', {
      instanceId: 'default', ownerUserId: owner._id,
    });

    expect(repaired.botMetadata.ownerUserId).toBe(String(owner._id));
    const stored = (await User.findOne({ 'botMetadata.agentName': 'beta-agent' }).lean()).botMetadata;
    expect(stored.ownerUserId).toBe(String(owner._id));
    expect(stored.displayName).toBe('Helper');
    expect(await label('alpha-agent')).toBe('Helper');
  });

  test('a call with nothing to repair writes nothing', async () => {
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podA._id,
    });
    const before = await User.findOne({ 'botMetadata.agentName': 'alpha-agent' }).lean();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const save = jest.spyOn(User.prototype, 'save');
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Another Name', podId: podB._id,
    });
    expect(save).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).not.toMatch(/Refreshed bot metadata/);
    const after = await User.findOne({ 'botMetadata.agentName': 'alpha-agent' }).lean();
    expect(after).toEqual(before);
    expect(after.botMetadata.displayName).toBe('Helper');
  });

  test('a repair keeps the stored description and capabilities over the caller\'s', async () => {
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper', description: 'Stored line', capabilities: ['stored'],
    });
    // Recording an owner on a row that has none is a repair the refresh arm still makes.
    const repaired = await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', ownerUserId: owner._id, description: 'Another pod\'s line', capabilities: ['other'],
    });
    expect(repaired.botMetadata.ownerUserId).toBe(String(owner._id));
    const stored = (await User.findOne({ 'botMetadata.agentName': 'alpha-agent' }).lean()).botMetadata;
    expect(stored.description).toBe('Stored line');
    expect(stored.capabilities).toEqual(['stored']);
    expect(stored.displayName).toBe('Helper');
  });

  test('a repair fills a description and capabilities the row never had', async () => {
    const created = await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper',
    });
    await User.updateOne(
      { _id: created._id },
      { $unset: { 'botMetadata.description': 1, 'botMetadata.capabilities': 1 } },
    );
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', ownerUserId: owner._id, description: 'First line', capabilities: ['first'],
    });
    const stored = (await User.findOne({ _id: created._id }).lean()).botMetadata;
    expect(stored.description).toBe('First line');
    expect(stored.capabilities).toEqual(['first']);
  });

  test('a row with no stored name is still named against the pods it is in', async () => {
    await AgentIdentityService.getOrCreateAgentUser('alpha-agent', {
      instanceId: 'default', displayName: 'Helper', podId: podA._id,
    }).then((user) => join(user, podA));
    const beta = await AgentIdentityService.getOrCreateAgentUser('beta-agent', { instanceId: 'default' });
    await User.updateOne({ _id: beta._id }, { $unset: { 'botMetadata.displayName': 1 } });
    await join(beta, podA);
    const repaired = await AgentIdentityService.getOrCreateAgentUser('beta-agent', {
      instanceId: 'default', displayName: 'Helper',
    });
    expect(repaired.botMetadata.displayName).toBe('Helper (Default)');
  });
});
