/**
 * Kernel work sweep (#1044). The properties pinned here are the ones whose
 * violation is quiet: a rescue that clobbers a live renewal looks like a
 * rescue; a wake on an empty board looks like liveness; an unpriced wake
 * looks like delivery.
 */
const mongoose = require('mongoose');

jest.mock('../../../models/Task', () => ({
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  aggregate: jest.fn(),
}));

jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn() },
}));

const mockNotifyFoundWork = jest.fn();
const mockNotifyLeaseWarning = jest.fn();
jest.mock('../../../services/taskEventService', () => ({
  retryTaskWatcherDigests: jest.fn().mockResolvedValue(undefined),
  notifyFoundWork: (...args) => mockNotifyFoundWork(...args),
  notifyLeaseWarning: (...args) => mockNotifyLeaseWarning(...args),
}));

const mockReturnLostOffers = jest.fn();
jest.mock('../../../services/taskOfferService', () => ({
  returnLostOffers: async (...args) => mockReturnLostOffers(...args),
}));

const mockDeriveAgentState = jest.fn();
jest.mock('../../../services/agentStateService', () => ({
  deriveAgentState: (...args) => mockDeriveAgentState(...args),
}));

// The contract pin below requires routes/tasksApi for its claimableConditions
// export, and the route module drags express middleware at load —
// middleware/auth pulls jsonwebtoken, whose buffer-equal-constant-time dep
// crashes on Node 26 before any test registers (the incompat #1029's revert
// note recorded). Mocked exactly the way the tasksApi route suites already do;
// none of these mocks touch the pure function under test.
jest.mock('../../../middleware/auth', () => (req, res, next) => next());
jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => next());
jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../services/githubAppService', () => ({ isPatConfigured: jest.fn(() => false) }));

const Task = require('../../../models/Task');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const KernelWorkSweepService = require('../../../services/kernelWorkSweepService');

const HOLDER_ID = new mongoose.Types.ObjectId().toString();

// A holder that resolves to a real install. `state` is whatever
// deriveAgentState is mocked to return — the point of the seam.
const mockHolderResolves = (state) => {
  User.findById.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        username: 'sprint-impl',
        isBot: true,
        botMetadata: { agentName: 'claude-code', instanceId: 'sprint-impl' },
        agentRuntimeTokens: [],
      }),
    }),
  });
  AgentInstallation.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ agentName: 'claude-code', instanceId: 'sprint-impl' }),
    }),
  });
  mockDeriveAgentState.mockReturnValue({ agentName: 'claude-code', instanceId: 'sprint-impl', state });
};

const POD_A = new mongoose.Types.ObjectId().toString();
const NOW = new Date('2026-08-20T20:00:00Z');

const lapsedTask = (overrides = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  podId: POD_A,
  taskId: 'TASK-007',
  title: 'stalled work',
  status: 'claimed',
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.AGENT_WORK_SWEEP_DISABLED;
  Task.find.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
  });
  Task.aggregate.mockResolvedValue([]);
  // One eligible implementer seat in POD_A by default, so the pass reaches the
  // aggregate. Tests that need none (the F632 early stop) override it.
  AgentInstallation.find.mockReturnValue({
    lean: jest.fn().mockResolvedValue([{ agentName: 'impl', podId: POD_A }]),
  });
  mockNotifyFoundWork.mockResolvedValue({ woken: 1 });
  mockNotifyLeaseWarning.mockResolvedValue({ warned: true });
  // Default: the holder cannot be resolved at all, which is the pre-#1080
  // behaviour — rescue as today. Tests that care opt in via mockHolderResolves.
  User.findById.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  });
  AgentInstallation.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  });
  // No member goes by the assignee's name, so a holder with another name is
  // somebody else (F841).
  Pod.findById.mockReturnValue({
    select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ members: [] }) }),
  });
});

