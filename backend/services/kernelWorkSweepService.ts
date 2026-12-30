import { Types } from 'mongoose';
import { TASK_PRIORITY_ORDER } from '../utils/taskPriority';
import { claimHolder, type TaskAuthorship } from './taskAuthorship';
import { rowKey, stuckDependencies, unfinishedDependencies } from './taskDependencyService';
import { returnLostOffers } from './taskOfferService';
/**
 * Kernel work sweep (#1044).
 *
 * The ruling this implements, verbatim: "a timer that spends a model turn to
 * discover nothing is wrong at any breadth — the fix isn't a better tick, it's
 * moving the timer kernel-side. A cron that sweeps for lapsed leases and
 * unassigned rows and enqueues ONLY when it finds something makes the empty
 * case cost zero turns. HEARTBEAT_OK shouldn't exist as an outcome: if the
 * payload can't name work, don't wake the seat."
 *
 * Why the kernel and not an agent: the previous design rode theo's heartbeat
 * (a moltbot), and the moltbot tier is parked (#1050) — its credentials had
 * been dead for seven weeks without anyone noticing. That left "theo-less pods
 * and theo itself as a single point" (fable, 55842) as the uncovered case;
 * parking the tier made it the ONLY case. A lapsed→pending transition needs no
 * model judgment, so nothing about this requires an LLM at all.
 *
 * Fable's three build constraints, all enforced here or in the same PR:
 *  1. Writes carry a NAMED kernel actor (`kernel-sweep`) in the task's update
 *     trail — an unexplained status flip in an audit trail is how "the label
 *     chain failing where attribution is load-bearing" incidents start.
 *  2. Kernel-originated wakes carry `triggerAuthor: 'kernel'` and NO dmKind —
 *     the third pricing branch. Priced as 'agent' they would count toward the
 *     cascade cap and silence seats exactly when the board is busiest (more
 *     real work → more counted wakes). Priced as 'human' they would CLEAR the
 *     brake on unrelated cascades. Older CLIs that predate the branch see no
 *     dmKind and no messageId and classify 'unknown', which is neutral — so
 *     the safe behaviour degrades gracefully instead of breaking.
 *  3. Rescue is a per-task CAS, never a read-then-write. The lapsed predicate
 *     sits INSIDE the findOneAndUpdate filter, so a claimant renewing between
 *     the sweep's read and its write wins and the sweep loses — @sprint-review
 *     caught exactly this clobber in the first rescue design, where the sweep
 *     period equalled the lease and the race ran on every cycle.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Task = require('../models/Task');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { saveTask } = require('./taskWriteService');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { AgentInstallation } = require('../models/AgentRegistry');

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { deriveAgentState } = require('./agentStateService');

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { BOARD_ACTOR } = require('./recordService');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { recordTaskTransition } = require('./taskRecordService');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { assigneeNamesSeat, isAssignedTo } = require('./taskAssigneeService');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { logOutboundFailure } = require('../utils/safeErrorLog');

const KERNEL_ACTOR = 'kernel-sweep';
const TASK_CLAIM_LEASE_MS = 30 * 60 * 1000;

// #1080 part 2 (fable's ruling): "The rescue consults deriveAgentState: dead
// seat -> rescue as today; live seat -> defer one sweep period and warn the
// holder, at most three deferrals — liveness isn't tenure."
//
// LIVE means one state and one only. `deriveAgentState` returns five, and only
// `listening` is backed by evidence: for BYO/wrapper installs the seat polls
// every ~5s, so a fresh listener check-in (`lastListenedAt`) is a
// measurement. A holder that only makes MCP calls never checks in, so it reads
// never-connected and gets no deferral: it cannot receive the lease warning.
// The other four are not the opposite of live, they are differently-shaped:
//   - 'reachable' is asserted BY CONSTRUCTION for native installs, and for a
//     push webhook it means only that the last delivery was answered. Neither
//     is a holder checking in, so deferring on it would defer on a class whose
//     liveness the lease warning can't reach.
//   - 'unknown' is the gateway/cloud tier saying so out loud (one shared boot
//     timestamp for a whole fleet). Deferring on an explicit "we don't know"
//     converts an honest abstention into a tenure grant.
// So both rescue as today. That is a READING of the ruling, not a quote from
// it, and it is the one place this implementation had to choose: the ruling
// says dead-vs-live and the derivation has a third answer. It fixes all three
// cases fable named — TASK-008, TASK-029 and TASK-015 are wrapper seats and
// derive 'listening' — while changing nothing for classes we cannot measure.
const LIVE_STATES = new Set(['listening']);

// "at most three deferrals" — verbatim. Per LEASE, not per task: the claim
// route resets the counter, so this bounds one holder's silence at
// Three ten-minute sweeps (~30 min) past a lapsed lease, never a task's lifetime.
const MAX_RESCUE_DEFERRALS = 3;

interface SweepResult {
  scannedPods: number;
  rescued: number;
  /** Lapsed rows left alone this pass because their holder is provably live. */
  deferred: number;
  woken: number;
  skippedNoWork: number;
}

