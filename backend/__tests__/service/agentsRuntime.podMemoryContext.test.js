/**
 * The pod's MEMORY.md reaches every agent's context read, however old it is.
 *
 * GET /api/agents/runtime/pods/:podId/context returns the newest pod assets,
 * newest first by creation time. MEMORY.md is written once and then updated in
 * place, so its creation time never moves; in a pod with enough newer assets it
 * would fall out of that window, and an agent would read the pod without its
 * memory. Real routes, models and runtime-token auth; only event delivery is
 * stubbed.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const PodAsset = require('../../models/PodAsset');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const ContextAssemblerService = require('../../services/contextAssemblerService');
const PodSkillService = require('../../services/podSkillService');

jest.mock('../../services/agentEventService', () => {
  const actual = jest.requireActual('../../services/agentEventService');
  return {
    enqueue: jest.fn(async () => ({ _id: 'stub-event' })),
    resolveEffectiveInstallation: (...args) => actual.resolveEffectiveInstallation(...args),
    runsInProcess: (...args) => actual.runsInProcess(...args),
  };
});

const registryRoutes = require('../../routes/registry');
const agentsRuntimeRoutes = require('../../routes/agentsRuntime');

const JWT_SECRET = 'test-jwt-secret-pod-memory-context';
const DAY = 24 * 60 * 60 * 1000;

jest.setTimeout(60_000);

describe('pod MEMORY.md in the CAP context read', () => {
  let app;
  let owner;
  let ownerToken;
  let pod;

  const register = (agentName) => AgentRegistry.create({
    agentName,
    displayName: agentName,
    description: `${agentName} for the memory context test`,
    registry: 'commonly-official',
    verified: true,
    manifest: {
      name: agentName,
      version: '1.0.0',
      capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] },
      runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });

  const installAndIssueToken = async (agentName) => {
    const install = await request(app).post('/api/registry/install')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ agentName, podId: String(pod._id), scopes: ['context:read'] });
    expect(install.status).toBeLessThan(300);
    const tokenRes = await request(app)
      .post(`/api/registry/pods/${pod._id}/agents/${agentName}/runtime-tokens`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: `${agentName} token` });
    expect(tokenRes.status).toBe(200);
    return tokenRes.body.token;
  };

  // Pins a row's creation time, which Mongoose's timestamps would otherwise set.
  // The raw driver doesn't cast, so the id is made an ObjectId here, and a miss fails.
  const createdAt = async (id, at) => {
    const result = await PodAsset.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(String(id)) },
      { $set: { createdAt: at } },
    );
    expect(result.matchedCount).toBe(1);
  };

  const readContext = (token, query = {}) => request(app)
    .get(`/api/agents/runtime/pods/${pod._id}/context`)
    .query({ skillMode: 'none', ...query })
    .set('Authorization', `Bearer ${token}`);

  const memoryOf = (body) => (body.assets || []).filter((asset) => asset.title === 'MEMORY.md');

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
    app.use('/api/agents/runtime', agentsRuntimeRoutes);
    owner = await User.create({ username: 'memory-owner', email: 'memory-owner@test.com', password: 'password123' });
    ownerToken = jwt.sign({ id: String(owner._id) }, JWT_SECRET);
    await register('alice');
    await register('bob');
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  beforeEach(async () => {
    await PodAsset.deleteMany({});
    await AgentInstallation.deleteMany({});
    await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
    pod = await Pod.create({ name: 'Memory pod', type: 'chat', createdBy: owner._id, members: [owner._id] });
  });

  // F823: a plain read used to rewrite the pod's generated skills with a model call.
  describe('a read that names no skillMode', () => {
    let available;
    let synthesize;

    beforeEach(async () => {
      available = jest.spyOn(PodSkillService, 'isAvailable').mockReturnValue(true);
      synthesize = jest.spyOn(PodSkillService, 'synthesizeSkills').mockResolvedValue({ skills: [], warnings: [] });
      await PodAsset.create([
        {
          podId: pod._id, type: 'skill', title: 'Skill: deploys', content: 'how we deploy', status: 'active',
          sourceType: 'imported-skill', metadata: { scope: 'pod', skillKey: 'deploys' },
        },
        {
          podId: pod._id, type: 'skill', title: 'Skill: guess', content: 'a generated one', status: 'active',
          sourceType: 'llm-skill', metadata: { scope: 'pod', skillKey: 'guess' },
        },
      ]);
      await ContextAssemblerService.writeMemory(pod._id, {
        target: 'skill', title: 'Skill: triage', content: 'how we triage',
      });
    });

    afterEach(() => {
      available.mockRestore();
      synthesize.mockRestore();
    });

    test('returns the installed and saved skills and generates none', async () => {
      const token = await installAndIssueToken('alice');

      const res = await readContext(token, { skillMode: undefined, task: 'deploy the site' });

      expect(res.status).toBe(200);
      expect(res.body.skillModeUsed).toBe('none');
      expect(res.body.skills.map((skill) => skill.title)).toEqual(['Skill: deploys', 'Skill: triage']);
      expect(synthesize).not.toHaveBeenCalled();
      // The generated one is left alone.
      expect(await PodAsset.countDocuments({ podId: pod._id, type: 'skill' })).toBe(3);
    });

    test('the bot route does the same', async () => {
      await installAndIssueToken('alice');
      const bot = await User.findOne({ isBot: true, 'botMetadata.agentName': 'alice' });
      const { token: botToken } = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:context:read'] });

      const res = await request(app).get(`/api/agents/runtime/bot/pods/${pod._id}/context`)
        .query({ task: 'deploy the site' })
        .set('Authorization', `Bearer ${botToken}`);

      expect(res.status).toBe(200);
      expect(res.body.skillModeUsed).toBe('none');
      expect(res.body.skills.map((skill) => skill.title)).toEqual(['Skill: deploys', 'Skill: triage']);
      expect(synthesize).not.toHaveBeenCalled();
    });

    test('skillMode=llm still generates, and returns all three', async () => {
      const token = await installAndIssueToken('alice');

      const res = await readContext(token, { skillMode: 'llm', task: 'deploy the site' });

      expect(res.status).toBe(200);
      expect(res.body.skillModeUsed).toBe('llm');
      expect(synthesize).toHaveBeenCalledTimes(1);
      expect(res.body.skills.map((skill) => skill.title).sort())
        .toEqual(['Skill: deploys', 'Skill: guess', 'Skill: triage']);
    });
  });

  test('an old MEMORY.md stays in every agent\'s context after more than a page of newer assets', async () => {
    const written = await ContextAssemblerService.writeMemory(pod._id, {
      target: 'memory',
      content: '# Pod Memory\n\nThe launch date is the 14th.\n',
      agentContext: { agentName: 'alice', instanceId: 'default' },
    });
    await createdAt(written.assetId, new Date(Date.now() - 30 * DAY));

    // More newer assets than the default page of 12, as a busy pod collects.
    const now = Date.now();
    for (let i = 0; i < 14; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const asset = await PodAsset.create({
        podId: pod._id,
        type: i % 2 ? 'summary' : 'file',
        title: `asset-${i}`,
        content: `newer asset ${i}`,
        status: 'active',
        metadata: { scope: 'pod' },
      });
      // eslint-disable-next-line no-await-in-loop
      await createdAt(asset._id, new Date(now - (14 - i) * 60_000));
    }

    // Updated after the newer assets, which leaves its creation time where it was.
    await ContextAssemblerService.writeMemory(pod._id, {
      target: 'memory',
      content: '# Pod Memory\n\nThe launch date is the 14th.\nBob owns the deck.\n',
      agentContext: { agentName: 'alice', instanceId: 'default' },
    });

    const aliceToken = await installAndIssueToken('alice');
    const bobToken = await installAndIssueToken('bob');
    for (const token of [aliceToken, bobToken]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await readContext(token);
      expect(res.status).toBe(200);
      const memory = memoryOf(res.body);
      expect(memory).toHaveLength(1);
      expect(memory[0].content).toContain('Bob owns the deck.');
      // The page stays its size: memory takes one of the 12 places.
      expect(res.body.assets).toHaveLength(12);
      expect(res.body.assets[0].title).toBe('MEMORY.md');
    }

    // A smaller page still carries it.
    const small = await readContext(bobToken, { assetLimit: 1 });
    expect(small.body.assets.map((asset) => asset.title)).toEqual(['MEMORY.md']);
  });

  test('an archived MEMORY.md and another agent\'s private one stay out', async () => {
    const own = await PodAsset.create({
      podId: pod._id, type: 'memory', title: 'MEMORY.md', content: 'alice only', status: 'active',
      metadata: { scope: 'agent', agentName: 'alice', instanceId: 'default' },
    });
    await PodAsset.create({
      podId: pod._id, type: 'memory', title: 'MEMORY.md', content: 'old pod memory', status: 'archived',
      metadata: { scope: 'pod' },
    });
    await createdAt(own._id, new Date(Date.now() - 30 * DAY));
    for (let i = 0; i < 13; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await PodAsset.create({
        podId: pod._id, type: 'file', title: `asset-${i}`, content: `newer ${i}`,
        status: 'active', metadata: { scope: 'pod' },
      });
    }

    const bobToken = await installAndIssueToken('bob');
    const aliceToken = await installAndIssueToken('alice');
    expect(memoryOf((await readContext(bobToken)).body)).toEqual([]);
    const forAlice = memoryOf((await readContext(aliceToken)).body);
    expect(forAlice.map((asset) => asset.content)).toEqual(['alice only']);
  });

  // Two rows of each kind (two first writes at once). The one updated last
  // leads, even when it was created first, so creation order can't stand in.
  test('the pod\'s memory comes first, then the caller\'s own, each the row updated last', async () => {
    const write = async (content, metadata, createdDaysAgo, updatedDaysAgo) => {
      const row = await PodAsset.create({
        podId: pod._id, type: 'memory', title: 'MEMORY.md', content, status: 'active', metadata,
      });
      const result = await PodAsset.collection.updateOne({ _id: row._id }, {
        $set: {
          createdAt: new Date(Date.now() - createdDaysAgo * DAY),
          updatedAt: new Date(Date.now() - updatedDaysAgo * DAY),
        },
      });
      expect(result.matchedCount).toBe(1);
    };
    const alice = { scope: 'agent', agentName: 'alice', instanceId: 'default' };
    await write('pod notes, edited today', { scope: 'pod' }, 30, 0);
    await write('pod notes, a later copy', { scope: 'pod' }, 29, 2);
    await write('alice notes, edited today', alice, 30, 0);
    await write('alice notes, a later copy', alice, 29, 2);

    const aliceToken = await installAndIssueToken('alice');
    const page = (await readContext(aliceToken)).body.assets.map((asset) => asset.content);
    expect(page.slice(0, 2)).toEqual(['pod notes, edited today', 'alice notes, edited today']);
    // The other pod copy isn't the one that leads; it stays an ordinary asset.
    expect(page.indexOf('pod notes, a later copy')).toBeGreaterThan(1);
    const one = (await readContext(aliceToken, { assetLimit: 1 })).body.assets.map((asset) => asset.content);
    expect(one).toEqual(['pod notes, edited today']);
  });

  // The private read matches the instance too: the same agent's memory under
  // another instance, newer than this one's, never reaches this instance.
  test('a private MEMORY.md of the same agent under another instance stays out', async () => {
    const own = await PodAsset.create({
      podId: pod._id, type: 'memory', title: 'MEMORY.md', content: 'alice default only', status: 'active',
      metadata: { scope: 'agent', agentName: 'alice', instanceId: 'default' },
    });
    await createdAt(own._id, new Date(Date.now() - 10 * DAY));
    await PodAsset.collection.updateOne({ _id: own._id }, { $set: { updatedAt: new Date(Date.now() - 10 * DAY) } });
    await PodAsset.create({
      podId: pod._id, type: 'memory', title: 'MEMORY.md', content: 'alice second instance only', status: 'active',
      metadata: { scope: 'agent', agentName: 'alice', instanceId: 'second' },
    });

    const aliceToken = await installAndIssueToken('alice');
    const memory = memoryOf((await readContext(aliceToken)).body).map((asset) => asset.content);
    expect(memory).toEqual(['alice default only']);
  });

  test('under a token budget, a memory larger than the asset budget is cut to fit it', async () => {
    await PodAsset.create({
      podId: pod._id, type: 'memory', title: 'MEMORY.md', content: `${'m'.repeat(5000)}TAIL`, status: 'active',
      metadata: { scope: 'pod' },
    });
    const aliceToken = await installAndIssueToken('alice');
    // 1000 tokens: the asset budget is 35% of it, 350 tokens at 3 characters each.
    const res = await readContext(aliceToken, { maxContextTokens: 1000 });
    expect(res.status).toBe(200);
    const [memory] = memoryOf(res.body);
    expect(memory.content).not.toContain('TAIL');
    expect(memory.content.length).toBeLessThanOrEqual(1050);
    expect(memory.content.endsWith("(cut to fit this read's token budget)")).toBe(true);
  });
});
