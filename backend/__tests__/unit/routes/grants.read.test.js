/**
 * Tools plan §6 — the three read routes the page needs, by their named tests.
 * RoomGrant runs on memory Mongo (the query shape is the thing under test);
 * the pod, the connection owner and the Postgres trail are mocked at their
 * module boundaries, as the pod-agents route suite does.
 */
const express = require('express');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');

// Human identity from a header so one app can be called as several people.
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  const id = req.get('x-test-user');
  if (!id) return res.status(401).json({ error: 'unauthorized' });
  req.user = { id, role: req.get('x-test-role') || 'user' };
  req.userId = id;
  // A bot account calling on its own cm_ token: auth marks it from its row.
  if (req.get('x-test-bot')) req.botCaller = { username: 'a-bot', botMetadata: {} };
  return next();
});
jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  const id = req.get('x-test-agent');
  if (!id) return res.status(401).json({ error: 'agent_token_invalid' });
  req.agentUser = { _id: id };
  return next();
});
jest.mock('../../../models/Pod', () => ({ findById: jest.fn(), find: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ findById: jest.fn(), findOne: jest.fn(), find: jest.fn() }));
jest.mock('../../../models/ToolCall', () => ({
  listForGrant: jest.fn(),
  countsForGrant: jest.fn(),
}));
// pods.ts ends with `router.get('/:type/:id', getPodById)`, which would answer
// `/:podId/grants` as type=<podId>, id='grants' if it were mounted first.
// The controller is stubbed so that shadowing shows.
jest.mock('../../../controllers/podController', () => ({
  updatePodParent: jest.fn(),
  getAllPods: jest.fn((req, res) => res.status(500).json({ shadowed: 'getAllPods' })),
  getPodsByType: jest.fn((req, res) => res.status(500).json({ shadowed: 'getPodsByType' })),
  getPodById: jest.fn((req, res) => res.status(500).json({ shadowed: 'getPodById', params: req.params })),
  createPod: jest.fn(), joinPod: jest.fn(), leavePod: jest.fn(), removeMember: jest.fn(), deletePod: jest.fn(),
}));
jest.mock('../../../services/dmService', () => ({
  canViewPod: jest.fn(async (userId, pod) => (pod.members || []).map(String).includes(String(userId))),
}));

const Pod = require('../../../models/Pod');
const Integration = require('../../../models/Integration');
const ToolCall = require('../../../models/ToolCall');

const POD = 'aaaaaaaaaaaaaaaaaaaaaa01';
const OWNER = 'bbbbbbbbbbbbbbbbbbbbbb01'; // installed the App: every grant's granter
const MEMBER = 'bbbbbbbbbbbbbbbbbbbbbb02';
const STRANGER = 'bbbbbbbbbbbbbbbbbbbbbb03';
const SEAT = 'cccccccccccccccccccccc01'; // an agent user in the pod
const OTHER_SEAT = 'cccccccccccccccccccccc02';
const GONE = 'dddddddddddddddddddddd01'; // in the audience snapshot, no longer a member

let mongod;
let RoomGrant;
let app;

const grant = (over = {}) => ({
  grantId: `grant_${Math.random().toString(36).slice(2)}`,
  connectionId: 'conn-1',
  installationId: 'install-1',
  target: { kind: 'pod', id: POD },
  tools: ['github.list_issues', 'github.comment'],
  writeMode: 'write-with-confirm',
  budget: { calls: 10, windowMs: 60000 },
  audience: [SEAT, GONE],
  expiresAt: new Date('2026-10-01T00:00:00.000Z'),
  brokerId: 'broker-1',
  // Minted by OWNER: the binding, not the connection's current holder, names the granter.
  ownerId: OWNER,
  connectionRowId: 'conn-row-1',
  ...over,
});

const trailRow = (over = {}) => ({
  callId: 'call-1', grantId: 'g', podId: POD, installationId: 'install-1', agentUserId: SEAT,
  tool: 'github.list_issues', argsDigest: 'a'.repeat(64), at: new Date('2026-09-11T04:00:00.000Z'),
  outcome: 'ok', reason: undefined, approvalId: undefined, durationMs: 120,
  // What the trail must never carry, even if a row somehow did.
  args: { repo: 'secret/private' },
  ...over,
});

// `grantBrokerRefusal` + its scope are the TASK-063 addition: the read now says
// whether the daemon-facing projection would withhold the broker from this
// seat. The scope is part of the contract on purpose — it says WHAT was judged
// (`seat` / `not_installed` / `unbound` / `not_evaluated`), so a null refusal
// cannot mean both "checked, fine" and "never looked". A
// DAEMON-side refusal still reaches no surface, so the pair says nothing about
// liveness either.
const FIELDS = ['grantId', 'installationId', 'target', 'tools', 'writeMode', 'budget', 'effectiveAudience',
  'expiresAt', 'revokedAt', 'revokedBy', 'parentGrantId', 'rootGrantId', 'createdAt', 'grantedBy',
  'grantBrokerRefusal', 'grantBrokerRefusalScope', 'connector', 'byoAgents'];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  RoomGrant = require('../../../models/RoomGrant');
  const grants = require('../../../routes/grants');
  app = express();
  app.use(express.json());
  app.use('/api/grants', grants);
  // Same order as server.ts: the grants list before the pod routes' catch-all.
  app.use('/api/pods', grants.podGrantsRouter);
  app.use('/api/pods', require('../../../routes/pods'));
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await RoomGrant.deleteMany({});
  Pod.findById.mockImplementation((id) => ({
    select: () => ({ lean: async () => (String(id) === POD ? { _id: POD, type: 'team', members: [OWNER, MEMBER, SEAT, OTHER_SEAT] } : null) }),
  }));
  Integration.findById.mockResolvedValue(null);
  Integration.findOne.mockImplementation(async ({ installationId }) => (installationId === 'conn-1'
    ? { _id: 'conn-1', type: 'github-app', status: 'connected', createdBy: OWNER }
    : null));
  Integration.find.mockImplementation(() => ({ select: () => ({ lean: async () => [
    { _id: 'conn-1', installationId: 'conn-1', createdBy: OWNER },
  ] }) }));
  ToolCall.listForGrant.mockResolvedValue([]);
  ToolCall.countsForGrant.mockResolvedValue({ total: 0, ok: 0, refused: 0, pending_approval: 0, failed: 0 });
});

