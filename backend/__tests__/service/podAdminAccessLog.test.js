process.env.PG_HOST = '';
process.env.JWT_SECRET = 'admin-access-test-secret';

jest.mock('jsonwebtoken', () => ({
  sign: ({ id }) => `test-token:${id}`,
  verify: (token) => ({ id: token.replace('test-token:', '') }),
}));

const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const AgentEvent = require('../../models/AgentEvent');
const AuditLog = require('../../models/AuditLog');
const Integration = require('../../models/Integration');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const auditLogRepository = require('../../repositories/auditLogRepository');
const DMService = require('../../services/dmService');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// docs/architecture/pod-read-access.md: what the admin role opens, what it
// doesn't, and what is written down when it does. Real Mongo and the real auth.
describe('what the admin role opens', () => {
  let app;
  let owner;
  let admin;
  let team;
  let room;

  const makeUser = (name, extra = {}) => User.create({
    username: `${name}-${new mongoose.Types.ObjectId()}`,
    email: `${name}-${new mongoose.Types.ObjectId()}@test.com`,
    password: 'Password123!',
    verified: true,
    ...extra,
  });
  const call = (method, path, user) => request(app)[method](path)
    .set('Authorization', `Bearer test-token:${user._id}`);
  const makePod = (name, extra = {}) => Pod.create({
    name, type: 'team', createdBy: owner._id, members: [owner._id], ...extra,
  });
  const rows = (action) => AuditLog.find(action ? { action } : {}).lean();

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/pods', require('../../routes/pods'));
    app.use('/api/integrations', require('../../routes/integrations'));
    app.use('/api/admin/agents/events', require('../../routes/admin/agentEvents'));
  });

  beforeEach(async () => {
    await clearMongoDb();
    owner = await makeUser('owner');
    admin = await makeUser('admin', { role: 'admin' });
    team = await makePod('private team');
    room = await makePod('someone\'s room', { type: 'agent-room' });
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await clearMongoDb();
    await closeMongoDb();
  });

  describe('the log', () => {
    it('holds one row for the hour, however many reads there were, with no address on it', async () => {
      await call('get', `/api/pods/${team._id}`, admin).expect(200);
      await call('get', `/api/pods/${team._id}/announcements`, admin).expect(200);
      await call('get', `/api/pods/${team._id}/focus`, admin).expect(200);

      const logged = await rows();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ action: 'pod.admin_access', target: String(team._id), ip: null, userAgent: null });
      expect(String(logged[0].userId)).toBe(String(admin._id));
    });

    it('stays one row when two processes write it, and gets a new one the next hour', async () => {
      const pod = { _id: team._id, publicRead: false };
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      // A second copy of the module has its own memory, as a second process does.
      let second;
      jest.isolateModules(() => {
        jest.doMock('mongoose', () => mongoose);
        jest.doMock('../../repositories/auditLogRepository', () => auditLogRepository);
        second = require('../../services/auditService');
      });
      const first = require('../../services/auditService');
      await first.logAdminPodAccess(admin._id, pod);
      await second.logAdminPodAccess(admin._id, pod);
      expect(await rows()).toHaveLength(1);

      clock.mockReturnValue(now + 60 * 60 * 1000);
      await first.logAdminPodAccess(admin._id, pod);
      expect(await rows()).toHaveLength(2);
    });

    it('has nothing for a member, a public pod, a refusal, or an admin in the pod', async () => {
      const shared = await makePod('shared', { members: [owner._id, admin._id] });
      const open = await makePod('open', { publicRead: true });
      await call('get', `/api/pods/${team._id}/announcements`, owner).expect(200);
      await call('get', `/api/pods/${shared._id}/announcements`, admin).expect(200);
      await call('get', `/api/pods/${open._id}/announcements`, admin).expect(200);
      await call('get', `/api/pods/${room._id}/announcements`, admin).expect(403);
      expect(await rows()).toHaveLength(0);
    });

    it('looks the public flag up when the caller did not load it', async () => {
      const open = await makePod('open', { publicRead: true });
      const lean = await Pod.findById(open._id).select('_id type members').lean();
      expect(await DMService.canViewPod(admin._id, lean, { opening: true })).toBe(true);
      expect(await rows()).toHaveLength(0);
    });

    it('is not written by a check that only filters a list', async () => {
      expect(await DMService.canViewPod(admin._id, team)).toBe(true);
      expect(await rows()).toHaveLength(0);
    });

    it('never fails the read when a row cannot be written', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(AuditLog, 'create').mockRejectedValue(new Error('store is down'));
      jest.spyOn(AuditLog.prototype, 'save').mockRejectedValue(new Error('store is down'));
      await call('get', `/api/pods/${team._id}/announcements`, admin).expect(200);
    });
  });

  describe('joining', () => {
    it('logs an admin who joins a private pod uninvited', async () => {
      await call('post', `/api/pods/${team._id}/join`, admin).expect(200);
      const logged = await rows('pod.admin_join');
      expect(logged).toHaveLength(1);
      expect(logged[0].target).toBe(String(team._id));
    });

    it('refuses an admin on someone else\'s agent-admin pod', async () => {
      const pod = await makePod('admin chat', { type: 'agent-admin' });
      const res = await call('post', `/api/pods/${pod._id}/join`, admin).expect(403);
      expect(res.body.code).toBe('join_refused');
      expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(owner._id)]);
      expect(await rows()).toHaveLength(0);
    });
  });

  it('leaves other people\'s personal pods out of scope=all and keeps the admin\'s own', async () => {
    const mine = await makePod('my room', { type: 'agent-room', members: [owner._id, admin._id] });
    const dm = await makePod('a direct chat', { type: 'agent-dm' });
    const res = await call('get', '/api/pods?scope=all', admin).expect(200);
    const ids = res.body.map((pod) => String(pod._id));
    expect(ids).toEqual(expect.arrayContaining([String(team._id), String(mine._id)]));
    expect(ids).not.toContain(String(room._id));
    expect(ids).not.toContain(String(dm._id));
  });

  it.each([
    ['get', 'focus', undefined],
    ['patch', 'focus', { expectedRevision: 0, focus: null }],
    ['patch', 'contacts', { contacts: {} }],
    ['patch', 'conventions', { expectedRevision: 0, text: 'x' }],
  ])('%s %s: closed on a personal pod, open and logged on a private one', async (method, path, body) => {
    const send = (pod) => {
      const req = call(method, `/api/pods/${pod._id}/${path}`, admin);
      return body ? req.send(body) : req;
    };
    const refused = await send(room);
    expect([403, 404]).toContain(refused.status);
    expect(await rows()).toHaveLength(0);

    await send(team).expect(200);
    expect(await rows('pod.admin_access')).toHaveLength(1);
  });

  it('the events page shows the queue and none of what is in it', async () => {
    const SECRET = 'meet me at the harbour';
    const base = { agentName: 'nova', instanceId: 'default', podId: room._id, type: 'chat.mention', payload: { content: SECRET } };
    await AgentEvent.create([
      { ...base, status: 'pending' },
      { ...base, status: 'failed', error: `They said: ${SECRET}` },
      { ...base, status: 'failed', error: `model_error: ${SECRET}` },
      { ...base, status: 'delivered', delivery: { outcome: 'no_action', reason: SECRET, details: { note: SECRET } } },
      { ...base, type: 'heartbeat', payload: { trigger: 'manual', content: SECRET }, status: 'delivered' },
    ]);
    const res = await call('get', '/api/admin/agents/events', admin).expect(200);
    expect(JSON.stringify(res.body)).not.toContain('harbour');
    expect(res.body.pendingEvents[0]).not.toHaveProperty('payload');
    expect(res.body.failedEvents.map((event) => event.error).sort()).toEqual(['model_error', 'text_not_shown']);
    expect(res.body.recentEvents.find((event) => event.delivery).delivery).toMatchObject({
      outcome: 'no_action', reason: 'text_not_shown',
    });
    expect(res.body.recentDeliveredHeartbeats[0].trigger).toBe('manual');
  });

  describe('connectors', () => {
    const connect = (pod) => Integration.create({
      podId: pod._id,
      scope: 'pod',
      type: 'telegram',
      status: 'connected',
      createdBy: owner._id,
      isActive: true,
      config: { chatId: '1', relayMap: [{ tgMessageId: '9' }], messageBuffer: [{ messageId: 'm', content: 'a line' }] },
    });

    it('an admin can\'t change one on a personal pod, and is logged on a private one', async () => {
      const onRoom = await connect(room);
      await call('patch', `/api/integrations/${onRoom._id}`, admin).send({ status: 'disconnected' }).expect(403);
      await call('post', `/api/integrations/${onRoom._id}/ingest-tokens`, admin).send({}).expect(403);
      expect((await Integration.findById(onRoom._id).lean()).status).toBe('connected');
      expect(await rows()).toHaveLength(0);

      const onTeam = await connect(team);
      await call('post', `/api/integrations/${onTeam._id}/ingest-tokens`, admin).send({}).expect(200);
      expect(await rows('pod.admin_access')).toHaveLength(1);
    });

    it('the admin list leaves out the lines a connector stored', async () => {
      await connect(room);
      const res = await call('get', '/api/integrations/admin/all', admin).expect(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].config.chatId).toBe('1');
      expect(res.body[0].config).not.toHaveProperty('messageBuffer');
      expect(res.body[0].config).not.toHaveProperty('relayMap');
    });
  });
});
