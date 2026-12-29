/**
 * F842: who hears a person's message that names nobody.
 *
 * Every listening agent in the pod used to wake on it at once and race for the
 * claim. A hosted agent has no ambient wake, so it only read the message later,
 * as a digest: a person who added their own agent and then wrote to the pod was
 * answered by Scout. One agent now hears it first:
 *
 *   1. the agent the person is already talking to, Scout included;
 *   2. their own agent in this pod, when it can run now;
 *   3. nobody in particular: the pod's listening agents, as before.
 *
 * This only picks. agentMentionService delivers, and messageClaimHandoffService
 * passes the message on when the picked agent stays silent or fails. The caller
 * treats a lookup that throws as "no pick", which is the old fan-out.
 */
import { holdsReservedLabel } from '../constants/firstPartyDisplayNames';
import { classifyRuntime } from './agentStateService';
import { cloudRuntimeMayRun } from './cloudRuntimeOwnership';
import { hostedRunsNative, hostedStoppedAt } from './hostedEngine';
import { agentReach } from './neverConnectedMentionService';
import { joinedByMention, ownerOfInstall } from './runRequestService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

type Install = Record<string, unknown>;
type SpokenRow = { user_id?: unknown; content?: unknown; message_type?: unknown };

/** A conversation older than this is over, as adjacency reads it (ADR-018 D6.4). */
const TALKING_WINDOW_MS = 30 * 60 * 1000;
/** Top-level messages read back. A run of messages longer than this names no speaker. */
const TALKING_DEPTH = 12;

/** Off switch: `UNNAMED_OWN_AGENT_FIRST=0` brings the old fan-out back. */
export const ownAgentFirstOn = (): boolean => !/^(0|false|off|no)$/i.test(
  String(process.env.UNNAMED_OWN_AGENT_FIRST ?? '').trim(),
);

/** Whether this person is the only one among a pod's members, so nobody else can be meant. */
export const isOnlyPerson = async (members: unknown[] | undefined, userId: string): Promise<boolean> => {
  const ids = (members || []).map((member) => String(member));
  const rows = await User.find({ _id: { $in: ids } }).select('isBot').lean() as Array<{ _id: unknown; isBot?: boolean }>;
  const humans = rows.filter((row) => row && row.isBot !== true).map((row) => String(row._id));
  return humans.length === 1 && humans[0] === String(userId);
};

const keyOf = (install: Install): string => (
  `${String(install.agentName || '').toLowerCase()}:${String(install.instanceId || 'default').toLowerCase()}`
);

const canRunNow = async (podId: string, install: Install): Promise<boolean> => {
  if (hostedStoppedAt(install)) return false;
  const agentName = String(install.agentName || '');
  const instanceId = String(install.instanceId || 'default');
  // The rule its turn is refused by, before it starts. A hosted agent is metered
  // per owner instead.
  if (!hostedRunsNative(install) && !await cloudRuntimeMayRun(agentName, instanceId)) return false;
  const reach = await agentReach({ podId, agentName, instanceId });
  return reach?.state === 'reachable' || reach?.state === 'listening';
};

const isOwnedBy = async (install: Install, userId: string): Promise<boolean> => (
  (!joinedByMention(install) && String(install.installedBy || '') === userId)
  || (await ownerOfInstall(install)) === userId
);

export interface UnnamedMessage {
  podId: string;
  messageId: string;
  sentAt: number;
  userId: string;
  /** The installs this message can reach, oldest first. */
  targets: Install[];
  /** The agent whose question this message answers (F390), when there is one. */
  askedKey: string | null;
  /** The bot row id of an install's agent. */
  botIdOf: (key: string) => Promise<string | null>;
  /** The install key of the agent that wrote a message; null when a person did. */
  agentKeyOf: (authorId: string) => Promise<string | null>;
  /** Whether a message names this person's handle. */
  namesThem: (content: string) => boolean;
  /** One entry per handle a message names: the agent's key, or null for anyone else. */
  namedIn: (content: string) => Promise<Array<string | null>>;
  /** Whether this person is the only one in the pod. */
  onlyPerson: () => Promise<boolean>;
}

/**
 * Who this person was last talking to, from the pod's recent top-level messages.
 *
 * Their own latest run of messages is read as one ask: if one of them named an
 * agent, the rest are for that agent too. Otherwise the message before the run
 * decides, when it was said to them: it follows one of their own, names their
 * handle, or is an agent's and they are the only person here. System lines are
 * skipped, because nobody said them.
 *
 * `null` is no conversation. `'someone-else'` is one that isn't with a single
 * agent (a person, or two agents), so their own agent doesn't step into it.
 */
