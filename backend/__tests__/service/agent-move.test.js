/**
 * F782: an owner moves an agent to another seat, one of their computers or a
 * new one. The old seat is retired before the new one can claim anything: every
 * runtime key is revoked first (and answers `agent_moved` after), what the old
 * seat held goes back to pending at once, and the new seat comes up under the
 * same User row, so its memory and pods are the ones it had.
 */
// Connect codes are a Postgres table (ADR-034 D4), built from the shipped
// migration on pg-mem; everything else is real Mongo.
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const { pool } = require('../../config/db-pg');
const { setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken } = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Machine = require('../../models/Machine');
const AgentCredential = require('../../models/AgentCredential');
const AgentEvent = require('../../models/AgentEvent');
const AgentMemory = require('../../models/AgentMemory');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { redeemConnectCode } = require('../../services/agentConnectCodeService');
const { issueRuntimeTokenForAgent } = require('../../routes/registry/tokens');
const systemLines = require('../../services/systemActionLineService');
const agentMoveService = require('../../services/agentMoveService');
const tokensModule = require('../../routes/registry/tokens');
const eventServiceModule = require('../../services/agentEventService');
const AgentEventService = eventServiceModule.default || eventServiceModule;
const agentWebSocketService = require('../../services/agentWebSocketService');

const app = express();
app.use(express.json());
app.use('/api/agent-binding', require('../../routes/agentBinding'));
app.use('/api/registry', require('../../routes/registry/agent-tokens'));
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
const agentRuntimeAuth = require('../../middleware/agentRuntimeAuth').default;

const NAME = 'mover';

// One runtime call through the real middleware: the status, the body, and
// which bot User the key authenticated as.
const agentCall = async (token, { method = 'GET', path = '/api/agents/runtime/events' } = {}) => {
  const req = {
    method,
    path,
    originalUrl: path,
    baseUrl: '/api/agents/runtime',
    headers: {},
    header: (name) => (name === 'Authorization' ? `Bearer ${token}` : undefined),
  };
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  let nexted = false;
  await agentRuntimeAuth(req, res, () => { nexted = true; });
  return { status: nexted ? 204 : res.statusCode, body: res.body, agentUser: req.agentUser };
};

