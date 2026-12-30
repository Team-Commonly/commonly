/**
 * F837: tells the people when one agent's request to another wasn't taken.
 *
 * An own-machine agent on its owner's personal login works only for that owner,
 * so it refuses every other agent (docs/agents/byo-account-use.md). The refusal
 * stays. The CLI tells nobody about it, because a message to the asking agent
 * would wake that agent into a paid turn, so neither person heard.
 *
 * The CLI does ack the refused event with the reason `account-not-owner`. On
 * that ack the server posts one line under the refusing agent, naming whose
 * login it runs on and what its owner can do instead. A system line wakes no
 * agent. It posts once a UTC day for each asking and refusing agent in a pod.
 * An agent whose key wasn't made for its owner counts nobody as the owner, so
 * nothing posts for another agent's request: the line would send them to it for
 * nothing. When its owner asks it themselves, or gives it a task, a line says that
 * it needs a new key and links to where they make one (noteNewKeyNeeded). An agent
 * placed on a computer gets that second line only.
 *
 * Two agents' direct message has no people in it, so a request refused there is
 * told in the newest team pod that both agents and both owners are in, never one
 * open to strangers. With no such pod the line stays in the direct message,
 * which both people can open. So can anyone who shares a pod with either agent,
 * so there, and in a pod open to strangers, the line names no owner.
 */
import { asksThisAgent } from './mentionCoalesce';
import { isByoSeat, isPlacedSeat } from './accountUseStamp';
import { ownerItRunsFor } from './ownerTaskWakeService';
import { boardNameOf } from './taskAssigneeService';
import { AUTHORSHIP_FIELDS, ownerWroteTask } from './taskAuthorship';
import { connectPodFor } from './roomConnectService';
import { ownsRuntimeIdentity } from './runtimeIdentityOwnership';
import { escapeRegExp } from '../utils/escape';
import { resolveTokenAgentIdentity } from '../utils/agentTokenIdentity';
import { resolveAgentOwners, displayOwnerId } from './agentOwnerService';
import {
  emitNewKeyNeededLine, emitRequestNotTakenLine, hasNewKeyNeededLineSince, hasRequestNotTakenLineSince,
} from './systemActionLineService';
import { describeError } from '../utils/safeErrorLog';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Task = require('../models/Task');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');

/** The ack reason every wrapped CLI sends for a turn its owner didn't start. */
export const ACCOUNT_NOT_OWNER = 'account-not-owner';

// The events in which one agent asks another for something. A reaction, a task
// wake or a pod post nobody was addressed in isn't a request.
const REQUEST_EVENT_TYPES: ReadonlySet<unknown> = new Set(['chat.mention', 'thread.mention', 'dm.message']);
const DIRECT_POD_TYPES = ['agent-room', 'agent-dm', 'agent-admin'];
const OBJECT_ID = /^[a-f0-9]{24}$/i;
// The wakes that carry a board task's text.
const TASK_WAKE_FLAGS = ['assignedTaskWake', 'boardWake', 'leaseWarningTaskId'];
const TASKS_READ = 50;

type Row = Record<string, any>;
type MessageId = string | number | null;
type Owner = { _id: unknown; displayName?: string; username?: string };
type AckedEvent = {
  type?: unknown; agentName?: string; instanceId?: string; podId?: unknown;
  payload?: Row | null; delivery?: { outcome?: string; reason?: string } | null;
};
type Bot = {
  _id: unknown; username?: string; profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string; ownerUserId?: unknown };
};

// How many of the agents' shared pods are read when the asking agent has no owner
// on record, so each pod has to be asked who runs it there.
const SHARED_PODS_READ = 10;
const BOT_FIELDS = 'username profilePicture isBot botMetadata';
const inFlight = new Set<string>();

const keyOf = (bot: Bot): string => (
  `${String(bot.botMetadata?.agentName || bot.username || '').toLowerCase()}:${bot.botMetadata?.instanceId || 'default'}`
);
const labelOf = (bot: Bot): string => (
  AgentIdentityService.resolveAgentDisplayLabel(bot, bot.botMetadata?.agentName || bot.username || 'Agent')
);

