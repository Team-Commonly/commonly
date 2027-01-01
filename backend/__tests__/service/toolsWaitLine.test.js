/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F877: "I can't answer yet, my tools aren't ready" is not an answer.
 *
 * An agent's wrapper posts that line while it keeps the message, and answers it
 * later. The server reads a post by the agent as a sign that it may have answered,
 * in three places. Counting this one there would leave the person with a promise
 * nobody keeps:
 *   - the agent stops meanwhile, and nobody says that it hasn't answered;
 *   - the agent is started again, and is told that it may have answered already;
 *   - the message named nobody, and isn't passed to the next agent.
 *
 * Real Mongo. The message store is the tier's: pg-mem on the shipped tables at
 * Tier 0, migrated PostgreSQL at Tier 1.
 */
const fs = require('fs');
const path = require('path');
const { REAL_PG, openMessageStore } = require('../utils/crashSuite');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// The services read `pool` from config/db-pg when they load; this holder is filled
// with the tier's pool before they are required.
const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../config/socket', () => ({ getIO: () => null }));
jest.mock('../../services/agentWebSocketService', () => ({ pushEvent: jest.fn() }));
jest.mock('../../services/agentMemoryService', () => ({ buildMemoryDigestBundle: jest.fn(() => ({})) }));

jest.setTimeout(60000);

// The wrapper's own text, so that a change there which isn't made here fails.
const LINE = fs.readFileSync(path.join(__dirname, '../../../cli/src/lib/turn-failure-notice.js'), 'utf8')
  .match(/export const TOOLS_WAIT_NOTICE = '(.+)'\n {2}\+ '(.+)';/).slice(1).join('');
const ANSWER = `${LINE} In the meantime: the parser is in lib/parse.`;
const ASK = '@otto is the parser done?';
const minutesAgo = (n) => new Date(Date.now() - n * 60 * 1000);

