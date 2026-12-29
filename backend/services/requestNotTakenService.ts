/**
 * F837: tells the people when an agent didn't take someone else's request.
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
 * An agent with no owner on record refuses its real owner too, so nothing posts:
 * the line would send them to it for nothing.
 *
 * A person's own session (commonly-mcp's channel mode and Codex bridge) refuses
 * with the same reason, on a login or an API key: it hears its owner alone
 * either way. So its line uses the words for both and doesn't offer a key as the
 * way out.
 *
 * Two agents' direct message has no people in it, so a request refused there is
 * told in the newest team pod that both agents and both owners are in, never one
 * open to strangers. With no such pod the line stays in the direct message,
 * which both people can open. So can anyone who shares a pod with either agent,
 * so there, and in a pod open to strangers, the line names no owner.
 *
 * A person's request, or an agent's, also gives the owner a draft to ask it
 * themselves, where they can already read it (ownerAskService). That is told
 * once an hour, so an agent's later ask in a day can come without a line.
 */
import { setLine } from '../repositories/ownerAskRepository';
import { asksThisAgent } from './mentionCoalesce';
import { isByoSeat } from './accountUseStamp';
import { askOwnerAboutMessage } from './ownerAskService';
import { resolveAgentOwners, displayOwnerId } from './agentOwnerService';
import { emitRequestNotTakenLine, hasRequestNotTakenLineSince } from './systemActionLineService';
import { describeError } from '../utils/safeErrorLog';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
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

type Row = Record<string, any>;
type MessageId = string | number | null;
type Owner = { _id: unknown; displayName?: string; username?: string };
type AckedEvent = {
  type?: unknown; agentName?: string; instanceId?: string; podId?: unknown;
  payload?: Row | null; delivery?: { outcome?: string; reason?: string } | null;
};
type Bot = {
  _id: unknown; isBot?: boolean; displayName?: string; username?: string; profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string; ownerUserId?: unknown };
};

// How many of the agents' shared pods are read to find one with both people in it.
const SHARED_PODS_READ = 10;
const BOT_FIELDS = 'username displayName profilePicture isBot botMetadata';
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

/** Everyone who asked this agent for something on the row, each with their first message. */
const askers = async (event: AckedEvent): Promise<Array<{ bot: Bot; messageId: MessageId }>> => {
  const payload = event.payload || {};
  if (event.type === 'agent.ask') {
    const bot = payload.fromAgent ? await botNamed(payload.fromAgent, payload.fromInstanceId) : null;
    return bot ? [{ bot, messageId: null }] : [];
  }
  if (!REQUEST_EVENT_TYPES.has(event.type)) return [];
  const asks: Row[] = [
    ...(asksThisAgent(payload) ? [payload] : []),
    ...(Array.isArray(payload.coalesced) ? payload.coalesced.filter((entry: Row) => entry && !entry.notAnAsk) : []),
  ];
  const firstMessage = new Map<string, MessageId>();
  asks.forEach((ask) => {
    const id = String(ask.userId ?? '');
    if (OBJECT_ID.test(id) && !firstMessage.has(id)) firstMessage.set(id, (ask.messageId as MessageId) ?? null);
  });
  if (firstMessage.size === 0) return [];
  const bots = await User.find({ _id: { $in: [...firstMessage.keys()] } })
    .select(BOT_FIELDS).lean() as Bot[];
  return bots.map((bot) => ({ bot, messageId: firstMessage.get(String(bot._id)) ?? null }));
};

type Place = { podId: string; open: boolean; moved: boolean };

const isOpen = (pod: Row): boolean => pod.publicRead === true || pod.communityListed === true;

