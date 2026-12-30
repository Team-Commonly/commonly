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
const AgentProfile = require('../../models/AgentProfile');
const AuditLog = require('../../models/AuditLog');
const DiscordIntegration = require('../../models/DiscordIntegration');
const Integration = require('../../models/Integration');
const Pod = require('../../models/Pod');
const Summary = require('../../models/Summary');
const { AgentInstallation } = require('../../models/AgentRegistry');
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
    app.use('/api/analytics', require('../../routes/analytics'));
    app.use('/api/discord', require('../../routes/discord'));
    app.use('/api/registry', require('../../routes/registry'));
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

    it('holds a read up by a second at most, the look at the public flag included', async () => {
      const { logAdminPodAccess } = require('../../services/auditService');
      const never = new Promise(() => {});
      const lookup = jest.spyOn(Pod, 'findById').mockReturnValue({ select: () => ({ lean: () => never }) });
      const started = Date.now();
      await logAdminPodAccess(admin._id, { _id: team._id });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(Date.now() - started).toBeLessThan(4000);
    });

    it('never fails the read when a row cannot be written', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const write = jest.spyOn(auditLogRepository, 'recordAudit').mockRejectedValue(new Error('store is down'));
      await call('get', `/api/pods/${team._id}/announcements`, admin).expect(200);
      expect(write).toHaveBeenCalled();
      expect(await rows()).toHaveLength(0);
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

  describe('a list of pods the admin isn\'t in', () => {
    const STATE = {
      focus: { goal: 'reach the harbour' },
      focusRevision: 1,
      conventions: { text: 'speak of the harbour softly' },
      conventionsRevision: 1,
      contacts: { harbourmaster: { agentName: 'nova', instanceId: 'default' } },
    };

    it('scope=all has their names, not their focus, conventions or contacts', async () => {
      const theirs = await makePod('theirs', STATE);
      const mine = await makePod('mine', { ...STATE, members: [owner._id, admin._id] });
      const res = await call('get', '/api/pods?scope=all', admin).expect(200);
      const listed = (pod) => res.body.find((row) => String(row._id) === String(pod._id));
      expect(listed(theirs).name).toBe('theirs');
      expect(JSON.stringify(listed(theirs))).not.toContain('harbour');
      expect(listed(mine).focus.goal).toBe('reach the harbour');
      expect(listed(mine).conventions.text).toContain('harbour');
    });

    it('the child pods of one follow the same line', async () => {
      const theirs = await makePod('theirs', { ...STATE, parentPod: team._id });
      const mine = await makePod('mine', { ...STATE, parentPod: team._id, members: [owner._id, admin._id] });
      const res = await call('get', `/api/pods/${team._id}/children`, admin).expect(200);
      const listed = (pod) => res.body.find((row) => String(row._id) === String(pod._id));
      expect(listed(theirs).name).toBe('theirs');
      expect(JSON.stringify(listed(theirs))).not.toContain('harbour');
      expect(listed(mine).focus.goal).toBe('reach the harbour');
    });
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
      { ...base, status: 'failed', error: `tool_error: ${SECRET}` },
      { ...base, status: 'failed', error: 'Alice: hello' },
      // The shape of a code, and somebody's text all the same.
      { ...base, status: 'failed', error: 'harbour-plan' },
      { ...base, status: 'failed', error: 'harbour.example.com: refused' },
      { ...base, status: 'failed', error: `native runtime failed: llm_error: ${SECRET}` },
      { ...base, status: 'failed', error: 'upstream-refused-429' },
      { ...base, status: 'delivered', delivery: { outcome: 'no_action', reason: SECRET, details: { note: SECRET } } },
      {
        ...base, type: 'heartbeat', payload: { trigger: 'admin-manual', content: SECRET }, status: 'delivered', delivery: { outcome: 'posted', messageId: '4821' },
      },
      {
        ...base, instanceId: 'other', type: 'heartbeat', payload: { trigger: SECRET }, status: 'delivered', delivery: { outcome: 'posted', messageId: SECRET },
      },
      // Not text, and it can't be turned into text either.
      {
        ...base, instanceId: 'odd', type: 'heartbeat', payload: { trigger: { toString: SECRET } }, status: 'delivered',
      },
    ]);
    await AgentInstallation.create({
      agentName: 'nova', instanceId: 'other', podId: room._id, version: '1.0.0', installedBy: owner._id, status: 'active',
    });
    const res = await call('get', '/api/admin/agents/events', admin).expect(200);
    expect(JSON.stringify(res.body)).not.toContain('harbour');
    expect(res.body.pendingEvents[0]).not.toHaveProperty('payload');
    expect(res.body.failedEvents.map((event) => event.error).sort()).toEqual([
      'llm_error', 'text_not_shown', 'text_not_shown', 'text_not_shown', 'text_not_shown', 'tool_error', 'upstream-refused-429',
    ]);
    expect(res.body.recentEvents.find((event) => event.delivery?.outcome === 'no_action').delivery).toMatchObject({
      outcome: 'no_action', reason: 'text_not_shown',
    });
    const beat = (instanceId) => res.body.recentDeliveredHeartbeats.find((event) => event.instanceId === instanceId);
    expect(beat('default')).toMatchObject({ trigger: 'admin-manual', delivery: { messageId: '4821' } });
    expect(beat('other')).toMatchObject({ trigger: 'text_not_shown', delivery: { messageId: null } });
    expect(beat('odd').trigger).toBe('text_not_shown');
    expect(res.body.heartbeatInstallations[0].lastHeartbeatTrigger).toBe('text_not_shown');
  });

  it('changes a pod\'s parent on a private pod only, and logs it', async () => {
    await call('patch', `/api/pods/${room._id}/parent`, admin).send({ parentPod: null }).expect(403);
    expect(await rows()).toHaveLength(0);
    await Pod.updateOne({ _id: team._id }, { $set: { focus: { goal: 'reach the harbour' }, focusRevision: 1 } });
    const res = await call('patch', `/api/pods/${team._id}/parent`, admin).send({ parentPod: null }).expect(200);
    expect(res.body.name).toBe(team.name);
    expect(JSON.stringify(res.body)).not.toContain('harbour');
    expect(await rows('pod.admin_access')).toHaveLength(1);
  });

  it('analytics cover public pods, and one private pod at a time, logged', async () => {
    const open = await makePod('open', { publicRead: true });
    const summary = (pod, word) => Summary.create({
      type: 'chats',
      podId: pod._id,
      // Said twice, as the extractor wants.
      title: word,
      content: word,
      timeRange: { start: new Date(Date.now() - 1000), end: new Date() },
    });
    await Promise.all([summary(room, 'roomword'), summary(team, 'teamword'), summary(open, 'openword')]);

    const all = await call('get', '/api/analytics/keywords', admin).expect(200);
    expect(JSON.stringify(all.body)).toContain('openword');
    expect(JSON.stringify(all.body)).not.toMatch(/roomword|teamword/);
    await call('get', `/api/analytics/keywords?podId=${room._id}`, admin).expect(404);
    expect(await rows()).toHaveLength(0);

    const one = await call('get', `/api/analytics/keywords?podId=${team._id}`, admin).expect(200);
    expect(JSON.stringify(one.body)).toContain('teamword');
    expect(await rows('pod.admin_access')).toHaveLength(1);
  });

  describe('agents, from the admin list', () => {
    const install = (pod, config = {}) => AgentInstallation.create({
      agentName: 'nova',
      instanceId: 'default',
      podId: pod._id,
      installedBy: owner._id,
      version: '1.0.0',
      status: 'active',
      config: { systemPrompt: 'private words', ...config },
    });

    it('lists an agent in a personal pod without the pod\'s name or the agent\'s settings', async () => {
      await install(room);
      const res = await call('get', '/api/registry/admin/installations', admin).expect(200);
      expect(res.body.installations).toHaveLength(1);
      expect(res.body.installations[0].pod.name).toBeNull();
      expect(res.body.installations[0].config).toEqual({});
    });

    it('can remove one anywhere, which is logged', async () => {
      const row = await install(room);
      await call('delete', `/api/registry/admin/installations/${row._id}`, admin).expect(200);
      expect(await rows('pod.admin_removal')).toHaveLength(1);
    });

    it('finds a direct chat by name only when the admin is in it', async () => {
      const mine = await makePod('someone\'s room with me', { type: 'agent-room', members: [owner._id, admin._id] });
      await install(room);
      await install(mine);
      const res = await call('get', '/api/registry/admin/installations?q=someone', admin).expect(200);
      expect(res.body.installations.map((row) => row.pod.name)).toEqual([mine.name]);
    });

    it('doesn\'t wait on a slow read of the pod to clean up', async () => {
      const row = await install(team);
      const real = Pod.findById.bind(Pod);
      const never = new Promise(() => {});
      jest.spyOn(Pod, 'findById').mockImplementation((...args) => {
        const query = real(...args);
        const select = query.select.bind(query);
        // The log's own read, by the fields it asks for.
        query.select = (fields) => (fields === '_id publicRead createdBy members' ? { lean: () => never } : select(fields));
        return query;
      });
      await call('delete', `/api/registry/admin/installations/${row._id}`, admin).expect(200);
      expect((await AgentInstallation.findById(row._id).lean()).status).toBe('uninstalled');
    });

    it('logs a removal whose cleanup then failed', async () => {
      const row = await install(team);
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(AgentProfile, 'deleteOne').mockRejectedValue(new Error('store is down'));
      await call('delete', `/api/registry/admin/installations/${row._id}`, admin).expect(500);
      expect((await AgentInstallation.findById(row._id).lean()).status).toBe('uninstalled');
      expect(await rows('pod.admin_removal')).toHaveLength(1);
    });

    it.each(['runtime-tokens', 'user-token'])('logs a key made through %s for an agent whose person is gone, once it is made', async (route) => {
      const shared = await makePod('shared', { members: [owner._id, admin._id] });
      const row = await install(shared, { runtime: { runtimeType: 'native' } });
      await AgentInstallation.updateOne({ _id: row._id }, { $set: { installedBy: new mongoose.Types.ObjectId() } });
      const make = () => call('post', `/api/registry/pods/${shared._id}/agents/nova/${route}`, admin).send({});
      // It runs on the server, so there is no key to make.
      const refused = await make().expect(409);
      expect(refused.body.code).toBe('in_process_agent_no_token');
      expect(await rows('agent_token.admin_issue')).toHaveLength(0);

      await AgentInstallation.updateOne({ _id: row._id }, { $set: { 'config.runtime.runtimeType': 'webhook' } });
      const made = await make().expect(200);
      expect(made.body.token).toEqual(expect.any(String));
      const logged = await rows('agent_token.admin_issue');
      expect(logged).toHaveLength(1);
      expect(logged[0].target).toBe('nova:default');
    });

    it('logs a key made by setting up an agent whose person is gone, not one for the admin\'s own', async () => {
      const shared = await makePod('shared', { members: [owner._id, admin._id] });
      const setUp = async (instanceId, installedBy) => {
        await AgentInstallation.create({
          agentName: 'claude-code', instanceId, podId: shared._id, version: '1.0.0', installedBy, status: 'active',
          config: { runtime: { runtimeType: 'webhook' } },
        });
        const res = await call('post', `/api/registry/pods/${shared._id}/agents/claude-code/provision`, admin)
          .send({ instanceId }).expect(200);
        expect(res.body.runtimeToken).toMatch(/^cm_agent_/);
      };
      await setUp('mine', admin._id);
      expect(await rows('agent_token.admin_issue')).toHaveLength(0);
      await setUp('theirs', new mongoose.Types.ObjectId());
      expect((await rows('agent_token.admin_issue')).map((row) => row.target)).toEqual(['claude-code:theirs']);
    });

    it('can\'t start one that is only in a personal pod', async () => {
      await install(room);
      await call('post', '/api/registry/admin/agents/nova/trigger-heartbeat', admin).send({}).expect(403);
      expect(await AgentEvent.countDocuments({ type: 'heartbeat' })).toBe(0);
    });
  });

  it('logs an admin who deletes someone else\'s pod', async () => {
    await call('delete', `/api/pods/${team._id}`, admin).expect(200);
    expect(await rows('pod.admin_removal')).toHaveLength(1);
  });

  it('logs no removal when another delete already holds the pod', async () => {
    await Pod.collection.updateOne({ _id: team._id }, { $set: { deletingAt: new Date(), deleteClaimId: 'another' } });
    const res = await call('delete', `/api/pods/${team._id}`, admin).expect(409);
    expect(res.body.code).toBe('pod_being_deleted');
    expect(await rows()).toHaveLength(0);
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

    it('an admin can\'t list or end the keys of one on a personal pod, and is logged on a private one', async () => {
      const onRoom = await connect(room);
      await call('post', `/api/integrations/${onRoom._id}/ingest-tokens`, owner).send({}).expect(200);
      const [key] = (await Integration.findById(onRoom._id).lean()).ingestTokens;
      await call('get', `/api/integrations/${onRoom._id}/ingest-tokens`, admin).expect(403);
      await call('delete', `/api/integrations/${onRoom._id}/ingest-tokens/${key._id}`, admin).expect(403);
      expect((await Integration.findById(onRoom._id).lean()).ingestTokens).toHaveLength(1);
      expect(await rows()).toHaveLength(0);

      const onTeam = await connect(team);
      await call('get', `/api/integrations/${onTeam._id}/ingest-tokens`, admin).expect(200);
      expect(await rows('pod.admin_access')).toHaveLength(1);
    });

    it('the Discord read follows the same rule and never returns the stored lines', async () => {
      const discord = (pod) => Integration.create({
        podId: pod._id,
        scope: 'pod',
        type: 'discord',
        status: 'connected',
        createdBy: owner._id,
        isActive: true,
        config: { serverId: '1'.repeat(18), channelId: '2'.repeat(18), messageBuffer: [{ messageId: 'm', content: 'a line' }] },
      });
      await discord(room);
      await discord(team);
      await call('get', `/api/discord/binding/${room._id}`, admin).expect(403);
      expect(await rows()).toHaveLength(0);
      const res = await call('get', `/api/discord/binding/${team._id}`, admin).expect(200);
      expect(JSON.stringify(res.body)).not.toContain('a line');
      expect(await rows('pod.admin_access')).toHaveLength(1);
    });

    it('no response has the messages a Discord channel\'s record holds', async () => {
      const row = await Integration.create({
        podId: team._id, scope: 'pod', type: 'discord', status: 'connected', createdBy: owner._id, isActive: true,
        config: { serverId: '1'.repeat(18), channelId: '2'.repeat(18) },
      });
      await DiscordIntegration.create({
        integrationId: row._id,
        serverId: '1'.repeat(18),
        serverName: 'a server',
        channelId: '2'.repeat(18),
        channelName: 'general',
        webhookId: '3',
        messageHistory: [{ messageId: 'm', content: 'a line', author: 'someone', timestamp: new Date() }],
      });
      const member = await makeUser('member');
      await Pod.updateOne({ _id: team._id }, { $addToSet: { members: member._id } });
      const reads = [
        [`/api/discord/binding/${team._id}`, admin],
        [`/api/integrations/${team._id}`, admin],
        [`/api/integrations/${team._id}`, member],
        ['/api/integrations/admin/all', admin],
      ];
      for (const [path, user] of reads) {
        // eslint-disable-next-line no-await-in-loop
        const res = await call('get', path, user).expect(200);
        // The record is there, so its absence isn't why the line is.
        expect(JSON.stringify(res.body)).toContain('a server');
        expect(JSON.stringify(res.body)).not.toContain('a line');
      }
      const stored = await DiscordIntegration.findOne({ integrationId: row._id });
      expect(stored.recentMessages).toHaveLength(1);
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
