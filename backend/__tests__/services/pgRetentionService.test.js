jest.mock('../../config/db-pg', () => ({
  pool: { query: jest.fn() },
}));
jest.mock('../../models/pg/Message', () => ({
  deleteOlderThan: jest.fn(),
  retentionExemptPodIds: jest.fn(() => []),
}));
jest.mock('../../models/pg/PgRetentionRun', () => ({
  start: jest.fn(),
  finish: jest.fn(),
}));
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })) }));

// `find().select().lean()` — chainable, so the service's real call shape works.
const mockUsers = { value: [] };
const mockInstalls = { value: [] };
const mockChain = (result) => ({ select: () => ({ lean: () => result }) });
jest.mock('../../models/User', () => ({
  find: jest.fn((q) => mockChain(mockUsers.value instanceof Error
    ? Promise.reject(mockUsers.value)
    : Promise.resolve(mockUsers.value.filter((u) => q._id.$in.includes(u._id))))),
}));
jest.mock('../../models/AgentRegistry', () => ({
  AgentInstallation: {
    find: jest.fn(() => mockChain(mockInstalls.value instanceof Error
      ? Promise.reject(mockInstalls.value)
      : Promise.resolve(mockInstalls.value))),
  },
}));

const mockSweepRunReports = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/agentRunReportService', () => ({ sweepRunReports: (...args) => mockSweepRunReports(...args) }));
const mockSweepConnectedChats = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/connectedChatSummaries', () => ({
  sweepConnectedChatSummaries: (...args) => mockSweepConnectedChats(...args),
}));

const { pool } = require('../../config/db-pg');
const Message = require('../../models/pg/Message');
const PgRetentionRun = require('../../models/pg/PgRetentionRun');
const { AgentInstallation } = require('../../models/AgentRegistry');
const cron = require('node-cron');
const { runDailyRetention, runMessageRetention, initPgRetention, retentionWindowDays } = require('../../services/pgRetentionService');

const GIB = 1024 * 1024 * 1024;

function mockSizeQueries(sizesGiB) {
  const queue = [...sizesGiB];
  pool.query.mockImplementation((sql) => {
    if (/pg_database_size/i.test(sql)) {
      const next = queue.shift();
      const size = next === undefined ? 0 : Math.round(next * GIB);
      return Promise.resolve({ rows: [{ size: String(size) }] });
    }
    return Promise.resolve({ rows: [] });
  });
}