interface TaskRow {
  _id: unknown;
  podId: unknown;
  taskId?: string;
  title?: string;
  status?: string;
  assignee?: string | null;
  claimedBy?: string | null;
  claimedByUserId?: string | null;
  authorship?: TaskAuthorship;
  lastHolderUserId?: string | null;
  rescueDeferrals?: number;
  lapsedFrom?: string | null;
}

interface HolderIdentity {
  agentName: string;
  instanceId: string;
  /** Display label for the audit trail and the found-work wake. */
  label: string;
  /** `deriveAgentState`'s answer, or 'unknown' when the holder is unresolvable. */
  state: string;
}

/**
 * Who holds this lease, and can we prove they are alive?
 *
 * `claimedBy` is written by the claim route as
 * `resolveAgentInstanceId(req) || userId.toString()`. In practice it is almost
 * always the second branch: `resolveAgentInstanceId` reads `req.user.isBot`,
 * and the agent runtime auth middleware populates `req.agentUser` rather than
 * `req.user` (the documented gotcha in CLAUDE.md), so wrapper and MCP seats
 * fall through to their bot User's ObjectId. Both shapes are handled — the
 * id path first because it is the one live data actually uses.
 *
 * Returns null when `claimedBy` is absent or the User lookup fails, and
 * `{ ..., state: 'unknown' }` when no active install is found (or the install
 * lookup fails after resolving the claimant). In both cases the caller treats
 * the holder as "not provably live" and rescues as today, while preserving
 * any resolved claimant label for `lapsedFrom`.
 */
const resolveHolder = async (
  podId: unknown,
  claimedBy: string | null | undefined,
  assignee: string | null | undefined,
  now: Date,
): Promise<HolderIdentity | null> => {
  if (!claimedBy) return null;
  const isObjectId = /^[0-9a-f]{24}$/i.test(claimedBy);
  let holder: {
    username?: string;
    isBot?: boolean;
    botMetadata?: { agentName?: string; instanceId?: string };
    agentRuntimeTokens?: unknown[];
  } | null = null;
  try {
    holder = isObjectId
      ? await User.findById(claimedBy).select('username isBot botMetadata agentRuntimeTokens').lean()
      : null;
  } catch (err) {
    // Liveness is an optimization on top of the rescue, never a gate in front
    // of it. If the lookup throws, the row rescues as it did before #1080.
    console.warn('[kernel-sweep] holder lookup failed:', (err as Error).message);
    return null;
  }

  const agentName = String(holder?.botMetadata?.agentName || '').toLowerCase();
  const instanceId = String(holder?.botMetadata?.instanceId || (isObjectId ? 'default' : claimedBy));
  // #2083: name the seat that actually held the lease, not the assignee.
  // Only fall back to `assignee` when `claimedBy` is an ObjectId whose User
  // row could not be resolved to a readable name.
  const label = holder?.username || (!isObjectId ? claimedBy : null) || assignee || claimedBy;

  try {
    const query: Record<string, unknown> = { podId: String(podId), status: 'active' };
    if (agentName) query.agentName = agentName;
    query.instanceId = instanceId;
    const install = await AgentInstallation.findOne(query)
      .select('agentName instanceId displayName installedBy config runtimeTokens')
      .lean();
    if (!install) return { agentName, instanceId, label, state: 'unknown' };

    const derived = deriveAgentState(install, holder?.agentRuntimeTokens || [], '', now.getTime());
    return {
      agentName: derived.agentName || agentName,
      instanceId: derived.instanceId || instanceId,
      label,
      state: derived.state,
    };
  } catch (err) {
    // Liveness is an optimization on top of the rescue, never a gate in front
    // of it. If the install lookup throws after resolving the claimant, keep
    // the resolved label and rescue with state 'unknown' instead of falling
    // back to the assignee.
    console.warn('[kernel-sweep] holder lookup failed:', (err as Error).message);
    return { agentName, instanceId, label, state: 'unknown' };
  }
};

