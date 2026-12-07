/**
 * F724: a pod asset names everyone who wrote to it through an authenticated
 * route (`writers`), and the solo check reads that list. Before it, a person's
 * edit of an asset an agent made left no trace the check could see, so a pod
 * whose only sign of another person was such an edit read as solo and went
 * with the account. Each test has another person write through one route and
 * then leave the pod, so the edit is the only trace of them.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'pod-asset-writers';

const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');
const { soloVerdict } = require('../../services/soloPodService');
const ContextAssemblerService = require('../../services/contextAssemblerService');
const PodAssetService = require('../../services/podAssetService');

const app = express();
app.use(express.json());
app.use('/api/skills', require('../../routes/skills'));
app.use('/api/v1', require('../../routes/contextApi'));

let seq = 0;
const user = (fields = {}) => {
  seq += 1;
  return User.create({
    username: `writer-${seq}`, email: `writer-${seq}@example.test`, password: 'Password123!', verified: true, ...fields,
  });
};
const as = (who) => ({ Authorization: `Bearer ${generateTestToken(who._id)}` });
const ids = (list) => (list || []).map(String).sort();

/** The owner's pod, with an agent and another person in it. */
const setUp = async () => {
  const owner = await user();
  const other = await user();
  const scout = await user({ isBot: true, botMetadata: { agentName: 'scout', instanceId: 'default' } });
  const pod = await Pod.create({
    name: `Writers ${seq}`, type: 'chat', createdBy: owner._id, members: [owner._id, other._id, scout._id],
  });
  const leaves = (who) => Pod.updateOne({ _id: pod._id }, { $pull: { members: who._id } });
  const verdict = async () => soloVerdict(
    await Pod.findById(pod._id).select('_id type members createdBy createdAt').lean(),
    String(owner._id),
  );
  const memory = (who, target, content) => request(app).post(`/api/v1/memory/${pod._id}`).set(as(who))
    .send({ target, content, scope: 'pod' });
  const skill = (who, name, content) => request(app).post('/api/skills/import').set(as(who))
    .send({ podId: String(pod._id), name, content });
  // An agent reaches these routes with its API token, and they make these
  // same calls for it (an agent context, and its own id as the writer).
  const agentMemory = (target, content) => ContextAssemblerService.writeMemory(pod._id, {
    target, content, source: { userId: String(scout._id) }, scope: 'pod',
    agentContext: { agentName: 'scout', instanceId: 'default' },
  });
  const agentSkill = (name, content) => PodAssetService.upsertImportedSkillAsset({
    podId: pod._id, name, markdown: content, metadata: { scope: 'pod' }, createdBy: scout._id,
  });
  return {
    owner, other, scout, pod, leaves, verdict, memory, skill, agentMemory, agentSkill,
  };
};

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearMongoDb();
});

describe('a person who wrote to a pod asset counts as one of its writers (F724)', () => {
  test.each(['memory', 'daily'])('editing %s an agent started', async (target) => {
    const {
      other, scout, pod, leaves, verdict, memory, agentMemory,
    } = await setUp();
    await agentMemory(target, 'from the agent');
    expect((await memory(other, target, 'from a person')).status).toBe(200);
    await leaves(other);

    const assets = await PodAsset.find({ podId: pod._id }).lean();
    expect(assets).toHaveLength(1);
    expect(assets[0].createdByType).toBe('agent');
    expect(String(assets[0].createdBy)).toBe(String(scout._id));
    expect(ids(assets[0].writers)).toEqual(ids([scout._id, other._id]));
    expect(await verdict()).toEqual({ verdict: 'shared', because: 'pod asset edits' });
  });

  test('importing a skill over one another person imported', async () => {
    const {
      owner, other, pod, leaves, verdict, skill,
    } = await setUp();
    expect((await skill(other, 'deploys', '# Deploys\nfirst')).status).toBe(201);
    expect((await skill(owner, 'deploys', '# Deploys\nrewritten')).status).toBe(201);
    await leaves(other);

    const [asset] = await PodAsset.find({ podId: pod._id, type: 'skill' }).lean();
    // The latest importer is the creator on record; the first one stays a writer.
    expect(String(asset.createdBy)).toBe(String(owner._id));
    expect(ids(asset.writers)).toEqual(ids([other._id, owner._id]));
    expect(await verdict()).toEqual({ verdict: 'shared', because: 'pod asset edits' });
  });

  test('archiving a skill an agent imported', async () => {
    const {
      other, scout, pod, leaves, verdict, agentSkill,
    } = await setUp();
    await agentSkill('reviews', '# Reviews');
    const archived = await request(app).delete(`/api/skills/pods/${pod._id}/imported`).set(as(other))
      .query({ name: 'reviews' });
    expect(archived.status).toBe(200);
    await leaves(other);

    const [asset] = await PodAsset.find({ podId: pod._id, type: 'skill' }).lean();
    expect(asset.status).toBe('archived');
    expect(ids(asset.writers)).toEqual(ids([scout._id, other._id]));
    expect(await verdict()).toEqual({ verdict: 'shared', because: 'pod asset edits' });
  });

  test("only the owner and an agent wrote: the owner's pod is solo, and a new asset names its creator", async () => {
    const {
      owner, other, scout, pod, leaves, verdict, memory, agentMemory,
    } = await setUp();
    await leaves(other);
    expect((await memory(owner, 'memory', 'mine')).status).toBe(200);
    await agentMemory('memory', 'the agent tidied it');

    const [asset] = await PodAsset.find({ podId: pod._id }).lean();
    // Before F724 a person's new memory named nobody, which read as unclear.
    expect(String(asset.createdBy)).toBe(String(owner._id));
    expect(ids(asset.writers)).toEqual(ids([owner._id, scout._id]));
    expect(await verdict()).toEqual({ verdict: 'solo' });
  });

  describe('a write refused because the pod is being deleted', () => {
    // Closed at the version it was read at, as the delete's first check does.
    const closing = async (pod) => {
      const { __v: version } = await Pod.findById(pod._id).select('__v').lean();
      await Pod.updateOne({ _id: pod._id }, {
        $set: { soloCheck: { at: new Date(), version, closing: new Date(), closingToken: 'closing-now' } },
      }, { timestamps: false });
    };

    test('adds no writer, and leaves the list as it was', async () => {
      const {
        owner, other, scout, pod, memory, agentMemory,
      } = await setUp();
      await agentMemory('memory', 'from the agent');
      expect((await memory(owner, 'memory', 'from the owner')).status).toBe(200);
      await closing(pod);

      expect((await memory(other, 'memory', 'refused')).status).toBe(409);
      // A writer already on the list stays on it.
      expect((await memory(owner, 'memory', 'refused too')).status).toBe(409);

      const [asset] = await PodAsset.find({ podId: pod._id }).lean();
      expect(asset.content).toBe('from the owner');
      expect(ids(asset.writers)).toEqual(ids([scout._id, owner._id]));
    });

    test('a refused skill import over another adds no writer', async () => {
      const {
        other, scout, pod, skill, agentSkill,
      } = await setUp();
      await agentSkill('deploys', '# Deploys');
      await closing(pod);

      expect((await skill(other, 'deploys', '# Deploys\nrefused')).status).toBe(409);

      const [asset] = await PodAsset.find({ podId: pod._id, type: 'skill' }).lean();
      expect(ids(asset.writers)).toEqual(ids([scout._id]));
    });
  });
});
