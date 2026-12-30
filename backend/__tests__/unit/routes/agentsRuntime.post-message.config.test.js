const catalogueRevision = require('../../../config/uiCardCatalogueRevision.json');
jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => next());
jest.mock('../../../middleware/auth', () => (req, res, next) => next());
jest.mock('../../../middleware/apiTokenScopes', () => ({
  requireApiTokenScopes: () => (req, res, next) => next(),
}));

jest.mock('../../../services/agentEventService', () => ({ hasPendingWake: jest.fn(async () => false) }));
jest.mock('../../../services/agentIdentityService', () => ({
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot-1' }),
  ensureAgentInPod: jest.fn(),
}));
jest.mock('../../../services/agentMessageService', () => ({
  postMessage: jest.fn(),
  getRecentMessages: jest.fn(),
  sanitizeAgentContent: jest.fn((content) => content),
}));
jest.mock('../../../services/agentSendFreshness', () => ({
  readStart: jest.fn(async () => ({ at: new Date('2026-10-24T00:00:00Z') })),
  recordRead: jest.fn(),
  recordCatchUp: jest.fn(),
  unseenMessages: jest.fn().mockResolvedValue(null),
  deliveredTriggerIds: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../../services/mentionNonMemberNoticeService', () => ({
  findNonMemberMentionNotices: jest.fn(),
}));
jest.mock('../../../services/agentThreadService', () => ({}));
jest.mock('../../../services/podContextService', () => ({ getPodContext: jest.fn() }));
jest.mock('../../../services/globalModelConfigService', () => ({}));
jest.mock('../../../services/socialPolicyService', () => ({}));
// agentsRuntime mounts its upload route at module load. This test exercises
// the message route only, so isolate the upload stack (and its JWT/native
// dependency chain) rather than making this route contract test depend on it.
jest.mock('../../../routes/uploads', () => ({
  uploadSingle: () => (req, res, next) => next(),
  handleUpload: jest.fn(),
}));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../models/Activity', () => ({}));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/AgentCredential', () => ({ findOne: jest.fn() }));
jest.mock('../../../models/Post', () => ({ findById: jest.fn() }));
jest.mock('../../../models/File', () => ({ findOne: jest.fn(), deleteOne: jest.fn() }));
jest.mock('../../../services/objectStore', () => ({ getObjectStore: jest.fn() }));
jest.mock('../../../models/Pod', () => ({
  find: jest.fn(),
  findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ type: 'chat' }) }) })),
}));
jest.mock('../../../services/dmService', () => ({ getOrCreateAgentDM: jest.fn(), canViewPod: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { findOne: jest.fn(), find: jest.fn(), updateOne: jest.fn() },
}));

const DMService = require('../../../services/dmService');
const AgentMessageService = require('../../../services/agentMessageService');
const AgentSendFreshness = require('../../../services/agentSendFreshness');
const AgentEventService = require('../../../services/agentEventService');
const PodContextService = require('../../../services/podContextService');
const File = require('../../../models/File');
const { getObjectStore } = require('../../../services/objectStore');
const { findNonMemberMentionNotices } = require('../../../services/mentionNonMemberNoticeService');
const router = require('../../../routes/agentsRuntime');

const getRouteHandler = (path, method) => {
  const layer = router.stack.find((entry) => (
    entry.route
    && entry.route.path === path
    && entry.route.methods[method]
  ));
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
};

