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
const { renderRowEn, storedKeyedFields } = require('../../utils/attentionTextEn');

// The keys, rendered with the shell's English catalog, read as the English the
// row stores beside them, so neither side can drift alone.
const expectEnParity = (row) => expect(renderRowEn(row)).toEqual(storedKeyedFields(row));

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
    expectEnParity(inserted());
  });

  // F721: a live PG row carries only user_id, so the title used to read the
  // person's handle while the Needs you chip beside it read their display name.
  // The author now resolves the way chat names them.
  const lastInsert = () => mockUpdateOne.mock.calls.at(-1)[1].$setOnInsert;
  const mention = (id, userId) => AttentionItemService.recordMentionedUsers({
    id, podId: 'pod-1', userId, content: '@sam please review',
  });
  const ada = { _id: 'owner', username: 'ada', displayName: 'Ada Lovelace', isBot: false };

  it('a mention from a person reads their display name, or their handle if they chose none', async () => {
    mockPodFindById.mockReturnValue(pod(['owner', 'sam']));
    mockUserFind.mockReturnValue(humans('owner', 'sam'));
    mockUserFindById.mockReturnValue(chain(ada));

    await mention(45, 'owner');
    expect(inserted()).toMatchObject({
      title: 'Ada Lovelace mentioned you', actorName: 'Ada Lovelace', actorUserId: 'owner',
      i18n: { title: { key: 'mentioned', params: { name: 'Ada Lovelace' } } },
    });
    expectEnParity(inserted());

    mockUserFindById.mockReturnValue(chain({ _id: 'owner', username: 'ada', isBot: false }));
    await mention(46, 'owner');
    expect(lastInsert()).toMatchObject({ title: 'ada mentioned you', actorName: 'ada' });
  });

  it('a mention from an agent reads its display name, and a populated author\'s handle isn\'t used', async () => {
    mockPodFindById.mockReturnValue(pod(['owner', 'sam']));
    mockUserFind.mockReturnValue(humans('owner', 'sam'));
    mockUserFindById.mockReturnValue(chain({
      _id: 'scout', username: 'openclaw-scout', displayName: 'ignored', isBot: true,
      botMetadata: { displayName: 'Scout' },
    }));

    await mention(47, 'scout');
    expect(inserted()).toMatchObject({ title: 'Scout mentioned you', actorName: 'Scout' });

    mockUserFindById.mockReturnValue(chain(ada));
    await mention(48, { _id: 'owner', username: 'ada' });
    expect(lastInsert()).toMatchObject({ title: 'Ada Lovelace mentioned you' });
  });

  // An author the server can't name is a sentence of its own, never the
  // English "Someone" stored as a name; a person really named Someone keeps it.
  it('a mention whose author can\'t be read is keyed as unnamed; one named Someone keeps the name', async () => {
    mockPodFindById.mockReturnValue(pod(['owner', 'sam']));
    mockUserFind.mockReturnValue(humans('owner', 'sam'));
    mockUserFindById.mockReturnValue({ select: () => ({ lean: async () => { throw new Error('lookup down'); } }) });

    await AttentionItemService.recordMentionedUsers({ id: 43, podId: 'pod-1', userId: 'owner', content: '@sam please review' });
    expect(inserted()).toMatchObject({ title: 'Someone mentioned you', i18n: { title: { key: 'mentionedUnnamed' } } });
    expect(inserted().i18n.title).not.toHaveProperty('params');
    expectEnParity(inserted());

    await AttentionItemService.recordMentionedUsers({ id: 44, podId: 'pod-1', userId: 'owner', username: 'Someone', content: '@sam please review' });
    expect(mockUpdateOne.mock.calls.at(-1)[1].$setOnInsert.i18n).toEqual({ title: { key: 'mentioned', params: { name: 'Someone' } } });
  });

  it('a [BLOCKED] post from an agent with no name to read is keyed as unnamed', async () => {
    mockPodFindById.mockReturnValue(pod(['creator', 'sam']));
    mockUserFind.mockReturnValue(humans('creator', 'sam'));
    mockUserFindById.mockReturnValue(chain({ _id: 'scout', isBot: true, botMetadata: { ownerUserId: 'sam' } }));

    await AttentionItemService.recordMentionedUsers({ id: 46, podId: 'pod-1', userId: 'scout', content: '[BLOCKED] I need the staging key.' });

    expect(inserted()).toMatchObject({ title: 'Someone is blocked', i18n: { title: { key: 'blockedUnnamed' } } });
    expectEnParity(inserted());
  });

  it('a [BLOCKED] post: the title is keyed with the agent name', async () => {
    mockPodFindById.mockReturnValue(pod(['creator', 'sam']));
    mockUserFind.mockReturnValue(humans('creator', 'sam'));
    mockUserFindById.mockReturnValue(chain({ _id: 'scout', username: 'scout', isBot: true, botMetadata: { displayName: 'Scout', ownerUserId: 'sam' } }));

    await AttentionItemService.recordMentionedUsers({ id: 45, podId: 'pod-1', userId: 'scout', content: '[BLOCKED] I need the staging key.' });

    expect(inserted().i18n).toEqual({ title: { key: 'blocked', params: { name: 'Scout' } } });
    expectEnParity(inserted());
  });

  // F721: the [BLOCKED] row names its agent the way chat does too, so an agent
  // with no display name in its metadata reads its account's display name.
  it('a [BLOCKED] post from an agent with only an account display name reads that name', async () => {
    mockPodFindById.mockReturnValue(pod(['creator', 'sam']));
    mockUserFind.mockReturnValue(humans('creator', 'sam'));
    mockUserFindById.mockReturnValue(chain({
      _id: 'scout', username: 'openclaw-scout', displayName: 'Scout Bot', isBot: true,
      botMetadata: { ownerUserId: 'sam' },
    }));

    await AttentionItemService.recordMentionedUsers({
      id: 49, podId: 'pod-1', userId: 'scout', content: '[BLOCKED] I need the staging key.',
    });

    expect(inserted()).toMatchObject({
      title: 'Scout Bot is blocked', actorName: 'Scout Bot',
      i18n: { title: { key: 'blocked', params: { name: 'Scout Bot' } } },
    });
  });

  it.each([
    ['named', { agentMetadata: { agentName: 'openclaw' } }, { key: 'approvalRequested', params: { name: 'openclaw' } }],
    ['unnamed', {}, { key: 'approvalRequestedUnnamed' }],
  ])('an approval (%s)', async (_label, extra, title) => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordApproval({ _id: 'a-1', podId: 'pod-1', content: 'needs repo scope', ...extra });

    expect(inserted().i18n).toEqual({ title });
    expectEnParity(inserted());
  });

  it.each([
    ['who asked and the agent', { requesterName: 'Ben', request: 'summarize' }, 'Nova',
      'Ben asked Nova', { key: 'runRequestAsked', params: { requester: 'Ben', agent: 'Nova' } }],
    // A missing name is a sentence of its own, never a nested word inside the
    // spacing a name needs ("有人 向 你的智能体").
    ['only the agent', { request: 'summarize' }, 'Nova',
      'Someone asked Nova', { key: 'runRequestAskedBySomeone', params: { agent: 'Nova' } }],
    ['only who asked', { requesterName: 'Ben', request: 'summarize' }, '',
      'Ben asked your agent', { key: 'runRequestAskedOfYourAgent', params: { requester: 'Ben' } }],
    ['neither name', { requesterName: '  ', request: 'summarize' }, '',
      'Someone asked your agent', { key: 'runRequestAskedUnnamed' }],
  ])('a held run request naming %s', async (_label, params, displayName, english, title) => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordActionApproval({
      _id: 'appr-5', podId: 'pod-1', ownerUserId: 'sam', actionType: 'run_request', params,
    }, displayName);

    expect(inserted().title).toBe(english);
    expect(inserted().i18n).toEqual({ title });
    expectEnParity(inserted());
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
    expectEnParity(inserted());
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
    expectEnParity(mockUpdateOne.mock.calls[1][1].$setOnInsert);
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
    expectEnParity(mockUpdateOne.mock.calls[1][1].$setOnInsert);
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
    expect(mockUpdateOne.mock.calls.at(-1)[1].$unset).toBeUndefined();
  });

  // Same day, same row: an agent renamed between two hits must not leave the
  // English naming one agent and the key another.
  it('a second spend-cap hit after a rename moves the title with its key', async () => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));
    const hit = (name) => ({
      podId: 'pod-1', podName: 'Ship room', sourceId: 'cap-1', recipientUserId: 'sam',
      title: `${name} stopped at its daily spend cap`,
      detail: `${name} stopped in Ship room at the daily spend cap of $0.25 set for it. `
        + 'An admin of this Commonly instance can raise the cap. It resets at midnight UTC.',
      i18n: {
        title: { key: 'spendCapStopped', params: { name } },
        detail: { key: 'spendCapStoppedDetail', params: { name, pod: 'Ship room', cap: '$0.25' } },
      },
    });

    await AttentionItemService.recordSpendCapHit(hit('Ledger'));
    await AttentionItemService.recordSpendCapHit(hit('Abacus'));

    const set = mockUpdateOne.mock.calls.at(-1)[1].$set;
    expect(set).toMatchObject({ title: 'Abacus stopped at its daily spend cap', i18n: hit('Abacus').i18n });
    expectEnParity(set);
  });

  // A row's key wins over its English in the shell, so a rewrite of the
  // English that brings no key must not leave the old key behind.
  it('a spend-cap hit or a stalled-connect reopen written without keys clears the row\'s old ones', async () => {
    mockPodFindById.mockReturnValue(pod(['sam']));
    mockUserFind.mockReturnValue(humans('sam'));

    await AttentionItemService.recordSpendCapHit({ podId: 'pod-1', sourceId: 'cap-1', recipientUserId: 'sam', title: 'T', detail: 'D' });
    const capUpdate = mockUpdateOne.mock.calls.at(-1)[1];
    expect(capUpdate.$set).not.toHaveProperty('i18n');
    expect(capUpdate.$unset).toEqual({ i18n: 1 });

    const stalled = (extra) => ({
      recipientUserId: 'sam', podId: 'pod-1', installationId: 'inst-1', episodeId: 'ep-2',
      tokenIssuedAt: new Date(), title: 'T', detail: 'D', ...extra,
    });
    mockUpdateOne.mockResolvedValueOnce({ matchedCount: 1 });
    await expect(AttentionItemService.recordStalledConnect(stalled())).resolves.toEqual({ recorded: true });
    expect(mockUpdateOne.mock.calls.at(-1)[1].$unset).toEqual({ resolvedAt: 1, resolvedBy: 1, i18n: 1 });

    const i18n = { title: { key: 'stalledConnect', params: { name: 'Rivet' } } };
    mockUpdateOne.mockResolvedValueOnce({ matchedCount: 1 });
    await AttentionItemService.recordStalledConnect(stalled({ i18n }));
    expect(mockUpdateOne.mock.calls.at(-1)[1]).toMatchObject({ $set: { i18n }, $unset: { resolvedAt: 1, resolvedBy: 1 } });
    expect(mockUpdateOne.mock.calls.at(-1)[1].$unset).not.toHaveProperty('i18n');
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
