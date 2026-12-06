const mockUpdateOne = jest.fn();
const mockUpdateMany = jest.fn();
const mockFind = jest.fn();
const mockExists = jest.fn();
const mockPodFindById = jest.fn();
const mockPodFind = jest.fn();
const mockUserFind = jest.fn();

jest.mock('../../../models/AttentionItem', () => ({ updateOne: mockUpdateOne, updateMany: mockUpdateMany, find: mockFind, exists: mockExists }));
jest.mock('../../../models/Pod', () => ({ findById: mockPodFindById, find: mockPodFind }));
const mockTaskFind = jest.fn();
jest.mock('../../../models/Task', () => ({ find: mockTaskFind }));
const mockUserFindById = jest.fn();
jest.mock('../../../models/User', () => ({ find: mockUserFind, findById: mockUserFindById }));
const mockInstallationFindOne = jest.fn();
jest.mock('../../../models/AgentRegistry', () => ({ AgentInstallation: { findOne: mockInstallationFindOne } }));
const mockSendNeedsYouEmail = jest.fn().mockResolvedValue(undefined);
jest.mock('../../../services/needsYouEmailService', () => ({ sendNeedsYouEmail: mockSendNeedsYouEmail }));
const mockMongoMessageFindById = jest.fn();
const mockMongoMessageExists = jest.fn();
jest.mock('../../../models/Message', () => ({ findById: mockMongoMessageFindById, exists: mockMongoMessageExists }));
const mockPgMessageFindById = jest.fn();
const mockPgMessageHasReplyByUserAfter = jest.fn();
jest.mock('../../../models/pg/Message', () => ({
  findById: mockPgMessageFindById,
  hasReplyByUserAfter: mockPgMessageHasReplyByUserAfter,
}));

const mockDecisionFindById = jest.fn();
jest.mock('../../../models/DecisionRequest', () => ({ findById: mockDecisionFindById }));
const mockLiveClaims = jest.fn();
jest.mock('../../../services/messageClaimService', () => ({ liveClaimsHeldBy: (...args) => mockLiveClaims(...args) }));

const chain = (value) => ({ select: () => ({ lean: async () => value }) });
const AttentionItemService = require('../../../services/attentionItemService');

