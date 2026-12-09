jest.mock('../../../models/Integration', () => ({ findOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
// This suite mocks the pod model; the write fence's own cases run on real
// stores in accountDeletionSoloPods.test.js.
jest.mock('../../../services/podWriteFence', () => {
  class PodClosedError extends Error {
    constructor(gone) {
      super(gone ? 'gone' : 'closing');
      this.code = gone ? 'pod_gone' : 'pod_closing';
      this.status = gone ? 404 : 409;
    }
  }
  return { refuseIfPodClosed: jest.fn(async () => {}), PodClosedError };
});
jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/pg/Message', () => ({ create: jest.fn(), findById: jest.fn() }));
jest.mock('../../../services/messageAgentDeliveryService', () => ({ deliverMessageToAgents: jest.fn() }));
jest.mock('../../../config/socket', () => ({ getIO: jest.fn(() => null) }));
jest.mock('../../../services/connectorSecrets', () => ({ get: jest.fn() }));
// The constructor is stubbed (the network); the escape is the real one, because
// the escaping these tests assert is the behaviour we ship.
jest.mock('../../../services/slackApi', () => {
  const actual = jest.requireActual('../../../services/slackApi');
  const mock = jest.fn().mockImplementation(() => ({ postMessage: jest.fn() }));
  mock.escapeSlackMrkdwn = actual.escapeSlackMrkdwn;
  return mock;
});
// The relay's classification is this service's own, tested against a real
// database in connectorDeliveryFailureService.test.js. Here the mock exists to
// witness the WIRING: which channel and which result reach it.
// The real resolver, so a test can stand in one card reply.
jest.mock('../../../services/decisionCardReply', () => {
  const actual = jest.requireActual('../../../services/decisionCardReply');
  return { ...actual, resolveDecisionCardReply: jest.fn(actual.resolveDecisionCardReply) };
});
jest.mock('../../../services/connectorDeliveryFailureService', () => ({
  noteBoundChatDeliveryFailure: jest.fn().mockResolvedValue(false),
  // Pure: which Slack errors say the chat is gone for good. The real one, so a
  // reply kept for a retry is decided by the same list the relay uses.
  classifySlackDeliveryFailure: jest.requireActual('../../../services/connectorDeliveryFailureService')
    .classifySlackDeliveryFailure,
}));

const util = require('util');
const { resolveDecisionCardReply } = require('../../../services/decisionCardReply');
const Integration = require('../../../models/Integration');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const PGMessage = require('../../../models/pg/Message');
const { deliverMessageToAgents } = require('../../../services/messageAgentDeliveryService');
const connectorSecrets = require('../../../services/connectorSecrets');
const SlackApi = require('../../../services/slackApi');
// Every send through the bridge carries an abort signal for its reply timeout.
const SIGNAL = expect.any(AbortSignal);
const deliveryFailures = require('../../../services/connectorDeliveryFailureService');
const {
  relayAgentMessageToSlack,
  relaySlackMessageToPod,
  routeSlackReplyContent,
  isRelayableIntegration,
  isInboundRelayableIntegration,
  SLACK_REPLY_TIMEOUT_MS,
} = require('../../../services/slackBridgeService');

// A user-scoped Slack projection: its installer is both creator and linked user.
const integration = {
  _id: 'integration-1',
  podId: 'pod-1',
  type: 'slack',
  isActive: true,
  createdBy: 'user-1',
  config: {
    teamId: 'T1', chatId: 'D1', chatType: 'im', botTokenRef: 'secret-ref', liveRelay: true,
    relayAllAgentMessages: true, linkedUserId: 'user-1',
  },
};
const podNamed = (name, members = ['user-1']) => (
  { select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ name, members }) }) }
);

