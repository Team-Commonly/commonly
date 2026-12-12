/**
 * F756: an external runtime's wake reference ({ eventId, deliveryId }) names
 * the message that woke its turn only while that delivery is outstanding.
 * Real Mongo and the real claim, ack and release, so the nonce's lifetime is
 * the one the event queue gives it.
 */
process.env.PG_HOST = '';

const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }) }) }));
// The author of the woken message, as the PG message store reports it.
const mockFindAuthor = jest.fn();
jest.mock('../../models/pg/Message', () => ({
  resolveId: async (id) => String(id),
  findAuthor: (...args) => mockFindAuthor(...args),
}));

const AgentEvent = require('../../models/AgentEvent');
const Pod = require('../../models/Pod');
const RoomGrant = require('../../models/RoomGrant');
const User = require('../../models/User');
const AgentEventService = require('../../services/agentEventService');
const AgentCredential = require('../../models/AgentCredential').default;
const { mintSpawnCredential } = require('../../services/spawnCredentialService');
const {
  askerForGrantCall, parseWakeReference, wakeFor, wakeMessageId,
} = require('../../services/wakeReferenceService');

jest.setTimeout(30_000);

describe('a wake reference names the message that woke the turn (F756)', () => {
  const podId = new mongoose.Types.ObjectId();
  const otherPod = new mongoose.Types.ObjectId();
  const messageId = '4242';

  // A mention for `agentName`, claimed the way a runtime claims it. Returns
  // the reference the runtime is handed with the event.
  const claimed = async ({ agentName = 'scout', type = 'chat.mention', pod = podId, payload = {} } = {}) => {
    const event = await AgentEvent.create({
      agentName, instanceId: 'default', podId: pod, type, payload: { messageId, content: 'hi', ...payload },
    });
    const [delivery] = await AgentEventService.list({ agentName, instanceId: 'default' });
    expect(String(delivery._id)).toBe(String(event._id));
    const deliveryId = delivery.payload?.deliveryId;
    expect(typeof deliveryId).toBe('string');
    return { event, reference: { eventId: String(event._id), deliveryId } };
  };
  const caller = { agentName: 'scout', instanceId: 'default', podId };

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  test('an outstanding delivery names its message', async () => {
    const { reference } = await claimed();
    expect(await wakeMessageId(reference, caller)).toBe(messageId);
    // The string form a header carries.
    expect(await wakeMessageId(`${reference.eventId}:${reference.deliveryId}`, caller)).toBe(messageId);
  });

  // The turn's spawn credential carries its wake from the mint, so its tools
  // name it with no header. The binding lasts exactly as long as the delivery.
  test('a turn\'s spawn credential holds its wake until the ack', async () => {
    const { reference } = await claimed();
    const seat = await AgentCredential.create({
      tokenHash: 'seat-hash', kind: 'runtime', ownerUserId: new mongoose.Types.ObjectId(),
      agentUserId: new mongoose.Types.ObjectId(), scopes: [],
    });
    const minted = await mintSpawnCredential({
      seat: seat.toObject(), spawnId: `scout:${reference.eventId}`, wake: `${reference.eventId}:${reference.deliveryId}`,
    });
    expect(minted.ok).toBe(true);
    const child = await AgentCredential.findById(minted.credentialId).lean();
    expect(await wakeMessageId(wakeFor(child, null), caller)).toBe(messageId);
    // A header naming something else doesn't move it.
    expect(wakeFor(child, 'something-else')).toBe(child.turnWake);

    await AgentEventService.acknowledge(reference.eventId, 'scout', 'default', null, reference.deliveryId);
    expect(await wakeMessageId(wakeFor(child, null), caller)).toBeNull();
    // A seat row has no bound wake: what was presented is used.
    expect(wakeFor(seat.toObject(), 'presented')).toBe('presented');
    expect(wakeFor(null, undefined)).toBeNull();
  });

  test('the ack ends it: an old wake can\'t name its person on a later call', async () => {
    const { reference } = await claimed();
    await AgentEventService.acknowledge(reference.eventId, 'scout', 'default', null, reference.deliveryId);
    expect((await AgentEvent.findById(reference.eventId).lean()).status).toBe('acked');
    expect(await wakeMessageId(reference, caller)).toBeNull();
  });

  test('a release ends it too, and the next claim\'s reference is a new one', async () => {
    const { reference } = await claimed();
    expect(await AgentEventService.releaseDelivery(reference.eventId, 'scout', 'default', reference.deliveryId))
      .toBe('released');
    expect(await wakeMessageId(reference, caller)).toBeNull();
    const [again] = await AgentEventService.list({ agentName: 'scout', instanceId: 'default' });
    const fresh = { eventId: reference.eventId, deliveryId: again.payload.deliveryId };
    expect(fresh.deliveryId).not.toBe(reference.deliveryId);
    expect(await wakeMessageId(fresh, caller)).toBe(messageId);
  });

  test('a wrong deliveryId, another agent, another instance or another pod names nothing', async () => {
    const { reference } = await claimed();
    expect(await wakeMessageId({ ...reference, deliveryId: 'not-the-nonce' }, caller)).toBeNull();
    expect(await wakeMessageId(reference, { ...caller, agentName: 'ranger' })).toBeNull();
    expect(await wakeMessageId(reference, { ...caller, instanceId: 'other' })).toBeNull();
    expect(await wakeMessageId(reference, { ...caller, podId: otherPod })).toBeNull();
    // Still outstanding for the right caller.
    expect(await wakeMessageId(reference, caller)).toBe(messageId);
  });

  test('a legacy alias shares the agent\'s user, so its delivery counts for that agent', async () => {
    const { reference } = await claimed({ agentName: 'commonly-summarizer' });
    expect(await wakeMessageId(reference, { ...caller, agentName: 'commonly-bot' })).toBe(messageId);
  });

  test('a wake no person\'s message started names nothing', async () => {
    const { reference } = await claimed({ type: 'heartbeat' });
    expect(await wakeMessageId(reference, caller)).toBeNull();
    const second = await claimed({ type: 'chat.mention', payload: { messageId: null } });
    expect(await wakeMessageId(second.reference, caller)).toBeNull();
  });

  test('malformed input is no reference, and never reaches the query as an operator', async () => {
    const find = jest.spyOn(AgentEvent, 'findOne');
    for (const raw of [
      null, '', 'nocolon', ':abc', 'zz:abc', { eventId: { $ne: null }, deliveryId: 'x' },
      { eventId: '0123456789abcdef01234567', deliveryId: { $ne: null } },
      { eventId: '0123456789abcdef01234567', deliveryId: 'x'.repeat(200) }, ['a', 'b'], 42,
    ]) {
      expect(parseWakeReference(raw)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      expect(await wakeMessageId(raw, caller)).toBeNull();
    }
    expect(find).not.toHaveBeenCalled();
  });

  test('a read that fails names nothing and doesn\'t throw', async () => {
    const { reference } = await claimed();
    jest.spyOn(AgentEvent, 'findOne').mockImplementation(() => { throw new Error('read failed'); });
    await expect(wakeMessageId(reference, caller)).resolves.toBeNull();
  });
});

describe('a seat\'s broker call names who asked only in its grant\'s pod (F756)', () => {
  let sam;
  let agent;
  let podId;
  let otherPod;

  const user = (name, extra = {}) => User.create({
    username: `${name}-${new mongoose.Types.ObjectId()}`,
    email: `${name}-${new mongoose.Types.ObjectId()}@test.com`,
    password: 'Password123!',
    ...extra,
  });
  const grant = (over = {}) => RoomGrant.create({
    grantId: `grant_${new mongoose.Types.ObjectId()}`,
    connectionId: 'conn-1',
    installationId: 'conn-1',
    target: { kind: 'pod', id: String(podId) },
    tools: ['github.list_issues'],
    writeMode: 'read',
    audience: [String(agent._id)],
    expiresAt: new Date(Date.now() + 3_600_000),
    brokerId: 'test-broker',
    ownerId: null,
    ...over,
  });
  // sam's message woke the agent in `pod`; returns the header form.
  const wokenIn = async (pod) => {
    mockFindAuthor.mockResolvedValue({ userId: String(sam._id), podId: String(pod) });
    const event = await AgentEvent.create({
      agentName: 'scout', instanceId: 'default', podId: pod, type: 'chat.mention',
      payload: { messageId: '777', content: 'please open the PR' },
    });
    const [delivery] = await AgentEventService.list({ agentName: 'scout', instanceId: 'default' });
    return `${event._id}:${delivery.payload.deliveryId}`;
  };
  const caller = (grantId) => ({ grantId, agentUserId: String(agent._id), agentName: 'scout', instanceId: 'default' });

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockFindAuthor.mockReset();
    sam = await user('sam');
    agent = await user('scout', { isBot: true, botType: 'agent', botMetadata: { agentName: 'scout', instanceId: 'default' } });
    podId = (await Pod.create({ name: 'team', type: 'chat', createdBy: sam._id, members: [sam._id, agent._id] }))._id;
    otherPod = (await Pod.create({ name: 'side', type: 'chat', createdBy: sam._id, members: [sam._id, agent._id] }))._id;
  });

  test('a call on the pod\'s grant during a turn the person woke names them', async () => {
    const { grantId } = await grant();
    expect(await askerForGrantCall(await wokenIn(podId), caller(grantId))).toBe(String(sam._id));
  });

  test('a turn woken in another pod names no one on this pod\'s grant', async () => {
    const { grantId } = await grant();
    expect(await askerForGrantCall(await wokenIn(otherPod), caller(grantId))).toBeNull();
  });

  test('a seat grant names the asker only in the pod its task binds it to', async () => {
    const bound = await grant({
      target: { kind: 'seat', id: String(agent._id) },
      binding: { taskId: 'task-1', podId: String(podId), endsOn: 'task.done' },
    });
    const unbound = await grant({ target: { kind: 'seat', id: String(agent._id) } });
    const header = await wokenIn(podId);
    expect(await askerForGrantCall(header, caller(bound.grantId))).toBe(String(sam._id));
    expect(await askerForGrantCall(header, caller(unbound.grantId))).toBeNull();
  });

  test('a person who has left the pod, or an unknown grant, is no one', async () => {
    const { grantId } = await grant();
    const header = await wokenIn(podId);
    expect(await askerForGrantCall(header, caller('grant_missing'))).toBeNull();
    await Pod.updateOne({ _id: podId }, { $pull: { members: sam._id } });
    expect(await askerForGrantCall(header, caller(grantId))).toBeNull();
  });

  test('no reference reads nothing; a failed read names no one and doesn\'t throw', async () => {
    const { grantId } = await grant();
    const find = jest.spyOn(RoomGrant, 'findOne');
    expect(await askerForGrantCall(undefined, caller(grantId))).toBeNull();
    expect(await askerForGrantCall('', caller(grantId))).toBeNull();
    expect(find).not.toHaveBeenCalled();
    find.mockImplementation(() => { throw new Error('read failed'); });
    await expect(askerForGrantCall(await wokenIn(podId), caller(grantId))).resolves.toBeNull();
  });
});
