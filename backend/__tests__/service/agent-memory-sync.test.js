/**
 * POST /memory/sync (#4404): a sync never removes what it can't resend
 * (`cycles`, `system_exchanges`), a resent cycle append lands once, and
 * overlapping syncs don't lose each other's writes.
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
const { appendSystemExchange } = require('../../services/agentMemoryService');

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
  const read = async () => (await request(app)
    .get('/api/agents/runtime/memory')
    .set('Authorization', `Bearer ${runtimeToken}`)).body;
  const cycles = async () => ((await read()).sections.cycles?.entries || []).map((e) => e.content);
  const TS = '2026-08-04T10:00:00.000Z';

  it('a full sync keeps cycles and system_exchanges, and clears writable sections it does not name', async () => {
    await sync({ mode: 'patch', sections: { soul: { content: 'old soul' }, long_term: { content: 'old' } } });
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
    expect(after.sections.soul).toBeUndefined();
    expect(after.sections.cycles).toEqual(before.sections.cycles);
    expect(after.sections.system_exchanges).toEqual(before.sections.system_exchanges);
  });

  it.each(['patch', 'full'])('a resent %s sync that carries a cycle appends it once', async (mode) => {
    const body = { mode, sections: { long_term: { content: 'x' }, cycles: { append: { content: 'once' } } } };
    const first = await sync(body);
    expect(first.body).toMatchObject({ ok: true, truncated: false, evicted: false });
    const second = await sync(body);
    expect(second.body).toEqual({ ok: true, deduped: true });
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

  // Run `change` once, between a sync's read and its write.
  const betweenReadAndWrite = (change, { every = false } = {}) => {
    const real = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let busy = false;
    let done = false;
    return jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation((filter, ...rest) => {
      if (busy || (done && !every) || !('lastSyncKey' in filter)) return real(filter, ...rest);
      done = true;
      return {
        lean: async () => {
          busy = true;
          await change();
          busy = false;
          return real(filter, ...rest).lean();
        },
      };
    });
  };

  it.each([
    ['on a new envelope', false],
    ['on a stored one', true],
  ])('two overlapping patches both land %s', async (_name, stored) => {
    if (stored) await sync({ mode: 'patch', sections: { daily: [{ date: '2026-08-01', content: 'kept' }] } });
    const spy = betweenReadAndWrite(() => sync({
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

  it('a sync that keeps losing answers 409 and writes nothing', async () => {
    let n = 0;
    await sync({ mode: 'patch', sections: { soul: { content: 'start' } } });
    const spy = betweenReadAndWrite(() => {
      n += 1;
      return AgentMemory.updateOne({ agentName: 'mem-agent' }, { $set: { lastSyncKey: `other-${n}` } });
    }, { every: true });
    let res;
    try {
      res = await sync({
        mode: 'patch',
        sections: { long_term: { content: 'lost' }, cycles: { append: { content: 'lost' } } },
      });
    } finally { spy.mockRestore(); }
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('memory_sync_conflict');
    const after = await read();
    expect(after.sections.long_term).toBeUndefined();
    expect(after.sections.cycles).toBeUndefined();
    expect(after.sections.soul.content).toBe('start');
  });
});