// The agent's inbox poll, through the real route (auth, then the claim).
const inbox = (token) => request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${token}`);

let seq = 0;
const person = async () => {
  seq += 1;
  return User.create({
    username: `move-owner-${seq}`, email: `move-owner-${seq}@example.test`, password: 'Password123!', verified: true,
  });
};

const computer = async (owner, machineId) => {
  await Machine.create({ ownerUserId: owner._id, machineId, name: `Computer ${machineId}`, registeredByDeviceTokenHash: null });
  const daemonToken = `cm_daemon_${machineId.replace(/[^a-z0-9]/gi, '').padEnd(32, 'x')}`;
  const daemon = await AgentCredential.create({
    tokenHash: hash(daemonToken), kind: 'daemon', ownerUserId: owner._id, machineId, scopes: ['agents:adopt'],
  });
  return { machineId, daemonToken, daemon };
};

const daemonPost = (machine, path, body) => request(app)
  .post(`/api/agent-binding${path}`)
  .set('Authorization', `Bearer ${machine.daemonToken}`)
  .send({ agentName: NAME, instanceId: 'default', ...body });

const ownerPost = (actor, body) => request(app)
  .post('/api/agent-binding/move-agent')
  .set('Authorization', `Bearer ${generateTestToken(String(actor._id))}`)
  .send({ agentName: NAME, instanceId: 'default', ...body });

// An agent bound to `from`, installed by `owner` in `pods`, with a key its
// daemon minted (a ledger row whose parent is that daemon's key).
const boundAgent = async (owner, from, pods) => {
  const bot = await User.create({
    username: NAME, email: `${NAME}@agents.commonly.local`, password: 'Password123!', isBot: true,
    botMetadata: { agentName: NAME, instanceId: 'default', displayName: 'Mover', ownerUserId: String(owner._id), machineId: from.machineId },
  });
  for (const pod of pods) {
    // eslint-disable-next-line no-await-in-loop
    await Pod.updateOne({ _id: pod._id }, { $addToSet: { members: bot._id } });
    // eslint-disable-next-line no-await-in-loop
    await AgentInstallation.create({
      agentName: NAME, instanceId: 'default', podId: pod._id, version: '1.0.0', installedBy: owner._id,
      config: { runtime: { runtimeType: 'wrapper' } },
    });
  }
  const token = `cm_agent_${'o'.repeat(40)}`;
  bot.agentRuntimeTokens.push({ tokenHash: hash(token), label: 'seat', createdAt: new Date() });
  await bot.save();
  await AgentCredential.create({
    tokenHash: hash(token), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id,
    machineId: from.machineId, parentId: from.daemon._id,
  });
  return { bot, token };
};

const pod = (owner, name) => Pod.create({ name, type: 'chat', createdBy: owner._id, members: [owner._id] });

// The fixtures below sit at, one short of, and two short of the requeue cap,
// so the cap is pinned here rather than read from the developer's env.
const requeueCapBefore = process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS;
beforeAll(async () => {
  process.env.JWT_SECRET = 'agent-move-test-secret';
  process.env.BYO_CONNECT_CODE = '1';
  process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS = '3';
  await setupMongoDb();
  await pool.query(fs.readFileSync(path.join(__dirname, '../../config/migrations/0015_agent_connect_codes.sql'), 'utf8'));
});
let lines;
beforeEach(() => {
  lines = jest.spyOn(systemLines, 'emitMovedLine').mockResolvedValue(undefined);
  // The inbox route fires a typing signal per handed-out event without
  // awaiting it, and the signal looks up or creates the agent's user. One
  // that outlives its test recreates `mover` after the cleanup, and the next
  // test's agent can't be created. Nothing here reads the signal.
  jest.spyOn(eventServiceModule, 'signalAgentTyping').mockResolvedValue(undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  process.env.BYO_CONNECT_CODE = '1';
  await pool.query('DELETE FROM agent_connect_codes');
  await clearMongoDb();
});
afterAll(async () => {
  if (requeueCapBefore === undefined) delete process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS;
  else process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS = requeueCapBefore;
  await closeMongoDb();
});

describe('moving an agent to another seat (F782)', () => {
  it('to another computer: the old key is refused as moved, and the new computer adopts and mints without a rotate', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const b = await computer(owner, 'machine-b');
    const room = await pod(owner, 'Move pod');
    const { bot, token } = await boundAgent(owner, a, [room]);
    expect((await agentCall(token)).status).toBe(204);

    const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ moved: true, to: 'machine', machineId: 'machine-b' }));

    const old = await agentCall(token);
    expect(old.status).toBe(401);
    expect(old.body).toEqual(expect.objectContaining({ code: 'agent_moved' }));
    // The old computer can no longer mint for it.
    expect((await daemonPost(a, '/runtime-token', { rotate: true })).status).toBe(409);

    expect((await daemonPost(b, '/adopt')).body).toEqual(expect.objectContaining({ adopted: true }));
    const minted = await daemonPost(b, '/runtime-token');
    expect(minted.status).toBe(201);
    expect(minted.body.rotated).toBe(false);
    const fresh = await agentCall(minted.body.token);
    expect(fresh.status).toBe(204);
    // The same User row: its memory, pods and history are the ones it had.
    expect(String(fresh.agentUser._id)).toBe(String(bot._id));
    expect((await Pod.findById(room._id).lean()).members.map(String)).toContain(String(bot._id));
  });

  it('a post with the old key after the move is refused', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    await computer(owner, 'machine-b');
    const room = await pod(owner, 'Post pod');
    const { token } = await boundAgent(owner, a, [room]);
    await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

    const post = await agentCall(token, { method: 'POST', path: `/api/agents/runtime/pods/${room._id}/messages` });
    expect(post.status).toBe(401);
    expect(post.body.code).toBe('agent_moved');
  });

  it('a legacy key with no ledger row is refused as moved too', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    await computer(owner, 'machine-b');
    const room = await pod(owner, 'Legacy pod');
    const { bot } = await boundAgent(owner, a, [room]);
    const legacy = `cm_agent_${'l'.repeat(40)}`;
    await User.updateOne({ _id: bot._id }, { $push: { agentRuntimeTokens: { tokenHash: hash(legacy), label: 'old', createdAt: new Date() } } });
    expect((await agentCall(legacy)).status).toBe(204);

    await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

    const refused = await agentCall(legacy);
    expect(refused.status).toBe(401);
    expect(refused.body.code).toBe('agent_moved');
  });

  it('to a new computer: the answer carries a connect code for a fresh key, and the binding is cleared', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'New computer pod');
    const { bot, token } = await boundAgent(owner, a, [room]);

    const res = await ownerPost(owner, { to: 'new' });
    expect(res.status).toBe(200);
    expect(res.body.connectCode).toMatch(/^cmc_[A-Za-z0-9_-]{22}$/);
    expect(new Date(res.body.connectCodeExpiresAt).getTime()).toBeGreaterThan(Date.now());

    expect((await agentCall(token)).body.code).toBe('agent_moved');
    const redeemed = await redeemConnectCode(res.body.connectCode);
    expect(redeemed.outcome).toBe('redeemed');
    const fresh = await agentCall(redeemed.token);
    expect(fresh.status).toBe(204);
    expect(String(fresh.agentUser._id)).toBe(String(bot._id));
    const after = await User.findById(bot._id).lean();
    expect(after.botMetadata.machineId).toBeNull();
    expect(after.botMetadata.requestedMachineId).toBeNull();
  });

  it('to a new computer where codes aren\'t issued: the fresh key itself comes back, and works', async () => {
    process.env.BYO_CONNECT_CODE = '0';
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Key lines pod');
    const { bot, token } = await boundAgent(owner, a, [room]);

    const res = await ownerPost(owner, { to: 'new' });

    expect(res.status).toBe(200);
    expect(res.body.connectCode).toBeUndefined();
    expect(res.body.token).toMatch(/^cm_agent_/);
    expect((await agentCall(token)).body.code).toBe('agent_moved');
    const fresh = await agentCall(res.body.token);
    expect(fresh.status).toBe(204);
    expect(String(fresh.agentUser._id)).toBe(String(bot._id));
  });

  it('the old key\'s refusal tells the person why, in words, not only the code', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Words pod');
    const { token } = await boundAgent(owner, a, [room]);
    await ownerPost(owner, { to: 'new' }).expect(200);

    const refused = await agentCall(token);
    expect(refused.body).toEqual({ message: 'Agent moved', code: 'agent_moved', error: expect.stringMatching(/moved to another computer/) });
  });

  it('hands what the old seat held back to pending at once, and only this agent\'s', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    await computer(owner, 'machine-b');
    const room = await pod(owner, 'Held pod');
    await boundAgent(owner, a, [room]);
    const held = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), deliveryNonce: 'old-seat-nonce', attempts: 1, payload: {},
      // Handed back once before and claimed again: the move stamps it afresh
      // as a hand-back, so the notice pass reads it whatever the new seat's
      // listen history (the old key's went with it).
      releasedAt: new Date(Date.now() - 60_000),
    });
    const inProcess = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), deliveryNonce: 'in-process', attempts: 1, inProcessQueued: true, payload: {},
    });
    const atCap = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), deliveryNonce: 'spent', attempts: 3, payload: {},
    });
    const someoneElse = await AgentEvent.create({
      agentName: 'other-agent', instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
      deliveredAt: new Date(), deliveryNonce: 'theirs', attempts: 1, payload: {},
    });

    await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

    const back = await AgentEvent.findById(held._id).lean();
    // Claimed once, it keeps that one attempt: a row never claimed is left to
    // the mention-time notices, so the person is still told if no seat claims
    // it again.
    expect(back).toEqual(expect.objectContaining({ status: 'pending', deliveryNonce: null, deliveredAt: null, attempts: 1 }));
    expect(back.releasedAt).toBeInstanceOf(Date);
    expect(back.releasedAt.getTime()).toBeGreaterThan(Date.now() - 30_000);
    expect((await AgentEvent.findById(inProcess._id).lean()).status).toBe('delivered');
    // At the requeue cap it stays for the sweep to retire, as the requeue leaves it.
    expect((await AgentEvent.findById(atCap._id).lean()).status).toBe('delivered');
    expect((await AgentEvent.findById(someoneElse._id).lean()).deliveryNonce).toBe('theirs');
  });

  // Through the real inbox route, GET /events: what the old seat held goes
  // back, a wake queued after the move waits, and the new seat's poll gets both.
  it('a wake the old seat held, and one queued after the move, go to the new seat\'s inbox, never the old key\'s', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Wake pod');
    const { token } = await boundAgent(owner, a, [room]);
    const held = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'pending', payload: {},
    });
    const claimed = await inbox(token).expect(200);
    expect(claimed.body.events.map((e) => String(e._id))).toEqual([String(held._id)]);
    expect((await AgentEvent.findById(held._id).lean()).status).toBe('delivered');

    const res = await ownerPost(owner, { to: 'new' }).expect(200);
    const wake = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'pending', payload: {},
    });

    const old = await inbox(token);
    expect(old.status).toBe(401);
    expect(old.body.code).toBe('agent_moved');
    expect((await AgentEvent.findById(held._id).lean()).status).toBe('pending');
    expect((await AgentEvent.findById(wake._id).lean()).status).toBe('pending');

    const { token: fresh } = await redeemConnectCode(res.body.connectCode);
    const polled = await inbox(fresh).expect(200);
    expect(polled.body.events.map((e) => String(e._id)).sort())
      .toEqual([String(held._id), String(wake._id)].sort());
    expect((await AgentEvent.findById(held._id).lean()).status).toBe('delivered');
    expect((await AgentEvent.findById(wake._id).lean()).status).toBe('delivered');
  });

  it('clears the agent\'s user token and closes its agent sockets too', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    await computer(owner, 'machine-b');
    const room = await pod(owner, 'Sockets pod');
    const { bot } = await boundAgent(owner, a, [room]);
    await User.updateOne({ _id: bot._id }, { $set: { apiTokenHash: hash('cm_user_token_of_the_agent'), apiTokenLast4: 'gent' } });
    const closed = jest.spyOn(agentWebSocketService, 'disconnectIdentity').mockImplementation(() => {});
    expect((await ownerPost(owner, { to: 'machine', machineId: 'machine-b' })).status).toBe(200);
    const after = await User.findById(bot._id).select('+apiTokenHash').lean();
    expect(after.apiTokenHash).toBeUndefined();
    expect(closed).toHaveBeenCalledWith(NAME, 'default');
  });

  it('keeps the agent\'s memory where it was', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Memory pod');
    await boundAgent(owner, a, [room]);
    const memory = await AgentMemory.create({ agentName: NAME, instanceId: 'default', content: 'Launch on the 14th.' });

    await ownerPost(owner, { to: 'new' }).expect(200);

    const after = await AgentMemory.find({ agentName: NAME, instanceId: 'default' }).lean();
    expect(after).toHaveLength(1);
    expect(String(after[0]._id)).toBe(String(memory._id));
    expect(after[0].content).toBe('Launch on the 14th.');
  });

  it('posts one line in each pod the agent is in, and none where it was removed', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const one = await pod(owner, 'One');
    const two = await pod(owner, 'Two');
    const gone = await pod(owner, 'Gone');
    const { bot } = await boundAgent(owner, a, [one, two, gone]);
    await AgentInstallation.updateOne({ agentName: NAME, podId: gone._id }, { $set: { status: 'uninstalled' } });

    await ownerPost(owner, { to: 'new' }).expect(200);

    const podIds = lines.mock.calls.map(([line]) => String(line.podId)).sort();
    expect(podIds).toEqual([String(one._id), String(two._id)].sort());
    expect(lines.mock.calls[0][0]).toEqual(expect.objectContaining({
      actorUserId: String(bot._id), actorIsBot: true, agentLabel: 'Mover', agentKey: `${NAME}:default`,
    }));
  });

  it('tells a pod whose install row predates stored instance ids, as revocation counts it', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const one = await pod(owner, 'Current row pod');
    const old = await pod(owner, 'Old row pod');
    await boundAgent(owner, a, [one]);
    await AgentInstallation.collection.insertOne({
      agentName: NAME, instanceId: null, podId: old._id, version: '1.0.0', installedBy: owner._id,
      status: 'active', config: { runtime: { runtimeType: 'wrapper' } },
    });

    const res = await ownerPost(owner, { to: 'new' });

    expect(res.status).toBe(200);
    const podIds = lines.mock.calls.map(([line]) => String(line.podId)).sort();
    expect(podIds).toEqual([String(one._id), String(old._id)].sort());
    expect(res.body.podsTold).toBe(2);
  });

  it('a failed lookup of the pods to tell doesn\'t turn a finished move into an error', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Lookup fails pod');
    const { token } = await boundAgent(owner, a, [room]);
    const realFind = AgentInstallation.find.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'find').mockImplementation((filter, ...rest) => {
      const query = realFind(filter, ...rest);
      // Only the pod lookup reads active rows for their podId alone.
      if (filter?.status !== 'active') return query;
      const realSelect = query.select.bind(query);
      query.select = (fields, ...more) => {
        if (fields !== 'podId') return realSelect(fields, ...more);
        return { lean: () => Promise.reject(new Error('mongo blip')) };
      };
      return query;
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await ownerPost(owner, { to: 'new' });

    expect(res.status).toBe(200);
    expect(res.body.token || res.body.connectCode).toBeTruthy();
    expect(res.body.podsTold).toBe(0);
    expect(warn.mock.calls.some(([text]) => String(text).includes('[agent-move]'))).toBe(true);
    expect((await agentCall(token)).body.code).toBe('agent_moved');
  });

  it('a line that fails to post doesn\'t undo the move', async () => {
    const owner = await person();
    const a = await computer(owner, 'machine-a');
    const room = await pod(owner, 'Line fails pod');
    const { token } = await boundAgent(owner, a, [room]);
    lines.mockRejectedValue(new Error('no postgres'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await ownerPost(owner, { to: 'new' });

    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalled();
    expect((await agentCall(token)).body.code).toBe('agent_moved');
  });

  describe('what it refuses, changing nothing', () => {
    const unchanged = async (bot, token, machineId) => {
      expect((await agentCall(token)).status).toBe(204);
      expect((await User.findById(bot._id).lean()).botMetadata.machineId).toBe(machineId);
      expect(lines).not.toHaveBeenCalled();
    };

    it('the computer the agent already runs on', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Same pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-a' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('same_target');
      await unchanged(bot, token, 'machine-a');
    });

    it('someone who doesn\'t own the agent', async () => {
      const owner = await person();
      const stranger = await person();
      const a = await computer(owner, 'machine-a');
      await computer(stranger, 'machine-s');
      const room = await pod(owner, 'Stranger pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const res = await ownerPost(stranger, { to: 'machine', machineId: 'machine-s' });
      expect(res.status).toBe(403);
      await unchanged(bot, token, 'machine-a');
    });

    it('another person\'s computer', async () => {
      const owner = await person();
      const stranger = await person();
      const a = await computer(owner, 'machine-a');
      await computer(stranger, 'machine-s');
      const room = await pod(owner, 'Their computer pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-s' });
      expect(res.status).toBe(404);
      await unchanged(bot, token, 'machine-a');
    });

    it('a computer whose key was revoked', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const b = await computer(owner, 'machine-b');
      await AgentCredential.updateOne({ _id: b.daemon._id }, { $set: { status: 'revoked' } });
      const room = await pod(owner, 'Revoked computer pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_revoked');
      await unchanged(bot, token, 'machine-a');
    });

    it('a computer whose key ran out, as the failover move judges it', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const b = await computer(owner, 'machine-b');
      await AgentCredential.updateOne({ _id: b.daemon._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const room = await pod(owner, 'Expired computer pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('target_revoked');
      await unchanged(bot, token, 'machine-a');
    });

    it('the computer the agent is already on its way to', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Requested pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.requestedMachineId': 'machine-b' } });
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('same_target');
      await unchanged(bot, token, 'machine-a');
    });

    it('an agent Commonly runs', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Hosted pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentInstallation.updateOne({ agentName: NAME, podId: room._id }, { $set: { 'config.runtime.runtimeType': 'native' } });
      const res = await ownerPost(owner, { to: 'new' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('in_process_agent_no_token');
      expect((await User.findById(bot._id).lean()).botMetadata.machineId).toBe('machine-a');
      expect(lines).not.toHaveBeenCalled();
      expect((await AgentCredential.findOne({ tokenHash: hash(token) }).lean()).status).toBe('active');
    });

    // A hosted install on the older engine (the Durable Object) isn't
    // in-process, but no computer's work list carries it either, so a move
    // would revoke the worker's key and leave nothing to run it.
    it('an agent Commonly hosts on its older engine', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Durable pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentInstallation.updateOne({ agentName: NAME, podId: room._id }, { $set: { 'config.runtime.runtimeType': 'hosted' } });
      for (const body of [{ to: 'new' }, { to: 'machine', machineId: 'machine-b' }]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await ownerPost(owner, body);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('in_process_agent_no_token');
      }
      await unchanged(bot, token, 'machine-a');
      expect((await User.findById(bot._id).select('+agentMove').lean()).agentMove || null).toBeNull();
    });

    it('a move that read the agent before another move came and went', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Raced pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      // An earlier move, long done. Then another move claims, runs and ends
      // between this move's read and its claim: the hold is gone again, but
      // the seq moved on, so this claim loses.
      await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 2, until: null } } });
      const realFindOne = User.findOne.bind(User);
      let raced = false;
      jest.spyOn(User, 'findOne').mockImplementation((...args) => {
        const query = realFindOne(...args);
        if (raced || args[0]?.['botMetadata.agentName'] !== NAME) return query;
        raced = true;
        return {
          select: (...fields) => query.select(...fields).then(async (doc) => {
            await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 3, until: null } } });
            return doc;
          }),
        };
      });
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('move_in_progress');
      await unchanged(bot, token, 'machine-a');
    });

    it('a second move while one is under way', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Busy pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 4, until: new Date(Date.now() + 30_000) } } });
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('move_in_progress');
      await unchanged(bot, token, 'machine-a');
    });
  });

  describe('while a move runs, nothing else gets the agent a seat', () => {
    const moving = async (bot, ms = 30_000) => User.updateOne(
      { _id: bot._id },
      { $set: { agentMove: { seq: 2, until: new Date(Date.now() + ms) }, 'botMetadata.machineId': null } },
    );

    it('a computer can\'t adopt it until the move is done', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const b = await computer(owner, 'machine-b');
      const room = await pod(owner, 'Adopt pod');
      const { bot } = await boundAgent(owner, a, [room]);
      await moving(bot);
      expect((await daemonPost(b, '/adopt')).status).toBe(409);
      await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': null } });
      expect((await daemonPost(b, '/adopt')).body).toEqual(expect.objectContaining({ adopted: true }));
    });

    it('no key is minted for it, and one minted as a move started is taken back', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Mint pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });

      await moving(bot);
      const rowsBefore = await AgentCredential.countDocuments({ agentUserId: bot._id });
      await expect(issueRuntimeTokenForAgent(await User.findById(bot._id), 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'agent_moving', status: 409 });
      // Refused before any key exists: not minted and taken back, never written.
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id })).toBe(rowsBefore);

      // A mint that read the agent before a move claimed it: the move starts
      // while the key is being saved, so the key is taken back.
      await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 2, until: null } } });
      const agentUser = await User.findById(bot._id);
      const realSave = agentUser.save.bind(agentUser);
      agentUser.save = async (...args) => {
        await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 3, until: new Date(Date.now() + 30_000) } } });
        return realSave(...args);
      };
      await expect(issueRuntimeTokenForAgent(agentUser, 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'agent_moving' });
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
    });

    // The move fence is crossed after the key is stored, and the first try at
    // ending that key throws. The caller still hears the move (409), not the
    // revoke's error, and the second try ends the key.
    it('a mint that crossed a move keeps its agent_moving answer when the first revoke throws', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Fence revoke blip pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });
      const agentUser = await User.findById(bot._id);
      const realSave = agentUser.save.bind(agentUser);
      agentUser.save = async (...args) => {
        await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 3, until: new Date(Date.now() + 30_000) } } });
        return realSave(...args);
      };
      const realUpdateMany = User.updateMany.bind(User);
      let pulls = 0;
      jest.spyOn(User, 'updateMany').mockImplementation((...args) => {
        if (args[1]?.$pull?.agentRuntimeTokens) {
          pulls += 1;
          if (pulls === 1) return Promise.reject(new Error('pull blip'));
        }
        return realUpdateMany(...args);
      });

      await expect(issueRuntimeTokenForAgent(agentUser, 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'agent_moving', status: 409 });

      expect(pulls).toBe(2);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
    });

    // Both tries fail: the failure is logged, and the answer is still the move.
    it('a mint that crossed a move answers agent_moving even when both revokes throw', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Fence revoke down pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });
      const agentUser = await User.findById(bot._id);
      const realSave = agentUser.save.bind(agentUser);
      agentUser.save = async (...args) => {
        await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 3, until: new Date(Date.now() + 30_000) } } });
        return realSave(...args);
      };
      const realUpdateMany = User.updateMany.bind(User);
      jest.spyOn(User, 'updateMany').mockImplementation((...args) => (args[1]?.$pull?.agentRuntimeTokens
        ? Promise.reject(new Error('pull down')) : realUpdateMany(...args)));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(issueRuntimeTokenForAgent(agentUser, 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'agent_moving', status: 409 });

      expect(warn).toHaveBeenCalledWith('Ending an unreturned runtime key failed:', 'pull down');
    });

    it('a mint whose second look for a move fails takes its stored key back, as a failed owner check does', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Fence read fails pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });
      const realFindById = User.findById.bind(User);
      let moveReads = 0;
      jest.spyOn(User, 'findById').mockImplementation((...args) => {
        const query = realFindById(...args);
        const realSelect = query.select.bind(query);
        query.select = (fields, ...more) => {
          if (fields !== '+agentMove') return realSelect(fields, ...more);
          moveReads += 1;
          // The read after the key is stored.
          if (moveReads === 2) return { lean: () => Promise.reject(new Error('mongo blip')) };
          return realSelect(fields, ...more);
        };
        return query;
      });

      await expect(issueRuntimeTokenForAgent(await realFindById(bot._id), 'seat', null, { ownerUserId: owner._id }))
        .rejects.toThrow('mongo blip');

      expect(moveReads).toBe(2);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
    });

    it('the page\'s own key request during a move is told the agent is moving, not a server error', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Page mint pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [] } });
      await moving(bot);
      const before = await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' });

      const res = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_moving');
      expect(res.body.token).toBeUndefined();
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(before);
    });

    // The key there is the one the move is about to end: the page isn't told
    // to use it.
    it('the page\'s key request during a move is told the agent is moving even while the old key still stands', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Page existing pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await moving(bot);
      const ledgerBefore = await AgentCredential.findOne({ tokenHash: hash(token) }).lean();

      const res = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_moving');
      expect(res.body.existing).toBeUndefined();
      expect(await AgentCredential.findOne({ tokenHash: hash(token) }).lean()).toEqual(ledgerBefore);
    });

    // A key request that loaded the agent (and its key) just before a move
    // ran to the end: the move's hold is over by the time it looks, and the
    // key it loaded is gone. It is told to try again, not to reuse that key;
    // with no move holding the agent now, as `token_changed`.
    it('a key request that loaded the agent before a move ended its key is told to try again, not to reuse it', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Stale load pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const loaded = await User.findById(bot._id);
      expect(loaded.agentRuntimeTokens).toHaveLength(1);

      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

      await expect(issueRuntimeTokenForAgent(loaded, 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'token_changed', status: 409 });
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
    });

    it('a key request whose loaded key is still stored keeps the existing answer', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Live load pod');
      const { bot } = await boundAgent(owner, a, [room]);

      const answer = await issueRuntimeTokenForAgent(await User.findById(bot._id), 'seat', null, { ownerUserId: owner._id });

      expect(answer).toEqual(expect.objectContaining({ existing: true }));
      expect(answer.token).toBeUndefined();
    });

    it('an old computer\'s mint that checked its binding before a move landed gets no key, and the moved key stays live', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Race pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const realClaim = agentMoveService.claimSeatHold;
      let moveAnswer;
      jest.spyOn(agentMoveService, 'claimSeatHold').mockImplementationOnce(async (...args) => {
        // The whole move lands after the mint's binding check, before its hold.
        moveAnswer = await ownerPost(owner, { to: 'new' });
        return realClaim(...args);
      });
      const mint = await daemonPost(a, '/runtime-token', { rotate: true });
      expect(moveAnswer.status).toBe(200);
      expect(mint.status).toBe(409);
      expect(mint.body.code).toBe('agent_moving');
      expect(mint.body.token).toBeUndefined();
      // Nothing revoked the moved key, and the old computer holds nothing live.
      expect((await agentCall(moveAnswer.body.token)).status).toBe(204);
      expect((await agentCall(token)).body).toEqual(expect.objectContaining({ code: 'agent_moved' }));
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(1);
    });

    it('a move asked for while a computer mints its key waits its turn, and changes nothing', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Mint first pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realIssue = tokensModule.issueRuntimeTokenForAgent;
      let moveAnswer;
      jest.spyOn(tokensModule, 'issueRuntimeTokenForAgent').mockImplementationOnce(async (...args) => {
        moveAnswer = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
        return realIssue(...args);
      });
      const mint = await daemonPost(a, '/runtime-token', { rotate: true });
      expect(moveAnswer.status).toBe(409);
      expect(moveAnswer.body.code).toBe('move_in_progress');
      expect(mint.status).toBe(201);
      expect((await agentCall(mint.body.token)).status).toBe(204);
      const after = await User.findById(bot._id).select('+agentMove').lean();
      expect(after.botMetadata.machineId).toBe('machine-a');
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      // The mint's hold ended with it, so the owner can move it now.
      expect(after.agentMove.until).toBeNull();
      expect((await ownerPost(owner, { to: 'machine', machineId: 'machine-b' })).status).toBe(200);
    });

    it('a move that fails part-way ends its hold, so it can run again at once', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Retry pod');
      const { bot } = await boundAgent(owner, a, [room]);
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockRejectedValueOnce(new Error('queue down'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      expect((await ownerPost(owner, { to: 'machine', machineId: 'machine-b' })).status).toBe(500);
      expect((await User.findById(bot._id).select('+agentMove').lean()).agentMove.until).toBeNull();
      const again = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(again.status).toBe(200);
      expect(again.body.machineId).toBe('machine-b');
    });

    it('a move whose hold another move took over says so, and leaves that hold alone', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Taken over pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const theirs = new Date(Date.now() + 30_000);
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async () => {
        await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 99, until: theirs } } });
        return 0;
      });
      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('move_in_progress');
      const after = await User.findById(bot._id).select('+agentMove').lean();
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      expect(after.agentMove.seq).toBe(99);
      expect(new Date(after.agentMove.until).getTime()).toBe(theirs.getTime());
      expect(lines).not.toHaveBeenCalled();
    });

    it('a move that stalls past its hold, while another move runs to the end, mints nothing when it wakes', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Stalled pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      let second;
      let stalled = false;
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementation(async (...args) => {
        const released = await realRelease(...args);
        if (!stalled) {
          stalled = true;
          // The first move stalls here past its minute: its hold lapses, and a
          // second move to another computer claims, runs and ends meanwhile.
          await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
          second = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
        }
        return released;
      });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('move_in_progress');
      expect(first.body.token).toBeUndefined();
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).botMetadata.requestedMachineId).toBe('machine-b');
    });

    it('a stalled move that wakes to find the next move\'s new-computer key says it lost the move, and leaves that key live', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Stalled new pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      let second;
      let stalled = false;
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementation(async (...args) => {
        const released = await realRelease(...args);
        if (!stalled) {
          stalled = true;
          await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
          second = await ownerPost(owner, { to: 'new' });
        }
        return released;
      });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('move_in_progress');
      expect((await agentCall(second.body.token)).status).toBe(204);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(1);
    });

    // The stall lands after the unbind and before the revoke: the next move's
    // new-computer key must not be among the keys the stalled move revokes.
    it('a move that stalls before its revoke ends no key the next move made', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Stalled revoke pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const realUpdateOne = User.updateOne.bind(User);
      let second;
      let stalled = false;
      jest.spyOn(User, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
        const written = await realUpdateOne(filter, update, ...rest);
        const unbinds = update?.$set && 'botMetadata.machineId' in update.$set && filter?.['agentMove.seq'] != null;
        if (unbinds && !stalled) {
          stalled = true;
          await realUpdateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
          second = await ownerPost(owner, { to: 'new' });
        }
        return written;
      });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('move_in_progress');
      expect((await agentCall(second.body.token)).status).toBe(204);
      expect((await agentCall(token)).body.code).toBe('agent_moved');
    });

    it('a move ends a legacy key stored under the agent\'s older name too', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Alias pod');
      const aliasRoom = await pod(owner, 'Alias row pod');
      // commonly-summarizer is the older name of commonly-bot: one identity.
      await User.create({
        username: 'commonly-bot', email: 'commonly-bot@agents.commonly.local', password: 'Password123!', isBot: true,
        botMetadata: { agentName: 'commonly-bot', instanceId: 'default', displayName: 'Commonly Bot', machineId: a.machineId },
      });
      await AgentInstallation.create({
        agentName: 'commonly-bot', instanceId: 'default', podId: room._id, version: '1.0.0', installedBy: owner._id,
        config: { runtime: { runtimeType: 'wrapper' } },
      });
      const legacy = `cm_agent_${'s'.repeat(40)}`;
      await AgentInstallation.create({
        agentName: 'commonly-summarizer', instanceId: 'default', podId: aliasRoom._id, version: '1.0.0', installedBy: owner._id,
        config: { runtime: { runtimeType: 'wrapper' } },
        runtimeTokens: [{ tokenHash: hash(legacy), label: 'old', createdAt: new Date() }],
      });
      expect(await AgentCredential.countDocuments({ tokenHash: hash(legacy) })).toBe(0);
      expect((await agentCall(legacy)).status).toBe(204);

      const res = await request(app)
        .post('/api/agent-binding/move-agent')
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ agentName: 'commonly-bot', instanceId: 'default', to: 'machine', machineId: 'machine-b' });

      expect(res.status).toBe(200);
      const refused = await agentCall(legacy);
      expect(refused.status).toBe(401);
      expect(refused.body.code).toBe('agent_moved');
      const aliasRow = await AgentInstallation.findOne({ agentName: 'commonly-summarizer' }).lean();
      expect(aliasRow.runtimeTokens).toHaveLength(0);
    });

    it('a move that ran out of time no longer holds the agent', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const b = await computer(owner, 'machine-b');
      const room = await pod(owner, 'Expired pod');
      const { bot } = await boundAgent(owner, a, [room]);
      await moving(bot, -1000);
      expect((await daemonPost(b, '/adopt')).body).toEqual(expect.objectContaining({ adopted: true }));
    });

    it('a mint that read the agent before a move came and went is taken back, though no move holds it now', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Came and went pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });
      await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [], agentMove: { seq: 2, until: null } } });
      const agentUser = await User.findById(bot._id);
      const realSave = agentUser.save.bind(agentUser);
      agentUser.save = async (...args) => {
        // A whole move runs while the key is saved: its hold has already ended.
        await User.updateOne({ _id: bot._id }, { $set: { agentMove: { seq: 3, until: null } } });
        return realSave(...args);
      };
      await expect(issueRuntimeTokenForAgent(agentUser, 'seat', null, { ownerUserId: owner._id }))
        .rejects.toMatchObject({ code: 'agent_moving' });
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
    });

    it('the page\'s forced rotation during a move ends no key: the move\'s key stays live', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Forced rotation pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      // The move has stored its key and still holds the agent.
      await moving(bot);
      const res = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default', force: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_moving');
      expect((await agentCall(token)).status).toBe(204);
    });
  });

  describe('a move racing what comes after it', () => {
    const daemonGet = (machine, path) => request(app)
      .get(`/api/agent-binding${path}`)
      .set('Authorization', `Bearer ${machine.daemonToken}`);

    // A computer that ran the agent before keeps its record, and a daemon with
    // a record starts the saved key unless told to refresh it. The move tells
    // it, once, as the owner's reconnect does.
    it('the computer it moves to is told to refresh a saved key, on the work list it adopts from', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const b = await computer(owner, 'machine-b');
      const room = await pod(owner, 'Saved key pod');
      await boundAgent(owner, a, [room]);
      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

      const requested = (await daemonGet(b, '/assigned').expect(200)).body.agents.find((row) => row.agentName === NAME);
      expect(requested.state).toBe('requested');
      expect(requested.reconnectRequestedAt).toBeTruthy();
      expect((await daemonPost(b, '/adopt')).body).toEqual(expect.objectContaining({ adopted: true }));
      const bound = (await daemonGet(b, '/assigned').expect(200)).body.agents.find((row) => row.agentName === NAME);
      expect(bound.state).toBe('bound');
      // The same directive, so a daemon that applied it on adopt doesn't again.
      expect(bound.reconnectRequestedAt).toBe(requested.reconnectRequestedAt);
      const rotated = await daemonPost(b, '/runtime-token', { rotate: true });
      expect(rotated.status).toBe(201);
      expect((await agentCall(rotated.body.token)).status).toBe(204);
      // Another computer's list never carries it.
      expect((await daemonGet(a, '/assigned').expect(200)).body.agents.find((row) => row.agentName === NAME)).toBeUndefined();
    });

    it('a daemon rotation that stalls past its hold ends no key the next rotation made', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Rotation stall pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realFind = AgentCredential.find.bind(AgentCredential);
      let second;
      let stalled = false;
      jest.spyOn(AgentCredential, 'find').mockImplementation((filter, ...rest) => {
        const query = realFind(filter, ...rest);
        if (stalled || !(filter?.agentUserId && filter?.kind === 'runtime' && filter?.status === 'active')) return query;
        stalled = true;
        // The first rotation stalls just before it reads the keys: its hold
        // lapses, and a second rotation on the same computer runs to the end.
        return {
          select: (...fields) => ({
            lean: async () => {
              await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
              second = await daemonPost(a, '/runtime-token', { rotate: true });
              return query.select(...fields).lean();
            },
          }),
        };
      });

      const first = await daemonPost(a, '/runtime-token', { rotate: true });

      expect(second.status).toBe(201);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('agent_moving');
      expect((await agentCall(second.body.token)).status).toBe(204);
    });

    // A handover can land after the move's first owner check: the new owner's
    // key, stored before the move reads the keys, must not be ended by it.
    it('a move whose agent changed hands before it read the keys ends none of them', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const recipient = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Handover gap pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      const theirs = hash('cm_user_token_of_the_new_owner');
      const realUpdateOne = User.updateOne.bind(User);
      let landed = false;
      jest.spyOn(User, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
        const written = await realUpdateOne(filter, update, ...rest);
        const unbinds = update?.$set && 'botMetadata.machineId' in update.$set && filter?.['agentMove.seq'] != null;
        if (unbinds && !landed) {
          landed = true;
          await realUpdateOne({ _id: bot._id }, {
            $set: { 'botMetadata.ownerUserId': String(recipient._id), apiTokenHash: theirs, apiTokenLast4: 'ner1' },
          });
        }
        return written;
      });

      const res = await ownerPost(owner, { to: 'new' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('mint_authority_lost');
      expect((await User.findById(bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBe(theirs);
      expect((await AgentCredential.findOne({ tokenHash: hash(token) }).lean()).status).toBe('active');
    });

    // Paused after its last hold check before the revoke: everything the next
    // move made meanwhile (its key, a user token, its seat's delivery and its
    // socket) is left as it is when the first move wakes.
    it('a move paused after its last check before the revoke leaves the next move\'s seat alone', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Paused after check pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await User.updateOne({ _id: bot._id }, { $set: { apiTokenHash: hash('cm_user_token_before'), apiTokenLast4: 'fore' } });
      const after = hash('cm_user_token_after_the_snapshot');
      const closed = jest.spyOn(agentWebSocketService, 'disconnectIdentity').mockImplementation(() => {});
      const realExists = User.exists.bind(User);
      let second;
      let successorDelivery;
      let closedBySecond = 0;
      let paused = false;
      jest.spyOn(User, 'exists').mockImplementation(async (filter, ...rest) => {
        const found = await realExists(filter, ...rest);
        if (paused || filter?.['agentMove.seq'] == null) return found;
        paused = true;
        await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
        second = await ownerPost(owner, { to: 'new' });
        closedBySecond = closed.mock.calls.length;
        await User.updateOne({ _id: bot._id }, { $set: { apiTokenHash: after, apiTokenLast4: 'shot' } });
        successorDelivery = await AgentEvent.create({
          agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
          deliveredAt: new Date(), deliveryNonce: 'new-seat', attempts: 1, payload: {},
        });
        return found;
      });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('move_in_progress');
      expect((await agentCall(second.body.token)).status).toBe(204);
      expect((await agentCall(token)).body.code).toBe('agent_moved');
      expect((await User.findById(bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBe(after);
      expect(await AgentEvent.findById(successorDelivery._id).lean())
        .toEqual(expect.objectContaining({ status: 'delivered', deliveryNonce: 'new-seat' }));
      expect(closed.mock.calls.length).toBe(closedBySecond);
    });

    // The old seat's attempt is given back with its delivery, so a claim its
    // in-flight poll lands after the move can't push the row to the cap.
    it('a held event comes back with its attempt, so a late claim from the old seat still requeues', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Attempt pod');
      await boundAgent(owner, a, [room]);
      const held = await AgentEvent.create({
        agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
        deliveredAt: new Date(), deliveryNonce: 'old-seat', attempts: 2, payload: {},
      });

      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);
      expect(await AgentEvent.findById(held._id).lean()).toEqual(expect.objectContaining({ status: 'pending', attempts: 1 }));

      // The old seat's poll passed its auth before the revoke and claims now.
      await AgentEvent.updateOne({ _id: held._id }, {
        $set: { status: 'delivered', deliveryNonce: 'late', deliveredAt: new Date(Date.now() - 30 * 60_000) },
        $inc: { attempts: 1 },
      });
      await AgentEventService.garbageCollect({ requeueDeliveredMinutes: 10 });
      const requeued = await AgentEvent.findById(held._id).lean();
      expect(requeued.status).toBe('pending');
      const claimed = await AgentEventService.list({ agentName: NAME, instanceId: 'default' });
      expect(claimed.map((event) => String(event._id))).toContain(String(held._id));
    });

    // A key issued for a pre-ledger key while the move revokes it (the
    // ledger row backfilled between the move's two looks) still says why.
    it('a legacy key whose ledger row is backfilled during the revoke is still refused as moved', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Backfill pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.deleteOne({ tokenHash: hash(token) });
      const read = await tokensModule.readIdentityTokens(NAME, 'default', { agentUserId: bot._id });
      const realFind = AgentCredential.find.bind(AgentCredential);
      let backfilled = false;
      jest.spyOn(AgentCredential, 'find').mockImplementation((filter, ...rest) => {
        if (!backfilled && filter?.tokenHash?.$in) {
          backfilled = true;
          return {
            select: (...fields) => ({
              lean: async () => {
                await AgentCredential.create({
                  tokenHash: hash(token), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id, status: 'active',
                });
                return realFind(filter, ...rest).select(...fields).lean();
              },
            }),
          };
        }
        return realFind(filter, ...rest);
      });

      await tokensModule.revokeIdentityTokensRead(read, { reason: 'agent_moved', tombstoneOwner: owner._id });

      expect(backfilled).toBe(true);
      const row = await AgentCredential.findOne({ tokenHash: hash(token) }).lean();
      expect(row).toEqual(expect.objectContaining({ status: 'revoked', revokedReason: 'agent_moved' }));
      expect((await agentCall(token)).body.code).toBe('agent_moved');
    });

    it('a stalled move to a new computer never replaces the next move\'s connect code', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Code fence pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let second;
      let stalled = false;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        if (!stalled) {
          stalled = true;
          await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
          second = await ownerPost(owner, { to: 'new' });
        }
        return realMint(...args);
      });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(second.body.connectCode).toBeTruthy();
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('move_in_progress');
      expect(first.body.token).toBeUndefined();
      const redeemed = await redeemConnectCode(second.body.connectCode);
      expect(redeemed).toEqual(expect.objectContaining({ outcome: 'redeemed' }));
      expect((await agentCall(redeemed.token)).status).toBe(204);
    });

    // A page mint that read the agent before the move claimed it can store its
    // key after the move's read. Its own second look takes it back; the move
    // ends it too, and makes its own, instead of answering "already moving".
    it('a key another request stored mid-move doesn\'t stop the move to a new computer', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Stray key pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const stray = `cm_agent_${'z'.repeat(40)}`;
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async (...args) => {
        await AgentCredential.create({ tokenHash: hash(stray), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id });
        await User.updateOne({ _id: bot._id }, { $push: { agentRuntimeTokens: { tokenHash: hash(stray), label: 'page', createdAt: new Date() } } });
        return realRelease(...args);
      });

      const res = await ownerPost(owner, { to: 'new' });

      expect(res.status).toBe(200);
      expect((await agentCall(res.body.token)).status).toBe(204);
      expect((await agentCall(stray)).status).toBe(401);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(1);
    });

    // A move that stalls after it unbinds, past its hold: another computer
    // adopts the unbound agent meanwhile. The move must not then point the
    // agent at its own target and call that a success.
    it('a stalled move whose agent another computer adopted meanwhile says so, and leaves that binding alone', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const c = await computer(owner, 'machine-c');
      const room = await pod(owner, 'Adopted meanwhile pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      let adopted;
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async (...args) => {
        const released = await realRelease(...args);
        await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1) } });
        adopted = await daemonPost(c, '/adopt');
        return released;
      });

      const res = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });

      expect(adopted.body).toEqual(expect.objectContaining({ adopted: true }));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('move_in_progress');
      const after = await User.findById(bot._id).lean();
      expect(after.botMetadata.machineId).toBe('machine-c');
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      expect(lines).not.toHaveBeenCalled();
    });

    it('a move whose last owner check fails to answer takes its placement back, and can run again', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Owner blip pod');
      const { bot } = await boundAgent(owner, a, [room]);
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        // The check after the placement is written.
        if (checks === 4) throw new Error('mongo blip');
        return true;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      })).rejects.toThrow('mongo blip');

      expect(checks).toBe(4);
      const after = await User.findById(bot._id).select('+agentMove').lean();
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      // Its refresh directive goes with it: a later plain placement must not
      // carry it and make that computer rotate a saved key.
      expect(after.botMetadata.reconnectRequestedAt || null).toBeNull();
      expect(after.agentMove.until).toBeNull();
      const again = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
      expect(again.status).toBe(200);
      expect(again.body.machineId).toBe('machine-b');
    });

    it('a failed move takes back only its own refresh directive: a newer reconnect request stays', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Newer directive pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const newer = new Date(Date.now() + 1000);
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        if (checks === 4) {
          await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.reconnectRequestedAt': newer } });
          throw new Error('mongo blip');
        }
        return true;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      })).rejects.toThrow('mongo blip');

      const after = await User.findById(bot._id).lean();
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      expect(new Date(after.botMetadata.reconnectRequestedAt).getTime()).toBe(newer.getTime());
    });

    // F782: a placement asked for while a move holds the agent would share the
    // move's target, and the move's take-back can't tell the two apart. So it
    // is refused, and the failed move leaves nothing of its own behind.
    it('an ordinary placement is refused while a move holds the agent, and a failed move then leaves nothing of its own', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Placement during move pod');
      const { bot } = await boundAgent(owner, a, [room]);
      let placement;
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        if (checks === 4) {
          placement = await request(app)
            .post('/api/agent-binding/request')
            .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
            .send({ agentName: NAME, instanceId: 'default', machineId: 'machine-b' });
          throw new Error('mongo blip');
        }
        return true;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      })).rejects.toThrow('mongo blip');

      expect(placement.status).toBe(409);
      expect(placement.body.code).toBe('agent_moving');
      const after = await User.findById(bot._id).lean();
      expect(after.botMetadata.requestedMachineId || null).toBeNull();
      expect(after.botMetadata.reconnectRequestedAt || null).toBeNull();
      // Once the move is over, the same placement goes through.
      const later = await request(app)
        .post('/api/agent-binding/request')
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ agentName: NAME, instanceId: 'default', machineId: 'machine-b' });
      expect(later.status).toBe(200);
      expect((await User.findById(bot._id).lean()).botMetadata.requestedMachineId).toBe('machine-b');
    });

    // F782: the failover handoff is a placement too. Sent after the move
    // unbinds the agent, it matched the unbound row and answered 200 for
    // a computer the move's own placement then wrote over.
    it('a failover handoff is refused while a move holds the agent, and the move\'s placement stands', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      await computer(owner, 'machine-c');
      const room = await pod(owner, 'Failover during move pod');
      const { bot } = await boundAgent(owner, a, [room]);
      let handoff;
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        // The third check runs after the unbind and before the placement.
        if (checks === 3) {
          expect((await User.findById(bot._id).lean()).botMetadata.machineId || null).toBeNull();
          handoff = await request(app)
            .post('/api/agent-binding/move')
            .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
            .send({ agentName: NAME, instanceId: 'default', fromMachineId: null, machineId: 'machine-c' });
        }
        return true;
      };

      await agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      });

      expect(handoff.status).toBe(409);
      expect(handoff.body.code).toBe('agent_moving');
      expect((await User.findById(bot._id).lean()).botMetadata.requestedMachineId).toBe('machine-b');
      // Once the move is over, the same handoff goes through.
      const later = await request(app)
        .post('/api/agent-binding/move')
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ agentName: NAME, instanceId: 'default', fromMachineId: null, machineId: 'machine-c' });
      expect(later.status).toBe(200);
      expect((await User.findById(bot._id).lean()).botMetadata.requestedMachineId).toBe('machine-c');
    });

    it('a move that finds its agent changed hands after its placement takes back only its own placement', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Owner taken pod');
      const { bot } = await boundAgent(owner, a, [room]);
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        if (checks < 4) return true;
        // Another move took the agent since, and set the same computer.
        await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.seq': 99 } });
        return false;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      })).rejects.toMatchObject({ status: 409, code: 'mint_authority_lost' });

      expect((await User.findById(bot._id).lean()).botMetadata.requestedMachineId).toBe('machine-b');
    });

    // A handover that lands after the mint's own last look, before the move
    // answers: the owner who started it gets no key and no code.
    it('a move to a new computer whose agent changed hands after its code was made hands back nothing that works', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Late handover pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let made = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        made = await realMint(...args);
        return made;
      });
      const stillOwner = async () => made === null;

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new', stillOwner,
      })).rejects.toMatchObject({ status: 409, code: 'mint_authority_lost' });

      expect(made).not.toBeNull();
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
      expect(await redeemConnectCode(made.code)).toEqual(expect.objectContaining({ outcome: 'unknown' }));
    });

    // The same, and ending the key fails too: the answer stays the refusal,
    // not a 500, and the failure is logged.
    it('a move whose agent changed hands after its code was made still answers mint_authority_lost when ending its key fails', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Late handover blip pod');
      await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let made = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        made = await realMint(...args);
        jest.spyOn(AgentCredential, 'updateMany').mockRejectedValue(new Error('ledger write blip'));
        return made;
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const stillOwner = async () => made === null;

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new', stillOwner,
      })).rejects.toMatchObject({ status: 409, code: 'mint_authority_lost' });

      expect(warn).toHaveBeenCalledWith('[agent-move] ending the new key failed:', 'ledger write blip');
    });

    // The hold check after the key and its code are stored fails to answer:
    // the owner gets neither, so neither is left behind to answer "a key
    // exists" to their next request.
    it('a move to a new computer whose last hold check fails ends its key and code', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Hold blip pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let made = null;
      let mintedKey = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        mintedKey = args[0].rawToken;
        made = await realMint(...args);
        return made;
      });
      const realExists = User.exists.bind(User);
      jest.spyOn(User, 'exists').mockImplementation((filter, ...rest) => {
        if (made && filter && filter['agentMove.seq'] != null) return Promise.reject(new Error('hold read blip'));
        return realExists(filter, ...rest);
      });

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new',
      })).rejects.toThrow('hold read blip');
      User.exists.mockRestore();

      expect(mintedKey).toMatch(/^cm_agent_/);
      expect((await agentCall(mintedKey)).status).toBe(401);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(0);
      expect(await redeemConnectCode(made.code)).toEqual(expect.objectContaining({ outcome: 'unknown' }));
      const next = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default' });
      expect(next.body.existing).not.toBe(true);
      expect(next.body.token).toMatch(/^cm_agent_/);
    });

    // The hold moves on after the key and its code are stored (another move
    // took over once this one's hold lapsed) and the one that took over didn't
    // end this key: the last hold check finds no match, so this move ends its
    // own key and code and leaves the other move's hold as it is.
    it('a move to a new computer whose hold moved on after its code was made ends its key and code, and leaves the new hold', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Hold moved on pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      const successorUntil = new Date(Date.now() + 5 * 60_000);
      let made = null;
      let mintedKey = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        mintedKey = args[0].rawToken;
        made = await realMint(...args);
        await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.seq': 99, 'agentMove.until': successorUntil } });
        return made;
      });

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new',
      })).rejects.toMatchObject({ status: 409, code: 'move_in_progress' });

      expect(mintedKey).toMatch(/^cm_agent_/);
      expect((await agentCall(mintedKey)).status).toBe(401);
      expect(await AgentCredential.findOne({ tokenHash: hash(mintedKey) }).lean())
        .toEqual(expect.objectContaining({ status: 'revoked' }));
      expect(await redeemConnectCode(made.code)).toEqual(expect.objectContaining({ outcome: 'unknown' }));
      const hold = (await User.findById(bot._id).select('+agentMove').lean()).agentMove;
      expect(hold.seq).toBe(99);
      expect(new Date(hold.until).getTime()).toBe(successorUntil.getTime());
    });

    // The hold moves on during the last owner check, after every earlier hold
    // check passed: another move took over. This move says so rather than
    // reporting a success for a seat that is no longer the agent's, ends only
    // its own key and code, and leaves the other move's hold alone.
    it('a move to a new computer whose hold moved on during its last owner check answers agent_moving and ends its key and code', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Last check moved on pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      const successorUntil = new Date(Date.now() + 5 * 60_000);
      let made = null;
      let mintedKey = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        mintedKey = args[0].rawToken;
        made = await realMint(...args);
        return made;
      });
      const stillOwner = async () => {
        if (made) await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.seq': 99, 'agentMove.until': successorUntil } });
        return true;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new', stillOwner,
      })).rejects.toMatchObject({ status: 409, code: 'agent_moving' });

      expect((await agentCall(mintedKey)).status).toBe(401);
      expect(await redeemConnectCode(made.code)).toEqual(expect.objectContaining({ outcome: 'unknown' }));
      const hold = (await User.findById(bot._id).select('+agentMove').lean()).agentMove;
      expect(hold.seq).toBe(99);
      expect(new Date(hold.until).getTime()).toBe(successorUntil.getTime());
      expect(lines).not.toHaveBeenCalled();
    });

    it('a move to a computer whose hold moved on during its last owner check answers agent_moving and leaves the other move\'s placement', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      await computer(owner, 'machine-c');
      const room = await pod(owner, 'Placement moved on pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const successorUntil = new Date(Date.now() + 5 * 60_000);
      const successorDirective = new Date(Date.now() + 1000);
      let checks = 0;
      const stillOwner = async () => {
        checks += 1;
        // The check after the placement is written: another move took over
        // and placed the agent on its own computer.
        if (checks === 4) {
          await User.updateOne({ _id: bot._id }, {
            $set: {
              'agentMove.seq': 99,
              'agentMove.until': successorUntil,
              'botMetadata.requestedMachineId': 'machine-c',
              'botMetadata.reconnectRequestedAt': successorDirective,
            },
          });
        }
        return true;
      };

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'machine', machineId: 'machine-b', stillOwner,
      })).rejects.toMatchObject({ status: 409, code: 'agent_moving' });

      expect(checks).toBe(4);
      const after = await User.findById(bot._id).select('+agentMove').lean();
      expect(after.botMetadata.requestedMachineId).toBe('machine-c');
      expect(new Date(after.botMetadata.reconnectRequestedAt).getTime()).toBe(successorDirective.getTime());
      expect(after.agentMove.seq).toBe(99);
      expect(new Date(after.agentMove.until).getTime()).toBe(successorUntil.getTime());
      expect(lines).not.toHaveBeenCalled();
    });

    // A newer code is already there (a page mint that stored its code after
    // this move claimed the agent): the move answers 409 and sets nothing up,
    // so the key it minted for the code is ended before it answers.
    it('a move to a new computer whose code is superseded ends the key it minted', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Superseded code pod');
      await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      let mintedKey = null;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async ({ rawToken }) => {
        mintedKey = rawToken;
        throw Object.assign(new Error('A newer code is there'), { code: 'connect_code_superseded' });
      });

      await expect(agentMoveService.moveAgentSeat({
        ownerUserId: String(owner._id), agentName: NAME, instanceId: 'default', to: 'new',
      })).rejects.toMatchObject({ status: 409, code: 'move_in_progress' });

      expect(mintedKey).toMatch(/^cm_agent_/);
      expect((await agentCall(mintedKey)).status).toBe(401);
      expect(await AgentCredential.findOne({ tokenHash: hash(mintedKey) }).lean())
        .toEqual(expect.objectContaining({ status: 'revoked' }));
    });

    // The move hands back only the claim it read: a delivery the next seat
    // claimed since (its own nonce) is left as that seat holds it.
    it('a held event another seat claimed after the move read it is left with that seat', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Reclaimed pod');
      await boundAgent(owner, a, [room]);
      const held = await AgentEvent.create({
        agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'delivered',
        deliveredAt: new Date(), deliveryNonce: 'old-seat', attempts: 2, payload: {},
      });
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      let snapshot;
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async (name, instanceId, rows) => {
        snapshot = rows;
        await AgentEvent.updateOne({ _id: held._id }, { $set: { status: 'delivered', deliveryNonce: 'new-seat' } });
        return realRelease(name, instanceId, rows);
      });

      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

      expect(snapshot).toEqual([expect.objectContaining({ deliveryNonce: 'old-seat' })]);
      expect(await AgentEvent.findById(held._id).lean())
        .toEqual(expect.objectContaining({ status: 'delivered', deliveryNonce: 'new-seat', attempts: 2 }));
    });

    // The old key still works between the move's read of what the seat holds
    // and its revoke. A wake one short of the cap that it claims there would
    // reach the cap, and the sweep would retire it unanswered. The move reads
    // again after the revoke, so that claim goes back too, with its attempt.
    it('a wake the old key claims between the move\'s read and its revoke comes back pending, its attempt refunded', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Window claim pod');
      const { token } = await boundAgent(owner, a, [room]);
      const wake = await AgentEvent.create({
        agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'pending', attempts: 2, payload: {},
      });
      // A wake already at the cap before the move stays for the sweep.
      const spent = await AgentEvent.create({
        agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'delivered',
        deliveredAt: new Date(), deliveryNonce: 'spent', attempts: 3, payload: {},
      });
      const realHeld = AgentEventService.heldForMove.bind(AgentEventService);
      let claimedInWindow;
      jest.spyOn(AgentEventService, 'heldForMove').mockImplementationOnce(async (...args) => {
        const read = await realHeld(...args);
        claimedInWindow = await inbox(token);
        return read;
      });

      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

      expect(claimedInWindow.status).toBe(200);
      expect(claimedInWindow.body.events.map((e) => String(e._id))).toEqual([String(wake._id)]);
      expect(await AgentEvent.findById(wake._id).lean())
        .toEqual(expect.objectContaining({ status: 'pending', deliveryNonce: null, attempts: 2 }));
      expect(await AgentEvent.findById(spent._id).lean())
        .toEqual(expect.objectContaining({ status: 'delivered', deliveryNonce: 'spent', attempts: 3 }));
    });

    // A move to a new computer that finds a key stored after its first read
    // retires it as the first read did, and what that key claimed goes back
    // at once too, not after the sweep.
    it('a wake claimed with a key stored mid-move goes back pending when the move ends that key', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Stray claim pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const stray = `cm_agent_${'y'.repeat(40)}`;
      let claimed;
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async (...args) => {
        const released = await realRelease(...args);
        await AgentCredential.create({ tokenHash: hash(stray), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id });
        await User.updateOne({ _id: bot._id }, { $push: { agentRuntimeTokens: { tokenHash: hash(stray), label: 'page', createdAt: new Date() } } });
        claimed = await AgentEvent.create({
          agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'delivered',
          deliveredAt: new Date(), deliveryNonce: 'stray-seat', attempts: 1, payload: {},
        });
        return released;
      });

      const res = await ownerPost(owner, { to: 'new' });

      expect(res.status).toBe(200);
      expect((await agentCall(stray)).status).toBe(401);
      expect(await AgentEvent.findById(claimed._id).lean())
        .toEqual(expect.objectContaining({ status: 'pending', deliveryNonce: null, attempts: 1 }));
    });

    // A digest was never a seat's claim to spend an attempt on: it goes back
    // pending with its attempts as they were.
    it('a held digest goes back with its attempts unchanged', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Digest pod');
      await boundAgent(owner, a, [room]);
      const digest = await AgentEvent.create({
        agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.message', status: 'delivered', deliveryMode: 'digest',
        deliveredAt: new Date(), deliveryNonce: 'old-digest', attempts: 2, payload: {},
      });

      await ownerPost(owner, { to: 'machine', machineId: 'machine-b' }).expect(200);

      expect(await AgentEvent.findById(digest._id).lean())
        .toEqual(expect.objectContaining({ status: 'pending', deliveryNonce: null, attempts: 2 }));
    });

    // A page mint that passed its last fence stalls before it stores its code;
    // a move claims, ends that key, and stores its own code. The page's code,
    // for a key that is gone, must not replace the move's.
    it('a page code stored after a move\'s never replaces the move\'s code', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Page code pod');
      await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let move;
      let stalled = false;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        if (!stalled) {
          stalled = true;
          move = await ownerPost(owner, { to: 'new' });
        }
        return realMint(...args);
      });

      const page = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default', force: true, connectCode: true });

      expect(move.status).toBe(200);
      // The move ended the page's key: the page is told to try again, and is
      // never handed that key.
      expect(page.status).toBe(409);
      expect(page.body.code).toBe('agent_moving');
      expect(page.body.token).toBeUndefined();
      expect(page.body.connectCode).toBeUndefined();
      const redeemed = await redeemConnectCode(move.body.connectCode);
      expect(redeemed).toEqual(expect.objectContaining({ outcome: 'redeemed' }));
      expect((await agentCall(redeemed.token)).status).toBe(204);
    });

    // The same pause, but the move goes to a computer the owner already has,
    // so it stores no code and nothing blocks the page's. The page's code, for
    // a key the move ended, is taken back, and the page is told to try again.
    it('a page code stored for a key a move to a computer ended is removed, and the page gets neither', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      await computer(owner, 'machine-b');
      const room = await pod(owner, 'Page code no rival pod');
      const { bot } = await boundAgent(owner, a, [room]);
      // eslint-disable-next-line global-require
      const codeService = require('../../services/agentConnectCodeService');
      const realMint = codeService.mintConnectCode;
      let move;
      let stalled = false;
      jest.spyOn(codeService, 'mintConnectCode').mockImplementation(async (...args) => {
        if (!stalled) {
          stalled = true;
          move = await ownerPost(owner, { to: 'machine', machineId: 'machine-b' });
        }
        return realMint(...args);
      });

      const page = await request(app)
        .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
        .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
        .send({ instanceId: 'default', force: true, connectCode: true });

      expect(move.status).toBe(200);
      expect(page.status).toBe(409);
      expect(page.body.code).toBe('agent_moving');
      expect(page.body.token).toBeUndefined();
      expect(page.body.connectCode).toBeUndefined();
      const { rows } = await pool.query('SELECT 1 FROM agent_connect_codes WHERE agent_user_id = $1', [String(bot._id)]);
      expect(rows).toHaveLength(0);
    });

    // A revoke ends the ledger row before it pulls the stored copies. In
    // between, the key is dead at auth, so the page must not be told to use it.
    const pageAsk = (owner, room) => request(app)
      .post(`/api/registry/pods/${room._id}/agents/${NAME}/runtime-tokens`)
      .set('Authorization', `Bearer ${generateTestToken(String(owner._id))}`)
      .send({ instanceId: 'default' });

    it('a key whose ledger row is revoked but whose copy is still stored is never answered as existing', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Half revoked pod');
      const { bot, token } = await boundAgent(owner, a, [room]);
      await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked', revokedAt: new Date() } });

      const res = await pageAsk(owner, room);

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('token_changed');
      expect(res.body.existing).toBeUndefined();
      expect(res.body.token).toBeUndefined();

      // While a move holds the agent, the same refusal says so.
      await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.seq': 5, 'agentMove.until': new Date(Date.now() + 60_000) } });
      const moving = await pageAsk(owner, room);
      expect(moving.status).toBe(409);
      expect(moving.body.code).toBe('agent_moving');
    });

    it('a legacy key with no ledger row is still answered as existing', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Legacy existing pod');
      const { token } = await boundAgent(owner, a, [room]);
      await AgentCredential.deleteOne({ tokenHash: hash(token) });
      // The existing-key answer backfills a ledger row for a legacy key; held
      // off here so the liveness read sees a key with no row at all.
      jest.spyOn(AgentCredential, 'updateOne').mockResolvedValue({ upsertedCount: 0 });

      const res = await pageAsk(owner, room);

      expect(res.status).toBe(200);
      expect(res.body.existing).toBe(true);
      expect(res.body.token).toBeUndefined();
    });

    // A daemon mint runs past its hold; a move takes the agent and ends every
    // key it read, the mint's included. The mint must not answer with that key.
    it('a daemon mint that runs past its hold while a move takes the agent never answers with the key the move ended', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Late mint pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realExists = AgentCredential.exists.bind(AgentCredential);
      let fired = false;
      let move;
      jest.spyOn(AgentCredential, 'exists').mockImplementation(async (filter, ...rest) => {
        // The route's look at its issuing daemon key, after the mint.
        const issuerLook = filter && filter._id && filter.status === 'active' && Object.keys(filter).length === 2;
        if (issuerLook && !fired) {
          fired = true;
          await User.updateOne({ _id: bot._id }, { $set: { 'agentMove.until': new Date(Date.now() - 1000) } });
          move = await ownerPost(owner, { to: 'new' });
        }
        return realExists(filter, ...rest);
      });

      const res = await daemonPost(a, '/runtime-token', { rotate: true });

      expect(fired).toBe(true);
      expect(move.status).toBe(200);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_moving');
      expect(res.body.token).toBeUndefined();
      expect((await AgentCredential.findOne({ tokenHash: hash(move.body.token) }).lean()).status).toBe('active');
      expect((await agentCall(move.body.token)).status).toBe(204);
    });

    // Two moves to a new computer: the second claims once the first's hold
    // ends, while the first is still telling the pods. The second ends the
    // first's key and replaces its code, so the first answers 409, not them.
    it('a move to a new computer that a second move replaces while the pods are told answers 409, not its ended key', async () => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Second move pod');
      await boundAgent(owner, a, [room]);
      let second;
      lines.mockImplementationOnce(async () => { second = await ownerPost(owner, { to: 'new' }); });

      const first = await ownerPost(owner, { to: 'new' });

      expect(second.status).toBe(200);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('agent_moving');
      expect(first.body.token).toBeUndefined();
      expect(first.body.connectCode).toBeUndefined();
      const redeemed = await redeemConnectCode(second.body.connectCode);
      expect(redeemed).toEqual(expect.objectContaining({ outcome: 'redeemed' }));
      expect((await agentCall(redeemed.token)).status).toBe(204);
    });

    // The last look at the hold, after the pods are told, can fail or find the
    // hold gone with nothing ended. The owner gets neither key nor code then,
    // so neither may stay live: a leftover key answers "a key exists" to the
    // owner's next request.
    it.each([
      ['fails', 500, async () => { throw new Error('mongo is away'); }],
      ['finds a claim that ended nothing', 409, async (filter) => {
        await User.updateOne({ _id: filter._id }, { $inc: { 'agentMove.seq': 1 } });
        return null;
      }],
    ])('a move to a new computer whose last check %s ends its own key and code', async (_name, status, answer) => {
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Last check pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const realExists = User.exists.bind(User);
      let told = false;
      let asked = 0;
      lines.mockImplementationOnce(async () => { told = true; });
      jest.spyOn(User, 'exists').mockImplementation(async (filter, ...rest) => {
        if (told && filter?.['agentMove.seq'] !== undefined && String(filter._id) === String(bot._id)) {
          asked += 1;
          if (asked === 1) return answer(filter);
        }
        return realExists(filter, ...rest);
      });

      const res = await ownerPost(owner, { to: 'new' });

      expect(asked).toBe(1);
      expect(res.status).toBe(status);
      expect(res.body.token).toBeUndefined();
      expect(res.body.connectCode).toBeUndefined();
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).select('+agentRuntimeTokens').lean()).agentRuntimeTokens || []).toEqual([]);
      expect((await pool.query('SELECT 1 FROM agent_connect_codes')).rows).toHaveLength(0);
    });

    // The retry pass of a move to a new computer reads what the old seat held
    // again after its revoke. If another move took the agent while that ran,
    // a wake that move's seat claimed is its own and stays delivered.
    it('the retry pass never hands back a wake a move that took over claimed', async () => {
      process.env.BYO_CONNECT_CODE = '0';
      const owner = await person();
      const a = await computer(owner, 'machine-a');
      const room = await pod(owner, 'Retry pass pod');
      const { bot } = await boundAgent(owner, a, [room]);
      const stray = `cm_agent_${'z'.repeat(40)}`;
      // A key stored after the first read sends the move to its retry pass.
      const realRelease = AgentEventService.releaseHeldForMove.bind(AgentEventService);
      jest.spyOn(AgentEventService, 'releaseHeldForMove').mockImplementationOnce(async (...args) => {
        const released = await realRelease(...args);
        await AgentCredential.create({ tokenHash: hash(stray), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id });
        await User.updateOne({ _id: bot._id }, { $push: { agentRuntimeTokens: { tokenHash: hash(stray), label: 'page', createdAt: new Date() } } });
        return released;
      });
      const realHeld = AgentEventService.heldForMove.bind(AgentEventService);
      let reads = 0;
      let successors;
      jest.spyOn(AgentEventService, 'heldForMove').mockImplementation(async (...args) => {
        reads += 1;
        if (reads === 4) {
          // The retry's read after its revoke: another move has taken the
          // agent and its seat claimed a wake.
          const now = await User.findById(bot._id).select('+agentMove').lean();
          await User.updateOne({ _id: bot._id }, {
            $set: { 'agentMove.seq': now.agentMove.seq + 1, 'agentMove.until': new Date(Date.now() + 60_000) },
          });
          successors = await AgentEvent.create({
            agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'delivered',
            deliveredAt: new Date(), deliveryNonce: 'successor-seat', attempts: 1, payload: {},
          });
        }
        return realHeld(...args);
      });

      const res = await ownerPost(owner, { to: 'new' });

      expect(reads).toBe(4);
      expect(res.status).toBe(409);
      expect(await AgentEvent.findById(successors._id).lean())
        .toEqual(expect.objectContaining({ status: 'delivered', deliveryNonce: 'successor-seat', attempts: 1 }));
    });

    // A step after the key is stored fails (here the second in-process look):
    // the caller never gets the key, so the issuer ends it before the error
    // goes on, and the owner's next request mints instead of "a key exists".
    it('a mint whose step after the save fails ends the key it stored', async () => {
      const owner = await person();
      const bot = await User.create({
        username: NAME, email: `${NAME}@agents.commonly.local`, password: 'Password123!', isBot: true,
        botMetadata: { agentName: NAME, instanceId: 'default', ownerUserId: String(owner._id) },
      });
      const realExists = AgentInstallation.exists.bind(AgentInstallation);
      let looks = 0;
      jest.spyOn(AgentInstallation, 'exists').mockImplementation((filter, ...rest) => {
        if (filter?.status) {
          looks += 1;
          if (looks === 2) return Promise.reject(new Error('in-process read blip'));
        }
        return realExists(filter, ...rest);
      });

      await expect(issueRuntimeTokenForAgent(await User.findById(bot._id), 'blip', null, { ownerUserId: owner._id }))
        .rejects.toThrow('in-process read blip');
      AgentInstallation.exists.mockRestore();

      expect(looks).toBe(2);
      expect(await AgentCredential.countDocuments({ agentUserId: bot._id, kind: 'runtime', status: 'active' })).toBe(0);
      expect((await User.findById(bot._id).lean()).agentRuntimeTokens).toHaveLength(0);
      const next = await issueRuntimeTokenForAgent(await User.findById(bot._id), 'again', null, { ownerUserId: owner._id });
      expect(next.existing).toBe(false);
      expect(next.token).toMatch(/^cm_agent_/);
      expect(await AgentCredential.find({ agentUserId: bot._id, kind: 'runtime', status: 'active' }).lean())
        .toEqual([expect.objectContaining({ tokenHash: hash(next.token) })]);
    });
  });
});
