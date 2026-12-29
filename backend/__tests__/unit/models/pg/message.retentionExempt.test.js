/**
 * Message.deleteOlderThan — retention exemption (PG_RETENTION_EXEMPT_POD_IDS).
 *
 * Why this exists: the delete used to be unconditional, and on 2026-08-05 it
 * was discovered to have silently emptied the public showcase pod the landing
 * page points at — "Watch a live room" led to "No messages yet" for however
 * long nobody checked. The exemption is the guard; these tests are the reason
 * a future simplification of the query has to argue with the incident.
 *
 * Tested at the SQL boundary (mocked pool) because the retention SERVICE test
 * mocks deleteOlderThan away entirely — without this file, the exemption has
 * no test anywhere.
 */

jest.mock('../../../../config/db-pg', () => ({
  pool: { query: jest.fn() },
}));

const { pool } = require('../../../../config/db-pg');
const Message = require('../../../../models/pg/Message');

const SHOWCASE = '6a507c9b792f1ed2cbfec648';
const HQ = '6a5fe677306155f677c26abf';

describe('Message.deleteOlderThan retention exemption', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    pool.query.mockReset();
    pool.query.mockResolvedValue({ rowCount: 3, rows: [] });
    process.env = { ...ORIGINAL_ENV };
    delete process.env.PG_RETENTION_EXEMPT_POD_IDS;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('unset env keeps the original unconditional delete', async () => {
    const res = await Message.deleteOlderThan(30);
    expect(res).toEqual({ deleted: 3, reRooted: 0 });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).not.toMatch(/pod_id != ALL/);
    expect(params).toEqual(['30 days']);
  });

  it('exempt pods are excluded from the delete', async () => {
    process.env.PG_RETENTION_EXEMPT_POD_IDS = `${SHOWCASE},${HQ}`;
    await Message.deleteOlderThan(30);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/pod_id != ALL\(\$2\)/);
    expect(params).toEqual(['30 days', [SHOWCASE, HQ]]);
  });

  it('whitespace and empty entries in the list are tolerated', async () => {
    process.env.PG_RETENTION_EXEMPT_POD_IDS = ` ${SHOWCASE} , , ${HQ} ,`;
    await Message.deleteOlderThan(30);
    const [, params] = pool.query.mock.calls[0];
    expect(params[1]).toEqual([SHOWCASE, HQ]);
  });

  it('an env of only separators falls back to the unconditional delete', async () => {
    // An empty ALL(ARRAY[]) is harmless in Postgres, but the unconditional
    // path is what ran for months — keep it byte-identical when the list is
    // effectively empty, so this change is provably a no-op for every
    // deployment that does not set the var.
    process.env.PG_RETENTION_EXEMPT_POD_IDS = ' , ,, ';
    await Message.deleteOlderThan(30);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).not.toMatch(/pod_id != ALL/);
    expect(params).toEqual(['30 days']);
  });

  it('invalid day counts still refuse to run at all', async () => {
    process.env.PG_RETENTION_EXEMPT_POD_IDS = SHOWCASE;
    expect(await Message.deleteOlderThan(0)).toEqual({ deleted: 0, reRooted: 0 });
    expect(await Message.deleteOlderThan(NaN)).toEqual({ deleted: 0, reRooted: 0 });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('reports a repair failure as unknown, never as zero re-rooted rows', async () => {
    const repair = jest.spyOn(Message, 'reRootOrphanedChains')
      .mockRejectedValue(new Error('repair database unavailable'));
    try {
      await expect(Message.deleteOlderThan(30)).resolves.toEqual({ deleted: 3, reRooted: null });
    } finally {
      repair.mockRestore();
    }
  });

  describe('what the repair logs', () => {
    let log;
    let warn;
    let repair;
    beforeEach(() => {
      log = jest.spyOn(console, 'log').mockImplementation(() => {});
      warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      repair = jest.spyOn(Message, 'reRootOrphanedChains');
    });
    afterEach(() => { [log, warn, repair].forEach((spy) => spy.mockRestore()); });

    it('a repair that found nothing is still logged', async () => {
      repair.mockResolvedValue({ reRooted: 0, passes: 1, converged: true });
      await Message.deleteOlderThan(30);
      expect(log).toHaveBeenCalledWith(
        '[pg-retention] re-rooted 0 orphaned reply row(s) in 1 pass(es) after deleting 3',
      );
      expect(warn).not.toHaveBeenCalled();
    });

    it('a repair that hit its pass limit is a warning', async () => {
      repair.mockResolvedValue({ reRooted: 32, passes: 32, converged: false });
      await Message.deleteOlderThan(30);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('orphaned reply rows left'));
    });
  });

  describe('authors whose messages expire in a listed pod too', () => {
    const VISITOR = '6b111111111111111111111a';

    it('deletes their messages from listed pods and keeps the rest', async () => {
      process.env.PG_RETENTION_EXEMPT_POD_IDS = SHOWCASE;
      await Message.deleteOlderThan(30, [VISITOR]);
      const [sql, params] = pool.query.mock.calls[0];
      expect(sql).toMatch(/AND \(pod_id != ALL\(\$2\) OR user_id = ANY\(\$3\)\) RETURNING id/);
      expect(params).toEqual(['30 days', [SHOWCASE], [VISITOR]]);
    });

    it('means nothing without a listed pod: everyone is already on the same window', async () => {
      await Message.deleteOlderThan(30, [VISITOR]);
      const [sql, params] = pool.query.mock.calls[0];
      expect(sql).not.toMatch(/pod_id != ALL|user_id/);
      expect(params).toEqual(['30 days']);
    });
  });
});
