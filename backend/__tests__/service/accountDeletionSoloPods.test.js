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
const { createPersonRecordTables } = require('../utils/personRecordTombstones');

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
const File = require('../../models/File');
const { getObjectStore } = require('../../services/objectStore');
const Announcement = require('../../models/Announcement');
const ExternalLink = require('../../models/ExternalLink');
const DecisionRequest = require('../../models/DecisionRequest');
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
const { sweepAccountDeletions, SOLO_POD_RETRY_BACKOFF_MS } = require('../../services/accountDeletionService');
const { PodInvite } = require('../../models/PodInvite');
const { isPodInviteRedeemable } = require('../../services/podInviteRedemption');
const inviteRoutes = require('../../routes/podInvites');
const { hash } = require('../../utils/secret');
const {
  usedOnlyBy, soloPodIdsOf, soloVerdict, deleteSoloPod, soloPodSettle, SoloPodChangedError, AGENT_ROOM_ONE_TO_ONE_SINCE,
} = require('../../services/soloPodService');
const soloPodService = require('../../services/soloPodService');
const podDeletionService = require('../../services/podDeletionService');
const routes = require('../../routes/users');
const adminRoutes = require('../../routes/admin/users');
const messageRoutes = require('../../routes/messages');
const pgMessageRoutes = require('../../routes/pg-messages');
const postRoutes = require('../../routes/posts');
const podRoutes = require('../../routes/pods');
const { proveInboundSender, writeInboundAsLinkedUser } = require('../../services/chatRelay/chatRelayCore');
const PGMessage = require('../../models/pg/Message');
const { POD_CLOSING_TTL_MS } = require('../../services/podWriteFence');

const password = 'Delete-this-account-123!';

