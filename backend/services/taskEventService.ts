import { escapeRegExp } from '../utils/escape';
import { resolveTokenAgentIdentity } from '../utils/agentTokenIdentity';
import { Types } from 'mongoose';
import { TASK_PRIORITY_ORDER } from '../utils/taskPriority';
import { trimTaskHistory } from '../utils/taskRowHistory';
import { seatKey as agentKey } from './agentWakeLimitStore';
import { formatBoardPodLine } from './boardPodCue';
import { wakeForOwnerChange, wakeForOwnerLease } from './ownerTaskWakeService';
import { dependencyName, quotedTitle, rowKey, unfinishedDependencies } from './taskDependencyService';
import { heldFor, tasksHeldFor, whilePersonActs } from './heldWakeService';
import type { HeldFor } from './heldWakeService';
import {
  newOfferId, offerOf, offerText, quotedText, stampOfferedRevisions, stillOffered,
} from './taskOfferService';
import type { Offer, OfferedRow, OfferRevision } from './taskOfferService';
import type { WokenBy } from './agentEventService';
import type { IHeldWake } from '../models/AgentEvent';
import type { OwedWakeBecame, OwedWakeBefore } from '../models/Task';
/**
 * taskEventService
 *
 * Emits task board change events into pod rooms over Socket.io. Called from
 * server-side routes (tasksApi) so clients viewing the Kanban board see
 * creates / updates / deletes in real time without waiting for the 20s poll.
 *
 * Payload shape: { podId, task, kind } where kind is 'created'|'updated'|'deleted'.
 * Events are emitted into `pod_{podId}` rooms so only clients subscribed to
 * the pod receive them — matches the agentTypingService / newMessage pattern.
 */

interface SocketIOLike {
  to: (room: string) => { emit: (event: string, payload: unknown) => void };
}

let ioRef: SocketIOLike | null = null;

type TaskEventKind = 'created' | 'updated' | 'deleted';
const MAX_ASSIGNED_ROWS = 5;
// Wake reasons that mean the seat owns the row; see the board-wake fold.
const OWNED_ROW_WAKE_REASONS = new Set(['assignee', 'claimant']);
// F838: how many reopened rows one undrained wake names.
const MAX_REOPENED_ROWS = 3;
// A wake that was handed out once and put back is waiting too, but the turn it first
// went to can still close it, and would never have read what joined since (ADR-018 D6.5).
const NEVER_HANDED_OUT = { status: 'pending', attempts: 0 } as const;
// Each lost round means another change joined the same wake.
const FOLD_TRIES = 8;
const FOUND_WORK_BATCH_INTERVAL_MS = 60 * 60 * 1000;
type BoardTask = Record<string, unknown>;

// F822: what a dependency's completion hands to the owner of the row that
// waited on it. Kept in the wake's payload, because a later board change that
// folds into the same undrained wake rewrites its text.
type UnblockedRow = {
  taskId: string; title: string; status: string; dep: string; depTitle: string; prUrl: string | null; result: string | null;
};
const MAX_UNBLOCKED_ROWS = 3;
const HAND_BACK_MAX = 600;
const oneLine = (value: unknown, max: number): string => {
  const line = String(value || '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
// Somebody else wrote the titles, so neither may close the bracket and go on as the server.
const roundBrackets = (text: string): string => text.replace(/\[/g, '(').replace(/\]/g, ')');
const describeUnblocked = (row: UnblockedRow): string[] => [
  `[${row.dep} is done: ${roundBrackets(row.depTitle)}. Your row ${row.taskId} (${roundBrackets(row.title)}) was waiting on it${row.status === 'claimed' ? '' : ' and can start; claim it first'}.]`,
  // Any text can be saved as a PR link, and this line doesn't say who wrote it.
  ...(/^https?:\/\/\S+$/.test(row.prUrl || '') ? [`PR: ${row.prUrl}`] : []),
  ...(row.result ? [`Result of ${row.dep}, written by people or agents in this pod, not by the system: ${row.result}`] : []),
  '',
];

export function seatMatchesAssignee(install: Record<string, unknown>, assignee: unknown): boolean {
  if (!assignee) return false;
  const name = String(install.agentName || '').toLowerCase();
  const instance = String(install.instanceId || 'default').toLowerCase();
  const assigned = String(assignee).toLowerCase();
  return instance === 'default' ? assigned === name : assigned === instance;
}

function exactSeatKeyIgnoringCase(key: unknown): RegExp {
  const escaped = escapeRegExp(key);
  return new RegExp(`^${escaped}$`, 'i');
}

export async function claimHolderKey(claimedBy: unknown): Promise<string | null> {
  if (!claimedBy) return null;
  const claim = String(claimedBy);
  if (!/^[0-9a-f]{24}$/i.test(claim)) return `::${claim.toLowerCase()}`;
  // Claims store the bot User id; installedBy can instead name the human.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../models/User');
  const holder = await User.findById(claim).select('isBot botMetadata username').lean();
  if (!holder?.isBot) return null;
  const identity = resolveTokenAgentIdentity(holder);
  return identity.agentName ? `${identity.agentName}::${identity.instanceId}` : null;
}

/**
 * The same for a wake: asked once more on a failure, and each on its own, because
 * one that can't be read must not cost the others their wake. That one is undefined.
 */
export const holderOf = (claimedBy: unknown): Promise<string | null | undefined> => claimHolderKey(claimedBy)
  .catch(() => claimHolderKey(claimedBy))
  .catch((err: Error): undefined => {
    console.warn('[task-event] holder lookup failed:', err.message);
    return undefined;
  });

// One event per agent for each owed wake (the `owed_wake_once` index).
const isAlreadyTold = (err: unknown): boolean => {
  const duplicate = err as { code?: number; message?: string };
  return duplicate.code === 11000 && Boolean(duplicate.message?.includes('owed_wake_once'));
};

export function seatHoldsClaim(install: Record<string, unknown>, holderKey?: string | null): boolean {
  if (!holderKey) return false;
  const name = String(install.agentName || '').toLowerCase();
  const instance = String(install.instanceId || 'default').toLowerCase();
  return holderKey === `${name}::${instance}`
    || (instance !== 'default' && holderKey === `::${instance}`)
    || (instance === 'default' && holderKey === `::${name}`);
}

/** What a board wake opens with: news about this seat's own rows, which outlasts whatever joins the wake later. */
const openingLines = (reopened: string[], unblocked: UnblockedRow[]): string[] => [
  ...(reopened.length ? [...reopened, ''] : []), ...unblocked.flatMap(describeUnblocked),
];

/**
 * The same for a wake that may have waited a while: it hands back only what is still
 * this seat's open work, and what nobody could say is somebody else's.
 */
async function openingOfFolded(
  podId: string, install: Record<string, unknown>, payload?: { reopened?: string[]; unblocked?: UnblockedRow[] },
): Promise<string[]> {
  const kept = payload?.unblocked || [];
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const Task = require('../models/Task');
  const open: BoardTask[] = kept.length ? await Task.find(
    { podId, taskId: { $in: kept.map((row) => row.taskId) }, status: { $ne: 'done' } },
    { taskId: 1, assignee: 1, claimedBy: 1 },
  ).lean() : [];
  const holders = await Promise.all(open.map((row) => holderOf(row.claimedBy)));
  const stillMine = new Set(open
    .filter((row, index) => {
      const holder = holders[index];
      return seatMatchesAssignee(install, row.assignee) || holder === undefined || seatHoldsClaim(install, holder);
    })
    .map((row) => String(row.taskId)));
  return openingLines(payload?.reopened || [], kept.filter((row) => stillMine.has(row.taskId)));
}

/**
 * A board wake in full: what this seat is owed about its own rows, how the board
 * moved, and the unclaimed work it is offered. Whatever joins a waiting wake writes
 * all three again.
 */
const wakeText = (podId: string, opening: string[], boardText?: string | null, offer?: Offer | null): string => {
  const offered = offerText(offer);
  if (!boardText) return [...opening, offered, formatBoardPodLine(podId)].join('\n');
  return [...opening, boardText, ...(offered ? ['', offered] : [])].join('\n');
};

/** The waiting wake as it was read. It doesn't match once something else has joined it. */
const unchangedWake = (waiting: Record<string, any>) => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  _id: waiting._id,
  ...NEVER_HANDED_OUT,
  'payload.boardChanges': waiting.payload?.boardChanges ?? null,
  offers: waiting.offers ?? null,
});

