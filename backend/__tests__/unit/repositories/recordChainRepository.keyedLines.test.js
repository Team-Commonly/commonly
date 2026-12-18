/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * readNewestLinesByKey finds one agent's lines by event-key prefix. The prefix
 * goes into LIKE, where `_` and `%` match anything, so they must reach the
 * database escaped, and the prefix must never be spliced into the SQL text.
 * The real-PostgreSQL side is in __tests__/service/commonlyCalls.realPg.test.js.
 */
const { readNewestLinesByKey, RecordStoreUnavailableError } = require('../../../repositories/recordChainRepository');

const fakeDb = (rows = []) => {
  const calls = [];
  return { calls, query: async (text, params) => { calls.push({ text, params }); return { rows }; } };
};

test('the key prefix is escaped for LIKE and sent as a parameter', async () => {
  const db = fakeDb([{ pod_id: 'p1', task_id: '', seq: '4', line: '{}' }]);
  const rows = await readNewestLinesByKey(['p1', 'p2'], 'commonly_call/a%b\\c/', 50, db);
  expect(rows).toEqual([{ podId: 'p1', taskId: '', seq: 4, line: '{}' }]);
  const [{ text, params }] = db.calls;
  expect(params).toEqual([['p1', 'p2'], 'commonly\\_call/a\\%b\\\\c/%', 50]);
  expect(text).not.toContain('commonly');
  expect(text).toMatch(/source_key LIKE \$2/);
  expect(text).toMatch(/ORDER BY l\.created_at DESC/);
});

test('the limit is capped, and no pods means no query', async () => {
  const db = fakeDb();
  await readNewestLinesByKey(['p1'], 'k/', 1e9, db);
  expect(db.calls[0].params[2]).toBe(1000);
  expect(await readNewestLinesByKey([], 'k/', 10, db)).toEqual([]);
  expect(db.calls).toHaveLength(1);
});

test('with no store it throws the outage error, never an empty list', async () => {
  await expect(readNewestLinesByKey(['p1'], 'k/', 10, null)).rejects.toBeInstanceOf(RecordStoreUnavailableError);
});
