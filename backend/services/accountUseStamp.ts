/**
 * F662: on each event served to an own-machine (BYO) seat, say who asked for
 * the turn and whose account answers it, as `payload.accountUse`.
 *
 * A wrapped Claude Code or Codex agent runs every turn on its owner's own login
 * or key. Vendor terms let that serve the owner's own team, not strangers, so
 * the CLI refuses or warns when someone other than the owner starts a turn.
 * It decides on this stamp; the server never refuses here. The rule, the
 * field meanings and the query budget: docs/agents/byo-account-use.md. Contract:
 *
 *   accountUse: {
 *     v: 1,
 *     ownerUserId, ownerName,      // the calling bot's botMetadata.ownerUserId, else its runtime
 *                                  // credential's ownerUserId; and that user's username
 *     requesterUserIds,            // the senders whose words are in the row: a person's id, or an
 *                                  // agent's own bot id (never its owner's); on a typed event,
 *                                  // who started it (TRIGGER_FIELDS: the ruler of a decision,
 *                                  // the approver, the hand-back's agent and acceptor)
 *     requesterKind,               // 'human' | 'agent' | 'kernel' | 'unknown'
 *     pod,                         // { type, publicRead, communityListed, joinPolicy }, or null when the pod is gone
 *     requesterSharesTeamPod,      // DMs only: true | false | null (see below)
 *   }
 *
 * An agent is never the owner, the owner's other agents included. `kernel` is
 * narrow: heartbeats, first contacts and kernel wakes that carry no task text.
 * Assigned-task, board and lease wakes carry text people write, strangers
 * included, so they are `unknown`. One exception: a wake that names only tasks
 * for its owner to have written (`payload.ownerTaskIds`, ownerTaskWakeService)
 * is the owner's own request when they still are. Its text is built here, from
 * those tasks as they are now, and quotes nobody else. When none of them still
 * is, the wake carries no stamp.
 *
 * An agent placed on a computer (`isPlacedSeat`) is stamped on that one kind of
 * wake, and only when it is the owner's own request. Every other event it reads
 * stays unstamped, and its CLI judges those as it always has.
 *
 * `requesterSharesTeamPod` is computed only for an agent-room or agent-dm row
 * that some sender other than the owner wrote. It is true when every such
 * sender (a person's own id, or the sending agent's bot id) shares at least
 * one team pod with the calling bot: not publicRead, not communityListed, and
 * not itself a DM or admin room. It is null on every other row, and when that
 * lookup fails.
 *
 * This runs on the hottest poll in the system, so: a non-BYO caller, an empty
 * page, or a placed agent's page without an owner's task wake costs no query;
 * any other page costs one `Pod.find` and one
 * `User.find`, both lean and projected, whatever its length. A failure leaves
 * the whole page unstamped (older CLIs and the CLI fallback handle that), takes
 * the owner's task wakes off it and logs one line. A page holding such a DM row
 * costs one `Pod.aggregate` more, for the team-pod check, and a page holding an
 * owner's task wake costs one `Task.find`, or two when a task there has a
 * dependency. Nothing here touches enqueue, ack or storage.
 */
import { Types } from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';
import { classifyRuntime, keepsPlacedLimits } from './agentStateService';
import { ownedSeatOf, ownerTaskWakeText, readOwnerTasks } from './ownerTaskWakeService';
import { podVisibility, PodVisibility } from './podVisibility';
import { describeError } from '../utils/safeErrorLog';

export type RequesterKind = 'human' | 'agent' | 'kernel' | 'unknown';

export interface AccountUse {
  v: 1;
  ownerUserId: string | null;
  ownerName: string | null;
  requesterUserIds: string[];
  requesterKind: RequesterKind;
  pod: ({ type: string | null } & PodVisibility) | null;
  requesterSharesTeamPod: boolean | null;
}

type Row = Record<string, any>;
type ServedEvent = { type?: unknown; podId?: unknown; payload?: Row | null } & Row;

