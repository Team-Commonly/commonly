/**
 * Agent-authored decisions deliberately use normal chat replies as their
 * return transport. These tests pin the source provenance, exact value, and
 * the compare-and-set that prevents two browser tabs from waking the asker
 * with contradictory rulings.
 */

const mockDecision = {
  create: jest.fn(), findById: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn(),
};
jest.mock('../../../models/DecisionRequest', () => mockDecision);

const mockPod = { findById: jest.fn() };
// This suite mocks the pod model; the write fence's own cases run on real
// stores in accountDeletionSoloPods.test.js.
jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
jest.mock('../../../models/Pod', () => mockPod);

const mockUser = { findById: jest.fn(), find: jest.fn() };
jest.mock('../../../models/User', () => mockUser);

const mockPostMessage = jest.fn();
jest.mock('../../../services/agentMessageService', () => ({ postMessage: (...args) => mockPostMessage(...args) }));

const mockPGMessage = { create: jest.fn(), findById: jest.fn(), delete: jest.fn() };
jest.mock('../../../models/pg/Message', () => mockPGMessage);

const mockPGPod = { findById: jest.fn() };
jest.mock('../../../models/pg/Pod', () => mockPGPod);

const mockSyncPod = jest.fn();
jest.mock('../../../services/pgPodSyncService', () => ({ syncPodFromMongo: (...args) => mockSyncPod(...args) }));

const mockDeliver = jest.fn();
jest.mock('../../../services/messageAgentDeliveryService', () => ({ deliverMessageToAgents: (...args) => mockDeliver(...args) }));

const mockSettleWake = jest.fn();
jest.mock('../../../repositories/messageOwedWakeRepository', () => ({ settleWake: (...args) => mockSettleWake(...args) }));

const mockEnqueue = jest.fn();
jest.mock('../../../services/agentEventService', () => ({ enqueue: (...args) => mockEnqueue(...args) }));
// No earlier try told anyone.
jest.mock('../../../models/AgentEvent', () => ({ exists: async () => null }));

const mockRecordDecision = jest.fn();
const mockResolveAttention = jest.fn();
jest.mock('../../../services/attentionItemService', () => ({
  recordDecision: (...args) => mockRecordDecision(...args),
  resolve: (...args) => mockResolveAttention(...args),
}));

const mockEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));
jest.mock('../../../config/socket', () => ({ getIO: jest.fn(() => ({ to: mockTo })) }));

const mockResolveThreadRoot = jest.fn();
// The real shape check (parseThreadRootId) runs; only the PG-backed resolve is stubbed.
jest.mock('../../../services/threadRootResolver', () => ({
  ...jest.requireActual('../../../services/threadRootResolver'),
  resolveThreadRoot: (...args) => mockResolveThreadRoot(...args),
}));

const {
  requestDecision, chooseDecision, tellSavedAnswer, normalizeOptions, normalizeDecisionClass, DecisionRequestError,
} = require('../../../services/decisionRequestService');

const userChain = (user) => ({ select: () => ({ lean: async () => user }) });
const podChain = (pod) => ({ select: () => ({ lean: async () => pod }) });

const source = () => ({
  podId: 'pod-1', agentUserId: 'agent-user-1', agentName: 'release-agent', instanceId: 'seat-1',
  displayName: 'Release Agent', decisionClass: 'implementation', title: 'Choose the release train', question: 'Which rollout should I run?',
  options: [
    { label: 'Canary', description: 'Small cohort.', recommended: true },
    { label: 'Fast lane', description: 'Ship once green.' },
  ],
  threadRootId: '612', context: 'The branch is green.',
});

const pending = (overrides = {}) => ({
  _id: 'decision-1', podId: 'pod-1', agentUserId: 'agent-user-1', agentName: 'release-agent', instanceId: 'seat-1', decisionClass: 'implementation',
  title: 'Choose the release train', question: 'Which rollout should I run?',
  options: [{ label: 'Canary', recommended: true }, { label: 'Fast lane' }], status: 'pending',
  messageId: '700', threadRootId: '612', ...overrides,
});