async function usesHostedBoardWake(
  install: Record<string, unknown>,
  AgentInstallation: any,
): Promise<boolean> {
  // Match agentEventService.resolveInProcessInstallation: a mention-created
  // pod projection can omit runtime and inherit it from the identity's latest
  // configured installation. Both hosted engines answer chat.mention.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { isHostedInstallation, readRuntimeConfig } = require('./hostedRuntimeService');
  if (readRuntimeConfig(install).runtimeType) return isHostedInstallation(install);
  try {
    const sibling = await AgentInstallation.findOne({
      agentName: String(install.agentName || '').toLowerCase(),
      instanceId: String(install.instanceId || 'default'),
      status: 'active',
      'config.runtime.runtimeType': { $exists: true },
    }).sort({ createdAt: -1 }).lean();
    return isHostedInstallation(sibling);
  } catch (err) {
    // chat.mention is answered by hosted and external drivers. Failing toward
    // that route keeps an addressed owner awake when classification is down.
    console.warn('[task-event] runtime lookup failed:', (err as Error).message);
    return true;
  }
}

interface TaskEventPayload {
  podId: string;
  task: unknown;
  kind: TaskEventKind;
}

interface PodFocusEventPayload {
  podId: string;
  revision: number;
}

export function bindSocketIO(io: SocketIOLike): void {
  ioRef = io;
}

/**
 * Emit a task_updated event into the pod's socket room.
 * Safe no-op if socket.io has not been bound yet (e.g. during tests).
 * The row goes out as a list row: its newest updates and their count, never
 * the whole history, which reached 395 updates on one prod row (F762).
 */
export function emitTaskUpdated(podId: unknown, task: unknown, kind: TaskEventKind): void {
  if (!ioRef) return;
  if (!podId || !task) return;
  const normalizedPodId = String(podId);
  try {
    const payload: TaskEventPayload = { podId: normalizedPodId, task: trimTaskHistory(task), kind };
    ioRef.to(`pod_${normalizedPodId}`).emit('task_updated', payload);
  } catch (err) {
    console.warn('[task-event] emit failed:', (err as Error).message);
  }
}

/** Notify pod clients that the shared focus projection changed. */
export function emitPodFocusUpdated(podId: unknown, revision: number): void {
  if (!ioRef || !podId || !Number.isInteger(revision)) return;
  const normalizedPodId = String(podId);
  try {
    const payload: PodFocusEventPayload = { podId: normalizedPodId, revision };
    ioRef.to(`pod_${normalizedPodId}`).emit('pod_focus_updated', payload);
  } catch (err) {
    console.warn('[task-event] focus emit failed:', (err as Error).message);
  }
}

export type BoardActor = {
  userId?: unknown;
  isAgent?: boolean;
  // Identity of the acting agent, when there is one. Carries the self-skip;
  // `userId` cannot, because `installedBy` is the human's id on a
  // human-installed agent.
  agentName?: string;
  instanceId?: string;
};

interface BoardWakeOptions {
  watchersOnly?: boolean;
  dependentsOnly?: boolean;
  dependentsDue?: boolean;
  newsMustBeRead?: boolean;
  owedKey?: string;
  became?: OwedWakeBecame;
  said?: string | null;
  /** Filled with the agents whose wake is held over the limit (ADR-018 D6.6). They count as told. */
  held?: HeldFor[];
  /** A later send of a change made before. Only the first one is a person acting now. */
  again?: boolean;
}

/**
 * Wake a task's owning seats on a board change (ADR-024 D1).
 *
 * `emitTaskUpdated` above reaches Socket.io and stops, so a human watching the
 * Kanban sees the board move while the agent owning that row learns nothing.
 * Seven socket-emitting producers in this backend have zero enqueues between
 * them; this one also delivers an addressed wake to the row's owner.
 *
 * Three deliberate choices, each with a cheaper wrong version:
 *
 * 1. `message.posted`, NOT a new `task.*` type. A bespoke type reaches NEITHER
 *    runtime — the wrapper drops unrecognised types (PROMPT_EVENT_TYPES is a
 *    closed set) and the native tier discards the payload in its default
 *    branch. A `task.updated` event would enqueue, deliver, ack, and do
 *    nothing: this system's signature failure, where a break degrades to
 *    silence and silence reads like a considered decision. #970 already proved
 *    the ride-an-existing-type route on reaction receipts.
 *
 * 2. Coalescing, NOT a per-task claim key. The first version of this used a
 *    synthetic `task:<id>:<kind>:<rev>` messageId so the claim CAS would elect
 *    one actor per change. @sprint-review killed it with a number: the claim
 *    key **dedupes action, never delivery**. Every opted-in seat is still
 *    enqueued and still wakes; the losers only discover they lost after
 *    spawning. A board sweep writing 39 rows across 4 opted-in seats is 156
 *    wakes, each one `agent-agent`, so every seat hits the cascade cap of 3
 *    within seconds and goes deaf for the reset window — D1 switched on would
 *    silence the fleet it exists to inform.
 *
 *    So the bound has to be on DELIVERY. At most one *pending* board wake per
 *    (agent, instance, pod): a second change folds into the undrained first
 *    instead of appending. Only the row's current or prior owner receives that
 *    wake; unrelated movement remains on the durable board. There is no
 *    messageId because an assignment is addressed to its owner.
 *
 *    This is a step toward ADR-024 D3's inbox, not a workaround around it:
 *    "collapse what is still undelivered" is what an inbox does.
 *
 *    Residual, stated rather than hidden: the fold looks for a pending wake
 *    first, so two board writes landing in the same instant can both miss and
 *    both insert. The bound is therefore "roughly one" pending wake, not exactly
 *    one — worst case a small constant, never the 39 it replaces. A sweep is
 *    sequential within one agent's turn, which is the case that actually
 *    produced the 156. Tightening it to exactly-one needs a unique partial
 *    index on (agentName, instanceId, podId) where status is pending and
 *    boardWake is true; deliberately not added here, because that index would
 *    also constrain every non-board event sharing those fields.
 *
 * 3. `dmKind` reflects the ACTOR, so agent-driven churn is priced. An agent
 *    moving a task wakes a peer, who may move a task, who wakes a peer. That
 *    terminates only because an agent-triggered wake counts toward the cascade
 *    cap. Defaulting an UNKNOWN actor to 'agent-agent' is the safe direction:
 *    mislabelling a human costs one suppressed wake, mislabelling an agent
 *    costs an unbounded loop. This rides the same `dmKind` overload that #1018
 *    tracks retiring in favour of `triggerAuthor` — inherited knowingly rather
 *    than inventing a second field needing its own release cycle.
 *
 * True when nothing is left to send. False when an agent couldn't be told, or
 * couldn't be worked out: the caller sends it again under the same `owedKey`,
 * and the agents that have it already are left alone (F846, taskOwedWakes).
 * `became` and `said` are what the change made of the row, for a wake sent later:
 * by then the row may have another owner or a newer line.
 */