// Rows no person or agent asked for: the kernel woke the agent itself.
const KERNEL_TYPES = new Set(['heartbeat', 'first_contact']);
// Kernel-authored wakes whose content is task or board text people write
// (assignedTaskWakeService, taskEventService). A person's board edit can fold
// into a pending one that keeps `triggerAuthor: 'kernel'`, so these are never
// `kernel`.
const TASK_TEXT_WAKE_FLAGS = ['assignedTaskWake', 'boardWake', 'leaseWarningTaskId'];
// 1:1 rooms: no team boundary of their own, so the CLI asks whether the
// sender shares a team pod with the agent.
const DM_TYPES = new Set(['agent-room', 'agent-dm']);
// Rooms that never count as a shared team pod.
const NOT_TEAM_POD_TYPES = ['agent-room', 'agent-dm', 'agent-admin'];

const OBJECT_ID_RE = /^[a-f0-9]{24}$/i;
const asId = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const id = String(value);
  return OBJECT_ID_RE.test(id) ? id : null;
};

const isTaskTextWake = (event: ServedEvent): boolean => event.payload?.triggerAuthor === 'kernel'
  && TASK_TEXT_WAKE_FLAGS.some((flag) => {
    const value = event.payload?.[flag];
    return value !== undefined && value !== null && value !== false;
  });

const isKernelWake = (event: ServedEvent): boolean => KERNEL_TYPES.has(String(event.type || ''))
  || (event.payload?.triggerAuthor === 'kernel' && !isTaskTextWake(event));

const botKey = (agentName: unknown, instanceId: unknown): string => (
  `${String(agentName || '').toLowerCase()}\u0000${String(instanceId || 'default')}`
);

// The asking agent of an agent.ask: it carries no userId (agentAskService).
const askerOf = (event: ServedEvent): { agentName: string; instanceId: string } | null => {
  const fromAgent = event.payload?.fromAgent;
  if (typeof fromAgent !== 'string' || !fromAgent) return null;
  const fromInstanceId = event.payload?.fromInstanceId;
  return {
    agentName: fromAgent.toLowerCase(),
    instanceId: typeof fromInstanceId === 'string' && fromInstanceId ? fromInstanceId : 'default',
  };
};

const field = (value: unknown, key: string): unknown => (
  value && typeof value === 'object' ? (value as Row)[key] : undefined
);

// Typed events that name who started them in their own field, not userId.
// Each id resolves through the same User lookup as any sender, so a bot id is
// that agent (never its owner) and a missing row is unknown.
//   decision.ruled: the person who ruled (chooseDecision refuses bots).
//   approval.resolved: the person who approved; an expired parked call has none.
//   handback.received: the handing agent's bot id, then the person who accepted.
const TRIGGER_FIELDS: Record<string, (payload: Row) => unknown[]> = {
  'decision.ruled': (payload) => [field(payload.ruledBy, 'userId')],
  'approval.resolved': (payload) => [field(payload.approvedBy, 'userId')],
  'handback.received': (payload) => [field(payload.from, 'agentUserId'), field(payload.acceptedBy, 'userId')],
};

// The sender ids whose words are in the row: its own author, each joined
// message's author (mentionCoalesce.coalescedEntry), and a typed event's
// trigger (TRIGGER_FIELDS). An id that isn't one counts as a sender that
// can't be resolved.
const senderIdsOf = (event: ServedEvent): Array<string | null> => {
  const payload = event.payload || {};
  const ids: Array<string | null> = [];
  if (payload.userId !== undefined && payload.userId !== null) ids.push(asId(payload.userId));
  if (Array.isArray(payload.coalesced)) {
    payload.coalesced.forEach((entry: Row) => ids.push(asId(entry?.userId)));
  }
  const triggers = TRIGGER_FIELDS[String(event.type || '')];
  if (triggers) {
    triggers(payload).forEach((value) => {
      if (value !== undefined && value !== null) ids.push(asId(value));
    });
  }
  return ids;
};