describe('DecisionRequestService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPGPod.findById.mockResolvedValue({ id: 'pod-1' });
    mockSyncPod.mockResolvedValue({ id: 'pod-1' });
    mockPostMessage.mockResolvedValue({ success: true, message: { _id: '700' } });
    mockDecision.create.mockImplementation(async (row) => ({ ...row, _id: 'decision-1' }));
    mockResolveThreadRoot.mockResolvedValue(612);
    mockPGMessage.create.mockResolvedValue({ id: '901' });
    mockPGMessage.findById.mockResolvedValue({ id: '901', userId: { username: 'Sam' } });
    mockDeliver.mockResolvedValue({});
    mockEnqueue.mockResolvedValue({ _id: 'event-1' });
    mockRecordDecision.mockResolvedValue(undefined);
    mockResolveAttention.mockResolvedValue(undefined);
  });

  test('derives the asking agent from runtime input and posts a replyable source before queue visibility', async () => {
    const result = await requestDecision(source());

    expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'release-agent', instanceId: 'seat-1', podId: 'pod-1',
      // F644 (supersedes posting into the asked thread): the card a person
      // must answer always posts top-level, even when threadRootId is sent.
      threadRootId: null,
      threadIsDeliberate: true,
      metadata: { source: 'decision-request' },
      relayCard: {
        title: 'Choose the release train',
        question: 'Which rollout should I run?',
        options: [
          { label: 'Canary', description: 'Small cohort.', recommended: true },
          { label: 'Fast lane', description: 'Ship once green.' },
        ],
        context: 'The branch is green.',
      },
    }));
    expect(mockPostMessage.mock.calls[0][0].content).toContain('Choose the release train');
    expect(mockPostMessage.mock.calls[0][0].payload).toBeUndefined();
    expect(mockDecision.create).toHaveBeenCalledWith(expect.objectContaining({
      agentUserId: 'agent-user-1', agentName: 'release-agent', instanceId: 'seat-1', decisionClass: 'implementation',
      messageId: '700', status: 'pending',
    }));
    expect(mockDecision.create.mock.calls[0][0]).not.toHaveProperty('threadRootId');
    expect(result).toEqual({
      decisionId: 'decision-1',
      messageId: '700',
      threadRootId: '700',
      status: 'pending',
      warnings: [expect.objectContaining({ code: 'decision_card_top_level' })],
    });
    expect(result.warnings[0].message).toContain('not posted in thread 612');
    expect(result.warnings[0].message).toContain('post a one-line pointer to it there');
    expect(result.warnings[0].message).toContain('threadRootId 700');
  });

  test('a card sent without threadRootId posts top-level with no warning (F644)', async () => {
    const result = await requestDecision({ ...source(), threadRootId: undefined });
    expect(mockPostMessage.mock.calls[0][0]).toMatchObject({ threadRootId: null, threadIsDeliberate: true });
    expect(result).toEqual({ decisionId: 'decision-1', messageId: '700', threadRootId: '700', status: 'pending' });
  });

  test('a malformed threadRootId is still refused before anything posts (F644)', async () => {
    await expect(requestDecision({ ...source(), threadRootId: '9'.repeat(40) }))
      .rejects.toMatchObject({ status: 400 });
    expect(mockPostMessage).not.toHaveBeenCalled();
  });

  test.each(['not-a-message', '0', '-5', '12abc'])(
    'a threadRootId that is not a positive message id (%s) is refused before anything posts (F644)',
    async (threadRootId) => {
      await expect(requestDecision({ ...source(), threadRootId }))
        .rejects.toMatchObject({ status: 400, code: 'thread_root_invalid' });
      expect(mockPostMessage).not.toHaveBeenCalled();
      expect(mockDecision.create).not.toHaveBeenCalled();
    },
  );

  test('rejects malformed choices before it writes the source message', async () => {
    await expect(requestDecision({ ...source(), options: [{ label: 'Only choice' }] }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_options' });
    await expect(requestDecision({ ...source(), options: [{ label: 'Same' }, { label: 'same' }] }))
      .rejects.toMatchObject({ status: 400, code: 'duplicate_options' });
    await expect(requestDecision({ ...source(), options: [{ label: 'A', recommended: true }, { label: 'B', recommended: true }] }))
      .rejects.toMatchObject({ status: 400, code: 'multiple_recommended' });
    expect(mockPostMessage).not.toHaveBeenCalled();
  });

  test('normalizes only a valid 2–4 option shape', () => {
    expect(normalizeOptions([{ label: 'A' }, { label: 'B', description: 'why' }]))
      .toEqual([{ label: 'A' }, { label: 'B', description: 'why' }]);
    expect(() => normalizeOptions(Array.from({ length: 5 }, (_, index) => ({ label: `Choice ${index}` }))))
      .toThrow(DecisionRequestError);
  });

  test('requires an advisory decision class and rejects consent-shaped classes', async () => {
    expect(normalizeDecisionClass('strategy')).toBe('strategy');
    expect(() => normalizeDecisionClass('approval')).toThrow(DecisionRequestError);
    await expect(requestDecision({ ...source(), decisionClass: 'credential_use' }))
      .rejects.toMatchObject({ status: 400, code: 'invalid_decision_class' });
  });

  test('one human member posts an exact threaded ruling and queues one typed wake for the asking agent', async () => {
    const row = pending();
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce({
        ...row,
        status: 'ruled',
        ruling: {
          value: 'Hold for customer evidence',
          byUserId: 'human-1',
          byUsername: 'Sam',
          at: new Date('2026-09-06T08:00:00.000Z'),
          messageId: '901',
        },
      });

    const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Hold for customer evidence' });

    expect(result).toMatchObject({ status: 200, body: { ok: true, decision: { ruling: { value: 'Hold for customer evidence', by: 'Sam' } } } });
    expect(mockPGMessage.create).toHaveBeenCalledWith(
      'pod-1', 'human-1', 'Hold for customer evidence', 'text', '700', null, 612,
      null, null, null, false, null, null, { by: 'person', decisionId: 'decision-1' },
    );
    expect(mockResolveThreadRoot).toHaveBeenCalledWith({
      podId: 'pod-1', replyToMessageId: '700', threadRootId: '612',
    });
    expect(mockDeliver).toHaveBeenCalledWith(expect.objectContaining({
      podId: 'pod-1', podType: 'team', userId: 'human-1', replyToMessageId: '700',
      suppressImplicitReply: true,
      suppressImplicitReplyTarget: { agentName: 'release-agent', instanceId: 'seat-1' },
    }));
    expect(mockTo).toHaveBeenCalledWith('pod_pod-1');
    expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({
      pod_id: 'pod-1', replyTo: null,
    }));
    expect(mockDecision.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mockDecision.findOneAndUpdate.mock.calls[1][1].$set.ruling.value)
      .toBe('Hold for customer evidence');
    expect(mockEnqueue).toHaveBeenCalledWith({
      agentName: 'release-agent',
      instanceId: 'seat-1',
      podId: 'pod-1',
      type: 'decision.ruled',
      payload: {
        decisionId: 'decision-1',
        pick: 'Hold for customer evidence',
        ruledBy: { userId: 'human-1', username: 'Sam' },
        ruledAt: '2026-09-06T08:00:00.000Z',
        rulingMessageId: '901',
        podId: 'pod-1',
        title: 'Choose the release train',
        question: 'Which rollout should I run?',
        options: ['Canary', 'Fast lane'],
        pickIsOption: false,
        threadRootId: '612',
      },
      owedKey: 'message:901:ruling',
    });
    expect(mockSettleWake).toHaveBeenCalledWith('901');
    expect(mockEnqueue.mock.invocationCallOrder[0])
      .toBeGreaterThan(mockDecision.findOneAndUpdate.mock.invocationCallOrder[1]);
    expect(mockResolveAttention).toHaveBeenCalledWith('decision_request', 'decision-1');
  });

  test('the ruled wake carries a bounded title, question and option list, and says when the pick is a listed option', async () => {
    const row = pending({
      title: 'T'.repeat(400),
      question: 'Q'.repeat(5000),
      options: [
        { label: 'Canary' }, { label: 'L'.repeat(300) }, { label: 'Three' }, { label: 'Four' }, { label: 'Five' },
      ],
      threadRootId: undefined,
    });
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce({
        ...row,
        status: 'ruled',
        ruling: {
          value: 'canary', byUserId: 'human-1', byUsername: 'Sam',
          at: new Date('2026-09-06T08:00:00.000Z'), messageId: '901',
        },
      });

    await chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'canary' });

    const { payload } = mockEnqueue.mock.calls[0][0];
    expect(payload.title).toBe(`${'T'.repeat(159)}…`);
    expect(payload.question).toBe(`${'Q'.repeat(999)}…`);
    expect(payload.options).toEqual(['Canary', `${'L'.repeat(79)}…`, 'Three', 'Four']);
    expect(payload.pickIsOption).toBe(true);
    // No explicit thread root: the card message itself roots the thread.
    expect(payload.threadRootId).toBe('700');
    expect(payload).toMatchObject({ decisionId: 'decision-1', pick: 'canary', rulingMessageId: '901' });
  });

  test('the ruled wake never cuts an emoji in half at the question cap', async () => {
    // 998 chars, then a 2-unit emoji at units 998-999: a plain slice(0, 999) keeps a lone high surrogate.
    const row = pending({ question: `${'Q'.repeat(998)}\u{1F680}tail` });
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce({
        ...row,
        status: 'ruled',
        ruling: {
          value: 'Canary', byUserId: 'human-1', byUsername: 'Sam',
          at: new Date('2026-09-06T08:00:00.000Z'), messageId: '901',
        },
      });

    await chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Canary' });

    const { question } = mockEnqueue.mock.calls[0][0].payload;
    expect(question).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(question).toBe(`${'Q'.repeat(998)}…`);
  });

  test('a ruling whose wake cannot be queued stands, and its reply still owes the wake', async () => {
    const row = pending();
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce({
        ...row,
        status: 'ruled',
        ruling: {
          value: 'Canary', byUserId: 'human-1', byUsername: 'Sam',
          at: new Date('2026-09-06T08:00:00.000Z'), messageId: '901',
        },
      });
    mockEnqueue.mockRejectedValueOnce(new Error('queue unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Canary' }))
      .resolves.toMatchObject({ status: 200, body: { ok: true } });

    // Not sent as an ordinary reply: the same typed wake is sent again (F856).
    expect(mockDeliver).not.toHaveBeenCalled();
    expect(mockSettleWake).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  describe('a saved answer whose wake is sent again (F856)', () => {
    const message = { id: '901', content: 'Canary' };
    const ruled = (messageId = '901') => pending({
      status: 'ruled',
      ruling: {
        value: 'Canary', byUserId: 'human-1', byUsername: 'Sam', at: new Date('2026-09-06T08:00:00.000Z'), messageId,
      },
    });
    const tellAgain = (decision) => {
      mockDecision.findById.mockResolvedValue(decision);
      return tellSavedAnswer({ decisionId: 'decision-1', message, podType: 'team' });
    };

    test('sends the ruling when the answer decided the card', async () => {
      await expect(tellAgain(ruled())).resolves.toBe(true);
      expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
        type: 'decision.ruled', agentName: 'release-agent', owedKey: 'message:901:ruling',
        payload: expect.objectContaining({ pick: 'Canary', rulingMessageId: '901' }),
      }));
      expect(mockDeliver).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'human-1', podType: 'team', message, suppressImplicitReply: true, owed: { key: 'message:901', again: true },
      }));
      expect(mockSettleWake).toHaveBeenCalledWith('901');
    });

    test('is still owed while an agent the answer names is not told', async () => {
      mockDeliver.mockResolvedValue({ deliveryNotice: { code: 'AGENTS_NOT_TOLD_YET' } });
      await expect(tellAgain(ruled())).resolves.toBe(false);
      expect(mockDeliver).toHaveBeenCalledTimes(1);
      expect(mockSettleWake).not.toHaveBeenCalled();
    });

    test('waits while the card is being closed with it', async () => {
      const locked = (ms) => pending({ rulingLock: { token: 'lock', expiresAt: new Date(Date.now() + ms) } });
      await expect(tellAgain(locked(60_000))).resolves.toBe(false);
      await expect(tellAgain(locked(-1))).resolves.toBeNull();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    test.each([
      ['another answer decided the card', () => ruled('902')],
      ['the card was never closed', () => pending()],
      ['the card is gone', () => null],
    ])('goes out as an ordinary reply when %s', async (_name, decision) => {
      await expect(tellAgain(decision())).resolves.toBeNull();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });
  });

  test('keeps the ordinary reply wake when a reply that lost the card cannot be taken back', async () => {
    const row = pending();
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce(null);
    mockPGMessage.delete.mockRejectedValue(new Error('pg unavailable'));

    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Canary' }))
      .rejects.toMatchObject({ status: 409, code: 'ruling_finalize_conflict' });

    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockDeliver).toHaveBeenCalledWith(expect.objectContaining({
      podId: 'pod-1', podType: 'team', userId: 'human-1', replyToMessageId: '700',
    }));
    expect(mockDeliver.mock.calls[0][0]).not.toHaveProperty('suppressImplicitReply');
  });

  test('announces the stored reply if finalization rejects and store state is unreadable', async () => {
    const row = pending();
    mockDecision.findById
      .mockResolvedValueOnce(row)
      .mockRejectedValueOnce(new Error('mongo down'));
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockRejectedValueOnce(new Error('mongo write timeout'));

    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Canary' }))
      .rejects.toThrow('mongo write timeout');

    expect(mockPGMessage.delete).not.toHaveBeenCalled();
    expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({ id: '901' }));
  });

  test('completes cleanly if finalization rejects after the ruling already committed', async () => {
    const row = pending();
    const committed = pending({
      status: 'ruled',
      ruling: {
        value: 'Canary', byUserId: 'human-1', byUsername: 'Sam',
        at: new Date('2026-09-06T08:00:00.000Z'), messageId: '901',
      },
    });
    mockDecision.findById
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce(committed);
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-1', username: 'Sam', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1'], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockRejectedValueOnce(new Error('connection reset after write'));

    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-1', value: 'Canary' }))
      .resolves.toMatchObject({ status: 200, body: { ok: true } });

    expect(mockPGMessage.delete).not.toHaveBeenCalled();
    expect(mockEmit).toHaveBeenCalledWith('newMessage', expect.objectContaining({ id: '901' }));
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  test('a second tab sees the standing ruling and cannot create another wake', async () => {
    const ruled = pending({ status: 'ruled', ruling: { value: 'Canary', byUsername: 'Sam', at: new Date(), messageId: '901' } });
    mockDecision.findById.mockResolvedValue(ruled);
    // A pod member in a second tab (F645: the standing ruling is for members).
    mockUser.findById.mockReturnValue(userChain({ _id: 'human-2', username: 'lily', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: 'human-1', members: ['human-1', 'human-2'], type: 'team' }));
    const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: 'human-2', value: 'Fast lane' });
    expect(result).toMatchObject({ status: 409, body: { decision: { ruling: { value: 'Canary', by: 'Sam' } } } });
    expect(mockPGMessage.create).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  const F645_HUMAN_ID = '64b0000000000000000000a1';
  const F645_MEMBER_ID = '64b0000000000000000000a2';
  const F645_OUTSIDER_ID = '64b0000000000000000000a3';

  // F645: people read the ruler's display name; `by` stays the handle the wake carries.
  test('a ruling names its ruler by display name, keeping the handle in by', async () => {
    const row = pending();
    mockDecision.findById.mockResolvedValue(row);
    mockUser.findById.mockReturnValue(userChain({
      _id: F645_HUMAN_ID, username: 'growth-t002-10160904a', displayName: 'Alex', isBot: false,
    }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: F645_HUMAN_ID, members: [F645_HUMAN_ID], type: 'team' }));
    mockDecision.findOneAndUpdate
      .mockResolvedValueOnce({ ...row, rulingLock: { token: 'lock' } })
      .mockResolvedValueOnce({
        ...row,
        status: 'ruled',
        ruling: {
          value: 'Canary', byUserId: F645_HUMAN_ID, byUsername: 'growth-t002-10160904a',
          at: new Date('2026-09-06T08:00:00.000Z'), messageId: '901',
        },
      });

    const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: F645_HUMAN_ID, value: 'Canary' });

    expect(result.body.decision.ruling).toMatchObject({ by: 'growth-t002-10160904a', byName: 'Alex' });
    expect(mockEnqueue.mock.calls[0][0].payload.ruledBy).toEqual({ userId: F645_HUMAN_ID, username: 'growth-t002-10160904a' });
  });

  test('a standing ruling read by someone else names its ruler by display name', async () => {
    const ruled = pending({
      status: 'ruled',
      ruling: {
        value: 'Canary', byUserId: '64b000000000000000000001', byUsername: 'growth-t002-10160904a', at: new Date(), messageId: '901',
      },
    });
    mockDecision.findById.mockResolvedValue(ruled);
    mockUser.findById.mockReturnValue(userChain({ _id: F645_MEMBER_ID, username: 'lily', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: F645_HUMAN_ID, members: [F645_HUMAN_ID, F645_MEMBER_ID], type: 'team' }));
    mockUser.find.mockReturnValue({ select: () => ({ lean: async () => [
      { _id: '64b000000000000000000001', username: 'growth-t002-10160904a', displayName: 'Alex' },
    ] }) });
    const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: F645_MEMBER_ID, value: 'Fast lane' });
    expect(result).toMatchObject({
      status: 409,
      body: { decision: { ruling: { by: 'growth-t002-10160904a', byName: 'Alex' } } },
    });
  });

  test('a non-member asking about a ruled card learns nothing about the ruling or its ruler', async () => {
    const ruled = pending({
      status: 'ruled',
      ruling: {
        value: 'Canary', byUserId: '64b000000000000000000001', byUsername: 'growth-t002-10160904a', at: new Date(), messageId: '901',
      },
    });
    mockDecision.findById.mockResolvedValue(ruled);
    mockUser.findById.mockReturnValue(userChain({ _id: F645_OUTSIDER_ID, username: 'outsider', isBot: false }));
    mockPod.findById.mockImplementation(() => podChain({ createdBy: F645_HUMAN_ID, members: [F645_HUMAN_ID], type: 'team' }));
    const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: F645_OUTSIDER_ID, value: 'Fast lane' });
    expect(result).toEqual({ status: 403, body: { error: 'Only human pod members can rule on this decision' } });
    expect(JSON.stringify(result)).not.toMatch(/growth-t002|Alex|Canary/);
    expect(mockUser.find).not.toHaveBeenCalled();
  });

  test('refuses a bot caller before it reads pod membership or claims the decision', async () => {
    mockDecision.findById.mockResolvedValue(pending());
    mockUser.findById.mockReturnValue(userChain({ _id: 'bot-1', username: 'bot', isBot: true }));
    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'bot-1', value: 'Canary' }))
      .resolves.toEqual({ status: 403, body: { error: 'Only a human can rule on this decision' } });
    expect(mockPod.findById).not.toHaveBeenCalled();
    expect(mockDecision.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('refuses a non-member caller before claiming the decision', async () => {
    mockDecision.findById.mockResolvedValue(pending());
    mockUser.findById.mockReturnValue(userChain({ _id: 'stranger', username: 'Stranger', isBot: false }));
    mockPod.findById.mockReturnValue(podChain({ createdBy: 'owner', members: ['member'], type: 'team' }));
    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'stranger', value: 'Canary' }))
      .resolves.toEqual({ status: 403, body: { error: 'Only human pod members can rule on this decision' } });
    expect(mockDecision.findOneAndUpdate).not.toHaveBeenCalled();
  });

  // TASK-166: `createdBy` is who made the pod, not a standing membership. A
  // creator who has left the room must not rule on its decision cards — the
  // gate is reached from `routes/activity.ts` under plain `auth`, which bot
  // and human tokens both satisfy, so this is the reachable population and not
  // a hypothetical one.
  test('refuses a creator who left the pod before claiming the decision', async () => {
    mockDecision.findById.mockResolvedValue(pending());
    mockUser.findById.mockReturnValue(userChain({ _id: 'creator-1', username: 'Former owner', isBot: false }));
    mockPod.findById.mockReturnValue(podChain({ createdBy: 'creator-1', members: ['member'], type: 'team' }));
    await expect(chooseDecision({ decisionId: 'decision-1', callerUserId: 'creator-1', value: 'Canary' }))
      .resolves.toEqual({ status: 403, body: { error: 'Only human pod members can rule on this decision' } });
    expect(mockDecision.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockPGMessage.create).not.toHaveBeenCalled();
  });

  describe('named deciders', () => {
    const SAM = 'a'.repeat(24);
    const LILY = 'b'.repeat(24);
    const BOT = 'c'.repeat(24);
    const OUTSIDER = 'd'.repeat(24);
    const people = [
      { _id: SAM, username: 'sam', isBot: false },
      { _id: LILY, username: 'lily', isBot: false },
      { _id: BOT, username: 'helper-bot', isBot: true },
      { _id: OUTSIDER, username: 'outsider', isBot: false },
    ];
    beforeEach(() => {
      mockPod.findById.mockImplementation(() => podChain({ members: [SAM, LILY, BOT], type: 'team' }));
      mockUser.find.mockImplementation(({ _id: { $in: ids } }) => ({
        select: () => ({ lean: async () => people.filter((person) => ids.includes(person._id)) }),
      }));
    });

    test('stores them, names them in the card, and returns them', async () => {
      const result = await requestDecision({ ...source(), deciderUserIds: [LILY, SAM, LILY] });
      expect(mockPostMessage.mock.calls[0][0].content).toContain('For @lily, @sam');
      expect(mockDecision.create).toHaveBeenCalledWith(expect.objectContaining({
        deciders: [{ userId: LILY, username: 'lily' }, { userId: SAM, username: 'sam' }],
      }));
      expect(result.deciders).toHaveLength(2);
    });

    // F593: the decision-fork cue tells an agent to include the person's real
    // @handle, so the question often opens with it. The For line then repeated
    // it ("For @b @b Should …" in a staging walk). A decider the question
    // already names is left out of the For line; one it doesn't name stays.
    test('the For line leaves out a decider the question already @mentions', async () => {
      await requestDecision({ ...source(), question: '@Lily should the report use a table?', deciderUserIds: [LILY, SAM] });
      const content = mockPostMessage.mock.calls[0][0].content;
      expect(content).toContain('For @sam');
      expect(content).not.toContain('@lily, ');
      expect(content.match(/@lily/gi)).toHaveLength(1);
    });

    test('the For line goes away when the question names every decider', async () => {
      await requestDecision({ ...source(), question: '@lily which one?', deciderUserIds: [LILY] });
      const content = mockPostMessage.mock.calls[0][0].content;
      expect(content).not.toContain('For ');
      expect(content.match(/@lily/g)).toHaveLength(1);
    });

    test('a mention that ends a sentence still counts, and an email address does not', async () => {
      await requestDecision({ ...source(), question: 'Which layout, ask @lily.', deciderUserIds: [LILY] });
      expect(mockPostMessage.mock.calls[0][0].content.match(/@lily/g)).toHaveLength(1);
      mockPostMessage.mockClear();
      await requestDecision({ ...source(), question: 'Mail me at sam@lily.com about it', deciderUserIds: [LILY] });
      expect(mockPostMessage.mock.calls[0][0].content).toContain('For @lily');
    });

    test('a longer handle that starts with a decider\'s name does not count as naming them', async () => {
      await requestDecision({ ...source(), question: '@lily-bot which one?', deciderUserIds: [LILY] });
      expect(mockPostMessage.mock.calls[0][0].content).toContain('For @lily');
    });

    test.each([
      ['an agent', [BOT]],
      ['someone outside the pod', [OUTSIDER]],
      ['an unknown id', ['e'.repeat(24)]],
    ])('refuses %s before posting anything', async (_label, ids) => {
      await expect(requestDecision({ ...source(), deciderUserIds: ids }))
        .rejects.toMatchObject({ status: 400, code: 'decider_not_member' });
      expect(mockPostMessage).not.toHaveBeenCalled();
      expect(mockDecision.create).not.toHaveBeenCalled();
    });

    test.each([
      ['an empty list', []],
      ['six people', [SAM, LILY, BOT, OUTSIDER, 'e'.repeat(24), 'f'.repeat(24)]],
      ['a username', ['sam']],
      ['a single id string', SAM],
      ['an operator object', [{ $ne: null }]],
    ])('refuses %s as deciderUserIds', async (_label, value) => {
      await expect(requestDecision({ ...source(), deciderUserIds: value }))
        .rejects.toMatchObject({ status: 400, code: 'invalid_deciderUserIds' });
      expect(mockPostMessage).not.toHaveBeenCalled();
      expect(mockDecision.create).not.toHaveBeenCalled();
    });

    test('six copies of one id name one decider', async () => {
      const result = await requestDecision({ ...source(), deciderUserIds: Array(6).fill(LILY) });
      expect(result.deciders).toEqual([{ userId: LILY, username: 'lily' }]);
    });

    test('a member who is not a decider cannot rule, and no lock is taken', async () => {
      mockDecision.findById.mockResolvedValue(pending({ deciders: [{ userId: LILY, username: 'lily' }] }));
      mockUser.findById.mockReturnValue(userChain({ _id: SAM, username: 'sam', isBot: false }));
      const result = await chooseDecision({ decisionId: 'decision-1', callerUserId: SAM, value: 'Canary' });
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('not_a_decider');
      expect(result.body.decision.deciders).toEqual([{ userId: LILY, username: 'lily' }]);
      expect(mockDecision.findOneAndUpdate).not.toHaveBeenCalled();
      expect(mockPGMessage.create).not.toHaveBeenCalled();
    });

    test('a named decider reaches the lock', async () => {
      mockDecision.findById.mockResolvedValue(pending({ deciders: [{ userId: LILY, username: 'lily' }] }));
      mockUser.findById.mockReturnValue(userChain({ _id: LILY, username: 'lily', isBot: false }));
      mockDecision.findOneAndUpdate.mockResolvedValue(null);
      await chooseDecision({ decisionId: 'decision-1', callerUserId: LILY, value: 'Canary' });
      expect(mockDecision.findOneAndUpdate).toHaveBeenCalled();
    });

    test('once every named decider has left, any human member can rule', async () => {
      mockPod.findById.mockImplementation(() => podChain({ members: [SAM, BOT], type: 'team' }));
      mockDecision.findById.mockResolvedValue(pending({ deciders: [{ userId: LILY, username: 'lily' }] }));
      mockUser.findById.mockReturnValue(userChain({ _id: SAM, username: 'sam', isBot: false }));
      mockDecision.findOneAndUpdate.mockResolvedValue(null);
      await chooseDecision({ decisionId: 'decision-1', callerUserId: SAM, value: 'Canary' });
      expect(mockDecision.findOneAndUpdate).toHaveBeenCalled();
    });

    test('the relay card carries the deciders, so a bridge can skip the others', async () => {
      await requestDecision({ ...source(), deciderUserIds: [LILY] });
      expect(mockPostMessage.mock.calls[0][0].relayCard.deciders).toEqual([{ userId: LILY, username: 'lily' }]);
    });
  });
});
