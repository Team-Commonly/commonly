/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F788: the agent review date store on real PostgreSQL. Migration 0048 is a
 * no-op on a second run; setReview upserts and clears; a DATE reads back as
 * the same calendar day whatever the server's zone; clearSetBy takes only the
 * leaving person's id; and with no pool reads find nothing and writes refuse.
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

  it('upserts, reads the same calendar day back, and clears the date with null', async () => {
    expect(await repo.getReview('agent-1')).toBeNull();
    const first = await repo.setReview('agent-1', '2027-03-01', 'owner-1');
    expect(first).toMatchObject({ agentUserId: 'agent-1', reviewBy: '2027-03-01', setBy: 'owner-1' });
    expect(first.setAt).toBeInstanceOf(Date);
    const second = await repo.setReview('agent-1', '2027-12-31', 'owner-2');
    expect(second).toMatchObject({ reviewBy: '2027-12-31', setBy: 'owner-2' });
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-12-31', setBy: 'owner-2' });
    const cleared = await repo.setReview('agent-1', null, 'owner-2');
    expect(cleared).toMatchObject({ reviewBy: null, setBy: 'owner-2' });
    const { rows } = await database.pool.query('SELECT COUNT(*)::int AS n FROM agent_reviews');
    expect(rows[0].n).toBe(1);
  });

  it('clearSetBy takes only that person off, and keeps the dates', async () => {
    await repo.setReview('agent-1', '2027-03-01', 'leaving');
    await repo.setReview('agent-2', '2027-04-01', 'leaving');
    await repo.setReview('agent-3', '2027-05-01', 'staying');
    expect(await repo.clearSetBy('leaving')).toBe(2);
    expect(await repo.getReview('agent-1')).toMatchObject({ reviewBy: '2027-03-01', setBy: null });
    expect(await repo.getReview('agent-2')).toMatchObject({ reviewBy: '2027-04-01', setBy: null });
    expect(await repo.getReview('agent-3')).toMatchObject({ reviewBy: '2027-05-01', setBy: 'staying' });
  });

  it('without a pool, reads find nothing and a write refuses with review_store_unavailable', async () => {
    mockDb.pool = null;
    expect(await repo.getReview('agent-1')).toBeNull();
    expect(await repo.clearSetBy('anyone')).toBe(0);
    await expect(repo.setReview('agent-1', '2027-03-01', 'owner-1'))
      .rejects.toMatchObject({ code: 'review_store_unavailable', status: 503 });
  });
});