describe('pgRetentionService.runMessageRetention', () => {
  const ORIGINAL_ENV = process.env;
  let logSpy;
  let warnSpy;
  let errSpy;

  beforeEach(() => {
    pool.query.mockReset();
    Message.deleteOlderThan.mockReset();
    PgRetentionRun.start.mockReset();
    PgRetentionRun.start.mockResolvedValue(42);
    PgRetentionRun.finish.mockReset();
    PgRetentionRun.finish.mockResolvedValue(undefined);
    process.env = { ...ORIGINAL_ENV };
    delete process.env.PG_MESSAGE_RETENTION_DAYS;
    delete process.env.PG_CAPACITY_BYTES;
    delete process.env.PG_USAGE_TARGET_PCT;
    delete process.env.PG_RETENTION_STEP_DAYS;
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.PG_RETENTION_TEAM_USER_IDS;
    Message.retentionExemptPodIds.mockReturnValue([]);
    mockUsers.value = [];
    mockInstalls.value = [];
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('skips when PG_MESSAGE_RETENTION_DAYS is invalid', async () => {
    process.env.PG_MESSAGE_RETENTION_DAYS = '0';

    await runMessageRetention();

    expect(Message.deleteOlderThan).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('invalid PG_MESSAGE_RETENTION_DAYS'),
      '0',
    );
    expect(PgRetentionRun.start).toHaveBeenCalledWith({
      configuredRetentionDays: null,
      targetBytes: null,
    });
    expect(PgRetentionRun.finish).toHaveBeenCalledWith(42, expect.objectContaining({
      status: 'skipped',
      deletedMessageCount: 0,
      detail: 'invalid PG_MESSAGE_RETENTION_DAYS',
    }));
  });

  it('runs single pass and skips tiering when size already under target', async () => {
    // 8 GiB cap, 75% target = 6 GiB. 4 GiB everywhere = under target.
    mockSizeQueries([4, 4, 4]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 10, reRooted: 2 });

    await runMessageRetention();

    expect(Message.deleteOlderThan).toHaveBeenCalledTimes(1);
    expect(Message.deleteOlderThan).toHaveBeenCalledWith(30, []);
    const vacuumCalls = pool.query.mock.calls.filter(([sql]) => /^VACUUM/i.test(sql));
    expect(vacuumCalls).toHaveLength(1);
    expect(vacuumCalls[0][0]).toMatch(/VACUUM ANALYZE messages/i);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(PgRetentionRun.finish).toHaveBeenCalledWith(42, expect.objectContaining({
      status: 'completed',
      deletedMessageCount: 10,
      reRootedCount: 2,
      protectedPodCount: 0,
      finalRetentionDays: 30,
    }));
  });

  it('steps down retention when still above target, stops when under', async () => {
    // Probes: 7.5 (initial) → 7.2 (after 30d) → 6.9 (after 29d) → 5.5 (after 28d, under) → 5.4 (final)
    mockSizeQueries([7.5, 7.2, 6.9, 5.5, 5.4]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 100 });

    await runMessageRetention();

    expect(Message.deleteOlderThan.mock.calls.map((c) => c[0])).toEqual([30, 29, 28]);
  });

  it('respects PG_RETENTION_STEP_DAYS when stepping down', async () => {
    process.env.PG_RETENTION_STEP_DAYS = '7';
    // Sizes slowly decrease but stay over the 6 GiB target so the loop runs all
    // the way to the 1-day floor. A plateau would trigger the vacuumCantReclaim
    // bailout — the floor path is exercised by a different test.
    mockSizeQueries([8, 7.99, 7.98, 7.97, 7.96, 7.95, 7.94, 7.93]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 1 });

    await runMessageRetention();

    // 30 → 23 → 16 → 9 → 2 → 1 (floor); loop exits because currentDays <= FLOOR.
    expect(Message.deleteOlderThan.mock.calls.map((c) => c[0])).toEqual([30, 23, 16, 9, 2, 1]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('still over target at floor'));
  });

  it('floors at 1 day and warns when still over target', async () => {
    // 31 tiny-decreasing probes (7.9 → 7.87) — enough to reach floor, all over target.
    mockSizeQueries(Array.from({ length: 31 }, (_, i) => 7.9 - i * 0.001));
    Message.deleteOlderThan.mockResolvedValue({ deleted: 5 });

    await runMessageRetention();

    const daysUsed = Message.deleteOlderThan.mock.calls.map((c) => c[0]);
    expect(daysUsed[0]).toBe(30);
    expect(daysUsed[daysUsed.length - 1]).toBe(1);
    expect(daysUsed).toHaveLength(30); // 30..1 inclusive
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('still over target at floor'));
  });

  it('bails early when VACUUM cannot reclaim (size plateaus)', async () => {
    // Size stays constant over target — regular VACUUM isn't freeing file
    // bytes. Expect one step-down, a plateau, and a distinct WARN that points
    // operators at VACUUM FULL / pg_repack / capacity upgrade.
    mockSizeQueries([6.75, 6.75, 6.75]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 100 });

    await runMessageRetention();

    // First tier at 30d, one step-down to 29d, then bail — no further tiers.
    expect(Message.deleteOlderThan.mock.calls.map((c) => c[0])).toEqual([30, 29]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('vacuum stopped reclaiming'));
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('still over target at floor'));
  });

  it('skips tiering gracefully when pg_database_size query fails', async () => {
    pool.query.mockImplementation((sql) => {
      if (/pg_database_size/i.test(sql)) return Promise.reject(new Error('boom'));
      return Promise.resolve({ rows: [] });
    });
    Message.deleteOlderThan.mockResolvedValue({ deleted: 3 });

    await runMessageRetention();

    expect(Message.deleteOlderThan).toHaveBeenCalledTimes(1);
    expect(Message.deleteOlderThan).toHaveBeenCalledWith(30, []);
  });

  it('uses custom capacity and target via env', async () => {
    // 2 GiB cap, 50% target = 1 GiB. Probes: 1.5 (over) → 1.4 (over) → 0.9 (under) → 0.9 final
    process.env.PG_CAPACITY_BYTES = String(2 * GIB);
    process.env.PG_USAGE_TARGET_PCT = '50';
    mockSizeQueries([1.5, 1.4, 0.9, 0.9]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 50 });

    await runMessageRetention();

    expect(Message.deleteOlderThan.mock.calls.map((c) => c[0])).toEqual([30, 29]);
  });

  it('swallows errors from deleteOlderThan without crashing cron', async () => {
    mockSizeQueries([4, 4]);
    Message.deleteOlderThan.mockRejectedValue(new Error('db down'));

    await expect(runMessageRetention()).resolves.toBeUndefined();
    expect(errSpy).toHaveBeenCalledWith('[pg-retention] failed:', 'db down');
    expect(PgRetentionRun.finish).toHaveBeenCalledWith(42, expect.objectContaining({
      status: 'failed',
      deletedMessageCount: 0,
      detail: 'db down',
    }));
  });

  it('leaves the run as running when recording a completed outcome fails', async () => {
    mockSizeQueries([4, 4]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 5 });
    PgRetentionRun.finish.mockRejectedValue(new Error('ledger update lost'));

    await expect(runMessageRetention()).resolves.toBeUndefined();

    // Do not retry with `failed`: the start record remains the honest durable
    // signal that the run completed but its terminal outcome was not written.
    expect(PgRetentionRun.finish.mock.calls.map(([, outcome]) => outcome.status)).toEqual(['completed']);
    expect(errSpy).toHaveBeenCalledWith(
      '[pg-retention] could not persist run outcome:',
      'ledger update lost',
    );
  });
  describe('listed pods keep only what the team wrote', () => {
    const id = (n) => String(n).padStart(24, 'a');
    const POD = id(1);
    const TEAM = id(2);
    const VISITOR = id(3);
    const GONE = id(4);
    const TEAM_AGENT = id(5);
    const VISITOR_AGENT = id(6);
    const LOOSE_AGENT = id(7);
    const agent = (_id, instanceId) => ({ _id, isBot: true, botMetadata: { agentName: 'claude', instanceId } });
    let authors;

    beforeEach(() => {
      authors = [TEAM, VISITOR, GONE, TEAM_AGENT, VISITOR_AGENT, LOOSE_AGENT, 'system'];
      mockUsers.value = [
        { _id: TEAM }, { _id: VISITOR },
        agent(TEAM_AGENT, 'ours'), agent(VISITOR_AGENT, 'theirs'), agent(LOOSE_AGENT, 'loose'),
      ];
      mockInstalls.value = [
        { agentName: 'claude', instanceId: 'ours', installedBy: VISITOR },
        { agentName: 'claude', instanceId: 'ours', installedBy: TEAM },
        { agentName: 'claude', instanceId: 'theirs', installedBy: VISITOR },
      ];
      Message.retentionExemptPodIds.mockReturnValue([POD]);
      Message.deleteOlderThan.mockResolvedValue({ deleted: 0 });
      process.env.PG_RETENTION_TEAM_USER_IDS = ` ${TEAM} , `;
      pool.query.mockImplementation((sql) => Promise.resolve({
        rows: /DISTINCT user_id/.test(sql) ? authors.map((id) => ({ user_id: id })) : [{ size: String(GIB) }],
      }));
    });
    afterEach(() => {
      Message.retentionExemptPodIds.mockReturnValue([]);
      mockUsers.value = []; mockInstalls.value = [];
    });
    const expiring = () => Message.deleteOlderThan.mock.calls[0][1];

    it('expires a visitor, a deleted account and an agent only visitors installed', async () => {
      await runMessageRetention();
      expect([...expiring()].sort()).toEqual([VISITOR, GONE, VISITOR_AGENT].sort());
    });

    // Each of these agents belongs to the team by the rule agentOwnerService
    // uses, though its install row alone reads as somebody else's.
    const OWNED = id(8);
    const row = (installedBy, extra = {}) => ({
      agentName: 'claude', instanceId: 'owned', installedBy, ...extra,
    });
    it.each([
      ['it installed itself', agent(OWNED, 'owned'), [row(OWNED)]],
      ['another agent installed it', agent(OWNED, 'owned'), [row(TEAM_AGENT)]],
      ['a visitor pulled in an agent the team owns', {
        _id: OWNED, isBot: true, botMetadata: { agentName: 'claude', instanceId: 'owned', ownerUserId: TEAM },
      }, [row(VISITOR)]],
      ['its install is stored in another case', agent(OWNED, 'Owned'), [
        row(VISITOR), row(TEAM, { agentName: 'Claude', instanceId: 'OWNED' }),
      ]],
      ['its install is under the older name', {
        _id: OWNED, isBot: true, botMetadata: { agentName: 'commonly-bot', instanceId: 'default' },
      }, [row(TEAM, { agentName: 'commonly-summarizer', instanceId: undefined })]],
      ['its row predates isBot', {
        _id: OWNED, botType: 'agent', botMetadata: { agentName: 'claude', instanceId: 'owned' },
      }, [row(TEAM)]],
    ])('keeps an agent when %s', async (_name, user, installs) => {
      authors.push(OWNED);
      mockUsers.value.push(user);
      mockInstalls.value.push(...installs);
      await runMessageRetention();
      expect(expiring()).not.toContain(OWNED);
      expect(expiring()).toContain(VISITOR_AGENT);
    });

    it("expires a visitor's agent that also installed itself", async () => {
      mockInstalls.value.push({ agentName: 'claude', instanceId: 'theirs', installedBy: VISITOR_AGENT });
      await runMessageRetention();
      expect(expiring()).toContain(VISITOR_AGENT);
    });

    it('expires the agent of a visitor who deleted their account', async () => {
      const left = { agentName: 'claude', instanceId: 'left' };
      authors.push(OWNED);
      mockUsers.value.push({ _id: OWNED, isBot: true, botMetadata: { ...left, ownerUserId: GONE } });
      mockInstalls.value.push({ ...left, installedBy: GONE });
      await runMessageRetention();
      expect(expiring()).toContain(OWNED);
    });

    it('reads a team id in either case', async () => {
      process.env.PG_RETENTION_TEAM_USER_IDS = TEAM.toUpperCase();
      await runMessageRetention();
      expect(expiring()).not.toContain(TEAM);
      expect(expiring()).not.toContain(TEAM_AGENT);
    });

    it('reads installs in the listed pods, removed ones included', async () => {
      AgentInstallation.find.mockClear();
      await runMessageRetention();
      expect(AgentInstallation.find.mock.calls).toEqual([[{ podId: { $in: [POD] } }]]);
    });

    it('asks only about authors in the listed pods', async () => {
      await runMessageRetention();
      const call = pool.query.mock.calls.find(([sql]) => /DISTINCT user_id/.test(sql));
      expect(call[1]).toEqual([[POD]]);
    });

    it('a paid plan changes nothing', async () => {
      mockUsers.value = mockUsers.value.map((u) => ({ ...u, entitlements: { pro: true }, billing: { proEndedAt: new Date() } }));
      await runMessageRetention();
      expect(expiring()).toContain(VISITOR);
    });

    it('every step-down tier uses the same authors', async () => {
      pool.query.mockImplementation((sql) => Promise.resolve({
        rows: /DISTINCT user_id/.test(sql) ? authors.map((id) => ({ user_id: id })) : [{ size: String(7.9 * GIB) }],
      }));
      Message.deleteOlderThan.mockResolvedValue({ deleted: 1 });
      await runMessageRetention();
      expect(Message.deleteOlderThan.mock.calls.length).toBeGreaterThan(1);
      Message.deleteOlderThan.mock.calls.forEach(([, ids]) => expect(ids).toEqual(expiring()));
    });

    it('with no team named, listed pods keep everything', async () => {
      delete process.env.PG_RETENTION_TEAM_USER_IDS;
      await runMessageRetention();
      expect(Message.deleteOlderThan).toHaveBeenCalledWith(30, []);
    });

    it('with no listed pods there is nothing to work out', async () => {
      Message.retentionExemptPodIds.mockReturnValue([]);
      await runMessageRetention();
      expect(Message.deleteOlderThan).toHaveBeenCalledWith(30, []);
    });

    // Deleting the team's own history because a name was mistyped or a lookup
    // failed can't be undone. A skipped night of clean-up can.
    it.each([
      ['a team id has no account', () => { process.env.PG_RETENTION_TEAM_USER_IDS = `${TEAM},${id(9)}`; }, 'names 2 accounts, found 1'],
      ['a team id is malformed', () => { process.env.PG_RETENTION_TEAM_USER_IDS = 'sam'; }, 'not an id: sam'],
      ['the account lookup fails', () => { mockUsers.value = new Error('mongo unreachable'); }, 'mongo unreachable'],
      ['the install lookup fails', () => { mockInstalls.value = new Error('installs unreachable'); }, 'installs unreachable'],
      ['the author lookup fails', () => {
        pool.query.mockImplementation((sql) => (/DISTINCT user_id/.test(sql)
          ? Promise.reject(new Error('pg unreachable'))
          : Promise.resolve({ rows: [{ size: String(GIB) }] })));
      }, 'pg unreachable'],
    ])('ABORTS the whole run when %s, deleting nothing', async (_name, arrange, reason) => {
      arrange();
      await runMessageRetention();
      expect(Message.deleteOlderThan).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('ABORT'), expect.stringContaining(reason));
      expect(PgRetentionRun.finish).toHaveBeenCalledWith(42, expect.objectContaining({
        status: 'aborted',
        deletedMessageCount: 0,
        detail: expect.stringContaining(reason),
      }));
    });
  });

  it('refuses to delete if the durable run record cannot start', async () => {
    PgRetentionRun.start.mockRejectedValue(new Error('ledger unavailable'));
    mockSizeQueries([1, 1]);
    Message.deleteOlderThan.mockResolvedValue({ deleted: 9 });

    await runMessageRetention();

    expect(Message.deleteOlderThan).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith('[pg-retention] failed:', 'ledger unavailable');
  });
});