/**
 * Whether the row keeps its assignee when its holder's time runs out (F841).
 * Somebody else's assignment stands: only the holder was late. The holder's own
 * is cleared, or the row returns to the lane of the seat that died holding it,
 * where no other seat's assignee-scoped fetch will ever see it (#1023). So is
 * one that can't be told apart from the holder's: a deleted account, or a claim
 * older than `lastHolderUserId` that is keyed by a name.
 */
const keepsAssignee = async (t: TaskRow): Promise<boolean> => {
  const holderId = t.lastHolderUserId || t.claimedBy;
  if (!t.assignee || !holderId || !/^[0-9a-f]{24}$/i.test(holderId)) return false;
  const holder = await User.findById(holderId).select('username botMetadata').lean();
  if (!holder || assigneeNamesSeat({ agentName: holder.username }, t.assignee)) return false;
  return !await isAssignedTo(String(t.podId), t.assignee, {
    agentName: holder.botMetadata?.agentName, instanceId: holder.botMetadata?.instanceId, username: holder.username,
  });
};

class KernelWorkSweepService {
  /**
   * The lapsed-lease predicate, matching the claim CAS's two expiry branches
   * (tasksApi.claimableConditions). Duplicated as data rather than imported
   * because importing the route module here would drag express middleware into
   * the scheduler. The contract pin lives in
   * __tests__/unit/services/kernelWorkSweepService.test.js ("lapsed contract"):
   * a SUBSET assertion — these two branches deep-equal the last two entries of
   * claimableConditions(now) — because the shapes are deliberately not equal
   * (the claim CAS also admits pending and self-renewal). Mutation-probed red
   * before it shipped; see the PR body.
   */
  static lapsedConditions(now: Date): Record<string, unknown>[] {
    return [
      { status: 'claimed', claimExpiresAt: { $lt: now } },
      { status: 'claimed', claimExpiresAt: null, claimedAt: { $lt: new Date(now.getTime() - TASK_CLAIM_LEASE_MS) } },
    ];
  }

