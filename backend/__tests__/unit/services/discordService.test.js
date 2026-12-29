// Mock Discord.js before importing anything else
jest.mock('discord.js', () => ({
  Client: jest.fn().mockImplementation(() => ({
    login: jest.fn().mockResolvedValue('logged_in'),
    on: jest.fn(),
    guilds: {
      fetch: jest.fn(),
    },
    channels: {
      fetch: jest.fn(),
    },
  })),
  GatewayIntentBits: {
    Guilds: 'Guilds',
    GuildMessages: 'GuildMessages',
    GuildWebhooks: 'GuildWebhooks',
  },
}));

// Mock models
jest.mock('../../../models/Integration');
jest.mock('../../../models/DiscordIntegration', () => ({
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../../models/DiscordSummaryHistory', () => jest.fn().mockImplementation(() => ({
  save: jest.fn(),
})));
// The envelope is stubbed: this suite witnesses the CALL, not the cryptography
// (connectorSecrets' own unit file and the resolver's pin that).
jest.mock('../../../services/connectorSecrets', () => ({
  get: jest.fn(),
  put: jest.fn(),
  revoke: jest.fn(),
  listWithUnavailableKey: jest.fn(),
}));
jest.mock('../../../services/discordCommandService');
jest.mock('../../../services/agentEventService', () => ({ enqueue: jest.fn() }));
jest.mock('../../../config/discord');
jest.mock('axios');

const axios = require('axios');
const DiscordService = require('../../../services/discordService');
const Integration = require('../../../models/Integration');
const DiscordIntegration = require('../../../models/DiscordIntegration');
const DiscordSummaryHistory = require('../../../models/DiscordSummaryHistory');
const connectorSecrets = require('../../../services/connectorSecrets');
const DiscordCommandService = require('../../../services/discordCommandService');
const AgentEventService = require('../../../services/agentEventService');

// Mock the Discord config
jest.mock('../../../config/discord', () => ({
  botToken: 'test-bot-token',
  clientId: 'test-client-id',
  applicationId: 'test-app-id',
  webhookName: 'Commonly Bot',
  webhookAvatar: null,
  // Needed by sendMessage, which the TASK-124 part 2 cases below exercise.
  messageRateLimit: { timeWindow: 60_000, maxMessages: 10 },
  errors: { RATE_LIMITED: 'Rate limited' },
}));

