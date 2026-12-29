jest.mock('../../../models/Integration', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../../models/Summary', () => ({ findOne: jest.fn() }));
jest.mock('../../../services/integrationSummaryService', () => ({ createSummary: jest.fn() }));
jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn(),
}));
jest.mock('../../../services/groupmeService', () => ({ sendMessage: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));

const Integration = require('../../../models/Integration');
const Summary = require('../../../models/Summary');
const IntegrationSummaryService = require('../../../services/integrationSummaryService');
const AgentEventService = require('../../../services/agentEventService');
const groupmeService = require('../../../services/groupmeService');
const createGroupMeProvider = require('../../../integrations/providers/groupmeProvider');

const buildRes = () => ({
  status: jest.fn().mockReturnThis(),
  send: jest.fn(),
  sendStatus: jest.fn(),
  json: jest.fn(),
});

describe('GroupMe provider commands', () => {
  const integration = {
    _id: 'integration-1',
    podId: 'pod-1',
    config: {
      botId: 'bot-1',
      groupId: 'group-1',
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GROUPME_BOT_ID;
  });

  it('responds to !summary when buffer is empty', async () => {
    const latest = {
      ...integration,
      config: { ...integration.config, messageBuffer: [] },
    };
    Integration.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue(latest),
    });
    groupmeService.sendMessage.mockResolvedValue({ success: true });

    const provider = createGroupMeProvider(integration);
    const req = {
      body: {
        text: '!summary',
        group_id: 'group-1',
        sender_type: 'user',
        name: 'Sam',
        user_id: 'user-1',
      },
    };
    const res = buildRes();

    await provider.getWebhookHandlers().events(req, res);

    expect(groupmeService.sendMessage).toHaveBeenCalledWith(
      'bot-1',
      'No recent GroupMe activity to summarize.',
    );
    expect(IntegrationSummaryService.createSummary).not.toHaveBeenCalled();
    expect(res.sendStatus).toHaveBeenCalledWith(200);
  });

  it.each([
    ['!summary of the board', '!summary'],
    ['!hunter2 is the staging password', 'unknown'],
  ])('logs which command came, never what was written: %s', async (text, command) => {
    Integration.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ ...integration, config: { ...integration.config, messageBuffer: [] } }),
    });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await createGroupMeProvider(integration).getWebhookHandlers().events({
      body: { text, group_id: 'group-1', sender_type: 'user', name: 'Sam', user_id: 'user-1' },
    }, buildRes());
    const lines = log.mock.calls;
    log.mockRestore();
    expect(lines).toContainEqual(['GroupMe command received', { integrationId: 'integration-1', command, hasBotId: true }]);
    expect(JSON.stringify(lines)).not.toContain(text);
  });

  it('posts summary to pod and acknowledges in GroupMe', async () => {
    const latest = {
      ...integration,
      config: { ...integration.config, messageBuffer: [{ content: 'hello' }] },
    };
    Integration.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue(latest),
    });
    IntegrationSummaryService.createSummary.mockResolvedValue({
      content: 'summary',
      messageCount: 1,
      timeRange: { start: new Date(), end: new Date() },
      source: 'groupme',
      channelName: 'Group 1',
      summaryType: 'groupme-hourly',
    });

    AgentEventService.enqueue.mockResolvedValue({ _id: 'event-1' });
    groupmeService.sendMessage.mockResolvedValue({ success: true });

    const provider = createGroupMeProvider(integration);
    const req = {
      body: {
        text: '!summary',
        group_id: 'group-1',
        sender_type: 'user',
        name: 'Sam',
        user_id: 'user-1',
      },
    };
    const res = buildRes();

    await provider.getWebhookHandlers().events(req, res);

    expect(IntegrationSummaryService.createSummary).toHaveBeenCalled();
    expect(AgentEventService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'commonly-bot',
        podId: integration.podId,
        type: 'integration.summary',
      }),
    );
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
      integration._id,
      expect.objectContaining({
        'config.messageBuffer': [],
      }),
    );
    expect(groupmeService.sendMessage).toHaveBeenCalledWith(
      'bot-1',
      '✅ Queued GroupMe summary for Commonly Bot.',
    );
    expect(res.sendStatus).toHaveBeenCalledWith(200);
  });

  it('sends latest pod summary on !pod-summary', async () => {
    // Bound by the pod's creator: a GroupMe group is a shared surface (F143).
    const latest = {
      ...integration,
      createdBy: 'creator-1',
      config: { ...integration.config, messageBuffer: [] },
    };
    require('../../../models/Pod').findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: 'pod-1', createdBy: 'creator-1', members: ['creator-1'] }),
    });
    require('../../../models/User').findById.mockResolvedValue({ _id: 'creator-1', role: 'user' });
    Integration.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue(latest),
    });

    const summary = { title: 'Pod Summary', content: 'Hello world' };
    Summary.findOne.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(summary),
      }),
    });

    groupmeService.sendMessage.mockResolvedValue({ success: true });

    const provider = createGroupMeProvider(integration);
    const req = {
      body: {
        text: '!pod-summary',
        group_id: 'group-1',
        sender_type: 'user',
        name: 'Sam',
        user_id: 'user-1',
      },
    };
    const res = buildRes();

    await provider.getWebhookHandlers().events(req, res);

    expect(groupmeService.sendMessage).toHaveBeenCalledWith(
      'bot-1',
      'Pod Summary\n\nHello world',
    );
    expect(res.sendStatus).toHaveBeenCalledWith(200);
  });

  it('uses GROUPME_BOT_ID for outbound commands when the row has no bot id', async () => {
    process.env.GROUPME_BOT_ID = 'env-bot-1';
    const latest = {
      ...integration,
      config: { groupId: 'group-1', messageBuffer: [] },
    };
    Integration.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue(latest),
    });
    groupmeService.sendMessage.mockResolvedValue({ success: true });

    const provider = createGroupMeProvider({
      ...integration,
      config: { groupId: 'group-1' },
    });
    const req = {
      body: {
        text: '!summary',
        group_id: 'group-1',
        sender_type: 'user',
        name: 'Sam',
        user_id: 'user-1',
      },
    };
    const res = buildRes();

    await provider.getWebhookHandlers().events(req, res);

    expect(groupmeService.sendMessage).toHaveBeenCalledWith(
      'env-bot-1',
      'No recent GroupMe activity to summarize.',
    );
    expect(res.sendStatus).toHaveBeenCalledWith(200);
  });
});
