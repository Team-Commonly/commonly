const request = require('supertest');
const express = require('express');

jest.mock('../../../models/Integration');
jest.mock('../../../models/Pod');
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../models/Summary', () => ({ findOne: jest.fn() }));
jest.mock('../../../services/integrationSummaryService', () => ({ createSummary: jest.fn() }));
jest.mock('../../../services/agentEventService', () => ({ enqueue: jest.fn() }));
// `sendMessage` is stubbed because it is the network; `escapeHtml` must stay
// real, because escaping is behaviour this route is responsible for and a mock
// that dropped it turned every escaped send into a 500 (vera 73812).
jest.mock('../../../services/telegramService', () => ({
  ...jest.requireActual('../../../services/telegramService'),
  sendMessage: jest.fn(),
}));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../services/telegramBridgeService', () => ({
  relayTelegramMessageToPod: jest.fn(),
}));
jest.mock('../../../models/WebhookDelivery', () => ({
  create: jest.fn(),
  deleteOne: jest.fn(),
}));

const Integration = require('../../../models/Integration');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const Summary = require('../../../models/Summary');
const IntegrationSummaryService = require('../../../services/integrationSummaryService');
const AgentEventService = require('../../../services/agentEventService');
const telegramService = require('../../../services/telegramService');
const registry = require('../../../integrations');
const bridge = require('../../../services/telegramBridgeService');

const telegramRoutes = require('../../../routes/webhooks/telegram');

const app = express();
app.use(express.json());
app.use('/api/webhooks/telegram', telegramRoutes);

// Verification always runs (the unverified bypass was removed), so every
// request in this file carries the secret Telegram would send.
const SECRET = 'test-secret';
const telegramPost = () => request(app)
  .post('/api/webhooks/telegram')
  .set('x-telegram-bot-api-secret-token', SECRET);