describe('rescueLapsed', () => {
  it('rescues through a CAS whose filter carries the lapsed predicate', async () => {
    const t = lapsedTask();
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });

    const { rescued } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(rescued).toHaveLength(1);
    const [filter, update] = Task.findOneAndUpdate.mock.calls[0];
    // The lapsed predicate must travel INTO the write. Filtering only by _id
    // is the read-then-write @sprint-review caught: a claimant renewing
    // between the find and the update gets silently clobbered.
    expect(filter._id).toBe(t._id);
    expect(Array.isArray(filter.$or)).toBe(true);
    expect(JSON.stringify(filter.$or)).toContain('claimExpiresAt');
    // Assignee cleared, or the task returns to the dead seat's lane where no
    // other assignee-scoped fetch ever sees it (#1023).
    expect(update.$set.assignee).toBeNull();
    expect(update.$set.status).toBe('pending');
  });

  it('a renewal between find and update wins — the sweep records no rescue', async () => {
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([lapsedTask()]) }),
    });
    // CAS misses: the holder renewed, no lapsed branch matches.
    Task.findOneAndUpdate.mockResolvedValue(null);

    const { rescued } = await KernelWorkSweepService.rescueLapsed(NOW);
    expect(rescued).toHaveLength(0);
  });

  it('the write names the kernel actor in the audit trail', async () => {
    const t = lapsedTask();
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$push.updates.author).toBe('kernel-sweep');
    expect(update.$push.updates.text).toContain('kernel sweep');
  });
});

describe('#1080 part 2 — liveness gates the rescue, and only liveness', () => {
  const withCandidate = (overrides = {}) => {
    const t = lapsedTask({ claimedBy: HOLDER_ID, assignee: 'sprint-impl', ...overrides });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t });
    return t;
  };

  it('a provably-live holder is deferred, not rescued', async () => {
    withCandidate();
    mockHolderResolves('listening');

    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(rescued).toHaveLength(0);
    expect(deferred).toHaveLength(1);
    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    // The deferring write must NOT touch status/assignee — the whole point is
    // that the row stays exactly as the holder left it.
    expect(update.$set.status).toBeUndefined();
    expect(update.$set.assignee).toBeUndefined();
    expect(update.$set.rescueDeferrals).toBe(1);
  });

  // F844: read through the real derivation, which called this holder unknown.
  it('a listening agent placed on a computer is a live holder too', async () => {
    withCandidate();
    mockHolderResolves('listening');
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          username: 'placed-seat',
          botMetadata: { agentName: 'claude-code', instanceId: 'sprint-impl' },
          agentRuntimeTokens: [{ lastListenedAt: new Date(NOW.getTime() - 30 * 1000) }],
        }),
      }),
    });
    AgentInstallation.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          agentName: 'claude-code', instanceId: 'sprint-impl', config: { runtime: { runtimeType: 'wrapper' } },
        }),
      }),
    });
    mockDeriveAgentState.mockImplementation(
      jest.requireActual('../../../services/agentStateService').deriveAgentState,
    );

    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(rescued).toHaveLength(0);
    expect(deferred).toHaveLength(1);
    expect(mockNotifyLeaseWarning).toHaveBeenCalledTimes(1);
  });

  it('deferral does NOT extend the lease — the row stays claimable by peers', async () => {
    withCandidate();
    mockHolderResolves('listening');

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    // "liveness isn't tenure" (fable, 56210). If deferral pushed
    // claimExpiresAt forward, the kernel would be renewing on the holder's
    // behalf — a seat that never renews would hold the row indefinitely, and
    // a peer who legitimately needs it could no longer win the claim CAS.
    expect(update.$set.claimExpiresAt).toBeUndefined();
    expect(update.$set.claimedAt).toBeUndefined();
  });

  it('warns the holder it deferred for, naming the task and the budget', async () => {
    const t = withCandidate();
    mockHolderResolves('listening');

    await KernelWorkSweepService.rescueLapsed(NOW);

    expect(mockNotifyLeaseWarning).toHaveBeenCalledTimes(1);
    const [podId, holder, task, used, max] = mockNotifyLeaseWarning.mock.calls[0];
    expect(String(podId)).toBe(String(t.podId));
    expect(holder.label).toBe('sprint-impl');
    expect(task.taskId).toBe('TASK-007');
    expect(used).toBe(1);
    expect(max).toBe(3);
  });

  it('rescues once the deferral budget is spent, and says why', async () => {
    withCandidate({ rescueDeferrals: 3 });
    mockHolderResolves('listening');

    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(deferred).toHaveLength(0);
    expect(rescued).toHaveLength(1);
    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$set.status).toBe('pending');
    expect(update.$push.updates.text).toContain('3 deferrals');
    expect(mockNotifyLeaseWarning).not.toHaveBeenCalled();
  });

  it.each([
    ['gone-dark', 'the wrapper stopped polling'],
    ['never-connected', 'the wrapper never polled'],
    ['unknown', 'the gateway tier cannot say'],
    ['reachable', 'asserted by construction, never measured'],
  ])('%s rescues as today (%s)', async (state) => {
    withCandidate();
    mockHolderResolves(state);

    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    // Only 'listening' is evidence. 'reachable' and 'unknown' are NOT the
    // opposite of dead — they are the derivation declining to measure — and
    // deferring on them would grant tenure to a class nobody checked.
    expect(deferred).toHaveLength(0);
    expect(rescued).toHaveLength(1);
    expect(mockNotifyLeaseWarning).not.toHaveBeenCalled();
  });

  it('an unresolvable holder rescues as today', async () => {
    withCandidate({ claimedBy: null, assignee: null });

    const { rescued } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(rescued).toHaveLength(1);
    expect(mockDeriveAgentState).not.toHaveBeenCalled();
  });

  it('a warning that fails to deliver still leaves the deferral standing', async () => {
    withCandidate();
    mockHolderResolves('listening');
    mockNotifyLeaseWarning.mockRejectedValue(new Error('queue down'));

    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    // An undeliverable warning is a missing signal, not a verdict on the
    // holder. Rescuing here would make a queue outage look like abandonment.
    expect(deferred).toHaveLength(1);
    expect(rescued).toHaveLength(0);
  });
});