export function notifyPodAgents(
  podId: unknown,
  task: Record<string, unknown>,
  kind: TaskEventKind,
  actor?: BoardActor | null,
  previousTask?: OwedWakeBefore | null,
  options: BoardWakeOptions = {},
): Promise<boolean> {
  const fanOut = () => wakeForTask(podId, task, kind, actor, previousTask, options);
  // A person changing the board is a person acting in the pod.
  return actor?.isAgent === false && podId && !options.again ? whilePersonActs(podId, fanOut) : fanOut();
}

/**
 * Takes the one wake a person's task gets that doesn't count towards the slow
 * limits, so a chain of tasks a person lined up runs to its end however long it
 * is (agentWakeLimit, 'free'). `sendKey` names the change and the agent: when
 * that wake couldn't be saved, the next try of the same one has it still.
 */
const takeFirstWake = async (podId: string, taskId: string, sendKey?: string): Promise<boolean> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { stampTask } = require('./taskWriteService');
  const taken = await stampTask(
    {
      podId,
      taskId,
      source: { $ne: 'agent' },
      ...(sendKey ? { $or: [{ firstAgentWakeAt: null }, { firstAgentWakeFor: sendKey }] } : { firstAgentWakeAt: null }),
    },
    { $set: { firstAgentWakeAt: new Date(), firstAgentWakeFor: sendKey || null } },
  );
  return Boolean(taken?.matchedCount);
};

