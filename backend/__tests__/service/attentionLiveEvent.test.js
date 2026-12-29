process.env.PG_HOST = '';

const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');
const socketConfig = require('../../config/socket');
const AttentionItem = require('../../models/AttentionItem');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const service = require('../../services/attentionItemService');
const { deletePodCascade } = require('../../services/podDeletionService');
const { sessionSocketRoom } = require('../../services/sessionSocketService');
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
  const listen = (user) => new Promise((resolve, reject) => {
    const got = [];
    const client = connectClient(url, { auth: { userId: String(user._id) }, forceNew: true });
    clients.push(client);
    client.on('attentionChanged', (...args) => got.push(args));
    client.once('ready', () => resolve(got));
    client.once('connect_error', reject);
  });
  const row = (recipient, id, extra = {}) => AttentionItem.create({
    recipientUserId: recipient._id, podId: pod._id, kind: 'mention', status: 'open',
    source: { type: 'message', id }, title: id, actorUserId: bot._id, ...extra,
  });

  beforeAll(async () => {
    await setupMongoDb();
    httpServer = http.createServer();
    io = new Server(httpServer);
    io.on('connection', (socket) => {
      socket.join(sessionSocketRoom(socket.handshake.auth.userId));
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