describe('GET /api/grants?connectionOwner=me', () => {
  test('says which grants hold pull-request access, so Change access can keep it', async () => {
    const plain = await RoomGrant.create(grant());
    const withPr = await RoomGrant.create(grant({ prWrite: true }));
    Integration.find.mockImplementation(() => ({ select: () => ({ lean: async () => [
      { _id: 'ffffffffffffffffffffff01', installationId: 'conn-1', createdBy: OWNER },
    ] }) }));
    Pod.findById.mockImplementation((id) => ({ select: () => ({ lean: async () => (
      { _id: id, type: 'public', members: [OWNER, SEAT] }
    ) }) }));

    const res = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
    const row = (grantId) => res.body.grants.find((item) => item.grantId === grantId);
    expect(row(withPr.grantId).prWrite).toBe(true);
    expect(row(plain.grantId)).not.toHaveProperty('prWrite');
    expect(row(withPr.grantId).connectionId).toBe(withPr.connectionId);
  });

  test('includes grants backed by both an external installation id and a hosted connection row id', async () => {
    const hostedId = 'eeeeeeeeeeeeeeeeeeeeee01';
    const githubGrant = await RoomGrant.create(grant());
    const hostedGrant = await RoomGrant.create(grant({ connectionId: hostedId }));
    Integration.find.mockImplementation(() => ({ select: () => ({ lean: async () => [
      { _id: 'ffffffffffffffffffffff01', installationId: 'conn-1', createdBy: OWNER },
      { _id: hostedId, createdBy: OWNER },
    ] }) }));
    Pod.findById.mockImplementation((id) => ({ select: () => ({ lean: async () => (
      { _id: id, type: 'public', members: [OWNER, SEAT] }
    ) }) }));

    const res = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
    expect(res.status).toBe(200);
    expect(res.body.grants.map((row) => row.grantId).sort()).toEqual([
      githubGrant.grantId, hostedGrant.grantId,
    ].sort());
  });

  test('lists the owner’s grants beyond 20 pods, preserves dead grants, and excludes another owner’s connection', async () => {
    const podIds = Array.from({ length: 21 }, (_, index) => `aaaaaaaaaaaaaaaaaaaaaa${String(index + 1).padStart(2, '0')}`);
    const owned = await RoomGrant.create(podIds.map((id) => grant({ target: { kind: 'pod', id } })));
    const revokedAt = new Date('2026-09-11T00:00:00.000Z');
    await RoomGrant.updateOne({ grantId: owned[0].grantId }, { $set: { revokedAt, revokedBy: OWNER } });
    await RoomGrant.create(grant({ connectionId: 'conn-other', ownerId: STRANGER, target: { kind: 'pod', id: podIds[20] } }));
    Pod.findById.mockImplementation((id) => ({ select: () => ({ lean: async () => (
      { _id: id, type: 'public', members: [OWNER, SEAT] }
    ) }) }));

    const res = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
    expect(res.status).toBe(200);
    expect(res.body.grants).toHaveLength(21);
    expect(res.body.grants.map((row) => row.grantId)).toEqual(expect.arrayContaining(owned.map((row) => row.grantId)));
    expect(res.body.grants.find((row) => row.target.id === podIds[20])).toMatchObject({
      grantId: owned[20].grantId, effectiveAudience: [SEAT], grantedBy: OWNER,
    });
    const revoked = res.body.grants.find((row) => row.grantId === owned[0].grantId);
    expect(revoked).toMatchObject({ revokedBy: OWNER, revokedAt: revokedAt.toISOString() });
    expect(res.body.grants.every((row) => row.expiresAt && Object.keys(row).sort().join() === [...FIELDS, 'connectionId'].sort().join())).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('conn-other');
  });

  // The connection id now names a row another user holds. The list follows the
  // binding fixed at mint: the bound owner keeps the grant, the holder does not
  // get it, and an unbound grant is listed for nobody.
  test('follows the binding, not the connection holder, and lists unbound grants for nobody', async () => {
    const bound = await RoomGrant.create(grant({ target: { kind: 'pod', id: POD } }));
    await RoomGrant.create(grant({ ownerId: null, connectionRowId: null, target: { kind: 'pod', id: POD } }));
    Integration.find.mockImplementation(() => ({ select: () => ({ lean: async () => [
      { _id: 'conn-1', installationId: 'conn-1', createdBy: STRANGER },
    ] }) }));

    const owner = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
    expect(owner.body.grants.map((row) => row.grantId)).toEqual([bound.grantId]);
    const holder = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', STRANGER);
    expect(holder.body.grants).toEqual([]);
  });

  test('drops a pod grant once the owner can no longer view that pod', async () => {
    const hidden = '0000000000000000000000ab';
    const visible = '0000000000000000000000ac';
    const [hiddenGrant, visibleGrant] = await RoomGrant.create([
      grant({ target: { kind: 'pod', id: hidden } }),
      grant({ target: { kind: 'pod', id: visible } }),
    ]);
    Pod.findById.mockImplementation((id) => ({ select: () => ({ lean: async () => (
      { _id: id, type: 'private', members: id === hidden ? [SEAT] : [OWNER, SEAT] }
    ) }) }));

    const res = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
    expect(res.status).toBe(200);
    const ids = res.body.grants.map((row) => row.grantId);
    expect(ids).toContain(visibleGrant.grantId);
    expect(ids).not.toContain(hiddenGrant.grantId);
    expect(JSON.stringify(res.body)).not.toContain(hidden);
  });

  test('requires a signed-in owner and never gives a different user or admin the owner’s grants', async () => {
    await RoomGrant.create(grant());
    Pod.findById.mockImplementation(() => ({ select: () => ({ lean: async () => null }) }));
    // Deliberately return a foreign row even for the admin caller. The route
    // must enforce ownership after the query as well as in its predicate.
    expect((await request(app).get('/api/grants?connectionOwner=me')).status).toBe(401);
    expect((await request(app).get('/api/grants').set('x-test-user', OWNER)).status).toBe(400);
    const other = await request(app).get('/api/grants?connectionOwner=me')
      .set('x-test-user', STRANGER).set('x-test-role', 'admin');
    expect(other.status).toBe(200);
    expect(other.body.grants).toEqual([]);
  });
});