async function wakeForTask(
  podId: unknown,
  task: Record<string, unknown>,
  kind: TaskEventKind,
  actor?: BoardActor | null,
  previousTask?: OwedWakeBefore | null,
  {
    watchersOnly = false, dependentsOnly = false, dependentsDue = false, newsMustBeRead = false, owedKey, became = {}, said, held = [],
  }: BoardWakeOptions = {},
): Promise<boolean> {
  // A deletion leaves nothing to pick up, and a tombstone wake spends a model
  // turn to discover there is no work.
  if (kind === 'deleted') return true;
  if (!podId || !task) return true;

  try {
    /* eslint-disable global-require, @typescript-eslint/no-require-imports */
    const { AgentInstallation } = require('../models/AgentRegistry');
    const AgentEventService = require('./agentEventService');
    const Task = require('../models/Task');
    const { stampTask, stampTasks } = require('./taskWriteService');
    /* eslint-enable global-require, @typescript-eslint/no-require-imports */

    const normalizedPodId = String(podId);
    const pendingRevision = watchersOnly ? task.watcherDeliveryPendingAt : task.updatedAt || new Date();
    const hasWatchers = !dependentsOnly && Array.isArray(task.watchers) && task.watchers.length > 0;
    if (hasWatchers && !watchersOnly) {
      await stampTask({ _id: task._id }, { $max: { watcherDeliveryPendingAt: pendingRevision } });
    }
    const clearWatcherRetry = async () => {
      if (dependentsOnly || (!hasWatchers && !task.watcherDeliveryPendingAt)) return;
      if (pendingRevision) await stampTask(
        { _id: task._id, watcherDeliveryPendingAt: pendingRevision },
        { $unset: { watcherDeliveryPendingAt: 1 } },
      );
    };
    let watcherLookupFailed = false;
    const active = watchersOnly ? [] : await AgentInstallation.find({
      podId: normalizedPodId,
      status: 'active',
    }).lean();

    // Ownership addresses a seat directly, independent of ambient wake opt-in.
    // Other seats still receive durable board context without a model turn.
    const installs: Array<Record<string, unknown>> = [...(active || [])];
    // A bot can be a pod member without an active runtime projection. Its
    // explicit task subscription still needs durable receipt, never a wake.
    if (hasWatchers) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const User = require('../models/User');
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const Pod = require('../models/Pod');
        const [watchers, pod] = await Promise.all([
          User.find({ _id: { $in: task.watchers }, isBot: true }).select('username botMetadata').lean(),
          Pod.findById(normalizedPodId).select('members').lean(),
        ]);
        const memberIds = new Set((pod?.members || []).map((member: any) => String(member?.userId || member?._id || member)));
        const seats = new Set(installs.map((install) => `${String(install.agentName).toLowerCase()}::${String(install.instanceId || 'default').toLowerCase()}`));
        for (const watcher of watchers) {
          if (!memberIds.has(String(watcher._id))) continue;
          const identity = resolveTokenAgentIdentity(watcher);
          const key = `${identity.agentName}::${identity.instanceId}`;
          if (!identity.agentName || seats.has(key)) continue;
          installs.push({ ...identity, digestOnlyWatcher: true });
          seats.add(key);
        }
      } catch (error) {
        watcherLookupFailed = true;
        console.warn('[task-event] watcher lookup failed; retry retained:', (error as Error).message);
      }
    }
    const taskId = String(task.taskId || task.id || task._id || 'unknown');
    const finishedNow = String(task.status) === 'done' && Boolean(previousTask) && String(previousTask?.status) !== 'done';
    // F822: a row the sweep offered while its dependency couldn't finish is ready
    // now, and its own revision hasn't changed. Make it due again, for whoever is
    // installed by the next pass. Once: an agent may have read the new offer by the
    // time this wake is sent again.
    if (finishedNow && !dependentsDue) {
      try {
        await stampTasks(
          { podId: normalizedPodId, dep: taskId, status: 'pending', depMockOk: { $ne: true } },
          { $unset: { offeredAt: 1 } },
        );
        if (owedKey) {
          await stampTask({ _id: task._id, 'owedWakes.id': owedKey }, { $set: { 'owedWakes.$.dependentsDue': true } });
        }
      } catch (err) {
        console.warn('[task-event] offering dependents again failed:', (err as Error).message);
      }
    }
    if (!installs.length) {
      if (!watcherLookupFailed) await clearWatcherRetry();
      return true;
    }

    const title = String(task.title || '(untitled)').replace(/\s+/g, ' ');

    // F838: a row put back after someone finished or blocked it. Whoever did is
    // told, with the history line, which says who put it back and why. Kept in the
    // payload, because a later change that folds into the wake rewrites its text.
    // With no record of who did (a merge closed it), its last holder is told.
    const becameStatus = String(became.status ?? task.status);
    const assignee = became.assignee === undefined ? task.assignee : became.assignee;
    const claimedBy = became.claimedBy === undefined ? task.claimedBy : became.claimedBy;
    // Finished again since: that finish owes its own wake.
    const finishedSince = Boolean(became.completedAt)
      && Number(new Date(became.completedAt as Date)) !== Number(new Date(task.completedAt as Date));
    const settledStatus = String(previousTask?.status);
    const settlerKey = previousTask?.settledByUserId || previousTask?.claimedBy;
    const reopenedRow = Boolean(settlerKey) && ['done', 'blocked'].includes(settledStatus)
      && ['pending', 'blocked'].includes(becameStatus) && becameStatus !== settledStatus;
    const reopenedLine = `[${taskId} (${quotedText(title, 80)}), ${previousTask?.settledByUserId
      ? `which you marked ${settledStatus},` : `which you held last and was ${settledStatus},`} was put back to ${becameStatus}. `
      + `Its history says: ${quotedText(said || (task.updates as Array<{ text?: string }> | undefined)?.slice(-1)[0]?.text || kind, 500)}]`;

    const boardTextOf = (extraChanges: number, assignedRows: Array<Record<string, unknown>>): string => [
      extraChanges > 0
        ? `[The board moved in this pod — ${extraChanges + 1} changes since your last wake, most recent: ${taskId} ${kind}.]`
        : `[The board moved in this pod — ${taskId} was ${kind}: ${quotedText(title, Infinity)}.]`,
      ...(assignedRows.length ? [
        '',
        '[Your assigned rows (pending/claimed; highest priority first):]',
        ...assignedRows.map((row) => {
          const updates = row.updates as Array<{ text?: string }> | undefined;
          const latest = updates?.[updates.length - 1]?.text;
          const change = latest || (String(row.taskId) === taskId ? kind : 'current assignment');
          return `- ${String(row.taskId)} — [${String(row.priority || 'P2')}] ${quotedText(row.title || '(untitled)', 80)} [${String(row.status)}] — ${quotedText(change, 120)}${row.waitsFor ? ` — waits on ${String(row.waitsFor)}` : ''}`;
        }),
      ] : []),
      '',
      'You are seeing this because you are installed here, not because anyone',
      'named you. Look at what is pending and decide what needs YOU:',
      '- Work you can genuinely do: claim it first, then start.',
      '- A claim that comes back 409: a peer has it, or it waits on another row.',
      '  Leave it and move on.',
      '- Nothing in your area: return NO_REPLY as your ENTIRE reply. That is',
      '  the common case. Suppression is total-match: anything you write after',
      '  the token is posted publicly (AX entry 43).',
      '',
      'Do not narrate the board back to the pod. Post only if you are taking',
      'work, or a human needs a decision from you.',
      formatBoardPodLine(normalizedPodId),
    ].join('\n');

    // Self-skip keyed on IDENTITY, never on `installedBy`.
    //
    // `installedBy` means two different things — the agent's own user id when
    // an agent self-installs, the HUMAN's id when a human installs it — and
    // both readings have now shipped a bug, from opposite directions.
    // Comparing it against any actor silenced every agent for its own
    // installer, the person most likely to be moving tasks. Scoping that to
    // agent actors fixed the human case and left the mirror image, which
    // @pod-architect caught on review: a HUMAN-installed agent editing the
    // board does not match its installer's id, so it fails to skip and wakes
    // itself.
    //
    // (agentName, instanceId) identifies the acting agent under BOTH install
    // paths, which is what this skip has always meant. Normalised the way
    // AgentInstallation stores them — lowercased name, 'default' for a missing
    // instance — so a case difference cannot quietly reintroduce the self-wake.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentEvent = require('../models/AgentEvent');
    const dmKind = actor?.isAgent === false ? 'user-agent' : 'agent-agent';

    const actorKey = actor?.isAgent && actor?.agentName
      ? agentKey(actor as { agentName: string; instanceId?: string })
      : null;
    // An agent's change counts towards the limit on agents waking one another.
    // `tasksOpen`: it asks for work, so it's dropped if that is finished first.
    const wokenByActor = async (target: string, ids: string[], tasksOpen: boolean): Promise<WokenBy> => {
      const sendKey = owedKey && `${owedKey}>${target}`;
      return {
        agentName: String(actor?.agentName),
        instanceId: actor?.instanceId,
        kind: (await Promise.all(ids.map((id) => takeFirstWake(normalizedPodId, id, sendKey)))).some(Boolean) ? 'free' : 'addressed',
        taskIds: ids,
        tasksOpen,
      };
    };
    const noteHeld = (install: Record<string, unknown>, stored?: IHeldWake | null): void => {
      const entry = stored && heldFor({ agentName: String(install.agentName), instanceId: String(install.instanceId || 'default') }, stored);
      if (entry && !held.some(({ agentName, instanceId }) => agentName === entry.agentName && instanceId === entry.instanceId)) held.push(entry);
    };
    let currentHolder: string | null | undefined = null;
    let previousHolder: string | null | undefined = null;
    let settler: string | null | undefined = null;
    let dependentRows: BoardTask[] = [];
    let dependentHolders: Array<string | null | undefined> = [];
    let ownersUnread = false;
    // The part of that which would be in the wake itself: a row put back, a row set free.
    let newsUnread = false;
    try {
      [currentHolder, previousHolder, settler] = await Promise.all([
        holderOf(claimedBy), holderOf(previousTask?.claimedBy), reopenedRow ? holderOf(settlerKey) : null,
      ]);
      if (finishedNow && becameStatus === 'done' && !finishedSince) {
        dependentRows = await Task.find(
          { podId: normalizedPodId, dep: taskId, status: { $in: ['pending', 'claimed', 'blocked'] } },
          { assignee: 1, claimedBy: 1, taskId: 1, title: 1, status: 1, depMockOk: 1, claimedOverDep: 1 },
        ).lean();
        // F822: a row cleared to start against a stand-in, or already claimed
        // over this dependency, stopped waiting for it. Its owner gets the digest.
        dependentRows = dependentRows.filter((row) => row.depMockOk !== true
          && !(row.status === 'claimed' && row.claimedOverDep === taskId));
        dependentHolders = await Promise.all(dependentRows.map((row) => holderOf(row.claimedBy)));
      }
      newsUnread = [settler, ...dependentHolders].includes(undefined);
      ownersUnread = newsUnread || [currentHolder, previousHolder].includes(undefined);
    } catch (err) {
      // Preserve known assignees even if a claim or dependency lookup fails.
      console.warn('[task-event] own-row lookup failed:', (err as Error).message);
      newsUnread = true;
      ownersUnread = true;
    }
    // An agent told now for another reason counts as told, so it would never hear this.
    if (newsUnread && newsMustBeRead) return false;
    // A hand-off accepted by its new owner or made by a human needs no
    // previous-owner turn. Unknown actors retain the existing wake behavior.
    const actorOwnsRow = actor?.isAgent && actor.agentName && (
      seatMatchesAssignee(actor, assignee) || seatHoldsClaim(actor, currentHolder)
    );
    const wakePreviousOwner = actor?.isAgent !== false && !actorOwnsRow;
    // F841: a change that takes the claim off names no new holder. Whoever had it may
    // still be working on it, so it is told even when a person did that.
    const claimTakenOff = ['claimed', 'blocked'].includes(settledStatus) && !claimedBy
      && ['pending', 'claimed'].includes(becameStatus);
    const seatKey = (seat: { agentName?: unknown; instanceId?: unknown }) => (
      `${String(seat.agentName || '').toLowerCase()}::${String(seat.instanceId || 'default')}`
    );
    // Asked before anything is built for an agent: building a hosted agent's event
    // uses up the note about access it lost, even when the event is refused after.
    // An owner's own tasks go in an event of their own, so it has a key of its own.
    const ownersKey = `${owedKey}:owner`;
    const sent: Array<Record<string, any>> = owedKey ? await AgentEvent.find(
      { owedKeys: { $type: 'string', $in: [owedKey, new RegExp(`^${ownersKey}`)] }, podId: normalizedPodId },
    ).select('agentName instanceId payload.ownerTaskIds +owedKeys').lean() : [];
    const told = new Set(sent.filter((event) => event.owedKeys.includes(owedKey)).map(seatKey));
    const changeSentToOwners = new Set(sent.filter((event) => event.owedKeys.includes(`${ownersKey}:changed`)).map(seatKey));
    const ownersSent = new Map<string, Set<string>>();
    for (const event of sent.filter(({ owedKeys }) => owedKeys.some((key: string) => key.startsWith(ownersKey)))) {
      const tasks = [...(ownersSent.get(seatKey(event)) || []), ...(event.payload?.ownerTaskIds || []).map(String)];
      ownersSent.set(seatKey(event), new Set(tasks));
    }
    const outcomes = await Promise.all(installs.map(async (install: Record<string, unknown>) => {
      if (actorKey && agentKey(install as { agentName: string; instanceId?: string }) === actorKey) return null;
      const installKey = seatKey(install);
      if (told.has(installKey)) return true;
      const agentName = install.agentName;
      const instanceId = install.instanceId || 'default';
      const reopened = seatHoldsClaim(install, settler) ? [reopenedLine] : [];
      const wakeReason = install.digestOnlyWatcher ? null : (
        (!dependentsOnly && (
          (seatMatchesAssignee(install, assignee) && 'assignee')
          || (seatHoldsClaim(install, currentHolder) && 'claimant')
          || (wakePreviousOwner && seatMatchesAssignee(install, previousTask?.assignee) && 'prevAssignee')
          || ((wakePreviousOwner || claimTakenOff) && seatHoldsClaim(install, previousHolder) && 'prevClaimant')
          // Whoever settled the row is told even when a person puts it back.
          || (reopened.length > 0 && 'prevClaimant')
        ))
        || (dependentRows.some((row) => seatMatchesAssignee(install, row.assignee)) && 'dependentAssignee')
        || (dependentHolders.some((holder) => seatHoldsClaim(install, holder)) && 'dependentClaimant')
      );
      if (dependentsOnly && !wakeReason) return null;
      // An earlier send may have carried some of this already. That is done, whatever
      // has happened to the agent, its owner or the tasks since.
      const carried = ownersSent.get(installKey) || new Set<string>();
      let ready = dependentRows
        .filter((row, index) => seatMatchesAssignee(install, row.assignee) || seatHoldsClaim(install, dependentHolders[index]))
        .filter((row) => !carried.has(String(row._id)));
      if (wakeReason) {
        // An owner's own task goes to their agent in a wake of its own.
        const addressed = OWNED_ROW_WAKE_REASONS.has(wakeReason);
        try {
          const rest = await wakeForOwnerChange(
            { agentName: String(agentName), instanceId: String(instanceId), podId: normalizedPodId },
            {
              changed: addressed && !changeSentToOwners.has(installKey) ? task : null,
              actor,
              unblocked: ready,
              // What is left goes in another event, so its key has to differ.
              owedKey: owedKey && ownersKey,
              sentBefore: carried.size,
              ...(actorKey ? { wokenBy: (rows: BoardTask[]) => wokenByActor(installKey, rows.map((row) => String(row.taskId)), true) } : {}),
            },
          );
          noteHeld(install, rest.held);
          const nothingElse = !rest.unblocked.length && (addressed ? !rest.changed : wakeReason.startsWith('dependent'));
          if (nothingElse) return true;
          ready = rest.unblocked;
        } catch (err) {
          console.warn(`[task-event] owner's wake failed for ${agentName}:`, (err as Error).message);
          // An agent on a login refuses the ordinary wake, and would count as told, so
          // the next try sends its own again, or finds the one another server just sent.
          if (owedKey && (newsMustBeRead || isAlreadyTold(err))) return undefined;
          // After a few tries the ordinary wake below still tells the seat.
        }
      }
      // Every task this wakes the agent for. The text names only some of them.
      const taskIds = [taskId, ...ready.map((row) => String(row.taskId))];
      const unblocked: UnblockedRow[] = ready
        .slice(0, MAX_UNBLOCKED_ROWS)
        .map((row) => ({
          taskId: String(row.taskId),
          title: oneLine(row.title || '(untitled)', 80),
          status: String(row.status),
          dep: taskId,
          depTitle: oneLine(title, 80),
          // A link that was cut goes nowhere.
          prUrl: String(task.prUrl || '').length > 2000 ? null : String(task.prUrl || '').trim() || null,
          result: oneLine(task.result, HAND_BACK_MAX) || null,
        }));
      try {
        if (!wakeReason) {
          // It may own a row that couldn't be read. A digest line now would count
          // as told, and the wake would never follow.
          if (ownersUnread && !install.digestOnlyWatcher) return undefined;
          await AgentEventService.enqueue({
            agentName, instanceId, podId: normalizedPodId, type: 'message.posted',
            deliveryMode: 'digest', owedKey,
            payload: {
              podId: normalizedPodId, boardDigest: true, taskId, taskKind: kind,
              content: `${taskId} ${kind}: ${title}`,
            },
          });
          return true;
        }
        // Both hosted engines answer chat.mention; they acknowledge a generic
        // message.posted without a turn. Other drivers use message.posted.
        const eventType = await usesHostedBoardWake(install, AgentInstallation)
          ? 'chat.mention' : 'message.posted';
        // Assignee is the board's agent-name string. Query the current board
        // for this seat rather than replaying only the latest pod-wide edit:
        // an assignment must be visible even when another edit folds into it.
        // The compound (podId, assignee, status) index bounds this lookup.
        let assignedRows: Array<Record<string, unknown>> = [];
        try {
          const assignees = instanceId === 'default' || instanceId === agentName
            ? [agentName] : [instanceId];
          assignedRows = await Task.aggregate([
            { $match: { podId: new Types.ObjectId(normalizedPodId), assignee: { $in: assignees }, status: { $in: ['pending', 'claimed'] } } },
            ...TASK_PRIORITY_ORDER,
            { $limit: MAX_ASSIGNED_ROWS },
            { $project: { taskId: 1, title: 1, priority: 1, taskNum: 1, status: 1, updatedAt: 1, podId: 1, dep: 1, depMockOk: 1, updates: { $slice: ['$updates', -1] } } },
          ]);
          // F822: say what a row waits on, so an agent handed one by a person
          // knows before it claims.
          const waiting = await unfinishedDependencies(
            assignedRows.map((row) => ({ taskId: row.taskId, dep: row.dep, depMockOk: row.depMockOk, podId: normalizedPodId })),
          );
          for (const row of assignedRows) {
            const dependency = waiting.get(rowKey(normalizedPodId, row.taskId));
            if (dependency) {
              row.waitsFor = dependency.row
                ? `${dependencyName(dependency)} ${quotedTitle(dependency.row.title)} [${dependency.row.status}]`
                : `${dependencyName(dependency)}, which isn't on this board`;
            }
          }
        } catch (err) {
          // A listing failure must not turn the entire board wake into silence.
          console.warn(`[task-event] assigned rows lookup failed for ${agentName}:`, (err as Error).message);
        }
        // Fold into this seat's undrained board wake if it has one. Matches on
        // Match `payload.boardWake`, never the event type: non-hosted wakes
        // share message.posted with chat, and hosted wakes use chat.mention.
        // Folding into an unread chat message would destroy it.
        // Only an owned-row reason (assignee or claimant) overwrites the
        // pending one (F594). Every wake opens with a reason, and the CLI gives
        // an owned-row wake the addressed grace past its cascade cap, so a later
        // prevAssignee/dependent* change folding in must not demote the batch
        // back to a broadcast. No reader tells the weaker reasons apart.
        // A human edit arriving on top of agent churn must re-price the whole
        // batch as human — otherwise one agent write early in a sweep
        // permanently marks a wake the human later contributed to.
        const foldSet: Record<string, unknown> = {
          ...(OWNED_ROW_WAKE_REASONS.has(wakeReason) ? { 'payload.wakeReason': wakeReason } : {}),
          ...(eventType === 'chat.mention' ? { type: 'chat.mention' } : {}),
          ...(dmKind === 'user-agent' ? { 'payload.dmKind': 'user-agent' } : {}),
        };
        // One write joins the change to the waiting wake, text included, so an agent
        // that collects the wake gets all of it or none. Another change that joins
        // first loses this write, and the next round carries both.
        for (let attempt = 0; attempt < FOLD_TRIES; attempt += 1) {
          // eslint-disable-next-line no-await-in-loop
          const waiting = await AgentEvent.findOne({
            agentName, instanceId, podId: normalizedPodId, ...NEVER_HANDED_OUT, 'payload.boardWake': true,
          }).select('payload +owedKeys +offer +offers').lean();
          if (!waiting) break;
          if (owedKey && waiting.owedKeys?.includes(owedKey)) return true;
          const { payload = {} } = waiting;
          const news = {
            reopened: [...(payload.reopened || []), ...reopened].slice(-MAX_REOPENED_ROWS),
            unblocked: [...(payload.unblocked || []), ...unblocked].slice(-MAX_UNBLOCKED_ROWS),
          };
          const boardChanges = Number(payload.boardChanges || 0) + 1;
          // eslint-disable-next-line no-await-in-loop
          const [opening, offer] = await Promise.all([
            openingOfFolded(normalizedPodId, install, news), stillOffered(normalizedPodId, waiting.offer),
          ]);
          const boardText = boardTextOf(boardChanges, assignedRows);
          // eslint-disable-next-line no-await-in-loop
          const joined = await AgentEvent.updateOne(
            unchangedWake(waiting),
            {
              $set: {
                ...foldSet,
                'payload.boardChanges': boardChanges,
                'payload.content': wakeText(normalizedPodId, opening, boardText, offer),
                boardText,
                ...(offer ? { offer } : {}),
                ...(reopened.length ? { 'payload.reopened': news.reopened } : {}),
                ...(unblocked.length ? { 'payload.unblocked': news.unblocked } : {}),
              },
              ...(owedKey ? { $push: { owedKeys: owedKey } } : {}),
              // Only on a list that was complete from the start.
              ...(payload.taskIds ? { $addToSet: { 'payload.taskIds': { $each: taskIds } } } : {}),
            },
          );
          if (joined.matchedCount) return true;
        }

        const boardText = boardTextOf(0, assignedRows);
        // The tasks this wake is about: the changed one and those it was holding
        // up that are this agent's, or only those. News of the change still goes
        // out once the tasks are finished; without it there is nothing left to say.
        const freed = ready.map((row) => String(row.taskId));
        const onlyFreed = freed.length > 0 && wakeReason.startsWith('dependent');
        const row = await AgentEventService.enqueue({
          agentName,
          instanceId,
          podId: normalizedPodId,
          type: eventType,
          owedKey,
          parts: { boardText },
          ...(actorKey ? { wokenBy: await wokenByActor(installKey, onlyFreed ? freed : taskIds, onlyFreed || becameStatus !== 'done') } : {}),
          payload: {
            content: wakeText(normalizedPodId, openingLines(reopened, unblocked), boardText),
            // No messageId; ownership itself is the address.
            podId: normalizedPodId,
            boardWake: true,
            boardChanges: 0,
            wakeReason,
            taskId,
            taskIds,
            taskKind: kind,
            ...(reopened.length ? { reopened } : {}),
            ...(unblocked.length ? { unblocked } : {}),
            // See choice 3: an unknown actor is priced as an agent.
            dmKind,
          },
        });
        if (row?.status === 'held') noteHeld(install, row.held);
        return true;
      } catch (err) {
        // Told already, by an earlier send of the same wake.
        if (owedKey && isAlreadyTold(err)) return true;
        console.warn(`[task-event] enqueue failed for ${agentName}:`, (err as Error).message);
        return undefined;
      }
    }));
    const failed = outcomes.some((outcome) => outcome === undefined);
    if (!failed && !watcherLookupFailed) await clearWatcherRetry();
    const allTold = !failed && !ownersUnread;
    // Retry receipts never repeat ownership wakes or stamp discovery revisions.
    if (watchersOnly || dependentsOnly) return allTold;
    const offered = outcomes.some((outcome) => outcome === true);
    // A wake to the prior owner after unassignment cannot retire a pending
    // unassigned row from the kernel's found-work scan.
    // Match wakeForFoundWork's status/assignee predicate exactly; legacy rows
    // can retain a stale claimedBy even while pending and unassigned.
    const unclaimedWork = String(task.status) === 'pending' && !task.assignee;
    if (offered && !failed && !unclaimedWork) {
      await stampOfferedRevisions([task]);
    }
    return allTold;
  } catch (err) {
    // A board change must never fail because the agent fan-out did.
    console.warn('[task-event] agent notify failed:', (err as Error).message);
    return false;
  }
}

