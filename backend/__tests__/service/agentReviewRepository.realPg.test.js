/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F788: the agent review date store on real PostgreSQL. Migration 0048 is a
 * no-op on a second run; setReview writes only over the revision it read
 * (none, for a first write) and clears; a DATE reads back as the same calendar
 * day whatever the server's zone; clearSetBy takes only the leaving person's id
 * and moves the revision; and with no pool reads find nothing and writes refuse.
 */
const fs = require('fs');
const path = require('path');

const mockDb = { pool: null };
jest.mock('../../config/db-pg', () => ({
  get pool() { return mockDb.pool; },
}));

const { createRealPgSchema } = require('../utils/realPgSchema');
const repo = require('../../repositories/agentReviewRepository');

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const MIGRATION = fs.readFileSync(path.join(__dirname, '../../config/migrations/0048_agent_reviews.sql'), 'utf8');

real('agent review dates on real PostgreSQL (F788)', () => {
  let database;

  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDb.pool = database.pool;
    await database.pool.query(MIGRATION);
  });
  afterEach(async () => {
    mockDb.pool = null;
    if (database) await database.close();
  });

  it('0048 is a no-op on a second run and keys one row per agent', async () => {
    await database.pool.query(MIGRATION);
    const { rows } = await database.pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
        AND tablename = 'agent_reviews' ORDER BY indexname`,
    );
    expect(rows.map((row) => row.indexname)).toEqual(['agent_reviews_pkey', 'agent_reviews_set_by']);
  });

  it('writes over the revision it read, reads the same calendar day back, and clears the date with null', async () => {
    expect(await repo.getReview('agent-1')).toBeNull();
    const first = await repo.setReview('agent-1', '2027-03-01', 'owner-1', null);
    expect(first).toMatchObject({ agentUserId: 'agent-1', reviewBy: '2027-03-01', setBy: 'owner-1', revision: 0 });
    expect(first.setAt).toBeInstanceOf(Date);
    const second = await repo.setReview('agent-1', '2027-12-31', 'owner-2', 0);
    expect(second).toMatchObject({ reviewBy: '2027-12-31', setBy: 'owner-2', revision: 1 });
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-12-31', setBy: 'owner-2', revision: 1 });
    const cleared = await repo.setReview('agent-1', null, 'owner-2', 1);
    expect(cleared).toMatchObject({ reviewBy: null, setBy: 'owner-2', revision: 2 });
    const { rows } = await database.pool.query('SELECT COUNT(*)::int AS n FROM agent_reviews');
    expect(rows[0].n).toBe(1);
  });

  it('refuses a write over a revision that moved, and a first write where a row now exists, leaving the row as it was', async () => {
    await repo.setReview('agent-1', '2027-03-01', 'owner-1', null);
    expect(await repo.setReview('agent-1', '2027-03-02', 'owner-2', null)).toBeNull();
    expect(await repo.setReview('agent-1', '2027-04-01', 'owner-2', 0)).toMatchObject({ revision: 1 });
    expect(await repo.setReview('agent-1', '2027-05-01', 'owner-1', 0)).toBeNull();
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-04-01', setBy: 'owner-2', revision: 1 });
  });

  it('a 2027-03-28 date round-trips as that day', async () => {
    expect(await repo.setReview('agent-1', '2027-03-28', 'owner-1', null)).toMatchObject({ reviewBy: '2027-03-28' });
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-03-28' });
  });

  it('clearSetBy takes only that person off, keeps the dates, and moves their rows\' revision', async () => {
    await repo.setReview('agent-1', '2027-03-01', 'leaving', null);
    await repo.setReview('agent-2', '2027-04-01', 'leaving', null);
    await repo.setReview('agent-3', '2027-05-01', 'staying', null);
    expect(await repo.clearSetBy('leaving')).toBe(2);
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-03-01', setBy: null, revision: 1 });
    expect(await repo.getReview('agent-2')).toMatchObject({ reviewBy: '2027-04-01', setBy: null, revision: 1 });
    expect(await repo.getReview('agent-3')).toMatchObject({ reviewBy: '2027-05-01', setBy: 'staying', revision: 0 });
    // A save that read the row before the clear no longer lands.
    expect(await repo.setReview('agent-1', '2027-06-01', 'leaving', 0)).toBeNull();
  });

  it('without a pool, reads find nothing and a write refuses with review_store_unavailable', async () => {
    mockDb.pool = null;
    expect(await repo.getReview('agent-1')).toBeNull();
    expect(await repo.clearSetBy('anyone')).toBe(0);
    await expect(repo.setReview('agent-1', '2027-03-01', 'owner-1', null))
      .rejects.toMatchObject({ code: 'review_store_unavailable', status: 503 });
  });
});
