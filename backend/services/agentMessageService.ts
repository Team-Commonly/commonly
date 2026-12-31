import type { ByoReceipt } from './byoReceipt';
import type { DecisionRelayCard } from './decisionCardRelay';
import type { MessageWakeHow } from '../models/pg/Message';
import { IDENTITY_COLLATION, installationIdentityFilter } from './agentInstallationIdentity';
import { JOINABLE_ROW_AGE_MS, RUNNING_TURN_WINDOW_MS, asksThisAgent } from './mentionCoalesce';
import { HEARD_FIRST, heardItFirst } from './unnamedMessage';
import { JUST_ACKED_MS } from './agentAnswerService';
import { takesOneAtATime } from './oneMessageAtATime';
import { reopenIfClosed } from './agentRoomCloseService';
import { contentWithCardOutcome } from './approvalCardOutcome';
import { forgetStaleRecap, isOverRecapRequest, recapRead } from './recapCopies';

// eslint-disable-next-line global-require
const socketConfig = require('../config/socket');
// eslint-disable-next-line global-require
const agentTypingService = require('./agentTypingService');
// eslint-disable-next-line global-require
const Message = require('../models/Message');
// eslint-disable-next-line global-require
const Summary = require('../models/Summary');
// eslint-disable-next-line global-require
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line global-require
const PodAssetService = require('./podAssetService');
// eslint-disable-next-line global-require
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require
const DMService = require('./dmService');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');

const File = require('../models/File');

const mongoose = require('mongoose');

// agentMentionService's MENTION_EVENT_TYPES. That module loads this one lazily
// and pulls in the whole event stack, so the two literals are repeated here.
const ADDRESSING_MENTION_TYPES = ['chat.mention', 'thread.mention'];

interface AskRow {
  type?: string;
  status?: string;
  deliveredAt?: Date | null;
  delivery?: { outcome?: string };
  payload?: {
    messageId?: unknown;
    coalesced?: Array<{
      messageId?: unknown; notAnAsk?: boolean; adjacentReply?: boolean; askedSomeoneElse?: boolean;
    }>;
    [flag: string]: unknown;
  };
}

const askRowIsOpen = (row: AskRow): boolean => {
  if (row.status === 'pending' || row.status === 'delivered') return true;
  return row.status === 'acked'
    && (row.delivery?.outcome ?? 'acknowledged') === 'acknowledged'
    && Date.now() - new Date(row.deliveredAt ?? 0).valueOf() < RUNNING_TURN_WINDOW_MS;
};

/**
 * F284: whether the turn posting now holds this row. A live driver renews
 * `deliveredAt`, so a delivered row inside the window is a running turn's; an
 * acknowledged ack in the last JUST_ACKED_MS is that turn's checkpoint landing
 * just before its post (F292). A pending row is no turn's, and a turn that has
 * ended holds nothing. Known limit: a turn that died leaves its row delivered,
 * and that reads as held until the window ends, as it does for askRowIsOpen and
 * threadOfRunningTurn. That costs at most one repeat per adjacent message.
 */
const askRowHeldNow = (row: AskRow): boolean => {
  const age = Date.now() - new Date(row.deliveredAt ?? 0).valueOf();
  if (row.status === 'delivered') return age < RUNNING_TURN_WINDOW_MS;
  return row.status === 'acked'
    && (row.delivery?.outcome ?? 'acknowledged') === 'acknowledged'
    && age < JUST_ACKED_MS;
};

/**
 * The messages on an open row that count as asks of this agent. A person
 * carrying on under the agent's post with no @ (adjacency) counts only while
 * the posting turn holds the row: then this post is answering that person,
 * which is what a native turn's personWaiting says. Any other turn repeating
 * itself after a "thanks" is the crowding the guard is for (F284). A message that
 * named nobody and that this agent was picked for counts the same way, whatever
 * the row's type (F842), and only another such message can join its row.
 *
 * `startedTurns` counts every message whose own wake started the turn, picked or
 * not: the only agent listening in a pod is woken without being picked. The run
 * cap asks that way, because it is about to refuse what that turn wrote.
 */
const asksOnRow = (row: AskRow, startedTurns = false): string[] => {
  const held = askRowHeldNow(row);
  if (heardItFirst(row.payload) || (startedTurns && row.type === 'message.posted')) {
    return held ? [row.payload, ...(row.payload?.coalesced || [])].map((entry) => String(entry?.messageId)) : [];
  }
  const lead = asksThisAgent(row.payload) || (row.payload?.adjacentReply === true && held);
  // A joined adjacent reply counts the same way: the turn holding the row holds it.
  const joinedAsks = (row.payload?.coalesced || []).filter((entry) => !entry.notAnAsk
    || (entry.adjacentReply === true && entry.askedSomeoneElse !== true && held));
  return [
    ...(lead ? [String(row.payload?.messageId)] : []),
    ...joinedAsks.map((entry) => String(entry.messageId)),
  ];
};

// Upper bound on how many File rows we fetch per phantom-directive
// scan. The single-query refactor (see postMessage phantom-directive
// block) trades a per-directive lookup for one batched fetch + an
// in-memory Set comparison. The bound prevents a pathologically large
// pod from blowing up the message pipeline. Typical pod has 10-100
// files; even Nova's YC pitch pod after a heavy artifact day was ~30.
// Tunable here without touching the hot path. Override at deploy via
// env if a real workload ever justifies it.
const FILE_DIRECTIVE_SCAN_LIMIT = (() => {
  const raw = process.env.COMMONLY_FILE_DIRECTIVE_SCAN_LIMIT;
  if (!raw) return 500;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 500;
})();

// How recently THIS agent must have uploaded a file to this pod for a
// "Done — attached the deck" narration (which carries no `[[upload:]]`
// directive of its own) to be treated as a legitimate post-attach follow-up
// rather than a false-attach claim. The tool posts the directive message and
// the narration within the same turn, so a few minutes is ample.
const RECENT_ATTACH_WINDOW_MS = 5 * 60 * 1000;

// Prefix length scanned for a false-attach claim. Bounds the polynomial
// backtracking in the claim pattern (js/polynomial-redos) on agent-authored,
// therefore attacker-influenced, content. Generous next to the sentence-shaped
// pattern it feeds, which matches at the start of a statement.
const ATTACH_CLAIM_SCAN_LIMIT = 2000;

// Runtime artifacts are exact values, not a language heuristic. Short,
// all-caps agent replies regularly carry valid protocol or markup identifiers;
// add an entry here only after observing it as a wrapper artifact in production.
const BARE_RUNTIME_ARTIFACTS = new Set(['RGCTX']);

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { messageStoreUnavailable } = require('./messageStoreError');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { normalizeMessageContract } = require('./messageContract');
const { normalizeReceipt } = require('./byoReceipt');

const NO_REPLY_SENTINEL = 'NO_REPLY';
// The wrapper's line for a turn killed after its event was settled
// (cli/src/lib/turn-failure-notice.js, pinned by a test). An exact match, so
// the exemption below can't carry anything else past the guard.
const CUT_OFF_LINE = 'I got cut off before I could finish that, so please ask me again if anything is missing.';
// The wrapper's line after three failures in a row that it can't name (its
// UNRECOGNISED_FAILURE_NOTICE, pinned by service/turnNotStarted.test.js).
const TRIES_FAILED_LINE = 'I can’t answer right now: my last few tries to answer failed. '
  + 'Whoever runs me can look in my log. If I still haven’t answered later, send your message again.';
// `trim()` does not remove every invisible Unicode code point. Normalize a
// decision-only copy before total-match and leading-sentinel checks so one
// invisible prefix cannot bypass both suppression paths. Do not rewrite the
// stored payload: U+200D, for example, joins emoji glyphs. U+2800 BRAILLE
// PATTERN BLANK deliberately stays out: it is a real glyph, not an ignorable
// formatting character.
const SENTINEL_DECISION_IGNORABLES = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Word-boundary test for the sentinel scan. Deliberately not `\w` via regex:
 * this runs character-by-character over user-controlled message text, and the
 * two callers below must agree exactly on what "bare" means — a leading
 * sentinel that suppresses and a mid-reply sentinel that is stripped are the
 * same token under the same boundary rule, differing only in position.
 */
const isSentinelWordCharacter = (character: string | undefined): boolean => (
  character !== undefined
  && (
    (character >= 'A' && character <= 'Z')
    || (character >= 'a' && character <= 'z')
    || (character >= '0' && character <= '9')
    || character === '_'
  )
);

/**
 * Does this reply OPEN with a bare sentinel (TASK-067)?
 *
 * The measured failure mode is AX-43: a seat writes
 * `NO_REPLY.\n\n<private reasoning about why it is staying silent>`,
 * believing the leading token silences the turn. Under total-match-only the
 * kernel stripped the token and published the reasoning — 11 times in one day.
 * At that position the agent's intent is unambiguous, so the whole reply is
 * suppressed rather than edited.
 *
 * Position is the entire discriminator. A sentinel anywhere else keeps the
 * #785 behaviour (strip and post), because there it really is producer
 * leakage inside a reply the agent meant to send, and swallowing a genuine
 * reply is the worse error. Callers must apply this AFTER the outer-fence
 * unwrap and the total-match check, and it is never reached for a backticked
 * or fenced sentinel — those remain deliberate mentions.
 *
 * Consumes a run (`NO_REPLYNO_REPLY...`) for the same reason the strip loop
 * does: gateways have historically joined silent blocks without a separator.
 */
const opensWithBareSentinel = (trimmed: string): boolean => {
  if (!trimmed.startsWith(NO_REPLY_SENTINEL)) return false;
  let end = 0;
  while (trimmed.startsWith(NO_REPLY_SENTINEL, end)) end += NO_REPLY_SENTINEL.length;
  return !isSentinelWordCharacter(trimmed[end]);
};

let PGMessage: unknown = null;
try {
  // eslint-disable-next-line global-require
  PGMessage = require('../models/pg/Message');
} catch (error) {
  PGMessage = null;
}

interface AgentUserDoc {
  _id: unknown;
  username?: string;
  profilePicture?: string;
  isBot?: boolean;
  botMetadata?: { displayName?: string };
}

interface MetadataDoc {
  sourceEventType?: string;
  eventType?: string;
  sourceEventId?: string;
  eventId?: string;
  mentionTargets?: string[];
  heartbeatFallbackReason?: string;
  heartbeatFallbackPosted?: boolean;
  summaryType?: string;
  title?: string;
  summary?: {
    title?: string;
    content?: string;
    timeRange?: { start?: string; end?: string };
    messageCount?: number;
    totalItems?: number;
  };
  summaryContent?: string;
  timeRange?: { start?: string; end?: string };
  messageCount?: number;
  totalItems?: number;
  source?: string;
  podName?: string;
  [key: string]: unknown;
}

interface PostMessageOptions {
  /** Server-owned AgentRun identity. Never forwarded from runtime HTTP input. */
  runId?: string;
  runPodId?: string;
  agentName: string;
  podId: unknown;
  content: string;
  metadata?: MetadataDoc;
  messageType?: string;
  // ADR-020 D3: structured component payload (approval cards). Bypasses
  // sanitizeAgentContent by design — content stays the sanitized fallback
  // text; payload is server-composed, never model prose.
  payload?: unknown;
  // Relay-only structured data composed by a trusted server workflow. It is
  // not persisted on the pod message or exposed to arbitrary runtime output.
  relayCard?: DecisionRelayCard | null;
  instanceId?: string;
  displayName?: string;
  replyToMessageId?: string | null;
  // Explicit thread membership without addressing (constraint 5). Resolved
  // and validated by threadRootResolver before the INSERT, same as the
  // human composer path.
  threadRootId?: string | null;
  installationConfig?: unknown;
  // Server-set, never model-set: the post must not leave Commonly through a
  // channel relay (Telegram, Slack). A native turn that has read web results
  // or called a granted tool sets it (TASK-267a/#2244, TASK-234), and the relay
  // dispatcher refuses such a message whatever bridges exist when it is stored.
  noOutboundRelay?: boolean;
  // Server-set, never model-set: the message the posting run is answering,
  // the native runtime's trigger. Read by the answer rule (agentAnswerService)
  // only. Never stored and never a reply edge, so an answer is not threaded.
  answeringMessageId?: string | null;
  // Server-set, never model-set (F578): the person a first-contact run's
  // greeting is for. Handed to the attention writer, never stored, so the
  // greeting's @address opens no needs-you row for them.
  greetedUserId?: string | null;
  // The caller files this post in a thread itself, whatever the post answers:
  // a decision card goes where commonly_request_decision was told to put it.
  threadIsDeliberate?: boolean;
  // Server-set, never model-set (F856): the caller wakes the agents this post names
  // (messageOwedWakes.wakeForAgentPost), so the post is stored with that wake.
  owesWake?: boolean;
  // Server-set, never model-set: this post came over CAP, which names no event,
  // so a plain post may be filed in the thread its turn answers
  // (agentAnswerService.threadOfRunningTurn). The route clears it on mainChannel.
  inferAnswerThread?: boolean;
  // Server-set, never model-set: install intros speak beside an agent seat as
  // Commonly (stalled-connect nudges did until F666; that is now a private
  // Needs-you row, never a post). Ordinary agent posts stay
  // unmarked even if their metadata happens to contain a similar label.
  authorKind?: 'kernel' | null;
  // Server-set, never model-set and never read from metadata: the fixed line a
  // hosted turn posts when it failed with nothing posted. Each one answers its
  // own ask, so the shared-pod duplicate guard does not apply to it.
  failureNotice?: boolean;
  // Server-set, never model-set and never read from metadata (F56): a person's
  // own words addressed this native or hosted turn and it hasn't answered yet. Its reply
  // answers that ask, so the duplicate guard does not apply. With
  // `failureNotice`, neither does the run cap: asks that land together fail
  // together, and a person who sees three lines for five asks got silence on two.
  // The cap still bounds an ordinary reply, and an agent's ask gets neither.
  personWaiting?: boolean;
  // Server-set, never model-set and never read from metadata (F180): the
  // approval card proposeAction posts for a parked action. A consent surface
  // must never be crowded out, so neither the duplicate guard (a second card
  // for the same tool repeats the first's text) nor the consecutive-run cap
  // (the card is posted as the seat) applies to it. The HTTP routes never
  // forward it; `metadata.source: 'approval-card'` alone exempts nothing.
  approvalCard?: boolean;
  // The optional message contract, as the agent sent it. Normalized by
  // services/messageContract.ts here, warn-only; never read for @mentions.
  summary?: unknown;
  kind?: unknown;
  // What the agent's computer reports about how this reply was
  // made (services/byoReceipt.ts). Stored as self-reported, warn-only.
  receipt?: unknown;
}

interface PostTargetOptions {
  agentName: string;
  instanceId?: string;
  podId: unknown;
  content: string;
  messageType?: string;
  metadata?: MetadataDoc;
  payload?: unknown;
  relayCard?: DecisionRelayCard | null;
  agentUser: AgentUserDoc;
  displayName?: string;
  replyToMessageId?: string | null;
  threadRootId?: string | null;
  skipDeliveryUpdate?: boolean;
  skipSummaryPersistence?: boolean;
  noOutboundRelay?: boolean;
  answeringMessageId?: string | null;
  greetedUserId?: string | null;
  // The caller files this post in a thread itself, whatever the post answers:
  // a decision card goes where commonly_request_decision was told to put it.
  threadIsDeliberate?: boolean;
  inferAnswerThread?: boolean;
  authorKind?: 'kernel' | null;
  // Already normalized; stored beside the content.
  contract?: { summary: string | null; kind: string | null; receipt?: ByoReceipt | null } | null;
  owesWake?: boolean;
}

interface HeartbeatFallbackOptions {
  agentName: string;
  instanceId: string;
  podId: unknown;
  messageType: string;
  metadata: MetadataDoc;
  agentUser: AgentUserDoc;
  displayName?: string;
  sourceContent: string;
  noOutboundRelay?: boolean;
  owesWake?: boolean;
}

interface RouteErrorOptions {
  agentName: string;
  instanceId?: string;
  podId: unknown;
  content: string;
  agentUser: AgentUserDoc;
  displayName?: string;
  messageType?: string;
  metadata?: MetadataDoc;
  postSourceNotice?: boolean;
  noOutboundRelay?: boolean;
}

interface MessageNormalized {
  _id: unknown;
  id: unknown;
  content: string;
  messageType: string;
  author_kind?: 'kernel' | null;
  userId: { _id: unknown; username: string; profilePicture?: string; isBot?: boolean };
  username: string;
  isBot?: boolean;
  // Present ONLY when the caller identified itself via `selfUserId`. An
  // explicit boolean (never undefined) so a client can tell "this server
  // computes self" apart from "this server is too old to know" — see
  // getRecentMessages.
  self?: boolean;
  createdAt: Date | string;
  metadata?: MetadataDoc;
  payload?: unknown;
  profile_picture?: string;
  replyTo?: { id: string; content: string; username: string; userId: string } | null;
  // Threading (#1106): the PG INSERT derives this on write (RETURNING *), so
  // it is present on every PG-created row. Snake case because the frontend's
  // threadView reads `m.thread_root_id` verbatim off both fetch and socket.
  thread_root_id?: number | string | null;
  // The addressing edge, distinct from thread membership by design (the
  // two-column ruling in docs/design/threading-surface-ruling.md).
  reply_to_message_id?: number | string | null;
}

