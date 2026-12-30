/**
 * Producer parity (ADR-024 D1): a board change must reach the pod's agents,
 * not just its Socket.io room.
 *
 * The bug these cover is not "the fan-out is wrong" — it is that every wrong
 * version of this fan-out is SILENT. A bespoke `task.*` type enqueues and acks
 * and does nothing; a missing claim key stampedes without error; a mispriced
 * `dmKind` loops until the cap catches it. None of those raise. So each test
 * here pins a property whose violation would otherwise look like calm.
 */
const mongoose = require('mongoose');

jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn(), findOneAndUpdate: jest.fn(), updateOne: jest.fn() },
}));

jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn(),
}));

jest.mock('../../../models/AgentEvent', () => ({
  // Who was told of an owed wake already, and what is held (heldWakeService.tasksHeldFor): nobody, and nothing.
  find: () => ({ select: () => ({ lean: async () => [] }) }),
  findOne: jest.fn(() => ({ select: () => ({ lean: async () => null }) })),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  findById: jest.fn(),
  find: jest.fn(),
}));

const mockTaskUpdateOne = jest.fn();
jest.mock('../../../models/Task', () => ({
  updateOne: (...args) => mockTaskUpdateOne(...args),
  updateMany: jest.fn().mockResolvedValue({}),
  aggregate: jest.fn().mockResolvedValue([]),
  find: jest.fn(),
  exists: jest.fn(),
}));

const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentEventService = require('../../../services/agentEventService');
const AgentEvent = require('../../../models/AgentEvent');
const Task = require('../../../models/Task');
const User = require('../../../models/User');
const { notifyPodAgents, notifyFoundWork, notifyLeaseWarning } = require('../../../services/taskEventService');

const POD_ID = new mongoose.Types.ObjectId().toString();
const HUMAN_ID = new mongoose.Types.ObjectId().toString();
const AGENT_ID = new mongoose.Types.ObjectId().toString();

// Opted IN by default here, because every test below is about what an opted-in
// agent receives. The opt-OUT case gets its own test rather than being the
// silent default, so a gate regression fails loudly instead of emptying every
// assertion at once.
const install = (agentName, installedBy) => ({
  agentName,
  instanceId: 'default',
  podId: POD_ID,
  status: 'active',
  installedBy,
  config: {
    runtime: { runtimeType: 'wrapper' }, wakeOnMessage: { enabled: true },
    workDiscovery: { enabled: true, role: 'implementer' },
  },
});

const task = (overrides = {}) => ({
  taskId: 'TASK-042',
  title: 'Wire the board to the fleet',
  status: 'todo',
  assignee: 'scout',
  updatedAt: '2026-08-19T10:00:00.000Z',
  ...overrides,
});

const mockInstalls = (rows) => {
  AgentInstallation.find.mockReturnValue({ lean: jest.fn().mockResolvedValue(rows) });
};

// The agent's board wake that it hasn't collected yet.
const mockWaiting = (event) => {
  AgentEvent.findOne.mockReturnValue({ select: () => ({ lean: async () => event }) });
};
const foldedUpdate = () => AgentEvent.updateOne.mock.calls[0][1];

beforeEach(() => {
  jest.clearAllMocks();
  AgentEventService.enqueue.mockResolvedValue({});
  // Default: nothing undrained, so each test exercises the fresh-enqueue path
  // unless it explicitly seeds a pending wake.
  mockWaiting(null);
  AgentInstallation.findOne.mockReturnValue({ sort: () => ({ lean: async () => null }) });
  AgentInstallation.findOneAndUpdate.mockResolvedValue({});
  AgentInstallation.updateOne.mockResolvedValue({ matchedCount: 1 });
  User.findById.mockReturnValue({ select: () => ({ lean: async () => null }) });
  User.find.mockReturnValue({ select: () => ({ lean: async () => [] }) });
  AgentEvent.updateOne.mockResolvedValue({ matchedCount: 1 });
  mockTaskUpdateOne.mockResolvedValue({ matchedCount: 1 });
  Task.find.mockReturnValue({
    sort: () => ({ limit: () => ({ lean: async () => [] }) }),
  });
  Task.exists.mockResolvedValue(null);
});

