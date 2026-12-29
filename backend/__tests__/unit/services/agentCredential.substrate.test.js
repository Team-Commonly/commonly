// ADR-026 Phase 0 invariants, pinned against mongodb-memory-server:
// lineage-aware auth (a child of a revoked parent is dead even though the
// bearer string is intact), cascade revocation, and the legacy fallback
// (embedded-only tokens keep working — the additive-migration guarantee).
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

jest.mock('../../../middleware/auth', () => {
  const touchLastActive = jest.fn();
  const mw = (req, res, next) => { req.user = { id: 'user-1' }; next(); };
  mw.touchLastActive = touchLastActive;
  return mw;
});

// TASK-094: the child path must not fire the connect-agent starter task, so the
// assertion needs a spy rather than the real service (which would also write
// through other collections this suite does not set up).
jest.mock('../../../services/starterTaskService', () => ({
  completeConnectAgentStarterTask: jest.fn(),
}));

const { hash } = require('../../../utils/secret');

let mongod;
let AgentCredential;
let User;
let Machine;
let agentRuntimeAuth;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  AgentCredential = require('../../../models/AgentCredential');
  User = require('../../../models/User');
  Machine = require('../../../models/Machine');
  agentRuntimeAuth = require('../../../middleware/agentRuntimeAuth').default;
  const { AgentInstallation } = require('../../../models/AgentRegistry');
  await AgentInstallation.create({
    agentName: 'testbot', instanceId: 'default', podId: new mongoose.Types.ObjectId(),
    version: '1.0.0', installedBy: new mongoose.Types.ObjectId(),
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

const runAuth = async (rawToken, route) => {
  const req = { header: (h) => (h === 'Authorization' ? `Bearer ${rawToken}` : undefined), ...route };
  const res = makeRes();
  let nexted = false;
  await agentRuntimeAuth(req, res, () => { nexted = true; });
  return { req, res, nexted };
};

const makeBot = async (rawToken) => User.create({
  username: `bot-${Math.random().toString(36).slice(2, 8)}`,
  email: `${Math.random().toString(36).slice(2, 8)}@agents.commonly.local`,
  password: 'x'.repeat(12),
  isBot: true,
  botMetadata: { agentName: 'testbot', instanceId: 'default' },
  agentRuntimeTokens: [{ tokenHash: hash(rawToken), label: 't', createdAt: new Date() }],
});

describe('AgentCredential substrate', () => {
  it('legacy embedded-only tokens still authenticate (additive guarantee)', async () => {
    const raw = `cm_agent_${'l'.repeat(32)}`;
    await makeBot(raw);
    const { nexted } = await runAuth(raw);
    expect(nexted).toBe(true);
  });

  it('a revoked credential is rejected even though the embedded hash remains', async () => {
    const raw = `cm_agent_${'r'.repeat(32)}`;
    const bot = await makeBot(raw);
    const cred = await AgentCredential.create({
      tokenHash: hash(raw), kind: 'runtime', ownerUserId: bot._id, agentUserId: bot._id,
    });
    expect((await runAuth(raw)).nexted).toBe(true);
    await AgentCredential.revokeCascade(cred._id);
    const { res, nexted } = await runAuth(raw);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it('rejects a daemon credential even if its hash is poisoned into a legacy token list', async () => {
    // The cm_agent spelling deliberately simulates an issuer/copy bug. The
    // credential kind, not that prefix, is the authority boundary.
    const raw = `cm_agent_${'p'.repeat(32)}`;
    const bot = await makeBot(raw);
    await AgentCredential.create({
      tokenHash: hash(raw), kind: 'daemon', ownerUserId: bot._id, machineId: 'm-poison',
    });

    const { res, nexted } = await runAuth(raw);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.message).toBe('Invalid agent credential');
  });

  it('a child of a revoked daemon credential is rejected — lineage enforced at auth', async () => {
    const raw = `cm_agent_${'c'.repeat(32)}`;
    const bot = await makeBot(raw);
    const daemon = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'d'.repeat(32)}`), kind: 'daemon', ownerUserId: bot._id, machineId: 'm1',
    });
    await AgentCredential.create({
      tokenHash: hash(raw), kind: 'runtime', ownerUserId: bot._id, agentUserId: bot._id, parentId: daemon._id,
    });
    expect((await runAuth(raw)).nexted).toBe(true);
    await AgentCredential.updateOne({ _id: daemon._id }, { $set: { status: 'revoked', revokedAt: new Date() } });
    const { res, nexted } = await runAuth(raw);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.message).toMatch(/Issuing credential revoked/);
  });

  it('revokeCascade revokes the parent and every descendant', async () => {
    const owner = new mongoose.Types.ObjectId();
    const daemon = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'x'.repeat(32)}`), kind: 'daemon', ownerUserId: owner, machineId: 'm2',
    });
    const kids = await Promise.all([1, 2, 3].map((i) => AgentCredential.create({
      tokenHash: hash(`cm_agent_${String(i).repeat(32)}`), kind: 'runtime', ownerUserId: owner, parentId: daemon._id,
    })));
    const revoked = await AgentCredential.revokeCascade(daemon._id);
    expect(revoked).toBe(4);
    const after = await AgentCredential.find({ _id: { $in: [daemon._id, ...kids.map((k) => k._id)] } });
    expect(after.every((c) => c.status === 'revoked')).toBe(true);
  });

  // F641: a revoke can say why, so the daemon and the app can tell the person.
  it('revokeCascade writes a known reason on the daemon keys it revokes, and none without one', async () => {
    const owner = new mongoose.Types.ObjectId();
    const daemon = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'R'.repeat(32)}`), kind: 'daemon', ownerUserId: owner, machineId: 'm-reason',
    });
    const kid = await AgentCredential.create({
      tokenHash: hash(`cm_agent_${'S'.repeat(32)}`), kind: 'runtime', ownerUserId: owner, parentId: daemon._id,
    });
    const plain = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'P'.repeat(32)}`), kind: 'daemon', ownerUserId: owner, machineId: 'm-plain',
    });

    expect(await AgentCredential.revokeCascade(daemon._id, { reason: 'cli_duplicate_daemons' })).toBe(2);
    expect(await AgentCredential.revokeCascade(plain._id)).toBe(1);

    const [d, k, p] = await Promise.all([daemon, kid, plain].map((c) => AgentCredential.findById(c._id).lean()));
    expect(d).toMatchObject({ status: 'revoked', revokedReason: 'cli_duplicate_daemons' });
    expect(d.revokedAt).toBeInstanceOf(Date);
    // The reason is a daemon code: the runtime child is revoked without it.
    expect(k.status).toBe('revoked');
    expect(k.revokedReason ?? null).toBeNull();
    expect(p.status).toBe('revoked');
    expect(p.revokedReason ?? null).toBeNull();
  });

  it('revokeCascade refuses an unknown reason before revoking anything', async () => {
    const owner = new mongoose.Types.ObjectId();
    const daemon = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'U'.repeat(32)}`), kind: 'daemon', ownerUserId: owner, machineId: 'm-unknown',
    });
    await expect(AgentCredential.revokeCascade(daemon._id, { reason: 'because' })).rejects.toThrow(/unknown revoke reason/i);
    expect((await AgentCredential.findById(daemon._id).lean()).status).toBe('active');
  });

  it('revokeCascade reads a null reason as no reason', async () => {
    const owner = new mongoose.Types.ObjectId();
    const daemon = await AgentCredential.create({
      tokenHash: hash(`cm_daemon_${'N'.repeat(32)}`), kind: 'daemon', ownerUserId: owner, machineId: 'm-null',
    });
    expect(await AgentCredential.revokeCascade(daemon._id, { reason: null })).toBe(1);
    const after = await AgentCredential.findById(daemon._id).lean();
    expect(after.status).toBe('revoked');
    expect(after.revokedReason ?? null).toBeNull();
  });
});

// TASK-094: the per-spawn child credential, end to end on a real database —
// mint it, authenticate with it, revoke it, and prove the boundary that the
// narrow predicate draws (a legacy-shaped row is NOT an authority).
describe('per-spawn child credentials (TASK-094)', () => {
  const {
    mintSpawnCredential,
    revokeSpawnCredential,
    revokeOrphanSpawnCredentials,
  } = require('../../../services/spawnCredentialService');

  const makeSeat = async () => {
    const raw = `cm_agent_${Math.random().toString(36).slice(2)}${'s'.repeat(24)}`;
    const bot = await makeBot(raw);
    const machineId = `machine-${new mongoose.Types.ObjectId()}`;
    await Machine.create({ ownerUserId: bot._id, machineId, name: 'Test seat machine' });
    const seat = await AgentCredential.create({
      tokenHash: hash(raw),
      kind: 'runtime',
      ownerUserId: bot._id,
      agentUserId: bot._id,
      machineId,
      label: 'Runtime token',
      scopes: [],
    });
    return { raw, bot, seat };
  };

  const mint = async (seat, spawnId, ttlSeconds) => {
    const result = await mintSpawnCredential({
      seat: {
        _id: seat._id,
        ownerUserId: seat.ownerUserId,
        agentUserId: seat.agentUserId,
        machineId: seat.machineId,
        scopes: seat.scopes,
      },
      spawnId,
      ttlSeconds,
    });
    expect(result.ok).toBe(true);
    return result;
  };

  it('a minted child authenticates as its seat even though it has no embedded record', async () => {
    const { bot, seat } = await makeSeat();
    const child = await mint(seat, 'spawn-a');

    const { req, nexted } = await runAuth(child.token);

    expect(nexted).toBe(true);
    expect(String(req.agentUser._id)).toBe(String(bot._id));
    expect(req.agentTokenHash).toBe(hash(child.token));
    expect(String(req.agentCredential._id)).toBe(String(child.credentialId));
  });

  it('the child is the seat for authorization: it resolves the seat\'s installations', async () => {
    const { bot, seat } = await makeSeat();
    const { AgentInstallation } = require('../../../models/AgentRegistry');
    const podId = new mongoose.Types.ObjectId();
    await AgentInstallation.create({
      agentName: 'testbot', instanceId: 'default', podId, version: '1.0.0', installedBy: bot._id,
    });
    const child = await mint(seat, 'spawn-authz');

    const { req, nexted } = await runAuth(child.token);

    expect(nexted).toBe(true);
    expect(req.agentAuthorizedPodIds).toContain(String(podId));
  });

  it('a minted child and its seat keep own-state calls while two grant pods refuse outward and pod writes', async () => {
    const { raw, bot, seat } = await makeSeat();
    const { AgentInstallation } = require('../../../models/AgentRegistry');
    const installation = await AgentInstallation.findOne({ agentName: 'testbot', instanceId: 'default' });
    const otherPodId = new mongoose.Types.ObjectId();
    await AgentInstallation.create({
      agentName: 'testbot', instanceId: 'default', podId: otherPodId,
      version: '1.0.0', installedBy: bot._id,
    });
    const grantPolicy = require('../../../services/nativeOutsiderGrantPolicy');
    const spy = jest.spyOn(grantPolicy, 'podsWithOutsiderWritableGrants')
      .mockResolvedValue(new Set([String(installation.podId), String(otherPodId)]));
    const outward = { method: 'POST', baseUrl: '/api/agents/runtime',
      route: { path: '/agent-dm' }, params: {} };
    const podWrite = { method: 'POST', baseUrl: '/api/agents/runtime',
      route: { path: '/pods/:podId/messages' }, params: { podId: String(installation.podId) } };
    const ownAck = { method: 'POST', baseUrl: '/api/agents/runtime',
      route: { path: '/events/:id/ack' }, params: { id: 'event-1' } };
    try {
      const express = require('express');
      const request = require('supertest');
      const app = express();
      app.use(express.json());
      app.use('/api/agents/runtime/spawn-credentials', require('../../../routes/spawnCredentials'));
      const minted = await request(app).post('/api/agents/runtime/spawn-credentials')
        .set('Authorization', `Bearer ${raw}`).send({ spawnId: 'spawn-narrowed' });
      expect(minted.status).toBe(201);
      const child = await AgentCredential.findById(minted.body.credentialId);
      expect(child.scopes).toEqual(['spawn']);
      expect(String(child.parentId)).toBe(String(seat._id));
      for (const token of [raw, minted.body.token]) {
        expect((await runAuth(token, ownAck)).nexted).toBe(true);
        for (const route of [outward, podWrite]) {
          const { res, nexted } = await runAuth(token, route);
          expect(nexted).toBe(false);
          expect(res.statusCode).toBe(403);
          expect(res.body.code).toBe('outsider_grant_runtime_narrowed');
        }
      }
      expect(spy).toHaveBeenCalledTimes(7);
    } finally { spy.mockRestore(); }
  });

  it('the negative control: a credential row with an agentUserId but no spawn scope is NOT an authentication path', async () => {
    const owner = new mongoose.Types.ObjectId();
    const bot = await makeBot(`cm_agent_${'z'.repeat(32)}`);
    const raw = `cm_agent_${'n'.repeat(32)}`;
    await AgentCredential.create({
      tokenHash: hash(raw), kind: 'runtime', ownerUserId: owner, agentUserId: bot._id, scopes: [],
    });

    const { res, nexted } = await runAuth(raw);

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.message).toBe('Invalid agent token');
  });

  // F840: the starter task closes on a first listen now (installIntroOnListen),
  // so neither credential's use closes it for a seat that polls.
  it('neither a child\'s use nor the seat token\'s fires the connect-agent starter task', async () => {
    const { completeConnectAgentStarterTask } = require('../../../services/starterTaskService');
    completeConnectAgentStarterTask.mockClear();
    const { raw, seat } = await makeSeat();
    const child = await mint(seat, 'spawn-starter');

    await runAuth(child.token);
    expect(completeConnectAgentStarterTask).not.toHaveBeenCalled();

    await runAuth(raw);
    expect(completeConnectAgentStarterTask).not.toHaveBeenCalled();
  });

  it('a revoked child stops authenticating, and the seat token is unaffected', async () => {
    const { raw, seat } = await makeSeat();
    const child = await mint(seat, 'spawn-b');
    await revokeSpawnCredential({ credentialId: child.credentialId, seatCredentialId: seat._id });

    const childAttempt = await runAuth(child.token);
    expect(childAttempt.nexted).toBe(false);
    expect(childAttempt.res.statusCode).toBe(401);
    expect(childAttempt.res.body.message).toBe('Token revoked');

    expect((await runAuth(raw)).nexted).toBe(true);
  });

  it('a child past its expiry is rejected without anyone revoking it, and the row is still active — the (v) crash case', async () => {
    const { seat } = await makeSeat();
    const child = await mint(seat, 'spawn-expired');
    await AgentCredential.updateOne(
      { _id: child.credentialId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );

    const { res, nexted } = await runAuth(child.token);

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.message).toBe('Session token expired');
    // The strong half: a killed supervisor never revokes, so the 401 has to
    // come from the expiry alone. If this row were 'revoked', the test above
    // would pass for the wrong reason.
    const row = await AgentCredential.findById(child.credentialId).lean();
    expect(row.status).toBe('active');
    expect(new Date(row.expiresAt).getTime()).toBeLessThan(Date.now());
  });

  it('a spawn row may not name a human: an agentUserId that is not a bot is rejected', async () => {
    const owner = new mongoose.Types.ObjectId();
    const human = await User.create({
      username: `human-${Math.random().toString(36).slice(2, 8)}`,
      email: `${Math.random().toString(36).slice(2, 8)}@example.test`,
      password: 'x'.repeat(12),
      isBot: false,
    });
    const raw = `cm_agent_${'h'.repeat(32)}`;
    await AgentCredential.create({
      tokenHash: hash(raw), kind: 'runtime', ownerUserId: owner, agentUserId: human._id, scopes: ['spawn'],
    });

    const { res, nexted } = await runAuth(raw);

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it('a spawn row whose agentUserId points at nobody is rejected', async () => {
    const owner = new mongoose.Types.ObjectId();
    const raw = `cm_agent_${'m'.repeat(32)}`;
    await AgentCredential.create({
      tokenHash: hash(raw),
      kind: 'runtime',
      ownerUserId: owner,
      agentUserId: new mongoose.Types.ObjectId(),
      scopes: ['spawn'],
    });

    const { res, nexted } = await runAuth(raw);

    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it('a child of a revoked seat dies with the seat, which is the cascade the window was missing', async () => {
    const { seat } = await makeSeat();
    const child = await mint(seat, 'spawn-cascade');

    await AgentCredential.revokeCascade(seat._id);

    const { res, nexted } = await runAuth(child.token);
    expect(nexted).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.message).toMatch(/revoked/);
  });

  it('the boot sweep kills only the calling seat\'s children', async () => {
    const a = await makeSeat();
    const b = await makeSeat();
    const aChild = await mint(a.seat, 'spawn-a1');
    const bChild = await mint(b.seat, 'spawn-b1');

    const revoked = await revokeOrphanSpawnCredentials({ seatCredentialId: a.seat._id });

    expect(revoked).toBe(1);
    expect((await runAuth(aChild.token)).nexted).toBe(false);
    expect((await runAuth(bChild.token)).nexted).toBe(true);
  });
});
