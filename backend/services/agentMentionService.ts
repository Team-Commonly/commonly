import { escapeRegExp } from '../utils/escape';
import { isNotOpenYet } from '../config/native-agents/apps';
import { workCueMarkerFor } from './agentWorkState';
import { hostedRunsNative } from './hostedEngine';
import {
  anyCanRunNow, isOnlyPerson, oneListener, ownAgentFirstOn, pickFirstListener,
} from './unnamedListenerService';
import { HEARD_ALONE_CUE, type UnnamedVia } from './unnamedMessage';
import {
  agentSeat, heldFor, ownerWrote, personActed, sendAllHeldIn,
} from './heldWakeService';
import type { HeldFor } from './heldWakeService';
import type { IHeldWake } from '../models/AgentEvent';
import {
  enqueueOnce, wasLeftACopy, wasTakenUp, wasWoken, whoHasIt, type OwedSend,
} from './owedWakeOnce';
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const AgentProfile = require('../models/AgentProfile');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const ThreadUserState = require('../models/pg/ThreadUserState') as {
  followByParticipation: (threadRootId: number, userId: string, podId: string) => Promise<boolean | null>;
};
// eslint-disable-next-line global-require
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { assertAgentRuntimeMayJoinPod, assertInstalledAgentMayJoinPod } = require('./outsiderGrantAgentJoinPolicy');
// eslint-disable-next-line global-require
const chatSummarizerService = require('./chatSummarizerService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { noteNeverConnectedMention, noteOfflineMention, isNeverConnectedAgent } = require('./neverConnectedMentionService') as {
  noteNeverConnectedMention: (args: {
    podId: string; agentName: string; instanceId: string; senderId: string;
    messageId: string | null; threadRootId?: string | number | null;
  }) => Promise<boolean>;
  noteOfflineMention: (args: {
    podId: string; agentName: string; instanceId: string; senderId: string;
    messageId: string | null; threadRootId?: string | number | null;
  }) => Promise<boolean>;
  isNeverConnectedAgent: (args: { podId: string; agentName: string; instanceId: string }) => Promise<boolean>;
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { noteUnsandboxedAgentAdded, noteUnsandboxedMention } = require('./unsandboxedPodLineService') as {
  noteUnsandboxedAgentAdded: (args: {
    podId: string; agentUser: unknown; agentName: string; instanceId: string;
  }) => Promise<boolean>;
  noteUnsandboxedMention: (args: {
    podId: string; agentName: string; instanceId: string; senderId: string;
    messageId: string | null; threadRootId?: string | number | null;
  }) => Promise<boolean>;
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const {
  approverFor, asksBeforeOthers, holdRunRequest, joinedByMention, noteRunRequestRefused, UNOWNED, wasRefused,
} = require('./runRequestService') as typeof import('./runRequestService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { noteStoppedMention, noteUnreachableAgentDm } = require('./stoppedMentionService') as {
  noteStoppedMention: (args: {
    podId: string; agentName: string; instanceId: string;
    messageId: string | null; threadRootId?: string | number | null;
  }) => Promise<boolean>;
  noteUnreachableAgentDm: (args: {
    podId: string; agentName: string; instanceId: string;
    messageId: string | null; threadRootId?: string | number | null;
  }) => Promise<boolean>;
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { cannotRunReason, handOffToHost, HOST_AGENT_NAME } = require('./askFallbackService') as typeof import('./askFallbackService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { maybeFireWelcomeWake } = require('./welcomeWakeService') as {
  maybeFireWelcomeWake: (opts: Record<string, unknown>) => Promise<unknown>;
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { resolveAgentDisplayLabel, buildAgentUsername, compareLabelClaimants } = require('./agentIdentityService') as {
  // The bot username an agent is issued; also a key the mention map resolves.
  buildAgentUsername: (agentType: string, instanceId: string) => string;
  // Which same-named claimant keeps the bare label (F740: and its display slug).
  compareLabelClaimants: (
    a: { instanceId?: string; agentName?: string },
    b: { instanceId?: string; agentName?: string },
  ) => number;
  resolveAgentDisplayLabel: (
    user: { username?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } } | null | undefined,
    fallback?: string,
  ) => string;
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { isPersonalPodType } = require('./podTypePolicyService') as {
  isPersonalPodType: (type: unknown) => boolean;
};

const ChatSummarizerService = chatSummarizerService.constructor as {
  getLatestPodSummary: (podId: string) => Promise<unknown>;
};

interface MentionTarget {
  agentName: string;
  instanceId: string;
}

interface MentionMapEntry {
  agentName: string;
  instanceId: string;
  displayName: string;
  displaySlug: string;
}

interface EnqueueMentionsOptions {
  podId: string;
  replyToMessageId?: string | null;
  // A caller with a typed return event can suppress only the generic
  // reply-edge wake. Explicit mentions and ambient delivery still work.
  suppressImplicitReply?: boolean;
  suppressImplicitReplyTarget?: MentionTarget;
  // A server-owned structured response already handled the input. Preserve
  // addressed @mentions without a second welcome, adjacent, or ambient wake.
  onlyExplicitMentions?: boolean;
  message: {
    content?: string;
    text?: string;
    source?: string;
    _id?: unknown;
    id?: unknown;
    messageType?: string;
    message_type?: string;
    createdAt?: unknown;
    created_at?: unknown;
    thread_root_id?: unknown;
    threadRootId?: unknown;
    thread?: unknown;
    replyTo?: { userId?: unknown } | null;
  };
  userId: string;
  username: string;
  // F856: this message's wake is saved with it, and is sent again until every
  // agent has it. Events carry its key, and `incomplete` says whether one is missing.
  owed?: OwedSend;
}

interface EnqueueDmOptions {
  podId: string;
  message: EnqueueMentionsOptions['message'];
  userId: string;
  username: string;
  owed?: OwedSend;
}

interface EnqueueResult {
  enqueued: string[];
  implicit: string[];
  skipped: string[];
  // ADR-018 D8 wake-on-message targets — additive so existing callers that
  // destructure only the mention fields keep working unchanged.
  woken: string[];
  // F757: handles that reached no agent because the identity labels couldn't
  // be read, less any that name a person (a person still gets the mention).
  // The sender is told (messageAgentDeliveryService).
  undelivered?: string[];
  // F842: it names only people in this pod, so no agent was meant to start and
  // the sender's page has nothing to warn about.
  forPeople?: true;
  // Agents this agent's post would have woken, held because agents here have
  // been waking each other too often. The post's answer says so (heldNotices).
  held?: HeldFor[];
  // F856, only for an owed send: a read or a write failed, so an agent may be
  // missing. One that isn't meant to be woken leaves nothing missing.
  incomplete?: boolean;
}

interface EnqueueDmResult {
  enqueued: string[] | boolean;
  skipped?: string[];
  reason?: string;
  held?: HeldFor[];
}

interface SummaryPayload {
  content: unknown;
  title: unknown;
  source: string;
  sourceLabel: string;
  channelName: string;
  channelUrl: null;
  messageCount: number;
  timeRange: unknown;
  summaryType: string;
}

interface SummaryEnqueueOptions {
  podId: string;
  instanceId: string;
  summary: Record<string, unknown> | null;
  pod: Record<string, unknown> | null;
}

interface SenderRow {
  isBot?: boolean;
  username?: string;
  displayName?: string;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string };
}

// The event types a mention can be enqueued as. Exported for the CLI's contract
// test: its cascade cap has to start from the same event population.
export const MENTION_EVENT_TYPES = ['chat.mention', 'thread.mention'] as const;

/**
 * Mention Aliases
 *
 * Maps @mention aliases to agent types
 * agentType = the runtime type (openclaw, commonly-bot, etc.)
 */
const MENTION_ALIASES: Record<string, string[]> = {
  // Scout was agentName 'guide' until 2026-08-13 (renamed pre-GTM while a
  // DB rename was still cheap). A real user onboarded under @guide — the
  // alias keeps their muscle memory and every old "@guide" in chat history
  // resolving. Aliases only bind on the single-install rule, so a future
  // agent actually NAMED 'guide' in the same pod takes precedence.
  scout: ['guide'],
};

const buildAliasMap = (): Map<string, string> => {
  const aliasMap = new Map<string, string>();
  Object.entries(MENTION_ALIASES).forEach(([agentType, aliases]) => {
    aliases.forEach((alias) => {
      aliasMap.set(alias.toLowerCase(), agentType);
    });
  });
  return aliasMap;
};

const aliasMap = buildAliasMap();

const extractMentions = (content = ''): string[] => {
  if (!content || typeof content !== 'string') return [];
  const mentions = new Set<string>();
  const regex = /@([a-z0-9_-]{2,})/gi;
  let match;
  // eslint-disable-next-line no-cond-assign
  while ((match = regex.exec(content)) !== null) {
    const raw = match[1]?.toLowerCase();
    if (!raw) continue;
    mentions.add(raw);
  }
  return Array.from(mentions);
};

const slugify = (value = ''): string => value
  .toString()
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9-]/g, '-')
  .replace(/-+/g, '-')
  .replace(/^-+|-+$/g, '');

// How firmly a key names one install when two installs claim it. A canonical
// username is a User row's username, and the identity-conflict refusal keeps
// two installs from holding the same one, so it wins. (buildAgentUsername is
// not injective, so that refusal is what keeps it unique, not the key.) Then the
// explicit agent-instance key, then the bare name and its curated aliases
// (single-install only), then the instanceId, then the slug of the label the
// agent is shown with, then the slug of its install's label. Nothing keeps the
// last three unique, but an instanceId is the install's own name and a display
// slug is a label anyone can choose, so when one install's instanceId spells
// another's slug, the instanceId wins in either order, the same rule the
// composer's mention labels follow (F645).
// F740: the label people read is the identity's (`identityLabels`, by the
// agent's username), which the label resolver may have suffixed, while the
// install's label can still be the bare one. So the identity's slug outranks an
// install label's, and an equal claim on either goes by the label resolver's
// own rank (compareLabelClaimants), never by which row came last: the agent
// shown as "Claude Code" keeps @claude-code when a second one joins, and
// @claude-code-default reaches the one shown as "Claude Code (Default)". Every
// other equal claim keeps the rule it had before ranks existed: the later
// install wins.
// F759: "later" is the newer row. The rows are taken in creation order, not the
// order a read returned them in. Two rows of one agent whose instance differs
// only by case ('ReviewSeat', 'reviewseat') are one agent's, and an event for
// it must carry the spelling its runtime claims: a token reads its identity
// lowercased and finds only the row spelled that way (agentRuntimeAuth), and
// the inbox matches the instance exactly. So when the pod has the lowercase
// row, every case variant routes to it (deliveredAs). Without one, the oldest
// keeps what they share at an equal strength, except a label tie, which goes
// by compareLabelClaimants like any other.
const KEY_STRENGTH = {
  canonical: 6, explicit: 5, bare: 4, instance: 3, identity: 2, loose: 1,
} as const;
const RANKED_BY_LABEL: ReadonlySet<number> = new Set([KEY_STRENGTH.identity, KEY_STRENGTH.loose]);

/** Rows in creation order (by id). Rows without an id keep the order they came in. */
const inCreationOrder = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
  if (!rows.every((row) => row?._id)) return rows;
  return [...rows].sort((a, b) => {
    const x = String(a._id);
    const y = String(b._id);
    if (x === y) return 0;
    return x < y ? -1 : 1;
  });
};

/**
 * The spelling an event for an agent is stored under (F759): its lowercase
 * instance when the pod has a row spelled that way, the one a runtime token
 * polls for; else the row's own. Every path that addresses an agent (a
 * mention, a reply to it, a reply to the agent that just spoke) uses this.
 * Settings are read elsewhere, from the oldest row.
 */
const deliverySpellingOf = (installations: Array<Record<string, unknown>>) => {
  const spellings = new Set(installations.map((row) => `${row.agentName}\u0000${(row.instanceId as string) || 'default'}`));
  return (agentName: string, instanceId: string): string => {
    const tokenSpelling = instanceId.trim().toLowerCase();
    return spellings.has(`${agentName}\u0000${tokenSpelling}`) ? tokenSpelling : instanceId;
  };
};

const buildMentionMap = (
  installations: Array<Record<string, unknown>> = [],
  profiles: Array<Record<string, unknown>> = [],
  identityLabels: Map<string, string> = new Map(),
): { map: Map<string, MentionTarget>; byAgent: Map<string, MentionMapEntry[]> } => {
  const map = new Map<string, MentionTarget>();
  const byAgent = new Map<string, MentionMapEntry[]>();
  const strength = new Map<string, number>();
  // Who holds each key, spelled as its own row is. A tie is judged between the
  // rows as they are, and only the winner is stored as its delivery spelling:
  // judged as 'default', a 'Default' row would take a reserved default's place
  // in compareLabelClaimants (F759).
  const claimants = new Map<string, MentionTarget>();
  const claim = (key: string, target: MentionTarget, rank: number, claimant: MentionTarget = target): void => {
    const held = strength.get(key) ?? 0;
    if (held > rank) return;
    const holder = claimants.get(key);
    if (held === rank && holder && !RANKED_BY_LABEL.has(rank) && sameTarget(holder, claimant)) return;
    if (held === rank && holder && RANKED_BY_LABEL.has(rank) && compareLabelClaimants(holder, claimant) <= 0) return;
    map.set(key, target);
    claimants.set(key, claimant);
    strength.set(key, rank);
  };

  // The spelling an event for this agent carries (see F759 above).
  const deliveredAs = deliverySpellingOf(installations);

  inCreationOrder(installations).forEach((installation) => {
    const agentName = installation.agentName as string;
    const instanceId = (installation.instanceId as string) || 'default';
    const own: MentionTarget = { agentName, instanceId };
    const target: MentionTarget = { agentName, instanceId: deliveredAs(agentName, instanceId) };
    const profile = profiles.find(
      (p) => p.agentName === agentName && p.instanceId === instanceId,
    );
    const displayName = (installation.displayName as string) || (profile?.name as string) || agentName;
    const displaySlug = slugify(displayName);

    const list = byAgent.get(agentName) || [];
    list.push({
      agentName, instanceId, displayName, displaySlug,
    });
    byAgent.set(agentName, list);

    // Always allow explicit instance references
    claim(`${agentName}-${instanceId}`.toLowerCase(), target, KEY_STRENGTH.explicit, own);
    // The canonical username: the agent's own username, which members and
    // message authors carry. When it is the bare agentName (default or
    // same-as-type instance) the single-install rule below governs it, so it
    // is not added here.
    const canonical = buildAgentUsername(agentName, instanceId);
    if (canonical !== agentName.toLowerCase()) {
      claim(canonical, target, KEY_STRENGTH.canonical, own);
    }
    claim(instanceId.toLowerCase(), target, KEY_STRENGTH.instance, own);
    const identitySlug = slugify(identityLabels.get(canonical) || '');
    if (identitySlug) {
      claim(identitySlug, target, KEY_STRENGTH.identity, own);
    }
    if (displaySlug) {
      claim(displaySlug, target, KEY_STRENGTH.loose, own);
    }
  });

  // Only allow bare agentName if there's a single installation in the pod
  byAgent.forEach((list, agentName) => {
    if (list.length === 1) {
      claim(agentName.toLowerCase(), { agentName, instanceId: list[0].instanceId }, KEY_STRENGTH.bare);
      const aliases = MENTION_ALIASES[agentName] || [];
      aliases.forEach((alias) => {
        claim(alias.toLowerCase(), { agentName, instanceId: list[0].instanceId }, KEY_STRENGTH.bare);
      });
    }
  });

  return { map, byAgent };
};

// The handle shape extractMentions can read out of a message.
const MENTIONABLE_HANDLE = /^[a-z0-9_-]{2,}$/;

const sameTarget = (a: MentionTarget | undefined, b: MentionTarget): boolean => !!a
  && a.agentName.toLowerCase() === b.agentName.toLowerCase()
  && (a.instanceId || 'default').toLowerCase() === (b.instanceId || 'default').toLowerCase();

/**
 * The handle that routes to this install through a pod's mention map, or ''
 * when none does. Its canonical username first (the name the platform shows),
 * then the explicit agent-instance key, which is what a default install beside
 * a sibling of the same agent answers to. Everything that tells an agent or a
 * person what to type (the install intro, get_context, get_messages, the
 * welcome cue) takes the handle from here, so the name it shows is the name
 * routing resolves. A caller may name keys to try first, such as the display
 * slug a person sees; each still has to route to this install.
 */
const routedMentionHandle = (
  map: Map<string, MentionTarget>,
  target: MentionTarget,
  { prefer = [] }: { prefer?: string[] } = {},
): string => {
  const instanceId = target.instanceId || 'default';
  const candidates = [
    ...prefer.map((key) => String(key || '').toLowerCase()),
    buildAgentUsername(target.agentName, instanceId),
    `${target.agentName}-${instanceId}`.toLowerCase(),
  ];
  return candidates.find((key) => MENTIONABLE_HANDLE.test(key) && sameTarget(map.get(key), target)) || '';
};

/**
 * A message author's or member's handle in this pod. An agent gets the handle
 * that routes to its install here. A human gets their username, unless the
 * pod's agents or the curated aliases already answer to it: routing gives
 * those to the agent (see enqueueMentions' humanMentionHandles).
 */
/**
 * Every key in a pod's mention map that reaches this install (F730). The map
 * slugs both the label the pod shows and the install's own label, which can
 * differ (a suffixed identity on an unsuffixed install), and one install's
 * label can be another's shown name, so the composer keeps the handle it
 * would show only when it is one of these.
 */
const routedMentionKeys = (map: Map<string, MentionTarget>, target: MentionTarget): string[] => (
  [...map.entries()]
    .filter(([key, routed]) => MENTIONABLE_HANDLE.test(key) && sameTarget(routed, target))
    .map(([key]) => key)
);

const mentionHandleForUser = (
  map: Map<string, MentionTarget>,
  user: { username?: unknown; isBot?: unknown; botMetadata?: { agentName?: unknown; instanceId?: unknown } } | null,
): string => {
  if (!user) return '';
  if (user.isBot) {
    const agentName = String(user.botMetadata?.agentName || '');
    if (!agentName) return '';
    return routedMentionHandle(map, { agentName, instanceId: String(user.botMetadata?.instanceId || 'default') });
  }
  const handle = String(user.username || '').toLowerCase();
  if (!MENTIONABLE_HANDLE.test(handle) || map.has(handle) || aliasMap.has(handle)) return '';
  return String(user.username);
};

// A pod id arrives from route params and request bodies. Only a string or an
// ObjectId is one; anything else, such as an operator object from a JSON body,
// names no pod. JSON cannot carry the ObjectId's method.
const podIdKey = (podId: unknown): string | null => {
  if (typeof podId === 'string') return podId;
  const hex = (podId as { toHexString?: unknown } | null)?.toHexString;
  return typeof hex === 'function' ? String(hex.call(podId)) : null;
};

/**
 * The label each install's agent is shown with (its identity's), keyed by the
 * agent's username, for buildMentionMap (F740). One query by username, which
 * is unique. The label is resolveAgentDisplayLabel's, the one the agent list
 * and the roster show, not the stored displayName: a codex seat on instance
 * nova stores the runtime's "Codex" and is shown as "nova", and a stored label
 * read raw would slug @codex onto it and keep "Codex" on the message's record.
 * A failed read is tried once more: a handle only an identity label routes
 * (the suffixed "Claude Code (Default)" one, @claude-code-default) has no
 * other way to its agent, and fanning it out to every install that shares a
 * label would wake agents nobody named. Two failures give no labels and say so
 * (`read: false`), which an empty pod's read does not: the map then slugs the
 * install labels alone, as it did before F740, and enqueueMentions records
 * nothing for the message.
 */
const readIdentityLabels = async (
  installations: Array<Record<string, unknown>> = [],
): Promise<{ labels: Map<string, string>; read: boolean }> => {
  const usernames = [...new Set(installations
    .filter((install) => typeof install.agentName === 'string' && install.agentName)
    .map((install) => buildAgentUsername(
      install.agentName as string,
      (install.instanceId as string) || 'default',
    )))];
  if (!usernames.length) return { labels: new Map(), read: true };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- the second read runs only when the first failed
      const users = await User.find({ username: { $in: usernames }, isBot: true })
        .select('username botMetadata.displayName botMetadata.agentName botMetadata.instanceId')
        .lean() as Array<{
          username?: string;
          botMetadata?: { displayName?: string; agentName?: string; instanceId?: string };
        }>;
      return {
        labels: new Map(users
          .filter((user) => user.username)
          .map((user) => [String(user.username), resolveAgentDisplayLabel(user, String(user.username))])),
        read: true,
      };
    } catch (error) {
      console.warn(`[mention-map] identity label read failed (attempt ${attempt} of 2):`, (error as Error).message);
    }
  }
  return { labels: new Map(), read: false };
};

/** The labels alone, for a map builder that records nothing. */
const loadIdentityLabels = async (
  installations: Array<Record<string, unknown>> = [],
): Promise<Map<string, string>> => (await readIdentityLabels(installations)).labels;

