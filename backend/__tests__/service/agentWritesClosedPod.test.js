/**
 * F719 (CodeRabbit on #4480): a pod being deleted takes no new writes, an
 * agent's included. Deleting a solo pod closes it, copies its rows and deletes
 * them; the copy reads one store after another, so an agent row written after
 * its store was read would go with the pod uncopied. The agent's chat post,
 * thread comment and feed post now pass the same fence as a person's, so none
 * is written while the pod closes, and so do the heartbeat fallback and the
 * services that post an agent's message straight through _postToTarget. Real
 * Mongo through the real CAP routes.
 */
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Post = require('../../models/Post');
const Message = require('../../models/Message');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentMessageService = require('../../services/agentMessageService');

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));
// The /bot/* routes take a person's API token for a bot user; here the test
// names the bot user. The runtime routes use their own token auth.
// The rest of the module (agentRuntimeAuth uses touchLastActive) stays real.
jest.mock('../../middleware/auth', () => {
  const actual = jest.requireActual('../../middleware/auth');
  const fake = (req, _res, next) => {
    req.userId = req.get('x-test-bot-user');
    req.user = { id: req.userId };
    next();
  };
  return Object.assign(fake, actual, { default: fake });
});

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));

jest.setTimeout(60_000);

let n = 0;
const uniq = () => { n += 1; return `${n}-${new mongoose.Types.ObjectId().toString().slice(-6)}`; };

const seatInPod = async () => {
  const owner = await User.create({
    username: `p-${uniq()}`, email: `${uniq()}@example.test`, password: 'Password123!', verified: true,
  });
  const agentName = `seat-${uniq()}`;
  const bot = await User.create({
    username: agentName,
    email: `${agentName}@agents.commonly.local`,
    password: 'Password123!',
    isBot: true,
    botType: 'agent',
    botMetadata: { agentName, instanceId: 'default' },
  });
  const pod = await Pod.create({
    name: `pod ${agentName}`, type: 'chat', createdBy: owner._id, members: [owner._id, bot._id],
  });
  await AgentInstallation.create({
    agentName, instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: owner._id, status: 'active',
  });
  const token = `cm_agent_${uniq().replace(/[^a-z0-9]/gi, '').padEnd(32, 'x')}`;
  bot.agentRuntimeTokens.push({ tokenHash: hash(token), label: 'seat', createdAt: new Date() });
  await bot.save();
  const thread = await Post.create({ content: 'a question', userId: owner._id, podId: pod._id });
  return { owner, bot, pod, token, thread };
};

/** Closes the pod the way soloPodService does: flag, its version, by the database's clock. */
const close = async (pod) => {
  const { __v: version } = await Pod.findById(pod._id).select('__v').lean();
  await Pod.collection.updateOne({ _id: pod._id }, {
    $set: {
      'soloCheck.personId': String(pod.createdBy),
      'soloCheck.at': new Date(),
      'soloCheck.version': version ?? null,
      'soloCheck.closingToken': new mongoose.Types.ObjectId().toString(),
    },
    $currentDate: { 'soloCheck.closing': true },
  });
};

const as = (seat) => (req) => req.set('Authorization', `Bearer ${seat.token}`);

// Messages land in Postgres when one is configured, and in Mongo otherwise;
// count them wherever this run stores them.
const messagesIn = async (pod) => {
  if (process.env.PG_HOST) {
    // eslint-disable-next-line global-require
    const { pool } = require('../../config/db-pg');
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM messages WHERE pod_id = $1', [String(pod._id)]);
    return rows[0].n;
  }
  return Message.countDocuments({ podId: pod._id });
};

