// Deleting an account removes the asks it made or was given, and the Activity
// rows that quote it. Nobody else's move.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockDbPg = {};
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: jest.fn().mockResolvedValue(0) }));
jest.mock('../../services/objectStore', () => ({ getObjectStore: () => ({ deletePrefix: jest.fn().mockResolvedValue(0) }) }));

const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');
const { Types } = require('mongoose');
const ownerAsks = require('../../repositories/ownerAskRepository');
const AgentCredential = require('../../models/AgentCredential');
const AttentionItem = require('../../models/AttentionItem');
const AccountDeletion = require('../../models/AccountDeletion');
const User = require('../../models/User');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');

const pool = new (newDb().adapters.createPg().Pool)();
mockDbPg.pool = pool;

beforeAll(async () => {
  await setupMongoDb();
  // What a sweep writes for the account: its hand-backs, review dates, turn usage and asks.
  for (const file of ['0029_hand_backs', '0041_hand_back_work_snapshot', '0048_agent_reviews', '0049_agent_turn_usage', '0052_owner_asks']) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(fs.readFileSync(path.join(__dirname, `../../config/migrations/${file}.sql`), 'utf8'));
  }
});
afterAll(closeMongoDb);
beforeEach(async () => { await clearMongoDb(); await pool.query('DELETE FROM owner_asks'); });

const ask = async (ownerUserId, askerUserId, text, agentUserId = new Types.ObjectId()) => {
  const podId = new Types.ObjectId();
  const row = await ownerAsks.create({
    podId: String(podId), agentUserId: String(agentUserId), agentKey: 'nova:default',
    ownerUserId: String(ownerUserId), askerUserId: String(askerUserId), askerIsAgent: false,
    source: { type: 'message', id: '41' }, threadRootId: null,
  }, { notice: false });
  await AttentionItem.create({
    recipientUserId: ownerUserId, podId, kind: 'handoff', source: { type: 'owner_ask', id: row.id },
    title: 'Someone asked Nova', detail: text, actorUserId: askerUserId,
  });
  return row;
};

test('the asks they made and were given go, with the rows that quote them', async () => {
  const [gone, ana, ben] = [0, 1, 2].map(() => new Types.ObjectId());
  await AccountDeletion.create({ _id: gone });
  await ask(ana, gone, 'asked by the deleted account');
  await ask(gone, ben, 'asked of the deleted account');
  const kept = await ask(ana, ben, 'between two others');

  await sweepAccountDeletions();

  expect((await pool.query('SELECT id FROM owner_asks')).rows).toEqual([{ id: kept.id }]);
  expect((await AttentionItem.find({}).lean()).map((row) => row.detail)).toEqual(['between two others']);
});

test('the asks of their agents go too, on either side, and those of an agent they handed over stay', async () => {
  const [gone, ana, ben] = [0, 1, 2].map(() => new Types.ObjectId());
  await AccountDeletion.create({ _id: gone });
  const bot = (name, ownerUserId) => User.create({
    username: name, email: `${name}@agents.commonly.local`, password: 'Password123!', isBot: true,
    botMetadata: { agentName: name, instanceId: 'default', ...(ownerUserId ? { ownerUserId: String(ownerUserId) } : {}) },
  });
  const key = (agent, ownerUserId, status) => AgentCredential.create({
    tokenHash: `${agent.username}-${ownerUserId}`, kind: 'runtime', ownerUserId, agentUserId: agent._id, status,
  });
  const theirs = await bot('theirs', gone);
  const byKey = await bot('by-key');
  await key(byKey, gone, 'active');
  const handedOver = await bot('handed-over', ana);
  await key(handedOver, gone, 'revoked');
  const rekeyed = await bot('rekeyed');
  await key(rekeyed, gone, 'revoked');
  await key(rekeyed, ana, 'active');
  await ask(ana, theirs._id, 'their agent asked');
  await ask(ana, byKey._id, 'their other agent asked');
  await ask(ana, ben, 'asked of their agent under a former owner', theirs._id);
  await ask(ana, handedOver._id, 'an agent handed over asked');
  await ask(ana, ben, 'asked of an agent with a new key', rekeyed._id);

  await sweepAccountDeletions();

  expect((await AttentionItem.find({}).lean()).map((row) => row.detail).sort())
    .toEqual(['an agent handed over asked', 'asked of an agent with a new key']);
  expect((await pool.query('SELECT id FROM owner_asks')).rows).toHaveLength(2);
});
