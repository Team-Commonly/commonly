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
const AttentionItem = require('../../models/AttentionItem');
const AccountDeletion = require('../../models/AccountDeletion');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');

const pool = new (newDb().adapters.createPg().Pool)();
mockDbPg.pool = pool;

beforeAll(async () => {
  await setupMongoDb();
  // What a sweep writes for the account: its hand-backs, review dates, turn usage and asks.
  for (const file of ['0029_hand_backs', '0041_hand_back_work_snapshot', '0048_agent_reviews', '0049_agent_turn_usage', '0051_owner_asks']) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(fs.readFileSync(path.join(__dirname, `../../config/migrations/${file}.sql`), 'utf8'));
  }
});
afterAll(closeMongoDb);
beforeEach(clearMongoDb);

const ask = async (ownerUserId, askerUserId, text) => {
  const podId = new Types.ObjectId();
  const row = await ownerAsks.create({
    podId: String(podId), agentUserId: String(new Types.ObjectId()), agentKey: 'nova:default',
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