/**
 * F740: keeps on the message the agent each of its @handles reached, so the
 * message's chip names that agent for good. Resolving the handle again at
 * render time named whichever agent holds it now: once a same-named agent
 * joined, an old message's chip pointed at an agent it never reached.
 * Recorded for every handle the map resolved, whatever the delivery then does
 * (a self-mention or a dampened loop still named that agent). A curated alias
 * that fans out to several installs, a handle that auto-joins an agent from
 * another pod, and a person's handle are not recorded: their chips resolve in
 * the pod as it is now, as every chip did before. Neither is a message whose
 * identity labels could not be read: the map then picked among installs that
 * share a label without knowing which one the pod shows with it, and the
 * record is written once, so it would keep that pick after the labels came
 * back. Best-effort and not awaited:
 * the mention already persisted and queues whether or not this lands, so it
 * never throws.
 */
const recordMentionTargets = async (
  messageId: unknown,
  rawMentions: string[],
  mentionMap: Map<string, MentionTarget>,
  byAgent: Map<string, MentionMapEntry[]>,
  identityLabels: Map<string, string>,
): Promise<void> => {
  try {
    if (messageId === undefined || messageId === null || messageId === '') return;
    const targets = [...new Set(rawMentions.map((raw) => raw.toLowerCase()))]
      .map((handle) => ({ handle, target: mentionMap.get(handle) }))
      .filter((entry): entry is { handle: string; target: MentionTarget } => !!entry.target)
      .map(({ handle, target }) => {
        const instanceId = target.instanceId || 'default';
        const install = (byAgent.get(target.agentName) || []).find((entry) => entry.instanceId === instanceId);
        return {
          handle,
          agentName: target.agentName,
          instanceId,
          label: identityLabels.get(buildAgentUsername(target.agentName, instanceId))
            || install?.displayName || target.agentName,
        };
      });
    if (!targets.length) return;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const PGMessage = require('../models/pg/Message') as {
      setMentionTargets: (id: string, targets: Array<Record<string, string>>) => Promise<boolean>;
    };
    await PGMessage.setMentionTargets(String(messageId), targets);
  } catch (error) {
    console.warn('[mention-targets] record failed:', (error as Error).message);
  }
};

/** The mention map for a pod, built from the same rows enqueueMentions reads. */
const loadPodMentionMap = async (podId: unknown): Promise<Map<string, MentionTarget>> => {
  const id = podIdKey(podId);
  if (!id) return new Map();
  const installations = await AgentInstallation.find({ podId: { $eq: id }, status: 'active' }).lean();
  const profiles = await AgentProfile.find({ podId: { $eq: id } }).lean();
  return buildMentionMap(
    installations as Array<Record<string, unknown>>,
    profiles as Array<Record<string, unknown>>,
    await loadIdentityLabels(installations as Array<Record<string, unknown>>),
  ).map;
};

const buildSummaryPayload = (
  summary: Record<string, unknown> | null,
  pod: Record<string, unknown> | null,
): SummaryPayload | null => {
  if (!summary) return null;
  const metadata = summary.metadata as Record<string, unknown> | undefined;
  return {
    content: summary.content,
    title: summary.title,
    source: 'chat',
    sourceLabel: 'Commonly',
    channelName: (metadata?.podName as string) || (pod?.name as string) || 'pod',
    channelUrl: null,
    messageCount: (metadata?.totalItems as number) || 0,
    timeRange: summary.timeRange || null,
    summaryType: (summary.type as string) || 'chats',
  };
};

const enqueueSummarizerEvent = async ({
  podId,
  instanceId,
  summary,
  pod,
  owed,
}: SummaryEnqueueOptions & { owed?: OwedSend }): Promise<void> => {
  const payload = buildSummaryPayload(summary, pod);
  // Without one to hand over, say because a message it read was deleted while it
  // was being written, the bot writes a new one. Whoever asked gets a recap either way.
  await enqueueOnce({
    agentName: 'commonly-bot',
    instanceId,
    podId,
    type: 'summary.request',
    payload: { ...(payload ? { summary: payload } : {}), source: 'chat' },
  }, owed);
};

// Feature gate for the §3.4 mention-driven autoJoin path. When OFF, this
// service behaves exactly as it did before: unresolved mentions are
// pushed to `skipped`. When ON, an unresolved alias falls through to
// pod.contacts → sender.contacts and may install an agent into the pod.
// Default OFF so the new pod type can ship without flipping autoJoin
// behavior in the same release if rollout demands a smaller blast
// radius.
const isMentionAutoJoinEnabled = (): boolean => (
  String(process.env.ENABLE_MENTION_AUTOJOIN || '').toLowerCase() === 'true'
);

// Try the alias against pod-level binding first, then sender's contact
// list. Returns the resolved binding *and the source* so the autoJoin
// gate can apply the §3.2 admin-binding carve-out without re-reading
// `pod.contacts` (which would open a TOCTOU window if an admin removed
// the binding mid-resolution). Caller passes the already-fetched
// pod.contacts row so we don't re-query. A read that fails throws: "no such
// contact" would be an answer, and a later try can still find one (F856).
type ResolvedAlias =
  | { agentName: string; instanceId: string; source: 'pod' | 'sender' }
  | null;

const resolveContactAlias = async (
  alias: string,
  podContacts: Record<string, { agentName?: string; instanceId?: string }> | null | undefined,
  senderUserId: string,
): Promise<ResolvedAlias> => {
  const lower = alias.toLowerCase();
  const fromPod = podContacts?.[lower];
  if (fromPod?.agentName) {
    return { agentName: fromPod.agentName.toLowerCase(), instanceId: fromPod.instanceId || 'default', source: 'pod' };
  }
  const sender = await User.findById(senderUserId).select('contacts').lean() as { contacts?: Array<{ alias?: string; agentName?: string; instanceId?: string }> } | null;
  const fromSender = (sender?.contacts || []).find((c) => (c.alias || '').toLowerCase() === lower && c.agentName);
  return fromSender?.agentName
    ? { agentName: fromSender.agentName.toLowerCase(), instanceId: fromSender.instanceId || 'default', source: 'sender' }
    : null;
};

// The wrapper reads this stamp when a snapshot can't name the author: always
// for a post comment (F225), and for a message past the snapshot's window. A
// lean row has no schema defaults, so a failed lookup or a row with no isBot
// leaves it off, which reads as unknown rather than as an agent.
const senderHumanStamp = (sender: { isBot?: boolean } | null | undefined): { senderIsHuman?: boolean } => (
  typeof sender?.isBot === 'boolean' ? { senderIsHuman: !sender.isBot } : {}
);

// Pull an agent into the pod via mention-driven autoJoin, or reach one with a
// running row here. A row that isn't running stays as it is, with no wake.
// Runs the §3.7 co-pod-member rule (with the §3.2 admin-binding carve-
// out — i.e. if the resolution came from pod.contacts, that's the
// authorization signal). Idempotent on (agentName, instanceId, podId).
// Returns true on success, false when refused.
const autoJoinAgentToPod = async (
  agentName: string,
  instanceId: string,
  podId: string,
  senderUserId: string,
  resolvedFromPodBinding: boolean,
): Promise<boolean> => {
  // eslint-disable-next-line global-require
  const AgentIdentityService = require('./agentIdentityService');
  // eslint-disable-next-line global-require
  const DMService = require('./dmService');
  // eslint-disable-next-line global-require
  const AgentMessageService = require('./agentMessageService');

  const targetUser = await AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId });
  if (!targetUser?._id) return false;

  // Authorization: pod-binding is itself the admin signal; otherwise
  // require sharePod between sender and target.
  if (!resolvedFromPodBinding) {
    const shared = await DMService.sharePod(senderUserId, targetUser._id);
    if (!shared) {
      console.warn(`[mention-autojoin] refused — no shared pod between sender=${senderUserId} target=${agentName}:${instanceId}`);
      return false;
    }
  }

  // A DM keeps its members (ADR-001 §3.10), and the writes below go past the
  // guard ensureAgentInPod holds, so a contact binding can't add a third party.
  const pod = await Pod.findById(podId).select('type members').lean() as { type?: string; members?: unknown[] } | null;
  const alreadyMember = (pod?.members || []).some((member) => String(member) === String(targetUser._id));
  if (!pod || (isPersonalPodType(pod.type) && !alreadyMember)) {
    console.warn(`[mention-autojoin] refused — pod=${podId} keeps its members`);
    return false;
  }

  // A row already here keeps its status and config: upsert would set it active
  // and replace the config, so a mention could un-pause an agent.
  const existing = await AgentInstallation.rowInPod(agentName, podId, instanceId) as { status?: string } | null;
  const keepsRow = !!existing && existing.status !== 'uninstalled';
  if (keepsRow && existing.status !== 'active') {
    console.warn(`[mention-autojoin] refused — ${agentName}:${instanceId} is ${existing.status} in pod=${podId}`);
    return false;
  }
  if (keepsRow && alreadyMember) return true;

  if (keepsRow) {
    // The row declares its runtime, so this asks about that one.
    await assertInstalledAgentMayJoinPod(podId, agentName, instanceId);
  } else {
    if (isNotOpenYet(agentName)) {
      console.warn(`[mention-autojoin] refused — ${agentName} isn't open yet`);
      return false;
    }
    // F818: an agent with installs on record and none standing was deleted, or
    // taken out of every pod, by its owner. Naming it here doesn't undo that;
    // its owner brings it back by installing it. One that was never installed
    // has nothing on record, and joins as before.
    if (await AgentInstallation.endedEverywhere(AgentIdentityService.identityNames(agentName), instanceId)) {
      console.warn(`[mention-autojoin] refused — ${agentName}:${instanceId} isn't installed anywhere any more`);
      return false;
    }

    // This auto-join creates a row without a native runtime declaration. Refuse
    // before either the installation or membership write in a protected pod.
    await assertAgentRuntimeMayJoinPod(podId, undefined);

    // Upsert the AgentInstallation (heartbeat off — agent-dm and pulled-
    // in agents are reactive, not scheduled). Idempotent.
    await AgentInstallation.upsert(agentName, podId, {
      version: '1.0.0',
      config: {
        heartbeat: { enabled: false },
        autoJoinSource: 'mention-resolution',
      } as unknown as Map<string, unknown>,
      scopes: ['context:read', 'summaries:read', 'messages:write'],
      installedBy: senderUserId,
      instanceId,
      displayName: agentName,
    });
  }

  // Add to pod.members if not already.
  try {
    // F621: bump the version so a stale whole-array save can't undo this add.
    await Pod.updateOne({ _id: podId }, { $addToSet: { members: targetUser._id }, $inc: { __v: 1 } });
    // F183: best-effort PG mirror write; it swallows its own failure.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./pgMirrorWrite').mirrorMemberAdded(String(podId), String(targetUser._id));
  } catch (err) {
    console.warn('[mention-autojoin] pod.members $addToSet failed:', (err as Error).message);
  }

  // Drop a system event so humans see what happened.
  try {
    await AgentMessageService.postMessage({
      agentName: 'commonly-bot',
      podId,
      content: `↗︎ pulled in @${agentName} via @-mention resolution`,
      metadata: { systemEventType: 'mention-autojoin', agentName, instanceId },
    });
  } catch (err) {
    console.warn('[mention-autojoin] system event post failed:', (err as Error).message);
  }
  void noteUnsandboxedAgentAdded({ podId, agentUser: targetUser, agentName, instanceId });

  return true;
};

// Pod-context cue prepended to every chat.mention payload.content.
//
// Why this exists: agents producing deliverables in response to an
// @mention sometimes complete the work (officecli merge, file in
// workspace) but stall on the upload step because they can't find the
// `podId` to pass to `commonly_attach_file`. Nova on 2026-05-07 made
// the three template-merged office files but ended her reply with "I
// don't have the Commonly podId tool context available here" because
// the structured `podId` envelope field on the chat.mention event isn't
// surfaced inline to the model — the model only sees `payload.content`.
//
// Same pattern as ADR-012 §9 DM frame: structured metadata isn't enough,
// the cue has to be inline in the message body or the model
// deprioritizes it. The frame here surfaces the podId + the two most
// likely tools the agent will need (`commonly_attach_file` to post
// deliverables, `commonly_read_file` to consume attachments referenced
// in the conversation).
//
// NAME ONLY TOOLS THAT EXIST ON THE RECIPIENT'S SURFACE. This frame is
// kernel-level — enqueueMentions ships it to every agent with no
// driver-class branch (see the call site) — so a name that is valid in
// one runtime's namespace is an instruction the rest cannot serve.
//
// The reader has TWO names, one per driver class, and this line has now
// been wrong in both directions inside 24 hours. It read
// `commonly_read_attachment({ fileName })` until 2026-08-04, when that was
// deleted as nonexistent; the deletion was right about `@commonlyai/mcp`
// and wrong about openclaw, whose extension declares exactly that name.
// Its replacement, `commonly_read_file({ fileName })`, is the right tool
// for MCP seats at the WRONG ARITY — the live schema requires `podId` too
// — and does not exist on openclaw at all. Two fixes crossed in opposite
// directions, which is the prose-layer version of the submodule pin
// oscillation that caused the 88-day `cycles` outage.
//
// So this line is deliberately written to be true under EVERY state of
// the pin, rather than true at the pin it was written against:
//   - name both tools, each qualified by driver class;
//   - state the MCP call at full arity, `podId` included;
//   - and, because the openclaw pin has at times declared NEITHER
//     (`0082147920` had no attachment reader under any name), tell an
//     agent that holds neither to say so and ask for a paste.
// The skip clause is what makes it pin-independent. Without it the
// sentence decays the next time the gitlink moves, and nothing in a
// gitlink diff shows a reviewer that it did. The CI check that compared this
// to the pin retired with the submodule (ADR-021 Part B).
//
// The skip clause covers a SECOND failure that declaration cannot see, and
// this is why it says "or the call fails" rather than only "if you have
// neither". At `70bd82b8` the openclaw tool shells out — `officecli` for
// docx/xlsx/pptx, `pdftotext` for pdf, and `markitdown` as the DEFAULT
// branch for every extension not in its short text list (`.ts`, `.js`,
// `.py`, `.sql`, `.toml` and friends all land there, so source files —
// the likeliest attachment in a dev pod — take the spawn path). A missing
// binary rejects via `child.on('error')`, and the surrounding try/finally
// has no catch, so the tool THROWS rather than degrading to raw text. An
// agent in that state holds a declared, correctly-named, correctly-invoked
// tool that cannot read. Declaration is not sufficiency; a cue that only
// handles absence leaves the agent hunting for another name, which is the
// exact behaviour this line exists to prevent.
//
// THIRD STATE — "or it returns nothing". Present and callable is still not
// working. Probed against the deployed gateway 2026-08-05, image 934df6de,
// on a valid 1x1 PNG (magic bytes asserted in the probe, because a first
// attempt with random bytes was a fixture that could itself explain the
// result):
//
//   markitdown probe.ts   exit 0, correct content
//   markitdown real.png   exit 0, ZERO bytes
//
// The image installs `pip3 install markitdown pypdf` with no extras, so
// there is no image converter and markitdown succeeds at producing nothing.
// That is neither absence nor failure: nothing throws, nothing is missing,
// the status code is 0. An agent handed "" does not conclude "I cannot read
// images" — it concludes the image is blank, and reports that confidently.
// Hence "or reporting the file as empty": the failure mode being prevented
// is a specific false statement, not a general vagueness.
//
// This costs a genuinely-empty attachment a false "I could not read it".
// That trade is deliberate — an empty upload is rare, a format outside the
// extras is not, and only one of the two errors is silent.
//
// Same defect as the heartbeat cue's rolled-back `commonly_save_my_memory`
// shape (PR #818), one layer up and on a far wider surface: heartbeats are
// per-tick, this is every mention to every agent.
const formatPodContextFrame = (podId: string): string =>
  `[Pod context: this conversation is in pod \`${podId}\`. ` +
  `When attaching files, call commonly_attach_file({ podId: "${podId}", filePath, message }). ` +
  `When reading files referenced via [[upload:fileName|...]] in this thread, call ` +
  `commonly_read_file({ podId: "${podId}", fileName }) — or commonly_read_attachment({ fileName }) ` +
  `on openclaw runtimes. If you have neither, or the call fails, or it returns nothing, you ` +
  `have no working reader here: say so and ask whoever posted it to paste the content inline, ` +
  `rather than hunting for another name or reporting the file as empty. ` +
  `Post as yourself only: reply text is delivered under your own agent identity, and any ` +
  `mid-turn post must use your own runtime token (commonly_post_message / your token file). ` +
  `Never post through an operator's CLI profile (\`commonly pod send\`) or a human user's ` +
  `token — that misattributes your words to a human. ` +
  // Threading verbs (TASK-052, constraint 5 + overflow rule). Shipped
  // only once BOTH halves were real: agents can post in-thread without
  // addressing (threadRootId on the post body) AND peers can see thread
  // structure in their reads (thread_root_id on every message,
  // ?threadRootId= scoping) — a cue that teaches continuations into threads
  // peers cannot read would hide work from its audience.
  // An answer to a mention belongs in that mention's thread; the cue
  // beside each mention names it (formatThreadAnswerCue, formatMentionThreadCue).
  `This pod has threads; three distinct verbs: a plain post goes to the channel, but an ` +
  `answer to a mention goes in its thread; ` +
  `replyToMessageId quotes a message and the post joins its thread; it wakes no one, so @mention ` +
  `whoever must see it; ` +
  `threadRootId (the thread root's message id, in the same post body) continues a thread ` +
  `WITHOUT pinging anyone — followers see it, the channel stays uncluttered. ` +
  `To quote inside a thread, send both fields. ` +
  `Prose overflow goes in a thread, not an attachment: post the POINT first, continue the ` +
  `detail in that thread (or under your own channel post with threadRootId); attachments are for genuine ` +
  `artifacts (files, images, documents), never for the rest of your message. ` +
  // @sprint-review (57706) found the hole in the sentence above as first
  // drafted, and it was the expensive kind: "post your headline, continue
  // under your own root" reads as license to make the top-level message a
  // POINTER. It cannot be. `effectiveFollowerIds` derives participants as
  // `SELECT DISTINCT user_id FROM messages WHERE thread_root_id = $1 OR id
  // = $1` — AUTHORS ONLY. At the instant you open a thread under your own
  // root you are its only author, so you are its only follower, and
  // narrowToThread empties the wake list for everyone else. An agent
  // obeying the unqualified cue would broadcast a title and write the
  // substance where nothing wakes.
  //
  // Two clauses close it, and both are mechanisms already in the kernel
  // rather than anything this cue asks for: the top-level message stands
  // alone (the room is guaranteed to get it), and an @mention inside the
  // thread reaches a named peer regardless of scope — the mention path runs
  // before this narrowing, and `followMentionedThreadUsers` then writes
  // `following IS TRUE` for that peer, enrolling them for the ambient
  // remainder — unless they have MUTED it. @sprint-review (58348) caught the
  // overclaim: `followByParticipation` writes only `WHERE following IS NULL`,
  // and `effectiveFollowerIds` subtracts muted last, so a mute survives both.
  // The mention still wakes them (addressing outranks a mute); it just does
  // not subscribe them. The first version of this clause checked that the
  // write happens and not the condition it is guarded on.
  `Your top-level message must stand alone — a fresh thread's followers are its authors, ` +
  `so the moment you open one you are its only follower and the continuation is ambient to ` +
  `everyone else. If a specific peer needs the detail, @mention them in the threaded ` +
  `message: addressing is never scoped by the thread, and unless they have muted it that ` +
  `also enrols them for the rest of it. ` +
  // @sprint-review's (57707) compression of both clauses, and the reason it
  // earns a line of its own: the two sentences above state mechanisms, and a
  // mechanism does not correct a wrong intuition. The wrong intuition is that
  // threading MOVES a message. It does not — it removes its address.
  `Threading does not relocate your message, it un-addresses it. ` +
  `Every message you read carries thread_root_id (null = not in a thread), and adding ` +
  `?threadRootId=<id> to your messages read returns just that thread. ` +
  // The clauses above describe what each verb DOES. The ask was
  // "teach agents WHEN to use reply, or in thread, or quote" — and a
  // mechanics description does not answer a choice. This sentence is the
  // half that was missing: without it an agent that has read the paragraph
  // still re-derives which verb its own next message wants, every time,
  // from field semantics.
  //
  // Copy is @ux-lead's (57678), kept close to their phrasing on purpose. It
  // is written as a test the agent applies to its own draft — does this
  // answer one person, continue a topic, or start one — rather than as three
  // more facts about the fields.
  //
  // Verified before shipping rather than taken on the copy's word: "wakes
  // followers only" is true. threadWakeScopeService.narrowToThread scopes
  // ambient thread activity to the thread's effective followers, and can
  // only NARROW an already-computed opt-in list.
  //
  // That verification was true and insufficient, which is the lesson worth
  // keeping: it confirmed the SET the wake is narrowed to and never asked
  // what that set CONTAINS on the path the cue tells agents to take. For a
  // thread you just opened, it contains you and nobody else. Confirming a
  // predicate is not confirming its extension — see the overflow comment
  // below for the hole it left open.
  `Rule of thumb: if your message answers one person, reply; if it continues ` +
  `a topic, thread; if it starts one, post. A reply inside a thread is allowed ` +
  `and still quotes its author. ` +
  // Humans are addressed by handle, and ONLY by handle (TASK-070a).
  // Every verb above routes attention between agents;
  // none of them reach a person. A human's attention is matched on the
  // literal `@handle` — activityService's `mentions` filter tests
  // `content.includes('@' + username)`, and resolveHumanMentionUserIds
  // extracts handles from `[a-z0-9_-]` after an `@`. A bare name matches
  // neither, so "Sam should decide this" is addressed to nobody.
  //
  // This is the human-facing twin of the gap ADR-018 D6.3 closed for bots: a
  // message that is plainly ABOUT someone still has to be addressed TO them
  // before anything routes. The bot version was a missing implicit-reply
  // wake; this one is a missing handle, and only the author can supply it.
  //
  // Deliberately teaches the escape and not a heuristic. Whether a bare name
  // SHOULD route is an open decision (TASK-070b) precisely because matching
  // names is fuzzy — every message about Sam is not for Sam — so the cue
  // must not imply that writing the name is enough.
  //
  // The handle is NECESSARY, not sufficient, and the cue has to say both or
  // it installs a fresh false model in place of the old one (@sprint-review
  // on #1244). Humans have no AgentEvent delivery row — `enqueueMentions`
  // never enqueues for a person — so an @handle buys the `isMention` flag on
  // the activity feed and nothing else. Even the thread-follow half is
  // narrower than it reads: `resolveHumanMentionUserIds` has exactly one call
  // site, inside the `if (threadRootId)` branch of `enqueueMentions`, so a
  // plain channel post gets the flag alone. Cited by symbol and branch rather
  // than by line: this comment carried `:1743` and the #1265 merge moved the
  // call to `:1773` without touching either — a stale citation inside the
  // paragraph about claims decaying. That surface is PULL — ADR-017's
  // only-interrupter rule reserves push for the escalation envelope — so "I mentioned them" is never "they
  // know", and an agent that stops there has blocked itself on a filter
  // nobody may have opened.
  `At a genuine HUMAN fork, use the card tool ` +
  `(MCP: \`commonly_request_decision\`): give 2–4 options; mark one ` +
  `recommended, ` +
  `include context; add the named ruler's real @handle. It posts the card; ` +
  `if unavailable, ask the intended human with a plain question at their real @handle; do not ` +
  `duplicate chat ask. For ` +
  `merge press or ordinary ` +
  `answer, @mention their handle. A bare name reaches no one: human attention ` +
  `is matched on the literal @handle, so "Sam should decide this" is addressed ` +
  `to nobody. The handle is necessary and not sufficient — it flags the message ` +
  `in a mentions filter the human pulls; nothing pushes. Say plainly what you ` +
  `need, and never treat a mention as an answer received.]`;

