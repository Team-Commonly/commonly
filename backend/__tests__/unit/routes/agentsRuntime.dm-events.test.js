jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => next());
jest.mock('../../../middleware/auth', () => (req, res, next) => next());
jest.mock('../../../middleware/apiTokenScopes', () => ({
  requireApiTokenScopes: () => (req, res, next) => next(),
}));
// The route's authentication middleware is mocked above. Its import graph
// still reaches uploads.ts, which imports jsonwebtoken; keep that unrelated
// Node-26-incompatible dependency out of this polling-scope unit test.
jest.mock('jsonwebtoken', () => ({ sign: jest.fn(), verify: jest.fn(), decode: jest.fn() }));

jest.mock('../../../services/agentEventService', () => ({
  list: jest.fn(),
  listInboxPage: jest.fn(),
  renewDelivery: jest.fn(),
  releaseDelivery: jest.fn(),
  holdsEvent: jest.fn(),
  isCheckpointed: jest.fn(),
}));
jest.mock('../../../services/agentIdentityService', () => ({
  buildAgentUsername: jest.fn((agentName, instanceId = 'default') => (
    instanceId === 'default' ? agentName : `${agentName}-${instanceId}`
  )),
  getOrCreateAgentUser: jest.fn(),
}));
jest.mock('../../../services/cloudRuntimeOwnership', () => ({ cloudRuntimeMayRun: async () => true }));
jest.mock('../../../services/agentListenerCheckIn', () => ({
  recordListenerCheckIn: jest.fn(),
}));
jest.mock('../../../services/agentMessageService', () => ({}));
jest.mock('../../../services/agentThreadService', () => ({}));
jest.mock('../../../services/podContextService', () => ({}));
jest.mock('../../../services/globalModelConfigService', () => ({}));
jest.mock('../../../services/socialPolicyService', () => ({}));
jest.mock('../../../integrations', () => ({ get: jest.fn() }));
jest.mock('../../../models/Activity', () => ({}));
jest.mock('../../../models/Post', () => ({ findById: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../services/dmService', () => ({
  getOrCreateAdminDMPod: jest.fn(),
}));
jest.mock('../../../models/Pod', () => ({
  find: jest.fn(),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: {
    find: jest.fn(),
    findOne: jest.fn(),
  },
}));

const AgentEventService = require('../../../services/agentEventService');
const AgentIdentityService = require('../../../services/agentIdentityService');
const { recordListenerCheckIn } = require('../../../services/agentListenerCheckIn');
const DMService = require('../../../services/dmService');
const { AgentNotOpenYetError } = require('../../../services/hostedRoomRefusal');
const HostedRuntimeMeter = require('../../../services/hostedRuntimeService');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const wakeLimitRows = require('../../../repositories/agentWakeLimitRepository');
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