describe('GET /api/pods/:podId/grants', () => {
  test('GET /api/pods/:podId/grants is reachable with the pod routes mounted', async () => {
    await RoomGrant.create(grant());
    const res = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
    expect(res.status).toBe(200);
    expect(res.body.shadowed).toBeUndefined();
    expect(res.body.grants).toHaveLength(1);
  });

  test('the pod grants list refuses a non-member', async () => {
    await RoomGrant.create(grant());
    const stranger = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', STRANGER);
    expect(stranger.status).toBe(403);
    expect(stranger.body.grants).toBeUndefined();
    const malformed = await request(app).get('/api/pods/not-an-id/grants').set('x-test-user', MEMBER);
    expect(malformed.status).toBe(403);
    const anon = await request(app).get(`/api/pods/${POD}/grants`);
    expect(anon.status).toBe(401);
  });

  test('a member sees the pod grants and the seat grants of seats in the pod, each in the field list', async () => {
    const podGrant = await RoomGrant.create(grant());
    const seatGrant = await RoomGrant.create(grant({ target: { kind: 'seat', id: SEAT }, audience: [SEAT] }));
    await RoomGrant.create(grant({ target: { kind: 'seat', id: 'eeeeeeeeeeeeeeeeeeeeee01' }, audience: ['eeeeeeeeeeeeeeeeeeeeee01'] })); // a seat elsewhere
    await RoomGrant.create(grant({ target: { kind: 'pod', id: 'aaaaaaaaaaaaaaaaaaaaaa02' } })); // another pod
    const res = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
    expect(res.status).toBe(200);
    expect(res.body.podId).toBe(POD);
    expect(res.body.grants.map((row) => row.grantId).sort()).toEqual([podGrant.grantId, seatGrant.grantId].sort());
    for (const row of res.body.grants) {
      expect(Object.keys(row).sort()).toEqual([...FIELDS].sort());
      expect(row.grantedBy).toBe(OWNER);
      expect(JSON.stringify(row)).not.toMatch(/conn-1|broker-1/);
    }
    const podRow = res.body.grants.find((row) => row.grantId === podGrant.grantId);
    // The raw snapshot names GONE; the page only ever sees the effective audience.
    expect(podRow.effectiveAudience).toEqual([SEAT]);
    expect(podRow.audience).toBeUndefined();
    const seatRow = res.body.grants.find((row) => row.grantId === seatGrant.grantId);
    expect(seatRow.effectiveAudience).toEqual([SEAT]);
  });
});

