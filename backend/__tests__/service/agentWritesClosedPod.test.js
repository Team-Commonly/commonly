/**
 * F719 (CodeRabbit on #4480): a pod being deleted takes no new writes, an
 * agent's included. Deleting a solo pod closes it, copies its rows and deletes
 * them; the copy reads one store after another, so an agent row written after
 * its store was read would go with the pod uncopied. The agent's chat post,
 * thread comment and feed post now pass the same fence as a person's, so none
 * is written while the pod closes. Real Mongo through the real CAP routes.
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

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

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
    expect(await Message.countDocuments({ podId: seat.pod._id })).toBe(0);
    expect((await Post.findById(seat.thread._id).lean()).comments).toHaveLength(0);
    expect(await Post.countDocuments({ podId: seat.pod._id })).toBe(1);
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
    expect(await Message.countDocuments({ podId: seat.pod._id })).toBe(1);
    expect((await Post.findById(seat.thread._id).lean()).comments).toHaveLength(1);
    expect(await Post.countDocuments({ podId: seat.pod._id })).toBe(2);
  });
});
