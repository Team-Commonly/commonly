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
const AgentMemory = require('../../models/AgentMemory');
const AgentCredential = require('../../models/AgentCredential');
const AccountDeletion = require('../../models/AccountDeletion');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { issueSessionToken } = require('../../services/sessionTokenService');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');
const { usedOnlyBy, soloPodIdsOf } = require('../../services/soloPodService');
const podDeletionService = require('../../services/podDeletionService');
const routes = require('../../routes/users');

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
    app = express();
    app.use(express.json());
    app.use('/api/users', routes);
    app = app.listen(0);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await clearPgDb();
    await mockPg.query('DELETE FROM users');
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

    await deleteAccount(human).expect(204);

    expect(await Pod.findById(workspace._id)).toBeNull();
    expect(await pgRows('SELECT 1 FROM pods WHERE id = $1', workspace)).toHaveLength(0);
    expect(await pgRows('SELECT 1 FROM messages WHERE pod_id = $1', workspace)).toHaveLength(0);
    expect(await AgentInstallation.findById(install._id)).toBeNull();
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
    expect((await AccountDeletion.findById(human._id).lean()).soloPodsDeletedAt).toBeInstanceOf(Date);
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
    ['an agent that wrote', async ({ p, scout }) => { await say(p, scout); }, true],
    ['someone whose account is gone', async ({ p }) => { await say(p, new mongoose.Types.ObjectId()); }, false],
    ['an author id that isn\'t an account id', async ({ p }) => { await say(p, 'bridge-user-1'); }, false],
  ])('%s', async (_label, arrange, solo) => {
    const human = await person();
    const other = await person();
    const scout = await agent();
    const p = await pod(human, [human, scout]);
    await say(p, human);
    await arrange({ p, other, scout });
    const read = await Pod.findById(p._id).select('_id members').lean();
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
    await AccountDeletion.create({ _id: human._id });
    await User.deleteOne({ _id: human._id });

    await sweepAccountDeletions();
    expect(await Pod.findById(joined._id)).toBeNull();

    const later = await pod(human, [scout]);
    await sweepAccountDeletions();
    expect(await Pod.findById(later._id)).not.toBeNull();
  });

  test('a pass that fails doesn\'t hold back the revocation, and the sweep finishes it', async () => {
    const human = await person();
    const scout = await agent();
    const workspace = await pod(human, [human, scout]);
    const credential = await AgentCredential.create({
      tokenHash: 'solo-runtime-hash', kind: 'runtime', ownerUserId: human._id, agentUserId: scout._id,
      scopes: ['messages:write'],
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const cascade = jest.spyOn(podDeletionService, 'deletePodCascade')
      .mockRejectedValueOnce(new Error('object store down'));

    await deleteAccount(human).expect(204);
    expect(cascade).toHaveBeenCalledTimes(1);
    expect((await AgentCredential.findById(credential._id)).status).toBe('revoked');
    expect(await User.findById(human._id)).toBeNull();
    expect(await Pod.findById(workspace._id)).not.toBeNull();
    expect((await AccountDeletion.findById(human._id).lean()).soloPodsDeletedAt).toBeUndefined();

    // The retry finds it as a pod they created; their membership is gone now.
    await sweepAccountDeletions();
    expect(await Pod.findById(workspace._id)).toBeNull();
  });
});