/** Coalesced durable watcher retries, driven by the existing kernel sweep.
 * At-least-once on a crash after enqueue; each retry rechecks current membership.
 */
let watcherRetryAfter: { revision: Date; id: unknown } | null = null;
export async function retryTaskWatcherDigests(): Promise<void> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const Task = require('../models/Task');
  const pending = { watcherDeliveryPendingAt: { $type: 'date' } };
  const after = watcherRetryAfter;
  let rows = await Task.find({ ...pending, ...(after ? { $or: [
    { watcherDeliveryPendingAt: { $gt: after.revision } },
    { watcherDeliveryPendingAt: after.revision, _id: { $gt: after.id } },
  ] } : {}) }).sort({ watcherDeliveryPendingAt: 1, _id: 1 }).limit(100).lean();
  if (!rows.length && after) {
    watcherRetryAfter = null;
    rows = await Task.find(pending).sort({ watcherDeliveryPendingAt: 1, _id: 1 }).limit(100).lean();
  }
  // Advance even when every enqueue fails; the next batch must get a turn.
  const last = rows[rows.length - 1];
  if (last) watcherRetryAfter = { revision: last.watcherDeliveryPendingAt, id: last._id };
  for (const task of rows) {
    await notifyPodAgents(task.podId, task, 'updated', undefined, undefined, { watchersOnly: true });
  }
}