const botNamed = (agentName: unknown, instanceId: unknown): Promise<Bot | null> => User.findOne({
  isBot: true,
  'botMetadata.agentName': AgentIdentityService.resolveAgentType(String(agentName || '')),
  'botMetadata.instanceId': String(instanceId || 'default'),
}).select(BOT_FIELDS).lean();

/**
 * Who asked this agent for something on the row, by user id, each with their first message.
 * What was held for an agent goes out as one wake of any type, and a private question can be joined to it (F849).
 */
const askersOf = (event: AckedEvent): Map<string, MessageId> => {
  const firstMessage = new Map<string, MessageId>();
  const payload = event.payload || {};
  const asks: Row[] = [
    ...(REQUEST_EVENT_TYPES.has(event.type) && asksThisAgent(payload) ? [payload] : []),
    ...(Array.isArray(payload.coalesced)
      ? payload.coalesced.filter((entry: Row) => entry && (!entry.notAnAsk || entry.kind === 'question')) : []),
  ];
  asks.forEach((ask) => {
    const id = String(ask.userId ?? '');
    if (OBJECT_ID.test(id) && !firstMessage.has(id)) firstMessage.set(id, (ask.messageId as MessageId) ?? null);
  });
  return firstMessage;
};

/** The agents among them. */
const askingAgents = async (event: AckedEvent): Promise<Array<{ bot: Bot; messageId: MessageId }>> => {
  const payload = event.payload || {};
  const firstMessage = askersOf(event);
  const asker = event.type === 'agent.ask' && payload.fromAgent
    ? await botNamed(payload.fromAgent, payload.fromInstanceId) : null;
  if (asker) firstMessage.set(String(asker._id), null);
  if (firstMessage.size === 0) return [];
  const bots = await User.find({ _id: { $in: [...firstMessage.keys()] }, isBot: true })
    .select(BOT_FIELDS).lean() as Bot[];
  return bots.map((bot) => ({ bot, messageId: firstMessage.get(String(bot._id)) ?? null }));
};

type Place = { podId: string; open: boolean; moved: boolean };

const isOpen = (pod: Row): boolean => pod.publicRead === true || pod.communityListed === true;

/** The newest pod, closed to strangers, that the two agents and both their owners are in. */
const podWithBothPeople = async (refusing: Bot, ownerId: unknown, asking: Bot): Promise<Row | null> => {
  const askerOwnerId = asking.botMetadata?.ownerUserId;
  const pods = await Pod.find({
    members: { $all: [refusing._id, asking._id, ownerId, ...(askerOwnerId ? [askerOwnerId] : [])] },
    type: { $nin: DIRECT_POD_TYPES },
    publicRead: { $ne: true },
    communityListed: { $ne: true },
  }).sort({ updatedAt: -1 }).limit(SHARED_PODS_READ).select('_id members').lean() as Row[];
  for (const pod of pods) {
    const askerOwner = askerOwnerId
      // eslint-disable-next-line no-await-in-loop -- bounded by SHARED_PODS_READ, first match wins
      || displayOwnerId(await resolveAgentOwners({ podId: pod._id, agentUser: { ...asking, isBot: true } }));
    if (askerOwner && isListedPodMember(pod, askerOwner)) return pod;
  }
  return null;
};

/** Where the line goes. Null when the pod is gone. */
const placeFor = async (podId: unknown, refusing: Bot, ownerId: unknown, asking: Bot): Promise<Place | null> => {
  const pod = await Pod.findById(podId).select('_id type publicRead communityListed').lean() as Row | null;
  if (!pod) return null;
  if (!DIRECT_POD_TYPES.includes(String(pod.type))) return { podId: String(pod._id), open: isOpen(pod), moved: false };
  const shared = await podWithBothPeople(refusing, ownerId, asking);
  // In a direct message an agent on an API key can refuse too, so without a
  // team pod to go by, the line can't say it is a login.
  return shared
    ? { podId: String(shared._id), open: false, moved: true }
    : { podId: String(pod._id), open: true, moved: false };
};

