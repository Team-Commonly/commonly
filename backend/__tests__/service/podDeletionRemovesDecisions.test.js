// F714: deleting a pod removes its decision cards, the attention rows raised
// in it and its hand-back records, and leaves another pod's alone. Real Mongo;
// the Postgres tables are the shipped migrations on pg-mem.
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const { pool } = require('../../config/db-pg');
const Pod = require('../../models/Pod');
const DecisionRequest = require('../../models/DecisionRequest');
const AttentionItem = require('../../models/AttentionItem');
const AgentAsk = require('../../models/AgentAsk');
const wakeLimitRows = require('../../repositories/agentWakeLimitRepository');
const { emptyPodWakes } = require('../../services/agentWakeLimit');
const { deletePodCascade } = require('../../services/podDeletionService');

// 0041 (F765) adds the work snapshot columns the hand-back writes clear.
const MIGRATION = ['0029_hand_backs.sql', '0041_hand_back_work_snapshot.sql', '0052_agent_wake_limits.sql']
  .map((file) => fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8')).join('\n');
const ownerId = new mongoose.Types.ObjectId();
const makePod = (name) => Pod.create({ name, type: 'chat', createdBy: ownerId, members: [ownerId] });

// Raw rows: the claim is about what the deletion matches, not what a card holds.
const addRecords = async (pod) => {
  await DecisionRequest.collection.insertOne({ podId: pod._id, status: 'pending', title: 'Pick one' });
  await DecisionRequest.collection.insertOne({ podId: pod._id, status: 'ruled', title: 'Picked' });
  await AttentionItem.collection.insertOne({
    podId: pod._id, status: 'open', kind: 'decision', recipientUserId: ownerId,
    source: { type: 'decision_request', id: `decision_${pod._id}` },
  });
  await AttentionItem.collection.insertOne({
    podId: pod._id, status: 'resolved', kind: 'mention', recipientUserId: ownerId,
    source: { type: 'message', id: `msg_${pod._id}` },
  });
  await pool.query(
    `INSERT INTO hand_backs
       (id, pod_id, author_agent_user_id, agent_name, instance_id, asked, reviewer_user_id, plan, status)
     VALUES ($1, $2, 'agent-1', 'scribe', 'default', '{}', 'reviewer-1', '{}', 'plan_sent')`,
    [`hb-${pod._id}`, String(pod._id)],
  );
};
const countFor = async (pod) => ({
  decisions: await DecisionRequest.countDocuments({ podId: pod._id }),
  attention: await AttentionItem.countDocuments({ podId: pod._id }),
  handBacks: Number(
    (await pool.query('SELECT COUNT(*) AS n FROM hand_backs WHERE pod_id = $1', [String(pod._id)])).rows[0].n,
  ),
});

describe('deleting a pod removes its decision records (F714)', () => {
  beforeAll(async () => {
    await setupMongoDb();
    await pool.query(MIGRATION);
  });
  afterAll(async () => { await closeMongoDb(); });
  afterEach(async () => {
    await clearMongoDb();
    await pool.query('DELETE FROM hand_backs');
    await pool.query('DELETE FROM agent_wake_limits');
  });

  test('its cards, attention rows and hand-back records go; another pod keeps its own', async () => {
    const doomed = await makePod('Doomed');
    const kept = await makePod('Kept');
    await addRecords(doomed);
    await addRecords(kept);

    await deletePodCascade(String(doomed._id));

    expect(await countFor(doomed)).toEqual({ decisions: 0, attention: 0, handBacks: 0 });
    expect(await countFor(kept)).toEqual({ decisions: 2, attention: 2, handBacks: 1 });
  });

  test('its agents\' questions to each other and its wake counts go; another pod keeps its own', async () => {
    const doomed = await makePod('Doomed');
    const kept = await makePod('Kept');
    await Promise.all([doomed, kept].map(({ _id }) => Promise.all([
      AgentAsk.create({
        requestId: `ask-${_id}`, podId: _id, fromAgent: 'aria', targetAgent: 'cody', question: 'is it ready?',
      }),
      wakeLimitRows.insertRow(String(_id), emptyPodWakes(), []),
    ])));

    await deletePodCascade(String(doomed._id));

    expect((await AgentAsk.find().lean()).map(({ podId }) => String(podId))).toEqual([String(kept._id)]);
    expect((await pool.query('SELECT pod_id FROM agent_wake_limits')).rows).toEqual([{ pod_id: String(kept._id) }]);
  });

  // A hosted agent's one spend-cap row for the day moves between pods, and
  // its email goes out only on first write: deleting it would send it again.
  test('an agent\'s spend-cap row stays', async () => {
    const doomed = await makePod('Doomed');
    await AttentionItem.collection.insertOne({
      podId: doomed._id, status: 'open', kind: 'blocked', recipientUserId: ownerId,
      source: { type: 'spend_cap', id: 'spend_cap_agent-1' },
    });

    await deletePodCascade(String(doomed._id));

    expect(await AttentionItem.countDocuments({ 'source.type': 'spend_cap' })).toBe(1);
  });
});