/**
 * Whether this token's seat runs on its owner's own machine, by the rule
 * agentStateService.classifyRuntime uses for liveness: `runtime.host: 'byo'`,
 * a legacy `local-cli`, or the unstamped polling-webhook shape older
 * self-serve and approval-created seats carry (as reportedCli.ts also reads).
 * A token answers for one agent identity, which runs in one place, so any
 * installation of it being BYO makes the poller a BYO seat.
 *
 * Except an install placed on a computer (`keepsPlacedLimits`, F844). With no
 * stamp the computer's guard works the sender out from its own reads and
 * refuses what it can't place (cli account-use-guard). A stamp can name a DM
 * sender a teammate where those reads can't, so stamping all of these seats'
 * events would let them answer more than they do today. Their owner's own task
 * wake is the one that is stamped (`isPlacedSeat`).
 */
export const isByoSeat = (installations: Row[] | null | undefined): boolean => (
  Array.isArray(installations)
  && installations.some((inst) => Boolean(inst)
    && classifyRuntime(inst as never).isByo && !keepsPlacedLimits(inst as never))
);

/** Whether this token's seat is an agent placed on a computer, and nothing else that `isByoSeat` covers. */
const isPlacedSeat = (installations: Row[] | null | undefined): boolean => (
  !isByoSeat(installations) && Array.isArray(installations)
  && installations.some((inst) => Boolean(inst) && keepsPlacedLimits(inst as never))
);

const isOwnerTaskWake = (event: ServedEvent): boolean => Array.isArray(event.payload?.ownerTaskIds);

// A task wake the server wrote that isn't proven to be the owner's own request
// is nobody's: no one is waiting for an answer. It comes as a mention, so a login
// that refuses it would also tell the pod that it takes requests only from its
// owner, who may be the one who wrote the task. With no stamp and
// `senderIsHuman: false` the CLI refuses it without that line. It keeps its type:
// a `message.posted` wake waits while the agent holds a claimed task (cli
// claimed-work-gate), and this one is what tells it to go on with that task.
// A connected agent's ordinary reminder keeps its stamp, which other clients
// may read.
const nobodyAsked = (event: ServedEvent, placed: boolean): boolean => event.type === 'chat.mention'
  && isTaskTextWake(event) && (placed || isOwnerTaskWake(event)) && !event.payload?.accountUse;

// A sender as its own user row: a person, or an agent's bot (never mapped to
// its owner). Null when the row is missing: an unresolved sender.
type Sender = { id: string; kind: 'human' | 'agent' } | null;

// `content` replaces the event's own text: an owner's task wake says what the
// tasks say now.
interface ServedStamp { accountUse: AccountUse; content?: string }

