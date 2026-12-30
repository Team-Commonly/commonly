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
 *   3. nobody in particular: one of the agents that hear every message here,
 *      the pod's guide before the others.
 *
 * This only picks. agentMentionService delivers, and messageClaimHandoffService
 * passes the message on when the picked agent doesn't take it or fails. The caller
 * treats a lookup that throws as "no pick", which is the old fan-out.
 */
import { holdsReservedLabel } from '../constants/firstPartyDisplayNames';
import { classifyRuntime } from './agentStateService';
import { HOST_AGENT_NAME } from './askFallbackService';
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

const wakeSetting = (install: Install): unknown => (
  (install.config as { wakeOnMessage?: { enabled?: unknown } } | undefined)?.wakeOnMessage?.enabled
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

/** Whether an agent this message already went to can take it now. */
export const anyCanRunNow = async (podId: string, installs: Install[]): Promise<boolean> => (
  (await Promise.all(installs.map((install) => canRunNow(podId, install)))).some(Boolean)
);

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
    // Two of its names in one message are still one agent.
    if (named.length > 0) return new Set(named).size === 1 && named[0] ? { key: named[0] } : 'someone-else';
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
    && wakeSetting(install) !== false
  ));
  const checked = await Promise.all(candidates.map(async (install) => (
    await isOwnedBy(install, userId) && await canRunNow(podId, install) ? install : null
  )));
  const own = await latestFirst(checked.filter((install): install is Install => Boolean(install)), podId, botIdOf);
  return own[0] || null;
};

/** Agents by when they last spoke here, latest first; the rest in install order. */
async function latestFirst(
  installs: Install[], podId: string, botIdOf: UnnamedMessage['botIdOf'],
): Promise<Install[]> {
  if (installs.length < 2) return installs;

  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as {
    findLastMessagePerUserInPod: (podId: string, userIds: string[]) => Promise<Array<{ userId: string; createdAt: unknown }>>;
  };
  const ids = await Promise.all(installs.map((install) => botIdOf(keyOf(install))));
  const last = await PGMessage.findLastMessagePerUserInPod(podId, ids.filter((id): id is string => Boolean(id)));
  const spokeAt = new Map(installs.map((install, index) => {
    const row = last.find((entry) => String(entry.userId) === ids[index]);
    return [install, row ? new Date(row.createdAt as string | number | Date).getTime() || 0 : 0];
  }));
  // `targets` is in creation order and the sort is stable, so equals stay that way.
  return [...installs].sort((x, y) => (spokeAt.get(y) || 0) - (spokeAt.get(x) || 0));
}

/**
 * One of the agents that hear every message here, for a message that is nobody's
 * in particular. They all used to start on it, and more than one could answer.
 * The one this person was talking to comes first, then the pod's guide, then
 * whichever spoke here last.
 *
 * Null leaves them all their wake: with fewer than two there is nothing to
 * choose, and when none can run now the first to come back has it.
 */
export const oneListener = async (
  { podId, userId, targets, botIdOf }: Pick<UnnamedMessage, 'podId' | 'userId' | 'targets' | 'botIdOf'>,
  talkingKey: string | null = null,
): Promise<Install | null> => {
  // A hosted agent takes no ambient wake, whatever its setting says.
  const listening = targets.filter((install) => wakeSetting(install) === true && !hostedRunsNative(install));
  if (listening.length < 2) return null;
  // Several people's guides can share a pod: the asker's own, else the lowest id,
  // the order the hand-off uses (askFallbackService.hostInstallFor).
  const rank = (install: Install): number => {
    if (keyOf(install) === talkingKey) return 0;
    if (String(install.agentName || '').toLowerCase() !== HOST_AGENT_NAME) return 3;
    return String(install.installedBy || '') === userId ? 1 : 2;
  };
  const known = listening.filter((install) => rank(install) < 3).sort((x, y) => rank(x) - rank(y)
    || String(x.instanceId || 'default').localeCompare(String(y.instanceId || 'default')));
  /* eslint-disable no-await-in-loop -- in order, and the first is nearly always the answer */
  for (const install of known) if (await canRunNow(podId, install)) return install;
  const others = await latestFirst(listening.filter((install) => rank(install) === 3), podId, botIdOf);
  for (const install of others) if (await canRunNow(podId, install)) return install;
  /* eslint-enable no-await-in-loop */
  return null;
};

/**
 * The one agent that hears this message first, or null to leave every listening
 * agent its wake.
 *
 * An agent that asked this person something is their conversation whoever owns
 * it. Short of that, an agent running on someone else's machine isn't picked:
 * nobody named it, and its turn is on its owner's account. It can still be the
 * one listener, because its owner has it hear every message here.
 */
export async function pickFirstListener(
  message: UnnamedMessage,
): Promise<{ install: Install; via: 'talking-to' | 'own' | 'listener' } | null> {
  const { podId, userId, targets, askedKey } = message;
  const talking = askedKey ? { key: askedKey } : await talkingTo(message);
  if (talking && talking !== 'someone-else') {
    const install = targets.find((target) => keyOf(target) === talking.key);
    if (install && await canRunNow(podId, install)) {
      const runsElsewhere = !classifyRuntime(install as Parameters<typeof classifyRuntime>[0]).isNative;
      if (askedKey || !runsElsewhere || await isOwnedBy(install, userId)) return { install, via: 'talking-to' };
    }
  } else if (!talking) {
    const install = await ownAgent(message);
    if (install) return { install, via: 'own' };
  }
  // Their own agent doesn't step into a conversation held elsewhere, so a
  // conversation nobody above could take is a listener's too.
  const listener = await oneListener(message, talking && talking !== 'someone-else' ? talking.key : null);
  return listener ? { install: listener, via: 'listener' } : null;
}
