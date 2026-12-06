const mockGetOpenQueue = jest.fn();
const mockHasEverHadAttention = jest.fn();
const mockPodFind = jest.fn();
const mockTaskFind = jest.fn();
const mockDecisionFind = jest.fn();
const mockDecisionCountDocuments = jest.fn();
const mockUserFind = jest.fn();

jest.mock('../../../models/Pod', () => ({ find: (...args) => mockPodFind(...args) }));
jest.mock('../../../models/User', () => ({ find: (...args) => mockUserFind(...args) }));
jest.mock('../../../models/Activity', () => ({}));
jest.mock('../../../models/Summary', () => ({}));
jest.mock('../../../models/Post', () => ({}));
jest.mock('../../../models/Task', () => ({ find: (...args) => mockTaskFind(...args) }));
jest.mock('../../../models/DecisionRequest', () => ({
  find: (...args) => mockDecisionFind(...args),
  countDocuments: (...args) => mockDecisionCountDocuments(...args),
}));
jest.mock('../../../services/attentionItemService', () => ({
  getOpenQueue: (...args) => mockGetOpenQueue(...args),
  hasEverHadAttention: (...args) => mockHasEverHadAttention(...args),
}));

const ActivityService = require('../../../services/activityService');
const chain = (value) => ({ select: () => ({ lean: async () => value }) });
const taskChain = (value) => ({
  select: () => ({ sort: () => ({ limit: () => ({ lean: async () => value }) }) }),
});
const decisionChain = (value) => ({
  sort: () => ({
    skip: () => ({
      limit: () => ({ lean: async () => value }),
    }),
  }),
});

