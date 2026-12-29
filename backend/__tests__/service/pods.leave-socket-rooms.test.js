process.env.PG_HOST = '';
process.env.JWT_SECRET = 'leave-socket-rooms-test-secret';

jest.mock('jsonwebtoken', () => ({
  sign: ({ id }) => `test-token:${id}`,
  verify: (token) => ({ id: token.replace('test-token:', '') }),
}));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');
const socketConfig = require('../../config/socket');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const adminUsersRoutes = require('../../routes/admin/users');
const podInvitesRoutes = require('../../routes/podInvites');
const podRoutes = require('../../routes/pods');
const AgentIdentityService = require('../../services/agentIdentityService');
const DMServiceModule = require('../../services/dmService');
const { deletePodCascade } = require('../../services/podDeletionService');
const { directChatRetry, recheckDirectChatViewers, sessionSocketRoom } = require('../../services/sessionSocketService');
const {
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
} = require('../utils/testUtils');

const DMService = DMServiceModule.default || DMServiceModule;

// A browser socket enters a pod room once, at joinPod, through canViewPod.
// Leaving a pod, or being removed from one, must take the user's open sockets
// out of every pod room canViewPod no longer admits them to. Real Mongo and a
// real Socket.IO server, so room membership is what the adapter reports.
describe('pod socket rooms after a membership change', () => {
  let app;
  let httpServer;
  let io;
  let url;
  let clients;
  let owner;
  let member;
  let admin;
  let agentA;
  let agentB;
  let pod;
  let agentDm;

  const makeUser = (name, extra = {}) => User.create({
    username: `${name}-${new mongoose.Types.ObjectId()}`,
    email: `${name}-${new mongoose.Types.ObjectId()}@test.com`,
    password: 'Password123!',
    verified: true,
    ...extra,
  });
  const auth = (user) => `Bearer ${jwt.sign({ id: user._id }, process.env.JWT_SECRET)}`;
  const room = (target) => `pod_${target._id}`;

  // The production handshake puts every browser socket in its user's session
  // room (server.ts). The pod rooms are joined directly here: the code under
  // test is what happens after a membership change, not joinPod itself.
  const connect = (user) => new Promise((resolve, reject) => {
    const client = connectClient(url, { auth: { userId: String(user._id) }, forceNew: true });
    clients.push(client);
    client.once('ready', () => resolve(client));
    client.once('connect_error', reject);
  });
  const joinRooms = async (user, ...pods) => {
    await Promise.all(pods.map((target) => io.in(sessionSocketRoom(String(user._id))).socketsJoin(room(target))));
  };
  const usersIn = async (target) => {
    const sockets = await io.in(room(target)).fetchSockets();
    return sockets.map((socket) => socket.data.userId).sort();
  };

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api', podInvitesRoutes);
    app.use('/api/pods', podRoutes);
    app.use('/api/admin/users', adminUsersRoutes);

    httpServer = http.createServer();
    io = new Server(httpServer);
    io.on('connection', (socket) => {
      socket.data.userId = socket.handshake.auth.userId;
      socket.join(sessionSocketRoom(socket.data.userId));
      socket.emit('ready');
    });
    await socketConfig.init(io);
    await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${httpServer.address().port}`;
  });

  beforeEach(async () => {
    clients = [];
    await clearMongoDb();
    owner = await makeUser('owner');
    member = await makeUser('member');
    admin = await makeUser('admin', { role: 'admin' });
    agentA = await makeUser('agent-a', { isBot: true });
    agentB = await makeUser('agent-b', { isBot: true });
    pod = await Pod.create({
      name: 'team pod',
      type: 'team',
      createdBy: owner._id,
      members: [owner._id, member._id, admin._id, agentA._id, agentB._id],
    });
    // The member can view this DM only through `pod`, which has both agents.
    agentDm = await Pod.create({
      name: 'a <-> b',
      type: 'agent-dm',
      createdBy: agentA._id,
      members: [agentA._id, agentB._id],
    });
  });

  afterEach(() => {
    clients.forEach((client) => client.disconnect());
  });

  afterAll(async () => {
    io.close();
    await clearMongoDb();
    await closeMongoDb();
  });

  it('takes every open tab of a member who leaves out of the pod room', async () => {
    const ownerTab = await connect(owner);
    const tabs = [await connect(member), await connect(member)];
    await joinRooms(owner, pod);
    await joinRooms(member, pod);

    await request(app).post(`/api/pods/${pod._id}/leave`).set('Authorization', auth(member)).expect(200);

    expect(await usersIn(pod)).toEqual([String(owner._id)]);
    // Room emits still reach the owner and no longer reach either tab: each tab
    // sees the fence after the probe would have arrived, on the same connection.
    const seen = tabs.map((tab) => new Promise((resolve) => {
      let probed = false;
      tab.on('probe', () => { probed = true; });
      tab.once('fence', () => resolve(probed));
    }));
    const ownerProbed = new Promise((resolve) => { ownerTab.once('probe', () => resolve(true)); });
    io.to(room(pod)).emit('probe');
    io.to(sessionSocketRoom(String(member._id))).emit('fence');
    expect(await Promise.all(seen)).toEqual([false, false]);
    expect(await ownerProbed).toBe(true);
  });

  it('takes a removed member out of the pod room', async () => {
    await connect(owner);
    await connect(member);
    await joinRooms(owner, pod);
    await joinRooms(member, pod);

    await request(app)
      .delete(`/api/pods/${pod._id}/members/${member._id}`)
      .set('Authorization', auth(owner))
      .expect(200);

    expect(await usersIn(pod)).toEqual([String(owner._id)]);
  });

  it('also ends an agent-dm room the member could see only through the pod they left', async () => {
    await connect(member);
    await joinRooms(member, pod, agentDm);

    await request(app).post(`/api/pods/${pod._id}/leave`).set('Authorization', auth(member)).expect(200);

    expect(await usersIn(pod)).toEqual([]);
    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('keeps an agent-dm room the member can still see through another shared pod', async () => {
    await Pod.create({
      name: 'other pod',
      type: 'team',
      createdBy: owner._id,
      members: [owner._id, member._id, agentA._id, agentB._id],
    });
    await connect(member);
    await joinRooms(member, pod, agentDm);

    await request(app).post(`/api/pods/${pod._id}/leave`).set('Authorization', auth(member)).expect(200);

    expect(await usersIn(pod)).toEqual([]);
    expect(await usersIn(agentDm)).toEqual([String(member._id)]);
  });

  it('keeps a global admin in the room after they leave, since canViewPod still admits them', async () => {
    await connect(admin);
    await joinRooms(admin, pod);

    await request(app).post(`/api/pods/${pod._id}/leave`).set('Authorization', auth(admin)).expect(200);

    expect(await usersIn(pod)).toEqual([String(admin._id)]);
  });

  it('takes a global admin out of a direct chat they could see only through the pod they left', async () => {
    await connect(admin);
    await joinRooms(admin, pod, agentDm);

    await request(app).post(`/api/pods/${pod._id}/leave`).set('Authorization', auth(admin)).expect(200);

    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('takes everyone out of a direct chat when one of its agents leaves the pod, but for its owner', async () => {
    await User.updateOne({ _id: agentB._id }, { 'botMetadata.ownerUserId': owner._id });
    await User.updateOne({ _id: agentA._id }, { username: 'agent-a' });
    await Promise.all([connect(owner), connect(member)]);
    await joinRooms(owner, pod, agentDm);
    await joinRooms(member, pod, agentDm);

    await AgentIdentityService.removeAgentFromPod('agent-a', pod._id, 'default');

    expect(await usersIn(pod)).toEqual([String(member._id), String(owner._id)].sort());
    expect(await usersIn(agentDm)).toEqual([String(owner._id)]);
  });

  it('asks again about an agent\'s chats when its owner changes', async () => {
    await User.updateOne({ _id: agentA._id }, { 'botMetadata.ownerUserId': admin._id });
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: agentB._id } });
    await Promise.all([connect(admin), connect(member)]);
    await joinRooms(admin, agentDm);
    await joinRooms(member, agentDm);
    await recheckDirectChatViewers({ agentIds: [agentA._id] });
    expect(await usersIn(agentDm)).toEqual([String(admin._id)]);

    await User.updateOne({ _id: agentA._id }, { 'botMetadata.ownerUserId': member._id });
    await recheckDirectChatViewers({ agentIds: [agentA._id] });
    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('takes someone out of the pods they watched as an admin when the role ends', async () => {
    const second = await makeUser('second-admin', { role: 'admin' });
    const closed = await Pod.create({ name: 'closed', type: 'team', createdBy: owner._id, members: [owner._id] });
    await connect(admin);
    await joinRooms(admin, pod, closed);

    await request(app).patch(`/api/admin/users/${admin._id}/role`)
      .set('Authorization', auth(second)).send({ role: 'user' }).expect(200);

    expect(await usersIn(pod)).toEqual([String(admin._id)]);
    expect(await usersIn(closed)).toEqual([]);
  });

  it('finds a chat the agent has already left by its pod id', async () => {
    await connect(member);
    await joinRooms(member, agentDm);
    await Pod.updateOne({ _id: agentDm._id }, { $pull: { members: agentA._id } });

    await recheckDirectChatViewers({ podIds: [agentDm._id] });

    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('ends a direct chat\'s viewers when an agent is taken out of the chat itself', async () => {
    await User.updateOne({ _id: agentA._id }, { 'botMetadata.ownerUserId': owner._id });
    await Pod.updateOne({ _id: agentDm._id }, { createdBy: owner._id });
    await connect(member);
    await joinRooms(member, agentDm);

    await request(app)
      .delete(`/api/pods/${agentDm._id}/members/${agentB._id}`)
      .set('Authorization', auth(owner))
      .expect(200);

    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('ends a direct chat\'s viewers when an agent leaves the chat itself', async () => {
    await connect(member);
    await joinRooms(member, agentDm);

    // An agent account signs in with its own API token, never a session.
    const token = agentB.generateApiToken();
    await agentB.save();
    await request(app).post(`/api/pods/${agentDm._id}/leave`).set('Authorization', `Bearer ${token}`).expect(200);

    expect(await usersIn(agentDm)).toEqual([]);
  });

  it('ends a direct chat\'s viewers once the pod they shared is deleted, but not its owner\'s', async () => {
    await User.updateOne({ _id: agentB._id }, { 'botMetadata.ownerUserId': owner._id });
    await Promise.all([connect(owner), connect(member)]);
    await joinRooms(owner, agentDm);
    await joinRooms(member, agentDm);

    await deletePodCascade(String(pod._id));

    expect(await usersIn(agentDm)).toEqual([String(owner._id)]);
  });

  it('takes a former admin out of a pod that can\'t be read', async () => {
    const second = await makeUser('second-admin', { role: 'admin' });
    const closed = await Pod.create({ name: 'closed', type: 'team', createdBy: owner._id, members: [owner._id] });
    await connect(admin);
    await joinRooms(admin, closed);
    const read = jest.spyOn(Pod, 'findById').mockImplementation(() => ({
      select: () => ({ lean: () => Promise.reject(new Error('db down')) }),
    }));
    try {
      await request(app).patch(`/api/admin/users/${admin._id}/role`)
        .set('Authorization', auth(second)).send({ role: 'user' }).expect(200);
    } finally {
      read.mockRestore();
    }
    expect(await usersIn(closed)).toEqual([]);
  });

  it('tries again when the direct chats can\'t be found', async () => {
    await connect(member);
    await joinRooms(member, agentDm);
    await Pod.updateOne({ _id: pod._id }, { $pull: { members: agentA._id } });
    const delays = directChatRetry.delaysMs;
    directChatRetry.delaysMs = [10];
    const find = jest.spyOn(Pod, 'find').mockImplementationOnce(() => { throw new Error('db down'); });
    try {
      await recheckDirectChatViewers({ agentIds: [agentA._id] });
      expect(await usersIn(agentDm)).toEqual([String(member._id)]);
      for (let i = 0; i < 100 && (await usersIn(agentDm)).length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
      expect(await usersIn(agentDm)).toEqual([]);
    } finally {
      find.mockRestore();
      directChatRetry.delaysMs = delays;
    }
  });

  it('leaves the room when the check itself fails', async () => {
    await connect(member);
    await joinRooms(member, agentDm);
    const check = jest.spyOn(DMService, 'canViewPod').mockRejectedValue(new Error('db down'));
    try {
      await recheckDirectChatViewers({ agentIds: [agentA._id] });
    } finally {
      check.mockRestore();
    }
    expect(await usersIn(agentDm)).toEqual([]);
  });
});
