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
      const all = await request(app).delete(`/api/agent-memory/${AGENT}/default/pods/${podB._id}/notes`)
        .set('Authorization', `Bearer ${anaJwt}`);
      expect(all.status).toBe(200);
      expect(await PodAsset.countDocuments({ type: 'agent-note', podId: podB._id })).toBe(0);
      expect((await request(app).delete(`/api/agent-memory/${AGENT}/default/notes/${new mongoose.Types.ObjectId()}`)
        .set('Authorization', `Bearer ${anaJwt}`)).status).toBe(404);
    });
  });
});
