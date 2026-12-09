/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * F659: the handover record store (migration 0042) on real PostgreSQL. The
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

  it('0042 is a no-op on a second run', async () => {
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

  it('a claim reads the database clock: an offer past its date stays pending, whatever time the app passed', async () => {
    const record = await offer(repo, 'cy');
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [record.id]);
    // An app time from before the deadline, as a query delayed after the app
    // read its clock would carry.
    expect(await repo.claimAccepting(record.id, new Date(Date.now() - 60_000))).toBeNull();
    expect((await repo.findById(record.id)).status).toBe('pending');
    // A deadline still ahead on the database's clock is claimed.
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() + interval '1 hour' WHERE id = $1", [record.id]);
    expect((await repo.claimAccepting(record.id)).status).toBe('accepting');
  });

  it('an expiry reads the database clock too: it leaves an offer that clock holds open, and ends one past it', async () => {
    const record = await offer(repo, 'cy');
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() + interval '1 hour' WHERE id = $1", [record.id]);
    // An app time past the deadline, as an app clock running ahead would carry.
    const appAhead = new Date(Date.now() + 2 * 3_600_000);
    expect(await repo.transition(record.id, ['pending'], 'expired', appAhead, { pastDeadline: true })).toBeNull();
    expect((await repo.findById(record.id)).status).toBe('pending');
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [record.id]);
    const ended = await repo.transition(record.id, ['pending'], 'expired', undefined, { pastDeadline: true });
    expect(ended).toMatchObject({ status: 'expired' });
    expect(ended.endedAt).toBeInstanceOf(Date);
    // A decline isn't held to the date.
    const declined = await offer(repo, 'ben');
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() + interval '1 hour' WHERE id = $1", [declined.id]);
    expect(await repo.transition(declined.id, ['pending'], 'declined')).toMatchObject({ status: 'declined' });
  });

  it('a claim that waits behind a lock that changes nothing reads the deadline after the wait', async () => {
    const record = await offer(repo, 'cy');
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    // Polls until `done` holds for the rows, so the test waits on what Postgres
    // reports, not on the scheduler.
    const until = async (sql, values, done) => {
      for (let i = 0; i < 200; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { rows } = await database.pool.query(sql, values);
        if (done(rows)) return rows;
        // eslint-disable-next-line no-await-in-loop
        await sleep(50);
      }
      throw new Error(`never held: ${sql}`);
    };
    const deadline = (id) => database.pool.query(
      'SELECT expires_at > clock_timestamp() AS ahead FROM ownership_transfers WHERE id = $1', [id],
    ).then(({ rows }) => rows[0].ahead);
    // Another transaction locks the row and changes nothing, so Postgres
    // re-checks nothing when it lets go. Its FOR UPDATE lock blocks the
    // claim's row lock and a plain UPDATE of the row alike, so a claim made
    // of one UPDATE also waits here and fails only at the result below. The
    // deadline is set first, since the lock holds off that write too.
    await database.pool.query("UPDATE ownership_transfers SET expires_at = clock_timestamp() + interval '3 seconds' WHERE id = $1", [record.id]);
    const holder = await database.pool.connect();
    let claim;
    let committed = false;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid: holderPid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM ownership_transfers WHERE id = $1 FOR UPDATE', [record.id]);
      claim = repo.claimAccepting(record.id);
      // Postgres reports the claim waiting on the holder's lock while the
      // deadline is still ahead, so the claim reached the row in time.
      const [{ pid: claimPid }] = await until(
        "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))",
        [holderPid], (rows) => rows.length === 1,
      );
      expect(await deadline(record.id)).toBe(true);
      // The deadline passes with the claim still blocked; only then the lock goes.
      await until('SELECT expires_at < clock_timestamp() AS past FROM ownership_transfers WHERE id = $1',
        [record.id], (rows) => rows[0].past);
      const stillBlocked = await database.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock' AND $2 = ANY(pg_blocking_pids(pid))",
        [claimPid, holderPid],
      );
      expect(stillBlocked.rowCount).toBe(1);
      await holder.query('COMMIT');
      committed = true;
      expect(await claim).toBeNull();
    } finally {
      if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      if (claim) await claim.catch(() => undefined);
    }
    expect((await repo.findById(record.id)).status).toBe('pending');
  });

  it('a claim that waited behind the row lock starts its lease when it claims, so a takeover doesn\'t find it stale', async () => {
    const record = await offer(repo, 'cy');
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const holder = await database.pool.connect();
    let claim;
    let committed = false;
    let released;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid: holderPid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM ownership_transfers WHERE id = $1 FOR UPDATE', [record.id]);
      claim = repo.claimAccepting(record.id);
      // Wait until Postgres reports the claim blocked on the holder's lock.
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { rowCount } = await database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))",
          [holderPid],
        );
        blocked = rowCount === 1;
        // eslint-disable-next-line no-await-in-loop
        if (!blocked) await sleep(25);
      }
      expect(blocked).toBe(true);
      // The claim stays blocked a while, then the lock goes.
      await sleep(1000);
      released = new Date();
      await holder.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const claimed = await claim;
    expect(claimed.status).toBe('accepting');
    // Stamped after the wait, on the clock a takeover's cutoff comes from.
    expect(claimed.updatedAt.getTime()).toBeGreaterThanOrEqual(released.getTime());
    // A takeover whose cutoff is the moment the lock went finds the lease live.
    expect(await repo.leaseAccepting(record.id, released)).toBeNull();
    expect(await repo.holdsAccepting(record.id, claimed.acceptLease)).toBe(true);
  });

  it('a takeover that waited behind the row lock starts its lease when it takes the record, so the next one doesn\'t find it stale', async () => {
    const record = await offer(repo, 'cy');
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const first = await repo.claimAccepting(record.id);
    expect(await repo.releaseAccepting(record.id, first.acceptLease)).toBe(true);
    const holder = await database.pool.connect();
    let takeover;
    let committed = false;
    let released;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid: holderPid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      // A lock that changes nothing.
      await holder.query('SELECT id FROM ownership_transfers WHERE id = $1 FOR UPDATE', [record.id]);
      takeover = repo.leaseAccepting(record.id, new Date(Date.now() - 120_000));
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { rowCount } = await database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))",
          [holderPid],
        );
        blocked = rowCount === 1;
        // eslint-disable-next-line no-await-in-loop
        if (!blocked) await sleep(25);
      }
      expect(blocked).toBe(true);
      await sleep(1000);
      released = new Date();
      await holder.query('COMMIT');
      committed = true;
    } finally {
      if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const leased = await takeover;
    expect(leased.status).toBe('accepting');
    expect(leased.updatedAt.getTime()).toBeGreaterThanOrEqual(released.getTime());
    // A takeover whose cutoff is the moment the lock went finds this lease live.
    expect(await repo.leaseAccepting(record.id, released)).toBeNull();
    expect(await repo.holdsAccepting(record.id, leased.acceptLease)).toBe(true);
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

  it('the sweep takes the accepts tried longest ago first, so ones that keep failing go to the back', async () => {
    const first = await offer(repo, 'cy');
    // One open record per target, so the second is for another pod.
    const second = await offer(repo, 'dan', {
      targetKey: 'pod:aaaaaaaaaaaaaaaaaaaaaa82', podId: 'aaaaaaaaaaaaaaaaaaaaaa82', noticePodId: 'aaaaaaaaaaaaaaaaaaaaaa82',
    });
    const leaseBefore = new Date(Date.now() - 120_000);
    // Both were tried and let go: the first an hour ago, the second a minute ago.
    const a = await repo.claimAccepting(first.id, new Date(Date.now() - 3_600_000));
    const b = await repo.claimAccepting(second.id, new Date(Date.now() - 60_000));
    expect(await repo.releaseAccepting(first.id, a.acceptLease)).toBe(true);
    expect(await repo.releaseAccepting(second.id, b.acceptLease)).toBe(true);
    expect((await repo.listStalledAccepting(leaseBefore)).map((r) => r.id)).toEqual([first.id, second.id]);
    // The sweep tries the first again, and it fails again: it goes behind the second.
    const again = await repo.leaseAccepting(first.id, leaseBefore);
    expect(again.acceptGeneration).toBeGreaterThan(a.acceptGeneration);
    expect(await repo.releaseAccepting(first.id, again.acceptLease)).toBe(true);
    expect((await repo.listStalledAccepting(leaseBefore)).map((r) => r.id)).toEqual([second.id, first.id]);
    // A limit of one reaches the second, not the first again.
    expect((await repo.listStalledAccepting(leaseBefore, 1)).map((r) => r.id)).toEqual([second.id]);
  });

  it('an offer is unshown until stamped, and stamped once', async () => {
    const record = await offer(repo, 'cy');
    const later = new Date(Date.now() + 60_000);
    expect((await repo.listUnshown(later)).map((r) => r.id)).toEqual([record.id]);
    expect(await repo.markNoticeShown(record.id)).toBe(true);
    expect(await repo.markNoticeShown(record.id)).toBe(false);
    expect(await repo.listUnshown(later)).toHaveLength(0);
  });

  it('a sweep that tried an offer and failed reaches the next one first, and leaves out one past its date', async () => {
    const older = await offer(repo, 'cy');
    const newer = await offer(repo, 'dan', {
      targetKey: 'pod:aaaaaaaaaaaaaaaaaaaaaa82', podId: 'aaaaaaaaaaaaaaaaaaaaaa82', noticePodId: 'aaaaaaaaaaaaaaaaaaaaaa82',
    });
    await database.pool.query("UPDATE ownership_transfers SET created_at = now() - interval '1 hour' WHERE id = $1", [older.id]);
    await database.pool.query("UPDATE ownership_transfers SET created_at = now() - interval '30 minutes' WHERE id = $1", [newer.id]);
    const later = new Date(Date.now() + 60_000);
    // Never tried: the older first.
    expect((await repo.listUnshown(later, 1)).map((r) => r.id)).toEqual([older.id]);
    // The sweep tried it and failed: a limit of one now reaches the other.
    await repo.noteNoticeAttempt(older.id);
    expect((await repo.listUnshown(later, 1)).map((r) => r.id)).toEqual([newer.id]);
    expect((await repo.listUnshown(later)).map((r) => r.id)).toEqual([newer.id, older.id]);
    // One past its date is the expiry's, not shown.
    await database.pool.query("UPDATE ownership_transfers SET expires_at = now() - interval '1 second' WHERE id = $1", [newer.id]);
    expect((await repo.listUnshown(later, 100, new Date())).map((r) => r.id)).toEqual([older.id]);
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
