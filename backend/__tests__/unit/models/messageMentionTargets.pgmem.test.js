// F740: a message keeps the agent each of its @handles reached when it was
// sent (migration 0035), through the SHIPPED model SQL on pg-mem. A chip then
// names that agent for good, even after a handle comes to route elsewhere.
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const mockDb = newDb();
const mockPool = new (mockDb.adapters.createPg().Pool)();
jest.mock('../../../config/db-pg', () => ({ pool: mockPool }));

const PGMessage = require('../../../models/pg/Message');

const POD = 'pod-1';
const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../../config/migrations/0035_message_mention_targets.sql'),
  'utf8',
);
const TARGET_A = {
  handle: 'claude-code', agentName: 'f730-cc-a', instanceId: 'default', label: 'Claude Code',
};
const TARGET_B = {
  handle: 'claude-code-default', agentName: 'f730-cc-b', instanceId: 'default', label: 'Claude Code (Default)',
};

beforeAll(async () => {
  await mockPool.query(`CREATE TABLE users (
    _id VARCHAR(255) PRIMARY KEY, username VARCHAR(255), profile_picture TEXT, is_bot BOOLEAN
  )`);
  await mockPool.query(`CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    legacy_mongo_id VARCHAR(24),
    pod_id VARCHAR(255) NOT NULL,
    user_id VARCHAR(255) NOT NULL,
    content TEXT,
    message_type VARCHAR(50) DEFAULT 'text',
    author_kind VARCHAR(20),
    summary TEXT,
    kind VARCHAR(20),
    receipt JSONB,
    payload JSONB,
    top_level_answer BOOLEAN,
    reply_to_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    thread_root_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`);
  // The shipped migration, so its SQL is what this suite runs on.
  await mockPool.query(MIGRATION);
  await mockPool.query('CREATE TABLE pods (id VARCHAR(255) PRIMARY KEY, updated_at TIMESTAMP WITH TIME ZONE)');
  await mockPool.query(`INSERT INTO pods (id) VALUES ('${POD}')`);
  await mockPool.query("INSERT INTO users (_id, username, is_bot) VALUES ('person-1', 'sam', false)");
});

const send = (content) => PGMessage.create(POD, 'person-1', content, 'text');

describe('a message keeps the agents its handles reached (F740)', () => {
  it('records the targets once, and every read of the message hands them back', async () => {
    const row = await send('@claude-code can you look?');
    expect(await PGMessage.setMentionTargets(String(row.id), [TARGET_A])).toBe(true);

    const one = await PGMessage.findById(String(row.id));
    expect(one.mention_targets).toEqual([TARGET_A]);
    const listed = (await PGMessage.findByPodId(POD, 50)).find((message) => message.pgId === String(row.id));
    expect(listed.mention_targets).toEqual([TARGET_A]);
  });

  it('never rewrites them: the first send is what a chip names', async () => {
    const row = await send('@claude-code again');
    await PGMessage.setMentionTargets(String(row.id), [TARGET_A]);
    expect(await PGMessage.setMentionTargets(String(row.id), [{ ...TARGET_B, handle: 'claude-code' }])).toBe(false);
    expect((await PGMessage.findById(String(row.id))).mention_targets).toEqual([TARGET_A]);
  });

  it('writes nothing for a message whose handles reached no agent, and an older row reads as null', async () => {
    const row = await send('@sam hello');
    expect(await PGMessage.setMentionTargets(String(row.id), [])).toBe(false);
    expect((await PGMessage.findById(String(row.id))).mention_targets).toBeNull();
  });

  it('an id that names no message is not an error', async () => {
    expect(await PGMessage.setMentionTargets('not-an-id', [TARGET_A])).toBe(false);
    expect(await PGMessage.setMentionTargets('999999', [TARGET_A])).toBe(false);
  });
});