describe('ActivityService.getDecisionQueue', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasEverHadAttention.mockResolvedValue(false);
  });

  it('reads the recipient-owned AttentionItem projection without a source-store fallback', async () => {
    const queue = { items: [{ id: '42', kind: 'mention' }], count: 1, composePodId: 'pod-1' };
    mockGetOpenQueue.mockResolvedValue(queue);

    await expect(ActivityService.getDecisionQueue('507f191e810c19729de860ea')).resolves.toBe(queue);
    expect(mockGetOpenQueue).toHaveBeenCalledWith('507f191e810c19729de860ea');
  });

  // ADR-037 §2: the shell shows only a card's allowed values, and a reason box.
  it('adds a decision card\'s allowed values and subject from the card itself', async () => {
    const decisionId = '6a1f00000000000000000d01';
    const queue = {
      items: [
        { id: decisionId, kind: 'decision', sourceType: 'decision_request', options: [{ label: 'Accept' }, { label: 'Refuse' }] },
        { id: '42', kind: 'mention', sourceType: 'message' },
      ],
      count: 2,
    };
    mockGetOpenQueue.mockResolvedValue(queue);
    mockDecisionFind.mockReturnValue(chain([{
      _id: decisionId,
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
      subject: { type: 'hand_back', id: 'r1', stage: 'plan' },
    }]));
    const result = await ActivityService.getDecisionQueue('507f191e810c19729de860ea');
    expect(mockDecisionFind).toHaveBeenCalledWith({ _id: { $in: [decisionId] } });
    expect(result.items[0]).toMatchObject({
      allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }],
      subject: { type: 'hand_back', id: 'r1', stage: 'plan' },
    });
    expect(result.items[1].allowedValues).toBeUndefined();
  });

  it('forwards scoped pagination to the queue projection', async () => {
    const queue = { items: [], count: 9, countsByPod: { 'pod-1': 9 }, remaining: 0 };
    mockGetOpenQueue.mockResolvedValue(queue);

    await expect(ActivityService.getDecisionQueue('507f191e810c19729de860ea', {
      podId: 'pod-1', limit: 50, offset: 0,
    })).resolves.toBe(queue);
    expect(mockGetOpenQueue).toHaveBeenCalledWith('507f191e810c19729de860ea', {
      podId: 'pod-1', limit: 50, offset: 0,
    });
  });

  const F645_POD_ID = '64b0000000000000000000b1';
  const F645_MEMBER_ID = '64b0000000000000000000b2';

  // F645: the Activity ruling line reads "Alex ruled", not the handle.
  it('names each ruler by display name and keeps the handle in by', async () => {
    mockPodFind.mockReturnValue(chain([{ _id: F645_POD_ID, name: 'Current', members: [F645_MEMBER_ID] }]));
    mockDecisionCountDocuments.mockResolvedValue(2);
    mockDecisionFind.mockReturnValue(decisionChain([
      {
        _id: 'decision-1', podId: F645_POD_ID, status: 'ruled', messageId: '42', agentName: 'scout',
        title: 'Choose', question: 'Which?', options: [],
        ruling: { value: 'B', byUserId: '64b000000000000000000001', byUsername: 'growth-t002-10160904a', messageId: '43' },
      },
      {
        _id: 'decision-2', podId: F645_POD_ID, status: 'ruled', messageId: '52', agentName: 'scout',
        title: 'Choose', question: 'Which?', options: [],
        ruling: { value: 'A', byUserId: '64b000000000000000000002', byUsername: 'gone-person', messageId: '53' },
      },
    ]));
    mockUserFind.mockReturnValue(chain([
      { _id: '64b000000000000000000001', username: 'growth-t002-10160904a', displayName: 'Alex' },
    ]));

    const history = await ActivityService.getDecisionHistory(F645_MEMBER_ID, { podId: F645_POD_ID });

    expect(history.items[0].ruling).toMatchObject({ by: 'growth-t002-10160904a', byName: 'Alex' });
    // A ruler who is gone falls back to the stored handle.
    expect(history.items[1].ruling).toMatchObject({ by: 'gone-person', byName: 'gone-person' });
    expect(mockUserFind).toHaveBeenCalledTimes(1);
  });

  it('reads settled decisions durably for a current pod member', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Current', createdBy: 'owner', members: ['member-1'],
    }]));
    mockDecisionCountDocuments.mockResolvedValue(1);
    mockDecisionFind.mockReturnValue(decisionChain([{
      _id: 'decision-1', podId: 'pod-1', status: 'ruled', messageId: '42',
      threadRootId: '40', agentName: 'scout', title: 'Choose a path', question: 'Which?',
      options: [{ label: 'A' }, { label: 'B' }],
      ruling: { value: 'B', byUsername: 'Sam', at: new Date('2026-09-07T00:00:00Z'), messageId: '43' },
      createdAt: new Date('2026-09-06T00:00:00Z'), updatedAt: new Date('2026-09-07T00:00:00Z'),
    }]));

    const history = await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1' });
    expect(history).toMatchObject({ count: 1, hasMore: false });
    expect(history.items).toEqual([expect.objectContaining({
      id: 'decision-1', kind: 'decision', podId: 'pod-1', messageId: '42',
      ruling: expect.objectContaining({ value: 'B', by: 'Sam', messageId: '43' }),
    })]);
    expect(mockPodFind).toHaveBeenCalledWith(expect.objectContaining({
      _id: 'pod-1', members: 'member-1',
    }));
    expect(mockDecisionFind).toHaveBeenCalledWith({
      podId: { $in: ['pod-1'] }, status: 'ruled', messageId: { $exists: true },
    });
    expect(mockDecisionCountDocuments).toHaveBeenCalledWith({
      podId: { $in: ['pod-1'] }, status: 'ruled', messageId: { $exists: true },
    });
  });

  // F711: a card withdrawn before anyone ruled (status `closed`, ADR-037 §2)
  // read as withdrawn live and vanished on reload, because history was
  // ruled-only. The thread asks for closed cards too; every other reader still
  // gets ruled cards only.
  it('adds closed cards only when asked, with no ruling and the time each closed', async () => {
    mockPodFind.mockReturnValue(chain([{ _id: 'pod-1', name: 'Current', members: ['member-1'] }]));
    mockDecisionCountDocuments.mockResolvedValue(1);
    const closedAt = new Date('2026-12-06T10:00:00Z');
    const sort = jest.fn();
    mockDecisionFind.mockImplementation(() => ({ sort: (...args) => { sort(...args); return decisionChain(rows).sort(); } }));
    const rows = [{
      _id: 'decision-2', podId: 'pod-1', status: 'closed', messageId: '44', threadRootId: '44',
      agentName: 'scout', title: 'Review the plan', question: 'Accept the plan?',
      options: [{ label: 'Accept' }, { label: 'Refuse' }],
      subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
      closedAt, createdAt: new Date('2026-12-06T09:00:00Z'), updatedAt: closedAt,
    }];

    const history = await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1', includeClosed: true });
    // Pages are stable: `_id` breaks ties between rows that share an updatedAt.
    expect(sort).toHaveBeenCalledWith({ updatedAt: -1, _id: -1 });
    const asked = { podId: { $in: ['pod-1'] }, status: { $in: ['ruled', 'closed'] }, messageId: { $exists: true } };
    expect(mockDecisionFind).toHaveBeenCalledWith(asked);
    expect(mockDecisionCountDocuments).toHaveBeenCalledWith(asked);
    expect(history.items).toEqual([expect.objectContaining({
      id: 'decision-2', status: 'closed', messageId: '44', ruling: null, closedAt,
      subject: { type: 'hand_back', id: 'hb-1', stage: 'plan' },
    })]);

    jest.clearAllMocks();
    mockPodFind.mockReturnValue(chain([{ _id: 'pod-1', name: 'Current', members: ['member-1'] }]));
    mockDecisionCountDocuments.mockResolvedValue(0);
    mockDecisionFind.mockReturnValue(decisionChain([]));
    await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1', includeClosed: 'yes' });
    expect(mockDecisionFind).toHaveBeenCalledWith(expect.objectContaining({ status: 'ruled' }));
  });

  // TASK-166. `createdBy` is who made the pod, not a standing membership, and
  // `leavePod` leaves it behind. Two witnesses: the query term, and the
  // in-process filter that re-checks the returned rows.
  it('reads settled history by membership only', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Current', createdBy: 'owner', members: ['member-1'],
    }]));

    await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1' });

    // TASK-170: the two dead spellings are gone; exact equality is the falsifier.
    expect(mockPodFind).toHaveBeenCalledWith({ _id: 'pod-1', members: 'member-1' });
  });

  it('does not admit a pod whose member is the legacy `{ userId }` shape', async () => {
    // The post-filter used to carry the same arm as the query term. Nothing in
    // the store has that shape (0 of 424 pods), and the selector no longer
    // returns it, so the filter must not be the one place that still admits it.
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Legacy', createdBy: 'creator-1', members: [{ userId: 'member-1' }],
    }]));

    await expect(ActivityService.getDecisionHistory('member-1', { podId: 'pod-1' }))
      .rejects.toThrow('Access denied');
    expect(mockDecisionFind).not.toHaveBeenCalled();
  });

  it('admits a pod whose member carries an `_id` (control for the arm above)', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Object id', createdBy: 'creator-1', members: [{ _id: 'member-1' }],
    }]));

    await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1' });

    expect(mockDecisionFind).toHaveBeenCalled();
  });

  it('refuses a creator who left the pod, although createdBy still names them', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Former', createdBy: 'creator-1', members: ['member-1'],
    }]));

    await expect(ActivityService.getDecisionHistory('creator-1', { podId: 'pod-1' }))
      .rejects.toThrow('Access denied');
    expect(mockDecisionFind).not.toHaveBeenCalled();
  });

  it('rejects settled history for a viewer outside the requested pod', async () => {
    mockPodFind.mockReturnValue(chain([]));

    await expect(ActivityService.getDecisionHistory('outsider-1', { podId: 'pod-1' }))
      .rejects.toThrow('Access denied');
    expect(mockDecisionFind).not.toHaveBeenCalled();
    expect(mockDecisionCountDocuments).not.toHaveBeenCalled();
  });

  it('bounds settled history to the loaded source message IDs when supplied', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Current', createdBy: 'owner', members: ['member-1'],
    }]));
    mockDecisionCountDocuments.mockResolvedValue(1);
    mockDecisionFind.mockReturnValue(decisionChain([{
      _id: 'decision-1', podId: 'pod-1', status: 'ruled', messageId: '42',
      title: 'Choose a path', question: 'Which?', options: [{ label: 'A' }, { label: 'B' }],
      ruling: { value: 'B', byUsername: 'Sam' },
    }]));

    const history = await ActivityService.getDecisionHistory('member-1', {
      podId: 'pod-1', messageIds: ['42', '42', '  '],
    });

    expect(history).toMatchObject({ count: 1, hasMore: false });
    expect(mockDecisionFind).toHaveBeenCalledWith({
      podId: { $in: ['pod-1'] }, status: 'ruled', messageId: { $in: ['42'] },
    });
    expect(mockDecisionCountDocuments).toHaveBeenCalledWith({
      podId: { $in: ['pod-1'] }, status: 'ruled', messageId: { $in: ['42'] },
    });
  });

  it('paginates settled decisions within the selected pod instead of global overflow', async () => {
    mockPodFind.mockReturnValue(chain([{
      _id: 'pod-1', name: 'Current', createdBy: 'owner', members: ['member-1'],
    }]));
    const rows = Array.from({ length: 51 }, (_, index) => ({
      _id: `decision-${index}`, podId: 'pod-1', status: 'ruled', messageId: String(index),
      title: `Decision ${index}`, question: 'Which?', options: [{ label: 'A' }, { label: 'B' }],
      ruling: { value: 'A', byUsername: 'Sam', messageId: `reply-${index}` },
    }));
    mockDecisionCountDocuments.mockResolvedValue(51);
    mockDecisionFind.mockReturnValue(decisionChain([rows[50]]));

    const history = await ActivityService.getDecisionHistory('member-1', { podId: 'pod-1', limit: 1, offset: 50 });
    expect(history).toMatchObject({ count: 51, remaining: 0, hasMore: false });
    expect(history.items).toEqual([expect.objectContaining({ id: 'decision-50', podId: 'pod-1' })]);
  });

  it('keeps the recap fallback scoped to the requested pod', async () => {
    mockPodFind.mockReturnValue(chain([{ _id: 'pod-1', name: 'Current pod' }]));
    mockTaskFind.mockReturnValue(taskChain([]));
    mockGetOpenQueue.mockResolvedValue({
      items: [
        { id: 'first', podId: 'pod-1', createdAt: new Date() },
        { id: 'other', podId: 'pod-2', createdAt: new Date() },
      ],
      count: 2,
      composePodId: null,
    });
    const feed = jest.spyOn(ActivityService, 'getUserFeed').mockResolvedValue({ activities: [] });

    const recap = await ActivityService.getRecap('507f191e810c19729de860ea', { podId: 'pod-1' });

    expect(recap.needsYou).toEqual([expect.objectContaining({ id: 'first' })]);
    feed.mockRestore();
  });
});
