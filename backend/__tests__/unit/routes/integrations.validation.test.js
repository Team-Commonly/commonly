const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: 'user-1' };
  next();
});

jest.mock('../../../middleware/adminAuth', () => (req, res, next) => next());

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  findById: jest.fn(),
}));

jest.mock('../../../models/DiscordIntegration', () => function DiscordIntegration(data) {
  Object.assign(this, data);
  this.save = jest.fn().mockResolvedValue(this);
});

jest.mock('../../../services/discordService', () => jest.fn().mockImplementation(() => ({
  initialize: jest.fn().mockResolvedValue(true),
  connect: jest.fn().mockResolvedValue(true),
  disconnect: jest.fn().mockResolvedValue(true),
  fetchMessages: jest.fn().mockResolvedValue([]),
  sendMessage: jest.fn().mockResolvedValue({ ok: true }),
})));

jest.mock('../../../models/Integration', () => {
  let lastInstance = null;

  function Integration(data) {
    Object.assign(this, data);
    this._id = data._id || 'integration-1';
    this.save = jest.fn().mockResolvedValue(this);
    lastInstance = this;
  }

  Integration.findById = jest.fn();
  Integration.findOne = jest.fn();
  Integration.find = jest.fn();
  Integration.findByIdAndUpdate = jest.fn();
  Integration.aggregate = jest.fn().mockResolvedValue([]);
  Integration.__getLastInstance = () => lastInstance;

  return Integration;
});

const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const Integration = require('../../../models/Integration');
const integrationRoutes = require('../../../routes/integrations');

const INTEGRATION_ID = '64b64c7f8a9e2f0012345678';

const app = express();
app.use(express.json());
app.use('/api/integrations', integrationRoutes);