describe('Slack installable bridge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Pod.findById.mockReturnValue(podNamed('Launch'));
    connectorSecrets.get.mockResolvedValue('xoxb-secret');
    SlackApi.mockImplementation(() => ({ postMessage: jest.fn().mockResolvedValue({ ok: true, ts: '171234.0001' }) }));
    Integration.findByIdAndUpdate.mockResolvedValue(undefined);
  });

  test('escapes the pod name, the author and the body of a relayed message', async () => {
    // One ternary, two escape regimes (vera 73823): the card branch escapes every
    // field it is handed through the renderer, and this fall-through interpolated
    // three of them raw. mrkdwn reads `<url|label>` as a link, so a pod name an
    // agent can choose becomes a link the bot appears to have posted.
    Pod.findById.mockReturnValue(podNamed('<Evil|pod>'));
    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: '<https://evil.example|click> <!channel>',
      podMessageId: 'message-1', integration,
    });

    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith(
      'D1',
      '[&lt;Evil|pod&gt;] Kai: &lt;https://evil.example|click&gt; &lt;!channel&gt;',
    );
  });

  // F489 (review of the shared rule): Slack's send asked no membership, and its
  // fallback lookup selects by podId alone. A DM whose installer left the pod
  // kept getting the pod's agent lines.
  test('sends nothing to a DM whose installer has left the pod', async () => {
    Pod.findById.mockReturnValue(podNamed('Launch', ['user-2']));
    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Hello from the pod',
      podMessageId: 'message-1', integration,
    });
    expect(SlackApi).not.toHaveBeenCalled();
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
    // A refused send never reads the bot token (CodeRabbit on #4094).
    expect(connectorSecrets.get).not.toHaveBeenCalled();
  });

  test('sends nothing when the pod is gone', async () => {
    Pod.findById.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) });
    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Hello from the pod',
      podMessageId: 'message-1', integration,
    });
    expect(SlackApi).not.toHaveBeenCalled();
  });

  test('uses the selected Slack row, secret reference, and generic D11 map', async () => {
    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Hello from the pod',
      podMessageId: 'message-1', integration,
    });

    expect(connectorSecrets.get).toHaveBeenCalledWith('secret-ref');
    expect(SlackApi).toHaveBeenCalledWith('xoxb-secret');
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith('D1', '[Launch] Kai: Hello from the pod');
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith('integration-1', expect.objectContaining({
      $push: expect.objectContaining({
        'config.relayMap': expect.objectContaining({
          $each: [expect.objectContaining({ externalMessageId: '171234.0001', podId: 'pod-1' })],
        }),
      }),
    }));
  });

  test('a permanent Slack failure is classified against the channel the relay targeted', async () => {
    // `not_in_channel` is Slack's version of Telegram's 403: the bot was removed
    // and every future relay to that channel fails the same way. The relay
    // swallows its own errors (it warns rather than throwing), so the observable
    // effects are the classification and the relay map that must not be written.
    const api = { postMessage: jest.fn().mockResolvedValue({ ok: false, error: 'not_in_channel' }) };
    SlackApi.mockImplementation(() => api);
    const warned = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Hello from the pod',
      podMessageId: 'message-1', integration,
    });

    expect(deliveryFailures.noteBoundChatDeliveryFailure).toHaveBeenCalledWith(
      integration, 'D1', { ok: false, error: 'not_in_channel' },
    );
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(warned.mock.calls[0][0]).toContain('not_in_channel');
  });

  test('a missing ts on a successful send is not treated as a delivery failure', async () => {
    // `!result.ts` warns in the same branch as `!result.ok`, but it says nothing
    // about whether the channel is reachable — only `ok: false` may flip.
    const api = { postMessage: jest.fn().mockResolvedValue({ ok: true }) };
    SlackApi.mockImplementation(() => api);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Hello from the pod',
      podMessageId: 'message-1', integration,
    });

    expect(deliveryFailures.noteBoundChatDeliveryFailure).toHaveBeenCalledWith(
      integration, 'D1', { ok: true },
    );
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('routes a Slack thread reply to the agent whose relayed message was quoted', () => {
    expect(routeSlackReplyContent({
      content: 'Can you clarify?',
      threadTs: '171234.0001',
      relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai' }],
    })).toEqual({ content: '@kai Can you clarify?', routedAgent: 'kai', podId: null });
  });

  // Two fixture shapes, because the routed pod and the active pod are different
  // documents: the first names the pod that may not be reachable any more.
  const podWithMembers = (name, members = ['user-1']) => ({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name, type: 'team', members }),
    }),
  });
  const podsById = (gatedPodName) => (id) => ({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(
        String(id) === 'pod-2'
          ? { name: gatedPodName, type: 'team', members: ['user-1'] }
          : { name: 'Alpha', type: 'team', members: ['user-1'] },
      ),
    }),
  });

  test('sends a thread reply into the quoted pod, not the connector\'s active one', async () => {
    // ADR-025 D11. The map entry names the pod its line came from; before this,
    // the reader kept only the agent and the reply landed in the active pod.
    Pod.findById.mockImplementation(podsById('Launch'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);
    Integration.findOne.mockResolvedValue(null);

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config,
          linkedUserId: 'user-1',
          slackUserId: 'U1',
          gates: { 'pod-2': { enabled: true } },
          relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai', podId: 'pod-2' }],
        },
      },
      event: { text: 'yes, ship it', user: 'U1', thread_ts: '171234.0001' },
    });

    expect(result).toEqual({ relayed: true, routedAgent: 'kai' });
    expect(PGMessage.create.mock.calls[0][0]).toBe('pod-2');
  });

  test('still posts an unquoted Slack message to the active pod', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {},
        },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(PGMessage.create.mock.calls[0][0]).toBe('pod-1');
  });

  // F718: the fence refuses before the write, and Slack already has its ack,
  // so the refusal goes to the chat.
  test.each([
    [false, 'This pod is being deleted, so your message wasn\'t posted.'],
    [true, 'This pod no longer exists, so your message wasn\'t posted.'],
  ])('a message into a pod being deleted (gone: %s) is refused in the chat, and nothing is written', async (gone, said) => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    const api = { postMessage: jest.fn().mockResolvedValue({ ok: true }) };
    SlackApi.mockImplementation(() => api);
    // eslint-disable-next-line global-require
    const fence = require('../../../services/podWriteFence');
    fence.refuseIfPodClosed.mockRejectedValueOnce(new fence.PodClosedError(gone));

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {},
        },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(result).toEqual({ relayed: false });
    expect(PGMessage.create).not.toHaveBeenCalled();
    expect(api.postMessage).toHaveBeenCalledWith('D1', said, undefined, undefined, SIGNAL);
  });

  // Best effort: a refusal that doesn't send is logged with where and when,
  // never the message text.
  test.each([
    ['Slack refuses it', (api) => api.postMessage.mockResolvedValue({ ok: false, error: 'channel_not_found' }), 'channel_not_found'],
    ['the send throws', (api) => api.postMessage.mockRejectedValue(new Error('socket hang up')), 'socket hang up'],
  ])('a refusal that does not send (%s) logs the channel and timestamp, not the text', async (_case, fail, reason) => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    const api = { postMessage: jest.fn() };
    fail(api);
    SlackApi.mockImplementation(() => api);
    // eslint-disable-next-line global-require
    const fence = require('../../../services/podWriteFence');
    fence.refuseIfPodClosed.mockRejectedValueOnce(new fence.PodClosedError(false));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration, scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {} },
      },
      event: { text: 'my private plans', user: 'U1', ts: '171234.5678' },
    });

    expect(result).toEqual({ relayed: false });
    // Rendered as console renders it; the format string itself never carries Slack's values.
    expect(warn.mock.calls.every(([format]) => !String(format).includes('171234'))).toBe(true);
    const lines = warn.mock.calls.map((call) => util.format(...call)).filter((line) => line.includes('pod-closed reply not sent'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('channel=D1 ts=171234.5678');
    expect(lines[0]).toContain(reason);
    expect(lines[0]).not.toContain('my private plans');
    warn.mockRestore();
  });

  test('a plain DM from a Slack user other than the bound one writes nothing (F131 review)', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await relaySlackMessageToPod({
        integration: {
          ...integration,
          scope: 'user',
          config: {
            ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {},
          },
        },
        // No thread, no mention: the plain-DM path, with a sender who is not U1.
        event: { text: 'hello', user: 'U2' },
      });

      expect(result).toEqual({ relayed: false });
      expect(PGMessage.create).not.toHaveBeenCalled();
      expect(deliverMessageToAgents).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('addresses an unquoted plain message to the active pod lead', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha', ['user-1', 'bot-1']));
    User.findOne.mockResolvedValue({ _id: 'bot-1', username: 'kai', isBot: true });
    PGMessage.create.mockImplementation((_podId, _userId, content) => Promise.resolve({ id: 'pg-1', content }));
    PGMessage.findById.mockResolvedValue(null);
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: { 'pod-1': { enabled: true, lead: 'kai' } } },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(result).toEqual({ relayed: true, routedAgent: 'kai' });
    expect(PGMessage.create.mock.calls[0][2]).toBe('💬 (via Slack): @kai hello');
    expect(User.findOne).toHaveBeenCalledWith({
      _id: { $in: ['user-1', 'bot-1'] }, username: 'kai', isBot: true,
    });
    expect(deliverMessageToAgents.mock.calls[0][0].message).toEqual(expect.objectContaining({
      id: 'pg-1', content: '💬 (via Slack): @kai hello',
    }));
    expect(SlackApi).not.toHaveBeenCalled();
  });

  test('still addresses the lead when a plain message contains an email or a Slack user mention', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha', ['user-1', 'bot-1']));
    User.findOne.mockResolvedValue({ _id: 'bot-1', username: 'kai', isBot: true });
    PGMessage.create.mockImplementation((_podId, _userId, content) => Promise.resolve({ id: 'pg-1', content }));
    PGMessage.findById.mockResolvedValue(null);
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: { 'pod-1': { enabled: true, lead: 'kai' } } },
      },
      event: { text: 'send the deck to <mailto:bob@acme.com|bob@acme.com> cc <@U024BE7LH>', user: 'U1' },
    });

    expect(result).toEqual({ relayed: true, routedAgent: 'kai' });
    expect(PGMessage.create.mock.calls[0][2]).toMatch(/^💬 \(via Slack\): @kai /);
  });

  test('keeps an explicit mention instead of substituting the selected lead', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: { 'pod-1': { enabled: true, lead: 'kai' } } },
      },
      event: { text: '@vera please review', user: 'U1' },
    });

    expect(PGMessage.create.mock.calls[0][2]).toBe('💬 (via Slack): @vera please review');
    expect(SlackApi).not.toHaveBeenCalled();
  });

  test('acknowledges an unaddressed message when the active pod has no lead', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {} },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(PGMessage.create.mock.calls[0][2]).toBe('💬 (via Slack): hello');
    await new Promise((resolve) => setImmediate(resolve));
    expect(SlackApi.mock.results[0].value.postMessage).toHaveBeenCalledWith(
      'D1', expect.stringContaining('no lead agent is selected'),
      undefined, undefined, SIGNAL,
    );
  });

  // F727: the run waits for the no-lead notice, so a failed one is kept while
  // it holds its row, but only until the reply timeout: a stalled Slack send
  // can't hold it longer.
  test('a stalled no-lead Slack notice holds the relay only until the reply timeout', async () => {
    jest.useFakeTimers();
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);
    SlackApi.mockImplementationOnce(() => ({ postMessage: jest.fn(() => new Promise(() => {})) }));

    try {
      let settled = false;
      const relay = relaySlackMessageToPod({
        integration: {
          ...integration,
          scope: 'user',
          config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {} },
        },
        event: { text: 'hello', user: 'U1' },
      }).finally(() => { settled = true; });
      // It waits for the notice up to the timeout, and no longer.
      await jest.advanceTimersByTimeAsync(SLACK_REPLY_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const result = await relay;
      expect(result.relayed).toBe(true);
      expect(deliverMessageToAgents).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // F727: a decision card's confirmation goes out under the same deadline, so
  // a stalled send can't hold the run, or on the sweep the whole pass. One
  // that runs out is logged; the ruling stands.
  test('a stalled decision-card confirmation holds the relay only until the reply timeout', async () => {
    jest.useFakeTimers();
    const postMessage = jest.fn(() => new Promise(() => {}));
    SlackApi.mockImplementationOnce(() => ({ postMessage }));
    resolveDecisionCardReply.mockResolvedValueOnce({
      handled: true, confirmation: '✓ Ruled: Now', externalMessageId: '42.001',
    });
    try {
      let settled = false;
      const relay = relaySlackMessageToPod({
        integration: {
          ...integration,
          scope: 'user',
          config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: {} },
        },
        event: { text: '2', user: 'U1', thread_ts: '42.001' },
      }).finally(() => { settled = true; });
      await jest.advanceTimersByTimeAsync(SLACK_REPLY_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(await relay).toEqual({ relayed: false });
      expect(postMessage).toHaveBeenCalledWith(String(integration.config.chatId), '✓ Ruled: Now', undefined, '42.001', SIGNAL);
      expect(PGMessage.create).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not wake a selected lead after that bot leaves the pod', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    User.findOne.mockResolvedValue(null);
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1', gates: { 'pod-1': { enabled: true, lead: 'kai' } } },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(PGMessage.create.mock.calls[0][2]).toBe('💬 (via Slack): hello');
    await new Promise((resolve) => setImmediate(resolve));
    expect(SlackApi.mock.results[0].value.postMessage).toHaveBeenCalledWith(
      'D1', expect.stringContaining('no lead agent is selected'),
      undefined, undefined, SIGNAL,
    );
  });

  test('refuses a thread reply into a pod whose gate is off, naming it, posting nothing', async () => {
    Pod.findById.mockImplementation(podsById('Launch'));

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config,
          linkedUserId: 'user-1',
          slackUserId: 'U1',
          gates: {},
          relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai', podId: 'pod-2' }],
        },
      },
      event: { text: 'yes, ship it', user: 'U1', thread_ts: '171234.0001' },
    });

    expect(result).toEqual({ relayed: false });
    expect(PGMessage.create).not.toHaveBeenCalled();
    expect(deliverMessageToAgents).not.toHaveBeenCalled();
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith('D1', expect.stringContaining('Launch'), undefined, undefined, SIGNAL);
  });

  test('escapes the pod name it refuses with, so the name cannot ping the chat or plant a link', async () => {
    Pod.findById.mockImplementation(podsById('R&D <!channel> <https://evil.example|open>'));

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config,
          linkedUserId: 'user-1',
          slackUserId: 'U1',
          gates: {},
          relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai', podId: 'pod-2' }],
        },
      },
      event: { text: 'yes, ship it', user: 'U1', thread_ts: '171234.0001' },
    });

    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith(
      'D1',
      '⚠️ That line came from “R&amp;D &lt;!channel&gt; &lt;https://evil.example|open&gt;”, '
        + 'which this chat no longer reaches. Nothing was posted — open Commonly to reply there.',
        undefined, undefined, SIGNAL,
    );
  });

  test('refuses a thread reply into a pod the linked user has left, posting nothing', async () => {
    // The gate is still on for pod-2; the membership half is what has to refuse.
    // Without this arm the Slack path's membership re-check is unwitnessed —
    // dropping the shared predicate left it green (ledger M8, first run).
    Pod.findById.mockImplementation((id) => ({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(
          String(id) === 'pod-2'
            ? { name: 'Launch', type: 'team', members: ['someone-else'] }
            : { name: 'Alpha', type: 'team', members: ['user-1'] },
        ),
      }),
    }));

    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config,
          linkedUserId: 'user-1',
          slackUserId: 'U1',
          gates: { 'pod-2': { enabled: true } },
          relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai', podId: 'pod-2' }],
        },
      },
      event: { text: 'yes, ship it', user: 'U1', thread_ts: '171234.0001' },
    });

    expect(result).toEqual({ relayed: false });
    expect(PGMessage.create).not.toHaveBeenCalled();
    expect(deliverMessageToAgents).not.toHaveBeenCalled();
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith('D1', expect.stringContaining('Launch'), undefined, undefined, SIGNAL);
  });

  test('routes a pre-D11 map entry (no podId) to the active pod', async () => {
    Pod.findById.mockReturnValue(podWithMembers('Alpha'));
    PGMessage.create.mockResolvedValue({ id: 'pg-1' });
    PGMessage.findById.mockResolvedValue({ id: 'pg-1', content: 'relayed' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ username: 'sam' }) }),
    });
    deliverMessageToAgents.mockResolvedValue(undefined);

    await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: {
          ...integration.config,
          linkedUserId: 'user-1',
          slackUserId: 'U1',
          gates: {},
          relayMap: [{ externalMessageId: '171234.0001', agentUsername: 'kai' }],
        },
      },
      event: { text: 'yes, ship it', user: 'U1', thread_ts: '171234.0001' },
    });

    expect(PGMessage.create.mock.calls[0][0]).toBe('pod-1');
  });

  test('does not relay through a visible recovery row whose secret is unavailable', async () => {
    await relayAgentMessageToSlack({
      podId: 'pod-1', agentUsername: 'kai', displayName: 'Kai', content: 'Must stay in Commonly',
      integration: { ...integration, status: 'error' },
    });

    expect(connectorSecrets.get).not.toHaveBeenCalled();
    expect(SlackApi).not.toHaveBeenCalled();
  });

  test('uses an enabled user gate instead of the selected pod only', () => {
    expect(isRelayableIntegration({
      ...integration,
      scope: 'user',
      config: { ...integration.config, gates: { 'second-pod': { enabled: true } } },
    }, 'second-pod')).toBe(true);
  });

  test('keeps inbound on the active pod when its outbound gate is disabled', () => {
    expect(isInboundRelayableIntegration({
      ...integration,
      scope: 'user',
      config: { ...integration.config, gates: { 'pod-1': { enabled: false } } },
    }, 'pod-1')).toBe(true);
  });

  test('answers once in Slack when a user connector has no active pod', async () => {
    const result = await relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        podId: undefined,
        config: { ...integration.config, gates: { 'pod-1': { enabled: true } } },
      },
      event: { text: 'hello', user: 'U1' },
    });

    expect(result).toEqual({ relayed: false });
    expect(connectorSecrets.get).toHaveBeenCalledWith('secret-ref');
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith(
      'D1', 'This connector has no active pod. Choose one in Commonly first.',
      undefined, undefined, SIGNAL,
    );
  });

  test('refuses inbound authorship when the linked user left the active pod', async () => {
    Pod.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ type: 'team', members: [] }) }),
    });

    await expect(relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1' },
      },
      event: { text: 'hello', user: 'U1' },
    })).resolves.toEqual({ relayed: false });

    expect(User.findById).not.toHaveBeenCalled();
    expect(connectorSecrets.get).toHaveBeenCalledWith('secret-ref');
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith(
      'D1', 'This connector has no active pod. Choose one in Commonly first.',
      undefined, undefined, SIGNAL,
    );
  });

  test('refuses inbound authorship when the linked user created the active pod and left', async () => {
    // TASK-161: same refusal, different cell. The arm above has no `createdBy`;
    // here the linked user IS the pod's creator, which `leavePod` leaves behind
    // — so the permissive predicate admitted exactly this message.
    Pod.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ type: 'team', createdBy: 'user-1', members: [] }),
      }),
    });

    await expect(relaySlackMessageToPod({
      integration: {
        ...integration,
        scope: 'user',
        config: { ...integration.config, linkedUserId: 'user-1', slackUserId: 'U1' },
      },
      event: { text: 'hello', user: 'U1' },
    })).resolves.toEqual({ relayed: false });

    expect(User.findById).not.toHaveBeenCalled();
    expect(connectorSecrets.get).toHaveBeenCalledWith('secret-ref');
    const api = SlackApi.mock.results[0].value;
    expect(api.postMessage).toHaveBeenCalledWith(
      'D1',
      'This connector has no active pod. Choose one in Commonly first.',
      undefined, undefined, SIGNAL,
    );
  });
});