const buildStamps = async (
  events: ServedEvent[],
  agentUser: Row | null | undefined,
  credential: Row | null | undefined,
): Promise<ServedStamp[]> => {
  // botMetadata.ownerUserId is written when a person installs an agent they run,
  // so an older account may have none; issuing a runtime key records the owner on the AgentCredential row, which agent auth
  // has already loaded (req.agentCredential), so the fallback costs no query.
  const ownerUserId = asId(agentUser?.botMetadata?.ownerUserId) || asId(credential?.ownerUserId);

  const podIds = new Set<string>();
  const userIds = new Set<string>();
  const askers = new Map<string, { agentName: string; instanceId: string }>();
  if (ownerUserId) userIds.add(ownerUserId);
  events.forEach((event) => {
    const podId = asId(event.podId);
    if (podId) podIds.add(podId);
    if (isKernelWake(event) || isTaskTextWake(event)) return;
    senderIdsOf(event).forEach((id) => { if (id) userIds.add(id); });
    const asker = askerOf(event);
    if (asker) askers.set(botKey(asker.agentName, asker.instanceId), asker);
  });

  const userFilter: Row[] = [];
  if (userIds.size > 0) userFilter.push({ _id: { $in: [...userIds] } });
  askers.forEach(({ agentName, instanceId }) => {
    userFilter.push({ isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId });
  });

  const seat = ownedSeatOf(agentUser, credential?.ownerUserId);
  const [pods, users, ownerTasks] = await Promise.all([
    podIds.size > 0
      ? Pod.find({ _id: { $in: [...podIds] } }).select('_id type publicRead communityListed joinPolicy').lean()
      : [],
    userFilter.length > 0
      ? User.find(userFilter.length === 1 ? userFilter[0] : { $or: userFilter })
        .select('_id username isBot botMetadata.agentName botMetadata.instanceId')
        .lean()
      : [],
    seat ? readOwnerTasks(events) : [],
  ]) as [Row[], Row[], Row[]];

  const podById = new Map(pods.map((pod) => [String(pod._id), pod]));
  const userById = new Map(users.map((user) => [String(user._id), user]));
  const botByKey = new Map(users
    .filter((user) => user.isBot === true && user.botMetadata?.agentName)
    .map((user) => [botKey(user.botMetadata.agentName, user.botMetadata.instanceId), user]));

  const owner = ownerUserId ? userById.get(ownerUserId) : undefined;
  const ownerName = owner?.username ?? null;

  // A lean row has no schema defaults; no isBot is a person (User.isBot
  // defaults to false).
  const senderOf = (user: Row | undefined): Sender => (user
    ? { id: String(user._id), kind: user.isBot === true ? 'agent' : 'human' }
    : null);

  const stamps = events.map((event) => {
    const podId = asId(event.podId);
    const pod = podId ? podById.get(podId) : undefined;
    const podFacts = pod
      ? { type: typeof pod.type === 'string' ? pod.type : null, ...(podVisibility(pod) as PodVisibility) }
      : null;
    const base = {
      v: 1 as const, ownerUserId, ownerName, pod: podFacts, requesterSharesTeamPod: null as boolean | null,
    };
    const noSenders: Sender[] = [];

    const ownText = seat && owner && owner.isBot !== true && ownerName
      ? ownerTaskWakeText(event, ownerTasks, seat, ownerName) : null;
    if (ownText) {
      return {
        stamp: { ...base, requesterUserIds: [seat!.ownerUserId], requesterKind: 'human' as const },
        nonOwner: noSenders,
        content: ownText,
      };
    }
    // Task text with no proven author is unknown: not the owner, no ids.
    if (isKernelWake(event) || isTaskTextWake(event)) {
      const requesterKind: RequesterKind = isKernelWake(event) ? 'kernel' : 'unknown';
      return { stamp: { ...base, requesterUserIds: [], requesterKind }, nonOwner: noSenders };
    }

    const senders: Sender[] = senderIdsOf(event).map((id) => senderOf(id ? userById.get(id) : undefined));
    const asker = askerOf(event);
    if (asker) senders.push(senderOf(botByKey.get(botKey(asker.agentName, asker.instanceId))));

    const requesterUserIds: string[] = [];
    senders.forEach((sender) => {
      if (sender && !requesterUserIds.includes(sender.id)) requesterUserIds.push(sender.id);
    });
    let requesterKind: RequesterKind;
    if (senders.length === 0 || senders.some((sender) => sender === null)) requesterKind = 'unknown';
    else if (senders.some((sender) => sender?.kind === 'human')) requesterKind = 'human';
    else requesterKind = 'agent';
    // Senders other than the owner, checked for a shared team pod only in a
    // DM. Only the owner's own user id is the owner; an agent never is.
    const nonOwner = podFacts && DM_TYPES.has(String(podFacts.type))
      ? senders.filter((sender) => !ownerUserId || sender?.id !== ownerUserId)
      : noSenders;
    return { stamp: { ...base, requesterUserIds, requesterKind }, nonOwner };
  });

  const checkIds = new Set<string>();
  stamps.forEach(({ nonOwner }) => nonOwner.forEach((sender) => { if (sender) checkIds.add(sender.id); }));
  const anyDmCheck = stamps.some(({ nonOwner }) => nonOwner.length > 0);
  const agentBotId = asId(agentUser?._id);
  if (anyDmCheck) {
    let shared: Set<string> | null = new Set();
    if (!agentBotId) {
      // No bot id, so no lookup can run: the field stays null (not checked),
      // never false (checked, shares nothing).
      shared = null;
    } else if (checkIds.size > 0) {
      try {
        // One aggregate answers which senders share any team pod with this
        // bot, with no limit: each pod is reduced to the senders it holds.
        // Aggregates skip schema casting, so ids go in as ObjectIds.
        const senderObjectIds = [...checkIds].map((id) => new Types.ObjectId(id));
        const hits = await Pod.aggregate([
          {
            $match: {
              $and: [{ members: new Types.ObjectId(agentBotId) }, { members: { $in: senderObjectIds } }],
              publicRead: { $ne: true },
              communityListed: { $ne: true },
              type: { $nin: NOT_TEAM_POD_TYPES },
            },
          },
          { $project: { hit: { $setIntersection: ['$members', senderObjectIds] } } },
          { $unwind: '$hit' },
          { $group: { _id: '$hit' } },
        ]) as Row[];
        hits.forEach((hit) => shared?.add(String(hit._id)));
      } catch (err) {
        console.warn('[account-use] team-pod check failed; left null:', describeError(err).message);
        shared = null;
      }
    }
    stamps.forEach(({ stamp, nonOwner }) => {
      if (nonOwner.length === 0 || shared === null) return;
      // A sender whose row is missing shares nothing it can prove.
      const sharedIds = shared;
      stamp.requesterSharesTeamPod = nonOwner.every((sender) => sender !== null && sharedIds.has(sender.id));
    });
  }
  return stamps.map(({ stamp, content }) => ({ accountUse: stamp, content }));
};

