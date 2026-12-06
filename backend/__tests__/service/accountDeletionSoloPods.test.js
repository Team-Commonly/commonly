/**
 * F718: deleting an account deletes the pods only that person used, through
 * the same cascade as a pod delete (podDeletionService). A pod counts as theirs
 * alone when, besides them, nobody who could be a person is a member or ever
 * wrote there. Agents don't count, and their User rows and memory stay. A pod
 * someone else used stays, with the person's messages under the anonymous
 * author.
 *
 * PG_HOST is set before anything loads, so the cascade's Postgres half (the
 * mirror pod and its messages) runs against the in-memory database too.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (...args) => mockPg.query(...args) } }));
jest.mock('../../services/billingService', () => {
  const { cancelSubscriptionForDeletion } = jest.requireActual('../../services/billingService');
  const stripe = { subscriptions: { cancel: jest.fn().mockResolvedValue({ status: 'canceled' }) } };
  return {
    stripe: () => stripe,
    cancelSubscriptionForDeletion: (userId, billing) => cancelSubscriptionForDeletion(userId, billing, () => stripe),
  };
});

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const Post = require('../../models/Post');
const PodAsset = require('../../models/PodAsset');
const Task = require('../../models/Task');
const AgentEvent = require('../../models/AgentEvent');
const AgentRun = require('../../models/AgentRun');
const ApprovalAction = require('../../models/ApprovalAction');
const PodMemberFirstMessage = require('../../models/PodMemberFirstMessage');
const OnboardingSilenceEpisode = require('../../models/OnboardingSilenceEpisode');
const AgentMemory = require('../../models/AgentMemory');
const AgentCredential = require('../../models/AgentCredential');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { issueSessionToken } = require('../../services/sessionTokenService');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');
const { usedOnlyBy, soloPodIdsOf } = require('../../services/soloPodService');
const podDeletionService = require('../../services/podDeletionService');
const routes = require('../../routes/users');
const adminRoutes = require('../../routes/admin/users');

const password = 'Delete-this-account-123!';

describe('account deletion takes the pods only that person used (F718)', () => {
  let app;
  let seq = 0;
  let ip = 0;

  beforeAll(async () => {
    process.env.JWT_SECRET = 'account-deletion-solo-pods-test';
    await setupMongoDb();
    mockPg = await setupPgDb();
    await mockPg.query(`CREATE TABLE IF NOT EXISTS users (_id VARCHAR(24) PRIMARY KEY,
      username VARCHAR(100), profile_picture TEXT, is_bot BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await mockPg.query('CREATE TABLE IF NOT EXISTS message_claims (message_id TEXT PRIMARY KEY, pod_id TEXT NOT NULL)');
    app = express();
    app.use(express.json());
    app.use('/api/users', routes);
    app.use('/api/admin/users', adminRoutes);
    app = app.listen(0);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await clearPgDb();
    await mockPg.query('DELETE FROM users');
    await mockPg.query('DELETE FROM message_claims');
  });
  afterAll(async () => {
    await new Promise((resolve) => app.close(resolve));
    await closeMongoDb();
    await closePgDb();
  });

  const person = (fields = {}) => {
    seq += 1;
    return User.create({
      username: `person-${seq}`, email: `person-${seq}@example.test`, password, ...fields,
    });
  };
  const agent = () => person({ isBot: true });
  const deleteAccount = (user) => request(app).delete('/api/users/me')
    .set('cf-connecting-ip', `192.0.2.${(ip += 1)}`)
    .set('Authorization', `Bearer ${issueSessionToken(user)}`)
    .send({ confirmation: 'DELETE', password });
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
  const say = (where, who, content = 'hello', type = 'text') => {
    seq += 1;
    return mockPg.query('INSERT INTO messages (id,pod_id,user_id,content,message_type) VALUES ($1,$2,$3,$4,$5)',
      [String(seq), String(where._id), String(who?._id ?? who), content, type]);
  };
  const pgRows = async (sql, podDoc) => (await mockPg.query(sql, [String(podDoc._id)])).rows;
  // The rows keyed to a pod that its cascade doesn't remove (deletePodLeftovers).
  const LEFTOVERS = [Task, AgentEvent, AgentRun, ApprovalAction, PodMemberFirstMessage, OnboardingSilenceEpisode];
  // Stored the way each model stores it (OnboardingSilenceEpisode keeps a string).
  const podIdFor = (model, where) => (model.schema.path('podId').instance === 'String' ? String(where._id) : where._id);
  const addLeftovers = async (where) => {
    for (const model of LEFTOVERS) {
      // eslint-disable-next-line no-await-in-loop
      await model.collection.insertOne({ podId: podIdFor(model, where) });
    }
    seq += 1;
    await mockPg.query('INSERT INTO message_claims (message_id, pod_id) VALUES ($1, $2)',
      [`claim-${seq}`, String(where._id)]);
  };
  const leftoversIn = async (where) => [
    ...await Promise.all(LEFTOVERS.map((model) => model.collection.countDocuments({ podId: podIdFor(model, where) }))),
    (await pgRows('SELECT 1 FROM message_claims WHERE pod_id = $1', where)).length,
  ];
  // The admin delete route: it writes the receipt, removes the User row and
  // leaves the rest to the sweep.
  const adminDelete = async (human) => {
    const admin = await person({ role: 'admin' });
    await request(app).delete(`/api/admin/users/${human._id}`)
      .set('Authorization', `Bearer ${issueSessionToken(admin)}`).expect(200);
    expect(await User.findById(human._id)).toBeNull();
  };

  test('their workspace goes, its agents stay, and pods someone else used stay', async () => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const hosted = await agent();
    const workspace = await pod(human, [human, scout, hosted]);
    await say(workspace, human, 'my notes');
    await say(workspace, scout, 'welcome');
    const install = await AgentInstallation.create({
      agentName: 'hosted-agent', podId: workspace._id, version: '1.0.0', installedBy: human._id,
    });
    const memory = await AgentMemory.create({
      agentName: 'hosted-agent', instanceId: 'default',
      sections: { long_term: { content: 'Remember this', visibility: 'private', byteSize: 13 } },
    });
    // Someone else wrote here, then left.
    const visited = await pod(human, [human, scout]);
    await say(visited, human, 'mine');
    await say(visited, other, 'I was here');
    const theirs = await pod(other, [other, human]);
    await say(theirs, human, 'shared history');
    await addLeftovers(workspace);
    await addLeftovers(theirs);

    await deleteAccount(human).expect(204);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await pgRows('SELECT 1 FROM pods WHERE id = $1', workspace)).toHaveLength(0);
    expect(await pgRows('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toHaveLength(0);
    expect(await AgentInstallation.findById(install._id)).toBeNull();
    expect(await leftoversIn(workspace)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(await leftoversIn(theirs)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    for (const bot of [scout, hosted]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await User.findById(bot._id)).not.toBeNull();
    }
    expect((await AgentMemory.findById(memory._id)).sections.long_term.content).toBe('Remember this');

    expect((await Pod.findById(visited._id)).members.map(String)).toEqual([String(scout._id)]);
    expect(await pgRows('SELECT content FROM messages WHERE pod_id = $1 ORDER BY content', visited))
      .toEqual([{ content: 'I was here' }, { content: 'mine' }]);
    expect((await Pod.findById(theirs._id)).members.map(String)).toEqual([String(other._id)]);
    expect(await pgRows('SELECT content FROM messages WHERE pod_id = $1', theirs))
      .toEqual([{ content: 'shared history' }]);
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
    expect(receipt.soloPodIds).toEqual([]);
  });

  // Only an id that resolves to an agent's account is set aside. Anything that
  // could be a person keeps the pod.
  test.each([
    ['only agents in it', async () => {}, true],
    ['a person member', async ({ p, other }) => {
      await Pod.updateOne({ _id: p._id }, { $push: { members: other._id } });
    }, false],
    ['a person only in the Postgres members', async ({ p, other }) => {
      await mockPg.query('INSERT INTO pod_members (pod_id,user_id) VALUES ($1,$2)', [String(p._id), String(other._id)]);
    }, false],
    ['a person who wrote and left', async ({ p, other }) => { await say(p, other); }, false],
    ['a person who wrote in the Mongo fallback', async ({ p, other }) => {
      await Message.create({ podId: p._id, userId: other._id, content: 'hi', messageType: 'text' });
    }, false],
    ['a person who posted', async ({ p, other }) => {
      await Post.create({ podId: p._id, userId: other._id, content: 'a post' });
    }, false],
    ['only a system line about a person', async ({ p, other }) => {
      await say(p, other, 'joined', 'system');
      await Message.create({ podId: p._id, userId: other._id, content: 'joined', messageType: 'system' });
    }, true],
    ['a person who commented on a post', async ({ p, other, human }) => {
      await Post.create({
        podId: p._id, userId: human._id, content: 'mine', comments: [{ userId: other._id, text: 'hi' }],
      });
    }, false],
    ['a person who made an asset', async ({ p, other }) => {
      await PodAsset.collection.insertOne({ podId: p._id, createdBy: other._id, createdByType: 'user' });
    }, false],
    ['an agent that made an asset', async ({ p, scout }) => {
      await PodAsset.collection.insertOne({ podId: p._id, createdBy: scout._id, createdByType: 'agent' });
    }, true],
    ['a person recorded as its creator', async ({ p, other }) => {
      await Pod.updateOne({ _id: p._id }, { $set: { createdBy: other._id } });
    }, false],
    ['an agent that wrote', async ({ p, scout }) => { await say(p, scout); }, true],
    ['someone whose account is gone', async ({ p }) => { await say(p, new mongoose.Types.ObjectId()); }, false],
    ['an author id that isn\'t an account id', async ({ p }) => { await say(p, 'bridge-user-1'); }, false],
  ])('%s', async (_label, arrange, solo) => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const p = await pod(human, [human, scout]);
    await say(p, human);
    await arrange({ p, other, scout, human });
    const read = await Pod.findById(p._id).select('_id members createdBy').lean();
    expect(await usedOnlyBy(read, String(human._id))).toBe(solo);
    expect(await soloPodIdsOf(String(human._id))).toEqual(solo ? [String(p._id)] : []);
  });

  // An admin delete writes the receipt, removes the User row and leaves the
  // rest to the sweep. The sweep's pass runs before the memberships go, so a
  // pod they only joined is found too, and a pass that finished isn't repeated.
  test('the sweep deletes them for an admin delete, finds pods they only joined, and runs once', async () => {
    const human = await person();
    const scout = await agent();
    const joined = await pod(scout, [scout, human]);
    await adminDelete(human);

    await sweepAccountDeletions();
    expect(await Pod.findById(joined._id)).toBeNull();

    const later = await pod(human, [scout]);
    await sweepAccountDeletions();
    expect(await Pod.findById(later._id)).not.toBeNull();
  });

  // A pod that fails doesn't stop the rest or the revocation. It stays on the
  // receipt's list, so the sweep finishes it even though it's a pod they only
  // joined and their membership is gone by then.
  test('a pod that fails stays on the list, the rest go, and the sweep finishes it', async () => {
    const human = await person();
    const scout = await agent();
    const joined = await pod(scout, [scout, human]);
    const workspace = await pod(human, [human, scout]);
    const credential = await AgentCredential.create({
      tokenHash: 'solo-runtime-hash', kind: 'runtime', ownerUserId: human._id, agentUserId: scout._id,
      scopes: ['messages:write'],
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const cascade = jest.spyOn(podDeletionService, 'deletePodCascade')
      .mockRejectedValueOnce(new Error('object store down'));

    await deleteAccount(human).expect(204);
    expect(cascade).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('[account-deletion] solo pods not deleted yet:', 'Error');
    expect((await AgentCredential.findById(credential._id)).status).toBe('revoked');
    expect(await User.findById(human._id)).toBeNull();
    expect(await Pod.findById(workspace._id)).toBeNull();
    expect((await Pod.findById(joined._id)).members.map(String)).toEqual([String(scout._id)]);
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect({ list: receipt.soloPodIds, done: receipt.soloPodsDeletedAt })
      .toEqual({ list: [String(joined._id)], done: undefined });

    await sweepAccountDeletions();
    expect(await Pod.findById(joined._id)).toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodsDeletedAt).toBeInstanceOf(Date);
  });

  // The list is saved from Mongo before any pod is checked, so a check that
  // fails (here a Postgres read) can't lose a pod they only joined.
  test('a check that fails still leaves the pod on the list for the sweep', async () => {
    const human = await person();
    const scout = await agent();
    const joined = await pod(scout, [scout, human]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const realQuery = mockPg.query.bind(mockPg);
    let failedOnce = false;
    jest.spyOn(mockPg, 'query').mockImplementation((sql, ...rest) => {
      if (!failedOnce && /^SELECT user_id FROM pod_members/.test(sql)) {
        failedOnce = true;
        return Promise.reject(new Error('postgres down'));
      }
      return realQuery(sql, ...rest);
    });

    await deleteAccount(human).expect(204);
    expect(failedOnce).toBe(true);
    expect((await Pod.findById(joined._id)).members.map(String)).toEqual([String(scout._id)]);
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([String(joined._id)]);

    await sweepAccountDeletions();
    expect(await Pod.findById(joined._id)).toBeNull();
  });

  // Someone who writes in a listed pod before it's deleted keeps it.
  test('a listed pod someone else wrote in since stays, and comes off the list', async () => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const listed = await pod(scout, [scout, human]);
    await AccountDeletion.create({ _id: human._id, soloPodsDue: true, soloPodIds: [String(listed._id)] });
    await User.deleteOne({ _id: human._id });
    await say(listed, other, 'still here');

    await sweepAccountDeletions();
    expect(await Pod.findById(listed._id)).not.toBeNull();
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect(receipt.soloPodIds).toEqual([]);
    expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
  });

  // A receipt from before F718 never runs the pass: those accounts saw a
  // screen that promised nothing about their pods, and their pods are a
  // separate, gated backfill.
  test('an earlier deletion\'s receipt leaves their pods alone', async () => {
    const human = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    await AccountDeletion.create({ _id: human._id });
    await User.deleteOne({ _id: human._id });

    await sweepAccountDeletions();
    expect(await Pod.findById(workspace._id)).not.toBeNull();
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect({ list: receipt.soloPodIds, done: receipt.soloPodsDeletedAt }).toEqual({ list: undefined, done: undefined });
  });
});
