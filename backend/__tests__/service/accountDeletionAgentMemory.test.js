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
const installerRepository = require('../../repositories/agentInstallerRepository');
const { deleteMemoryThatGoes, memoryVerdict } = require('../../services/agentMemoryRetention');
const { soloPodSettle } = require('../../services/soloPodService');

const password = 'Delete-this-account-123!';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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
      // F765: account deletion clears the work snapshots on hand-backs.
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0041_hand_back_work_snapshot.sql'), 'utf8'));
      // F788: account deletion clears the setter on agent review dates.
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0048_agent_reviews.sql'), 'utf8'));
    }
  });
  beforeEach(async () => {
    // The ledger started a day ago, so agents made in a test postdate it. The
    // pod list counts from a day after its own start (the rollout margin), so
    // it started two days ago.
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
    // Done only once a later round finds nothing left to delete.
    expect(receipt.memoryCheckedAt).toBeUndefined();
    await sweepAccountDeletions();
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeInstanceOf(Date);
  });

  test('memory a late write recreates is taken by a later round, which only then marks the pass done', async () => {
    const { ada } = await alone();

    await deleteAccount(ada);
    expect(await memoryOf('scout')).toHaveLength(0);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();

    // A memory write that was past its auth check when the runtime paused lands now.
    await memory('scout', { long_term: { content: 'late' } });
    await sweepAccountDeletions();
    expect(await memoryOf('scout')).toHaveLength(0);
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();

    // Nothing to delete, but the last delete was too recent for a write still under way to have landed.
    soloPodSettle.ms = 15 * 60 * 1000;
    await sweepAccountDeletions();
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();

    await AccountDeletion.updateOne({ _id: ada._id },
      { $set: { memoryCleanAt: new Date(Date.now() - 16 * 60 * 1000) } });
    await sweepAccountDeletions();
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeInstanceOf(Date);
  });

  test('while a runtime they installed is still active, the memory pass waits', async () => {
    const { ada } = await alone();
    // Another agent of theirs works in a pod someone else uses, so its install
    // outlives the pod pass.
    const bob = await person();
    const shared = await pod(ada, [ada, bob]);
    await say(shared, bob, 'mine too');
    await install('helper', shared, ada);
    // Pausing their runtimes fails, in the request and in the sweep.
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'updateMany').mockImplementation((filter, update, ...rest) => {
      if (update?.$set?.status === 'paused') return Promise.reject(new Error('store down'));
      return realUpdateMany(filter, update, ...rest);
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(deleteOwnAccount(String(ada._id), '', password)).rejects.toThrow('store down');
    await expect(sweepAccountDeletions()).rejects.toThrow();

    const receipt = await AccountDeletion.findById(ada._id).lean();
    expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
    expect(await AgentInstallation.countDocuments({ agentName: 'helper', status: 'active' })).toBe(1);
    expect(await memoryOf('scout')).toHaveLength(1);
    expect(receipt.memoryCheckedAt).toBeUndefined();

    // Once the pause goes through, the pass runs.
    jest.restoreAllMocks();
    await sweepAccountDeletions();
    expect(await memoryOf('scout')).toHaveLength(0);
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

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(1);
  });

  test('an agent born within a day of the pod list\'s start keeps its memory: older servers were still installing',
    async () => {
      // Servers still running the image from before the pod list record its
      // installer but not its pod, until the rollout ends.
      await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() - HOUR)]);
      const { ada } = await alone();

      expect(await memoryVerdict({ agentName: 'scout', instanceId: 'default' }, String(ada._id), async () => 'solo'))
        .toEqual({ verdict: 'unclear', blockers: ['before the ledger'] });
      await deleteAccount(ada);

      expect(await memoryOf('scout')).toHaveLength(1);
    });

  test('an agent born two days after the pod list\'s start loses its memory', async () => {
    await mockPg.query('UPDATE agent_install_pods_since SET started_at = $1', [new Date(Date.now() - 2 * DAY)]);
    const { ada } = await alone();

    await deleteAccount(ada);

    expect(await memoryOf('scout')).toHaveLength(0);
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
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeUndefined();
    await sweepAccountDeletions();
    expect((await AccountDeletion.findById(ada._id).lean()).memoryCheckedAt).toBeInstanceOf(Date);
  });

  test('a new installer\'s write after the ledger read survives: the delete matches the record as first read',
    async () => {
      const { ada, workspace } = await alone();
      const cy = await person();
      const check = async (podId) => (String(podId) === String(workspace._id) ? 'solo' : 'gone');
      const realInstallersOf = installerRepository.installersOf;
      const realFind = AgentMemory.find.bind(AgentMemory);
      let ledgerAsked = false;
      let releaseRead;
      const ledgerRead = new Promise((resolve) => { releaseRead = resolve; });
      jest.spyOn(installerRepository, 'installersOf').mockImplementationOnce(async (...args) => {
        ledgerAsked = true;
        const ledger = await realInstallersOf(...args);
        // Someone else installs the agent and it writes to its memory, both
        // after the ledger was read, so the verdict still names only Ada.
        await recordInstaller('scout', 'default', cy._id, workspace._id);
        await AgentMemory.updateOne({ agentName: 'scout' }, { $set: { 'sections.long_term.content': 'for cy' } });
        releaseRead();
        return ledger;
      });
      // A memory read that starts after the ledger was asked for waits for the
      // write above, so it sees the new record: the order the delete must not
      // depend on.
      jest.spyOn(AgentMemory, 'find').mockImplementationOnce((...args) => {
        const query = realFind(...args);
        const waits = ledgerAsked;
        const realLean = query.lean.bind(query);
        query.lean = (...leanArgs) => (waits ? ledgerRead : Promise.resolve()).then(() => realLean(...leanArgs));
        return query;
      });

      expect(await deleteMemoryThatGoes({ agentName: 'scout', instanceId: 'default' }, String(ada._id), check))
        .toBe('changed');
      const kept = await memoryOf('scout');
      expect(kept).toHaveLength(1);
      expect(kept[0].sections.long_term.content).toBe('for cy');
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

  describe('F775: owner-private notes of an agent that lived only in their own pods', () => {
    const ownerPrivate = {
      'sections.owner_notes': { visibility: 'private', entries: [{ id: 'o1', ts: new Date(), content: 'ada private', status: 'current' }] },
      'sections.owner_dm': { content: 'saved in her dm' },
      'sections.nopod': { content: 'saved with no pod' },
    };
    const expectOwnerPrivateGone = async () => {
      const [kept] = await memoryOf('scout');
      // Before the ledger, F722 keeps the record itself; its owner-private notes go anyway.
      expect(kept).toBeTruthy();
      expect(kept.sections.owner_notes).toBeUndefined();
      expect(kept.sections.owner_dm).toBeUndefined();
      expect(kept.sections.nopod).toBeUndefined();
    };

    test('go with the account, though deleting the pods removed every install row first', async () => {
      const { ada, workspace } = await alone();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });
      // Only the receipt can name scout: the ledger names no identity of hers.
      await mockPg.query('DELETE FROM agent_installers WHERE user_id = $1', [String(ada._id)]);

      await deleteAccount(ada);

      expect(await Pod.findById(workspace._id)).toBeNull();
      expect(await AgentInstallation.countDocuments({ agentName: 'scout' })).toBe(0);
      expect((await AccountDeletion.findById(ada._id).lean()).ownedIdentities)
        .toEqual([expect.objectContaining({ agentName: 'scout', instanceId: 'default' })]);
      await expectOwnerPrivateGone();
    });

    test('a notes step that fails in the request is done by a later sweep round', async () => {
      const { ada } = await alone();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });
      // eslint-disable-next-line global-require
      const notes = require('../../services/agentMemoryAccountDeletion');
      jest.spyOn(notes, 'deleteAgentNotesFor').mockRejectedValueOnce(new Error('first try fails'));
      // Only the receipt can name scout: the ledger names no identity of hers.
      await mockPg.query('DELETE FROM agent_installers WHERE user_id = $1', [String(ada._id)]);

      await deleteOwnAccount(String(ada._id), '', password);
      expect((await memoryOf('scout'))[0].sections.owner_dm).toBeTruthy();
      await sweepAccountDeletions();

      await expectOwnerPrivateGone();
    });

    test('go with the account when their last pod was deleted before they asked, from the installer ledger', async () => {
      const { ada, workspace } = await alone();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });
      // The pod goes first, and its install rows with it, so the receipt finds nothing they own.
      await Pod.deleteOne({ _id: workspace._id });
      await AgentInstallation.deleteMany({ podId: workspace._id });

      await deleteAccount(ada);

      expect((await AccountDeletion.findById(ada._id).lean()).ownedIdentities).toEqual([]);
      await expectOwnerPrivateGone();
    });

    test('a sole owner by install rows loses them though the ledger names someone else, as a DM opener would be', async () => {
      const ada = await person();
      const ben = await person();
      const agent = await bot('scout');
      // A pod Ben works in too, so it outlives Ada's deletion with her (paused) row in it.
      const team = await pod(ada, [ada, ben, agent]);
      await say(team, ben, 'ben was here');
      await install('scout', team, ada);
      await memory('scout', cycleIn(team));
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });
      // A DM room names whoever opened it as installer, so the ledger names Bob; the room and its row are gone.
      const bob = await person();
      await recordInstaller('scout', 'default', bob._id, team._id);

      await deleteAccount(ada);

      expect(await Pod.findById(team._id)).not.toBeNull();
      await expectOwnerPrivateGone();
    });

    test('an identity someone else has since installed keeps them', async () => {
      const { ada } = await alone();
      await mockPg.query('UPDATE agent_installers_since SET started_at = $1', [new Date(Date.now() + DAY)]);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });
      await deleteOwnAccount(String(ada._id), '', password);
      const bob = await person();
      const bobs = await pod(bob, [bob]);
      await install('scout', bobs, bob);
      await AgentMemory.updateOne({ agentName: 'scout' }, { $set: ownerPrivate });

      await sweepAccountDeletions();

      const [kept] = await memoryOf('scout');
      expect(kept.sections.owner_notes.entries.map((entry) => entry.content)).toEqual(['ada private']);
      expect(kept.sections.owner_dm.content).toBe('saved in her dm');
      expect(kept.sections.nopod.content).toBe('saved with no pod');
    });
  });
});