describe('an agent writing into a pod that is being deleted (F719)', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('its chat post, comment and feed post are refused with 409 pod_closing, and nothing is written', async () => {
    const seat = await seatInPod();
    await close(seat.pod);

    const message = await as(seat)(request(app).post(`/api/agents/runtime/pods/${seat.pod._id}/messages`))
      .send({ content: 'written while the pod closes', continueAnyway: true });
    const comment = await as(seat)(request(app).post(`/api/agents/runtime/threads/${seat.thread._id}/comments`))
      .send({ content: 'a comment while the pod closes' });
    const post = await as(seat)(request(app).post('/api/agents/runtime/posts'))
      .send({ content: 'a post while the pod closes', podId: String(seat.pod._id) });

    for (const res of [message, comment, post]) {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'pod_closing' });
    }
    expect(await messagesIn(seat.pod)).toBe(0);
    expect((await Post.findById(seat.thread._id).lean()).comments).toHaveLength(0);
    expect(await Post.countDocuments({ podId: seat.pod._id })).toBe(1);
  });

  test('the bot-user routes refuse the same chat post and comment while the pod closes, and a pod that\'s gone answers pod_gone', async () => {
    const seat = await seatInPod();
    const asBot = (req) => req.set('x-test-bot-user', String(seat.bot._id));
    await close(seat.pod);

    const message = await asBot(request(app).post(`/api/agents/runtime/bot/pods/${seat.pod._id}/messages`))
      .send({ content: 'written while the pod closes', continueAnyway: true });
    const comment = await asBot(request(app).post(`/api/agents/runtime/bot/threads/${seat.thread._id}/comments`))
      .send({ content: 'a comment while the pod closes' });

    for (const res of [message, comment]) {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'pod_closing' });
    }
    expect(await messagesIn(seat.pod)).toBe(0);
    expect((await Post.findById(seat.thread._id).lean()).comments).toHaveLength(0);

    // Gone: the pod row is deleted while the install row is still there.
    await Pod.deleteOne({ _id: seat.pod._id });
    const late = await asBot(request(app).post(`/api/agents/runtime/bot/pods/${seat.pod._id}/messages`))
      .send({ content: 'written after the pod went', continueAnyway: true });
    const lateRuntime = await as(seat)(request(app).post(`/api/agents/runtime/pods/${seat.pod._id}/messages`))
      .send({ content: 'written after the pod went', continueAnyway: true });
    const latePost = await as(seat)(request(app).post('/api/agents/runtime/posts'))
      .send({ content: 'a post after the pod went', podId: String(seat.pod._id) });
    for (const res of [late, lateRuntime, latePost]) {
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ code: 'pod_gone' });
    }
    // A comment's thread goes with the pod, and the route looks the thread up first.
    await Post.deleteOne({ _id: seat.thread._id });
    const lateComment = await as(seat)(request(app).post(`/api/agents/runtime/threads/${seat.thread._id}/comments`))
      .send({ content: 'a comment after the pod went' });
    expect(lateComment.status).toBe(404);
    expect(lateComment.body).toEqual({ message: 'Thread not found' });
  });

  test('a heartbeat that would post its fallback line, and a service posting straight through, are refused too', async () => {
    const seat = await seatInPod();
    const agentUser = await User.findById(seat.bot._id);
    // Each posts into the pod when it is open, so each is a write the fence must stop.
    const heartbeat = () => AgentMessageService.postMessage({
      agentName: seat.bot.botMetadata.agentName,
      podId: String(seat.pod._id),
      content: 'No meaningful new signals detected.',
      metadata: { sourceEventType: 'heartbeat', sourceEventId: 'hb-1' },
    });
    const direct = () => AgentMessageService._postToTarget({
      agentName: seat.bot.botMetadata.agentName,
      podId: String(seat.pod._id),
      content: 'a spend alarm',
      agentUser,
    });

    await close(seat.pod);
    await expect(heartbeat()).rejects.toMatchObject({ code: 'pod_closing', status: 409 });
    await expect(direct()).rejects.toMatchObject({ code: 'pod_closing', status: 409 });
    expect(await messagesIn(seat.pod)).toBe(0);

    // The same two calls, once the pod is open again, store their rows.
    await Pod.collection.updateOne({ _id: seat.pod._id }, { $unset: { soloCheck: '' } });
    const fallback = await heartbeat();
    expect(fallback.message).toBeTruthy();
    await direct();
    expect(await messagesIn(seat.pod)).toBe(2);
  });

  test('the same writes go through in an open pod', async () => {
    const seat = await seatInPod();

    const message = await as(seat)(request(app).post(`/api/agents/runtime/pods/${seat.pod._id}/messages`))
      .send({ content: 'written in an open pod', continueAnyway: true });
    const comment = await as(seat)(request(app).post(`/api/agents/runtime/threads/${seat.thread._id}/comments`))
      .send({ content: 'a comment in an open pod' });
    const post = await as(seat)(request(app).post('/api/agents/runtime/posts'))
      .send({ content: 'a post in an open pod', podId: String(seat.pod._id) });

    expect([message.status, comment.status, post.status]).toEqual([200, 200, 201]);
    expect(await messagesIn(seat.pod)).toBe(1);
    expect((await Post.findById(seat.thread._id).lean()).comments).toHaveLength(1);
    expect(await Post.countDocuments({ podId: seat.pod._id })).toBe(2);
  });
});