describe('GET /api/grants/:grantId/calls', () => {
  test('the trail refuses a non-member and never returns args', async () => {
    const row = await RoomGrant.create(grant());
    ToolCall.listForGrant.mockResolvedValue([
      trailRow({ grantId: row.grantId, credentialOwnerId: 'owner-1', vendorStatus: 400,
        vendorError: 'session required' }),
      trailRow({ grantId: row.grantId, callId: 'call-2', outcome: 'refused', reason: 'not_in_audience' }),
    ]);
    ToolCall.countsForGrant.mockResolvedValue({ total: 3, ok: 1, refused: 1, pending_approval: 1, failed: 0 });

    const stranger = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', STRANGER);
    expect(stranger.status).toBe(403);
    expect(stranger.body.calls).toBeUndefined();

    const member = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', MEMBER);
    expect(member.status).toBe(200);
    expect(member.body.counts).toEqual({ total: 3, ok: 1, refused: 1, pending_approval: 1, failed: 0 });
    expect(member.body.calls).toHaveLength(2);
    for (const line of member.body.calls) {
      expect(line.argsDigest).toHaveLength(64);
      expect(line).not.toHaveProperty('args');
    }
    expect(JSON.stringify(member.body)).not.toContain('secret/private');
    expect(member.body.calls[1]).toMatchObject({ callId: 'call-2', outcome: 'refused', reason: 'not_in_audience', agentUserId: SEAT, tool: 'github.list_issues' });
    // The trail names whose credential ran (plan §8) — and a row that recorded
    // none says so as null rather than dropping the key.
    expect(member.body.calls[0].credentialOwnerId).toBe('owner-1');
    // What the vendor answered goes only to whoever is answerable for the
    // connection (F271): this member is none of them; the granter is.
    expect(member.body.calls[0]).toMatchObject({ vendorStatus: null, vendorError: null });
    const granter = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', OWNER);
    expect(granter.body.calls[0]).toMatchObject({ vendorStatus: 400, vendorError: 'session required' });
    expect(member.body.calls[1]).toHaveProperty('credentialOwnerId', null);
    expect(ToolCall.listForGrant).toHaveBeenCalledWith(row.grantId, 100, expect.any(Date));
    // The trail shows 90 days (F850): older calls keep their row and leave the page.
    const since = ToolCall.listForGrant.mock.calls[0][2];
    expect(Math.abs(Date.now() - 90 * 24 * 60 * 60 * 1000 - since.getTime())).toBeLessThan(60 * 1000);

    // The seat the pod grant covers reads it too, on its runtime token.
    const seat = await request(app).get(`/api/grants/${row.grantId}/calls`).set('Authorization', 'Bearer cm_agent_x').set('x-test-agent', SEAT);
    expect(seat.status).toBe(200);
    const foreignAgent = await request(app).get(`/api/grants/${row.grantId}/calls`).set('Authorization', 'Bearer cm_agent_x').set('x-test-agent', 'eeeeeeeeeeeeeeeeeeeeee01');
    expect(foreignAgent.status).toBe(403);
  });

  describe('on a pod anyone can join (F265)', () => {
    const open = { _id: POD, type: 'team', publicRead: true, communityListed: true, joinPolicy: 'open', members: [OWNER, MEMBER, SEAT] };
    beforeEach(() => {
      Pod.findById.mockImplementation(() => ({ select: () => ({ lean: async () => open }) }));
    });

    test('the trail hides whose credential ran from everyone but that owner, and agents too', async () => {
      const row = await RoomGrant.create(grant());
      ToolCall.listForGrant.mockResolvedValue([trailRow({ grantId: row.grantId, credentialOwnerId: OWNER })]);
      const url = `/api/grants/${row.grantId}/calls`;
      expect((await request(app).get(url).set('x-test-user', MEMBER)).body.calls[0].credentialOwnerId).toBeNull();
      expect((await request(app).get(url).set('x-test-user', OWNER)).body.calls[0].credentialOwnerId).toBe(OWNER);
      const seat = await request(app).get(url).set('Authorization', 'Bearer cm_agent_x').set('x-test-agent', SEAT);
      expect(seat.body.calls[0].credentialOwnerId).toBeNull();
    });

    test('a grant read and the pod list name the granter and revoker only to themselves', async () => {
      const row = await RoomGrant.create(grant({
        revokedAt: new Date(), revokedBy: OWNER,
        byoConsent: { by: OWNER, at: new Date(), version: 'byo-v1', agents: [] },
      }));
      const asMember = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', MEMBER);
      expect(asMember.body.grantedBy).toBeNull();
      expect(asMember.body.revokedBy).toBeNull();
      expect(asMember.body.byoConsent.by).toBeNull();
      const list = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
      expect(JSON.stringify(list.body)).not.toContain(OWNER);
      const asOwner = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', OWNER);
      expect(asOwner.body).toMatchObject({ grantedBy: OWNER, revokedBy: OWNER });
    });

    test('the owner\'s own list names whoever revoked a grant only as the pod read does', async () => {
      await RoomGrant.create(grant({ revokedAt: new Date(), revokedBy: MEMBER }));
      const list = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
      expect(list.status).toBe(200);
      expect(list.body.grants[0]).toMatchObject({ revokedBy: null, grantedBy: OWNER, installationId: 'install-1' });
      expect(list.body.grants[0].connectionId).toBeDefined();
    });

    test('the owner still reads their own revocation on that list', async () => {
      await RoomGrant.create(grant({ revokedAt: new Date(), revokedBy: OWNER }));
      const list = await request(app).get('/api/grants?connectionOwner=me').set('x-test-user', OWNER);
      expect(list.body.grants[0].revokedBy).toBe(OWNER);
    });

    test('the connection is held back with the person: a hosted grant\'s installationId is the connection row', async () => {
      const row = await RoomGrant.create(grant());
      const asMember = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', MEMBER);
      expect(asMember.body.installationId).toBeNull();
      const list = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
      expect(list.body.grants[0].installationId).toBeNull();
      const asOwner = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', OWNER);
      expect(asOwner.body.installationId).toBe('install-1');
    });

    test('the pod\'s creator reads them, and a global admin who isn\'t the creator doesn\'t', async () => {
      Pod.findById.mockImplementation(() => ({ select: () => ({ lean: async () => ({ ...open, createdBy: MEMBER }) }) }));
      const row = await RoomGrant.create(grant());
      ToolCall.listForGrant.mockResolvedValue([trailRow({ grantId: row.grantId, credentialOwnerId: OWNER })]);
      const read = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', MEMBER);
      expect(read.body.grantedBy).toBe(OWNER);
      const trail = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', MEMBER);
      expect(trail.body.calls[0].credentialOwnerId).toBe(OWNER);
      const agentRead = await request(app).get(`/api/grants/${row.grantId}`).set('Authorization', 'Bearer cm_agent_x').set('x-test-agent', SEAT);
      expect(agentRead.body.grantedBy).toBeNull();
    });
  });

  test("a seat grant's trail is visible only to its granter and the seat", async () => {
    const row = await RoomGrant.create(grant({ target: { kind: 'seat', id: SEAT }, audience: [SEAT] }));
    const read = (headers) => request(app).get(`/api/grants/${row.grantId}/calls`).set(headers);
    expect((await read({ 'x-test-user': OWNER })).status).toBe(200);
    expect((await read({ Authorization: 'Bearer cm_agent_x', 'x-test-agent': SEAT })).status).toBe(200);
    // A pod member who is not the granter, and another seat in the same pod, both refused.
    expect((await read({ 'x-test-user': MEMBER })).status).toBe(403);
    expect((await read({ Authorization: 'Bearer cm_agent_x', 'x-test-agent': OTHER_SEAT })).status).toBe(403);
    expect((await read({ 'x-test-user': STRANGER })).status).toBe(403);
    // Membership never substitutes for the granter check on a seat grant.
    const dm = require('../../../services/dmService');
    expect(dm.canViewPod).not.toHaveBeenCalled();
  });

  test('an unknown grant is 404 and the limit is clamped', async () => {
    expect((await request(app).get('/api/grants/grant_nope/calls').set('x-test-user', MEMBER)).status).toBe(404);
    const row = await RoomGrant.create(grant());
    await request(app).get(`/api/grants/${row.grantId}/calls?limit=9999`).set('x-test-user', MEMBER);
    expect(ToolCall.listForGrant).toHaveBeenLastCalledWith(row.grantId, 500, expect.any(Date));
  });
});