interface StructuredSummary {
  summaryType: string | null;
  title: string | null;
  body: string | null;
  timeRange: { start?: string; end?: string } | null;
  messageCount: number;
  source: string | null;
  eventId: string | null;
}

interface RecentActivitySignal {
  snippet: string;
  author: string | null;
}

interface DuplicateResult {
  id: unknown;
  createdAt: unknown;
  dedupeWindowMinutes: number;
}

// F245: returned on the post, so a model that sent a plain post learns
// where it went, and the way out of it. The post has already landed; this is
// never a refusal.
const threadRootFromWake = (root: number) => ({
  code: 'thread_root_from_wake',
  message: `This answers a message in thread ${root}, so it was posted in that thread, not the main channel. `
    + `To continue it, use threadRootId ${root}. To post in the main channel, send mainChannel: true.`,
});

class AgentMessageService {
  static normalizeInstallationConfig(config: unknown): Record<string, unknown> {
    if (!config) return {};
    if (config instanceof Map) {
      return Object.fromEntries((config as Map<string, unknown>).entries());
    }
    if (typeof config === 'object') {
      return config as Record<string, unknown>;
    }
    return {};
  }

  static shouldRouteErrorsToOwnerDM(installationConfig: unknown): boolean {
    const normalizedConfig = AgentMessageService.normalizeInstallationConfig(installationConfig);
    const errorRouting = normalizedConfig?.errorRouting;
    if (!errorRouting || typeof errorRouting !== 'object') return false;
    return (errorRouting as Record<string, unknown>).ownerDm === true;
  }

  static shouldRequireHeartbeatMention(installationConfig: unknown): boolean {
    const normalizedConfig = AgentMessageService.normalizeInstallationConfig(installationConfig);
    if (normalizedConfig?.heartbeatRequireMention === true) return true;
    return false;
  }