describe('integration manifest validation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    // The pod lists the caller: a real pod lists its creator, and the
    // connector sites read `pod.members` alone (TASK-161).
    Pod.findById.mockResolvedValue({
      _id: 'pod-1',
      createdBy: { toString: () => 'user-1' },
      members: [{ toString: () => 'user-1' }],
    });
    User.findById.mockResolvedValue({ _id: 'user-1' });
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    Integration.findOne.mockResolvedValue(null);
  });

  it('rejects github-app on the member-gated connector route by name', async () => {
    const res = await request(app)
      .post('/api/integrations')
      .send({ podId: 'pod-1', type: 'github-app', config: {} });
    expect(res.status).toBe(400);
    expect(Pod.findById).not.toHaveBeenCalled();
  });

  it('creates a user-scoped GitHub App connection without a pod', async () => {
    Integration.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
    const res = await request(app)
      .post('/api/integrations/github-app')
      .send({ installationId: '42', owner: 'Team-Commonly', repo: 'commonly' });
    expect(res.status).toBe(201);
    const instance = Integration.__getLastInstance();
    expect(instance.scope).toBe('user');
    expect(instance.status).toBe('connected');
    expect(instance.podId).toBeUndefined();
    // F172: one row per (App, installation, repository); the installation lives
    // in config only, so the top-level one-row-per-installation slot stays free.
    expect(instance.installationId).toBeUndefined();
    expect(instance.config).toEqual({
      app: 'tools', installationId: '42', owner: 'Team-Commonly', repo: 'commonly', repoKey: 'team-commonly/commonly',
    });
  });

  it('keeps an existing GitHub App row immutable: the same repository again is 409', async () => {
    const existing = {
      _id: 'integration-0',
      type: 'github-app',
      installationId: '42',
      config: { installationId: '42', owner: 'Team-Commonly', repo: 'commonly' },
      save: jest.fn(),
    };
    Integration.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([existing]) });
    const same = await request(app)
      .post('/api/integrations/github-app')
      .send({ installationId: '42', owner: 'Team-Commonly', repo: 'commonly' });
    expect(same.status).toBe(409);
    expect(existing.save).not.toHaveBeenCalled();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('allows draft creation for groupme with pending status', async () => {
    const res = await request(app)
      .post('/api/integrations')
      .send({
        podId: 'pod-1',
        type: 'groupme',
        config: { webhookListenerEnabled: true },
      });

    expect(res.status).toBe(201);
    const instance = Integration.__getLastInstance();
    expect(instance).toBeTruthy();
    expect(instance.status).toBe('pending');
    expect(instance.save).toHaveBeenCalled();
  });

  it('rejects setting groupme to connected when required fields are missing', async () => {
    Integration.findById.mockResolvedValue({
      _id: INTEGRATION_ID,
      type: 'groupme',
      podId: 'pod-1',
      createdBy: { toString: () => 'user-1' },
      config: {
        webhookListenerEnabled: true,
        toObject() {
          return { webhookListenerEnabled: true };
        },
      },
    });

    const res = await request(app)
      .patch(`/api/integrations/${INTEGRATION_ID}`)
      .send({ status: 'connected', config: { webhookListenerEnabled: true } });

    if (res.status !== 400) {
      const loggedError = consoleErrorSpy.mock.calls[0]?.[1];
      throw new Error(`unexpected status ${res.status}: ${JSON.stringify(res.body)}; logged=${loggedError?.message}`);
    }
    expect(res.status).toBe(400);
    expect(res.body.missing).toEqual(expect.arrayContaining(['botId', 'groupId']));
    expect(Integration.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('marks groupme connected when manifest requirements are satisfied', async () => {
    Integration.findById.mockResolvedValue({
      _id: INTEGRATION_ID,
      type: 'groupme',
      podId: 'pod-1',
      createdBy: { toString: () => 'user-1' },
      config: {
        webhookListenerEnabled: true,
        toObject() {
          return { webhookListenerEnabled: true };
        },
      },
    });

    Integration.findByIdAndUpdate.mockResolvedValue({
      _id: INTEGRATION_ID,
      type: 'groupme',
      status: 'connected',
      config: { botId: 'bot-1', groupId: 'group-1' },
    });

    const res = await request(app)
      .patch(`/api/integrations/${INTEGRATION_ID}`)
      .send({
        config: { botId: 'bot-1', groupId: 'group-1' },
      });

    if (res.status !== 200) {
      const loggedError = consoleErrorSpy.mock.calls[0]?.[1];
      throw new Error(`unexpected status ${res.status}: ${JSON.stringify(res.body)}; logged=${loggedError?.message}`);
    }
    expect(res.status).toBe(200);
    const [selector, update, options] = Integration.findByIdAndUpdate.mock.calls[0];
    expect(selector.toHexString()).toBe(INTEGRATION_ID);
    expect(update).toEqual(expect.objectContaining({ status: 'connected' }));
    expect(options).toEqual({ returnDocument: 'after' });
  });

  it('rejects discord creation when required fields are missing', async () => {
    // The serverId is a well-formed snowflake on purpose: this test is about
    // the missing-field check, and a malformed id now stops at the shape
    // refusal above it (TASK-123 a), which would pass this assertion for the
    // wrong reason.
    const res = await request(app)
      .post('/api/integrations')
      .send({
        podId: 'pod-1',
        type: 'discord',
        config: { serverId: '123456789012345678' },
      });

    expect(res.status).toBe(400);
    expect(res.body.missing).toEqual(expect.arrayContaining(['channelId']));
  });

  it('refuses to create a connection for a pod the caller created and then left', async () => {
    // TASK-161, from Vera 74671: `:393` is the write gate, and the population it
    // exists to refuse is exactly the departed creator — the one person the
    // permissive predicate admitted. Every other create arm here lists the
    // caller in `members`, so before this arm the site had no witness at all:
    // `createdBy` merely identifies the owner and must not stand in for it.
    Pod.findById.mockResolvedValue({
      _id: 'pod-1',
      createdBy: { toString: () => 'user-1' },
      members: [],
    });
    const before = Integration.__getLastInstance();

    const res = await request(app)
      .post('/api/integrations')
      .send({
        podId: 'pod-1',
        type: 'groupme',
        config: { webhookListenerEnabled: true },
      });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Access denied');
    expect(Integration.__getLastInstance()).toBe(before);
  });
});