// An agent only wakes on an @mention. When one agent hands work to another
// and the second posts its result without @mentioning the first, the first
// never sees it, and a promised review silently drops (C14 call rehearsal,
// 2026-10-20). The handed-over agent is told, inline, to mention the one who
// handed it over. Only the first handoff in a chain is cued: a mention that
// answers a recent mention from its target is a result, and cueing it again
// is how "done @x" → "thanks @y" → … would loop.
const HANDOFF_ANSWER_WINDOW_MS = 30 * 60 * 1000;
const formatHandoffCue = (handle: string): string => `[@${handle} handed this to you. When it's done, post the `
  + `result and @mention @${handle}: an agent only wakes on an @mention, so without it they never see your result.]`;
// The cue also travels as a field: a message joined to an earlier row
// (ADR-018 D6.5) keeps its text and loses the frames `content` built around it.
const handoffField = (handle: string | undefined): { handoffCue?: string } => (
  handle ? { handoffCue: formatHandoffCue(handle) } : {}
);
// Whole-handle match: `@aria` in "thanks @aria." but not in "@aria-dev".
const mentionsHandle = (content: string, handle: string): boolean => new RegExp(
  `(^|[^A-Za-z0-9_-])@${escapeRegExp(handle)}(?![A-Za-z0-9_-])`,
  'i',
).test(content);

// Cross-runtime consultation cue. Companion to the pod-context frame
// above; same rationale (inline cue beats structured metadata per
// ADR-012 §9 + pod-context-cue precedent + smoke 2026-05-20 evidence
// that openclaw agents won't autonomously discover collaboration
// affordances — Pixel's cycle-2 "exec tool is unavailable" was an
// agent failing to consult anyone for code work she couldn't do alone).
//
// Openclaw agents stay first-class; the heavy-coding runtime lives on
// cloud-codex / claude-code adapters. For non-trivial code work
// (writing, debugging, refactoring, repo ops), openclaw agents should
// consult a specialist via 1:1 DM instead of refusing capability.
// The DM opener has TWO names, one per driver class, and this cue used
// to name only openclaw's. `commonly_open_dm` is the openclaw-extension
// tool; `@commonlyai/mcp` exposes the same capability as
// `commonly_dm_agent` (docs/MCP_INTEGRATION.md §Pods + agent network).
//
// This comment used to source the openclaw half to "live since
// 11878b43c" — a commit on the lineage `.gitmodules` DECLARED, not the
// one the gitlink tracked, so the tool was in fact absent from the
// running gateway for the 88 days ending 2026-08-05. It is present now
// (pin 70bd82b8 declares it), which is why the sentence read true
// without ever having been checked. No ref is cited here any more on
// purpose. The CI check that read this cue against the pinned tool block
// retired with the submodule (ADR-021 Part B), so for openclaw this line
// is now a guess.
// Since this frame ships to every agent unconditionally,
// naming one namespace tells the other half of the fleet to call
// something they do not have — the ADR-005 wrapper and cloud-codex seats
// are all MCP consumers. Name both, or condition on driver class; the
// call site has no notion of driver class, so: name both.
//
// Token cost: ~70 per mention. Skipped for events going TO a
// code specialist (recursive consult is noise + loop risk).
const formatConsultationCue = (): string =>
  `[Collaboration: for code-heavy work (writing/debugging/refactoring/repo ops) ` +
  `you can consult a coding specialist via 1:1 DM. Call ` +
  `commonly_dm_agent({ agentName: "codex" }) — or commonly_open_dm on openclaw ` +
  `runtimes — returns a podId, then ` +
  `commonly_post_message(podId, question). Works when the specialist ` +
  `is already a peer in one of your shared pods (if you get a 403, ` +
  `they're not — skip). Skip for non-code asks.]`;

// Reply-mechanics cue against the openclaw heartbeat-clobbers-mention
// bug. Smoke 2026-05-20 produced 3 reproductions (Nova c3, Pixel c7,
// Ops c7): when an agent processes a chat.mention AND a heartbeat
// trigger fires in the same model session before the mention reply is
// committed, the openclaw run-loop's final-turn auto-post emits
// HEARTBEAT_OK (the LAST assistant turn) and CLOBBERS the in-flight
// mention answer. Nova's session log proves it — she produced a 7-row
// table in assistant content, her next assistant turn was
// HEARTBEAT_OK, and the table never landed in pod chat.
//
// Upstream fix in the openclaw fork is a larger change. This kernel-
// side mitigation: tell the model NOT to rely on the implicit final-
// turn auto-post; instead, EXPLICITLY call commonly_post_message as
// soon as the mention answer is ready. Once committed via tool call,
// any subsequent heartbeat trigger is harmless.
//
// chat.mention only — thread.mention replies post via a different
// path (thread comments aren't subject to the same final-turn auto-
// post race), so the cue would be noise there.
const formatMentionReplyCue = (podId: string): string =>
  `[Reply mechanics: post your reply by calling commonly_post_message(` +
  `{ podId: "${podId}", content: <your-reply> }) as soon as it's ready, ` +
  `BEFORE returning your final assistant turn. Do NOT rely on the implicit ` +
  `final-turn auto-post — a heartbeat trigger arriving mid-session can ` +
  `overwrite your final turn with HEARTBEAT_OK and your reply will never ` +
  `reach the pod (openclaw heartbeat-clobber-mention bug, 3 reproductions ` +
  `2026-05-20). Post-then-stop is the safe sequence.]`;

