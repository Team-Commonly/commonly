// F503: the digest's teammate read runs this model's real SQL on pg-mem. The
// digest test stubs the read, so it would pass whatever the query returned.
const { newDb } = require('pg-mem');

const mockDb = newDb();
const mockPool = new (mockDb.adapters.createPg().Pool)();

jest.mock('../../../../config/db-pg', () => ({ pool: mockPool }));

const PGMessage = require('../../../../models/pg/Message');

const at = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();

beforeAll(async () => {
  await mockPool.query(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    pod_id VARCHAR(255) NOT NULL,
    user_id VARCHAR(255) NOT NULL,
    content TEXT,
    message_type VARCHAR(50) DEFAULT 'text',
    legacy_mongo_id TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`);
  const rows = [
    ['shared', 'mate', 'older', 'text', at(5)],
    ['shared', 'mate', 'newer', 'text', at(1)],
    ['shared', 'me', 'my own words', 'text', at(1)],
    ['shared', 'agent', 'is not connected yet', 'system', at(1)],
    ['shared', 'mate', '', 'text', at(1)],
    ['shared', 'mate', 'before the window', 'text', at(30)],
    ['elsewhere', 'mate', 'another pod', 'text', at(1), 'm7'],
  ];
  for (const [pod, user, content, type, created, oldId = null] of rows) {
    // eslint-disable-next-line no-await-in-loop
    await mockPool.query(
      'INSERT INTO messages (pod_id, user_id, content, message_type, created_at, legacy_mongo_id) VALUES ($1, $2, $3, $4, $5, $6)',
      [pod, user, content, type, created, oldId],
    );
  }
});

test("gives one row per pod and author with the count and latest words, inside the window", async () => {
  const rows = await PGMessage.findByOthersSince(['shared'], 'me', new Date(Date.now() - 24 * 3600000));
  expect(rows.map((r) => [r.podId, r.userId, r.messageId, r.content, r.count])).toEqual([['shared', 'mate', '2', 'newer', 2]]);
});

test('names a message that moved from Mongo by the id it is served under', async () => {
  const rows = await PGMessage.findByOthersSince(['elsewhere'], 'me', new Date(Date.now() - 24 * 3600000));
  expect(rows.map((r) => [r.messageId, r.content])).toEqual([['m7', 'another pod']]);
});

test('no pods means no query and no rows', async () => {
  expect(await PGMessage.findByOthersSince([], 'me', new Date(0))).toEqual([]);
});
