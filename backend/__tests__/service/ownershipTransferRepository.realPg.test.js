/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F659: the handover record store (migration 0036) on real PostgreSQL. The
 * service suites run it on pg-mem; this reads the same SQL on the real planner:
 * the partial unique index that lets one open record hold a target, the
 * compare-and-set transitions, the accept lease and the run it names, and the
 * sweep's lookups.
 */
const { runPgMigrations } = require('../../config/run-pg-migrations');
const { createRealPgSchema } = require('../utils/realPgSchema');

const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);

const real = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;
const TARGET = 'pod:aaaaaaaaaaaaaaaaaaaaaa81';
const offer = (repo, toUserId, extra = {}) => repo.create({
  kind: 'pod', targetKey: TARGET, podId: 'aaaaaaaaaaaaaaaaaaaaaa81', fromUserId: 'from', toUserId,
  starter: 'system', noticePodId: 'aaaaaaaaaaaaaaaaaaaaaa81', ...extra,
});

real('handover records on real PostgreSQL (F659)', () => {
  let database;
  let repo;
  beforeEach(async () => {
    database = await createRealPgSchema();
    mockDbPg.pool = database.pool;
    await runPgMigrations(database.pool);
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require -- loaded after the pool holder is filled
      repo = require('../../repositories/ownershipTransferRepository');
    });
  });
  afterEach(async () => {
    if (database) await database.close();
  });

  it('0036 is a no-op on a second run', async () => {
    await expect(runPgMigrations(database.pool)).resolves.not.toThrow();
  });

  it('one open record holds a target, pending or accepting; a closed one frees it', async () => {
    const first = await offer(repo, 'cy');
    await expect(offer(repo, 'ben')).rejects.toMatchObject({ code: 'transfer_pending' });
    const claimed = await repo.claimAccepting(first.id);
    expect(claimed.status).toBe('accepting');
    await expect(offer(repo, 'ben')).rejects.toMatchObject({ code: 'transfer_pending' });
    expect(await repo.transition(first.id, ['pending'], 'declined')).toBeNull();
    const ended = await repo.finishAccepting(first.id, claimed.acceptLease, 'cancelled');
    expect(ended).toMatchObject({ status: 'cancelled' });
    expect(ended.endedAt).toBeInstanceOf(Date);
    expect((await offer(repo, 'ben')).toUserId).toBe('ben');
    expect((await repo.findOpen(TARGET)).toUserId).toBe('ben');
  });

  it('a claim at or after the offer\'s date takes nothing, and the record stays pending', async () => {
    const record = await offer(repo, 'cy');
    expect(await repo.claimAccepting(record.id, record.expiresAt)).toBeNull();
    expect(await repo.claimAccepting(record.id, new Date(record.expiresAt.getTime() + 1000))).toBeNull();
    expect((await repo.findById(record.id)).status).toBe('pending');
    expect((await repo.claimAccepting(record.id, new Date(record.expiresAt.getTime() - 1000))).status).toBe('accepting');
  });

  it('finds who declined a system offer of the target', async () => {
    const first = await offer(repo, 'cy');
    await repo.transition(first.id, ['pending'], 'declined');
    const owner = await offer(repo, 'dan', { starter: 'owner' });
    await repo.transition(owner.id, ['pending'], 'declined');
    expect([...(await repo.declinedSystemRecipients(TARGET))]).toEqual(['cy']);
  });

  it('the accept lease: a fresh run holds it, a released or stale one doesn\'t', async () => {
    const record = await offer(repo, 'cy');
    const first = await repo.claimAccepting(record.id);
    const leaseBefore = new Date(Date.now() - 120_000);
    expect(await repo.leaseAccepting(record.id, leaseBefore)).toBeNull();
    expect(await repo.releaseAccepting(record.id, first.acceptLease)).toBe(true);
    expect(await repo.listStalledAccepting(leaseBefore)).toHaveLength(1);
    const second = await repo.leaseAccepting(record.id, leaseBefore);
    expect(second.status).toBe('accepting');
    expect(second.acceptLease).not.toBe(first.acceptLease);
    expect(await repo.leaseAccepting(record.id, leaseBefore)).toBeNull();
    // Only the run that holds it ends or releases it.
    expect(await repo.holdsAccepting(record.id, first.acceptLease)).toBe(false);
    expect(await repo.finishAccepting(record.id, first.acceptLease, 'accepted')).toBeNull();
    expect(await repo.releaseAccepting(record.id, first.acceptLease)).toBe(false);
    expect(await repo.leaseAccepting(record.id, leaseBefore)).toBeNull();
    expect((await repo.finishAccepting(record.id, second.acceptLease, 'accepted')).status).toBe('accepted');
  });

  it('an offer is unshown until stamped, and stamped once', async () => {
    const record = await offer(repo, 'cy');
    const later = new Date(Date.now() + 60_000);
    expect((await repo.listUnshown(later)).map((r) => r.id)).toEqual([record.id]);
    expect(await repo.markNoticeShown(record.id)).toBe(true);
    expect(await repo.markNoticeShown(record.id)).toBe(false);
    expect(await repo.listUnshown(later)).toHaveLength(0);
  });

  it('due, and the open lists for a person', async () => {
    const record = await offer(repo, 'cy', { starter: 'owner', startedBy: 'from' });
    const now = new Date();
    expect((await repo.listOpenFor('cy', now)).incoming.map((r) => r.id)).toEqual([record.id]);
    expect((await repo.listOpenFor('from', now)).outgoing.map((r) => r.id)).toEqual([record.id]);
    const afterExpiry = new Date(record.expiresAt.getTime() + 1000);
    expect((await repo.listDue(afterExpiry)).map((r) => r.id)).toEqual([record.id]);
    expect((await repo.listDueFor(TARGET, afterExpiry)).map((r) => r.id)).toEqual([record.id]);
    expect(await repo.listDue(now)).toHaveLength(0);
  });
});