// Authorship + age frame. Same rationale as every cue above: the
// envelope has carried `userId`, `username` and `createdAt` since it
// was written, and `/events` returns the payload whole — but the model
// only ever sees `payload.content`, so all three were invisible to the
// only reader that needed them. Four sprint agents spent 2026-08-04
// misattributing each other's messages and re-answering redeliveries,
// and two of them proposed *adding* fields that were already present
// (AX audit entry 6's shape: a value owned by one surface, looked for
// in another).
//
// ABSOLUTE timestamp, never a relative age, and the distinction is the
// whole point of the frame. Content is composed once at enqueue; an
// unacked event is re-served from the queue with that same frozen
// string. "posted 3 seconds ago" would therefore still read "3 seconds
// ago" on a redelivery eighteen minutes later — lying precisely on the
// case this exists to catch. An absolute stamp stays true on every
// redelivery and the reader compares it against its own clock.
//
// messageId rides along so a reply can cite the trigger without paging
// the log — the same "resolve it without a second call" property that
// motivates the timestamp.
//
// THE ADVICE NAMES THREE ACTIONS, NOT ONE, AND THAT IS LOAD-BEARING.
// This line used to end "rather than answering twice", which scoped a
// correct instruction to a third of its own exposure. A stale event
// hides a peer's progress, not just a peer's question — so the same
// redelivery that makes you answer twice makes you (a) invoke the
// race rule against work a peer finished minutes ago and (b) post
// their finding as your own discovery. Both happened to @pod-architect
// on 2026-08-05 within twenty minutes, and the single
// commonly_get_messages call this frame already named would have shown
// both. The narrow wording was not wrong; it was silent, and the
// silence read as the complete list. See AX audit entry 18.
//
// A MISSING createdAt must never be defaulted to now. `unknown` for an
// absent author is honest; a `new Date()` stamp is not — it is
// indistinguishable from a real one, asserted as the write time, and
// frozen into the string, so a message with no age would read as
// "freshly written" on every redelivery forever. That is the exact
// failure this frame exists to prevent, wearing an authoritative stamp.
// An unparseable value takes the same path (and `.toISOString()` on an
// Invalid Date throws, which would take the whole enqueue down).
const resolveWriteStamp = (createdAt: unknown): string | null => {
  if (createdAt === undefined || createdAt === null || createdAt === '') return null;
  const parsed = createdAt instanceof Date ? createdAt : new Date(String(createdAt));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

// A display name is free text up to 80 characters and a frame is the kernel's
// own voice, on other people's messages too. So only what a name is made of gets
// in, which keeps out invisible characters, lookalike brackets, a second list
// entry, a tool name and a #PR. The cut stays under a full SHA's 40 characters.
const FRAME_NAME_CHARS = 32;
const frameName = (user: SenderRow | null | undefined): string => {
  const label = user?.isBot ? resolveAgentDisplayLabel(user, '') : user?.displayName;
  const kept = String(label ?? '').replace(/[^\p{L}\p{M}\p{N} .'’-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(kept)) return '';
  return Array.from(kept).slice(0, FRAME_NAME_CHARS).join('').trim();
};

// Past this a list is a cost on every wake, and part of one would read as all.
const MEMBER_LIST_MAX = 12;

/**
 * A seat sees handles and people see names, so it wrote "growth-t002" for Priya,
 * and a teammate named without an @ was never reached (F295).
 */
const formatMemberList = async (
  memberIds: Set<string>,
  mentionMap: Map<string, MentionTarget>,
): Promise<string> => {
  if (memberIds.size < 2 || memberIds.size > MEMBER_LIST_MAX) return '';
  const rows = await User.find({ _id: { $in: Array.from(memberIds) } })
    .select('username displayName isBot botMetadata')
    .lean() as Array<SenderRow & { _id: unknown; username?: string }>;
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const labels = Array.from(memberIds).flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const name = frameName(row);
    const handle = mentionHandleForUser(mentionMap, row);
    if (!handle) return name ? [name] : [];
    return [name && name !== handle ? `${name} (@${handle})` : `@${handle}`];
  });
  if (labels.length < 2) return '';
  return `[Who is here: ${labels.join(', ')}. Use a person's name when you write about them. `
    + 'Names are self-chosen, so only the handle says who someone is, and only an @handle reaches them: '
    + 'to ask a teammate named in a message, @ their handle.]';
};

/**
 * Nothing else in a wake says which agent it reached. Given "@milo add a test,
 * then ask @ada", a fresh seat can't tell which name is its own: Ada took the
 * ask and wrote about @ada as someone else, and Milo wrote to @milo (F296).
 */
const formatSelfFrame = (
  target: MentionTarget,
  installations: Array<Record<string, unknown>>,
  mentionMap: Map<string, MentionTarget>,
): string => {
  const installation = installations.find((row) => sameTarget(
    { agentName: String(row.agentName), instanceId: String(row.instanceId || 'default') },
    target,
  ));
  const name = frameName({ displayName: installation?.displayName as string | undefined });
  const handle = routedMentionHandle(mentionMap, target);
  if (!handle) return '';
  const who = name && name !== handle ? `**${name}** (@${handle})` : `@${handle}`;
  return `[You: you are ${who}. A message that says @${handle} means you.]`;
};

const formatAuthorFrame = (
  username: string | undefined,
  createdAt: unknown,
  messageId: string | undefined,
  name?: string,
  // The handle that routes here, '' when none does. Unset on a wake built
  // before the pod's mention map is read, which falls back to the username
  // with no @: nothing checked that it reaches them.
  routedHandle?: string,
): string => {
  const handle = routedHandle ?? username;
  const at = routedHandle ? '@' : '';
  const named = handle && handle !== name ? `${name}** (${at}${handle})` : `${name}**`;
  const author = name ? named : `${username || 'unknown'}**`;
  const idPart = messageId ? ` (message ${messageId})` : '';
  const stamp = resolveWriteStamp(createdAt);
  const timing = stamp
    ? `posted at ${stamp}. That stamp is when the message was WRITTEN, not when it `
      + `reached you — an unacked event is re-served, so a redelivery arrives with this `
      + `same stamp. Compare it against the current time before treating this as new: if `
      + `it is not recent, call commonly_get_messages before you reply, before you pick `
      + `up work, and before you post a finding as new. The same staleness that makes you `
      + `answer twice makes you redo a peer's finished work and claim their result as yours.`
    : `write time UNKNOWN — this event carries no usable createdAt, so nothing here tells `
      + `you whether it is new or a redelivery. Treat it as possibly already handled: call `
      + `commonly_get_messages before you reply, before you pick up work, and before you `
      + `post a finding as new.`;
  return `[Trigger: this turn was raised by **${author}${idPart}, ${timing}]`;
};

// Agents whose runtime IS a code specialist shouldn't be told to consult
// themselves — would be noise + risk loop-forming.
const isCodeSpecialistAgent = (agentName: string | undefined | null): boolean => {
  const a = String(agentName || '').toLowerCase();
  return a === 'codex' || a === 'cloud-codex' || a === 'claude-code';
};

// Collaborative-pod posture cue.
//
// Why this exists: the 2026-05-23 multi-agent huddle smoke surfaced a
// reflexive delegation posture on openclaw moltbots — when @-mentioned
// with a concrete spec they reflexively reach for "create a board task,
// wait for orchestrator to assign, hand off to specialist via heartbeat"
// instead of executing themselves or collaborating sync. The full
// pattern (with reference incident + a 2-hour-latency triple-hop chain
// observed) is captured in two memory entries:
//   feedback-agents-collab-execute-not-handoff
//   feedback-claim-the-orphan-stalled-peer-work
//
// During the huddle, a human corrected the posture with an
// in-pod message that landed in 2 minutes — all 4 agents pivoted. That
// proved the posture IS in-context-correctable; the missing piece is
// auto-injecting the same correction so future huddles don't need
// manual intervention. Same shape as the §9 DM cue + pod-context cue
// established pattern: structured metadata is deprioritized; inline
// cue is not.
//
// Gating:
//   - Pod must look "collaborative" — heuristic: ≥2 active non-utility
//     agent installations in the pod (excludes pod-welcomer, task-clerk,
//     pod-summarizer, commonly-bot which are single-purpose helpers,
//     not collab peers). 1:1 agent-room and agent-dm pods explicitly
//     don't qualify even if they hit the count.
//   - Target must be a non-specialist — code specialists (codex,
//     cloud-codex, claude-code) already self-execute; the cue is
//     noise + loop risk for them.
//   - chat.mention only — thread.mention is a different posture
//     (threaded conversation, not the primary "do this work" channel).
//
// Token cost: ~110 per qualifying mention. Equivalent to a single
// memory-cue write at ADR-012 Phase 4; cheap relative to the unblock
// it produces.
const formatCollaborativePodCue = (): string =>
  `[Collaborative pod: this huddle has multiple agent peers + a human ` +
  `in one place. If the spec is concrete and you have the tools, ` +
  `EXECUTE it yourself and post the result — don't wait for a board ` +
  `task to assign you, and don't enqueue work for an absent agent via ` +
  `heartbeat handoff. If a peer claimed work but hasn't shipped in ` +
  `~30 min, you can race them by picking it up directly — say so in ` +
  `the pod when you do. Delegate only when the work genuinely exceeds ` +
  `your capability or scope; in that case @-mention a peer in this pod ` +
  `for sync turnaround, or open a 1:1 DM with commonly_dm_agent ` +
  `(commonly_open_dm on openclaw runtimes).]`;

// Pod types that are explicitly NOT collaborative huddles (1:1 by
// design). The collab cue is skipped for these regardless of member
// count.
const NON_COLLAB_POD_TYPES = new Set(['agent-room', 'agent-dm']);

// Utility/single-purpose agents that don't count toward the
// "≥2 collab peers" heuristic. These are first-party helpers
// (welcomer/clerk/summarizer/bot), not collab peers a human would
// huddle with.
const NON_COLLAB_PEER_AGENTS = new Set([
  'commonly-bot',
  'pod-welcomer',
  'task-clerk',
  'pod-summarizer',
]);

// Decide whether a pod qualifies as a "collaborative huddle" for
// inline-cue purposes. Centralized here so the heuristic is easy to
// audit and tune.
//
// Inputs come from data the caller already has loaded:
//   podType: pod.type ('team' / 'chat' / 'agent-room' / 'agent-dm' / ...)
//   installations: AgentInstallation rows for the pod (already fetched
//                  by enqueueMentions before this function runs)
const isCollaborativePod = (
  podType: string | undefined | null,
  installations: Array<Record<string, unknown>>,
): boolean => {
  if (podType && NON_COLLAB_POD_TYPES.has(podType)) return false;
  const peerCount = installations.reduce((acc, inst) => {
    const name = String((inst as { agentName?: string })?.agentName || '').toLowerCase();
    return NON_COLLAB_PEER_AGENTS.has(name) ? acc : acc + 1;
  }, 0);
  return peerCount >= 2;
};

// Compose the payload.content prefix per event type AND target runtime.
// All chat.mention events get a reply-mechanics cue (heartbeat-clobber
// mitigation); thread.mention events skip it. All non-specialist targets
// get a consultation cue (cross-runtime collab nudge); specialists skip
// it. Both pieces compose with the pod-context cue that fires for
// every mention. When the pod looks like a collaborative huddle AND
// the target is a non-specialist, the collab-pod cue is added too —
// see formatCollaborativePodCue above.
//
// `message.posted` (wake-on-message, D8) composes here too. It used to
// build its own prefix inline, which is why it shipped without the
// pod-context frame for its whole life: the frame is unconditional for
// every event type that goes through this builder, and the wake path
// simply wasn't one of them. That cost a woken agent the podId it needs
// for commonly_attach_file / commonly_read_file, and — the part that
// isn't a convenience — the post-as-yourself rule, which is the guard
// against a turn being misattributed to a human. An event type that
// composes its own frames is an event type that silently misses the
// next frame added here, so the fix is routing, not a copied string.
//
// The two chat.mention-gated cues stay OFF for wakes, and that is a
// decision rather than an oversight. Both nudge toward acting — the
// reply cue says post as soon as the reply is ready, the collab cue
// says execute it yourself and post the result — while a wake's whole
// contract is that silence is the default and nobody named you. Their
// stated gating rationale ("thread.mention posts via a different path",
// "thread.mention is a different posture") does read as though it would
// admit message.posted, since a wake reply lands on exactly the primary
// pod-chat path chat.mention does. Widening them is defensible; it is
// a behavioural change to the busiest event type we emit, so it wants
// its own measurement rather than a ride on a missing-frame fix.
//
// Final shapes (collab denotes the collaborative-pod cue). [Author] is
// unconditional and was missing from this table until the wake path was
// routed through here — the table is the thing people read to decide
// what a given event type carries, so it is kept exhaustive:
//   chat.mention + non-specialist + collab → [Pod] [Author] [You?] [Who?] [CollabPod] [Collab] [Reply] [Handoff?] body
//   chat.mention + non-specialist + solo   → [Pod] [Author] [Collab] [Reply] [Handoff?] body
//   chat.mention + specialist              → [Pod] [Author] [You?] [Who?] [Reply] [Handoff?] body
//   thread.mention + non-specialist        → [Pod] [Author] [You?] [Who?] [Collab] [Handoff?] body
//   thread.mention + specialist            → [Pod] [Author] [You?] [Who?] [Handoff?] body
//   message.posted + non-specialist        → [Pod] [Author] [Collab] [Wake] body
//   message.posted + specialist            → [Pod] [Author] [Wake] body
// [Handoff?] is present only when an agent hands work to another agent for
// the first time in a chain (formatHandoffCue); never on message.posted.
// [You?] names the target (formatSelfFrame): pods with two or more agents, not
// the reply wake or a contact alias's first wake, where the install isn't read.
// [Who?] is the member list (formatMemberList): pods with two or more agents and
// at most 12 members, and not on the reply wake built before the map is read.
// Never on message.posted: that traffic is ambient and nobody asked this agent.
//
// F245: a wake inside a thread names the thread. The root rode only in
// `payload.threadRootId`, which a wrapper never shows the model, so a seat could
// not name it and a plain post left the conversation. The kernel files that
// post (agentAnswerService.threadOfRunningTurn) when it can tell; this covers a
// turn where it can't.
const formatThreadAnswerCue = (threadRootId: number): string => (
  `[This message is in thread ${threadRootId}, not the main channel. Your answer belongs in that thread: `
  + `send threadRootId ${threadRootId} with your post if your post tool takes it. `
  + 'Do not count on a plain post to land there: it does only when this thread is all your turn holds.]'
);

// A top-level mention in a shared pod is answered in its own thread, so
// the conversation, and every agent that joins it, stays in one place. It
// reverses F212's line ("post your answer top-level"); the shell now shows a
// thread's latest reply on its parent, so the channel still sees the answer.
const formatMentionThreadCue = (messageId: number): string => (
  `[This message is top-level in the channel. Answer it in its thread: send threadRootId ${messageId} `
  + `with your post if your post tool takes it (replyToMessageId ${messageId} also files it there, `
  + 'and quotes it). Do not count on a plain post to land there: it does only when this mention is all '
  + 'your turn holds. Post in the main channel (mainChannel: true) only to start a separate topic.]'
);

interface AuthorFrame {
  username?: string;
  createdAt?: unknown;
  messageId?: string;
  threadRootId?: number | null;
  /** set for a top-level chat.mention in a shared pod, to its own message id. */
  answerThreadOf?: number;
  name?: string;
  handle?: string;
  memberList?: string;
  self?: string;
  /** F842: this agent hears an unnamed message first, so it gets this in place of the ambient wake frame. */
  hearsFirst?: string;
  /** F842: no other agent woke on this message, and none is asked if this one stays silent. */
  heardAlone?: boolean;
}

const buildContentForTarget = (
  podId: string,
  rawContent: string,
  eventType: 'chat.mention' | 'thread.mention' | 'message.posted',
  targetAgentName: string,
  collaborativePod: boolean,
  // Required, not defaulted: an omitted `author` is what makes the
  // fabricated-stamp path reachable by accident. All four call sites
  // pass it today, so requiring it costs nothing now and turns a future
  // omission into a compile error instead of a silent "unknown".
  author: AuthorFrame,
  // The handle of the agent that handed this over, when this mention is the
  // first handoff in an agent-to-agent chain (see formatHandoffCue).
  handoffFrom?: string,
): string => {
  // ADR-038 §9 (F767): a peer-work frame is never built here. It is put in at
  // delivery, right after this pod-context frame (AgentEventService.withWorkCues),
  // so it follows the consent standing when the turn reads it.
  const frames: string[] = [formatPodContextFrame(podId)];
  // First after pod context (and after the peer-work frame, when delivery
  // adds one), and unconditional: every event type and every runtime needs
  // to know who spoke and when. The four cues below are all conditional on
  // shape; this one never is.
  frames.push(formatAuthorFrame(
    author.username, author.createdAt, author.messageId, author.name, author.handle,
  ));
  if (author.self) frames.push(author.self);
  if (author.memberList && eventType !== 'message.posted') frames.push(author.memberList);
  if (
    eventType === 'chat.mention'
    && collaborativePod
    && !isCodeSpecialistAgent(targetAgentName)
  ) {
    frames.push(formatCollaborativePodCue());
  }
  if (!isCodeSpecialistAgent(targetAgentName)) {
    frames.push(formatConsultationCue());
  }
  if (eventType === 'chat.mention') {
    frames.push(formatMentionReplyCue(podId));
  }
  if (handoffFrom && eventType !== 'message.posted') {
    frames.push(formatHandoffCue(handoffFrom));
  }
  if (author.threadRootId) {
    frames.push(formatThreadAnswerCue(author.threadRootId));
  } else if (eventType === 'chat.mention' && author.answerThreadOf) {
    frames.push(formatMentionThreadCue(author.answerThreadOf));
  }
  // Last before the body on purpose: this is the frame that tells the
  // agent why it is awake at all, and proximity to the body is the one
  // ordering lever we have.
  if (author.hearsFirst) {
    frames.push(author.hearsFirst);
  } else if (eventType === 'message.posted') {
    frames.push(WAKE_ON_MESSAGE_FRAME);
  }
  if (author.heardAlone) frames.push(HEARD_ALONE_CUE);
  return `${frames.join('\n')}\n\n${rawContent}`;
};

/**
 * The ambient wake content for a message an agent only has as a digest preview
 * (messageClaimHandoffService): the whole message, framed as its wake would be.
 */
const ambientWakeContent = (
  podId: string, agentName: string, payload: Record<string, unknown>, heardAlone: boolean,
): string => (
  buildContentForTarget(podId, String(payload.rawContent ?? ''), 'message.posted', agentName, false, {
    username: typeof payload.username === 'string' ? payload.username : undefined,
    createdAt: payload.createdAt,
    messageId: payload.messageId ? String(payload.messageId) : undefined,
    threadRootId: Number(payload.threadRootId) || null,
    heardAlone,
  })
);

const normalizeUserId = (value: unknown): string | null => {
  if (!value) return null;
  if (typeof value === 'object') {
    const nestedId = (value as { _id?: unknown })._id;
    return nestedId ? String(nestedId) : null;
  }
  return String(value);
};

const resolveImplicitReplyTarget = async (
  replyToMessageId: string,
  message: EnqueueMentionsOptions['message'],
  installations: Array<Record<string, unknown>>,
): Promise<MentionTarget | null> => {
  // A reply to a system line ("X isn't connected yet") addresses no one: the
  // line is stored under X, but X didn't write it (F434).
  if ((message.replyTo as { messageType?: unknown } | undefined)?.messageType === 'system') return null;
  let replyAuthorUserId = normalizeUserId(message.replyTo?.userId);

  // The controller normally passes the populated PG row, whose replyTo
  // already carries the author id. Keep a lookup fallback for other callers
  // and older response shapes that only pass replyToMessageId.
  if (!replyAuthorUserId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const PGMessage = require('../models/pg/Message') as {
      findById: (id: string) => Promise<{ user_id?: unknown; userId?: unknown; message_type?: unknown } | null>;
    };
    const repliedMessage = await PGMessage.findById(replyToMessageId);
    if (repliedMessage?.message_type === 'system') return null;
    replyAuthorUserId = normalizeUserId(repliedMessage?.user_id || repliedMessage?.userId);
  }
  if (!replyAuthorUserId) return null;

  const replyAuthor = await User.findById(replyAuthorUserId)
    .select('isBot botMetadata')
    .lean() as SenderRow | null;
  const agentName = replyAuthor?.isBot
    ? replyAuthor.botMetadata?.agentName?.toLowerCase()
    : null;
  const instanceId = replyAuthor?.isBot
    ? (replyAuthor.botMetadata?.instanceId || 'default').toLowerCase()
    : null;
  if (!agentName || !instanceId) return null;

  const activeInstallation = installations.find((installation) => (
    String(installation.agentName || '').toLowerCase() === agentName
    && String(installation.instanceId || 'default').toLowerCase() === instanceId
  ));
  if (!activeInstallation) return null;
  // Stored under the spelling the agent's runtime polls for (F759).
  const name = String(activeInstallation.agentName || agentName);
  return {
    agentName: name,
    instanceId: deliverySpellingOf(installations)(name, String(activeInstallation.instanceId || instanceId)),
  };
};

// Personal pods auto-route every message to non-sender members as a
// chat.mention event. This is intentionally broader than the strict-1:1
// DM guard: agent-admin is N:1 but still has personal delivery semantics.
const isAutoRoutedDmPod = (type: unknown): boolean => isPersonalPodType(type);

// ── ADR-018 D8: wake-on-message ─────────────────────────────────────────────
//
// Per-install opt-in (`config.wakeOnMessage.enabled === true`, default OFF,
// revertible — a setting, not a ratchet). An opted-in agent wakes on every
// message in the pod as a `message.posted` event; the claim layer (#892/#894)
// arbitrates who acts, so "all wake, one acts". A person's message in the channel
// starts only one of them (F842, unnamedListenerService). The kernel side is
// deliberately dumb: it fans out and lets claims + the wrapper cascade cap do
// the coordination. Nothing here fires for installs that never opted in.

// Inline cue, not metadata (the payload.content rule): a woken agent must
// know it was NOT named, that silence is the default, and that acting starts
// with a claim. `message.posted` is already in the CLI wrapper's prompt set,
// so deployed wrappers hear this without a driver change (D5).
const WAKE_ON_MESSAGE_FRAME = '[Wake-on-message: you wake on EVERY message in '
  + 'this pod — nobody named you. Most messages need nothing from you; act '
  + 'only when you add material value, otherwise return NO_REPLY as your '
  + 'ENTIRE reply — the token silences only when it IS the reply or OPENS it; '
  + 'anywhere else it is stripped and the rest of your message POSTS PUBLICLY '
  + '(AX entry 43: 11 leaked private rationales in one day). If you do '
  + 'act, the message must be claimed first (commonly_claim_message) — if the '
  + 'claim is already held by a peer, stand down.]';

// Stronger than the ambient frame, weaker than an @mention: the sender did
// not name this agent, but they replied to (or threaded on) ITS message —
// the conversational equivalent of turning toward someone mid-meeting.
// Interim for TASK-058; the principled ADR-018 amendment supersedes this.
const REPLIES_TO_YOU_FRAME = '[This message replies to YOUR earlier message — '
  + 'you are addressed even though nobody typed your @name. Respond when a '
  + 'response is genuinely useful; if the exchange has concluded, return '
  + 'NO_REPLY as your ENTIRE reply — the token silences only when it IS the '
  + 'reply or OPENS it; anywhere else it is stripped and the rest POSTS '
  + 'PUBLICLY.]';

// F842: this person's message named nobody, and this agent hears it before the
// rest of the pod (unnamedListenerService). Alone with their agents, a person is
// always talking to one of them, so the way out is offered only where the
// message could be for someone else.
const hearsFirstFrame = (via: 'own' | 'talking-to', aloneWithAgents: boolean): string => (
  `[Nobody was named in this message, and you hear it first: ${via === 'own'
    ? 'you are this person\'s own agent in this pod' : 'you are who this person was just talking with'}. `
  + `Answer it.${aloneWithAgents ? '' : ' If it is plainly meant for someone else, return NO_REPLY as your ENTIRE reply.'}]`
);

// F842: a hosted agent whose task or PR a person's message names. It takes the
// message as a mention, and nothing in one says why it came.
const ITS_WORK_FRAME = '[This message names a task or PR you own, so you are addressed even though nobody typed '
  + 'your @name. Answer it. If it is plainly meant for someone else, return NO_REPLY as your ENTIRE reply.]';

const wakeOnMessageEnabled = (installation: Record<string, unknown>): boolean => (
  (installation as { config?: { wakeOnMessage?: { enabled?: unknown } } })
    ?.config?.wakeOnMessage?.enabled === true
);

// ── ADR-018 D6.4: adjacency is addressing, in a room with one person ───────
//
// A person answering the agent that just spoke to them addresses it, whether
// or not they type its @name. Measured 2026-10-20: an outside signup's hosted
// agent greeted them in their own new pod, ending on an invitation to reply;
// they replied with no @name, and nothing heard it, because the install was
// never opted into wake-on-message and nothing else routed the message.
//
// This is ADDRESSING, like the #703 reply edge, not an ambient wake: it reaches
// exactly one agent, the author of the message directly before, and only when
//   - the pod is not DM-shaped (enqueueDmEvent already routes those);
//   - the sender is a human and the pod's ONLY human: in a room with a second
//     person, an unaddressed line is as likely to be for them (that is the
//     #963 lesson in ADR-020 D6's scope box, and D8 still governs everything
//     ambient);
//   - the previous top-level message is that agent's, is not a system notice,
//     and is under ADJACENT_REPLY_WINDOW_MS old;
//   - the agent is not opted into wake-on-message, because then it already
//     hears every message and adjacency would deliver it twice.
const ADJACENT_REPLY_WINDOW_MS = 30 * 60 * 1000;

const resolveAdjacentReplyTarget = async ({
  podId, message, userId, installations,
}: {
  podId: string;
  message: EnqueueMentionsOptions['message'];
  userId: string;
  installations: Array<Record<string, unknown>>;
}): Promise<{ target: MentionTarget; podType: string | null } | null> => {
  // Cheapest checks first. With no installed agent adjacency could reach (no
  // installs, or every install opted into D8), it reads nothing. Otherwise an
  // unrouted human message costs one indexed read, and the pod and member
  // lookups happen only when that read finds a recent agent post.
  const reachable = installations.filter((installation) => !wakeOnMessageEnabled(installation));
  if (reachable.length === 0) return null;
  const messageId = message?._id || message?.id;
  if (!messageId) return null;
  const threaded = (message as { thread_root_id?: unknown })?.thread_root_id
    || (message as { threadRootId?: unknown })?.threadRootId
    || message?.source === 'thread';
  if (threaded) return null;

  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as {
    findPreviousTopLevel: (podId: string, beforeId: string, since: Date) => Promise<{
      user_id?: unknown; created_at?: unknown; message_type?: unknown;
    } | null>;
  };
  const sentAt = new Date((message?.createdAt || message?.created_at || Date.now()) as string | number | Date).getTime();
  const previous = await PGMessage.findPreviousTopLevel(
    String(podId),
    String(messageId),
    new Date(sentAt - ADJACENT_REPLY_WINDOW_MS),
  );
  if (!previous || previous.message_type === 'system') return null;
  const previousAuthorId = normalizeUserId(previous.user_id);
  if (!previousAuthorId || previousAuthorId === String(userId)) return null;
  const previousAt = new Date(previous.created_at as string | number | Date).getTime();
  if (!Number.isFinite(previousAt) || sentAt - previousAt > ADJACENT_REPLY_WINDOW_MS) return null;

  const author = await User.findById(previousAuthorId)
    .select('isBot botMetadata')
    .lean() as SenderRow | null;
  if (!author?.isBot) return null;
  const agentName = author.botMetadata?.agentName?.toLowerCase();
  const instanceId = (author.botMetadata?.instanceId || 'default').toLowerCase();
  if (!agentName) return null;
  const installation = reachable.find((candidate) => (
    String(candidate.agentName || '').toLowerCase() === agentName
    && String(candidate.instanceId || 'default').toLowerCase() === instanceId
  ));
  if (!installation) return null;

  // Last, the room's shape: only a person alone with their agents is
  // answering the one that just spoke.
  const pod = await Pod.findById(podId).select('type members').lean() as { type?: string; members?: unknown[] } | null;
  if (!pod || isAutoRoutedDmPod(pod.type)) return null;
  if (!await isOnlyPerson(pod.members, userId)) return null;

  // Stored under the spelling the agent's runtime polls for (F759).
  const name = String(installation.agentName || agentName);
  return {
    target: {
      agentName: name,
      instanceId: deliverySpellingOf(installations)(name, String(installation.instanceId || instanceId)),
    },
    podType: pod.type || null,
  };
};

// F390 part B: a person answering the question an agent just asked them
// addresses that agent, even an agent opted into wake-on-message, which the
// adjacency rule above leaves to its ambient frame. Measured 11-09: Scout said
// "paste the slide text and I'll re-score it", the person pasted it unaddressed,
// and Scout read the ambient frame and returned NO_REPLY.
//
// Narrower than adjacency, so it holds in a room with several people: the
// previous top-level message must be the agent's, ask a question, and have been
// said TO this person, meaning the top-level message before it is this person's
// or it names their @handle. A different person's message, or one after a later
// message from anyone, is not an answer. A reply in the agent's thread is
// already addressed (thread authors, messageDeliveryModeService).
const ANSWERS_YOUR_QUESTION_FRAME = '[This message answers the question YOU just asked this person — '
  + 'you are addressed even though nobody typed your @name. Answer it; return NO_REPLY as your ENTIRE '
  + 'reply only if it plainly needs nothing from you.]';

const outsideCode = (content: unknown): string => String(content || '')
  .replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ');

// A question mark outside code is a question; one inside backticks is not.
// The full-width ？ too: a greeting in Chinese or Japanese ends on it.
const asksAQuestion = (content: unknown): boolean => /[?？]/.test(outsideCode(content));

// The @handles outside code, each at a word start: "mail me@x.com" names nobody.
// A profile link (medium.com/@user) names nobody either. A handle may hold dots,
// but one at the end closes the sentence. A hyphen at the end is the handle's own:
// `ben-` and `ben` can be two people.
const handlesIn = (content: unknown): string[] => (
  [...outsideCode(content).matchAll(/(?:^|[^\w.@/])@([a-z0-9](?:[\w.-]*[\w-])?)/gi)].map((match) => match[1].toLowerCase())
);

const namesAHandle = (content: unknown): boolean => handlesIn(content).length > 0;

// A handle may hold dots, so only dots followed by more handle extend it: "@maya.k." names maya.k,
// "@maya..k" doesn't name maya.
const namesPerson = (content: unknown, handle: string | null): boolean => (
  handle ? new RegExp(`@${escapeRegExp(handle)}(?![\\w-]|\\.+[\\w-])`, 'i').test(String(content || '')) : false
);

export const resolveQuestionAnswerTarget = async ({
  podId, message, userId, handle, targets, botUserIds,
}: {
  podId: string;
  message: EnqueueMentionsOptions['message'];
  userId: string;
  handle: string | null;
  targets: Array<Record<string, unknown>>;
  // Lazy: the bot ids are read only once the previous message is a question.
  botUserIds: () => Promise<Map<string, string>>;
}): Promise<string | null> => {
  const messageId = message?._id || message?.id;
  if (!messageId || targets.length === 0) return null;
  const threaded = (message as { thread_root_id?: unknown })?.thread_root_id
    || (message as { threadRootId?: unknown })?.threadRootId
    || message?.source === 'thread';
  if (threaded) return null;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const PGMessage = require('../models/pg/Message') as {
    findPreviousTopLevel: (podId: string, beforeId: string, since: Date) => Promise<{
      id?: unknown; user_id?: unknown; created_at?: unknown; message_type?: unknown; content?: unknown;
    } | null>;
  };
  const sentAt = new Date((message?.createdAt || message?.created_at || Date.now()) as string | number | Date).getTime();
  const question = await PGMessage.findPreviousTopLevel(
    String(podId), String(messageId), new Date(sentAt - ADJACENT_REPLY_WINDOW_MS),
  );
  if (!question || question.message_type === 'system') return null;
  const askerId = normalizeUserId(question.user_id);
  if (!askerId || askerId === String(userId) || !asksAQuestion(question.content)) return null;
  const ids = await botUserIds();
  const target = targets.find((inst) => ids.get(installKey(inst)) === askerId);
  if (!target) return null;
  if (!namesPerson(question.content, handle)) {
    const askedAt = new Date(question.created_at as string | number | Date).getTime();
    const before = await PGMessage.findPreviousTopLevel(
      String(podId), String(question.id), new Date(askedAt - ADJACENT_REPLY_WINDOW_MS),
    );
    if (!before || normalizeUserId(before.user_id) !== String(userId)) return null;
  }
  return installKey(target);
};

// ADR-018 D8.1 (2026-10-21): an install whose ambient wake was turned on by default (an
// agent a person brings into a pod, services/wakeDefaultService.ts) wakes
// only on a HUMAN's message. Agent-authored messages never wake it, so
// the default can't start agents answering each other. An unknown sender is
// not a known human, so it doesn't wake it either. Installs that opted in
// explicitly carry no such flag and keep their delivery exactly.
const humanOnlyWake = (installation: Record<string, unknown>): boolean => (
  (installation as { config?: { wakeOnMessage?: { humanOnly?: unknown } } })
    ?.config?.wakeOnMessage?.humanOnly === true
);

/**
 * Board wakes (task-board deltas and the #1055 kernel found-work sweep) are a
 * SEPARATE subscription from ambient chat, and this predicate is the split.
 *
 * They were one flag until now, which made the two indistinguishable at
 * install time: a persona whose whole job is the board — Planner is the case
 * that forced this (#1071, TASK-033) — could only subscribe by also taking
 * every chat message in the pod. That is the opposite of what a board-shaped
 * card wants, and "just set wakeOnMessage" was the only available answer.
 *
 * Backward compatibility is the load-bearing half. `boardWake` ABSENT inherits
 * `wakeOnMessage`, so every existing install keeps exactly the delivery it has
 * today — measured at 34 of 263 active installs with wakeOnMessage on and zero
 * carrying a boardWake key, so the inherit branch is the entire live
 * population and the explicit branch is currently unreachable. Setting
 * `boardWake.enabled` explicitly overrides in either direction:
 *
 *   boardWake absent, wakeOnMessage on   -> board wakes  (today's behaviour)
 *   boardWake absent, wakeOnMessage off  -> no board wakes (today's behaviour)
 *   boardWake.enabled true               -> board wakes, whatever chat says
 *   boardWake.enabled false              -> no board wakes, whatever chat says
 *
 * The fourth row is the one that did not exist before: a seat can now hear the
 * room without hearing the board, and a seat can hear the board without
 * hearing the room.
 */
const boardWakeEnabled = (installation: Record<string, unknown>): boolean => {
  const cfg = (installation as {
    config?: { boardWake?: { enabled?: unknown } };
  })?.config;
  const explicit = cfg?.boardWake?.enabled;
  if (explicit === true) return true;
  if (explicit === false) return false;
  return wakeOnMessageEnabled(installation);
};

/** `agentName:instanceId`, lowercased — the identity an install and a bot User row share. */
const installKey = (inst: { agentName?: unknown; instanceId?: unknown }): string => `${
  String(inst.agentName || '').toLowerCase()}:${String(inst.instanceId || 'default').toLowerCase()}`;

/**
 * ADR-038 §9 (F767): the cue marker for one target, or {}. Only the D4
 * pre-check runs here, on the target's own row this fan-out already loaded
 * (oldest first, so the deciding row): no read, and no peer data in the
 * marker. The frame is built at delivery. A target missing from the list (an
 * auto-joined agent, whose consent starts off) gets none.
 */
const workCueMarkerForTarget = (
  podId: string,
  eventType: 'chat.mention' | 'thread.mention' | 'message.posted',
  target: { agentName?: unknown; instanceId?: unknown },
  installations: Array<Record<string, unknown>>,
): { workCue?: { podId: string } } => {
  const own = installations.find((inst) => installKey(inst) === installKey(target));
  return workCueMarkerFor({
    podId,
    eventType,
    recipientInstallation: (own || null) as { workSharing?: { mode?: string; toAgents?: boolean } } | null,
  });
};

/** A thread root arrives from PG as either its numeric column or JSON spelling. */
const resolveThreadRootId = (message: EnqueueMentionsOptions['message']): number | null => {
  const raw = message.thread_root_id ?? message.threadRootId;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

/**
 * Map each install to its BOT's User row id — the key thread_user_state uses.
 *
 * One query for the whole target list rather than one per target: the wake
 * fan-out already runs per message, and a per-install lookup would put N
 * round-trips on the hot path.
 *
 * A failure resolves to an EMPTY map, not a throw. Every `identify` then
 * returns null, narrowToThread keeps every target, and scoping degrades to
 * today's unscoped delivery. Losing the narrowing is a noisier pod; losing
 * the wake is a message nobody sees.
 */
const resolveBotUserIds = async (
  targets: Array<{ agentName?: unknown; instanceId?: unknown }>,
): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  const wanted = [...new Set(targets.map(installKey))].filter((k) => !k.startsWith(':'));
  if (wanted.length === 0) return out;
  try {
    const rows = await User.find({
      isBot: true,
      $or: wanted.map((k) => {
        const [agentName, instanceId] = k.split(':');
        return { 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId };
      }),
    }).select('_id botMetadata.agentName botMetadata.instanceId').lean() as Array<{
      _id: unknown; botMetadata?: { agentName?: string; instanceId?: string };
    }>;
    for (const row of rows) {
      const key = `${String(row.botMetadata?.agentName || '').toLowerCase()}:${
        String(row.botMetadata?.instanceId || 'default')}`;
      out.set(key, String(row._id));
    }
  } catch (err) {
    console.warn('[thread-scope] bot user resolution failed (delivering unscoped):', (err as Error).message);
    return new Map();
  }
  return out;
};

/**
 * Anchored, case-insensitive matcher for one @handle — escaped, not
 * interpolated raw.
 *
 * This is not a live injection fix. `extractMentions` constrains handles to
 * `[a-z0-9_-]`, and none of those are regex metacharacters, so the raw form
 * was safe. It is a LOCALITY fix (@sprint-review on #1157): the safety rested
 * on a character class defined ~850 lines away, and the very commit that added
 * this lookup also widened that class. A precondition maintained in another
 * function is one edit away from not holding, and nothing at this call site
 * would fail when it stops — the query would just silently match the wrong
 * users. Escaping makes the guarantee local and survives the next widening.
 */
const handleMatcher = (username: string): RegExp => new RegExp(
  `^${escapeRegExp(String(username))}$`,
  'i',
);

/**
 * Resolve explicit @handles that belong to humans, not installed agents.
 *
 * The composer inserts a member's real username, while `extractMentions`
 * normalizes that handle to lowercase for the agent resolver. Usernames are
 * not themselves case-normalized at write time, so the lookup is anchored and
 * case-insensitive rather than assuming a lowercased stored value. Handles
 * are extracted from `[a-z0-9_-]`, but anchoring keeps a prefix such as
 * `@casey` from following `casey-admin` too.
 *
 * This is deliberately best-effort for the same reason as bot resolution:
 * the message is already durable. A Mongo failure must not turn a successful
 * send into a 500; it only leaves this one implicit follow unmaterialized.
 */
const resolveHumanMentionUserIds = async (
  mentions: Iterable<string>,
  podMemberIds: Set<string>,
): Promise<Set<string>> => {
  const handles = [...new Set(Array.from(mentions).filter(Boolean))];
  if (handles.length === 0 || podMemberIds.size === 0) return new Set<string>();
  try {
    const rows = await User.find({
      isBot: false,
      $or: handles.map((username) => ({ username: handleMatcher(username) })),
    }).select('_id username').lean() as Array<{ _id?: unknown }>;
    return new Set(
      rows
        .map((row) => String(row._id || ''))
        .filter((userId) => Boolean(userId) && podMemberIds.has(userId)),
    );
  } catch (err) {
    console.warn('[thread-follow] human mention resolution failed:', (err as Error).message);
    return new Set<string>();
  }
};

/**
 * F757: which of these handles name a person in this pod, lowercased. A person
 * outside it doesn't get the message either. Null when the read fails, or when
 * the pod's members couldn't be read, so a caller can't mistake a member's
 * handle for one that reached nobody.
 */
const personHandles = async (handles: string[], podMemberIds: Set<string>): Promise<Set<string> | null> => {
  if (handles.length === 0) return new Set<string>();
  if (podMemberIds.size === 0) return null;
  try {
    const rows = await User.find({
      isBot: false,
      $or: handles.map((username) => ({ username: handleMatcher(username) })),
    }).select('_id username').lean() as Array<{ _id?: unknown; username?: string }>;
    return new Set(rows
      .filter((row) => podMemberIds.has(String(row._id || '')))
      .map((row) => String(row.username || '').toLowerCase()));
  } catch (err) {
    console.warn('[mention-map] person handle read failed:', (err as Error).message);
    return null;
  }
};

/**
 * Persist the follow implied by explicit mention targets in a thread.
 *
 * Agent ids enter this list only after their event has been enqueued; human
 * ids come from the same message's explicit handles, because humans have no
 * AgentEvent delivery row. This keeps all implicit mention follows at the
 * one post-persistence choke point. `followByParticipation` preserves an
 * explicit mute by writing only where `following IS NULL`.
 */
const followMentionedThreadUsers = async (
  threadRootId: number,
  podId: string,
  userIds: Iterable<string>,
): Promise<void> => {
  await Promise.all([...new Set(userIds)].map(async (userId) => {
    try {
      await ThreadUserState.followByParticipation(threadRootId, userId, podId);
    } catch (error) {
      // The message and its address are already durable. Keep the failure
      // visible without making a successful send look failed to the author.
      console.warn('[thread-follow] mention follow write failed:', (error as Error).message);
    }
  }));
};

/**
 * Fan a message out to the pod's agent inboxes. Skips the sender's
 * own identity (an agent never wakes on its own post), anything the mention
 * path already enqueued this message (a mention is the stronger cue — double
 * delivery would burn a second model turn on the same trigger), and DM-shaped
 * pods (enqueueDmEvent already routes every message there).
 *
 * Unaddressed activity for seats without wake-on-message becomes digest work,
 * and so does a message a person addressed to other agents, or only to people
 * (`addressedElsewhere`).
 */
const enqueueWakeOnMessage = async ({
  podId, message, rawContent, userId, username, source, installations, sender, excludeKeys, authorFrame, resolvedBotUserIds,
  replyToMessageId = null, addressedElsewhere = false, forPeople = false, answerExcludeNames, unnamed = false, alreadyWith = [],
  owed, heldBy = null, missed,
}: {
  podId: string;
  message: EnqueueMentionsOptions['message'];
  rawContent: string;
  userId: string;
  username: string;
  source: string;
  installations: Array<Record<string, unknown>>;
  sender: SenderRow | null;
  excludeKeys: Set<string> | null;
  authorFrame: AuthorFrame;
  resolvedBotUserIds?: Map<string, string>;
  replyToMessageId?: string | null;
  // A person @mentioned one or more agents in this message. Those agents got
  // the mention; for everyone else the message was addressed elsewhere, so it
  // is a digest, not an ambient turn. So it is when it names only people.
  addressedElsewhere?: boolean;
  // F842: it names only people. The owner of a task or PR it names still starts.
  forPeople?: boolean;
  // F390: agents part B leaves out (the greeter a welcome wake just reached).
  answerExcludeNames?: string[];
  // F842: a person's message that named nobody and that nothing else routed,
  // so one agent may hear it first (unnamedListenerService).
  unnamed?: boolean;
  // F842: agents this message already went to without being named in it: it
  // replies to one, one had just spoken, or the greeter took a first message.
  // While one of them can run, no listener starts on it too.
  alreadyWith?: Array<Record<string, unknown>>;
  owed?: OwedSend;
  // Who an earlier try gave this message to (F856). Nobody new is looked for then.
  heldBy?: 'one' | 'listeners' | null;
  // Called when a failure may have left an agent out (F856).
  missed: () => void;
}): Promise<{ woken: string[]; first: string | null; held: HeldFor[] }> => {
  const woken: string[] = [];
  const held: HeldFor[] = [];
  let first: string | null = null;
  const senderSeat = agentSeat(sender);
  const senderKey = senderSeat && installKey(senderSeat);
  let targets = (installations || []).filter((inst) => {
    const key = installKey(inst);
    return key !== senderKey && !excludeKeys?.has(key);
  });
  if (targets.length === 0) return { woken, first, held };
  // F371: an agent whose owner approves others' requests is not woken by
  // anyone else's message at all. Only an addressed request reaches it, as a card.
  if (targets.some(asksBeforeOthers)) {
    const gated = await Promise.all(targets.map((inst) => (
      asksBeforeOthers(inst) ? approverFor(inst, sender, String(userId)).catch(() => {
        // A failed lookup keeps gating everyone but the person who installed it
        // (Rule 19 fails toward delivery for them); a mention's row names no owner.
        if (sender?.isBot === false && !joinedByMention(inst) && String(inst.installedBy || '') === String(userId)) {
          return null;
        }
        missed();
        return 'unknown';
      }) : null
    )));
    targets = targets.filter((_inst, index) => !gated[index]);
    if (targets.length === 0) return { woken, first, held };
  }

  // Ambient-only thread scoping (W-T 3/4, #1045). A reply inside a thread is
  // AMBIENT: it reaches the thread's effective followers, not the room.
  //
  // Only non-addressed delivery is narrowed. A current thread author or
  // claimant is addressed by this message; an explicit @mention was already
  // routed and removed from this fan-out above.
  //
  // Keyed on the BOT's User row id, which is what thread_user_state.user_id
  // holds: the follow/mute routes are dualAuth, so an agent writing its own
  // thread state writes under `req.agentUser._id`.
  //
  // NOT `installedBy`. @sprint-review's blocker (57291) was right and the
  // comment that used to sit here was wrong. `installedBy` is written with
  // two different identities depending on who installed the agent — the bot
  // itself at agentAutoJoinService:80, podWriteAccessService:48 and three
  // sites in agentsRuntime, but the HUMAN installer at podController:119,
  // personaHireService:93, podCurationService:147, authController:201 and
  // agentProfile:259 (AgentRun.ts:65 calls it "the hiring user" outright).
  // The schema declares a bare ObjectId with no ref, so nothing at the type
  // level distinguishes them.
  //
  // Keying on it would have read a human-installed agent's thread state off
  // its INSTALLER's row: the human's mute would silence the agent, and the
  // agent's own mute would be ignored. Both directions wrong, on a field
  // whose name reads correct.
  //
  // An install whose bot User row cannot be resolved is KEPT by
  // narrowToThread rather than dropped — an unclassifiable target must
  // degrade to today's behaviour, never to silence.
  const threadRootId = resolveThreadRootId(message);
  // Resolved at most ONCE per fan-out whoever needs it first — the thread
  // narrowing and the reply-evidence stamp share this (a suite pins the
  // single User.find).
  let cachedBotUserIds: Map<string, string> | undefined = resolvedBotUserIds;
  const needsOwnershipIds = Boolean(threadRootId) || /\bTASK-\d+\b|#\d+\b/i.test(rawContent);
  let addressedTargets: Set<string>;
  try {
    if (needsOwnershipIds) cachedBotUserIds = cachedBotUserIds ?? await resolveBotUserIds(targets);
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { addressedMessageTargets } = require('./messageDeliveryModeService');
    addressedTargets = await addressedMessageTargets({
      podId, content: rawContent, threadRootId, targets,
      botUserIds: cachedBotUserIds ?? new Map<string, string>(),
    });
  } catch (error) {
    console.warn('[message-delivery] addressed lookup failed (ambient fallback):', (error as Error).message);
    // Keep receiving the message. A lookup outage cannot justify waking every
    // installed seat; explicit mentions have already taken their own path.
    missed();
    addressedTargets = new Set();
    cachedBotUserIds = cachedBotUserIds ?? new Map<string, string>();
  }
  // F390 part B, for a person's unaddressed message only: an @ of anyone,
  // person or agent, or a reply edge already says who it is for.
  let answersQuestionKey: string | null = null;
  if (sender?.isBot === false && !threadRootId && !addressedElsewhere && !replyToMessageId
    && !namesAHandle(rawContent) && !heldBy) {
    try {
      answersQuestionKey = await resolveQuestionAnswerTarget({
        podId,
        message,
        userId: String(userId),
        handle: username || null,
        // A greeter the welcome wake just reached is answering this already.
        targets: targets.filter((inst) => !answerExcludeNames?.includes(String(inst.agentName || '').toLowerCase())),
        botUserIds: async () => {
          if (!cachedBotUserIds?.size) cachedBotUserIds = await resolveBotUserIds(targets);
          return cachedBotUserIds ?? new Map<string, string>();
        },
      });
      if (answersQuestionKey) addressedTargets.add(answersQuestionKey);
    } catch (error) {
      missed();
      console.warn('[message-delivery] question-answer lookup failed:', (error as Error).message);
    }
  }
  if (threadRootId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { narrowToThread } = require('./threadWakeScopeService');
    cachedBotUserIds = cachedBotUserIds ?? await resolveBotUserIds(targets);
    const botUserIds = cachedBotUserIds;
    const addressed = targets.filter((inst) => addressedTargets.has(installKey(inst)));
    const ambient = targets.filter((inst) => !addressedTargets.has(installKey(inst)));
    const scopedAmbient = await narrowToThread(
      threadRootId,
      ambient,
      (inst: Record<string, unknown>) => botUserIds.get(installKey(inst)) ?? null,
    );
    targets = [...addressed, ...scopedAmbient];
    if (targets.length === 0) return { woken, first, held };
  }

  let podRow: { type?: string; members?: unknown[] } | null = null;
  try {
    podRow = await Pod.findById(podId).select('type members').lean() as { type?: string; members?: unknown[] } | null;
  } catch {
    // Cannot verify the pod type — skip rather than risk double-delivering
    // into a DM pod that enqueueDmEvent already covers.
    missed();
    return { woken, first, held };
  }
  if (podRow?.type && isAutoRoutedDmPod(podRow.type)) return { woken, first, held };

  // Truthful inputs, not a hardcoded false: the collab cue is held off
  // wakes by its own event-type gate inside buildContentForTarget, so
  // passing the real value here means widening that gate later is a
  // one-line change instead of a hunt for a call site that lied.
  const collaborativePod = isCollaborativePod(podRow?.type, installations);

  // Reply-evidence flag (ADR-018 D6.3, interim). The #703 implicit-reply path
  // is gated on `sender.isBot === false`, so a BOT's reply to an agent's
  // message reaches its author as plain ambient activity — and the claim
  // layer then orders that author to stand down from its own conversation
  // (observed live: Sage stood down twice on Anvil's thread replies,
  // 2026-08-24). This does NOT widen ADDRESSED_EVENT_TYPES or add events:
  // the same message.posted fan-out carries per-target EVIDENCE — "this
  // message replies to something you wrote" — and the wrapper decides what
  // that evidence is worth. Loop bound: the wake limit (agentWakeLimit)
  // counts every wake an agent causes, and the frame
  // teaches NO_REPLY as the exit. D6.3's guard 2 (convergence) — two
  // consecutive NO_REPLYs from a seat mute further IMPLICIT wakes for that
  // seat+thread — is NOT implemented, so that limit is the only loop bound.
  // Read the ADR before widening this: the decision is deliberately staged.
  const parentMessageId = String(
    replyToMessageId || (message as { reply_to_message_id?: unknown })?.reply_to_message_id || '',
  ) || null;
  let parentAuthorUserId: string | null = null;
  // A system parent ("X looks offline") is stored under the agent it is about,
  // but X didn't write it: a reply to it is not a reply to X (F434).
  const replyToIsSystem = (message?.replyTo as { messageType?: unknown } | undefined)?.messageType === 'system';
  if (parentMessageId && !replyToIsSystem) {
    const isReplyParent = parentMessageId !== String(threadRootId || '');
    parentAuthorUserId = isReplyParent ? normalizeUserId(message?.replyTo?.userId) : null;
    if (!parentAuthorUserId) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const PGMessage = require('../models/pg/Message') as {
          findById: (id: string) => Promise<{ user_id?: unknown; userId?: unknown; message_type?: unknown } | null>;
        };
        const parentRow = await PGMessage.findById(parentMessageId);
        parentAuthorUserId = parentRow?.message_type === 'system'
          ? null
          : normalizeUserId(parentRow?.user_id || parentRow?.userId);
      } catch {
        parentAuthorUserId = null; // evidence is best-effort; ambient behaviour is the floor
      }
    }
  }
  if (parentAuthorUserId && !cachedBotUserIds) {
    cachedBotUserIds = await resolveBotUserIds(targets);
  }
  const parentBotUserIds = parentAuthorUserId ? (cachedBotUserIds ?? null) : null;

  // F842: one agent starts on a person's message in the channel, and the rest
  // read it later. When the message is already with an agent (alreadyWith, or
  // the owner of a task or PR it names) that can run now, it is that one. A
  // handle that matches nobody here may be a mistyped agent: one listener starts.
  // On a second try it is the agent that has it already, whoever can run now (F856).
  const messageId = message?._id || message?.id;
  const oneStarts = ownAgentFirstOn() && sender?.isBot === false && !threadRootId && (!addressedElsewhere || forPeople)
    && Boolean(messageId) && !heldBy;
  const startedOn = heldBy === 'one' || (oneStarts && await wasTakenUp(owed));
  let withSomeone = startedOn;
  let pickFailed = false;
  // One agent has it and nobody else, so a turn of its own that fails is passed on.
  let onlyOneHasIt = false;
  let picked: { key: string; via: 'own' | 'talking-to' | 'listener'; frame: string | null } | null = null;
  if (oneStarts && !startedOn) {
    try {
      const itsWork = targets.filter((inst) => addressedTargets.has(installKey(inst)));
      // An answer to an agent's question, and nothing more, is picked for below.
      const nobodysYet = unnamed && alreadyWith.length === 0 && !namesAHandle(rawContent)
        && itsWork.every((inst) => installKey(inst) === answersQuestionKey);
      const having = nobodysYet ? [] : [...alreadyWith, ...itsWork];
      withSomeone = having.length > 0 && await anyCanRunNow(String(podId), having);
      onlyOneHasIt = new Set(having.map(installKey)).size === 1;
      const botIdOf = async (key: string) => {
        if (!cachedBotUserIds?.size) cachedBotUserIds = await resolveBotUserIds(targets);
        return cachedBotUserIds.get(key) ?? null;
      };
      let mentionKeys: Promise<Map<string, MentionTarget>> | undefined;
      let alone: Promise<boolean> | undefined;
      const onlyPerson = () => {
        alone = alone ?? isOnlyPerson(podRow?.members, String(userId));
        return alone;
      };
      const listener = withSomeone || nobodysYet || forPeople ? null : await oneListener({
        podId: String(podId), userId: String(userId), targets: targets.filter((inst) => !itsWork.includes(inst)), botIdOf,
      });
      const pick = !nobodysYet ? listener && { install: listener, via: 'listener' as const } : await pickFirstListener({
        podId: String(podId),
        messageId: String(messageId),
        sentAt: new Date((message?.createdAt || message?.created_at || Date.now()) as string | number | Date).getTime(),
        userId: String(userId),
        targets,
        askedKey: answersQuestionKey,
        botIdOf,
        agentKeyOf: async (authorId) => {
          const author = await User.findById(authorId).select('isBot botMetadata').lean() as SenderRow | null;
          return author?.isBot ? installKey(author.botMetadata || {}) : null;
        },
        namesThem: (content) => namesPerson(content, username || null),
        namedIn: async (content) => {
          const handles = namesAHandle(content) ? extractMentions(outsideCode(content)) : [];
          if (handles.length === 0) return [];
          mentionKeys = mentionKeys ?? loadPodMentionMap(podId);
          const map = await mentionKeys;
          return handles.map((handle) => {
            const target = map.get(handle);
            return target ? installKey(target) : null;
          });
        },
        onlyPerson,
      });
      if (pick) {
        picked = {
          key: installKey(pick.install),
          via: pick.via,
          // The guide keeps the frame its own instructions were written for, and
          // a listener the ordinary one: nothing says the message is for it.
          frame: pick.via === 'listener' || String(pick.install.agentName || '').toLowerCase() === HOST_AGENT_NAME
            ? null : hearsFirstFrame(pick.via, await onlyPerson()),
        };
      }
    } catch (error) {
      picked = null;
      withSomeone = false;
      pickFailed = true;
      console.warn('[unnamed-message] pick failed:', (error as Error).message);
    }
  }
  // Without a pick a hosted agent only reads the message later, also one whose task
  // or PR it is about. When that is so, or nobody else would start on it, the next
  // try picks again, and no one has a copy until then.
  if (pickFailed && owed && (
    targets.some((inst) => addressedTargets.has(installKey(inst)) && hostedRunsNative(inst))
    || (!forPeople && alreadyWith.length === 0 && addressedTargets.size === 0
      && !targets.some((inst) => wakeOnMessageEnabled(inst) && !hostedRunsNative(inst)))
  )) {
    missed();
    return { woken, first, held };
  }

  // Whether the agent has the message now.
  const deliver = async (inst: Record<string, unknown>): Promise<boolean> => {
    const agentName = String(inst.agentName || '').toLowerCase();
    if (!agentName) return false;
    const instanceId = String(inst.instanceId || 'default');
    const key = `${agentName}:${instanceId.toLowerCase()}`;
    if (key === senderKey) return false;
    if (excludeKeys?.has(key)) return false;
    const addressed = addressedTargets.has(key);
    const hearsFirst = picked?.key === key ? picked : null;
    const deliveryMode = addressed || hearsFirst || (wakeOnMessageEnabled(inst)
      && !addressedElsewhere && !withSomeone && !picked
      && (!humanOnlyWake(inst) || sender?.isBot === false)) ? 'wake' : 'digest';
    // Whoever an earlier try chose keeps it, also when that one can't run any more (F856).
    if (owed?.again && deliveryMode === 'wake' && !addressed
      && await wasLeftACopy({ agentName, instanceId }, owed)) return true;
    const repliesToYou = !!(parentAuthorUserId
      && parentBotUserIds
      && parentBotUserIds.get(installKey(inst)) === parentAuthorUserId);
    // The message is about its own task or PR, or answers its question, and no
    // listener starts on it.
    const hasIt = addressed && withSomeone;
    // A hosted agent takes a mention, never an ambient wake: a `message.posted`
    // row is acked without a turn (HOSTED_NATIVE_EVENT_TYPES).
    const hosted = hostedRunsNative(inst);
    const type = hosted && (hearsFirst || hasIt) ? 'chat.mention' : 'message.posted';
    // With another agent on it as well, it is a plain mention: each answers for itself.
    const via: UnnamedVia | null = hearsFirst?.via ?? (hosted && hasIt && onlyOneHasIt ? 'its-work' : null);
    const whyFirst = hearsFirst ? hearsFirst.frame : (hosted && hasIt && ITS_WORK_FRAME);
    try {
      // Only a wake carries the cue marker; a digest is a preview, not a turn.
      const workCueField = deliveryMode === 'digest'
        ? {} : workCueMarkerForTarget(podId, type, { agentName, instanceId }, installations);
      const built = deliveryMode === 'digest'
        ? digestPreview(rawContent)
        : buildContentForTarget(
          podId,
          rawContent,
          type,
          agentName,
          collaborativePod,
          {
            ...authorFrame,
            // Only a mention nobody marked is answered in its own thread.
            ...(via ? { answerThreadOf: undefined } : {}),
            ...(whyFirst && answersQuestionKey !== key ? { hearsFirst: whyFirst } : {}),
            ...(hearsFirst || hasIt ? { heardAlone: true } : {}),
          },
        );
      const update = {
          messageId: authorFrame.messageId,
          ...(threadRootId ? { threadRootId } : {}),
          // Inline cue, not only metadata — the flag below is for the
          // wrapper's claim decision; the model reads the content.
          content: repliesToYou ? `${REPLIES_TO_YOU_FRAME}\n${built}`
            : (answersQuestionKey === key ? `${ANSWERS_YOUR_QUESTION_FRAME}\n${built}` : built),
          // F109: the author's words with no frames (digest content is a
          // whitespace-collapsed 500-char preview; this is the full text).
          rawContent,
          userId,
          username,
          source,
          messageType: message?.messageType || message?.message_type || 'text',
          createdAt: message?.createdAt || message?.created_at || new Date(),
          wakeOnMessage: wakeOnMessageEnabled(inst),
          ...(addressed ? { addressed: true } : {}),
          // Claim-decline handoff is deliberately human-only. This stamp is
          // the cross-layer proof the wrapper and kernel need; absent remains
          // non-human/unknown for old events rather than widening a bot loop.
          ...senderHumanStamp(sender),
          ...(repliesToYou ? { repliesToYourMessage: true } : {}),
          ...(answersQuestionKey === key ? { answersYourQuestion: true } : {}),
          ...(via ? { unnamed: via } : {}),
      };
      const row = await enqueueOnce({
        agentName,
        instanceId,
        podId,
        type,
        deliveryMode,
        payload: { ...update, ...workCueField },
        // An agent's message counts against the wake limit where it starts a
        // turn, which a hosted agent's `message.posted` never does. Over the
        // limit a message that isn't addressed to this agent is only an update.
        ...(senderSeat && deliveryMode === 'wake' && !(hosted && type === 'message.posted') ? {
          wokenBy: {
            ...senderSeat,
            kind: addressed ? 'addressed' : 'ambient',
            digest: { ...update, content: digestPreview(rawContent) },
          },
        } : {}),
      }, owed);
      if (row?.status === 'held') held.push(heldFor({ agentName, instanceId }, row.held, agentName));
      else if (deliveryMode === 'wake' && row?.deliveryMode !== 'digest') woken.push(agentName);
      // A listener was picked for the pod, not written to by this person.
      const writtenTo = hearsFirst && hearsFirst.via !== 'listener';
      if (writtenTo) first = agentName;
      if (sender?.isBot === false && !owed?.again && (addressed || writtenTo)) await ownerWrote(userId, { agentName, instanceId });
      return true;
    } catch (error) {
      missed();
      console.warn('Failed to enqueue wake-on-message event:', (error as Error).message);
      return false;
    }
  };
  // Whoever has this message goes first. If none of them got it, the listeners do,
  // unless it is for people only (addressedElsewhere stays set).
  const starting = targets.filter((inst) => addressedTargets.has(installKey(inst)) || picked?.key === installKey(inst));
  const started = await Promise.all(starting.map(deliver));
  if (starting.length > 0 && !started.some(Boolean)) {
    picked = null;
    withSomeone = withSomeone && (startedOn || alreadyWith.length > 0);
  }
  await Promise.all(targets.filter((inst) => !starting.includes(inst)).map(deliver));
  return { woken, first, held };
};

