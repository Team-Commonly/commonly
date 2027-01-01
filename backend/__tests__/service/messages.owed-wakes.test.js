/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F856 — a chat message and the wake it owes its pod's agents survive a crash
 * together.
 *
 * A message was stored first and its agents were woken afterwards. A server that
 * stopped in between kept the message and lost the wake, and a wake that failed
 * could answer a person with an error for a message that was already saved. The
 * wake is now stored in the message's own INSERT, and a job sends what is still owed.
 *
 * A stop is a step that never returns, so nothing after it runs. The real routes,
 * the real mention path and real Mongo; the message store is the tier's: pg-mem on
 * the shipped tables at Tier 0, migrated PostgreSQL at Tier 1.
 */
const express = require('express');
const request = require('supertest');
const {
  REAL_PG, openMessageStore, serve, stopAt, stopServing,
} = require('../utils/crashSuite');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

// The models read `pool` from config/db-pg when they load; this holder is filled
// with the tier's pool before they are required.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../config/socket', () => ({ getIO: () => null }));
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

jest.setTimeout(180000);
const MINUTE = 60 * 1000;
const tokenOf = (name) => `cm_agent_owed_message_${name}`;
const later = (minutes) => new Date(Date.now() + minutes * MINUTE);

describe('a chat message and the wake it owes (F856)', () => {
  const pgHost = process.env.PG_HOST;
  let server;
  let store;
  let pool;
  let models;
  let services;
  let owner;
  let agents;
  let pod;

  beforeAll(async () => {
    if (!REAL_PG) process.env.PG_HOST = 'pg-mem';
    await setupMongoDb();
    store = await openMessageStore();
    pool = store.pool;
    mockDbPg.pool = pool;
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    models = {
      AgentEvent: require('../../models/AgentEvent'),
      AgentInstallation: require('../../models/AgentRegistry').AgentInstallation,
      ApprovalAction: require('../../models/ApprovalAction'),
      DecisionRequest: require('../../models/DecisionRequest'),
      DigestState: require('../../models/AgentDigestState'),
      FirstMessage: require('../../models/PodMemberFirstMessage'),
      PGMessage: require('../../models/pg/Message'),
      PGPod: require('../../models/pg/Pod'),
      Pod: require('../../models/Pod'),
      Task: require('../../models/Task'),
      User: require('../../models/User'),
    };
    services = {
      events: require('../../services/agentEventService'),
      identity: require('../../services/agentIdentityService'),
      posts: require('../../services/agentMessageService'),
      approvals: require('../../services/approvalActionService'),
      decisions: require('../../services/decisionRequestService'),
      systemLines: require('../../services/systemActionLineService'),
      notStarted: require('../../services/turnNotStartedLineService'),
      handoffs: require('../../services/askFallbackService'),
      reach: require('../../services/neverConnectedMentionService'),
      hostedTurns: require('../../services/nativeRuntimeService'),
      heldWakes: require('../../services/heldWakePassService'),
      passOn: require('../../services/messageClaimHandoffService'),
      wakeLimits: require('../../repositories/agentWakeLimitRepository'),
      owedWakes: require('../../repositories/messageOwedWakeRepository'),
      taskWakes: require('../../services/taskOwedWakes'),
    };
    const app = express();
    app.use(express.json());
    app.use('/api/messages', require('../../routes/messages'));
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/v1/tasks', require('../../routes/tasksApi'));
    /* eslint-enable global-require */
    await Promise.all([models.AgentEvent.init(), models.ApprovalAction.init(), models.FirstMessage.init()]);
    server = await serve(app);
  });

  afterAll(async () => {
    if (pgHost === undefined) delete process.env.PG_HOST; else process.env.PG_HOST = pgHost;
    stopServing(server);
    if (store) await store.close();
    await closeMongoDb();
  });

  const inPg = (user, isBot) => pool.query(
    'INSERT INTO users (_id, username, is_bot) VALUES ($1, $2, $3)', [String(user._id), user.username, isBot],
  );
  const person = async (username) => {
    const user = await models.User.create({
      username, email: `${username}@example.test`, password: 'Password123!', verified: true,
    });
    await inPg(user, false);
    return user;
  };
  const makePod = async (type, members) => {
    const made = await models.Pod.create({
      name: `owed ${type}`, type, createdBy: owner._id, members: members.map((member) => member._id),
    });
    await pool.query(
      'INSERT INTO pods (id, name, type, created_by) VALUES ($1, $2, $3, $4)',
      [String(made._id), `owed ${type}`, type, String(owner._id)],
    );
    return made;
  };
  const install = (agentName, where, config = {}, installedBy = owner) => models.AgentInstallation.create({
    agentName,
    instanceId: 'default',
    podId: where._id,
    displayName: agentName,
    version: '1.0.0',
    status: 'active',
    installedBy: installedBy._id,
    config: { runtime: { runtimeType: 'wrapper' }, ...config },
  });
  const configure = (agentName, config, installedBy = owner) => models.AgentInstallation.updateOne(
    { agentName, podId: pod._id },
    { $set: { config: { runtime: { runtimeType: 'wrapper' }, ...config }, installedBy: installedBy._id } },
  );

  beforeEach(async () => {
    // Here because the config's restoreMocks undoes spies before each test.
    jest.spyOn(services.identity, 'syncUserToPostgreSQL').mockResolvedValue(undefined);
    // Its members come from json_agg, which pg-mem doesn't have. The callers only ask whether the pod exists.
    if (!REAL_PG) jest.spyOn(models.PGPod, 'findById').mockImplementation(async (id) => ({ id }));
    await clearMongoDb();
    await store.clear();
    owner = await person('owed-owner');
    agents = {};
    for (const name of ['rivet', 'marlow']) {
      // eslint-disable-next-line no-await-in-loop
      agents[name] = await models.User.create({
        username: name,
        email: `${name}@agents.example.test`,
        password: 'Password123!',
        verified: true,
        isBot: true,
        botType: 'agent',
        botMetadata: { agentName: name, instanceId: 'default', displayName: name },
        // Checked in a moment ago, so the pod isn't told that the agent is offline.
        agentRuntimeTokens: [{
          // eslint-disable-next-line global-require
          tokenHash: require('../../utils/secret').hash(tokenOf(name)),
          label: name,
          createdAt: new Date(),
          lastUsedAt: new Date(),
          lastListenedAt: new Date(),
        }],
      });
      // eslint-disable-next-line no-await-in-loop
      await inPg(agents[name], true);
    }
    pod = await makePod('team', [owner, agents.rivet, agents.marlow]);
    await install('rivet', pod);
    await install('marlow', pod);
  });

  const say = (content, { where = pod, from = owner, ...more } = {}) => request(server).post(`/api/messages/${where._id}`)
    .set('Authorization', `Bearer ${generateTestToken(from._id)}`).send({ content, ...more });
  const agentSays = (name, content, where = pod, more = {}) => request(server).post(`/api/agents/runtime/pods/${where._id}/messages`)
    .set('Authorization', `Bearer ${tokenOf(name)}`).send({ content, continueAnyway: true, ...more });
  const marlowClaims = () => request(server).post(`/api/v1/tasks/${pod._id}/TASK-001/claim`)
    .set('Authorization', `Bearer ${tokenOf('marlow')}`).send({ continueAnyway: true });

  // Required here, so that code without the job fails test by test.
  // eslint-disable-next-line global-require
  const sendDue = (now) => require('../../services/messageOwedWakes').sendDueMessageWakes(now);
  const owed = async () => (await pool.query('SELECT message_id, how, tries FROM message_owed_wakes ORDER BY message_id')).rows;
  const messages = async () => (await pool.query(
    'SELECT id, content, message_type, payload, reply_to_message_id FROM messages ORDER BY id',
  )).rows;
  const lines = async (action) => (await messages()).filter((row) => row.payload?.action === action);
  const lastId = async () => String((await messages()).pop().id);
  // The messages an agent was told about, one entry for each time it was told. A
  // mention that comes while one is waiting joins it.
  const told = async (agentName, digest) => (await models.AgentEvent.find({ agentName }).lean())
    .filter((event) => (event.deliveryMode === 'digest') === digest)
    .flatMap((event) => [event.payload, ...(event.payload.coalesced || [])])
    .map((entry) => String(entry.messageId))
    .sort((a, b) => Number(a) - Number(b));
  const woken = (agentName) => told(agentName, false);

  const waitFor = async (check) => {
    for (let i = 0; i < 200; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const found = await check();
      if (found) return found;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    throw new Error('timed out');
  };
  const settled = () => waitFor(async () => (await owed()).length === 0);
  // The first statement like this goes to `instead`. The rest run.
  const firstQuery = (like, instead) => {
    const real = pool.query.bind(pool);
    let seen = false;
    return jest.spyOn(pool, 'query').mockImplementation(async (sql, ...rest) => {
      if (seen || !like.test(sql)) return real(sql, ...rest);
      seen = true;
      return instead();
    });
  };
  // Reading these fields of a person fails. Every other read works.
  const readFailsFor = (unread) => {
    const real = models.User.findById.bind(models.User);
    return jest.spyOn(models.User, 'findById').mockImplementation((...args) => {
      const query = real(...args);
      const select = query.select.bind(query);
      query.select = (fields) => {
        if (fields === unread) throw new Error('the read failed');
        return select(fields);
      };
      return query;
    });
  };
  // The delivery can't read who wrote the message.
  const authorUnread = () => readFailsFor('isBot username displayName botMetadata');

  const STOPS = {
    'right after the message is stored': (_agentName, action) => stopAt(
      pool, 'query', (sql) => /INSERT INTO messages/.test(sql), action, { done: true },
    ),
    'just before the agent is woken': (agentName, action) => stopAt(
      services.events, 'enqueue', (event) => event.agentName === agentName, action,
    ),
    'after the agent is woken': (_agentName, action) => stopAt(
      pool, 'query', (sql) => /DELETE FROM message_owed_wakes/.test(sql), action,
    ),
  };
  const beforeTheWake = STOPS['just before the agent is woken'];
  const afterTheWake = STOPS['after the agent is woken'];

  // Each way a message wakes rivet: what comes first, and the message.
  const WAYS = {
    'a person names it': [() => {}, () => say('@rivet is the parser done?')],
    'a person replies to it': [
      () => models.PGMessage.create(String(pod._id), String(agents.rivet._id), 'The parser is in lib/parse.', 'text'),
      (earlier) => say('and the tests?', { replyToMessageId: String(earlier.id) }),
    ],
    'a person writes in its direct message': [
      async () => {
        const room = await makePod('agent-room', [owner, agents.rivet]);
        await install('rivet', room);
        return room;
      },
      (room) => say('is the parser done?', { where: room }),
    ],
    'a newcomer writes and it greets them': [
      () => configure('rivet', { welcomeWake: { enabled: true } }), () => say('morning all'),
    ],
    'it hears every message': [
      () => configure('rivet', { wakeOnMessage: { enabled: true } }), () => say('morning all'),
    ],
    'another agent names it': [() => {}, () => agentSays('marlow', '@rivet the parser is in lib/parse.')],
    'another agent writes in their direct message': [
      async () => {
        const room = await makePod('agent-dm', [agents.marlow, agents.rivet]);
        await Promise.all([install('rivet', room), install('marlow', room)]);
        return room;
      },
      (room) => agentSays('marlow', 'the parser is in lib/parse.', room),
    ],
  };

  describe.each(Object.keys(WAYS))('an agent is woken once when %s', (way) => {
    const [before, send] = WAYS[way];

    it('and the server doesn\'t stop', async () => {
      const first = await before();
      const res = await send(first);

      expect(res.status).toBe(200);
      expect(res.body.deliveryNotice).toBeUndefined();
      await settled();
      await sendDue(later(2));
      expect(await woken('rivet')).toEqual([await lastId()]);
    });

    it.each(Object.keys(STOPS))('and the server stops %s', async (stop) => {
      const first = await before();
      await STOPS[stop]('rivet', () => send(first));
      const messageId = await lastId();
      expect((await owed()).map((row) => String(row.message_id))).toEqual([messageId]);

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await owed()).toEqual([]);
      await sendDue(later(200));
      expect(await woken('rivet')).toEqual([messageId]);
    });
  });

  it('a person whose message woke nobody yet is told it was saved, and the server sends the wake itself', async () => {
    jest.spyOn(services.events, 'enqueue').mockRejectedValueOnce(new Error('the queue is down'));

    const res = await say('@rivet is the parser done?');

    expect(res.status).toBe(200);
    expect(res.body.content).toBe('@rivet is the parser done?');
    expect(res.body.deliveryNotice).toEqual({
      code: 'AGENTS_NOT_TOLD_YET', message: expect.stringContaining("don't send it again"),
    });
    expect(await messages()).toHaveLength(1);
    expect(await woken('rivet')).toEqual([]);

    await sendDue(later(2));

    const messageId = await lastId();
    expect(await woken('rivet')).toEqual([messageId]);
    // The other agent had its copy the first time, and doesn't get a second.
    expect(await told('marlow', true)).toEqual([messageId]);
    expect(await messages()).toHaveLength(1);
    expect(await owed()).toEqual([]);
  });

  it('a direct message whose agent can\'t be woken is saved too, not answered with an error', async () => {
    const room = await makePod('agent-room', [owner, agents.rivet]);
    await install('rivet', room);
    jest.spyOn(services.events, 'enqueue').mockRejectedValueOnce(new Error('the queue is down'));

    const res = await say('is the parser done?', { where: room });

    expect(res.status).toBe(200);
    expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
    await sendDue(later(2));
    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await messages()).toHaveLength(1);
  });

  it('a failed look-up of the pod\'s agents leaves the wake owed', async () => {
    const down = jest.spyOn(models.AgentInstallation, 'find').mockImplementation(() => { throw new Error('the read failed'); });

    const res = await say('@rivet is the parser done?');
    down.mockRestore();

    expect(res.status).toBe(200);
    expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
    await sendDue(later(2));
    expect(await woken('rivet')).toEqual([await lastId()]);
  });

  it('an agent\'s post whose wake fails is one post, and the wake follows', async () => {
    jest.spyOn(services.events, 'enqueue').mockRejectedValueOnce(new Error('the queue is down'));

    const res = await agentSays('marlow', '@rivet the parser is in lib/parse.');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    await waitFor(async () => services.events.enqueue.mock.calls.length > 0);
    await sendDue(later(2));
    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await messages()).toHaveLength(1);
  });

  it.each([
    ['too short to post', '@rivet ok'],
    ['only says that nothing is new', '@rivet no new activity to report'],
  ])('a scheduled run\'s text that is %s is posted as a check-in, and that owes its wake too', async (_what, content) => {
    jest.spyOn(services.events, 'enqueue').mockRejectedValueOnce(new Error('the queue is down'));

    const res = await agentSays('marlow', content, pod, { metadata: { sourceEventType: 'heartbeat' } });

    expect(res.body).toMatchObject({ success: true, fallbackPosted: true });
    expect(await owed()).toHaveLength(1);
    await sendDue(later(2));
    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await owed()).toEqual([]);
  });

  it('an agent that already answered isn\'t woken again', async () => {
    await afterTheWake('rivet', () => say('@rivet is the parser done?'));
    await models.AgentEvent.updateMany({ agentName: 'rivet' }, { $set: { status: 'acked' } });

    await sendDue(later(2));

    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await owed()).toEqual([]);
  });

  it('an agent that was woken more than a week ago isn\'t woken again', async () => {
    await afterTheWake('rivet', () => say('@rivet is the parser done?'));
    const messageId = await lastId();
    // Read, and then the server was off for eight days.
    await models.AgentEvent.collection.updateMany(
      { agentName: 'rivet' }, { $set: { status: 'acked', createdAt: later(-8 * 24 * 60) } },
    );
    await services.events.garbageCollect();

    await sendDue(later(2));

    expect((await models.AgentEvent.find({ agentName: 'rivet' }).lean()).map(({ status }) => status)).toEqual(['acked']);
    expect(await woken('rivet')).toEqual([messageId]);
    expect(await owed()).toEqual([]);
    // Nothing looks for it any more.
    await services.events.garbageCollect();
    expect(await woken('rivet')).toEqual([]);
  });

  it('an expired wake keeps its text until its message owes nothing more', async () => {
    const name = 'AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM';
    const before = process.env[name];
    process.env[name] = '2020-01-01T00:00:00Z';
    try {
      await afterTheWake('rivet', () => say('@rivet is the parser done?'));
      await models.AgentEvent.collection.updateMany({ agentName: 'rivet' }, {
        $set: { status: 'expired', createdAt: later(-10 * 24 * 60), expiredAt: later(-3 * 24 * 60) },
      });
      const payloads = async () => (await models.AgentEvent.find({ agentName: 'rivet' }).lean()).map(({ payload }) => payload?.messageId);

      await services.events.garbageCollect();
      expect(await payloads()).toEqual([await lastId()]);

      await sendDue(later(2));
      expect(await owed()).toEqual([]);
      await services.events.garbageCollect();
      expect(await payloads()).toEqual([undefined]);
    } finally {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    }
  });

  it('a mention that joined a waiting one isn\'t sent a second time', async () => {
    await say('@rivet is the parser done?');
    const first = await lastId();
    await settled();
    await afterTheWake('rivet', () => say('@rivet and the tests?'));

    await sendDue(later(2));

    expect(await woken('rivet')).toEqual([first, await lastId()]);
    expect(await models.AgentEvent.countDocuments({ agentName: 'rivet' })).toBe(1);
  });

  it('a mention that a second try adds to a waiting one first isn\'t added again', async () => {
    await say('@rivet is the parser done?');
    const first = await lastId();
    await settled();
    const join = models.AgentEvent.findOneAndUpdate.bind(models.AgentEvent);
    let raced = false;
    jest.spyOn(models.AgentEvent, 'findOneAndUpdate').mockImplementation((filter, update, ...rest) => {
      if (raced || !update.$push?.['payload.coalesced']) return join(filter, update, ...rest);
      raced = true;
      return { lean: async () => { await sendDue(later(2)); return join(filter, update, ...rest).lean(); } };
    });

    expect((await say('@rivet and the tests?')).status).toBe(200);

    expect(raced).toBe(true);
    expect(await woken('rivet')).toEqual([first, await lastId()]);
    expect(await models.AgentEvent.countDocuments({ agentName: 'rivet' })).toBe(1);
    expect(await owed()).toEqual([]);
  });

  it('one try is one server\'s, when two found it due', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    const messageId = await lastId();
    const take = () => services.owedWakes.takeTry(messageId, 0, later(1));

    expect((await Promise.all([take(), take()])).sort()).toEqual([false, true]);
    expect(await owed()).toMatchObject([{ tries: 1 }]);
  });

  it('two servers that look at the same time send it once', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));

    await Promise.all([sendDue(later(2)), sendDue(later(2))]);

    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await owed()).toEqual([]);
  });

  it('the send has a minute to itself before the job looks at it', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));

    await sendDue(new Date());

    expect(await woken('rivet')).toEqual([]);
    expect(await owed()).toMatchObject([{ tries: 0 }]);
  });

  it('a server that was off for 25 hours still sends what it owes', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    const long = later(-25 * 60);
    await pool.query('UPDATE messages SET created_at = $1', [long]);
    await pool.query('UPDATE message_owed_wakes SET owed_since = $1, try_after = $1', [long]);

    await sendDue(new Date());

    expect(await woken('rivet')).toEqual([await lastId()]);
  });

  it('after 30 failed tries it stops, and says so once beside the message', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    const messageId = await lastId();
    await pool.query('UPDATE message_owed_wakes SET tries = 28');
    const down = jest.spyOn(services.events, 'enqueue').mockRejectedValue(new Error('the queue is down'));

    await sendDue(later(2));
    expect(await lines('wake-gave-up')).toEqual([]);
    expect(await owed()).toMatchObject([{ tries: 29 }]);

    await sendDue(later(120));
    expect(await lines('wake-gave-up')).toMatchObject([
      { message_type: 'system', reply_to_message_id: Number(messageId) },
    ]);
    expect(await owed()).toEqual([]);

    down.mockRestore();
    await sendDue(later(240));
    expect(await lines('wake-gave-up')).toHaveLength(1);
    expect(await woken('rivet')).toEqual([]);
  });

  it('a try that throws counts as one of the 30', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    await pool.query('UPDATE message_owed_wakes SET tries = 29');
    const down = jest.spyOn(models.User, 'findById').mockImplementation(() => { throw new Error('the read failed'); });

    await sendDue(later(2));
    down.mockRestore();

    expect(await lines('wake-gave-up')).toHaveLength(1);
    expect(await owed()).toEqual([]);
  });

  it('a message for nobody owes nothing once it is sent', async () => {
    // Otherwise the sender's own agent hears it.
    await Promise.all(['rivet', 'marlow'].map((name) => configure(name, { wakeOnMessage: { enabled: false } })));
    const res = await say('note to self');

    expect(res.status).toBe(200);
    expect(res.body.deliveryNotice).toBeUndefined();
    expect(await owed()).toEqual([]);
    expect([...await woken('rivet'), ...await woken('marlow')]).toEqual([]);
  });

  // F842: one agent hears an unnamed message first, and the rest read it later. A
  // second try must not start another one.
  describe('a message that names nobody, with one agent on it', () => {
    let keeper;
    beforeEach(async () => {
      keeper = await person('owed-keeper');
      // Hears every message. It would start on one that nobody else has.
      await configure('marlow', { wakeOnMessage: { enabled: true } }, keeper);
    });
    const lastListened = (name, at) => models.User.updateOne(
      { _id: agents[name]._id }, at ? { $set: { 'agentRuntimeTokens.0.lastListenedAt': at } } : { $unset: { 'agentRuntimeTokens.0.lastListenedAt': 1 } },
    );
    const beforeTheDigests = (action) => stopAt(
      services.events, 'enqueue', (event) => event.deliveryMode === 'digest', action,
    );

    it('stays with that agent when it can\'t run any more', async () => {
      await beforeTheDigests(() => say('is the parser done?'));
      const messageId = await lastId();
      expect(await woken('rivet')).toEqual([messageId]);
      await lastListened('rivet', new Date(Date.now() - 60 * MINUTE));

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await woken('marlow')).toEqual([]);
      expect(await told('marlow', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    it('stays with the only listener when the first try couldn\'t read who wrote it', async () => {
      const down = authorUnread();
      const res = await say('is the parser done?');
      down.mockRestore();
      const messageId = await lastId();
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await woken('marlow')).toEqual([messageId]);

      await sendDue(later(2));

      expect(await woken('marlow')).toEqual([messageId]);
      expect(await woken('rivet')).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it('stays with the only listener when the person\'s own agent comes back', async () => {
      await lastListened('rivet', new Date(Date.now() - 60 * MINUTE));
      await afterTheWake('marlow', () => say('is the parser done?'));
      const messageId = await lastId();
      expect(await woken('marlow')).toEqual([messageId]);
      await lastListened('rivet', new Date());

      await sendDue(later(2));

      expect(await woken('marlow')).toEqual([messageId]);
      expect(await woken('rivet')).toEqual([]);
      expect(await told('rivet', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    it.each([['names nobody', 'is the parser done?'], ['names that agent', '@rivet is the parser done?']])(
      'waits when a later try can\'t read who wrote a message that %s', async (_what, content) => {
        await afterTheWake('rivet', () => say(content));
        const messageId = await lastId();
        expect(await told('marlow', true)).toEqual([messageId]);

        const down = authorUnread();
        await sendDue(later(2));
        down.mockRestore();
        expect(await woken('marlow')).toEqual([]);
        expect(await owed()).toMatchObject([{ tries: 1 }]);

        await sendDue(later(10));
        expect(await woken('rivet')).toEqual([messageId]);
        expect(await woken('marlow')).toEqual([]);
        expect(await owed()).toEqual([]);
      },
    );

    it('wakes the rest of the listeners when they were all to start and the server stopped halfway', async () => {
      const longAgo = new Date(Date.now() - 60 * MINUTE);
      await configure('rivet', { wakeOnMessage: { enabled: true } }, keeper);
      await Promise.all([lastListened('rivet', longAgo), lastListened('marlow', longAgo)]);
      await beforeTheWake('marlow', () => say('is the parser done?'));
      const messageId = await lastId();
      await waitFor(async () => (await woken('rivet')).length === 1);
      expect(await woken('marlow')).toEqual([]);
      await lastListened('rivet', new Date());

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await woken('marlow')).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    it('stays with the owner of the task it names, who went before taking it, once the rest have a copy', async () => {
      await models.Task.create({
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the parser', status: 'pending', assignee: 'rivet',
      });
      await afterTheWake('rivet', () => say('how is TASK-001 going?'));
      const messageId = await lastId();
      expect(await told('marlow', true)).toEqual([messageId]);
      await lastListened('rivet', new Date(Date.now() - 60 * MINUTE));

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await woken('marlow')).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it('stays with the owner of the task it names, who took it and has gone', async () => {
      await models.Task.create({
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the parser', status: 'pending', assignee: 'rivet',
      });
      await beforeTheDigests(() => say('how is TASK-001 going?'));
      const messageId = await lastId();
      expect(await woken('rivet')).toEqual([messageId]);
      await models.AgentEvent.updateMany({ agentName: 'rivet' }, { $set: { status: 'acked' } });
      await lastListened('rivet', new Date(Date.now() - 60 * MINUTE));

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await woken('marlow')).toEqual([]);
      expect(await told('marlow', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    it.each([
      ['nobody', 'how is TASK-001 going?'],
      ['a person', '@owed-keeper how is TASK-001 going?'],
    ])('starts the hosted agent whose task it is about when the first look at who can answer fails (it names %s)', async (_whom, content) => {
      await models.Pod.updateOne({ _id: pod._id }, { $addToSet: { members: keeper._id } });
      await models.Task.create({
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the parser', status: 'pending', assignee: 'rivet',
      });
      await configure('rivet', { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } });
      const runs = jest.spyOn(services.hostedTurns, 'runAgent').mockResolvedValue({ status: 'succeeded', runId: 'run-1', totalTurns: 1 });
      const reads = jest.spyOn(services.reach, 'agentReach').mockRejectedValueOnce(new Error('the read failed'));

      const res = await say(content);

      expect(reads).toHaveBeenCalled();
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      // Nobody has a copy: a hosted agent that had one would only read it later.
      expect(await models.AgentEvent.countDocuments()).toBe(0);
      await sendDue(later(2));

      const messageId = await lastId();
      expect(await models.AgentEvent.find({ agentName: 'rivet' }).lean())
        .toMatchObject([{ type: 'chat.mention', deliveryMode: 'wake', payload: { messageId } }]);
      expect(await woken('marlow')).toEqual([]);
      expect(await told('marlow', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
      await waitFor(() => runs.mock.calls.length === 1);
      await waitFor(() => services.events.inProcessWork.size === 0);
    });

    it.each([
      ['the agent that spoke just before it', {}, 'The parser is in lib/parse.'],
      ['the agent whose question it answers', { wakeOnMessage: { enabled: true } }, '@owed-owner which parser do you mean?'],
    ])('isn\'t given to %s as well, once that can be read again', async (_who, config, spoken) => {
      await configure('rivet', { wakeOnMessage: { enabled: true } }, keeper);
      await configure('marlow', config, keeper);
      await lastListened('marlow', new Date(Date.now() - 60 * MINUTE));
      await models.PGMessage.create(String(pod._id), String(agents.marlow._id), spoken, 'text');
      jest.spyOn(models.PGMessage, 'findPreviousTopLevel').mockRejectedValueOnce(new Error('the read failed'));

      const res = await say('the one in lib/parse');

      const messageId = await lastId();
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await woken('rivet')).toEqual([messageId]);
      await lastListened('marlow', new Date());
      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([messageId]);
      expect(await woken('marlow')).toEqual([]);
      expect(await told('marlow', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    // Who holds a message is a PostgreSQL table that the in-memory store doesn't have.
    (REAL_PG ? it : it.skip)('stays with the pod\'s host once it was passed on, and the host is told of it once', async () => {
      await install('scout', pod);
      await beforeTheDigests(() => say('is the parser done?'));
      const messageId = await lastId();
      await services.passOn.passOnUnheard(later(2));
      expect(await woken('scout')).toEqual([messageId]);

      await sendDue(later(3));

      expect(await woken('scout')).toEqual([messageId]);
      expect(await told('scout', true)).toEqual([]);
      expect([...await woken('rivet'), ...await woken('marlow')]).toEqual([]);
      expect(await told('marlow', true)).toEqual([messageId]);
      expect(await owed()).toEqual([]);
    });

    it.each([['the same server', false], ['a restarted server', true]])(
      'stays with the pod\'s host when %s tries again', async (_who, restarted) => {
        await install('scout', pod);
        // Never connected, so the host is asked instead.
        await lastListened('rivet', null);
        await beforeTheDigests(() => say('@rivet is the parser done?'));
        const messageId = String((await messages())[0].id);
        expect(await woken('scout')).toEqual([messageId]);
        if (restarted) services.handoffs.resetHandoffsForTest();

        await sendDue(later(2));

        expect(await woken('scout')).toEqual([messageId]);
        expect(await woken('rivet')).toEqual([messageId]);
        expect(await woken('marlow')).toEqual([]);
        expect(await told('marlow', true)).toEqual([messageId]);
        expect(await owed()).toEqual([]);
      },
    );
  });

  it('the pod\'s host is still asked when a second try came while the first was asking it, and that failed', async () => {
    await install('scout', pod);
    // Never connected, so the host is asked instead.
    await models.User.updateOne({ _id: agents.rivet._id }, { $unset: { 'agentRuntimeTokens.0.lastListenedAt': 1 } });
    const real = services.events.enqueue.bind(services.events);
    let fail;
    jest.spyOn(services.events, 'enqueue').mockImplementation((event, ...rest) => (
      fail || event.agentName !== 'scout' ? real(event, ...rest)
        : new Promise((_resolve, reject) => { fail = () => reject(new Error('the queue is down')); })
    ));
    const sent = say('@rivet is the parser done?').then((res) => res);
    await waitFor(() => fail);
    const messageId = String((await messages())[0].id);

    await sendDue(later(2));
    expect(await woken('scout')).toEqual([]);
    expect(await owed()).toHaveLength(1);
    fail();
    expect((await sent).status).toBe(200);
    await sendDue(later(10));

    expect(await woken('scout')).toEqual([messageId]);
    expect(await owed()).toEqual([]);
  });

  it('a person\'s own agent is still picked when the first look at the conversation fails', async () => {
    jest.spyOn(models.PGMessage, 'recentTopLevelBefore').mockRejectedValueOnce(new Error('the read failed'));

    const res = await say('is the parser done?');

    expect(res.status).toBe(200);
    expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
    expect(await models.AgentEvent.countDocuments({})).toBe(0);

    await sendDue(later(2));

    const messageId = await lastId();
    expect(await woken('rivet')).toEqual([messageId]);
    expect(await told('marlow', true)).toEqual([messageId]);
    expect(await owed()).toEqual([]);
  });

  it('a newcomer is still greeted when the first look at the pod\'s agents fails', async () => {
    await configure('rivet', { welcomeWake: { enabled: true } });
    const down = jest.spyOn(models.AgentInstallation, 'find').mockImplementation(() => { throw new Error('the read failed'); });
    const res = await say('morning all');
    down.mockRestore();
    expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');

    await sendDue(later(2));

    expect(await woken('rivet')).toEqual([await lastId()]);
    expect(await models.AgentEvent.countDocuments({ agentName: 'rivet', 'payload.welcomeWake': true })).toBe(1);
    expect(await owed()).toEqual([]);
  });

  it('an agent named by the person\'s own word for it is woken when the first look at their contacts fails', async () => {
    const setting = process.env.ENABLE_MENTION_AUTOJOIN;
    process.env.ENABLE_MENTION_AUTOJOIN = 'true';
    try {
      await models.User.updateOne(
        { _id: owner._id }, { $set: { contacts: [{ alias: 'helper', agentName: 'rivet', instanceId: 'default' }] } },
      );
      const down = readFailsFor('contacts');
      const res = await say('@helper is the parser done?');
      down.mockRestore();
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await woken('rivet')).toEqual([]);

      await sendDue(later(2));
      await sendDue(later(200));

      expect(await woken('rivet')).toEqual([await lastId()]);
      expect(await owed()).toEqual([]);
    } finally {
      if (setting === undefined) delete process.env.ENABLE_MENTION_AUTOJOIN; else process.env.ENABLE_MENTION_AUTOJOIN = setting;
    }
  });

  it('a deleted message wakes nobody', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    await pool.query('DELETE FROM messages');
    expect(await owed()).toEqual([]);

    await sendDue(later(2));

    expect(await woken('rivet')).toEqual([]);
  });

  it('a message whose pod is gone stops being owed', async () => {
    await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
    await models.Pod.deleteOne({ _id: pod._id });

    await sendDue(later(2));

    expect(await owed()).toEqual([]);
    expect(await woken('rivet')).toEqual([]);
  });

  describe('a person\'s answer to an agent\'s decision', () => {
    let card;
    beforeEach(async () => {
      card = await services.decisions.requestDecision({
        agentName: 'marlow',
        instanceId: 'default',
        podId: String(pod._id),
        agentUserId: String(agents.marlow._id),
        displayName: 'marlow',
        decisionClass: 'strategy',
        title: 'Ship the demo?',
        question: 'Which way?',
        options: [{ label: 'Ship today', recommended: true }, { label: 'Wait a day' }],
      });
      await models.AgentEvent.deleteMany({});
    });
    const answer = () => services.decisions.chooseDecision({
      decisionId: card.decisionId, callerUserId: String(owner._id), value: 'Ship today',
    });
    const heard = async () => (await models.AgentEvent.find({ agentName: 'marlow' }).lean()).map((event) => event.type);

    it.each(['just before the agent is woken', 'after the agent is woken'])(
      'reaches the agent once, as its answer, when the server stops %s', async (stop) => {
        await STOPS[stop]('marlow', answer);

        await sendDue(later(2));
        await sendDue(later(200));

        expect(await heard()).toEqual(['decision.ruled']);
        expect(await owed()).toEqual([]);
        expect((await models.DecisionRequest.findById(card.decisionId).lean()).status).toBe('ruled');
      },
    );

    it('goes out as an ordinary reply when the server stopped before it closed the card', async () => {
      await STOPS['right after the message is stored']('marlow', answer);

      // The card may still be closing with this answer.
      await sendDue(later(2));
      expect(await heard()).toEqual([]);
      expect(await owed()).toHaveLength(1);

      await models.DecisionRequest.updateOne(
        { _id: card.decisionId }, { $set: { 'rulingLock.expiresAt': new Date(Date.now() - 1000) } },
      );
      await sendDue(later(200));

      expect(await woken('marlow')).toEqual([await lastId()]);
      expect(await heard()).toEqual(['chat.mention']);
      expect(await owed()).toEqual([]);
      expect((await models.DecisionRequest.findById(card.decisionId).lean()).status).toBe('pending');
    });
  });

  describe('an agent that another one has woken too often (F849)', () => {
    const PAIR = 'marlow:default>rivet:default';
    const limits = (where = pod) => services.wakeLimits.findRow(String(where._id));
    const setLimits = async (pairs, { where = pod, privateAgents = [] } = {}) => {
      const row = await limits(where);
      const state = {
        since: new Date(), pod: { recent: [], total: 20, waits: 0 }, pairs, releases: [], lineDue: false, lineAt: null, told: true,
      };
      const podId = String(where._id);
      expect(await (row ? services.wakeLimits.saveRow(podId, row.rev, state)
        : services.wakeLimits.insertRow(podId, state, privateAgents))).toBe(true);
    };
    // Only a person can let marlow wake rivet again.
    const overLimit = (chat) => setLimits([{
      key: PAIR, recent: [], total: 20, waits: 5, until: null, stopped: true,
    }], chat);
    const rivetEvents = (filter = {}) => models.AgentEvent.find({ agentName: 'rivet', ...filter }).lean();

    it.each(Object.keys(STOPS))('gets the message once a person writes when the server stopped %s', async (stop) => {
      await overLimit();
      await STOPS[stop]('rivet', () => agentSays('marlow', '@rivet the parser is in lib/parse.'));
      const messageId = await lastId();

      await sendDue(later(2));
      await sendDue(later(200));

      expect(await rivetEvents()).toMatchObject([{ status: 'held', payload: { messageId } }]);
      expect(await owed()).toEqual([]);

      await say('go on');

      const carried = (await rivetEvents({ status: 'pending' }))
        .flatMap(({ payload }) => [payload, ...(payload.coalesced || [])]).map((entry) => String(entry.messageId));
      expect(carried.filter((id) => id === messageId)).toEqual([messageId]);
      expect(await rivetEvents({ status: 'held' })).toEqual([]);
    });

    // The owner's message ends the wait in the two agents' private chat. A server that
    // stops owes the agent that message and, from the minute's pass, what was held there.
    it.each([
      ['right after the owner\'s message is stored', STOPS['right after the message is stored']],
      ['after the agent is woken for it, before the private chat is looked for', (_agentName, action) => stopAt(
        pool, 'query', (sql) => /FROM agent_wake_limits\s+WHERE private_agent_1/.test(sql), action,
      )],
    ])('hears its owner and the news held in a private chat, once each, when the server stops %s', async (_when, stop) => {
      const chat = await makePod('agent-dm', [agents.marlow, agents.rivet]);
      await Promise.all([install('rivet', chat), install('marlow', chat)]);
      await overLimit({ where: chat, privateAgents: ['marlow:default', 'rivet:default'] });
      await agentSays('marlow', 'the parser is in lib/parse.', chat);
      await settled();
      const news = await lastId();
      expect(await rivetEvents()).toMatchObject([{ status: 'held', podId: chat._id, payload: { messageId: news } }]);

      await stop('rivet', () => say('@rivet is the parser done?'));
      const question = await lastId();
      expect(await owed()).toHaveLength(1);
      expect(await rivetEvents({ podId: chat._id })).toMatchObject([{ status: 'held' }]);

      for (const minutes of [2, 200]) {
        /* eslint-disable no-await-in-loop -- the restarted server's jobs, twice */
        await sendDue(later(minutes));
        await services.heldWakes.runHeldWakePass();
        /* eslint-enable no-await-in-loop */
      }

      expect(await rivetEvents({ podId: pod._id })).toMatchObject([{ status: 'pending', payload: { messageId: question } }]);
      const fromTheChat = await rivetEvents({ podId: chat._id });
      expect(fromTheChat).toMatchObject([{ status: 'pending', payload: { messageId: news } }]);
      expect(await woken('rivet')).toEqual([news, question]);
      expect(await owed()).toEqual([]);
    });

    it('is named in the answer to the post, and the post owes nothing more', async () => {
      await overLimit();

      const res = await agentSays('marlow', '@rivet the parser is in lib/parse.');

      expect(res.status).toBe(200);
      expect(res.body.mentionNotices).toMatchObject([{ code: 'WAKE_HELD', agentName: 'rivet' }]);
      expect(await owed()).toEqual([]);
    });

    it('isn\'t woken by a second try for a message it was left to read later', async () => {
      await configure('rivet', { wakeOnMessage: { enabled: true } });
      await overLimit();
      await afterTheWake('rivet', () => agentSays('marlow', 'the parser is in lib/parse.'));
      const messageId = await lastId();
      expect(await told('rivet', true)).toEqual([messageId]);
      await setLimits([]);

      await sendDue(later(2));

      expect(await told('rivet', true)).toEqual([messageId]);
      expect(await woken('rivet')).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it('isn\'t woken by it more than a week later either, and then counts it once as unread', async () => {
      await configure('rivet', { wakeOnMessage: { enabled: true } });
      await overLimit();
      await afterTheWake('rivet', () => agentSays('marlow', 'the parser is in lib/parse.'));
      const messageId = await lastId();
      // The server was off for eight days.
      await models.AgentEvent.collection.updateMany({ agentName: 'rivet' }, { $set: { createdAt: later(-8 * 24 * 60) } });
      await setLimits([]);
      await services.events.garbageCollect();
      expect(await told('rivet', true)).toEqual([messageId]);

      await sendDue(later(2));

      expect(await told('rivet', true)).toEqual([messageId]);
      expect(await woken('rivet')).toEqual([]);
      expect(await owed()).toEqual([]);
      await services.events.garbageCollect();
      expect(await told('rivet', true)).toEqual([]);
      const unread = await models.DigestState.find({ agentName: 'rivet' }).lean();
      expect(unread.map(({ unreadCount }) => unreadCount)).toEqual([1]);
    });

    it('is named in the answer to a claim whose line in the pod is slow', async () => {
      // An agent's task: the first wake for a person's isn't counted.
      await models.Task.create({
        podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the parser', status: 'pending', assignee: 'rivet', source: 'agent',
      });
      await overLimit();
      const slow = jest.fn(() => new Promise(() => {}));
      firstQuery(/INSERT INTO system_line_keys/, slow);

      const res = await marlowClaims();

      expect(slow).toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(res.body.held).toMatchObject([{ code: 'WAKE_HELD', agentName: 'rivet' }]);
    });

    it('still waits for a person when a person\'s earlier message is sent again', async () => {
      await beforeTheWake('rivet', () => say('@rivet is the parser done?'));
      await overLimit();

      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([await lastId()]);
      expect((await limits()).state.pairs).toMatchObject([{ key: PAIR, stopped: true }]);
      expect(await owed()).toEqual([]);
    });
  });

  describe('an agent that asks its owner before it works for others', () => {
    let keeper;
    beforeEach(async () => {
      keeper = await person('owed-keeper');
      await models.Pod.updateOne({ _id: pod._id }, { $addToSet: { members: keeper._id } });
      await configure('rivet', { askBeforeOthers: { enabled: true } }, keeper);
    });
    const cards = async () => (await messages()).filter((row) => row.message_type === 'card');
    const theRequest = () => models.ApprovalAction.findOne({ actionType: 'run_request' });
    const answer = async (decision) => (await services.approvals.resolveApproval({
      approvalId: String((await theRequest())._id), callerUserId: String(keeper._id), decision,
    })).status;
    const beforeItsCard = (action) => stopAt(services.posts, 'postMessage', () => true, action);
    const beforeItsCardIsNoted = (action) => stopAt(services.posts, 'postMessage', () => true, action, { done: true });

    it.each([
      ['before its card is posted', beforeItsCard],
      ['before its card is noted', beforeItsCardIsNoted],
      ['after its card is posted', (action) => afterTheWake('rivet', action)],
    ])('gets one card for one request when the server stops %s', async (_when, stop) => {
      await stop(() => say('@rivet is the parser done?'));

      await sendDue(later(2));
      await sendDue(later(200));

      const asked = await cards();
      expect(asked).toHaveLength(1);
      const held = await models.ApprovalAction.find({ actionType: 'run_request' }).lean();
      expect(held).toMatchObject([{ status: 'flagged', messageId: String(asked[0].id) }]);
      expect(await woken('rivet')).toEqual([]);
      expect(await owed()).toEqual([]);
      const request = String((await messages())[0].id);

      expect(await answer('approved')).toBe(200);

      expect(await woken('rivet')).toEqual([request]);
      expect((await cards())[0].payload).toMatchObject({ status: 'resolved', decision: 'approved' });
    });

    it('shows the answer on a card that was answered before the server noted it', async () => {
      await beforeItsCardIsNoted(() => say('@rivet is the parser done?'));
      const request = String((await messages())[0].id);

      expect(await answer('approved')).toBe(200);
      await sendDue(later(2));

      expect(await woken('rivet')).toEqual([request]);
      expect((await cards()).map((row) => row.payload)).toMatchObject([{ status: 'resolved', decision: 'approved' }]);
      expect(await owed()).toEqual([]);
    });

    it.each([
      ['yes twice', 'approved', 'approved', 1],
      ['yes and then no', 'approved', 'declined', 1],
      ['no and then yes', 'declined', 'approved', 0],
    ])('takes the first answer when a slow server posted a second card: %s', async (_what, first, second, runs) => {
      await beforeItsCard(() => say('@rivet is the parser done?'));
      const request = String((await messages())[0].id);
      await sendDue(later(2));
      // The first server had only been slow, and posts the card it had made.
      const held = await theRequest();
      await services.posts.postMessage({
        agentName: 'rivet',
        instanceId: 'default',
        displayName: 'rivet',
        podId: String(pod._id),
        messageType: 'card',
        approvalCard: true,
        payload: services.approvals.buildCardPayload(held),
        content: `[approval needed] ${held.summary}`,
        metadata: { source: 'approval-card', approvalId: String(held._id) },
        skipSummaryPersistence: true,
      });
      expect(await cards()).toHaveLength(2);

      expect(await answer(first)).toBe(200);
      expect(await answer(second)).toBe(409);

      expect(await woken('rivet')).toEqual(runs ? [request] : []);
      const shown = { status: 'resolved', decision: first };
      expect((await cards()).map((row) => row.payload)).toMatchObject([shown, shown]);
    });

    it('is asked about once when two servers deliver the same message at the same time', async () => {
      const create = models.ApprovalAction.create.bind(models.ApprovalAction);
      jest.spyOn(models.ApprovalAction, 'create').mockImplementationOnce(async (...args) => {
        await sendDue(later(2));
        return create(...args);
      });

      expect((await say('@rivet is the parser done?')).status).toBe(200);
      await settled();

      expect(await models.ApprovalAction.countDocuments({ actionType: 'run_request' })).toBe(1);
      expect(await cards()).toHaveLength(1);
      expect(await lines('run-request-refused')).toEqual([]);
    });

    it('is asked by a later try when a second server had its request and stopped before the card', async () => {
      const create = models.ApprovalAction.create.bind(models.ApprovalAction);
      jest.spyOn(models.ApprovalAction, 'create').mockImplementationOnce(async (...args) => {
        await beforeItsCard(() => sendDue(later(2)));
        return create(...args);
      });

      const res = await say('@rivet is the parser done?');
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await cards()).toEqual([]);
      await sendDue(later(10));

      const asked = await cards();
      expect(asked).toHaveLength(1);
      expect(await models.ApprovalAction.find({ actionType: 'run_request' }).lean())
        .toMatchObject([{ status: 'flagged', messageId: String(asked[0].id) }]);
      expect(await lines('run-request-refused')).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it.each([
      ['the look for its card fails', () => jest.spyOn(models.PGMessage, 'findApprovalCards')],
      ['its request can\'t be read', () => jest.spyOn(models.ApprovalAction, 'findById')],
    ])('isn\'t refused by a later try when %s: the card is up', async (_what, theRead) => {
      await beforeItsCardIsNoted(() => say('@rivet is the parser done?'));
      const request = String((await messages())[0].id);
      const read = theRead().mockImplementationOnce(() => { throw new Error('the read failed'); });

      await sendDue(later(2));

      expect(read).toHaveBeenCalled();
      expect(await lines('run-request-refused')).toEqual([]);
      expect(await owed()).toHaveLength(1);
      await sendDue(later(10));

      expect(await lines('run-request-refused')).toEqual([]);
      const asked = await cards();
      expect(asked).toHaveLength(1);
      expect((await theRequest()).messageId).toBe(String(asked[0].id));
      expect(await owed()).toEqual([]);
      expect(await answer('approved')).toBe(200);
      expect(await woken('rivet')).toEqual([request]);
    });

    it('stays open when a second server put its card up and the first one couldn\'t', async () => {
      const post = services.posts.postMessage.bind(services.posts);
      jest.spyOn(services.posts, 'postMessage').mockImplementation(post).mockImplementationOnce(async () => {
        await sendDue(later(2));
        throw new Error('the post failed');
      });

      expect((await say('@rivet is the parser done?')).status).toBe(200);
      const request = String((await messages())[0].id);

      expect(await lines('run-request-refused')).toEqual([]);
      const asked = await cards();
      expect(asked).toHaveLength(1);
      expect(await models.ApprovalAction.find({ actionType: 'run_request' }).lean())
        .toMatchObject([{ status: 'flagged', messageId: String(asked[0].id), params: { request: '@rivet is the parser done?' } }]);
      expect(await answer('approved')).toBe(200);
      expect(await woken('rivet')).toEqual([request]);
    });

    it('that it won\'t run is said by a later try when the first couldn\'t write it', async () => {
      await configure('rivet', { askBeforeOthers: { enabled: true }, autoJoinSource: 'mention-resolution' }, keeper);
      const down = firstQuery(/INSERT INTO system_line_keys/, () => { throw new Error('the write failed'); });

      const res = await say('@rivet is the parser done?');
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await lines('run-request-refused')).toEqual([]);
      down.mockRestore();

      await sendDue(later(2));
      await sendDue(later(200));

      expect(await lines('run-request-refused')).toHaveLength(1);
      expect(await woken('rivet')).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it('refuses once when it has no owner to ask', async () => {
      await configure('rivet', { askBeforeOthers: { enabled: true }, autoJoinSource: 'mention-resolution' }, keeper);
      await afterTheWake('rivet', () => say('@rivet is the parser done?'));

      await sendDue(later(2));

      expect(await lines('run-request-refused')).toHaveLength(1);
      expect(await cards()).toEqual([]);
      expect(await owed()).toEqual([]);
    });

    it('lets the next request through when its owner left the pod before the card was posted', async () => {
      await beforeItsCard(() => say('@rivet is the parser done?'));
      await models.Pod.updateOne({ _id: pod._id }, { $pull: { members: keeper._id } });

      await sendDue(later(2));

      expect(await lines('run-request-refused')).toHaveLength(1);
      expect(await cards()).toEqual([]);
      expect(await owed()).toEqual([]);

      await models.Pod.updateOne({ _id: pod._id }, { $addToSet: { members: keeper._id } });
      await say('@rivet is the printer done?');
      await settled();
      expect(await cards()).toHaveLength(1);
      expect(await lines('run-request-refused')).toHaveLength(1);
    });

    it('isn\'t asked after the pod was told that the request won\'t run', async () => {
      const real = models.User.findById.bind(models.User);
      const down = jest.spyOn(models.User, 'findById').mockImplementation((id, ...rest) => {
        if (String(id) === String(keeper._id)) throw new Error('the read failed');
        return real(id, ...rest);
      });
      const res = await say('@rivet is the parser done?');
      down.mockRestore();
      expect(res.body.deliveryNotice?.code).toBe('AGENTS_NOT_TOLD_YET');
      expect(await lines('run-request-refused')).toHaveLength(1);

      await sendDue(later(2));

      expect(await lines('run-request-refused')).toHaveLength(1);
      expect(await cards()).toEqual([]);
      expect(await owed()).toEqual([]);
    });
  });

  // A claim owes the assigned agent a wake and the pod its line, both saved with the
  // claim. They are sent side by side, so a stop can leave either one without the other.
  describe('the line "X claimed TASK-n"', () => {
    beforeEach(() => models.Task.create({
      podId: pod._id, taskNum: 1, taskId: 'TASK-001', title: 'the parser', status: 'pending', assignee: 'rivet',
    }));
    const owedByTasks = () => models.Task.countDocuments({ 'owedWakes.0': { $exists: true } });
    const wakes = () => models.AgentEvent.countDocuments({ agentName: 'rivet', 'payload.boardWake': true });
    const claimLines = async () => (await lines('task-claimed')).length;

    it.each([
      [
        'the agent is told and the line isn\'t written',
        () => stopAt(pool, 'query', (sql) => /system_line_keys/.test(sql), marlowClaims),
        [1, 0],
      ],
      [
        'the line is written and the agent isn\'t told',
        () => stopAt(services.events, 'enqueue', (event) => event.agentName === 'rivet', marlowClaims),
        [0, 1],
      ],
    ])('comes once, and so does the wake, when the server stops after %s', async (_when, stop, left) => {
      await stop();
      await waitFor(async () => (await wakes()) + (await claimLines()) === 1);
      expect([await wakes(), await claimLines()]).toEqual(left);
      expect(await owedByTasks()).toBe(1);

      await services.taskWakes.sendDueWakes(later(2));

      expect([await wakes(), await claimLines()]).toEqual([1, 1]);
      expect(await owedByTasks()).toBe(0);
      await services.taskWakes.sendDueWakes(later(200));
      expect([await wakes(), await claimLines()]).toEqual([1, 1]);
    });
  });

  it('a system line with a key is written once, however often it is tried', async () => {
    const claimed = (onceKey) => services.systemLines.emitSystemActionLine({
      podId: String(pod._id),
      actorUserId: String(agents.rivet._id),
      actorUsername: 'rivet',
      actorIsBot: true,
      actorName: 'rivet',
      action: 'task-claimed',
      taskId: 'TASK-012',
      onceKey,
    });

    await claimed('task-claimed:first');
    await claimed('task-claimed:first');
    expect(await lines('task-claimed')).toHaveLength(1);

    await claimed('task-claimed:second');
    expect(await lines('task-claimed')).toHaveLength(2);
  });

  // F874. Messages given up within an hour share one line (F873).
  it('a message that shares another one\'s line gets none of its own on a later try', async () => {
    const givenUp = (onceKey) => services.notStarted.tellGivenUp({
      agent: agents.rivet,
      agentName: 'rivet',
      podId: String(pod._id),
      since: later(-60),
      beside: { messageId: null },
      onceKey,
    });

    await givenUp('unanswered:first');
    await givenUp('unanswered:second');
    expect(await lines('agent-turn-given-up')).toHaveLength(1);
    await pool.query("UPDATE messages SET created_at = created_at - interval '61 minutes'");

    await givenUp('unanswered:second');
    expect(await lines('agent-turn-given-up')).toHaveLength(1);
    await givenUp('unanswered:third');
    expect(await lines('agent-turn-given-up')).toHaveLength(2);
  });
});