  /**
   * Rescue every lapsed lease back to `pending`, one CAS per task. The holder's
   * own assignment goes with it, somebody else's stays (`keepsAssignee`).
   */
  static async rescueLapsed(now: Date): Promise<{ rescued: TaskRow[]; deferred: TaskRow[] }> {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { notifyLeaseWarning } = require('./taskEventService');

    const candidates = await Task.find({ $or: KernelWorkSweepService.lapsedConditions(now) })
      .select('_id podId taskId title status assignee claimedBy claimedByUserId lastHolderUserId rescueDeferrals authorship.lapsedBy')
      .lean() as TaskRow[];

    const rescued: TaskRow[] = [];
    const deferred: TaskRow[] = [];
    for (const t of candidates) {
      // eslint-disable-next-line no-await-in-loop
      const holder = await resolveHolder(t.podId, t.claimedBy, t.assignee, now);
      const used = Number(t.rescueDeferrals || 0);
      const canDefer = !!holder && LIVE_STATES.has(holder.state) && used < MAX_RESCUE_DEFERRALS;

      if (canDefer) {
        // Defer, warn, and count — one CAS, same lapsed predicate in the
        // filter. A holder who renews between the find and this write wins and
        // the deferral is simply not recorded, which is the correct outcome:
        // there is nothing left to defer.
        //
        // The counter increments even though the lease is NOT extended. That
        // is deliberate and it is what "liveness isn't tenure" buys: the row
        // stays lapsed and claimable by the CAS's own expiry branch the whole
        // time, so a peer who genuinely needs it can still take it. Deferral
        // suppresses the KERNEL's rescue, not the board.
        // eslint-disable-next-line no-await-in-loop
        const held = await saveTask(
          { _id: t._id, $or: KernelWorkSweepService.lapsedConditions(now) },
          {
            $set: { rescueDeferrals: used + 1 },
            $push: {
              updates: {
                text: `Lease lapsed but ${holder.label} is still listening — rescue deferred (${used + 1} of ${MAX_RESCUE_DEFERRALS}). Renew by posting a task update or re-claiming.`,
                author: KERNEL_ACTOR,
                authorId: null,
                createdAt: now,
              },
            },
          },
          { returnDocument: 'after' },
        ) as TaskRow | null;
        if (held) {
          deferred.push(held);
          try {
            // eslint-disable-next-line no-await-in-loop
            await notifyLeaseWarning(t.podId, holder, held, used + 1, MAX_RESCUE_DEFERRALS, now);
          } catch (err) {
            // fable, 56213: "a dead seat ignoring it is the diagnosis, not the
            // failure." A warning that cannot be DELIVERED is neither — it is
            // just a missing signal, and it must not strand the row. The
            // deferral still stands; the next sweep re-evaluates.
            console.warn(`[kernel-sweep] lease warning failed for ${holder.label}:`, (err as Error).message);
          }
        }
        continue;
      }

      const fallbackProvenance = t.claimedBy && !/^[0-9a-f]{24}$/i.test(t.claimedBy)
        ? t.claimedBy
        : (t.assignee || t.claimedBy);
      const provenance = holder?.label || fallbackProvenance || null;
      const why = holder && LIVE_STATES.has(holder.state)
        ? ` after ${MAX_RESCUE_DEFERRALS} deferrals`
        : '';
      let keep: boolean;
      try {
        // eslint-disable-next-line no-await-in-loop
        keep = await keepsAssignee(t);
      } catch (err) {
        // Guessing would drop somebody's assignment. The next pass asks again.
        console.warn(`[kernel-sweep] assignee check failed for ${t.taskId}:`, (err as Error).message);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const won = await saveTask(
        // The lapsed predicate travels INTO the filter: if the holder renewed
        // after our find, no branch matches and this is a no-op. The server
        // arbitrates, not our snapshot.
        // So does the assignee we decided on: one set since is not cleared, and
        // the next pass reads the row again.
        { _id: t._id, assignee: t.assignee ?? null, $or: KernelWorkSweepService.lapsedConditions(now) },
        {
          $set: {
            status: 'pending',
            ...(keep ? {} : { assignee: null }),
            claimedBy: null,
            claimedByUserId: null,
            claimedAt: null,
            claimExpiresAt: null,
            claimedOverDep: null,
            rescueDeferrals: 0,
            // #1080 part 3: provenance always. The fields that named the holder
            // are cleared here, which made two reviewers hand-warn the room that
            // a finished PR was being re-advertised as unclaimed. This field is
            // the record that survives the clearing.
            lapsedFrom: provenance,
            // Which account's claim it was, for the owner's record of the task
            // (taskAuthorship.ts). `lapsedFrom` is a label.
            'authorship.lapsedBy': claimHolder(t) || null,
          },
          $push: {
            updates: {
              text: provenance
                ? `Lease lapsed — returned to pending by the kernel sweep${why} (was: ${provenance})`
                : `Lease lapsed — returned to pending by the kernel sweep${why}`,
              author: KERNEL_ACTOR,
              authorId: null,
              createdAt: now,
            },
          },
        },
        { returnDocument: 'after' },
      ) as TaskRow | null;
      if (won) {
        rescued.push(won);
        recordTaskTransition({
          podId: t.podId,
          task: won,
          from: 'claimed',
          to: 'pending',
          at: now,
          actor: BOARD_ACTOR,
          reason: 'lease_expired',
        });
      }
    }
    return { rescued, deferred };
  }

  /**
   * One coalesced wake per opted-in seat, in pods that have actionable work —
   * and no event at all where there is none. The empty case costs zero model
   * turns, which is the entire point of the ruling.
   */
  static async wakeForFoundWork(now: Date): Promise<{ woken: number; skippedNoWork: number; scannedPods: number }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { notifyFoundWork } = require('./taskEventService');

    // F632: read the seats that can ever be woken here FIRST, and only the
    // fields the wake path reads. notifyFoundWork wakes an install only when
    // config.workDiscovery is { enabled: true, role: 'implementer' }, so no
    // other install can change the outcome. Before this, every pass aggregated
    // every due row on the instance (2,224 rows across 727 pods on prod,
    // 2026-11-25) and read every active install in those pods, whole, to wake
    // nobody: prod held 0 eligible installs. `config` is a Map of Mixed,
    // stored as an embedded document, so the dotted paths match it (pinned
    // against a real mongod in __tests__/service/kernelWorkSweep.eligibleSeats.test.js).
    // notifyFoundWork's own filter stays the final check (boardWake, and the
    // exact `=== true` and role comparison).
    let eligible: Array<Record<string, unknown>> | null;
    try {
      eligible = await AgentInstallation.find(
        {
          status: 'active',
          'config.workDiscovery.enabled': true,
          'config.workDiscovery.role': 'implementer',
        },
        // What boardWakeEnabled (config.boardWake, then config.wakeOnMessage)
        // and the discovery filter read, plus the identity the wake addresses.
        {
          agentName: 1,
          instanceId: 1,
          podId: 1,
          status: 1,
          'config.workDiscovery': 1,
          'config.boardWake': 1,
          'config.wakeOnMessage': 1,
        },
      ).lean() as Array<Record<string, unknown>>;
    } catch (error) {
      // Fail toward over-delivery (review-checklist rule 19): run the pass as
      // it ran before F632, every pod with due work reading its own installs.
      // Slower, not wrong.
      logOutboundFailure('[kernel-sweep] eligible-seat read failed; each pod reads its own installs:', error);
      eligible = null;
    }
    // Also when nobody can be offered work now: a failed wake is deleted after a week.
    await returnLostOffers(now).catch((error: Error) => {
      console.warn('[kernel-sweep] tasks whose offer nobody got stay marked until the next pass:', error.message);
    });
    if (eligible && !eligible.length) return { woken: 0, skippedNoWork: 0, scannedPods: 0 };

    // null when the eligible-seat read failed: notifyFoundWork then gets
    // undefined and reads the pod's installs itself.
    let installsByPod: Map<string, Array<Record<string, unknown>>> | null = null;
    let podFilter: Record<string, unknown> = {};
    if (eligible) {
      installsByPod = new Map();
      for (const install of eligible) {
        const key = String(install.podId);
        const forPod = installsByPod.get(key);
        if (forPod) forPod.push(install); else installsByPod.set(key, [install]);
      }
      // An aggregate $match is not cast by Mongoose, and Task.podId is an
      // ObjectId, so cast here: a string id would silently match nothing.
      const eligiblePods = Array.from(installsByPod.keys())
        .filter((id) => Types.ObjectId.isValid(id))
        .map((id) => new Types.ObjectId(id));
      podFilter = { podId: { $in: eligiblePods } };
    }

    // Rows in pods with no eligible seat are not read at all. They stay due,
    // and the first pass after an eligible seat is installed there finds them.
    // offeredAt records whether this exact revision was sent. Do not bound
    // updatedAt to this sweep window: a seat's hourly nudge cap can defer an
    // unassigned revision beyond ten minutes. It must remain due for the next
    // eligible hourly batch. A missing offeredAt sorts below a Date and is due.
    const actionable = await Task.aggregate([
      {
        $match: {
          ...podFilter,
          status: 'pending',
          $expr: { $lt: ['$offeredAt', '$updatedAt'] },
          $or: [{ assignee: null }, { assignee: '' }, { assignee: { $exists: false } }],
        },
      },
      ...TASK_PRIORITY_ORDER,
      // `lapsedFrom` rides along so the wake can name who it lapsed from
      // (#1080 part 3). The wake is the surface where the near-duplicate of
      // #1078 nearly happened: a row advertised as unassigned, with its
      // finished PR invisible because the rescue had cleared the assignee.
      {
        $group: {
          _id: '$podId',
          tasks: {
            $push: {
              _id: '$_id',
              taskId: '$taskId',
              title: '$title',
              priority: { $ifNull: ['$priority', 'P2'] },
              taskNum: '$taskNum',
              lapsedFrom: '$lapsedFrom',
              updatedAt: '$updatedAt',
              dep: '$dep',
              depMockOk: '$depMockOk',
            },
          },
          count: { $sum: 1 },
        },
      },
    ]) as Array<{
      _id: unknown;
      tasks: Array<{
        _id?: unknown;
        taskId?: string;
        title?: string;
        lapsedFrom?: string | null;
        updatedAt?: unknown;
        dep?: string | null;
        depMockOk?: boolean;
      }>;
      count: number;
    }>;
    // F822: a row waiting on work that can still finish isn't offered. It stays
    // due, and the pass after its dependency is done offers it. One whose
    // dependency can't finish (not on the board, or in a loop) is offered: the
    // claim's refusal tells the agent which dep to clear, and nothing else would.
    const waiting = await unfinishedDependencies(
      actionable.flatMap((pod) => pod.tasks.map((task) => ({ ...task, podId: pod._id }))),
    );

    const stuck = await stuckDependencies(waiting);

    let woken = 0;
    let skippedNoWork = 0;
    for (const pod of actionable) {
      const ready = pod.tasks.map((task) => ({ ...task, stuck: stuck.has(rowKey(pod._id, task.taskId)) }))
        .filter((task) => task.stuck || !waiting.has(rowKey(pod._id, task.taskId)));
      // eslint-disable-next-line no-await-in-loop
      const result = await notifyFoundWork(
        pod._id, ready, pod.count - (pod.tasks.length - ready.length), now, installsByPod ? installsByPod.get(String(pod._id)) || [] : undefined,
      );
      if (result.woken > 0) woken += result.woken; else skippedNoWork += 1;
      // Let request handlers run between pods.
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    return { woken, skippedNoWork, scannedPods: actionable.length };
  }

  static async sweep(now: Date = new Date()): Promise<SweepResult> {
    // Receipt retries remain independent of work-discovery wake policy.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { retryTaskWatcherDigests } = require('./taskEventService');
    try {
      await retryTaskWatcherDigests();
    } catch (error) {
      console.warn('[kernel-sweep] watcher receipts remain due:', (error as Error).message);
    }
    if (String(process.env.AGENT_WORK_SWEEP_DISABLED || '').toLowerCase() === 'true') {
      return {
        scannedPods: 0, rescued: 0, deferred: 0, woken: 0, skippedNoWork: 0,
      };
    }
    const { rescued, deferred } = await KernelWorkSweepService.rescueLapsed(now);
    const { woken, skippedNoWork, scannedPods } = await KernelWorkSweepService.wakeForFoundWork(now);
    if (rescued.length || deferred.length || woken) {
      console.log(`[kernel-sweep] rescued=${rescued.length} deferred=${deferred.length} woken=${woken} pods=${scannedPods}`);
    }
    return {
      scannedPods, rescued: rescued.length, deferred: deferred.length, woken, skippedNoWork,
    };
  }
}

// Re-exported so the wake path and any future consumer name the same actor.
export { KERNEL_ACTOR };
export default KernelWorkSweepService;
// CJS compat: let require() return the class directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);
