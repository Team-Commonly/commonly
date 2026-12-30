// The agent room's Connect link: the room's own install is a
// copy, and Bring your own refuses a DM pod, so the row must name the pod that
// holds the agent. Real models and the real route.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const podsRouter = require('../../routes/pods');

const SECRET = 'agent-states-room-connect-test';
const BYO = { runtimeType: 'webhook', adapter: 'claude', host: 'byo' };

describe('GET /api/pods/:podId/agent-states in an agent room', () => {
  let app; let owner; let other; let home; let authHeader;

  const makePod = (name, type, extra = {}) => Pod.create({
    name, type, createdBy: owner._id, members: [owner._id], ...extra,
  });
  const install = (agentName, podId, runtime = BYO, installedBy = owner._id, instanceId = 'default') => AgentInstallation.create({
    agentName, instanceId, podId, version: '1', installedBy, config: new Map([['runtime', runtime]]),
  });
  const rowIn = async (room, agentName) => {
    const res = await request(app).get(`/api/pods/${room._id}/agent-states`).set('Authorization', authHeader);
    expect(res.status).toBe(200);
    return res.body.agents.find((a) => a.agentName === agentName);
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/pods', podsRouter);
    owner = await User.create({ username: 'room-owner', email: 'room-owner@test.com', password: 'password123' });
    other = await User.create({ username: 'room-other', email: 'room-other@test.com', password: 'password123' });
    home = await makePod('Home', 'chat');
    authHeader = `Bearer ${jwt.sign({ id: String(owner._id) }, SECRET)}`;
  });

  afterAll(async () => closeMongoDb());

  it('names the pod that holds the agent, not the room', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('plain', home._id);
    await install('plain', room._id);
    const row = await rowIn(room, 'plain');
    expect(row.state).toBe('never-connected');
    expect(row.connectPodId).toBe(String(home._id));
  });

  it('gives a wrapper none, and no command: its computer starts it, and Reconnect refuses one never bound', async () => {
    const room = await makePod('Room', 'agent-room');
    const wrapper = { runtimeType: 'wrapper', host: 'byo' };
    await install('bound', home._id, wrapper);
    await install('bound', room._id, wrapper);
    const row = await rowIn(room, 'bound');
    expect(row.state).toBe('never-connected');
    expect(row.fixCommand).toBeUndefined();
    expect(row.connectPodId).toBeUndefined();
    expect(row.placed).toBe(true);
  });

  it('gives a seat bound to a machine none, whatever its install says', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('seat', home._id);
    await install('seat', room._id);
    await User.create({
      username: 'seat',
      email: 'seat@test.com',
      password: 'password123',
      isBot: true,
      botMetadata: { agentName: 'seat', instanceId: 'default', machineId: new mongoose.Types.ObjectId() },
    });
    expect((await rowIn(room, 'seat')).connectPodId).toBeUndefined();
  });

  it('gives someone who did not install it none', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('theirs', home._id, BYO, other._id);
    await install('theirs', room._id, BYO, other._id);
    expect((await rowIn(room, 'theirs')).connectPodId).toBeUndefined();
  });

  it('skips pods the page would refuse, and gives none when nothing is left', async () => {
    const room = await makePod('Room', 'agent-room');
    const secondRoom = await makePod('Other room', 'agent-room');
    const open = await makePod('Open', 'chat', { publicRead: true });
    await install('stranded', room._id);
    await install('stranded', secondRoom._id);
    await install('stranded', open._id);
    const dm = await makePod('Agent DM', 'agent-dm');
    const admin = await makePod('Agent admin', 'agent-admin');
    await install('stranded', dm._id);
    await install('stranded', admin._id);
    expect((await rowIn(room, 'stranded')).connectPodId).toBeUndefined();
  });

  it('sends a group pod\'s installer to that pod', async () => {
    const second = await makePod('Second', 'chat');
    await install('group', home._id);
    await install('group', second._id);
    const row = await rowIn(home, 'group');
    expect(row.state).toBe('never-connected');
    expect(row.connectPodId).toBe(String(home._id));
    expect(row.noSavedKey).toBe(true);
  });

  it('leaves an attached agent its command: the key is saved on that computer', async () => {
    await install('kept', home._id, { runtimeType: 'claude-code', host: 'byo' });
    const row = await rowIn(home, 'kept');
    expect(row.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run kept');
    expect(row.connectPodId).toBeUndefined();
    expect(row.noSavedKey).toBeUndefined();
  });

  it('leaves an agent init bot its command: Connect would revoke the key it saved', async () => {
    await install('inited', home._id, { runtimeType: 'webhook', host: 'byo' });
    const row = await rowIn(home, 'inited');
    expect(row.connectPodId).toBeUndefined();
    expect(row.noSavedKey).toBeUndefined();
  });

  it('gives a group pod\'s wrapper none', async () => {
    await install('wrapped', home._id, { runtimeType: 'wrapper', host: 'byo' });
    expect((await rowIn(home, 'wrapped')).connectPodId).toBeUndefined();
  });

  it('keeps a group pod\'s co-installer on the command: Connect would refuse them', async () => {
    const theirs = await makePod('Theirs', 'chat', { createdBy: other._id, members: [other._id] });
    await install('published', theirs._id, BYO, other._id);
    await install('published', home._id);
    const row = await rowIn(home, 'published');
    expect(row.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run published');
    expect(row.connectPodId).toBeUndefined();
  });

  it.each(['agent-dm', 'agent-admin'])('gives a %s pod none', async (type) => {
    const pod = await makePod('Direct', type);
    await install('direct', pod._id);
    expect((await rowIn(pod, 'direct')).connectPodId).toBeUndefined();
  });

  it('gives a group pod\'s machine seat none; a second instance gets Connect (F306)', async () => {
    await install('second', home._id, BYO, owner._id, 'other');
    expect((await rowIn(home, 'second')).connectPodId).toBe(String(home._id));
    await install('placed', home._id);
    await User.create({
      username: 'placed-bot', email: 'placed@test.com', password: 'password123', isBot: true,
      botMetadata: { agentName: 'placed', instanceId: 'default', machineId: new mongoose.Types.ObjectId() },
    });
    expect((await rowIn(home, 'placed')).connectPodId).toBeUndefined();
  });

  it('gives a group pod\'s agent that went dark none: it already connected once', async () => {
    await install('gone', home._id);
    await User.create({
      username: 'gone-bot', email: 'gone@test.com', password: 'password123', isBot: true,
      botMetadata: { agentName: 'gone', instanceId: 'default' },
      agentRuntimeTokens: [{ tokenHash: 'h', lastListenedAt: new Date('2026-01-01') }],
    });
    const row = await rowIn(home, 'gone');
    expect(row.state).toBe('gone-dark');
    expect(row.connectPodId).toBeUndefined();
  });

  it('gives someone else in a group pod none', async () => {
    const pod = await makePod('Shared', 'chat', { members: [owner._id, other._id] });
    await install('theirs', pod._id, BYO, other._id);
    expect((await rowIn(pod, 'theirs')).connectPodId).toBeUndefined();
  });

  it('sends a public pod\'s installer to a pod the page lists, or nowhere', async () => {
    const open = await makePod('Open', 'chat', { publicRead: true });
    await install('listed', open._id);
    expect((await rowIn(open, 'listed')).connectPodId).toBeUndefined();
    await install('listed', home._id);
    expect((await rowIn(open, 'listed')).connectPodId).toBe(String(home._id));
  });

  it("does not name another person's pod to a guest who holds the room's install", async () => {
    const room = await makePod('Room', 'agent-room');
    await install('guested', home._id, BYO, other._id);
    await install('guested', room._id);
    const row = await rowIn(room, 'guested');
    expect(row.state).toBe('never-connected');
    expect(row.fixCommand).toBeUndefined();
    expect(row.connectPodId).toBeUndefined();
  });

  it("gives a guest no command on an agent that went dark", async () => {
    const room = await makePod('Room', 'agent-room');
    await install('guest-dark', home._id, BYO, other._id);
    await install('guest-dark', room._id);
    await AgentInstallation.updateMany(
      { agentName: 'guest-dark' },
      { $set: { runtimeTokens: [{ tokenHash: 'h2', createdAt: new Date(), lastListenedAt: new Date(Date.now() - 864e5) }] } },
    );
    const row = await rowIn(room, 'guest-dark');
    expect(row.state).toBe('gone-dark');
    expect(row.fixCommand).toBeUndefined();
  });

  it('gives no link when the room install is someone else\'s, so there is no command', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('borrowed', home._id);
    await install('borrowed', room._id, BYO, other._id);
    expect((await rowIn(room, 'borrowed')).connectPodId).toBeUndefined();
  });

  it('skips a pod the caller has left', async () => {
    const room = await makePod('Room', 'agent-room');
    const left = await Pod.create({
      name: 'Left', type: 'chat', createdBy: other._id, members: [other._id],
    });
    await install('left', left._id);
    await install('left', room._id);
    expect((await rowIn(room, 'left')).connectPodId).toBeUndefined();
  });

  it('keeps the command for a co-installer, whose saved key still runs it', async () => {
    const room = await makePod('Room', 'agent-room');
    const theirs = await makePod('Theirs', 'chat', { createdBy: other._id, members: [other._id] });
    await install('shared', home._id);
    await install('shared', theirs._id, BYO, other._id);
    await install('shared', room._id);
    const row = await rowIn(room, 'shared');
    expect(row.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run shared');
    expect(row.connectPodId).toBeUndefined();
  });

  it('skips an install that was removed', async () => {
    await User.create({
      username: 'removed',
      email: 'removed@test.com',
      password: 'password123',
      isBot: true,
      botMetadata: { agentName: 'removed', instanceId: 'default', ownerUserId: owner._id },
    });
    const room = await makePod('Room', 'agent-room');
    const gone = await install('removed', home._id);
    await install('removed', room._id);
    await AgentInstallation.updateOne({ _id: gone._id }, { status: 'uninstalled' });
    const row = await rowIn(room, 'removed');
    expect(row.fixCommand).toBeTruthy();
    expect(row.connectPodId).toBeUndefined();
  });

  it('names the oldest of several pods', async () => {
    const room = await makePod('Room', 'agent-room');
    const older = await makePod('Older', 'chat');
    await install('twice', home._id);
    const first = await install('twice', older._id);
    await install('twice', room._id);
    await AgentInstallation.collection.updateOne(
      { _id: first._id },
      { $set: { createdAt: new Date('2026-01-01T00:00:00Z') } },
    );
    expect((await rowIn(room, 'twice')).connectPodId).toBe(String(older._id));
  });

  it('finds a home install from before instance ids were stored', async () => {
    const room = await makePod('Room', 'agent-room');
    const legacy = await install('legacy', home._id);
    await install('legacy', room._id);
    await AgentInstallation.collection.updateOne({ _id: legacy._id }, { $unset: { instanceId: '' } });
    expect((await rowIn(room, 'legacy')).connectPodId).toBe(String(home._id));
  });

  it('gives an agent that went dark none: it already connected once', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('dark', home._id);
    const row = await install('dark', room._id);
    await AgentInstallation.collection.updateOne(
      { _id: row._id },
      { $set: { runtimeTokens: [{ lastListenedAt: new Date('2026-01-01T00:00:00Z') }] } },
    );
    const dark = await rowIn(room, 'dark');
    expect(dark.state).toBe('gone-dark');
    expect(dark.fixCommand).toBeTruthy();
    expect(dark.connectPodId).toBeUndefined();
  });

  it('gives a second instance Connect too, and a command that names it (F306)', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('persona', home._id, BYO, owner._id, 'nova');
    await install('persona', room._id, BYO, owner._id, 'nova');
    const row = await rowIn(room, 'persona');
    expect(row.state).toBe('never-connected');
    expect(row.instanceId).toBe('nova');
    expect(row.connectPodId).toBe(String(home._id));
    expect(row.fixCommand).toBe('npx -y @commonlyai/cli@latest agent run persona --instance-id nova');
  });

  it('keeps the notice when the lookup fails', async () => {
    const room = await makePod('Room', 'agent-room');
    await install('flaky', home._id);
    await install('flaky', room._id);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const find = jest.spyOn(Pod, 'find').mockImplementation(() => { throw new Error('read failed'); });
    const row = await rowIn(room, 'flaky');
    find.mockRestore();
    warn.mockRestore();
    expect(row.fixCommand).toBeTruthy();
    expect(row.connectPodId).toBeUndefined();
  });
});