describe('notifyPodAgents', () => {
  it('stamps the offered task revision only after every eligible seat succeeds', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    const offeredAt = new Date('2026-08-20T20:00:00.000Z');
    const offeredTask = task({ _id: 'task-1', updatedAt: offeredAt, assignee: 'sprint-impl' });

    await notifyPodAgents(POD_ID, offeredTask, 'created', { userId: HUMAN_ID, isAgent: false }, { assignee: 'scout' });

    expect(mockTaskUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockTaskUpdateOne).toHaveBeenCalledWith(
      { _id: 'task-1', updatedAt: offeredAt },
      { $set: { offeredAt } },
      { timestamps: false },
    );
  });

  it('leaves the task revision due when any eligible seat fails', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    AgentEventService.enqueue
      .mockRejectedValueOnce(new Error('event store unavailable'))
      .mockResolvedValueOnce({});

    await notifyPodAgents(
      POD_ID,
      task({ _id: 'task-1', updatedAt: new Date('2026-08-20T20:00:00.000Z'), assignee: 'sprint-impl' }),
      'created',
      { userId: HUMAN_ID, isAgent: false },
      { assignee: 'scout' },
    );

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(2);
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('sends a wake of its own when the agent collects the waiting one first', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const lean = jest.fn().mockResolvedValueOnce({ _id: 'event-1', payload: { boardChanges: 1 } }).mockResolvedValue(null);
    AgentEvent.findOne.mockReturnValue({ select: () => ({ lean }) });
    AgentEvent.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

    await expect(notifyPodAgents(POD_ID, task(), 'updated', { userId: HUMAN_ID, isAgent: false })).resolves.toBe(true);

    expect(AgentEvent.updateOne.mock.calls[0][0]).toEqual({
      _id: 'event-1', status: 'pending', attempts: 0, 'payload.boardChanges': 1, offers: null,
    });
    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
  });

  it('says when an agent could not be told, so its wake stays owed', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    const change = [POD_ID, task(), 'updated', { userId: HUMAN_ID, isAgent: false }, null, { owedKey: 'owed-1' }];
    await expect(notifyPodAgents(...change)).resolves.toBe(true);
    expect(AgentEventService.enqueue.mock.calls.map(([event]) => event.owedKey)).toEqual(['owed-1', 'owed-1']);

    AgentEventService.enqueue.mockRejectedValueOnce(new Error('event store unavailable'));
    await expect(notifyPodAgents(...change)).resolves.toBe(false);

    // It has this wake already, from a send that stopped before saying so.
    AgentEventService.enqueue.mockRejectedValueOnce(Object.assign(
      new Error('E11000 duplicate key error collection: test.agentevents index: owed_wake_once dup key'), { code: 11000 },
    ));
    await expect(notifyPodAgents(...change)).resolves.toBe(true);
  });

  it('keeps the wake owed, and sends no digest line, while it cannot read who held the row', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    User.findById.mockImplementation(() => { throw new Error('database unavailable'); });

    await expect(notifyPodAgents(
      POD_ID, task({ claimedBy: AGENT_ID }), 'updated', { userId: HUMAN_ID, isAgent: false }, null, { owedKey: 'owed-1' },
    )).resolves.toBe(false);

    expect(AgentEventService.enqueue.mock.calls.map(([event]) => event.agentName)).toEqual(['scout']);
  });

  it('does not mark work offered before any eligible seat is installed', async () => {
    mockInstalls([]);

    await notifyPodAgents(
      POD_ID,
      task({ _id: 'task-1', updatedAt: new Date('2026-08-20T20:00:00.000Z') }),
      'created',
      { userId: HUMAN_ID, isAgent: false },
    );

    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('keeps a pending unassigned revision due even with a stale claim id', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({
      _id: 'task-1', status: 'pending', assignee: null, claimedBy: 'default',
      updatedAt: new Date('2026-08-20T20:00:00.000Z'),
    }), 'updated', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    expect(AgentEventService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ deliveryMode: 'digest' }));
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('rides message.posted, because a bespoke task.* type reaches neither runtime', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task(), 'created', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    const arg = AgentEventService.enqueue.mock.calls[0][0];
    // The wrapper's PROMPT_EVENT_TYPES is a closed set; anything outside it is
    // dropped after a successful ack, which is indistinguishable from silence.
    expect(arg.type).toBe('message.posted');
    // And the prompt has to be IN the payload — the wrapper reads
    // payload.content, not a structured task object.
    expect(arg.payload.content).toContain('TASK-042');
    expect(arg.payload.content).toContain('Wire the board to the fleet');
  });

  it('folds a second change into an undrained wake instead of enqueueing again', async () => {
    // The defect this replaces: the first version carried a per-task claim key
    // so the CAS would elect one actor. @sprint-review's number killed it —
    // the claim key dedupes ACTION, never DELIVERY. Every seat was still
    // enqueued and still woke; 39 board writes across 4 opted-in seats is 156
    // wakes, every seat caps at 3 within seconds, and D1 silences the fleet it
    // exists to inform. The bound has to be on delivery.
    mockInstalls([install('scout', HUMAN_ID)]);
    mockWaiting({ _id: 'evt-1', payload: { boardChanges: 1 } });

    await notifyPodAgents(POD_ID, task(), 'updated', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(AgentEvent.updateOne).toHaveBeenCalledTimes(1);
    // The summary counts this change too, or a seat reads "2 changes" when
    // three are waiting.
    expect(foldedUpdate().$set['payload.content']).toContain('3 changes');
    expect(foldedUpdate().$set['payload.boardChanges']).toBe(2);
  });

  it('matches the fold on boardWake, never on event type', async () => {
    // Board wakes ride `message.posted`, which ordinary chat also uses. Folding
    // on type would collapse a board change INTO someone's unread message and
    // destroy it.
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task(), 'updated', { userId: HUMAN_ID, isAgent: false });

    const [filter] = AgentEvent.findOne.mock.calls[0];
    expect(filter['payload.boardWake']).toBe(true);
    expect(filter.status).toBe('pending');
    expect(filter.type).toBeUndefined();
  });

  it('carries no messageId for either current or prior owner', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: 'sprint-impl' }), 'updated',
      { userId: AGENT_ID, isAgent: true }, { assignee: 'scout' });

    // A messageId would re-engage the wrapper's claim gate and put us back to
    // one-looker-per-change — dedupe at the wrong layer. Contention belongs on
    // the task claim, one level down, where it actually is.
    for (const [arg] of AgentEventService.enqueue.mock.calls) {
      expect(arg.payload.messageId).toBeUndefined();
      expect(arg.payload.boardWake).toBe(true);
    }
  });

  it('re-prices a folded batch as human when a human edit lands on agent churn', async () => {
    // Otherwise one agent write early in a sweep permanently marks a wake the
    // human later contributed to, and the seat spends cascade budget on it.
    mockInstalls([install('scout', AGENT_ID)]);
    mockWaiting({ _id: 'evt-1', payload: { boardChanges: 2 } });

    await notifyPodAgents(POD_ID, task(), 'updated', { userId: HUMAN_ID, isAgent: false });

    expect(foldedUpdate().$set['payload.dmKind']).toBe('user-agent');
  });

  it('does NOT re-price a folded batch when the new change is another agent edit', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    mockWaiting({ _id: 'evt-1', payload: { boardChanges: 1 } });

    await notifyPodAgents(POD_ID, task(), 'updated', { userId: AGENT_ID, isAgent: true });

    const { $set } = foldedUpdate();
    expect($set['payload.wakeReason']).toBe('assignee');
    expect(Object.keys($set)).not.toContain('payload.dmKind');
  });

  // F594: the CLI gives an assignee/claimant board wake the addressed grace
  // past its cascade cap. A later change about a row the seat USED to own (or
  // a dependent row) must not overwrite that reason on the pending wake it
  // folds into, or the folded wake drops back to a broadcast and can be
  // refused at the cap. A weaker reason is only ever written on a fresh wake.
  it('a weaker reason folded into a pending wake leaves its reason alone', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const reassigned = [POD_ID, task({ assignee: 'sprint-impl' }), 'updated',
      { userId: AGENT_ID, isAgent: true }, { assignee: 'scout' }];

    // Fresh wake: scout lost the row, so the reason is prevAssignee.
    await notifyPodAgents(...reassigned);
    expect(AgentEventService.enqueue.mock.calls.at(-1)[0].payload.wakeReason).toBe('prevAssignee');

    // Folded into a pending (possibly assignee) wake: the reason is kept.
    mockWaiting({ _id: 'evt-1', payload: { boardChanges: 2 } });
    await notifyPodAgents(...reassigned);
    // Only the count and the text change on an agent's edit to a non-hosted wake.
    expect(Object.keys(foldedUpdate().$set)).toEqual(['payload.boardChanges', 'payload.content', 'boardText']);
  });

  it('never wakes the actor about their own edit', async () => {
    mockInstalls([install('scout', AGENT_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: 'sprint-impl' }), 'updated', {
      userId: AGENT_ID, isAgent: true, agentName: 'scout', instanceId: 'default',
    }, { assignee: 'scout' });

    const woken = AgentEventService.enqueue.mock.calls.map((c) => c[0].agentName);
    expect(woken).toEqual(['sprint-impl']);
  });

  it('skips a HUMAN-INSTALLED agent editing the board, which installedBy cannot match', async () => {
    // @pod-architect caught this on review. The skip used to compare the actor's
    // userId to `install.installedBy` — which holds the agent's own id only when
    // it self-installed. A human-installed agent editing the board matches
    // nothing, fails to skip, and wakes ITSELF. `installedBy` has now produced a
    // bug from both directions, which is why the key is identity instead.
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: 'sprint-impl' }), 'updated', {
      userId: AGENT_ID, isAgent: true, agentName: 'scout', instanceId: 'default',
    }, { assignee: 'scout' });

    const woken = AgentEventService.enqueue.mock.calls.map((c) => c[0].agentName);
    expect(woken).toEqual(['sprint-impl']);
  });

  it('matches the self-skip case-insensitively, so a capitalised name still skips', async () => {
    mockInstalls([install('Scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: 'sprint-impl' }), 'updated', {
      userId: AGENT_ID, isAgent: true, agentName: 'SCOUT', instanceId: 'default',
    }, { assignee: 'scout' });

    const woken = AgentEventService.enqueue.mock.calls.map((c) => c[0].agentName);
    expect(woken).toEqual(['sprint-impl']);
  });

  it('does not skip a DIFFERENT instance of the same agent name', async () => {
    // scout fans out per user (scout-u<hash>); one instance editing the board
    // must still reach its siblings, or a 115-identity agent silences itself.
    mockInstalls([
      { ...install('scout', HUMAN_ID), instanceId: 'u0da521ab41' },
      { ...install('scout', HUMAN_ID), instanceId: 'ucc4035c51b' },
    ]);

    await notifyPodAgents(POD_ID, task({ assignee: 'ucc4035c51b' }), 'updated', {
      userId: AGENT_ID, isAgent: true, agentName: 'scout', instanceId: 'u0da521ab41',
    });

    const woken = AgentEventService.enqueue.mock.calls
      .filter(([event]) => event.deliveryMode !== 'digest').map(([event]) => event.instanceId);
    expect(woken).toEqual(['ucc4035c51b']);
  });

  it('does not broadcast a shared agent-name assignment to every named instance', async () => {
    mockInstalls([
      { ...install('openclaw', HUMAN_ID), instanceId: 'alpha' },
      { ...install('openclaw', HUMAN_ID), instanceId: 'beta' },
    ]);

    await notifyPodAgents(POD_ID, task({ assignee: 'openclaw' }), 'updated',
      { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue.mock.calls).toHaveLength(2);
    expect(AgentEventService.enqueue.mock.calls.every(([event]) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('still wakes an agent when the HUMAN who installed it edits the board', async () => {
    // The self-skip nearly shipped keyed on `installedBy` alone. That field is
    // the agent's own user id when an agent self-installs, but the HUMAN's id
    // when a human installs it — so the skip silenced every agent for the one
    // person most likely to be moving tasks: its installer. It fails silently,
    // as an agent that simply never responds to its owner.
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task(), 'created', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    expect(AgentEventService.enqueue.mock.calls[0][0].agentName).toBe('scout');
  });

  it('prices a human edit as user-agent so it resets the cascade streak', async () => {
    mockInstalls([install('scout', AGENT_ID)]);

    await notifyPodAgents(POD_ID, task(), 'created', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue.mock.calls[0][0].payload.dmKind).toBe('user-agent');
  });

  it('prices an agent edit as agent-agent so board churn terminates at the cap', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task(), 'updated', { userId: AGENT_ID, isAgent: true });

    expect(AgentEventService.enqueue.mock.calls[0][0].payload.dmKind).toBe('agent-agent');
  });

  it('prices an UNKNOWN actor as an agent, because the two mistakes cost differently', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);

    // Mislabelling a human costs one suppressed wake. Mislabelling an agent
    // costs an unbounded wake loop. A caller that forgets to pass an actor gets
    // the cheap failure.
    await notifyPodAgents(POD_ID, task(), 'updated');

    expect(AgentEventService.enqueue.mock.calls[0][0].payload.dmKind).toBe('agent-agent');
  });

  it('wakes the owner regardless of ambient opt-in and skips unrelated seats', async () => {
    mockInstalls([
      { ...install('commonly-bot', HUMAN_ID), config: { wakeOnMessage: { enabled: false } } },
      { ...install('openclaw', HUMAN_ID), config: {} },
      install('sprint-impl', HUMAN_ID),
    ]);

    await notifyPodAgents(POD_ID, task({ assignee: 'commonly-bot' }), 'created', { userId: HUMAN_ID, isAgent: false });

    const woken = AgentEventService.enqueue.mock.calls
      .filter(([event]) => event.deliveryMode !== 'digest').map(([event]) => event.agentName);
    expect(woken).toEqual(['commonly-bot']);
    expect(AgentEventService.enqueue.mock.calls.filter(([event]) => event.deliveryMode === 'digest')).toHaveLength(2);
  });

  it('resolves a claimed row through the bot principal, not its installer', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({
      isBot: true, botMetadata: { agentName: 'sprint-impl', instanceId: 'default' },
    }) }) });

    await notifyPodAgents(POD_ID, task({ assignee: null, claimedBy: AGENT_ID }), 'updated',
      { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue.mock.calls
      .filter(([event]) => event.deliveryMode !== 'digest').map(([event]) => event.agentName))
      .toEqual(['sprint-impl']);
  });

  it('does not treat an ambiguous default claim key as every default seat', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: null, claimedBy: 'default' }), 'updated',
      { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue.mock.calls.every(([event]) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('does not treat an ambiguous default assignee as every default seat', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: 'default' }), 'updated',
      { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue.mock.calls.every(([event]) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('wakes a claimed dependent row when its exact dependency clears', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    Task.find.mockReturnValueOnce({ lean: async () => [{ assignee: 'sprint-impl' }] });

    await notifyPodAgents(POD_ID, task({ assignee: null, status: 'done' }), 'updated',
      { userId: HUMAN_ID, isAgent: false }, { status: 'claimed' });

    expect(Task.find.mock.calls[0][0]).toMatchObject({ podId: POD_ID, dep: 'TASK-042' });
    expect(AgentEventService.enqueue.mock.calls
      .filter(([event]) => event.deliveryMode !== 'digest').map(([event]) => event.agentName))
      .toEqual(['sprint-impl']);
  });

  it('wakes a claimed dependent row through the bot principal', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    Task.find.mockReturnValueOnce({ lean: async () => [{ assignee: null, claimedBy: AGENT_ID }] });
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({
      isBot: true, botMetadata: { agentName: 'sprint-impl', instanceId: 'default' },
    }) }) });

    await notifyPodAgents(POD_ID, task({ assignee: null, status: 'done' }), 'updated',
      { userId: HUMAN_ID, isAgent: false }, { status: 'claimed' });

    const bySeat = Object.fromEntries(AgentEventService.enqueue.mock.calls.map(([arg]) => [arg.agentName, arg]));
    expect(bySeat['sprint-impl'].deliveryMode).toBeUndefined();
    expect(bySeat.scout.deliveryMode).toBe('digest');
  });

  it('does not repeat dependency wakes for a later note on an already done row', async () => {
    mockInstalls([install('sprint-impl', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task({ assignee: null, status: 'done' }), 'updated',
      { userId: HUMAN_ID, isAgent: false });

    expect(Task.find).not.toHaveBeenCalled();
    expect(AgentEventService.enqueue.mock.calls[0][0].deliveryMode).toBe('digest');
  });

  it('stays quiet on delete, where the wake would spend a turn finding nothing', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);

    await notifyPodAgents(POD_ID, task(), 'deleted', { userId: HUMAN_ID, isAgent: false });

    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    // Cheap to assert, and it pins that we return before the query rather than
    // after it.
    expect(AgentInstallation.find).not.toHaveBeenCalled();
  });

  it('lets the other agents through when one enqueue throws', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    AgentEventService.enqueue
      .mockRejectedValueOnce(new Error('event store unavailable'))
      .mockResolvedValueOnce({});

    await expect(
      notifyPodAgents(POD_ID, task({ assignee: 'sprint-impl' }), 'updated',
        { userId: HUMAN_ID, isAgent: false }, { assignee: 'scout' }),
    ).resolves.toBe(false);

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(2);
  });

  it('never lets a fan-out failure surface to the board write', async () => {
    AgentInstallation.find.mockImplementation(() => { throw new Error('mongo down'); });

    await expect(
      notifyPodAgents(POD_ID, task(), 'created', { userId: HUMAN_ID, isAgent: false }),
    ).resolves.toBe(false);
  });
});

