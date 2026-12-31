/**
 * A Bring your own agent its owner started without a sandbox (`--unsandboxed`,
 * Codex on native Windows, or on Linux where bubblewrap can't start)
 * answers only while every pod it is in is invite-only and neither publicly
 * readable nor listed (cli/src/lib/workspace-trust.js podIsConfirmedPrivate).
 * One open pod silences it in all of them, its owner's private chat included:
 * the CLI refuses each turn, but the agent keeps polling, so it reads as
 * connected. This says why in the chat, and what to do about it:
 *
 * - when the CLI reports that it refused something a person wrote, where they
 *   wrote it (F872);
 * - when the pod's owner changes a setting that takes it out of qualifying, for
 *   each such agent in it;
 * - when such an agent is added to an open pod;
 * - on a person's @mention of such an agent in an open pod, for one that isn't
 *   running to refuse it.
 *
 * At most once per agent, pod and UTC day, whichever comes first. So each line
 * lists every open pod the agent is in: fixing only the one it was told about
 * would leave it silent until the next day. A pod's name mustn't reach people
 * who aren't in it, so only the owner's private chat with the agent names them,
 * and only those the owner is in.
 *
 * Except for a refusal, the signal is `botMetadata.hostUnconfined`, which
 * `/host-unconfined` sets when an unconfined run starts. Only the owner's
 * `commonly agent clear-unsandboxed` clears it
 * (routes/registry/agent-tokens.ts), not a later sandboxed run or a new key, so
 * those lines say only what stays true ("has been run without a sandbox") and
 * "may not answer", never that it won't.
 */

import { installationIdentityFilter } from './agentInstallationIdentity';
import { ownsRuntimeIdentity } from './runtimeIdentityOwnership';
import { emitUnsandboxedPodLine, hasUnsandboxedLineSince } from './systemActionLineService';
import { describeError } from '../utils/safeErrorLog';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');

type PodSettings = { publicRead?: unknown; communityListed?: unknown; joinPolicy?: unknown } | null;
type PodRow = NonNullable<PodSettings> & { _id: unknown; name?: string; type?: string; members?: unknown[] };
type MessageId = string | number | null;
type Placement = { messageId: MessageId; threadRootId?: MessageId };

type UnsandboxedAgent = {
  _id: unknown;
  username?: string;
  profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string; hostUnconfined?: unknown };
};

/**
 * The CLI's own test, read the way `/api/agents/runtime/installations` reports
 * a pod: a missing flag is false and a missing joinPolicy is open.
 */
export const podQualifiesForUnsandboxed = (pod: PodSettings): boolean => Boolean(pod)
  && pod?.publicRead !== true
  && pod?.communityListed !== true
  && pod?.joinPolicy === 'invite-only';

export const startOfUtcDay = (now: Date): Date => new Date(
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
);

// The once-a-day check and its insert run one at a time per pod and agent, so
// two mentions at once (or a mention beside a settings change) can't both pass
// the check before either line exists. In-process: a second replica can still
// race, as with the other once-a-day lines; the worst case is a repeated line.
const inFlight = new Map<string, Promise<unknown>>();
export const oneAtATime = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const next = (inFlight.get(key) || Promise.resolve()).catch(() => undefined).then(run);
  inFlight.set(key, next);
  const clear = () => { if (inFlight.get(key) === next) inFlight.delete(key); };
  next.then(clear, clear);
  return next;
};

// More names than this make a list nobody reads; the rest are counted.
const PODS_NAMED = 5;

/** The person in this private chat with the agent, when the agent is theirs. */
const ownerInPrivateChat = async (
  pod: PodRow | undefined, agent: UnsandboxedAgent, agentName: string, instanceId: string,
): Promise<string | null> => {
  if (pod?.type !== 'agent-room') return null;
  const others = (pod.members || []).map(String).filter((id) => id !== String(agent._id));
  if (others.length !== 1) return null;
  // Not known to be the owner: the line goes out and names nothing.
  const ownership = await ownsRuntimeIdentity(others[0], agentName, instanceId).catch(() => ({ owned: false }));
  return ownership.owned ? others[0] : null;
};

/**
 * What keeps the agent quiet: the pods it is in that don't qualify, told the way
 * people in `podId` may hear it. The same pods as `/api/agents/runtime/installations`
 * lists, which is what the CLI judges. Null when they all qualify.
 */
