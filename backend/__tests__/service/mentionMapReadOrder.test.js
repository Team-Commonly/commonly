/**
 * F759: the row a shared handle reaches doesn't depend on the order the
 * database hands back a pod's install rows.
 *
 * Two rows of one agent whose instance differs only by case (a legacy
 * 'ReviewSeat' next to a newer 'reviewseat') claim the same handles at the
 * same strength. They route to the lowercase row, the spelling the agent's
 * runtime token claims (mentionDeliverySpelling.test.js delivers one). With no
 * lowercase row, the oldest keeps them, and a label they share goes by the
 * label resolver's order.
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

  test.each(ORDERS)('case variants of one instance: every handle they share routes to the lowercase row, with %s', async (_why, order) => {
    const pod = await podWith({
      older: { _id: secondsAgo(3600), agentName: 'codex', instanceId: 'ReviewSeat', displayName: 'Review Seat' },
      newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'reviewseat', displayName: 'Review Seat' },
    }, order);
    const map = await loadPodMentionMap(pod._id);
    // Explicit, instance and the shared display slug (a label rank) alike.
    for (const handle of ['codex-reviewseat', 'reviewseat', 'review-seat']) {
      expect(map.get(handle)).toEqual({ agentName: 'codex', instanceId: 'reviewseat' });
    }
  });

  test.each(ORDERS)('case variants with no lowercase row: the oldest keeps the handles, with %s', async (_why, order) => {
    const pod = await podWith({
      older: { _id: secondsAgo(3600), agentName: 'codex', instanceId: 'REVIEWSEAT' },
      newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'ReviewSeat' },
    }, order);
    const map = await loadPodMentionMap(pod._id);
    for (const handle of ['codex-reviewseat', 'reviewseat']) {
      expect(map.get(handle)).toEqual({ agentName: 'codex', instanceId: 'REVIEWSEAT' });
    }
  });

  test.each(ORDERS)('a label the case variants share goes by the label resolver\'s order, not to the older row, with %s', async (_why, order) => {
    // 'Default' and 'DEFAULT': neither is the lowercase spelling, so nothing
    // routes them to one; compareLabelClaimants puts 'Default' first.
    const pod = await podWith({
      older: { _id: secondsAgo(3600), agentName: 'codex', instanceId: 'DEFAULT', displayName: 'Night Reviewer' },
      newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'Default', displayName: 'Night Reviewer' },
    }, order);
    const map = await loadPodMentionMap(pod._id);
    expect(map.get('night-reviewer')).toEqual({ agentName: 'codex', instanceId: 'Default' });
  });

  const ORDERS_OF_THREE = [
    ['the oldest written first', ['older', 'middle', 'newer']],
    ['the newest written first', ['newer', 'middle', 'older']],
  ];

  test.each(ORDERS_OF_THREE)(
    'a label tie is judged on each row\'s own spelling, not the one it is delivered as, with %s',
    async (_why, order) => {
      // Judged as 'default', Scout's 'Default' row would be a reserved default
      // and take the label; as it is, codex/a's shorter instance wins it.
      const pod = await podWith({
        older: { _id: secondsAgo(3600), agentName: 'scout', instanceId: 'Default', displayName: 'Night Reviewer' },
        middle: { _id: secondsAgo(600), agentName: 'scout', instanceId: 'default', displayName: 'Day Reviewer' },
        newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'a', displayName: 'Night Reviewer' },
      }, order);
      const map = await loadPodMentionMap(pod._id);
      expect(map.get('night-reviewer')).toEqual({ agentName: 'codex', instanceId: 'a' });
      expect(map.get('day-reviewer')).toEqual({ agentName: 'scout', instanceId: 'default' });
      // Scout's own handles still reach the row its runtime polls for.
      expect(map.get('scout-default')).toEqual({ agentName: 'scout', instanceId: 'default' });
    },
  );

  test.each(ORDERS_OF_THREE)(
    'a case variant that wins a label tie on its own spelling is delivered as the lowercase row, with %s',
    async (_why, order) => {
      // 'Default' (7 letters) beats 'reviewer2' (9) on its own spelling.
      const pod = await podWith({
        older: { _id: secondsAgo(3600), agentName: 'claude', instanceId: 'Default', displayName: 'Night Reviewer' },
        middle: { _id: secondsAgo(600), agentName: 'claude', instanceId: 'default', displayName: 'Day Reviewer' },
        newer: { _id: secondsAgo(60), agentName: 'codex', instanceId: 'reviewer2', displayName: 'Night Reviewer' },
      }, order);
      const map = await loadPodMentionMap(pod._id);
      expect(map.get('night-reviewer')).toEqual({ agentName: 'claude', instanceId: 'default' });
    },
  );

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