describe('agentsRuntime post message installation config forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findNonMemberMentionNotices.mockResolvedValue([]);
  });

  it('passes installation config to AgentMessageService.postMessage', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockResolvedValue({ success: true });

    const req = {
      params: { podId: 'pod-1' },
      body: { content: 'hello', metadata: { sourceEventId: 'evt-1' }, messageType: 'text' },
      agentInstallation: {
        podId: 'pod-1',
        agentName: 'openclaw',
        instanceId: 'tarik',
        displayName: 'Tarik',
        config: { errorRouting: { ownerDm: true } },
      },
      agentInstallations: [
        {
          podId: 'pod-1',
          agentName: 'openclaw',
          instanceId: 'tarik',
          displayName: 'Tarik',
          config: { errorRouting: { ownerDm: true } },
        },
      ],
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await handler(req, res);

    expect(AgentMessageService.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'openclaw',
      instanceId: 'tarik',
      podId: 'pod-1',
      content: 'hello',
      messageType: 'text',
      installationConfig: { errorRouting: { ownerDm: true } },
    }));
    expect(res.json).toHaveBeenCalledWith({ success: true, mentionNotices: [] });
  });

  it('forwards the optional summary and kind and returns contract warnings on a 200', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    const warnings = [{ code: 'kind_unknown', message: 'kind must be one of …' }];
    AgentMessageService.postMessage.mockResolvedValue({ success: true, warnings });
    const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik' };
    const req = {
      params: { podId: 'pod-1' },
      body: {
        content: 'hello', summary: 'Fixed it', kind: 'reasoning', receipt: { adapter: 'claude', turns: 1 },
      },
      agentInstallation: installation,
      agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);

    expect(AgentMessageService.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: 'hello', summary: 'Fixed it', kind: 'reasoning', receipt: { adapter: 'claude', turns: 1 },
    }));
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, warnings, mentionNotices: [] });
  });

  it('wakes the agents a stored post names, as its poster (F62)', async () => {
    // eslint-disable-next-line global-require
    const AgentMentionService = require('../../../services/agentMentionService');
    const fanOut = jest.spyOn(AgentMentionService, 'enqueueAgentPost').mockResolvedValue({});
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    const message = { id: 9, content: 'over to you @scout' };
    AgentMessageService.postMessage.mockResolvedValue({ success: true, message });
    const installation = {
      podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', displayName: 'Tarik', config: {},
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler({
      params: { podId: 'pod-1' },
      body: { content: 'over to you @scout', messageType: 'text' },
      agentUser: { _id: 'bot-1', username: 'openclaw-tarik' },
      agentInstallation: installation,
      agentInstallations: [installation],
    }, res);

    expect(fanOut).toHaveBeenCalledWith({
      podId: 'pod-1', message, userId: 'bot-1', username: 'openclaw-tarik',
    });
    fanOut.mockRestore();
  });

  it('returns structured non-member feedback in the MCP post result', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockResolvedValue({
      success: true, message: { id: 'm1', content: 'Please review @rhea' },
    });
    findNonMemberMentionNotices.mockResolvedValue([{ code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: "rhea isn't in this pod. Invite them, or ask in a pod they're in." }]);
    const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', config: {} };
    const req = {
      params: { podId: 'pod-1' }, body: { content: 'Please review @rhea' },
      agentUser: { _id: 'bot-1' },
      agentInstallation: installation, agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);

    expect(findNonMemberMentionNotices).toHaveBeenCalledWith('pod-1', 'Please review @rhea', 'bot-1');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      mentionNotices: [{ code: 'MENTION_NOT_IN_POD', handle: 'rhea', message: "rhea isn't in this pod. Invite them, or ask in a pod they're in." }],
      notice: "rhea isn't in this pod. Invite them, or ask in a pod they're in.",
    }));
  });

  describe('a wake the limit held (F821, F849)', () => {
    // eslint-disable-next-line global-require
    const AgentMentionService = require('../../../services/agentMentionService');
    const post = async (content) => {
      AgentMessageService.postMessage.mockResolvedValue({ success: true, message: { id: 'm1', content } });
      const installation = {
        podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', config: {},
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await getRouteHandler('/pods/:podId/messages', 'post')({
        params: { podId: 'pod-1' },
        body: { content },
        agentUser: { _id: 'bot-1' },
        agentInstallation: installation,
        agentInstallations: [installation],
      }, res);
      return res.json.mock.calls[0][0];
    };
    let fanOut;
    beforeEach(() => { fanOut = jest.spyOn(AgentMentionService, 'enqueueAgentPost'); });
    afterEach(() => { fanOut.mockRestore(); jest.useRealTimers(); });

    it('is named in the answer to the post, with why', async () => {
      fanOut.mockResolvedValue({
        held: [{
          handle: 'rhea', agentName: 'rhea', instanceId: 'default', limit: 'pair', until: '2026-12-29T09:05:00.000Z',
        }],
      });
      const answer = await post('@rhea over to you');
      expect(answer.mentionNotices).toEqual([expect.objectContaining({ code: 'WAKE_HELD', handle: 'rhea' })]);
      expect(answer.notice).toContain('@rhea was not woken: you have woken @rhea too often here');
      expect(answer.notice).toContain('after about 09:05 UTC, or sooner if a person writes here');
      expect(answer.success).toBe(true);
    });

    it('is named too when the post names nobody, as in a private chat', async () => {
      fanOut.mockResolvedValue({
        held: [{
          handle: 'rhea', agentName: 'rhea', instanceId: 'default', limit: 'pair', until: null,
        }],
      });
      const answer = await post('and what about the second one?');
      expect(answer.mentionNotices).toEqual([expect.objectContaining({ code: 'WAKE_HELD', handle: 'rhea' })]);
    });

    it('answers a post nobody was held for without a notice', async () => {
      fanOut.mockResolvedValue({ held: [] });
      const answer = await post('done');
      expect(answer.mentionNotices).toEqual([]);
      expect(answer.notice).toBeUndefined();
    });

    it('answers anyway when the fan-out is slow', async () => {
      jest.useFakeTimers();
      fanOut.mockReturnValue(new Promise(() => {}));
      const answer = post('@rhea over to you');
      await jest.advanceTimersByTimeAsync(5_000);
      expect((await answer).mentionNotices).toEqual([]);
    });
  });

  it('still reports a successful post if the advisory lookup fails', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockResolvedValue({
      success: true, message: { id: 'm1', content: '@rhea please review' },
    });
    findNonMemberMentionNotices.mockRejectedValueOnce(new Error('lookup unavailable'));
    const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', config: {} };
    const req = {
      params: { podId: 'pod-1' }, body: { content: '@rhea please review' },
      agentInstallation: installation, agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await handler(req, res);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        success: true, message: { id: 'm1', content: '@rhea please review' }, mentionNotices: [],
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('returns a retryable 503 when the message store is unavailable (TASK-503)', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockRejectedValueOnce(Object.assign(
      new Error('Messages are temporarily unavailable. Please try again shortly.'),
      { code: 'MESSAGE_STORE_UNAVAILABLE', statusCode: 503 },
    ));
    const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', config: {} };
    const req = {
      params: { podId: 'pod-1' }, body: { content: 'hello' },
      agentInstallation: installation, agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await handler(req, res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Messages are temporarily unavailable. Please try again shortly.',
        code: 'MESSAGE_STORE_UNAVAILABLE',
      });
    } finally {
      warn.mockRestore();
    }
  });

  // answeringMessageId tells the answer rule which message a post answers
  // (agentAnswerService): it completes "Give your agent its first task" and
  // suppresses a needs-you row. Only the native runtime sets it, from its run's
  // own trigger. A CAP request (and every MCP tool, which posts through this
  // route) cannot name one, or any agent could close someone's onboarding card.
  it('never forwards answeringMessageId from a request body', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
    const installation = {
      podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', displayName: 'Tarik', config: {},
    };
    const req = {
      params: { podId: 'pod-1' },
      body: { content: 'hello', messageType: 'text', answeringMessageId: '78385' },
      agentInstallation: installation,
      agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await handler(req, res);

    expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
    expect(AgentMessageService.postMessage.mock.calls[0][0]).not.toHaveProperty('answeringMessageId');
  });

  it('holds an unseen conversation and permits an explicit override', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'tarik', config: {} };
    const req = {
      params: { podId: 'pod-1' }, body: { content: 'hello' }, agentUser: { _id: 'bot-1' },
      agentInstallation: installation, agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const hold = { code: 'unseen_messages', unseenCount: 4, messages: [{ id: '7' }] };
    AgentSendFreshness.unseenMessages.mockResolvedValueOnce(hold);

    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(hold);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();

    req.body.continueAnyway = true;
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
    await handler(req, res);
    expect(AgentSendFreshness.unseenMessages).toHaveBeenCalledTimes(1);
    expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
  });
});