// F704: text the server writes into a row also goes in as a key and params,
// so the viewer's shell renders it in their language. The English stays for
// the email and older clients; the agent's or person's own words get no key.
describe('attention rows carry their server-written text as keys (F704)', () => {
  const pod = (members) => chain({ _id: 'pod-1', name: 'Ship room', createdBy: members[0], members });
  const humans = (...names) => chain(names.map((name) => ({ _id: name, username: name, isBot: false })));
  const inserted = () => mockUpdateOne.mock.calls[0][1].$setOnInsert;

  beforeEach(() => {
    jest.clearAllMocks();
    mockInstallationFindOne.mockReturnValue(chain(null));
    mockDecisionFindById.mockReturnValue(chain(null));
    mockUpdateOne.mockResolvedValue({ modifiedCount: 1 });
    mockUpdateMany.mockResolvedValue({ modifiedCount: 1 });
    mockLiveClaims.mockResolvedValue([]);
  });

  it('a mention: the title is keyed, the message itself is not', async () => {
    mockPodFindById.mockReturnValue(pod(['owner', 'sam']));
    mockUserFind.mockReturnValue(humans('owner', 'sam'));

    await AttentionItemService.recordMentionedUsers({ id: 42, podId: 'pod-1', userId: 'owner', username: 'Ada', content: '@sam please review' });

    expect(inserted()).toMatchObject({ title: 'Ada mentioned you', i18n: { title: { key: 'mentioned', params: { name: 'Ada' } } } });
    expect(inserted().i18n.detail).toBeUndefined();
  });

  it('a [BLOCKED] post: the title is keyed with the agent name', async () => {
    mockPodFindById.mockReturnValue(pod(['creator', 'sam']));
    mockUserFind.mockReturnValue(humans('creator', 'sam'));
    mockUserFindById.mockReturnValue(chain({ _id: 'scout', username: 'scout', isBot: true, botMetadata: { displayName: 'Scout', ownerUserId: 'sam' } }));

    await AttentionItemService.recordMentionedUsers({ id: 45, podId: 'pod-1', userId: 'scout', content: '[BLOCKED] I need the staging key.' });

    expect(inserted().i18n).toEqual({ title: { key: 'blocked', params: { name: 'Scout' } } });
  });

  it.each([
    ['named', { agentMetadata: { agentName: 'openclaw' } }, { key: 'approvalRequested', params: { name: 'openclaw' } }],
    ['unnamed', {}, { key: 'approvalRequestedUnnamed' }],
  ])('an approval (%s)', async (_label, extra, title) => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordApproval({ _id: 'a-1', podId: 'pod-1', content: 'needs repo scope', ...extra });

    expect(inserted().i18n).toEqual({ title });
  });

  it.each([
    ['who asked and the agent', { requesterName: 'Ben', request: 'summarize' }, 'Nova',
      'Ben asked Nova', { key: 'runRequestAsked', params: { requester: 'Ben', agent: 'Nova' } }],
    ['neither name', { request: 'summarize' }, '',
      'Someone asked your agent', { key: 'runRequestAsked', params: { requester: { key: 'someone' }, agent: { key: 'yourAgent' } } }],
  ])('a held run request naming %s', async (_label, params, displayName, english, title) => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordActionApproval({
      _id: 'appr-5', podId: 'pod-1', ownerUserId: 'sam', actionType: 'run_request', params,
    }, displayName);

    expect(inserted()).toMatchObject({ title: english, i18n: { title } });
  });

  it.each([
    ['named', 'Scout', { key: 'approvalRequested', params: { name: 'Scout' } }],
    ['unnamed', '', { key: 'approvalRequestedUnnamed' }],
  ])('an action proposal (%s)', async (_label, displayName, title) => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordActionApproval({
      _id: 'appr-4', podId: 'pod-1', ownerUserId: 'sam', actionType: 'create_pod', summary: 'May I open a pod?',
    }, displayName);

    expect(inserted().i18n).toEqual({ title });
  });

  it('a decision keeps the agent\'s own title unkeyed, and keys only the fallback', async () => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordDecision({ _id: 'd-1', podId: 'pod-1', title: 'Which release?', options: [{ label: 'Now' }] });
    await AttentionItemService.recordDecision({ _id: 'd-2', podId: 'pod-1', options: [{ label: 'Now' }] });

    expect(mockUpdateOne.mock.calls[0][1].$setOnInsert.i18n).toBeUndefined();
    expect(mockUpdateOne.mock.calls[1][1].$setOnInsert).toMatchObject({
      title: 'Decision requested', i18n: { title: { key: 'decisionRequested' } },
    });
  });

  it('a task keeps its own title unkeyed, and keys only the fallback', async () => {
    mockPodFindById.mockReturnValue(pod(['owner']));
    mockUserFind.mockReturnValue(humans('owner'));
    const task = (extra) => ({
      _id: 'task-1', podId: 'pod-1', status: 'blocked', updates: [{ _id: `u-${Math.random()}`, text: 'Blocked upstream.' }], ...extra,
    });

    await AttentionItemService.recordTaskAttention(task({ title: 'Choose a deploy shape' }), { includeBlocked: true });
    await AttentionItemService.recordTaskAttention(task({}), { includeBlocked: true });

    expect(mockUpdateOne.mock.calls[0][1].$setOnInsert.i18n).toBeUndefined();
    expect(mockUpdateOne.mock.calls[1][1].$setOnInsert).toMatchObject({
      title: 'Task needs attention', i18n: { title: { key: 'taskNeedsAttention' } },
    });
  });

  it('the hand-back overdue, drift and spend-cap writers store the keys their caller passes', async () => {
    const i18n = { title: { key: 'spendCapStopped', params: { name: 'Ledger' } } };
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordHandBackOverdue({ podId: 'pod-1', sourceId: 'hb:plan', recipientUserId: 'sam', title: 'T', detail: 'D', i18n });
    await AttentionItemService.recordHostedMcpDrift({ podId: 'pod-1', sourceId: 'drift-1', recipientUserId: 'sam', title: 'T', detail: 'D', i18n });
    await AttentionItemService.recordSpendCapHit({ podId: 'pod-1', sourceId: 'cap-1', recipientUserId: 'sam', title: 'T', detail: 'D', i18n });

    expect(mockUpdateOne.mock.calls.filter(([, update]) => update.$setOnInsert).map(([, update]) => update.$setOnInsert.i18n))
      .toEqual([i18n, i18n, i18n]);
    // A later hit in another pod rewrites the detail, so its key moves with it.
    expect(mockUpdateOne.mock.calls.at(-1)[1].$set.i18n).toEqual(i18n);
  });

  it('the queue serves the keys with the row, and nothing for a row written before them', async () => {
    const i18n = { title: { key: 'blocked', params: { name: 'Scout' } } };
    mockFind.mockReturnValue({ sort: () => ({ lean: async () => [
      { _id: 'attention-1', recipientUserId: '507f191e810c19729de860ea', podId: 'pod-1', kind: 'blocked', source: { type: 'message', id: '41' }, title: 'Scout is blocked', i18n, createdAt: new Date() },
      { _id: 'attention-2', recipientUserId: '507f191e810c19729de860ea', podId: 'pod-1', kind: 'blocked', source: { type: 'message', id: '40' }, title: 'Rivet is blocked', createdAt: new Date() },
    ] }) });
    mockPodFind.mockReturnValue(chain([{ _id: 'pod-1', name: 'Current', createdBy: '507f191e810c19729de860ea', members: ['507f191e810c19729de860ea'] }]));

    const queue = await AttentionItemService.getOpenQueue('507f191e810c19729de860ea');

    expect(queue.items.find((item) => item.id === '41').i18n).toEqual(i18n);
    expect(queue.items.find((item) => item.id === '40')).not.toHaveProperty('i18n');
  });
});