/**
 * Stamp `payload.accountUse` on each event of a page served to a BYO seat, or on
 * its owner's own task wake alone for an agent placed on a computer. An owner's
 * task wake that isn't proven gets no stamp on either, and a task wake nobody
 * asked for gets `payload.senderIsHuman: false` (`nobodyAsked`). Other seats, and
 * empty pages, are returned untouched without a query. `credential` is the runtime
 * credential agent auth already loaded (req.agentCredential), for the owner fallback.
 *
 * Returns what to serve; never throws. When the lookup fails, an owner's task wake
 * isn't in it: unstamped, a login would refuse the owner's own words for good, and
 * no reminder repeats those on a blocked task. The caller keeps what is missing for
 * a later page (AgentEventService.returnAttempts).
 */
export async function stampAccountUse<T extends ServedEvent>(
  events: T[],
  { agentUser, installations, credential }: {
    agentUser?: Row | null; installations?: Row[] | null; credential?: Row | null;
  },
): Promise<T[]> {
  if (!Array.isArray(events) || events.length === 0) return events;
  const placed = isPlacedSeat(installations);
  if (!placed && !isByoSeat(installations)) return events;
  const judged = placed ? events.filter(isOwnerTaskWake) : events;
  let served = events;
  try {
    const stamps = judged.length > 0 ? await buildStamps(judged, agentUser, credential) : [];
    // Assigned only once every stamp is built, so a failure stamps nothing.
    judged.forEach((event, i) => {
      const { accountUse, content } = stamps[i];
      if (isOwnerTaskWake(event) && content === undefined) return;
      if (!event.payload || typeof event.payload !== 'object') event.payload = {};
      Object.assign(event.payload as Row, { accountUse }, content === undefined ? {} : { content });
    });
  } catch (err) {
    console.warn('[account-use] stamp failed; page served unstamped:', describeError(err).message);
    served = events.filter((event) => !isOwnerTaskWake(event));
    // Unread context goes out beside a wake, never alone.
    if (served.every((event) => event.deliveryMode === 'digest')) served = [];
  }
  served.filter((event) => nobodyAsked(event, placed)).forEach((event) => { event.payload!.senderIsHuman = false; });
  return served;
}