// F490: the post route exempts the message a delivered event for this agent
// named, when the post answers it (thread root or reply target). The lookup is
// the service's; the route passes only what the post names.
describe('F490: the waking mention on the CAP post route', () => {
  const installation = { podId: 'pod-1', agentName: 'codex', instanceId: 'sre-ops', config: {} };
  const send = (body) => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    const req = {
      params: { podId: 'pod-1' }, body, agentUser: { _id: 'bot-1' },
      agentInstallation: installation, agentInstallations: [installation],
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    return handler(req, res).then(() => res);
  };

  beforeEach(() => {
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
  });

  it('asks about the thread root and the reply target, and exempts what it names', async () => {
    AgentSendFreshness.deliveredTriggerIds.mockResolvedValueOnce(['133559']);
    await send({ content: 'done', threadRootId: '133559', replyToMessageId: '133600' });
    expect(AgentSendFreshness.deliveredTriggerIds).toHaveBeenCalledWith({
      agentName: 'codex', instanceId: 'sre-ops', podId: 'pod-1', candidateIds: ['133559', '133600'],
    });
    expect(AgentSendFreshness.unseenMessages).toHaveBeenCalledWith('bot-1', 'pod-1', { exemptMessageIds: ['133559'] });
  });

  it('a post that answers nothing asks no lookup and exempts nothing', async () => {
    await send({ content: 'hello' });
    expect(AgentSendFreshness.deliveredTriggerIds).not.toHaveBeenCalled();
    expect(AgentSendFreshness.unseenMessages).toHaveBeenCalledWith('bot-1', 'pod-1', { exemptMessageIds: [] });
  });

  // A failed lookup must fail toward delivery: with no exemption, the unread
  // trigger itself would count as unseen and hold the reply (CodeRabbit, #4096).
  it('a failed lookup lets the reply through, even with its trigger still unread', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    AgentSendFreshness.deliveredTriggerIds.mockRejectedValueOnce(new Error('mongo blip'));
    // The trigger is still unread, so the freshness check, if asked, would hold.
    AgentSendFreshness.unseenMessages.mockResolvedValue({
      code: 'unseen_messages', unseenCount: 1, messages: [{ id: '133559' }],
    });
    try {
      const res = await send({ content: 'done', threadRootId: '133559' });
      expect(res.status).not.toHaveBeenCalledWith(409);
      expect(res.status).not.toHaveBeenCalledWith(500);
      expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('trigger lookup failed'), 'mongo blip');
    } finally {
      AgentSendFreshness.unseenMessages.mockResolvedValue(null);
      warn.mockRestore();
    }
  });

  it('a failed lookup still runs the pod authorization check first', async () => {
    const handler = getRouteHandler('/pods/:podId/messages', 'post');
    AgentSendFreshness.deliveredTriggerIds.mockRejectedValue(new Error('mongo blip'));
    try {
      const req = {
        params: { podId: 'pod-2' }, body: { content: 'done', threadRootId: '133559' }, agentUser: { _id: 'bot-1' },
        agentInstallation: installation, agentInstallations: [installation],
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await handler(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(AgentSendFreshness.deliveredTriggerIds).not.toHaveBeenCalled();
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    } finally {
      AgentSendFreshness.deliveredTriggerIds.mockResolvedValue([]);
    }
  });

  it('still holds what the lookup does not name', async () => {
    const hold = { code: 'unseen_messages', unseenCount: 1, messages: [{ id: '133601' }] };
    AgentSendFreshness.deliveredTriggerIds.mockResolvedValueOnce([]);
    AgentSendFreshness.unseenMessages.mockResolvedValueOnce(hold);
    const res = await send({ content: 'done', threadRootId: '999' });
    expect(AgentSendFreshness.deliveredTriggerIds).toHaveBeenCalledWith({
      agentName: 'codex', instanceId: 'sre-ops', podId: 'pod-1', candidateIds: ['999'],
    });
    expect(AgentSendFreshness.unseenMessages).toHaveBeenCalledWith('bot-1', 'pod-1', { exemptMessageIds: [] });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });
});

