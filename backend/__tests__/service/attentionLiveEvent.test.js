process.env.PG_HOST = '';
process.env.JWT_SECRET = 'attention-live-event-test-secret';

const http = require('http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');
const socketConfig = require('../../config/socket');
const { socketAuthMiddleware } = require('../../middleware/socketAuth');
const AttentionItem = require('../../models/AttentionItem');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const service = require('../../services/attentionItemService');
const podController = require('../../controllers/podController');
const { deletePodCascade } = require('../../services/podDeletionService');
const { sessionSocketRoom } = require('../../services/sessionSocketService');
const { joinPodRoom } = require('../../services/socketPodVisits');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// Longer than the server's one-second window, so a second event would show.
const settle = () => new Promise((resolve) => { setTimeout(resolve, 1400); });
const DAY = 24 * 60 * 60 * 1000;

// Real Mongo and a real Socket.IO server: what each person's own browser gets.
describe('the live "needs you" event', () => {
  let httpServer;
  let io;
  let url;
  let clients;
  let sam;
  let lee;
  let bot;
  let pod;
  let samGot;
  let leeGot;

  const makeUser = (name, extra = {}) => User.create({
    username: name, email: `${name}@test.com`, password: 'Password123!', verified: true, ...extra,
  });
  const signIn = (user, secret = process.env.JWT_SECRET) => jwt.sign({ id: String(user._id) }, secret);
  const connect = (auth, got = []) => new Promise((resolve, reject) => {
    const client = connectClient(url, { auth, forceNew: true, reconnection: false });
    clients.push(client);
    client.on('attentionChanged', (...args) => got.push(args));
    client.once('ready', () => resolve(client));
    client.once('connect_error', reject);
  });
  const listen = async (user) => {
    const got = [];
    await connect({ token: signIn(user) }, got);
    return got;
  };
  const row = (recipient, id, extra = {}) => AttentionItem.create({
    recipientUserId: recipient._id, podId: pod._id, kind: 'mention', status: 'open',
    source: { type: 'message', id }, title: id, actorUserId: bot._id, ...extra,
  });

  beforeAll(async () => {
    await setupMongoDb();
    httpServer = http.createServer();
    io = new Server(httpServer);
    // As server.ts does it: the room is the one the signed token names.
    io.use(socketAuthMiddleware);
    io.on('connection', (socket) => {
      socket.join(sessionSocketRoom(socket.userId));
      socket.data.joinedPods = new Set();
      socket.data.pendingJoins = new Map();
      // Lets every ask through, so only the room's own name keeps a client out.
      socket.on('joinPod', async (podId, done) => {
        await joinPodRoom(socket, podId, async () => ({}), { stampPodOpened: async () => undefined });
        done();
      });
      socket.emit('ready');
    });
    await socketConfig.init(io);
    await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${httpServer.address().port}`;
  });

  beforeEach(async () => {
    clients = [];
    await clearMongoDb();
    sam = await makeUser('sam');
    lee = await makeUser('lee');
    bot = await makeUser('scout', { isBot: true });
    pod = await Pod.create({
      name: 'Secret launch', type: 'team', createdBy: sam._id, members: [sam._id, lee._id, bot._id],
    });
    samGot = await listen(sam);
    leeGot = await listen(lee);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    clients.forEach((client) => client.disconnect());
    await settle();
  });

  afterAll(async () => {
    io.close();
    await clearMongoDb();
    await closeMongoDb();
  });

  it('reaches only the person a new ask is for, and carries nothing', async () => {
    await service.recordMentionedUsers({ id: 42, podId: pod._id, userId: bot._id, content: '@sam can you look?' });
    await settle();
    expect(await AttentionItem.countDocuments({ status: 'open' })).toBe(1);
    expect(samGot).toEqual([[]]);
    expect(leeGot).toEqual([]);
  });

  it("gives a signed-in client nothing of a person it claims to be, or whose room it asks for", async () => {
    const got = [];
    const samRoom = sessionSocketRoom(String(sam._id));
    const client = await connect({ token: signIn(lee), userId: String(sam._id) }, got);
    await client.emitWithAck('joinPod', samRoom);
    await client.emitWithAck('joinPod', String(sam._id));
    await row(sam, '1');
    await service.resolve('message', '1');
    await settle();
    expect(samGot).toEqual([[]]);
    expect(got).toEqual([]);
  });

  it('refuses a client with no token, or one we did not sign', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(connect({ userId: String(sam._id) })).rejects.toThrow('Authentication error');
    await expect(connect({ token: signIn(sam, 'another secret') })).rejects.toThrow('Authentication error');
  });

  it('says nothing when a repeated write opens nothing', async () => {
    const message = { id: 42, podId: pod._id, userId: bot._id, content: '@sam can you look?' };
    await service.recordMentionedUsers(message);
    await settle();
    await service.recordMentionedUsers(message);
    await service.resolve('message', 'no-such-message');
    await settle();
    expect(samGot).toHaveLength(1);
  });

  it('reaches the person whose item closes', async () => {
    const item = await row(sam, '1');
    await service.acknowledgeAttention(String(sam._id), String(item._id));
    await settle();
    expect(samGot).toEqual([[]]);
    expect(leeGot).toEqual([]);
  });

  it('reaches everyone whose blocked card closes when the task is claimed', async () => {
    const taskId = new mongoose.Types.ObjectId();
    const card = { kind: 'blocked', source: { type: 'task', id: `${taskId}:1` } };
    await Promise.all([sam, lee].map((person) => row(person, 'blocked', card)));
    await service.resolveBlockedAttentionOnClaim({ _id: taskId, podId: pod._id, updates: [] });
    await settle();
    expect([samGot.length, leeGot.length]).toEqual([1, 1]);
  });

  it('reaches the person whose card their reply in its thread closes', async () => {
    await row(sam, '72', { threadRootId: '71', messageId: '72', sourceCreatedAt: new Date(Date.now() - 1000) });
    const closed = await service.resolveMentionAttentionForReply({
      recipientUserId: sam._id, podId: pod._id, threadRootId: '71', content: 'Yes, go ahead.', repliedAt: new Date(),
    });
    await settle();
    expect(closed).toBe(1);
    expect([samGot.length, leeGot.length]).toEqual([1, 0]);
  });

  it('sends each person one event for a sweep that closes many rows', async () => {
    const old = { sourceCreatedAt: new Date(Date.now() - 30 * DAY) };
    await Promise.all(['1', '2', '3', '4', '5'].map((id) => row(sam, id, old)));
    await Promise.all(['1', '2', '3'].map((id) => row(lee, id, old)));
    expect(await service.sweepMissedAgentMentions()).toMatchObject({ missed: 8 });
    await settle();
    expect(samGot).toEqual([[]]);
    expect(leeGot).toEqual([[]]);
  });

  it('leaves out a person whose row the sweep did not close', async () => {
    await row(sam, '1', { sourceCreatedAt: new Date(Date.now() - 30 * DAY) });
    await row(lee, '2', { sourceCreatedAt: new Date() });
    await service.sweepMissedAgentMentions();
    await settle();
    expect(samGot).toEqual([[]]);
    expect(leeGot).toEqual([]);
  });

  const closes = {
    'a reply in the thread': async () => {
      await row(sam, '1', { threadRootId: '1', sourceCreatedAt: new Date(Date.now() - DAY) });
      await service.resolveMentionAttentionForReply({
        recipientUserId: sam._id, podId: pod._id, repliedAt: new Date(), threadRootId: '1',
      });
    },
    'a settled source': async () => {
      await row(sam, '1');
      await service.resolve('message', '1');
    },
    'many settled sources': async () => {
      await row(sam, '1');
      await row(sam, '2');
      await service.resolveMany('message', ['1', '2']);
    },
    'an unblocked task': async () => {
      await row(sam, 'task9:1', { kind: 'blocked', source: { type: 'task', id: 'task9:1' } });
      await service.resolveTaskAttention({ _id: 'task9' });
    },
    'an old blocked report': async () => {
      await row(sam, '1', { kind: 'blocked', sourceCreatedAt: new Date(Date.now() - 30 * DAY) });
      await service.sweepStaleBlockedAttention();
    },
    'an agent that came back': async () => {
      const down = await row(sam, 'a:1', { kind: 'blocked', source: { type: 'agent_down', id: 'a:1' } });
      await service.resolveAgentDownRow(down._id);
    },
    'its pod being deleted': async () => {
      await row(sam, 'd1', { kind: 'decision', source: { type: 'decision_request', id: 'd1' } });
      await deletePodCascade(String(pod._id));
    },
  };
  it.each(Object.keys(closes))('reaches the person whose item is closed by %s', async (name) => {
    await closes[name]();
    await settle();
    expect(await AttentionItem.countDocuments({ status: 'open' })).toBe(0);
    expect(samGot).toEqual([[]]);
    expect(leeGot).toEqual([]);
  });

  it('reaches the person when a stalled-connect row opens, and when a new token reopens it', async () => {
    const notice = {
      recipientUserId: sam._id, podId: pod._id, installationId: 'i1', agentUserId: bot._id, title: 'Start it', detail: 'x',
    };
    await service.recordStalledConnect({ ...notice, episodeId: 'e1', tokenIssuedAt: new Date(Date.now() - DAY) });
    await settle();
    expect(samGot).toHaveLength(1);
    await service.recordStalledConnect({ ...notice, episodeId: 'e2', tokenIssuedAt: new Date() });
    await settle();
    expect(samGot).toHaveLength(2);
    expect(leeGot).toEqual([]);
  });

  // An open item shows only while its person is in the pod, so these change the
  // list without touching a row.
  const answer = () => {
    const res = { json: jest.fn(() => res), status: jest.fn(() => res), send: jest.fn(() => res) };
    return res;
  };
  const memberships = {
    leaving: async () => {
      await podController.leavePod({ params: { id: String(pod._id) }, userId: String(lee._id) }, answer());
      return false;
    },
    'being removed from': async () => {
      await podController.removeMember({
        params: { id: String(pod._id), memberId: String(lee._id) }, userId: String(sam._id),
      }, answer());
      return false;
    },
    rejoining: async () => {
      await Pod.updateOne({ _id: pod._id }, {
        $pull: { members: lee._id }, $set: { publicRead: true, communityListed: true, joinPolicy: 'open' },
      });
      await podController.joinPod({ params: { id: String(pod._id) }, userId: String(lee._id) }, answer());
      return true;
    },
  };
  it.each(Object.keys(memberships))('reaches a person with an open item on %s the pod', async (name) => {
    await row(lee, '1');
    const isMember = await memberships[name]();
    await settle();
    expect(Boolean(await Pod.exists({ _id: pod._id, members: lee._id }))).toBe(isMember);
    expect(leeGot).toEqual([[]]);
    expect(samGot).toEqual([]);
  });

  it('reaches the person when a repeat spend-cap hit moves their open item to another pod', async () => {
    const other = await Pod.create({ name: 'Other', type: 'team', createdBy: sam._id, members: [sam._id] });
    const hit = (where, hitAt) => service.recordSpendCapHit({
      podId: where._id, podName: where.name, sourceId: 'scout:2026-01-02', recipientUserId: sam._id,
      title: 'Scout hit its cap', detail: where.name, hitAt,
    });
    await hit(pod, new Date(Date.now() - 60_000));
    await settle();
    expect(samGot).toHaveLength(1);
    await hit(other, new Date());
    await settle();
    expect(String((await AttentionItem.findOne({ status: 'open' })).podId)).toBe(String(other._id));
    expect(samGot).toHaveLength(2);
    // An older hit that finishes late changes nothing.
    await hit(pod, new Date(Date.now() - 120_000));
    await settle();
    expect(samGot).toHaveLength(2);
    expect(leeGot).toEqual([]);
  });

  it('asks the store nothing more when the writer already knows whose item it is', async () => {
    const lookup = jest.spyOn(AttentionItem, 'distinct');
    await closes['a reply in the thread']();
    await settle();
    expect(samGot).toEqual([[]]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('never fails the write when the event cannot be sent', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(io, 'to').mockImplementation(() => { throw new Error('socket down'); });
    jest.spyOn(AttentionItem, 'distinct').mockImplementation(() => { throw new Error('read down'); });
    await row(sam, '1');
    await service.resolve('message', '1', { strict: true });
    await service.recordMentionedUsers({ id: 43, podId: pod._id, userId: bot._id, content: '@sam again' });
    await settle();
    expect(await AttentionItem.countDocuments({ status: 'resolved' })).toBe(1);
    expect(await AttentionItem.countDocuments({ status: 'open' })).toBe(1);
  });
});
