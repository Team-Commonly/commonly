/**
 * #795 — agent history pagination must be truthful.
 *
 * The live route accepted `before` and `offset` but silently ignored both,
 * returning a plausible newest page to callers that had asked for older
 * history. These tests mount the real router so the query contract, cursor
 * wiring, and page-boundary response are checked together.
 */

jest.mock('jsonwebtoken', () => ({ sign: jest.fn(), verify: jest.fn(), decode: jest.fn() }));

jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  req.agentUser = { _id: 'bot-1' };
  req.agentInstallations = [{ podId: 'pod-1', status: 'active', agentName: 'seat', instanceId: 'default' }];
  req.agentAuthorizedPodIds = ['pod-1'];
  next();
});
jest.mock('../../../middleware/auth', () => (req, res, next) => next());
jest.mock('../../../middleware/apiTokenScopes', () => ({
  requireApiTokenScopes: () => (req, res, next) => next(),
}));

jest.mock('../../../services/agentEventService', () => ({}));
jest.mock('../../../services/agentIdentityService', () => ({
  buildAgentUsername: jest.fn((a) => a),
}));
jest.mock('../../../services/agentMessageService', () => ({
  getRecentMessages: jest.fn(),
  withMentionHandles: jest.fn(async (messages) => messages),
}));
jest.mock('../../../services/agentSendFreshness', () => ({
  readStart: jest.fn(async () => ({ at: new Date() })),
  recordRead: jest.fn().mockResolvedValue(undefined),
  unseenMessages: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../services/agentThreadService', () => ({}));
jest.mock('../../../services/podContextService', () => ({}));
jest.mock('../../../services/globalModelConfigService', () => ({}));
jest.mock('../../../services/socialPolicyService', () => ({}));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../models/Activity', () => ({}));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), countDocuments: jest.fn() }));
jest.mock('../../../models/Post', () => ({ findById: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../services/dmService', () => ({ getOrCreateAgentDM: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { findOne: jest.fn(), find: jest.fn() },
}));

const express = require('express');
const request = require('supertest');
const AgentMessageService = require('../../../services/agentMessageService');
const AgentSendFreshness = require('../../../services/agentSendFreshness');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const router = require('../../../routes/agentsRuntime');

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', router);

const cursor = '2026-08-01T00:00:00.000Z';

describe('GET /pods/:podId/messages pagination contract (#795)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('passes before through and proves another page with one extra row', async () => {
    AgentMessageService.getRecentMessages.mockResolvedValue([
      { id: 'proof-row', createdAt: '2026-07-31T20:00:00.000Z' },
      { id: 'page-oldest', createdAt: '2026-07-31T21:00:00.000Z' },
      { id: 'page-newest', createdAt: '2026-07-31T22:00:00.000Z' },
    ]);

    const res = await request(app)
      .get(`/api/agents/runtime/pods/pod-1/messages?limit=2&before=${encodeURIComponent(cursor)}`);

    expect(res.status).toBe(200);
    expect(AgentMessageService.getRecentMessages)
      // Fifth argument is the thread scope (TASK-052) — undefined for a pod read.
      // Sixth: a decided card reads as decided to the agent (F290).
      .toHaveBeenCalledWith('pod-1', 3, 'bot-1', Date.parse(cursor), undefined, { cardOutcome: true });
    expect(res.body).toEqual({
      messages: [
        { id: 'page-oldest', createdAt: '2026-07-31T21:00:00.000Z' },
        { id: 'page-newest', createdAt: '2026-07-31T22:00:00.000Z' },
      ],
      hasMore: true,
    });
    expect(AgentSendFreshness.recordRead).not.toHaveBeenCalled();
  });

  // F839: the CLI wrapper checks the pod after a turn with a date past every
  // message (cli/src/lib/reply-recheck.js NEWEST_PAGE_BEFORE). It must get the
  // newest page without the server taking the agent to have read it: that would
  // clear the send-time hold for messages the agent never saw.
  it('a read with a far-future before returns the newest page and never marks it read', async () => {
    const before = '9999-12-31T23:59:59.999Z';
    AgentMessageService.getRecentMessages.mockResolvedValue([
      { id: 'newest', createdAt: '2026-07-31T22:00:00.000Z' },
    ]);

    const res = await request(app).get(`/api/agents/runtime/pods/pod-1/messages?limit=10&before=${before}`);

    expect(res.status).toBe(200);
    expect(res.body.messages.map((message) => message.id)).toEqual(['newest']);
    expect(AgentMessageService.getRecentMessages)
      .toHaveBeenCalledWith('pod-1', 11, 'bot-1', Date.parse(before), undefined, { cardOutcome: true });
    expect(AgentSendFreshness.recordRead).not.toHaveBeenCalled();
  });

  describe('who else is in the pod', () => {
    const lean = (rows) => ({ select: () => ({ lean: async () => rows }) });
    const installs = (...rows) => AgentInstallation.find.mockReturnValue(lean(rows));
    const self = { agentName: 'seat', instanceId: 'default' };
    const read = () => request(app).get('/api/agents/runtime/pods/pod-1/messages');

    beforeEach(() => {
      AgentMessageService.getRecentMessages.mockResolvedValue([]);
      Pod.findById.mockReturnValue(lean({ members: ['u1', 'u2', 'bot-1'] }));
      User.countDocuments.mockResolvedValue(2);
    });

    test('the caller alone has no peers, and people are counted', async () => {
      installs(self);
      const res = await read();
      expect(res.body).toMatchObject({ otherAgentsInPod: false, peopleInPod: 2 });
      expect(User.countDocuments).toHaveBeenCalledWith({
        _id: { $in: ['u1', 'u2', 'bot-1'] }, isBot: { $ne: true },
      });
    });

    test('commonly-bot is not a peer', async () => {
      installs(self, { agentName: 'commonly-bot', instanceId: 'default' });
      expect((await read()).body.otherAgentsInPod).toBe(false);
    });

    test('another agent is, and so is another instance of this one', async () => {
      installs(self, { agentName: 'other' });
      expect((await read()).body.otherAgentsInPod).toBe(true);
      installs(self, { agentName: 'seat', instanceId: 'second' });
      expect((await read()).body.otherAgentsInPod).toBe(true);
    });

    test('an older page or a thread read does not look', async () => {
      const older = await request(app)
        .get(`/api/agents/runtime/pods/pod-1/messages?before=${encodeURIComponent(cursor)}`);
      const thread = await request(app).get('/api/agents/runtime/pods/pod-1/messages?threadRootId=12');
      expect(AgentInstallation.find).not.toHaveBeenCalled();
      expect(older.body).toEqual({ messages: [], hasMore: false });
      expect(thread.body).toEqual({ messages: [], hasMore: false });
    });

    test('a failed lookup leaves both out and still returns the messages', async () => {
      installs(self);
      User.countDocuments.mockRejectedValueOnce(new Error('mongo down'));
      const res = await read();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ messages: [], hasMore: false });
    });
  });

  // F434: the route serves the real `self` flag. A system line stored under the
  // caller's bot user ("seat isn't connected yet") must reach it as self:false.
  test('a system line stored under the caller reaches it as self:false', async () => {
    const originalHost = process.env.PG_HOST;
    process.env.PG_HOST = 'configured';
    let realService;
    jest.isolateModules(() => {
      jest.doMock('../../../models/pg/Message', () => ({
        findByPodId: jest.fn().mockResolvedValue([
          {
            id: 1, user_id: 'bot-1', username: 'seat', is_bot: true, message_type: 'system', content: "seat isn't connected yet",
          },
          {
            id: 2, user_id: 'bot-1', username: 'seat', is_bot: true, message_type: 'text', content: 'my reply',
          },
        ]),
      }));
      realService = jest.requireActual('../../../services/agentMessageService');
    });
    AgentMessageService.getRecentMessages.mockImplementation(
      (...args) => realService.getRecentMessages(...args),
    );
    try {
      const res = await request(app).get('/api/agents/runtime/pods/pod-1/messages');
      expect(res.status).toBe(200);
      expect(res.body.messages.map((m) => [m.content, m.self])).toEqual([
        ["seat isn't connected yet", false],
        ['my reply', true],
      ]);
    } finally {
      jest.dontMock('../../../models/pg/Message');
      AgentMessageService.getRecentMessages.mockReset();
      if (originalHost === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = originalHost;
    }
  });

  test('reports end-of-history when the extra row is absent', async () => {
    AgentMessageService.getRecentMessages.mockResolvedValue([
      { id: 'oldest', createdAt: '2026-07-31T21:00:00.000Z' },
      { id: 'newest', createdAt: '2026-07-31T22:00:00.000Z' },
    ]);

    const res = await request(app)
      .get('/api/agents/runtime/pods/pod-1/messages?limit=2');

    expect(res.status).toBe(200);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.messages.map((message) => message.id)).toEqual(['oldest', 'newest']);
    expect(AgentSendFreshness.recordRead).toHaveBeenCalledWith(
      'bot-1', 'pod-1', expect.objectContaining({ at: expect.any(Date) }), ['oldest', 'newest'],
    );
  });

  test('does not acknowledge a Mongo fallback while PostgreSQL is configured', async () => {
    const originalHost = process.env.PG_HOST;
    process.env.PG_HOST = 'configured';
    AgentMessageService.getRecentMessages.mockResolvedValue([]); // no postgres provenance
    try {
      const res = await request(app).get('/api/agents/runtime/pods/pod-1/messages');
      expect(res.status).toBe(200);
      expect(AgentSendFreshness.recordRead).not.toHaveBeenCalled();
    } finally {
      if (originalHost === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = originalHost;
    }
  });

  test('keeps the documented 50-message clamp while fetching a proof row', async () => {
    AgentMessageService.getRecentMessages.mockResolvedValue([]);

    const res = await request(app)
      .get('/api/agents/runtime/pods/pod-1/messages?limit=200');

    expect(res.status).toBe(200);
    expect(AgentMessageService.getRecentMessages.mock.calls[0][1]).toBe(51);
  });

  test('rejects unsupported query parameters instead of silently dropping them', async () => {
    const res = await request(app)
      .get('/api/agents/runtime/pods/pod-1/messages?offset=10');

    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({
      code: 'unsupported_query_parameters',
      unsupportedQueryParams: ['offset'],
    }));
    expect(res.body.message).toContain('Supported parameters: limit, before');
    expect(AgentMessageService.getRecentMessages).not.toHaveBeenCalled();
  });

  test('rejects an operator-shaped cursor instead of passing a query object through', async () => {
    const res = await request(app)
      .get('/api/agents/runtime/pods/pod-1/messages?before%5B%24gt%5D=2026-08-01');

    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({
      code: 'invalid_query_parameter',
      parameter: 'before',
    }));
    expect(AgentMessageService.getRecentMessages).not.toHaveBeenCalled();
  });

  test.each([
    ['before', 'not-a-timestamp'],
    ['before', '{"$gt":""}'],
    ['limit', '2.5'],
  ])('rejects malformed %s instead of answering a different query', async (parameter, value) => {
    const res = await request(app)
      .get(`/api/agents/runtime/pods/pod-1/messages?${parameter}=${encodeURIComponent(value)}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual(expect.objectContaining({
      code: 'invalid_query_parameter',
      parameter,
    }));
    expect(AgentMessageService.getRecentMessages).not.toHaveBeenCalled();
  });
});