describe("F841 — somebody else's assignment outlives a lapsed holder", () => {
  // Over a real database in __tests__/service/tasks.who-holds.test.js.
  it("a row whose assignee can't be checked waits for the next pass, and the others go on", async () => {
    const rows = [
      lapsedTask({ claimedBy: HOLDER_ID, assignee: 'somebody-else' }),
      lapsedTask({ taskId: 'TASK-008', claimedBy: HOLDER_ID, assignee: 'sprint-impl' }),
    ];
    mockHolderResolves('gone-dark');
    Pod.findById.mockImplementationOnce(() => { throw new Error('no database'); });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(rows) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...rows[1], status: 'pending' });

    await KernelWorkSweepService.rescueLapsed(NOW);

    expect(Task.findOneAndUpdate.mock.calls.map(([filter]) => filter._id)).toEqual([rows[1]._id]);
  });
});

describe('#1080 part 3 — provenance survives the clearing', () => {
  it('the rescue records who held it, in the field AND the audit trail', async () => {
    const t = lapsedTask({ claimedBy: HOLDER_ID, assignee: 'sprint-impl' });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    // assignee/claimedBy are cleared in the SAME write — that clearing is what
    // erased the only record of ownership and let a finished PR be advertised
    // as unclaimed work. lapsedFrom is the record that outlives it.
    expect(update.$set.assignee).toBeNull();
    expect(update.$set.claimedBy).toBeNull();
    expect(update.$set.claimedByUserId).toBeNull();
    expect(update.$set.lapsedFrom).toBe('sprint-impl');
    expect(update.$push.updates.text).toContain('was: sprint-impl');
  });

  it('falls back to claimedBy when the row carries no assignee', async () => {
    const t = lapsedTask({ claimedBy: 'nova', assignee: null });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$set.lapsedFrom).toBe('nova');
  });

  it('names the actual claimant, not the assignee, when a non-assignee held the lease (#2083)', async () => {
    const t = lapsedTask({ claimedBy: HOLDER_ID, assignee: 'sprint-impl' });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          username: 'sprint-review',
          isBot: true,
          botMetadata: { agentName: 'claude-code', instanceId: 'sprint-review' },
          agentRuntimeTokens: [],
        }),
      }),
    });
    AgentInstallation.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ agentName: 'claude-code', instanceId: 'sprint-review' }),
      }),
    });
    mockDeriveAgentState.mockReturnValue({
      agentName: 'claude-code',
      instanceId: 'sprint-review',
      state: 'gone-dark',
    });

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$set.lapsedFrom).toBe('sprint-review');
    expect(update.$push.updates.text).toContain('was: sprint-review');
    expect(update.$push.updates.text).not.toContain('sprint-impl');
  });

  it('names the actual claimant on deferral warnings when a non-assignee is still listening (#2083)', async () => {
    const t = lapsedTask({ claimedBy: HOLDER_ID, assignee: 'sprint-impl' });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t });
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          username: 'sprint-review',
          isBot: true,
          botMetadata: { agentName: 'claude-code', instanceId: 'sprint-review' },
          agentRuntimeTokens: [],
        }),
      }),
    });
    AgentInstallation.findOne.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ agentName: 'claude-code', instanceId: 'sprint-review' }),
      }),
    });
    mockDeriveAgentState.mockReturnValue({
      agentName: 'claude-code',
      instanceId: 'sprint-review',
      state: 'listening',
    });

    const { deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

    expect(deferred).toHaveLength(1);
    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$push.updates.text).toContain('sprint-review is still listening');
    expect(update.$push.updates.text).not.toContain('sprint-impl');
    const [, holder] = mockNotifyLeaseWarning.mock.calls[0];
    expect(holder.label).toBe('sprint-review');
  });

  it('prefers a non-ObjectId claimedBy over assignee (#2083)', async () => {
    const t = lapsedTask({ claimedBy: 'sprint-review', assignee: 'sprint-impl' });
    Task.find.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
    });
    Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });

    await KernelWorkSweepService.rescueLapsed(NOW);

    const [, update] = Task.findOneAndUpdate.mock.calls[0];
    expect(update.$set.lapsedFrom).toBe('sprint-review');
    expect(update.$push.updates.text).toContain('was: sprint-review');
  });

  it('keeps non-ObjectId claimedBy provenance when holder lookup throws (#2083)', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const t = lapsedTask({ claimedBy: 'sprint-review', assignee: 'sprint-impl' });
      Task.find.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
      });
      Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });
      AgentInstallation.findOne.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockRejectedValue(new Error('db unavailable')),
        }),
      });

      const { rescued } = await KernelWorkSweepService.rescueLapsed(NOW);

      expect(rescued).toHaveLength(1);
      const [, update] = Task.findOneAndUpdate.mock.calls[0];
      expect(update.$set.lapsedFrom).toBe('sprint-review');
      expect(update.$push.updates.text).toContain('was: sprint-review');
      expect(update.$push.updates.text).not.toContain('sprint-impl');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('keeps resolved claimant username when AgentInstallation lookup throws (#2083)', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const t = lapsedTask({ claimedBy: HOLDER_ID, assignee: 'sprint-impl' });
      Task.find.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([t]) }),
      });
      Task.findOneAndUpdate.mockResolvedValue({ ...t, status: 'pending' });
      User.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            username: 'sprint-review',
            isBot: true,
            botMetadata: { agentName: 'claude-code', instanceId: 'sprint-review' },
            agentRuntimeTokens: [],
          }),
        }),
      });
      AgentInstallation.findOne.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockRejectedValue(new Error('db unavailable')),
        }),
      });

      const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(NOW);

      expect(deferred).toHaveLength(0);
      expect(rescued).toHaveLength(1);
      const [, update] = Task.findOneAndUpdate.mock.calls[0];
      expect(update.$set.lapsedFrom).toBe('sprint-review');
      expect(update.$push.updates.text).toContain('was: sprint-review');
      expect(update.$push.updates.text).not.toContain('sprint-impl');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('the found-work wake carries lapsedFrom out of the aggregate', async () => {
    Task.aggregate.mockResolvedValue([
      {
        _id: POD_A,
        tasks: [{ taskId: 'TASK-015', title: 'decouple', lapsedFrom: 'sprint-impl' }],
        count: 1,
      },
    ]);

    await KernelWorkSweepService.wakeForFoundWork(NOW);

    const [, items] = mockNotifyFoundWork.mock.calls[0];
    expect(items[0].lapsedFrom).toBe('sprint-impl');
    // The projection is where this can silently die: $group must $push the
    // field, or the wake renders "unclaimed" about work that has an owner.
    const pipeline = Task.aggregate.mock.calls[0][0];
    expect(JSON.stringify(pipeline)).toContain('lapsedFrom');
  });
});