const openPodsFor = async (podId: string, agent: UnsandboxedAgent, agentName: string, instanceId: string) => {
  const installs = await AgentInstallation.find({ ...installationIdentityFilter(agentName, instanceId), status: 'active' })
    .select('podId').lean() as Array<{ podId?: unknown }>;
  const installedIn = [...new Set(installs.map((install) => String(install.podId ?? '')).filter(Boolean))];
  const pods = await Pod.find({
    $or: [{ _id: { $in: installedIn } }, { type: 'agent-admin', members: agent._id }],
  }).select('_id name type members publicRead communityListed joinPolicy').sort({ _id: 1 }).lean() as PodRow[];
  const found = new Set(pods.map((pod) => String(pod._id)));
  // The CLI counts a pod that no longer exists as open too.
  const gone = installedIn.filter((id) => !found.has(id)).length;
  const open = pods.filter((pod) => !podQualifiesForUnsandboxed(pod));
  if (open.length + gone === 0) return null;

  const here = open.find((pod) => String(pod._id) === podId);
  const others = open.filter((pod) => pod !== here);
  const ownerId = await ownerInPrivateChat(pods.find((pod) => String(pod._id) === podId), agent, agentName, instanceId);
  const named = ownerId
    ? others.filter((pod) => pod.name && isListedPodMember(pod, ownerId)).slice(0, PODS_NAMED)
    : [];
  return {
    here: Boolean(here),
    podNames: named.map((pod) => String(pod.name)),
    elsewhere: others.length + gone - named.length,
    // "Who can join" is all an owner can change in the app. It closes neither a
    // public pod nor a listed one. That an unnamed pod is one stays unsaid.
    leaveOnly: [here, ...named].some((pod) => pod?.publicRead === true || pod?.communityListed === true),
  };
};

const postOnceToday = (
  podId: string, agent: UnsandboxedAgent, agentName: string, instanceId: string, now: Date,
  { refused = false, ...placement }: Placement & { refused?: boolean },
): Promise<boolean> => {
  const agentKey = `${agentName}:${instanceId}`;
  return oneAtATime(`${podId}|${agentKey}`, async () => {
    if (await hasUnsandboxedLineSince(podId, agentKey, startOfUtcDay(now))) return false;
    const openPods = await openPodsFor(podId, agent, agentName, instanceId);
    if (!openPods) return false;
    await emitUnsandboxedPodLine({
      podId,
      actorUserId: String(agent._id),
      actorUsername: agent.username || agentName,
      actorAvatarUrl: agent.profilePicture || null,
      actorIsBot: true,
      agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
      agentKey,
      messageId: placement.messageId,
      threadRootId: placement.threadRootId ?? null,
      refused,
      ...openPods,
    });
    return true;
  });
};

/** The CLI's reasons for refusing a turn because a pod the agent is in is open. */
const OPEN_POD_REFUSALS: ReadonlySet<unknown> = new Set(['host-cannot-confine-turn', 'unconfined-pod-not-private']);
const MESSAGE_EVENT_TYPES: ReadonlySet<unknown> = new Set(['chat.mention', 'thread.mention', 'dm.message', 'message.posted']);
const OBJECT_ID = /^[a-f0-9]{24}$/i;

type EventMessage = {
  userId?: unknown; messageId?: MessageId; threadRootId?: MessageId; triggerAuthor?: unknown; coalesced?: unknown;
};
type MessageEvent = { type?: unknown; payload?: EventMessage | null };
type AckedEvent = MessageEvent & {
  agentName?: string; instanceId?: string; podId?: unknown; delivery?: { outcome?: string; reason?: string } | null;
};

/**
 * The messages a person wrote on these events, in order: an event's own, then
 * any that waited and were joined to it. A reaction, a board change and a private
 * question carry no message id, and a comment on a post isn't in the chat, so it
 * carries none.
 */
export const personsMessages = async (events: MessageEvent[]): Promise<Placement[]> => {
  const messages = events.flatMap(({ type, payload }) => [
    ...(payload && MESSAGE_EVENT_TYPES.has(type) && payload.triggerAuthor !== 'kernel' ? [payload] : []),
    ...(Array.isArray(payload?.coalesced) ? payload.coalesced as EventMessage[] : []),
  ].filter((message) => message?.messageId && OBJECT_ID.test(String(message.userId ?? '')))
    .map((message) => ({
      userId: String(message.userId),
      messageId: message.messageId ?? null,
      // A joined message says its thread only when it isn't the event's own.
      threadRootId: (message.threadRootId === undefined ? payload?.threadRootId : message.threadRootId) ?? null,
    })));
  if (messages.length === 0) return [];
  const people = new Set((await User.find({
    _id: { $in: messages.map((message) => message.userId) }, isBot: { $ne: true },
  }).select('_id').lean() as Array<{ _id: unknown }>).map((person) => String(person._id)));
  return messages.filter((message) => people.has(message.userId))
    .map(({ messageId, threadRootId }) => ({ messageId, threadRootId }));
};