const talkingTo = async ({
  podId, messageId, sentAt, userId, agentKeyOf, namesThem, namedIn, onlyPerson,
}: UnnamedMessage): Promise<{ key: string } | 'someone-else' | null> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as {
    recentTopLevelBefore: (podId: string, beforeId: string, since: Date, limit: number) => Promise<SpokenRow[]>;
  };
  const rows = await PGMessage.recentTopLevelBefore(
    podId, messageId, new Date(sentAt - TALKING_WINDOW_MS), TALKING_DEPTH,
  );
  const spoken = rows
    .filter((row) => row.message_type !== 'system')
    .map((row) => ({ by: String(row.user_id || ''), content: String(row.content || '') }));

  let at = 0;
  for (; spoken[at]?.by === userId; at += 1) {
    // eslint-disable-next-line no-await-in-loop
    const named = await namedIn(spoken[at].content);
    if (named.length > 0) return named.length === 1 && named[0] ? { key: named[0] } : 'someone-else';
  }
  const speaker = spoken[at]?.by;
  if (!speaker) return null;
  let toThem = false;
  for (; spoken[at]?.by === speaker; at += 1) toThem = toThem || namesThem(spoken[at].content);
  toThem = toThem || spoken[at]?.by === userId;
  const key = await agentKeyOf(speaker);
  if (!key) return toThem ? 'someone-else' : null;
  return toThem || await onlyPerson() ? { key } : null;
};

/**
 * The person's own agent in this pod that can run now, or null. First-party
 * agents are left out: a person's Scout is installed by them too. So is one
 * whose owner turned its message wake off. An absent setting isn't that: a
 * hosted agent never has one.
 *
 * With several, the one that spoke here last, else the first installed. Never
 * two: one ask gets one answer.
 */
const ownAgent = async ({
  podId, userId, targets, botIdOf,
}: UnnamedMessage): Promise<Install | null> => {
  const candidates = targets.filter((install) => (
    !holdsReservedLabel(String(install.agentName || ''))
    && (install.config as { wakeOnMessage?: { enabled?: unknown } } | undefined)?.wakeOnMessage?.enabled !== false
  ));
  const checked = await Promise.all(candidates.map(async (install) => (
    await isOwnedBy(install, userId) && await canRunNow(podId, install) ? install : null
  )));
  const own = checked.filter((install): install is Install => Boolean(install));
  if (own.length < 2) return own[0] || null;

  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as {
    findLastMessagePerUserInPod: (podId: string, userIds: string[]) => Promise<Array<{ userId: string; createdAt: unknown }>>;
  };
  const ids = await Promise.all(own.map((install) => botIdOf(keyOf(install))));
  const last = await PGMessage.findLastMessagePerUserInPod(podId, ids.filter((id): id is string => Boolean(id)));
  const spokeAt = (index: number): number => {
    const row = last.find((entry) => String(entry.userId) === ids[index]);
    return row ? new Date(row.createdAt as string | number | Date).getTime() || 0 : 0;
  };
  // `targets` is in creation order, so the first of equals is the oldest install.
  let best = 0;
  own.forEach((_install, index) => { if (spokeAt(index) > spokeAt(best)) best = index; });
  return own[best];
};

/**
 * The one agent that hears this message first, or null for the old fan-out.
 *
 * An agent that asked this person something is their conversation whoever owns
 * it. Short of that, an agent running on someone else's machine isn't picked:
 * nobody named it, and its turn is on its owner's account.
 */
export async function pickFirstListener(
  message: UnnamedMessage,
): Promise<{ install: Install; via: 'talking-to' | 'own' } | null> {
  const { podId, userId, targets, askedKey } = message;
  const talking = askedKey ? { key: askedKey } : await talkingTo(message);
  if (talking === 'someone-else') return null;
  if (talking) {
    // Out of reach, or not theirs to wake: the pod's listeners hear it, as
    // before. Their own agent doesn't step into a conversation held elsewhere.
    const install = targets.find((target) => keyOf(target) === talking.key);
    if (!install || !await canRunNow(podId, install)) return null;
    const runsElsewhere = !classifyRuntime(install as Parameters<typeof classifyRuntime>[0]).isNative;
    if (!askedKey && runsElsewhere && !await isOwnedBy(install, userId)) return null;
    return { install, via: 'talking-to' };
  }
  const install = await ownAgent(message);
  return install ? { install, via: 'own' } : null;
}