const startOfUtcDay = (now: Date): Date => (
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
);

const failed = (err: unknown): false => {
  console.warn('[request-not-taken] notice failed:', describeError(err).message);
  return false;
};

/**
 * Called with the event an agent just acked, and what its token signed in as.
 * Returns how many lines posted. Never throws: the ack already stands.
 */
export async function noteRequestNotTaken({ event, agentUser, installations, credential, now = new Date() }: {
  event: AckedEvent; agentUser?: Bot | null; installations?: Row[] | null;
  credential?: { ownerUserId?: unknown } | null; now?: Date;
}): Promise<number> {
  if (event?.delivery?.outcome !== 'no_action' || event.delivery.reason !== ACCOUNT_NOT_OWNER) return 0;
  // Only an agent on its owner's own machine is ever told whose requests to take.
  // One placed on a computer works that out itself, from the same owner.
  const connected = isByoSeat(installations);
  if (!agentUser || !(connected || isPlacedSeat(installations))) return 0;
  const refusing = agentUser;
  let posted = 0;
  try {
    // The owner the CLI was told (accountUseStamp), and no other: it takes
    // requests from that person only.
    const ownerId = ownerItRunsFor(refusing, credential?.ownerUserId);
    if (!ownerId) return await noteNewKeyNeeded(event, refusing, now) ? 1 : 0;
    if (!connected) return 0;
    const asking = await askingAgents(event);
    if (asking.length === 0) return 0;

    const owner = await User.findOne({ _id: ownerId, isBot: { $ne: true } })
      .select('displayName username').lean() as Owner | null;
    if (!owner) return 0;

    for (const { bot, messageId } of asking) {
      // Each on its own: one that fails doesn't cost the next asker its line.
      // eslint-disable-next-line no-await-in-loop -- a row carries at most nine messages
      if (await tell({ event, refusing, owner, bot, messageId, now }).catch(failed)) posted += 1;
    }
  } catch (err) {
    failed(err);
  }
  return posted;
}

/** The people whose own request this row was: they asked in chat, or wrote a task this wake can be about. */
const peopleAsking = async (event: AckedEvent, refusing: Bot): Promise<Map<string, MessageId>> => {
  const asked = askersOf(event);
  if (TASK_WAKE_FLAGS.some((flag) => event.payload?.[flag])) {
    const boardName = boardNameOf(resolveTokenAgentIdentity(refusing as never));
    const rows = boardName ? await Task.find({
      podId: event.podId,
      $or: [
        { status: 'pending', assignee: new RegExp(`^${escapeRegExp(boardName)}$`, 'i') },
        // A warning about a claim names its task, which is claimed and may have lost its assignee.
        ...(event.payload?.leaseWarningTaskId ? [{ taskId: String(event.payload.leaseWarningTaskId) }] : []),
      ],
      // 'claimed' sorts before 'pending', so a long list can't push that task out.
    }).select(AUTHORSHIP_FIELDS).sort({ status: 1, _id: -1 }).limit(TASKS_READ).lean() as Row[] : [];
    rows.forEach((row) => {
      // Whoever wrote the title it has now, who needn't be who created it.
      const by = String(row.authorship?.title?.by ?? '');
      const seat = { ownerUserId: by, agentUserId: String(refusing._id), boardName };
      if (OBJECT_ID.test(by) && !asked.has(by) && ownerWroteTask(row, seat)) asked.set(by, null);
    });
  }
  if (asked.size === 0) return asked;
  const people = new Set((await User.find({ _id: { $in: [...asked.keys()] }, isBot: { $ne: true } })
    .select('_id').lean() as Bot[]).map((person) => String(person._id)));
  return new Map([...asked].filter(([id]) => people.has(id)));
};

