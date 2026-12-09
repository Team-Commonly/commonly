/**
 * F799: the memory write fence.
 *
 * When an account deletion's memory pass (F722) clears the memory of an agent
 * that only ever worked with that person, it leaves a tombstone in the
 * agent's memory record: no content, and the time it cleared it
 * (memoryClearedAt). Every write that puts content into memory carries the
 * moment it was authorized, and lands only on a record cleared before that.
 * A write authorized before the pass (a runtime request that stalled past its
 * auth check, a native turn, a trigger, a person's edit) is refused, so
 * nothing the pass cleared comes back. A writer authorized after it, someone
 * who installs the agent next, writes as usual and the tombstone goes. A
 * normal uninstall never clears memory, so identity continuity holds.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockPg.query(...args) } }));
jest.mock('../../services/billingService', () => ({
  stripe: () => null,
  cancelSubscriptionForDeletion: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../services/agentComputerBroker', () => ({ agentComputerBroker: {}, agentComputerEnabled: false }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentMemory = require('../../models/AgentMemory');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { hash } = require('../../utils/secret');
const { deleteOwnAccount, sweepAccountDeletions } = require('../../services/accountDeletionService');
const { recordInstaller } = require('../../repositories/agentInstallerRepository');
const {
  deleteMemoryThatGoes, identitiesWithMemoryInstalledBy,
} = require('../../services/agentMemoryRetention');
const {
  appendCycle, appendLongTermMemory, appendSystemExchange,
} = require('../../services/agentMemoryService');
const { recordAgentDmLoopTrip } = require('../../services/systemExchangeTriggers');
const { soloPodSettle } = require('../../services/soloPodService');

const password = 'Delete-this-account-123!';
const SECRET = 'agent-memory-fence-test';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const RUNTIME = '/api/agents/runtime';
const scout = { agentName: 'scout', instanceId: 'default' };

jest.setTimeout(60000);

describe('the memory write fence (F799)', () => {
  let seq = 0;
  let app;
  const SETTLE = soloPodSettle.ms;

  beforeAll(async () => {
    soloPodSettle.ms = 0;
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    await AgentMemory.syncIndexes();
    mockPg = await setupPgDb();
    await mockPg.query(`CREATE TABLE IF NOT EXISTS users (_id VARCHAR(24) PRIMARY KEY,
      username VARCHAR(100), profile_picture TEXT, is_bot BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_claims (message_id TEXT PRIMARY KEY,
      pod_id TEXT NOT NULL, claimed_by TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_reactions (id SERIAL PRIMARY KEY,
      message_id TEXT NOT NULL, user_id VARCHAR(24) NOT NULL, emoji VARCHAR(32) NOT NULL,
      UNIQUE (message_id, user_id, emoji))`);
    if (process.env.INTEGRATION_TEST !== 'true') {
      // eslint-disable-next-line global-require
      const { readFileSync } = require('fs');
      // eslint-disable-next-line global-require
      const { join } = require('path');
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0029_hand_backs.sql'), 'utf8'));
      await mockPg.query(readFileSync(
        join(__dirname, '../../config/migrations/0041_hand_back_work_snapshot.sql'), 'utf8',
      ));
    }
    app = express();
    app.use(express.json());
    /* eslint-disable global-require */
    app.use(RUNTIME, require('../../routes/agentsRuntime'));
    app.use('/api/agent-memory', require('../../routes/agentMemoryView'));
    app.use('/api/agent-profile', require('../../routes/agentProfile'));
    /* eslint-enable global-require */
  });
  beforeEach(async () => {
    await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
    await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() - 2 * DAY)]);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    soloPodSettle.ms = 0;
    await clearMongoDb();
    await clearPgDb();
    await mockPg.query('DELETE FROM users');
    await mockPg.query('DELETE FROM message_claims');
    await mockPg.query('DELETE FROM message_reactions');
    await mockPg.query('DELETE FROM hand_backs');
  });
  afterAll(async () => {
    soloPodSettle.ms = SETTLE;
    await closeMongoDb();
    await closePgDb();
  });

  const person = (fields = {}) => {
    seq += 1;
    return User.create({
      username: `fence-person-${seq}`, email: `fence-person-${seq}@example.test`, password, ...fields,
    });
  };
  const runtimeToken = (name) => `cm_agent_fence_${name}_${seq}`;
  const bot = async (name, instanceId = 'default') => {
    const created = await person({ isBot: true, botMetadata: { agentName: name, instanceId } });
    const token = runtimeToken(name);
    await User.updateOne({ _id: created._id },
      { $set: { agentRuntimeTokens: [{ tokenHash: hash(token), label: 'fence', createdAt: new Date() }] } });
    return Object.assign(created, { token });
  };
  const pod = async (creator, members, type = 'chat') => {
    seq += 1;
    const created = await Pod.create({
      name: `Pod ${seq}`, type, createdBy: creator._id, members: members.map((member) => member._id),
    });
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      [String(created._id), created.name, type, String(creator._id)]);
    for (const member of members) {
      // eslint-disable-next-line no-await-in-loop
      await mockPg.query('INSERT INTO pod_members (pod_id,user_id) VALUES ($1,$2)',
        [String(created._id), String(member._id)]);
    }
    return created;
  };
  const say = (where, who, content = 'hello') => {
    seq += 1;
    return mockPg.query('INSERT INTO messages (id,pod_id,user_id,content,message_type) VALUES ($1,$2,$3,$4,$5)',
      [String(seq), String(where._id), String(who._id), content, 'text']);
  };
  const install = async (name, where, by) => {
    await recordInstaller(name, 'default', by._id, where._id);
    await AgentInstallation.collection.insertOne({
      agentName: name, podId: where._id, instanceId: 'default', installedBy: by._id, status: 'active',
      version: '1.0.0', createdAt: new Date(), updatedAt: new Date(),
    });
  };
  const cycleIn = (...pods) => ({
    cycles: { entries: pods.map((where) => ({ ts: new Date(), podId: String(where._id), content: 'x' })) },
  });
  const memory = (name, sections = {}) => AgentMemory.create({
    agentName: name, instanceId: 'default', content: '', sections,
  });
  /** Records with content: anything but a tombstone. */
  const contentOf = (name) => AgentMemory.find({ agentName: name, memoryTombstone: { $ne: true } }).lean();
  const recordsOf = (name) => AgentMemory.find({ agentName: name }).lean();

  /** One person, an agent only they installed, in their workspace. */
  const alone = async ({ name = 'scout', withMemory = true } = {}) => {
    const ada = await person();
    const agent = await bot(name);
    const workspace = await pod(ada, [ada, agent]);
    await say(workspace, ada, 'my notes');
    await install(name, workspace, ada);
    if (withMemory) await memory(name, cycleIn(workspace));
    return { ada, agent, workspace };
  };

  /** Their delete request, then sweep rounds until the memory pass is done. */
  const deleteAndFinishPass = async (who) => {
    await deleteOwnAccount(String(who._id), '', password);
    for (let round = 0; round < 6; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sweepAccountDeletions();
      // eslint-disable-next-line no-await-in-loop
      const receipt = await AccountDeletion.findById(who._id).lean();
      if (receipt?.memoryCheckedAt) return receipt;
    }
    throw new Error('the memory pass never finished');
  };

  /**
   * Hold the next AgentMemory.findOneAndUpdate that `matches` its filter until
   * released: a write already past its auth check, stalled.
   */
  const stallWrite = (matches = () => true) => {
    const realFindOneAndUpdate = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let entered;
    let release;
    const reached = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let held = false;
    jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation((...args) => {
      const query = realFindOneAndUpdate(...args);
      if (held || !matches(args[0] || {})) return query;
      held = true;
      const exec = query.exec.bind(query);
      query.exec = async (...execArgs) => {
        entered();
        await gate;
        return exec(...execArgs);
      };
      return query;
    });
    return { reached, release: () => release() };
  };

  const expectOnlyTombstone = async (name = 'scout') => {
    expect(await contentOf(name)).toHaveLength(0);
    const records = await recordsOf(name);
    expect(records.length).toBeGreaterThan(0);
    records.forEach((record) => {
      expect(record.memoryTombstone).toBe(true);
      expect(record.memoryClearedAt).toBeInstanceOf(Date);
      expect(record.sections).toBeUndefined();
    });
  };

  const expectRefused = (promise) => expect(promise).rejects.toMatchObject({ code: 'memory_cleared' });

  describe('a write authorized before the pass is refused', () => {
    test('a stalled PUT /memory gets 409 memory_cleared, and leaves only the tombstone', async () => {
      const { ada, agent } = await alone();
      const stalled = stallWrite();
      const put = request(app).put(`${RUNTIME}/memory`)
        .set('Authorization', `Bearer ${agent.token}`).send({ content: 'late note' })
        .then((res) => res);
      await stalled.reached;

      await deleteAndFinishPass(ada);
      stalled.release();
      const res = await put;

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('memory_cleared');
      await expectOnlyTombstone();
    });

    test('a stalled POST /memory/sync gets 409 memory_cleared', async () => {
      const { ada, agent } = await alone();
      const stalled = stallWrite();
      const sync = request(app).post(`${RUNTIME}/memory/sync`)
        .set('Authorization', `Bearer ${agent.token}`)
        .send({ mode: 'full', sections: { long_term: { content: 'late', visibility: 'private' } } })
        .then((res) => res);
      await stalled.reached;

      await deleteAndFinishPass(ada);
      stalled.release();
      const res = await sync;

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('memory_cleared');
      await expectOnlyTombstone();
    });

    test('a stalled cycles append through PUT /memory gets 409 memory_cleared', async () => {
      const { ada, agent } = await alone();
      const stalled = stallWrite();
      const put = request(app).put(`${RUNTIME}/memory`)
        .set('Authorization', `Bearer ${agent.token}`)
        .send({ sections: { cycles: { append: { content: 'late cycle' } } } })
        .then((res) => res);
      await stalled.reached;

      await deleteAndFinishPass(ada);
      stalled.release();
      const res = await put;

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('memory_cleared');
      await expectOnlyTombstone();
    });

    test('appendCycle authorized before the pass is refused', async () => {
      const { ada } = await alone();
      const authAt = new Date();
      await deleteAndFinishPass(ada);

      await expectRefused(appendCycle({ ...scout, content: 'late cycle', authAt }));
      await expectOnlyTombstone();
    });

    test('a native memory write from a turn that started before the pass is refused', async () => {
      const { ada } = await alone();
      const authAt = new Date();
      await deleteAndFinishPass(ada);

      await expectRefused(appendLongTermMemory({ ...scout, content: 'late note', authAt }));
      // The native tool answers the model instead of crashing the turn.
      // eslint-disable-next-line global-require
      const { dispatchTool } = require('../../services/nativeRuntimeService');
      // eslint-disable-next-line global-require
      const { GivenAddresses } = require('../../services/webAddressProvenance');
      const result = await dispatchTool('commonly_write_memory', { content: 'late note' }, {
        ...scout, podId: '507f1f77bcf86cd799439011', displayName: 'Scout', installation: {},
        installationConfig: {}, ownUserId: null, givenAddresses: new GivenAddresses(), memoryAuthAt: authAt,
      });
      expect(result.content).toMatchObject({ ok: false, written: false, reason: 'memory_cleared' });
      await expectOnlyTombstone();
    });

    test('a native turn counts from when its installation was read, not when the turn started', async () => {
      const { ada, workspace } = await alone();
      // eslint-disable-next-line global-require
      const AgentEventService = require('../../services/agentEventService');
      // eslint-disable-next-line global-require
      const { memoryAuthAtFor } = require('../../services/agentMemoryService');
      await AgentInstallation.updateOne({ agentName: 'scout' }, { $set: { 'config.runtime.runtimeType': 'native' } });
      const before = new Date();
      const installation = await AgentEventService.resolveInProcessInstallation('scout', 'default', workspace._id);
      expect(installation).not.toBeNull();
      const readAt = memoryAuthAtFor(installation);
      expect(readAt).toBeInstanceOf(Date);
      expect(readAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(readAt.getTime()).toBeLessThanOrEqual(Date.now());
      await deleteAndFinishPass(ada);

      await expectRefused(appendLongTermMemory({ ...scout, content: 'late note', authAt: readAt }));
    });

    test('appendSystemExchange authorized before the pass is refused', async () => {
      const { ada, workspace } = await alone();
      const authAt = new Date();
      await deleteAndFinishPass(ada);

      await expectRefused(appendSystemExchange({
        ...scout, kind: 'task-completed', surfacePodId: String(workspace._id), takeaway: 'late', authAt,
      }));
      await expectOnlyTombstone();
    });

    test('a trigger that started before the pass writes nothing, and does not throw', async () => {
      const { ada, agent } = await alone();
      const other = await bot('helper');
      const dm = await Pod.create({
        name: 'agent dm', type: 'agent-dm', createdBy: agent._id, members: [agent._id, other._id],
      });
      const stalled = stallWrite((filter) => filter.agentName === 'scout');
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const trip = recordAgentDmLoopTrip({ podId: String(dm._id) });
      await stalled.reached;

      await deleteAndFinishPass(ada);
      stalled.release();
      await expect(trip).resolves.toBeUndefined();

      await expectOnlyTombstone();
      // The peer's write was not fenced.
      expect(await contentOf('helper')).toHaveLength(1);
    });

    test('a person\'s stalled first edit in the memory view gets 409 memory_cleared', async () => {
      const { ada } = await alone();
      const stalled = stallWrite();
      const patch = request(app).patch('/api/agent-memory/scout/default/editable/long_term')
        .set('Authorization', `Bearer ${jwt.sign({ id: String(ada._id) }, SECRET)}`)
        .send({ content: 'my edit', expectedUpdatedAt: null })
        .then((res) => res);
      await stalled.reached;

      await deleteAndFinishPass(ada);
      stalled.release();
      const res = await patch;

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('memory_cleared');
      await expectOnlyTombstone();
    });
  });

  test('continuity: after a normal uninstall a stalled write lands, and the earlier memory stays', async () => {
    const { workspace } = await alone();
    await AgentMemory.updateOne(scout,
      { $set: { 'sections.long_term': { content: 'earlier', visibility: 'private' } } });
    const authAt = new Date();
    await AgentInstallation.updateOne({ agentName: 'scout', podId: workspace._id },
      { $set: { status: 'uninstalled' } });

    expect(await appendLongTermMemory({ ...scout, content: 'late note', authAt })).toBe(true);

    const [record] = await recordsOf('scout');
    expect(record.memoryTombstone).toBeUndefined();
    expect(record.memoryClearedAt).toBeUndefined();
    expect(record.sections.long_term.content).toMatch(/^earlier\n\n\[.*\] late note$/);
    expect(record.sections.cycles.entries).toHaveLength(1);
  });

  test('a new installer after the pass writes, keeps the record, and a later round keeps it', async () => {
    const { ada, workspace } = await alone();
    await deleteAndFinishPass(ada);
    const bob = await person();
    const bobs = await pod(bob, [bob]);
    await install('scout', bobs, bob);

    expect(await appendLongTermMemory({ ...scout, content: 'for bob', authAt: new Date() })).toBe(true);

    const [record] = await recordsOf('scout');
    expect(record.memoryTombstone).toBeUndefined();
    expect(record.sections.long_term.content).toMatch(/for bob$/);
    const check = async (podId) => (String(podId) === String(workspace._id) ? 'solo' : 'shared');
    expect(await deleteMemoryThatGoes(scout, String(ada._id), check)).toBe('kept');
    expect(await contentOf('scout')).toHaveLength(1);
  });

  test('a write between the pass\'s read and its tombstone stays, and the next round tombstones it', async () => {
    const { ada, workspace } = await alone();
    const check = async (podId) => (String(podId) === String(workspace._id) ? 'solo' : 'gone');
    const realFind = AgentMemory.find.bind(AgentMemory);
    jest.spyOn(AgentMemory, 'find').mockImplementationOnce((...args) => {
      const query = realFind(...args);
      const realLean = query.lean.bind(query);
      query.lean = (...leanArgs) => realLean(...leanArgs).then(async (rows) => {
        // A runtime write lands once the pass has read the record.
        await new Promise((resolve) => { setTimeout(resolve, 5); });
        await appendLongTermMemory({ ...scout, content: 'between', authAt: new Date() });
        return rows;
      });
      return query;
    });

    expect(await deleteMemoryThatGoes(scout, String(ada._id), check)).toBe('changed');
    const kept = await contentOf('scout');
    expect(kept).toHaveLength(1);
    expect(kept[0].sections.long_term.content).toMatch(/between$/);

    expect(await deleteMemoryThatGoes(scout, String(ada._id), check)).toBe('deleted');
    await expectOnlyTombstone();
  });

  test('two concurrent first writes to a fresh identity both land', async () => {
    for (let round = 0; round < 5; round += 1) {
      const identity = { agentName: `fresh-${round}`, instanceId: 'default' };
      const authAt = new Date();
      // eslint-disable-next-line no-await-in-loop
      const results = await Promise.all([
        appendLongTermMemory({ ...identity, content: 'one', authAt }),
        appendLongTermMemory({ ...identity, content: 'two', authAt }),
      ]);
      expect(results).toEqual([true, true]);
      // eslint-disable-next-line no-await-in-loop
      const records = await recordsOf(identity.agentName);
      expect(records).toHaveLength(1);
      expect(records[0].sections.long_term.content).toMatch(/one/);
      expect(records[0].sections.long_term.content).toMatch(/two/);
    }
  });

  test('a first insert that loses the race (E11000) is retried and lands', async () => {
    const identity = { agentName: 'raced', instanceId: 'default' };
    const realFindOneAndUpdate = AgentMemory.findOneAndUpdate.bind(AgentMemory);
    let calls = 0;
    jest.spyOn(AgentMemory, 'findOneAndUpdate').mockImplementation((...args) => {
      calls += 1;
      if (calls > 1) return realFindOneAndUpdate(...args);
      // Another first write inserted the record between this one's match and its insert.
      return {
        exec: async () => {
          await AgentMemory.collection.insertOne({
            ...identity, content: '', createdAt: new Date(), updatedAt: new Date(),
          });
          throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
        },
        then(resolve, reject) { return this.exec().then(resolve, reject); },
      };
    });

    expect(await appendLongTermMemory({ ...identity, content: 'mine', authAt: new Date() })).toBe(true);

    expect(calls).toBe(2);
    const records = await recordsOf('raced');
    expect(records).toHaveLength(1);
    expect(records[0].sections.long_term.content).toMatch(/mine$/);
  });

  test('the tombstone keeps the revision rising: a late ack can\'t hide the next installer\'s memory cue',
    async () => {
      // eslint-disable-next-line global-require
      const AgentEventService = require('../../services/agentEventService');
      // eslint-disable-next-line global-require
      const AgentEvent = require('../../models/AgentEvent').default || require('../../models/AgentEvent');
      const { ada } = await alone();
      // The agent has read everything up to revision 5.
      await AgentMemory.updateOne(scout, { $set: { revision: 5, lastSeenRevision: 5 } });
      // An event delivered before the pass carries that revision; its ack comes
      // late. (Its pod is one the deletion leaves standing, so the event stays.)
      // eslint-disable-next-line global-require
      const { Types } = require('mongoose');
      const delivered = await AgentEvent.create({
        ...scout, podId: new Types.ObjectId(), type: 'chat.mention', status: 'delivered',
        payload: { content: 'hi' }, memoryRevisionAtDelivery: 5,
      });
      await deleteAndFinishPass(ada);
      jest.spyOn(console, 'warn').mockImplementation(() => {});

      expect(await AgentEventService.acknowledge(String(delivered._id), 'scout', 'default')).not.toBeNull();
      const bob = await person();
      const bobs = await pod(bob, [bob]);
      await install('scout', bobs, bob);
      await appendSystemExchange({
        ...scout, kind: 'task-completed', surfacePodId: String(bobs._id), takeaway: 'for bob', authAt: new Date(),
      });

      const [record] = await recordsOf('scout');
      expect(record.memoryTombstone).toBeUndefined();
      expect(record.lastSeenRevision).toBe(5);
      expect(record.revision).toBeGreaterThan(record.lastSeenRevision);
      // The cue the delivery path puts in front of a wake.
      const cued = await AgentEventService.prependMemoryCue('scout', 'default', { content: 'next wake' });
      expect(cued.content).toMatch(/^\[memory: \d+ new system_exchange/);
    });

  test('a key that never had memory starts its tombstone at revision 0', async () => {
    const { ada } = await alone({ withMemory: false });
    await deleteAndFinishPass(ada);

    const [record] = await recordsOf('scout');
    expect(record).toMatchObject({ memoryTombstone: true, revision: 0, lastSeenRevision: 0 });
  });

  describe('a tombstone is not memory', () => {
    test('the pass finishes, and lists nothing left to clear', async () => {
      const { ada } = await alone();
      const receipt = await deleteAndFinishPass(ada);

      expect(receipt.memoryCheckedAt).toBeInstanceOf(Date);
      expect(await identitiesWithMemoryInstalledBy(String(ada._id))).toEqual([]);
      await expectOnlyTombstone();
    });

    test('GET /memory answers a tombstoned identity as it answers one with no memory', async () => {
      const { ada, agent } = await alone();
      await deleteAndFinishPass(ada);
      // A new install lets the agent authenticate again.
      const bob = await person();
      await install('scout', await pod(bob, [bob]), bob);
      const fresh = await bot('fresh');
      await install('fresh', await pod(bob, [bob]), bob);

      const tombstoned = await request(app).get(`${RUNTIME}/memory`).set('Authorization', `Bearer ${agent.token}`);
      const never = await request(app).get(`${RUNTIME}/memory`).set('Authorization', `Bearer ${fresh.token}`);

      expect(tombstoned.status).toBe(200);
      expect(tombstoned.body).toEqual(never.body);
      expect(tombstoned.body).toEqual({ content: '' });
    });

    test('the public profile and the owner\'s memory view show no memory', async () => {
      const { ada } = await alone();
      await deleteAndFinishPass(ada);
      const admin = await person({ role: 'admin' });

      const profile = await request(app).get('/api/agent-profile/scout/default');
      expect(profile.status).toBe(200);
      expect(profile.body.memory).toMatchObject({ has: false, entryCount: 0 });

      const view = await request(app).get('/api/agent-memory/scout/default')
        .set('Authorization', `Bearer ${jwt.sign({ id: String(admin._id) }, SECRET)}`);
      expect(view.status).toBe(200);
      expect(view.body).toMatchObject({ totalEntries: 0, sections: [] });
      expect(JSON.stringify(view.body)).not.toMatch(/memoryTombstone|memoryClearedAt/);
    });
  });

  test('an identity that never had memory gets a tombstone, so a stalled first write is refused', async () => {
    const { ada } = await alone({ withMemory: false });
    const authAt = new Date();

    await deleteAndFinishPass(ada);

    const records = await recordsOf('scout');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ instanceId: 'default', memoryTombstone: true });
    await expectRefused(appendLongTermMemory({ ...scout, content: 'first note', authAt }));
    await expectOnlyTombstone();
  });
});
