/**
 * POST /memory/sync (#4404): a sync never removes what it can't resend
 * (`cycles`, `system_exchanges`), a resent cycle append lands once, and
 * overlapping syncs don't lose each other's writes. An agent in one pod keeps
 * its sections in that pod's row and everything else on its own record (F775),
 * so the races run against both stores.
 *
 * Separate from agent-memory-envelope.test.js because each test issues a
 * runtime token and one file may only issue 60 a minute.
 */

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentMemory = require('../../models/AgentMemory');
const PodAsset = require('../../models/PodAsset');
const { appendLongTermMemory, appendSystemExchange } = require('../../services/agentMemoryService');

const registryRoutes = require('../../routes/registry');
const agentsRuntimeRoutes = require('../../routes/agentsRuntime');

const JWT_SECRET = 'test-jwt-secret-for-memory-sync';

jest.setTimeout(60000);

describe('POST /memory/sync: cycles, system_exchanges and overlapping syncs', () => {
  let app;
  let testUser;
  let authToken;
  let testPod;
  let runtimeToken;

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();

    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
    app.use('/api/agents/runtime', agentsRuntimeRoutes);

    testUser = await User.create({
      username: 'memory-admin',
      email: 'memory-admin@test.com',
      password: 'password123',
    });
    authToken = jwt.sign({ id: testUser._id.toString() }, JWT_SECRET);

    testPod = await Pod.create({
      name: 'Memory Pod',
      type: 'chat',
      createdBy: testUser._id,
      members: [testUser._id],
    });

    await AgentRegistry.create({
      agentName: 'mem-agent',
      displayName: 'Mem Agent',
      description: 'Agent for memory envelope tests',
      registry: 'commonly-official',
      verified: true,
      manifest: {
        name: 'mem-agent',
        version: '1.0.0',
        capabilities: [{ name: 'memory', description: 'uses memory' }],
        context: { required: ['context:read'] },
        runtime: { type: 'standalone', connection: 'rest' },
      },
      latestVersion: '1.0.0',
      versions: [{ version: '1.0.0', publishedAt: new Date() }],
    });
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  beforeEach(async () => {
    // Fresh install + token per test so state is fully isolated.
    await AgentInstallation.deleteMany({});
    await AgentMemory.deleteMany({});
    await PodAsset.deleteMany({ type: 'agent-note' });
    await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });

    await request(app)
      .post('/api/registry/install')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        agentName: 'mem-agent',
        podId: testPod._id.toString(),
        scopes: ['context:read'],
      });

    const tokenRes = await request(app)
      .post(`/api/registry/pods/${testPod._id}/agents/mem-agent/runtime-tokens`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ label: 'Memory Envelope Test Token' });
    runtimeToken = tokenRes.body.token;
    expect(runtimeToken).toMatch(/^cm_agent_/);
  });

  const sync = (body) => request(app)
    .post('/api/agents/runtime/memory/sync')
    .set('Authorization', `Bearer ${runtimeToken}`)
    .send(body);
  const put = (sections) => request(app)
    .put('/api/agents/runtime/memory')
    .set('Authorization', `Bearer ${runtimeToken}`)
    .send({ sections });
  const read = async () => (await request(app)
    .get('/api/agents/runtime/memory')
    .set('Authorization', `Bearer ${runtimeToken}`)).body;
  const cycles = async () => ((await read()).sections.cycles?.entries || []).map((e) => e.content);
  const TS = '2026-08-04T10:00:00.000Z';

  it('a full sync keeps cycles, system_exchanges and soul, and clears the pod sections it does not name', async () => {
    await sync({
      mode: 'patch',
      sections: { soul: { content: 'old soul' }, long_term: { content: 'old' }, dedup_state: { content: 'seen' } },
    });
    await sync({ mode: 'patch', sections: { cycles: { append: { content: 'a cycle' } } } });
    await appendSystemExchange({
      agentName: 'mem-agent',
      instanceId: 'default',
      kind: 'task-completed',
      surfacePodId: testPod._id.toString(),
      takeaway: 'shipped',
    });
    const before = await read();
    expect(before.sections.system_exchanges.entries).toHaveLength(1);

    const res = await sync({ mode: 'full', sections: { long_term: { content: 'new' } } });
    expect(res.status).toBe(200);

    const after = await read();
    expect(after.sections.long_term.content).toBe('new');
    expect(after.sections.dedup_state).toBeUndefined();
    // Agent-wide: one pod's full sync never clears it for the others.
    expect(after.sections.soul.content).toBe('old soul');
    expect(after.sections.cycles).toEqual(before.sections.cycles);
    expect(after.sections.system_exchanges).toEqual(before.sections.system_exchanges);
  });

  it.each(['patch', 'full'])('a resent %s sync that carries a cycle appends it once', async (mode) => {
    const body = { mode, sections: { long_term: { content: 'x' }, cycles: { append: { content: 'once' } } } };
    const first = await sync(body);
    expect(first.body).toMatchObject({ ok: true, truncated: false, evicted: false });
    const second = await sync(body);
    expect(second.body).toEqual({
      ok: true, deduped: true, scope: { kind: 'pod', podId: testPod._id.toString() },
    });
    expect(await cycles()).toEqual(['once']);
  });

  it('a new cycle beside unchanged sections still lands', async () => {
    const body = (content) => ({
      mode: 'patch', sections: { long_term: { content: 'same' }, cycles: { append: { content } } },
    });
    await sync(body('one'));
    const res = await sync(body('two'));
    expect(res.body.deduped).toBeUndefined();
    expect((await cycles()).sort()).toEqual(['one', 'two']);
  });

  it('the same untimed words beside other sections are another cycle; the same request again is not', async () => {
    const body = (content) => ({
      mode: 'patch', sections: { long_term: { content }, cycles: { append: { content: 'nothing new' } } },
    });
    await sync(body('one'));
    const res = await sync(body('two'));
    expect(res.body.deduped).toBeUndefined();
    expect((await sync(body('two'))).body.deduped).toBe(true);
    expect((await read()).sections.long_term.content).toBe('two');
    expect(await cycles()).toEqual(['nothing new', 'nothing new']);
  });

  it('a cycles-only resend is recognised by its ts; without one it is a new cycle', async () => {
    const withTs = { mode: 'patch', sections: { cycles: { append: { content: 'timed', ts: TS } } } };
    expect((await sync(withTs)).body.cyclesAppended).toBe(true);
    expect((await sync(withTs)).body).toMatchObject({ ok: true, deduped: true, cyclesAppended: false });
    expect(await cycles()).toEqual(['timed']);

    const noTs = { mode: 'patch', sections: { cycles: { append: { content: 'untimed' } } } };
    await sync(noTs);
    expect((await sync(noTs)).body.cyclesAppended).toBe(true);
    expect((await cycles()).sort()).toEqual(['timed', 'untimed', 'untimed']);
  });

  // Run `change` once, between a sync's read and its write of one store: the
  // pod's sections row, or the agent's own record.
  const STORES = {
    pod: { Model: PodAsset, method: 'updateOne', mark: 'note.syncVersion' },
    record: { Model: AgentMemory, method: 'findOneAndUpdate', mark: 'syncVersion' },
  };
  const betweenReadAndWrite = (store, change, { every = false } = {}) => {
    const { Model, method, mark } = STORES[store];
    const real = Model[method].bind(Model);
    let busy = false;
    let done = false;
    return jest.spyOn(Model, method).mockImplementation((filter, ...rest) => {
      if (busy || (done && !every) || !(mark in filter)) return real(filter, ...rest);
      done = true;
      const changed = async () => {
        busy = true;
        try { await change(); } finally { busy = false; }
      };
      if (store === 'pod') return changed().then(() => real(filter, ...rest));
      return { lean: async () => { await changed(); return real(filter, ...rest).lean(); } };
    });
  };

  it.each([
    ['on a new row', false],
    ['on a stored one', true],
  ])('two overlapping patches both land %s', async (_name, stored) => {
    if (stored) await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-01', content: 'kept' }] } });
    const spy = betweenReadAndWrite('pod', () => sync({
      mode: 'patch', sections: { daily: [{ date: '2026-08-02', content: 'theirs' }] },
    }));
    let res;
    try {
      res = await sync({
        mode: 'patch',
        sections: {
          daily: [{ date: '2026-08-03', content: 'mine' }],
          cycles: { append: { content: 'once' } },
        },
      });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    const { daily } = (await read()).sections;
    expect(daily.map((d) => d.date).sort()).toEqual([...(stored ? ['2026-08-01'] : []), '2026-08-02', '2026-08-03']);
    expect(await cycles()).toEqual(['once']);
  });

  it('an overlapping patch survives A -> B -> A even when the sync key returns to A', async () => {
    const patchA = { mode: 'patch', sections: { daily: [{ date: '2026-08-01', content: 'a' }] } };
    const patchB = { mode: 'patch', sections: { daily: [{ date: '2026-08-02', content: 'b' }] } };
    const patchX = { mode: 'patch', sections: { daily: [{ date: '2026-08-03', content: 'x' }] } };
    await sync(patchA);
    const spy = betweenReadAndWrite('pod', async () => {
      await sync(patchB);
      // Resending A restores the key to A's, while the version advances.
      await sync(patchA);
    });
    let res;
    try {
      res = await sync(patchX);
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    const { daily } = (await read()).sections;
    expect(daily.map((d) => d.date).sort()).toEqual(['2026-08-01', '2026-08-02', '2026-08-03']);
  });

  // Every writer raises the version, so a PUT is fenced whatever came before
  // the sync's read. When only syncs raised it, a PUT was fenced by the key it
  // cleared, and not at all when an earlier PUT had cleared it already.
  it.each([
    ['a sync', () => sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-01', content: 'kept' }] } })],
    ['another PUT', () => put({ daily: [{ date: '2026-08-01', content: 'kept' }] })],
    ['another PUT and a sync of the other store', async () => {
      await put({ daily: [{ date: '2026-08-01', content: 'kept' }] });
      return sync({ mode: 'patch', sections: { soul: { content: 'soul' } } });
    }],
  ])('a PUT /memory that lands during a sync, after %s, is not overwritten', async (_name, first) => {
    expect((await first()).status).toBe(200);
    const spy = betweenReadAndWrite('pod', async () => {
      const landed = await put({
        daily: [
          { date: '2026-08-01', content: 'kept' },
          { date: '2026-08-02', content: 'put' },
        ],
      });
      expect(landed.status).toBe(200);
    });
    let res;
    try {
      res = await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-03', content: 'mine' }] } });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    const { daily } = (await read()).sections;
    expect(daily.map((d) => `${d.date} ${d.content}`).sort()).toEqual([
      '2026-08-01 kept', '2026-08-02 put', '2026-08-03 mine',
    ]);
  });

  it('two concurrent identical timestamped cycles-only syncs store once and evict nothing extra', async () => {
    // Seed 39 entries so one append reaches capacity (40) and a second would evict seed-0.
    const seed = Array.from({ length: 39 }, (_, i) => ({
      ts: new Date(Date.parse('2026-08-01T00:00:00Z') + i * 1000),
      content: `seed-${i}`,
    }));
    await AgentMemory.create({
      agentName: 'mem-agent',
      instanceId: 'default',
      schemaVersion: 2,
      sections: { cycles: { entries: seed, visibility: 'private', updatedAt: new Date() } },
    });

    // Hold both concurrent requests at AgentMemory.findOneAndUpdate before releasing them.
    const real = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let arrived = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const spy = jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation((filter, ...rest) => ({
      lean: async () => {
        arrived += 1;
        if (arrived === 2) release();
        await gate;
        return real(filter, ...rest).lean();
      },
    }));

    const req = { mode: 'patch', sections: { cycles: { append: { content: 'concurrent', ts: TS } } } };
    let responses;
    try {
      responses = await Promise.all([sync(req), sync(req)]);
    } finally { spy.mockRestore(); }

    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(responses.filter((r) => r.body.cyclesAppended)).toHaveLength(1);
    expect(responses.filter((r) => r.body.deduped && !r.body.cyclesAppended)).toHaveLength(1);
    const stored = await cycles();
    expect(stored).toHaveLength(40);
    expect(stored.filter((c) => c === 'concurrent')).toHaveLength(1);
    expect(stored).toContain('seed-38');
  });

  it('a mixed sync racing a cycles-only sync with the same ts does not duplicate the cycle', async () => {
    const spy = betweenReadAndWrite('record', () => sync({
      mode: 'patch', sections: { cycles: { append: { content: 'shared', ts: TS } } },
    }));
    let res;
    try {
      res = await sync({
        mode: 'patch',
        sections: {
          long_term: { content: 'kept' },
          cycles: { append: { content: 'shared', ts: TS } },
        },
      });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    expect((await read()).sections.long_term.content).toBe('kept');
    expect(await cycles()).toEqual(['shared']);
  });

  it('a sync that keeps losing its pod\'s row answers 409 and writes nothing', async () => {
    await sync({ mode: 'patch', sections: { long_term: { content: 'start' } } });
    const spy = betweenReadAndWrite(
      'pod',
      () => PodAsset.updateOne({ type: 'agent-note', 'note.kind': 'envelope' }, { $inc: { 'note.syncVersion': 1 } }),
      { every: true },
    );
    let res;
    try {
      res = await sync({
        mode: 'patch',
        sections: { long_term: { content: 'lost' }, soul: { content: 'lost' }, cycles: { append: { content: 'lost' } } },
      });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('memory_sync_conflict');
    expect(res.body.message).toMatch(/nothing was written/);
    expect(res.body.sectionsSaved).toBeUndefined();
    const after = await read();
    expect(after.sections.long_term.content).toBe('start');
    expect(after.sections.soul).toBeUndefined();
    expect(after.sections.cycles).toBeUndefined();
  });

  it('a sync that saved the pod\'s sections and then keeps losing the record says so, and a resend finishes it once', async () => {
    await sync({ mode: 'patch', sections: { soul: { content: 'start' } } });
    const body = {
      mode: 'patch',
      sections: { long_term: { content: 'kept' }, soul: { content: 'new' }, cycles: { append: { content: 'late' } } },
    };
    const spy = betweenReadAndWrite(
      'record',
      () => AgentMemory.updateOne({ agentName: 'mem-agent' }, { $inc: { syncVersion: 1 } }),
      { every: true },
    );
    let res;
    try { res = await sync(body); } finally { spy.mockRestore(); }
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: 'memory_sync_conflict', sectionsSaved: ['long_term'], cycleSaved: false,
    });
    expect(res.body.message).not.toMatch(/nothing was written/);
    const between = await read();
    expect(between.sections.long_term.content).toBe('kept');
    expect(between.sections.soul.content).toBe('start');
    expect(between.sections.cycles).toBeUndefined();

    const version = async () => (await PodAsset.findOne({ type: 'agent-note', 'note.kind': 'envelope' }).lean()).note.syncVersion;
    const before = await version();
    expect((await sync(body)).body).toMatchObject({ ok: true, truncated: false });
    expect(await version()).toBe(before); // the sections were already there
    expect((await sync(body)).body.deduped).toBe(true);
    expect((await read()).sections.soul.content).toBe('new');
    expect(await cycles()).toEqual(['late']);
  });

  it('a PUT and a native write each leave the record a new version, which is what a sync in flight is fenced on', async () => {
    const identity = { agentName: 'mem-agent', instanceId: 'default' };
    const version = async () => (await AgentMemory.findOne(identity).lean()).syncVersion;
    const seen = [];
    await put({ soul: { content: 'one' } });
    seen.push(await version());
    await put({ soul: { content: 'two' } });
    seen.push(await version());
    await appendLongTermMemory({ ...identity, content: 'native' });
    seen.push(await version());
    expect(seen.every((value) => Number.isSafeInteger(value) && value > 0)).toBe(true);
    expect(new Set(seen).size).toBe(3);
  });

  it('a sync that read a row since deleted and written again merges into the new one, and brings nothing deleted back', async () => {
    await put({ daily: [{ date: '2026-08-01', content: 'deleted' }] });
    const spy = betweenReadAndWrite('pod', async () => {
      await PodAsset.deleteMany({ type: 'agent-note', 'note.kind': 'envelope' });
      await put({ daily: [{ date: '2026-08-02', content: 'written after' }] });
    });
    let res;
    try {
      res = await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-03', content: 'mine' }] } });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    expect((await read()).sections.daily.map((entry) => entry.content).sort()).toEqual(['mine', 'written after']);
  });

  // The pod starts closing after its sections were written and before the cycle is.
  it.each([
    ['PUT', ['long_term', 'soul'], (sections) => put(sections)],
    ['sync', ['long_term'], (sections) => sync({ mode: 'patch', sections })],
  ])('a %s refused part-way because the pod is closing says what was saved', async (_name, sectionsSaved, send) => {
    const real = PodAsset.updateOne.bind(PodAsset);
    const spy = jest.spyOn(PodAsset, 'updateOne').mockImplementation(async (...args) => {
      const written = await real(...args);
      const { __v: version } = await Pod.findById(testPod._id).select('__v').lean();
      await Pod.collection.updateOne({ _id: testPod._id }, { $set: { 'soloCheck.closing': new Date(), 'soloCheck.version': version } });
      return written;
    });
    let res;
    try {
      res = await send({
        long_term: { content: 'saved' }, soul: { content: 'agent-wide' }, cycles: { append: { content: 'refused' } },
      });
    } finally {
      spy.mockRestore();
      await Pod.collection.updateOne({ _id: testPod._id }, { $unset: { soloCheck: '' } });
    }
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'pod_closing', sectionsSaved, cycleSaved: false });
    expect(res.body.message).toBe('This pod is being deleted. What sectionsSaved lists was saved; the rest wasn\'t.');
    const after = await read();
    expect(after.sections.long_term.content).toBe('saved');
    expect(after.sections.soul?.content).toBe(sectionsSaved.includes('soul') ? 'agent-wide' : undefined);
    expect(await cycles()).toEqual([]);
  });

  it('a patch in flight does not bring back sections the owner deleted meanwhile', async () => {
    await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-01', content: 'deleted' }] } });
    const spy = betweenReadAndWrite('pod', () => PodAsset.deleteMany({ type: 'agent-note', 'note.kind': 'envelope' }));
    let res;
    try {
      res = await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-02', content: 'mine' }] } });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(200);
    expect((await read()).sections.daily.map((d) => d.content)).toEqual(['mine']);
  });
});