/** The newest pod, closed to strangers, that the two agents and both their owners are in. */
const podWithBothPeople = async (refusing: Bot, ownerId: unknown, asking: Bot): Promise<Row | null> => {
  const pods = await Pod.find({
    members: { $all: [refusing._id, asking._id, ownerId] },
    type: { $nin: DIRECT_POD_TYPES },
    publicRead: { $ne: true },
    communityListed: { $ne: true },
  }).sort({ updatedAt: -1 }).limit(SHARED_PODS_READ).select('_id members').lean() as Row[];
  for (const pod of pods) {
    const askerOwner = asking.botMetadata?.ownerUserId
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

/**
 * Called with the event an agent just acked, and what its token signed in as.
 * Returns how many lines posted. Never throws: the ack already stands.
 */
export async function noteRequestNotTaken({
  event, agentUser, installations, credential, userAgent, now = new Date(),
}: {
  event: AckedEvent; agentUser?: Bot | null; installations?: Row[] | null;
  credential?: { ownerUserId?: unknown } | null; userAgent?: unknown; now?: Date;
}): Promise<number> {
  if (event?.delivery?.outcome !== 'no_action' || event.delivery.reason !== ACCOUNT_NOT_OWNER) return 0;
  // Only an agent on its owner's own machine is ever told whose requests to take.
  if (!agentUser || !isByoSeat(installations)) return 0;
  const refusing = agentUser;
  // The MCP client's own name on every call it makes, which only picks the words.
  const ownSession = /^commonly-mcp\//.test(String(userAgent || ''));
  let posted = 0;
  try {
    const asking = await askers(event);
    if (asking.length === 0) return 0;

    // The owner the CLI was told (accountUseStamp), and no other: it takes
    // requests from that person only.
    const ownerId = refusing.botMetadata?.ownerUserId || credential?.ownerUserId;
    const owner = ownerId
      ? await User.findOne({ _id: ownerId, isBot: { $ne: true } }).select('displayName username').lean() as Owner | null
      : null;
    if (!owner) return 0;

    for (const { bot, messageId } of asking) {
      let ask: { id: string } | null = null;
      try {
        // eslint-disable-next-line no-await-in-loop -- a row carries at most nine messages
        ask = await askOwnerAboutMessage({
          podId: event.podId, agent: refusing, owner, asker: bot, messageId, runRequestId: event.payload?.runRequestId,
        });
      } catch (err) {
        console.warn('[request-not-taken] owner not asked:', describeError(err).message);
      }
      // eslint-disable-next-line no-await-in-loop
      const line = bot.isBot ? await tell({ event, refusing, owner, bot, messageId, ownSession, now, askId: ask?.id }) : null;
      // eslint-disable-next-line no-await-in-loop
      if (line && ask) await setLine(ask.id, line);
      if (line) posted += 1;
    }
  } catch (err) {
    console.warn('[request-not-taken] notice failed:', describeError(err).message);
  }
  return posted;
}

/** The id of the line it posted, or null. */
async function tell({ event, refusing, owner, bot, messageId, ownSession, now, askId }: {
  event: AckedEvent; refusing: Bot; owner: Owner; bot: Bot; messageId: MessageId; ownSession: boolean; now: Date; askId?: string;
}): Promise<string | null> {
  const place = await placeFor(event.podId, refusing, owner._id, bot);
  if (!place) return null;

  const agentKey = keyOf(refusing);
  const askerKey = keyOf(bot);
  // The day check reads and then writes, so two acks at once in one process
  // would both pass it. Across replicas the worst case is one extra line.
  const flightKey = `${place.podId}:${agentKey}:${askerKey}`;
  if (inFlight.has(flightKey)) return null;
  inFlight.add(flightKey);
  try {
    if (await hasRequestNotTakenLineSince(place.podId, agentKey, askerKey, startOfUtcDay(now))) return null;
    return await emitRequestNotTakenLine({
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
      open: place.open || ownSession,
      askId,
      messageId: place.moved ? null : messageId,
      threadRootId: place.moved ? null : (event.payload?.threadRootId as MessageId) ?? null,
    });
  } finally {
    inFlight.delete(flightKey);
  }
}