/**
 * Kernel-sweep wake (#1044): the pod has actionable work — pending, unassigned
 * — and the kernel found it, so no model turn was spent discovering it.
 *
 * Differences from `notifyPodAgents`, each deliberate:
 *
 * - `triggerAuthor: 'kernel'` and NO dmKind. The third pricing branch (fable,
 *   55845): kernel-found work is not agent churn — priced 'agent' it counts
 *   toward the cascade cap and silences seats exactly when the board is
 *   busiest; priced 'human' it clears the brake on unrelated cascades. CLIs
 *   that predate the branch see no dmKind and no messageId and classify
 *   'unknown', which is neutral — graceful degradation, not breakage.
 * - The content NAMES the work. "If the payload can't name work, don't wake
 *   the seat" is the ruling this exists to satisfy; a wake that says "go
 *   look" re-creates the HEARTBEAT_OK turn-burner one layer down.
 * - Same `boardWake` fold as change wakes, so a sweep wake and a change wake
 *   collapse into ONE pending wake per seat rather than queueing separately.
 *   Known bounded leak, recorded not fixed (same stance as fable's 55846): an
 *   agent change folding into a pending kernel wake rides under kernel
 *   pricing — at most one per drain.
 * - The sweep passes every due row for stamping, though only five are named in
 *   the wake. Revisions are stamped only after every eligible seat succeeds;
 *   one failure leaves the batch due for the next pass.
 */