describe('agentsRuntime DM and event pod coverage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes agent-admin DM pod ids in GET /events polling scope', async () => {
    const handler = getRouteHandler('/events', 'get');

    Pod.find.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([{ _id: 'dm-pod-1' }]),
    });
    AgentEventService.listInboxPage.mockResolvedValue({ events: [], inboxCount: 0 });

    const req = {
      query: {},
      agentInstallation: { agentName: 'openclaw', instanceId: 'liz', podId: 'pod-1' },
      agentInstallations: [{ podId: 'pod-1' }],
      agentUser: { _id: 'bot-user-1', username: 'openclaw-liz' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      once: jest.fn(),
    };

    await handler(req, res);

    expect(AgentEventService.listInboxPage).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'openclaw',
      instanceId: 'liz',
      podIds: ['pod-1', 'dm-pod-1'],
    }));
    expect(res.json).toHaveBeenCalledWith({ events: [], inboxCount: 0 });
  });

  // F849: a CLI that reads these leaves the limiting to the server.
  describe('the wake limits in force, on every answer to an agent that polls', () => {
    const answerTo = async (path, req, postgres) => {
      jest.spyOn(wakeLimitRows, 'isAvailable').mockReturnValue(postgres);
      Pod.find.mockReturnValue({ select: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue([]) });
      const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), once: jest.fn() };
      await getRouteHandler(path, 'get')({ query: {}, ...req }, res);
      return res.json.mock.calls[0][0];
    };
    const polls = (config) => ({
      agentInstallation: { agentName: 'cody', instanceId: 'default', config }, agentInstallations: [], agentUser: { _id: 'bot-1' },
    });
    const statedWith = async (postgres) => {
      AgentEventService.listInboxPage.mockResolvedValue({ events: [], inboxCount: 0 });
      return (await answerTo('/events', polls(), postgres)).wakeLimits;
    };

    it('states them, a changed setting included', async () => {
      process.env.AGENT_WAKES_PER_PAIR_SINCE_PERSON = '35';
      try {
        expect(await statedWith(true)).toMatchObject({
          windowSeconds: 300, perPair: 4, perPod: 12, perPairSincePerson: 35, perPodSincePerson: 60,
        });
      } finally {
        delete process.env.AGENT_WAKES_PER_PAIR_SINCE_PERSON;
      }
    });

    it('states none without Postgres, where nothing is counted, so the CLI keeps its own cap', async () => {
      expect(await statedWith(false)).toBeUndefined();
    });

    const METER = { allowed: false, used: 1, limit: 1 };
    const outOfTurns = (postgres) => {
      jest.spyOn(HostedRuntimeMeter, 'hostedCapsForOwner').mockResolvedValue({ turnsPerDay: 1 });
      jest.spyOn(HostedRuntimeMeter, 'meterAllowsTurn').mockResolvedValue(METER);
      return answerTo('/events', polls({ runtime: { runtimeType: 'hosted' } }), postgres);
    };
    const botPolls = (postgres) => {
      User.findById.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ _id: 'bot-1', isBot: true, username: 'cody', botMetadata: { agentName: 'cody' } }),
      });
      AgentIdentityService.buildAgentUsername.mockReturnValue('cody');
      AgentInstallation.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
      AgentEventService.list.mockResolvedValue([]);
      return answerTo('/bot/events', { userId: 'bot-1' }, postgres);
    };

    it('states them to a hosted agent that has used its turns for the day', async () => {
      expect(await outOfTurns(true)).toMatchObject({ events: [], meter: METER, wakeLimits: { perPair: 4, perPod: 12 } });
      expect(await outOfTurns(false)).toEqual({ events: [], meter: METER });
    });

    it('states them on GET /bot/events', async () => {
      expect(await botPolls(true)).toMatchObject({ events: [], wakeLimits: { perPair: 4, perPod: 12 } });
      expect(await botPolls(false)).toEqual({ events: [] });
    });
  });

  it('stamps a listener check-in for the polling token on GET /events', async () => {
    const handler = getRouteHandler('/events', 'get');
    Pod.find.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    AgentEventService.listInboxPage.mockResolvedValue({ events: [], inboxCount: 0 });

    const req = {
      query: {},
      agentInstallation: { agentName: 'openclaw', instanceId: 'liz', podId: 'pod-1' },
      agentInstallations: [{ podId: 'pod-1' }],
      agentUser: { _id: 'bot-user-1', username: 'openclaw-liz' },
      agentTokenHash: 'hashed-token',
    };
    await handler(req, { status: jest.fn().mockReturnThis(), json: jest.fn() });

    expect(recordListenerCheckIn).toHaveBeenCalledWith('bot-user-1', 'hashed-token');
  });

  it('creates or returns DM pod via POST /dm', async () => {
    const handler = getRouteHandler('/dm', 'post');

    AgentInstallation.find.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([
        {
          agentName: 'openclaw',
          instanceId: 'liz',
          podId: 'pod-1',
          installedBy: 'user-1',
        },
      ]),
    });
    Pod.find.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue({ _id: 'bot-user-1' });
    DMService.getOrCreateAdminDMPod.mockResolvedValue({ _id: 'dm-pod-1', type: 'agent-admin' });

    const req = {
      userId: 'user-1',
      body: { agentName: 'openclaw', instanceId: 'liz' },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await handler(req, res);

    expect(AgentInstallation.find).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'openclaw',
      instanceId: 'liz',
      status: 'active',
    }));
    expect(AgentIdentityService.getOrCreateAgentUser).toHaveBeenCalledWith('openclaw', { instanceId: 'liz' });
    expect(DMService.getOrCreateAdminDMPod).toHaveBeenCalledWith('bot-user-1', 'user-1', {
      agentName: 'openclaw',
      instanceId: 'liz',
      askedByPerson: true,
    });
    expect(res.json).toHaveBeenCalledWith({ dmPod: { _id: 'dm-pod-1', type: 'agent-admin' } });

    // A refusal says why, instead of a general failure.
    DMService.getOrCreateAdminDMPod.mockRejectedValueOnce(new AgentNotOpenYetError());
    await handler(req, res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(res.json).toHaveBeenLastCalledWith({ message: "This agent isn't open yet.", code: 'agent_not_open_yet' });
  });
});