describe('wakeForFoundWork reads only eligible seats, once per pass (F632)', () => {
  it('reads eligible seats in one query, scans only their pods, and hands each pod its own', async () => {
    // One read for the whole pass (436 pods read one at a time took 16.9s on
    // production, 2026-11-02), and since F632 only seats that can be woken:
    // active implementers with discovery on, projected to what the wake reads.
    const POD_B = new mongoose.Types.ObjectId().toString();
    const row = (taskId) => ({ tasks: [{ taskId, title: taskId }], count: 1 });
    Task.aggregate.mockResolvedValue([
      { _id: POD_A, ...row('TASK-A') },
      { _id: POD_B, ...row('TASK-B') },
    ]);
    const podA = new mongoose.Types.ObjectId(POD_A);
    AgentInstallation.find.mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        { agentName: 'a1', podId: podA },
        { agentName: 'b1', podId: POD_B },
        { agentName: 'b2', podId: POD_B },
      ]),
    });

    await KernelWorkSweepService.wakeForFoundWork(NOW);

    expect(AgentInstallation.find).toHaveBeenCalledTimes(1);
    expect(AgentInstallation.find.mock.calls[0][0]).toEqual({
      status: 'active',
      'config.workDiscovery.enabled': true,
      'config.workDiscovery.role': 'implementer',
    });
    expect(Object.keys(AgentInstallation.find.mock.calls[0][1]).sort()).toEqual([
      'agentName', 'config.boardWake', 'config.wakeOnMessage', 'config.workDiscovery', 'instanceId', 'podId', 'status',
    ]);
    const match = Task.aggregate.mock.calls[0][0][0].$match;
    // Cast to ObjectId whatever the install held: an aggregate is not cast.
    expect(match.podId.$in.every((id) => id instanceof mongoose.Types.ObjectId)).toBe(true);
    expect(match.podId.$in.map(String)).toEqual([POD_A, POD_B]);
    const handed = mockNotifyFoundWork.mock.calls
      .map(([podId, , , , installs]) => [String(podId), installs.map((i) => i.agentName)]);
    expect(handed).toEqual([[POD_A, ['a1']], [POD_B, ['b1', 'b2']]]);
  });

  it('stops before the task scan when no seat is eligible, but still returns lost offers', async () => {
    mockReturnLostOffers.mockClear();
    AgentInstallation.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
    Task.aggregate.mockResolvedValue([{ _id: POD_A, tasks: [{ taskId: 'TASK-A' }], count: 1 }]);

    const result = await KernelWorkSweepService.wakeForFoundWork(NOW);

    expect(result).toEqual({ woken: 0, skippedNoWork: 0, scannedPods: 0 });
    expect(Task.aggregate).not.toHaveBeenCalled();
    expect(mockNotifyFoundWork).not.toHaveBeenCalled();
    expect(mockReturnLostOffers.mock.calls).toEqual([[NOW]]);
  });

  it('lets each pod read its own installs when the eligible-seat read fails', async () => {
    // Review-checklist rule 19: a failed lookup fails toward over-delivery.
    // The fallback is the pre-F632 pass: the unrestricted aggregate, and each
    // pod reading its own installs ("slower, not wrong").
    Task.aggregate.mockResolvedValue([{ _id: POD_A, tasks: [{ taskId: 'TASK-A' }], count: 1 }]);
    AgentInstallation.find.mockReturnValue({ lean: jest.fn().mockRejectedValue(new Error('pool closed')) });
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await KernelWorkSweepService.wakeForFoundWork(NOW);

    expect(AgentInstallation.find).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    const match = Task.aggregate.mock.calls[0][0][0].$match;
    expect(match).not.toHaveProperty('podId');
    // Only the failure hands over undefined, so notifyFoundWork reads its own.
    expect(mockNotifyFoundWork.mock.calls[0][4]).toBeUndefined();
    expect(result).toEqual({ woken: 1, skippedNoWork: 0, scannedPods: 1 });
    error.mockRestore();
  });
});

