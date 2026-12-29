/**
 * A finished answer reaches the person who asked, even when it comes after the
 * platform said the agent was cut off.
 *
 * Prod, 2026-12-27 and 12-28: a person asked a seat something. It posted two
 * partial lines, the wrapper posted "I got cut off before I could finish that",
 * and the event was delivered again. The seat then finished, and the run cap
 * refused the whole answer: three posts in a row, one of them ours.
 *
 * Real Mongo, the real runtime message route and the real mention path, so the
 * event rows are the ones routing writes.
 */
process.env.PG_HOST = '';

const fs = require('fs');
const path = require('path');

// The seats here post far more per minute than the runtime limiter allows.
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentMessageService = require('../../services/agentMessageService');
const AgentMentionService = require('../../services/agentMentionService');

const JWT_SECRET = 'late-answer-test-only';
jest.setTimeout(60000);

let app;
let person;
let personToken;
let pod;
let seat;
let seatToken;
let other;
let otherToken;

const manifest = (name) => ({
  agentName: name, displayName: name, description: 'late answer agent',
  registry: 'commonly-official', verified: true,
  manifest: {
    name, version: '1.0.0', capabilities: [{ name: 'memory', description: 'memory' }],
    context: { required: ['context:read'] }, runtime: { type: 'standalone', connection: 'rest' },
  },
  latestVersion: '1.0.0', versions: [{ version: '1.0.0', publishedAt: new Date() }],
});

