/**
 * F842: an agent that polls for its events, or answers a webhook, and never
 * claims a message says it won't answer only in how it acknowledges the event.
 * When it alone heard an unnamed message, that acknowledgement passes it on.
 */
jest.mock('../../../models/AgentEvent', () => ({
  findOneAndUpdate: jest.fn(), findByIdAndUpdate: jest.fn().mockResolvedValue({}),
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

const AgentEvent = require('../../../models/AgentEvent');
const { postToPublicAddress } = require('../../../services/outboundUrlGuard');
const { passDeclinedOn } = require('../../../services/messageClaimHandoffService');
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

  test.each([['no_action', 'silent'], ['error', 'failed']])('acknowledges %s: the message is passed on', async (outcome, reason) => {
    await ack({ outcome });
    expect(passDeclinedOn).toHaveBeenCalledTimes(1);
    expect(passDeclinedOn).toHaveBeenCalledWith(expect.objectContaining({ _id: event()._id, agentName: 'echo' }), reason);
  });

  test.each(['posted', 'acknowledged', 'skipped'])('acknowledges %s: it answered, or may still', async (outcome) => {
    await ack({ outcome });
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  test('other agents woke on the message too: its silence is its own', async () => {
    await ack({ outcome: 'no_action' }, { unnamed: null });
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });

  test('a hosted turn passed its message on before it settled', async () => {
    await ack({ outcome: 'no_action' }, { consumer: 'native' });
    expect(passDeclinedOn).not.toHaveBeenCalled();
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

  // It may post through the API later; the once-a-minute check looks again.
  test('only says it has the event: nobody else is asked yet', async () => {
    answers({});
    await AgentEventService.deliverEventViaWebhook(installation, event());
    expect(passDeclinedOn).not.toHaveBeenCalled();
  });
});