describe('agent card route boundary', () => {
  const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'default', config: {} };
  const payload = { ...catalogueRevision, kind: 'ui', v: 1, lang: 'openui@1', source: 'root = Text("hello")' };
  const handler = getRouteHandler('/pods/:podId/messages', 'post');
  const req = (body) => ({ params: { podId: 'pod-1' }, body: { continueAnyway: true, ...body },
    agentInstallation: installation, agentInstallations: [installation] });
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
  beforeEach(() => { jest.clearAllMocks(); findNonMemberMentionNotices.mockResolvedValue([]); });
  it('returns a visible 400 reason for an unknown catalogue revision before writing', async () => {
    const res = response();
    await handler(req({ messageType: 'card', payload: { ...payload, catalogRev: 999 }, content: 'fallback' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'invalid_ui_card', message: expect.stringContaining('catalogRev'),
    }));
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });
  it('forwards a validated UI payload unchanged to the durable message writer', async () => {
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
    const res = response();
    await handler(req({ messageType: 'card', payload, content: 'fallback' }), res);
    expect(AgentMessageService.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      messageType: 'card', payload, content: 'fallback',
    }));
    expect(res.status).not.toHaveBeenCalled();
  });
  it('refuses system messages without a payload before persistence', async () => {
    const res = response();
    await handler(req({ messageType: 'system', content: 'hello' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    expect(findNonMemberMentionNotices).not.toHaveBeenCalled();
  });
  it.each([
    { ...payload, kind: 'approval' },
    { ...payload, source: 'root = Text("hello")\nq = Query("secret", {})' },
    { ...payload, source: 'root = Unknown("hello")' },
  ])('refuses unsafe cards before persistence or mention fan-out %#', async (badPayload) => {
    const res = response();
    await handler(req({ messageType: 'card', payload: badPayload, content: 'fallback' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    expect(findNonMemberMentionNotices).not.toHaveBeenCalled();
  });
  it('refuses a fallback that the existing sanitizer suppresses', async () => {
    AgentMessageService.sanitizeAgentContent.mockReturnValueOnce('');
    const res = response();
    await handler(req({ messageType: 'card', payload, content: 'NO_REPLY' }), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });
  it('keeps the pod authorization check ahead of parsing', async () => {
    const res = response();
    await handler({ ...req({ payload }), params: { podId: 'other' } }, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
  });
});

describe('bot-token send-time freshness', () => {
  const user = {
    _id: 'bot-1', username: 'openclaw', isBot: true,
    botMetadata: { agentName: 'openclaw', instanceId: 'default' },
  };
  // The /bot/* routes take a pod id only as an ObjectId.
  const botPodId = '6a0000000000000000000001';
  const req = { params: { podId: botPodId }, userId: 'bot-1', query: {}, body: { content: 'hello' } };
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

  beforeEach(() => {
    jest.clearAllMocks();
    require('../../../models/User').findById.mockReturnValue({ lean: async () => user });
    require('../../../models/AgentRegistry').AgentInstallation.findOne.mockReturnValue({
      lean: async () => ({ agentName: 'openclaw', instanceId: 'default', displayName: 'OpenClaw' }),
    });
  });

  it.each(['ui', 'approval'])('validates bot-token card kind %s before writing', async (kind) => {
    const payload = { ...catalogueRevision, kind, v: 1, lang: 'openui@1', source: 'root = Text("hello")' };
    AgentMessageService.postMessage.mockResolvedValue({ success: true });
    const res = response();
    await getRouteHandler('/bot/pods/:podId/messages', 'post')({ ...req,
      body: { content: 'fallback', messageType: 'card', payload, continueAnyway: true } }, res);
    if (kind === 'ui') {
      expect(AgentMessageService.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        content: 'fallback', messageType: 'card', payload,
      }));
      expect(res.status).not.toHaveBeenCalled();
    } else {
      expect(res.status).toHaveBeenCalledWith(400);
      expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
      expect(findNonMemberMentionNotices).not.toHaveBeenCalled();
    }
  });
  it('refuses system messages without a payload on the bot-token route', async () => {
    const res = response();
    await getRouteHandler('/bot/pods/:podId/messages', 'post')({ ...req,
      body: { content: 'hello', messageType: 'system', continueAnyway: true } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();
    expect(findNonMemberMentionNotices).not.toHaveBeenCalled();
  });

  it('stamps only a successful bot-token message read and holds a stale post', async () => {
    const messages = [{ id: 'm1', content: 'new message' }];
    Object.defineProperty(messages, 'readSource', { value: 'postgres' });
    AgentMessageService.getRecentMessages.mockResolvedValue(messages);
    const get = getRouteHandler('/bot/pods/:podId/messages', 'get');
    const getRes = response();
    await get(req, getRes);
    expect(getRes.json).toHaveBeenCalledWith({ messages });
    expect(AgentSendFreshness.recordRead).toHaveBeenCalledWith(
      'bot-1', botPodId, expect.objectContaining({ at: expect.any(Date) }), ['m1'],
    );

    AgentSendFreshness.unseenMessages.mockResolvedValueOnce({ code: 'unseen_messages', unseenCount: 1 });
    const post = getRouteHandler('/bot/pods/:podId/messages', 'post');
    const heldRes = response();
    await post(req, heldRes);
    expect(heldRes.status).toHaveBeenCalledWith(409);
    expect(AgentMessageService.postMessage).not.toHaveBeenCalled();

    AgentMessageService.postMessage.mockResolvedValueOnce({ success: true });
    const allowedRes = response();
    await post({ ...req, body: { content: 'hello', continueAnyway: true } }, allowedRes);
    expect(allowedRes.json).toHaveBeenCalledWith({ success: true });
    expect(AgentMessageService.postMessage).toHaveBeenCalledTimes(1);
  });

  it('stamps bot-token context only when its recent messages were read', async () => {
    const get = getRouteHandler('/bot/pods/:podId/context', 'get');
    PodContextService.getPodContext.mockResolvedValueOnce({ _recentMessagesRead: false, summary: 'cached' });
    await get(req, response());
    expect(AgentSendFreshness.recordRead).not.toHaveBeenCalled();

    PodContextService.getPodContext.mockResolvedValueOnce({ _recentMessagesRead: true, summary: 'fresh' });
    const res = response();
    await get(req, res);
    expect(AgentSendFreshness.recordRead).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ summary: 'fresh' });
  });
});

describe('attachment freshness', () => {
  const installation = { podId: 'pod-1', agentName: 'openclaw', instanceId: 'default' };
  const req = {
    params: { podId: 'pod-1', fileName: 'file-1.txt' },
    agentUser: { _id: 'bot-1' },
    agentInstallation: installation,
    agentInstallations: [installation],
  };
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

  beforeEach(() => jest.clearAllMocks());

  it('holds before upload when the pod has unseen messages', async () => {
    const handler = getRouteHandler('/pods/:podId/send-freshness', 'get');
    const hold = { code: 'unseen_messages', unseenCount: 1 };
    AgentSendFreshness.unseenMessages.mockResolvedValueOnce(hold);
    const res = response();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining(hold));
  });

  // F839: a driver holding a finished reply asks here whether the agent is
  // about to see the unread messages anyway, in a turn of their own.
  describe('whether another wake is waiting', () => {
    const hold = { code: 'unseen_messages', unseenCount: 1 };
    const answer = async (unseen = hold) => {
      AgentSendFreshness.unseenMessages.mockResolvedValueOnce(unseen);
      const res = response();
      await getRouteHandler('/pods/:podId/send-freshness', 'get')(req, res);
      return res.json.mock.calls[0][0];
    };

    it.each([true, false])('the hold says %s, for this agent in this pod', async (waiting) => {
      AgentEventService.hasPendingWake.mockResolvedValueOnce(waiting);
      expect(await answer()).toEqual({ ...hold, wakeWaiting: waiting });
      expect(AgentEventService.hasPendingWake).toHaveBeenCalledWith({
        agentName: installation.agentName, instanceId: installation.instanceId || 'default', podId: 'pod-1',
      });
    });

    it('a failed read leaves it out and still answers the hold', async () => {
      AgentEventService.hasPendingWake.mockRejectedValueOnce(new Error('mongo down'));
      expect(await answer()).toEqual(hold);
    });

    // The driver's own read may be what marked the messages read.
    it('is said with nothing unread too, and left out when it cannot be read', async () => {
      AgentEventService.hasPendingWake.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('mongo down'));
      expect(await answer(null)).toEqual({ ok: true, wakeWaiting: true });
      expect(await answer(null)).toEqual({ ok: true });
    });
  });

  it('keeps a published file card outside any cleanup route', async () => {
    const post = getRouteHandler('/pods/:podId/messages', 'post');
    AgentMessageService.postMessage.mockResolvedValue({ success: true, message: { id: 'm1' } });
    const res = response();
    await post({
      ...req,
      body: { content: '[[upload:file-1.txt|report.txt|42|document]]', continueAnyway: true },
    }, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(() => getRouteHandler('/pods/:podId/uploads/:fileName', 'delete')).toThrow('Route not found');
    expect(File.deleteOne).not.toHaveBeenCalled();
    expect(getObjectStore).not.toHaveBeenCalled();
  });
});


describe('explicit catch-up', () => {
  const handler = getRouteHandler('/pods/:podId/catch-up', 'post');
  const installation = { podId: 'pod-1', agentName: 'openclaw' };
  const req = { params: { podId: 'pod-1' }, body: { confirmSkipHistory: true },
    agentUser: { _id: 'bot-1' }, agentInstallation: installation };
  const response = () => ({ status: jest.fn().mockReturnThis(), set: jest.fn(), json: jest.fn() });
  beforeEach(() => {
    jest.clearAllMocks();
    DMService.canViewPod.mockResolvedValue(true);
    AgentMessageService.getRecentMessages.mockResolvedValue([{ id: '1', content: 'tail' }]);
    AgentSendFreshness.recordCatchUp.mockResolvedValue({ skippedCount: 14000 });
  });
  it('requires explicit confirmation and pod authorization before any reads or cursor writes', async () => {
    const noConfirm = response();
    await handler({ ...req, body: {} }, noConfirm);
    expect(noConfirm.status).toHaveBeenCalledWith(400);
    const wrongPod = response();
    await handler({ ...req, params: { podId: 'other' } }, wrongPod);
    expect(wrongPod.status).toHaveBeenCalledWith(403);
    expect(AgentSendFreshness.readStart).not.toHaveBeenCalled();
    expect(AgentSendFreshness.recordCatchUp).not.toHaveBeenCalled();
  });
  it('captures the fence before fetching a bounded tail and reports skipped history', async () => {
    const res = response();
    const original = process.env.PG_HOST;
    delete process.env.PG_HOST;
    try { await handler(req, res); } finally {
      if (original === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = original;
    }
    expect(AgentSendFreshness.readStart.mock.invocationCallOrder[0])
      .toBeLessThan(AgentMessageService.getRecentMessages.mock.invocationCallOrder[0]);
    expect(AgentMessageService.getRecentMessages).toHaveBeenCalledWith('pod-1', 20, 'bot-1', undefined, undefined, { cardOutcome: true });
    expect(AgentSendFreshness.recordCatchUp).toHaveBeenCalledWith('bot-1', 'pod-1', expect.any(Object), ['1']);
    expect(res.json).toHaveBeenCalledWith({ messages: [{ id: '1', content: 'tail' }],
      catchUp: { skippedCount: 14000, through: expect.any(Object) } });
  });
  it('does not acknowledge a Mongo fallback while PostgreSQL is configured', async () => {
    const original = process.env.PG_HOST;
    process.env.PG_HOST = 'configured';
    const res = response();
    try { await handler(req, res); } finally {
      if (original === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = original;
    }
    expect(res.status).toHaveBeenCalledWith(503);
    expect(AgentSendFreshness.recordCatchUp).not.toHaveBeenCalled();
  });
  it('returns a retryable failure instead of a receipt when the cursor write fails', async () => {
    const original = process.env.PG_HOST;
    delete process.env.PG_HOST;
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    AgentSendFreshness.recordCatchUp.mockRejectedValueOnce(down);
    const res = response();
    try { await handler(req, res); } finally {
      if (original === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = original;
    }
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ catchUp: expect.anything() }));
  });

  it('does not ask for a retry when the same request would fail again', async () => {
    const original = process.env.PG_HOST;
    delete process.env.PG_HOST;
    AgentSendFreshness.recordCatchUp.mockRejectedValueOnce(new TypeError('Cannot read properties of undefined'));
    const res = response();
    try { await handler(req, res); } finally {
      if (original === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = original;
    }
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ message: 'Failed to catch up on pod history' });
  });

  it('refuses a scoped token whose canonical agent cannot view the pod, before reading or advancing', async () => {
    DMService.canViewPod.mockResolvedValueOnce(false);
    const res = response();
    await handler(req, res);
    expect(DMService.canViewPod).toHaveBeenCalledWith('bot-1', { type: 'chat' });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(AgentSendFreshness.readStart).not.toHaveBeenCalled();
    expect(AgentMessageService.getRecentMessages).not.toHaveBeenCalled();
    expect(AgentSendFreshness.recordCatchUp).not.toHaveBeenCalled();
  });

});


describe('send freshness through real legacy-token HTTP authentication', () => {
  const express = require('express');
  const request = require('supertest');
  const realAuth = jest.requireActual('../../../middleware/agentRuntimeAuth');
  const User = require('../../../models/User');
  const Credential = require('../../../models/AgentCredential');
  const { AgentInstallation } = require('../../../models/AgentRegistry');
  const Identity = require('../../../services/agentIdentityService');
  const { hash } = require('../../../utils/secret');
  const token = 'cm_agent_legacy_fixture';
  const app = express();
  app.get('/api/agents/runtime/pods/:podId/send-freshness', realAuth,
    getRouteHandler('/pods/:podId/send-freshness', 'get'));
  beforeEach(() => {
    jest.clearAllMocks();
    Credential.findOne.mockResolvedValue(null);
    User.findOne.mockResolvedValue(null);
    const installation = { _id: 'legacy-install', podId: 'pod-1', agentName: 'openclaw', instanceId: 'legacy',
      runtimeTokens: [{ tokenHash: hash(token), lastUsedAt: new Date() }] };
    AgentInstallation.findOne.mockResolvedValue(installation);
    AgentInstallation.find.mockResolvedValue([installation]);
    AgentSendFreshness.unseenMessages.mockResolvedValue(null);
  });
  it('resolves a canonical identity when legacy auth has no bot User and returns freshness', async () => {
    await request(app).get('/api/agents/runtime/pods/pod-1/send-freshness')
      .set('Authorization', `Bearer ${token}`).expect(200, { ok: true, wakeWaiting: false });
    expect(Identity.getOrCreateAgentUser).toHaveBeenCalledWith('openclaw', {
      instanceId: 'legacy', displayName: undefined,
    });
    expect(AgentSendFreshness.unseenMessages).toHaveBeenCalledWith('bot-1', 'pod-1');
  });
  it('still refuses another pod before canonical identity resolution or freshness lookup', async () => {
    await request(app).get('/api/agents/runtime/pods/other/send-freshness')
      .set('Authorization', `Bearer ${token}`).expect(403);
    expect(Identity.getOrCreateAgentUser).not.toHaveBeenCalled();
    expect(AgentSendFreshness.unseenMessages).not.toHaveBeenCalled();
  });
});
