/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F850: a deleted person's rows are cleared table by table. The SQL itself runs
 * against real Postgres in personRecordRetention.realPg.test.js.
 */
const mockQuery = jest.fn();
jest.mock('../../../config/db-pg', () => ({ pool: { query: (...args) => mockQuery(...args) } }));
const { clearPersonRows } = require('../../../repositories/personRecordRepository');

const TABLES = ['pod_visits', 'mention_email_state', 'email_sends', 'pod_read_points', 'thread_user_state', 'refused_access', 'tool_calls'];
const tableOf = (sql) => /(?:DELETE FROM|UPDATE) (\w+)/.exec(sql)[1];

describe('clearPersonRows', () => {
  beforeEach(() => mockQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 1 }));

  it('reports what each table gave up', async () => {
    expect(await clearPersonRows('u1')).toEqual({
      podVisits: 1, mentionEmailWindows: 1, emailSends: 1, readPoints: 1, threadStates: 1, refusedAccess: 1, toolCalls: 1,
    });
  });

  it.each(TABLES)('a failure on %s leaves no other table out, and is still thrown', async (broken) => {
    const finished = [];
    mockQuery.mockImplementation(async (sql, values) => {
      expect(values).toEqual(['u1']);
      if (tableOf(sql) === broken) throw new Error(`${broken} is down`);
      await new Promise((resolve) => { setImmediate(resolve); });
      finished.push(tableOf(sql));
      return { rows: [], rowCount: 1 };
    });
    await expect(clearPersonRows('u1')).rejects.toThrow(`${broken} is down`);
    expect(finished.sort()).toEqual(TABLES.filter((table) => table !== broken).sort());
  });
});
