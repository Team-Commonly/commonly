/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F842, end to end on real PostgreSQL and Mongo: a person's message that names
 * nobody, from enqueueMentions through the in-process turn, the claim and the
 * stored answer. Only the model is a stand-in, a local server that answers for
 * each agent by the name in its instructions.
 *
 *   the person's own hosted agent answers · its failure ends with Scout answering,
 *   and its silence ends it · a follow-up to Scout stays with Scout · two people's
 *   agents never both answer · a message for a person starts no agent
 */
const http = require('http');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, waitFor,
} = require('../utils/testUtils');

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
jest.setTimeout(90000);

real('a message that names nobody (F842)', () => {
  const previousEnv = { ...process.env };
  let database;
  let pool;
  let server;
  let models;
  let maya;
  let theo;
  let pod;
  // What each agent's model says: a string, or null for a failed call.
  let replies;
  let asked;

  const person = async (username) => {
    // Scout runs on Commonly's model account, so its installer needs the plan for it.
    const row = await models.User.create({
      username, email: `${username}@example.test`, password: 'x'.repeat(12), entitlements: { cloudAgents: true },
    });
    await pool.query('INSERT INTO users (_id, username, is_bot) VALUES ($1, $2, false)', [String(row._id), username]);
    return row;
  };
  const agentRow = async (agentName, displayName, owner) => {
    const row = await models.AgentIdentityService.getOrCreateAgentUser(agentName, {
      instanceId: 'default', displayName, ownerUserId: String(owner._id),
    });
    await models.AgentIdentityService.syncUserToPostgreSQL(row);
    return row;
  };
  const install = (agentName, displayName, owner, config) => models.AgentInstallation.create({
    agentName, instanceId: 'default', podId: pod._id, displayName, version: '1.0.0', status: 'active', installedBy: owner._id, config,
  });
  const hosted = () => ({ runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } });

  // One pod: Scout, plus one hosted agent for each person in it.
  const openPod = async (people) => {
    const bots = [await agentRow('scout', 'Scout', people[0].user)];
    for (const { user, agentName, displayName } of people) {
      // eslint-disable-next-line no-await-in-loop
      bots.push(await agentRow(agentName, displayName, user));
    }
    pod = await models.Pod.create({
      name: 'Research', type: 'team', createdBy: people[0].user._id, members: [...people.map(({ user }) => user._id), ...bots.map((bot) => bot._id)],
    });
    await pool.query(
      "INSERT INTO pods (id, name, type, created_by) VALUES ($1, 'Research', 'team', $2)",
      [String(pod._id), String(people[0].user._id)],
    );
    await install('scout', 'Scout', people[0].user, {
      runtime: { runtimeType: 'native' }, systemPrompt: 'You are Scout.', model: 'test/model', tools: [], wakeOnMessage: { enabled: true, humanOnly: true },
    });
    for (const { user, agentName, displayName } of people) {
      // eslint-disable-next-line no-await-in-loop
      await install(agentName, displayName, user, hosted());
    }
  };

  const say = async (user, content) => {
    const message = await models.PGMessage.create(String(pod._id), String(user._id), content, 'text', null, null, null);
    await models.AgentMentionService.enqueueMentions({
      podId: pod._id, message: { ...message, _id: message.id, content }, userId: user._id, username: user.username,
    });
    return message;
  };
  const spoken = async () => (await pool.query(
    `SELECT u.username, m.content, m.thread_root_id FROM messages m JOIN users u ON u._id = m.user_id
     WHERE u.is_bot ORDER BY m.id`,
  )).rows;
  // Every wake has ended, so whatever was going to be said has been.
  const settled = async (count) => {
    await waitFor(async () => {
      const wakes = await models.AgentEvent.find({ podId: pod._id, deliveryMode: { $ne: 'digest' } }).lean();
      return wakes.length >= count && wakes.every((event) => !['pending', 'delivered'].includes(event.status));
    }, { timeout: 45000, interval: 50 });
  };
  const wakesFor = (message) => models.AgentEvent.find({
    podId: pod._id, 'payload.messageId': String(message.id), deliveryMode: { $ne: 'digest' },
  }).sort({ createdAt: 1 }).lean();

  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const system = String(JSON.parse(raw || '{}').messages?.[0]?.content || '');
        const who = ['Maya', 'Theo'].find((name) => system.includes(`Your name on Commonly is ${name}`)) || 'Scout';
        asked.push(who);
        res.setHeader('Content-Type', 'application/json');
        if (replies[who] === null) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: { message: 'stand-in failure' } }));
          return;
        }
        res.end(JSON.stringify({
          model: 'test/model',
          choices: [{ message: { role: 'assistant', content: replies[who] } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
      });
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    process.env.LITELLM_BASE_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.LITELLM_MASTER_KEY = 'test-only';
    delete process.env.HOSTED_TURNS_PER_DAY;
    delete process.env.UNNAMED_OWN_AGENT_FIRST;
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    models = {
      PGMessage: require('../../models/pg/Message'),
      AgentMentionService: require('../../services/agentMentionService'),
      AgentIdentityService: require('../../services/agentIdentityService'),
      AgentEvent: require('../../models/AgentEvent'),
      AgentInstallation: require('../../models/AgentRegistry').AgentInstallation,
      Pod: require('../../models/Pod'),
      User: require('../../models/User'),
      handoffs: require('../../services/askFallbackService'),
    };
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (database) await database.close();
    await closeMongoDb();
    process.env = previousEnv;
  });
  beforeEach(async () => {
    await clearMongoDb();
    await pool.query('TRUNCATE TABLE message_claims, messages, pod_members, pods, users RESTART IDENTITY CASCADE');
    models.handoffs.resetHandoffsForTest();
    asked = [];
    replies = { Maya: 'We ship on Friday.', Theo: 'Theo\'s agent here.', Scout: 'Scout here: Friday, I think.' };
    maya = await person('maya-owner');
  });

  describe('one person, their hosted agent and Scout', () => {
    beforeEach(() => openPod([{ user: maya, agentName: 'maya-agent', displayName: 'Maya' }]));

    it('their own agent answers, in the main channel, and Scout reads it later', async () => {
      const message = await say(maya, 'When do we ship?');
      await settled(1);

      const answers = await spoken();
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ content: 'We ship on Friday.', thread_root_id: null });
      expect(asked).toEqual(['Maya']);
      expect((await wakesFor(message)).map((event) => event.agentName)).toEqual(['maya-agent']);
      const digests = await models.AgentEvent.find({
        podId: pod._id, 'payload.messageId': String(message.id), deliveryMode: 'digest',
      }).lean();
      expect(digests.map((event) => event.agentName)).toEqual(['scout']);
    });

    it('their own agent stays silent: that ends it, and Scout reads it later', async () => {
      replies.Maya = 'NO_REPLY';
      const message = await say(maya, 'ok, thanks');
      await settled(1);

      expect(asked).toEqual(['Maya']);
      expect(await spoken()).toEqual([]);
      expect((await wakesFor(message)).map((event) => event.agentName)).toEqual(['maya-agent']);
    });

    it('their own agent fails: Scout answers, once, and is told why', async () => {
      replies.Maya = null;
      const long = `When do we ship? ${'Some background. '.repeat(60)}And who writes the note?`;
      const message = await say(maya, long);
      await waitFor(async () => (await spoken()).length > 0, { timeout: 45000, interval: 50 });
      await settled(2);

      const answers = await spoken();
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ content: 'Scout here: Friday, I think.', thread_root_id: null });
      const wakes = await wakesFor(message);
      expect(wakes.map((event) => event.agentName)).toEqual(['maya-agent', 'scout']);
      expect(wakes[1].payload).toMatchObject({ unnamed: 'handoff', handoffFrom: 'maya-agent:default', rawContent: long });
      expect(wakes[1].payload.content).toContain('couldn\'t finish its turn');
      expect(wakes[1].payload.content).toContain('And who writes the note?');
    });

    // Its second answer has the words of its first, and is no repeat: they asked twice.
    it('a follow-up to Scout stays with Scout', async () => {
      replies.Maya = null;
      await say(maya, 'When do we ship?');
      await waitFor(async () => (await spoken()).length > 0, { timeout: 45000, interval: 50 });
      await settled(2);
      replies.Maya = 'We ship on Friday.';
      asked = [];

      const followUp = await say(maya, 'And who writes the note?');
      await settled(3);

      expect(asked).toEqual(['Scout']);
      expect((await wakesFor(followUp)).map((event) => event.agentName)).toEqual(['scout']);
      expect((await spoken()).map((row) => row.content)).toEqual([replies.Scout, replies.Scout]);
    });
  });

  it('two people, each with an agent: only the sender\'s answers', async () => {
    theo = await person('theo-owner');
    await openPod([
      { user: maya, agentName: 'maya-agent', displayName: 'Maya' }, { user: theo, agentName: 'theo-agent', displayName: 'Theo' },
    ]);

    const message = await say(theo, 'Can someone check the numbers?');
    await settled(1);

    expect((await wakesFor(message)).map((event) => event.agentName)).toEqual(['theo-agent']);
    expect(asked).toEqual(['Theo']);
    expect((await spoken()).map((row) => row.content)).toEqual(['Theo\'s agent here.']);

    const forMaya = await say(theo, '@maya-owner can you look at this?');
    expect(await wakesFor(forMaya)).toEqual([]);
    expect(await models.AgentEvent.countDocuments({
      'payload.messageId': String(forMaya.id), deliveryMode: 'digest',
    })).toBe(3);
  });
});
