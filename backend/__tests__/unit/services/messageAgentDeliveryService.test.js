jest.mock('../../../services/agentMentionService', () => ({
  isAutoRoutedDmPod: jest.fn(),
  enqueueDmEvent: jest.fn(),
  enqueueMentions: jest.fn(),
}));

jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { countDocuments: jest.fn() },
}));
jest.mock('../../../services/mentionNonMemberNoticeService', () => ({
  findNonMemberMentionNotices: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../../services/agentRoomCloseService', () => ({ reopenIfClosed: jest.fn().mockResolvedValue(undefined) }));

const AgentMentionService = require('../../../services/agentMentionService');
const { findNonMemberMentionNotices } = require('../../../services/mentionNonMemberNoticeService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const {
  authorUsername,
  deliverMessageToAgents,
} = require('../../../services/messageAgentDeliveryService');

describe('messageAgentDeliveryService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(false);
    AgentMentionService.enqueueMentions.mockResolvedValue({
      enqueued: [{ installationId: 'mention-1' }],
      implicit: ['recorder'],
      woken: ['guide'],
    });
    AgentInstallation.countDocuments.mockResolvedValue(2);
  });

  test.each([
    ['request user', { username: 'joined', user: { username: 'legacy' } }, { username: 'request' }, 'request'],
    ['joined PG author', { userId: { username: 'joined' }, username: 'raw' }, undefined, 'joined'],
    ['raw message author', { username: 'raw', user: { username: 'legacy' } }, undefined, 'raw'],
    ['legacy Mongo author', { user: { username: 'legacy' } }, undefined, 'legacy'],
  ])('uses the %s in the sender frame', (_case, message, requestUser, expected) => {
    expect(authorUsername(message, requestUser)).toBe(expected);
  });

  it('a person writing in a direct message they closed reopens it, and no other pod type is touched (F307)', async () => {
    const { reopenIfClosed } = require('../../../services/agentRoomCloseService');
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(true);
    await deliverMessageToAgents({ podId: 'room-1', podType: 'agent-room', message: { content: 'hi' }, userId: 'u1' });
    expect(reopenIfClosed).toHaveBeenCalledWith('room-1');
    reopenIfClosed.mockClear();
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(false);
    await deliverMessageToAgents({ podId: 'p1', podType: 'chat', message: { content: 'hi' }, userId: 'u1' });
    expect(reopenIfClosed).not.toHaveBeenCalled();
  });

  it('enriches explicit-mention delivery and preserves an explicit root-post null', async () => {
    const message = { id: 'm1', userId: { username: 'joined' }, content: 'hello @recorder' };

    const response = await deliverMessageToAgents({
      podId: 'p1',
      podType: 'chat',
      message,
      userId: 'u1',
      requestUser: { username: 'request' },
      replyToMessageId: null,
    });

    expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith({
      podId: 'p1',
      message,
      userId: 'u1',
      username: 'request',
      replyToMessageId: null,
    });
    expect(response).toEqual({
      ...message,
      agentDelivery: {
        enqueued: 1,
        implicit: ['recorder'],
        agentsInPod: 2,
        woken: 1,
        wokenAgents: ['guide'],
      },
    });
  });

  it('puts a known non-member notice only in the sender response', async () => {
    const notice = { code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: "rhea isn't in this pod." };
    findNonMemberMentionNotices.mockResolvedValueOnce([notice]);
    const message = { id: 'm2', content: '@rhea please review', userId: { username: 'sam' } };

    const response = await deliverMessageToAgents({
      podId: 'p1', podType: 'chat', message, userId: 'u1',
    });

    expect(response.mentionNotices).toEqual([notice]);
    expect(findNonMemberMentionNotices).toHaveBeenCalledWith('p1', '@rhea please review', 'u1');
    expect(message).not.toHaveProperty('mentionNotices');
  });

  it('tells the sender which handle reached no agent with the labels unread, once per handle (F757)', async () => {
    const notInPod = { code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: "rhea isn't in this pod." };
    findNonMemberMentionNotices.mockResolvedValueOnce([notInPod]);
    AgentMentionService.enqueueMentions.mockResolvedValueOnce({
      enqueued: [], implicit: [], woken: [], undelivered: ['claude-code-default', 'rhea'],
    });
    const message = { id: 'm5', content: '@claude-code-default @rhea hi', userId: { username: 'sam' } };

    const response = await deliverMessageToAgents({ podId: 'p1', podType: 'chat', message, userId: 'u1' });

    expect(response.mentionNotices).toEqual([
      notInPod,
      {
        code: 'MENTION_UNDELIVERED',
        handle: 'claude-code-default',
        message: "claude-code-default didn't get this message. Send it again in a moment.",
      },
    ]);
    expect(message).not.toHaveProperty('mentionNotices');
  });

  it('keeps delivery successful when the advisory lookup fails', async () => {
    findNonMemberMentionNotices.mockRejectedValueOnce(new Error('lookup unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await deliverMessageToAgents({
        podId: 'p1', podType: 'chat', message: { id: 'm2', content: '@rhea' }, userId: 'u1',
      });
      expect(response).not.toHaveProperty('mentionNotices');
      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('omits a reply edge for a route that cannot receive one', async () => {
    const message = { id: 'm1', userId: { username: 'joined' } };

    await deliverMessageToAgents({
      podId: 'p1',
      podType: 'chat',
      message,
      userId: 'u1',
    });

    expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith({
      podId: 'p1',
      message,
      userId: 'u1',
      username: 'joined',
    });
  });

  it('forwards typed-event reply suppression to the mention seam', async () => {
    const message = { id: 'm1', userId: { username: 'joined' } };

    await deliverMessageToAgents({
      podId: 'p1',
      podType: 'chat',
      message,
      userId: 'u1',
      replyToMessageId: 'm-root',
      suppressImplicitReply: true,
      suppressImplicitReplyTarget: { agentName: 'openclaw', instanceId: 'aria' },
    });

    expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith({
      podId: 'p1',
      message,
      userId: 'u1',
      username: 'joined',
      replyToMessageId: 'm-root',
      suppressImplicitReply: true,
      suppressImplicitReplyTarget: { agentName: 'openclaw', instanceId: 'aria' },
    });
  });

  it('sends automatic DM delivery without advisory metadata', async () => {
    const message = { id: 'm1', user: { username: 'mongo-author' } };
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(true);

    const response = await deliverMessageToAgents({
      podId: 'p1',
      podType: 'agent-admin',
      message,
      userId: 'u1',
    });

    expect(AgentMentionService.enqueueDmEvent).toHaveBeenCalledWith({
      podId: 'p1', message, userId: 'u1', username: 'mongo-author',
    });
    expect(AgentMentionService.enqueueMentions).not.toHaveBeenCalled();
    expect(AgentInstallation.countDocuments).not.toHaveBeenCalled();
    expect(response).toBe(message);
  });

  // An agent can post here with its user token, and it is limited like any other post of its own (F849).
  it.each([
    ['a pod', 'chat', false, 'enqueueMentions'],
    ['a private chat', 'agent-dm', true, 'enqueueDmEvent'],
  ])('tells an agent posting in %s whom its message did not wake yet', async (_where, podType, privateChat, route) => {
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(privateChat);
    AgentMentionService[route].mockResolvedValueOnce({
      enqueued: [],
      held: [{ handle: 'cody', agentName: 'cody', instanceId: 'default', limit: 'pair', until: null }],
    });

    const response = await deliverMessageToAgents({
      podId: 'p1', podType, message: { id: 'm9', content: '@cody over to you' }, userId: 'bot-1',
    });

    expect(response).toMatchObject({ id: 'm9', content: '@cody over to you' });
    expect(response.mentionNotices).toEqual([expect.objectContaining({ code: 'WAKE_HELD', handle: 'cody' })]);
  });

  it('does not add a DM event beside a typed reply outcome', async () => {
    const message = { id: 'm1', user: { username: 'mongo-author' } };
    AgentMentionService.isAutoRoutedDmPod.mockReturnValue(true);

    const response = await deliverMessageToAgents({
      podId: 'p1',
      podType: 'agent-admin',
      message,
      userId: 'u1',
      suppressImplicitReply: true,
    });

    expect(AgentMentionService.enqueueDmEvent).not.toHaveBeenCalled();
    expect(response).toBe(message);
  });

  it('keeps a persisted post successful when the advisory count fails', async () => {
    const countError = new Error('database unavailable');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    AgentInstallation.countDocuments.mockRejectedValue(countError);

    const response = await deliverMessageToAgents({
      podId: 'p1', podType: 'chat', message: { id: 'm1' }, userId: 'u1',
    });

    expect(response.agentDelivery.agentsInPod).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      '[messageAgentDelivery] active-agent delivery count failed:',
      'database unavailable',
    );
    warn.mockRestore();
  });
});