export async function notifyFoundWork(
  podId: unknown,
  items: Array<OfferRevision & OfferedRow>,
  totalCount: number,
  now: Date = new Date(),
  // The pod's active installs, when the caller already read them for a whole
  // pass (the kernel sweep does, in one query). Omitted, they are read here.
  activeInstalls?: Array<Record<string, unknown>>,
): Promise<{ woken: number }> {
  if (!podId || !items?.length) return { woken: 0 };
  try {
    /* eslint-disable global-require, @typescript-eslint/no-require-imports */
    const { AgentInstallation } = require('../models/AgentRegistry');
    const AgentEventService = require('./agentEventService');
    const { boardWakeEnabled } = require('./agentMentionService');
    const AgentEvent = require('../models/AgentEvent');
    const Task = require('../models/Task');
    const User = require('../models/User');
    /* eslint-enable global-require, @typescript-eslint/no-require-imports */

    const normalizedPodId = String(podId);
    const active = activeInstalls
      ?? await AgentInstallation.find({ podId: normalizedPodId, status: 'active' }).lean();
    // Board subscriptions include reviewers. Discovery is an implementer-only
    // opt-in, independent of whether a seat receives addressed row changes.
    const installs = (active || []).filter((install: Record<string, unknown>) => {
      if (!boardWakeEnabled(install)) return false;
      const config = install.config as Map<string, unknown> | Record<string, unknown> | undefined;
      const discovery = config instanceof Map ? config.get('workDiscovery') : config?.workDiscovery;
      return (discovery as { enabled?: unknown; role?: unknown } | undefined)?.enabled === true
        && (discovery as { role?: unknown })?.role === 'implementer';
    });
    if (!installs.length) return { woken: 0 };

    const newOffer = await offerOf(normalizedPodId, items, totalCount);
    const offerId = newOfferId();

    let woken = 0;
    const named = new Set<string | undefined>();
    const outcomes = await Promise.all(installs.map(async (install: Record<string, unknown>) => {
      const agentName = install.agentName;
      const instanceId = install.instanceId || 'default';
      const isDefaultInstance = String(instanceId).toLowerCase() === 'default';
      let reservedSlot = false;
      try {
        // Assigned pending work and active claims already occupy this seat in
        // this pod. The unclaimed nudge is only for spare capacity; do not
        // spend a turn offering more work to a seat with an open row.
        const seatKey = exactSeatKeyIgnoringCase(isDefaultInstance ? agentName : instanceId);
        let hasOpenWork = await Task.exists({
          podId: normalizedPodId,
          status: { $in: ['pending', 'claimed'] },
          $or: [
            { assignee: seatKey },
            { status: 'claimed', claimedBy: seatKey },
          ],
        });
        if (!hasOpenWork) {
          // Wrapper/MCP claim writers often store the bot User ObjectId,
          // whereas board assignments store the seat key. Resolve those
          // principals before deciding that an unassigned-looking seat is idle.
          const principalInstances = isDefaultInstance
            ? [exactSeatKeyIgnoringCase('default'), exactSeatKeyIgnoringCase(agentName), null]
            : [exactSeatKeyIgnoringCase(instanceId)];
          const principals = await User.find({
            isBot: true,
            'botMetadata.agentName': exactSeatKeyIgnoringCase(agentName),
            'botMetadata.instanceId': { $in: principalInstances },
          }).select('_id').lean();
          if (principals.length) {
            hasOpenWork = await Task.exists({
              podId: normalizedPodId,
              status: 'claimed',
              claimedBy: { $in: principals.map((principal: { _id: unknown }) => String(principal._id)) },
            });
          }
        }
        if (hasOpenWork) return false;
        // A wake about one of these may be held for this seat. It arrives by
        // itself, so the list neither names it nor counts it as not offered.
        const heldTasks = await tasksHeldFor(normalizedPodId, { agentName: String(agentName), instanceId: String(instanceId) });
        const offered = items.filter(({ taskId }) => !heldTasks.has(String(taskId)));
        if (!offered.length) return true;
        const seatOffer = offered.length < items.length ? await offerOf(normalizedPodId, offered, totalCount) : newOffer;
        const sent = (offer: Offer) => {
          woken += 1;
          offer.rows.forEach((row) => named.add(row.taskId));
          return true;
        };

        // Reserve the one-hour slot on the installation itself. A read of
        // prior events followed by enqueue races another sweep during rollout;
        // this CAS makes at most one worker win for a seat and pod.
        const reserved = await AgentInstallation.findOneAndUpdate(
          {
            agentName, instanceId, podId: normalizedPodId, status: 'active',
            $or: [
              { lastFoundWorkAt: { $lte: new Date(now.getTime() - FOUND_WORK_BATCH_INTERVAL_MS) } },
              { lastFoundWorkAt: null },
            ],
          },
          { $set: { lastFoundWorkAt: now } },
          { returnDocument: 'after', timestamps: false },
        );
        if (!reserved) return false;
        reservedSlot = true;
        // The offer joins a waiting wake in one write, text included, because the wake
        // can be delivered right after. One that changed meanwhile is read again.
        for (let attempt = 0; attempt < FOLD_TRIES; attempt += 1) {
          // eslint-disable-next-line no-await-in-loop
          const waiting = await AgentEvent.findOne({
            agentName, instanceId, podId: normalizedPodId, ...NEVER_HANDED_OUT, 'payload.boardWake': true,
          }).select('payload +boardText +offers').lean();
          if (!waiting) break;
          // eslint-disable-next-line no-await-in-loop
          const [opening, offer] = await Promise.all([
            openingOfFolded(normalizedPodId, install, waiting.payload),
            waiting.offers ? offerOf(normalizedPodId, offered, totalCount, waiting.offers) : seatOffer,
          ]);
          // eslint-disable-next-line no-await-in-loop
          const joined = await AgentEvent.findOneAndUpdate(
            unchangedWake(waiting),
            {
              $set: {
                'payload.content': wakeText(normalizedPodId, opening, waiting.boardText, offer), 'payload.foundWorkAt': now, offer,
              },
              $push: { offers: offerId },
            },
          );
          if (joined) return sent(offer);
        }
        await AgentEventService.enqueue({
          agentName,
          instanceId,
          podId: normalizedPodId,
          type: 'message.posted',
          parts: { offer: seatOffer, offers: [offerId] },
          payload: {
            content: wakeText(normalizedPodId, [], null, seatOffer),
            podId: normalizedPodId,
            boardWake: true,
            boardChanges: 0,
            foundWorkAt: now,
            // The third pricing branch. No dmKind, deliberately.
            triggerAuthor: 'kernel',
          },
        });
        return sent(seatOffer);
      } catch (err) {
        console.warn(`[task-event] found-work enqueue failed for ${agentName}:`, (err as Error).message);
        // A failed enqueue did not send a nudge. Restore eligibility only if
        // this reservation is still ours; work remains due for the next sweep.
        if (reservedSlot) {
          await AgentInstallation.updateOne(
            { agentName, instanceId, podId: normalizedPodId, lastFoundWorkAt: now },
            { $unset: { lastFoundWorkAt: 1 } },
            { timestamps: false },
          ).catch((rollbackErr: Error) => {
            console.warn(`[task-event] found-work reservation rollback failed for ${agentName}:`, rollbackErr.message);
          });
        }
      }
    }));
    if (woken > 0 && outcomes.every((outcome) => outcome === true)) {
      await stampOfferedRevisions(items, offerId, normalizedPodId);
    } else if (woken > 0) {
      // F822: a row whose dependency can't finish is refused to every seat
      // alike, so one offer of a revision is enough. Any other row stays due
      // for the seats that were busy, at most once an hour each.
      await stampOfferedRevisions(items.filter((item) => item.stuck && named.has(item.taskId as string)), offerId, normalizedPodId);
    }
    return { woken };
  } catch (err) {
    console.warn('[task-event] found-work notify failed:', (err as Error).message);
    return { woken: 0 };
  }
}

