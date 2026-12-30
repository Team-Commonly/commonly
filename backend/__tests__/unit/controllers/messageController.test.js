const messageController = require('../../../controllers/messageController');
const Pod = require('../../../models/Pod');
const MongoMessage = require('../../../models/Message');
const PGMessage = require('../../../models/pg/Message');
const AgentMentionService = require('../../../services/agentMentionService');
const { AgentInstallation } = require('../../../models/AgentRegistry');

// This suite mocks the pod model; the write fence's own cases run on real
// stores in accountDeletionSoloPods.test.js.
jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
// No database here. The mark on a decision that the message answered is tested
// on real stores in deleteMessage.pg.test.js.
jest.mock('../../../services/decisionAnswerText', () => ({ markAnswerLeaving: jest.fn(async () => {}) }));
jest.mock('../../../models/Pod');
jest.mock('../../../models/Message', () => ({
  create: jest.fn(),
  deleteOne: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
}));
jest.mock('../../../models/pg/Message');
jest.mock('../../../services/agentMentionService', () => {
  const { isAutoRoutedDmPod } = jest.requireActual('../../../services/agentMentionService');
  return {
    enqueueMentions: jest.fn().mockResolvedValue({ enqueued: [], implicit: [], skipped: [] }),
    enqueueDmEvent: jest.fn().mockResolvedValue({ enqueued: [], skipped: [] }),
    isAutoRoutedDmPod,
  };
});
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { countDocuments: jest.fn() },
}));
jest.mock('../../../config/socket', () => ({
  getIO: jest.fn(),
}));
jest.mock('../../../services/threadRootResolver', () => ({
  resolveThreadRoot: jest.fn(),
  assertReplyTargetInPod: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/onboardingMarks', () => ({ markPodOpened: jest.fn(), markStartPicked: jest.fn() }));
const mockProposeNewPodFirstTask = jest.fn();
jest.mock('../../../services/newPodFirstTaskService', () => ({
  proposeNewPodFirstTask: (...args) => mockProposeNewPodFirstTask(...args),
}));
const mockActorForBotCaller = jest.fn().mockResolvedValue(null);
jest.mock('../../../services/messageActorService', () => ({
  actorForBotCaller: (...args) => mockActorForBotCaller(...args),
}));
const { markPodOpened, markStartPicked } = require('../../../services/onboardingMarks');
// The gate's own rules are pinned in services/welcomeHostedStart.test.js; here,
// that every page served goes through it. Pass-through unless a test says so.
jest.mock('../../../services/welcomeHostedStart', () => ({
  gateWelcomeHostedActions: jest.fn(async (messages) => messages),
}));
const { gateWelcomeHostedActions } = require('../../../services/welcomeHostedStart');

const socketConfig = require('../../../config/socket');
const { resolveThreadRoot, assertReplyTargetInPod } = require('../../../services/threadRootResolver');

describe('messageController', () => {
  beforeEach(() => {
    AgentInstallation.countDocuments.mockResolvedValue(0);
    // The reply-rejection mutation control deliberately prepares a Mongo
    // fallback that the correct path must not consume. Reset these two mocks
    // so that unused one-shot values cannot leak into the next case.
    MongoMessage.create.mockReset();
    MongoMessage.findById.mockReset();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getMessages', () => {
    // Reads follow PG_HOST like the writes; the unit setup unsets it.
    const OLD_PG_HOST = process.env.PG_HOST;
    beforeEach(() => { process.env.PG_HOST = 'localhost'; });
    afterEach(() => {
      if (OLD_PG_HOST === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = OLD_PG_HOST;
    });

    it('returns 400 if podId is missing', async () => {
      const req = { params: {}, query: {}, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it.each(['2019-02-30', '+002026-01-01T00:00:00.000Z', '1900-02-29', '2026-04-31', '+078915-01-01T00:00:00.000Z', '0000-01-01T00:00:00Z', 'garbage', ['2026-01-01', '2026-01-02']])(
      'rejects invalid pagination timestamp %j without querying either message store', async (before) => {
        PGMessage.findByPodId.mockClear();
        MongoMessage.find.mockClear();
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await messageController.getMessages({ params: { podId: 'p1' }, query: { before }, user: { id: 'u1' } }, res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(PGMessage.findByPodId).not.toHaveBeenCalled();
        expect(MongoMessage.find).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['2024-02-29', '2024-02-29T00:00:00.000Z'],
      ['2026-10-24T12:30:15.123Z', '2026-10-24T12:30:15.123Z'],
      ['2026-10-24T12:30:15+02:00', '2026-10-24T10:30:15.000Z'],
    ])('keeps a valid calendar cursor %s on the PG path', async (before, canonical) => {
      Pod.findById.mockResolvedValue({ members: ['u1'] });
      PGMessage.findByPodId.mockResolvedValue([]);
      MongoMessage.find.mockClear();
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages({ params: { podId: 'p1' }, query: { before }, user: { id: 'u1' } }, res);
      expect(PGMessage.findByPodId).toHaveBeenLastCalledWith('p1', 50, canonical);
      expect(MongoMessage.find).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith([]);
    });

    it('returns 404 if pod not found', async () => {
      Pod.findById.mockResolvedValue(null);
      const req = { params: { podId: 'p1' }, query: {}, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns 401 if user not a member', async () => {
      Pod.findById.mockResolvedValue({ members: ['other-user'] });
      const req = { params: { podId: 'p1' }, query: {}, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
    });

    it('returns messages for valid member', async () => {
      const mockMessages = [{ id: 1, content: 'test' }];
      Pod.findById.mockResolvedValue({ members: ['u1'] });
      PGMessage.findByPodId.mockResolvedValue(mockMessages);
      const req = { params: { podId: 'p1' }, query: {}, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages(req, res);
      expect(res.json).toHaveBeenCalledWith(mockMessages);
    });

    // TASK-290: the welcome's in-place hosted start is decided by its author,
    // server-side, on the page as served, on both stores.
    it('serves every page through the welcome start gate, for this pod and reader', async () => {
      const page = [{ id: 41, user_id: 'bot-1', payload: { kind: 'starts', starts: [] } }];
      const gated = [{ id: 41, gated: true }];
      Pod.findById.mockResolvedValue({ members: ['u1'] });
      PGMessage.findByPodId.mockResolvedValue(page);
      gateWelcomeHostedActions.mockResolvedValueOnce(gated);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages({ params: { podId: 'p1' }, query: {}, user: { id: 'u1' } }, res);
      expect(gateWelcomeHostedActions).toHaveBeenCalledWith(page, 'p1', 'u1');
      expect(res.json).toHaveBeenCalledWith(gated);

      // The Mongo store (no PG_HOST) serves through the same gate.
      delete process.env.PG_HOST;
      MongoMessage.find.mockReturnValue({
        populate: () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) }),
      });
      gateWelcomeHostedActions.mockResolvedValueOnce(gated);
      const fallback = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages({ params: { podId: 'p1' }, query: {}, user: { id: 'u1' } }, fallback);
      expect(gateWelcomeHostedActions).toHaveBeenLastCalledWith([], 'p1', 'u1');
      expect(fallback.json).toHaveBeenCalledWith(gated);
    });

    it('marks a first look at the pod only on the first page, after access is granted', async () => {
      const pod = { members: ['u1'], createdBy: 'u1' };
      Pod.findById.mockResolvedValue(pod);
      PGMessage.findByPodId.mockResolvedValue([]);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.getMessages({ params: { podId: 'p1' }, query: {}, user: { id: 'u1' } }, res);
      expect(markPodOpened).toHaveBeenCalledWith('u1', pod);

      markPodOpened.mockClear();
      await messageController.getMessages({ params: { podId: 'p1' }, query: { before: '2026-10-14T00:00:00Z' }, user: { id: 'u1' } }, res);
      expect(markPodOpened).not.toHaveBeenCalled();
    });

    it('does not mark anything for someone who cannot view the pod', async () => {
      Pod.findById.mockResolvedValue({ members: ['other-user'], createdBy: 'other-user' });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.getMessages({ params: { podId: 'p1' }, query: {}, user: { id: 'u1' } }, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(markPodOpened).not.toHaveBeenCalled();
    });
  });

  describe('createMessage', () => {
    // The write follows PG_HOST like the socket and agent paths; the unit
    // setup unsets it, so the PostgreSQL cases opt in here.
    const OLD_PG_HOST = process.env.PG_HOST;
    beforeEach(() => { process.env.PG_HOST = 'localhost'; });
    afterEach(() => {
      if (OLD_PG_HOST === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = OLD_PG_HOST;
    });

    describe('with no PostgreSQL configured (no PG_HOST)', () => {
      beforeEach(() => { delete process.env.PG_HOST; });

      it('writes the send to MongoDB, the only store, instead of failing it with 503', async () => {
        const row = {
          _id: { toString: () => 'mongo-1' },
          podId: { toString: () => 'p1' },
          userId: { toString: () => 'u1' },
          content: 'hello',
          messageType: 'text',
        };
        Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
        MongoMessage.create.mockResolvedValueOnce(row);
        MongoMessage.findById.mockReturnValueOnce({ populate: jest.fn().mockResolvedValue(row) });
        const req = { params: { podId: 'p1' }, body: { content: 'hello' }, user: { id: 'u1' } };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

        await messageController.createMessage(req, res);

        expect(PGMessage.create).not.toHaveBeenCalled();
        expect(MongoMessage.create).toHaveBeenCalledWith({
          podId: 'p1', userId: 'u1', content: 'hello', messageType: 'text',
        });
        expect(res.status).not.toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'mongo-1', content: 'hello' }));
      });

      it('refuses a reply, which a MongoDB row cannot carry', async () => {
        Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
        const req = {
          params: { podId: 'p1' },
          body: { content: 'a reply', replyToMessageId: 'parent-1' },
          user: { id: 'u1' },
        };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

        await messageController.createMessage(req, res);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'REPLY_REQUIRES_POSTGRES' }));
        expect(MongoMessage.create).not.toHaveBeenCalled();
        expect(PGMessage.create).not.toHaveBeenCalled();
      });
    });

    it('turns the creator\'s first answer into one proposal while preserving explicit delivery', async () => {
      Pod.findById.mockResolvedValue({
        members: ['u1'], type: 'chat', createdBy: 'u1',
        firstTaskOnboarding: { stage: 'awaiting-input' },
      });
      PGMessage.create.mockResolvedValue({ id: 42, content: 'https://github.com/acme/widget' });
      mockProposeNewPodFirstTask.mockResolvedValue(true);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage({
        params: { podId: 'p1' }, body: { content: 'https://github.com/acme/widget' },
        user: { id: 'u1' },
      }, res);
      expect(mockProposeNewPodFirstTask).toHaveBeenCalledWith({
        podId: 'p1', userId: 'u1', content: 'https://github.com/acme/widget',
      });
      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        onlyExplicitMentions: true,
      }));
    });

    it.each(['thanks!', 'ok sounds good'])('passes %j to normal Scout wake when it is not an answer', async (content) => {
      Pod.findById.mockResolvedValue({
        members: ['u1'], type: 'chat', createdBy: 'u1',
        firstTaskOnboarding: { stage: 'awaiting-input' },
      });
      PGMessage.create.mockResolvedValue({ id: 42, content });
      mockProposeNewPodFirstTask.mockResolvedValue(false);
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage({
        params: { podId: 'p1' }, body: { content }, user: { id: 'u1' },
      }, res);
      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.objectContaining({ content }),
      }));
      expect(AgentMentionService.enqueueMentions.mock.calls.at(-1)[0]).not.toHaveProperty('onlyExplicitMentions');
    });

    it('delivers an explicit mention of another agent on the first answer', async () => {
      const content = '@aria please review support tickets weekly';
      Pod.findById.mockResolvedValue({
        members: ['u1'], type: 'chat', createdBy: 'u1',
        firstTaskOnboarding: { stage: 'awaiting-input' },
      });
      PGMessage.create.mockResolvedValue({ id: 42, content });
      mockProposeNewPodFirstTask.mockResolvedValue(true);
      AgentMentionService.enqueueMentions.mockResolvedValueOnce({
        enqueued: ['aria'], implicit: [], skipped: [],
      });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage({
        params: { podId: 'p1' }, body: { content }, user: { id: 'u1' },
      }, res);
      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.objectContaining({ content }), onlyExplicitMentions: true,
      }));
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        agentDelivery: expect.objectContaining({ enqueued: 1 }),
      }));
    });

    it('returns 400 if podId is missing', async () => {
      const req = { params: {}, body: { content: 'test' }, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('creates message successfully for valid member', async () => {
      const mockMessage = { id: 1, content: 'test' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue(mockMessage);
      AgentInstallation.countDocuments.mockResolvedValueOnce(2);
      const req = {
        params: { podId: 'p1' },
        body: { content: 'test' },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage(req, res);
      expect(res.json).toHaveBeenCalledWith({
        ...mockMessage,
        agentDelivery: {
          enqueued: 0, implicit: [], agentsInPod: 2, woken: 0, wokenAgents: [],
        },
      });
      expect(AgentMentionService.enqueueMentions).toHaveBeenCalled();
      expect(AgentMentionService.enqueueDmEvent).not.toHaveBeenCalled();
    });

    it('reports mention delivery and active-agent count for a regular pod', async () => {
      const mockMessage = { id: 3, content: '@aria can you help?' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue(mockMessage);
      AgentMentionService.enqueueMentions.mockResolvedValueOnce({
        enqueued: ['openclaw'], implicit: [], skipped: [],
      });
      AgentInstallation.countDocuments.mockResolvedValueOnce(2);
      const req = {
        params: { podId: 'p1' },
        body: { content: '@aria can you help?', replyToMessageId: 'm1' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        replyToMessageId: 'm1',
      }));
      expect(AgentInstallation.countDocuments).toHaveBeenCalledWith({
        podId: 'p1', status: 'active',
      });
      expect(res.json).toHaveBeenCalledWith({
        ...mockMessage,
        agentDelivery: {
          enqueued: 1, implicit: [], agentsInPod: 2, woken: 0, wokenAgents: [],
        },
      });
    });

    // TASK-278: a reply's target must be in the
    // reply's pod, or this pod's preview shows another pod's message.
    it('refuses a reply whose target is in another pod, before anything is written', async () => {
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      const err = Object.assign(new Error('the message being replied to is not in this pod'), {
        name: 'ThreadRootError', code: 'reply_target_unavailable',
      });
      assertReplyTargetInPod.mockRejectedValueOnce(err);
      const req = { params: { podId: 'p1' }, body: { content: 'a reply', replyToMessageId: '500' }, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(assertReplyTargetInPod).toHaveBeenCalledWith({ podId: 'p1', replyToMessageId: '500' });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'the message being replied to is not in this pod', code: 'reply_target_unavailable',
      });
      expect(PGMessage.create).not.toHaveBeenCalled();
      expect(AgentMentionService.enqueueMentions).not.toHaveBeenCalled();
    });

    it('a store failure in that check is left to the write, which answers it', async () => {
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      assertReplyTargetInPod.mockRejectedValueOnce(new Error('PostgreSQL unavailable'));
      PGMessage.create.mockResolvedValueOnce({ id: 'pg-9', content: 'a reply' });
      PGMessage.findById.mockResolvedValueOnce({ id: 'pg-9', content: 'a reply' });
      const req = { params: { podId: 'p1' }, body: { content: 'a reply', replyToMessageId: '100' }, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(PGMessage.create).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(400);
    });

    it('rejects a reply when PostgreSQL is unavailable instead of silently dropping its parent edge', async () => {
      const unsafeFallbackRow = {
        _id: { toString: () => 'mongo-reply' },
        podId: { toString: () => 'p1' },
        userId: { toString: () => 'u1' },
        content: 'a reply',
        messageType: 'text',
      };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockRejectedValueOnce(new Error('PostgreSQL unavailable'));
      // If the guard is removed, this is the real-looking Mongo row the old
      // fallback would return; the test must then fail rather than masking the
      // silent data loss behind a mock error.
      MongoMessage.create.mockResolvedValueOnce(unsafeFallbackRow);
      MongoMessage.findById.mockReturnValueOnce({
        populate: jest.fn().mockResolvedValue(unsafeFallbackRow),
      });
      const req = {
        params: { podId: 'p1' },
        body: { content: 'a reply', replyToMessageId: 'parent-1' },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Messages are temporarily unavailable. Please try again shortly.',
        code: 'MESSAGE_STORE_UNAVAILABLE',
      });
      expect(MongoMessage.create).not.toHaveBeenCalled();
      expect(AgentMentionService.enqueueMentions).not.toHaveBeenCalled();
    });

    it('hands every sent message to the start-pick mark with the sender and the pod', async () => {
      const pod = { members: ['u1'], type: 'chat', createdBy: 'u1' };
      Pod.findById.mockResolvedValue(pod);
      PGMessage.create.mockResolvedValueOnce({ id: 'pg-1', content: 'Start a pod for a project' });
      PGMessage.findById.mockResolvedValueOnce({ id: 'pg-1', content: 'Start a pod for a project' });
      const req = { params: { podId: 'p1' }, body: { content: 'Start a pod for a project' }, user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(res.json).toHaveBeenCalled();
      expect(markStartPicked).toHaveBeenCalledWith('u1', pod, 'Start a pod for a project');
    });

    it('does not reject or duplicate a reply when PG INSERT succeeded but its post-write read fails', async () => {
      const createdReply = { id: 'pg-reply', content: 'a reply' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValueOnce(createdReply);
      PGMessage.findById.mockRejectedValueOnce(new Error('PostgreSQL read unavailable'));
      const req = {
        params: { podId: 'p1' },
        body: { content: createdReply.content, replyToMessageId: 'parent-1' },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(MongoMessage.create).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        id: createdReply.id, content: createdReply.content,
      }));
    });

    it('fails a non-reply with 503 when PostgreSQL is unavailable, writing nothing to MongoDB (TASK-503)', async () => {
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockRejectedValueOnce(new Error('PostgreSQL unavailable'));
      const req = {
        params: { podId: 'p1' },
        body: { content: 'ordinary message' },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Messages are temporarily unavailable. Please try again shortly.',
        code: 'MESSAGE_STORE_UNAVAILABLE',
      });
      expect(MongoMessage.create).not.toHaveBeenCalled();
      expect(AgentMentionService.enqueueMentions).not.toHaveBeenCalled();
    });

    it('uses the joined PG author for a JWT-posted chat wake', async () => {
      const pgMessage = {
        id: 31,
        content: '@aria please review this',
        userId: { _id: 'u1', username: 'sam' },
      };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue({ id: 31 });
      PGMessage.findById.mockResolvedValueOnce(pgMessage);
      const req = {
        params: { podId: 'p1' },
        body: { content: pgMessage.content },
        // JWT auth supplies the id, not the username.
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        message: pgMessage,
        username: 'sam',
      }));
    });

    it('uses the raw PG username for a JWT-posted chat wake without a joined author', async () => {
      const pgMessage = {
        id: 33,
        content: '@aria please review this',
        username: 'sam',
      };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue({ id: 33 });
      PGMessage.findById.mockResolvedValueOnce(pgMessage);
      const req = {
        params: { podId: 'p1' },
        body: { content: pgMessage.content },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(AgentMentionService.enqueueMentions).toHaveBeenCalledWith(expect.objectContaining({
        message: pgMessage,
        username: 'sam',
      }));
    });

    it('counts wake-on-message targets so the composer hint stays truthful (#914)', async () => {
      const mockMessage = { id: 4, content: 'hello with no mention' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue(mockMessage);
      // The Guide's wake-on-message path: nothing mention-enqueued, one woken.
      AgentMentionService.enqueueMentions.mockResolvedValueOnce({
        enqueued: [], implicit: [], skipped: [], woken: ['guide'],
      });
      AgentInstallation.countDocuments.mockResolvedValueOnce(1);
      const req = {
        params: { podId: 'p1' },
        body: { content: 'hello with no mention' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(res.json).toHaveBeenCalledWith({
        ...mockMessage,
        agentDelivery: {
          enqueued: 0, implicit: [], agentsInPod: 1, woken: 1, wokenAgents: ['guide'],
        },
      });
    });

    it('enqueues dm.message events for agent-admin pods', async () => {
      const mockMessage = { id: 2, content: 'hello dm' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'agent-admin' });
      PGMessage.create.mockResolvedValue(mockMessage);
      const req = {
        params: { podId: 'p2' },
        body: { content: 'hello dm' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(AgentMentionService.enqueueDmEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          podId: 'p2',
          message: mockMessage,
          userId: 'u1',
        }),
      );
      const response = res.json.mock.calls[0][0];
      expect(response).not.toHaveProperty('agentDelivery');
      expect(AgentInstallation.countDocuments).not.toHaveBeenCalled();
    });

    it('uses the joined PG author for a JWT-posted DM wake', async () => {
      const pgMessage = {
        id: 32,
        content: 'hello from the web UI',
        userId: { _id: 'u1', username: 'sam' },
      };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'agent-room' });
      PGMessage.create.mockResolvedValue({ id: 32 });
      PGMessage.findById.mockResolvedValueOnce(pgMessage);
      const req = {
        params: { podId: 'p2' },
        body: { content: pgMessage.content },
        user: { id: 'u1' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(AgentMentionService.enqueueDmEvent).toHaveBeenCalledWith(expect.objectContaining({
        message: pgMessage,
        username: 'sam',
      }));
    });

    it.each(['agent-room', 'agent-dm'])('omits agentDelivery for %s pods', async (type) => {
      const mockMessage = { id: 4, content: 'hello dm' };
      Pod.findById.mockResolvedValue({ members: ['u1'], type });
      PGMessage.create.mockResolvedValue(mockMessage);
      const req = {
        params: { podId: 'p2' },
        body: { content: 'hello dm' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

      await messageController.createMessage(req, res);

      expect(res.json.mock.calls[0][0]).not.toHaveProperty('agentDelivery');
      expect(AgentInstallation.countDocuments).not.toHaveBeenCalled();
    });

    // #646: the newMessage broadcast dropped replyTo, so live viewers saw
    // replies without their quoted context until a reload re-fetched the
    // joined row.
    it('broadcasts replyTo on the newMessage socket emit', async () => {
      const replyTo = {
        id: 'm1', content: 'original message', username: 'bob', userId: 'u2',
      };
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      PGMessage.create.mockResolvedValue({ id: 'm9' });
      PGMessage.findById.mockResolvedValue({ id: 'm9', content: 'a reply', replyTo });
      const emit = jest.fn();
      socketConfig.getIO.mockReturnValue({ to: jest.fn(() => ({ emit })) });

      const req = {
        params: { podId: 'p1' },
        body: { content: 'a reply', replyToMessageId: 'm1' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage(req, res);

      expect(emit).toHaveBeenCalledWith('newMessage', expect.objectContaining({ replyTo }));
    });

    // #646's lesson one field over: without
    // thread_root_id on the broadcast, every live viewer rendered an
    // in-thread reply as a TOP-LEVEL message until refresh, and open
    // threads never updated live. The agent path (#1175) carries it; the
    // human path was the gap.
    it('broadcasts thread_root_id on the newMessage socket emit', async () => {
      Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
      resolveThreadRoot.mockResolvedValue(57577);
      PGMessage.create.mockResolvedValue({ id: 'm10' });
      PGMessage.findById.mockResolvedValue({
        id: 'm10', content: 'thread detail', thread_root_id: 57577, reply_to_message_id: null,
      });
      const emit = jest.fn();
      socketConfig.getIO.mockReturnValue({ to: jest.fn(() => ({ emit })) });

      const req = {
        params: { podId: 'p1' },
        body: { content: 'thread detail', threadRootId: '57577' },
        user: { id: 'u1', username: 'alice' },
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.createMessage(req, res);

      expect(emit).toHaveBeenCalledWith('newMessage', expect.objectContaining({
        thread_root_id: 57577,
      }));
    });
  });

  describe('deleteMessage', () => {
    const OLD_PG_HOST = process.env.PG_HOST;
    beforeEach(() => { process.env.PG_HOST = 'localhost'; });
    afterEach(() => {
      if (OLD_PG_HOST === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = OLD_PG_HOST;
    });

    it('returns 404 when message not found', async () => {
      PGMessage.resolveId.mockResolvedValue(null);
      PGMessage.findById.mockResolvedValue(null);
      const req = { params: { id: 'm1' }, userId: 'u1', user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('deletes the resolved PG row and the legacy copy for a copied Mongo id', async () => {
      PGMessage.resolveId.mockResolvedValue('41');
      PGMessage.findById.mockResolvedValue({ user_id: 'u1', pod_id: 'p1', legacy_mongo_id: '123456789012345678901234' });
      PGMessage.delete.mockResolvedValue({ id: 41 });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage({ params: { id: '123456789012345678901234' }, userId: 'u1' }, res);
      expect(PGMessage.delete).toHaveBeenCalledWith('41');
      expect(MongoMessage.deleteOne).toHaveBeenCalledWith({ $or: [
        { reconciledPgId: 41 }, { _id: '123456789012345678901234' },
      ] });
      expect(MongoMessage.findByIdAndDelete).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
    });

    it('with PG down, answers a retryable 503 and touches neither store', async () => {
      PGMessage.resolveId.mockRejectedValue(new Error('PG unavailable'));
      MongoMessage.findById.mockResolvedValue({ _id: 'm1', userId: 'u1', podId: 'p1' });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage({ params: { id: '123456789012345678901234' }, userId: 'u1' }, res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'MESSAGE_STORE_UNAVAILABLE' }));
      expect(MongoMessage.findById).not.toHaveBeenCalled();
      expect(PGMessage.delete).not.toHaveBeenCalled();
      expect(MongoMessage.deleteOne).not.toHaveBeenCalled();
      expect(MongoMessage.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('with PG configured, a Mongo-only row PG never had is not found', async () => {
      PGMessage.resolveId.mockResolvedValue(null);
      MongoMessage.findById.mockResolvedValue({ _id: 'mongo-only', userId: 'u1', podId: 'p1' });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage({ params: { id: 'mongo-only' }, userId: 'u1' }, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(MongoMessage.findById).not.toHaveBeenCalled();
      expect(MongoMessage.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('without PG configured, deletes the Mongo row and never asks PG', async () => {
      delete process.env.PG_HOST;
      MongoMessage.findById.mockResolvedValue({ _id: 'mongo-only', userId: 'u1', podId: 'p1' });
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage({ params: { id: 'mongo-only' }, userId: 'u1' }, res);
      expect(MongoMessage.findByIdAndDelete).toHaveBeenCalledWith('mongo-only');
      expect(PGMessage.resolveId).not.toHaveBeenCalled();
      expect(PGMessage.delete).not.toHaveBeenCalled();
    });

    // F169: two deletes can both pass the lookup; only the one whose own
    // delete removed the row records it. The other answers 404, records
    // nothing and leaves the cleanup to the winner.
    const deleteRecords = (spy) => spy.mock.calls.filter(([line]) => String(line).includes('message deleted'));

    it('records a PG delete only when this call removed the row', async () => {
      const info = jest.spyOn(console, 'info').mockImplementation(() => {});
      try {
        PGMessage.resolveId.mockResolvedValue('41');
        PGMessage.findById.mockResolvedValue({ id: '41', user_id: 'u1', pod_id: 'p1' });
        PGMessage.delete.mockResolvedValueOnce({ id: 41 }).mockResolvedValueOnce(undefined);
        const won = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const lost = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await messageController.deleteMessage({ params: { id: '41' }, userId: 'u1' }, won);
        MongoMessage.deleteOne.mockClear();
        await messageController.deleteMessage({ params: { id: '41' }, userId: 'u1' }, lost);
        expect(won.json).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
        expect(lost.status).toHaveBeenCalledWith(404);
        expect(lost.json).not.toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
        expect(MongoMessage.deleteOne).not.toHaveBeenCalled();
        expect(deleteRecords(info)).toHaveLength(1);
      } finally {
        info.mockRestore();
      }
    });

    it('records a Mongo delete only when this call removed the row', async () => {
      delete process.env.PG_HOST;
      const info = jest.spyOn(console, 'info').mockImplementation(() => {});
      try {
        MongoMessage.findById.mockResolvedValue({ _id: 'mongo-only', userId: 'u1', podId: 'p1' });
        MongoMessage.findByIdAndDelete.mockResolvedValueOnce({ _id: 'mongo-only' }).mockResolvedValueOnce(null);
        const won = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        const lost = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await messageController.deleteMessage({ params: { id: 'mongo-only' }, userId: 'u1' }, won);
        await messageController.deleteMessage({ params: { id: 'mongo-only' }, userId: 'u1' }, lost);
        expect(won.json).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
        expect(lost.status).toHaveBeenCalledWith(404);
        expect(deleteRecords(info)).toHaveLength(1);
      } finally {
        info.mockRestore();
      }
    });

    it('deletes message successfully for message owner', async () => {
      const mockMessage = { user_id: 'u1', pod_id: 'p1' };
      PGMessage.resolveId.mockResolvedValue('1');
      PGMessage.findById.mockResolvedValue(mockMessage);
      PGMessage.delete.mockResolvedValue({ id: 1 });
      const req = { params: { id: '1' }, userId: 'u1', user: { id: 'u1' } };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await messageController.deleteMessage(req, res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Message deleted', files: [] }));
    });
  });
});

// F655: a bot row posting through the person route with a user token records
// its owner; a person's post records nothing.
describe('messageController agent author (F655)', () => {
  const OLD_PG_HOST = process.env.PG_HOST;
  beforeEach(() => {
    process.env.PG_HOST = 'localhost';
    AgentInstallation.countDocuments.mockResolvedValue(0);
  });
  afterEach(() => {
    jest.clearAllMocks();
    if (OLD_PG_HOST === undefined) delete process.env.PG_HOST;
    else process.env.PG_HOST = OLD_PG_HOST;
  });

  const post = async (extra) => {
    Pod.findById.mockResolvedValue({ members: ['u1'], type: 'chat' });
    PGMessage.create.mockResolvedValue({ id: 1, content: 'done' });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await messageController.createMessage({
      params: { podId: 'p1' }, body: { content: 'done' }, user: { id: 'u1' }, ...extra,
    }, res);
    return res;
  };

  it('records the owner of a bot row posting with a user token', async () => {
    const botCaller = { username: 'nova', botMetadata: { agentName: 'openclaw', instanceId: 'nova' } };
    mockActorForBotCaller.mockResolvedValueOnce({ ownerUserId: '64b000000000000000000001' });
    await post({ botCaller });
    expect(mockActorForBotCaller).toHaveBeenCalledWith('p1', 'u1', botCaller);
    expect(PGMessage.create).toHaveBeenCalledWith(
      'p1', 'u1', 'done', 'text', null, null, null, null, null, null, false, null,
      { ownerUserId: '64b000000000000000000001' },
    );
  });

  it("a person's post records no actor and keeps the old write", async () => {
    await post({});
    expect(mockActorForBotCaller).not.toHaveBeenCalled();
    expect(PGMessage.create).toHaveBeenCalledWith('p1', 'u1', 'done', 'text', null, null, null);
  });
});