describe('the connector a grant belongs to (TASK-753)', () => {
  // The page names a grant by the catalogue entry that covers its tools. A hidden
  // entry, or one whose connection was removed, is absent from that catalogue,
  // so the grant itself has to carry its connector or it reads "Unknown connector".
  test('names a hosted entry from its tool namespace, hidden or not, and GitHub by its own', async () => {
    const atlassian = await RoomGrant.create(grant({ tools: ['atlassian.getJiraIssue'] }));
    const github = await RoomGrant.create(grant());
    const unknown = await RoomGrant.create(grant({ tools: ['nobody.anything'] }));
    const mixed = await RoomGrant.create(grant({ tools: ['sentry.find_organizations', 'linear.list_issues'] }));
    const res = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.grants.map((row) => [row.grantId, row.connector]));
    expect(byId[atlassian.grantId]).toEqual({ id: 'atlassian', label: 'Atlassian' });
    expect(byId[github.grantId]).toEqual({ id: 'github', label: 'GitHub' });
    // A namespace no entry claims, or tools from two entries, is not guessed.
    expect(byId[unknown.grantId]).toBeNull();
    expect(byId[mixed.grantId]).toBeNull();
  });
});

describe('GET /api/grants/:grantId', () => {
  test('GET /api/grants/:id returns the field list and never connectionId or brokerId', async () => {
    const row = await RoomGrant.create(grant({ parentGrantId: null, rootGrantId: 'grant_root' }));
    const res = await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', MEMBER);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([...FIELDS].sort());
    expect(res.body).toMatchObject({
      grantId: row.grantId, installationId: 'install-1', target: { kind: 'pod', id: POD },
      tools: ['github.list_issues', 'github.comment'], writeMode: 'write-with-confirm',
      connector: { id: 'github', label: 'GitHub' },
      budget: { calls: 10, windowMs: 60000 }, effectiveAudience: [SEAT], revokedAt: null, revokedBy: null,
      parentGrantId: null, rootGrantId: 'grant_root', grantedBy: OWNER,
    });
    expect(res.body.connectionId).toBeUndefined();
    expect(res.body.brokerId).toBeUndefined();
    expect(res.body.audience).toBeUndefined();
    expect(res.body._id).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/conn-1|broker-1|dddddddddddddddddddddd01/);
    // Still member-scoped, as before the tightening.
    expect((await request(app).get(`/api/grants/${row.grantId}`).set('x-test-user', STRANGER)).status).toBe(403);
  });

  test("a seat grant's read is gated like its trail: granter and seat only", async () => {
    const row = await RoomGrant.create(grant({ target: { kind: 'seat', id: SEAT }, audience: [SEAT] }));
    const read = (headers) => request(app).get(`/api/grants/${row.grantId}`).set(headers);
    const owner = await read({ 'x-test-user': OWNER });
    expect(owner.status).toBe(200);
    expect(owner.body.grantedBy).toBe(OWNER);
    expect(owner.body.effectiveAudience).toEqual([SEAT]);
    expect((await read({ Authorization: 'Bearer cm_agent_x', 'x-test-agent': SEAT })).status).toBe(200);
    // A stranger in no pod, a pod member who is not the granter, another seat: 403, tools and granter unseen.
    for (const headers of [{ 'x-test-user': STRANGER }, { 'x-test-user': MEMBER }, { Authorization: 'Bearer cm_agent_x', 'x-test-agent': OTHER_SEAT }]) {
      const res = await read(headers);
      expect(res.status).toBe(403);
      expect(res.body.tools).toBeUndefined();
      expect(res.body.grantedBy).toBeUndefined();
    }
  });
});

describe('POST /api/grants/:grantId/revoke', () => {
  test('refuses a non-owner member and lets an instance admin revoke', async () => {
    const row = await RoomGrant.create(grant());
    const denied = await request(app).post(`/api/grants/${row.grantId}/revoke`).set('x-test-user', MEMBER);
    expect(denied.status).toBe(403);
    expect((await RoomGrant.findOne({ grantId: row.grantId })).revokedAt).toBeNull();

    const admin = await request(app).post(`/api/grants/${row.grantId}/revoke`)
      .set('x-test-user', STRANGER).set('x-test-role', 'admin');
    expect(admin.status).toBe(200);
    expect((await RoomGrant.findOne({ grantId: row.grantId })).revokedBy).toBe(STRANGER);
  });

  test('records the authenticated caller as revokedBy', async () => {
    const row = await RoomGrant.create(grant());
    const res = await request(app).post(`/api/grants/${row.grantId}/revoke`).set('x-test-user', OWNER);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ grantId: row.grantId, revoked: 1 });

    const saved = await RoomGrant.findOne({ grantId: row.grantId }).lean();
    expect(saved.revokedAt).toBeInstanceOf(Date);
    expect(saved.revokedBy).toBe(OWNER);
  });
});

/**
 * TASK-063: the read has to say whether the BROKER is reaching the seat, and
 * it has to say it in the daemon's own terms. The refusal is computed by the
 * same projection `/assigned` builds its work list from, so these tests assert
 * the two surfaces agree rather than that this route re-implements the
 * predicate.
 *
 * The scope carries the honesty: a null refusal means "checked,
 * not refused" ONLY when the scope says the seat was resolved and judged.
 */