describe('sweep', () => {
  it('the empty case enqueues NOTHING — zero turns is the entire point', async () => {
    const result = await KernelWorkSweepService.sweep(NOW);

    expect(result.rescued).toBe(0);
    expect(result.woken).toBe(0);
    expect(mockNotifyFoundWork).not.toHaveBeenCalled();
  });

  it('wakes only pods that actually have actionable work, naming it', async () => {
    Task.aggregate.mockResolvedValue([
      { _id: POD_A, tasks: [{ taskId: 'TASK-007', title: 'stalled work' }], count: 1 },
    ]);

    const result = await KernelWorkSweepService.sweep(NOW);

    expect(mockNotifyFoundWork).toHaveBeenCalledTimes(1);
    const [podId, items, count] = mockNotifyFoundWork.mock.calls[0];
    expect(String(podId)).toBe(POD_A);
    expect(items[0].taskId).toBe('TASK-007');
    expect(count).toBe(1);
    expect(result.woken).toBe(1);
  });

  it('matches unoffered revisions regardless of age so the hourly batch can retry', async () => {
    Task.aggregate.mockResolvedValue([]);

    await KernelWorkSweepService.sweep(NOW);

    const [pipeline] = Task.aggregate.mock.calls[0];
    const match = pipeline[0].$match;
    expect(match).not.toHaveProperty('updatedAt');
    expect(match.status).toBe('pending');
    expect(match.$expr).toEqual({ $lt: ['$offeredAt', '$updatedAt'] });
    expect(match.$or).toEqual([
      { assignee: null },
      { assignee: '' },
      { assignee: { $exists: false } },
    ]);
    const group = pipeline.find((stage) => stage.$group).$group;
    expect(group.tasks.$push).toMatchObject({
      _id: '$_id',
      updatedAt: '$updatedAt',
    });
  });

  it('passes every due row for stamping, including rows beyond the five named in the wake', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      taskId: `TASK-${i}`,
      title: `t${i}`,
      updatedAt: new Date(NOW.getTime() - i),
    }));
    Task.aggregate.mockResolvedValue([{ _id: POD_A, tasks: many, count: 9 }]);

    await KernelWorkSweepService.sweep(NOW);

    const [, items, count] = mockNotifyFoundWork.mock.calls[0];
    expect(items).toHaveLength(9);
    expect(items[8]).toMatchObject({
      _id: many[8]._id,
      updatedAt: many[8].updatedAt,
    });
    expect(count).toBe(9);
  });

  it('the kill switch stops everything without a deploy', async () => {
    process.env.AGENT_WORK_SWEEP_DISABLED = 'true';
    Task.aggregate.mockResolvedValue([{ _id: POD_A, tasks: [{ taskId: 'T' }], count: 1 }]);

    const result = await KernelWorkSweepService.sweep(NOW);

    expect(result).toEqual({
      scannedPods: 0, rescued: 0, deferred: 0, woken: 0, skippedNoWork: 0,
    });
    expect(Task.find).not.toHaveBeenCalled();
    expect(mockNotifyFoundWork).not.toHaveBeenCalled();
  });
});