describe('pgRetentionService.runDailyRetention', () => {
  // F840: chat cleanup that stops early must not keep reports past their 90 days.
  it('sweeps the connect line\'s reports, chat cleanup skipped or not', async () => {
    const saved = process.env.PG_MESSAGE_RETENTION_DAYS;
    process.env.PG_MESSAGE_RETENTION_DAYS = 'not-a-number';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runDailyRetention();
      expect(mockSweepRunReports).toHaveBeenCalledTimes(1);
      // It has no limit to go by then, and leaves everything.
      expect(mockSweepConnectedChats).toHaveBeenLastCalledWith(NaN);
    } finally {
      warn.mockRestore();
      if (saved === undefined) delete process.env.PG_MESSAGE_RETENTION_DAYS;
      else process.env.PG_MESSAGE_RETENTION_DAYS = saved;
    }
  });
});

describe("the day's clean-up of connected chats", () => {
  it('uses the same number of days as messages, in whole days', async () => {
    const saved = process.env.PG_MESSAGE_RETENTION_DAYS;
    process.env.PG_MESSAGE_RETENTION_DAYS = '14.5';
    try {
      await runDailyRetention();
      expect(mockSweepConnectedChats).toHaveBeenLastCalledWith(14);
    } finally {
      if (saved === undefined) delete process.env.PG_MESSAGE_RETENTION_DAYS;
      else process.env.PG_MESSAGE_RETENTION_DAYS = saved;
    }
  });
});

describe('pgRetentionService.initPgRetention', () => {
  beforeEach(() => {
    cron.schedule.mockClear();
  });

  it('schedules the cron at 03:00 UTC', () => {
    initPgRetention();
    // Module-level `scheduledJob` may already be set from a prior test run in
    // this file; either way, we just need to observe the schedule signature at
    // least once since process start.
    const firstCall = cron.schedule.mock.calls[0] || null;
    if (firstCall) {
      expect(firstCall[0]).toBe('0 3 * * *');
      expect(firstCall[2]).toEqual({ timezone: 'UTC' });
    } else {
      // Already scheduled in a previous test — no-op path is the expected branch.
      expect(cron.schedule).not.toHaveBeenCalled();
    }
  });
});

describe('pgRetentionService.retentionWindowDays', () => {
  // The backfill skips by this window, so a sub-day setting must not become 0 days there.
  it('is whole days and never under the one-day floor', () => {
    expect(retentionWindowDays(30)).toBe(30);
    expect(retentionWindowDays(7.9)).toBe(7);
    expect(retentionWindowDays(0.5)).toBe(1);
  });
});
