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

const AgentEvent = require('../../models/AgentEvent');
const AgentEventService = require('../../services/agentEventService');
const { parseWakeReference, wakeMessageId } = require('../../services/wakeReferenceService');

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