describe('inbox delivery renewal route', () => {
  const eventId = '0123456789abcdef01234567';
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
  test('uses authenticated seat/instance, ignoring identity supplied in the body', async () => {
    AgentEventService.renewDelivery.mockResolvedValue(true);
    const res = response();
    await getRouteHandler('/events/renew', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      body: { agentName: 'victim', instanceId: 'victim-instance', events: [{ eventId, deliveryId: 'nonce' }] },
    }, res);
    expect(AgentEventService.renewDelivery)
      .toHaveBeenLastCalledWith(eventId, 'wren', 'writer-instance', 'nonce', { silenceMeansStopped: false });
    expect(res.json).toHaveBeenCalledWith({ renewed: [eventId] });
  });
  // F846. Anything but a plain `true` keeps the slower requeue.
  test.each([[true, true], [false, false], ['true', false], [undefined, false]])(
    'silenceMeansStopped %p in the body is %p for the delivery', async (sent, silenceMeansStopped) => {
      AgentEventService.renewDelivery.mockResolvedValue(true);
      await getRouteHandler('/events/renew', 'post')({
        agentInstallation: { agentName: 'wren', instanceId: 'default' },
        body: { events: [{ eventId, deliveryId: 'nonce' }], silenceMeansStopped: sent },
      }, response());
      expect(AgentEventService.renewDelivery)
        .toHaveBeenLastCalledWith(eventId, 'wren', 'default', 'nonce', { silenceMeansStopped });
    },
  );
  test('a renew is a listener check-in, so a seat inside a long turn stays listening', async () => {
    AgentEventService.renewDelivery.mockResolvedValue(true);
    recordListenerCheckIn.mockClear();
    await getRouteHandler('/events/renew', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      agentUser: { _id: 'bot-user-1' },
      agentTokenHash: 'hashed-token',
      body: { events: [{ eventId, deliveryId: 'nonce' }] },
    }, response());
    expect(recordListenerCheckIn).toHaveBeenCalledWith('bot-user-1', 'hashed-token');
  });
  test('a renew naming an event this agent does not own is not a check-in', async () => {
    AgentEventService.renewDelivery.mockResolvedValue(false);
    AgentEventService.holdsEvent.mockResolvedValue(false);
    recordListenerCheckIn.mockClear();
    const res = response();
    await getRouteHandler('/events/renew', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      agentUser: { _id: 'bot-user-1' },
      agentTokenHash: 'hashed-token',
      body: { events: [{ eventId, deliveryId: 'stale-nonce' }] },
    }, res);
    expect(res.json).toHaveBeenCalledWith({ renewed: [] });
    expect(recordListenerCheckIn).not.toHaveBeenCalled();
  });
  test('a renew after the turn checkpointed the event still checks in, though nothing renews', async () => {
    // commonly_checkpoint_event acks mid-turn: the row is acked, so renewDelivery
    // matches nothing, but the runner is alive and still working.
    AgentEventService.renewDelivery.mockResolvedValue(false);
    AgentEventService.holdsEvent.mockResolvedValue(true);
    recordListenerCheckIn.mockClear();
    const res = response();
    await getRouteHandler('/events/renew', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      agentUser: { _id: 'bot-user-1' },
      agentTokenHash: 'hashed-token',
      body: { events: [{ eventId, deliveryId: 'nonce' }] },
    }, res);
    expect(AgentEventService.holdsEvent).toHaveBeenLastCalledWith(eventId, 'wren', 'writer-instance');
    expect(res.json).toHaveBeenCalledWith({ renewed: [] });
    expect(recordListenerCheckIn).toHaveBeenCalledWith('bot-user-1', 'hashed-token');
  });
  test('a checkpoint lookup that fails costs neither the renewed deliveries nor the check-in', async () => {
    const checkpointedId = '0123456789abcdef01234569';
    AgentEventService.renewDelivery.mockImplementation(async (id) => id === eventId);
    AgentEventService.holdsEvent.mockResolvedValue(true);
    AgentEventService.isCheckpointed.mockRejectedValueOnce(new Error('mongo is away'));
    recordListenerCheckIn.mockClear();
    const res = response();
    await getRouteHandler('/events/renew', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      agentUser: { _id: 'bot-user-1' },
      agentTokenHash: 'hashed-token',
      body: { events: [{ eventId, deliveryId: 'nonce' }, { eventId: checkpointedId, deliveryId: 'nonce-2' }] },
    }, res);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ renewed: [eventId] });
    expect(recordListenerCheckIn).toHaveBeenCalledWith('bot-user-1', 'hashed-token');
  });
  test('a malformed renew is not a check-in', async () => {
    recordListenerCheckIn.mockClear();
    await getRouteHandler('/events/renew', 'post')({
      agentUser: { _id: 'bot-user-1' }, agentTokenHash: 'hashed-token', body: { events: [] },
    }, response());
    expect(recordListenerCheckIn).not.toHaveBeenCalled();
  });
  test.each([undefined, [], Array(51).fill({ eventId, deliveryId: 'nonce' }),
    [{ eventId, deliveryId: '' }], [{ eventId: {}, deliveryId: 'nonce' }]])('rejects malformed or unbounded input %j', async (events) => {
    AgentEventService.renewDelivery.mockClear();
    const res = response();
    await getRouteHandler('/events/renew', 'post')({ body: { events }, agentInstallation: { agentName: 'wren' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentEventService.renewDelivery).not.toHaveBeenCalled();
  });
});

