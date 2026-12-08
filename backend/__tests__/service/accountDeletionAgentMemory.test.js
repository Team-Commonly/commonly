/**
 * F722: deleting an account takes the memory Commonly keeps for an agent with
 * it, when we can tell the agent only ever worked with that person: the
 * installer ledger covers its whole life and names only them, and every pod
 * its memory is tied to was theirs alone. The agent's identity always stays,
 * and so does the memory whenever someone else was involved or we can't tell.
 *
 * The pods its memory is tied to include every pod the ledger says it was
 * installed in. A pod this deletion deleted counts as theirs alone; a pod that
 * went some other way can't be checked, so its agent's memory stays. The sweep does it,
 * once the pods are done; the person's own delete request doesn't.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockPg.query(...args) } }));
jest.mock('../../services/billingService', () => ({
  stripe: () => null,
  cancelSubscriptionForDeletion: jest.fn().mockResolvedValue(undefined),
}));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentMemory = require('../../models/AgentMemory');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { deleteOwnAccount, sweepAccountDeletions } = require('../../services/accountDeletionService');
const { recordInstaller } = require('../../repositories/agentInstallerRepository');
const { deleteMemoryThatGoes } = require('../../services/agentMemoryRetention');
const { soloPodSettle } = require('../../services/soloPodService');

const password = 'Delete-this-account-123!';
const DAY = 24 * 60 * 60 * 1000;

describe('account deletion and the memory Commonly keeps for agents (F722)', () => {
  let seq = 0;
  const SETTLE = soloPodSettle.ms;

  beforeAll(async () => {
    soloPodSettle.ms = 0;
    process.env.JWT_SECRET = 'account-deletion-agent-memory-test';
    await setupMongoDb();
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
    }
  });
  beforeEach(async () => {
    // The ledger started a day ago, so agents made in a test postdate it.
    await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() - DAY)]);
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
      username: `person-${seq}`, email: `person-${seq}@example.test`, password, ...fields,
    });
  };
  const bot = (name) => person({ isBot: true, botMetadata: { agentName: name, instanceId: 'default' } });
  /** A pod in Mongo and in the Postgres mirror, with the same members in both. */
  const pod = async (creator, members) => {
    seq += 1;
    const created = await Pod.create({
      name: `Pod ${seq}`, type: 'chat', createdBy: creator._id, members: members.map((member) => member._id),
    });
    await mockPg.query('INSERT INTO pods (id,name,type,created_by) VALUES ($1,$2,$3,$4)',
      [String(created._id), created.name, 'chat', String(creator._id)]);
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
  /** An install as an install path makes one: the ledger first, then the row. */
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
  const memoryOf = (name) => AgentMemory.find({ agentName: name }).lean();
  /** Their own delete request, then the sweep's next round. */
  const deleteAccount = async (who) => {
    await deleteOwnAccount(String(who._id), '', password);
    await sweepAccountDeletions();
  };

  /** One person, an agent only they installed, in their workspace, with memory there. */
  const alone = async (name = 'scout') => {
    const ada = await person();
    const agent = await bot(name);
    const workspace = await pod(ada, [ada, agent]);
    await say(workspace, ada, 'my notes');
    await install(name, workspace, ada);
    await memory(name, cycleIn(workspace));
    return { ada, agent, workspace };
  };

  test('an agent that only ever worked with them loses its memory, and keeps its identity', async () => {
    const { ada, agent, workspace } = await alone();

    await deleteAccount(ada);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await memoryOf('scout')).toHaveLength(0);
    expect(await User.findById(agent._id)).not.toBeNull();
    const receipt = await AccountDeletion.findById(ada._id).lean();
    expect(receipt).toEqual(expect.objectContaining({ memoryDue: true, soloPodsDeleted: [String(workspace._id)] }));
    expect(receipt.memoryCheckedAt).toBeInstanceOf(Date);
  });

  test('memory that names a pod someone else used stays', async () => {
    const { ada } = await alone();
    const other = await person();
    const shared = await pod(ada, [ada, other]);
    await say(shared, other, 'mine too');
    await AgentMemory.updateOne({ agentName: 'scout' },
      { $push: { 'sections.cycles.entries': { ts: new Date(), podId: String(shared._id), content: 'y' } } });

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
    expect(await Pod.findById(shared._id)).not.toBeNull();
  });

  test('an agent someone else also installed keeps its memory, even when every pod went', async () => {
    const { ada, workspace } = await alone();
    const other = await person();
    // Their install row is gone: only the ledger remembers them.
    await recordInstaller('scout', 'default', other._id, workspace._id);

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('an agent from before the ledger keeps its memory', async () => {
    const { ada } = await alone();
    await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('an agent from before the pod list keeps its memory, though the installer list covers it', async () => {
    const { ada } = await alone();
    await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() + DAY)]);
    try {
      await deleteAccount(ada);
    } finally {
      await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() - DAY)]);
    }

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('a pod that went some other way can\'t be checked, so the memory it names stays', async () => {
    const { ada } = await alone();
    // A pod they used before, deleted before the account was: nobody can say now who used it.
    const earlier = await pod(ada, [ada]);
    await AgentMemory.updateOne({ agentName: 'scout' },
      { $push: { 'sections.cycles.entries': { ts: new Date(), podId: String(earlier._id), content: 'y' } } });
    await Pod.deleteOne({ _id: earlier._id });

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('a pod it was installed in, deleted before the account was, keeps the memory', async () => {
    const { ada } = await alone();
    const other = await person();
    // Someone else worked with the agent there; its memory never named the pod.
    const earlier = await pod(ada, [ada, other]);
    await install('scout', earlier, ada);
    await say(earlier, other, 'thanks, agent');
    await AgentInstallation.deleteMany({ podId: earlier._id });
    await Pod.deleteOne({ _id: earlier._id });

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('an install that named no pod keeps the memory', async () => {
    const { ada } = await alone();
    await recordInstaller('scout', 'default', ada._id, undefined);

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('an install with no ledger row keeps the memory', async () => {
    const ada = await person();
    await bot('scout');
    const workspace = await pod(ada, [ada]);
    await AgentInstallation.collection.insertOne({
      agentName: 'scout', podId: workspace._id, instanceId: 'default', installedBy: ada._id, status: 'active',
      version: '1.0.0', createdAt: new Date(), updatedAt: new Date(),
    });
    await memory('scout', cycleIn(workspace));

    await deleteAccount(ada);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('a deletion from before F722 keeps every agent\'s memory', async () => {
    const { ada } = await alone();
    // The receipt an earlier image wrote: solo pods, but no memory pass.
    await AccountDeletion.create({ _id: ada._id, soloPodsDue: true });
    await User.updateOne({ _id: ada._id }, { $set: { accountDeletionRequestedAt: new Date(Date.now() - DAY) } });

    await sweepAccountDeletions();

    expect(await AccountDeletion.findById(ada._id).lean()).toEqual(expect.objectContaining({
      soloPodsDeletedAt: expect.any(Date),
    }));
    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('the delete request leaves the memory to the sweep', async () => {
    const { ada } = await alone();

    await deleteOwnAccount(String(ada._id), '', password);

    expect(await memoryOf('scout')).toHaveLength(1);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();
  });

  test('while a pod is waiting, the memory waits too; the sweep that deletes the pod takes it', async () => {
    soloPodSettle.ms = 15 * 60 * 1000;
    const { ada, workspace } = await alone();

    await deleteAccount(ada);

    expect(await Pod.findById(workspace._id)).not.toBeNull();
    expect(await memoryOf('scout')).toHaveLength(1);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();

    // The wait is over.
    soloPodSettle.ms = 0;
    await Pod.updateOne({ _id: workspace._id },
      { $set: { 'soloCheck.at': new Date(Date.now() - 16 * 60 * 1000) } }, { timestamps: false });
    await sweepAccountDeletions();

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await memoryOf('scout')).toHaveLength(0);
  });

  test('a memory record written after the verdict stays, and the next round judges again', async () => {
    const { ada } = await alone();
    const realDeleteMany = AgentMemory.deleteMany.bind(AgentMemory);
    let raced = false;
    jest.spyOn(AgentMemory, 'deleteMany').mockImplementation(async (filter) => {
      if (!raced) {
        raced = true;
        // A runtime writes between the read and the delete.
        await AgentMemory.updateOne({ agentName: 'scout' }, { $set: { 'sections.long_term.content': 'later' } });
      }
      return realDeleteMany(filter);
    });

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();

    await sweepAccountDeletions();

    expect(await memoryOf('scout')).toHaveLength(0);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeInstanceOf(Date);
  });

  test('the delete takes only the records it judged', async () => {
    // commonly-summarizer is a legacy name of commonly-bot: one identity, and
    // each name can hold a record of its own.
    const { ada, workspace } = await alone('commonly-bot');
    const check = async (podId) => (String(podId) === String(workspace._id) ? 'solo' : 'gone');
    const realFind = AgentMemory.find.bind(AgentMemory);
    jest.spyOn(AgentMemory, 'find').mockImplementationOnce((...args) => {
      const query = realFind(...args);
      const realLean = query.lean.bind(query);
      query.lean = (...leanArgs) => realLean(...leanArgs).then(async (rows) => {
        // Written once the verdict's read is done, under the other name.
        await memory('commonly-summarizer');
        return rows;
      });
      return query;
    });

    expect(await deleteMemoryThatGoes({ agentName: 'commonly-bot', instanceId: 'default' }, String(ada._id), check))
      .toBe('changed');
    expect(await memoryOf('commonly-bot')).toHaveLength(0);
    expect(await memoryOf('commonly-summarizer')).toHaveLength(1);
  });

  test('a pod whose delete was refused is never counted, even once something else deletes it', async () => {
    const { ada, workspace } = await alone();
    const other = await person();
    // The guarded delete refuses (the pod changed under it) and opens the pod again.
    jest.spyOn(Pod, 'deleteOne').mockResolvedValueOnce({ deletedCount: 0 });

    await deleteOwnAccount(String(ada._id), '', password);
    jest.restoreAllMocks();

    const receipt = await AccountDeletion.findById(ada._id).lean();
    expect(receipt.soloPodsDeleted).toBeUndefined();
    expect(receipt.soloPodIds).toEqual([String(workspace._id)]);

    // Someone joins and works with the agent there, then an admin deletes the pod.
    await Pod.updateOne({ _id: workspace._id }, { $addToSet: { members: other._id } });
    await say(workspace, other, 'my turn');
    await Pod.deleteOne({ _id: workspace._id });
    await sweepAccountDeletions();

    expect((await AccountDeletion.findById(ada._id).lean()).soloPodsDeletedAt).toBeInstanceOf(Date);
    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('a pod whose deletion can\'t be written down still goes, and keeps the memory', async () => {
    const { ada, workspace } = await alone();
    const realUpdateOne = AccountDeletion.updateOne.bind(AccountDeletion);
    jest.spyOn(AccountDeletion, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (update?.$addToSet?.soloPodsDeleted) return Promise.reject(new Error('store down'));
      return realUpdateOne(filter, update, ...rest);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await deleteAccount(ada);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('a memory record with no stored updatedAt stays', async () => {
    const { ada, workspace } = await alone();
    await AgentMemory.collection.updateOne({ agentName: 'scout' }, { $unset: { updatedAt: 1 } });
    const check = async (podId) => (String(podId) === String(workspace._id) ? 'solo' : 'gone');

    expect(await deleteMemoryThatGoes({ agentName: 'scout', instanceId: 'default' }, String(ada._id), check))
      .toBe('kept');
    expect(await memoryOf('scout')).toHaveLength(1);
  });
});