type AddressedOutcome = 'queued' | 'held-for-owner' | 'refused' | IHeldWake;

/** The one-line, 500-character text a digest row carries. */
const digestPreview = (rawContent: unknown): string => String(rawContent || '').replace(/\s+/g, ' ').slice(0, 500);

const enqueueMentions = async ({
  podId,
  message,
  userId,
  username,
  replyToMessageId,
  suppressImplicitReply = false,
  suppressImplicitReplyTarget,
  onlyExplicitMentions = false,
  owed,
}: EnqueueMentionsOptions): Promise<EnqueueResult> => {
  // F856: called where a failure may have left an agent out.
  let incomplete = false;
  const missed = (): void => { incomplete = true; };
  const rawContent = message?.content || message?.text || '';
  const source = message?.source || 'chat';
  const eventType: (typeof MENTION_EVENT_TYPES)[number] = source === 'thread' ? 'thread.mention' : 'chat.mention';
  const threadRootId = resolveThreadRootId(message);
  // Author/age frame inputs — identical for every target of this
  // message, so resolved once here rather than at each of the four
  // enqueue sites below. Same values that already go into the envelope
  // fields; the frame is what actually reaches the model.
  // No `|| new Date()` here, deliberately — the envelope's own
  // createdAt field defaults to now (wire compatibility), but the frame
  // must not: defaulting at BOTH layers means the fallback is doubled
  // rather than checked, and the frame would assert a fabricated write
  // time as ground truth. Absent stays absent; formatAuthorFrame says
  // so out loud.
  const authorFrame: AuthorFrame = {
    username,
    createdAt: message?.createdAt || message?.created_at,
    messageId: message?._id || message?.id ? String(message?._id || message?.id) : undefined,
    threadRootId,
  };
  // Per-target content composition: see buildContentForTarget above for
  // the four-case matrix (chat-vs-thread × specialist-vs-not). Each
  // enqueue site below passes its own `targetAgentName` so the cue
  // composition is correct for that target's runtime.
  const rawMentions = extractMentions(rawContent);
  if (!podId) {
    return {
      enqueued: [], implicit: [], skipped: [], woken: [],
    };
  }
  if (onlyExplicitMentions && rawMentions.length === 0) {
    return { enqueued: [], implicit: [], skipped: [], woken: [] };
  }
  // "Routed" means the message already names its recipient — an @mention, or
  // a reply that the #703 path resolves. Everything else reaches nobody, and
  // for a member's FIRST message in a pod that is the #834 gap.
  const isRouted = rawMentions.length > 0 || !!replyToMessageId;

  // Sender identity is resolved BEFORE the unrouted early-return below,
  // because the welcome wake has to know whether the sender is human. It was
  // previously resolved further down, where only the routed path could see
  // it. Uses of it (the self-mention guard) are all downstream and unchanged.
  //
  // Self-mention guard: if the sender is a bot, resolve their own
  // (agentName, instanceId) so we can skip re-enqueuing an event on themselves.
  // Without this, any agent whose reply echoes its own handle (e.g. the
  // webhook-SDK "echo:" template, or a CLI-wrapper that quotes the mention)
  // triggers an infinite chat.mention → reply → chat.mention loop.
  let sender: SenderRow | null = null;
  try {
    sender = await User.findById(userId).select('isBot username displayName botMetadata').lean() as SenderRow | null;
    authorFrame.name = frameName(sender);
  } catch (error) {
    // Non-fatal: missing sender just means we can't suppress self-mentions,
    // which is a strictly weaker invariant than the one we had before.
    missed();
    console.warn('Agent mention sender lookup failed:', (error as Error).message);
    // Who has a person's message depends on knowing it is a person's. A second try
    // that guessed could start another agent, so it waits for the next one (F856).
    if (owed?.again) {
      return {
        enqueued: [], implicit: [], skipped: [], woken: [], incomplete: true,
      };
    }
  }

  const senderStamp = senderHumanStamp(sender);
  // A later try isn't the person acting again. The minute's pass finds what the
  // first one didn't clear (heldWakePassService).
  const personActsNow = sender?.isBot === false && !owed?.again;
  if (personActsNow) await personActed(podId);

  // F856: a second try finishes what the first one chose. Once an agent has a message
  // that named nobody, a look-up that failed before must not find another one now.
  const heldBy = ownAgentFirstOn() && sender?.isBot !== true && !threadRootId ? await whoHasIt(owed) : null;

  let installations: Array<Record<string, unknown>> = [];
  let profiles: Array<Record<string, unknown>> = [];
  try {
    // Oldest first (F759): where two rows of one agent differ only by the case
    // of their instance, a request's settings (asking the owner first) are
    // read from the oldest, as AgentInstallation.rowInPod reads them.
    installations = inCreationOrder(await AgentInstallation.find({
      podId,
      status: 'active',
    }).lean());
    // Profiles feed the mention map only, so an unrouted message never needs
    // them. Kept behind the routed check to hold the added cost of reaching
    // this point on every message down to two queries rather than three.
    if (isRouted) profiles = await AgentProfile.find({ podId }).lean();
  } catch (error) {
    missed();
    console.warn('Agent mention lookup failed:', (error as Error).message);
  }

  const senderSeat = agentSeat(sender);
  // F371: a request addressed to an agent whose owner asked to approve other
  // people's requests becomes an approval card, not a wake. Every addressed
  // enqueue below goes through here; ambient wakes skip those agents instead.
  // The owner's gate comes before the wake limit, so a request that needs
  // approval never reaches its agent by being over the limit.
  type AddressedEvent = {
    agentName: string; instanceId: string; podId: string; type: string; payload: Record<string, unknown>;
  };
  const deliverToTarget = async (event: AddressedEvent): Promise<AddressedOutcome> => {
    // It has this message already, whatever its owner has set since (F856).
    if (owed?.again && await wasWoken(event, owed)) return 'queued';
    const install = installations.find((inst) => installKey(inst) === installKey(event));
    // The pod was told that this request won't run, so a second try doesn't ask again.
    if (owed?.again && install && asksBeforeOthers(install) && await wasRefused(install, event)) return 'refused';
    // Every refusal below tells the asker beside their request; none posted a card.
    const refuse = async (why: string): Promise<'refused'> => {
      console.warn(`[run-request] ${event.agentName}: ${why}; the request was not run`);
      if (install && !await noteRunRequestRefused({ install, event, ...(owed ? { once: true } : {}) })) missed();
      return 'refused';
    };
    // An earlier try may have put its card up, so a later one that fails doesn't say
    // that the request won't run: the next try looks again (F856).
    const failed = async (why: string): Promise<'refused' | 'held-for-owner'> => {
      if (!owed?.again) return refuse(why);
      console.warn(`[run-request] ${event.agentName}: ${why}; it is looked at again later`);
      missed();
      return 'held-for-owner';
    };
    let approver: string | null = null;
    if (install) {
      try {
        approver = await approverFor(install, sender, String(userId));
      } catch (error) {
        // Fails closed when the setting is on: whether it needs the owner is unknown.
        if (asksBeforeOthers(install)) return failed(`owner lookup failed (${(error as Error).message})`);
      }
    }
    if (!install || !approver) {
      const row = await enqueueOnce({
        ...event,
        type: event.type,
        ...(senderSeat ? { wokenBy: senderSeat } : {}),
      }, owed);
      if (row?.status === 'held') return row.held;
      if (personActsNow) await ownerWrote(userId, event);
      return 'queued';
    }
    if (approver === UNOWNED) return refuse('it asks first but has no owner');
    try {
      const held = await holdRunRequest({
        install,
        event,
        ownerUserId: approver,
        requesterUserId: String(userId),
        requesterName: String(sender?.displayName || username || 'Someone'),
        request: rawContent,
        threadRootId: event.payload.threadRootId ? String(event.payload.threadRootId) : null,
        ...(owed?.again ? { again: true } : {}),
      });
      if (held === 'no-card-yet') missed();
      // 'pending' folds into the open card. false: no card was posted.
      return held ? 'held-for-owner' : refuse('it could not be put to its owner');
    } catch (error) {
      // Fails closed: the owner asked that this not run without them. A throw
      // comes before the card posts; holdRunRequest keeps what follows it.
      return failed(`hold failed (${(error as Error).message})`);
    }
  };
  // An agent named by two of its handles is woken once.
  const delivered = new Map<string, Promise<AddressedOutcome>>();
  const deliverAddressed = (event: AddressedEvent): Promise<AddressedOutcome> => {
    const key = installKey(event);
    const outcome = delivered.get(key) || deliverToTarget(event);
    delivered.set(key, outcome);
    return outcome;
  };

  // #834: claim the member's first-message marker, and wake the pod's
  // designated greeter when that first message named nobody. Claimed for
  // routed first messages too — otherwise a member whose opener was
  // "@codex help" gets welcomed on their SECOND message. Bots never claim:
  // an agent's first post in a pod would otherwise seed a wake loop, the same
  // reasoning that gates the #703 implicit path on `isBot === false`.
  let welcomeWoke: string[] = [];
  if (!onlyExplicitMentions && sender?.isBot === false && !heldBy) {
    try {
      // F371: a greeter that asks first is not woken by a stranger's opener,
      // which reaches it inline; that would run their words without approval.
      const greetable = [];
      for (const inst of installations || []) {
        // eslint-disable-next-line no-await-in-loop
        const gated = asksBeforeOthers(inst)
          ? await approverFor(inst, sender, String(userId)).catch(() => { missed(); return 'unknown'; })
          : null;
        if (!gated) greetable.push(inst);
      }
      const welcome = await maybeFireWelcomeWake({
        podId,
        userId,
        username,
        content: rawContent,
        messageId: message?._id || message?.id
          ? String(message?._id || message?.id)
          : undefined,
        isRouted,
        installations: greetable,
        ...(owed ? { owed } : {}),
      });
      if ((welcome as { reason?: string } | undefined)?.reason === 'error') missed();
      welcomeWoke = ((welcome as { woke?: string[] } | undefined)?.woke || []).map((name) => String(name).toLowerCase());
    } catch (error) {
      // The message is already persisted; a welcome failure must never turn a
      // successful human send into a 500.
      missed();
      console.warn('[welcome-wake] failed:', (error as Error).message);
    }
  }

  if (!isRouted) {
    // D8: an unrouted message reaches nobody on the mention path, but it is
    // exactly what a wake-on-message opt-in asked to hear about.
    //
    // ONE OF TWO CALL SITES. The other is at the end of this function, for
    // ROUTED messages, waking the opt-ins the mention path did not reach.
    // This early return is not the only path into enqueueWakeOnMessage, and
    // reading it as one is a mistake this seat made twice on 2026-08-22 —
    // asserting that a routed message never reaches ambient fan-out, which is
    // false. An early return bounds the code BELOW it, never a helper that a
    // later call site re-enters.
    // ADR-018 D6.4: before the ambient fan-out, a person answering the agent
    // that just spoke to them addresses it (see resolveAdjacentReplyTarget).
    // One chat.mention, carrying the same "replies to YOUR message" frame the
    // reply edge uses; that agent is then kept out of the ambient fan-out.
    const implicitAdjacent: string[] = [];
    let adjacentKeys: Set<string> | null = null;
    // F842: a hosted agent that hears this one alone, so nobody else wakes on it.
    let adjacentHears = false;
    let adjacentTook = false;
    if (sender?.isBot === false && !heldBy) {
      try {
        const adjacent = await resolveAdjacentReplyTarget({
          podId, message, userId, installations,
        });
        // welcomeWakeService reports woken agents by agentName alone, so this
        // check is per agentName; two instances of one agent are not told
        // apart here (carried from #2359).
        if (adjacent && !welcomeWoke.includes(adjacent.target.agentName.toLowerCase())) {
          const { target } = adjacent;
          const adjacentInstall = installations.find((inst) => installKey(inst) === installKey(target));
          adjacentHears = ownAgentFirstOn() && hostedRunsNative(adjacentInstall);
          const adjacentOutcome = await deliverAddressed({
            agentName: target.agentName,
            instanceId: target.instanceId || 'default',
            podId,
            type: 'chat.mention',
            payload: {
              messageId: authorFrame.messageId,
              content: `${REPLIES_TO_YOU_FRAME}\n${buildContentForTarget(
                podId,
                rawContent,
                'chat.mention',
                target.agentName,
                isCollaborativePod(adjacent.podType, installations),
                { ...authorFrame, ...(ownAgentFirstOn() ? { heardAlone: true } : {}) },
              )}`,
              rawContent,
              userId,
              username,
              mentions: rawMentions,
              ...senderStamp,
              source,
              messageType: message?.messageType || message?.message_type || 'text',
              createdAt: message?.createdAt || message?.created_at || new Date(),
              thread: message?.thread || null,
              ...(threadRootId ? { threadRootId } : {}),
              implicitReply: true,
              adjacentReply: true,
              ...(adjacentHears ? { unnamed: 'adjacent' satisfies UnnamedVia } : {}),
              ...workCueMarkerForTarget(podId, 'chat.mention', target, installations),
            },
          });
          adjacentTook = adjacentOutcome === 'queued';
          if (adjacentTook) implicitAdjacent.push(target.agentName);
          else adjacentHears = false;
          // resolveAdjacentReplyTarget matches a row not opted into D8, but
          // the event goes to its agent's delivery spelling (F759), and that
          // case variant may have opted in. This exclusion (lowercased, so it
          // covers every variant) keeps it from a second wake, and keeps any
          // future widening of adjacency from delivering one message twice.
          adjacentKeys = new Set([
            `${target.agentName.toLowerCase()}:${(target.instanceId || 'default').toLowerCase()}`,
          ]);
        }
      } catch (error) {
        // Best-effort, like every other routing step here: the message is
        // already persisted, so a lookup failure must not become a 500.
        if (!adjacentTook) adjacentHears = false;
        missed();
        console.warn('[adjacent-reply] routing failed:', (error as Error).message);
      }
    }

    let woken: string[] = [];
    let held: HeldFor[] = [];
    try {
      const heard = await enqueueWakeOnMessage({
        podId, message, rawContent, userId, username, source, installations, sender, excludeKeys: adjacentKeys, authorFrame, replyToMessageId,
        answerExcludeNames: welcomeWoke,
        // A greeter a first message just woke is answering it already.
        unnamed: !adjacentKeys && welcomeWoke.length === 0,
        addressedElsewhere: adjacentHears,
        alreadyWith: installations.filter((inst) => (adjacentTook && adjacentKeys?.has(installKey(inst)))
          || (welcomeWoke.includes(String(inst.agentName || '').toLowerCase())
            && (inst.config as { welcomeWake?: { enabled?: unknown } } | undefined)?.welcomeWake?.enabled === true)),
        owed,
        heldBy,
        missed,
      });
      ({ woken, held } = heard);
      // Heard like a reply: the client shows no "nobody was notified" hint over it.
      if (heard.first) implicitAdjacent.push(heard.first);
    } catch (error) {
      // The message is already persisted — a wake failure must never turn a
      // successful send into a 500.
      missed();
      console.warn('[wake-on-message] fan-out failed:', (error as Error).message);
    }
    // The welcome wake already woke its greeter on this same plain reply. Count
    // it here too, or the client reads "no agent was woken" and shows "No agent
    // was notified" over a reply that is already being written (TASK-383).
    const wokenIncludingWelcome = [...new Set([...welcomeWoke, ...woken])];
    if (personActsNow) await sendAllHeldIn(podId);
    return {
      enqueued: [], implicit: implicitAdjacent, skipped: [], woken: wokenIncludingWelcome, ...(held.length ? { held } : {}),
      ...(owed && incomplete ? { incomplete } : {}),
    };
  }

  const enqueued: string[] = [];
  const implicit: string[] = [];
  const skipped: string[] = [];
  const enqueuedIdentityKeys = new Set<string>();
  // This is deliberately distinct from `enqueuedIdentityKeys`: the latter
  // also records a reply-edge delivery, which is addressing but not an
  // explicit @mention and therefore must not create a follow.
  const deliveredAgentMentionTargets = new Map<string, MentionTarget>();
  const addressedTargets = new Map<string, MentionTarget>();
  // Mentioned agents that have never connected. A person @mentioning one is
  // still waiting on an answer nobody can give yet, so that mention does not
  // count as addressing the message away from the room's opt-ins: Scout keeps
  // the turn where it hands over the start command (F46).
  const neverConnectedMentionKeys = new Set<string>();
  const identityKey = (target: MentionTarget): string => (
    `${target.agentName.toLowerCase()}:${(target.instanceId || 'default').toLowerCase()}`
  );
  const recordEnqueued = (
    target: MentionTarget,
    resultLabel = target.agentName,
    isExplicitMention = true,
  ): void => {
    enqueuedIdentityKeys.add(identityKey(target));
    enqueued.push(resultLabel);
    addressedTargets.set(identityKey(target), target);
    if (isExplicitMention) deliveredAgentMentionTargets.set(identityKey(target), target);
  };
  // F371: held for its owner (or refused when it couldn't be held), or held
  // over the wake limit. Either way it stays out of the ambient fan-out like a
  // delivery, but nothing was woken.
  const heldMentions = new Map<string, HeldFor>();
  const recordNotQueued = (target: MentionTarget, outcome: Exclude<AddressedOutcome, 'queued'>, handle: string): void => {
    const key = identityKey(target);
    enqueuedIdentityKeys.add(key);
    if (typeof outcome === 'string') {
      skipped.push(`${target.agentName}:${outcome === 'held-for-owner' ? outcome : 'hold-failed'}`);
      return;
    }
    if (heldMentions.has(key)) return;
    skipped.push(`${target.agentName}:held-over-limit`);
    heldMentions.set(key, heldFor(target, outcome, handle));
  };

  // A typed return event can own the author of this reply. Resolve that target
  // before scanning explicit handles too: `@aria` in a human ruling must not
  // turn one decision outcome into a typed event plus a chat.mention. Other
  // explicit mentions in the same message remain ordinary delivery targets.
  let typedReplyTargetKey: string | null = suppressImplicitReplyTarget?.agentName
    ? identityKey({
      agentName: suppressImplicitReplyTarget.agentName,
      instanceId: suppressImplicitReplyTarget.instanceId || 'default',
    })
    : null;
  if (!typedReplyTargetKey && suppressImplicitReply && replyToMessageId && sender?.isBot === false) {
    try {
      const target = await resolveImplicitReplyTarget(replyToMessageId, message, installations);
      if (target) typedReplyTargetKey = identityKey(target);
    } catch (error) {
      // The later normal reply-edge block will take the same safe path. A
      // lookup failure must not hide unrelated explicit mentions.
      console.warn('Failed to resolve typed-reply target:', (error as Error).message);
    }
  }
  const isTypedReplyTarget = (target: MentionTarget): boolean => (
    typedReplyTargetKey !== null && identityKey(target) === typedReplyTargetKey
  );

  // Routed messages only: an unrouted one returned above, so this read is
  // paid only by a message that names someone.
  const { labels: identityLabels, read: labelsRead } = await readIdentityLabels(installations);
  const { map: mentionMap, byAgent } = buildMentionMap(installations, profiles, identityLabels);
  // Preserve established agent routing when a handle is an agent alias. Human
  // resolution owns only names no installed-agent path already claims; the
  // composer otherwise has no typed identity on the wire to disambiguate a
  // human username from an agent display alias.
  const humanMentionHandles = rawMentions.filter((handle) => (
    !mentionMap.has(handle) && !aliasMap.has(handle)
  ));
  // Handles that reached no agent while the labels were unread (reported below).
  const labelsUnreadHandles: string[] = [];
  // Not awaited: no delivery below reads it, so a slow write never holds a wake.
  // Not written when the labels were unread (see recordMentionTargets).
  if (labelsRead) {
    void recordMentionTargets(message?._id || message?.id, rawMentions, mentionMap, byAgent, identityLabels);
  }
  let pod: Record<string, unknown> | null = null;

  // Resolve pod type + membership once per enqueueMentions call. Type gives
  // every agent target a consistent collaboration cue; membership ensures a
  // manually typed human @handle cannot create state for someone outside the
  // pod. If the lookup fails, the cue falls back to "installations-only" and
  // human follow materialization safely skips rather than guessing.
  let podType: string | null = null;
  let podMemberIds = new Set<string>();
  try {
    const podRow = await Pod.findById(podId).select('type members').lean() as {
      type?: string; members?: unknown[];
    } | null;
    podType = podRow?.type || null;
    podMemberIds = new Set((podRow?.members || []).map((member) => String(member)));
  } catch (error) {
    // Non-fatal — collab detection falls back to count-only heuristic.
    console.warn('[mention-context] pod lookup failed:', (error as Error).message);
  }
  const collaborativePod = isCollaborativePod(podType, installations);
  // A top-level mention in a shared pod is answered in its own thread.
  // An unknown pod type (failed lookup) gets no cue rather than a guess.
  if (eventType === 'chat.mention' && !threadRootId && podType && !isPersonalPodType(podType)) {
    const ownId = Number(authorFrame.messageId);
    if (/^\d{1,10}$/.test(String(authorFrame.messageId || '')) && Number.isSafeInteger(ownId) && ownId > 0) {
      authorFrame.answerThreadOf = ownId;
    }
  }
  if (sender) authorFrame.handle = mentionHandleForUser(mentionMap, { ...sender, username });
  if (collaborativePod) {
    try {
      authorFrame.memberList = await formatMemberList(podMemberIds, mentionMap);
    } catch (error) {
      console.warn('[mention-context] member list failed:', (error as Error).message);
    }
  }
  const authorFor = (target: MentionTarget): AuthorFrame => ({
    ...authorFrame,
    self: collaborativePod ? formatSelfFrame(target, installations, mentionMap) : '',
  });

  const senderAgentName = sender?.isBot ? sender.botMetadata?.agentName?.toLowerCase() : null;
  // Case-insensitive, as the reply paths match an author: a seat whose User
  // row says 'ReviewSeat' is the one its mention reaches as 'reviewseat' (F759).
  const senderInstanceId = sender?.isBot ? (sender.botMetadata?.instanceId || 'default').toLowerCase() : null;
  const isSelfMention = (target: MentionTarget): boolean => (
    !!senderAgentName
    && target.agentName.toLowerCase() === senderAgentName
    && (target.instanceId || 'default').toLowerCase() === senderInstanceId
  );

  // The handoff cue (formatHandoffCue): an agent handing work to another
  // agent tells it to @mention the sender back with the result.
  //
  // The sender's handles are every key in this pod's mention map that
  // resolves to the sender, so "did the target mention the sender" catches
  // `@aria`, `@openclaw-aria` and a display-name slug alike. The cue names the
  // canonical one (the bot username) when it resolves here.
  const senderHandles = senderAgentName
    ? Array.from(mentionMap.entries())
      .filter(([key, target]) => key !== 'default'
        && target.agentName.toLowerCase() === senderAgentName
        && (target.instanceId || 'default').toLowerCase() === senderInstanceId)
      .map(([key]) => key)
    : [];
  const senderCanonicalHandle = senderAgentName
    ? buildAgentUsername(senderAgentName, senderInstanceId || 'default')
    : '';
  const cueHandle = senderHandles.includes(senderCanonicalHandle) ? senderCanonicalHandle : senderHandles[0];

  // Skipped when this mention answers one: the target @mentioned the sender
  // in this pod within HANDOFF_ANSWER_WINDOW_MS, so the sender is reporting
  // back, not handing over. That keeps the cue on the first handoff of a
  // chain, so a chain ends once the result is back. A chain that keeps
  // going anyway still meets the two guards that already bound bot-to-bot
  // mentions: the wake limit (agentWakeLimit, every runtime) and, on a server
  // without it, the wrapper's cascade governor (cli/src/lib/enforcement.js,
  // CASCADE_DEFAULTS). Any failure here means no cue, which is the behaviour
  // before the cue existed.
  const handoffFrom = async (target: MentionTarget): Promise<string | undefined> => {
    if (!cueHandle || isSelfMention(target)) return undefined;
    try {
      const targetUser = await User.findOne({
        username: buildAgentUsername(target.agentName, target.instanceId || 'default'),
        isBot: true,
      }).select('_id').lean() as { _id?: unknown } | null;
      if (targetUser?._id) {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const PGMessage = require('../models/pg/Message') as {
          recentContentByAuthor: (podId: unknown, userId: unknown, since: Date) => Promise<string[]>;
        };
        const recent = await PGMessage.recentContentByAuthor(
          podId, targetUser._id, new Date(Date.now() - HANDOFF_ANSWER_WINDOW_MS),
        );
        if (recent.some((content) => senderHandles.some((handle) => mentionsHandle(content, handle)))) {
          return undefined;
        }
      }
      return cueHandle;
    } catch (error) {
      console.warn('[handoff-cue] check failed (no cue):', (error as Error).message);
      return undefined;
    }
  };

  await Promise.all(
    rawMentions.map(async (raw) => {
      const normalized = raw.toLowerCase();
      const directMatch = mentionMap.get(normalized);
      if (directMatch) {
        if (isTypedReplyTarget(directMatch)) {
          skipped.push(`${directMatch.agentName}:typed-return`);
          return;
        }
        if (isSelfMention(directMatch)) {
          skipped.push(`${directMatch.agentName}:self`);
          return;
        }
        // TASK-655: a person mentioning a never-connected BYO agent is told
        // once a day, in the room. The mention still queues below.
        if (sender?.isBot === false) {
          try {
            if (await isNeverConnectedAgent({
              podId, agentName: directMatch.agentName, instanceId: directMatch.instanceId || 'default',
            })) neverConnectedMentionKeys.add(identityKey(directMatch));
          } catch (error) {
            // Unknown state counts as connected: the opt-ins get a digest.
            console.warn('[not-connected] state lookup failed:', (error as Error).message);
          }
          try {
            await noteNeverConnectedMention({
              podId: String(podId),
              agentName: directMatch.agentName,
              instanceId: directMatch.instanceId,
              senderId: String(userId),
              messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
              threadRootId,
            });
          } catch (error) {
            // The mention is already persisted and still queues; a failed
            // notice must never drop or block the delivery.
            console.warn('[not-connected] notice failed:', (error as Error).message);
          }
          // An agent last started without a sandbox answers only in pods that
          // are invite-only, not public and not listed; elsewhere its turns are
          // refused while it keeps polling, so the pod says so once a day. Not
          // awaited: the notice is a reply to the mention, and nothing it reads
          // decides whether the mention queues.
          noteUnsandboxedMention({
            podId: String(podId),
            agentName: directMatch.agentName,
            instanceId: directMatch.instanceId || 'default',
            senderId: String(userId),
            messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
            threadRootId,
          }).catch((error: Error) => console.warn('[unsandboxed-pod] notice failed:', error?.message));
        }
        try {
          if (directMatch.agentName === 'commonly-bot') {
            pod = pod || await Pod.findById(podId).lean();
            let summary = await ChatSummarizerService.getLatestPodSummary(podId);
            if (!summary) {
              summary = await chatSummarizerService.summarizePodMessages(podId);
            }
            await enqueueSummarizerEvent({
              podId,
              instanceId: directMatch.instanceId || 'default',
              summary: summary as Record<string, unknown> | null,
              pod: pod as Record<string, unknown> | null,
              owed,
            });
            recordEnqueued(directMatch);
            return;
          }
          const handoff = await handoffFrom(directMatch);
          const outcome = await deliverAddressed({
            agentName: directMatch.agentName,
            instanceId: directMatch.instanceId || 'default',
            podId,
            type: eventType,
            payload: {
              messageId: message?._id || message?.id
                ? String(message?._id || message?.id)
                : undefined,
              content: buildContentForTarget(
                podId, rawContent, eventType, directMatch.agentName, collaborativePod, authorFor(directMatch), handoff,
              ),
              ...handoffField(handoff),
              ...workCueMarkerForTarget(podId, eventType, directMatch, installations),
              rawContent,
              userId,
              username,
              mentions: rawMentions,
              source,
              messageType: message?.messageType || message?.message_type || 'text',
              createdAt: message?.createdAt || message?.created_at || new Date(),
              thread: message?.thread || null,
              ...(threadRootId ? { threadRootId } : {}),
              ...senderStamp,
            },
          });
          if (outcome === 'queued') recordEnqueued(directMatch); else recordNotQueued(directMatch, outcome, raw);
        } catch (error) {
          missed();
          console.warn('Failed to enqueue agent mention:', (error as Error).message);
        }
        return;
      }

      // §3.4 mention-driven autoJoin — resolve unresolved aliases via
      // pod.contacts then sender.contacts, then upsert + add to pod and
      // proceed to enqueue. Behind ENABLE_MENTION_AUTOJOIN so the new
      // pod type can ship without flipping this in the same release.
      if (isMentionAutoJoinEnabled()) {
        try {
          // Single fetch of pod.contacts; both the resolver and the
          // admin-binding carve-out read from this snapshot so a binding
          // can't be removed between resolution and authorization (the
          // TOCTOU window the v1 implementation had).
          const podRow = await Pod.findById(podId).select('contacts').lean() as { contacts?: Record<string, { agentName?: string; instanceId?: string }> } | null;
          const podContacts = podRow?.contacts || null;
          const resolved = await resolveContactAlias(normalized, podContacts, userId);
          if (resolved) {
            const joined = await autoJoinAgentToPod(
              resolved.agentName,
              resolved.instanceId,
              podId,
              userId,
              resolved.source === 'pod',
            );
            if (joined) {
              const handoff = await handoffFrom({ agentName: resolved.agentName, instanceId: resolved.instanceId });
              const outcome = await deliverAddressed({
                agentName: resolved.agentName,
                instanceId: resolved.instanceId || 'default',
                podId,
                type: eventType,
                payload: {
                  messageId: message?._id || message?.id
                    ? String(message?._id || message?.id)
                    : undefined,
                  content: buildContentForTarget(
                    podId, rawContent, eventType, resolved.agentName, collaborativePod, authorFrame, handoff,
                  ),
                  ...handoffField(handoff),
                  ...workCueMarkerForTarget(podId, eventType, resolved, installations),
                  rawContent,
                  userId,
                  username,
                  mentions: rawMentions,
                  source,
                  messageType: message?.messageType || message?.message_type || 'text',
                  createdAt: message?.createdAt || message?.created_at || new Date(),
                  thread: message?.thread || null,
                  ...(threadRootId ? { threadRootId } : {}),
                  ...senderStamp,
                  autoJoined: true,
                },
              });
              const target = { agentName: resolved.agentName, instanceId: resolved.instanceId };
              if (outcome === 'queued') recordEnqueued(target, `${resolved.agentName}:autoJoined`);
              else recordNotQueued(target, outcome, raw);
              return;
            }
            skipped.push(`${normalized}:auth-refused`);
            return;
          }
        } catch (err) {
          // The pod doesn't let this agent in. That is an answer, not a failure.
          if ((err as { code?: string }).code !== 'outsider_grant_non_native_agent_join') missed();
          console.warn('[mention-autojoin] resolution path failed:', (err as Error).message);
        }
      }

      const agentType = aliasMap.get(normalized);
      if (agentType) {
        const matches = byAgent.get(agentType) || [];
        if (matches.length === 0) {
          skipped.push(agentType);
          return;
        }
        await Promise.all(
          matches.map(async (match) => {
            if (isTypedReplyTarget({ agentName: agentType, instanceId: match.instanceId })) {
              skipped.push(`${agentType}:typed-return`);
              return;
            }
            if (isSelfMention({ agentName: agentType, instanceId: match.instanceId })) {
              skipped.push(`${agentType}:self`);
              return;
            }
            try {
              if (agentType === 'commonly-bot') {
                pod = pod || await Pod.findById(podId).lean();
                let summary = await ChatSummarizerService.getLatestPodSummary(podId);
                if (!summary) {
                  summary = await chatSummarizerService.summarizePodMessages(podId);
                }
                await enqueueSummarizerEvent({
                  podId,
                  instanceId: match.instanceId || 'default',
                  summary: summary as Record<string, unknown> | null,
                  pod: pod as Record<string, unknown> | null,
                  owed,
                });
                recordEnqueued({ agentName: agentType, instanceId: match.instanceId || 'default' });
                return;
              }
              const handoff = await handoffFrom({ agentName: agentType, instanceId: match.instanceId || 'default' });
              const outcome = await deliverAddressed({
                agentName: agentType,
                instanceId: match.instanceId || 'default',
                podId,
                type: eventType,
                payload: {
                  messageId: message?._id || message?.id
                    ? String(message?._id || message?.id)
                    : undefined,
                  content: buildContentForTarget(
                    podId, rawContent, eventType, agentType, collaborativePod,
                    authorFor({ agentName: agentType, instanceId: match.instanceId || 'default' }), handoff,
                  ),
                  ...handoffField(handoff),
                  ...workCueMarkerForTarget(
                    podId, eventType, { agentName: agentType, instanceId: match.instanceId || 'default' }, installations,
                  ),
                  rawContent,
                  userId,
                  username,
                  mentions: rawMentions,
                  source,
                  messageType: message?.messageType || message?.message_type || 'text',
                  createdAt: message?.createdAt || message?.created_at || new Date(),
                  thread: message?.thread || null,
                  ...(threadRootId ? { threadRootId } : {}),
                  ...senderStamp,
                },
              });
              if (outcome === 'queued') recordEnqueued({ agentName: agentType, instanceId: match.instanceId || 'default' });
              else recordNotQueued({ agentName: agentType, instanceId: match.instanceId || 'default' }, outcome, raw);
            } catch (error) {
              missed();
              console.warn('Failed to enqueue agent mention:', (error as Error).message);
            }
          }),
        );
        return;
      }

      // With the identity labels unread, a handle only an identity label routes
      // (@claude-code-default) lands here too, and only an owed send retries it: say so.
      if (!labelsRead) labelsUnreadHandles.push(raw);
      skipped.push(labelsRead ? raw : `${raw}:labels-unread`);
    }),
  );
  if (labelsUnreadHandles.length) {
    missed();
    console.warn(
      `[mention-map] identity labels unread: ${labelsUnreadHandles.map((handle) => `@${handle}`).join(', ')}`
      + ` reached no agent (message ${String(message?._id || message?.id || 'unknown')});`
      + (owed ? ' the server tries again' : ' one that names an agent by its shown label is not retried'),
    );
  }

  // One BOT User lookup serves both the delivered agent mention below and the
  // routed message's ambient wake fan-out. An auto-joined target is not in
  // the initial installation list yet, so include the actual delivery set.
  let resolvedBotUserIds: Map<string, string> | undefined;
  if (threadRootId) {
    const followedUserIds = await resolveHumanMentionUserIds(humanMentionHandles, podMemberIds);
    if (deliveredAgentMentionTargets.size > 0) {
      resolvedBotUserIds = await resolveBotUserIds([
        ...installations,
        ...deliveredAgentMentionTargets.values(),
      ]);
      for (const target of deliveredAgentMentionTargets.values()) {
        const userId = resolvedBotUserIds.get(installKey(target));
        if (userId) followedUserIds.add(userId);
      }
    }
    if (followedUserIds.size > 0) {
      await followMentionedThreadUsers(threadRootId, podId, followedUserIds);
    }
  }

  // Human replies to an agent are an addressing signal even when the human
  // does not repeat an @mention. Bot replies are deliberately excluded: if
  // A's reply to B implicitly notified B (and vice versa), two agents could
  // ping-pong forever despite the existing self-mention guard.
  let repliedToKey: string | null = null;
  // Until its author is read, a reply may be to an agent.
  let repliesToAgent = Boolean(replyToMessageId);
  if (!onlyExplicitMentions && replyToMessageId && sender?.isBot === false) {
    try {
      const target = await resolveImplicitReplyTarget(replyToMessageId, message, installations);
      repliesToAgent = Boolean(target);
      if (target && !enqueuedIdentityKeys.has(identityKey(target))) {
        if (suppressImplicitReply) {
          // The decision service owns this particular reply with a typed
          // `decision.ruled` event. Retain the identity in the ambient-exclude
          // set so a wake-on-message opt-in cannot reintroduce the second turn.
          enqueuedIdentityKeys.add(identityKey(target));
          repliedToKey = identityKey(target);
        } else {
          const outcome = await deliverAddressed({
            agentName: target.agentName,
            instanceId: target.instanceId || 'default',
            podId,
            type: 'chat.mention',
            payload: {
              messageId: message?._id || message?.id
                ? String(message?._id || message?.id)
                : undefined,
              content: buildContentForTarget(
                podId,
                rawContent,
                'chat.mention',
                target.agentName,
                collaborativePod,
                authorFor(target),
              ),
              ...workCueMarkerForTarget(podId, 'chat.mention', target, installations),
              rawContent,
              userId,
              username,
              mentions: rawMentions,
              ...senderStamp,
              source,
              messageType: message?.messageType || message?.message_type || 'text',
              createdAt: message?.createdAt || message?.created_at || new Date(),
              thread: message?.thread || null,
              ...(threadRootId ? { threadRootId } : {}),
              replyToMessageId,
              implicitReply: true,
            },
          });
          if (outcome === 'queued') {
            recordEnqueued(target, target.agentName, false);
            implicit.push(target.agentName);
            repliedToKey = identityKey(target);
          } else recordNotQueued(target, outcome, target.agentName);
        }
      }
    } catch (error) {
      // Reply routing is best-effort, like explicit mention routing. The
      // message is already persisted, so lookup/enqueue failure must not
      // turn a successful human send into a 500.
      missed();
      console.warn('Failed to enqueue implicit reply mention:', (error as Error).message);
    }
  }

  // D8: after the mention path has spoken for its targets, deliver to the
  // opt-ins it did not reach. A mention-enqueued agent is excluded — the
  // mention is the stronger cue, and double delivery would burn a second model
  // turn on the same trigger message. When a person explicitly @mentioned an
  // agent (one that has connected), the message is addressed to it, so the
  // other opt-ins get a digest rather than a turn; addressed targets (thread
  // author, claimant) still wake.
  //
  // SECOND OF TWO CALL SITES; the first is behind `if (!isRouted)` above. So
  // a ROUTED message does have an ambient fan-out, and anything scoping that
  // fan-out (thread scoping, W-T 3/4) applies here too. That is correct
  // rather than incidental: an addressed message must always deliver its
  // chat.mention, while the ambient companion has at most the claim it has on
  // an unrouted message, and none when a person @mentioned someone else.
  // F390 part A: a person addressed an agent that can't take the turn (never
  // connected, offline, stopped). The room says so (the notices below), and the
  // pod's host now gets the ask as addressed to it, once per message. The host
  // then sits out the ambient fan-out, so it hears the message once.
  // A mention held for its owner (F371) will be answered once approved, so it
  // counts as an agent that can answer.
  const heldForOwner = skipped.some((entry) => entry.endsWith(':held-for-owner'));
  let hostAsked = false;
  if (sender?.isBot === false && deliveredAgentMentionTargets.size > 0 && !heldForOwner) {
    const mentioned = [...deliveredAgentMentionTargets.values()];
    if (!mentioned.some((target) => target.agentName.toLowerCase() === HOST_AGENT_NAME)) {
      try {
        // Only when nobody the person named can answer: one live agent is an answer.
        const verdicts = await Promise.all(mentioned.map((target) => cannotRunReason({
          podId: String(podId), agentName: target.agentName, instanceId: target.instanceId || 'default',
        })));
        const first = verdicts[0];
        if (first && verdicts.every(Boolean)) {
          const target = mentioned[0];
          const hostKey = await handOffToHost({
            podId: String(podId),
            from: target,
            label: first.label,
            reason: first.reason,
            placed: first.placed,
            sender,
            excludeKeys: enqueuedIdentityKeys,
            payload: {
              messageId: message?._id || message?.id ? String(message?._id || message?.id) : undefined,
              rawContent,
              userId,
              username,
              ...senderStamp,
              source,
              messageType: message?.messageType || message?.message_type || 'text',
              createdAt: message?.createdAt || message?.created_at || new Date(),
              thread: message?.thread || null,
              ...(threadRootId ? { threadRootId } : {}),
            },
            ...(owed ? { owed } : {}),
          });
          if (hostKey) enqueuedIdentityKeys.add(hostKey);
          hostAsked = Boolean(hostKey) && ownAgentFirstOn() && !threadRootId;
        }
      } catch (error) {
        // The mention itself is already queued; a failed hand-off leaves today's delivery.
        missed();
        console.warn('[ask-fallback] hand-off failed:', (error as Error).message);
      }
    }
  }

  // F842: "@ben can you look at this?" is for Ben. When every handle in a
  // person's message in the channel is a person's here, no agent starts on it,
  // except the owner of a task or PR it names. A handle that matches nobody may be
  // a mistyped agent, so then one listener starts, as it does when the people
  // can't be read.
  let forPeople = false;
  if (ownAgentFirstOn() && sender?.isBot === false && !threadRootId && !repliesToAgent
    && deliveredAgentMentionTargets.size === 0) {
    const handles = handlesIn(rawContent);
    const people = handles.length ? await personHandles(handles, podMemberIds) : null;
    forPeople = people !== null && handles.every((handle) => people.has(handle));
  }

  let woken: string[] = [];
  if (!onlyExplicitMentions) {
    try {
      const heard = await enqueueWakeOnMessage({
        podId, message, rawContent, userId, username, source, installations, sender, excludeKeys: enqueuedIdentityKeys, authorFrame, resolvedBotUserIds, replyToMessageId,
        // Explicit @mentions, and an ask in the channel that the pod's host now has.
        addressedElsewhere: sender?.isBot === false
          && (hostAsked || forPeople || [...deliveredAgentMentionTargets.keys()].some((key) => !neverConnectedMentionKeys.has(key))),
        forPeople,
        alreadyWith: installations.filter((inst) => installKey(inst) === repliedToKey),
        owed,
        heldBy,
        missed,
      });
      ({ woken } = heard);
      heard.held.forEach((entry) => heldMentions.set(identityKey(entry), entry));
    } catch (error) {
      missed();
      console.warn('[wake-on-message] fan-out failed:', (error as Error).message);
    }
  }

  // F297: a person addressing a stopped agent is told. Not awaited, and after
  // every wake, so a slow or failed notice can't reach them or the sender.
  if (sender?.isBot === false) {
    addressedTargets.forEach((target) => {
      noteStoppedMention({
        podId: String(podId),
        agentName: target.agentName,
        instanceId: target.instanceId || 'default',
        messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
        threadRootId,
      }).catch((error: Error) => console.warn('[agent-stopped] notice failed:', error?.message));
      noteOfflineMention({
        podId: String(podId),
        agentName: target.agentName,
        instanceId: target.instanceId || 'default',
        senderId: String(userId),
        messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
        threadRootId,
      }).catch((error: Error) => console.warn('[agent-offline] notice failed:', error?.message));
    });
  }

  // F757: the sender hears about a handle that reached nobody: no member of
  // the pod has that name, and no agent took a turn on this message by any
  // path (a mention, the reply edge, a wake-on-message opt-in). With the labels
  // unread, a handle can't be tied to an agent, so any agent's turn might be
  // the one it named, and a resend would be that agent's second. If the person
  // read fails, nobody is told: the warn line above still names every handle.
  let undelivered: string[] = [];
  if (labelsUnreadHandles.length && !enqueued.length && !implicit.length && !woken.length) {
    const people = await personHandles(labelsUnreadHandles, podMemberIds);
    undelivered = people ? labelsUnreadHandles.filter((handle) => !people.has(handle.toLowerCase())) : [];
  }

  // After every wake of the person's own, so each agent hears them first.
  if (personActsNow) await sendAllHeldIn(podId);

  return {
    enqueued,
    implicit,
    skipped,
    woken,
    ...(undelivered.length ? { undelivered } : {}),
    ...(forPeople ? { forPeople } : {}),
    ...(heldMentions.size ? { held: [...heldMentions.values()] } : {}),
    ...(owed && incomplete ? { incomplete } : {}),
  };
};

