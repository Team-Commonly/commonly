/**
 * F842: an agent that polls for its events, or answers a webhook, and never
 * claims a message says how its turn ended only in how it acknowledges the event.
 * When it alone heard an unnamed message, one that didn't run or failed passes it
 * on. One that ran and chose to say nothing ends it there.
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
jest.mock('../../../services/messageClaimHandoffService', () => ({ passFailedOn: jest.fn(), passUnnamedOn: jest.fn() }));
jest.mock('../../../services/agentIdentityService', () => ({
  ...jest.requireActual('../../../services/agentIdentityService'),
  getOrCreateAgentUser: jest.fn(async () => ({ _id: 'bot-1', username: 'echo' })),
}));
jest.mock('../../../services/agentMessageService', () => ({ postMessage: jest.fn() }));
jest.mock('../../../services/agentMentionService', () => ({ enqueueAgentPost: jest.fn().mockResolvedValue({}) }));
jest.mock('../../../services/agentSendFreshness', () => ({ unseenMessages: jest.fn() }));

const AgentEvent = require('../../../models/AgentEvent');
const { postToPublicAddress } = require('../../../services/outboundUrlGuard');
const { passFailedOn } = require('../../../services/messageClaimHandoffService');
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
  passFailedOn.mockResolvedValue(true);
  AgentEvent.updateOne.mockResolvedValue({ modifiedCount: 1 });
  unseenMessages.mockResolvedValue(null);
  AgentEventService.attachLegacyDigest = jest.fn().mockResolvedValue(undefined);
  AgentEventService.settleLegacyDigest = jest.fn().mockResolvedValue(undefined);
});

describe('an agent that polls', () => {
  // The row as the write leaves it.
  const ack = async (delivery, {
    unnamed = 'own', consumer = 'commonly-sdk', payload = {}, deliveryMode = 'wake',
  } = {}) => {
    AgentEvent.findOneAndUpdate.mockImplementation(async (_filter, update) => ({
      ...event(unnamed), deliveryMode, payload: { ...event(unnamed).payload, ...payload }, status: 'acked', delivery: update.$set.delivery,
    }));
    return AgentEventService.acknowledge(event()._id, 'echo', 'default', delivery, null, consumer);
  };

  // What each reason means is in AckResult (docs/openapi/cap-kernel.yaml).
  test.each([
    ['error', undefined, 'failed'],
    ['error', 'model unavailable', 'failed'],
    ['skipped', undefined, 'failed'],
    ['skipped', 'unseen_messages', 'failed'],
    ['no_action', 'empty-output', 'failed'],
    ['no_action', 'cascade-cap', 'failed'],
    ['no_action', 'claimed-work', 'not-picked-up'],
  ])('ends with %s (%s): the message is passed on', async (outcome, reason, because) => {
    await ack({ outcome, reason });
    expect(passFailedOn).toHaveBeenCalledTimes(1);
    expect(passFailedOn).toHaveBeenCalledWith(
      expect.objectContaining({ _id: event()._id, agentName: 'echo' }), because, expect.objectContaining({ outcome }),
    );
  });

  test.each([
    ['posted', undefined, 'it answered'],
    ['acknowledged', undefined, 'it has the message'],
    ['no_action', undefined, 'it chose to say nothing'],
    ['no_action', 'silent_or_empty', 'its reply was a bare NO_REPLY'],
    ['skipped', 'silent_or_empty', 'its reply was a bare NO_REPLY'],
    ['no_action', 'claim-held', 'another agent has the message, and may have answered already'],
    ['no_action', 'duplicate-delivery', 'it had finished this one before'],
  ])('ends with %s (%s): nobody else is asked, because %s', async (outcome, reason) => {
    await ack({ outcome, reason });
    expect(passFailedOn).not.toHaveBeenCalled();
  });

  // Its claim says whether it had the message to itself (passFailedOn).
  test('it owns the task a person asked about: its ending is judged too', async () => {
    const byPerson = { unnamed: null, payload: { senderIsHuman: true, addressed: true } };
    await ack({ outcome: 'no_action' }, byPerson);
    expect(passFailedOn).not.toHaveBeenCalled();
    await ack({ outcome: 'no_action', reason: 'empty-output' }, byPerson);
    expect(passFailedOn).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'echo' }), 'failed', expect.anything());
  });

  test('it only read the message later, as a digest: that is no ending', async () => {
    await ack({ outcome: 'no_action', reason: 'digest-read' }, {
      unnamed: null, deliveryMode: 'digest', payload: { senderIsHuman: true, wakeOnMessage: true },
    });
    expect(passFailedOn).not.toHaveBeenCalled();
  });

  test.each([
    ['in a thread, where the others woke too', { senderIsHuman: true, threadRootId: '88' }],
    ['on another agent\'s message', { senderIsHuman: false }],
    ['on no message at all', {}],
  ])('it woke %s: its failure is its own', async (_where, payload) => {
    await ack({ outcome: 'error' }, { unnamed: null, payload });
    expect(passFailedOn).not.toHaveBeenCalled();
  });

  // Scout and hosted agents. The once-a-minute check must not judge them again.
  test.each([
    [{ outcome: 'acknowledged', reason: 'native-runtime-completed' }],
    [{ outcome: 'no_action', reason: 'native-no-turn' }],
  ])('a turn the server ran passed its message on before it settled: %j', async (delivery) => {
    await ack(delivery, { consumer: 'native' });
    expect(passFailedOn).not.toHaveBeenCalled();
    expect(AgentEvent.updateOne).toHaveBeenCalledWith({ _id: event()._id }, { $set: { 'payload.endingChecked': true } });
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

  test('a second acknowledgement of the same event does nothing', async () => {
    AgentEvent.findOneAndUpdate.mockResolvedValue(null);
    await AgentEventService.acknowledge(event()._id, 'echo', 'default', { outcome: 'error' }, null, 'commonly-sdk');
    expect(passFailedOn).not.toHaveBeenCalled();
  });

  test('a pass-on that fails never fails the acknowledgement', async () => {
    passFailedOn.mockRejectedValue(new Error('db down'));
    expect(await ack({ outcome: 'error' })).toMatchObject({ status: 'acked' });
  });
});

describe('an agent behind a webhook', () => {
  const installation = { _id: 'install-1', displayName: 'Echo', config: { runtime: { webhookUrl: 'https://agent.example.com/hook' } } };
  const answers = (body) => postToPublicAddress.mockResolvedValue({ ok: true, status: 200, text: JSON.stringify(body) });

  test.each([
    ['it couldn\'t answer', { outcome: 'error' }],
    ['nothing was done, and why', { outcome: 'no_action', reason: 'model unavailable' }],
  ])('answers that %s: the message is passed on', async (_what, body) => {
    answers(body);
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(passFailedOn).toHaveBeenCalledWith(
      expect.objectContaining({ _id: event()._id }), 'failed', expect.objectContaining({ outcome: expect.any(String) }),
    );
  });

  test('its reply was held for messages it had not seen: the message is passed on', async () => {
    unseenMessages.mockResolvedValue({ messages: [{ id: '902' }] });
    answers({ outcome: 'posted', content: 'It ships on Friday.' });
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(AgentEvent.findByIdAndUpdate.mock.calls[0][1].delivery).toMatchObject({ outcome: 'skipped' });
    expect(passFailedOn).toHaveBeenCalledWith(
      expect.objectContaining({ _id: event()._id }), 'failed', expect.objectContaining({ outcome: expect.any(String) }),
    );
  });

  test.each([
    ['answers that it does nothing', { outcome: 'no_action' }],
    ['answers NO_REPLY', { outcome: 'posted', content: 'NO_REPLY' }],
    ['only says it has the event', {}],
  ])('%s: nobody else is asked', async (_what, body) => {
    postMessage.mockResolvedValue({ skipped: true, reason: 'silent_or_empty' });
    answers(body);
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(AgentEvent.findByIdAndUpdate).toHaveBeenCalled();
    expect(passFailedOn).not.toHaveBeenCalled();
  });

  test('its reply was posted: nobody else is asked', async () => {
    postMessage.mockResolvedValue({ success: true, message: { id: '903' } });
    answers({ outcome: 'posted', content: 'It ships on Friday.' });
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(passFailedOn).not.toHaveBeenCalled();
  });
});