/**
 * Called with the event an agent just acked. When its computer refused the turn
 * because of an open pod, and a person had written, the chat they wrote in says
 * so. Never throws: the ack already stands.
 */
export async function noteUnsandboxedRefusal({ event, agentUser, now = new Date() }: {
  event: AckedEvent; agentUser?: UnsandboxedAgent | null; now?: Date;
}): Promise<boolean> {
  if (event?.delivery?.outcome !== 'no_action' || !OPEN_POD_REFUSALS.has(event.delivery.reason)) return false;
  if (!agentUser || !event.agentName || !event.podId) return false;
  try {
    const [message] = await personsMessages([event]);
    if (!message) return false;
    return await postOnceToday(
      String(event.podId), agentUser, event.agentName, event.instanceId || 'default', now, { ...message, refused: true },
    );
  } catch (err) {
    console.warn('[unsandboxed-pod] refusal notice failed:', describeError(err).message);
    return false;
  }
}

/**
 * An agent was just added to a pod. If it was last started without a sandbox and
 * the pod is open, the pod says so before anyone waits for an answer. Never
 * throws: the agent is in the pod either way.
 */
export async function noteUnsandboxedAgentAdded({ podId, agentUser, agentName, instanceId, now = new Date() }: {
  podId: unknown; agentUser?: UnsandboxedAgent | null; agentName: string; instanceId?: string | null; now?: Date;
}): Promise<boolean> {
  // Nothing is read for any other agent.
  if (agentUser?.botMetadata?.hostUnconfined !== true) return false;
  try {
    const pod = await Pod.findById(podId).select('publicRead communityListed joinPolicy').lean() as PodSettings;
    if (!pod || podQualifiesForUnsandboxed(pod)) return false;
    return await postOnceToday(String(podId), agentUser, agentName, instanceId || 'default', now, { messageId: null });
  } catch (err) {
    console.warn('[unsandboxed-pod] notice for an added agent failed:', describeError(err).message);
    return false;
  }
}

/**
 * After the pod's owner changed who can join or who can read it. Posts one line
 * per agent in the pod that was last started without a sandbox, when the pod no
 * longer qualifies. Returns how many lines it posted.
 */
export async function noteUnsandboxedPodSettingsChange({
  podId, now = new Date(),
}: { podId: string; now?: Date }): Promise<number> {
  const pod = await Pod.findById(podId).select('publicRead communityListed joinPolicy').lean() as PodSettings;
  if (!pod || podQualifiesForUnsandboxed(pod)) return 0;
  const installs = await AgentInstallation.find({ podId, status: 'active' })
    .select('agentName instanceId').lean() as Array<{ agentName: string; instanceId?: string }>;
  let posted = 0;
  for (const install of installs) {
    const instanceId = install.instanceId || 'default';
    // eslint-disable-next-line no-await-in-loop
    const agent = await User.findOne({
      isBot: true,
      'botMetadata.agentName': install.agentName,
      'botMetadata.instanceId': instanceId,
      'botMetadata.hostUnconfined': true,
    }).select('username profilePicture botMetadata').lean() as UnsandboxedAgent | null;
    if (!agent) continue;
    // A second toggle the same day says nothing new.
    // eslint-disable-next-line no-await-in-loop
    if (await postOnceToday(podId, agent, install.agentName, instanceId, now, { messageId: null })) posted += 1;
  }
  return posted;
}

/**
 * A person @mentioned an agent last started without a sandbox, in a pod that
 * doesn't qualify. One reply to the mention, at most once per agent per UTC
 * day. The mention still queues.
 */
export async function noteUnsandboxedMention({
  podId, agentName, instanceId, senderId, messageId, threadRootId, now = new Date(),
}: {
  podId: string;
  agentName: string;
  instanceId: string;
  senderId: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  now?: Date;
}): Promise<boolean> {
  if (messageId === null) return false;
  // The pod first: in a pod that qualifies, which is the common case, nothing
  // else is read.
  const pod = await Pod.findById(podId).select('publicRead communityListed joinPolicy').lean() as PodSettings;
  if (!pod || podQualifiesForUnsandboxed(pod)) return false;
  const agent = await User.findOne({
    isBot: true,
    'botMetadata.agentName': agentName,
    'botMetadata.instanceId': instanceId,
    'botMetadata.hostUnconfined': true,
  }).select('username profilePicture botMetadata').lean() as UnsandboxedAgent | null;
  if (!agent) return false;
  const sender = await User.findById(senderId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!sender || sender.isBot) return false;
  const install = await AgentInstallation.findOne({ podId, agentName, instanceId, status: 'active' })
    .select('_id').lean();
  if (!install) return false;
  return postOnceToday(podId, agent, agentName, instanceId, now, { messageId, threadRootId });
}
