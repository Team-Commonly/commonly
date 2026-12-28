/**
 * F775 (ADR-003 amendment): CAP memory belongs to the pod it was written in.
 * Rows 2 (per-pod digests in one poll), 3 (old clients: one pod vs several),
 * 4 (CAP half: no notes where strangers are), 8 (derived entries stay in their
 * pod), 9 (/memory/shared names one pod), 10 (members see a pod's notes, other
 * agents don't), 12 (deleting a pod deletes its notes), 13 (leaving keeps
 * them) and 17 (owner and admin views).
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');
const AgentMemory = require('../../models/AgentMemory');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const PodMemorySearchService = require('../../services/podMemorySearchService');
const { deletePodCascade } = require('../../services/podDeletionService');
const { appendPodNote, scopedEnvelopeRowId, writeScopedEnvelope } = require('../../services/agentMemoryScope');
const { clearOwnerPrivateMemory } = require('../../services/agentMemoryAccountDeletion');
const { hash } = require('../../utils/secret');

const JWT_SECRET = 'test-jwt-secret-for-cap-memory-scope';
const PRIVATE = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };
const AGENT = 'scoped-cap';

jest.setTimeout(90000);

describe('CAP memory is scoped to the pod', () => {
  let app;
  let ana;
  let ben;
  let admin;
  let anaJwt;
  let benJwt;
  let adminJwt;
  let podA;
  let podB;
  let token;

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
    app.use('/api/agent-memory', require('../../routes/agentMemoryView'));
  });
  afterAll(async () => { await closeMongoDb(); });

  const registry = (agentName) => AgentRegistry.create({
    agentName,
    displayName: agentName,
    description: 'scoped memory test agent',
    registry: 'commonly-official',
    verified: true,
    manifest: {
      name: agentName,
      version: '1.0.0',
      capabilities: [{ name: 'memory', description: 'uses memory' }],
      context: { required: ['context:read'] },
      runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });
  const installIn = async (pod, agentName = AGENT, by = anaJwt) => {
    const res = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${by}`)
      .send({ agentName, podId: String(pod._id), scopes: ['context:read'] });
    expect(res.status).toBeLessThan(300);
  };
  const mintToken = async (pod, agentName = AGENT, by = anaJwt) => {
    const res = await request(app).post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
      .set('Authorization', `Bearer ${by}`).send({ label: 'scope test' });
    expect(res.body.token).toMatch(/^cm_agent_/);
    return res.body.token;
  };
  const makePod = (fields = PRIVATE, members = [ana._id, ben._id]) => Pod.create({
    name: `pod ${Math.random().toString(36).slice(2, 7)}`, type: 'team', createdBy: ana._id, members, ...fields,
  });
  const put = (body, tok = token) => request(app).put('/api/agents/runtime/memory')
    .set('Authorization', `Bearer ${tok}`).send(body);
  const get = (podId, tok = token) => request(app)
    .get(`/api/agents/runtime/memory${podId ? `?podId=${podId}` : ''}`)
    .set('Authorization', `Bearer ${tok}`);

  beforeEach(async () => {
    await clearMongoDb();
    ana = await User.create({ username: 'ana', email: 'ana@test.com', password: 'Password123!' });
    ben = await User.create({ username: 'ben', email: 'ben@test.com', password: 'Password123!' });
    admin = await User.create({ username: 'root', email: 'root@test.com', password: 'Password123!', role: 'admin' });
    anaJwt = jwt.sign({ id: String(ana._id) }, JWT_SECRET);
    benJwt = jwt.sign({ id: String(ben._id) }, JWT_SECRET);
    adminJwt = jwt.sign({ id: String(admin._id) }, JWT_SECRET);
    await registry(AGENT);
    podA = await makePod();
    podB = await makePod();
  });

  const inTwoPods = async () => {
    await installIn(podA);
    await installIn(podB);
    token = await mintToken(podA);
  };

  describe('row 2: one poll, each event gets its own pod\'s memory', () => {
    it('a digest for an event in A carries A\'s notes and never B\'s', async () => {
      await inTwoPods();
      expect((await put({ podId: String(podA._id), sections: { long_term: { content: 'alpha-plan-only-in-A' } } })).status).toBe(200);
      expect((await put({ podId: String(podB._id), sections: { long_term: { content: 'bravo-plan-only-in-B' } } })).status).toBe(200);
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, { $set: { revision: 3 } }, { upsert: true });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podB._id, type: 'heartbeat', payload: {} });

      const events = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id, podB._id], limit: 10 });
      const byPod = Object.fromEntries(events.map((event) => [String(event.podId), JSON.stringify(event.payload)]));
      expect(byPod[String(podA._id)]).toContain('alpha-plan-only-in-A');
      expect(byPod[String(podA._id)]).not.toContain('bravo-plan-only-in-B');
      expect(byPod[String(podB._id)]).toContain('bravo-plan-only-in-B');
      expect(byPod[String(podB._id)]).not.toContain('alpha-plan-only-in-A');
    });
  });

  describe('row 3: a client that sends no pod', () => {
    it('in one pod, writes and reads that pod, and says so', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      const write = await put({ sections: { long_term: { content: 'one-pod note' } } });
      expect(write.status).toBe(200);
      expect(write.body.scope).toMatchObject({ kind: 'pod', podId: String(podA._id) });
      const read = await get();
      expect(read.body.scope).toMatchObject({ kind: 'pod', podId: String(podA._id) });
      expect(read.body.sections.long_term.content).toBe('one-pod note');
      expect((await get(String(podA._id))).body.sections.long_term.content).toBe('one-pod note');
    });

    it('in two pods, writes memory only a no-pod read sees, never either pod', async () => {
      await inTwoPods();
      const write = await put({ sections: { long_term: { content: 'no-pod note' } } });
      expect(write.status).toBe(200);
      expect(write.body.scope.kind).toBe('owner');
      expect((await get()).body.sections.long_term.content).toBe('no-pod note');
      for (const pod of [podA, podB]) {
        expect(JSON.stringify((await get(String(pod._id))).body)).not.toContain('no-pod note');
      }
    });

    it('in two pods, a full sync with no pod is kept and read back the same way', async () => {
      await inTwoPods();
      const synced = await request(app).post('/api/agents/runtime/memory/sync').set('Authorization', `Bearer ${token}`)
        .send({ mode: 'full', sections: { long_term: { content: 'no-pod sync' } } });
      expect(synced.status).toBe(200);
      expect((await get()).body.sections.long_term.content).toBe('no-pod sync');
      const again = await request(app).post('/api/agents/runtime/memory/sync').set('Authorization', `Bearer ${token}`)
        .send({ mode: 'full', sections: { long_term: { content: 'no-pod sync' } } });
      expect(again.body.deduped).toBe(true);
    });

    it('refuses a pod the token is not installed in', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      expect((await get(String(podB._id))).status).toBe(403);
      expect((await get('not-a-pod')).status).toBe(400);
    });
  });

  describe('a CAP write in the owner\'s own DM is owner-private (§A1)', () => {
    let anaRoom;
    const SECRET = 'ana-dm-secret';
    beforeEach(async () => {
      await installIn(podA);
      token = await mintToken(podA);
      anaRoom = await Pod.create({ name: 'ana dm', type: 'agent-room', createdBy: ana._id, members: [ana._id] });
      await AgentInstallation.create({
        agentName: AGENT, instanceId: 'default', podId: anaRoom._id, version: '1.0.0', installedBy: ana._id, status: 'active',
      });
    });
    const room = () => String(anaRoom._id);

    it.each([
      ['PUT', () => put({ podId: room(), sections: { long_term: { content: SECRET } } })],
      ['a full sync', () => request(app).post('/api/agents/runtime/memory/sync').set('Authorization', `Bearer ${token}`)
        .send({ podId: room(), mode: 'full', sections: { long_term: { content: SECRET } } })],
      ['a v1 content write', () => put({ podId: room(), content: SECRET })],
    ])('%s there is read in that DM, and never in the remaining pod once the DM is gone', async (_label, write) => {
      const saved = await write();
      expect(saved.status).toBe(200);
      expect(saved.body.scope.kind).toBe('owner');
      expect(JSON.stringify((await get(room())).body)).toContain(SECRET);
      expect(JSON.stringify((await get(String(podA._id))).body)).not.toContain(SECRET);

      await deletePodCascade(room());
      const inA = await get(String(podA._id));
      expect(inA.status).toBe(200);
      expect(inA.body.scope).toMatchObject({ kind: 'pod', podId: String(podA._id) });
      expect(JSON.stringify(inA.body)).not.toContain(SECRET);
      // A no-pod read now resolves to the one pod left, and doesn't carry it either.
      expect(JSON.stringify((await get()).body)).not.toContain(SECRET);
      // The digest an event in that pod carries doesn't either.
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, { $set: { revision: 3 } });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const events = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(JSON.stringify(events.map((event) => event.payload))).not.toContain(SECRET);
    });

    it('a full sync in the DM leaves memory written before pods had memory alone', async () => {
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
        $set: { 'sections.daily': [{ date: '2026-01-01', content: 'legacy-daily' }] },
      }, { upsert: true });
      const synced = await request(app).post('/api/agents/runtime/memory/sync').set('Authorization', `Bearer ${token}`)
        .send({ podId: room(), mode: 'full', sections: { long_term: { content: SECRET } } });
      expect(synced.status).toBe(200);
      const envelope = await AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();
      expect(envelope.sections.daily).toEqual([expect.objectContaining({ content: 'legacy-daily' })]);
    });

    it('a daily patch in the DM is read beside the daily entries held from before pods had memory', async () => {
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
        $set: {
          'sections.daily': [{ date: '2026-12-01', content: 'held-day' }],
          'sections.relationships': [{ otherInstanceId: 'peer-held', notes: 'held-peer' }],
        },
      }, { upsert: true });
      const patched = await request(app).post('/api/agents/runtime/memory/sync').set('Authorization', `Bearer ${token}`)
        .send({ podId: room(), mode: 'patch', sections: {
          daily: [{ date: '2026-12-02', content: 'dm-day' }],
          relationships: [{ otherInstanceId: 'peer-dm', notes: 'dm-peer' }],
        } });
      expect(patched.status).toBe(200);
      expect(patched.body.scope.kind).toBe('owner');
      const read = (await get(room())).body.sections;
      expect(read.daily.map((entry) => entry.date).sort()).toEqual(['2026-12-01', '2026-12-02']);
      expect(read.relationships.map((entry) => entry.otherInstanceId).sort()).toEqual(['peer-dm', 'peer-held']);
    });

    it('the owner\'s memory screen shows it on its own; an admin sees none of it', async () => {
      expect((await put({ podId: room(), sections: { long_term: { content: SECRET } } })).status).toBe(200);
      const owner = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      expect(owner.body.sections.find((section) => section.key === 'owner_dm').notes[0].snippet).toBe(SECRET);
      expect(JSON.stringify(owner.body.fromBefore)).not.toContain(SECRET);
      const byAdmin = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${adminJwt}`);
      expect(JSON.stringify(byAdmin.body)).not.toContain(SECRET);
      const adminEditor = await request(app).get(`/api/agent-memory/${AGENT}/default/editable`).set('Authorization', `Bearer ${adminJwt}`);
      expect(JSON.stringify(adminEditor.body)).not.toContain(SECRET);
    });

    it('the sole owner\'s account deletion clears it', async () => {
      expect((await put({ podId: room(), sections: { long_term: { content: SECRET } } })).status).toBe(200);
      const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
      await deleteAgentNotesFor(String(ana._id));
      const envelope = await AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();
      expect(JSON.stringify(envelope || {})).not.toContain(SECRET);
      expect(JSON.stringify(await PodAsset.find({}).lean())).not.toContain(SECRET);
    });

    describe('review round 5: a CAP driver\'s sections in someone else\'s DM go with that person\'s account', () => {
      let benRoom;
      const BEN_SECRET = 'ben-dm-secret';
      beforeEach(async () => {
        benRoom = await Pod.create({ name: 'ben dm', type: 'agent-room', createdBy: ben._id, members: [ben._id] });
        await AgentInstallation.create({
          agentName: AGENT, instanceId: 'default', podId: benRoom._id, version: '1.0.0', installedBy: ana._id, status: 'active',
        });
      });

      it('the sections row a driver saves in the person\'s agent-room names that person', async () => {
        const saved = await put({ podId: String(benRoom._id), sections: { long_term: { content: BEN_SECRET } } });
        expect(saved.status).toBe(200);
        expect(saved.body.scope.kind).toBe('pod');
        const row = await PodAsset.findOne({ podId: benRoom._id, 'note.kind': 'envelope' }).lean();
        expect(String(row.note.dmPersonId)).toBe(String(ben._id));

        const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
        await deleteAgentNotesFor(String(ben._id));
        expect(JSON.stringify(await PodAsset.find({}).lean())).not.toContain(BEN_SECRET);
      });

      it('account deletion removes a sections row saved there before rows named the person, and keeps a shared room\'s', async () => {
        // A row written before the envelope carried the person.
        await writeScopedEnvelope({ agentName: AGENT, instanceId: 'default' }, String(benRoom._id),
          { 'sections.long_term': { content: BEN_SECRET } }, { via: 'test' });
        await PodAsset.updateOne({ podId: benRoom._id, 'note.kind': 'envelope' }, { $unset: { 'note.dmPersonId': '' } });
        // An agent-room with two people isn't Ben's alone: its rows stay.
        const shared = await Pod.create({ name: 'shared room', type: 'agent-room', createdBy: ben._id, members: [ben._id, ana._id] });
        await writeScopedEnvelope({ agentName: AGENT, instanceId: 'default' }, String(shared._id),
          { 'sections.long_term': { content: 'shared-room-sections' } }, { via: 'test' });

        const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
        await deleteAgentNotesFor(String(ben._id));
        const left = JSON.stringify(await PodAsset.find({}).lean());
        expect(left).not.toContain(BEN_SECRET);
        expect(left).toContain('shared-room-sections');
      });
    });
  });

  describe('storage keys', () => {
    it('concurrent first writes of a pod\'s sections leave one row, without the unique index built', async () => {
      // A fresh database (or one where the index build lags or failed) has only `_id`.
      const unique = (await PodAsset.collection.indexes()).find((index) => index.unique
        && index.partialFilterExpression?.['note.kind'] === 'envelope');
      if (unique) await PodAsset.collection.dropIndex(unique.name);
      const identity = { agentName: AGENT, instanceId: 'default' };
      // Many pods at once, so first writes really do overlap.
      const pods = await Promise.all(Array.from({ length: 12 }, () => makePod()));
      await Promise.all(pods.flatMap((pod) => Array.from({ length: 16 }, (_, i) => writeScopedEnvelope(
        identity, String(pod._id), { 'sections.long_term': { content: `w${i}` } }, { via: 'test' },
      ))));
      const rows = await PodAsset.aggregate([
        { $match: { type: 'agent-note', 'note.kind': 'envelope' } },
        { $group: { _id: '$podId', n: { $sum: 1 } } },
      ]);
      expect(rows).toHaveLength(12);
      expect(rows.filter((row) => row.n !== 1)).toEqual([]);
    });

    it('a pod\'s sections row has the id its pod and identity give it, so every writer upserts the same `_id`', async () => {
      const identity = { agentName: AGENT, instanceId: 'default' };
      await writeScopedEnvelope(identity, String(podA._id), { 'sections.long_term': { content: 'a' } }, { via: 'test' });
      const row = await PodAsset.findOne({ type: 'agent-note', 'note.kind': 'envelope', podId: podA._id }).lean();
      expect(String(row._id)).toBe(String(scopedEnvelopeRowId(identity, String(podA._id))));
      expect(String(scopedEnvelopeRowId(identity, String(podB._id)))).not.toBe(String(row._id));
      expect(String(scopedEnvelopeRowId({ agentName: 'other', instanceId: 'default' }, String(podA._id)))).not.toBe(String(row._id));
      // Name casing and a missing instance read as the same identity, as everywhere else.
      expect(String(scopedEnvelopeRowId({ agentName: AGENT.toUpperCase(), instanceId: '' }, String(podA._id)))).toBe(String(row._id));
    });

    it('a pod\'s sections row and a placed note\'s key are each unique, on partial indexes', async () => {
      await PodAsset.createIndexes();
      const indexes = await PodAsset.collection.indexes();
      const find = (key) => indexes.find((index) => JSON.stringify(index.key) === JSON.stringify(key));
      expect(find({ podId: 1, 'metadata.agentName': 1, 'metadata.instanceId': 1 })).toMatchObject({
        unique: true, partialFilterExpression: { type: 'agent-note', 'note.kind': 'envelope' },
      });
      expect(find({ 'note.placementKey': 1 })).toMatchObject({
        unique: true, partialFilterExpression: { type: 'agent-note', 'note.placementKey': { $exists: true } },
      });
    });
  });

  describe('row 4 (CAP half): no notes in a pod strangers can read', () => {
    it.each([
      ['public', { publicRead: true }],
      ['listed', { publicRead: true, communityListed: true }],
    ])('in a %s pod only soul and runtime_meta are kept', async (_label, fields) => {
      const open = await makePod({ ...PRIVATE, ...fields, joinPolicy: 'open' });
      await installIn(open);
      token = await mintToken(open);
      const refused = await put({ podId: String(open._id), sections: { long_term: { content: 'should not land' } } });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('memory_off_in_pod');
      const soul = await put({ podId: String(open._id), sections: { soul: { content: 'who I am' } } });
      expect(soul.status).toBe(200);
      const read = await get(String(open._id));
      expect(read.body.scope.kind).toBe('none');
      expect(Object.keys(read.body.sections || {})).toEqual(['soul']);
      expect(await PodAsset.countDocuments({ type: 'agent-note' })).toBe(0);
    });

    it('the runtime context read in a public pod returns none of the agent\'s notes', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      // Saved while the pod was private: a note and the pod's sections row.
      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' },
        podId: String(podA._id),
        content: 'SECRET-context-note',
        cause: { kind: 'owner', userId: String(ana._id) },
        runtime: 'native',
        via: 'test',
      });
      const saved = await put({ podId: String(podA._id), sections: { long_term: { content: 'SECRET-context-sections' } } });
      expect(saved.status).toBe(200);
      expect(await PodAsset.countDocuments({ podId: podA._id, type: 'agent-note' })).toBeGreaterThanOrEqual(2);

      await Pod.updateOne({ _id: podA._id }, { $set: { publicRead: true, communityListed: true, joinPolicy: 'open' } });
      const botUser = await User.findOne({ 'botMetadata.agentName': AGENT }).lean();
      expect(botUser).toBeTruthy();
      // The /bot route takes the agent's cm_ user API token.
      const bearer = 'cm_context_read_test_bearer_0001';
      await User.updateOne({ _id: botUser._id }, { $set: { apiTokenHash: hash(bearer), apiTokenScopes: ['agent:context:read'] } });

      const reads = [
        await request(app).get(`/api/agents/runtime/pods/${podA._id}/context?skillMode=none`)
          .set('Authorization', `Bearer ${token}`),
        await request(app).get(`/api/agents/runtime/bot/pods/${podA._id}/context?skillMode=none&agentName=${AGENT}`)
          .set('Authorization', `Bearer ${bearer}`),
      ];
      expect(reads.map((res) => res.status)).toEqual([200, 200]);
      // Both routes, side by side, so a leak names which one.
      expect(reads.map((res) => ({
        notes: (res.body.assets || []).filter((asset) => asset.type === 'agent-note').length,
        leaked: /SECRET-context-(note|sections)/.test(JSON.stringify(res.body)),
      }))).toEqual([{ notes: 0, leaked: false }, { notes: 0, leaked: false }]);
    });
  });

  describe('row 8: derived entries stay in their pod', () => {
    it('a cycle logged in A is read in A, not in B', async () => {
      await inTwoPods();
      expect((await put({ podId: String(podA._id), sections: { cycles: { append: { content: 'cycle-in-A' } } } })).status).toBe(200);
      expect((await put({ podId: String(podB._id), sections: { cycles: { append: { content: 'cycle-in-B' } } } })).status).toBe(200);
      const inA = JSON.stringify((await get(String(podA._id))).body);
      expect(inA).toContain('cycle-in-A');
      expect(inA).not.toContain('cycle-in-B');
    });

    it('an exchange record reaches only the pod it happened in; a podless cycle from a multi-pod agent reaches no pod', async () => {
      await inTwoPods();
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
        $set: {
          'sections.system_exchanges': {
            visibility: 'private',
            entries: [{
              ts: new Date(), kind: 'task-completed', surfacePodId: String(podA._id), surfaceLabel: 'team:A', peers: [], takeaway: 'exchange-in-A',
            }],
          },
          'sections.cycles': { entries: [{ ts: new Date(), content: 'podless-cycle' }] },
        },
      }, { upsert: true });
      const inA = JSON.stringify((await get(String(podA._id))).body);
      const inB = JSON.stringify((await get(String(podB._id))).body);
      expect(inA).toContain('exchange-in-A');
      expect(inB).not.toContain('exchange-in-A');
      expect(inA).not.toContain('podless-cycle');
      expect(inB).not.toContain('podless-cycle');
    });
  });

  describe('row 9: /memory/shared reads one named pod', () => {
    it('another agent sees pod-visible memory from the pod they share, not from another', async () => {
      await inTwoPods();
      await registry('peer');
      await installIn(podA, 'peer');
      const peerToken = await mintToken(podA, 'peer');
      await put({ podId: String(podA._id), sections: { shared: { content: 'shared-in-A', visibility: 'pod' } } });
      await put({ podId: String(podB._id), sections: { shared: { content: 'shared-in-B', visibility: 'pod' } } });
      const fromA = await request(app).get(`/api/agents/runtime/memory/shared/${AGENT}?podId=${podA._id}`)
        .set('Authorization', `Bearer ${peerToken}`);
      expect(fromA.status).toBe(200);
      expect(fromA.body.sections.shared.content).toBe('shared-in-A');
      expect(JSON.stringify(fromA.body)).not.toContain('shared-in-B');
      // The peer's token isn't installed in B, so it can't name B.
      const fromB = await request(app).get(`/api/agents/runtime/memory/shared/${AGENT}?podId=${podB._id}`)
        .set('Authorization', `Bearer ${peerToken}`);
      expect(fromB.status).toBe(403);
    });
  });

  describe('row 10: a pod\'s members read its notes; other agents do not', () => {
    it('search and by-id agree for a member, another agent sees nothing, a non-member is refused', async () => {
      await installIn(podA);
      const { id } = await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' },
        podId: String(podA._id),
        content: 'zebra migration notes',
        cause: { kind: 'owner', userId: String(ana._id) },
        runtime: 'native',
        via: 'test',
      });
      const found = await PodMemorySearchService.searchPodMemory({ podId: String(podA._id), userId: String(ben._id), query: 'zebra' });
      expect(found.results.map((hit) => String(hit.assetId || hit._id || hit.id))).toContain(id);
      const excerpt = await PodMemorySearchService.getAssetExcerpt({ podId: String(podA._id), userId: String(ben._id), assetId: id });
      expect(JSON.stringify(excerpt)).toContain('zebra');

      const other = await PodMemorySearchService.searchPodMemory({
        podId: String(podA._id), userId: String(ben._id), query: 'zebra', agentContext: { agentName: 'someone-else' },
      });
      expect(other.results).toHaveLength(0);

      const stranger = await User.create({ username: 'cy', email: 'cy@test.com', password: 'Password123!' });
      await expect(PodMemorySearchService.searchPodMemory({ podId: String(podA._id), userId: String(stranger._id), query: 'zebra' }))
        .rejects.toMatchObject({ status: 403 });
    });
  });

  describe('rows 12 and 13: a pod\'s notes go with the pod, and stay when the agent leaves', () => {
    const noteIn = (pod) => appendPodNote({
      identity: { agentName: AGENT, instanceId: 'default' },
      podId: String(pod._id),
      content: `note in ${pod.name}`,
      cause: { kind: 'owner', userId: String(ana._id) },
      runtime: 'native',
      via: 'test',
    });

    it('row 12: deleting the pod deletes its notes and leaves other pods\' alone', async () => {
      await inTwoPods();
      await noteIn(podA);
      await noteIn(podB);
      await deletePodCascade(String(podA._id));
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podA._id })).toBe(0);
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podB._id })).toBe(1);
    });

    it('row 13: a member who leaves keeps their notes in the pod, with them as the source', async () => {
      await inTwoPods();
      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(podA._id), content: 'ben said this',
        cause: { kind: 'person', userId: String(ben._id) }, runtime: 'native', via: 'test',
      });
      await Pod.updateOne({ _id: podA._id }, { $pull: { members: ben._id } });
      const row = await PodAsset.findOne({ type: 'agent-note', content: 'ben said this' }).lean();
      expect(String(row.note.causedBy)).toBe(String(ben._id));
      expect(row.note.causedByKind).toBe('person');
    });

    it('row 13: the agent leaving keeps the notes, and the owner sees them under a pod it left', async () => {
      await inTwoPods();
      await noteIn(podA);
      await AgentInstallation.updateMany({ agentName: AGENT, podId: podA._id }, { $set: { status: 'uninstalled' } });
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podA._id })).toBe(1);
      const view = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      expect(view.status).toBe(200);
      const left = view.body.podNotes.find((row) => row.podId === String(podA._id));
      expect(left).toMatchObject({ installed: false, total: 1, canDelete: true });
    });
  });

  describe('row 17: owner and admin views', () => {
    let noteId;
    beforeEach(async () => {
      await inTwoPods();
      ({ id: noteId } = await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' },
        podId: String(podA._id),
        content: 'owner-visible pod note',
        cause: { kind: 'owner', userId: String(ana._id) },
        runtime: 'native',
        via: 'test',
      }));
      await put({ podId: String(podA._id), sections: { soul: { content: 'soul text' } } });
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
        $set: { 'sections.long_term': { content: '# Held\nfrom before pods', visibility: 'private' } },
      });
    });

    it('the owner reads a pod\'s notes in a pod they are in, and held memory', async () => {
      const view = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      expect(view.status).toBe(200);
      expect(view.body.viewerRole).toBe('owner');
      const inA = view.body.podNotes.find((row) => row.podId === String(podA._id));
      expect(inA.notes.map((note) => note.text)).toEqual(['owner-visible pod note']);
      expect(JSON.stringify(view.body.fromBefore)).toContain('from before pods');
    });

    it('the owner sees only a count for a pod they are not in', async () => {
      await Pod.updateOne({ _id: podA._id }, { $pull: { members: ana._id } });
      const view = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      const inA = view.body.podNotes.find((row) => row.podId === String(podA._id));
      expect(inA.total).toBe(1);
      expect(inA.notes).toBeUndefined();
      expect(JSON.stringify(view.body)).not.toContain('owner-visible pod note');
    });

    it('an admin who is in no pod sees soul and counts, never note text or held memory', async () => {
      const view = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${adminJwt}`);
      expect(view.status).toBe(200);
      expect(view.body.viewerRole).toBe('admin');
      expect(view.body.sections.map((section) => section.key)).toEqual(['soul']);
      const inA = view.body.podNotes.find((row) => row.podId === String(podA._id));
      expect(inA).toMatchObject({ total: 1, name: null, canDelete: false });
      const text = JSON.stringify(view.body);
      expect(text).not.toContain('owner-visible pod note');
      expect(text).not.toContain('from before pods');

      // An admin who is a member of the pod reads its notes like any member.
      await Pod.updateOne({ _id: podA._id }, { $push: { members: admin._id } });
      const member = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${adminJwt}`);
      const memberRow = member.body.podNotes.find((row) => row.podId === String(podA._id));
      expect(memberRow.notes.map((note) => note.text)).toEqual(['owner-visible pod note']);
      expect(memberRow.canDelete).toBe(false);
    });

    it('only the owner deletes: one note, or every note in a pod', async () => {
      const byAdmin = await request(app).delete(`/api/agent-memory/${AGENT}/default/notes/${noteId}`)
        .set('Authorization', `Bearer ${adminJwt}`);
      expect(byAdmin.status).toBe(403);
      const byBen = await request(app).delete(`/api/agent-memory/${AGENT}/default/notes/${noteId}`)
        .set('Authorization', `Bearer ${benJwt}`);
      expect(byBen.status).toBe(403);
      const byOwner = await request(app).delete(`/api/agent-memory/${AGENT}/default/notes/${noteId}`)
        .set('Authorization', `Bearer ${anaJwt}`);
      expect(byOwner.status).toBe(200);
      expect(await PodAsset.countDocuments({ _id: noteId })).toBe(0);

      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(podB._id), content: 'b1',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      // Every note in a pod: refused to an admin and to a member who isn't the owner.
      for (const by of [adminJwt, benJwt]) {
        // eslint-disable-next-line no-await-in-loop
        const refused = await request(app).delete(`/api/agent-memory/${AGENT}/default/pods/${podB._id}/notes`)
          .set('Authorization', `Bearer ${by}`);
        expect(refused.status).toBe(403);
      }
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podB._id })).toBe(1);
      const all = await request(app).delete(`/api/agent-memory/${AGENT}/default/pods/${podB._id}/notes`)
        .set('Authorization', `Bearer ${anaJwt}`);
      expect(all.status).toBe(200);
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podB._id })).toBe(0);
      expect((await request(app).delete(`/api/agent-memory/${AGENT}/default/notes/${new mongoose.Types.ObjectId()}`)
        .set('Authorization', `Bearer ${anaJwt}`)).status).toBe(404);
    });
  });

  describe('review round: who reads a pod\'s notes', () => {
    const zebraNote = async (identity = { agentName: AGENT, instanceId: 'default' }, content = 'zebra migration notes') => (
      appendPodNote({
        identity, podId: String(podA._id), content, cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      })
    );

    it('a bot holding a user token reads only its own agent notes, by search and by id; a person reads all', async () => {
      await installIn(podA);
      const { id } = await zebraNote();
      const botUser = await User.create({
        username: 'other-bot', email: 'other-bot@test.com', password: 'Password123!', isBot: true,
        botMetadata: { agentName: 'other-bot', instanceId: 'default' },
      });
      await Pod.updateOne({ _id: podA._id }, { $push: { members: botUser._id } });
      const botCaller = { username: 'other-bot', botMetadata: { agentName: 'other-bot', instanceId: 'default' } };
      const asBot = { podId: String(podA._id), userId: String(botUser._id), botCaller };

      expect((await PodMemorySearchService.searchPodMemory({ ...asBot, query: 'zebra' })).results).toHaveLength(0);
      expect((await PodMemorySearchService.searchPodMemory({ ...asBot, query: 'zebra', types: ['agent-note'] })).results).toHaveLength(0);
      await expect(PodMemorySearchService.getAssetExcerpt({ ...asBot, assetId: id })).rejects.toMatchObject({ status: 404 });

      const own = await zebraNote({ agentName: 'other-bot', instanceId: 'default' }, 'yak shaving plan');
      const ownHits = await PodMemorySearchService.searchPodMemory({ ...asBot, query: 'yak' });
      expect(ownHits.results.map((hit) => hit.assetId)).toEqual([own.id]);
      expect((await PodMemorySearchService.getAssetExcerpt({ ...asBot, assetId: own.id })).assetId).toBe(own.id);

      // A bot with no agent name reads no agent's notes.
      const nameless = { ...asBot, botCaller: { username: 'other-bot', botMetadata: {} } };
      expect((await PodMemorySearchService.searchPodMemory({ ...nameless, query: 'yak' })).results).toHaveLength(0);
      await expect(PodMemorySearchService.getAssetExcerpt({ ...nameless, assetId: own.id })).rejects.toMatchObject({ status: 404 });

      const human = await PodMemorySearchService.searchPodMemory({ podId: String(podA._id), userId: String(ben._id), query: 'zebra' });
      expect(human.results.map((hit) => hit.assetId)).toEqual([id]);
    });

    it('while a pod is public or listed its notes are hidden from search, excerpts and the memory screen, and come back when it is private', async () => {
      await installIn(podA);
      const { id } = await zebraNote();
      const asBen = { podId: String(podA._id), userId: String(ben._id) };
      const ownerRow = async () => (await request(app).get(`/api/agent-memory/${AGENT}/default`)
        .set('Authorization', `Bearer ${anaJwt}`)).body.podNotes.find((row) => row.podId === String(podA._id));

      await Pod.updateOne({ _id: podA._id }, { $set: { publicRead: true, communityListed: true, joinPolicy: 'open' } });
      expect((await PodMemorySearchService.searchPodMemory({ ...asBen, query: 'zebra' })).results).toHaveLength(0);
      expect((await PodMemorySearchService.searchPodMemory({ ...asBen, query: 'zebra', types: ['agent-note'] })).results).toHaveLength(0);
      await expect(PodMemorySearchService.getAssetExcerpt({ ...asBen, assetId: id })).rejects.toMatchObject({ status: 404 });
      const hidden = await ownerRow();
      expect(hidden).toMatchObject({ total: 1 });
      expect(hidden.notes).toBeUndefined();
      expect(await PodAsset.countDocuments({ _id: id })).toBe(1);

      await Pod.updateOne({ _id: podA._id }, { $set: PRIVATE });
      expect((await PodMemorySearchService.searchPodMemory({ ...asBen, query: 'zebra' })).results.map((hit) => hit.assetId)).toEqual([id]);
      expect((await PodMemorySearchService.getAssetExcerpt({ ...asBen, assetId: id })).assetId).toBe(id);
      expect((await ownerRow()).notes.map((note) => note.text)).toEqual(['zebra migration notes']);
    });
  });

  describe('review round: the memory screen counts and shows a pod\'s saved sections', () => {
    const view = (jwtToken = anaJwt) => request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${jwtToken}`);

    it('noteCount counts pod notes for the owner and an admin; totalEntries is unchanged', async () => {
      await inTwoPods();
      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(podA._id), content: 'one pod note',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      const owner = await view();
      expect(owner.body.totalEntries).toBe(0);
      expect(owner.body.noteCount).toBe(1);
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, { $set: { 'sections.owner_notes': {
        visibility: 'private',
        entries: [
          { id: 'o1', ts: new Date(), content: 'owner note', status: 'current', via: 'native-tool' },
          { id: 'o2', ts: new Date(), content: 'placed note', status: 'current', via: 'placement' },
        ],
      } } }, { upsert: true });
      expect((await view()).body.noteCount).toBe(3);
      expect((await view(adminJwt)).body.noteCount).toBe(1);
    });

    it('a pod holding only a driver\'s sections is listed with them, and Delete all removes them and says so', async () => {
      await inTwoPods();
      expect((await put({ podId: String(podB._id), sections: {
        long_term: { content: '# Launch plan\nship on friday' },
        daily: [{ date: '2026-12-01', content: 'standup notes' }],
      } })).status).toBe(200);
      const row = (await view()).body.podNotes.find((entry) => entry.podId === String(podB._id));
      expect(row).toMatchObject({ total: 0, sections: true, canDelete: true });
      expect(row.sectionSnippets.join('\n')).toContain('Launch plan');
      expect(row.sectionSnippets.join('\n')).toContain('2026-12-01');
      expect(row.sectionSnippets.length).toBeLessThanOrEqual(10);

      // A pod the owner isn't in: the sections are counted, never shown.
      await Pod.updateOne({ _id: podB._id }, { $pull: { members: ana._id } });
      const outside = (await view()).body.podNotes.find((entry) => entry.podId === String(podB._id));
      expect(outside).toMatchObject({ sections: true, total: 0 });
      expect(outside.sectionSnippets).toBeUndefined();
      expect(JSON.stringify((await view()).body)).not.toContain('ship on friday');

      const all = await request(app).delete(`/api/agent-memory/${AGENT}/default/pods/${podB._id}/notes`)
        .set('Authorization', `Bearer ${anaJwt}`);
      expect(all.status).toBe(200);
      expect(all.body).toMatchObject({ ok: true, deleted: 1, notes: 0, sections: true });
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podB._id })).toBe(0);
      expect((await view()).body.podNotes.find((entry) => entry.podId === String(podB._id))).toBeUndefined();
    });
  });

  describe('review round: CAP writes', () => {
    const sync = (body, tok = token) => request(app).post('/api/agents/runtime/memory/sync')
      .set('Authorization', `Bearer ${tok}`).send(body);

    it('a cycle naming a public pod only inside the append is refused there and stored nowhere; a private pod stores it', async () => {
      await installIn(podA);
      const open = await makePod({ ...PRIVATE, publicRead: true, joinPolicy: 'open' });
      await installIn(open);
      token = await mintToken(podA);
      const append = (content, pod) => ({ cycles: { append: { content, podId: String(pod._id) } } });
      const refused = await sync({ mode: 'patch', sections: append('cycle-in-public', open) });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('memory_off_in_pod');
      const refusedPut = await put({ sections: append('cycle-in-public', open) });
      expect(refusedPut.status).toBe(409);
      expect(JSON.stringify(await AgentMemory.find({}).lean())).not.toContain('cycle-in-public');

      const kept = await sync({ mode: 'patch', sections: append('cycle-in-A', podA) });
      expect(kept.status).toBe(200);
      expect(kept.body.scope).toMatchObject({ kind: 'pod', podId: String(podA._id) });
      const envelope = await AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();
      expect(envelope.sections.cycles.entries.map((entry) => [entry.content, String(entry.podId)]))
        .toEqual([['cycle-in-A', String(podA._id)]]);
    });

    it.each([
      ['PUT', (body) => put(body)],
      ['a patch sync', (body) => sync({ mode: 'patch', ...body })],
    ])('%s: a mixed write naming its cycle\'s pod only inside the append stores the cycle in that pod, not the one install pod', async (_label, write) => {
      await installIn(podA);
      token = await mintToken(podA);
      const bot = await User.findOne({ 'botMetadata.agentName': AGENT }).lean();
      expect(bot).toBeTruthy();
      // An agent-admin pod: authorized by membership, with no installation, so a no-pod write still resolves to A.
      const adminPod = await Pod.create({ name: 'admin room', type: 'agent-admin', createdBy: ana._id, members: [ana._id, bot._id], ...PRIVATE });
      const res = await write({ sections: {
        soul: { content: 'who I am' },
        long_term: { content: 'plan for A' },
        cycles: { append: { content: 'cycle-for-admin-pod', podId: String(adminPod._id) } },
      } });
      expect(res.status).toBe(200);
      const envelope = await AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();
      expect(envelope.sections.cycles.entries.map((entry) => [entry.content, String(entry.podId)]))
        .toEqual([['cycle-for-admin-pod', String(adminPod._id)]]);
      expect(JSON.stringify((await get(String(podA._id))).body)).not.toContain('cycle-for-admin-pod');
    });

    it.each([
      ['PUT', (body) => put(body)],
      ['a patch sync', (body) => sync({ mode: 'patch', ...body })],
    ])('%s: podId and the append\'s podId naming two pods is refused and saves nothing; the same pod in both is saved', async (_label, write) => {
      await inTwoPods();
      const body = (cyclePod) => ({
        podId: String(podA._id),
        sections: {
          soul: { content: 'who I am' },
          long_term: { content: 'plan for A' },
          cycles: { append: { content: 'one pod only', podId: cyclePod } },
        },
      });
      const refused = await write(body(String(podB._id)));
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('cycle_pod_mismatch');
      expect(await AgentMemory.countDocuments({})).toBe(0);
      expect(await PodAsset.countDocuments({ type: 'agent-note' })).toBe(0);

      expect((await write(body(String(podA._id).toUpperCase()))).status).toBe(200);
      const envelope = await AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();
      expect(envelope.sections.cycles.entries.map((entry) => [entry.content, String(entry.podId)]))
        .toEqual([['one pod only', String(podA._id)]]);
    });

    it('a same-day replay of a mixed sync writes soul again after a PUT changed it; an untouched replay is deduped', async () => {
      await inTwoPods();
      const body = { mode: 'patch', podId: String(podA._id), sections: { soul: { content: 'S1' }, long_term: { content: 'L' } } };
      expect((await sync(body)).status).toBe(200);
      expect((await sync(body)).body.deduped).toBe(true);
      expect((await put({ sections: { soul: { content: 'S2' } } })).status).toBe(200);
      const replay = await sync(body);
      expect(replay.status).toBe(200);
      expect(replay.body.deduped).toBeUndefined();
      const read = await get(String(podA._id));
      expect(read.body.sections.soul.content).toBe('S1');
      expect(read.body.sections.long_term.content).toBe('L');
    });

    it('a full sync carrying only soul replaces the pod\'s own sections', async () => {
      await inTwoPods();
      expect((await sync({ mode: 'patch', podId: String(podA._id), sections: { long_term: { content: 'old plan' } } })).status).toBe(200);
      expect((await sync({ mode: 'full', podId: String(podA._id), sections: { soul: { content: 'who I am' } } })).status).toBe(200);
      const read = await get(String(podA._id));
      expect(read.body.sections.long_term).toBeUndefined();
      expect(read.body.content).toBe('');
      expect(read.body.sections.soul.content).toBe('who I am');
    });

    it('a sole pod reads held daily entries and relationships beside its own; the pod\'s own wins a key both hold', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      await AgentMemory.create({ agentName: AGENT, instanceId: 'default', sections: {
        daily: [{ date: '2026-12-01', content: 'held day' }],
        relationships: [{ otherInstanceId: 'held-peer', notes: 'held' }],
      } });
      expect((await sync({ mode: 'patch', podId: String(podA._id), sections: {
        daily: [{ date: '2026-12-02', content: 'pod day' }],
        relationships: [{ otherInstanceId: 'pod-peer', notes: 'pod' }],
      } })).status).toBe(200);
      const read = await get(String(podA._id));
      expect(read.body.sections.daily.map((entry) => [entry.date, entry.content]).sort())
        .toEqual([['2026-12-01', 'held day'], ['2026-12-02', 'pod day']]);
      expect(read.body.sections.relationships.map((entry) => entry.otherInstanceId).sort()).toEqual(['held-peer', 'pod-peer']);
      expect((await sync({ mode: 'patch', podId: String(podA._id), sections: {
        daily: [{ date: '2026-12-01', content: 'pod rewrite' }],
      } })).status).toBe(200);
      const daily = (await get(String(podA._id))).body.sections.daily;
      expect(daily.filter((entry) => entry.date === '2026-12-01').map((entry) => entry.content)).toEqual(['pod rewrite']);
    });

    it('the refusal in a public pod says nothing was saved, and saves nothing', async () => {
      const open = await makePod({ ...PRIVATE, publicRead: true, joinPolicy: 'open' });
      await installIn(open);
      token = await mintToken(open);
      const refused = await put({ podId: String(open._id), sections: { soul: { content: 'new soul' }, long_term: { content: 'x' } } });
      expect(refused.status).toBe(409);
      expect(refused.body.message).toMatch(/Nothing was saved/);
      expect(refused.body.message).not.toMatch(/accepted/);
      expect(refused.body.scope.reason).toBe('pod_public_or_listed');
      expect(await AgentMemory.findOne({ agentName: AGENT }).lean()).toBeNull();
    });
  });

  describe('review round: held memory and digests', () => {
    it('a pod left as the only one, while the agent ran in another, doesn\'t read held memory', async () => {
      await installIn(podB);
      token = await mintToken(podB);
      // eslint-disable-next-line global-require
      const AgentRun = require('../../models/AgentRun');
      await AgentRun.create({ podId: podA._id, agentName: AGENT, instanceId: 'default', trigger: 'mention', status: 'succeeded' });
      await AgentMemory.create({
        agentName: AGENT, instanceId: 'default', content: 'LEGACY-A', revision: 2,
        sections: { long_term: { content: 'LEGACY-A', visibility: 'private' } },
      });
      expect(JSON.stringify((await get(String(podB._id))).body)).not.toContain('LEGACY-A');
      expect(JSON.stringify((await get()).body)).not.toContain('LEGACY-A');
      await AgentEventService.enqueue({ agentName: AGENT, podId: podB._id, type: 'heartbeat', payload: {} });
      const events = await AgentEventService.list({ agentName: AGENT, podIds: [podB._id], limit: 5 });
      expect(JSON.stringify(events.map((event) => event.payload))).not.toContain('LEGACY-A');

      // Without that run the one pod reads it, as before.
      await AgentRun.deleteMany({});
      expect(JSON.stringify((await get(String(podB._id))).body)).toContain('LEGACY-A');
    });

    it('acking an event in one pod doesn\'t mark another pod\'s new exchanges as seen', async () => {
      await inTwoPods();
      const exchange = (pod, takeaway, ago) => ({
        ts: new Date(Date.now() - ago), kind: 'task-completed', surfacePodId: String(pod._id), surfaceLabel: 'team', peers: [], takeaway,
      });
      await AgentMemory.create({
        agentName: AGENT, instanceId: 'default', revision: 2, lastSeenRevision: 0,
        // Newest first, as appendSystemExchange stores them.
        sections: { system_exchanges: { visibility: 'private', entries: [exchange(podB, 'exchange-B2', 0), exchange(podA, 'exchange-A1', 1000)] } },
      });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const [inA] = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(JSON.stringify(inA.payload.memoryDigest || [])).toContain('exchange-A1');
      expect(await AgentEventService.acknowledge(inA._id, AGENT, 'default')).toBeTruthy();

      await AgentEventService.enqueue({ agentName: AGENT, podId: podB._id, type: 'heartbeat', payload: {} });
      const [inB] = await AgentEventService.list({ agentName: AGENT, podIds: [podB._id], limit: 5 });
      expect(JSON.stringify(inB.payload.memoryDigest || [])).toContain('exchange-B2');
      expect(await AgentEventService.acknowledge(inB._id, AGENT, 'default')).toBeTruthy();

      // Both pods have seen revision 2 now: a later event in A carries no new exchanges.
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const [later] = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(later.payload.memoryDigest).toBeUndefined();
      expect((await AgentMemory.findOne({ agentName: AGENT }).lean()).lastSeenRevision).toBe(2);
    });

    it('a claim whose scoped digest lookup failed doesn\'t advance the pod\'s checkpoint on ack; a later claim delivers the exchanges', async () => {
      await inTwoPods();
      await AgentMemory.create({
        agentName: AGENT, instanceId: 'default', revision: 2, lastSeenRevision: 0,
        sections: { system_exchanges: { visibility: 'private', entries: [{
          ts: new Date(), kind: 'task-completed', surfacePodId: String(podA._id), surfaceLabel: 'team', peers: [], takeaway: 'exchange-A-undelivered',
        }] } },
      });
      // eslint-disable-next-line global-require
      const scopeModule = require('../../services/agentMemoryScope');
      const failing = jest.spyOn(scopeModule, 'digestSnapshotFor').mockRejectedValueOnce(new Error('lookup down'));
      try {
        await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
        const [failed] = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
        expect(failing).toHaveBeenCalled();
        expect(JSON.stringify(failed.payload.memoryDigest || [])).not.toContain('exchange-A-undelivered');
        expect(await AgentEventService.acknowledge(failed._id, AGENT, 'default')).toBeTruthy();
      } finally {
        failing.mockRestore();
      }
      const afterAck = await AgentMemory.findOne({ agentName: AGENT }).lean();
      expect(afterAck.lastSeenRevisionByPod?.[String(podA._id)]).toBeUndefined();

      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const [later] = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(JSON.stringify(later.payload.memoryDigest || [])).toContain('exchange-A-undelivered');
    });
  });

  describe('review round 4', () => {
    const sync = (body, tok = token) => request(app).post('/api/agents/runtime/memory/sync')
      .set('Authorization', `Bearer ${tok}`).send(body);
    const closing = async (pod) => {
      const fresh = await Pod.findById(pod._id).lean();
      await Pod.collection.updateOne({ _id: pod._id }, { $set: { 'soloCheck.closing': new Date(), 'soloCheck.version': fresh.__v } });
    };
    const envelope = () => AgentMemory.findOne({ agentName: AGENT, instanceId: 'default' }).lean();

    it('a mixed write to a closing pod is refused with 409 and stores neither its soul nor its cycle', async () => {
      await inTwoPods();
      await closing(podA);
      const res = await put({
        podId: String(podA._id),
        sections: { soul: { content: 'soul-not-stored' }, long_term: { content: 'lt' }, cycles: { append: { content: 'cycle-not-stored' } } },
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_closing');
      expect(JSON.stringify(await envelope() || {})).not.toMatch(/soul-not-stored|cycle-not-stored/);
    });

    it('a mixed sync to a closing pod is refused with 409 and appends no cycle', async () => {
      await inTwoPods();
      await closing(podA);
      const res = await sync({
        podId: String(podA._id), mode: 'patch',
        sections: { soul: { content: 'soul-not-stored' }, long_term: { content: 'lt' }, cycles: { append: { content: 'cycle-not-stored' } } },
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('pod_closing');
      expect(JSON.stringify(await envelope() || {})).not.toMatch(/soul-not-stored|cycle-not-stored/);
    });

    it('the same words logged in two pods are two cycles, each sent once', async () => {
      await inTwoPods();
      const body = (pod) => ({
        podId: String(pod._id), mode: 'patch', sections: { long_term: { content: 'same' }, cycles: { append: { content: 'nothing new' } } },
      });
      const timed = (pod) => ({
        podId: String(pod._id), mode: 'patch', sections: { cycles: { append: { content: 'timed', ts: '2026-08-04T10:00:00.000Z' } } },
      });
      expect((await sync(body(podA))).body.deduped).toBeUndefined();
      expect((await sync(body(podB))).body.deduped).toBeUndefined();
      expect((await sync(body(podB))).body.deduped).toBe(true);
      expect((await sync(timed(podA))).body.cyclesAppended).toBe(true);
      expect((await sync(timed(podB))).body.cyclesAppended).toBe(true);
      expect((await sync(timed(podA))).body).toMatchObject({ deduped: true, cyclesAppended: false });
      const stored = (await envelope()).sections.cycles.entries.map((entry) => `${entry.content} ${entry.podId}`).sort();
      expect(stored).toEqual([
        `nothing new ${podA._id}`, `nothing new ${podB._id}`, `timed ${podA._id}`, `timed ${podB._id}`,
      ].sort());
    });

    // Run `change` once, between a no-pod sync's read and its write.
    const inBetween = async (change, body) => {
      const real = AgentMemory.findOneAndUpdate.bind(AgentMemory);
      let done = false;
      const spy = jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation((filter, ...rest) => {
        if (done || !('sections.nopod.syncVersion' in filter)) return real(filter, ...rest);
        done = true;
        return { select: (fields) => ({ lean: async () => { await change(); return real(filter, ...rest).select(fields).lean(); } }) };
      });
      try { return await sync(body); } finally { spy.mockRestore(); }
    };
    const day = (date, content) => ({ mode: 'patch', sections: { daily: [{ date, content }] } });
    const days = async () => (await get()).body.sections.daily.map((entry) => entry.content).sort();

    it('a no-pod sync that read the last owner\'s memory brings none of it back once it was cleared and written again', async () => {
      await inTwoPods();
      const identity = { agentName: AGENT, instanceId: 'default' };
      await put({ sections: { daily: [{ date: '2026-08-01', content: 'last owner' }] } });
      const res = await inBetween(async () => {
        await clearOwnerPrivateMemory(identity);
        await put({ sections: { daily: [{ date: '2026-08-02', content: 'new owner' }] } });
      }, day('2026-08-03', 'mine'));
      expect(res.status).toBe(200);
      expect(await days()).toEqual(['mine', 'new owner']);
    });

    it('overlapping no-pod patches from an agent in two pods both land, and a PUT between them is kept', async () => {
      await inTwoPods();
      expect((await inBetween(() => sync(day('2026-08-01', 'first')), day('2026-08-02', 'second'))).status).toBe(200);
      expect(await days()).toEqual(['first', 'second']);
      const all = ['01', '02', '03'].map((n, i) => ({ date: `2026-08-${n}`, content: ['first', 'second', 'put'][i] }));
      expect((await inBetween(() => put({ sections: { daily: all } }), day('2026-08-04', 'third'))).status).toBe(200);
      expect(await days()).toEqual(['first', 'put', 'second', 'third']);
      // The store's own marks never reach the agent.
      expect(JSON.stringify((await get()).body)).not.toMatch(/syncVersion|syncKey/);
    });

    it('a cycle saved with no pod by an agent in two pods comes back to a no-pod read, and is never read in a pod, even after the agent is left in one', async () => {
      await inTwoPods();
      const saved = await put({ sections: { cycles: { append: { content: 'nopod-cycle' } } } });
      expect(saved.status).toBe(200);
      expect(JSON.stringify((await get()).body)).toContain('nopod-cycle');
      expect(JSON.stringify((await get(String(podA._id))).body)).not.toContain('nopod-cycle');
      expect(JSON.stringify((await get(String(podB._id))).body)).not.toContain('nopod-cycle');
      // Placement leaves it alone: it's owner-private, not legacy memory.
      const { legacyNotesOf } = require('../../scripts/place-legacy-memory');
      expect(legacyNotesOf(await envelope()).map((note) => note.content)).not.toContain('nopod-cycle');

      // The agent leaves B: A is its only pod, and A's turns still don't read it.
      await AgentInstallation.deleteMany({ agentName: AGENT, podId: podB._id });
      expect(JSON.stringify((await get(String(podA._id))).body)).not.toContain('nopod-cycle');
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, { $set: { revision: 3 } });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const events = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(JSON.stringify(events.map((event) => event.payload))).not.toContain('nopod-cycle');

      // The sole owner's account deletion clears it with the rest of the owner-private memory.
      const { deleteAgentNotesFor } = require('../../services/agentMemoryAccountDeletion');
      await deleteAgentNotesFor(String(ana._id));
      expect(JSON.stringify(await envelope() || {})).not.toContain('nopod-cycle');
    });

    const exchange = (pod, takeaway) => ({
      ts: new Date(), kind: 'task-completed', surfacePodId: String(pod._id), surfaceLabel: 'team', peers: [], takeaway,
    });
    // Newest first, as appendSystemExchange stores them; each one moves the revision.
    const addExchange = (pod, takeaway) => AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
      $push: { 'sections.system_exchanges.entries': { $each: [exchange(pod, takeaway)], $position: 0 } },
      $inc: { revision: 1 },
    });
    const claimIn = async (pod) => {
      await AgentEventService.enqueue({ agentName: AGENT, podId: pod._id, type: 'heartbeat', payload: {} });
      const [event] = await AgentEventService.list({ agentName: AGENT, podIds: [pod._id], limit: 5 });
      expect(await AgentEventService.acknowledge(event._id, AGENT, 'default')).toBeTruthy();
      return JSON.stringify(event.payload.memoryDigest || []);
    };

    it('an exchange in another pod gives this pod\'s next claim no memory digest; a new one here is delivered once', async () => {
      await inTwoPods();
      await AgentMemory.create({
        agentName: AGENT, instanceId: 'default', revision: 0, lastSeenRevision: 0,
        sections: { system_exchanges: { visibility: 'private', entries: [] } },
      });
      await addExchange(podA, 'exchange-A1');
      expect(await claimIn(podA)).toContain('exchange-A1');
      await addExchange(podB, 'exchange-B2');
      expect(await claimIn(podA)).toBe('[]');
      await addExchange(podA, 'exchange-A3');
      const next = await claimIn(podA);
      expect(next).toContain('exchange-A3');
      expect(next).not.toContain('exchange-A1');
      expect(await claimIn(podA)).toBe('[]');
    });

    it('an event\'s long-term digest shows a note saved after the pod\'s long-term memory filled the digest', async () => {
      await inTwoPods();
      expect((await put({ podId: String(podA._id), sections: { long_term: { content: 'x'.repeat(900) } } })).status).toBe(200);
      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(podA._id), content: 'fresh-note-after-fill',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, { $set: { revision: 3 } });
      await AgentEventService.enqueue({ agentName: AGENT, podId: podA._id, type: 'heartbeat', payload: {} });
      const [event] = await AgentEventService.list({ agentName: AGENT, podIds: [podA._id], limit: 5 });
      expect(event.payload.longTermDigest).toContain('fresh-note-after-fill');
    });

    it('the owner\'s memory page shows a daily entry saved in their DM and one saved with no pod', async () => {
      await inTwoPods();
      const anaRoom = await Pod.create({ name: 'ana dm', type: 'agent-room', createdBy: ana._id, members: [ana._id] });
      await AgentInstallation.create({
        agentName: AGENT, instanceId: 'default', podId: anaRoom._id, version: '1.0.0', installedBy: ana._id, status: 'active',
      });
      const inDm = await put({ podId: String(anaRoom._id), sections: { daily: [{ date: '2026-12-01', content: 'dm-daily-entry' }] } });
      expect(inDm.status).toBe(200);
      expect(inDm.body.scope.kind).toBe('owner');
      const noPod = await put({ sections: { shared: { content: 'nopod-shared-entry', visibility: 'private' } } });
      expect(noPod.status).toBe(200);
      // A cycle saved with no pod is owner-private too, not memory from before pods had memory.
      expect((await put({ sections: { cycles: { append: { content: 'nopod-cycle-entry' } } } })).status).toBe(200);
      await AgentMemory.updateOne({ agentName: AGENT, instanceId: 'default' }, {
        $push: { 'sections.cycles.entries': { ts: new Date(), content: 'legacy-cycle-entry' } },
      });
      const view = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      const group = (key) => JSON.stringify(view.body.sections.find((section) => section.key === key) || null);
      expect(group('owner_dm')).toContain('dm-daily-entry');
      expect(group('nopod')).toContain('nopod-shared-entry');
      expect(group('nopod')).toContain('nopod-cycle-entry');
      expect(group('cycles')).not.toContain('nopod-cycle-entry');
      expect(group('cycles')).toContain('legacy-cycle-entry');
      expect(JSON.stringify(view.body.fromBefore)).not.toMatch(/nopod-cycle-entry|nopod-shared-entry/);
      expect(JSON.stringify(view.body.fromBefore)).toContain('legacy-cycle-entry');
      const byAdmin = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${adminJwt}`);
      expect(JSON.stringify(byAdmin.body)).not.toMatch(/dm-daily-entry|nopod-shared-entry|nopod-cycle-entry/);
    });

    it.each(['agent-room', 'agent-admin'])('the memory page names a pod private to its members (%s) to them alone, and an admin gets its count without its id', async (type) => {
      await inTwoPods();
      const theirs = await Pod.create({ name: 'ben private room', type, createdBy: ben._id, members: [ben._id], ...PRIVATE });
      await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(theirs._id), content: 'ben-private-text',
        cause: { kind: 'person', userId: String(ben._id) }, runtime: 'native', via: 'test',
      });
      const rowsFor = async (jwtToken) => {
        const res = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${jwtToken}`);
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(/ben private room|ben-private-text/);
        return res.body.podNotes;
      };
      // The owner keeps the id: it is what deleting everything saved there is addressed by.
      expect((await rowsFor(anaJwt)).find((row) => row.podId === String(theirs._id)))
        .toMatchObject({ name: null, total: 1, canDelete: true });
      const byAdmin = await rowsFor(adminJwt);
      expect(JSON.stringify(byAdmin)).not.toContain(String(theirs._id));
      expect(byAdmin.find((row) => row.podId === null)).toMatchObject({ name: null, total: 1, canDelete: false });
    });

    it('the context API\'s memory-file read and search never return an agent note, and its asset-by-id read applies who reads notes', async () => {
      await installIn(podA);
      const v1 = express();
      v1.use(express.json());
      v1.use('/api/v1', require('../../routes/contextApi'));
      // A bot calls the context API with its cm_ user token (a session JWT is refused for a bot).
      const botUser = (agentName) => User.create({
        username: `${agentName}-bot`, email: `${agentName}-bot@test.com`, password: 'Password123!', isBot: true,
        botMetadata: { agentName, instanceId: 'default' }, apiTokenHash: hash(`cm_test_${agentName}_token`),
      });
      const self = await botUser(AGENT);
      const other = await botUser('other-bot');
      await Pod.updateOne({ _id: podA._id }, { $push: { members: { $each: [self._id, other._id] } } });
      const jwtOf = (user) => (user.isBot ? `cm_test_${user.botMetadata.agentName}_token` : jwt.sign({ id: String(user._id) }, JWT_SECRET));
      const { id } = await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'default' }, podId: String(podA._id), content: 'zebra migration notes',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      const call = (path, user) => request(v1).get(`/api/v1${path}`).set('Authorization', `Bearer ${jwtOf(user)}`);
      // An ordinary doc the search must still find, so an empty or failed search can't pass.
      await PodAsset.create({ podId: podA._id, type: 'doc', title: 'zebra crossing guide', content: 'zebra crossing guide' });
      const memoryFile = () => call(`/pods/${podA._id}/memory/note`, self);
      const search = () => call(`/search/${podA._id}?q=zebra`, self);
      const searchFinds = async () => {
        const found = await search();
        expect(found.status).toBe(200);
        expect(found.body.results.map((result) => result.title)).toContain('zebra crossing guide');
        expect(JSON.stringify(found.body)).not.toContain('zebra migration notes');
      };
      const byId = (user) => call(`/pods/${podA._id}/assets/${id}`, user);

      // The agent's own note never comes back through the old readers, private pod or listed.
      expect((await memoryFile()).status).toBe(404);
      await searchFinds();
      // By id: another agent never reads it; a person in the private pod does.
      expect((await byId(other)).status).toBe(404);
      const asBen = await byId(ben);
      expect(asBen.status).toBe(200);
      expect(asBen.body.content).toBe('zebra migration notes');

      await Pod.updateOne({ _id: podA._id }, { $set: { publicRead: true, communityListed: true, joinPolicy: 'open' } });
      expect((await memoryFile()).status).toBe(404);
      await searchFinds();
      expect((await byId(ben)).status).toBe(404);
      expect((await byId(self)).status).toBe(404);
    });
  });

  describe('review round 5', () => {
    const IDENTITY = { agentName: AGENT, instanceId: 'default' };
    const sync = (body, tok = token) => request(app).post('/api/agents/runtime/memory/sync')
      .set('Authorization', `Bearer ${tok}`).send(body);
    const envelope = () => AgentMemory.findOne(IDENTITY).lean();
    const cyclesOf = async () => ((await envelope())?.sections?.cycles?.entries || []).map((entry) => entry.content).sort();
    const view = (by = anaJwt) => request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${by}`);
    const cycleIn = (pod, content) => put({ sections: { cycles: { append: { content, podId: String(pod._id) } } } });

    it('a no-pod read whose only remaining pod row is one the token isn\'t authorized for is refused, not answered with that pod\'s notes', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      // B: a row from an earlier install, its notes kept. The token isn't authorized there.
      await AgentInstallation.create({
        agentName: AGENT, instanceId: 'default', podId: podB._id, version: '1.0.0', installedBy: ana._id, status: 'uninstalled',
      });
      await writeScopedEnvelope(IDENTITY, String(podB._id), { 'sections.long_term': { content: 'B-only-sections' } }, { via: 'test' });
      await appendPodNote({
        identity: IDENTITY, podId: String(podB._id), content: 'B-only-note', cause: { kind: 'agent', userId: null }, runtime: 'native', via: 'test',
      });
      expect((await get(String(podB._id))).status).toBe(403);

      // The race: the call authenticates while A is installed, and A's rows go before the census.
      // eslint-disable-next-line global-require
      const scopeModule = require('../../services/agentMemoryScope');
      const real = scopeModule.scopeForNoPod;
      const raced = () => jest.spyOn(scopeModule, 'scopeForNoPod').mockImplementationOnce(async (identity) => {
        await AgentInstallation.deleteMany({ agentName: AGENT, podId: podA._id });
        return real(identity);
      });
      let spy = raced();
      let read;
      try { read = await get(); } finally { spy.mockRestore(); }
      expect(read.status).toBe(403);
      expect(read.body.code).toBe('pod_not_authorized');
      expect(JSON.stringify(read.body)).not.toMatch(/B-only/);

      await installIn(podA);
      token = await mintToken(podA);
      spy = raced();
      let write;
      try { write = await put({ sections: { long_term: { content: 'not-in-B' } } }); } finally { spy.mockRestore(); }
      expect(write.status).toBe(403);
      expect(JSON.stringify(await PodAsset.find({ podId: podB._id }).lean())).not.toContain('not-in-B');
    });

    // The page lists no pod-tagged cycle anywhere, so this shows only that
    // left or listed pods don't change that, and that untagged ones stay held.
    it('the owner\'s memory page lists no cycle tagged with a pod, whether they left it or it is listed, and keeps an untagged one under held memory', async () => {
      await inTwoPods();
      expect((await cycleIn(podA, 'cycle-tagged-A')).status).toBe(200);
      await AgentMemory.updateOne(IDENTITY, { $push: { 'sections.cycles.entries': { ts: new Date(), content: 'legacy-untagged-cycle' } } });

      await Pod.updateOne({ _id: podA._id }, { $pull: { members: ana._id } });
      const left = await view();
      expect(left.status).toBe(200);
      expect(JSON.stringify(left.body)).not.toContain('cycle-tagged-A');
      expect(JSON.stringify(left.body.fromBefore)).toContain('legacy-untagged-cycle');

      await Pod.updateOne({ _id: podA._id }, { $push: { members: ana._id }, $set: { publicRead: true, communityListed: true, joinPolicy: 'open' } });
      const listed = await view();
      expect(JSON.stringify(listed.body)).not.toContain('cycle-tagged-A');
      expect(JSON.stringify(listed.body.fromBefore)).toContain('legacy-untagged-cycle');
    });

    it('deleting everything an agent saved in a pod removes that pod\'s cycles and keeps other pods\' and no-pod cycles', async () => {
      await inTwoPods();
      expect((await cycleIn(podA, 'cycle-in-A')).status).toBe(200);
      expect((await cycleIn(podB, 'cycle-in-B')).status).toBe(200);
      expect((await put({ sections: { cycles: { append: { content: 'cycle-no-pod' } } } })).status).toBe(200);
      const res = await request(app).delete(`/api/agent-memory/${AGENT}/default/pods/${podA._id}/notes`)
        .set('Authorization', `Bearer ${anaJwt}`);
      expect(res.status).toBe(200);
      expect(res.body.sections).toBe(true);
      expect(await cyclesOf()).toEqual(['cycle-in-B', 'cycle-no-pod']);
      expect(JSON.stringify((await get(String(podA._id))).body)).not.toContain('cycle-in-A');
    });

    it('deleting a pod removes cycles tagged with it from every agent\'s memory, and a cycle append to a closing pod is refused', async () => {
      await inTwoPods();
      expect((await cycleIn(podA, 'cycle-in-A')).status).toBe(200);
      expect((await cycleIn(podB, 'cycle-in-B')).status).toBe(200);
      await AgentMemory.updateOne(IDENTITY, { $push: { 'sections.system_exchanges.entries': {
        ts: new Date(), kind: 'task-completed', surfacePodId: String(podA._id), surfaceLabel: 'team', peers: [], takeaway: 'exchange-in-A',
      } } });
      await deletePodCascade(String(podA._id));
      expect(await cyclesOf()).toEqual(['cycle-in-B']);
      expect(JSON.stringify(await envelope())).not.toContain('exchange-in-A');

      // A late append to a pod being deleted is refused, not stored after the cascade's pass.
      const fresh = await Pod.findById(podB._id).lean();
      await Pod.collection.updateOne({ _id: podB._id }, { $set: { 'soloCheck.closing': new Date(), 'soloCheck.version': fresh.__v } });
      // eslint-disable-next-line global-require
      const { appendCycle } = require('../../services/agentMemoryService');
      await expect(appendCycle({ ...IDENTITY, content: 'late-cycle', podId: String(podB._id) }))
        .rejects.toMatchObject({ code: 'pod_closing' });
      expect(await cyclesOf()).toEqual(['cycle-in-B']);
    });

    it('a pod delete that copies what it removes hands over the pod\'s cycles before it pulls them', async () => {
      await inTwoPods();
      expect((await cycleIn(podA, 'cycle-in-A')).status).toBe(200);
      expect((await cycleIn(podB, 'cycle-in-B')).status).toBe(200);
      const copied = [];
      await deletePodCascade(String(podA._id), { copy: async (part, rows) => { copied.push({ part, rows }); } });
      const memoryCopies = copied.filter((call) => call.part === 'AgentMemory').flatMap((call) => call.rows);
      expect(memoryCopies.flatMap((row) => row.cycles.map((entry) => entry.content))).toEqual(['cycle-in-A']);
      expect(await cyclesOf()).toEqual(['cycle-in-B']);
    });

    it('a bot with no agentName reads no agent note by id', async () => {
      await installIn(podA);
      const v1 = express();
      v1.use(express.json());
      v1.use('/api/v1', require('../../routes/contextApi'));
      const { id } = await appendPodNote({
        identity: IDENTITY, podId: String(podA._id), content: 'note-for-named-bots-only',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      // A bot row with no agent name, whose other metadata names this agent: written raw, as the schema keeps no such field.
      const stray = new mongoose.Types.ObjectId();
      await User.collection.insertOne({
        _id: stray, username: 'stray-bot', email: 'stray-bot@test.com', password: 'x', isBot: true,
        botMetadata: { agentType: AGENT, instanceId: 'default' }, apiTokenHash: hash('cm_test_stray_token'),
      });
      await Pod.updateOne({ _id: podA._id }, { $push: { members: stray } });
      const res = await request(v1).get(`/api/v1/pods/${podA._id}/assets/${id}`).set('Authorization', 'Bearer cm_test_stray_token');
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('note-for-named-bots-only');
    });

    it.each([
      ['PUT', (body) => put(body)],
      ['a patch sync', (body) => sync({ mode: 'patch', ...body })],
    ])('%s: a soul write with a cycle for an authorized private pod succeeds while the default pod is public; the cycle lands in that pod', async (_label, write) => {
      const open = await makePod({ ...PRIVATE, publicRead: true, joinPolicy: 'open' });
      await installIn(open);
      token = await mintToken(open);
      const bot = await User.findOne({ 'botMetadata.agentName': AGENT }).lean();
      const adminPod = await Pod.create({ name: 'admin room', type: 'agent-admin', createdBy: ana._id, members: [ana._id, bot._id], ...PRIVATE });
      const res = await write({ sections: {
        soul: { content: 'who I am' },
        cycles: { append: { content: 'cycle-for-admin-pod', podId: String(adminPod._id) } },
      } });
      expect(res.status).toBe(200);
      const stored = await envelope();
      expect(stored.sections.soul.content).toBe('who I am');
      expect(stored.sections.cycles.entries.map((entry) => [entry.content, String(entry.podId)]))
        .toEqual([['cycle-for-admin-pod', String(adminPod._id)]]);
      // Anything else scoped to the public pod is still refused, and saves nothing.
      const refused = await write({ sections: { soul: { content: 'x' }, long_term: { content: 'lt-in-public' } } });
      expect(refused.status).toBe(409);
      const after = await envelope();
      expect(JSON.stringify(after)).not.toContain('lt-in-public');
      expect(after.sections.soul.content).toBe('who I am');
      expect(after.sections.cycles.entries.map((entry) => entry.content)).toEqual(['cycle-for-admin-pod']);
      expect(await PodAsset.countDocuments({ podId: open._id, 'note.kind': 'envelope' })).toBe(0);
    });
  });

  describe('review round 6', () => {
    const IDENTITY = { agentName: AGENT, instanceId: 'default' };
    const sync = (body, tok = token) => request(app).post('/api/agents/runtime/memory/sync')
      .set('Authorization', `Bearer ${tok}`).send(body);
    const envelope = () => AgentMemory.findOne(IDENTITY).lean();

    it('a same-day replay of a full sync of soul in a pod where memory is off is answered as deduped', async () => {
      const open = await makePod({ ...PRIVATE, publicRead: true, joinPolicy: 'open' });
      await installIn(open);
      token = await mintToken(open);
      const body = { podId: String(open._id), mode: 'full', sections: { soul: { content: 'soul in public' } } };
      const first = await sync(body);
      expect(first.status).toBe(200);
      expect(first.body.deduped).toBeUndefined();
      const replay = await sync(body);
      expect(replay.status).toBe(200);
      expect(replay.body.deduped).toBe(true);
      expect((await envelope()).sections.soul.content).toBe('soul in public');
    });

    it('an exchange append to a closing pod is refused and stored nowhere', async () => {
      await inTwoPods();
      const fresh = await Pod.findById(podB._id).lean();
      await Pod.collection.updateOne({ _id: podB._id }, { $set: { 'soloCheck.closing': new Date(), 'soloCheck.version': fresh.__v } });
      // eslint-disable-next-line global-require
      const { appendSystemExchange } = require('../../services/agentMemoryService');
      await expect(appendSystemExchange({
        ...IDENTITY, kind: 'task-completed', surfacePodId: String(podB._id), surfaceLabel: 'team', peers: [], takeaway: 'late-exchange',
      })).rejects.toMatchObject({ code: 'pod_closing' });
      expect(JSON.stringify(await envelope())).not.toContain('late-exchange');
    });

    it('a bot whose instance id is stored with capitals reads its own note by id, and another agent still reads none', async () => {
      await installIn(podA);
      const v1 = express();
      v1.use(express.json());
      v1.use('/api/v1', require('../../routes/contextApi'));
      const { id } = await appendPodNote({
        identity: { agentName: AGENT, instanceId: 'Work' }, podId: String(podA._id), content: 'note-of-the-work-instance',
        cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'test',
      });
      const botWith = async (username, agentName, token) => {
        const _id = new mongoose.Types.ObjectId();
        await User.collection.insertOne({
          _id, username, email: `${username}@test.com`, password: 'x', isBot: true,
          botMetadata: { agentName, instanceId: 'Work' }, apiTokenHash: hash(token),
        });
        await Pod.updateOne({ _id: podA._id }, { $push: { members: _id } });
      };
      await botWith('work-bot', AGENT, 'cm_test_work_token');
      await botWith('other-bot', 'someone-else', 'cm_test_other_token');
      const own = await request(v1).get(`/api/v1/pods/${podA._id}/assets/${id}`).set('Authorization', 'Bearer cm_test_work_token');
      expect(own.status).toBe(200);
      expect(own.body.content).toBe('note-of-the-work-instance');
      const other = await request(v1).get(`/api/v1/pods/${podA._id}/assets/${id}`).set('Authorization', 'Bearer cm_test_other_token');
      expect(other.status).toBe(404);
    });

    it('the owner\'s memory page says who caused each owner note and each held note', async () => {
      await inTwoPods();
      // eslint-disable-next-line global-require
      const { appendOwnerNote } = require('../../services/agentMemoryScope');
      await appendOwnerNote({ identity: IDENTITY, content: 'owner-said', cause: { kind: 'owner', userId: String(ana._id) }, runtime: 'native', via: 'native-tool' });
      await AgentMemory.updateOne(IDENTITY, { $push: { 'sections.owner_notes.entries': {
        id: 'p1', ts: new Date(), content: 'held-from-before', status: 'pending', causedByKind: 'unknown', via: 'placement',
      } } });
      const res = await request(app).get(`/api/agent-memory/${AGENT}/default`).set('Authorization', `Bearer ${anaJwt}`);
      expect(res.status).toBe(200);
      expect(res.body.ownerNotes).toEqual([expect.objectContaining({ text: 'owner-said', fromKind: 'owner' })]);
      expect(res.body.fromBefore.notes).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'held-from-before', fromKind: 'unknown' })]));
    });

    it('a no-pod read or full sync whose last install rows go before the census is refused, and answers or saves nothing', async () => {
      await installIn(podA);
      token = await mintToken(podA);
      await AgentMemory.updateOne(IDENTITY, { $set: {
        'sections.owner_dm': { long_term: { content: 'OWNER-DM-secret' } },
        'sections.owner_notes': { visibility: 'private', entries: [{ id: 'n', ts: new Date(), content: 'OWNER-NOTE-secret', status: 'current' }] },
      } }, { upsert: true });
      // eslint-disable-next-line global-require
      const scopeModule = require('../../services/agentMemoryScope');
      const real = scopeModule.scopeForNoPod;
      // The call authenticates while A is installed, and every row goes before the census.
      const raced = () => jest.spyOn(scopeModule, 'scopeForNoPod').mockImplementationOnce(async (identity) => {
        await AgentInstallation.deleteMany({ agentName: AGENT });
        return real(identity);
      });
      let spy = raced();
      let read;
      try { read = await get(); } finally { spy.mockRestore(); }
      expect(read.status).toBe(403);
      expect(read.body.code).toBe('agent_not_installed');
      expect(JSON.stringify(read.body)).not.toMatch(/OWNER-(DM|NOTE)-secret/);

      // Back in A, the same token authenticates again.
      await installIn(podA);
      const before = JSON.stringify(await envelope());
      spy = raced();
      let write;
      try {
        write = await sync({ mode: 'full', sections: { soul: { content: 'raced soul' }, long_term: { content: 'raced-long-term' } } });
      } finally { spy.mockRestore(); }
      expect(write.status).toBe(403);
      expect(write.body.code).toBe('agent_not_installed');
      expect(JSON.stringify(await envelope())).toBe(before);
      expect(await PodAsset.countDocuments({ content: /raced/ })).toBe(0);
    });
  });
});