describe('GET /api/grants/:grantId — the seat confinement refusal (TASK-063)', () => {
  const AGENT = 'grantread-seat';
  let User; let AgentInstallation; let Machine;

  beforeAll(() => {
    User = require('../../../models/User');
    AgentInstallation = require('../../../models/AgentRegistry').AgentInstallation;
    Machine = require('../../../models/Machine');
  });

  /**
   * One seat identity with an installation declaring `adapter` + `sandbox`, a
   * live seat-addressed grant, and — unless `bound: false` — a machine binding
   * to `machineOwner` (the installer by default). The binding is what the
   * resolution follows, so `bound: false` is the unbound case.
   */
  const seedSeatGrant = async ({
    adapter, sandbox, bound = true, machineOwner = null, seatId = null, runtimeType = 'wrapper',
  }) => {
    await Promise.all([User.deleteMany({}), AgentInstallation.deleteMany({}), Machine.deleteMany({})]);
    const tag = Math.random().toString(36).slice(2, 8);
    const installer = await User.create({
      username: `i${tag}`, email: `i${tag}@x.com`, password: 'x'.repeat(12),
    });
    const machineId = `machine-${tag}`;
    const seat = await User.create({
      ...(seatId ? { _id: seatId } : {}),
      username: `s${tag}`, email: `s${tag}@agents.commonly.local`, password: 'x'.repeat(12), isBot: true,
      botMetadata: { agentName: AGENT, instanceId: 'default', ...(bound ? { machineId } : {}) },
    });
    const environment = {
      version: 1,
      mcp: [{
        name: 'commonly', transport: 'stdio', command: ['npx', 'commonly-mcp'],
        env: { COMMONLY_AGENT_TOKEN: '${COMMONLY_AGENT_TOKEN}' },
      }],
    };
    if (sandbox) environment.sandbox = sandbox;
    await AgentInstallation.create({
      agentName: AGENT, instanceId: 'default', podId: new mongoose.Types.ObjectId(),
      version: '1.0.0', status: 'active', installedBy: installer._id,
      config: { runtime: { runtimeType, adapter }, environment },
    });
    if (bound) {
      // A live daemon that has reported its sandbox; an unreported host is never confined (F356).
      await Machine.create({ ownerUserId: machineOwner || installer._id, machineId, name: 'Mac', hostSandboxReportedAt: new Date() });
    }
    const row = await RoomGrant.create(grant({ target: { kind: 'seat', id: String(seat._id) }, audience: [String(seat._id)] }));
    return {
      row, seat, installer, machineId,
    };
  };

  // The grant routes allow 60 calls a minute per client, and this file now
  // makes more than that. Each test here reads from its own client address.
  let clientSeq = 0;
  beforeEach(() => { clientSeq += 1; });
  const read = (grantId, as = OWNER) => request(app).get(`/api/grants/${grantId}`)
    .set('x-test-user', as)
    .set('cf-connecting-ip', `10.0.63.${clientSeq}`);

  test('a pi seat reads as refused, and the refusal names the layer that decided', async () => {
    // The environment declares NO sandbox and no broker entry: the grant is the
    // source of the broker, and the adapter is what no host can confine.
    const { row } = await seedSeatGrant({ adapter: 'pi' });
    const res = await read(row.grantId);
    expect(res.status).toBe(200);
    expect(res.body.grantBrokerRefusal).toMatchObject({
      code: 'grant_broker_unconfined', decidedBy: 'server', reason: 'adapter_confines_public_only',
    });
    expect(res.body.grantBrokerRefusal.detail).toMatch(/adapter/i);
    expect(res.body.grantBrokerRefusalScope).toBe('seat');
  });

  test('a seat that ran without a sandbox reads as refused, bound or not', async () => {
    const bound = await seedSeatGrant({ adapter: 'claude', sandbox: { mode: 'workspace', trust: 'public' } });
    await User.updateOne({ _id: bound.seat._id }, { $set: { 'botMetadata.hostUnconfined': true } });
    const boundRead = await read(bound.row.grantId);
    expect(boundRead.body.grantBrokerRefusal.detail).toMatch(/ran without a sandbox/);
    expect(boundRead.body.grantBrokerRefusalScope).toBe('seat');

    const unbound = await seedSeatGrant({ adapter: 'claude', sandbox: { mode: 'workspace', trust: 'public' }, bound: false });
    await User.updateOne({ _id: unbound.seat._id }, { $set: { 'botMetadata.hostUnconfined': true } });
    const unboundRead = await read(unbound.row.grantId);
    expect(unboundRead.body.grantBrokerRefusal.detail).toMatch(/ran without a sandbox/);
  });

  test('a seat on a machine that reports no sandbox reads as refused', async () => {
    const { row, machineId } = await seedSeatGrant({ adapter: 'claude', sandbox: { mode: 'workspace', trust: 'public' } });
    await Machine.updateOne({ machineId }, { $set: { hostUnconfined: true } });
    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal.detail).toMatch(/native Windows/);
  });

  test('a declaration a host can confine reads as no refusal', async () => {
    const { row } = await seedSeatGrant({
      adapter: 'claude', sandbox: { mode: 'workspace', trust: 'public' },
    });
    const res = await read(row.grantId);
    expect(res.status).toBe(200);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('seat');
  });

  test('a mode no adapter enforces reads as refused, and an absent declaration does not', async () => {
    const unenforceable = await seedSeatGrant({ adapter: 'claude', sandbox: { mode: 'none', trust: 'public' } });
    const refused = await read(unenforceable.row.grantId);
    expect(refused.body.grantBrokerRefusal.reason).toBe('sandbox_mode_none');
    expect(refused.body.grantBrokerRefusalScope).toBe('seat');

    // CONTROL: the shape 29 of 30 local records have — the ordinary stdio
    // `commonly` entry, no sandbox block, a confining adapter. Refusing here
    // would refuse the working path.
    const plain = await seedSeatGrant({ adapter: 'claude' });
    const allowed = await read(plain.row.grantId);
    expect(allowed.body.grantBrokerRefusal).toBeNull();
    expect(allowed.body.grantBrokerRefusalScope).toBe('seat');
  });

  test("the scope is the seat's machine owner, so the read agrees with the daemon it feeds", async () => {
    // Two active installations of the SAME identity, disagreeing: the
    // installing user's is pi (unconfinable), a second user's is a confining
    // claude declaration. `/assigned` builds its list from the machine OWNER's
    // installations, so the read has to resolve the same scope — an
    // identity-wide scan would report whichever row was stored first.
    const { row, installer, machineId } = await seedSeatGrant({ adapter: 'pi' });
    const otherOwner = await User.create({
      username: `m${Math.random().toString(36).slice(2, 8)}`, email: 'm@x.com', password: 'x'.repeat(12),
    });
    await AgentInstallation.create({
      agentName: AGENT, instanceId: 'default', podId: new mongoose.Types.ObjectId(),
      version: '1.0.0', status: 'active', installedBy: otherOwner._id,
      config: {
        runtime: { runtimeType: 'wrapper', adapter: 'claude' },
        environment: { version: 1, sandbox: { mode: 'workspace', trust: 'public' } },
      },
    });
    await Machine.updateOne({ machineId }, { $set: { ownerUserId: otherOwner._id } });

    // The machine owner's declaration confines, so nothing is withheld — even
    // though the identity's OTHER installation is a pi seat.
    expect((await read(row.grantId)).body.grantBrokerRefusal).toBeNull();

    // CONTROL: re-home the seat onto the pi installer and the same request
    // reports the refusal, which is what makes the assertion above about SCOPE
    // rather than about the pi install being missing.
    await Machine.updateOne({ machineId }, { $set: { ownerUserId: installer._id } });
    const rehomed = await read(row.grantId);
    expect(rehomed.body.grantBrokerRefusal.reason).toBe('adapter_confines_public_only');
    expect(rehomed.body.grantBrokerRefusalScope).toBe('seat');
  });

  test('an unbound seat is reported as unbound, not resolved by an ordering guess', async () => {
    // The seat HAS a pi installation, and no machine binding. Nothing is
    // polling it, so the server cannot say which installation governs it —
    // and picking one would be an ordering guess presented as a verdict.
    const { row } = await seedSeatGrant({ adapter: 'pi', bound: false });
    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('unbound');
  });

  test('a hosted seat reads as hosted, not unbound — the run redeems the broker itself (TASK-132)', async () => {
    // Same shape as the unbound case — no machine binding — but the governing
    // installation runs on the hosted tier. Before TASK-132 this seat could not
    // reach the broker at all, so `unbound` was true; the hosted run path now
    // hands it the broker, which makes `unbound` ("reaches nobody") false.
    const { row } = await seedSeatGrant({ adapter: null, runtimeType: 'native', bound: false });
    const res = await read(row.grantId);
    expect(res.status).toBe(200);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('hosted');
  });

  test('CONTROL: the same fixture, bound, reads as a judged seat — so unbound is about the binding', async () => {
    // Identical install, only the machine binding differs: this is what makes
    // the test above a statement about the binding rather than about a missing
    // installation. If the resolution ever falls back to the identity's own
    // installations, the unbound case starts reporting this refusal instead.
    const { row } = await seedSeatGrant({ adapter: 'pi' });
    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal.reason).toBe('adapter_confines_public_only');
    expect(res.body.grantBrokerRefusalScope).toBe('seat');
  });

  test('CONTROL: a wrapped seat with no binding is still unbound — hosted turns on the runtime, not the absence', async () => {
    // Without this pair the hosted case above could be passing for the wrong
    // reason: having no machine binding, on its own, must keep reading unbound.
    const { row } = await seedSeatGrant({ adapter: 'pi', runtimeType: 'wrapper', bound: false });
    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('unbound');
  });

  test('a bound seat with no installation under its owner is reported as not installed', async () => {
    // INVERTED DELIBERATELY. This test previously asserted
    // `seat` + null here, reading as "judged, the broker reaches it". It is a
    // verdict from an authoritative scope but not a verdict about a REFUSAL:
    // the owner's projection holds no row for this seat, so the daemon is
    // handed nothing and nothing was ever judged.
    const { row } = await seedSeatGrant({ adapter: 'pi', machineOwner: new mongoose.Types.ObjectId() });
    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('not_installed');

    // CONTROL: the same fixture whose owner DID install the seat is judged, so
    // the arm above is about this seat having no row rather than about
    // resolution failing or a missing installation on the branch.
    const installed = await seedSeatGrant({ adapter: 'pi' });
    const judged = await read(installed.row.grantId);
    expect(judged.body.grantBrokerRefusal.reason).toBe('adapter_confines_public_only');
    expect(judged.body.grantBrokerRefusalScope).toBe('seat');
  });

  test('an owner installed for OTHER seats still leaves this one not installed', async () => {
    // The second shape of the same arm: the owner has active installations, so
    // the scope resolves and the projection is non-empty — but none of them is
    // this identity + instance. What makes `not_installed` true is that THIS
    // seat has no row, not that the owner has no rows.
    const { row, machineId } = await seedSeatGrant({ adapter: 'pi' });
    const stranger = await User.create({
      username: `o${Math.random().toString(36).slice(2, 8)}`, email: 'o@x.com', password: 'x'.repeat(12),
    });
    await AgentInstallation.create({
      agentName: `${AGENT}-elsewhere`, instanceId: 'default', podId: new mongoose.Types.ObjectId(),
      version: '1.0.0', status: 'active', installedBy: stranger._id,
      config: {
        runtime: { runtimeType: 'wrapper', adapter: 'claude' },
        environment: { version: 1, sandbox: { mode: 'workspace', trust: 'public' } },
      },
    });
    await Machine.updateOne({ machineId }, { $set: { ownerUserId: stranger._id } });

    const res = await read(row.grantId);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('not_installed');
  });

  test('the pod grant list carries the same refusal, from the same projection', async () => {
    // Seated at MEMBER so the mocked pod census contains the seat and the list
    // route returns it.
    const { row } = await seedSeatGrant({ adapter: 'pi', seatId: new mongoose.Types.ObjectId(MEMBER) });
    const res = await request(app).get(`/api/pods/${POD}/grants`).set('x-test-user', MEMBER);
    expect(res.status).toBe(200);
    const listed = res.body.grants.find((entry) => entry.grantId === row.grantId);
    expect(listed.grantBrokerRefusal).toMatchObject({ reason: 'adapter_confines_public_only' });
    expect(listed.grantBrokerRefusalScope).toBe('seat');
  });

  test('a pod-addressed grant reads as not evaluated, which is not the same answer as "not refused"', async () => {
    // C4's shape: the grant names the pod, not a seat, and the refusal is a
    // property of each seat that redeems it. Reporting a null refusal with a
    // scope that implies "checked" would tell the granter the broker reaches
    // nobody, on the one surface they check.
    const { row } = await seedSeatGrant({ adapter: 'pi' });
    const podGrant = await RoomGrant.create(grant());
    const res = await read(podGrant.grantId);
    expect(res.status).toBe(200);
    expect(res.body.grantBrokerRefusal).toBeNull();
    expect(res.body.grantBrokerRefusalScope).toBe('not_evaluated');

    // CONTROL: the identical request against a seat grant is judged, so the
    // assertion above is about the pod target.
    expect((await read(row.grantId)).body.grantBrokerRefusalScope).toBe('seat');
  });
});