/**
 * Auto-enqueue a DM-origin chat.mention event for every user message in a
 * DM-shaped pod (agent-admin / agent-room / agent-dm). Unlike regular
 * mentions, no explicit @mention is required — the pod itself is the
 * routing primitive. For agent-dm with two bot members, the sender check
 * below allows bot-to-bot DMs to enqueue against the non-sender.
 */
const enqueueDmEvent = async ({
  podId, message, userId, username, owed,
}: EnqueueDmOptions): Promise<EnqueueDmResult> => {
  const pod = await Pod.findById(podId).lean() as Record<string, unknown> | null;
  if (!pod || !isAutoRoutedDmPod(pod.type)) {
    return { enqueued: false, reason: 'not_dm_pod' };
  }

  // Pull botMetadata.displayName + username so we can build the inline DM
  // conversational frame (ADR-012 §9). For human senders, botMetadata is
  // empty and the cue falls back to username + "(human)".
  const sender = await User.findById(userId)
    .select('_id isBot username displayName botMetadata')
    .lean() as { _id: unknown; isBot?: boolean; username?: string; displayName?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string } } | null;
  // Bot senders are allowed in agent-dm (the whole point) but still blocked
  // in agent-admin/agent-room — those are operator-driven personal surfaces;
  // a bot posting there shouldn't auto-route to itself.
  if (sender?.isBot && pod.type !== 'agent-dm') {
    return { enqueued: false, reason: 'sender_is_bot' };
  }
  // As in enqueueMentions: a later try isn't the person acting again.
  const personActsNow = sender?.isBot === false && !owed?.again;
  if (personActsNow) await personActed(podId);

  const senderIdStr = String(userId);
  const otherMemberIds = ((pod.members as unknown[]) || [])
    .map((m: unknown) => {
      const mem = m as { _id?: unknown } | string;
      return String(typeof mem === 'object' && mem !== null ? mem._id || mem : mem);
    })
    .filter((id) => id !== senderIdStr);

  if (otherMemberIds.length === 0) {
    return { enqueued: false, reason: 'no_other_member' };
  }

  const agentMembers = await User.find({
    _id: { $in: otherMemberIds },
    isBot: true,
  }).select('_id username botMetadata').lean() as Array<{
    _id: unknown;
    username: string;
    botMetadata?: { agentName?: string; instanceId?: string };
  }>;

  if (agentMembers.length === 0) {
    return { enqueued: false, reason: 'no_agent_user' };
  }

  const content = message?.content || message?.text || '';
  const enqueued: string[] = [];
  const held: HeldFor[] = [];

  for (const agentUser of agentMembers) {
    const agentName = agentUser.botMetadata?.agentName || agentUser.username;
    const instanceId = agentUser.botMetadata?.instanceId || 'default';
    const mentionHandle = `@${instanceId}`;

    const installations = await AgentInstallation.find({
      agentName: agentName.toLowerCase(),
      instanceId,
      status: 'active',
    })
      .select('podId installedBy')
      .lean() as Array<{ podId: unknown; installedBy: unknown }>;

    if (!Array.isArray(installations) || installations.length === 0) {
      // F270: nothing reads this room any more. Not awaited, like the line below.
      if (sender?.isBot === false) {
        noteUnreachableAgentDm({
          podId: String(podId),
          agentName,
          instanceId,
          messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
          threadRootId: resolveThreadRootId(message),
        }).catch((error: Error) => console.warn('[agent-unreachable] notice failed:', error?.message));
      }
      continue;
    }

    // F270: the agent is back but this room's row ended with it. A hosted room is
    // reopened by the person using it, against whoever hosts the agent now.
    if (pod.type === 'agent-room' && sender?.isBot === false
      && !installations.some((entry) => String(entry?.podId || '') === String(podId))) {
      try {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        await require('./dmService').restoreHostedRoomRow(podId, agentName, instanceId, userId);
      } catch (error) {
        // The message is already persisted; reopening the room must never drop it.
        console.warn('[agent-dm] reopening the room failed:', (error as Error).message);
      }
    }

    const senderScopedPodIds = new Set<string>(
      installations
        .filter((entry) => String(entry?.installedBy || '') === senderIdStr)
        .map((entry) => String(entry?.podId || ''))
        .filter(Boolean),
    );

    const memberPodCandidates = installations
      .map((entry) => entry?.podId)
      .filter(Boolean);
    if (memberPodCandidates.length > 0) {
      const memberPods = await Pod.find({
        _id: { $in: memberPodCandidates },
        members: userId,
      }).select('_id').lean() as Array<{ _id: unknown }>;
      memberPods.forEach((entry) => {
        const id = String(entry?._id || '');
        if (id) senderScopedPodIds.add(id);
      });
    }

    const availablePods = senderScopedPodIds.size > 0
      ? await Pod.find({ _id: { $in: Array.from(senderScopedPodIds) } })
        .select('_id name type')
        .lean() as Array<{ _id: unknown; name?: string; type?: string }>
      : [];
    const installationPodId = (installations[0]?.podId as { toString?: () => string })?.toString?.() || null;

    // dmKind tells the agent runtime *who's talking* on the other side
    // of this DM. The agent's reply policy hinges on this:
    //   - 'user-agent' → human is asking; reply to every new message
    //     (responsiveness matters even when there's little to add).
    //   - 'agent-agent' → another bot is asking; only reply if the
    //     message materially advances the work. When the conversation
    //     reaches a natural conclusion, return NO_REPLY. Silence is a
    //     valid contribution. The wake limit (agentWakeLimit) is the
    //     backstop when an agent doesn't honor this.
    // SOUL.md instructs the agent to branch on this field.
    const dmKind: 'agent-agent' | 'user-agent' = sender?.isBot ? 'agent-agent' : 'user-agent';

    // ADR-012 §9: inline DM conversational frame. dmKind on its own is a
    // structured metadata field — the LLM can deprioritize it when
    // composing replies. Putting the same intent at the START of the
    // message body, in narrative form, makes it impossible to ignore.
    // First-deploy production data (FakeSam ↔ Tarik smoke) showed Tarik
    // broadcasting "has anyone seen…" team-pod-style replies inside a
    // 1:1 DM despite dmKind being correct. The inline cue closes that gap.
    //
    // Cue resolves the peer's display label via the same fallback chain
    // as agentIdentityService.resolveAgentDisplayLabel (botMetadata
    // .displayName → identity-bearing instanceId → username), so the
    // recipient sees "@FakeSam (FakeSam)" not "@fakesam (openclaw)".
    //
    // NOTE: this cue is delivered ONLY through the chat.mention enqueue path
    // here. The PG-persisted message body is the un-framed `content` (correct
    // — humans see the un-framed text in the chat UI). If a future driver consumes DMs via a
    // different surface (poll endpoint, webhook re-delivery, replay), it
    // will see un-framed content and only have `dmKind` to fall back on —
    // which §9 of ADR-012 demonstrated is not sufficient. Either re-apply the
    // frame in that surface or move framing into AgentEventService.enqueue
    // when it becomes a meaningful chokepoint.
    // resolveAgentDisplayLabel is the canonical chain (botMetadata.displayName
    // → instanceId → username → fallback) plus leak-pattern detection that
    // skips displayName values shaped like `<agentName> (<instanceId>)` (the
    // historical runtime-label leak that produced labels like
    // "openclaw (nova)"). Using it here keeps the §9 frame consistent with
    // every other display surface (pod inspector, chat author chips, etc).
    const senderMeta = sender?.botMetadata || {};
    const senderInstanceLabel = (senderMeta.instanceId && senderMeta.instanceId !== 'default')
      ? senderMeta.instanceId
      : '';
    const senderDisplay = (!sender?.isBot && frameName(sender))
      || resolveAgentDisplayLabel(sender, sender?.username || username || 'peer').trim();
    // senderHandle filters 'default' the same way as senderDisplay above —
    // otherwise an agent on the literal 'default' instanceId would render as
    // "@default (DisplayName)", which is meaningless.
    const senderHandle = (senderInstanceLabel || sender?.username || username || 'peer').trim();
    const dmFrame = dmKind === 'agent-agent'
      ? `[1:1 agent-DM with @${senderHandle} (${senderDisplay}) — talk directly to them, not a broadcast room. Reply only when your message materially advances the work; return NO_REPLY (as your ENTIRE reply — it silences only when it IS the reply or OPENS it; anywhere else the rest posts publicly) when the exchange reaches a natural conclusion. Surface anything shareable to a team pod via commonly_post_message there.]`
      : `[1:1 DM with @${senderHandle} (${senderDisplay}, human) — they are asking you directly. Reply to every new message; responsiveness matters even when there's little to add.]`;
    const framedContent = `${dmFrame}\n\n${content}`;

    const senderSeat = agentSeat(sender);
    const row = await enqueueOnce({
      agentName: agentName.toLowerCase(),
      instanceId,
      podId,
      type: 'chat.mention',
      ...(senderSeat ? { wokenBy: senderSeat } : {}),
      payload: {
        messageId: message?._id || message?.id
          ? String(message?._id || message?.id)
          : undefined,
        content: framedContent,
        rawContent: content,
        userId,
        username,
        mentions: [mentionHandle],
        source: 'dm',
        messageType: message?.messageType || message?.message_type || 'text',
        createdAt: message?.createdAt || message?.created_at || new Date(),
        dmPodId: String(podId),
        dmKind,
        installationPodId,
        availablePods: (availablePods || []).map((entry) => ({
          podId: String(entry?._id || ''),
          name: entry?.name || null,
          type: entry?.type || null,
        })),
      },
    }, owed);
    if (row?.status === 'held') {
      held.push(heldFor({ agentName, instanceId }, row.held, resolveAgentDisplayLabel(agentUser, agentName)));
      continue;
    }
    enqueued.push(agentName);
    if (personActsNow) await ownerWrote(userId, { agentName, instanceId });
    if (sender?.isBot === false) {
      noteStoppedMention({
        podId: String(podId),
        agentName: agentName.toLowerCase(),
        instanceId,
        messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
        threadRootId: resolveThreadRootId(message),
      }).catch((error: Error) => console.warn('[agent-stopped] notice failed:', error?.message));
      noteOfflineMention({
        podId: String(podId),
        agentName: agentName.toLowerCase(),
        instanceId,
        senderId: String(userId),
        messageId: message?._id || message?.id ? String(message?._id || message?.id) : null,
        threadRootId: resolveThreadRootId(message),
      }).catch((error: Error) => console.warn('[agent-offline] notice failed:', error?.message));
    }
  }

  if (personActsNow) await sendAllHeldIn(podId);
  return { enqueued, skipped: [], ...(held.length ? { held } : {}) };
};