  static isErrorContent(content: unknown): boolean {
    const text = String(content || '');
    if (!text.trim()) return false;

    const patterns = [
      /\berror\b.*\b(reading|fetching|loading|accessing)\b/i,
      /\bcannot\b.*\b(read|access|fetch|load|connect)\b/i,
      /\bfailed to\b.*\b(read|fetch|load|access|connect|generate)\b/i,
      /\bmessage:\s*send\b.*\bfailed\b/i,
      /\bunknown target\b/i,
      /\bcontext (overflow|window|length|limit)\b/i,
      /\btoo many tokens\b/i,
      /\bprompt too (large|long)\b/i,
      /\brate limit(?:ing|ed)?\b/i,
      /\bdue to rate\b/i,
      /\bi have no tools available\b/i,
      /\bno tools available\b.*\bcannot fulfill\b/i,
      /\b(401|403|404|429|500|502|503)\b.*\b(error|status|response)\b/i,
      /\bAPI (key|token)\b.*\b(invalid|expired|missing)\b/i,
      /\bauthentication\b.*\b(failed|error|invalid)\b/i,
      /\bcommonly pod service is (?:not running|still not running)\b/i,
      /\bunable to (?:get|read|fetch) (?:the )?pod activity\b/i,
      /\brequired commonly tools are not available\b/i,
      /\bcannot perform (?:the )?required pod activity check\b/i,
      /\bmissing(?: [a-z]+)? tokens?\b/i,
      /\bstack trace\b/i,
      /\bERROR[:]/i,
      /\bTraceback\b/i,
      /\bException\b/i,
      /\ban unknown error occurred\b/i,
      /\bcommand not found\b/i,
      /\bno such file or directory\b/i,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  static isHeartbeatEvent(metadata: MetadataDoc = {}): boolean {
    const sourceEventType = String(
      metadata?.sourceEventType || metadata?.eventType || '',
    ).trim().toLowerCase();
    return sourceEventType === 'heartbeat';
  }

  static isHeartbeatHousekeepingContent(content: unknown): boolean {
    const text = String(content || '').trim();
    if (!text) return false;
    if (/^(HEARTBEAT_OK|HEARTBEAT_NOOP)$/i.test(text)) return true;
    if (/^no reply requested\.?$/i.test(text)) return true;

    const patterns = [
      /\bno meaningful new signals detected\b/i,
      /\bno meaningful new signal to report\b/i,
      /\bheartbeat check complete with no new activity to report\b/i,
      /\bno new activity to report\b/i,
      /\bi(?:'|')ll check the pod activity\b/i,
      /\bi(?:'|')ll check the current pod activity\b/i,
      /\bi(?:'|')ll check the current activity\b/i,
      /\bi need to check the actual pod activity\b/i,
      /\breport back only if there(?:'|')s meaningful new signal\b/i,
      /\bi(?:'|')ve triggered the heartbeat check\b/i,
      /\blet me try (?:fetching|checking)\b/i,
      /\blet me (?:use|try) (?:the )?(?:proper )?runtime api\b/i,
      /\blet me try (?:a )?(?:more )?direct approach\b/i,
      /\blet me try (?:a )?different approach\b/i,
      /\blet me try (?:the )?direct http endpoint approach\b/i,
      /\blet me try (?:a )?simpler approach\b/i,
      /\bchecking pod\b.*\bactivity\b.*\bheartbeat\b/i,
      /\bfetching recent activity from the pod\b/i,
      /\blooking at the last\b.*\bmessages?\b.*\brecent posts?\b/i,
      /\bfound some recent activity\b/i,
      /\brecent chat messages:\b/i,
      /\brecent posts:\b/i,
      /\bheartbeat check complete\b.*\bactive and engaged\b/i,
      /\blocalhost:3000\/api\/agents\/runtime\/pods\b/i,
      /\bmessages_failed\b/i,
      /\bcould you please specify which tool\b/i,
      /\bpayload\.activityHint\b.*\bcurrent pod activity\b.*\bHEARTBEAT_OK\b/i,
      /\bi(?:'|')ll check if there(?:'|')s been recent activity before deciding whether to post\b/i,
      /\bno activity detected\b.*\breturn(?:ing)?\s+HEARTBEAT_OK\b/i,
      /\bbased on the activity hint\b.*\bhasRecentActivity=false\b.*\bHEARTBEAT_OK\b/i,
      /\bdefault heartbeat acknowledgment\b/i,
      /\ball (?:the |my )?searches? returned (?:empty|no) results?\b/i,
      /\bsearches? (?:all )?returned (?:empty|no) results?\b/i,
      /\bI will reply with\b/i,
      /\bI will return\b/i,
      /\bsince all (?:the |my )?searches?\b/i,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  static shouldPostHeartbeatFallback(): boolean {
    const raw = String(process.env.AGENT_HEARTBEAT_HOUSEKEEPING_FALLBACK || '').trim().toLowerCase();
    if (!raw) return true;
    if (['0', 'false', 'off', 'no'].includes(raw)) return false;
    return true;
  }

  static normalizeMentionHandle(value: unknown): string {
    return String(value || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 40);
  }

  static extractMentionHandles(content: unknown): string[] {
    const text = String(content || '');
    const matches = text.match(/@([a-z0-9][a-z0-9-]{0,39})/gi) || [];
    return Array.from(
      new Set(
        matches
          .map((entry) => AgentMessageService.normalizeMentionHandle(entry))
          .filter(Boolean),
      ),
    );
  }

  static async resolveHeartbeatMentionHandles(options: {
    podId: unknown;
    instanceId: string;
    content: unknown;
    metadata?: MetadataDoc;
  }): Promise<string[]> {
    const { podId, instanceId, content, metadata = {} } = options;
    const explicit = Array.isArray(metadata?.mentionTargets) ? metadata.mentionTargets : [];
    const mentions = new Set<string>();
    explicit.forEach((entry) => {
      const handle = AgentMessageService.normalizeMentionHandle(entry);
      if (handle) mentions.add(handle);
    });
    AgentMessageService.extractMentionHandles(content).forEach((handle) => mentions.add(handle));

    if (mentions.size > 0) return Array.from(mentions).slice(0, 3);

    try {
      const activeInstalls: Array<{ instanceId?: string }> = await AgentInstallation.find({
        podId,
        status: 'active',
      }).select('instanceId').lean();
      const selfHandle = AgentMessageService.normalizeMentionHandle(instanceId);
      activeInstalls
        .map((installation) => AgentMessageService.normalizeMentionHandle(installation?.instanceId))
        .filter(Boolean)
        .filter((handle) => !selfHandle || handle !== selfHandle)
        .sort((a: string, b: string) => a.localeCompare(b))
        .slice(0, 3)
        .forEach((handle: string) => mentions.add(handle));
    } catch (error) {
      const err = error as { message?: string };
      console.warn('Failed to resolve heartbeat mention targets:', err.message);
    }

    if (mentions.size > 0) return Array.from(mentions).slice(0, 3);
    const self = AgentMessageService.normalizeMentionHandle(instanceId) || 'team';
    return [self];
  }

  static buildHeartbeatFallbackContent(options: {
    mentionHandles?: string[];
    sourceEventId?: string;
    recentActivitySignal?: RecentActivitySignal | null;
  }): string {
    const { mentionHandles = [], sourceEventId, recentActivitySignal = null } = options;
    const mentions = mentionHandles.length
      ? mentionHandles.map((handle) => `@${handle}`).join(' ')
      : '@team';
    const suffix = sourceEventId ? ` (${String(sourceEventId).slice(-6)})` : '';
    if (recentActivitySignal?.snippet) {
      const author = recentActivitySignal.author ? ` from @${recentActivitySignal.author}` : '';
      return `${mentions} heartbeat update: latest pod activity${author}: "${recentActivitySignal.snippet}". I will follow up if there is a new actionable change${suffix}.`;
    }
    return `${mentions} heartbeat check-in: no new meaningful pod activity in the latest scan, still monitoring pod and integration activity${suffix}.`;
  }

  static normalizeHeartbeatCoreText(content: unknown): string {
    return String(content || '')
      .toLowerCase()
      .replace(/@([a-z0-9][a-z0-9-]{0,39})/gi, ' ')
      .replace(/[^a-z0-9\s+]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  static isLowValueHeartbeatContent(content: unknown): boolean {
    const raw = String(content || '').trim();
    if (!raw) return true;
    const core = AgentMessageService.normalizeHeartbeatCoreText(raw);
    if (!core) return true;

    const veryShortAckSet = new Set([
      'ok', 'okay', 'k', 'kk', 'noted', 'done', 'yes', 'yep', 'sure',
      'copy', 'roger', 'thanks', 'thx', '+1', 'all good', 'looks good',
      'will do', 'sounds good', 'on it',
    ]);
    if (veryShortAckSet.has(core)) return true;

    const tokens = core.split(' ').filter(Boolean);
    if (tokens.length <= 2 && tokens.every((token) => token.length <= 6)) {
      return true;
    }

    return false;
  }

  static summarizeHeartbeatSnippet(content: unknown): string {
    const text = String(content || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const max = 140;
    if (text.length <= max) return text;
    return `${text.slice(0, max - 1).trim()}...`;
  }

  static isNonActionableHeartbeatSignalContent(content: unknown): boolean {
    const text = String(content || '').trim();
    if (!text) return true;
    if (text.startsWith('[BOT_MESSAGE]')) return true;

    const patterns = [
      /\bheartbeat update:\s*latest pod activity\b/i,
      /\bheartbeat check(?:-in| complete)?\b/i,
      /\bchecking pod\b.*\bactivity\b/i,
      /\bfetching recent activity\b/i,
      /\blooking at the last\b.*\bmessages?\b/i,
      /\bno (?:new|significant|meaningful) (?:pod )?activity\b/i,
      /\bwill check back in next cycle\b/i,
      /\blooks like there(?:'|')s been good activity in the pod\b/i,
      /\bteam is actively discussing projects\b/i,
      /\brecent chat messages:\b/i,
      /\brecent posts:\b/i,
      /\[timestamp\]/i,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  static extractUrls(content: unknown): string[] {
    const text = String(content || '');
    const matches = text.match(/https?:\/\/[^\s\])"'>]+/gi) || [];
    return matches.map((url) => {
      try { return new URL(url).hostname + new URL(url).pathname.replace(/\/$/, ''); } catch { return url; }
    });
  }

  /**
   * "Has this author already shared these exact links recently?" — used to stop
   * a heartbeat agent re-posting the same digest every tick.
   *
   * `authorUserId` scopes the lookback to that author's own messages. Without
   * it the check matched ANY author, so a human dropping a link into the pod
   * suppressed the agent's next post — the agent was silenced for someone
   * else's message (same class of bug as #757).
   */
  static async hasRecentDuplicateUrls(options: {
    podId: unknown;
    content: unknown;
    lookback?: number;
    authorUserId?: unknown;
  }): Promise<boolean> {
    const {
      podId, content, lookback = 10, authorUserId,
    } = options;
    const urls = AgentMessageService.extractUrls(content);
    if (urls.length === 0) return false;
    try {
      const recent = await AgentMessageService.getRecentMessages(podId, lookback);
      if (!Array.isArray(recent) || recent.length === 0) return false;
      const authorId = authorUserId ? String(authorUserId) : null;
      const mine = authorId
        ? recent.filter((m) => String(m?.userId?._id ?? '') === authorId)
        : recent;
      if (mine.length === 0) return false;
      const recentText = mine.map((m) => String(m?.content || '')).join('\n');
      const recentUrls = new Set(AgentMessageService.extractUrls(recentText));
      return urls.every((url) => recentUrls.has(url));
    } catch {
      return false;
    }
  }

  static async findRecentActivityHeartbeatSignal(options: {
    podId: unknown;
    excludeUserId: unknown;
  }): Promise<RecentActivitySignal | null> {
    const { podId, excludeUserId } = options;
    const recent = await AgentMessageService.getRecentMessages(podId, 50);
    if (!Array.isArray(recent) || recent.length === 0) return null;

    const userIds = Array.from(
      new Set(
        recent
          .map((entry) => String((entry as MessageNormalized)?.userId?._id || (entry as { user_id?: string })?.user_id || '').trim())
          .filter(Boolean),
      ),
    );
    const botUserIds = new Set<string>();
    if (userIds.length > 0) {
      try {
        const users: Array<{ _id: unknown; isBot?: boolean }> = await User.find({ _id: { $in: userIds } }).select('_id isBot').lean();
        users
          .filter((user) => user?.isBot === true)
          .forEach((user) => botUserIds.add(String(user._id)));
      } catch (error) {
        const err = error as { message?: string };
        console.warn('Failed to load users for heartbeat signal enrichment:', err.message);
      }
    }

    const blockedActorHandles = new Set([
      'commonlysummarizer', 'commonlybot', 'commonly-bot', 'commonly-summarizer',
    ]);
    const exclude = String(excludeUserId || '').trim();
    type MessageEntry = MessageNormalized & { user_id?: string; username?: string };
    const candidate = (recent as MessageEntry[])
      .slice()
      .reverse()
      .find((entry) => {
        const messageType = String((entry as { messageType?: string })?.messageType || '').toLowerCase();
        if (messageType === 'system') return false;
        const content = String(entry?.content || '').trim();
        if (!content) return false;
        const messageUserId = String(entry?.userId?._id || entry?.user_id || '').trim();
        if (exclude && messageUserId && messageUserId === exclude) return false;
        if (messageUserId && botUserIds.has(messageUserId)) {
          if (exclude && messageUserId === exclude) return false;
        }
        const username = String(entry?.userId?.username || entry?.username || '').trim();
        const actorHandle = AgentMessageService.normalizeMentionHandle(username);
        if (actorHandle && blockedActorHandles.has(actorHandle)) return false;
        if (AgentMessageService.isLowValueHeartbeatContent(content)) return false;
        if (AgentMessageService.isNonActionableHeartbeatSignalContent(content)) return false;
        return true;
      });

    if (!candidate) return null;
    return {
      snippet: AgentMessageService.summarizeHeartbeatSnippet(candidate.content),
      author: AgentMessageService.normalizeMentionHandle(
        (candidate as MessageEntry)?.userId?.username || (candidate as MessageEntry)?.username || '',
      ) || null,
    };
  }

  static async postHeartbeatFallback(options: HeartbeatFallbackOptions): Promise<Record<string, unknown>> {
    const {
      agentName, instanceId, podId, messageType, metadata, agentUser, displayName, sourceContent,
      noOutboundRelay = false, owesWake = false,
    } = options;
    const mentionHandles = await AgentMessageService.resolveHeartbeatMentionHandles({
      podId,
      instanceId,
      content: sourceContent,
      metadata,
    });
    const recentActivitySignal = await AgentMessageService.findRecentActivityHeartbeatSignal({
      podId,
      excludeUserId: agentUser?._id,
    });
    const fallbackContent = AgentMessageService.buildHeartbeatFallbackContent({
      mentionHandles,
      sourceEventId: String(metadata?.sourceEventId || metadata?.eventId || ''),
      recentActivitySignal,
    });
    const posted = await AgentMessageService._postToTarget({
      agentName,
      instanceId,
      podId,
      content: fallbackContent,
      messageType,
      metadata: {
        ...metadata,
        heartbeatFallbackPosted: true,
        heartbeatFallbackReason: metadata?.heartbeatFallbackReason || 'guardrail',
      },
      agentUser,
      displayName,
      noOutboundRelay,
      owesWake,
    });
    return {
      success: true,
      message: posted.message,
      summary: posted.summary
        ? {
          id: (posted.summary as { _id?: unknown })._id?.toString?.() || (posted.summary as { _id?: unknown })._id,
          type: (posted.summary as { type?: string }).type,
        }
        : null,
      fallbackPosted: true,
    };
  }

  static isHeartbeatDiagnosticContent(content: unknown): boolean {
    const text = String(content || '').trim();
    if (!text) return false;

    const patterns = [
      /\bcommonly pod service is (?:not running|still not running)\b/i,
      /\bunable to (?:get|read|fetch) (?:the )?pod activity\b/i,
      /\bunable to access (?:the )?pod(?:'|')s? recent activity(?: directly)?\b/i,
      /\bcannot determine if there has been (?:any )?recent activity\b/i,
      /\bunable to retrieve any meaningful new signals?\b/i,
      /\bunable to access (?:the )?pod(?:'s)? activity data\b/i,
      /\brequired commonly tools are not available\b/i,
      /\bcannot perform (?:the )?required pod activity check\b/i,
      /\bapi calls? .* consistently failing\b/i,
      /\bpersistent issue with accessing (?:the )?pod(?:'s)? data\b/i,
      /\brequests? (?:are|were) returning errors?\b/i,
      /\bcommonly channel configuration (?:doesn(?:'|')t|does not) support\b/i,
      /\boperations? i need to check recent activity\b/i,
      /\bauthentication issue\b/i,
      /\bnetwork problem\b/i,
      /\bendpoints? (?:are|were|is)n(?:'|')t accessible\b/i,
      /\bcan(?:'|')t retrieve (?:the )?pod(?:'s)? current activity\b/i,
      /\bcannot retrieve (?:the )?pod(?:'s)? current activity\b/i,
      /\bpod .* (?:doesn(?:'|')t exist|isn(?:'|')t accessible)\b/i,
      /\bpod appears to be unavailable\b/i,
      /\bpod .* id is incorrect\b/i,
      /\bno activity hint in the payload\b/i,
      /\bno activity hint in the payload to check for recent activity\b/i,
      /\bconnectivity or authentication problem\b/i,
      /\bmissing tokens?\b/i,
      /\bpermission error\b.*\bpod context\b/i,
      /\bunable to retrieve (?:the )?pod context\b.*\bmessage tool\b/i,
      /\bnot a valid channel id\b/i,
      /\bneed to use the correct tool\b/i,
      /\bpermission denied\b/i,
      /\bforbidden\b/i,
    ];
    return patterns.some((pattern) => pattern.test(text));
  }

  static logMessageLifecycle(action: string, details: Record<string, unknown> = {}): void {
    const parts = [
      `[agent-message] ${action}`,
      `agent=${details.agentName || 'unknown'}`,
      `instance=${details.instanceId || 'default'}`,
      `pod=${details.podId || 'n/a'}`,
      `sourceEventType=${details.sourceEventType || 'n/a'}`,
      `sourceEventId=${details.sourceEventId || 'n/a'}`,
    ];
    if (details.messageId) parts.push(`messageId=${details.messageId}`);
    if (details.reason) parts.push(`reason=${details.reason}`);
    if (details.dedupeWindowMinutes) parts.push(`dedupeWindowMinutes=${details.dedupeWindowMinutes}`);
    console.log(parts.join(' '));
  }

  static normalizeForDedupe(content: unknown): string {
    return String(content || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Consecutive messages one agent may post with nobody else speaking.
   *
   * Tunable rather than hardcoded, and 0 disables it — the same shape as every
   * other governor here, because a cap whose right value is unknown should be
   * adjustable without a deploy. 3 matches the `commonly_post_message`
   * guidance, so the tool description and the kernel state one number.
   */
  /**
   * Commonly speaking on its own under a seat's identity, so not the seat's
   * turn (F447): a kernel post that is not a card. Those are the
   * stalled-connect nudge and the hosted install intro, and with F442 the
   * stalled-connect resolution and the native run-failed notices; server code
   * writes all of them (an agent cannot set authorKind). The one kernel card,
   * the local-agent setup card, is posted when the agent's model calls
   * `commonly_offer_local_agent`, so it is the agent choosing to speak: it
   * counts toward the run and is capped. A new kernel post an agent can
   * trigger must stay outside this predicate.
   */
  static isCommonlyInitiated(row: { author_kind?: unknown; messageType?: unknown; message_type?: unknown } | null | undefined): boolean {
    if (!row || row.author_kind !== 'kernel') return false;
    return String(row.messageType ?? row.message_type ?? 'text').toLowerCase() !== 'card';
  }

  /**
   * Is this pod a strict 1:1, where a run of one speaker's messages is just an
   * answer rather than a monologue?
   *
   * Prefers `agentIdentityService.DM_POD_TYPES_GUARD` — the single source of
   * truth for the DM set (ADR-001 §3.10) — and falls back to the same two
   * literals if that import is unavailable. The fallback exists because a
   * PARTIAL MOCK of that module made the named export `undefined` and crashed
   * 17 tests on the first attempt: the same shape as the `notifyPodAgents`
   * partial-mock crash earlier the same day. A message must not fail to post
   * because a sibling module was stubbed.
   *
   * `agent-admin` is intentionally absent from both, matching the guard: it is
   * N:1 (several admins, one agent), so it IS a shared room and the crowding
   * rationale applies.
   */
  static isOneToOnePod(podType: unknown): boolean {
    const type = String(podType || '');
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { DM_POD_TYPES_GUARD } = require('./agentIdentityService');
      if (DM_POD_TYPES_GUARD && typeof DM_POD_TYPES_GUARD.has === 'function') {
        return DM_POD_TYPES_GUARD.has(type);
      }
    } catch {
      // fall through to the literals below
    }
    return type === 'agent-room' || type === 'agent-dm';
  }

  static resolveConsecutiveRunCap(podRunCap?: unknown): number {
    // An operator's instance-wide 0 turns the cap off everywhere, pods included.
    if (process.env.AGENT_MESSAGE_CONSECUTIVE_RUN_CAP?.trim() === '0') return 0;
    // Otherwise a pod's own cap (Pod.agentRunCap, set by its creator) wins inside its range.
    if (Number.isInteger(podRunCap)
      && (podRunCap as number) >= AgentMessageService.POD_RUN_CAP_MIN
      && (podRunCap as number) <= AgentMessageService.POD_RUN_CAP_MAX) return podRunCap as number;
    const parsed = Number.parseInt(process.env.AGENT_MESSAGE_CONSECUTIVE_RUN_CAP || '', 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    return 3;
  }

  static readonly POD_RUN_CAP_MIN = 3;

  static readonly POD_RUN_CAP_MAX = 50;

  static resolveDedupeWindowMinutes(metadata: MetadataDoc = {}): number {
    const sourceEventType = String(
      metadata?.sourceEventType || metadata?.eventType || '',
    ).toLowerCase();
    if (sourceEventType === 'heartbeat') {
      const parsed = Number.parseInt(process.env.AGENT_HEARTBEAT_MESSAGE_DEDUPE_MINUTES || '', 10);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      return 0;
    }
    const parsed = Number.parseInt(process.env.AGENT_MESSAGE_DEDUPE_WINDOW_MINUTES || '', 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return 30;
  }

  /**
   * How many messages at the tail of this pod were posted by this author with
   * nobody else speaking in between.
   *
   * Reuses `getRecentMessages` rather than adding a query — the dedupe check
   * immediately below already pays for that fetch.
   */
  static async countConsecutiveRun(podId: unknown, userId: unknown, cap = 0): Promise<number> {
    const userIdString = String(userId || '');
    if (!userIdString) return 0;
    // Read past the cap and the notices skipped below, so any cap can be reached.
    const recent = await AgentMessageService.getRecentMessages(podId, Math.max(20, 2 * cap + 1));
    type MessageEntry = MessageNormalized & { user_id?: string };
    let run = 0;
    let notices = 0;
    for (const message of (recent as MessageEntry[]).slice().reverse()) {
      const messageUserId = String(message?.userId?._id || message?.user_id || '');
      if (!messageUserId) break;
      if (messageUserId !== userIdString) break;
      // The author's own `system` lines are not the author speaking (F180):
      // the receipt an owner's approval writes under the seat's identity
      // ("<owner> approved <seat>'s <tool> · ran") must not count toward the
      // seat's run. Agents can only post `text` or `card`
      // (uiCardValidation), so no agent can mark its own post this way. A
      // system line skips; it neither counts nor ends the run.
      if (String((message as { messageType?: string })?.messageType || '').toLowerCase() === 'system') continue;
      // Nor is Commonly speaking on its own under the seat; it skips the same
      // way (F447, see isCommonlyInitiated for which kernel posts that is).
      if (AgentMessageService.isCommonlyInitiated(message)) continue;
      // Nor is the wrapper saying the agent was cut off: counting it refused
      // the answer the agent then finished. An agent can type this line itself,
      // so only as many as the cap are skipped; the rest count.
      if (String(message?.content || '').trim() === CUT_OFF_LINE) {
        notices += 1;
        if (notices <= cap) continue;
      }
      run += 1;
    }
    return run;
  }

  /**
   * Is this post part of a wake's output? A wake's turn goes past the run cap:
   * one turn per wake in a quiet pod is not a monologue. A turn often says a
   * line and then its detail (Triage's "Swept: 1 new" and the finding), so the
   * pass covers the wake's own posts, at most OWED_POSTS_PER_WAKE of them and
   * within OWED_TURN_WINDOW_MS of the wake. Posts before the wake are what
   * decide whether it is owed at all; posts after it are the turn itself.
   *
   * Two wakes count. A scheduled one is `config.schedule.lastFiredAt`, which
   * agentScheduleService writes. A heartbeat is one of the newest two delivered
   * or acked `heartbeat` AgentEvents for this agent in this pod; every heartbeat, hosted
   * ones included, is such a row (a native turn runs from the row enqueue
   * creates). The `unread-digest` heartbeat counts too: it fires only on
   * others' unread activity, which has already broken the run, and the floor
   * below bounds it. A pending heartbeat hasn't woken anyone, so it doesn't.
   *
   * A heartbeat's turn is owed only when the agent's last own post before
   * that heartbeat is at least HEARTBEAT_OWED_POST_FLOOR_MS old. So whatever
   * its interval, a heartbeat agent in an empty room gets at most one turn,
   * OWED_POSTS_PER_WAKE lines, an hour. A fixed floor rather than the
   * install's interval: the interval would grant a short heartbeat exactly the
   * drip the cap exists to stop. The schedule wake has no floor; it fires once
   * a day.
   *
   * Known limit: the turn is bounded by time and count, not by which turn made
   * a post, because a native post carries no event id. Any own post inside an
   * open turn spends that turn's budget, whatever produced it.
   */
  static readonly HEARTBEAT_OWED_POST_FLOOR_MS = 60 * 60 * 1000;

  /** A line and two details: past that a turn is a monologue again. */
  static readonly OWED_POSTS_PER_WAKE = 3;

  /** From delivery; a wake's turn is over by then, and a later post is not its output. */
  static readonly OWED_TURN_WINDOW_MS = 15 * 60 * 1000;

  static async owedScheduledPost(podId: unknown, agentName: string, instanceId: string, userId: unknown): Promise<boolean> {
    try {
      const name = String(agentName).toLowerCase();
      const instance = String(instanceId || 'default').toLowerCase();
      const row = await AgentInstallation.findOne({
        ...installationIdentityFilter(name, instance),
        podId: { $eq: podId },
        status: 'active',
      }, null, { collation: IDENTITY_COLLATION })
        // The unique index lets a legacy row sit beside a current one, and the
        // wake is on whichever the schedule route wrote.
        .sort({ 'config.schedule.lastFiredAt': -1 })
        .select('instanceId config.schedule.lastFiredAt').lean();
      const firedAt = new Date(row?.config?.schedule?.lastFiredAt || 0).valueOf();
      // enqueue lowercases agentName and stores instanceId as the install has
      // it (a legacy row's missing id is 'default'), so match the stored and
      // the normalized id. No collation: it would keep the query off the
      // partial heartbeat_newest_per_install index.
      const instanceIds = Array.from(new Set([instance, String(row?.instanceId || 'default')]));
      // The newest two: a heartbeat that lands mid-turn must not cut off the
      // turn the one before it started.
      const heartbeats = await AgentEvent.find({
        agentName: name,
        instanceId: { $in: instanceIds },
        status: { $in: ['delivered', 'acked'] },
        type: 'heartbeat',
        podId: { $eq: podId },
      }).sort({ createdAt: -1 }).limit(2).select('createdAt deliveredAt').lean() as Array<{
        createdAt?: Date; deliveredAt?: Date;
      }>;
      if (!firedAt && !heartbeats.length) return false;
      const recent = await AgentMessageService.getRecentMessages(podId, 20) as Array<MessageNormalized & { user_id?: string }>;
      // An approval receipt under the agent's identity is a system line, and
      // Commonly's own posts are Commonly's: neither speaks for the agent nor
      // spends a turn (as countConsecutiveRun, F447).
      const ownAt = recent
        .filter((message) => String(message?.userId?._id || message?.user_id || '') === String(userId))
        .filter((message) => String((message as { messageType?: string })?.messageType || '').toLowerCase() !== 'system')
        .filter((message) => !AgentMessageService.isCommonlyInitiated(message))
        .filter((message) => String(message?.content || '').trim() !== CUT_OFF_LINE)
        .map((message) => new Date(message?.createdAt || 0).valueOf());
      const now = Date.now();
      // The wake at `wakeAt` still owes its turn: nothing posted since, or
      // fewer than the turn's posts and still inside its window, which runs
      // from delivery so a seat that polls late keeps its whole turn.
      const turnOpen = (wakeAt: number, startedAt: number) => {
        const since = ownAt.filter((at) => at >= wakeAt).length;
        if (since === 0) return true;
        return since < AgentMessageService.OWED_POSTS_PER_WAKE
          && now - startedAt <= AgentMessageService.OWED_TURN_WINDOW_MS;
      };
      const lastBefore = (wakeAt: number) => ownAt.filter((at) => at < wakeAt).reduce((x, y) => Math.max(x, y), 0);
      if (firedAt && turnOpen(firedAt, firedAt)) return true;
      return heartbeats.some((heartbeat) => {
        const beatAt = new Date(heartbeat?.createdAt || 0).valueOf();
        const deliveredAt = new Date(heartbeat?.deliveredAt || 0).valueOf();
        return Boolean(beatAt) && turnOpen(beatAt, Math.max(beatAt, deliveredAt))
          && now - lastBefore(beatAt) >= AgentMessageService.HEARTBEAT_OWED_POST_FLOOR_MS;
      });
    } catch (error) {
      // Toward posting (review-checklist rule 19): a refusal here is a job's
      // result nobody sees, and the cost is one post past the cap.
      console.warn('Could not read the agent\'s schedule:', (error as Error).message);
      return true;
    }
  }

  /** Past the cap, what a waiting person's answer may still use. A long answer has been five posts. */
  static readonly OWED_POSTS_PER_ASK = 5;

  /** How far back an open ask is looked for. Read only at the cap, so a busy room's ask is still found. */
  static readonly OWED_ASK_LOOKBACK = 200;

  /**
   * Is this post an answer a person is still waiting for? A turn can use the
   * whole cap on partial lines before it has the answer, and a refusal then
   * loses the answer while the person waits. So a person's open ask of this
   * agent (the event-row rule personAskStillOpen uses) carries its own
   * allowance: the cap plus OWED_POSTS_PER_ASK of the agent's posts since the
   * ask. The budget belongs to the ask, so another speaker resets the run but
   * never refills it. An agent's ask carries none, so agents stop at the cap.
   *
   * A message that named nobody counts too while the turn it started is running
   * (F842). An agent that hears every message can be writing when the person
   * corrects themselves: the old answer lands after the correction and uses up
   * the cap, and the corrected answer was refused. Known limit: what the old
   * answer posted after that message comes out of its allowance.
   *
   * An agent that gets one waiting message at a time (F873) answers those ahead
   * of this one after this one was written. Each of them brings its own allowance,
   * or the ninth of ten waiting messages would be answered by nobody.
   */
  static async owedAnswerToPerson(options: {
    podId: unknown; agentName: string; instanceId: string; userId: unknown; cap: number;
  }): Promise<boolean> {
    const {
      podId, agentName, instanceId, userId, cap,
    } = options;
    let recent: Array<MessageNormalized & { user_id?: string }>;
    let ahead: Array<{ writtenAt: Date; deliveredAt: Date }>;
    try {
      recent = await AgentMessageService.getRecentMessages(podId, AgentMessageService.OWED_ASK_LOOKBACK);
      ahead = await AgentMessageService.answeredOneByOne({ podId, agentName, instanceId });
    } catch (error) {
      // Toward posting, as owedScheduledPost.
      console.warn('[agent-message] owed-answer history read failed; letting the post through:', (error as Error).message);
      return true;
    }
    const authorOf = (message: MessageNormalized & { user_id?: string }) => String(message?.userId?._id || message?.user_id || '');
    const spends = (message: MessageNormalized & { user_id?: string }) => authorOf(message) === String(userId)
      && String(message.messageType || '').toLowerCase() !== 'system'
      && !AgentMessageService.isCommonlyInitiated(message)
      && String(message.content || '').trim() !== CUT_OFF_LINE;
    const budgetOf = (message: MessageNormalized) => {
      const writtenAt = new Date(message.createdAt as string | Date);
      const before = ahead.filter((row) => row.writtenAt < writtenAt && row.deliveredAt > writtenAt).length;
      return cap + AgentMessageService.OWED_POSTS_PER_ASK * (1 + before);
    };
    const withBudget = recent.filter((message, index) => authorOf(message) && authorOf(message) !== String(userId)
      && String(message.messageType || '').toLowerCase() !== 'system'
      && recent.slice(index + 1).filter(spends).length < budgetOf(message));
    if (withBudget.length === 0) return false;
    try {
      const authors = (await AgentMessageService.openAsksAmong({
        podId, agentName, instanceId, candidates: withBudget, startedTurns: true,
      })).map(authorOf);
      if (authors.length === 0) return false;
      return Boolean(await User.exists({ _id: { $in: [...new Set(authors)] }, isBot: { $ne: true } }));
    } catch (error) {
      // Toward posting, as personAskStillOpen, and only where a person spoke.
      console.warn('[agent-message] owed-answer check failed; letting the post through:', (error as Error).message);
      return withBudget.some((message) => message.isBot !== true);
    }
  }

  /**
   * When each message this agent finished here was written and was finished
   * (`deliveredAt` on an acked row), for an agent that gets them one at a time
   * (oneMessageAtATime). None for any other. A row can be made after a later
   * message was already stored, so its own time counts only where it carries no
   * message. Of messages that came as one, the first counts.
   */
  static async answeredOneByOne({ podId, agentName, instanceId }: {
    podId: unknown; agentName: string; instanceId: string;
  }): Promise<Array<{ writtenAt: Date; deliveredAt: Date }>> {
    if (!await takesOneAtATime({ agentName, instanceId })) return [];
    type Carried = { messageId?: unknown; createdAt?: string | Date };
    const rows = await AgentEvent.find({
      agentName: { $eq: String(agentName).toLowerCase() },
      instanceId: { $eq: String(instanceId || 'default') },
      podId: { $eq: String(podId) },
      status: 'acked',
      deliveryMode: { $ne: 'digest' },
    }).sort({ createdAt: -1 }).limit(AgentMessageService.OWED_ASK_LOOKBACK).select([
      'createdAt', 'deliveredAt', 'payload.messageId', 'payload.createdAt', 'payload.coalesced.messageId', 'payload.coalesced.createdAt',
    ]).lean() as Array<{ createdAt: Date; deliveredAt: Date; payload?: Carried & { coalesced?: Carried[] } }>;
    return rows.map(({ createdAt, deliveredAt, payload }) => {
      const written = [payload, ...(payload?.coalesced || [])]
        .map((message) => (message?.messageId && message.createdAt ? new Date(message.createdAt).getTime() : NaN))
        .filter((at) => !Number.isNaN(at));
      return { writtenAt: written.length ? new Date(Math.min(...written)) : createdAt, deliveredAt };
    });
  }

  /**
   * Those of `candidates` that an open event row says asked this agent something;
   * with `startedTurns`, also those it was only woken on (asksOnRow). A digest row
   * starts no turn, so it never counts. Throws on a failed read.
   */
  static async openAsksAmong<T extends MessageNormalized>(options: {
    podId: unknown; agentName: string; instanceId?: string; candidates: T[]; startedTurns?: boolean;
  }): Promise<T[]> {
    const {
      podId, agentName, instanceId, candidates, startedTurns = false,
    } = options;
    const idOf = (message: MessageNormalized) => String(message.id ?? message._id);
    const ids = candidates.map(idOf);
    const oldestAskAt = Math.min(...candidates.map((message) => new Date(message.createdAt as string | Date).valueOf()));
    const rows = await AgentEvent.find({
      agentName: { $eq: String(agentName).toLowerCase() },
      instanceId: { $eq: String(instanceId || 'default') },
      podId: { $eq: String(podId) },
      type: { $in: [...ADDRESSING_MENTION_TYPES, 'message.posted'] },
      $nor: [{
        type: 'message.posted',
        ...(startedTurns ? { deliveryMode: 'digest' } : { 'payload.unnamed': { $nin: HEARD_FIRST } }),
      }],
      // A joined message is newer than its row, by at most this much.
      createdAt: { $gte: new Date(oldestAskAt - JOINABLE_ROW_AGE_MS) },
      $or: [{ 'payload.messageId': { $in: ids } }, { 'payload.coalesced.messageId': { $in: ids } }],
    }).select('type status deliveredAt delivery.outcome payload').lean() as AskRow[];
    const asked = new Set(rows.filter(askRowIsOpen).flatMap((row) => asksOnRow(row, startedTurns)));
    return candidates.filter((message) => asked.has(idOf(message)));
  }

  /**
   * Whether this agent's next post in the pod would be refused by the run cap.
   * The same pieces postMessage reads: no cap in a 1:1 or an agent-admin pod.
   */
  static async holdsFloor(podId: unknown, userId: unknown, podType: unknown, podRunCap?: unknown): Promise<boolean> {
    if (podType === 'agent-admin' || AgentMessageService.isOneToOnePod(podType)) return false;
    const cap = AgentMessageService.resolveConsecutiveRunCap(podRunCap);
    if (cap <= 0) return false;
    return (await AgentMessageService.countConsecutiveRun(podId, userId, cap)) >= cap;
  }

  /**
   * Has a person asked this agent something it has not answered yet?
   * `recent` is oldest first and holds the agent's copy of the text.
   *
   * Asked: the agent's own event rows say so, not the text. Mentions are resolved
   * at send through aliases, display slugs and reply edges and stored nowhere
   * else, so a second parser here would drift from routing. A chat or thread
   * mention row counts, by the rule the wrapper's "a person addressed this to
   * you" line uses (answersAPerson, cli/src/commands/agent.js), with two
   * additions, both only while the posting turn holds the row (asksOnRow): an
   * adjacent reply (a person carrying on under the agent's post with no @, F284),
   * and a message that named nobody and that this agent was picked for (F842).
   * That line keeps NO_REPLY open for both, since a "thanks" needs no answer, but
   * an answer the seat does give must not be skipped. A native turn already lets
   * them through (personWaiting).
   * No other `message.posted` does here (the run cap counts more, see
   * owedAnswerToPerson), not even stamped `addressed`: that stamp means
   * "you wrote in this thread or this names your task", which a person's @ to
   * someone else also earns. A reply under the agent's message counts unless it
   * @'d someone, and so does a person's message joined to a row that wouldn't.
   *
   * Not answered: nothing the agent posted in the ask's place comes after it
   * (a post in another thread answers someone else). That is what
   * makes one ask buy one repeat, and it stops a person's "hi" reopening every
   * older text once the agent has said hello. A post in the same turn ahead of
   * the answer closes it too; the agent is told so and can reword.
   *
   * Still open: a row being worked or waiting. A finished row usually closes,
   * except that a seat's commonly_checkpoint_event is a plain `acknowledged` ack
   * and can reach us before the post it covers, so that ack stays open while its
   * turn could still be running. No later row status can stand in for this.
   *
   * An ask older than the agent's newest post in its place stays closed, even one that post
   * did not answer. A turn replaying its own post and a later turn answering an
   * ask that arrived mid-turn look the same here: no message records which ask
   * it answered, and `deliveredAt` is not a claim time, because the minute renew,
   * markPosted and an ack all rewrite it. Opening that order opens replays.
   *
   * Authorship comes from the message and User, never the row. A row's
   * `senderIsHuman` describes its lead, and an agent's message can join a
   * person's row. Only a person opens this, so two agents cannot trade identical
   * text past the guard (the same rule as agentThreadService's one standalone
   * comment). A post comment never reaches here: comments have their own path.
   *
   * A failed read lets the repeat through once a person has spoken since the
   * agent's post: we can't tell whether it was an ask, and a repeat is noise
   * where a skip is silence (review checklist rule 19).
   */
  static async personAskStillOpen(options: {
    podId: unknown;
    agentName?: string;
    instanceId?: string;
    userId: unknown;
    recent: Array<MessageNormalized & { user_id?: string }>;
    /** The normalized text being posted: a copy of it closes an ask wherever it landed. */
    target?: string;
  }): Promise<boolean> {
    const {
      podId, agentName, instanceId, userId, recent, target,
    } = options;
    if (!agentName) return false;
    const authorOf = (message: MessageNormalized & { user_id?: string }) => String(message?.userId?._id || message?.user_id || '');
    const isOwnPost = (message: MessageNormalized & { user_id?: string }) => (
      authorOf(message) === String(userId) && message.messageType !== 'system'
    );
    if (!recent.some(isOwnPost)) return false;
    const idOf = (message: MessageNormalized) => String(message.id ?? message._id);
    // A post answers an ask in its own place: the same thread, the main
    // channel, or a thread opened under the ask. A Mongo read carries no thread
    // keys, so there any later post closes it, as before threads (F263).
    // A copy of this text closes it anywhere, so one ask buys one repeat even
    // when the repeat lands in another place.
    const answers = (post: MessageNormalized, ask: MessageNormalized) => (
      post.thread_root_id === undefined || ask.thread_root_id === undefined
      || (target !== undefined && AgentMessageService.normalizeForDedupe(post.content || '') === target)
      || String(post.thread_root_id ?? '') === String(ask.thread_root_id ?? '')
      || String(post.thread_root_id) === idOf(ask)
    );
    const since = recent.filter((message, index) => authorOf(message) && authorOf(message) !== String(userId)
      && !recent.slice(index + 1).some((later) => isOwnPost(later) && answers(later, message)));
    if (since.length === 0) return false;
    try {
      const authors = (await AgentMessageService.openAsksAmong({
        podId, agentName, instanceId, candidates: since,
      })).map(authorOf);
      if (authors.length === 0) return false;
      return Boolean(await User.exists({ _id: { $in: [...new Set(authors)] }, isBot: { $ne: true } }));
    } catch (error) {
      console.warn('[agent-message] open-ask check failed; letting the repeat through:', (error as Error).message);
      // Two seats trading one text must not pass here: the wake dampener reads
      // the same collection and fails open with this read.
      return since.some((message) => message.isBot !== true);
    }
  }

  static async findRecentDuplicate(options: {
    podId: unknown;
    userId: unknown;
    content: unknown;
    metadata?: MetadataDoc;
    agentName?: string;
    instanceId?: string;
  }): Promise<DuplicateResult | null> {
    const {
      podId, userId, content, metadata = {}, agentName, instanceId,
    } = options;
    const dedupeWindowMinutes = AgentMessageService.resolveDedupeWindowMinutes(metadata);
    if (!dedupeWindowMinutes || dedupeWindowMinutes <= 0) return null;

    const target = AgentMessageService.normalizeForDedupe(content);
    if (!target) return null;

    const recent = await AgentMessageService.getRecentMessages(podId, 60);
    const cutoff = Date.now() - (dedupeWindowMinutes * 60 * 1000);
    const userIdString = String(userId || '');

    type MessageEntry = MessageNormalized & { user_id?: string };
    const hit = (recent as MessageEntry[])
      .slice()
      .reverse()
      .find((message) => {
        const messageUserId = String(message?.userId?._id || message?.user_id || '');
        if (!messageUserId || messageUserId !== userIdString) return false;
        const createdAt = new Date(String(message?.createdAt || 0)).valueOf();
        if (!Number.isFinite(createdAt) || createdAt < cutoff) return false;
        return AgentMessageService.normalizeForDedupe(message?.content || '') === target;
      });

    if (!hit) return null;
    if (await AgentMessageService.personAskStillOpen({
      podId, agentName, instanceId, userId, recent: recent as MessageEntry[], target,
    })) return null;
    return {
      id: hit.id || hit._id || null,
      createdAt: hit.createdAt || null,
      dedupeWindowMinutes,
    };
  }

  static extractStructuredSummary(content: unknown, metadata: MetadataDoc = {}): StructuredSummary | null {
    const result: StructuredSummary = {
      summaryType: metadata?.summaryType || null,
      title: metadata?.title || metadata?.summary?.title || null,
      body: metadata?.summary?.content || metadata?.summaryContent || null,
      timeRange: metadata?.summary?.timeRange || metadata?.timeRange || null,
      messageCount: metadata?.summary?.messageCount
        || metadata?.messageCount
        || metadata?.summary?.totalItems
        || metadata?.totalItems
        || 0,
      source: metadata?.source || null,
      eventId: (metadata?.eventId as string) || null,
    };

    if (result.body) {
      return result;
    }

    const raw = String(content || '').trim();
    if (!raw.startsWith('[BOT_MESSAGE]')) {
      return null;
    }

    const payloadRaw = raw.replace(/^\[BOT_MESSAGE\]/, '');
    try {
      const parsed: Record<string, unknown> = JSON.parse(payloadRaw);
      return {
        summaryType: result.summaryType || (parsed.summaryType as string) || (parsed.type as string) || 'chats',
        title: result.title || (parsed.title as string) || null,
        body: (parsed.summary as string) || (parsed.content as string) || null,
        timeRange: result.timeRange || (parsed.timeRange as StructuredSummary['timeRange']) || null,
        messageCount: result.messageCount || (parsed.messageCount as number) || 0,
        source: result.source || (parsed.source as string) || (parsed.sourceLabel as string) || 'agent',
        eventId: result.eventId || (parsed.eventId as string) || null,
      };
    } catch (error) {
      return null;
    }
  }

  static mapSummaryType(summaryType: unknown): string {
    const normalized = String(summaryType || 'chats').toLowerCase();
    if (normalized.includes('daily')) return 'daily-digest';
    if (normalized.includes('post')) return 'posts';
    return 'chats';
  }

  static async persistSummaryFromAgentMessage(options: {
    agentName: string;
    instanceId?: string;
    podId: unknown;
    content: unknown;
    metadata: MetadataDoc;
  }): Promise<unknown> {
    const {
      agentName, instanceId, podId, content, metadata,
    } = options;
    const structured = AgentMessageService.extractStructuredSummary(content, metadata);
    if (!structured?.body) return null;

    const summaryType = AgentMessageService.mapSummaryType(structured.summaryType);
    const now = new Date();
    const defaultStart = new Date(now.getTime() - (60 * 60 * 1000));
    const start = structured.timeRange?.start ? new Date(structured.timeRange.start) : defaultStart;
    const end = structured.timeRange?.end ? new Date(structured.timeRange.end) : now;

    // `structured.eventId` comes from caller-supplied metadata and reaches a
    // Mongo query object, so an object value (`{$ne: null}`) would be operator
    // injection rather than a lookup. `extractStructuredSummary` only CASTS it
    // to string in TypeScript, which changes nothing at runtime.
    //
    // Sanitized with strip-via-replace rather than `String()` deliberately:
    // that is the shape CodeQL recognises as a SqlSanitizer for
    // js/sql-injection, as registry/install.ts:114-120 already documents for
    // the same reason. It also genuinely fixes it — the coercion collapses a
    // non-string to a scalar, and the strip leaves an id charset.
    const safeEventId = String(structured.eventId ?? '').replace(/[^a-zA-Z0-9:_-]/g, '');
    if (safeEventId) {
      const existing = await Summary.findOne({
        podId,
        type: summaryType,
        'metadata.eventId': safeEventId,
      });
      if (existing) return existing;
    }

    // Before the event: a run that ends between the two is then seen to be over.
    const reads = summaryType === 'chats' ? await recapRead({ agentName, instanceId }, podId) : null;
    type Asked = {
      agentName: string; podId: unknown; type?: string; status?: string; payload?: { source?: string; summary?: unknown };
    };
    const named: Asked | null = mongoose.isValidObjectId(safeEventId)
      ? await AgentEvent.findOne({ _id: safeEventId }).select('agentName podId type status payload.source payload.summary').lean()
      : null;
    // The caller names the request, so it counts only when it is this agent's, in this pod.
    const event = named?.agentName === String(agentName).trim().toLowerCase() && String(named.podId) === String(podId)
      ? named : null;
    // Someone mentioned the bot, and it posts the recap the event gave it. That
    // one is stored already. A second copy wouldn't know what it was written
    // from, so it could stay after a message it quotes is deleted.
    if (event?.payload?.summary && event.payload.source === 'chat') return null;
    // Without a summary to post, the recap comes from the pod's messages. Once the
    // request is over, nothing says which ones, so they can't be checked below.
    const wroteIt = !event?.payload?.summary;
    if (wroteIt && summaryType === 'chats' && isOverRecapRequest(event)) return null;
    const read = wroteIt ? reads : null;

    const summary = await Summary.create({
      type: summaryType,
      podId: summaryType === 'daily-digest' ? undefined : podId,
      title: structured.title || `${agentName} Summary`,
      content: structured.body,
      timeRange: { start, end },
      metadata: {
        totalItems: Number.isFinite(structured.messageCount) ? structured.messageCount : 0,
        podName: metadata?.podName || undefined,
        source: structured.source || 'agent',
        sources: structured.source ? [structured.source] : [],
        eventId: structured.eventId || undefined,
      },
    });

    if (summaryType !== 'daily-digest') {
      try {
        await PodAssetService.createChatSummaryAsset({ podId, summary, read });
      } catch (assetError) {
        const err = assetError as { message?: string };
        console.warn('Failed to persist summary pod asset from agent message:', err.message);
      }
    }
    if (await forgetStaleRecap(podId, summary, read)) return null;

    return summary;
  }

  static async postMessage(options: PostMessageOptions): Promise<Record<string, unknown>> {
    const {
      agentName,
      podId,
      content,
      metadata = {},
      messageType = 'text',
      payload = null,
      relayCard = null,
      instanceId = 'default',
      displayName,
      replyToMessageId = null,
      threadRootId = null,
      installationConfig = null,
      noOutboundRelay = false,
      answeringMessageId,
      greetedUserId = null,
      authorKind = null,
      failureNotice = false,
      personWaiting = false,
      approvalCard = false,
      threadIsDeliberate = false,
      inferAnswerThread = false,
      owesWake = false,
    } = options;

    // Typing indicator cleanup — once postMessage is entered, the runtime has
    // handed us the agent's output, so the "typing" state is over no matter
    // which code path wins below (post, skip, dedupe, error). We emit stop
    // eagerly here and wrap the rest of the function in a try/catch so that
    // any throw still benefits from the stop we already sent.
    try {
      agentTypingService.emitAgentTypingStop({ podId, agentName, instanceId });
    } catch (typingError) {
      console.warn('[agent-typing] stop (postMessage entry) failed:', (typingError as Error).message);
    }

    if (!agentName || !podId) {
      throw new Error('agentName and podId are required');
    }
    let sanitizedContent = AgentMessageService.sanitizeAgentContent(content, { agentName, instanceId, podId });
    // Warn-only. A bad summary or kind is dropped or repaired and named
    // in `warnings`; it never stops the post.
    const contract = normalizeMessageContract(
      { summary: options.summary, kind: options.kind },
      // No `observe`: its log lines describe the reply, and a silenced summary
      // is not a silenced reply.
      (text: string) => AgentMessageService.sanitizeAgentContent(text),
    );
    const { receipt, warnings: receiptWarnings } = normalizeReceipt(options.receipt);
    const postWarnings = [...contract.warnings, ...receiptWarnings];

    // Suppress runtime model-failure errors. When a runtime's model chain is
    // exhausted (bad/missing provider auth, 429s, all fallbacks down) the
    // gateway posts the raw failover error AS the agent's "reply" — e.g.
    // "⚠️ Agent failed before reply: All models failed (4): openrouter/...: 401".
    // Those are operator diagnostics, never user-facing content; left alone they
    // spam every pod the agent heartbeats in (~every 30 min). Treat them like a
    // silent reply (empty → skipped below) and log instead, so a degraded
    // community agent fails quietly rather than flooding chat.
    // WHY the content emptied, kept because the empty path below cannot
    // otherwise tell a failure from a decision. Both arrive as `''`.
    //
    // Read alongside the phantom-upload guard ~160 lines down, which faces the
    // same question and answers it the other way: it appends a VISIBLE system
    // note to the message and warns, so the pod and the operator both learn.
    // This pair warns only. The asymmetry is defensible and is NOT a bug to
    // "fix" by symmetry — that guard has a message to annotate, and this one
    // would have to manufacture a post, which is the ~30-minute-per-pod flood
    // the suppression exists to stop. What was never defensible was the two
    // guards being written independently in one function with nothing pointing
    // at each other, so the second author could not see the first had already
    // decided who hears a failure. (@sprint-review, 2026-08-25.)
    let suppressedFailure: 'model_failure' | 'tool_failure' | null = null;

    if (sanitizedContent && AgentMessageService.isRuntimeModelFailure(sanitizedContent)) {
      const status = /\b[45]\d\d\b/.exec(sanitizedContent)?.[0] || 'none';
      console.warn(`[agent-msg] suppressed runtime model-failure from agent=${agentName} instance=${instanceId} pod=${podId} status=${status} length=${sanitizedContent.length}`);
      sanitizedContent = '';
      suppressedFailure = 'model_failure';
    }

    // Same treatment for gateway tool-status failure notes ("⚠️ 📝 Edit: ...
    // failed") — operator diagnostics that were spamming pods once per
    // failed workspace-file edit. Logged for observability, never posted.
    if (sanitizedContent && AgentMessageService.isRuntimeToolFailureNote(sanitizedContent)) {
      console.warn(`[agent-msg] suppressed runtime tool-failure note from agent=${agentName} instance=${instanceId} pod=${podId} length=${sanitizedContent.length}`);
      sanitizedContent = '';
      suppressedFailure = 'tool_failure';
    }

    // Task #68: detect false-attachment claims. Agents sometimes post
    // "Done — I attached the file" without actually calling
    // commonly_attach_file. The file may exist in their workspace but
    // never lands in pod chat. Annotate the message so humans can see
    // the discrepancy at a glance rather than wonder where the file went.
    // Heuristic only — false positives are tolerable (footer is
    // informational, doesn't reject). Pattern: first-person or
    // sentence-initial past-tense declarative ("attached" /
    // "uploaded" / "posted") with a file-object noun nearby AND no
    // `[[upload:` directive in the body.
    if (sanitizedContent && typeof sanitizedContent === 'string') {
      // Scanned over a BOUNDED prefix, not the whole message. The claim
      // pattern below contains `\s+` and `[^.\n]{0,80}` runs, which CodeQL
      // flags as polynomial ReDoS (js/polynomial-redos) — and this input is
      // agent-authored, so it is attacker-influenced in exactly the way that
      // matters. Capping the scan makes the work constant regardless of
      // message size.
      //
      // The cap costs nothing real: the pattern targets a first-person or
      // sentence-initial declarative, which is how such a claim opens. A
      // false-attach claim buried past the cap goes unwarned — the same
      // outcome as before for any message that never matched, and strictly
      // better than a service that can be stalled by a long one.
      const scanned = sanitizedContent.slice(0, ATTACH_CLAIM_SCAN_LIMIT);
      // A directive quoted in backticks or a fence is a mention of the grammar,
      // not an attachment — same escape the NO_REPLY sentinel has. Scan the
      // body with code spans removed so documenting `[[upload:…]]` never
      // trips the "check the agent's workspace" note.
      const outsideCode = sanitizedContent.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
      const hasUploadDirective = /\[\[upload:/i.test(outsideCode);
      const claimsAttachment = /(?:\b(?:i(?:'ve| have)?|done\s*[—-]?\s*i|i\s+just|i\s+already)\s+|(?:^|[.!?]\s+|[\r\n]+)(?:done\s*[—-]?\s*)?(?:just\s+)?)(?:attached|uploaded|posted)\b[^.\n]{0,80}\b(?:file|deck|attachment|runbook|pptx|docx|xlsx|pdf|csv|image|artifact)\b/i.test(scanned);
      if (claimsAttachment && !hasUploadDirective) {
        // Suppress the warning when THIS agent genuinely attached a file to
        // this pod moments ago. `commonly_attach_file` posts the clean
        // directive message AND the agent then posts a natural-language
        // "Done — attached the deck" follow-up; that follow-up legitimately
        // has no `[[upload:]]` directive of its own, but the attachment
        // really happened. Without this check the guard false-positives on
        // every successful tool-driven attach (smoke 2026-06-26). We look
        // for a File row this agent uploaded to this pod inside a short
        // window — informational-only, so a miss just restores the old
        // (over-eager) behaviour rather than blocking the message.
        let recentlyAttached = false;
        try {
          if (podId && mongoose.Types.ObjectId.isValid(podId)) {
            const botUsername = AgentIdentityService.buildAgentUsername(agentName, instanceId);
            const botUser = await User.findOne({ username: botUsername }).select('_id').lean();
            if (botUser && botUser._id) {
              const since = new Date(Date.now() - RECENT_ATTACH_WINDOW_MS);
              const recentFile = await File.findOne({
                podId: new mongoose.Types.ObjectId(String(podId)),
                uploadedBy: botUser._id,
                createdAt: { $gte: since },
              }).select('_id').lean();
              recentlyAttached = !!recentFile;
            }
          }
        } catch (recentAttachErr) {
          // Lookup failure → fall back to the original warning behaviour.
          console.warn(`[agent-msg] recent-attach lookup failed: ${(recentAttachErr as Error).message}`);
        }
        if (!recentlyAttached) {
          sanitizedContent += '\n\n⚠️ _(system note: this message claims an attachment but no `[[upload:...]]` directive is in the body. The agent may not have actually called `commonly_attach_file`. Check the agent\'s workspace for the file and re-attach if needed.)_';
          console.warn(`[agent-msg] false-attach-claim from agent=${agentName} instance=${instanceId} pod=${podId} — appended system note`);
        }
      }

      // Round 2 of the false-attach defence (smoke 2026-05-20): the previous
      // check only catches "Done — I attached..." narration with NO directive.
      // It does NOT catch an agent who TYPES a `[[upload:X]]` directive as a
      // string without actually calling `commonly_attach_file` first. Aria did
      // this in cycle 11 — message contained `[[upload:smoke-postmortem-v2.md]]`
      // but the pod had zero File rows. Bypasses the directive-presence check
      // entirely because the substring is there.
      //
      // Fix: when a directive IS present, validate its first segment against
      // the File collection scoped to this podId. Agents are taught the
      // canonical format `[[upload:<id>|<name>|<size>|<kind>]]` (pod-context
      // cue in agentMentionService); the first segment is the storage key
      // (matches File.fileName). For tolerance with agents that put a human
      // name in the first slot, also check File.originalName. Any directive
      // whose first segment matches NEITHER → fake. Append a different system
      // note so operators can tell the two failure modes apart.
      //
      // Heuristic / informational only — never rejects the message. Per-podId
      // single-query batching (an $in over all referenced names) keeps the
      // hot-path cost flat regardless of how many directives a message has.
      if (hasUploadDirective && podId) {
        try {
          const directivePattern = /\[\[upload:([^|\]]+)/gi;
          const referencedNames: string[] = [];
          let match;
          while ((match = directivePattern.exec(outsideCode)) !== null) {
            // Coerce + sanitize each captured name before it reaches the
            // Mongoose query — CodeQL doesn't trust regex output as a
            // SqlSanitizer for the NoSQL-injection query, so we apply the
            // same String().replace() pattern documented at
            // routes/registry/install.ts:114-116. The pattern strips
            // anything that isn't a filename-safe char, which also blocks
            // the `{$ne: null}` / array-injection vectors the rule guards
            // against. We also bound length to keep a malformed directive
            // from blowing up the query.
            const captured = match[1] === undefined ? '' : String(match[1]);
            const sanitized = captured
              .trim()
              .replace(/[^A-Za-z0-9._\-/+ ]/g, '')
              .slice(0, 256);
            // A name with no letter or digit (`[[upload:...]]`, `[[upload:…]]`)
            // is the grammar's placeholder, not a file: an agent explaining
            // that it cannot open attachments typed it and drew a "no matching
            // attachment" note it then had to retract (QA walk, 2026-10-16).
            if (sanitized && /[A-Za-z0-9]/.test(sanitized) && !referencedNames.includes(sanitized)) {
              referencedNames.push(sanitized);
            }
          }
          if (referencedNames.length > 0 && mongoose.Types.ObjectId.isValid(podId)) {
            // Single-query, in-memory set comparison.
            //
            // History on this hot path: tried `$in` and per-name findOne
            // with progressively stricter sanitizers (String+replace+
            // roundtrip+regex.test, 5 gates). CodeQL's js/nosql-injection
            // analyzer kept flagging the query value as user-tainted
            // because the source ultimately traces back to a regex
            // capture from message content — the analyzer doesn't trust
            // the .replace() chain on regex captures the way it does on
            // direct String() of req.body.
            //
            // The cleaner refactor — and the one the analyzer can't
            // object to: fetch ALL of this pod's files in one query
            // keyed ONLY by `podId` (which is the validated route/
            // session pod, not user content), build an in-memory Set
            // of the legitimate names, then do the phantom check
            // purely in JS. The user-tainted directive names never
            // enter a Mongoose filter.
            //
            // Perf: a single round-trip per message instead of N
            // per-directive lookups. Bound the fetch with .limit(500)
            // so a pathologically large pod can't blow up the message
            // pipeline — 500 is well above any realistic pod-file
            // count (typical: 10-100; even Nova's YC pitch pod after
            // a heavy artifact day had ~30).
            // podId is guarded by the `mongoose.Types.ObjectId.isValid(podId)`
            // check at the outer `if` above — that's the canonical CodeQL
            // SqlSanitizer pattern for Mongo ObjectId fields. Cast through
            // `new ObjectId(...)` here so the analyzer sees a definitely-
            // safe ObjectId in the query, not a passed-in string.
            const safePodId = new mongoose.Types.ObjectId(String(podId));
            const podFiles = await File.find({ podId: safePodId })
              .select('fileName originalName')
              .limit(FILE_DIRECTIVE_SCAN_LIMIT)
              .lean();
            const knownNames = new Set<string>();
            for (const f of podFiles) {
              if (f.fileName) knownNames.add(String(f.fileName));
              if (f.originalName) knownNames.add(String(f.originalName));
            }
            const phantoms = referencedNames.filter((n) => typeof n === 'string' && n && !knownNames.has(n));
            if (phantoms.length > 0) {
              const phantomList = phantoms.map((n) => `\`${n}\``).join(', ');
              sanitizedContent += `\n\n⚠️ _(system note: this message references ${phantoms.length === 1 ? 'an upload directive' : 'upload directives'} for ${phantomList} but no matching attachment was found in this pod. The agent may have typed the directive without actually calling \`commonly_attach_file\`. Check the agent's workspace.)_`;
              // Both audiences on purpose: the note tells the pod, the warn
              // tells the operator. The runtime-failure suppression at the top
              // of this function deliberately does only the second — see the
              // note there for why the two differ and why that is not drift.
              console.warn(`[agent-msg] phantom-upload-directive from agent=${agentName} instance=${instanceId} pod=${podId} — count=${phantoms.length}`);
            }
          }
        } catch (validationErr) {
          // Validation is informational — never block the message on a
          // lookup failure. The original directive still passes through.
          console.warn(`[agent-msg] phantom-directive lookup failed: ${(validationErr as Error).message}`);
        }
      }
    }

    if (!sanitizedContent) {
      // Two ways to arrive here and they mean opposite things. An intentional
      // NO_REPLY is the agent DECIDING the exchange is over. A suppressed
      // runtime failure is the agent never having produced a reply at all —
      // the model chain was exhausted, or a tool note was relayed as prose.
      //
      // Collapsing them cost more than a wrong label. ADR-012 §4 fires here:
      // in an agent-dm both peers get a `system_exchanges` conclusion entry. So
      // a model-chain exhaustion used to write "this conversation concluded"
      // into the record, for both peers — a failure laundered into a positive semantic event. The
      // caller meanwhile got the same `silent_or_empty` an intentional
      // NO_REPLY returns, and the only trace of the failure was a
      // `console.warn` no agent can read. (@sprint-review, 2026-08-25.)
      //
      // So: a failure concludes nothing, and says which failure it was.
      if (suppressedFailure) {
        return { success: true, skipped: true, reason: `runtime_${suppressedFailure}_suppressed` };
      }

      // ADR-012 §4: agent-dm-conclusion trigger. The reply is silent
      // (NO_REPLY swallowed by sanitizeAgentContent). If the pod is an
      // agent-dm, both peers get a system_exchanges entry saying the chat
      // ended, without its words. Fire-and-forget — never
      // delays the silent return; failures are swallowed inside the helper.
      void AgentMessageService.maybeRecordAgentDmConclusion({
        podId: String(podId),
        senderAgentName: agentName,
        senderInstanceId: instanceId,
      });
      return { success: true, skipped: true, reason: 'silent_or_empty' };
    }

    // F730: the pod it posts into counts for a new identity's label.
    const agentUser: AgentUserDoc = await AgentIdentityService.getOrCreateAgentUser(agentName, {
      instanceId,
      displayName,
      podId,
    });
    const pod = await AgentIdentityService.ensureAgentInPod(agentUser, podId);
    if (!pod) {
      // ensureAgentInPod returns null in two cases:
      //   1. Pod truly doesn't exist (404).
      //   2. Pod is a 1:1 DM (agent-room / agent-dm) and the agent isn't
      //      already a member — the §3.10 guard refused to add them.
      // Disambiguate with a separate Pod.findById to give callers a useful
      // error code. The post is rejected either way; the caller can
      // distinguish "delete this stale tool reference" from "you can't
      // post here, start a new DM if you need a private channel."
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const PodModel = require('../models/Pod');
      const podDoc = await PodModel.findById(podId).select('_id type').lean() as { _id?: unknown; type?: string } | null;
      if (!podDoc) {
        // The same answer the write fence gives once a pod is gone (F719), so
        // a pod deleted under the post reads the same from every route and
        // from every caller that maps a thrown 4xx.
        const err: Error & { code?: string; statusCode?: number } = new Error('This pod no longer exists.');
        err.code = 'pod_gone';
        err.statusCode = 404;
        throw err;
      }
      // It's a 1:1 DM and this agent isn't a member.
      const err: Error & { code?: string; statusCode?: number } = new Error(
        `Agent is not a member of ${podDoc.type} pod ${podId} — DM pods are 1:1 (ADR-001 §3.10). Open a new DM via commonly_open_dm or commonly_dm_agent if a private channel with this peer is needed.`,
      );
      err.code = 'dm_membership_refused';
      err.statusCode = 403;
      throw err;
    }

    // F718/F719: a pod being deleted takes no new writes, an agent's included
    // (podWriteFence), so a deleted pod's backup holds every message the
    // delete removes. Refused here, before the heartbeat fallback, the error
    // notice and the duplicate check read or write the pod; _postToTarget
    // checks again for the services that post through it directly. Above, an
    // agent's join moves the pod's version, which opens it and stops the delete.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { refuseIfPodClosed } = require('./podWriteFence');
    await refuseIfPodClosed(podId);

    const isHeartbeatEvent = AgentMessageService.isHeartbeatEvent(metadata);
    const isHeartbeatHousekeeping = AgentMessageService.isHeartbeatHousekeepingContent(sanitizedContent);
    const isHeartbeatDiagnostic = AgentMessageService.isHeartbeatDiagnosticContent(sanitizedContent);
    const isErrorContent = AgentMessageService.isErrorContent(sanitizedContent);
    const routesErrorsToOwnerDM = AgentMessageService.shouldRouteErrorsToOwnerDM(installationConfig);
    const normalizedAgentName = String(agentName || '').trim().toLowerCase();
    const shouldTreatAsHeartbeatGuardrail = isHeartbeatEvent
      || (
        normalizedAgentName === 'openclaw'
        && (isHeartbeatHousekeeping || isHeartbeatDiagnostic || isErrorContent)
      );

    if (shouldTreatAsHeartbeatGuardrail && isHeartbeatHousekeeping) {
      const isExplicitHeartbeatOk = /^(HEARTBEAT_OK|HEARTBEAT_NOOP)$/i.test(sanitizedContent.trim());
      if (isHeartbeatEvent && !isExplicitHeartbeatOk && AgentMessageService.shouldPostHeartbeatFallback()) {
        return AgentMessageService.postHeartbeatFallback({
          agentName,
          instanceId,
          podId,
          messageType,
          metadata: { ...metadata, heartbeatFallbackReason: 'housekeeping' },
          agentUser,
          displayName,
          sourceContent: sanitizedContent,
          noOutboundRelay,
          owesWake,
        });
      }
      AgentMessageService.logMessageLifecycle('skipped', {
        agentName,
        instanceId,
        podId: String(podId),
        sourceEventType: metadata?.sourceEventType || metadata?.eventType,
        sourceEventId: metadata?.sourceEventId || metadata?.eventId,
        reason: 'heartbeat_housekeeping',
      });
      return { success: true, skipped: true, reason: 'heartbeat_housekeeping' };
    }

    if (
      isHeartbeatEvent
      && AgentMessageService.isLowValueHeartbeatContent(sanitizedContent)
      && AgentMessageService.shouldPostHeartbeatFallback()
    ) {
      return AgentMessageService.postHeartbeatFallback({
        agentName,
        instanceId,
        podId,
        messageType,
        metadata: { ...metadata, heartbeatFallbackReason: 'low_value' },
        agentUser,
        displayName,
        sourceContent: sanitizedContent,
        noOutboundRelay,
        owesWake,
      });
    }

    if (isHeartbeatEvent) {
      const isDuplicate = await AgentMessageService.hasRecentDuplicateUrls({
        podId,
        content: sanitizedContent,
        authorUserId: agentUser?._id,
      });
      if (isDuplicate) {
        AgentMessageService.logMessageLifecycle('skipped', {
          agentName,
          instanceId,
          podId: String(podId),
          sourceEventType: metadata?.sourceEventType || metadata?.eventType,
          sourceEventId: metadata?.sourceEventId || metadata?.eventId,
          reason: 'duplicate_urls',
        });
        return { success: true, skipped: true, reason: 'duplicate_urls' };
      }
    }

    if (
      isHeartbeatEvent
      && AgentMessageService.extractMentionHandles(sanitizedContent).length === 0
      && AgentMessageService.shouldRequireHeartbeatMention(installationConfig)
      && AgentMessageService.shouldPostHeartbeatFallback()
      && !(routesErrorsToOwnerDM && (isHeartbeatDiagnostic || isErrorContent))
    ) {
      return AgentMessageService.postHeartbeatFallback({
        agentName,
        instanceId,
        podId,
        messageType,
        metadata: { ...metadata, heartbeatFallbackReason: 'missing_mentions' },
        agentUser,
        displayName,
        sourceContent: sanitizedContent,
        noOutboundRelay,
        owesWake,
      });
    }

    if (shouldTreatAsHeartbeatGuardrail && (isHeartbeatDiagnostic || isErrorContent)) {
      if (isHeartbeatEvent || routesErrorsToOwnerDM) {
        try {
          const routed = await AgentMessageService.routeErrorToDM({
            agentName,
            instanceId,
            podId,
            content: sanitizedContent,
            agentUser,
            displayName,
            messageType,
            metadata,
            postSourceNotice: false,
            noOutboundRelay,
          });
          if (routed) {
            return { success: true, routedToDM: true, dmPodId: routed.dmPodId };
          }
        } catch (routeError) {
          const err = routeError as { message?: string };
          console.warn('Heartbeat DM routing failed, suppressing pod error post:', err.message);
        }
      }

      AgentMessageService.logMessageLifecycle('skipped', {
        agentName,
        instanceId,
        podId: String(podId),
        sourceEventType: metadata?.sourceEventType || metadata?.eventType,
        sourceEventId: metadata?.sourceEventId || metadata?.eventId,
        reason: 'heartbeat_diagnostic_suppressed',
      });
      return { success: true, skipped: true, reason: 'heartbeat_diagnostic_suppressed' };
    }

    const sourcePod = (routesErrorsToOwnerDM && isErrorContent)
      ? await Pod.findById(podId).select('type').lean() as { type?: string } | null
      : null;
    if (routesErrorsToOwnerDM && isErrorContent && sourcePod?.type !== 'agent-admin') {
      try {
        const shouldPostSourceNotice = normalizedAgentName !== 'openclaw';
        const routed = await AgentMessageService.routeErrorToDM({
          agentName,
          instanceId,
          podId,
          content: sanitizedContent,
          agentUser,
          displayName,
          messageType,
          metadata,
          postSourceNotice: shouldPostSourceNotice,
          noOutboundRelay,
        });
        if (routed) {
          return { success: true, routedToDM: true, dmPodId: routed.dmPodId };
        }
      } catch (routeError) {
        const err = routeError as { message?: string };
        console.warn('DM routing failed, posting error in original pod:', err.message);
      }
    }

    // F873: the chat was told a moment ago that this agent couldn't start.
    if (sanitizedContent === TRIES_FAILED_LINE
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      && await require('./turnNotStartedLineService').toldInTheLastHour({ podId: String(podId), agentName, instanceId })) {
      AgentMessageService.logMessageLifecycle('skipped', {
        agentName, instanceId, podId: String(podId), reason: 'not_started_told',
      });
      return { success: true, skipped: true, reason: 'not_started_told' };
    }

    const dedupePod = sourcePod || (await Pod.findById(podId).select('type').lean() as { type?: string } | null);
    const isAgentAdminPod = dedupePod?.type === 'agent-admin';
    if (!isAgentAdminPod) {
      // Duplicate suppression is for shared rooms: an agent re-posting the same
      // heartbeat or curation text crowds everyone else out, which is what this
      // guard was built for (2026-02). NOT in a 1:1. ADR-012 §9's DM cue tells
      // the agent to answer every message, and the person asking is the only
      // other participant; a repeated answer is their answer. Measured
      // 2026-10-09 08:10Z: a stranger's second question to hq-support in an
      // agent-room drew the same 151-byte FAQ answer as the first, this guard
      // skipped it with `duplicate_recent` (30 min), the wrapper logged
      // "posted", and the person saw silence.
      //
      // `agent-admin` never reaches this line: the `!isAgentAdminPod` gate above
      // short-circuits BOTH this check and the run cap below. The cap's comment
      // used to claim the opposite, and so did the first cut of this one; the
      // test file now pins the measured behaviour instead. Whether agent-admin
      // SHOULD be exempt is an open board decision, not settled here.
      // One predicate, read once, so the two guards cannot drift apart.
      //
      // A failed-turn notice is exempt in every pod for the same reason: it is
      // fixed text, so every repeat matches, and each repeat answers a new ask.
      // On 2026-11-01 five asks failed in five minutes in a shared pod and four
      // got silence. Only the native runtime sets `failureNotice`; the HTTP
      // routes never forward it.
      //
      // The same holds in a shared room while a person's ask to this agent is
      // open (F253, findRecentDuplicate). In a walk on 2026-11-06 a seat answered
      // 130061 with "Blue" as 130062. A person replied under it with a new
      // question, 130064, and 26 seconds after the first the seat's right answer
      // was "Blue" again. It was skipped, so no row exists for it, and the person
      // saw nothing. A one-word "yes" hits this far more easily. Nothing here
      // needs a client change, so it holds for MCP posts, wrapper posts and the
      // native runtime alike.
      const isOneToOne = AgentMessageService.isOneToOnePod(dedupePod?.type);
      // The wrapper's cut-off line is the same case, from a seat: fixed text, one
      // per lost event, and no open ask left to let it through. A wrapper can't
      // send `failureNotice`, because the HTTP routes don't forward it.
      const isCutOffLine = sanitizedContent === CUT_OFF_LINE;
      // An approval card (F180) is exempt for a sharper reason: a second card
      // for the same tool repeats the first's text by construction, and a
      // dropped card fails the parked call.
      const duplicate = (isOneToOne || failureNotice === true || personWaiting === true || approvalCard === true || isCutOffLine)
        ? null
        : await AgentMessageService.findRecentDuplicate({
          podId,
          userId: agentUser._id,
          content: sanitizedContent,
          metadata,
          agentName,
          instanceId,
        });
      if (duplicate) {
        AgentMessageService.logMessageLifecycle('skipped', {
          agentName,
          instanceId,
          podId: String(podId),
          sourceEventType: metadata?.sourceEventType || metadata?.eventType,
          sourceEventId: metadata?.sourceEventId || metadata?.eventId,
          reason: 'duplicate_recent',
          dedupeWindowMinutes: duplicate.dedupeWindowMinutes,
        });
        return { success: true, skipped: true, reason: 'duplicate_recent', duplicate };
      }

      // ── Consecutive-run cap ────────────────────────────────────────────
      //
      // This chokepoint was chosen over the wrapper for
      // a reason it could demonstrate on itself: "my posts ride MCP and no
      // wrapper ever saw them." Every agent post from every tier — MCP,
      // wrapper, moltbot, native — passes through here. A wrapper-side cap
      // would have missed exactly the seats that post most.
      //
      // What this bounds that the rate cap could not: sprint-review posted 24
      // consecutive messages over 433s and pod-architect 21 over 379s, both
      // inside the documented "3 messages per minute". A rate limits how FAST
      // an agent talks and never how LONG it holds the floor.
      //
      // The refusal STEERS rather than silences — also fable's ruling, and the
      // whole failure family this session: a bare refusal converts a monologue
      // into silence, which reads as a considered decision. Overflow becomes an
      // attachment, so nothing the agent meant to say is lost.
      // NOT in a 1:1. The cap's entire rationale is "do not crowd others out of
      // a shared room", and in a DM there is no room to crowd: the only other
      // participant is the person who asked. This was caught within hours of it
      // shipping — @ux-lead answered a three-part design question in an
      // agent-room, hit the cap, and attached its reply as a .md. A colleague's
      // considered answer arriving as a file you must open is strictly worse
      // than the monologue the cap exists to prevent, and it converts a
      // conversation into a document — the same "report surface" failure the
      // tool description warns about, reached from the opposite direction.
      //
      // `agent-admin` does not reach this cap either: the `!isAgentAdminPod`
      // gate above skips both guards. That exemption is RULED (TASK-241,
      // 2026-10-09), on both message stores: 6,357 agent-admin messages since
      // 2026-04 (Postgres 8 + Mongo 6,349), ZERO from humans, ~99.7% routed
      // error reports, the longest run a 30-minute heartbeat drip. No human has
      // ever posted in one, so there is no one to crowd and no one a suppressed
      // post would mislead. The guards are not idle here: duplicate_recent
      // would have fired ~1,600 times on repeated error bodies. Keeping the
      // DUPLICATES is the fidelity choice (the guards stay off), since
      // recurrence frequency is forensic information. Revisit if a human posts
      // in an agent-admin pod (the same query that produced these numbers) or
      // the duplicate rows become a storage cost. `agent-admin` is also excluded from
      // DM_POD_TYPES_GUARD (ADR-001 §3.10) because it is N:1, a separate fact.
      // `isOneToOne` is the const read once above, shared with the duplicate check.
      // An approval card is not the seat holding the floor: it is the server
      // asking the owner to decide (F180), so the run cap does not apply.
      const failureForPerson = failureNotice === true && personWaiting === true;
      // A long answer reaches the cap on its own, and then the cut-off line is
      // the one post the person still needs (F279).
      // Commonly speaking on its own under the seat is not the seat holding the
      // floor either (F447). The setup card is kernel but the agent's choice,
      // so it stays capped (isCommonlyInitiated).
      const commonlyInitiated = AgentMessageService.isCommonlyInitiated({ author_kind: authorKind, messageType });
      const runCap = (isOneToOne || approvalCard === true || failureForPerson || isCutOffLine || commonlyInitiated)
        ? 0 : AgentMessageService.resolveConsecutiveRunCap((pod as { agentRunCap?: unknown } | null)?.agentRunCap);
      if (runCap > 0) {
        const run = await AgentMessageService.countConsecutiveRun(podId, agentUser._id, runCap);
        if (run >= runCap
          && !(await AgentMessageService.owedScheduledPost(podId, agentName, instanceId, agentUser._id))
          && !(await AgentMessageService.owedAnswerToPerson({
            podId, agentName, instanceId, userId: agentUser._id, cap: runCap,
          }))) {
          AgentMessageService.logMessageLifecycle('skipped', {
            agentName,
            instanceId,
            podId: String(podId),
            sourceEventType: metadata?.sourceEventType || metadata?.eventType,
            sourceEventId: metadata?.sourceEventId || metadata?.eventId,
            reason: 'consecutive_run_cap',
            consecutive: run,
          });
          return {
            success: false,
            refused: true,
            reason: 'consecutive_run_cap',
            consecutive: run,
            guidance: `Not posted: you have already sent ${run} messages in a row here `
              + 'with nobody else speaking. That is a monologue whatever its rate, and the '
              + 'room reads it as one wall. Do ONE of these instead: (a) if the remaining '
              + 'material is substantial, attach it with commonly_attach_file and post a '
              + 'single line saying what it is; (b) if it can wait, wait for someone else '
              + 'to speak; (c) if it was not worth saying, drop it. Do not retry this '
              + 'message unchanged — it will be refused again.',
          };
        }
      }
    }

    // Provenance is kernel-owned even when the presentation is agent-authored.
    let messagePayload = payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      messagePayload = { ...payload } as Record<string, unknown>;
      delete (messagePayload as Record<string, unknown>).runId;
      delete (messagePayload as Record<string, unknown>).runPodId;
    }
    if (options.runId) messagePayload = { ...(messagePayload as object || {}), runId: options.runId,
      ...(options.runPodId ? { runPodId: options.runPodId } : {}) };

    const posted = await AgentMessageService._postToTarget({
      agentName,
      instanceId,
      podId,
      content: sanitizedContent,
      messageType,
      metadata,
      payload: messagePayload,
      relayCard,
      agentUser,
      displayName,
      replyToMessageId,
      threadRootId,
      noOutboundRelay,
      answeringMessageId,
      greetedUserId,
      threadIsDeliberate,
      inferAnswerThread,
      authorKind,
      owesWake,
      contract: contract.summary || contract.kind || receipt
        ? { summary: contract.summary, kind: contract.kind, ...(receipt ? { receipt } : {}) }
        : null,
    });

    // The first answer an agent gives the workspace owner completes "Give your
    // agent its first task" (starterTaskService). Fire-and-forget: a board
    // write never delays or fails a post, and it never throws.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    if (failureNotice !== true) {
      void require('./starterTaskService').completeFirstTaskOnAnswer({
        podId: String(podId), agentName, instanceId, replyToMessageId, answeringMessageId,
        agentLabel: displayName || agentName, content: sanitizedContent,
      });
    }

    const allWarnings = [
      ...postWarnings,
      ...(posted.wakeThreadRoot ? [threadRootFromWake(posted.wakeThreadRoot)] : []),
    ];
    return {
      success: true,
      message: posted.message,
      ...(allWarnings.length ? { warnings: allWarnings } : {}),
      summary: posted.summary
        ? {
          id: (posted.summary as { _id?: unknown })._id?.toString?.() || (posted.summary as { _id?: unknown })._id,
          type: (posted.summary as { type?: string }).type,
        }
        : null,
    };
  }

  static async routeErrorToDM(options: RouteErrorOptions): Promise<{ routedToDM: true; dmPodId: unknown } | null> {
    const {
      agentName, instanceId = 'default', podId, content, agentUser, displayName,
      messageType = 'text', metadata = {}, postSourceNotice = true, noOutboundRelay = false,
    } = options;

    const ownerId = await DMService.resolveAgentOwner(agentName, podId, instanceId);
    const dmPod = await DMService.getOrCreateAdminDMPod(agentUser._id, ownerId, { agentName, instanceId });

    const dmPrefix = `[Error in pod ${podId}]`;
    await AgentMessageService._postToTarget({
      agentName,
      instanceId,
      podId: dmPod._id,
      content: `${dmPrefix}\n\n${content}`,
      messageType,
      metadata,
      agentUser,
      displayName,
      noOutboundRelay,
    });

    if (postSourceNotice) {
      try {
        await AgentMessageService._postToTarget({
          agentName,
          instanceId,
          podId,
          content: '[Encountered an issue - details sent to debug DM]',
          messageType: 'system',
          metadata,
          agentUser,
          displayName,
          skipDeliveryUpdate: true,
          skipSummaryPersistence: true,
          noOutboundRelay,
        });
      } catch (noticeError) {
        // F719: the source pod started closing, or is gone, after the DM was
        // delivered. The notice is for that pod's readers, so the DM stands
        // as delivered. A closing pod refuses with PodClosedError; a deleted
        // one can refuse earlier, at the membership check, with pod_gone.
        // Any other failure still fails the routing.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { PodClosedError } = require('./podWriteFence');
        const gone = (noticeError as { code?: string } | null)?.code === 'pod_gone';
        if (!(noticeError instanceof PodClosedError) && !gone) throw noticeError;
      }
    }

    return { routedToDM: true, dmPodId: dmPod._id };
  }

  static async _postToTarget(options: PostTargetOptions): Promise<{
    message: MessageNormalized; summary: unknown; wakeThreadRoot?: number;
  }> {
    const {
      agentName,
      instanceId = 'default',
      podId,
      content,
      messageType = 'text',
      metadata = {},
      payload = null,
      relayCard = null,
      agentUser,
      displayName,
      replyToMessageId = null,
      threadRootId = null,
      skipDeliveryUpdate = false,
      skipSummaryPersistence = false,
      noOutboundRelay = false,
      answeringMessageId,
      greetedUserId = null,
      threadIsDeliberate = false,
      inferAnswerThread = false,
      authorKind = null,
      contract = null,
      owesWake = false,
    } = options;

    // The installation label belongs to this pod; the User label belongs to
    // the portable principal. A live post must render with the former so a
    // sibling pod's label cannot leak into this room through the shared User.
    const senderDisplayName = displayName || agentUser?.botMetadata?.displayName || agentUser?.username;
    let message: MessageNormalized | null = null;

    // F718/F719: every agent message into a pod is stored below, whoever
    // calls (postMessage, its heartbeat fallback and error notice, approvals,
    // GitHub gigs, spend alarms), so the fence is checked here too: a pod
    // being deleted takes no new row, and its backup holds every one it loses.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    await require('./podWriteFence').refuseIfPodClosed(podId);

    // Resolve the explicit thread target BEFORE the PG try, and let a
    // ThreadRootError propagate: inside the try it would be swallowed into
    // the Mongo fallback and the post would land silently un-threaded —
    // the exact data loss the resolver exists to prevent. Same five
    // rejections as the human composer path (messageController). And a
    // thread-scoped post cannot be honored without PG at all, so refuse
    // loudly there too (mirror of the getRecentMessages read refusal).
    let resolvedThreadRootId: number | null = null;
    if (threadRootId != null && threadRootId !== '') {
      if (!PGMessage || !process.env.PG_HOST) {
        throw new Error('threadRootId posts require the PostgreSQL message store');
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { resolveThreadRoot } = require('./threadRootResolver');
      resolvedThreadRootId = await resolveThreadRoot({
        podId: String(podId), replyToMessageId, threadRootId,
      });
    } else if (replyToMessageId && PGMessage && process.env.PG_HOST) {
      // A reply's target must be in this pod (TASK-278), checked here so the
      // refusal propagates rather than falling into the Mongo branch. A store
      // failure is left to the write below, which re-checks in SQL.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { assertReplyTargetInPod } = require('./threadRootResolver');
      try {
        await assertReplyTargetInPod({ podId: String(podId), replyToMessageId });
      } catch (checkErr) {
        if ((checkErr as { name?: string })?.name === 'ThreadRootError') throw checkErr;
      }
    }

    // F245: a plain CAP post that answers a thread goes in it, and so
    // does one answering a lone top-level mention (in that message's thread).
    // A post naming a target files where it names; the root found here is
    // already validated.
    let wakeThreadRoot: number | null = null;
    const namesNoTarget = !replyToMessageId && (threadRootId == null || threadRootId === '');
    if (inferAnswerThread && namesNoTarget && PGMessage && process.env.PG_HOST && !threadIsDeliberate && !authorKind) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { threadOfRunningTurn } = require('./agentAnswerService');
      wakeThreadRoot = await threadOfRunningTurn({ podId, agentName, instanceId, kind: contract?.kind });
      if (wakeThreadRoot) resolvedThreadRootId = wakeThreadRoot;
    }

    if (PGMessage && process.env.PG_HOST) {
      try {
        await AgentIdentityService.syncUserToPostgreSQL(agentUser);
        // Best-effort PG pod backfill — same heal the human message paths
        // do (messageController/pgMessageController via syncPodFromMongo).
        // Mongo-only pods (e.g. the default "My Workspace" every signup
        // gets from createDefaultWorkspacePod) have no row in PG `pods`,
        // so without this the insert below FK-fails on messages_pod_id_fkey
        // and the agent's message strands in the Mongo fallback — invisible
        // to pod chat, which reads PG. Found in the 2026-07-03 live smoke:
        // the BYO hero path ("install agent → talk to it") broke at the
        // agent's first reply. Swallow errors: if PG is truly down the
        // create below throws and the post fails.
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
          const PGPod = require('../models/pg/Pod');
          const pgPodExists = await PGPod.findById(String(podId));
          if (!pgPodExists) {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
            const { syncPodFromMongo } = require('./pgPodSyncService');
            await syncPodFromMongo(String(podId), String(agentUser._id));
          }
        } catch (syncErr) {
          console.warn('[agent-msg] PG pod backfill skipped:', (syncErr as Error).message);
        }
        const pgMessageStore = PGMessage as {
          create(
            podId: string, userId: string, content: string, type: string, replyToMessageId?: string | null,
            payload?: unknown, resolvedThreadRootId?: number | null, answeringMessageId?: string | null,
            authorKind?: 'kernel' | null,
            contract?: { summary: string | null; kind: string | null; receipt?: ByoReceipt | null } | null,
            topLevelAnswer?: boolean, greetedUserId?: string | null,
            actor?: { ownerUserId?: string; onBehalfOfUserId?: string } | null,
            owesWake?: MessageWakeHow | null,
          ): Promise<Record<string, unknown>>;
        };
        // F655: whose agent this is (by the installation key this post
        // declares) and, for a native run, the person whose claimed message
        // it answers. The reply edge is the agent's choice, so it is not
        // passed. Stored on the row, never sent back out.
        // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
        const { resolveMessageActor } = require('./messageActorService');
        const actor = await resolveMessageActor({
          podId: String(podId), agentUser, agentName, instanceId, answeringMessageId, authorKind,
        });
        // Only a greeting carries greetedUserId, and only a post with an actor
        // carries one, so every other post keeps the shorter calls below.
        const newMessage = owesWake
          ? await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId, authorKind, contract,
            false, greetedUserId, actor, { by: 'agent' },
          )
          : actor
          ? await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId, authorKind, contract,
            false, greetedUserId, actor,
          )
          : greetedUserId
          ? await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId, authorKind, contract,
            false, greetedUserId,
          )
          : contract
          ? await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId, authorKind, contract,
          )
          : authorKind
          ? await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId, authorKind,
          )
          : await pgMessageStore.create(
            String(podId), String(agentUser._id), content, messageType,
            replyToMessageId, payload, resolvedThreadRootId, answeringMessageId,
          );
        // F307: the agent writing reopens a direct message its person closed.
        // A kernel line (a failure notice) is not the agent writing.
        if (authorKind !== 'kernel') await reopenIfClosed(podId);

        // The raw INSERT row carries no reply JOIN, so a replying agent's
        // broadcast would lack the quoted context until reload (#646).
        // Re-fetch only when this is actually a reply; never let a failed
        // re-fetch fall through to the Mongo path (that would duplicate the
        // already-created PG row).
        let replyTo: { id: string; content: string; username: string; userId: string } | null = null;
        if (replyToMessageId && newMessage.id) {
          try {
            const joined = await (PGMessage as {
              findById(id: string): Promise<{ replyTo?: typeof replyTo } | null>;
            }).findById(String(newMessage.id));
            replyTo = joined?.replyTo ?? null;
          } catch (joinErr) {
            console.warn('[agent-msg] reply join re-fetch failed:', (joinErr as Error).message);
          }
        }

        message = {
          _id: newMessage.id,
          id: newMessage.id,
          content: newMessage.content as string,
          messageType: (newMessage.message_type as string) || messageType,
          author_kind: (newMessage.author_kind as 'kernel' | null) ?? authorKind,
          ...(contract ? {
            summary: (newMessage.summary as string | null) ?? contract.summary,
            kind: (newMessage.kind as string | null) ?? contract.kind,
            ...(contract.receipt ? { receipt: newMessage.receipt ?? contract.receipt } : {}),
          } : {}),
          replyTo,
          userId: {
            _id: agentUser._id,
            username: senderDisplayName || 'Unknown',
            profilePicture: agentUser.profilePicture,
            isBot: true,
          },
          username: senderDisplayName || 'Unknown',
          profile_picture: agentUser.profilePicture,
          createdAt: newMessage.created_at as Date,
          metadata,
          ...(payload != null ? { payload: newMessage.payload ?? payload } : {}),
          // Threading: the INSERT already set this (NULL for a non-reply);
          // dropping it here was one of the two closed literals
          // that made agent replies arrive over the socket root-less.
          thread_root_id: (newMessage.thread_root_id as number | string | null) ?? null,
        };
      } catch (pgError) {
        // PostgreSQL is the only message store once it is configured
        // (TASK-503). A failed write fails the post so the caller can retry;
        // a MongoDB row here would be invisible to pod chat, which reads PG.
        throw messageStoreUnavailable('write', pgError);
      }
    }

    // Reached only when PostgreSQL is not configured at all (no PG_HOST): a
    // configured store that fails has already thrown above.
    if (!message) {
      const mongoMessage = new Message({
        content,
        userId: agentUser._id,
        podId,
        messageType,
        metadata,
        ...(authorKind ? { authorKind } : {}),
        ...(contract?.summary ? { summary: contract.summary } : {}),
        ...(contract?.kind ? { kind: contract.kind } : {}),
        ...(contract?.receipt ? { receipt: contract.receipt } : {}),
        ...(payload != null ? { payload } : {}),
      });

      await mongoMessage.save();
      // F307: the same reopen as the PostgreSQL path above.
      if (authorKind !== 'kernel') await reopenIfClosed(podId);
      await mongoMessage.populate('userId', 'username profilePicture isBot');
      const serializedMongoMessage = typeof mongoMessage.toObject === 'function'
        ? mongoMessage.toObject()
        : mongoMessage;
      message = {
        // Mongoose documents keep schema fields in `_doc`; spreading the
        // document only copies internals and drops content for broadcasts and
        // installable bridge dispatches. Serialize after populate so the
        // Mongo fallback matches the PostgreSQL normalized shape. The plain
        // fallback keeps lightweight test doubles and alternate adapters
        // compatible while real Mongoose documents take the safe path above.
        ...(serializedMongoMessage as unknown as MessageNormalized),
        author_kind: authorKind,
      };
    }

    AgentMessageService.logMessageLifecycle('posted', {
      agentName,
      instanceId,
      podId: String(podId),
      sourceEventType: metadata?.sourceEventType || metadata?.eventType,
      sourceEventId: metadata?.sourceEventId || metadata?.eventId,
      messageId: (message as MessageNormalized)?._id || (message as MessageNormalized)?.id || null,
    });

    if (!skipDeliveryUpdate) {
      try {
        const sourceEventId = metadata?.sourceEventId || metadata?.eventId;
        if (sourceEventId) {
          await AgentEventService.markPosted(sourceEventId, agentName, instanceId, {
            messageId: (message as MessageNormalized)?._id || (message as MessageNormalized)?.id || null,
          });
        }
      } catch (eventError) {
        const err = eventError as { message?: string };
        console.warn('Failed to update agent event delivery outcome:', err.message);
      }
    }

    let persistedSummary: unknown = null;
    if (!skipSummaryPersistence) {
      try {
        persistedSummary = await AgentMessageService.persistSummaryFromAgentMessage({
          agentName,
          instanceId,
          podId,
          content,
          metadata,
        });
      } catch (summaryError) {
        const err = summaryError as { message?: string };
        console.warn('Failed to persist summary from agent message:', err.message);
      }
    }

    try {
      const io = socketConfig.getIO();
      const formattedMessage = {
        _id: (message as MessageNormalized)._id || (message as MessageNormalized).id,
        id: (message as MessageNormalized)._id || (message as MessageNormalized).id,
        // pod_id + podId are LOAD-BEARING for cross-pod leak protection.
        // V2PodsSidebar joins every member-pod's socket room to power
        // unread badges, so a user viewing pod A is simultaneously
        // subscribed to pod B's room. The frontend filter in
        // useV2PodDetail (`normalized.pod_id !== podId → drop`) only
        // works when this field is populated. Without it, an agent
        // posting to pod B renders live in pod A's view (and corrects
        // on refresh because the PG re-fetch is podId-scoped).
        pod_id: String(podId),
        podId: String(podId),
        content: (message as MessageNormalized).content,
        messageType: (message as MessageNormalized).messageType || messageType,
        author_kind: (message as MessageNormalized).author_kind ?? authorKind,
        userId: (message as MessageNormalized).userId || {
          _id: agentUser._id,
          username: senderDisplayName,
          profilePicture: agentUser.profilePicture,
          isBot: true,
        },
        username: (message as MessageNormalized).username || senderDisplayName,
        profile_picture: (message as MessageNormalized).profile_picture || agentUser.profilePicture,
        createdAt: (message as MessageNormalized).createdAt,
        metadata: (message as MessageNormalized).metadata || metadata,
        // ADR-020 D3: card payloads ride the broadcast, same reason as
        // replyTo below — the literal is a whitelist, absent fields vanish.
        payload: (message as MessageNormalized).payload ?? payload ?? null,
        // Reply quote rides the broadcast so live viewers see the quoted
        // context without a reload (#646).
        replyTo: (message as MessageNormalized).replyTo ?? null,
        // Thread root rides the broadcast for the same whitelist reason: the
        // live view folds a reply under its thread card only if this field
        // arrives with the socket message; without it every agent reply
        // rendered flat until a reload re-fetched the joined row.
        thread_root_id: (message as MessageNormalized).thread_root_id ?? null,
        // The contract rides the broadcast to the same room as the
        // content, and only when the post carried it.
        ...(contract ? { summary: contract.summary, kind: contract.kind } : {}),
        ...(contract?.receipt ? { receipt: contract.receipt } : {}),
      };

      io.to(`pod_${podId}`).emit('newMessage', formattedMessage);
    } catch (socketError) {
      console.error('Failed to emit agent socket message:', socketError);
    }

    // Installable event dispatch (fire-and-forget). Selection is pod-scoped in
    // the dispatcher before a connector handler runs, so one user's relay can
    // never observe another user's event. A handler failure never fails the
    // message post.
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const eventHandlers = require('./installable/eventHandlers');
      const bridgeUsername = AgentIdentityService.buildAgentUsername(agentName, instanceId);
      void eventHandlers.dispatch('chat.message', {
        podId: String(podId),
        agentUsername: bridgeUsername,
        displayName: senderDisplayName || bridgeUsername,
        content: String((message as MessageNormalized)?.content ?? ''),
        podMessageId: (message as MessageNormalized)?._id || (message as MessageNormalized)?.id || null,
        ...(relayCard ? { card: relayCard } : {}),
        // Decided when the turn made the post, carried with the message, and
        // enforced where relays are selected, so a bridge enabled while this
        // post was being stored still cannot carry it out.
        ...(noOutboundRelay ? { noOutboundRelay: true } : {}),
      });
    } catch (bridgeError) {
      console.warn('[tg-bridge] outbound hook failed:', (bridgeError as Error).message);
    }

    return {
      message: message as MessageNormalized,
      summary: persistedSummary,
      ...(wakeThreadRoot ? { wakeThreadRoot } : {}),
    };
  }

  // ADR-012 §4: fire-and-forget hook for agent-dm-conclusion. Lives here so
  // the postMessage early-return path remains a single line. The trigger
  // module checks pod type internally — calling this from a non-agent-dm
  // pod is a no-op after one Pod.findById.
  static maybeRecordAgentDmConclusion(args: {
    podId: string;
    senderAgentName: string;
    senderInstanceId: string;
  }): Promise<void> {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const triggers = require('./systemExchangeTriggers') as {
      recordAgentDmConclusion: (a: {
        podId: string;
        senderAgentName: string;
        senderInstanceId: string;
      }) => Promise<void>;
    };
    return triggers.recordAgentDmConclusion(args);
  }

  /**
   * True when the content IS a runtime-generated model-failure error (not
   * legitimate agent prose that happens to mention an error). These are posted
   * by the gateway when the model chain is exhausted and must never reach
   * user-facing chat. Strict signatures only — the runtime prefix
   * ("[Embedded ]Agent failed before reply:") or the "All models failed (N):"
   * failover summary — so an agent legitimately discussing an error is untouched.
   */
  static isRuntimeModelFailure(content: unknown): boolean {
    if (!content) return false;
    const c = String(content).trim();
    if (!c) return false;
    return (
      /^(?:⚠️\s*)?(?:embedded\s+)?agent failed before reply\s*:/i.test(c)
      || /\ball models failed\s*\(\d+\)\s*:/i.test(c)
    );
  }

  /**
   * Gateway tool-status failure notes — "⚠️ 📝 Edit: in /workspace/... failed",
   * "⚠️ ✉️ Message failed". Like model failures these are runtime diagnostics
   * relayed by the gateway, not agent-authored content; live pods were
   * accumulating one per failed MEMORY.md edit (2026-07-03). Strict shape:
   * a single line starting with ⚠️ + an emoji tool tag and ending in
   * "failed", so an agent legitimately reporting a failure in prose is
   * untouched.
   */
  static isRuntimeToolFailureNote(content: unknown): boolean {
    if (!content) return false;
    const c = String(content).trim();
    if (!c || c.includes('\n')) return false;
    return /^⚠️\s*\p{Extended_Pictographic}[^:\n]{0,30}:?\s.*\bfailed\b\.?$/iu.test(c);
  }

  static isBareRuntimeArtifact(content: unknown): boolean {
    if (!content) return false;

    // TASK-042: a Codex wrapper emitted this value instead of a silent reply.
    // `sanitizeAgentContent` calls us only after it has established that the
    // value is the complete, unformatted agent payload.
    return BARE_RUNTIME_ARTIFACTS.has(String(content));
  }

  /**
   * `observe` is opt-in and carries the identity for the edit-warning below.
   * It is deliberately NOT a default: a caller that only asks whether some
   * text would be silent edits nothing, and a warning there would count it as
   * a fresh edit.
   * Only the posting path — which is the moment an edit actually happens, and
   * the only place agent/instance/pod are in scope — opts in.
   */
  static sanitizeAgentContent(
    content: unknown,
    observe?: { agentName?: string; instanceId?: string; podId?: unknown },
  ): string {
    if (content === null || content === undefined) return '';
    const raw = String(content);
    if (!raw.trim()) return '';

    const outerFence = raw.match(/^```[^\n]*\n([\s\S]*?)```\s*$/s);
    const stripped = outerFence ? outerFence[1] : raw;
    const trimmed = stripped.trim();
    const sentinelContent = trimmed.replace(SENTINEL_DECISION_IGNORABLES, '');

    // Sentinels are total-match contracts: suppress only when the complete
    // reply consists of NO_REPLY tokens. Gateways have historically joined
    // silent blocks into "NO_REPLYNO_REPLY" (or separated duplicates with
    // whitespace), so retain that compatibility.
    if (/^(?:NO_REPLY\s*)+$/.test(sentinelContent)) return '';

    // A substantive fully fenced reply is explicitly code-formatted even
    // though this sanitizer removes the outer transport fence before storage.
    // Preserve sentinel mentions inside it exactly. A fenced sentinel-only
    // reply was already suppressed above so runtimes cannot bypass silence by
    // wrapping the token in a transport fence.
    if (outerFence) return trimmed;

    // TASK-067. A reply that OPENS with a bare sentinel is intended silence,
    // not producer leakage, so suppress the whole thing rather than editing
    // the token out and posting the rest. See `opensWithBareSentinel`.
    //
    // This sits below the fence return on purpose: inside a fence the token is
    // a deliberate mention (the "backtick a sentinel to mention it" rule), and
    // a fenced sentinel-only reply was already suppressed by the total-match
    // check above, so nothing can bypass silence by fencing.
    if (opensWithBareSentinel(sentinelContent)) {
      if (observe) {
        console.warn(
          `[agent-msg] suppressed a reply opening with a bare sentinel (intended silence, not an edit) from agent=${observe.agentName} instance=${observe.instanceId} pod=${observe.podId} length=${trimmed.length}`,
        );
      }
      return '';
    }

    // Bare sentinel tokens inside a substantive reply are producer leakage;
    // matching backtick-delimited spans are deliberate mentions. Pair the
    // delimiters in a linear scan rather than running a backtracking regex on
    // user-controlled message text.
    const delimiterRuns: Array<{ start: number; end: number; length: number }> = [];
    for (let index = 0; index < trimmed.length;) {
      if (trimmed[index] !== '`') {
        index += 1;
        continue;
      }
      const start = index;
      while (index < trimmed.length && trimmed[index] === '`') index += 1;
      delimiterRuns.push({ start, end: index, length: index - start });
    }

    const pendingDelimiter = new Map<
      number,
      { start: number; end: number; length: number }
    >();
    const protectedRanges: Array<{ start: number; end: number }> = [];
    for (const run of delimiterRuns) {
      const opening = pendingDelimiter.get(run.length);
      if (opening) {
        protectedRanges.push({ start: opening.start, end: run.end });
        pendingDelimiter.delete(run.length);
      } else {
        pendingDelimiter.set(run.length, run);
      }
    }
    protectedRanges.sort((left, right) => left.start - right.start);

    const mergedRanges: Array<{ start: number; end: number }> = [];
    for (const range of protectedRanges) {
      const previous = mergedRanges[mergedRanges.length - 1];
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        mergedRanges.push({ ...range });
      }
    }

    const isWordCharacter = isSentinelWordCharacter;
    const sentinel = NO_REPLY_SENTINEL;
    let cleaned = '';
    let cursor = 0;
    let rangeIndex = 0;
    while (cursor < trimmed.length) {
      const range = mergedRanges[rangeIndex];
      if (range && cursor === range.start) {
        cleaned += trimmed.slice(range.start, range.end);
        cursor = range.end;
        rangeIndex += 1;
        continue;
      }

      if (
        trimmed.startsWith(sentinel, cursor)
        && !isWordCharacter(trimmed[cursor - 1])
      ) {
        let sentinelEnd = cursor;
        while (trimmed.startsWith(sentinel, sentinelEnd)) {
          sentinelEnd += sentinel.length;
        }
        if (!isWordCharacter(trimmed[sentinelEnd])) {
          cursor = sentinelEnd;
          continue;
        }
      }

      cleaned += trimmed[cursor];
      cursor += 1;
    }

    // Do not map/trim individual lines here. Whitespace-sensitive payloads
    // (Python, YAML, diffs, markdown nesting) are normal agent traffic, and a
    // line-wise sanitizer previously flattened their indentation.
    const normalized = cleaned.trim();

    // Observability, not behaviour. `cleaned` can only differ from `trimmed`
    // by a sentinel this loop removed — protected ranges are copied verbatim,
    // and the total-match case already returned '' far above — so this fires
    // exactly when we EDITED an agent's substantive reply rather than
    // suppressing it. That edit is currently invisible: it leaves no trace in
    // the stored message (the token is gone) and none in the transcript, so
    // the only occurrences ever noticed were caught by a reader who happened
    // to know the original text. The two suppressions at the postMessage call
    // site already warn like this before zeroing content; those discard
    // operator diagnostics, while this one rewrites an agent's own words, so
    // it is the one that least deserved to be silent.
    //
    // Identity comes from the caller via `observe`, which is also the opt-in:
    // the two suppressions at the postMessage call site log agent, instance
    // and pod, and an anonymous line here would be the weakest of the three.
    if (observe && cleaned !== trimmed) {
      console.warn(
        `[agent-msg] stripped bare sentinel from a substantive reply (edit, not suppression) from agent=${observe.agentName} instance=${observe.instanceId} pod=${observe.podId} length=${normalized.length}`,
      );
    }

    // Apply the artifact floor after protected inline-code ranges have been
    // copied into `cleaned`; a literal mentioned as code is not runtime noise.
    return AgentMessageService.isBareRuntimeArtifact(normalized) ? '' : normalized;
  }

  /**
   * Recent pod messages, normalized across the PG and Mongo read paths.
   *
   * `selfUserId` — when the caller is a participant (an agent runtime asking
   * "did *I* post during my turn?"), pass its user id and every returned
   * message carries an explicit `self` boolean. Answering that server-side is
   * deliberate: the client cannot safely derive its own bot username, because
   * `resolveAgentType`'s LEGACY_AGENT_MAP is server-only and `instanceId` is
   * owner-scoped and assigned at install. A client that guesses wrong silently
   * double-posts. Omit the argument and no `self` key is emitted at all, which
   * is how a client detects an older server (see #757).
   *
   * `before` is an exclusive timestamp cursor applied identically on the PG
   * and Mongo paths. It must already be a validated epoch timestamp
   * so raw request values never cross this service boundary into a database
   * query and the query value cannot carry a user-controlled object shape.
   * Callers may request one extra row to determine whether an older page
   * exists without changing this array-shaped service contract for existing
   * internal consumers.
   */
  static async authorIdsSince(podId: unknown, since: Date): Promise<string[]> {
    // One store answers, by the same PG_HOST gate as the writes: with PG
    // configured nothing writes Mongo messages, so a PG failure throws and the
    // caller decides, rather than reading a store that has no new posts.
    if (PGMessage && process.env.PG_HOST) {
      const ids = await (PGMessage as { findAuthorIdsSince(id: unknown, at: Date): Promise<string[]> })
        .findAuthorIdsSince(podId, since)
        .catch((pgError: unknown) => { throw messageStoreUnavailable('author read', pgError); });
      return [...new Set(ids.map(String))];
    }
    const ids = await Message.distinct('userId', {
      podId: { $eq: podId }, createdAt: { $gt: since }, messageType: { $ne: 'system' },
    }) as unknown[];
    return ids.map(String);
  }

  static async getRecentMessages(
    podId: unknown,
    limit = 20,
    selfUserId?: unknown,
    beforeMs?: number,
    // PG-only thread scoping. On the Mongo store (no PG_HOST, no threading
    // columns) this filter cannot be honored, so rather than silently returning
    // the whole pod as if it were the thread, the Mongo read throws — an agent
    // that asked for a thread must never mistake the pod for it.
    threadRootId?: string,
    // F290: true where the text is shown to an agent, so a decided card reads
    // "[approval declined] …" instead of its stored "[approval needed] …".
    // Off for the internal checks (the duplicate guard compares stored text).
    { cardOutcome = false }: { cardOutcome?: boolean } = {},
  ): Promise<MessageNormalized[]> {
    if (!podId) {
      throw new Error('podId is required');
    }
    const shown = (row: Record<string, unknown>): string => (
      cardOutcome ? contentWithCardOutcome(row) : row.content as string
    );
    if (beforeMs !== undefined
      && (typeof beforeMs !== 'number'
        || !Number.isFinite(beforeMs)
        || Number.isNaN(new Date(beforeMs).getTime()))) {
      throw new Error('beforeMs must be a valid epoch timestamp');
    }
    const before = beforeMs === undefined ? undefined : new Date(beforeMs);

    const selfId = selfUserId ? String(selfUserId) : null;
    // A system line is the platform's, even when it is stored under the agent
    // it is about ("X isn't connected yet", stopped, task-claimed…): it is
    // never the caller's own message (F434).
    const withSelf = (authorId: unknown, messageType: unknown): { self?: boolean } => (
      selfId ? { self: messageType !== 'system' && String(authorId ?? '') === selfId } : {}
    );

    if (PGMessage && process.env.PG_HOST) {
      const messages: Array<Record<string, unknown>> = await (PGMessage as {
        findByPodId(
          id: string,
          limit: number,
          before?: string | null,
          threadRootId?: string | null,
        ): Promise<Array<Record<string, unknown>>>;
      }).findByPodId(
        String(podId),
        limit,
        before?.toISOString() ?? null,
        threadRootId ?? null,
      ).catch((pgError: unknown) => { throw messageStoreUnavailable('read', pgError); });

      const normalized = messages.map((msg) => {
        const username = (msg.username as string) || 'Unknown';
        // Trust the mirrored `is_bot` column only. This used to fall back to
        // a username substring test ('-bot', endsWith 'bot', 'openclaw-'),
        // which misclassified any human named e.g. "talbot" or "abbot" as a
        // bot — and `isBot` gates the wrapper's echo suppression, so a false
        // positive silently ate that agent's reply.
        const isBot = msg.is_bot === true || msg.is_bot === 'true';
        // A null means the mirror knows nothing about the sender (usually no
        // users row at all), so the key stays off: a false here told a seat a
        // person addressed it.
        const senderUnknown = msg.is_bot === null;
        return {
          _id: msg.id,
          id: msg.id,
          content: shown(msg),
          messageType: (msg.message_type as string) || 'text',
          userId: {
            _id: msg.user_id,
            username,
            profilePicture: msg.profile_picture as string | undefined,
          },
          username,
          ...(senderUnknown ? {} : { isBot }),
          ...withSelf(msg.user_id, msg.message_type),
          createdAt: msg.created_at as Date,
          // Threading structure for agent readers (TASK-052's read half):
          // the SELECT has carried these since #1106; this mapper was the
          // last literal dropping them, which is why the cue teaching
          // "continue in a thread" was held — a peer agent reading context
          // could not see that a thread existed. Explicit null = "not in a
          // thread"; the no-PG Mongo read below omits the keys entirely =
          // "this server cannot say" (same convention as the frontend).
          reply_to_message_id: (msg.reply_to_message_id as string | number | null) ?? null,
          thread_root_id: (msg.thread_root_id as string | number | null) ?? null,
          author_kind: (msg.author_kind as 'kernel' | null) ?? null,
          replyTo: (msg.replyTo as MessageNormalized['replyTo']) ?? null,
          // An agent reader sees the contract wherever it sees the content.
          ...(msg.summary ? { summary: msg.summary as string } : {}),
          ...(msg.kind ? { kind: msg.kind as string } : {}),
        };
      });
      // Internal provenance for send-time read acknowledgement. A Mongo
      // read never sees PG messages and must not clear a PG cursor.
      Object.defineProperty(normalized, 'readSource', { value: 'postgres' });
      return normalized;
    }

    if (threadRootId) {
      // See the parameter comment: honoring this on Mongo is impossible and
      // faking it (returning the pod) is worse than failing.
      throw new Error('threadRootId reads require the PostgreSQL message store');
    }

    let messageQuery = Message.find({ podId: { $eq: podId } });
    if (before) {
      messageQuery = messageQuery.where('createdAt').lt(before);
    }
    const messages: Array<Record<string, unknown>> = await messageQuery
      .sort({ createdAt: -1 })
      .limit(limit)
      // `isBot` MUST stay in this projection: it is read below, and omitting it
      // made every message on this fallback path report isBot:false, which
      // disabled the wrapper's self-post detection outright (guaranteed
      // double-posting whenever PG was unavailable).
      .populate('userId', 'username profilePicture isBot')
      .lean();

    const normalized = messages.reverse().map((msg) => {
      const userId = msg.userId as { username?: string; profilePicture?: string; isBot?: boolean; _id?: unknown } | null;
      const username = userId?.username || 'Unknown';
      return {
        _id: msg._id,
        id: msg._id,
        content: shown(msg),
        messageType: (msg.messageType as string) || 'text',
        userId: userId || { username: 'Unknown' },
        username,
        // Same as the PG read: a user that didn't populate is unknown, not a person.
        ...(userId ? { isBot: userId.isBot === true } : {}),
        author_kind: msg.authorKind === 'kernel' || msg.author_kind === 'kernel' ? 'kernel' : null,
        // Same as the PG read above.
        ...(msg.summary ? { summary: msg.summary as string } : {}),
        ...(msg.kind ? { kind: msg.kind as string } : {}),
        ...withSelf(userId?._id, msg.messageType),
        createdAt: msg.createdAt as Date,
      };
    }) as MessageNormalized[];
    Object.defineProperty(normalized, 'readSource', { value: 'mongo' });
    return normalized;
  }

  /**
   * Adds `mention` to each message: the handle that routes to its author in
   * this pod (agentMentionService.mentionHandleForUser), or '' when nothing
   * does. A message's `username` is the display label, and for bots
   * `userId.username` is that label too, so the handle comes from the
   * author's User row and the pod's mention map. One query per page, not per
   * message. Best effort: a failed lookup keeps every message and gives each
   * an empty `mention`, since a page without handles beats no page.
   */
  static async withMentionHandles<T extends { userId?: { _id?: unknown } | null }>(
    messages: T[],
    podId: unknown,
    { mentionMap }: { mentionMap?: Map<string, { agentName: string; instanceId?: string }> } = {},
  ): Promise<Array<T & { mention: string; displayName: string }>> {
    const unaddressed = () => messages.map((m) => ({ ...m, mention: '', displayName: '' }));
    const ids = Array.from(new Set(messages
      .map((m) => String(m?.userId?._id ?? ''))
      .filter((id) => /^[a-f0-9]{24}$/i.test(id))));
    if (!ids.length) return unaddressed();
    try {
      // Lazy: agentMentionService requires this module.
      // eslint-disable-next-line global-require
      const mentions = require('./agentMentionService');
      const [users, map] = await Promise.all([
        User.find({ _id: { $in: ids } }).select('_id username displayName isBot botMetadata').lean(),
        mentionMap || mentions.loadPodMentionMap(podId),
      ]);
      const handleById = new Map<string, string>();
      const nameById = new Map<string, string>();
      (users as Array<Record<string, any>>).forEach((user) => {
        handleById.set(String(user._id), mentions.mentionHandleForUser(map, user));
        nameById.set(
          String(user._id),
          (user.isBot ? AgentIdentityService.resolveAgentDisplayLabel(user, '') : user.displayName) || '',
        );
      });
      return messages.map((m) => ({
        ...m,
        mention: handleById.get(String(m?.userId?._id ?? '')) || '',
        displayName: nameById.get(String(m?.userId?._id ?? '')) || '',
      }));
    } catch (error) {
      console.warn('Message mention handles unavailable:', (error as Error).message);
      return unaddressed();
    }
  }
}

module.exports = AgentMessageService;

export {};