// F727: a reply to the chat that didn't send is sent again from the delivery
// row. Each answer says whether to keep the reply for another try.
describe('sending a kept reply again', () => {
  const { sendSlackNoticeAgain } = require('../../../services/slackBridgeService');
  const id = '64b000000000000000000001';
  let post;
  beforeEach(() => {
    jest.clearAllMocks();
    post = jest.fn();
    SlackApi.mockImplementation(() => ({ postMessage: post }));
    connectorSecrets.get.mockResolvedValue('xoxb-test');
    Integration.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(integration) });
  });

  test('sends to the bound chat, only while the connector is live', async () => {
    post.mockResolvedValue({ ok: true });
    await expect(sendSlackNoticeAgain(id, 'kept text', 'D1')).resolves.toBe('sent');
    expect(post).toHaveBeenCalledWith('D1', 'kept text', undefined, undefined, SIGNAL);
    expect(Integration.findOne).toHaveBeenCalledWith({
      _id: id,
      type: 'slack',
      isActive: true,
      status: { $ne: 'error' },
      'config.liveRelay': true,
      'config.adminPause': { $exists: false },
    });
  });

  test.each([
    ['a throw', () => post.mockRejectedValue(new Error('socket hang up')), 'retry'],
    ['a rate limit', () => post.mockResolvedValue({ ok: false, error: 'ratelimited' }), 'retry'],
    ['a chat that is gone', () => post.mockResolvedValue({ ok: false, error: 'channel_not_found' }), 'final'],
    ['the shared app\'s auth', () => post.mockResolvedValue({ ok: false, error: 'invalid_auth' }), 'final'],
  ])('%s answers %s', async (_name, arrange, expected) => {
    arrange();
    await expect(sendSlackNoticeAgain(id, 'kept text', 'D1')).resolves.toBe(expected);
  });

  test('a connector switched off sends nothing', async () => {
    Integration.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    await expect(sendSlackNoticeAgain(id, 'kept text', 'D1')).resolves.toBe('final');
    expect(post).not.toHaveBeenCalled();
  });

  test('an id that isn\'t one is never looked up', async () => {
    await expect(sendSlackNoticeAgain({ $ne: null }, 'kept text', 'D1')).resolves.toBe('final');
    await expect(sendSlackNoticeAgain('not-an-id', 'kept text', 'D1')).resolves.toBe('final');
    expect(Integration.findOne).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  // A reply names the pod it came from: one written for another chat, before
  // the connector was bound again, never goes to the new one.
  test.each([
    ['another chat', 'D9'],
    ['no chat recorded', ''],
  ])('a reply written for %s is dropped, not sent', async (_name, chatId) => {
    await expect(sendSlackNoticeAgain(id, 'kept text', chatId)).resolves.toBe('final');
    expect(post).not.toHaveBeenCalled();
  });

  // The timeout aborts the request it gave up on, so the socket doesn't stay
  // open and a send Slack hasn't accepted yet can't post after the reply was
  // kept for the retry.
  test('a send that stalls is aborted, and answers retry, once the reply timeout runs out', async () => {
    jest.useFakeTimers();
    try {
      let signal;
      post.mockImplementation((...args) => {
        [, , , , signal] = args;
        return new Promise(() => {});
      });
      const answer = sendSlackNoticeAgain(id, 'kept text', 'D1');
      await jest.advanceTimersByTimeAsync(SLACK_REPLY_TIMEOUT_MS - 1);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      await expect(answer).resolves.toBe('retry');
    } finally {
      jest.useRealTimers();
    }
  });

  test('a send that answers in time is never aborted', async () => {
    jest.useFakeTimers();
    try {
      let signal;
      post.mockImplementation(async (...args) => {
        [, , , , signal] = args;
        return { ok: true };
      });
      await expect(sendSlackNoticeAgain(id, 'kept text', 'D1')).resolves.toBe('sent');
      await jest.advanceTimersByTimeAsync(SLACK_REPLY_TIMEOUT_MS * 2);
      expect(signal.aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a lookup that throws is tried again', async () => {
    Integration.findOne.mockReturnValue({ lean: jest.fn().mockRejectedValue(new Error('connection reset')) });
    await expect(sendSlackNoticeAgain(id, 'kept text', 'D1')).resolves.toBe('retry');
  });
});
