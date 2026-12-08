/**
 * F762: the two forms of the history trim agree. The list trims in Mongo
 * (LIST_ROW_HISTORY); a write's response and the task_updated event trim the
 * row in hand (trimTaskHistory). Real Mongo, raw rows, so the edge cases are
 * the ones a schema wouldn't let us write today but older rows can hold.
 */
const mongoose = require('mongoose');
const Task = require('../../models/Task');
const { LIST_ROW_HISTORY, LIST_RECENT_UPDATES, trimTaskHistory } = require('../../utils/taskRowHistory');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const at = (minute) => new Date(Date.UTC(2026, 11, 8, 12, minute));
const note = (text, author, authorId, minute) => ({ text, author, authorId, createdAt: at(minute) });

const ROWS = [
  { taskId: 'T-no-field' },
  { taskId: 'T-null', updates: null },
  { taskId: 'T-empty', updates: [] },
  { taskId: 'T-one-own', claimedBy: 'holder', updates: [note('claimed', 'Holder', 'holder', 0)] },
  {
    taskId: 'T-many', claimedBy: 'nova', claimedByUserId: 'agent-1',
    updates: [
      note('created', 'Owner', 'owner-1', 0),
      note('claimed', 'Nova', 'agent-1', 1),
      note('progress', 'Nova (renamed)', 'nova', 2),
      note('owner', 'Owner', 'owner-1', 3),
      note('review', 'Rex', 'rex-1', 4),
    ],
  },
  // A null author is kept, so it is the newest own author.
  {
    taskId: 'T-null-author', claimedBy: 'holder',
    updates: [note('early', 'Early', 'holder', 0), note('late', null, 'holder', 1)],
  },
  // An update with no author field is skipped, so the earlier own author shows.
  {
    taskId: 'T-missing-author', claimedBy: 'holder',
    updates: [note('early', 'Early', 'holder', 0), { text: 'late', authorId: 'holder', createdAt: at(1) }],
  },
  // An authorId that isn't a string, or is empty, is never the claimant's.
  {
    taskId: 'T-odd-ids', claimedBy: '', claimedByUserId: '5',
    updates: [note('number', 'Num', 5, 0), note('empty', 'Empty', '', 1), note('none', 'None', null, 2)],
  },
  // Nobody holds it.
  { taskId: 'T-unclaimed', updates: [note('a', 'A', 'a-1', 0), note('b', 'B', null, 1), note('c', 'C', 'c-1', 2)] },
];

describe('trimTaskHistory agrees with the list\'s aggregate (F762)', () => {
  let podId;

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    podId = new mongoose.Types.ObjectId();
    await Task.collection.insertMany(ROWS.map((row, index) => ({
      podId, taskNum: index + 1, title: row.taskId, status: row.claimedBy !== undefined ? 'claimed' : 'pending', ...row,
    })));
  });

  test('on every row, the count, the claimant\'s author and the newest updates match', async () => {
    const aggregated = await Task.aggregate([
      { $match: { podId } }, { $sort: { taskNum: 1 } }, { $set: LIST_ROW_HISTORY },
    ]);
    const lean = await Task.find({ podId }).sort({ taskNum: 1 }).lean();
    expect(aggregated).toHaveLength(ROWS.length);
    aggregated.forEach((fromMongo, index) => {
      const inHand = trimTaskHistory(lean[index]);
      expect(inHand.taskId).toBe(fromMongo.taskId);
      const history = ({
        taskId, updateCount, claimAuthor, updates,
      }) => ({
        taskId, updateCount, claimAuthor, updates,
      });
      expect(history(inHand)).toEqual(history(fromMongo));
    });
    // Spot-check the cases the agreement is about, so agreeing on nothing can't pass.
    const by = Object.fromEntries(aggregated.map((row) => [row.taskId, row]));
    expect(LIST_RECENT_UPDATES).toBe(2);
    expect(by['T-many']).toMatchObject({ updateCount: 5, claimAuthor: 'Nova (renamed)' });
    expect(by['T-many'].updates.map((update) => update.text)).toEqual(['owner', 'review']);
    expect(by['T-null-author'].claimAuthor).toBeNull();
    expect(by['T-missing-author'].claimAuthor).toBe('Early');
    expect(by['T-odd-ids'].claimAuthor).toBeNull();
    expect(by['T-no-field']).toMatchObject({ updateCount: 0, claimAuthor: null, updates: [] });
    expect(by['T-null']).toMatchObject({ updateCount: 0, claimAuthor: null, updates: [] });
  });

  test('a mongoose document trims the same way, and the rest of the row is kept', async () => {
    const doc = await Task.findOne({ podId, taskId: 'T-many' });
    const trimmed = trimTaskHistory(doc);
    expect(trimmed).toMatchObject({
      taskId: 'T-many', title: 'T-many', status: 'claimed', claimedBy: 'nova',
      updateCount: 5, claimAuthor: 'Nova (renamed)',
    });
    expect(trimmed.updates.map((update) => update.text)).toEqual(['owner', 'review']);
    // The document itself is not changed.
    expect(doc.updates).toHaveLength(5);
  });

  test('anything that isn\'t a row passes through', () => {
    expect(trimTaskHistory(null)).toBeNull();
    expect(trimTaskHistory(undefined)).toBeUndefined();
    expect(trimTaskHistory('TASK-1')).toBe('TASK-1');
    const list = [{ updates: [1, 2, 3] }];
    expect(trimTaskHistory(list)).toBe(list);
  });
});
