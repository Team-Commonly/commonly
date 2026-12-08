/**
 * F759: the row a shared handle reaches doesn't depend on the order the
 * database hands back a pod's install rows.
 *
 * Two rows of one agent whose instance differs only by case (a legacy
 * 'ReviewSeat' next to a newer 'reviewseat') claim the same handles at the
 * same strength. The oldest keeps them, as every other reader of those rows
 * takes the oldest (AgentInstallation.rowInPod, the owner lookup's fallback).
 * Two different agents on one instance name keep the rule they always had: the
 * later install takes the instance handle, and "later" now means the newer
 * row, not whichever the read returned last.
 *
 * Real Mongo. Each case writes the rows in both orders, so the order a read
 * returns them in differs between the two runs.
 */
const mongoose = require('mongoose');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { loadPodMentionMap } = require('../../services/agentMentionService');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

describe('a shared handle reaches the same row whatever order the rows are read in (F759)', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  afterEach(async () => { await clearMongoDb(); });

  const secondsAgo = (s) => mongoose.Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - s);
  const ORDERS = [
    ['the oldest written first', ['older', 'newer']],
    ['the newest written first', ['newer', 'older']],
  ];

  /** A pod with these install rows, written in `order`. */
  const podWith = async (rows, order) => {
    const owner = await User.create({ username: 'ana-f759', email: 'ana-f759@example.com', password: 'unused' });
    const pod = await Pod.create({ name: 'Team', type: 'team', createdBy: owner._id, members: [owner._id] });
    for (const which of order) {
      // eslint-disable-next-line no-await-in-loop
      await AgentInstallation.collection.insertOne({
        podId: pod._id, installedBy: owner._id, version: '1.0.0', status: 'active', createdAt: new Date(), ...rows[which],
      });
    }
    return pod;
  };

  test.each(ORDERS)('case variants of one instance: the oldest row keeps every handle they share, with %s', async (_why, order) => {
    const pod = await podWith({
      older: { _id: secondsAgo(3600), agentName: 'codex', instanceId: 'ReviewSeat' },
      newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'reviewseat' },
    }, order);
    const map = await loadPodMentionMap(pod._id);
    for (const handle of ['codex-reviewseat', 'reviewseat']) {
      expect(map.get(handle)).toMatchObject({ agentName: 'codex', instanceId: 'ReviewSeat' });
    }
  });

  test.each(ORDERS)('two agents on one instance name: the newer install keeps the instance handle, with %s', async (_why, order) => {
    const pod = await podWith({
      older: { _id: secondsAgo(3600), agentName: 'claude', instanceId: 'reviewer' },
      newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'reviewer' },
    }, order);
    const map = await loadPodMentionMap(pod._id);
    expect(map.get('reviewer')).toMatchObject({ agentName: 'codex', instanceId: 'reviewer' });
    // Each keeps its own explicit handle.
    expect(map.get('claude-reviewer')).toMatchObject({ agentName: 'claude' });
    expect(map.get('codex-reviewer')).toMatchObject({ agentName: 'codex' });
  });
});