test.each(['human', 'dual', 'agent'])('grant %s routes budget the actual credential despite unrelated header rotation', async (mode) => {
  const credential = `${mode === 'human' ? 'user' : 'cm_agent'}_budget_${mode}`;
  const send = (index, token = credential) => {
    if (mode === 'human') return request(app).post('/api/grants').set('x-test-user', OWNER)
      .set('x-auth-token', token).set('x-commonly-agent-token', `cm_agent_unrelated_${index}`).send({});
    const path = mode === 'agent' ? '/api/grants/missing/attenuate' : '/api/grants/missing';
    const req = mode === 'agent' ? request(app).post(path) : request(app).get(path);
    return req.set('x-test-agent', SEAT).set('x-commonly-agent-token', token).set('x-auth-token', `unrelated_${index}`);
  };
  const expected = 404; // Authenticated handler refuses the deliberately missing connection/grant.
  for (let index = 0; index < 60; index += 1) expect((await send(index)).status).toBe(expected);
  expect((await send(60)).status).toBe(429);
  expect((await send(61, `${credential}_other`)).status).toBe(expected);
  // A read through the dual dispatcher spends the same budget as the write path.
  const read = request(app).get('/api/grants/missing');
  if (mode === 'human') read.set('x-test-user', OWNER).set('x-auth-token', credential);
  else read.set('x-test-agent', SEAT).set('x-commonly-agent-token', credential);
  expect((await read).status).toBe(429);
});