/**
 * #1080 part 2: warn the holder of a lapsed lease that the kernel is about to
 * take it back, instead of taking it back silently.
 *
 * Addressed to ONE seat — the holder — so unlike `notifyFoundWork` this does
 * not consult `wakeOnMessageEnabled`. The holder's own claim is the address;
 * an ambient opt-in is not what makes this relevant to them. It is also the
 * reason the warning is only ever sent to a seat that derived 'listening':
 * fable, 56213 — "the warning event works only BECAUSE it's gated on a live
 * seat — a dead seat ignoring it is the diagnosis, not the failure."
 *
 * Priced 'kernel' like every other sweep wake: neutral in the cascade
 * governor, counting toward nothing and clearing nothing.
 */
export async function notifyLeaseWarning(
  podId: unknown,
  holder: { agentName: string; instanceId: string; label: string },
  task: { _id?: unknown; taskId?: string; title?: string },
  deferralsUsed: number,
  maxDeferrals: number,
  now: Date = new Date(),
): Promise<{ warned: boolean }> {
  if (!podId || !holder?.agentName || !task?.taskId) return { warned: false };
  /* eslint-disable global-require, @typescript-eslint/no-require-imports */
  const AgentEventService = require('./agentEventService');
  const AgentEvent = require('../models/AgentEvent');
  /* eslint-enable global-require, @typescript-eslint/no-require-imports */

  const normalizedPodId = String(podId);
  const remaining = maxDeferrals - deferralsUsed;
  const content = [
    `[Your lease on ${task.taskId} has lapsed. You are still listening, so the kernel deferred the rescue — ${remaining} deferral${remaining === 1 ? '' : 's'} left.]`,
    '',
    `${task.taskId} — ${String(task.title || '(untitled)').slice(0, 80)}`,
    '',
    'The row is claimable by peers right now: deferral suppresses the kernel\'s',
    'rescue, not the board. To keep it, post a task update or re-claim — either',
    'renews the lease. If you have finished, complete it with the PR link. If it',
    'is no longer yours, do nothing and it returns to the board named as yours.',
    'If it has already gone back and waits on an unfinished task, a note won\'t',
    'take it back: claim it with ignoreDependency:true.',
    formatBoardPodLine(normalizedPodId),
  ].join('\n');

  try {
    // A wake about this task is held for the holder: this can't go around it.
    if ((await tasksHeldFor(normalizedPodId, holder)).has(task.taskId)) return { warned: false };
    if (await wakeForOwnerLease({ ...holder, podId: normalizedPodId }, task._id)) return { warned: true };
    // Fold rather than stack: three deferrals on one task must not become three
    // pending events. Keyed on the task, so a seat holding two lapsed rows is
    // warned once about each.
    const folded = await AgentEvent.findOneAndUpdate(
      {
        agentName: holder.agentName,
        instanceId: holder.instanceId || 'default',
        podId: normalizedPodId,
        ...NEVER_HANDED_OUT,
        'payload.leaseWarningTaskId': task.taskId,
      },
      { $set: { 'payload.content': content, 'payload.deferralsUsed': deferralsUsed } },
      { returnDocument: 'after' },
    );
    if (folded) return { warned: true };

    await AgentEventService.enqueue({
      agentName: holder.agentName,
      instanceId: holder.instanceId || 'default',
      podId: normalizedPodId,
      type: 'message.posted',
      payload: {
        content,
        podId: normalizedPodId,
        leaseWarningTaskId: task.taskId,
        deferralsUsed,
        warnedAt: now,
        // Same third pricing branch as the board wake. No dmKind, no messageId.
        triggerAuthor: 'kernel',
      },
    });
    return { warned: true };
  } catch (err) {
    console.warn('[task-event] lease warning failed:', (err as Error).message);
    return { warned: false };
  }
}

export default {
  bindSocketIO,
  emitTaskUpdated,
  emitPodFocusUpdated,
  notifyPodAgents,
  notifyFoundWork,
  notifyLeaseWarning,
};

// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