describe('the line that an agent\'s tools aren\'t ready yet (F877)', () => {
  let store;
  let pool;
  let models;
  let services;
  let person;
  let otto;
  let pod;
  let messageId;

  beforeAll(async () => {
    await setupMongoDb();
    store = await openMessageStore();
    pool = store.pool;
    mockDbPg.pool = pool;
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    models = {
      AgentEvent: require('../../models/AgentEvent'),
      AgentInstallation: require('../../models/AgentRegistry').AgentInstallation,
      Pod: require('../../models/Pod'),
      User: require('../../models/User'),
    };
    services = {
      events: require('../../services/agentEventService'),
      claims: require('../../services/messageClaimService'),
      passOn: require('../../services/messageClaimHandoffService'),
    };
    /* eslint-enable global-require */
  });
  afterAll(async () => {
    if (store) await store.close();
    await closeMongoDb();
  });

  const post = async (user, content, at) => String((await pool.query(
    'INSERT INTO messages (pod_id, user_id, content, message_type, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [String(pod._id), String(user._id), content, 'text', at],
  )).rows[0].id);
  // A row that otto took and handed back, last written `idle` minutes ago. updatedAt
  // is set on the collection directly, since Mongoose would stamp it with now.
  const handedBack = async ({ written, idle, ...fields }) => {
    const event = await models.AgentEvent.create({
      agentName: 'otto',
      instanceId: 'default',
      podId: pod._id,
      type: 'chat.mention',
      status: 'pending',
      attempts: 1,
      releasedAt: minutesAgo(idle),
      ...fields,
      payload: {
        messageId, userId: String(person._id), username: person.username, content: ASK, ...fields.payload,
      },
    });
    await models.AgentEvent.collection.updateOne(
      { _id: event._id }, { $set: { createdAt: minutesAgo(written), updatedAt: minutesAgo(idle) } },
    );
  };

  beforeEach(async () => {
    await clearMongoDb();
    await store.clear();
    person = await models.User.create({ username: 'partner-person', email: 'partner@example.test', password: 'Password123!' });
    otto = await models.User.create({
      username: 'otto',
      email: 'otto@agents.example.test',
      password: 'Password123!',
      isBot: true,
      botMetadata: { agentName: 'otto', instanceId: 'default', displayName: 'Otto' },
    });
    pod = await models.Pod.create({
      name: 'Research', type: 'team', createdBy: person._id, members: [person._id, otto._id],
    });
    await pool.query(
      'INSERT INTO pods (id, name, type, created_by) VALUES ($1, $2, $3, $4)',
      [String(pod._id), 'Research', 'team', String(person._id)],
    );
  });

  describe('the agent stops while it waits', () => {
    const systemLines = async () => (await pool.query(
      "SELECT content FROM messages WHERE message_type = 'system' ORDER BY id",
    )).rows.map((row) => row.content);
    const stopped = async (content) => {
      messageId = await post(person, ASK, minutesAgo(35));
      await handedBack({ written: 35, idle: 30 });
      await post(otto, content, minutesAgo(32));
      await services.events.garbageCollect({ requeueDeliveredMinutes: 10, requeueMaxAttempts: 3 });
      return systemLines();
    };

    it('the person is told that it hasn\'t answered yet', async () => {
      const said = await stopped(LINE);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("Otto hasn't answered this yet and may be offline");
    });

    it('an answer that holds the same words is an answer', async () => {
      expect(await stopped(ANSWER)).toEqual([]);
    });
  });

  describe('the agent is started again while it waits', () => {
    const takenAgain = async (content) => {
      messageId = await post(person, ASK, minutesAgo(10));
      await handedBack({ written: 10, idle: 1 });
      await post(otto, content, minutesAgo(5));
      const { events } = await services.events.listInboxPage({
        agentName: 'otto', instanceId: 'default', podId: pod._id, limit: 10,
      });
      expect(events).toHaveLength(1);
      return events[0].payload;
    };

    it('it gets the message as it was written, and isn\'t told that it may have answered', async () => {
      const payload = await takenAgain(LINE);
      expect(payload.content).toBe(ASK);
      expect(payload.postedSinceArrival).toBeUndefined();
    });

    it('an answer that holds the same words is an answer', async () => {
      const payload = await takenAgain(ANSWER);
      expect(payload.content).toContain('You have posted in this pod since');
      expect(payload.postedSinceArrival).toBe(true);
    });
  });

  describe('the message named nobody', () => {
    const heard = { wakeOnMessage: true, senderIsHuman: true };
    const passedOn = async (content) => {
      // Who holds a message is read with PostgreSQL's own time arithmetic.
      if (!REAL_PG) jest.spyOn(services.claims, 'holder').mockResolvedValue({ claimed: false });
      await models.AgentInstallation.create({
        agentName: 'nova',
        instanceId: 'default',
        podId: pod._id,
        version: '1.0.0',
        installedBy: person._id,
        config: { wakeOnMessage: { enabled: true } },
      });
      messageId = await post(person, 'is the parser done?', minutesAgo(5));
      await handedBack({
        written: 5, idle: 2, type: 'message.posted', deliveryMode: 'wake', payload: { ...heard, unnamed: 'listener' },
      });
      await models.AgentEvent.create({
        agentName: 'nova',
        instanceId: 'default',
        podId: pod._id,
        type: 'message.posted',
        status: 'pending',
        deliveryMode: 'digest',
        payload: {
          messageId, userId: String(person._id), username: person.username, content: 'is the parser done?', ...heard,
        },
      });
      await post(otto, content, minutesAgo(3));
      await services.passOn.passOnUnheard();
      const wakes = await models.AgentEvent.find({ agentName: 'nova', deliveryMode: { $ne: 'digest' } }).lean();
      return wakes.map((event) => event.payload.messageId);
    };

    it('it goes to the next agent', async () => {
      expect(await passedOn(LINE)).toEqual([messageId]);
    });

    it('an answer that holds the same words is an answer', async () => {
      expect(await passedOn(ANSWER)).toEqual([]);
    });
  });
});