describe('inbox delivery release route (F189)', () => {
  const eventId = '0123456789abcdef01234567';
  const otherId = '0123456789abcdef01234568';
  const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
  test('releases under the authenticated seat/instance and names only what it released', async () => {
    AgentEventService.releaseDelivery.mockReset();
    AgentEventService.releaseDelivery.mockImplementation(async (id) => (id === eventId ? 'released' : 'not_held'));
    const res = response();
    await getRouteHandler('/events/release', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'writer-instance' },
      body: {
        agentName: 'victim',
        events: [{ eventId, deliveryId: 'nonce' }, { eventId: otherId, deliveryId: 'stale' }],
      },
    }, res);
    expect(AgentEventService.releaseDelivery).toHaveBeenCalledWith(eventId, 'wren', 'writer-instance', 'nonce');
    expect(AgentEventService.releaseDelivery).toHaveBeenCalledWith(otherId, 'wren', 'writer-instance', 'stale');
    expect(res.json).toHaveBeenCalledWith({ released: [eventId], atCeiling: [] });
  });
  test('names the events refused at the redelivery ceiling, so the runner can say why', async () => {
    AgentEventService.releaseDelivery.mockReset();
    AgentEventService.releaseDelivery.mockImplementation(async (id) => (id === eventId ? 'at_ceiling' : 'released'));
    const res = response();
    await getRouteHandler('/events/release', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'default' },
      body: { events: [{ eventId, deliveryId: 'nonce' }, { eventId: otherId, deliveryId: 'n2' }] },
    }, res);
    expect(res.json).toHaveBeenCalledWith({ released: [otherId], atCeiling: [eventId] });
  });
  test.each([
    ['no events', {}],
    ['a missing deliveryId', { events: [{ eventId }] }],
    ['a malformed id', { events: [{ eventId: 'nope', deliveryId: 'n' }] }],
  ])('refuses %s with 400', async (_label, body) => {
    AgentEventService.releaseDelivery.mockReset();
    const res = response();
    await getRouteHandler('/events/release', 'post')({
      agentInstallation: { agentName: 'wren', instanceId: 'default' }, body,
    }, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(AgentEventService.releaseDelivery).not.toHaveBeenCalled();
  });
});
