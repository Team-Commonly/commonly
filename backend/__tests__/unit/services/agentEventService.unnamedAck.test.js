/**
 * F842: an agent that polls for its events, or answers a webhook, and never
 * claims a message says it won't answer only in how it acknowledges the event.
 * When it alone heard an unnamed message, that acknowledgement passes it on.
 */
jest.mock('../../../models/AgentEvent', () => ({
  findOneAndUpdate: jest.fn(), findByIdAndUpdate: jest.fn().mockResolvedValue({}), updateOne: jest.fn(),
}));
jest.mock('../../../models/AgentMemory', () => ({ updateOne: jest.fn().mockResolvedValue({}) }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn(), updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }) },
}));
jest.mock('../../../models/Integration', () => ({}));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ type: 'team' }) }) })) }));
jest.mock('../../../services/outboundUrlGuard', () => ({ postToPublicAddress: jest.fn() }));
jest.mock('../../../services/agentDigestFoldService', () => ({
  foldExpiredDigests: jest.fn().mockResolvedValue(0),
  readFoldedDigest: jest.fn().mockResolvedValue(null),
  settleFoldedDigest: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/messageClaimHandoffService', () => ({ passDeclinedOn: jest.fn(), passUnnamedOn: jest.fn() }));
jest.mock('../../../services/agentIdentityService', () => ({
  ...jest.requireActual('../../../services/agentIdentityService'),
  getOrCreateAgentUser: jest.fn(async () => ({ _id: 'bot-1', username: 'echo' })),
}));
jest.mock('../../../services/agentMessageService', () => ({ postMessage: jest.fn() }));
jest.mock('../../../services/agentMentionService', () => ({ enqueueAgentPost: jest.fn().mockResolvedValue({}) }));
jest.mock('../../../services/agentSendFreshness', () => ({ unseenMessages: jest.fn() }));

const AgentEvent = require('../../../models/AgentEvent');
const { postToPublicAddress } = require('../../../services/outboundUrlGuard');
const { passDeclinedOn } = require('../../../services/messageClaimHandoffService');
const { postMessage } = require('../../../services/agentMessageService');
const { unseenMessages } = require('../../../services/agentSendFreshness');
const AgentEventService = require('../../../services/agentEventService');

const event = (unnamed = 'own') => ({
  _id: '64b0000000000000000000aa',
  type: 'message.posted',
  podId: 'pod-1',
  agentName: 'echo',
  instanceId: 'default',
  createdAt: new Date(),
  payload: { messageId: '901', content: 'hello', ...(unnamed ? { unnamed } : {}) },
});

beforeEach(() => {
  jest.clearAllMocks();
  passDeclinedOn.mockResolvedValue(true);
  AgentEvent.updateOne.mockResolvedValue({ modifiedCount: 1 });
  unseenMessages.mockResolvedValue(null);
  AgentEventService.attachLegacyDigest = jest.fn().mockResolvedValue(undefined);
  AgentEventService.settleLegacyDigest = jest.fn().mockResolvedValue(undefined);
});

describe('an agent that polls', () => {
  // The row as the write leaves it.
  const ack = async (delivery, { unnamed = 'own', consumer = 'commonly-sdk' } = {}) => {
    AgentEvent.findOneAndUpdate.mockImplementation(async (_filter, update) => ({
      ...event(unnamed), status: 'acked', delivery: update.$set.delivery,
    }));
    return AgentEventService.acknowledge(event()._id, 'echo', 'default', delivery, null, consumer);
  };

  // `skipped` is a reply that was held or left out, so nothing was posted.
  test.each([
    ['no_action', 'silent'], ['skipped', 'silent'], ['error', 'failed'],
  ])('acknowledges %s: the message is passed on', async (outcome, reason) => {
    await ack({ outcome });
    expect(passDeclinedOn).toHaveBeenCalledTimes(1);
    expect(passDeclinedOn).toHaveBeenCalledWith(expect.objectContaining({ _id: event()._id, agentName: 'echo' }), reason);
  });

  test.each(['posted', 'acknowledged'])('acknowledges %s: it answered, or may still', async (outcome) => {
    await ack({ outcome });
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  test('other agents woke on the message too: its silence is its own', async () => {
    await ack({ outcome: 'no_action' }, { unnamed: null });
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  // Scout and hosted agents. A finished turn may have left a card, which isn't a
  // post, so the once-a-minute check must not judge its silence again.
  test.each([
    [{ outcome: 'acknowledged', reason: 'native-runtime-completed' }],
    [{ outcome: 'no_action', reason: 'native-no-turn' }],
  ])('a turn the server ran passed its message on before it settled: %j', async (delivery) => {
    await ack(delivery, { consumer: 'native' });
    expect(passDeclinedOn).not.toHaveBeenCalled();
    expect(AgentEvent.updateOne).toHaveBeenCalledWith({ _id: event()._id }, { $set: { 'payload.silenceChecked': true } });
  });

  // Said on the row, because a hosted agent's wakes aren't looked at otherwise.
  test('a turn the server ran said nothing, and nobody has the message: it is marked to be looked at again', async () => {
    await ack({ outcome: 'acknowledged', reason: 'native-runtime-completed', notPassedOn: true }, { consumer: 'native' });
    expect(passDeclinedOn).not.toHaveBeenCalled();
    expect(AgentEvent.updateOne.mock.calls).toEqual([[{ _id: event()._id }, { $set: { 'payload.silenceChecked': false } }]]);
  });

  test('marking it can\'t fail the acknowledgement, and other events aren\'t marked', async () => {
    AgentEvent.updateOne.mockRejectedValue(new Error('db down'));
    const settled = { outcome: 'acknowledged', reason: 'native-runtime-completed' };
    expect(await ack(settled, { consumer: 'native' })).toMatchObject({ status: 'acked' });
    AgentEvent.updateOne.mockClear();
    await ack(settled, { consumer: 'native', unnamed: null });
    await ack({ outcome: 'acknowledged' });
    expect(AgentEvent.updateOne).not.toHaveBeenCalled();
  });

  test('another agent claimed the message: it has it, and may have answered already', async () => {
    await ack({ outcome: 'no_action', reason: 'claim-held' });
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  test('it was busy with other work and left the message: it is passed on', async () => {
    await ack({ outcome: 'no_action', reason: 'claimed-work' });
    expect(passDeclinedOn).toHaveBeenCalledTimes(1);
  });

  test('a second acknowledgement of the same event does nothing', async () => {
    AgentEvent.findOneAndUpdate.mockResolvedValue(null);
    await AgentEventService.acknowledge(event()._id, 'echo', 'default', { outcome: 'no_action' }, null, 'commonly-sdk');
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  test('a pass-on that fails never fails the acknowledgement', async () => {
    passDeclinedOn.mockRejectedValue(new Error('db down'));
    expect(await ack({ outcome: 'no_action' })).toMatchObject({ status: 'acked' });
  });
});

describe('an agent behind a webhook', () => {
  const installation = { _id: 'install-1', displayName: 'Echo', config: { runtime: { webhookUrl: 'https://agent.example.com/hook' } } };
  const answers = (body) => postToPublicAddress.mockResolvedValue({ ok: true, status: 200, text: JSON.stringify(body) });

  test('answers that it does nothing: the message is passed on', async () => {
    answers({ outcome: 'no_action' });
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(passDeclinedOn).toHaveBeenCalledWith(expect.objectContaining({ _id: event()._id }), 'silent');
  });

  test.each([
    ['held for messages it had not seen', () => unseenMessages.mockResolvedValue({ messages: [{ id: '902' }] })],
    ['a bare NO_REPLY', () => postMessage.mockResolvedValue({ skipped: true, reason: 'silent_or_empty' })],
  ])('its reply was left out (%s): the message is passed on', async (_why, given) => {
    given();
    answers({ outcome: 'posted', content: 'NO_REPLY' });
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(AgentEvent.findByIdAndUpdate.mock.calls[0][1].delivery).toMatchObject({ outcome: 'skipped' });
    expect(passDeclinedOn).toHaveBeenCalledWith(expect.objectContaining({ _id: event()._id }), 'silent');
  });

  test('its reply was posted: nobody else is asked', async () => {
    postMessage.mockResolvedValue({ success: true, message: { id: '903' } });
    answers({ outcome: 'posted', content: 'It ships on Friday.' });
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  // It may post through the API later; the once-a-minute check looks again.
  test('only says it has the event: nobody else is asked yet', async () => {
    answers({});
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });
});