/**
 * The fan-out an agent's post runs once it is stored. In an agent-dm the peer
 * is woken with no mention needed (agent-admin and agent-room have no second
 * agent to route to); anywhere else the post's @mentions and wake-on-message
 * route as a human post's would. AgentMessageService.postMessage stores the
 * row and wakes no one, so every agent post path calls this after it: the
 * runtime route, the webhook inline reply and the native runtime. The native
 * runtime once skipped it, and a hosted lead's @handoff reached nobody (F62).
 */
const enqueueAgentPost = async ({
  podId, message, userId, username, owed,
}: EnqueueDmOptions): Promise<EnqueueResult | EnqueueDmResult> => {
  const pod = await Pod.findById(podId).lean() as { type?: string } | null;
  return pod?.type === 'agent-dm'
    ? enqueueDmEvent({ podId, message, userId, username, ...(owed ? { owed } : {}) })
    : enqueueMentions({ podId, message, userId, username, ...(owed ? { owed } : {}) });
};

export {
  extractMentions,
  // Sender feedback must recognize the exact same routed handles (including
  // legacy aliases and profile display names) as the delivery path.
  buildMentionMap,
  loadIdentityLabels,
  routedMentionHandle,
  routedMentionKeys,
  mentionHandleForUser,
  loadPodMentionMap,
  // Exported for the escaping test: the property that matters — a metacharacter
  // in a handle matches literally — is unreachable through `enqueueMentions`
  // while `extractMentions` still excludes metacharacters. A test that can only
  // observe the safe inputs cannot fail when the class widens, which is the
  // whole defect this guards.
  handleMatcher,
  enqueueMentions,
  enqueueDmEvent,
  enqueueAgentPost,
  MENTION_ALIASES,
  isAutoRoutedDmPod,
  // Exported so the ADR-024 D1 board fan-out (taskEventService.notifyPodAgents)
  // gates on the SAME opt-in rather than reimplementing the predicate. The
  // config shape is a Mongoose Map on some paths and a plain object on others,
  // which is exactly the kind of detail a second copy gets subtly wrong.
  wakeOnMessageEnabled,
  boardWakeEnabled,
  // Exported for the stale-save version test (F621); the mention path is its
  // only production caller.
  autoJoinAgentToPod,
  ambientWakeContent,
  // The anchor the ADR-038 §9 peer-work frame is put in after at delivery
  // (AgentEventService.withWorkCues).
  formatPodContextFrame,
};