/**
 * The agent refused the person it belongs to, because its key was made for
 * somebody else or doesn't say for whom. Only a new key changes that. The line
 * is for someone who may make one: `ownsRuntimeIdentity` is the key route's rule.
 */
async function noteNewKeyNeeded(event: AckedEvent, refusing: Bot, now: Date): Promise<boolean> {
  const { agentName, instanceId } = resolveTokenAgentIdentity(refusing as never);
  if (!agentName) return false;
  let owner: { id: string; messageId: MessageId } | null = null;
  for (const [id, messageId] of await peopleAsking(event, refusing)) {
    // eslint-disable-next-line no-await-in-loop -- a handful of askers, first match wins
    if ((await ownsRuntimeIdentity(id, agentName.toLowerCase(), instanceId.toLowerCase())).owned) {
      owner = { id, messageId };
      break;
    }
  }
  const pod = owner && await Pod.findById(event.podId).select('_id type publicRead communityListed members').lean() as Row | null;
  if (!owner || !pod) return false;

  const podId = String(pod._id);
  const agentKey = keyOf(refusing);
  const flightKey = `${podId}:${agentKey}:new-key`;
  if (inFlight.has(flightKey)) return false;
  inFlight.add(flightKey);
  try {
    if (await hasNewKeyNeededLineSince(podId, agentKey, startOfUtcDay(now)).catch(failed)) return false;
    // Everyone in the pod can read the payload, so it names another pod of the
    // owner's only in their own direct message with the agent. With none, the link
    // opens the agent's settings. The connect page takes no direct message or public pod.
    const here = !DIRECT_POD_TYPES.includes(String(pod.type)) && pod.publicRead !== true && isListedPodMember(pod, owner.id);
    let connectPodId = here ? podId : null;
    if (pod.type === 'agent-room') connectPodId = await connectPodFor({ agentName, instanceId }, owner.id, podId);
    await emitNewKeyNeededLine({
      podId,
      actorUserId: String(refusing._id),
      actorUsername: refusing.username || String(event.agentName),
      actorAvatarUrl: refusing.profilePicture || null,
      actorIsBot: true,
      agentLabel: labelOf(refusing),
      agentKey,
      connectPodId,
      // As with the line above, strangers aren't shown who the owner is.
      messageId: isOpen(pod) ? null : owner.messageId,
      threadRootId: isOpen(pod) ? null : (event.payload?.threadRootId as MessageId) ?? null,
    });
    return true;
  } finally {
    inFlight.delete(flightKey);
  }
}

async function tell({ event, refusing, owner, bot, messageId, now }: {
  event: AckedEvent; refusing: Bot; owner: Owner; bot: Bot; messageId: MessageId; now: Date;
}): Promise<boolean> {
  const place = await placeFor(event.podId, refusing, owner._id, bot);
  if (!place) return false;

  const agentKey = keyOf(refusing);
  const askerKey = keyOf(bot);
  // The day check reads and then writes, so two acks at once in one process
  // would both pass it. Across replicas the worst case is one extra line.
  const flightKey = `${place.podId}:${agentKey}:${askerKey}`;
  if (inFlight.has(flightKey)) return false;
  inFlight.add(flightKey);
  try {
    // Not known counts as not told: a second line is better than none.
    if (await hasRequestNotTakenLineSince(place.podId, agentKey, askerKey, startOfUtcDay(now)).catch(failed)) return false;
    await emitRequestNotTakenLine({
      podId: place.podId,
      actorUserId: String(refusing._id),
      actorUsername: refusing.username || String(event.agentName),
      actorAvatarUrl: refusing.profilePicture || null,
      actorIsBot: true,
      agentLabel: labelOf(refusing),
      agentKey,
      askerLabel: labelOf(bot),
      askerKey,
      ownerName: String(owner.displayName || owner.username || '').trim() || null,
      open: place.open,
      messageId: place.moved ? null : messageId,
      threadRootId: place.moved ? null : (event.payload?.threadRootId as MessageId) ?? null,
    });
    return true;
  } finally {
    inFlight.delete(flightKey);
  }
}