// F271: an agent reads no person's id, connection row id, consent record,
// vendor reply or owner status, on a private pod or an open one. People keep
// what they read before, and the vendor reply goes only to whoever is
// answerable for the connection.
describe('what an agent reads of a grant (F271)', () => {
  const OPEN = { _id: POD, type: 'team', publicRead: true, communityListed: true, joinPolicy: 'open', members: [OWNER, MEMBER, SEAT] };
  const asSeat = (url) => request(app).get(url).set('Authorization', 'Bearer cm_agent_x').set('x-test-agent', SEAT);
  const asBot = (url) => request(app).get(url).set('x-test-user', SEAT).set('x-test-bot', '1');
  const trail = (grantId) => ToolCall.listForGrant.mockResolvedValue([
    trailRow({ grantId, credentialOwnerId: MEMBER, vendorStatus: 401, vendorError: 'token expired' }),
    trailRow({ grantId, callId: 'call-2', outcome: 'refused', reason: 'connection_owner_banned', credentialOwnerId: OWNER }),
  ]);
  const hosted = () => RoomGrant.create(grant({
    installationId: 'conn-1', revokedBy: OWNER, revokedAt: new Date(),
    byoConsent: { by: OWNER, at: new Date(), version: 'byo-v1' },
  }));

  beforeEach(() => {
    ToolCall.countsForGrant.mockResolvedValue({ total: 2, ok: 1, refused: 1, pending_approval: 0, failed: 0 });
  });

  describe.each([
    ['a private pod', null],
    ['an open pod', OPEN],
  ])('on %s', (_label, podShape) => {
    beforeEach(() => {
      if (podShape) Pod.findById.mockImplementation(() => ({ select: () => ({ lean: async () => podShape }) }));
    });

    test('the trail gives an agent no credential owner, vendor reply or owner status', async () => {
      const row = await RoomGrant.create(grant());
      trail(row.grantId);
      for (const res of [await asSeat(`/api/grants/${row.grantId}/calls`), await asBot(`/api/grants/${row.grantId}/calls`)]) {
        expect(res.status).toBe(200);
        for (const line of res.body.calls) {
          expect(line).toMatchObject({ credentialOwnerId: null, vendorStatus: null, vendorError: null });
        }
        expect(res.body.calls[1].reason).toBe('connection_unavailable');
        expect(JSON.stringify(res.body)).not.toMatch(/token expired|owner_banned|suspended/);
      }
    });

    test('a grant read and the pod list give an agent no person, connection row or consent', async () => {
      const row = await hosted();
      const reads = [
        (await asSeat(`/api/grants/${row.grantId}`)).body,
        (await asBot(`/api/grants/${row.grantId}`)).body,
        ...(await asBot(`/api/pods/${POD}/grants`)).body.grants,
      ];
      for (const read of reads) {
        expect(read.grantId).toBe(row.grantId);
        expect(read).toMatchObject({ grantedBy: null, revokedBy: null, installationId: null });
        expect(read).not.toHaveProperty('byoConsent');
        expect(JSON.stringify(read)).not.toContain(OWNER);
      }
    });

    test('the credential owner and the granter still read the vendor reply', async () => {
      const row = await RoomGrant.create(grant());
      trail(row.grantId);
      const owner = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', MEMBER);
      expect(owner.body.calls[0]).toMatchObject({ vendorStatus: 401, vendorError: 'token expired' });
      // A person still reads the specific refusal code.
      expect(owner.body.calls[1].reason).toBe('connection_owner_banned');
      const granter = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', OWNER);
      expect(granter.body.calls[0]).toMatchObject({ vendorStatus: 401, vendorError: 'token expired' });
    });
  });

  test("the pod's creator reads the vendor reply too", async () => {
    Pod.findById.mockImplementation(() => ({ select: () => ({ lean: async () => ({ ...OPEN, createdBy: STRANGER, members: [OWNER, MEMBER, SEAT, STRANGER] }) }) }));
    const row = await RoomGrant.create(grant());
    trail(row.grantId);
    const creator = await request(app).get(`/api/grants/${row.grantId}/calls`).set('x-test-user', STRANGER);
    expect(creator.body.calls[0]).toMatchObject({ vendorStatus: 401, vendorError: 'token expired' });
  });

  test('a seat grant gives its own seat no person or connection row either', async () => {
    const row = await RoomGrant.create(grant({ target: { kind: 'seat', id: SEAT }, audience: [SEAT], installationId: 'conn-1' }));
    const read = await asSeat(`/api/grants/${row.grantId}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ grantedBy: null, installationId: null });
  });
});
