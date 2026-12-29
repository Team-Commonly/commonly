/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * What a self-run agent's turn cost, on real PostgreSQL and real owner records:
 * whose yes lets a row be stored, what the row holds, and what deletes it.
 */
const mongoose = require('mongoose');
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const id = () => new mongoose.Types.ObjectId();
const DAY_MS = 24 * 60 * 60 * 1000;
const YES = { usageEvents: true, agentTurnUsage: true };

real('agent turn usage', () => {
  let database;
  let pool;
  let User;
  let Pod;
  let AgentInstallation;
  let usage;
  let turnUsageOwner;
  let purgeSyntheticAccounts;

  beforeAll(async () => {
    await setupMongoDb();
    database = await createRealPgSchema();
    pool = database.pool;
    mockDbPg.pool = pool;
    await runPgMigrations(pool);
    /* eslint-disable global-require -- loaded after the pool holder is filled */
    User = require('../../models/User');
    Pod = require('../../models/Pod');
    ({ AgentInstallation } = require('../../models/AgentRegistry'));
    usage = require('../../repositories/agentTurnUsageRepository');
    ({ turnUsageOwner } = require('../../services/turnUsageSetting'));
    ({ purgeSyntheticAccounts } = require('../../services/syntheticAccountPurgeService'));
    /* eslint-enable global-require */
  }, 60000);
  afterAll(async () => { await database?.close(); await closeMongoDb(); });
  afterEach(async () => { await clearMongoDb(); await pool.query('TRUNCATE agent_turn_usage RESTART IDENTITY'); });

  const person = async (fields = {}) => {
    const row = { _id: id(), username: `p-${id()}`, email: `${id()}@fixture.test`, isBot: false, createdAt: new Date('2026-10-15'), ...fields };
    await User.collection.insertOne(row);
    return row;
  };
  const turn = (fields = {}) => ({
    ownerUserId: String(id()), agentUserId: String(id()), podId: String(id()), adapter: 'codex', model: 'gpt-5.6',
    wake: 'chat.mention', events: 2, resumed: true, input: 0, cacheRead: 9321, cacheWrite: null, output: 141,
    requests: 3, toolCalls: 1, subagents: null, compacted: false, outcome: 'posted', ...fields,
  });
  const rows = async () => (await pool.query('SELECT * FROM agent_turn_usage ORDER BY id')).rows;

  test('a row keeps each count in its own column, and an unknown apart from a zero', async () => {
    const stored = turn();
    const now = new Date('2026-12-20T10:00:00Z');
    await usage.recordTurnUsage(stored, now);
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      owner_user_id: stored.ownerUserId, agent_user_id: stored.agentUserId, pod_id: stored.podId, adapter: 'codex',
      model: 'gpt-5.6', wake: 'chat.mention', events: 2, resumed: true, cache_write_tokens: null, requests: 3,
      tool_calls: 1, subagents: null, compacted: false, outcome: 'posted', at: now,
    });
    // BIGINT columns come back as text.
    expect([row.input_tokens, row.cache_read_tokens, row.output_tokens].map(Number)).toEqual([0, 9321, 141]);
    expect(row.input_tokens).not.toBeNull();
  });

  test('the daily job deletes only what is past the retention', async () => {
    const now = new Date('2026-12-20T10:00:00Z');
    const kept = turn();
    const cutOff = now.getTime() - usage.TURN_USAGE_RETENTION_DAYS * DAY_MS;
    await usage.recordTurnUsage(turn(), new Date(cutOff - 1000));
    await usage.recordTurnUsage(kept, new Date(cutOff));
    expect(await usage.deleteExpiredTurnUsage(now)).toBe(1);
    expect((await rows()).map((row) => row.pod_id)).toEqual([kept.podId]);
  });

  test("deleting one owner's rows leaves another's, in the same pod too", async () => {
    const [gone, kept] = [String(id()), String(id())];
    const podId = String(id());
    await usage.recordTurnUsage(turn({ ownerUserId: gone, podId }));
    await usage.recordTurnUsage(turn({ ownerUserId: gone }));
    await usage.recordTurnUsage(turn({ ownerUserId: kept, podId }));
    await usage.deleteTurnUsageFor(gone);
    expect((await rows()).map((row) => row.owner_user_id)).toEqual([kept]);
  });

  describe('whose yes counts', () => {
    const agentIn = async (installer, owner) => {
      const podId = id();
      const agentUser = await person({
        username: 'kai', isBot: true, botMetadata: { agentName: 'kai', instanceId: 'default', ...(owner ? { ownerUserId: owner._id } : {}) },
      });
      await AgentInstallation.create({ agentName: 'kai', instanceId: 'default', podId, version: '1.0.0', installedBy: installer._id });
      return [agentUser, String(podId)];
    };

    test("the owner on the agent's record comes before the installer, both ways", async () => {
      const [yes, no] = [await person({ preferences: YES }), await person()];
      expect(await turnUsageOwner(...await agentIn(no, yes))).toBe(String(yes._id));
      await User.deleteOne({ username: 'kai' });
      expect(await turnUsageOwner(...await agentIn(yes, no))).toBeNull();
    });

    test('with no owner on the record, the installer decides', async () => {
      const yes = await person({ preferences: YES });
      expect(await turnUsageOwner(...await agentIn(yes))).toBe(String(yes._id));
    });

    test.each([
      ['neither', {}], ['only the main switch', { usageEvents: true }], ['only the agents yes', { agentTurnUsage: true }],
    ])('with %s set, nobody', async (_name, preferences) => {
      expect(await turnUsageOwner(...await agentIn(await person({ preferences })))).toBeNull();
    });
  });

  test("a synthetic account's purge takes its pod's rows and no others", async () => {
    const name = 'eng-smoke-journey-1015124709';
    const human = await person({ username: name, email: `${name}@ops.commonly.invalid` });
    const pod = { _id: id(), name: 'My Workspace', type: 'chat', createdBy: human._id, members: [human._id] };
    await Pod.collection.insertOne(pod);
    const other = turn();
    await usage.recordTurnUsage(turn({ podId: String(pod._id) }));
    await usage.recordTurnUsage(other);
    await purgeSyntheticAccounts({ apply: true, now: new Date('2026-10-25'), pool });
    expect(await User.findById(human._id)).toBeNull();
    expect((await rows()).map((row) => row.pod_id)).toEqual([other.podId]);
  }, 30000);
});