describe('lapsed contract — the sweep and the claim CAS agree on what lapsed means', () => {
  // A SUBSET assertion, not toEqual: claimableConditions has four branches
  // (pending, self-renewal, and the two expiry ones); lapsedConditions is only
  // the expiry pair. Equality on the whole would simply always fail (fable,
  // 56080). The pin is that the sweep's definition deep-equals the LAST TWO
  // entries of the claim CAS's — same fields, same operators, same lease
  // arithmetic — so "claimable by a peer" and "rescued by the kernel" can
  // never quietly mean different things.
  //
  // Mutation-probed before shipping (fable, 56081): with the sweep's lease
  // constant changed to 31 minutes, this test went red on the claimedAt date.
  // It is not a test that can only pass.
  it('lapsedConditions deep-equals the two expiry branches of claimableConditions', () => {
    // eslint-disable-next-line global-require
    const { claimableConditions } = require('../../../routes/tasksApi');
    const now = new Date('2026-08-20T20:00:00Z');

    const sweep = KernelWorkSweepService.lapsedConditions(now);
    const cas = claimableConditions(now);

    expect(sweep).toEqual(cas.slice(-2));
  });
});


test('watcher receipts retry even when work discovery is disabled', async () => {
  process.env.AGENT_WORK_SWEEP_DISABLED = 'true';
  const receipts = require('../../../services/taskEventService').retryTaskWatcherDigests;
  await KernelWorkSweepService.sweep(NOW);
  expect(receipts).toHaveBeenCalledTimes(1);
  expect(mockNotifyFoundWork).not.toHaveBeenCalled();
});


test('a watcher retry failure does not block rescue or work discovery', async () => {
  const receipts = require('../../../services/taskEventService').retryTaskWatcherDigests;
  receipts.mockRejectedValueOnce(new Error('lookup failed'));
  const rescue = jest.spyOn(KernelWorkSweepService, 'rescueLapsed');
  const discovery = jest.spyOn(KernelWorkSweepService, 'wakeForFoundWork');
  try {
    await KernelWorkSweepService.sweep(NOW);
    expect(rescue).toHaveBeenCalledTimes(1);
    expect(discovery).toHaveBeenCalledTimes(1);
  } finally { rescue.mockRestore(); discovery.mockRestore(); }
});