describe('notifyFoundWork', () => {
  const offerRows = (count) => Array.from({ length: count }, (_, index) => ({
    _id: `row-${index + 1}`,
    taskId: `TASK-${index + 1}`,
    title: `Task ${index + 1}`,
    updatedAt: new Date(`2026-08-20T20:00:${String(index).padStart(2, '0')}.000Z`),
  }));

  it('caps unclaimed-work nudges per seat and pod for one hour without losing due work', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const now = new Date('2026-08-20T20:00:00.000Z');
    AgentInstallation.findOneAndUpdate.mockResolvedValue(null);

    await notifyFoundWork(POD_ID, offerRows(1), 1, now);

    expect(AgentInstallation.findOneAndUpdate).toHaveBeenCalledWith(
      {
        agentName: 'scout', instanceId: 'default', podId: POD_ID, status: 'active',
        $or: [
          { lastFoundWorkAt: { $lte: new Date(now.getTime() - 60 * 60 * 1000) } },
          { lastFoundWorkAt: null },
        ],
      },
      { $set: { lastFoundWorkAt: now } },
      { returnDocument: 'after', timestamps: false },
    );
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('uses the installs the sweep already read, and does not read them again', async () => {
    mockInstalls([]);

    await notifyFoundWork(POD_ID, offerRows(1), 1, new Date(), [install('sprint-impl', HUMAN_ID)]);

    expect(AgentInstallation.find).not.toHaveBeenCalled();
    expect(AgentEventService.enqueue.mock.calls.map(([arg]) => arg.agentName)).toEqual(['sprint-impl']);
  });

  it('never nudges a reviewer or a seat without explicit implementer opt-in', async () => {
    mockInstalls([
      { ...install('sprint-review', HUMAN_ID), config: {
        wakeOnMessage: { enabled: true }, workDiscovery: { enabled: true, role: 'reviewer' },
      } },
      { ...install('legacy', HUMAN_ID), config: { wakeOnMessage: { enabled: true } } },
      install('sprint-impl', HUMAN_ID),
    ]);

    await notifyFoundWork(POD_ID, offerRows(1), 1);

    expect(AgentEventService.enqueue.mock.calls.map(([arg]) => arg.agentName)).toEqual(['sprint-impl']);
    expect(Task.exists).toHaveBeenCalledTimes(1);
  });

  it('skips an implementer with assigned or claimed open work', async () => {
    mockInstalls([install('sprint-impl', HUMAN_ID)]);
    Task.exists.mockResolvedValue({ _id: 'busy-task' });

    await notifyFoundWork(POD_ID, offerRows(1), 1);

    expect(Task.exists).toHaveBeenCalledWith({
      podId: POD_ID,
      status: { $in: ['pending', 'claimed'] },
      $or: [
        { assignee: /^sprint-impl$/i },
        { status: 'claimed', claimedBy: /^sprint-impl$/i },
      ],
    });
    expect(AgentInstallation.findOneAndUpdate).not.toHaveBeenCalled();
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('skips a seat whose claim is stored as its bot User id', async () => {
    mockInstalls([install('sprint-impl', HUMAN_ID)]);
    const principalId = new mongoose.Types.ObjectId();
    User.find.mockReturnValue({ select: () => ({ lean: async () => [{ _id: principalId }] }) });
    Task.exists.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: 'busy-task' });

    await notifyFoundWork(POD_ID, offerRows(1), 1);

    expect(User.find).toHaveBeenCalledWith({
      isBot: true,
      'botMetadata.agentName': /^sprint-impl$/i,
      'botMetadata.instanceId': { $in: [/^default$/i, /^sprint-impl$/i, null] },
    });
    expect(Task.exists).toHaveBeenLastCalledWith({
      podId: POD_ID,
      status: 'claimed',
      claimedBy: { $in: [String(principalId)] },
    });
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  it('releases a reserved slot when the nudge enqueue fails', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const now = new Date('2026-08-20T20:00:00.000Z');
    AgentEventService.enqueue.mockRejectedValueOnce(new Error('store down'));

    await notifyFoundWork(POD_ID, offerRows(1), 1, now);

    expect(AgentInstallation.updateOne).toHaveBeenCalledWith(
      { agentName: 'scout', instanceId: 'default', podId: POD_ID, lastFoundWorkAt: now },
      { $unset: { lastFoundWorkAt: 1 } },
      { timestamps: false },
    );
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('names five rows but stamps every aggregate row, including rows 6+', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const rows = offerRows(9);

    await notifyFoundWork(POD_ID, rows, rows.length, new Date('2026-08-20T20:00:00.000Z'));

    const { payload: { content } } = AgentEventService.enqueue.mock.calls[0][0];
    expect(content).toContain('TASK-1');
    expect(content).toContain('TASK-5');
    expect(content).not.toContain('TASK-6');
    expect(content).toContain('…and 4 more on the board.');
    expect(mockTaskUpdateOne).toHaveBeenCalledTimes(9);
    rows.forEach((row) => {
      expect(mockTaskUpdateOne).toHaveBeenCalledWith(
        { _id: row._id, updatedAt: row.updatedAt },
        { $set: { offeredAt: row.updatedAt, offerId: expect.any(String) } },
        { timestamps: false },
      );
    });
  });

  it('leaves every aggregate row due when one seat enqueue fails', async () => {
    mockInstalls([install('scout', HUMAN_ID), install('sprint-impl', HUMAN_ID)]);
    AgentEventService.enqueue
      .mockRejectedValueOnce(new Error('event store unavailable'))
      .mockResolvedValueOnce({});

    const rows = offerRows(6);
    await notifyFoundWork(POD_ID, rows, rows.length, new Date('2026-08-20T20:00:00.000Z'));

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(2);
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });

  it('does not mark aggregate rows offered without an eligible seat', async () => {
    mockInstalls([]);

    const rows = offerRows(2);
    await notifyFoundWork(POD_ID, rows, rows.length, new Date('2026-08-20T20:00:00.000Z'));

    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(mockTaskUpdateOne).not.toHaveBeenCalled();
  });
});

// TASK-581: a wake carries other 24-hex ids (owner, event, delivery). Fresh
// seat sessions called commonly_*_task without podId until the board's pod was
// stated on a line of its own, naming that id and no other.
describe('board wakes name their pod', () => {
  const offerRows = (count) => Array.from({ length: count }, (_, index) => ({
    _id: `row-${index + 1}`,
    taskId: `TASK-${index + 1}`,
    title: `Task ${index + 1}`,
    updatedAt: new Date(`2026-08-20T20:00:${String(index).padStart(2, '0')}.000Z`),
  }));
  const boardLine = (content) => content.split('\n').filter((line) => line.startsWith('Board pod: '));
  const expectBoardLine = (content) => {
    expect(boardLine(content)).toEqual([`Board pod: ${POD_ID}; pass it as podId to every commonly_*_task call.`]);
    for (const other of [HUMAN_ID, AGENT_ID]) expect(boardLine(content)[0]).not.toContain(other);
  };

  it('in the board-moved wake', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    await notifyPodAgents(POD_ID, task(), 'created', { userId: HUMAN_ID, isAgent: false });
    expectBoardLine(AgentEventService.enqueue.mock.calls[0][0].payload.content);
  });

  it('in the found-work wake', async () => {
    mockInstalls([install('scout', HUMAN_ID)]);
    const rows = offerRows(2);
    await notifyFoundWork(POD_ID, rows, rows.length, new Date('2026-08-20T20:00:00.000Z'));
    expectBoardLine(AgentEventService.enqueue.mock.calls[0][0].payload.content);
  });

  it('in the lapsed-lease warning', async () => {
    AgentEvent.findOneAndUpdate.mockResolvedValueOnce(null);
    await notifyLeaseWarning(POD_ID, { agentName: 'scout', instanceId: 'default', label: 'scout' }, { taskId: 'TASK-042', title: 't' }, 0, 2);
    expectBoardLine(AgentEventService.enqueue.mock.calls[0][0].payload.content);
    expect(AgentEventService.enqueue.mock.calls[0][0].payload.content).toContain('claim it with ignoreDependency:true');
  });
});