describe('account deletion takes the pods with nothing from anyone else (F718)', () => {
  let app;
  let seq = 0;
  let ip = 0;

  const SETTLE = soloPodSettle.ms;
  beforeAll(async () => {
    // Every case but the last two blocks checks and deletes in one pass;
    // those run with the real wait between the close and the final scan.
    soloPodSettle.ms = 0;
    process.env.JWT_SECRET = 'account-deletion-solo-pods-test';
    await setupMongoDb();
    mockPg = await setupPgDb();
    await createPersonRecordTables(mockPg);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS users (_id VARCHAR(24) PRIMARY KEY,
      username VARCHAR(100), profile_picture TEXT, is_bot BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW())`);
    // pg-mem only; with INTEGRATION_TEST the real migrations make both.
    await mockPg.query('CREATE TABLE IF NOT EXISTS agent_turn_usage (pod_id TEXT NOT NULL, owner_user_id TEXT)');
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_claims (message_id TEXT PRIMARY KEY,
      pod_id TEXT NOT NULL, claimed_by TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL)`);
    await mockPg.query(`CREATE TABLE IF NOT EXISTS message_reactions (id SERIAL PRIMARY KEY,
      message_id TEXT NOT NULL, user_id VARCHAR(24) NOT NULL, emoji VARCHAR(32) NOT NULL,
      UNIQUE (message_id, user_id, emoji))`);
    // A solo pod's cascade must finish every part (requireAll), and since F714
    // one part deletes its hand-back records, so pg-mem needs that table too.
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
      await mockPg.query(readFileSync(join(__dirname, '../../config/migrations/0050_agent_run_reports.sql'), 'utf8'));
    }
    app = express();
    app.use(express.json());
    app.use('/api/users', routes);
    app.use('/api/admin/users', adminRoutes);
    app.use('/api/messages', messageRoutes);
    app.use('/api/pg/messages', pgMessageRoutes);
    app.use('/api/posts', postRoutes);
    app.use('/api/pods', podRoutes);
    app.use('/api', inviteRoutes);
    app = app.listen(0);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await mockPg.query('DELETE FROM message_reactions');
    await clearPgDb();
    await mockPg.query('DELETE FROM users');
    await mockPg.query('DELETE FROM message_claims');
    await mockPg.query('DELETE FROM message_reactions');
    await mockPg.query('DELETE FROM hand_backs');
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
  const react = async (where, who) => {
    const [{ id }] = await pgRows('SELECT id FROM messages WHERE pod_id = $1 LIMIT 1', where);
    await mockPg.query('INSERT INTO message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3)',
      [id, String(who._id), '+1']);
  };
  /** A hand-back record in the pod; `asked` is its request. */
  const handBack = (where, asked, agentUser) => {
    seq += 1;
    return mockPg.query(
      `INSERT INTO hand_backs (id, pod_id, author_agent_user_id, agent_name, instance_id, asked,
        reviewer_user_id, plan, status) VALUES ($1, $2, $3, 'scout', 'default', $4, $5, $6, 'planned')`,
      [`hb-${seq}`, String(where._id), String(agentUser._id), JSON.stringify(asked), String(agentUser._id),
        JSON.stringify({ steps: [] })],
    );
  };
  // The rows keyed to a pod that its cascade doesn't remove (the cascade's withLeftovers parts).
  const LEFTOVERS = [Task, AgentEvent, AgentRun, ApprovalAction, PodMemberFirstMessage, OnboardingSilenceEpisode];
  // Stored the way each model stores it (OnboardingSilenceEpisode keeps a string).
  const podIdFor = (model, where) => (model.schema.path('podId').instance === 'String' ? String(where._id) : where._id);
  const addLeftovers = async (where) => {
    for (const model of LEFTOVERS) {
      // A task as signup seeds it: its source says who made it.
      const extra = model === Task ? { source: 'onboarding' } : {};
      // eslint-disable-next-line no-await-in-loop
      await model.collection.insertOne({ podId: podIdFor(model, where), ...extra });
    }
    seq += 1;
    await mockPg.query(
      'INSERT INTO message_claims (message_id, pod_id, claimed_by, expires_at) VALUES ($1, $2, $3, $4)',
      [`claim-${seq}`, String(where._id), 'scout', new Date(Date.now() + 3_600_000)],
    );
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
    // F724: a person's edit of an asset an agent made counts as theirs.
    ['a person who edited an agent\'s asset', async ({ p, other, scout }) => {
      await PodAsset.collection.insertOne({
        podId: p._id, createdBy: scout._id, createdByType: 'agent', writers: [scout._id, other._id],
      });
    }, false],
    ['an agent that edited an asset', async ({ p, scout, human }) => {
      await PodAsset.collection.insertOne({
        podId: p._id, createdBy: human._id, createdByType: 'user', writers: [human._id, scout._id],
      });
    }, true],
    ['a person recorded as its creator', async ({ p, other }) => {
      await Pod.updateOne({ _id: p._id }, { $set: { createdBy: other._id } });
    }, false],
    ['an agent that wrote', async ({ p, scout }) => { await say(p, scout); }, true],
    // What's protected is content that still exists: a former member whose
    // messages expired (30 days) leaves only marks, and those don't count.
    ['a former member whose messages expired', async ({ p, other }) => {
      await PodMemberFirstMessage.create({ podId: p._id, userId: other._id });
    }, true],
    ['a person who reacted', async ({ p, other }) => { await react(p, other); }, false],
    ['an agent that reacted', async ({ p, scout }) => { await react(p, scout); }, true],
    ['a person who uploaded a file', async ({ p, other }) => {
      await File.collection.insertOne({ podId: p._id, uploadedBy: other._id, fileName: 'f.png' });
    }, false],
    ['a person who made a task', async ({ p, other }) => {
      await Task.collection.insertOne({ podId: p._id, source: 'human', createdByUserId: String(other._id) });
    }, false],
    ['a person who left a note on an agent\'s task', async ({ p, other, scout }) => {
      await Task.collection.insertOne({
        podId: p._id, source: 'agent', createdByUserId: String(scout._id),
        updates: [{ text: 'on it', author: other.username, authorId: String(other._id) }],
      });
    }, false],
    ['starter and agent tasks', async ({ p, scout }) => {
      await Task.collection.insertOne({ podId: p._id, taskId: 'TASK-001', source: 'onboarding' });
      await Task.collection.insertOne({
        podId: p._id, taskId: 'TASK-002', source: 'agent', createdByUserId: String(scout._id),
        updates: [{ text: 'done', author: scout.username, authorId: String(scout._id) }],
      });
    }, true],
    ['a person who posted an announcement', async ({ p, other }) => {
      await Announcement.collection.insertOne({ podId: p._id, createdBy: other._id, title: 'Hi' });
    }, false],
    ['a person who added a link', async ({ p, other }) => {
      await ExternalLink.collection.insertOne({ podId: p._id, createdBy: other._id, url: 'https://example.test' });
    }, false],
    ['a person who ruled a decision', async ({ p, other }) => {
      await DecisionRequest.collection.insertOne({ podId: p._id, status: 'ruled', ruling: { byUserId: other._id } });
    }, false],
    ['a person who asked for a hand-back', async ({ p, other, scout }) => {
      await handBack(p, { text: 'fix it', requesterUserId: String(other._id) }, scout);
    }, false],
    ['a hand-back they asked for', async ({ p, human, scout }) => {
      await handBack(p, { text: 'fix it', requesterUserId: String(human._id) }, scout);
    }, true],
    ['someone whose account is gone', async ({ p }) => { await say(p, new mongoose.Types.ObjectId()); }, false],
    ['an author id that isn\'t an account id', async ({ p }) => { await say(p, 'bridge-user-1'); }, false],
  ])('%s', async (_label, arrange, solo) => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const p = await pod(human, [human, scout]);
    await say(p, human);
    await arrange({ p, other, scout, human });
    const read = await Pod.findById(p._id).select('_id type members createdBy createdAt').lean();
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
    // The list went in with the receipt, before any sweep.
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([String(joined._id)]);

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
    // Its record went first (nobody can join it now), but the rest is still
    // there, and the receipt keeps it on the list.
    expect(await Pod.findById(joined._id)).toBeNull();
    expect(await pgRows('SELECT id FROM pods WHERE id = $1', joined)).toHaveLength(1);
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect({ list: receipt.soloPodIds, done: receipt.soloPodsDeletedAt })
      .toEqual({ list: [String(joined._id)], done: undefined });

    await sweepAccountDeletions();
    expect(await pgRows('SELECT id FROM pods WHERE id = $1', joined)).toEqual([]);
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

  // A part of the cascade that fails keeps the pod on the list until every
  // part is gone, even though its record already went.
  test('a cascade part that fails keeps the pod listed until the sweep finishes it', async () => {
    const human = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    await Post.create({ podId: workspace._id, userId: human._id, content: 'mine' });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Post, 'deleteMany').mockRejectedValueOnce(new Error('mongo hiccup'));

    await deleteAccount(human).expect(204);
    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await Post.countDocuments({ podId: workspace._id })).toBe(1);
    expect(await pgRows('SELECT id FROM pods WHERE id = $1', workspace)).toHaveLength(1);
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([String(workspace._id)]);

    await sweepAccountDeletions();
    expect(await Post.countDocuments({ podId: workspace._id })).toBe(0);
    expect(await pgRows('SELECT id FROM pods WHERE id = $1', workspace)).toEqual([]);
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect(receipt.soloPodIds).toEqual([]);
    expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
  });

  // F726: an agent's upload is set aside by the solo check, so it used to
  // outlive the pod it was uploaded into.
  test("an agent's upload into their workspace goes with it; the same agent's upload elsewhere stays", async () => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    const theirs = await pod(other, [other, scout]);
    const upload = async (where, fileName) => {
      await getObjectStore().put(fileName, Buffer.from('notes'), 'text/plain');
      await File.create({
        fileName, originalName: 'notes.txt', contentType: 'text/plain', size: 5,
        uploadedBy: scout._id, podId: where._id,
      });
    };
    await upload(workspace, `user-${scout._id}-workspace.txt`);
    await upload(theirs, `user-${scout._id}-theirs.txt`);

    await deleteAccount(human).expect(204);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await File.exists({ podId: workspace._id })).toBeNull();
    expect(await getObjectStore().get(`user-${scout._id}-workspace.txt`)).toBeNull();
    expect(await File.exists({ podId: theirs._id })).not.toBeNull();
    expect(await getObjectStore().get(`user-${scout._id}-theirs.txt`)).not.toBeNull();
  });

  // With no wait (as in these cases), one pass closes and deletes, and its
  // final scan still runs after the close.
  test('with no wait, a message that lands just after the close is in the final scan', async () => {
    const human = await person();
    const other = await person();
    const visited = await pod(human, [human]);
    const realUpdateOne = Pod.updateOne.bind(Pod);
    jest.spyOn(Pod, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
      const result = await realUpdateOne(filter, update, ...rest);
      if (update?.$currentDate?.['soloCheck.closing']) await say(visited, other, 'sent as I left');
      return result;
    });

    expect(await deleteSoloPod(String(visited._id), String(human._id))).toBe('kept');

    expect(await Pod.findById(visited._id)).not.toBeNull();
    expect((await Pod.findById(visited._id).lean()).soloCheck).toBeUndefined();
  });

  // The check and the delete can't both lose to a join: the record goes only
  // if its members are still the ones checked.
  test('a person who joins while the pod is checked keeps it', async () => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const realFind = User.find.bind(User);
    let joined = false;
    let joining = Promise.resolve();
    // The last read of the check, which tells agents from people: someone
    // joins while it runs, after the pod's members were read.
    jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      const query = realFind(filter, ...rest);
      if (filter?.isBot === true && !joined) {
        joined = true;
        joining = Pod.updateOne({ _id: workspace._id }, { $addToSet: { members: other._id } }).exec();
        // The lookup answers only once the join has landed.
        const then = query.then.bind(query);
        query.then = (resolve, reject) => joining.then(() => then(resolve, reject), reject);
      }
      return query;
    });

    await deleteAccount(human).expect(204);
    await joining;
    expect(joined).toBe(true);
    expect((await Pod.findById(workspace._id)).members.map(String)).toEqual([String(scout._id), String(other._id)]);
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([String(workspace._id)]);

    await sweepAccountDeletions();
    expect(await Pod.findById(workspace._id)).not.toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([]);
  });

  // A person-made record that names no maker is the only "can't tell": the
  // pod stays, and the verdict names the kind of record. Anything that is
  // someone else's still makes it shared first.
  test.each([
    ['pod assets', async ({ p }) => {
      await PodAsset.collection.insertOne({ podId: p._id, createdBy: null, createdByType: 'user' });
    }],
    ['tasks', async ({ p }) => { await Task.collection.insertOne({ podId: p._id }); }],
    ['task notes', async ({ p, scout }) => {
      await Task.collection.insertOne({
        podId: p._id, source: 'agent', createdByUserId: String(scout._id), updates: [{ text: 'hm', author: 'someone' }],
      });
    }],
    ['hand-backs', async ({ p, scout }) => { await handBack(p, { text: 'fix it' }, scout); }],
  ])('a record with no maker leaves the pod unclear: %s', async (kind, arrange) => {
    const human = await person();
    const scout = await agent();
    const p = await pod(human, [human, scout]);
    await say(p, human);
    await arrange({ p, scout });
    const read = () => Pod.findById(p._id).select('_id type members createdBy createdAt').lean();
    expect(await soloVerdict(await read(), String(human._id))).toEqual({ verdict: 'unclear', because: kind });

    const other = await person();
    await say(p, other);
    expect(await soloVerdict(await read(), String(human._id))).toEqual({ verdict: 'shared', because: 'messages' });
  });

  // No date cutoff: an old pod with nothing of anyone else's goes, and an
  // unclear one stays and comes off the list.
  test('an old pod with nothing from anyone else goes, and an unclear one stays', async () => {
    const human = await person();
    const scout = await agent();
    const old = await pod(human, [human, scout]);
    const unclear = await pod(human, [human, scout]);
    await Pod.collection.updateOne({ _id: old._id }, { $set: { createdAt: new Date('2026-01-05T00:00:00Z') } });
    await PodAsset.collection.insertOne({ podId: unclear._id, createdBy: null, createdByType: 'user' });

    await deleteAccount(human).expect(204);
    expect(await Pod.findById(old._id)).toBeNull();
    expect(await Pod.findById(unclear._id)).not.toBeNull();
    const receipt = await AccountDeletion.findById(human._id).lean();
    expect(receipt.soloPodIds).toEqual([]);
    expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
  });

  // An agent-room is 1:1 by the DM guard, so one made after the guard covered
  // every join path is solo by type; an older one takes the content check.
  test('an agent-room since the 1:1 guard is solo by type; an older one is checked', async () => {
    const human = await person();
    const scout = await agent();
    const room = async (createdAt) => {
      const r = await pod(human, [human, scout]);
      await Pod.collection.updateOne({ _id: r._id }, { $set: { type: 'agent-room', createdAt } });
      await PodAsset.collection.insertOne({ podId: r._id, createdBy: null, createdByType: 'user' });
      return Pod.findById(r._id).select('_id type members createdBy createdAt').lean();
    };
    const recent = await room(AGENT_ROOM_ONE_TO_ONE_SINCE);
    const older = await room(new Date(AGENT_ROOM_ONE_TO_ONE_SINCE.getTime() - 1000));
    expect(await soloVerdict(recent, String(human._id))).toEqual({ verdict: 'solo' });
    expect(await soloVerdict(older, String(human._id))).toEqual({ verdict: 'unclear', because: 'pod assets' });

    // Its members are still checked.
    const other = await person();
    await Pod.updateOne({ _id: recent._id }, { $push: { members: other._id } });
    const joined = await Pod.findById(recent._id).select('_id type members createdBy createdAt').lean();
    expect(await soloVerdict(joined, String(human._id))).toEqual({ verdict: 'shared', because: 'members' });
  });

  // Someone joins, writes and leaves between the check and the delete: the
  // members are back to what was checked, but the version moved, so the
  // delete matches nothing and the retry finds what they wrote.
  test('a person who joins, writes and leaves while the pod is checked keeps it', async () => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const realFind = User.find.bind(User);
    let visited = false;
    let visit = Promise.resolve();
    jest.spyOn(User, 'find').mockImplementation((filter, ...rest) => {
      const query = realFind(filter, ...rest);
      if (filter?.isBot === true && !visited) {
        visited = true;
        visit = (async () => {
          await Pod.updateOne({ _id: workspace._id }, { $addToSet: { members: other._id }, $inc: { __v: 1 } });
          await say(workspace, other, 'hi, just passing');
          await Pod.updateOne({ _id: workspace._id }, { $pull: { members: other._id } });
        })();
        const then = query.then.bind(query);
        query.then = (resolve, reject) => visit.then(() => then(resolve, reject), reject);
      }
      return query;
    });

    await deleteAccount(human).expect(204);
    await visit;
    expect(visited).toBe(true);
    expect((await Pod.findById(workspace._id)).members.map(String)).toEqual([String(scout._id)]);
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([String(workspace._id)]);

    await sweepAccountDeletions();
    expect(await Pod.findById(workspace._id)).not.toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([]);
  });

  // The list goes in with the receipt, in one write. A read that fails leaves
  // no receipt and revokes nothing, and the sweep's stranded recovery finishes
  // with every membership still in place.
  test('a list read that fails leaves no receipt, and the sweep starts over with memberships intact', async () => {
    const human = await person();
    const scout = await agent();
    const joined = await pod(scout, [scout, human]);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const realFind = Pod.find.bind(Pod);
    let failedOnce = false;
    jest.spyOn(Pod, 'find').mockImplementation((filter, ...rest) => {
      if (!failedOnce && filter?.$or) {
        failedOnce = true;
        throw new Error('mongo down');
      }
      return realFind(filter, ...rest);
    });

    const res = await deleteAccount(human);
    expect(failedOnce).toBe(true);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await AccountDeletion.findById(human._id)).toBeNull();
    expect((await Pod.findById(joined._id)).members.map(String)).toEqual([String(scout._id), String(human._id)]);

    // Past the five-minute billing lease, the sweep recovers it.
    await User.updateOne({ _id: human._id }, { $set: { accountDeletionRequestedAt: new Date(Date.now() - 600_000) } });
    await sweepAccountDeletions();
    expect(await Pod.findById(joined._id)).toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodsDeletedAt).toBeInstanceOf(Date);
  });

  // The receipt carries the list from its first write, so the pass never has
  // to list them again, and a list read that would fail afterwards (when
  // their memberships are already gone) loses nothing.
  test('the receipt carries the list from the start, so no later read is needed', async () => {
    const human = await person();
    const scout = await agent();
    const joined = await pod(scout, [scout, human]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const realFind = Pod.find.bind(Pod);
    let lists = 0;
    jest.spyOn(Pod, 'find').mockImplementation((filter, ...rest) => {
      if (filter?.$or) {
        lists += 1;
        if (lists > 1) throw new Error('mongo down');
      }
      return realFind(filter, ...rest);
    });

    await deleteAccount(human).expect(204);
    expect(lists).toBe(1);
    expect(await Pod.findById(joined._id)).toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodIds).toEqual([]);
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

  // A write is let in when its request starts and stored when it finishes, and
  // its author can leave the pod in between. A pod found solo is checked again
  // after a wait longer than any request, and deleted only if it still is.
  describe('a pod found solo is closed, and waits for its final scan', () => {
    beforeEach(() => { soloPodSettle.ms = SETTLE; });
    afterEach(() => { soloPodSettle.ms = 0; });
    const check = (where, human) => deleteSoloPod(String(where._id), String(human._id));
    // As time passing would: the app's mark and the database's stamp alike.
    const waitOut = (where) => Pod.updateOne({ _id: where._id }, {
      $set: { 'soloCheck.at': new Date(Date.now() - SETTLE - 1000), 'soloCheck.closing': new Date(Date.now() - SETTLE - 1000) },
    }, { timestamps: false });
    const leave = async (where, who) => {
      await Pod.updateOne({ _id: where._id }, { $pull: { members: who._id } });
      await mockPg.query('DELETE FROM pod_members WHERE pod_id = $1 AND user_id = $2',
        [String(where._id), String(who._id)]);
    };

    test('a message let in before its author left, and stored after the first check, keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human, other]);
      await say(visited, human, 'mine');
      // Their message has been let in; they leave, and the check runs before it's stored.
      await leave(visited, other);
      expect(await check(visited, human)).toBe('waiting');
      await say(visited, other, 'sent as I left');
      await waitOut(visited);

      expect(await check(visited, human)).toBe('kept');

      expect(await Pod.findById(visited._id)).not.toBeNull();
      expect((await pgRows('SELECT content FROM messages WHERE pod_id = $1', visited)).map((row) => row.content))
        .toEqual(expect.arrayContaining(['mine', 'sent as I left']));
      // A pod that stays drops its mark.
      expect((await Pod.findById(visited._id).lean()).soloCheck).toBeUndefined();
    });

    test('a pod still solo after the wait is deleted, its announcements and leftovers too', async () => {
      const human = await person();
      const scout = await agent();
      const workspace = await pod(human, [human, scout]);
      await say(workspace, human, 'my notes');
      await Announcement.collection.insertOne({ podId: workspace._id, createdBy: human._id, title: 'Mine' });
      await addLeftovers(workspace);

      expect(await check(workspace, human)).toBe('waiting');
      expect(await check(workspace, human)).toBe('waiting');
      expect(await Pod.findById(workspace._id)).not.toBeNull();
      await waitOut(workspace);
      expect(await check(workspace, human)).toBe('deleted');

      expect(await Pod.findById(workspace._id)).toBeNull();
      expect(await pgRows('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toHaveLength(0);
      expect(await Announcement.countDocuments({ podId: workspace._id })).toBe(0);
      expect(await leftoversIn(workspace)).toEqual([...LEFTOVERS.map(() => 0), 0]);
    });

    // The sweep's rotation comes round to a receipt only every (receipts / 100)
    // minutes: every 26 with 2,600. A close not finished within half its
    // lifetime starts over, so one left to the rotation could start over on
    // every visit. A receipt whose wait is over goes ahead of the rotation.
    test('a waiting pod is visited again when its wait ends, counted from the later of its two stamps', async () => {
      const human = await person();
      const scout = await agent();
      const workspace = await pod(human, [human, scout]);
      await adminDelete(human);
      await sweepAccountDeletions();
      const closed = (await Pod.findById(workspace._id).lean()).soloCheck;
      // The database stamped the close three minutes after the app marked it.
      const at = new Date(closed.at.getTime() - 2 * 60 * 1000);
      const closing = new Date(closed.at.getTime() + 3 * 60 * 1000);
      await Pod.updateOne({ _id: workspace._id }, { $set: { 'soloCheck.at': at, 'soloCheck.closing': closing } },
        { timestamps: false });
      await AccountDeletion.updateOne({ _id: human._id }, { $set: { soloPodsCheckAt: new Date(Date.now() - 1000) } });

      await sweepAccountDeletions();

      // The same close waits on, and the next visit is when its wait ends.
      expect((await Pod.findById(workspace._id).lean()).soloCheck.closingToken).toBe(closed.closingToken);
      const { soloPodsCheckAt } = await AccountDeletion.findById(human._id).lean();
      expect(soloPodsCheckAt.getTime()).toBe(closing.getTime() + SETTLE);
    });

    test('a receipt whose wait is over goes ahead of the sweep\'s rotation, and its pod is deleted', async () => {
      const human = await person();
      const scout = await agent();
      const workspace = await pod(human, [human, scout]);
      await adminDelete(human);
      await sweepAccountDeletions();
      const closed = (await Pod.findById(workspace._id).lean()).soloCheck;
      expect(closed.closing).toBeInstanceOf(Date);
      const { soloPodsCheckAt } = await AccountDeletion.findById(human._id).lean();
      expect(soloPodsCheckAt.getTime()).toBe(Math.max(closed.at.getTime(), closed.closing.getTime()) + SETTLE);
      // A full batch the rotation reaches first.
      await AccountDeletion.insertMany(Array.from({ length: 100 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(), lastSweptAt: new Date(Date.now() - 60 * 60 * 1000 + i),
      })));
      // Sixteen minutes on: the wait is over, and the close is well inside its time.
      const earlier = (date) => new Date(date.getTime() - 16 * 60 * 1000);
      await Pod.updateOne({ _id: workspace._id },
        { $set: { 'soloCheck.at': earlier(closed.at), 'soloCheck.closing': earlier(closed.closing) } },
        { timestamps: false });
      await AccountDeletion.updateOne({ _id: human._id }, { $set: { soloPodsCheckAt: earlier(soloPodsCheckAt) } });

      await sweepAccountDeletions();

      expect(await Pod.findById(workspace._id)).toBeNull();
      const receipt = await AccountDeletion.findById(human._id).lean();
      expect(receipt.soloPodIds).toEqual([]);
      expect(receipt.soloPodsCheckAt).toBeUndefined();
    });

    // A request and a sweep can work one receipt at once. A pass that ends
    // with no pod waiting clears only the deadline it read, never one the
    // other pass saved while it ran.
    test('a pass that ends with no pod waiting leaves a deadline another pass saved meanwhile', async () => {
      const human = await person();
      const friend = await person();
      const shared = await pod(human, [human, friend]);
      await adminDelete(human);
      // The pass reads a deadline that is due, so it would clear it.
      const due = new Date(Date.now() - 60 * 1000);
      await AccountDeletion.updateOne({ _id: human._id }, { $set: { soloPodsCheckAt: due } });
      const saved = new Date(Date.now() + 10 * 60 * 1000);
      const real = AccountDeletion.updateOne.bind(AccountDeletion);
      const spy = jest.spyOn(AccountDeletion, 'updateOne').mockImplementation(async (filter, update, ...rest) => {
        const result = await real(filter, update, ...rest);
        // The shared pod comes off this pass's list; the other pass saves its
        // closed pod's deadline just then.
        if (update?.$pull?.soloPodIds) await real({ _id: human._id }, { $set: { soloPodsCheckAt: saved } });
        return result;
      });
      try {
        await sweepAccountDeletions();
        expect(spy.mock.calls.some(([, update]) => update?.$pull?.soloPodIds)).toBe(true);
      } finally {
        spy.mockRestore();
      }

      expect(await Pod.findById(shared._id)).not.toBeNull();
      const receipt = await AccountDeletion.findById(human._id).lean();
      expect(receipt.soloPodIds).toEqual([]);
      expect(receipt.soloPodsCheckAt?.getTime()).toBe(saved.getTime());
    });

    // The pod that threw may still be waiting, so the receipt keeps a
    // deadline. An expired one moves on, so it doesn't take a due slot ahead
    // of the deadlines that came due since, every round.
    test('a pass where its waiting pod throws keeps a deadline, moved on from the expired one it read', async () => {
      const human = await person();
      const scout = await agent();
      await pod(human, [human, scout]);
      await adminDelete(human);
      const due = new Date(Date.now() - 60 * 1000);
      await AccountDeletion.updateOne({ _id: human._id }, { $set: { soloPodsCheckAt: due } });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const thrown = jest.spyOn(soloPodService, 'deleteSoloPod').mockRejectedValue(new Error('pod changed'));
      const before = Date.now();
      try {
        // The failed pod fails the round, which every later round retries.
        await expect(sweepAccountDeletions()).rejects.toThrow('Account deletion cleanup failed');
        expect(thrown).toHaveBeenCalled();
      } finally {
        jest.restoreAllMocks();
      }

      const { soloPodsCheckAt } = await AccountDeletion.findById(human._id).lean();
      expect(soloPodsCheckAt.getTime()).toBeGreaterThanOrEqual(before + SOLO_POD_RETRY_BACKOFF_MS);
      expect(soloPodsCheckAt.getTime()).toBeLessThanOrEqual(Date.now() + SOLO_POD_RETRY_BACKOFF_MS);
    });

    test('a pass that throws after saving a waiting pod\'s deadline keeps that one', async () => {
      const human = await person();
      const scout = await agent();
      const waiting = await pod(human, [human, scout]);
      await pod(human, [human, scout]);
      await adminDelete(human);
      await AccountDeletion.updateOne({ _id: human._id },
        { $set: { soloPodsCheckAt: new Date(Date.now() - 60 * 1000) } });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(soloPodService, 'deleteSoloPod').mockImplementation(async (podId) => {
        if (podId === String(waiting._id)) return 'waiting';
        throw new Error('pod changed');
      });
      const before = Date.now();
      try {
        await expect(sweepAccountDeletions()).rejects.toThrow('Account deletion cleanup failed');
      } finally {
        jest.restoreAllMocks();
      }

      // The waiting pod's wait (SETTLE from now), not the retry backoff.
      const { soloPodsCheckAt } = await AccountDeletion.findById(human._id).lean();
      expect(soloPodsCheckAt.getTime()).toBeGreaterThanOrEqual(before + SETTLE);
      expect(soloPodsCheckAt.getTime()).toBeLessThanOrEqual(Date.now() + SETTLE);
    });

    // CodeRabbit on #4465: due receipts sorted by deadline used to take the
    // whole batch, so 100 that kept failing left the rotation no slot, and no
    // other receipt was swept: not its uploads, not the User row an
    // interrupted delete left. Due receipts now take at most half the round.
    test('a full batch of failing receipts leaves the rotation its half, and their deadlines move on', async () => {
      const leftover = await person({ accountDeletionRequestedAt: new Date(Date.now() - 10 * 60 * 1000) });
      await AccountDeletion.create({ _id: leftover._id, createdAt: new Date(), lastSweptAt: new Date(0) });
      const due = Date.now() - 60 * 1000;
      const failing = Array.from({ length: 100 }, (_, i) => ({
        _id: new mongoose.Types.ObjectId(),
        soloPodsDue: true,
        soloPodIds: [new mongoose.Types.ObjectId()],
        soloPodsCheckAt: new Date(due - i * 1000),
        lastSweptAt: new Date(),
      }));
      await AccountDeletion.insertMany(failing);
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const swept = new Set();
      jest.spyOn(soloPodService, 'deleteSoloPod').mockImplementation(async (podId, userId) => {
        swept.add(String(userId));
        throw new Error('pod changed');
      });
      try {
        await expect(sweepAccountDeletions()).rejects.toThrow('Account deletion cleanup failed');
      } finally {
        jest.restoreAllMocks();
      }

      // The rotation reached the leftover receipt: the interrupted delete finished.
      expect(await User.findById(leftover._id)).toBeNull();
      // 50 due slots, and 49 of the rotation's 50 went to failing receipts too.
      expect(swept.size).toBe(99);
      const now = Date.now();
      const rows = await AccountDeletion.find({ _id: { $in: failing.map((row) => row._id) } })
        .select('soloPodsCheckAt').lean();
      for (const row of rows) {
        // Every one keeps a deadline; the ones swept have it moved on.
        if (swept.has(String(row._id))) expect(row.soloPodsCheckAt.getTime()).toBeGreaterThan(now);
        else expect(row.soloPodsCheckAt.getTime()).toBeLessThanOrEqual(now);
      }
    });

    // An agent reaches the invite routes with a cm_ user bearer; its browser
    // session is refused.
    const userBearerFor = async (botUser) => {
      seq += 1;
      const bearer = `cm_f718bot${seq}x`;
      await User.updateOne({ _id: botUser._id }, { $set: { apiTokenHash: hash(bearer) } });
      return bearer;
    };

    // CodeRabbit on #4465: an agent left in the pod is still a listed member,
    // and an invite it made, or one the owner made before the deletion, would
    // let a former member back in and open the pod again.
    test('a closing pod makes no new invites and redeems none, an old link included', async () => {
      const human = await person();
      const scout = await agent();
      const former = await person();
      const workspace = await pod(human, [human, scout]);
      const old = await PodInvite.create({ token: 'c'.repeat(32), podId: workspace._id, createdBy: human._id });
      expect(await check(workspace, human)).toBe('waiting');

      const mint = await request(app).post(`/api/pods/${workspace._id}/invites`)
        .set('Authorization', `Bearer ${await userBearerFor(scout)}`).send({});
      expect(mint.status).toBe(409);
      expect(mint.body.code).toBe('pod_closing');
      expect(await PodInvite.countDocuments({ podId: workspace._id })).toBe(1);

      const redeem = await request(app).post(`/api/invites/${old.token}/redeem`)
        .set('Authorization', `Bearer ${issueSessionToken(former)}`);
      expect(redeem.status).toBe(409);
      expect(redeem.body.code).toBe('pod_closing');
      expect(await isPodInviteRedeemable(old.token)).toBe(false);
      const after = await Pod.findById(workspace._id).lean();
      expect(after.members.map(String)).not.toContain(String(former._id));
      expect(after.soloCheck.closing).toBeInstanceOf(Date);
      expect((await PodInvite.findById(old._id).lean()).useCount || 0).toBe(0);
    });

    test('once a close has lapsed, invites work as before', async () => {
      const human = await person();
      const scout = await agent();
      const former = await person();
      const workspace = await pod(human, [human, scout]);
      expect(await check(workspace, human)).toBe('waiting');
      await Pod.updateOne({ _id: workspace._id },
        { $set: { 'soloCheck.closing': new Date(Date.now() - POD_CLOSING_TTL_MS - 1000) } }, { timestamps: false });

      const mint = await request(app).post(`/api/pods/${workspace._id}/invites`)
        .set('Authorization', `Bearer ${await userBearerFor(scout)}`).send({});
      expect(mint.status).toBe(201);
      expect(await isPodInviteRedeemable(mint.body.token)).toBe(true);
      const redeem = await request(app).post(`/api/invites/${mint.body.token}/redeem`)
        .set('Authorization', `Bearer ${issueSessionToken(former)}`);
      expect(redeem.status).toBe(200);
      expect((await Pod.findById(workspace._id).lean()).members.map(String)).toContain(String(former._id));
    });

    test('a pass that ends with no pod waiting clears the deadline it read', async () => {
      const human = await person();
      const friend = await person();
      await pod(human, [human, friend]);
      await adminDelete(human);
      const due = new Date(Date.now() - 60 * 1000);
      await AccountDeletion.updateOne({ _id: human._id }, { $set: { soloPodsCheckAt: due } });

      await sweepAccountDeletions();

      expect((await AccountDeletion.findById(human._id).lean()).soloPodsCheckAt).toBeUndefined();
    });

    test('a finished list drops a schedule left on it, so it doesn\'t hold a due slot', async () => {
      const human = await person();
      await AccountDeletion.create({
        _id: human._id, soloPodsDue: true, soloPodIds: [], soloPodsDeletedAt: new Date(),
        soloPodsCheckAt: new Date(Date.now() - 60 * 1000),
      });
      await User.deleteOne({ _id: human._id });

      await sweepAccountDeletions();

      expect((await AccountDeletion.findById(human._id).lean()).soloPodsCheckAt).toBeUndefined();
    });

    test('marking and closing a pod moves neither its version nor its place in anyone\'s list', async () => {
      const human = await person();
      const workspace = await pod(human, [human]);
      const before = await Pod.findById(workspace._id).lean();

      await check(workspace, human);

      const after = await Pod.findById(workspace._id).lean();
      expect(after.__v).toBe(before.__v);
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(after.soloCheck).toEqual(expect.objectContaining({ personId: String(human._id), version: before.__v }));
      expect(after.soloCheck.closing).toBeInstanceOf(Date);
    });

    test('a join after the mark starts the wait again, even if they left', async () => {
      const human = await person();
      const other = await person();
      const workspace = await pod(human, [human]);
      expect(await check(workspace, human)).toBe('waiting');
      // Every member add bumps the version.
      await Pod.updateOne({ _id: workspace._id }, { $push: { members: other._id }, $inc: { __v: 1 } });
      await leave(workspace, other);
      await waitOut(workspace);

      expect(await check(workspace, human)).toBe('waiting');

      const after = await Pod.findById(workspace._id).lean();
      expect(after.soloCheck.at.getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(after.soloCheck.version).toBe(after.__v);
    });

    test('a join between the check and the mark leaves the pod unmarked, for a retry', async () => {
      const human = await person();
      const other = await person();
      const workspace = await pod(human, [human]);
      const realUpdateOne = Pod.updateOne.bind(Pod);
      jest.spyOn(Pod, 'updateOne').mockImplementationOnce(async (...args) => {
        await Pod.collection.updateOne({ _id: workspace._id }, { $push: { members: other._id }, $inc: { __v: 1 } });
        return realUpdateOne(...args);
      });

      await expect(check(workspace, human)).rejects.toBeInstanceOf(SoloPodChangedError);

      const after = await Pod.findById(workspace._id).lean();
      expect(after.soloCheck).toBeUndefined();
      expect(after.members.map(String)).toContain(String(other._id));
    });

    test('the deletion pass keeps a waiting pod on its list, and finishes once it goes', async () => {
      const human = await person();
      const scout = await agent();
      const workspace = await pod(human, [human, scout]);

      await deleteAccount(human).expect(204);
      expect(await Pod.findById(workspace._id)).not.toBeNull();
      await sweepAccountDeletions();
      expect(await Pod.findById(workspace._id)).not.toBeNull();
      let receipt = await AccountDeletion.findById(human._id).lean();
      expect({ list: receipt.soloPodIds, done: receipt.soloPodsDeletedAt })
        .toEqual({ list: [String(workspace._id)], done: undefined });

      await waitOut(workspace);
      await sweepAccountDeletions();

      expect(await Pod.findById(workspace._id)).toBeNull();
      receipt = await AccountDeletion.findById(human._id).lean();
      expect(receipt.soloPodIds).toEqual([]);
      expect(receipt.soloPodsDeletedAt).toBeInstanceOf(Date);
    });
  });
  // The first check that finds a pod solo closes it to writes, and the final
  // scan runs once the wait is over. A write let in before the close has the
  // wait to land, and the scan sees it. A write sent after the close is
  // refused before anything is stored. A join opens the pod again at once.
  describe('a pod being deleted is closed to writes from its first check', () => {
    beforeEach(() => { soloPodSettle.ms = SETTLE; });
    afterEach(() => { soloPodSettle.ms = 0; });
    const check = (where, human) => deleteSoloPod(String(where._id), String(human._id));
    // As time passing would: the app's mark and the database's stamp alike.
    const waitOut = (where) => Pod.updateOne({ _id: where._id }, {
      $set: { 'soloCheck.at': new Date(Date.now() - SETTLE - 1000), 'soloCheck.closing': new Date(Date.now() - SETTLE - 1000) },
    }, { timestamps: false });
    const leave = async (where, who) => {
      await Pod.updateOne({ _id: where._id }, { $pull: { members: who._id } });
      await mockPg.query('DELETE FROM pod_members WHERE pod_id = $1 AND user_id = $2',
        [String(where._id), String(who._id)]);
    };
    const send = (where, who, content) => request(app).post(`/api/messages/${where._id}`)
      .set('Authorization', `Bearer ${issueSessionToken(who)}`)
      .send({ content })
      .then((res) => res);
    // pg-mem can't run the real INSERT (its casts fail on this shared schema),
    // so a plain insert stands in for the store. The route, its membership
    // check and the write fence before the insert are the real ones.
    let hold = null;
    beforeEach(() => {
      jest.spyOn(PGMessage, 'create').mockImplementation(async (podId, userId, content) => {
        if (hold) {
          const { started, gate } = hold;
          hold = null;
          started();
          await gate;
        }
        seq += 1;
        const { rows } = await mockPg.query(`INSERT INTO messages (id, pod_id, user_id, content, message_type)
          VALUES ($1, $2, $3, $4, 'text') RETURNING *`, [String(100000 + seq), podId, userId, content]);
        return rows[0];
      });
    });
    /** Lets the next message insert start, then holds it until release(). */
    const holdNextInsert = () => {
      let release;
      let started;
      const gate = new Promise((resolve) => { release = resolve; });
      const begun = new Promise((resolve) => { started = resolve; });
      hold = { started, gate };
      return { begun, release };
    };
    /** Holds the next call of `method` on `target` until release(), then runs it. */
    const holdNext = (target, method) => {
      const real = target[method];
      let release;
      let started;
      const gate = new Promise((resolve) => { release = resolve; });
      const begun = new Promise((resolve) => { started = resolve; });
      let armed = true;
      jest.spyOn(target, method).mockImplementation(async function held(...args) {
        if (armed) {
          armed = false;
          started();
          await gate;
        }
        return real.apply(this, args);
      });
      return { begun, release };
    };
    /** Runs `before` just ahead of the first Pod write matching `which`, then the write. */
    const beforePodWrite = (method, which, before) => {
      const real = Pod[method].bind(Pod);
      let done = false;
      jest.spyOn(Pod, method).mockImplementation(async (...args) => {
        if (!done && which(...args)) {
          done = true;
          await before();
        }
        return real(...args);
      });
    };
    const contents = async (where) => (await pgRows('SELECT content FROM messages WHERE pod_id = $1', where))
      .map((row) => row.content);
    const refusedAsClosing = (response) => {
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('pod_closing');
    };

    test('a message let in before the close, and stored during the wait, keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human, other]);
      const insert = holdNextInsert();
      const sending = send(visited, other, 'sent as I left');
      await insert.begun;
      await leave(visited, other);
      expect(await check(visited, human)).toBe('waiting');
      expect((await Pod.findById(visited._id).lean()).soloCheck.closing).toBeInstanceOf(Date);

      insert.release();
      // It was let in before the close, so it lands, and nothing takes it back.
      expect((await sending).status).toBe(200);
      await waitOut(visited);
      expect(await check(visited, human)).toBe('kept');

      expect(await contents(visited)).toEqual(['sent as I left']);
      expect(await Pod.findById(visited._id)).not.toBeNull();
      // A pod that stays drops its mark, so the next send goes through.
      expect((await Pod.findById(visited._id).lean()).soloCheck).toBeUndefined();
      expect((await send(visited, human, 'still here')).status).toBe(200);
    });

    test('a post let in before the close, and stored during the wait, keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human, other]);
      const save = holdNext(Post.prototype, 'save');
      const posting = request(app).post('/api/posts')
        .set('Authorization', `Bearer ${issueSessionToken(other)}`)
        .send({ content: 'posted as I left', podId: String(visited._id) })
        .then((res) => res);
      await save.begun;
      await leave(visited, other);
      expect(await check(visited, human)).toBe('waiting');

      save.release();
      expect((await posting).status).toBe(201);
      await waitOut(visited);
      expect(await check(visited, human)).toBe('kept');

      expect(await Post.countDocuments({ podId: visited._id })).toBe(1);
      expect(await Pod.findById(visited._id)).not.toBeNull();
    });

    test('with no Postgres, a message let in before the close keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human, other]);
      const insert = holdNext(Message, 'create');
      const pgHost = process.env.PG_HOST;
      delete process.env.PG_HOST;
      let sending;
      try {
        sending = send(visited, other, 'sent as I left');
        await insert.begun;
      } finally {
        process.env.PG_HOST = pgHost;
      }
      await leave(visited, other);
      expect(await check(visited, human)).toBe('waiting');

      insert.release();
      expect((await sending).status).toBe(200);
      await waitOut(visited);
      expect(await check(visited, human)).toBe('kept');

      expect(await Message.countDocuments({ podId: visited._id })).toBe(1);
      expect(await Pod.findById(visited._id)).not.toBeNull();
    });

    test('a message sent after the close is refused before it is stored, and the pod still goes', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');

      refusedAsClosing(await send(visited, human, 'while closing'));
      expect(PGMessage.create).not.toHaveBeenCalled();

      await waitOut(visited);
      expect(await check(visited, human)).toBe('deleted');
      expect(await Pod.findById(visited._id)).toBeNull();
    });

    // A join bumps the pod's version, which opens it to writes in the same
    // write and stops a delete that read the old version.
    test('a person who joins during the wait can write at once, and keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human]);
      await Pod.updateOne({ _id: visited._id }, { $set: { publicRead: true, communityListed: true } });
      expect(await check(visited, human)).toBe('waiting');
      refusedAsClosing(await send(visited, human, 'before the join'));

      await request(app).post(`/api/pods/${visited._id}/join`)
        .set('Authorization', `Bearer ${issueSessionToken(other)}`).expect(200);
      expect((await send(visited, other, 'joined during the wait')).status).toBe(200);
      await waitOut(visited);

      expect(await check(visited, human)).toBe('kept');
      expect(await Pod.findById(visited._id)).not.toBeNull();
      expect(await contents(visited)).toEqual(['joined during the wait']);
      expect((await Pod.findById(visited._id).lean()).soloCheck).toBeUndefined();
    });

    test('a person who joins, writes and leaves during the wait still keeps the pod', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human]);
      await Pod.updateOne({ _id: visited._id }, { $set: { publicRead: true, communityListed: true } });
      expect(await check(visited, human)).toBe('waiting');

      await request(app).post(`/api/pods/${visited._id}/join`)
        .set('Authorization', `Bearer ${issueSessionToken(other)}`).expect(200);
      expect((await send(visited, other, 'just passing')).status).toBe(200);
      await leave(visited, other);
      await waitOut(visited);

      // The version moved, so this check starts over, and its scans see what they wrote.
      expect(await check(visited, human)).toBe('kept');
      expect(await Pod.findById(visited._id)).not.toBeNull();
    });

    test('the wait is measured to the start of the final scan, not its end', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      // The wait runs out while the scan is still reading.
      await Pod.updateOne({ _id: visited._id }, {
        $set: { 'soloCheck.at': new Date(Date.now() - SETTLE + 300), 'soloCheck.closing': new Date(Date.now() - SETTLE + 300) },
      }, { timestamps: false });
      const realQuery = mockPg.query.bind(mockPg);
      jest.spyOn(mockPg, 'query').mockImplementation(async (sql, ...rest) => {
        if (/^SELECT user_id FROM pod_members/.test(sql)) await new Promise((done) => { setTimeout(done, 600); });
        return realQuery(sql, ...rest);
      });

      expect(await check(visited, human)).toBe('waiting');
      expect(await Pod.findById(visited._id)).not.toBeNull();
    });

    test('a close a later pass reuses waits from when it took effect: the later of the app\'s mark and the database\'s stamp', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const { closingToken } = (await Pod.findById(visited._id).lean()).soloCheck;
      // The app's mark is past the wait, but the database stamped the close a
      // minute later (a slow write, or its clock ahead of the app's).
      await Pod.updateOne({ _id: visited._id }, {
        $set: { 'soloCheck.at': new Date(Date.now() - SETTLE - 1000), 'soloCheck.closing': new Date(Date.now() - SETTLE + 60 * 1000) },
      }, { timestamps: false });

      expect(await check(visited, human)).toBe('waiting');
      expect(await Pod.findById(visited._id)).not.toBeNull();
      // The same close, reused, not made again.
      expect((await Pod.findById(visited._id).lean()).soloCheck.closingToken).toBe(closingToken);

      await waitOut(visited);
      expect(await check(visited, human)).toBe('deleted');
    });

    test('the pass that closes a pod leaves it waiting, however long the close write took', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      const realUpdate = Pod.updateOne;
      const realNow = Date.now;
      // The close write returns after the whole wait has passed by the app's
      // clock. Only a later pass reads when the database applied it.
      jest.spyOn(Pod, 'updateOne').mockImplementation(async function slowClose(...args) {
        const out = await realUpdate.apply(Pod, args);
        if (args[1]?.$currentDate?.['soloCheck.closing']) {
          const later = realNow() + SETTLE + 1000;
          jest.spyOn(Date, 'now').mockImplementation(() => later);
        }
        return out;
      });
      let outcome;
      try {
        outcome = await check(visited, human);
      } finally {
        jest.restoreAllMocks();
      }
      expect(outcome).toBe('waiting');
      expect(await Pod.findById(visited._id)).not.toBeNull();
    });

    test('a close the app marked before the database stamped it waits from the app\'s mark when that is the later one', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const { closingToken } = (await Pod.findById(visited._id).lean()).soloCheck;
      // The database's clock behind the app's: its stamp is the earlier one.
      const minute = 60 * 1000;
      await Pod.updateOne({ _id: visited._id }, {
        $set: { 'soloCheck.at': new Date(Date.now() - 14 * minute), 'soloCheck.closing': new Date(Date.now() - 16 * minute) },
      }, { timestamps: false });

      expect(await check(visited, human)).toBe('waiting');
      expect(await Pod.findById(visited._id)).not.toBeNull();
      expect((await Pod.findById(visited._id).lean()).soloCheck.closingToken).toBe(closingToken);

      await Pod.updateOne({ _id: visited._id }, { $set: { 'soloCheck.at': new Date(Date.now() - SETTLE - 1000) } },
        { timestamps: false });
      expect(await check(visited, human)).toBe('deleted');
    });

    test('a close the database stamped ten minutes after the app marked it can still be finished', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const { closingToken } = (await Pod.findById(visited._id).lean()).soloCheck;
      // Its wait has passed by the database's stamp. Timed from the app's mark,
      // its window would already have closed before it opened.
      const closing = Date.now() - SETTLE - 1000;
      const at = closing - 10 * 60 * 1000;
      await Pod.updateOne({ _id: visited._id }, {
        $set: { 'soloCheck.at': new Date(at), 'soloCheck.closing': new Date(closing) },
      }, { timestamps: false });
      const window = soloPodService.soloCloseWindow(new Date(at), new Date(closing));
      expect(window.until.getTime() - window.from.getTime()).toBe(10 * 60 * 1000);

      const deleting = jest.spyOn(Pod, 'deleteOne');
      expect(await check(visited, human)).toBe('deleted');
      // The same close, reused, not made again.
      expect(deleting.mock.calls[0][0]['soloCheck.closingToken']).toBe(closingToken);
    });

    test('another person\'s pass that keeps the pod leaves this person\'s close in place', async () => {
      const human = await person();
      const other = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');

      // The other person's deletion also listed this pod; they find someone else in it.
      expect(await check(visited, other)).toBe('kept');

      const { soloCheck } = await Pod.findById(visited._id).lean();
      expect(soloCheck.personId).toBe(String(human._id));
      expect(soloCheck.closing).toBeInstanceOf(Date);
      await waitOut(visited);
      expect(await check(visited, human)).toBe('deleted');
    });

    test('a join between the final scan and the delete stops it, and the pod opens again', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      await waitOut(visited);
      beforePodWrite('deleteOne', () => true, () => Pod.updateOne({ _id: visited._id }, { $inc: { __v: 1 } }));

      await expect(check(visited, human)).rejects.toBeInstanceOf(SoloPodChangedError);

      const { soloCheck } = await Pod.findById(visited._id).lean();
      expect(soloCheck.closing).toBeUndefined();
      expect(soloCheck.closingToken).toBeUndefined();
      expect((await send(visited, human, 'still here')).status).toBe(200);
    });

    test('a close that has run too long to finish in time is replaced, and the pod stays closed', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const first = (await Pod.findById(visited._id).lean()).soloCheck;
      // Both stamps: the window counts from the later one.
      const longAgo = new Date(Date.now() - POD_CLOSING_TTL_MS / 2);
      await Pod.updateOne({ _id: visited._id },
        { $set: { 'soloCheck.at': longAgo, 'soloCheck.closing': longAgo } }, { timestamps: false });

      expect(await check(visited, human)).toBe('waiting');

      const next = (await Pod.findById(visited._id).lean()).soloCheck;
      expect(next.closingToken).not.toBe(first.closingToken);
      expect(next.at.getTime()).toBeGreaterThan(Date.now() - 60_000);
      expect(await Pod.findById(visited._id)).not.toBeNull();
      refusedAsClosing(await send(visited, human, 'while closing'));
    });

    test('a delete that reaches its last step after half the flag\'s life stops, and opens the pod', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      await waitOut(visited);
      beforePodWrite('deleteOne', () => true, () => Pod.updateOne({ _id: visited._id },
        { $set: { 'soloCheck.closing': new Date(Date.now() - POD_CLOSING_TTL_MS / 2 - 1000) } },
        { timestamps: false }));

      await expect(check(visited, human)).rejects.toBeInstanceOf(SoloPodChangedError);

      expect(await Pod.findById(visited._id)).not.toBeNull();
      expect((await Pod.findById(visited._id).lean()).soloCheck.closing).toBeUndefined();
      // The next pass closes it again and waits.
      expect(await check(visited, human)).toBe('waiting');
      expect((await Pod.findById(visited._id).lean()).soloCheck.closing).toBeInstanceOf(Date);
    });

    test('a run whose flag another run replaced doesn\'t delete under it', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      await waitOut(visited);
      // Between this run's final scan and its delete, another run reopened the
      // pod and closed it again; writes may have landed in between.
      beforePodWrite('deleteOne', () => true, () => Pod.updateOne({ _id: visited._id },
        { $set: { 'soloCheck.closingToken': 'another-run' }, $currentDate: { 'soloCheck.closing': true } },
        { timestamps: false }));

      await expect(check(visited, human)).rejects.toBeInstanceOf(SoloPodChangedError);

      expect(await Pod.findById(visited._id)).not.toBeNull();
      // That flag is the other run's to clear.
      expect((await Pod.findById(visited._id).lean()).soloCheck.closingToken).toBe('another-run');
    });

    test('a flag left by a delete that stopped running stops counting after its time', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      refusedAsClosing(await send(visited, human, 'while closing'));

      await Pod.updateOne({ _id: visited._id },
        { $set: { 'soloCheck.closing': new Date(Date.now() - POD_CLOSING_TTL_MS - 1000) } }, { timestamps: false });
      expect((await send(visited, human, 'after it expired')).status).toBe(200);
      expect(await contents(visited)).toEqual(['after it expired']);
    });

    test('the older message route refuses a message while the pod is closing', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      // pg-mem can't run this route's pod lookup; the pod is in Postgres anyway.
      // eslint-disable-next-line global-require
      const PGPod = require('../../models/pg/Pod');
      jest.spyOn(PGPod, 'findById').mockResolvedValue({ id: String(visited._id), type: 'chat' });

      refusedAsClosing(await request(app).post(`/api/pg/messages/${visited._id}`)
        .set('Authorization', `Bearer ${issueSessionToken(human)}`)
        .send({ content: 'while closing' }));

      expect(PGMessage.create).not.toHaveBeenCalled();
    });

    test('with no Postgres, a message is refused before Mongo stores it', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const create = jest.spyOn(Message, 'create');
      const pgHost = process.env.PG_HOST;
      delete process.env.PG_HOST;
      let response;
      try {
        response = await send(visited, human, 'while closing');
      } finally {
        process.env.PG_HOST = pgHost;
      }

      refusedAsClosing(response);
      expect(create).not.toHaveBeenCalled();
    });

    test('a line relayed from a chat bridge is refused the same way', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      expect(await check(visited, human)).toBe('waiting');
      const sender = proveInboundSender(
        { provider: 'test', senderIsLinkedUser: () => true },
        { config: { linkedUserId: String(human._id) } },
        {},
      );

      await expect(writeInboundAsLinkedUser({
        podId: String(visited._id),
        podType: 'chat',
        sender,
        linkedUser: { username: human.username },
        content: 'from the bridge',
        replyToMessageId: null,
        logPrefix: '[test-bridge]',
      })).rejects.toMatchObject({ status: 409, code: 'pod_closing' });

      expect(PGMessage.create).not.toHaveBeenCalled();
    });

    test('a reaction is refused while the pod is closing', async () => {
      const human = await person();
      const visited = await pod(human, [human]);
      await say(visited, human, 'mine');
      const [{ id }] = await pgRows('SELECT id FROM messages WHERE pod_id = $1', visited);
      expect(await check(visited, human)).toBe('waiting');

      const response = await request(app).post(`/api/messages/${id}/reactions`)
        .set('Authorization', `Bearer ${issueSessionToken(human)}`)
        .send({ emoji: '👍' });

      refusedAsClosing(response);
      expect(await pgRows(`SELECT r.id FROM message_reactions r JOIN messages m ON m.id::text = r.message_id::text
        WHERE m.pod_id = $1`, visited)).toEqual([]);
    });
  });
});