describe('DiscordService', () => {
  let discordService;
  let mockIntegration;
  let mockCommandService;

  beforeEach(() => {
    // Mock integration data
    mockIntegration = {
      _id: 'integration123',
      podId: 'pod123',
      config: {
        channelId: 'channel123',
        serverId: 'guild123',
        webhookListenerEnabled: true,
      },
      platformIntegration: {
        serverId: 'guild123',
        channelId: 'channel123',
        webhookUrl: 'https://discord.com/api/webhooks/123/abc',
      },
    };

    // Mock Integration model
    Integration.findById = jest.fn().mockReturnValue({
      populate: jest.fn().mockResolvedValue(mockIntegration),
      lean: jest.fn().mockResolvedValue(mockIntegration),
    });
    Integration.findByIdAndUpdate = jest
      .fn()
      .mockResolvedValue(mockIntegration);

    // Mock DiscordCommandService
    mockCommandService = {
      initialize: jest.fn().mockResolvedValue(true),
      createDiscordSummary: jest.fn().mockImplementation((messages, start, end) => (
        Promise.resolve({
          content: 'Test summary',
          messageCount: messages.length,
          timeRange: { start, end },
        })
      )),
    };
    DiscordCommandService.mockImplementation(() => mockCommandService);

    // Mock AgentEventService
    AgentEventService.enqueue.mockResolvedValue({ _id: 'event-1' });

    // Mock axios
    axios.get = jest.fn();
    axios.put = jest.fn();
    axios.post = jest.fn();

    discordService = new DiscordService('integration123');
    discordService.integration = mockIntegration;
    discordService.ensureClientReady = jest.fn().mockResolvedValue(true);

    jest.clearAllMocks();
  });

  // F143: on a single-pod channel, a bind-rule refusal of /commonly-summary is
  // the whole reply, so it stays ephemeral (only the caller sees it).
  describe('handleInteraction for a refused /commonly-summary', () => {
    it('answers ephemerally', async () => {
      discordService.handleSlashCommand = jest.fn().mockResolvedValue({
        success: false, refused: true, content: "Only the pod's creator can share this pod's summary with a channel.",
      });
      const response = await discordService.handleInteraction({ type: 2, data: { name: 'commonly-summary' } });
      expect(response.data.flags).toBe(64);
      expect(response.data.content).toMatch(/only the pod's creator/i);
    });
  });

  // F161 item 1: the single-pod path hands the caller's Discord id to the toggles.
  describe('handleSlashCommand passes the caller to the sync toggles', () => {
    it.each([
      ['discord-enable', 'handleEnableCommand', { member: { user: { id: '345678901234567890' } } }],
      ['discord-disable', 'handleDisableCommand', { user: { id: '345678901234567890' } }],
    ])('%s', async (name, method, who) => {
      const handler = jest.fn().mockResolvedValue({ success: true, content: 'ok' });
      discordService.commandService = { [method]: handler };
      await discordService.handleSlashCommand(name, { type: 2, data: { name }, ...who });
      expect(handler).toHaveBeenCalledWith('345678901234567890');
    });
  });

  // F161 item 4: nothing is expected per guild, so a guild that still holds
  // commands is not verified.
  describe('verifyCommandRegistration', () => {
    it('passes for a guild with no commands', async () => {
      axios.get.mockResolvedValue({ status: 200, data: [] });
      const result = await discordService.verifyCommandRegistration('guild123');
      expect(result.success).toBe(true);
    });

    it('fails for a guild that still holds copies', async () => {
      axios.get.mockResolvedValue({ status: 200, data: [{ name: 'discord-enable' }] });
      const result = await discordService.verifyCommandRegistration('guild123');
      expect(result.success).toBe(false);
      expect(result.unexpectedCommands).toEqual(['discord-enable']);
    });
  });

  describe('initialization', () => {
    it('should initialize successfully with valid integration', async () => {
      const result = await discordService.initialize();
      expect(result).toBe(true);
      expect(Integration.findById).toHaveBeenCalledWith('integration123');
      expect(DiscordCommandService).toHaveBeenCalledWith(
        expect.objectContaining({
          guildId: 'guild123',
          channelId: 'channel123',
          integrationId: 'integration123',
        }),
      );
    });

    it('should fail initialization with invalid integration', async () => {
      Integration.findById = jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue(null),
      });

      const result = await discordService.initialize();
      expect(result).toBe(false);
    });
  });

  describe('connect', () => {
    beforeEach(() => {
      discordService.client = {
        guilds: {
          fetch: jest.fn().mockResolvedValue({
            channels: {
              fetch: jest.fn().mockResolvedValue({ id: 'channel123' }),
            },
          }),
        },
      };
    });

    it('should connect to Discord successfully', async () => {
      const result = await discordService.connect();
      expect(result).toBe(true);
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        {
          status: 'connected',
          lastSync: expect.any(Date),
        },
      );
    });

    it('backfills a missing webhook as an encrypted ref, not as a plaintext URL', async () => {
      // The second writer of the URL (TASK-124 part 2). It used to $set the URL
      // straight onto the platform row, which is the plaintext-at-rest state the
      // migration removes — so this path had to move with the connect path.
      connectorSecrets.put.mockResolvedValue('ref-backfill');
      discordService.integration = {
        ...mockIntegration,
        config: { ...mockIntegration.config },
        platformIntegration: { serverId: 'guild123', channelId: 'channel123', _id: 'platform-1' },
      };
      discordService.createWebhook = jest.fn()
        .mockResolvedValue({ url: 'https://discord.com/api/webhooks/5/token', id: 'wh-5' });

      await expect(discordService.connect()).resolves.toBe(true);

      expect(connectorSecrets.put).toHaveBeenCalledWith(
        'integration123',
        expect.objectContaining({ kind: 'discord-webhook-url' }),
        'https://discord.com/api/webhooks/5/token',
      );
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        { $set: { 'config.webhookUrlRef': 'ref-backfill' } },
      );
      // Only the id reaches the platform document; it is not a secret.
      expect(DiscordIntegration.findByIdAndUpdate)
        .toHaveBeenCalledWith('platform-1', { webhookId: 'wh-5' });
    });

    it('should handle connection errors', async () => {
      discordService.client.guilds.fetch.mockRejectedValue(
        new Error('Guild not found'),
      );

      const result = await discordService.connect();
      expect(result).toBe(false);
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        {
          status: 'error',
          lastError: 'Guild not found',
        },
      );
    });
  });

  describe('disconnect', () => {
    it('should disconnect from Discord', async () => {
      const result = await discordService.disconnect();
      expect(result).toBe(true);
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        {
          status: 'disconnected',
          lastSync: expect.any(Date),
        },
      );
    });

    it('should handle disconnect errors gracefully', async () => {
      Integration.findByIdAndUpdate.mockRejectedValue(
        new Error('Database error'),
      );

      const result = await discordService.disconnect();
      expect(result).toBe(false);
    });
  });

  describe('syncRecentMessages', () => {
    beforeEach(() => {
      // Mock fetchMessages method
      discordService.fetchMessages = jest.fn();
      discordService.commandService = mockCommandService;
    });

    it('should sync messages successfully', async () => {
      const mockMessages = [
        {
          messageId: 'msg1',
          content: 'Hello world',
          authorName: 'user1',
          timestamp: new Date(),
        },
        {
          messageId: 'msg2',
          content: 'How are you?',
          authorName: 'user2',
          timestamp: new Date(),
        },
      ];

      Integration.findById = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          ...mockIntegration,
          config: {
            ...mockIntegration.config,
            messageBuffer: mockMessages,
          },
        }),
      });

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(true);
      expect(result.messageCount).toBe(2);
      expect(AgentEventService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          agentName: 'commonly-bot',
          podId: 'pod123',
          type: 'discord.summary',
        }),
      );
      // The bot posts it from the event. No second record outlives it.
      expect(DiscordSummaryHistory).not.toHaveBeenCalled();
    });

    it('should return early when sync is disabled', async () => {
      discordService.integration.config.webhookListenerEnabled = false;

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(false);
      expect(result.content).toContain('Discord sync not enabled');
    });

    it('should return early if no messages found', async () => {
      Integration.findById = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          ...mockIntegration,
          config: {
            ...mockIntegration.config,
            messageBuffer: [],
          },
        }),
      });

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(true);
      expect(result.messageCount).toBe(0);
      expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    });

    it('should handle agent event errors gracefully', async () => {
      const mockMessages = [
        {
          messageId: 'msg1',
          content: 'Test message',
          authorName: 'user1',
          timestamp: new Date(),
        },
      ];
      Integration.findById = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          ...mockIntegration,
          config: {
            ...mockIntegration.config,
            messageBuffer: mockMessages,
          },
        }),
      });
      AgentEventService.enqueue.mockRejectedValue(new Error('Failed to enqueue'));

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(false);
      expect(result.content).toContain('Failed to sync Discord messages');
    });

    it('should set time range from buffered messages', async () => {
      const now = new Date();
      const oldMessage = {
        messageId: 'msg1',
        content: 'Old message',
        authorName: 'user1',
        timestamp: new Date(now.getTime() - 2 * 60 * 60 * 1000), // 2 hours ago
      };
      const recentMessage = {
        messageId: 'msg2',
        content: 'Recent message',
        authorName: 'user2',
        timestamp: now,
      };
      Integration.findById = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          ...mockIntegration,
          config: {
            ...mockIntegration.config,
            messageBuffer: [oldMessage, recentMessage],
          },
        }),
      });

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(true);
      expect(result.messageCount).toBe(2);
      expect(AgentEventService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          agentName: 'commonly-bot',
          podId: 'pod123',
          type: 'discord.summary',
          payload: expect.objectContaining({
            summary: expect.objectContaining({
              timeRange: expect.objectContaining({
                start: oldMessage.timestamp,
                end: recentMessage.timestamp,
              }),
            }),
          }),
        }),
      );
    });

    it('should handle fetch errors gracefully', async () => {
      Integration.findById = jest.fn().mockReturnValue({
        lean: jest.fn().mockRejectedValue(new Error('DB error')),
      });

      const result = await discordService.syncRecentMessages();

      expect(result.success).toBe(false);
      expect(result.content).toContain('Failed to sync Discord messages');
    });
  });

  describe('fetchMessages', () => {
    it('should fetch messages from Discord API', async () => {
      const mockApiResponse = {
        data: [
          {
            id: 'msg1',
            content: 'Hello',
            author: { username: 'user1', bot: false },
            timestamp: new Date().toISOString(),
            attachments: [],
            embeds: [],
          },
        ],
      };

      axios.get.mockResolvedValue(mockApiResponse);

      const result = await discordService.fetchMessages({
        channelId: mockIntegration.config.channelId,
        botToken: 'test-bot-token',
        limit: 10,
      });

      expect(result).toHaveLength(1);
      expect(result[0].authorName).toBe('user1');
      expect(axios.get).toHaveBeenCalledWith(
        'https://discord.com/api/v10/channels/channel123/messages',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bot test-bot-token',
          }),
        }),
      );
    });

    it('should handle API errors', async () => {
      axios.get.mockRejectedValue(new Error('API error'));

      await expect(discordService.fetchMessages({
        channelId: 'channel123',
        botToken: 'test-bot-token',
      })).rejects.toThrow('API error');
    });
  });

  describe('registerSlashCommands', () => {
    const GLOBAL_SET = require('../../../config/discordApplicationCommands.json');
    const GLOBAL_URL = 'https://discord.com/api/v10/applications/test-client-id/commands';
    beforeEach(() => {
      axios.get.mockImplementation(async (url) => (url === GLOBAL_URL ? { status: 200, data: GLOBAL_SET } : { status: 404 }));
    });

    // F161 item 5: clearing a guild's copies while the global set is missing
    // (a boot deploy that failed) would leave that guild with no commands.
    it('keeps the guild set when the global commands are not registered', async () => {
      axios.get.mockResolvedValue({ status: 200, data: GLOBAL_SET.filter((c) => c.name !== 'mute') });
      const result = await discordService.registerSlashCommands('guild123');
      expect(result).toBe(false);
      expect(axios.put).not.toHaveBeenCalled();
      expect(discordService.lastRegistrationError).toMatch(/global commands are not all registered/i);
      expect(discordService.lastRegistrationError).toContain('mute');
    });

    it('keeps the guild set when the global list cannot be read', async () => {
      axios.get.mockRejectedValue(new Error('503'));
      const result = await discordService.registerSlashCommands('guild123');
      expect(result).toBe(false);
      expect(axios.put).not.toHaveBeenCalled();
    });

    // F161 item 2: every command is global (config/discordApplicationCommands.json),
    // so a guild registration carries none of them. The PUT is a bulk overwrite,
    // so an empty one also clears the duplicates older guild registrations left.
    it('registers nothing per guild that is already global', async () => {
      axios.put.mockResolvedValue({ status: 200 });
      await discordService.registerSlashCommands('guild123');
      const [url, commands] = axios.put.mock.calls[0];
      expect(url).toMatch(/\/guilds\/guild123\/commands$/);
      const globalNames = require('../../../config/discordApplicationCommands.json').map((c) => c.name);
      expect(commands.filter((c) => globalNames.includes(c.name))).toEqual([]);
    });

    it('should register commands successfully', async () => {
      axios.put.mockResolvedValue({ status: 200 });

      const result = await discordService.registerSlashCommands('guild123');

      expect(result).toBe(true);
      expect(axios.put).toHaveBeenCalled();
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        {
          'config.commandsRegistered': true,
          'config.lastCommandRegistration': expect.any(Date),
          'config.registeredGuildId': 'guild123',
        },
      );
    });

    it('should handle registration failures', async () => {
      axios.put.mockResolvedValue({ status: 500 });

      const result = await discordService.registerSlashCommands('guild123');

      expect(result).toBe(false);
      expect(Integration.findByIdAndUpdate).toHaveBeenCalledWith(
        'integration123',
        {
          'config.commandsRegistered': false,
          'config.lastRegistrationError': expect.any(String),
          'config.lastRegistrationAttempt': expect.any(Date),
        },
      );
    });
  });

  // TASK-124: the header that leaves the process must carry the env token, not
  // a copy stored on the row when the integration was connected. The row below
  // is a legacy one - it carries the copy, which is exactly the state all three
  // production documents were in when a rotation failed to reach them.
  describe('TASK-124 — the token on the wire comes from the environment', () => {
    const ENV_TOKEN = 'env-token-after-rotation';
    const STORED_TOKEN = 'stored-token-from-before-rotation';
    const savedEnv = process.env.DISCORD_BOT_TOKEN;

    // Built per test: `mockIntegration` is assigned in the outer beforeEach, so
    // capturing it at describe-definition time would spread undefined.
    const legacyRow = () => ({
      ...mockIntegration,
      platformIntegration: {
        ...mockIntegration.platformIntegration,
        botToken: STORED_TOKEN,
      },
    });

    afterEach(() => {
      if (savedEnv === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = savedEnv;
    });

    it('sends the env token in the Authorization header, not the stored copy', async () => {
      process.env.DISCORD_BOT_TOKEN = ENV_TOKEN;
      discordService.integration = legacyRow();
      axios.get.mockResolvedValue({ data: [] });

      await discordService.getChannels();

      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining(
          `/guilds/${legacyRow().platformIntegration.serverId}/channels`,
        ),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bot ${ENV_TOKEN}` }),
        }),
      );
    });

    it('falls back to the stored copy only when the env var is absent', async () => {
      delete process.env.DISCORD_BOT_TOKEN;
      discordService.integration = legacyRow();
      axios.get.mockResolvedValue({ data: [] });

      await discordService.getChannels();

      expect(axios.get).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: `Bot ${STORED_TOKEN}` }),
        }),
      );
    });

    it('passes the env token to fetchMessages over config.botToken', async () => {
      process.env.DISCORD_BOT_TOKEN = ENV_TOKEN;
      discordService.integration = {
        ...mockIntegration,
        config: { ...mockIntegration.config, botToken: STORED_TOKEN },
      };
      const fetchSpy = jest.spyOn(DiscordService, 'fetchMessages').mockResolvedValue([]);

      await discordService.fetchMessages({ limit: 5 });

      expect(fetchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ botToken: ENV_TOKEN, channelId: 'channel123' }),
      );
      fetchSpy.mockRestore();
    });
  });

  describe('TASK-124 part 2 — the outbound URL is resolved, never the ref', () => {
    const WEBHOOK_URL = 'https://discord.com/api/webhooks/999/resolved';

    beforeEach(() => {
      // countDocuments, not find().count(): Query.count() is gone since mongoose 8,
      // and a find() mock that hands back { count } kept this green while every
      // real send threw "count is not a function".
      Integration.countDocuments = jest.fn().mockResolvedValue(0);
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    });

    it('counts the recent sends and refuses once the window is full', async () => {
      Integration.countDocuments.mockResolvedValue(10);
      discordService.integration = { ...mockIntegration, config: { ...mockIntegration.config } };

      await expect(discordService.sendMessage('hello')).rejects.toThrow('Rate limited');

      expect(Integration.countDocuments).toHaveBeenCalledWith(expect.objectContaining({
        'messageHistory.timestamp': { $gt: expect.any(Number) },
      }));
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('decrypts the ref and posts to the URL, not to the pointer', async () => {
      connectorSecrets.get.mockResolvedValue(WEBHOOK_URL);
      discordService.integration = {
        ...mockIntegration,
        config: { ...mockIntegration.config, webhookUrlRef: 'ref-1' },
        platformIntegration: { ...mockIntegration.platformIntegration, webhookUrl: undefined },
      };

      await expect(discordService.sendMessage('hello')).resolves.toBe(true);

      expect(connectorSecrets.get).toHaveBeenCalledWith('ref-1');
      expect(global.fetch).toHaveBeenCalledWith(WEBHOOK_URL, expect.anything());
    });

    it('still posts from the legacy plaintext copy when no ref exists', async () => {
      discordService.integration = { ...mockIntegration, config: { ...mockIntegration.config } };

      await expect(discordService.sendMessage('hello')).resolves.toBe(true);

      expect(global.fetch).toHaveBeenCalledWith(
        mockIntegration.platformIntegration.webhookUrl,
        expect.anything(),
      );
    });

    it('fails loudly on an unreadable ref instead of falling back to the plaintext copy', async () => {
      // The substitution this guards: a revoked or rotated secret with a stale
      // plaintext still on the row would keep sending to a URL nothing manages,
      // and a wrong webhook URL does not fail — it authenticates as another
      // connector (vera 74141).
      connectorSecrets.get.mockRejectedValue(new Error('key ring unavailable'));
      discordService.integration = {
        ...mockIntegration,
        config: { ...mockIntegration.config, webhookUrlRef: 'ref-1' },
      };

      // sendMessage rethrows (its catch logs and re-raises), so the failure is
      // visible to the caller rather than swallowed as a `false` return.
      await expect(discordService.sendMessage('hello')).rejects.toThrow('key ring unavailable');

      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});