describe('Telegram webhook routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = 'bot-token';
    process.env.TELEGRAM_SECRET_TOKEN = SECRET;
    const WebhookDelivery = require('../../../models/WebhookDelivery');
    WebhookDelivery.create.mockResolvedValue({});
    WebhookDelivery.deleteOne.mockResolvedValue({});
  });

  it('handles /commonly-enable and links chat', async () => {
    // Minted by the pod's creator: a group is a shared surface (F143).
    const integration = {
      _id: 'integration-1',
      podId: 'pod-1',
      createdBy: 'creator-1',
      config: { connectCode: 'abc12300000000000000000000000000', connectCodeExpiresAt: new Date(Date.now() + 60000) },
    };
    User.findById.mockResolvedValue({ _id: 'creator-1', role: 'user' });

    Integration.findOne = jest.fn()
      .mockResolvedValueOnce(integration) // connectCode lookup
      .mockResolvedValueOnce(null); // chatId claim lookup
    Integration.findByIdAndUpdate = jest.fn().mockResolvedValue({});
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'Test Pod', createdBy: 'creator-1', members: ['creator-1'] }),
    });

    const res = await telegramPost()
      .send({
        message: {
          text: '/commonly-enable abc12300000000000000000000000000',
          chat: { id: 42, title: 'Test Chat', type: 'group' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    expect(res.status).toBe(200);
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
      integration._id,
      expect.objectContaining({
        status: 'connected',
        // The bridge's attribution gate reads config.chatType off the same row
        // config.chatId names — the "no legacy-shaped rows" argument rests on
        // these two keys traveling in ONE $set. Pin the co-location, not just
        // the status flip: splitting or dropping chatType must go red here.
        $set: expect.objectContaining({
          'config.chatId': '42',
          'config.chatType': 'group',
        }),
        // The bind is the event that clears a named failure, and only a bind
        // knows the connector works again (wren 73779). The flag is the pair's
        // other half: it is what the page reads before rendering the message.
        errorMessage: null,
        errorMessageUserFacing: false,
      }),
      // `new: true` is read back by the confirmation's classification: without
      // it the doc in hand still carries the PRE-bind chat id, and a permanent
      // failure of that confirmation could never undo the bind it just wrote.
      { returnDocument: 'after' },
    );
    expect(telegramService.sendMessage).toHaveBeenCalledWith(
      'bot-token',
      '42',
      expect.stringContaining('Connected'),
    );
  });

  it('escapes a pod name in the bind confirmation, which Telegram parses as HTML', async () => {
    // Minted by the pod's creator: a group is a shared surface (F143).
    const integration = {
      _id: 'integration-1',
      podId: 'pod-1',
      createdBy: 'creator-1',
      config: { connectCode: 'abc12300000000000000000000000000', connectCodeExpiresAt: new Date(Date.now() + 60000) },
    };
    User.findById.mockResolvedValue({ _id: 'creator-1', role: 'user' });
    Integration.findOne = jest.fn().mockResolvedValueOnce(integration).mockResolvedValueOnce(null);
    Integration.findByIdAndUpdate = jest.fn().mockResolvedValue({ config: { chatId: '42' } });
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'R&D <b>ops</b>', createdBy: 'creator-1', members: ['creator-1'] }),
    });

    const res = await telegramPost()
      .send({
        message: {
          text: '/commonly-enable abc12300000000000000000000000000',
          chat: { id: 42, title: 'Test Chat', type: 'group' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    expect(res.status).toBe(200);
    const text = telegramService.sendMessage.mock.calls[0][2];
    expect(text).toContain('Connected this chat to <b>R&amp;D &lt;b&gt;ops&lt;/b&gt;</b>');
    expect(text).not.toContain('<b>ops</b>');
  });

  it('posts integration summary on /summary', async () => {
    const integration = {
      _id: 'integration-1',
      podId: 'pod-1',
      type: 'telegram',
      config: { chatId: '42', messageBuffer: [{ content: 'hello' }] },
    };

    Integration.findOne = jest.fn().mockResolvedValue(integration);
    Integration.findById = jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        ...integration,
        config: { ...integration.config, messageBuffer: [{ content: 'hello' }] },
      }),
    });
    Integration.findByIdAndUpdate = jest.fn().mockResolvedValue({});
    IntegrationSummaryService.createSummary.mockResolvedValue({
      content: 'summary',
      messageCount: 1,
    });

    AgentEventService.enqueue.mockResolvedValue({ _id: 'event-1' });

    const res = await telegramPost()
      .send({
        message: {
          text: '/summary',
          chat: { id: 42, title: 'Test Chat', type: 'group' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    expect(res.status).toBe(200);
    expect(IntegrationSummaryService.createSummary).toHaveBeenCalled();
    expect(AgentEventService.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'commonly-bot',
        podId: integration.podId,
        type: 'integration.summary',
      }),
    );
    expect(telegramService.sendMessage).toHaveBeenCalledWith(
      'bot-token',
      '42',
      expect.stringContaining('Queued Telegram summary'),
    );
  });

  it.each(['/summary', '/pod_summary', '/status'])('fails closed for %s when a user connector has no active pod', async (command) => {
    const integration = {
      _id: 'integration-no-pod',
      scope: 'user',
      config: { chatId: '42', chatType: 'private', messageBuffer: [{ content: 'hello' }] },
    };
    Integration.findOne.mockResolvedValue(integration);

    const res = await telegramPost()
      .send({
        message: {
          text: command,
          chat: { id: 42, type: 'private' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    expect(res.status).toBe(200);
    expect(IntegrationSummaryService.createSummary).not.toHaveBeenCalled();
    expect(Summary.findOne).not.toHaveBeenCalled();
    expect(Pod.findById).not.toHaveBeenCalled();
    expect(telegramService.sendMessage).toHaveBeenCalledWith(
      'bot-token', '42', expect.stringContaining('no active pod'),
    );
  });

  it('buffers non-command messages via provider', async () => {
    const integration = {
      _id: 'integration-1',
      type: 'telegram',
      config: { chatId: '42' },
    };
    Integration.findOne.mockResolvedValue(integration);
    const events = jest.fn((req, res) => res.sendStatus(200));
    registry.get.mockReturnValue({
      getWebhookHandlers: () => ({ events }),
    });

    const res = await telegramPost()
      .send({
        message: {
          text: 'hello',
          chat: { id: 42, title: 'Test Chat', type: 'group' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    expect(res.status).toBe(200);
    expect(events).toHaveBeenCalled();
  });
  describe('live relay ack', () => {
    const liveIntegration = {
      _id: 'integration-1',
      type: 'telegram',
      podId: 'pod-1',
      config: {
        chatId: '42', chatType: 'private', liveRelay: true, linkedUserId: 'user-1', 
      },
    };

    const post = () => telegramPost()
      .send({
        message: {
          text: 'hello',
          message_id: 555,
          chat: { id: 42, title: 'Test Chat', type: 'group' },
          from: { id: 7, first_name: 'Sam' },
        },
      });

    it('relays through the bridge instead of the buffer', async () => {
      Integration.findOne.mockResolvedValue(liveIntegration);
      bridge.relayTelegramMessageToPod.mockResolvedValue({ relayed: true });
      const events = jest.fn((req, res) => res.sendStatus(200));
      registry.get.mockReturnValue({ getWebhookHandlers: () => ({ events }) });

      const res = await post();

      expect(res.status).toBe(200);
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
    });

    // The bridge swallows its own post-write failures, so anything that throws
    // out of it failed BEFORE the pod row existed. There is nothing to
    // duplicate and Telegram's redelivery is the only repair — the route must
    // NOT ack. A blanket catch + sendStatus(200) here drops those silently.
    it('does not ack when the relay throws, so Telegram redelivers', async () => {
      Integration.findOne.mockResolvedValue(liveIntegration);
      bridge.relayTelegramMessageToPod.mockRejectedValue(new Error('pg down'));
      const events = jest.fn((req, res) => res.sendStatus(200));
      registry.get.mockReturnValue({ getWebhookHandlers: () => ({ events }) });

      const res = await post();

      expect(res.status).toBe(500);
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
    });
  });
});

describe('bridge command surface (/mode /status /mute /help)', () => {
  const linked = (overrides = {}) => ({
    _id: 'integration-1',
    podId: 'pod-1',
    type: 'telegram',
    createdBy: 'user-1',
    config: {
      chatId: '42', chatType: 'private', liveRelay: true, relayAllAgentMessages: true, linkedUserId: 'user-1', ...overrides,
    },
  });

  const post = (text) => telegramPost()
    .send({ message: { text, message_id: 900, chat: { id: 42, type: 'private' }, from: { id: 7, first_name: 'Sam' } } });

  beforeEach(() => {
    Integration.findOne = jest.fn().mockResolvedValue(linked());
    Integration.findByIdAndUpdate = jest.fn().mockResolvedValue({});
  });

  it('/mode with no arg reports the current mode without writing', async () => {
    const res = await post('/mode');
    expect(res.status).toBe(200);
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(telegramService.sendMessage).toHaveBeenCalledWith(
      'bot-token', '42', expect.stringContaining('mirror'),
    );
  });

  it('/mode attention writes relayAllAgentMessages=false', async () => {
    const res = await post('/mode attention');
    expect(res.status).toBe(200);
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
      'integration-1',
      { $set: { 'config.relayAllAgentMessages': false } },
    );
  });

  it('/mute writes a future relayMutedUntil and caps at 24h', async () => {
    const res = await post('/mute 99999');
    expect(res.status).toBe(200);
    const [, update] = Integration.findByIdAndUpdate.mock.calls[0];
    const until = new Date(update.$set['config.relayMutedUntil']).getTime();
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60000 + 5000);
    expect(until).toBeGreaterThan(Date.now());
  });

  // F161 item 6: the whole argument reaches the parse, so `2 hours` is 120 minutes.
  it('/mute 2 hours mutes for 120 minutes', async () => {
    const before = Date.now();
    const res = await post('/mute 2 hours');
    expect(res.status).toBe(200);
    const [, update] = Integration.findByIdAndUpdate.mock.calls[0];
    const until = new Date(update.$set['config.relayMutedUntil']).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 120 * 60000);
    expect(until).toBeLessThanOrEqual(Date.now() + 120 * 60000);
    expect(telegramService.sendMessage).toHaveBeenCalledWith('bot-token', '42', expect.stringContaining('Muted for 120 min'));
  });

  it('/mode still reads only its first word', async () => {
    await post('/mode attention please');
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
      'integration-1',
      { $set: { 'config.relayAllAgentMessages': false } },
    );
  });

  // F161 item 7: a duration the parse cannot read is answered with usage.
  it.each(['90s', '1.5h'])('/mute %s answers with usage and writes nothing', async (arg) => {
    await post(`/mute ${arg}`);
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(telegramService.sendMessage).toHaveBeenCalledWith('bot-token', '42', expect.stringContaining('Usage: /mute'));
  });

  it('/help names the duration forms', async () => {
    await post('/help');
    const text = telegramService.sendMessage.mock.calls[0][2];
    expect(text).toContain('30m');
    expect(text).toContain('2h');
  });

  it('/unmute only clears the owner mute and cannot clear an admin pause', async () => {
    const res = await post('/unmute');

    expect(res.status).toBe(200);
    expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
      'integration-1',
      { $unset: { 'config.relayMutedUntil': '' } },
    );
    const [, update] = Integration.findByIdAndUpdate.mock.calls[0];
    expect(update.$unset['config.adminPause']).toBeUndefined();
  });

  it('/help answers without an integration lookup dependency', async () => {
    Integration.findOne = jest.fn().mockResolvedValue(null);
    const res = await post('/help');
    expect(res.status).toBe(200);
    expect(telegramService.sendMessage).toHaveBeenCalledWith(
      'bot-token', '42', expect.stringContaining('/mode'),
    );
  });

  it('/status escapes the pod name and the lead agent handle it reports', async () => {
    Integration.findOne = jest.fn().mockResolvedValue({
      ...linked(),
      config: {
        ...linked().config,
        leadAgentUsername: '<a href="https://evil.example">lead</a>',
      },
    });
    Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'R&D <b>chat</b>', members: ['user-1'] }),
    });

    const res = await post('/status');

    expect(res.status).toBe(200);
    const text = telegramService.sendMessage.mock.calls[0][2];
    // Telegram HTML accepts <a href>, so an unescaped name renders a clickable
    // link inside a message the user reads as the bot's own words.
    expect(text).toContain('R&amp;D &lt;b&gt;chat&lt;/b&gt;');
    expect(text).not.toContain('<b>chat</b>');
    expect(text).toContain('&lt;a href="https://evil.example"&gt;lead&lt;/a&gt;');
    expect(text).not.toContain('<a href');
    // The formatting the route itself writes is untouched by the escaping.
    expect(text).toContain('Pod: <b>');
  });

  // F489: /status names the active pod. Once the chat's people have left it,
  // the name stays in Commonly; mode and mute still answer.
  it('/status withholds the pod name once the chat\'s people have left the pod', async () => {
    Integration.findOne = jest.fn().mockResolvedValue(linked());
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Secret Pod', members: ['user-2'] }) });

    await post('/status');

    const text = telegramService.sendMessage.mock.calls[0][2];
    expect(text).not.toContain('Secret Pod');
    expect(text).toMatch(/left the pod/i);
    expect(text).toContain('Mode: <b>');
  });

  it('/status withholds the name when only the linked user has stayed', async () => {
    // The creator (who redeemed the code) left; whoever switched relay on stayed.
    Integration.findOne = jest.fn().mockResolvedValue(linked({ linkedUserId: 'user-3' }));
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Secret Pod', members: ['user-3'] }) });

    await post('/status');

    expect(telegramService.sendMessage.mock.calls[0][2]).not.toContain('Secret Pod');
  });

  it('/status still names the pod for its members', async () => {
    Integration.findOne = jest.fn().mockResolvedValue(linked());
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Team Pod', members: ['user-1'] }) });

    await post('/status');

    expect(telegramService.sendMessage.mock.calls[0][2]).toContain('Pod: <b>Team Pod</b>');
  });

  it('/tldr escapes the summary title and body, which are generated from pod text', async () => {
    Integration.findOne = jest.fn().mockResolvedValue(linked());
    Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: 'Pod', members: ['user-1'] }) });
    Summary.findOne.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          title: 'Sprint <script>alert(1)</script>',
          content: 'Agent said <b>ship it</b> & left',
        }),
      }),
    });

    const res = await post('/tldr');

    expect(res.status).toBe(200);
    const text = telegramService.sendMessage.mock.calls[0][2];
    expect(text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(text).not.toContain('<script>');
    expect(text).toContain('Agent said &lt;b&gt;ship it&lt;/b&gt; &amp; left');
  });

  // F487: /tldr sends the pod's latest summary. A private chat bound to a pod
  // its people have since left must not keep getting it, by the rule the
  // outbound relay uses (F158): the row's creator, who redeemed the connect
  // code, and its linked user, who switched live relay on, must both still be
  // listed members.
  describe('/tldr in a private chat (F487)', () => {
    const podWith = (members) => Pod.findById.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'Pod', createdBy: 'creator-1', members }),
    });
    beforeEach(() => {
      Summary.findOne.mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ title: 'T', content: 'pod secrets' }) }),
      });
    });
    const refused = () => {
      expect(Summary.findOne).not.toHaveBeenCalled();
      const text = telegramService.sendMessage.mock.calls[0][2];
      expect(text).not.toContain('pod secrets');
      expect(text).toMatch(/left the pod/i);
    };

    it('sends the summary while the chat\'s people are members', async () => {
      podWith(['user-1']);
      await post('/tldr');
      expect(telegramService.sendMessage.mock.calls[0][2]).toContain('pod secrets');
    });

    it('withholds it once the creator has left', async () => {
      Integration.findOne = jest.fn().mockResolvedValue(linked({ linkedUserId: 'user-3' }));
      podWith(['user-3']);
      await post('/tldr');
      refused();
    });

    it('withholds it once the linked user has left', async () => {
      Integration.findOne = jest.fn().mockResolvedValue(linked({ linkedUserId: 'user-3' }));
      podWith(['user-1']);
      await post('/tldr');
      refused();
    });

    it('withholds it when the pod is gone', async () => {
      Pod.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
      await post('/tldr');
      expect(Summary.findOne).not.toHaveBeenCalled();
      const text = telegramService.sendMessage.mock.calls[0][2];
      expect(text).not.toContain('pod secrets');
      expect(text).toMatch(/no longer exists/i);
    });
  });

  // F143: what a group binding still sends OUT is /tldr — the pod's latest
  // summary, to everyone in the group. A group bound before the rule by someone
  // without authority over the pod no longer gets it; one bound by the pod's
  // creator still does.
  describe('/tldr in a shared chat', () => {
    const groupRow = (createdBy) => ({
      _id: 'integration-1',
      podId: 'pod-1',
      type: 'telegram',
      createdBy,
      config: { chatId: '42', chatType: 'supergroup' },
    });
    const groupPost = () => telegramPost().send({
      message: {
        text: '/tldr', message_id: 901, chat: { id: 42, type: 'supergroup' }, from: { id: 7 },
      },
    });

    beforeEach(() => {
      Pod.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ name: 'Pod', createdBy: 'creator-1', members: ['creator-1', 'member-1'] }),
      });
      User.findById.mockImplementation(async (id) => ({ _id: String(id), role: 'user' }));
      Summary.findOne.mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ title: 'T', content: 'pod secrets' }) }),
      });
    });

    it('withholds the pod summary from a group a plain member bound', async () => {
      Integration.findOne = jest.fn().mockResolvedValue(groupRow('member-1'));
      const res = await groupPost();
      expect(res.status).toBe(200);
      expect(Summary.findOne).not.toHaveBeenCalled();
      const text = telegramService.sendMessage.mock.calls[0][2];
      expect(text).not.toContain('pod secrets');
      expect(text).toMatch(/only the pod's creator/i);
    });

    it('sends the pod summary to a group the pod creator bound', async () => {
      Integration.findOne = jest.fn().mockResolvedValue(groupRow('creator-1'));
      await groupPost();
      expect(telegramService.sendMessage.mock.calls[0][2]).toContain('pod secrets');
    });

    // F487 review: the membership check now runs before F143's authority check.
    it('still sends it to a group an instance admin bound while a member', async () => {
      Pod.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ name: 'Pod', createdBy: 'creator-1', members: ['creator-1', 'admin-1'] }),
      });
      User.findById.mockImplementation(async (id) => ({ _id: String(id), role: String(id) === 'admin-1' ? 'admin' : 'user' }));
      Integration.findOne = jest.fn().mockResolvedValue(groupRow('admin-1'));
      await groupPost();
      expect(telegramService.sendMessage.mock.calls[0][2]).toContain('pod secrets');
    });

    it('refuses a group bound by an admin who has since left the pod', async () => {
      User.findById.mockImplementation(async (id) => ({ _id: String(id), role: String(id) === 'admin-1' ? 'admin' : 'user' }));
      Integration.findOne = jest.fn().mockResolvedValue(groupRow('admin-1'));
      await groupPost();
      expect(Summary.findOne).not.toHaveBeenCalled();
      expect(telegramService.sendMessage.mock.calls[0][2]).toMatch(/left the pod/i);
    });
  });

  it('commands never fall through to the live relay', async () => {
    const bridge = require('../../../services/telegramBridgeService');
    await post('/status');
    expect(bridge.relayTelegramMessageToPod).not.toHaveBeenCalled();
  });

  describe('hardening: fail-closed verification + update_id dedup', () => {
    const WebhookDelivery = require('../../../models/WebhookDelivery');

    beforeEach(() => {
      // Env leaks between tests in this file (the reject-tests delete or
      // change the secret) — pin the default state.
      process.env.TELEGRAM_SECRET_TOKEN = SECRET;
      WebhookDelivery.create.mockResolvedValue({});
      WebhookDelivery.deleteOne.mockResolvedValue({});
    });

    const liveUpdate = (updateId) => ({
      update_id: updateId,
      message: {
        text: 'hello from telegram',
        chat: { id: 42, title: 'Test Chat', type: 'group' },
        from: { id: 7, first_name: 'Sam' },
      },
    });

    it('rejects every update while TELEGRAM_SECRET_TOKEN is unset', async () => {
      delete process.env.TELEGRAM_SECRET_TOKEN;
      const res = await telegramPost().send(liveUpdate(1));
      expect(res.status).toBe(401);
      expect(WebhookDelivery.create).not.toHaveBeenCalled();
    });

    it('rejects an update without the secret header', async () => {
      const res = await request(app)
        .post('/api/webhooks/telegram')
        .send(liveUpdate(1));
      expect(res.status).toBe(401);
      expect(WebhookDelivery.create).not.toHaveBeenCalled();
    });

    it('rejects an update with the wrong secret header', async () => {
      const res = await request(app)
        .post('/api/webhooks/telegram')
        .set('x-telegram-bot-api-secret-token', 'not-the-secret')
        .send(liveUpdate(1));
      expect(res.status).toBe(401);
      expect(WebhookDelivery.create).not.toHaveBeenCalled();
    });

    // The removed bypass flag must not reopen the route if an old env still sets it.
    it('ignores TELEGRAM_WEBHOOK_ALLOW_UNVERIFIED', async () => {
      delete process.env.TELEGRAM_SECRET_TOKEN;
      process.env.TELEGRAM_WEBHOOK_ALLOW_UNVERIFIED = 'true';
      const res = await request(app)
        .post('/api/webhooks/telegram')
        .send(liveUpdate(1));
      delete process.env.TELEGRAM_WEBHOOK_ALLOW_UNVERIFIED;
      expect(res.status).toBe(401);
      expect(WebhookDelivery.create).not.toHaveBeenCalled();
    });

    it('accepts a correct secret header', async () => {
      process.env.TELEGRAM_SECRET_TOKEN = 's3cret';
      Integration.findOne = jest.fn().mockResolvedValue(null);
      const res = await request(app)
        .post('/api/webhooks/telegram')
        .set('x-telegram-bot-api-secret-token', 's3cret')
        .send(liveUpdate(2));
      expect(res.status).toBe(200);
      expect(WebhookDelivery.create).toHaveBeenCalled();
    });

    it('acks a duplicate update_id without processing it', async () => {
      const dup = new Error('dup');
      dup.code = 11000;
      WebhookDelivery.create.mockRejectedValueOnce(dup);
      Integration.findOne = jest.fn();
      const res = await telegramPost()
        .send(liveUpdate(3));
      expect(res.status).toBe(200);
      expect(Integration.findOne).not.toHaveBeenCalled();
      expect(bridge.relayTelegramMessageToPod).not.toHaveBeenCalled();
    });

    it('acks an update for a paused connector and posts nothing, then relays after resume', async () => {
      const duplicate = Object.assign(new Error('duplicate'), { code: 11000 });
      WebhookDelivery.create
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(duplicate)
        .mockResolvedValueOnce({});
      const pausedIntegration = {
        _id: 'integration-paused', type: 'telegram', podId: 'pod-1', isActive: true,
        config: {
          chatId: '42', chatType: 'private', liveRelay: true, linkedUserId: 'user-1',
          adminPause: { reason: 'Safety review', at: new Date(), adminId: 'admin-1' },
        },
      };
      const resumedIntegration = {
        ...pausedIntegration,
        config: { ...pausedIntegration.config },
      };
      delete resumedIntegration.config.adminPause;
      let paused = true;
      // The paused projection is intentionally invisible to this query. That
      // preserves Telegram's 200 acknowledgement and receipt semantics while
      // ensuring no bridge/pod write happens before a later resume.
      Integration.findOne = jest.fn().mockImplementation((query) => (
        query['config.adminPause']?.$exists === false && paused
          ? Promise.resolve(null)
          : Promise.resolve(resumedIntegration)
      ));
      bridge.relayTelegramMessageToPod.mockResolvedValue({ relayed: true });
      process.env.TELEGRAM_SECRET_TOKEN = 'pause-secret';

      const first = await request(app)
        .post('/api/webhooks/telegram')
        .set('x-telegram-bot-api-secret-token', 'pause-secret')
        .send(liveUpdate(33));
      const second = await request(app)
        .post('/api/webhooks/telegram')
        .set('x-telegram-bot-api-secret-token', 'pause-secret')
        .send(liveUpdate(33));
      paused = false; // admin resume clears the child projection.
      const resumed = await request(app)
        .post('/api/webhooks/telegram')
        .set('x-telegram-bot-api-secret-token', 'pause-secret')
        .send(liveUpdate(34));

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(resumed.status).toBe(200);
      expect(WebhookDelivery.create).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'telegram', deliveryId: '33',
      }));
      expect(Integration.findOne).toHaveBeenCalledWith(expect.objectContaining({
        'config.adminPause': { $exists: false },
      }));
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalledTimes(1);
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalledWith(expect.objectContaining({
        integration: resumedIntegration,
      }));
    });

    it('releases the claim when processing throws, so redelivery retries', async () => {
      const integration = {
        _id: 'integration-1',
        type: 'telegram',
        podId: 'pod-1',
        config: { chatId: '42', liveRelay: true },
      };
      Integration.findOne = jest.fn().mockResolvedValue(integration);
      bridge.relayTelegramMessageToPod.mockRejectedValueOnce(new Error('pod write failed'));
      const res = await telegramPost()
        .send(liveUpdate(4));
      expect(res.status).toBe(500);
      expect(WebhookDelivery.create).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'telegram', deliveryId: '4' }),
      );
      expect(WebhookDelivery.deleteOne).toHaveBeenCalledWith(
        { provider: 'telegram', deliveryId: '4' },
      );
    });

    // The real buffer handler is async and can reject (it awaits a Mongo
    // write). A synchronous mock here would let an un-awaited
    // `return events(req, res)` pass — the rejection must reach the catch so
    // the claim is released and Telegram's redelivery is a retry, not a
    // duplicate-acked drop.
    it('releases the claim when the async buffer handler rejects', async () => {
      const integration = {
        _id: 'integration-1',
        type: 'telegram',
        config: { chatId: '42' },
      };
      Integration.findOne = jest.fn().mockResolvedValue(integration);
      const events = jest.fn(async () => {
        throw new Error('provider write failed');
      });
      registry.get.mockReturnValue({ getWebhookHandlers: () => ({ events }) });
      const res = await telegramPost()
        .send(liveUpdate(6));
      expect(res.status).toBe(500);
      expect(events).toHaveBeenCalled();
      expect(WebhookDelivery.deleteOne).toHaveBeenCalledWith(
        { provider: 'telegram', deliveryId: '6' },
      );
    });

    // Updates with no update_id must bypass the claim entirely: without the
    // guard they would all claim the literal key 'undefined' — the first one
    // takes it and every later un-id'd update is acked and dropped.
    it('processes every update that carries no update_id', async () => {
      const integration = {
        _id: 'integration-1',
        type: 'telegram',
        podId: 'pod-1',
        config: { chatId: '42', liveRelay: true },
      };
      Integration.findOne = jest.fn().mockResolvedValue(integration);
      bridge.relayTelegramMessageToPod.mockResolvedValue({});
      const noIdUpdate = liveUpdate(undefined);
      delete noIdUpdate.update_id;

      const first = await telegramPost().send(noIdUpdate);
      const second = await telegramPost().send(noIdUpdate);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalledTimes(2);
      expect(WebhookDelivery.create).not.toHaveBeenCalled();
    });

    it('a dedup-store outage does not take the bridge down', async () => {
      WebhookDelivery.create.mockRejectedValueOnce(new Error('mongo down'));
      const integration = {
        _id: 'integration-1',
        type: 'telegram',
        podId: 'pod-1',
        config: { chatId: '42', liveRelay: true },
      };
      Integration.findOne = jest.fn().mockResolvedValue(integration);
      bridge.relayTelegramMessageToPod.mockResolvedValueOnce({});
      const res = await telegramPost()
        .send(liveUpdate(5));
      expect(res.status).toBe(200);
      expect(bridge.relayTelegramMessageToPod).toHaveBeenCalled();
    });
  });
});