const install = async (agentName) => {
  const installed = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${personToken}`)
    .send({ agentName, podId: pod._id.toString(), scopes: ['context:read'] });
  expect(installed.status === 200 ? 200 : installed.body).toBe(200);
  const res = await request(app).post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
    .set('Authorization', `Bearer ${personToken}`).send({ label: `${agentName} token` });
  expect(res.status).toBe(200);
  return res.body.token;
};

const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

const post = async (token, content, extra = {}) => {
  await tick();
  return request(app).post(`/api/agents/runtime/pods/${pod._id}/messages`)
    .set('Authorization', `Bearer ${token}`).send({ content, continueAnyway: true, ...extra });
};

// A message exactly as a person's or agent's send reaches the mention path.
const say = async (author, content, extra = {}) => {
  await tick();
  const row = await Message.create({ podId: pod._id, userId: author._id, content, messageType: 'text' });
  await AgentMentionService.enqueueMentions({
    podId: pod._id,
    message: { _id: row._id, content, createdAt: row.createdAt, ...extra.message },
    userId: author._id,
    username: author.username,
    ...(extra.replyToMessageId ? { replyToMessageId: extra.replyToMessageId } : {}),
  });
  return row;
};

// The agent's own view of its inbox: a real claim, a real ack.
const claim = async (token = seatToken) => {
  const res = await request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body.events;
};

const ack = (event, result) => request(app).post(`/api/agents/runtime/events/${event._id}/ack`)
  .set('Authorization', `Bearer ${seatToken}`)
  .send({ deliveryId: event.deliveryId, result });

// What @commonlyai/mcp's commonly_checkpoint_event sends.
const CHECKPOINT = { outcome: 'acknowledged', reason: 'handled-checkpoint' };

const stored = async (content) => (await Message.find({ podId: pod._id, content }).lean()).length;

beforeAll(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  person = await User.create({ username: 'late-person', email: 'late-person@test.com', password: 'password123' });
  personToken = jwt.sign({ id: person._id.toString() }, JWT_SECRET);
  await AgentRegistry.create(manifest('alice'));
  await AgentRegistry.create(manifest('bob'));
});

afterAll(closeMongoDb);

beforeEach(async () => {
  await Promise.all([AgentInstallation.deleteMany({}), Message.deleteMany({}), AgentEvent.deleteMany({})]);
  await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
  pod = await Pod.create({ name: 'Shared', type: 'chat', createdBy: person._id, members: [person._id] });
  seatToken = await install('alice');
  otherToken = await install('bob');
  seat = await User.findOne({ isBot: true, 'botMetadata.agentName': 'alice' });
  other = await User.findOne({ isBot: true, 'botMetadata.agentName': 'bob' });
  await AgentEvent.deleteMany({});
  await Message.deleteMany({});
});

// The wrapper's own text, so the kernel's copy can't drift from it.
const CUT_OFF_NOTICE = fs.readFileSync(
  path.join(__dirname, '../../../cli/src/lib/turn-failure-notice.js'), 'utf8',
).match(/export const CUT_OFF_NOTICE = '(.+)';/)[1];

const CAPPED = { refused: true, reason: 'consecutive_run_cap' };
const ANSWER_POSTS = AgentMessageService.OWED_POSTS_PER_ASK;

const postAll = async (lines, token = seatToken) => {
  for (const line of lines) {
    // eslint-disable-next-line no-await-in-loop
    expect((await post(token, line)).body).toMatchObject({ success: true });
  }
};
const lines = (label, n) => Array.from({ length: n }, (_, i) => `${label} ${i + 1}.`);

describe('a late answer to a person', () => {
  test('two partials, the cut-off notice, then the finished answer', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(['Reading the plans.', 'Two of three read.', CUT_OFF_NOTICE]);
    await postAll(lines('Answer part', 5));
    expect(await stored('Answer part 5.')).toBe(1);
  });

  test('three partials of its own, then the finished answer', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(lines('Partial', 3));
    await postAll(lines('Answer part', 5));
    expect(await stored('Answer part 5.')).toBe(1);
  });

  test('a checkpoint that lands before the answer does not close it', async () => {
    await say(person, '@alice compare the three plans');
    const [event] = await claim();
    await postAll(lines('Partial', 3));
    expect((await ack(event, CHECKPOINT)).status).toBe(200);
    await postAll(['The answer.']);
  });

  test('one ask buys a bounded answer, not the floor', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(lines('Part', 3 + ANSWER_POSTS));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('the notice does not spend the ask\'s allowance', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll([...lines('Partial', 2), CUT_OFF_NOTICE, ...lines('Answer part', 1 + ANSWER_POSTS)]);
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('the ask is still found after a hundred messages from others', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    const at = Date.now();
    await Message.insertMany(Array.from({ length: 100 }, (_, i) => ({
      podId: pod._id, userId: other._id, content: `Chatter ${i}.`, messageType: 'text', createdAt: new Date(at + i / 100),
    })));
    await postAll(lines('Part', 3));
    await postAll(['The answer.']);
  });

  test('someone else speaking does not refill an ask\'s allowance', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(lines('Part', 3 + ANSWER_POSTS));
    await Message.create({ podId: pod._id, userId: other._id, content: 'Noted.', messageType: 'text' });
    await postAll(lines('After', 3));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('a finished ask gives nothing: the cap is back at three', async () => {
    await say(person, '@alice compare the three plans');
    const [event] = await claim();
    await postAll(lines('Part', 3));
    expect((await ack(event, { outcome: 'posted' })).status).toBe(200);
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('a person\'s message that did not ask this agent gives nothing', async () => {
    await say(person, '@bob compare the three plans');
    await postAll(lines('Part', 3));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  // F842: a message that named nobody is an ask of the agent picked for it.
  test.each([['own', ANSWER_POSTS], [undefined, 0]])('a message that named nobody, marked %s, gives %d more', async (unnamed, more) => {
    const { _id, content } = await say(person, '@bob compare the three plans');
    await AgentEvent.deleteMany({});
    await AgentEvent.create({
      agentName: 'alice', instanceId: 'default', podId: pod._id, type: 'message.posted', status: 'delivered', attempts: 1,
      deliveredAt: new Date(),
      payload: {
        messageId: String(_id), content, rawContent: content, userId: String(person._id), senderIsHuman: true, wakeOnMessage: true, ...(unnamed ? { unnamed } : {}),
      },
    });
    await postAll(lines('Part', 3 + more));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('a failed ask read lets the answer through after a person spoke', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(lines('Part', 3));
    const realFind = AgentEvent.find.bind(AgentEvent);
    const find = jest.spyOn(AgentEvent, 'find').mockImplementation((query, ...rest) => {
      if (query?.type?.$in) throw new Error('read failed');
      return realFind(query, ...rest);
    });
    try {
      expect((await post(seatToken, 'The answer.')).body).toMatchObject({ success: true });
    } finally {
      find.mockRestore();
      console.warn.mockRestore();
    }
  });

  test('a failed history read lets the answer through', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(lines('Part', 3));
    const real = AgentMessageService.getRecentMessages.bind(AgentMessageService);
    const read = jest.spyOn(AgentMessageService, 'getRecentMessages').mockImplementation((id, limit, ...rest) => {
      if (limit === AgentMessageService.OWED_ASK_LOOKBACK) throw new Error('read failed');
      return real(id, limit, ...rest);
    });
    try {
      expect((await post(seatToken, 'The answer.')).body).toMatchObject({ success: true });
      expect(read).toHaveBeenCalledWith(expect.anything(), AgentMessageService.OWED_ASK_LOOKBACK);
    } finally {
      read.mockRestore();
      console.warn.mockRestore();
    }
  });
});

describe('the cap still stops agents', () => {
  test('an agent\'s ask gives no allowance: refused at the fourth post', async () => {
    await say(other, '@alice compare the three plans');
    await claim();
    await postAll(lines('Part', 3));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('nobody asked: refused at the fourth post', async () => {
    await postAll(lines('Part', 3));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('the cut-off notice neither counts nor clears the run', async () => {
    await say(other, '@alice compare the three plans');
    await claim();
    await postAll(['Part 1.', 'Part 2.', CUT_OFF_NOTICE, 'Part 3.']);
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  test('repeating the notice line does not buy more posts', async () => {
    await postAll(lines('Part', 3));
    await postAll(Array.from({ length: 18 }, () => CUT_OFF_NOTICE));
    expect((await post(seatToken, 'One more.')).body).toMatchObject(CAPPED);
  });

  // A person asks alice, alice hands to bob, and the two go back and forth
  // while the person's ask is still open.
  test('a hand-off lends the person\'s allowance to nobody else', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    await postAll(['@bob please check the second plan.']);
    // The post answers before its mention is queued, so wait for bob's event.
    const bobs = (query = {}) => AgentEvent.findOne({ agentName: 'bob', type: 'chat.mention', ...query }).lean();
    // eslint-disable-next-line no-await-in-loop
    for (let tries = 0; tries < 400 && !(await bobs()); tries += 1) await tick();
    await claim(otherToken);
    expect(await bobs({ status: 'delivered' })).toBeTruthy();
    await postAll(lines('@alice finding', 3), otherToken);
    expect((await post(otherToken, '@alice one more.')).body).toMatchObject(CAPPED);
  });

  test('two agents going back and forth use the allowance up once, and it never restarts', async () => {
    await say(person, '@alice compare the three plans');
    await claim();
    for (let n = 1; n <= 3 + ANSWER_POSTS; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await postAll([`@bob question ${n}.`]);
      // eslint-disable-next-line no-await-in-loop
      await postAll([`@alice reply ${n}.`], otherToken);
    }
    for (const round of ['First', 'Second']) {
      // eslint-disable-next-line no-await-in-loop
      await postAll(lines(`${round} run`, 3));
      // eslint-disable-next-line no-await-in-loop
      expect((await post(seatToken, `${round} run, one more.`)).body).toMatchObject(CAPPED);
      // eslint-disable-next-line no-await-in-loop
      await postAll([`@alice after the ${round.toLowerCase()} run.`], otherToken);
    }
    const asked = await AgentEvent.findOne({ agentName: 'alice', 'payload.senderIsHuman': true }).lean();
    expect(asked.status).toBe('delivered');
  });
});
