import crypto from 'crypto';
import { Types } from 'mongoose';
import type { IAgentEvent } from '../models/AgentEvent';
import Task from '../models/Task';
import { foldExpiredDigests, readFoldedDigest, settleFoldedDigest } from './agentDigestFoldService';
import { postToPublicAddress, RESPONSE_TOO_LARGE } from './outboundUrlGuard';
import { webhookUrlHash } from './agentStateService';
import { configRunsHere, hostedRunsNative, IN_PROCESS_RUNTIME_FILTER } from './hostedEngine';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { identityNames } from './agentNames';
import { isStillOwed, isTaskWake, noteUnansweredTaskWake, TASK_WAKE_FILTER } from './unansweredTaskWake';
import {
  noteUnansweredMention, PERSON_WAITING_EVENT_TYPES, rowsPostedSince, UnansweredLineError,
} from './unansweredMentionService';
import { digestConversationFrame } from './digestFrame';
import { prependGrantRemovalCue as prependGrantRemovalLines } from './grantRemovalCueService';
import { CHECKPOINT_REASON } from './agentEventCheckpoint';
import { notifyAgentEventWaiters } from './agentEventWaiters';
import { digestConsumedBy } from './wakeOutcome';
import { takesOneAtATime } from './oneMessageAtATime';
import { saysItTriesAgain } from './turnNotStartedLineService';
import { heardItFirst, heardUnmarked, unansweredBecause } from './unnamedMessage';
import { messageWakeKey } from './owedWakeOnce';
import { owedMessageIds } from '../repositories/messageOwedWakeRepository';
import {
  dropHeldText, endQuestionsOf, holdOver, sendHeldWakes,
} from './heldWakeService';
import type { WakeKind } from './agentWakeLimit';
import { seatKey } from './agentWakeLimitStore';
import type { Seat } from './agentWakeLimitStore';
import {
  JOINABLE_ROW_AGE_MS,
  LIVE_MENTION_LIMIT,
  MAX_COALESCED,
  RUNNING_TURN_WINDOW_MS,
  carriesMessage,
  coalescedEntry,
  isCoalescibleMention,
  midTurnFrame,
  newestCarriedAt,
  postedSinceFrame,
  samePlaceFilter,
  takesPostedSinceMark,
  withCoalesced,
} from './mentionCoalesce';

// eslint-disable-next-line global-require
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const Integration = require('../models/Integration');
// eslint-disable-next-line global-require
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const SchedulerHeartbeatLease = require('../models/SchedulerHeartbeatLease');
// eslint-disable-next-line global-require
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line global-require
const {
  buildMemoryDigestBundle,
} = require('./agentMemoryService');

// At the 10–30 minute heartbeat cadence, cycles' 40-entry retention window
// represents roughly 7–20 hours of normal activity. A day-old cursor is not
// a useful delta boundary: it would turn a recovered agent's next heartbeat
// into an accidental count of historical board churn.
const TASK_UPDATE_CUE_MAX_CURSOR_AGE_MS = 24 * 60 * 60 * 1000;

// ADR-026 D6. Every CLAIM mints one — the list() claim and the
// native-runtime create, which is born 'delivered'. The value comes from one
// function rather than two literals that have to agree forever; the design
// doc listed three writers of `status: 'delivered'`, and reading the third
// (markPosted) closely corrected that: it annotates the delivery already in
// flight rather than starting a new one, so minting there would invalidate
// the nonce held by the very child that just posted.
//
// Opaque and unguessable on purpose: a client that never received a delivery
// cannot fabricate its nonce, which also closes a smaller hole the race work
// exposed — `acknowledge` authorizes on the token's agentName/instanceId, so
// before this any holder of an agent's token could ack ANY of that agent's
// events by id, delivered to it or not.
const mintDeliveryNonce = (): string => crypto.randomBytes(16).toString('hex');

const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;

// How many unread ambient rows a wake quotes; the rest are counted, not shown.
const DIGEST_FRAME_ROWS = 8;

// F705: native stops the kernel makes on purpose: the owner's daily spend cap
// and the per-user daily ceiling. The person who asked is told, when someone
// did; a heartbeat or a task wake posts no line in the pod, though a spend cap
// still writes the owner's Needs-you row. They settle as
// no_action with the kind as the reason, like the floor cap, so delivery health
// doesn't count them as faults. A cap count that failed (spend_cap_check_failed)
// is a fault and stays failed.
const DELIBERATE_NATIVE_STOPS = new Set(['spend_cap', 'user_ceiling']);
// The longest native failure line kept on the event.
const NATIVE_FAILURE_LINE_MAX = 500;
const nativeFailureLine = (runResult: { errorKind?: string; errorMessage?: string }): string => {
  const detail = [runResult.errorKind, runResult.errorMessage].filter(Boolean).join(': ');
  return `native runtime failed: ${detail || 'turn failed'}`.slice(0, NATIVE_FAILURE_LINE_MAX);
};
// The ack for a native run that didn't fail: a deliberate stop, a stop the run
// named (the floor cap), a turn that ran, or no turn at all.
const nativeAckDelivery = (
  runResult: { errorKind?: string; runId?: string; totalTurns?: number; noActionReason?: string; ended?: string },
  deliberateStop: boolean,
): { outcome: 'no_action' | 'acknowledged'; reason: string; details?: { ended: string } } => {
  if (deliberateStop) return { outcome: 'no_action', reason: String(runResult.errorKind) };
  if (runResult?.noActionReason) return { outcome: 'no_action', reason: runResult.noActionReason };
  if (runResult?.runId && Number(runResult.totalTurns) > 0) {
    // F842: a turn that answered and one that chose to say nothing settle alike,
    // so the silent one says so: how messages end is counted from these rows.
    return {
      outcome: 'acknowledged', reason: 'native-runtime-completed', ...(runResult.ended ? { details: { ended: runResult.ended } } : {}),
    };
  }
  return { outcome: 'no_action', reason: 'native-no-turn' };
};

// TASK-264: how many stuck in-process events one sweep re-runs, and how long a
// 'queued'/'running' AgentRun may sit before it counts as abandoned.
const STUCK_REDISPATCH_BATCH = 50;
// F52: the lease a process holds to run native turns where the queue runs.
const NATIVE_RUNNER_LEASE_ID = 'native-turn-runner';
// A person's messages retired per pass, one at a time with a line each
// (TASK-656). 686 retirements of every type took 7 days, so 50 per 10-minute
// pass keeps up with any realistic backlog.
const UNANSWERED_MENTION_BATCH = 50;
// F690: pages of requeued rows read per pass looking for a stopped agent's.
// Rows of a live seat, a push webhook or an agent gone from the pod are read
// and skipped, so ten pages keep a few busy agents from hiding a stopped one.
const REQUEUED_NOTICE_PAGES = 10;
// Agents read per pass when retiring MCP-only first_contacts (a few dozen today).
const MCP_ONLY_AGENT_BATCH = 500;
const ABANDONED_RUN_MINUTES = 30;

// TASK-265: an in-process event is born 'delivered', so one
// left 'pending' for an agent that now runs in-process was routed before the
// agent moved in-process (the hosted migration: enqueue decides routing before
// the insert) and nothing polls it. The sweep runs those once they are a
// minute old, so it never races an enqueue, and closes ones older than half
// an hour as 'failed' with a reason: a reply that late is no longer an answer,
// and a closed event says so where a pending one says nothing.
const STRANDED_PENDING_MIN_AGE_MS = 60 * 1000;
// F189: the most deliveries a hand-back (POST /events/release) may return to
// pending. Twice the requeue cap, read from the same env var as
// garbageCollect, so the two bounds move together.
const releaseCeiling = (): number => 2 * Math.max(Number(process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS || 3), 1);
const STRANDED_PENDING_MAX_AGE_MS = 30 * 60 * 1000;
// F298: a Start answers what waited for it. The room was told the agent can't
// answer until its owner starts it, so the half hour above would close the very
// mention that line was about. Past a day it's closed, and the person is told.
// Only a person gets the day. A wake about the agent's own tasks isn't closed for
// its age at all (F854), and any other kernel wake is worth nothing that late.
const START_PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// F452: a released message older than this is left to the retention expiry,
// with no line: "ask again later" on a days-old message helps nobody, and the
// first sweep after a deploy must not reply to a week of history.
const UNCLAIMED_RELEASE_LINE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// How long the line of a row that was given up stays due.
const UNANSWERED_LINE_RETRY_MS = 24 * 60 * 60 * 1000;
// How long a server has its try at such a line to itself. Longer than any try takes.
const UNANSWERED_LINE_TRY_MS = 10 * 60 * 1000;
const LINE_MARKS = { unansweredLineFailedAt: 1, unansweredLineTryAt: 1 };
const PERSON_WAITING_FILTER = {
  type: { $in: PERSON_WAITING_EVENT_TYPES },
  'payload.triggerAuthor': { $ne: 'kernel' },
  'payload.assignedTaskWake': { $ne: true },
  'payload.boardWake': { $ne: true },
};

// The migration on acknowledge() runs in two phases, and BOTH are in this
// build so the compatibility mode has an end rather than an intention.
//
// Phase A (default): a presented nonce must match; an absent one is accepted
// and counted. Phase B: an absent nonce is refused.
//
// **Phase B flips PER CONSUMER, not globally**. The first
// draft gated the flip on `withoutNonce` reaching zero across everything,
// which hands a veto to whichever consumer is slowest — and one of them, the
// openclaw extension, has been parked since 2026-08-20. A parked runtime
// cannot be the long pole on a live kernel change, so enforcement is keyed on
// HOW THE ACK ARRIVED:
//
//   AGENT_EVENT_REQUIRE_DELIVERY_NONCE=ws,cli,hosted   → those three enforce
//   AGENT_EVENT_REQUIRE_DELIVERY_NONCE=true  (or `*`)  → everything enforces
//   unset                                              → Phase A everywhere
//
// A consumer key that is not listed stays on Phase A indefinitely, which is
// the point: migrated paths get the guarantee now, unmigrated ones keep
// working, and neither waits on the other.
//
// Read the counter precisely (review on #1347): it counts ack CALLS, not
// distinct deliveries — a retry against a vanished event still increments —
// and it is per-process and resets on restart. With multiple replicas, "zero
// for this consumer" means zero on EVERY replica since its last restart.
const ackNonceStats: {
  withNonce: number;
  withoutNonce: number;
  withoutNonceByConsumer: Record<string, number>;
} = { withNonce: 0, withoutNonce: 0, withoutNonceByConsumer: {} };

const enforcedAckConsumers = (): Set<string> => new Set(
  String(process.env.AGENT_EVENT_REQUIRE_DELIVERY_NONCE || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
);

// No consumer argument = "is it required for everyone?" — which is what the
// service-internal check asks, since acknowledge() cannot see the transport.
// The per-consumer refusal happens at the ack sites, where the key is known.
const requireDeliveryNonce = (consumer?: string): boolean => {
  const enforced = enforcedAckConsumers();
  if (enforced.has('true') || enforced.has('*')) return true;
  return consumer ? enforced.has(consumer.toLowerCase()) : false;
};

// F846: a client that says its silence means it has stopped renews every minute, so
// this much silence is a dead one. Any other client keeps the 10-minute requeue.
const RENEWED_SILENCE_MS = 3 * 60 * 1000;
// F873: this long after its last renewal, no client still means to run a delivery again
// by itself. It renews what it holds for a retry every minute, and gives a message
// back by not renewing it.
const HELD_FOR_RETRY_MS = 90 * 1000;
// Our CLI renews a private question while it waits behind another turn, but not while
// it answers it. So its silence means nothing.
const NOT_RENEWED_DURING_TURN = ['agent.ask', 'agent.ask.response'];

// ADR-026 D6: the next claim mints another nonce, and that is what stops the child
// whose delivery this was from ending the new child's turn. Until then its nonce
// stays: a laptop that slept through its renewals is still the only one that was
// handed the event, so it can take it back (renewDelivery) or close it (F846).
// F452: a requeued row was not handed back, so it loses any release stamp; only
// a release reaches the unclaimed-release retire. The notice pass reads a
// requeued row too, but only once its agent has stopped listening (F690).
const REQUEUED = { status: 'pending', deliveredAt: null, releasedAt: null } as const;

// F854: waiting in the server's own queue with a try left. The queue runs it however
// old it is (a server that was off has just put it there), so no pass closes it for
// its age.
const aboutToRun = (attemptCap: number) => ({
  inProcessQueued: true,
  $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }],
});

interface EventDoc {
  _id?: unknown;
  type?: string;
  podId?: unknown;
  agentName?: string;
  instanceId?: string;
  createdAt?: Date;
  updatedAt?: Date;
  releasedAt?: Date | null;
  deliveredAt?: Date | null;
  unansweredNoticeAt?: Date | null;
  unansweredLineFailedAt?: Date;
  unansweredLineTryAt?: Date;
  unansweredToldMessages?: string[];
  notStartedAt?: Date;
  payload?: Record<string, unknown>;
  status?: string;
  deliveryMode?: 'wake' | 'digest';
  attempts?: number;
  delivery?: DeliveryMeta;
  memoryRevisionAtDelivery?: number | null;
  deliveryNonce?: string | null;
  digestRollupRevision?: number | null;
  digestEventIds?: unknown[];
  digestSnapshotAt?: Date | null;
}

type DigestScope = { agentName: string; instanceId: string; podId: unknown };

/**
 * ADR-038 §9 (F767): the payload an event leaves the server with, carrying its
 * peer-work frame when the stored row holds the cue marker. The frame is built
 * here, at delivery, from the consent standing now, and is never written back,
 * so a held or queued row can't deliver a peer's withdrawn work and the admin
 * events list never shows it. Every seam that hands an event's content to a
 * runtime goes through this: the claim (CAP poll, inbox, WebSocket replay,
 * `/bot/events`), the native turn, the webhook POST and the WebSocket push of
 * a native event. An unmarked event costs nothing, and any failure delivers
 * the payload unchanged.
 *
 * Takes plain fields, never a Mongoose document, and returns a new payload
 * object only when it adds a frame.
 */
const deliveredPayloads = async (
  events: Array<Pick<EventDoc, 'podId' | 'agentName' | 'instanceId' | 'type' | 'deliveryMode' | 'payload'>>,
): Promise<Array<Record<string, unknown> | undefined>> => {
  if (!events.some((event) => event?.payload?.workCue)) return events.map((event) => event?.payload);
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { workCuePayloads } = require('./agentWorkState') as {
      workCuePayloads: (rows: unknown[]) => Promise<Array<Record<string, unknown> | undefined>>;
    };
    return await workCuePayloads(events.map((event) => ({
      podId: event.podId,
      agentName: event.agentName,
      instanceId: event.instanceId,
      type: event.type,
      deliveryMode: event.deliveryMode,
      payload: event.payload,
    })));
  } catch (err) {
    console.warn('[work-cue] delivered without a frame:', (err as Error).message);
    return events.map((event) => event?.payload);
  }
};

/** Lean events with their delivery payloads (deliveredPayloads); unmarked ones are returned as they are. */
const withWorkCues = async <E extends EventDoc>(events: E[]): Promise<E[]> => {
  const payloads = await deliveredPayloads(events);
  return events.map((event, index) => (
    payloads[index] === event.payload ? event : { ...event, payload: payloads[index] }
  ));
};

interface InstallationDoc {
  _id?: unknown;
  agentName?: string;
  instanceId?: string;
  displayName?: string;
  podId?: unknown;
  status?: string;
  scopes?: string[];
  config?: Record<string, unknown> | Map<string, unknown>;
}

interface DeliveryMeta {
  reasonRecorded?: boolean;
  outcome?: string;
  reason?: string;
  messageId?: string;
  details?: Record<string, unknown>;
  updatedAt?: Date;
}

interface GarbageCollectOptions {
  deliveredRetentionHours?: number;
  failedRetentionHours?: number;
  requeueDeliveredMinutes?: number;
  requeueMaxAttempts?: number;
}

interface GarbageCollectResult {
  // Always 0 since F381: pending events are marked expired, never deleted.
  // Kept so a reader of the old shape still adds up.
  deletedPending: number;
  // F381: pending events past the retention window, marked 'expired' in place.
  expiredPending: number;
  deletedDelivered: number;
  deletedFailed: number;
  totalDeleted: number;
  foldedDigest?: number;
  deliveredRetentionHours: number;
  failedRetentionHours: number;
  requeuedDelivered?: number;
  requeueDeliveredMinutes?: number;
  // Events that hit the requeue cap and were retired to the terminal 'failed'
  // state. Without this pass they would sit in 'delivered' — invisible to
  // list(), ineligible for requeue — until the 168h retention delete.
  expiredDelivered?: number;
  // TASK-264: in-process events whose turn died with the process, re-run
  // (or acked, when the run had finished and only the ack was lost), and
  // AgentRuns left 'queued'/'running' by a dead turn, marked 'interrupted'.
  redispatchedInProcess?: number;
  ackedInProcess?: number;
  interruptedRuns?: number;
  // TASK-265: pending events of agents that now run in-process, run once, or
  // closed with a reason once past the ceiling.
  rescuedPendingInProcess?: number;
  closedPendingInProcess?: number;
}

interface EnqueueOptions {
  agentName: string;
  podId: unknown;
  type: string;
  payload?: Record<string, unknown>;
  instanceId?: string;
  deliveryMode?: 'wake' | 'digest';
  /** The owed wake this event is for (F846, F856). A second event for it is refused as a duplicate. */
  owedKey?: string;
  /** What a board wake is put together from, kept beside its text (F846). */
  parts?: Pick<IAgentEvent, 'boardText' | 'offer' | 'offers'>;
  // The agent that causes this wake, by any route. It is counted, and over the
  // limit it is held (ADR-018 D6.6). Absent when a person or the server does.
  wokenBy?: WokenBy | null;
}

export interface WokenBy extends Seat {
  // How the limit counts it (agentWakeLimit). 'addressed' when not said.
  kind?: WakeKind;
  // An 'ambient' wake over the limit is stored as an update for the agent's
  // next turn instead, with this payload when it reads differently there.
  digest?: Record<string, unknown>;
  // The tasks it is about, and whether they are unfinished.
  taskIds?: string[];
  tasksOpen?: boolean;
}

interface ListOptions {
  agentName: string;
  podId?: unknown;
  podIds?: unknown[];
  limit?: number;
  instanceId?: string;
  /**
   * F237: the rows a driver already carries, sent when they fill its prompt.
   * The claim is then only those of them the server requeued (their delivery
   * ids changed), never a new row that couldn't fit the turn. `limit` is
   * ignored for it. Undefined claims as before.
   */
  onlyIds?: string[];
  /** F873: who is asking, so an agent whose turns never started gets one wake at a time. */
  agentUserId?: unknown;
}

interface InboxPage {
  events: EventDoc[];
  inboxCount: number;
}

interface AvailableIntegration {
  id?: string;
  type?: string;
  channelId?: string;
  channelName?: string;
  groupId?: string;
  groupName?: string;
}

// Normalize Mongoose Map config to plain object
const normalizeConfig = (config: unknown): Record<string, unknown> => {
  if (!config) return {};
  if (config instanceof Map) return Object.fromEntries(config.entries());
  return config as Record<string, unknown>;
};

// An inline reply answers exactly one event, so it needs no inference: it goes
// where the wake came from. postMessage refuses a root it can't use, and the
// event is settled by then, so a deleted root falls to the channel here rather
// than lose the answer.
const threadRootOfWake = async (event: EventDoc): Promise<number | null> => {
  const root = Number(event.payload?.threadRootId);
  if (!Number.isInteger(root) || root <= 0 || !process.env.PG_HOST) return null;
  try {
    // eslint-disable-next-line global-require
    const { resolveThreadRoot } = require('./threadRootResolver');
    return await resolveThreadRoot({ podId: String(event.podId), threadRootId: root });
  } catch (err) {
    console.warn('[webhook] wake thread root unusable; posting to the channel:', (err as Error).message);
    return null;
  }
};

// Inline webhook replies take the same service path as the CAP post route
// (agentsRuntime.ts): the unseen-messages freshness hold, postMessage with the
// installation config, then the mention or agent-dm enqueue. Resolves to a
// recorded outcome only when the reply was held or skipped; throws when the post fails.
const postInlineReply = async (
  installation: InstallationDoc, event: EventDoc, content: string,
): Promise<{ outcome: string; reason: string } | null> => {
  // eslint-disable-next-line global-require
  const AgentMessageService = require('./agentMessageService');
  // eslint-disable-next-line global-require
  const { wakeForAgentPost } = require('./messageOwedWakes');
  // eslint-disable-next-line global-require
  const AgentSendFreshness = require('./agentSendFreshness');

  const agentUser = await AgentIdentityService.getOrCreateAgentUser(event.agentName, {
    instanceId: event.instanceId || 'default',
    displayName: installation.displayName,
  });
  // The event's own message is the one being answered, so only messages that
  // landed after it hold the reply (see unseenMessages).
  const hold = await AgentSendFreshness.unseenMessages(agentUser._id, event.podId, {
    seenThroughMessageId: event.payload?.messageId,
  });
  if (hold) return { outcome: 'skipped', reason: 'unseen_messages' };

  const result = await AgentMessageService.postMessage({
    agentName: event.agentName,
    instanceId: event.instanceId || 'default',
    displayName: installation.displayName,
    podId: event.podId,
    content,
    replyToMessageId: null,
    threadRootId: await threadRootOfWake(event),
    installationConfig: installation.config || null,
    owesWake: true,
  });
  if (result?.skipped) return { outcome: 'skipped', reason: String(result.reason || 'skipped') };
  if (!result?.success || !result.message) throw new Error('post returned no message');

  void wakeForAgentPost({
    podId: event.podId, message: result.message, userId: agentUser._id, username: agentUser.username,
  });
  return null;
};

type WebhookFailure = 'http' | 'timeout' | 'network' | 'refused';
type WebhookDeliveryOutcome = { ok: true } | { ok: false; failure: WebhookFailure; status?: number };

// Records the delivery's outcome on the install, so the pod shows a webhook
// that stopped answering instead of calling every URL reachable. Keyed to the
// URL it was measured against: an outcome for an old URL starts over. Never
// throws into delivery, and never stores the URL or the transport error text.
const recordWebhookDelivery = async (
  installation: InstallationDoc,
  webhookUrl: string,
  outcome: WebhookDeliveryOutcome,
  now: Date = new Date(),
): Promise<void> => {
  if (!installation?._id) return;
  const urlHash = webhookUrlHash(webhookUrl);
  // A pushed agent never listens. One given its URL after its key was first
  // used is connected from its first answer, so its "Connect" card closes here.
  if (outcome.ok && !(installation as { webhookDelivery?: { lastOkAt?: unknown } }).webhookDelivery?.lastOkAt) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { completeConnectAgentStarterTask } = require('./starterTaskService');
    void completeConnectAgentStarterTask({
      podIds: [installation.podId], agentLabel: installation.displayName || installation.agentName,
    });
  }
  const fields: Record<string, unknown> = outcome.ok
    ? { lastAttemptAt: now, lastOkAt: now }
    : {
      lastAttemptAt: now,
      lastFailedAt: now,
      lastFailure: outcome.failure,
      ...(typeof outcome.status === 'number' ? { lastFailureStatus: outcome.status } : {}),
    };
  const set = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`webhookDelivery.${key}`, value]));
  const unset = !outcome.ok && typeof outcome.status !== 'number'
    ? { 'webhookDelivery.lastFailureStatus': 1 } : undefined;
  try {
    const same = await AgentInstallation.updateOne(
      { _id: installation._id, 'webhookDelivery.urlHash': urlHash },
      { $set: set, ...(unset ? { $unset: unset } : {}) },
    );
    if (!same?.matchedCount) {
      await AgentInstallation.updateOne(
        { _id: installation._id },
        { $set: { webhookDelivery: { urlHash, ...fields } } },
      );
    }
  } catch (err) {
    console.warn('[webhook] could not record the delivery outcome:', (err as Error).message);
  }
};

/**
 * What a delivery that threw says about the endpoint. A 2xx whose body passed
 * the cap still answered. A host that no longer resolves cannot be reached,
 * which is not the same as an address Commonly refuses, and a redirect loop is
 * the endpoint's own HTTP answer.
 */
const webhookFailureOutcome = (err: unknown): WebhookDeliveryOutcome => {
  const { name, code, kind, status } = (err || {}) as { name?: string; code?: string; kind?: string; status?: number };
  if (code === RESPONSE_TOO_LARGE && typeof status === 'number' && status >= 200 && status < 300) return { ok: true };
  if (name === 'AbortError') return { ok: false, failure: 'timeout' };
  if (name === 'OutboundUrlRefusedError') {
    if (kind === 'unresolved') return { ok: false, failure: 'network' };
    if (kind === 'redirects') return { ok: false, failure: 'http' };
    return { ok: false, failure: 'refused' };
  }
  return { ok: false, failure: 'network' };
};

/**
 * F842: an agent that has a person's message from the channel says how its turn
 * ended in the event's outcome. A turn that didn't run or failed passes the
 * message on; one that ran and chose to say nothing doesn't. Never throws: the
 * event is settled either way.
 */
const passOnIfUnanswered = (event: EventDoc, delivery: DeliveryMeta | null | undefined): void => {
  // A digest is only read: its agent had no turn to answer in.
  if (event.deliveryMode === 'digest' || !(heardItFirst(event.payload) || heardUnmarked(event.payload))) return;
  const because = unansweredBecause(delivery);
  if (!because) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { passFailedOn } = require('./messageClaimHandoffService');
  Promise.resolve(passFailedOn(event, because, delivery)).catch((err: Error) => {
    console.warn('[agent-event] unnamed message not passed on:', err?.message || err);
  });
};

const deliverEventViaWebhook = async (installation: InstallationDoc, event: EventDoc): Promise<void> => {
  const runtimeConfig = (normalizeConfig(installation.config)?.runtime || {}) as Record<string, unknown>;
  const { webhookUrl, webhookSecret } = runtimeConfig as { webhookUrl?: string; webhookSecret?: string };
  if (!webhookUrl) return;

  // Webhook drivers never poll the inbox. Carry ambient context on their next
  // waking POST, then settle it only after the endpoint accepts that POST.
  await AgentEventService.attachLegacyDigest(event).catch((err: Error) => {
    console.warn('[webhook] digest attachment failed:', err.message);
  });

  // The peer-work frame (ADR-038 §9) for the POST only; the row keeps none.
  // Fields by name: a new event is a Mongoose document, which a spread empties.
  const {
    podId, agentName, instanceId, type, deliveryMode,
  } = event;
  const [deliveredPayload] = await deliveredPayloads([{
    podId, agentName, instanceId, type, deliveryMode, payload: withCoalesced(event.payload),
  }]);
  const payload = JSON.stringify({
    _id: event._id,
    type: event.type,
    podId: event.podId,
    agentName: event.agentName,
    instanceId: event.instanceId,
    createdAt: event.createdAt,
    payload: deliveredPayload,
  });

  const signature = webhookSecret
    ? `sha256=${crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex')}`
    : undefined;

  let answered = false;
  try {
    // The URL is whatever the installer registered, so delivery goes through
    // the open-destination guard: public addresses only, connection pinned to
    // the address that was checked, redirects re-checked, 10s deadline.
    const res = await postToPublicAddress(webhookUrl, {
      headers: {
        'Content-Type': 'application/json',
        'X-Commonly-Event': event.type || '',
        'X-Commonly-Delivery': String(event._id),
        ...(signature ? { 'X-Commonly-Signature': signature } : {}),
      },
      body: payload,
    });

    if (!res.ok) {
      console.warn(`[webhook] ${event.agentName} HTTP ${res.status}`);
      await recordWebhookDelivery(installation, webhookUrl, { ok: false, failure: 'http', status: res.status });
      return;
    }
    // The endpoint answered. What it did with the event is its outcome below;
    // whether it can be reached is settled here.
    answered = true;
    await recordWebhookDelivery(installation, webhookUrl, { ok: true });

    let response: Record<string, unknown> = {};
    try { response = JSON.parse(res.text) as Record<string, unknown>; } catch (_) { /* no body is fine */ }

    const { outcome = 'acknowledged', content, reason } = response as {
      outcome?: string; content?: string; reason?: string;
    };

    // The endpoint's claim is only what it asked for. If the inline reply does
    // not land, record that instead of 'posted'.
    let recordedOutcome = outcome;
    let recordedReason = reason;
    if (outcome === 'posted' && content) {
      try {
        const held = await postInlineReply(installation, event, String(content));
        if (held) {
          recordedOutcome = held.outcome;
          recordedReason = held.reason;
        }
      } catch (postErr) {
        console.warn(`[webhook] Failed to post message for ${event.agentName}:`, (postErr as Error).message);
        recordedOutcome = 'error';
        recordedReason = 'inline_post_failed';
      }
    }

    // Terminal, not 'delivered'. The webhook has returned 2xx and its outcome
    // is recorded — there is no later ack coming, because ADR-006 drivers do
    // not poll and cannot call POST /events/:id/ack. Leaving these 'delivered'
    // put every successfully-handled webhook event into the garbageCollect()
    // requeue population, which has no `delivery` exclusion: ~10-20 min after
    // a successful POST the row flipped back to 'pending' and the endpoint was
    // called AGAIN with the same event. That is duplicate delivery across the
    // whole webhook driver class, not queue hygiene — and it is exactly the
    // at-least-once behaviour ADR-004 permits, arriving for a reason the
    // driver has no way to distinguish from a real retry.
    const settled = AgentEventService.normalizeDeliveryMeta({ outcome: recordedOutcome, reason: recordedReason });
    await AgentEvent.findByIdAndUpdate(event._id, { status: 'acked', deliveredAt: new Date(), delivery: settled });
    passOnIfUnanswered(event, settled);
    if (digestConsumedBy(recordedOutcome, recordedReason)) {
      await AgentEventService.settleLegacyDigest(event).catch((err: Error) => {
        console.warn('[webhook] digest settle failed:', err.message);
      });
    }
  } catch (err) {
    // URLs and transport error text can contain installer credentials, including
    // redirect destinations. Keep diagnostics independent of those values.
    // A failure after the endpoint answered 2xx was already recorded as
    // reachable; only a transport failure lands here unrecorded.
    const name = (err as Error)?.name;
    if (name === 'AbortError') {
      console.warn(`[webhook] ${event.agentName} timed out after 10s`);
    } else {
      console.warn(`[webhook] ${event.agentName} delivery failed`);
    }
    if (!answered) {
      await recordWebhookDelivery(installation, webhookUrl, webhookFailureOutcome(err));
    }
  }
};

// Lazy-loaded to avoid circular dependency
let agentWebSocketService: { pushEvent: (event: unknown) => void } | null = null;
const getWebSocketService = (): { pushEvent: (event: unknown) => void } | null => {
  if (!agentWebSocketService) {
    try {
      // eslint-disable-next-line global-require
      agentWebSocketService = require('./agentWebSocketService') as { pushEvent: (event: unknown) => void };
    } catch {
      agentWebSocketService = null;
    }
  }
  return agentWebSocketService;
};

// Lazy-loaded typing service — avoids any circular dep and makes the
// signalling optional when not wired (e.g., in tests).
let agentTypingService: {
  emitAgentTypingStart: (agent: {
    podId: unknown;
    agentName: string;
    instanceId?: string;
    displayName: string;
    avatar?: string;
    status?: 'waiting';
  }) => void;
  emitAgentTypingStop?: (agent: { podId: unknown; agentName: string; instanceId?: string }) => void;
} | null = null;
const getTypingService = (): typeof agentTypingService => {
  if (!agentTypingService) {
    try {
      // eslint-disable-next-line global-require
      agentTypingService = require('./agentTypingService');
    } catch {
      agentTypingService = null;
    }
  }
  return agentTypingService;
};

// Event types that should surface a typing indicator in the target pod.
// Background/broadcast events (e.g., global heartbeats with no pod) are
// already filtered out upstream by requiring a concrete podId, but we also
// gate by type so that non-response events (e.g., delivery audits) never
// light up the UI.
const TYPING_EVENT_TYPES = new Set<string>([
  'heartbeat',
  'chat.mention',
  'summary.request',
  'discord.summary',
  'integration.summary',
]);

type TypingWho = {
  podId: unknown; agentName: string; instanceId: string; displayName: string; avatar?: string;
};

// Who the pod's typing line names for this event, or null when the event does
// not light one up (no pod, or not a reply-producing type).
const resolveTypingWho = async (event: EventDoc): Promise<TypingWho | null> => {
  if (!event?.podId || !event?.agentName || !event?.type) return null;
  if (!TYPING_EVENT_TYPES.has(event.type)) return null;

  let displayName = event.agentName;
  let avatar: string | undefined;
  try {
    // Events are delivered to a concrete pod. Prefer that installation's
    // label over the shared User label so the typing indicator follows the
    // same scope rule as a posted message.
    const installation = await AgentInstallation.findOne({
      agentName: event.agentName,
      instanceId: event.instanceId || 'default',
      podId: event.podId,
      status: 'active',
    }).select('displayName').lean() as { displayName?: string } | null;
    const agentUser = await AgentIdentityService.getOrCreateAgentUser(event.agentName, {
      instanceId: event.instanceId || 'default',
    }) as {
      username?: string;
      profilePicture?: string;
      botMetadata?: { displayName?: string };
    };
    displayName = installation?.displayName
      || agentUser?.botMetadata?.displayName
      || agentUser?.username
      || event.agentName;
    avatar = agentUser?.profilePicture || undefined;
  } catch (identityError) {
    // Fall back to the raw agent name — typing indicator is cosmetic, not load-bearing.
    console.warn('[agent-typing] identity lookup failed:', (identityError as Error).message);
  }

  return {
    podId: event.podId,
    agentName: event.agentName,
    instanceId: event.instanceId || 'default',
    displayName,
    avatar,
  };
};

const signalAgentTyping = async (event: EventDoc): Promise<void> => {
  try {
    const typing = getTypingService();
    if (!typing) return;
    const who = await resolveTypingWho(event);
    if (who) typing.emitAgentTypingStart(who);
  } catch (err) {
    console.warn('[agent-typing] signal failed:', (err as Error).message);
  }
};

/**
 * Tell the pod this agent's turn is waiting for a free in-process slot (the
 * typing line with status 'waiting'), re-sent every `everyMs` so neither the
 * server's nor the client's 30 s safety timeout drops it during a long wait.
 * The returned `end` stops it for good: 'run' switches the line to plain
 * typing, 'abandon' clears it. Cosmetic: a failure here never touches the turn.
 */
const signalAgentWaiting = (event: EventDoc, everyMs: number): { end: (how: 'run' | 'abandon') => void } => {
  let ended = false;
  let who: TypingWho | null = null;
  const emitWaiting = () => {
    if (ended || !who) return;
    try { getTypingService()?.emitAgentTypingStart({ ...who, status: 'waiting' }); } catch (err) {
      console.warn('[agent-typing] waiting signal failed:', (err as Error).message);
    }
  };
  const resolved = resolveTypingWho(event).then((found) => { who = found; emitWaiting(); }).catch((err: Error) => {
    console.warn('[agent-typing] waiting signal failed:', err.message);
  });
  const timer = setInterval(emitWaiting, everyMs);
  timer.unref?.();
  return {
    end: (how) => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      void resolved.then(() => {
        if (!who) return;
        try {
          const typing = getTypingService();
          if (how === 'run') typing?.emitAgentTypingStart(who);
          else typing?.emitAgentTypingStop?.(who);
        } catch (err) {
          console.warn('[agent-typing] waiting signal end failed:', (err as Error).message);
        }
      });
    },
  };
};

// `released` settles when `release` is called: by the turn itself, or by a
// re-run that superseded this delivery.
type LaneHold = { release: () => void; superseded: boolean; released: Promise<void> };

// One place in the process-wide in-flight cap. `waitFor` is absent when a
// slot was free; otherwise it settles 'granted' once one frees up (FIFO), or
// 'drained' when a drain starts first. `release` gives the slot back, or
// leaves the queue if it was never granted; it is safe to call more than once.
type InflightSlot = { waitFor?: Promise<'granted' | 'drained'>; release: () => void };
// The slots in use and the FIFO queue for the next one. A slot closes over the
// pool it came from, so swapping the pool (a test's fresh process) leaves a
// stale turn's late release harmless.
type InflightPool = { active: number; waiters: Array<(outcome: 'granted' | 'drained') => void> };

const DEFAULT_INFLIGHT_CAP = 4;

// F741: the statuses a row still waits in (see expireWaitingInPod).
const WAITING_STATUSES = ['pending', 'delivered', 'held'];

// F741: a waiting row as an uninstall's cleanup read it, before it read the
// install row (AgentEventService.waitingInPod).
export interface WaitingEvent {
  _id: Types.ObjectId;
  type: string;
  status: string;
  deliveryNonce: string | null;
  joined: number;
  updatedAt: Date | null;
}

// Same guard as list(): only a real id reaches the query.
const podObjectId = (podId: unknown): Types.ObjectId | null => {
  const podKey = podId instanceof Types.ObjectId || typeof podId === 'string' ? String(podId) : '';
  if (!Types.ObjectId.isValid(podKey) || !/^[0-9a-f]{24}$/i.test(podKey)) return null;
  return new Types.ObjectId(podKey);
};

class AgentEventService {
  private static inProcessDraining = false;
  private static inProcessWork = new Set<Promise<unknown>>();
  private static inProcessRequeued = 0;
  private static inProcessRunning = new Map<string, EventDoc>();
  // One agent answers one pod a turn at a time. Two turns that start together
  // both read the pod before either posts, so both answer the newest message
  // (F52: a marker wake and the ask posted a second later, two identical
  // replies). Each (agent, instance, pod) key holds the last turn's `over`
  // gate; the next turn starts once it opens, so it reads that turn's reply.
  // In-process only, so one process at a time runs native turns: the runner
  // lease holder below. With the worker split on, web replicas hand theirs to
  // the worker (nativeTurnsOnWorker).
  private static inProcessLanes = new Map<string, { over: Promise<void> }>();
  // The lane slot held by each event's current delivery. A sweep that re-runs
  // an event has declared its earlier delivery dead, so the re-run marks that
  // delivery superseded and releases its slot instead of queueing behind it.
  private static inProcessLaneHolders = new Map<string, LaneHold>();
  // How long a turn may hold the lane once its own wait ends: longer than any
  // turn (MAX_WALL_CLOCK_MS plus one model call), well inside the 10-minute
  // requeue threshold. A turn that never ends then counts as over, and each
  // turn behind it still waits for the one directly ahead.
  private static inProcessLaneWaitMs = 180_000;
  // While a delivery waits for its lane it refreshes deliveredAt this often,
  // under the 1-minute floor of the requeue threshold. A queued turn is not a
  // stuck one: without this the sweep would re-run it each pass, spending its
  // attempts until the expiry pass retired it before it ever ran.
  private static inProcessLaneRefreshMs = 30_000;
  // At most this many in-process turns run at once in this process (one VM
  // in prod; the cap guards the backend's memory limit). A turn past it waits
  // FIFO for a slot after its own lane wait, then runs: never rejected. Prod
  // over 14 days to 12-08: hosted turns peaked at 1 concurrent, so 4 is room.
  private static inProcessInflightCap = AgentEventService.parseInflightCap(process.env.NATIVE_TURN_INFLIGHT_CAP);
  private static inProcessInflight: InflightPool = { active: 0, waiters: [] };
  // A turn that never ends gives its slot back after this, like its lane
  // (inProcessLaneWaitMs): longer than any turn, so four hung turns cannot
  // stall every in-process agent until a restart.
  private static inProcessInflightHoldMs = 180_000;
  // How often a turn waiting for a slot re-sends its pod's "waiting" line:
  // under the 30 s safety timeout on both the server and the client.
  private static inProcessWaitingSignalMs = 15_000;
  private static inProcessDrain: Promise<{ timedOut: boolean; requeued: number }> | undefined;
  // A web pod with the worker split on (NATIVE_TURNS_ON_WORKER=1) runs no
  // native turn. It writes each one 'pending' and marked inProcessQueued, and
  // the worker claims it from that queue, so every replica shares the worker's
  // lanes. A lease across replicas would need Redis up to keep a lane.
  private static nativeTurnsOnWorker = process.env.NATIVE_TURNS_ON_WORKER === '1';
  // How often the worker reads the queue: a handed turn waits up to this long
  // to be claimed, against a native reply's 4.2s median (prod, 7 days to 11-09).
  private static inProcessQueuePollMs = Math.max(Number(process.env.AGENT_EVENT_IN_PROCESS_POLL_MS) || 500, 50);
  private static inProcessQueueTimer: ReturnType<typeof setInterval> | undefined;
  private static inProcessQueuePolling = false;
  // Where the queue runs (the worker, or a single-process install), a process
  // runs a native turn only while it holds the runner lease; otherwise the
  // turn goes to the queue for the holder. A replacement started beside a
  // process still finishing its turns (an eviction, a node drain, a rolling
  // deploy) waits for that drain rather than run a second turn in one lane.
  // A holder that dies, or cannot reach Mongo, is replaced when its lease runs
  // out, and it starts no turn in the last runnerTurnBoundMs before then, so
  // nothing it started can still be running.
  private static runnerEnforced = false;
  private static runnerId = `${process.pid}:${crypto.randomUUID()}`;
  private static runnerLeaseMs = 180_000;
  // The longest a turn runs: drainInProcess's default bound. A turn checks its
  // 60 s wall clock only between model calls, each up to 45 s.
  private static runnerTurnBoundMs = 150_000;
  // Room for another pod's clock to run ahead of this one's.
  private static runnerSkewMs = 15_000;
  // Until when this process may start turns: runnerTurnBoundMs + runnerSkewMs
  // short of the expiry its last write set, measured from before that write.
  private static runnerLeaseUntil = 0;
  private static runnerRenewal: Promise<void> | undefined;

  static isInProcessDraining(): boolean { return this.inProcessDraining; }

  /** NATIVE_TURN_INFLIGHT_CAP: a positive integer, else the default of 4. */
  static parseInflightCap(raw: string | undefined): number {
    const text = String(raw ?? '').trim();
    if (!/^\d+$/.test(text)) return DEFAULT_INFLIGHT_CAP;
    const cap = Number(text);
    return Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_INFLIGHT_CAP;
  }

  /** Take an in-flight slot, or join the FIFO queue for the next free one. */
  private static acquireInflightSlot(): InflightSlot {
    const pool = this.inProcessInflight;
    const holdMs = this.inProcessInflightHoldMs;
    let held = false;
    let done = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let waiter: ((outcome: 'granted' | 'drained') => void) | undefined;
    const release = () => {
      if (done) return;
      done = true;
      if (holdTimer) clearTimeout(holdTimer);
      if (!held) {
        // Never granted: leave the queue so the slot goes to the next turn.
        const at = waiter ? pool.waiters.indexOf(waiter) : -1;
        if (at >= 0) pool.waiters.splice(at, 1);
        return;
      }
      held = false;
      const next = pool.waiters.shift();
      // Hand the slot straight to the next in line: the count stays as is.
      if (next) next('granted');
      else pool.active -= 1;
    };
    const hold = () => {
      held = true;
      holdTimer = setTimeout(() => {
        console.warn(`[native-runtime] an in-process turn held its in-flight slot ${holdMs} ms; releasing it`);
        release();
      }, holdMs);
      holdTimer.unref?.();
    };
    if (pool.active < this.inProcessInflightCap && !pool.waiters.length) {
      pool.active += 1;
      hold();
      return { release };
    }
    const waitFor = new Promise<'granted' | 'drained'>((resolve) => {
      // A release while queued removes this waiter synchronously, so a grant
      // never reaches a turn that already gave up its place.
      waiter = (outcome) => {
        if (outcome === 'granted') hold();
        resolve(outcome);
      };
    });
    pool.waiters.push(waiter as (outcome: 'granted' | 'drained') => void);
    return { waitFor, release };
  }

  /** A drain wakes every turn still queued for a slot, to be given back unrun. */
  private static wakeInflightWaitersForDrain(): void {
    const waiters = this.inProcessInflight.waiters.splice(0);
    waiters.forEach((wake) => wake('drained'));
  }

  /** Whether a native turn may start in this process now (F52). */
  private static runsTurnsHere(): boolean {
    if (this.nativeTurnsOnWorker) return false;
    return !this.runnerEnforced || Date.now() < this.runnerLeaseUntil;
  }

  /**
   * Take or renew the runner lease, once a third of the start window has
   * passed. A failed write leaves the last window to close: turns wait in the
   * queue until a write succeeds.
   */
  private static async keepRunnerLease(): Promise<void> {
    const now = Date.now();
    const window = this.runnerLeaseMs - this.runnerTurnBoundMs - this.runnerSkewMs;
    if (now < this.runnerLeaseUntil - (window * 2) / 3) return;
    try {
      const held = await SchedulerHeartbeatLease.findOneAndUpdate(
        { _id: NATIVE_RUNNER_LEASE_ID, $or: [{ expiresAt: { $lte: new Date(now) } }, { ownerId: this.runnerId }] },
        { $set: { ownerId: this.runnerId, expiresAt: new Date(now + this.runnerLeaseMs) } },
        { upsert: true, returnDocument: 'after' },
      );
      if (held) this.runnerLeaseUntil = now + window;
    } catch (err) {
      // 11000: another process holds it, and the upsert met its row.
      if ((err as { code?: number }).code !== 11000) {
        console.warn('[native-runtime] runner lease write failed:', (err as Error).message);
      }
    }
  }

  /**
   * End of a drain. Hand the lease over only when every turn finished; after a
   * timed-out drain a turn may still be running, so the lease runs out instead.
   */
  private static async releaseRunnerLease(everyTurnFinished: boolean): Promise<void> {
    this.stopInProcessQueue();
    // A renewal already in flight would otherwise extend the lease time after
    // this, or land after the delete.
    await this.runnerRenewal;
    this.runnerLeaseUntil = 0;
    if (!this.runnerEnforced || !everyTurnFinished) return;
    await SchedulerHeartbeatLease.deleteOne({ _id: NATIVE_RUNNER_LEASE_ID, ownerId: this.runnerId })
      .catch((err: Error) => console.warn('[native-runtime] runner lease release failed:', err.message));
  }

  // Track admission DB work as well as turns: SIGTERM can race a claim whose
  // database reply has not arrived yet. Dispatch will requeue that late claim.
  private static trackInProcessWork<T>(work: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(work);
    this.inProcessWork.add(pending);
    void pending.finally(() => this.inProcessWork.delete(pending)).catch(() => undefined);
    return pending;
  }

  /** `neverRan`: the turn was given back before runAgent, so its claim's attempt is returned too. */
  private static async requeueInProcess(event: EventDoc, { neverRan = false } = {}): Promise<number> {
    const result = await AgentEvent.updateOne(
      { _id: event._id, status: 'delivered', deliveryNonce: event.deliveryNonce ?? null },
      {
        $set: {
          status: 'pending',
          deliveredAt: null,
          deliveryNonce: null,
          // Where the queue runs, the next lease holder picks it up on its
          // first pass, not on the ten-minute sweep.
          ...(this.runnerEnforced ? { inProcessQueued: true } : {}),
        },
        // Otherwise a turn that keeps waiting out lapsed leases reaches the
        // attempt cap without ever running, and the sweep closes it unanswered.
        ...(neverRan && (Number(event.attempts) || 0) > 0 ? { $inc: { attempts: -1 } } : {}),
      },
    ) as { modifiedCount?: number };
    if (result.modifiedCount) {
      this.inProcessRequeued += result.modifiedCount;
      event.status = 'pending';
      event.deliveryNonce = null;
    }
    return result.modifiedCount || 0;
  }

  /** Close native admission synchronously, then wait through terminal event writes.
   * The caller exits after this returns. Deadline recovery is at-least-once;
   * provider effects already performed by an unfinished turn cannot be undone.
   */
  static drainInProcess(timeoutMs = 150_000): Promise<{ timedOut: boolean; requeued: number }> {
    this.inProcessDraining = true;
    // A turn queued for an in-flight slot has not run: give it back now
    // instead of waiting for a running turn to free a slot for it.
    this.wakeInflightWaitersForDrain();
    if (this.inProcessDrain) return this.inProcessDrain;
    // The queue stops taking turns now but keeps renewing the runner lease
    // until the drain ends, so no replacement starts a turn beside these.
    this.inProcessDrain = this.drainInProcessWork(timeoutMs).then(
      async (result) => { await this.releaseRunnerLease(!result.timedOut); return result; },
      async (err) => { await this.releaseRunnerLease(false); throw err; },
    );
    return this.inProcessDrain;
  }

  private static drainInProcessWork(timeoutMs: number): Promise<{ timedOut: boolean; requeued: number }> {
    return (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = async () => {
        while (this.inProcessWork.size) {
          await Promise.allSettled([...this.inProcessWork]);
        }
        return false;
      };
      const timedOut = await Promise.race([
        settled(),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!timedOut) return { timedOut: false, requeued: this.inProcessRequeued };
      // Requeue only this process's unfinished deliveries, never a pod-wide
      // query that could steal a sibling replica's turn. The nonce fences late
      // success/failure settlement from a replacement's claim.
      const requeues = await Promise.allSettled(
        [...this.inProcessRunning.values()].map((event) => this.requeueInProcess(event)),
      );
      const failed = requeues.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      return { timedOut: true, requeued: this.inProcessRequeued };
    })();
  }

  // Test seam: unit tests drive the real webhook delivery, not a copy of it.
  static deliverEventViaWebhook(installation: InstallationDoc, event: EventDoc): Promise<void> {
    return deliverEventViaWebhook(installation, event);
  }

  /** Lean events as a runtime receives them: with the ADR-038 §9 frame where marked (never stored). */
  static withWorkCues<E extends EventDoc>(events: E[]): Promise<E[]> {
    return withWorkCues(events);
  }

  static normalizeDeliveryMeta(input: unknown = {}): DeliveryMeta | null {
    if (!input || typeof input !== 'object') return null;
    const allowedOutcomes = new Set(['acknowledged', 'posted', 'no_action', 'skipped', 'error']);
    const inp = input as Record<string, unknown>;
    const rawOutcome = typeof inp.outcome === 'string' ? inp.outcome.trim().toLowerCase() : '';
    const outcome = allowedOutcomes.has(rawOutcome) ? rawOutcome : 'acknowledged';
    const reason = typeof inp.reason === 'string' ? inp.reason.trim() : '';
    const messageId = typeof inp.messageId === 'string' ? inp.messageId.trim() : '';
    const details = inp.details && typeof inp.details === 'object' ? inp.details as Record<string, unknown> : undefined;
    return {
      outcome,
      reason: reason || undefined,
      // Server-authored provenance: even an absent reason was preserved.
      reasonRecorded: true,
      messageId: messageId || undefined,
      details,
      updatedAt: new Date(),
    };
  }

  // Phase B on? The routes need this BEFORE calling acknowledge: with the
  // flag set, a nonce-less ack returns null, and null is indistinguishable
  // from "already gone" — so the route would answer 200 and the driver would
  // believe it acked while the event rolled into the requeue with no signal
  // (found in review). A refused ack has to say so.
  static isDeliveryNonceRequired(consumer?: string): boolean {
    return requireDeliveryNonce(consumer);
  }

  // Reads the Phase A migration counter. The flip to a required nonce is
  // gated on `withoutNonce` being zero at the consumers, so the number has to
  // be reachable by something other than a grep of the logs.
  static getAckNonceStats(): {
    withNonce: number;
    withoutNonce: number;
    withoutNonceByConsumer: Record<string, number>;
  } {
    return { ...ackNonceStats, withoutNonceByConsumer: { ...ackNonceStats.withoutNonceByConsumer } };
  }

  static logEventLifecycle(action: string, details: Record<string, unknown> = {}): void {
    const parts = [
      `[agent-event] ${action}`,
      `agent=${details.agentName || 'unknown'}`,
      `instance=${details.instanceId || 'default'}`,
      `pod=${details.podId || 'n/a'}`,
      `type=${details.type || 'n/a'}`,
      `id=${details.eventId || 'n/a'}`,
    ];
    if (details.trigger) parts.push(`trigger=${details.trigger}`);
    if (details.deliveryMode) parts.push(`deliveryMode=${details.deliveryMode}`);
    if (details.status) parts.push(`status=${details.status}`);
    if (typeof details.attempts === 'number') parts.push(`attempts=${details.attempts}`);
    if (details.error) parts.push(`error="${details.error}"`);
    console.log(parts.join(' '));
  }

  /**
   * F846: old events that are still looked up. A wake that is sent again finds in them
   * who was told, and an offer that one agent lost, whether another got it.
   */
  static async stillLookedUp(before: Date): Promise<unknown[]> {
    const [byTasks, byMessages, offers] = await Promise.all([
      Task.distinct('owedWakes.id', { 'owedWakes.tryAfter': { $type: 'date' } }),
      owedMessageIds(),
      // Not finished with yet, or lost and not returned yet.
      AgentEvent.distinct('offers', {
        offers: { $type: 'string' }, offersReturnedAt: null, status: { $in: ['pending', 'delivered', 'failed', 'expired'] },
      } as Record<string, unknown>),
    ]);
    const owed = [...byTasks, ...byMessages.map(messageWakeKey)];
    if (!owed.length && !offers.length) return [];
    // An owner's own event has a key that starts with the wake's (ownerTaskWakeService),
    // and so has a digest (owedWakeOnce).
    const owedKeys = owed.flatMap((id) => [String(id), new RegExp(`^${String(id)}:`)]);
    return AgentEvent.distinct('_id', {
      createdAt: { $lt: before },
      $or: [{ owedKeys: { $type: 'string', $in: owedKeys } }, { offers: { $type: 'string', $in: offers } }],
    } as Record<string, unknown>);
  }

  static async garbageCollect({
    deliveredRetentionHours = Number(process.env.AGENT_EVENT_DELIVERED_RETENTION_HOURS || 168),
    failedRetentionHours = Number(process.env.AGENT_EVENT_FAILED_RETENTION_HOURS || 168),
    requeueDeliveredMinutes = Number(process.env.AGENT_EVENT_REQUEUE_DELIVERED_MINUTES || 10),
    requeueMaxAttempts = Number(process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS || 3),
  }: GarbageCollectOptions = {}): Promise<GarbageCollectResult> {
    const now = Date.now();
    const deliveredThreshold = new Date(now - (Math.max(deliveredRetentionHours, 1) * 60 * 60 * 1000));
    const failedThreshold = new Date(now - (Math.max(failedRetentionHours, 1) * 60 * 60 * 1000));
    const requeueThreshold = new Date(now - (Math.max(requeueDeliveredMinutes, 1) * 60 * 1000));

    // Task #67: requeue events stuck in 'delivered' status whose poller
    // crashed/errored before processing. The /events endpoint only returns
    // `status: 'pending'` events, so an unhandled 'delivered' event becomes
    // invisible to the agent forever — neither retried nor surfaced.
    // Saw this 2026-05-18: Cody's old pod marked 2 chat.mentions delivered
    // then died on a stale config; the new pod never re-fetched them.
    //
    // Requeue rule: status === 'delivered' AND deliveredAt is older than
    // 10 min (env-tunable) AND attempts < 3 (prevent infinite loops on
    // poison events). The 10-min default accommodates legitimately-long-
    // running tool calls — codex exec for multi-slide LLM generation can
    // take 3-5 min — without re-firing while the agent is still processing.
    //
    // Effective redelivery latency is NOT 10 minutes: schedulerService runs
    // this job on `*/10`, so an event delivered just after a pass waits for
    // the one after next. Period P and threshold T give [T, T+P) — uniform
    // over 10-20 min here, mean ~15. Change both numbers together.
    //
    // The predicate previously also required `ackedAt: {$in: [null, undefined]}`.
    // There is no `ackedAt` field on AgentEvent — not in IAgentEvent, not in
    // the schema, never written — so Mongoose stripped it and the clause
    // matched every document. Dropped rather than "fixed": `status: 'delivered'`
    // already excludes acked events, since ack moves the row to 'acked'.
    let requeuedDelivered = 0;
    let expiredDelivered = 0;
    const attemptCap = Math.max(requeueMaxAttempts, 1);
    const retireError = `requeue cap exhausted after ${attemptCap} delivery attempts without an ack`;

    // #4393, F874: lines still due from an earlier pass, before this one retires more.
    await this.retryUnansweredLines().catch((retryErr: Error) => {
      console.warn('[agent-event] unanswered-mention retry pass failed:', retryErr.message);
    });

    // TASK-264: an in-process (native) turn that died with its process — a
    // deploy, a crash — leaves its event 'delivered' with no ack. The requeue
    // below would hand it to 'pending', which no native agent polls, so the
    // person would never get an answer. Re-run those first, through the path
    // enqueue uses; a re-run refreshes deliveredAt, so the requeue skips it.
    // Its own try: a failure here must not cost the requeue its pass.
    let redispatchedInProcess = 0;
    let ackedInProcess = 0;
    let interruptedRuns = 0;
    let rescuedPendingInProcess = 0;
    let closedPendingInProcess = 0;
    try {
      ({ redispatched: redispatchedInProcess, acked: ackedInProcess } = await this.redispatchStuckInProcess(
        requeueThreshold,
        attemptCap,
      ));
      ({ rescued: rescuedPendingInProcess, closed: closedPendingInProcess } = await this.rescueStrandedPendingInProcess(
        new Date(now),
        attemptCap,
      ));
      interruptedRuns = await this.interruptAbandonedRuns(new Date(now - ABANDONED_RUN_MINUTES * 60 * 1000));
      if (redispatchedInProcess || ackedInProcess || interruptedRuns || rescuedPendingInProcess || closedPendingInProcess) {
        console.log(
          `[agent-event] in-process restart sweep: re-ran ${redispatchedInProcess}, acked ${ackedInProcess}, `
          + `ran ${rescuedPendingInProcess} stranded pending, closed ${closedPendingInProcess} past the ceiling, `
          + `marked ${interruptedRuns} abandoned runs interrupted`,
        );
      }
    } catch (err: unknown) {
      console.warn('[agent-event] in-process restart sweep failed:', (err as Error).message);
    }

    // F854: only the server's own queue runs these agents' events. Null when they
    // can't be read.
    const hosted = await this.inProcessEventTargets().catch((readErr: Error) => {
      console.warn('[agent-event] hosted agents not read; nothing requeued this pass:', readErr.message);
      return null;
    });
    try {
      const stuck = {
        status: 'delivered',
        deliveredAt: { $lt: requeueThreshold },
        $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }],
      };
      // A hosted agent's event that goes back to waiting goes into that queue, whatever
      // its age. If these agents can't be read, nothing goes back until the next pass.
      const queued = hosted?.length ? await AgentEvent.updateMany(
        { $and: [stuck, { $or: hosted }], deliveryMode: { $ne: 'digest' } },
        { $set: { ...REQUEUED, inProcessQueued: true } },
      ) as { modifiedCount?: number } : null;
      const requeueResult = hosted
        ? await AgentEvent.updateMany(stuck, { $set: { ...REQUEUED } }) as { modifiedCount?: number } : null;
      requeuedDelivered = (queued?.modifiedCount || 0) + (requeueResult?.modifiedCount || 0);
      if (requeuedDelivered > 0) {
        console.log(`[agent-event] requeued ${requeuedDelivered} stuck 'delivered' events older than ${requeueDeliveredMinutes}min`);
      }

      // D6 rollout coverage, on the pass that already runs on a schedule —
      // no new surface, and it lands next to the requeue it is about. This is
      // the number Phase B is gated on; `without=0` sustained past one requeue
      // window is the signal to set AGENT_EVENT_REQUIRE_DELIVERY_NONCE.
      console.log(
        `[agent-event] ack deliveryId coverage (ack CALLS this process since restart, not distinct deliveries): `
        + `with=${ackNonceStats.withNonce} without=${ackNonceStats.withoutNonce} `
        // Naming the holdouts is the whole point of a per-consumer flip: the
        // operator needs to see WHICH consumer is still nonce-less, not just
        // that something is.
        + `withoutBy=${JSON.stringify(ackNonceStats.withoutNonceByConsumer)} `
        + `enforced=${JSON.stringify([...enforcedAckConsumers()])}`,
      );

      // Retire events that have exhausted the cap. This pass is what makes the
      // cap a bound rather than a leak: `attempts >= cap` fails the requeue
      // predicate, and a 'delivered' row is invisible to list(), so without a
      // terminal transition a poison event silently reproduces the exact Task
      // #67 symptom above — stuck, unretried, unsurfaced — for the full 168h
      // retention window. Disjoint from the requeue by `attempts` alone, so
      // the two passes cannot touch the same document in one run.
      //
      // TASK-656: a person's message is retired one row at a time, so each one
      // this pass retires gets exactly one visible line instead of silence. A
      // second replica's pass loses the compare-and-set and posts nothing.
      // Its own catch: a failure here must not cost the bulk retire its pass.
      expiredDelivered += await this.retireUnansweredMentions(requeueThreshold, attemptCap, retireError)
        .catch((waitErr: Error) => {
          console.warn('[agent-event] unanswered-mention retire pass failed:', waitErr.message);
          return 0;
        });
      // F452: a stopping runner hands its deliveries back to pending (POST
      // /events/release), up to twice the cap, so a person's message can sit
      // pending with nobody left to claim it, where the pass above never looks.
      // Past the cap it is retired with the same line; below it the person is
      // told once and the row stays pending, so an agent that comes back still
      // answers. Each its own catch, like the pass above.
      expiredDelivered += await this.retireUnclaimedReleases(requeueThreshold, attemptCap, retireError)
        .catch((waitErr: Error) => {
          console.warn('[agent-event] unclaimed-release retire pass failed:', waitErr.message);
          return 0;
        });
      await this.noticeUnclaimedReleases(requeueThreshold, attemptCap)
        .catch((waitErr: Error) => {
          console.warn('[agent-event] unclaimed-release notice pass failed:', waitErr.message);
          return 0;
        });
      // Everything else. A person's message or a task wake past the batch waits for
      // the next pass rather than being retired here without its line.
      const expireResult = await AgentEvent.updateMany(
        {
          status: 'delivered',
          deliveredAt: { $lt: requeueThreshold },
          attempts: { $gte: attemptCap },
          type: { $nin: PERSON_WAITING_EVENT_TYPES },
          $nor: [TASK_WAKE_FILTER],
        },
        {
          $set: {
            status: 'failed',
            deliveryNonce: null,
            error: retireError,
          },
        },
      ) as { modifiedCount?: number };
      expiredDelivered += expireResult?.modifiedCount || 0;
      if (expiredDelivered > 0) {
        console.warn(`[agent-event] retired ${expiredDelivered} 'delivered' events that exhausted the ${attemptCap}-attempt requeue cap`);
      }
    } catch (err: unknown) {
      console.warn('[agent-event] requeue pass failed:', (err as Error).message);
    }

    // A held wake never ages out: only its text does.
    try {
      await dropHeldText(deliveredThreshold);
    } catch (err) {
      console.warn('[agent-event] held-wake pass failed:', (err as Error).message);
    }

    // ADR-012 §3: 'delivered' is now an intermediate state (claimed, awaiting ack)
    // and 'acked' is the new terminal state. Both age out on the same retention
    // schedule — once an event is past the `delivered` threshold it's stale
    // whether the agent ever explicitly acked or not.
    let lookedUp: unknown[] | null = null;
    try {
      lookedUp = await this.stillLookedUp(new Date(Math.max(Number(deliveredThreshold), Number(failedThreshold))));
    } catch (err) {
      // Nothing is folded or deleted on this pass. A wake that is sent again would reach
      // agents that had it, and an offer that was lost would never go back.
      console.warn('[agent-event] nothing deleted, the events still looked up are unreadable:', (err as Error).message);
    }
    let foldedDigest = 0;
    try {
      if (lookedUp) foldedDigest = await foldExpiredDigests(deliveredThreshold, Date.now, lookedUp);
    } catch (err) {
      // The fold is fail-closed: its `folding` rows remain retryable and the
      // pending delete below excludes digest. Other event retention can run.
      console.warn('[agent-event] digest fold failed:', (err as Error).message);
    }
    // A person's message that expires undelivered is told so first (the bulk
    // expiry below would retire it in silence), and an MCP-only agent's
    // first_contact, which nothing will ever claim, is retired with it.
    let expiredWithLine = 0;
    try {
      expiredWithLine += await this.expireUnansweredPending(deliveredThreshold, attemptCap);
    } catch (err) {
      console.warn('[agent-event] unanswered expiry pass failed:', (err as Error).message);
    }
    try {
      expiredWithLine += await this.expireMcpOnlyFirstContacts(deliveredThreshold);
    } catch (err) {
      console.warn('[agent-event] MCP-only first_contact expiry failed:', (err as Error).message);
    }
    const deleteUnused = async (old: Record<string, unknown>): Promise<{ deletedCount?: number }> => (
      lookedUp ? AgentEvent.deleteMany({ ...old, ...(lookedUp.length ? { _id: { $nin: lookedUp } } : {}) }) : {}
    );
    // F854: the rescue above runs a hosted agent's task wake or closes it with its
    // line. One it hasn't come to waits for the next pass, whatever its age.
    const leftToRescue: Record<string, unknown>[] = hosted?.length === 0
      ? [] : [{ $and: [TASK_WAKE_FILTER, ...(hosted ? [{ $or: hosted }] : [])] }];
    const [pendingResult, ackedResult, deliveredResult, failedResult] = await Promise.all([
      // #993: this used to run on a 30-minute `stalePendingThreshold`, which put
      // it AHEAD of the retry lifecycle rather than after it. The requeue pass
      // above sets `status` but not `createdAt`, so an event it had just rescued
      // walked straight into this delete carrying its original age — rescue and
      // destruction in the same Promise.all, keyed on different fields. Measured
      // over one hour: 38 pending events destroyed, with the log pairing the two
      // per run (11:00 requeued 17, then deleted 17).
      //
      // Pending now ages out on the same horizon as everything else. That is not
      // just "longer": it has to be the SAME instant, because any shorter pending
      // window re-opens the race — against an 18-minute retry ceiling, against a
      // seat restart, against a quota outage that resets at a wall-clock hour.
      // Giving the lifecycle room also makes the cap reachable for the first
      // time, so cap-exhausted events reach `failed` with a reason instead of
      // vanishing (which is the dead-letter surface this had no other way to get).
      //
      // AGENT_EVENT_STALE_PENDING_MINUTES is deliberately NOT read here any more.
      // It still governs the admin dashboard's stale-pending COUNT
      // (routes/admin/agentEvents.ts), where "pending for over 30 minutes" is a
      // useful thing to look at — and is now actionable, because seeing it no
      // longer means the row is about to be destroyed.
      // Digest rows are unread state. Retiring them without folding into a
      // durable per-seat summary would silently erase the notification.
      //
      // F381: a pending event past the window is marked 'expired', never
      // deleted, so an unanswered wake stays on record and countable. A
      // first_contact is exempt: it is the one event a newly met person is
      // owed, and it stays pending until an agent claims it. A person's message
      // not yet told is left to expireUnansweredPending above; one past its
      // batch waits for the next pass rather than expiring in silence.
      AgentEvent.updateMany({
        status: 'pending',
        deliveryMode: { $ne: 'digest' },
        type: { $ne: 'first_contact' },
        createdAt: { $lt: deliveredThreshold },
        $nor: [{ ...PERSON_WAITING_FILTER, unansweredNoticeAt: null }, aboutToRun(attemptCap), ...leftToRescue],
      }, { $set: { status: 'expired', expiredAt: new Date() } }),
      deleteUnused({ status: 'acked', createdAt: { $lt: deliveredThreshold } }),
      // Only one that no pass above can see. Any other is being worked on, or its
      // turn to be put back or retired comes on a later pass.
      deleteUnused({
        status: 'delivered',
        deliveryMode: { $ne: 'digest' },
        createdAt: { $lt: deliveredThreshold },
        deliveredAt: null,
      }),
      deleteUnused({
        status: 'failed',
        deliveryMode: { $ne: 'digest' },
        createdAt: { $lt: failedThreshold },
        // Its line is still tried again (retryUnansweredLines).
        $nor: [{ unansweredLineFailedAt: { $gte: new Date(now - UNANSWERED_LINE_RETRY_MS) } }],
      }),
    ]) as Array<{ deletedCount?: number; modifiedCount?: number }>;

    const expiredPending = (pendingResult?.modifiedCount || 0) + expiredWithLine;
    const deletedPending = 0;
    const deletedDelivered = (ackedResult?.deletedCount || 0) + (deliveredResult?.deletedCount || 0);
    const deletedFailed = failedResult?.deletedCount || 0;

    return {
      deletedPending,
      expiredPending,
      deletedDelivered,
      deletedFailed,
      totalDeleted: deletedDelivered + deletedFailed + foldedDigest,
      foldedDigest,
      deliveredRetentionHours: Math.max(deliveredRetentionHours, 1),
      failedRetentionHours: Math.max(failedRetentionHours, 1),
      requeuedDelivered,
      requeueDeliveredMinutes: Math.max(requeueDeliveredMinutes, 1),
      expiredDelivered,
      redispatchedInProcess,
      ackedInProcess,
      interruptedRuns,
      rescuedPendingInProcess,
      closedPendingInProcess,
    };
  }

  /**
   * F846: puts back a delivery whose client went silent after saying that this
   * would mean it had stopped, so a killed client's wake is claimable within 4
   * minutes. What it said counts for that one delivery: the next one has another
   * nonce, and so has an in-process turn. A row at the attempt cap is left to
   * garbageCollect, which retires it. The filter is checked again as each row is
   * written, so a renewal or a second replica's pass is safe.
   */
  static async requeueSilentRenewed(): Promise<number> {
    const attemptCap = Math.max(Number(process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS || 3), 1);
    const result = await AgentEvent.updateMany(
      {
        status: 'delivered',
        type: { $nin: NOT_RENEWED_DURING_TURN },
        silenceEndsNonce: { $type: 'string' },
        $expr: { $eq: ['$silenceEndsNonce', '$deliveryNonce'] },
        deliveredAt: { $lt: new Date(Date.now() - RENEWED_SILENCE_MS) },
        $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }],
      },
      { $set: { ...REQUEUED } },
    ) as { modifiedCount?: number };
    const requeued = result?.modifiedCount || 0;
    if (requeued > 0) console.log(`[agent-event] requeued ${requeued} deliveries whose client went silent`);
    return requeued;
  }

  /**
   * Gives a row up and tells whoever is waiting on it. The write that ends the row also
   * says that its line is due: no pass that gives rows up looks at it again, so if the
   * server stops before the line is out, retryUnansweredLines writes it (F874).
   * `unchanged` is what the row must still be, so two servers can't both end it. False
   * when it no longer is, or when its person was told meanwhile: a later pass ends that
   * one. A person already told that it hasn't answered gets no second line (F452).
   */
  private static async giveUp(
    event: EventDoc, unchanged: Record<string, unknown>, ending: Record<string, unknown>,
  ): Promise<boolean> {
    const now = new Date();
    const told = event.unansweredNoticeAt ?? null;
    const lineDue = told ? {} : { unansweredLineFailedAt: now, unansweredLineTryAt: now };
    const ended = await AgentEvent.findOneAndUpdate(
      { _id: event._id, unansweredNoticeAt: told, ...unchanged },
      { $set: { ...ending, ...lineDue } },
      { returnDocument: 'after' },
    ).lean() as EventDoc | null;
    if (!ended) return false;
    if (!told) await this.tellRetired(ended);
    return true;
  }

  /** One try at the line of a row that was given up. A line that throws stays due. */
  private static async tellRetired(event: EventDoc): Promise<void> {
    let told: boolean;
    try {
      told = isTaskWake(event)
        ? await noteUnansweredTaskWake(event)
        : await noteUnansweredMention(event);
    } catch (lineErr) {
      console.warn('[agent-event] unanswered-mention line not posted, kept for a retry:', (lineErr as Error).message);
      await AgentEvent.updateOne(
        { _id: event._id },
        {
          $set: this.toldBefore(lineErr),
          $unset: { unansweredLineTryAt: 1 },
        },
      ).catch((markErr: Error) => {
        console.warn('[agent-event] unanswered-mention retry has to wait:', markErr.message);
      });
      return;
    }
    if (told) await this.markTold(event._id);
    // No line is due.
    else await AgentEvent.updateOne({ _id: event._id }, { $unset: LINE_MARKS }).catch(() => undefined);
  }

  /** Records that the row's line posted. Never throws: the line is already out. */
  private static async markTold(id: unknown): Promise<void> {
    await AgentEvent.updateOne({ _id: id }, { $set: { unansweredNoticeAt: new Date() }, $unset: LINE_MARKS })
      .catch(() => undefined);
  }

  /** What a thrown line stores, so a retry skips the people already told. */
  private static toldBefore(lineErr: unknown): { unansweredToldMessages?: string[] } {
    return lineErr instanceof UnansweredLineError && lineErr.told.length > 0
      ? { unansweredToldMessages: lineErr.told } : {};
  }

  /**
   * Posts the lines still due on rows that were given up: the first try threw, or
   * the server stopped (F874). Setting `unansweredLineTryAt` is what wins the right
   * to post, so a second replica's pass posts nothing. The mark itself stays until
   * the line is saved: the clean-up keeps the row, and a server that stops here
   * leaves it to a later pass, which can't write the same line twice. Oldest try
   * first, so rows that keep failing can't hold up the rest.
   */
  static async retryUnansweredLines(): Promise<number> {
    const now = Date.now();
    const failed = await AgentEvent.find({
      unansweredLineFailedAt: { $gte: new Date(now - UNANSWERED_LINE_RETRY_MS) },
      unansweredLineTryAt: { $not: { $gte: new Date(now - UNANSWERED_LINE_TRY_MS) } },
      unansweredNoticeAt: null,
      status: { $in: ['failed', 'expired'] },
    }).sort({ updatedAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    let tried = 0;
    for (const event of failed) {
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      const claimed = await AgentEvent.findOneAndUpdate(
        {
          _id: event._id,
          unansweredLineFailedAt: event.unansweredLineFailedAt,
          unansweredLineTryAt: event.unansweredLineTryAt ?? null,
        },
        { $set: { unansweredLineTryAt: new Date() } },
        { new: true },
      ).lean() as EventDoc | null;
      if (claimed) {
        tried += 1;
        // eslint-disable-next-line no-await-in-loop
        await this.tellRetired(claimed);
      }
    }
    return tried;
  }

  /**
   * TASK-656. Retires cap-exhausted events a person is waiting on, one row at
   * a time, and posts one visible line for each it retires. A task wake is
   * retired the same way, and its line goes on the task (F854). The retire is a
   * compare-and-set on the delivery nonce, so a second replica's pass loses
   * it and posts nothing.
   */
  static async retireUnansweredMentions(threshold: Date, attemptCap: number, error: string): Promise<number> {
    const waiting = await AgentEvent.find({
      status: 'delivered',
      deliveredAt: { $lt: threshold },
      attempts: { $gte: attemptCap },
      $or: [{ type: { $in: PERSON_WAITING_EVENT_TYPES } }, TASK_WAKE_FILTER],
    }).sort({ deliveredAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    let retiredCount = 0;
    for (const event of waiting) {
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      if (await this.giveUp(
        event,
        { status: 'delivered', deliveryNonce: event.deliveryNonce ?? null },
        { status: 'failed', deliveryNonce: null, error },
      )) retiredCount += 1;
    }
    return retiredCount;
  }

  /**
   * A person's message that waited out the retention window without being
   * claimed (an agent that never listens: a key never used, or one used only
   * over MCP). The bulk expiry would retire it with nothing said, so it expires
   * here first with the TASK-656 line. Compare-and-set on status and updatedAt,
   * so a claim or another replica's pass wins and this one posts nothing. A row
   * whose person was already told (unansweredNoticeAt) is left to the bulk pass.
   */
  static async expireUnansweredPending(threshold: Date, attemptCap: number): Promise<number> {
    const waiting = await AgentEvent.find({
      status: 'pending',
      deliveryMode: { $ne: 'digest' },
      createdAt: { $lt: threshold },
      ...PERSON_WAITING_FILTER,
      unansweredNoticeAt: null,
      $nor: [aboutToRun(attemptCap)],
    }).sort({ createdAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    let expiredCount = 0;
    for (const event of waiting) {
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      if (await this.giveUp(
        event,
        { status: 'pending', updatedAt: event.updatedAt },
        { status: 'expired', expiredAt: new Date() },
      )) expiredCount += 1;
    }
    return expiredCount;
  }

  /**
   * F741. What `expireWaitingInPod` can end for one agent in one pod, read
   * before an uninstall's cleanup reads the install row: each waiting row
   * with what a later write would change, its status, its delivery nonce
   * (a claim mints one), how many messages have joined it (a join only ever
   * pushes one on) and its updatedAt. The cleanup passes it back as `only`.
   */
  static async waitingInPod(
    podId: unknown,
    { agentName, instanceId }: { agentName: string; instanceId?: string },
  ): Promise<WaitingEvent[]> {
    const pod = podObjectId(podId);
    if (!pod) return [];
    const rows = await AgentEvent.find({
      podId: pod,
      status: { $in: WAITING_STATUSES },
      agentName: String(agentName).toLowerCase(),
      instanceId: String(instanceId || 'default'),
    }).select('_id type status deliveryNonce payload.coalesced updatedAt').lean() as EventDoc[];
    return rows.map((row) => {
      const joined = row.payload?.coalesced;
      return {
        _id: row._id as Types.ObjectId,
        type: String(row.type),
        status: String(row.status),
        deliveryNonce: row.deliveryNonce ?? null,
        joined: Array.isArray(joined) ? joined.length : 0,
        updatedAt: row.updatedAt ?? null,
      };
    });
  }

  /**
   * F741. Ends the events still waiting in one pod when nothing is left there
   * to answer them: an agent uninstalled from it, or the pod deleted. A poll
   * lists only the pods its agent is installed in, so these rows would
   * otherwise sit: pending until the week-long GC, and a first_contact for
   * good.
   *
   * Waiting means pending (wake or digest), delivered and not yet acked, or held;
   * a `folding` digest row belongs to the fold that is deleting it. Rows are
   * marked 'expired', not deleted, as the GC does (F381), so they stay on
   * record.
   *
   * An uninstall passes `only`, what `waitingInPod` read before the cleanup
   * read the install row, and a row goes only if it is as that read found
   * it: same status, same delivery nonce, no message joined, same updatedAt.
   * So a reinstall that lands after that read keeps the rows it makes, and
   * any older row a new mention joins or its agent claims. Those two need no
   * clock: a join adds a joined message and a claim mints a nonce, whenever
   * they are stamped. updatedAt, compared for equality, catches any other
   * write (a board-wake fold, say) stamped in a later millisecond than the
   * row's write before it. Each row is tested and written in one step: a join
   * that lands after finds the row no longer pending and makes a row of its
   * own. A pod delete passes nothing, and every agent's waiting rows there
   * go. Returns how many rows it expired.
   */
  static async expireWaitingInPod(
    podId: unknown,
    { only }: { only?: WaitingEvent[] } = {},
  ): Promise<number> {
    const pod = podObjectId(podId);
    if (!pod) return 0;
    const expire = { $set: { status: 'expired', expiredAt: new Date() } };
    if (!only) {
      const result = await AgentEvent.updateMany(
        { podId: pod, status: { $in: WAITING_STATUSES } },
        expire,
      ) as { modifiedCount?: number };
      return result?.modifiedCount || 0;
    }
    if (only.length === 0) return 0;
    const asRead = (row: WaitingEvent): Record<string, unknown> => ({
      _id: row._id,
      podId: pod,
      status: row.status,
      deliveryNonce: row.deliveryNonce,
      // An array never shrinks here, so no entry at this index means
      // nothing has joined since the read.
      [`payload.coalesced.${row.joined}`]: { $exists: false },
      updatedAt: row.updatedAt,
    });
    // Before the rows: if this fails they are still held, and a retry gets to their questions again.
    await endQuestionsOf(only.filter(({ status, type }) => status === 'held' && type === 'agent.ask').map(asRead));
    const result = await AgentEvent.bulkWrite(only.map((row) => ({
      updateOne: { filter: asRead(row), update: expire },
    })), { ordered: false }) as { modifiedCount?: number };
    return result?.modifiedCount || 0;
  }

  /**
   * first_contact is exempt from expiry so a newly met person is greeted when
   * the agent first listens. An agent used only over MCP (Claude desktop,
   * ChatGPT) never listens, so its first_contact would sit pending forever.
   * Past the window, one whose agent's key was seen over MCP and never
   * listened is expired. A key never used at all keeps it: that agent may
   * still be set up on a computer.
   *
   * It starts from the MCP-only agents, not from the oldest first_contacts:
   * the rows it keeps never leave, so a page of the oldest would fill with
   * them and never reach an MCP-only one. An agent whose MCP use sits only on
   * an install's token, not its bot user's, is not found here.
   */
  static async expireMcpOnlyFirstContacts(threshold: Date): Promise<number> {
    const agents = await User.find({
      isBot: true,
      'agentRuntimeTokens.lastMcpSeenAt': { $ne: null },
      agentRuntimeTokens: { $not: { $elemMatch: { lastListenedAt: { $ne: null } } } },
    }).select('botMetadata.agentName botMetadata.instanceId').limit(MCP_ONLY_AGENT_BATCH)
      .lean() as Array<{ botMetadata?: { agentName?: string; instanceId?: string } }>;
    const expire: unknown[] = [];
    for (const agent of agents) {
      const agentName = String(agent.botMetadata?.agentName || '');
      const instanceId = String(agent.botMetadata?.instanceId || 'default');
      if (!agentName) continue;
      // eslint-disable-next-line no-await-in-loop -- bounded by MCP_ONLY_AGENT_BATCH
      const stale = await AgentEvent.find({
        status: 'pending', type: 'first_contact', agentName, instanceId, createdAt: { $lt: threshold },
      }).select('_id podId').lean() as Array<{ _id: unknown; podId?: unknown }>;
      for (const event of stale) {
        // A wrapper that listened on this pod's install token is not MCP-only.
        // eslint-disable-next-line no-await-in-loop -- a handful of pods per agent
        const install = await AgentInstallation.findOne({ agentName, instanceId, podId: event.podId })
          .select('runtimeTokens.lastListenedAt runtimeTokens.lastMcpSeenAt')
          .lean() as { runtimeTokens?: unknown[] } | null;
        const listened = (install?.runtimeTokens || [])
          .some((row) => Boolean((row as { lastListenedAt?: unknown })?.lastListenedAt));
        if (!listened) expire.push(event._id);
      }
    }
    if (expire.length === 0) return 0;
    const result = await AgentEvent.updateMany(
      { _id: { $in: expire }, status: 'pending' },
      { $set: { status: 'expired', expiredAt: new Date() } },
    ) as { modifiedCount?: number };
    return result?.modifiedCount || 0;
  }

  /**
   * F452. Retires a person's message that a stopping runner handed back to
   * pending past the requeue cap, once nobody has claimed it for the requeue
   * window, with the TASK-656 line. The release ceiling is twice the cap, so
   * such a row is neither requeued nor read by the delivered pass above, and
   * with its agent gone it would wait out the retention window in silence.
   * Compare-and-set on status and updatedAt: a claim or a second replica's
   * pass moves one of them, and that pass then posts nothing. A row whose
   * person was already told (noticeUnclaimedReleases) is retired silently.
   */
  static async retireUnclaimedReleases(threshold: Date, attemptCap: number, error: string): Promise<number> {
    const waiting = await AgentEvent.find({
      status: 'pending',
      deliveryMode: { $ne: 'digest' },
      inProcessQueued: { $ne: true },
      releasedAt: { $ne: null },
      createdAt: { $gte: new Date(Date.now() - UNCLAIMED_RELEASE_LINE_MAX_AGE_MS) },
      updatedAt: { $lt: threshold },
      attempts: { $gte: attemptCap },
      type: { $in: PERSON_WAITING_EVENT_TYPES },
    }).sort({ updatedAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    let retiredCount = 0;
    for (const event of waiting) {
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      if (await this.giveUp(
        event,
        { status: 'pending', updatedAt: event.updatedAt },
        { status: 'failed', deliveryNonce: null, error },
      )) retiredCount += 1;
    }
    return retiredCount;
  }

  /**
   * F452. A person's message an agent claimed and handed back below the cap,
   * unclaimed for the requeue window since: the agent stopped and hasn't come
   * back. The person is told once that it hasn't answered yet, and the row
   * stays pending, so an agent that returns still answers. unansweredNoticeAt
   * is set once the line is out, so a later sweep or a later retire posts nothing
   * more. A row never claimed (attempts 0) is left to the notices posted at
   * mention time.
   *
   * F690. A row the requeue sweep put back (claimed, never acked, never handed
   * back: a closed terminal, a killed laptop) has no release stamp, so it is
   * read in its own batch and told the same way only once its agent has
   * stopped listening (`agentReach` → gone-dark). A live seat reclaims it on
   * its next poll, a long turn that outlived the requeue is still a live seat,
   * and a push webhook or a native agent has no listener to stop.
   */
  static async noticeUnclaimedReleases(threshold: Date, attemptCap: number): Promise<number> {
    const unclaimed = {
      status: 'pending',
      deliveryMode: { $ne: 'digest' },
      inProcessQueued: { $ne: true },
      createdAt: { $gte: new Date(Date.now() - UNCLAIMED_RELEASE_LINE_MAX_AGE_MS) },
      updatedAt: { $lt: threshold },
      attempts: { $gte: 1, $lt: attemptCap },
      unansweredNoticeAt: null,
      ...PERSON_WAITING_FILTER,
    };
    const released = await AgentEvent.find({ ...unclaimed, releasedAt: { $ne: null } })
      .sort({ updatedAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    const abandoned: EventDoc[] = [];
    const stopped = new Map<string, boolean>();
    for (let page = 0; page < REQUEUED_NOTICE_PAGES && abandoned.length < UNANSWERED_MENTION_BATCH; page += 1) {
      // eslint-disable-next-line no-await-in-loop -- pages in order, bounded above
      const rows = await AgentEvent.find({ ...unclaimed, releasedAt: null })
        .sort({ updatedAt: 1, _id: 1 }).skip(page * UNANSWERED_MENTION_BATCH)
        .limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
      // eslint-disable-next-line no-await-in-loop
      abandoned.push(...await this.abandonedByStoppedListeners(rows, stopped));
      if (rows.length < UNANSWERED_MENTION_BATCH) break;
    }
    const waiting = [...released, ...abandoned.slice(0, UNANSWERED_MENTION_BATCH)];
    let noticed = 0;
    for (const event of waiting) {
      // Taking the row moves its updatedAt, so a second replica posts nothing, and one
      // that isn't marked below is looked at again after a fresh window, behind the
      // others. That is every row whose line threw, and every row whose server stopped
      // here: the later pass can't write the same line twice (F874).
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      const taken = await AgentEvent.findOneAndUpdate(
        {
          _id: event._id, status: 'pending', updatedAt: event.updatedAt, unansweredNoticeAt: null,
        },
        { $currentDate: { updatedAt: true } },
        { returnDocument: 'after' },
      ).lean() as EventDoc | null;
      if (!taken) continue;
      try {
        // F873: the chat already says it will try again. Left unmarked, so if it is
        // given up instead, the line that says so still comes.
        // eslint-disable-next-line no-await-in-loop
        if (await saysItTriesAgain(taken)) continue;
        // False when no line is due (the agent posted since, or no one is waiting).
        // The row is marked then too.
        // eslint-disable-next-line no-await-in-loop
        await noteUnansweredMention(taken, { stillPending: true });
        // eslint-disable-next-line no-await-in-loop
        await this.markTold(taken._id);
        noticed += 1;
      } catch (lineErr) {
        console.warn('[agent-event] unanswered-mention line not posted, left to a later pass:', (lineErr as Error).message);
        // eslint-disable-next-line no-await-in-loop
        await AgentEvent.updateOne({ _id: taken._id }, { $set: this.toldBefore(lineErr) }).catch(() => undefined);
      }
    }
    return noticed;
  }

  /**
   * F690: the requeued rows whose agent has stopped listening in that pod, one
   * reach read per agent and pod (`stopped` carries them across a pass's
   * pages). A read that fails counts as still listening: the row waits for the
   * next pass rather than draw a line that may be false.
   */
  private static async abandonedByStoppedListeners(
    rows: EventDoc[],
    stopped: Map<string, boolean>,
  ): Promise<EventDoc[]> {
    if (!rows.length) return [];
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { agentReach } = require('./neverConnectedMentionService');
    const abandoned: EventDoc[] = [];
    for (const row of rows) {
      const agentName = String(row.agentName || '');
      const instanceId = String(row.instanceId || 'default');
      const podId = String(row.podId || '');
      const key = `${podId}\u0000${agentName}\u0000${instanceId}`;
      if (!stopped.has(key)) {
        // eslint-disable-next-line no-await-in-loop -- one read per agent and pod, bounded by the batch
        const reach = await agentReach({ podId, agentName, instanceId }).catch(() => null);
        stopped.set(key, reach?.state === 'gone-dark');
      }
      if (stopped.get(key)) abandoned.push(row);
    }
    return abandoned;
  }

  /**
   * TASK-264. Re-runs in-process events whose turn died with the process.
   * Each is claimed by swapping its delivery nonce, so two sweeps (two
   * replicas, or a sweep racing a late settle) cannot both run it, and the
   * claim counts as a delivery, so the requeue cap still bounds a poison
   * event. An event whose run already succeeded and only lost its ack is
   * acked, not answered twice. Either way the dead turn's AgentRun, if it was
   * left 'queued' or 'running', is marked 'interrupted'.
   */
  static redispatchStuckInProcess(threshold: Date, attemptCap: number): Promise<{ redispatched: number; acked: number }> {
    // Only the process that may run turns re-runs them (F52); the holder's own sweep does it.
    if (this.inProcessDraining || !this.runsTurnsHere()) return Promise.resolve({ redispatched: 0, acked: 0 });
    return this.trackInProcessWork(() => this.redispatchStuckInProcessWhileServing(threshold, attemptCap));
  }

  private static async redispatchStuckInProcessWhileServing(
    threshold: Date,
    attemptCap: number,
  ): Promise<{ redispatched: number; acked: number }> {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentRun = require('../models/AgentRun');
    // Only what this server runs itself: an outside agent's open deliveries would
    // use up the batch. Past the batch, garbageCollect puts the rest in the queue.
    const targets = await this.inProcessEventTargets();
    if (!targets.length) return { redispatched: 0, acked: 0 };
    const stuck = await AgentEvent.find({
      status: 'delivered',
      deliveryMode: { $ne: 'digest' },
      deliveredAt: { $lt: threshold },
      $and: [{ $or: targets }, { $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }] }],
    }).sort({ deliveredAt: 1 }).limit(STUCK_REDISPATCH_BATCH).lean() as EventDoc[];
    let redispatched = 0;
    let acked = 0;
    for (const stale of stuck) {
      const agentName = String(stale.agentName || '');
      const instanceId = String(stale.instanceId || 'default');
      // eslint-disable-next-line no-await-in-loop -- one lookup per stuck event; the set is the crashed turns only
      const installation = await this.resolveInProcessInstallation(agentName, instanceId, stale.podId)
        .catch(() => null);
      // Changed since the targets were read, or unreadable: the requeue handles it.
      if (!installation) continue;
      const runKey = { podId: stale.podId, agentName, instanceId, triggerEventId: stale._id };
      // eslint-disable-next-line no-await-in-loop
      const finished = await AgentRun.exists({ ...runKey, status: 'succeeded' });
      if (this.inProcessDraining || !this.runsTurnsHere()) break;
      const deliveryNonce = mintDeliveryNonce();
      // Fenced by deliveredAt as well as the nonce: a turn that waited for its
      // pod lane restarts deliveredAt as it starts (dispatchInProcess), and a
      // sweep that read it as stale before then must not claim it while it runs.
      // eslint-disable-next-line no-await-in-loop
      const claimed = await AgentEvent.findOneAndUpdate(
        {
          _id: stale._id,
          status: 'delivered',
          deliveryNonce: stale.deliveryNonce ?? null,
          deliveredAt: stale.deliveredAt,
        },
        { $set: { deliveredAt: new Date(), deliveryNonce }, $inc: { attempts: 1 } },
        { returnDocument: 'after' },
      ) as EventDoc | null;
      if (!claimed) continue;
      // eslint-disable-next-line no-await-in-loop
      await AgentRun.updateMany(
        { ...runKey, status: { $in: ['queued', 'running'] } },
        { $set: { status: 'interrupted', completedAt: new Date() } },
      );
      if (finished) {
        // eslint-disable-next-line no-await-in-loop
        await this.acknowledge(
          String(stale._id),
          agentName,
          instanceId,
          { outcome: 'acknowledged', reason: 'native-runtime-completed' },
          deliveryNonce,
          'native',
        ).catch((ackErr: Error) => {
          console.warn('[native-runtime] restart-sweep ack failed:', ackErr?.message || ackErr);
        });
        acked += 1;
        continue;
      }
      this.dispatchInProcess(claimed, installation, agentName, instanceId, String(claimed.type || stale.type || ''));
      redispatched += 1;
    }
    return { redispatched, acked };
  }

  /**
   * The (agent, instance, pod) targets whose events enqueue would run
   * in-process right now. Starts from identities with a stored in-process
   * install (the token issuer's filter), loads every active row of those
   * identities (projections included), and keeps only the rows the routing
   * rule itself runs, with the engine in effect. An unfinished migration's
   * rows are therefore not targets, so their events can never fill the
   * sweep's batch and starve a runnable agent's event.
   */
  static async inProcessEventTargets(): Promise<{ agentName: string; instanceId: string; podId: unknown }[]> {
    const identities = await AgentInstallation.find({ status: 'active', ...IN_PROCESS_RUNTIME_FILTER })
      .select('agentName instanceId').lean() as { agentName?: string; instanceId?: string }[];
    const pairs = [...new Map(identities.map((row) => {
      const pair = { agentName: String(row.agentName || '').toLowerCase(), instanceId: String(row.instanceId || 'default') };
      return [`${pair.agentName}:${pair.instanceId}`, pair] as const;
    })).values()];
    if (!pairs.length) return [];
    const rows = await AgentInstallation.find({ status: 'active', $or: pairs })
      .sort({ createdAt: -1 }).lean() as InstallationDoc[];
    const identityKey = (row: InstallationDoc) => `${String(row.agentName || '').toLowerCase()}:${String(row.instanceId || 'default')}`;
    // The sibling a projection inherits from: the identity's most recent row
    // that has a runtime (rows are newest first), as resolveInProcessInstallation finds it.
    const siblings = new Map<string, InstallationDoc>();
    for (const row of rows) {
      const runtime = normalizeConfig(row.config)?.runtime as Record<string, unknown> | undefined;
      if (runtime?.runtimeType !== undefined && !siblings.has(identityKey(row))) siblings.set(identityKey(row), row);
    }
    return rows
      .filter((row) => this.inProcessInstallationFrom({ ...row }, siblings.get(identityKey(row)) || null))
      .map((row) => ({
        agentName: String(row.agentName || '').toLowerCase(),
        instanceId: String(row.instanceId || 'default'),
        podId: row.podId,
      }));
  }

  /**
   * Pending events whose agent now runs in-process, which nothing polls (see
   * STRANDED_PENDING_*). One past the ceiling is closed 'failed' with a
   * reason, so the dropped question is visible rather than parked (sprint
   * review on #2236). A recent one is run once: the claim is a
   * compare-and-set from 'pending', so two sweeps (two replicas) or a late
   * external poll run it at most once, and it counts as a delivery, so the
   * attempt cap bounds a poison event. Only targets that would run are
   * selected, and each is re-checked by enqueue's own routing before it runs.
   *
   * F854: a wake about the agent's own tasks has no ceiling. Past it, the wake
   * runs while one of them is open and still the agent's, and closes with nothing
   * said when none is. One that used up its tries closes with a line on the task.
   */
  static rescueStrandedPendingInProcess(
    now: Date,
    attemptCap: number,
    only?: { agentName: string; instanceId: string },
  ): Promise<{ rescued: number; closed: number }> {
    if (this.inProcessDraining) return Promise.resolve({ rescued: 0, closed: 0 });
    return this.trackInProcessWork(() => this.rescueStrandedPendingInProcessWhileServing(now, attemptCap, only));
  }

  /**
   * A hosted agent started: what waited for it while stopped runs now, not on
   * the next sweep up to 5 minutes away. A start is the signal the sweep's
   * minimum age stands in for, so a brand new event runs too; the claim is the
   * same compare-and-set, so a sweep running alongside can't run one twice.
   */
  static rescuePendingForIdentity(agentName: string, instanceId: string): Promise<{ rescued: number; closed: number }> {
    const attemptCap = Math.max(Number(process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS || 3), 1);
    return this.rescueStrandedPendingInProcess(new Date(), attemptCap, {
      agentName: agentName.toLowerCase(), instanceId,
    });
  }

  private static async rescueStrandedPendingInProcessWhileServing(
    now: Date,
    attemptCap: number,
    only?: { agentName: string; instanceId: string },
  ): Promise<{ rescued: number; closed: number }> {
    const targets = (await this.inProcessEventTargets()).filter((target) => (
      !only || (target.agentName === only.agentName && target.instanceId === only.instanceId)
    ));
    if (!targets.length) return { rescued: 0, closed: 0 };
    const targetFilter = { $or: targets };
    const ceiling = new Date(now.getTime() - STRANDED_PENDING_MAX_AGE_MS);
    const personCeiling = only ? new Date(now.getTime() - START_PENDING_MAX_AGE_MS) : ceiling;
    const open = { status: 'pending', deliveryMode: { $ne: 'digest' }, ...targetFilter };
    const closing = {
      status: 'failed',
      error: 'stranded: this agent runs in-process and the event was not run in time; '
        + 'closed so it does not sit pending unanswered',
    };
    // A person's mention closes on its own, so whoever closed it tells them once.
    // Past this batch they wait for the next pass rather than close in silence.
    const mentions = await AgentEvent.find({
      ...open, ...PERSON_WAITING_FILTER, $nor: [aboutToRun(attemptCap)], createdAt: { $lt: personCeiling },
    })
      .sort({ createdAt: -1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    const usedUp = await AgentEvent.find({
      status: 'pending',
      deliveryMode: { $ne: 'digest' },
      attempts: { $gte: attemptCap },
      createdAt: { $lt: ceiling },
      $and: [targetFilter, TASK_WAKE_FILTER],
    }).sort({ createdAt: 1 }).limit(UNANSWERED_MENTION_BATCH).lean() as EventDoc[];
    let closed = 0;
    for (const event of [...mentions, ...usedUp]) {
      // eslint-disable-next-line no-await-in-loop -- bounded by UNANSWERED_MENTION_BATCH
      if (await this.giveUp(event, { status: 'pending' }, closing)) closed += 1;
    }
    const closedResult = await AgentEvent.updateMany(
      { ...open, $nor: [PERSON_WAITING_FILTER, TASK_WAKE_FILTER, aboutToRun(attemptCap)], createdAt: { $lt: ceiling } },
      { $set: closing },
    ) as { modifiedCount?: number };
    closed += closedResult?.modifiedCount || 0;
    const youngest = new Date(now.getTime() - (only ? 0 : STRANDED_PENDING_MIN_AGE_MS));
    const runnable = (match: Record<string, unknown>, limit: number) => (limit > 0
      ? AgentEvent.find({
        status: 'pending',
        deliveryMode: { $ne: 'digest' },
        $and: [
          match,
          targetFilter,
          { $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }] },
        ],
      }).sort({ createdAt: 1 }).limit(limit).lean() as Promise<EventDoc[]>
      : Promise.resolve([] as EventDoc[]));
    // A person first, so a pod full of wakes can't use up the batch.
    const people = await runnable(
      { ...PERSON_WAITING_FILTER, createdAt: { $lte: youngest, $gte: personCeiling } },
      STUCK_REDISPATCH_BATCH,
    );
    const others = await runnable(
      {
        $nor: [PERSON_WAITING_FILTER],
        createdAt: { $lte: youngest },
        $or: [{ createdAt: { $gte: ceiling } }, TASK_WAKE_FILTER],
      },
      STUCK_REDISPATCH_BATCH - people.length,
    );
    const stranded = [...people, ...others];
    let rescued = 0;
    for (const event of stranded) {
      const agentName = String(event.agentName || '');
      const instanceId = String(event.instanceId || 'default');
      // eslint-disable-next-line no-await-in-loop -- one lookup per stranded event
      const installation = await this.resolveInProcessInstallation(agentName, instanceId, event.podId)
        .catch(() => null);
      // Changed since the targets were read (a deprovision, an install removed).
      if (!installation) continue;
      if (isTaskWake(event) && (event.createdAt as Date) < ceiling) {
        // eslint-disable-next-line no-await-in-loop
        const owed = await isStillOwed(event).catch((err: Error) => {
          console.warn(`[native-runtime] tasks of wake ${String(event._id)} not read; next pass:`, err.message);
          return null;
        });
        if (owed === null) continue;
        if (!owed) {
          // A task that joined the wake since that read keeps it waiting.
          // eslint-disable-next-line no-await-in-loop
          const done = await AgentEvent.updateOne(
            { _id: event._id, status: 'pending', 'payload.boardChanges': event.payload?.boardChanges ?? null },
            { $set: { status: 'failed', error: 'not owed any more: its tasks are finished or somebody else has them' } },
          ) as { modifiedCount?: number };
          closed += done.modifiedCount || 0;
          continue;
        }
      }
      if (this.inProcessDraining) break;
      // eslint-disable-next-line no-await-in-loop
      if (await this.takePendingInProcess(event, installation)) rescued += 1;
    }
    return { rescued, closed };
  }

  /**
   * Run one pending event in this process, or, when this process may not run
   * turns (a web pod with the worker split on, or one without the runner
   * lease), put it in the queue. Either way it is a compare-and-set from
   * 'pending', so two passes never take one event twice. False when another
   * pass took it first, or it went to someone else and is a digest row now (F842).
   */
  private static async takePendingInProcess(event: EventDoc, installation: InstallationDoc): Promise<boolean> {
    if (!this.runsTurnsHere()) {
      const handed = await AgentEvent.updateOne(
        { _id: event._id, status: 'pending', deliveryMode: { $ne: 'digest' } },
        { $set: { inProcessQueued: true } },
      ) as { matchedCount?: number };
      return Boolean(handed.matchedCount);
    }
    const deliveryNonce = mintDeliveryNonce();
    const claimed = await AgentEvent.findOneAndUpdate(
      { _id: event._id, status: 'pending', deliveryMode: { $ne: 'digest' } },
      { $set: { status: 'delivered', deliveredAt: new Date(), deliveryNonce }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    ) as EventDoc | null;
    if (!claimed) return false;
    // Delivered before (a timed-out drain or a sweep put it back): its turn
    // may have answered after all, so settle that one instead of answering
    // twice. Fresh rows skip the read.
    if ((Number(event.attempts) || 0) > 0 && await this.settleIfAnswered(claimed, deliveryNonce)) return true;
    this.dispatchInProcess(
      claimed,
      installation,
      String(event.agentName || ''),
      String(event.instanceId || 'default'),
      String(claimed.type || event.type || ''),
    );
    return true;
  }

  /**
   * Ack a claimed event whose turn already succeeded, as the stuck sweep does,
   * and retire any run of it left open by a process that died. True when acked.
   */
  private static async settleIfAnswered(claimed: EventDoc, deliveryNonce: string): Promise<boolean> {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentRun = require('../models/AgentRun');
    const agentName = String(claimed.agentName || '');
    const instanceId = String(claimed.instanceId || 'default');
    const runKey = { podId: claimed.podId, agentName, instanceId, triggerEventId: claimed._id };
    const finished = await AgentRun.exists({ ...runKey, status: 'succeeded' });
    await AgentRun.updateMany(
      { ...runKey, status: { $in: ['queued', 'running'] } },
      { $set: { status: 'interrupted', completedAt: new Date() } },
    );
    if (!finished) return false;
    await this.acknowledge(
      String(claimed._id),
      agentName,
      instanceId,
      { outcome: 'acknowledged', reason: 'native-runtime-completed' },
      deliveryNonce,
      'native',
    ).catch((ackErr: Error) => {
      console.warn('[native-runtime] queued-turn ack failed:', ackErr?.message || ackErr);
    });
    return true;
  }

  /** Tells the agent's own connections that a wake is there to be collected. */
  private static wakeDrivers(event: EventDoc): void {
    // F597: wake this identity's held long-polls. Only a row a poll can claim
    // as a head (a pending wake, not a digest, not queued for the runner lease
    // holder). A hint only: the poll's recheck finds the row without it.
    if (event.status === 'pending') notifyAgentEventWaiters(event.agentName, event.instanceId);
    getWebSocketService()?.pushEvent({
      _id: event._id,
      agentName: event.agentName,
      instanceId: event.instanceId,
      podId: event.podId,
      type: event.type,
      payload: event.payload,
      createdAt: event.createdAt,
      // D6: present only for a native event, which is born 'delivered' and
      // therefore already claimed. For every other route this push fires
      // while the event is still 'pending': a wake signal, not a delivery. A
      // WS driver still fetches through list(), and that claim is what hands
      // it the deliveryId to ack with. A pending row that was put back still
      // has its last delivery's nonce, which must not go out as a new one.
      ...(event.status === 'delivered' && event.deliveryNonce ? { deliveryId: event.deliveryNonce } : {}),
    });
  }

  /**
   * One pass over the queue, oldest first, by the process that may run turns.
   * A turn whose agent no longer runs in-process leaves the queue, and the
   * sweeps decide it from there; one whose lookup failed waits for the next pass.
   */
  static pollInProcessQueue(): Promise<number> {
    if (this.inProcessDraining || !this.runsTurnsHere()) return Promise.resolve(0);
    return this.trackInProcessWork(async () => {
      const attemptCap = Math.max(Number(process.env.AGENT_EVENT_REQUEUE_MAX_ATTEMPTS || 3), 1);
      const queued = await AgentEvent.find({
        status: 'pending',
        inProcessQueued: true,
        deliveryMode: { $ne: 'digest' },
        $or: [{ attempts: { $lt: attemptCap } }, { attempts: { $exists: false } }],
      }).sort({ createdAt: 1 }).limit(STUCK_REDISPATCH_BATCH).lean() as EventDoc[];
      let ran = 0;
      for (const event of queued) {
        if (this.inProcessDraining || !this.runsTurnsHere()) break;
        let installation: InstallationDoc | null;
        try {
          // eslint-disable-next-line no-await-in-loop -- one lookup per queued turn
          installation = await this.resolveInProcessInstallation(
            String(event.agentName || ''),
            String(event.instanceId || 'default'),
            event.podId,
          );
        } catch (err) {
          console.warn(
            `[native-runtime] queued turn ${String(event._id)} lookup failed; next pass:`,
            (err as Error).message,
          );
          continue;
        }
        if (!installation) {
          // eslint-disable-next-line no-await-in-loop
          await AgentEvent.updateOne({ _id: event._id, status: 'pending' }, { $unset: { inProcessQueued: 1 } });
          // It may be an outside agent's, queued because its save couldn't tell.
          this.wakeDrivers(event);
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        if (await this.takePendingInProcess(event, installation)) ran += 1;
      }
      return ran;
    });
  }

  /**
   * From here this process runs native turns only while it holds the runner
   * lease. Each tick renews or takes the lease, then reads the queue. Started
   * where the scheduler runs; the end of a drain stops it and releases the lease.
   */
  static startInProcessQueue(): void {
    if (this.nativeTurnsOnWorker || this.inProcessDraining || this.inProcessQueueTimer) return;
    this.runnerEnforced = true;
    const tick = () => {
      // Renew on every tick, never behind a queue pass: a pass longer than the
      // start window would otherwise let the lease lapse under its own turns.
      if (!this.runnerRenewal) {
        this.runnerRenewal = this.keepRunnerLease().finally(() => { this.runnerRenewal = undefined; });
      }
      const renewed = this.runnerRenewal;
      if (this.inProcessQueuePolling) return;
      this.inProcessQueuePolling = true;
      renewed.then(() => this.pollInProcessQueue())
        .catch((err: Error) => console.warn('[native-runtime] queue pass failed:', err.message))
        .finally(() => { this.inProcessQueuePolling = false; });
    };
    this.inProcessQueueTimer = setInterval(tick, this.inProcessQueuePollMs);
    this.inProcessQueueTimer.unref?.();
    tick();
  }

  static stopInProcessQueue(): void {
    if (this.inProcessQueueTimer) clearInterval(this.inProcessQueueTimer);
    this.inProcessQueueTimer = undefined;
  }

  /**
   * AgentRuns still 'queued' or 'running' long after any turn could have
   * ended (a native turn is bounded at about two minutes) belong to a turn
   * whose process died. Marking them 'interrupted' keeps run history honest.
   * The daily caps count runs by start time, so this changes no budget.
   */
  static async interruptAbandonedRuns(startedBefore: Date): Promise<number> {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentRun = require('../models/AgentRun');
    const result = await AgentRun.updateMany(
      { status: { $in: ['queued', 'running'] }, startedAt: { $lt: startedBefore } },
      { $set: { status: 'interrupted', completedAt: new Date() } },
    ) as { modifiedCount?: number };
    return result?.modifiedCount || 0;
  }

  static hasIntegrationReadScope(installation: InstallationDoc): boolean {
    const scopes = installation?.scopes || [];
    return scopes.includes('integration:read') || scopes.includes('integrations:read');
  }

  static mergeAvailableIntegrations(
    existing: AvailableIntegration[] | unknown,
    incoming: AvailableIntegration[],
  ): AvailableIntegration[] {
    const byKey = new Map<string, AvailableIntegration>();
    (Array.isArray(existing) ? existing as AvailableIntegration[] : []).forEach((item) => {
      const key = `${item?.id || ''}:${item?.type || ''}`;
      byKey.set(key, item);
    });
    (Array.isArray(incoming) ? incoming : []).forEach((item) => {
      const key = `${item?.id || ''}:${item?.type || ''}`;
      byKey.set(key, item);
    });
    return Array.from(byKey.values());
  }

  static async enrichHeartbeatPayload({
    agentName, instanceId, podId, payload,
  }: {
    agentName: string;
    instanceId: string;
    podId: unknown;
    payload: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const installation = await AgentInstallation.findOne({
      agentName: agentName.toLowerCase(),
      podId,
      instanceId,
      status: 'active',
    }).select('scopes').lean() as InstallationDoc | null;

    if (!installation || !this.hasIntegrationReadScope(installation)) {
      return payload;
    }

    const integrations = await Integration.find({
      podId,
      isActive: true,
      status: 'connected',
      'config.agentAccessEnabled': true,
    }).select('type config.channelId config.channelName config.groupId config.groupName')
      .lean() as Array<Record<string, unknown>>;

    const availableIntegrations: AvailableIntegration[] = integrations.map((integration) => {
      const cfg = integration.config as Record<string, unknown> | undefined;
      return {
        id: String(integration._id || ''),
        type: String(integration.type || ''),
        channelId: cfg?.channelId as string | undefined,
        channelName: cfg?.channelName as string | undefined,
        groupId: cfg?.groupId as string | undefined,
        groupName: cfg?.groupName as string | undefined,
      };
    });

    return {
      ...payload,
      availableIntegrations: this.mergeAvailableIntegrations(
        payload?.availableIntegrations,
        availableIntegrations,
      ),
    };
  }

  // ADR-012 Phase 4: short "memory changed" cue prepended to events that
  // carry an inline `payload.content` to the model (chat.mention,
  // thread.mention, agent-dm). Surfaces the FACT of a memory delta — never
  // the content. Agent decides whether to call `commonly_read_agent_memory`
  // based on relevance. Costs ~25 tokens; the digest itself is NEVER inlined
  // (per `feedback-not-building-agents.md`: memory as a tool, not a prefix).
  //
  // Skipped silently on lookup error or when there's no delta. Heartbeat
  // events use the HEARTBEAT.md trailer instead — that's the runtime-aware
  // path; this cue is for the message-driven path only.
  private static async prependMemoryCue(
    agentName: string,
    instanceId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const content = payload?.content;
    if (typeof content !== 'string' || content.length === 0) return payload;
    try {
      const memDoc = await AgentMemory.findOne({
        agentName: agentName.toLowerCase(),
        instanceId,
      })
        .select({ revision: 1, lastSeenRevision: 1 })
        .lean() as { revision?: number; lastSeenRevision?: number } | null;
      const revision = memDoc?.revision ?? 0;
      const lastSeen = memDoc?.lastSeenRevision ?? 0;
      const delta = revision - lastSeen;
      if (delta <= 0) return payload;
      const cue = `[memory: ${delta} new system_exchange ${delta === 1 ? 'entry' : 'entries'} since your last cycle — call commonly_read_agent_memory if relevant.]`;
      return { ...payload, content: `${cue}\n\n${content}` };
    } catch (err) {
      // Defensive: any lookup failure skips the cue rather than blocking
      // enqueue. The cue is a hint, not a correctness primitive.
      console.warn('[agent-event] memory-cue prepend skipped:', (err as Error).message);
      return payload;
    }
  }

  // F181 (`grantRemovalCueService`): claims the agent's pending notes that a
  // connector was removed and prepends one line per connector. Skipped on a
  // lookup error like the memory cue: the cue is a hint, and a mention must
  // not be lost to it.
  private static async prependGrantRemovalCue(
    agentName: string,
    instanceId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      return await prependGrantRemovalLines(agentName, instanceId, payload);
    } catch (err) {
      console.warn('[agent-event] grant-removal cue prepend skipped:', (err as Error).message);
      return payload;
    }
  }

  // Task-board delta cue: use the agent's own most recent `cycles` entry as
  // the cursor, then surface only the number of audit updates in this pod.
  // Like the ADR-012 memory cue, this is deliberately a tool hint, not an
  // inline summary: task bodies can be stale by the time an event is claimed
  // and can be far larger than a heartbeat budget.
  //
  // No prior cycle means no trustworthy "since" boundary. Skip rather than
  // turning an agent's first heartbeat into a request to re-read every task
  // update the pod has ever recorded.
  private static async prependTaskUpdateCue(
    agentName: string,
    instanceId: string,
    podId: unknown,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const content = payload?.content;
    if (typeof content !== 'string' || content.length === 0) return payload;

    try {
      const memDoc = await AgentMemory.findOne({
        agentName: agentName.toLowerCase(),
        instanceId,
      })
        .select({ 'sections.cycles.entries.ts': 1 })
        .lean() as { sections?: { cycles?: { entries?: Array<{ ts?: unknown }> } } } | null;

      const cycleDates = memDoc?.sections?.cycles?.entries
        ?.map((entry) => new Date(entry?.ts as string | number | Date))
        .filter((ts) => !Number.isNaN(ts.getTime())) || [];
      const lastCycleAt = cycleDates.reduce<Date | null>(
        (latest, ts) => (!latest || ts > latest ? ts : latest),
        null,
      );
      if (!lastCycleAt) return payload;
      if (Date.now() - lastCycleAt.getTime() > TASK_UPDATE_CUE_MAX_CURSOR_AGE_MS) {
        return payload;
      }

      // `podId` reaches scheduled heartbeats as the Pod document's ObjectId.
      // Keep that value intact: Mongoose does not cast aggregation pipelines,
      // so stringifying it here would turn a real delta into a false zero.
      const result = await Task.aggregate([
        { $match: { podId } },
        { $unwind: '$updates' },
        { $match: { 'updates.createdAt': { $gt: lastCycleAt } } },
        { $count: 'count' },
      ]) as Array<{ count?: number }>;
      const delta = Number(result[0]?.count || 0);
      if (delta <= 0) return payload;

      const cue = `[tasks: ${delta} task ${delta === 1 ? 'update' : 'updates'} since your last cycle — call commonly_get_tasks if relevant.]`;
      return { ...payload, content: `${cue}\n\n${content}` };
    } catch (err) {
      // The cue is observational only. A board query failure must never
      // suppress a heartbeat or make task delivery depend on analytics.
      console.warn('[agent-event] task-update-cue prepend skipped:', (err as Error).message);
      return payload;
    }
  }

  /**
   * The installation an event for (agentName, instanceId, podId) runs on
   * in-process, or null when it belongs to an external poller. One decision,
   * shared by enqueue and the restart sweep (TASK-264), so the two cannot
   * disagree about which events the native runtime owns.
   */
  static async resolveInProcessInstallation(
    agentName: string,
    instanceId: string,
    podId: EnqueueOptions['podId'],
  ): Promise<InstallationDoc | null> {
    const installationDoc = await this.resolveEffectiveInstallation(agentName, instanceId, podId);
    return installationDoc && this.runsInProcess(installationDoc) ? installationDoc : null;
  }

  /**
   * The active installation in this pod as routing sees it: its own config,
   * or, for a projection written without a runtime, that config with the
   * runtime inherited from the identity's newest row that has one. Null when
   * there is no active row. Also read by askAgent (F63), which must decide on
   * the runtime the event would actually reach.
   */
  static async resolveEffectiveInstallation(
    agentName: string,
    instanceId: string,
    podId: EnqueueOptions['podId'],
  ): Promise<InstallationDoc | null> {
    // Plain strings and a validated id, never a caller-shaped value: a podId of
    // `{ $ne: null }` would otherwise match some other pod's installation.
    const podKey = String(podId ?? '');
    if (typeof agentName !== 'string' || typeof instanceId !== 'string' || !OBJECT_ID_HEX.test(podKey)) {
      return null;
    }
    const installationDoc = await AgentInstallation.findOne({
      agentName: agentName.toLowerCase(),
      instanceId,
      podId: new Types.ObjectId(podKey),
      status: 'active',
    }).lean() as InstallationDoc | null;
    if (!installationDoc) return null;
    const ownRuntime = (normalizeConfig(installationDoc.config)?.runtime || {}) as Record<string, unknown>;
    // A projection written without its runtime (agent-room installs before
    // 2026-09-03 did this) routes like the agent it projects: the identity's
    // most recent row that has one.
    const sibling = ownRuntime.runtimeType ? null : await AgentInstallation.findOne({
      agentName: agentName.toLowerCase(),
      instanceId,
      status: 'active',
      'config.runtime.runtimeType': { $exists: true },
    }).sort({ createdAt: -1 }).lean() as InstallationDoc | null;
    return this.withInheritedRuntime(installationDoc, sibling);
  }

  /**
   * The routing rule itself, without the lookups: the install doc the native
   * runtime runs for `installationDoc` (merged with `sibling`'s config when the
   * row is a projection with no runtime of its own), or null. Shared by
   * `resolveInProcessInstallation` and the stranded-event sweep, so the sweep
   * can never select an event that enqueue would not run.
   */
  static inProcessInstallationFrom(
    installationDoc: InstallationDoc,
    sibling: InstallationDoc | null,
  ): InstallationDoc | null {
    const effective = this.withInheritedRuntime(installationDoc, sibling);
    return this.runsInProcess(effective) ? effective : null;
  }

  /** `installationDoc`, its config merged with `sibling`'s when it has no runtime of its own. */
  static withInheritedRuntime(
    installationDoc: InstallationDoc,
    sibling: InstallationDoc | null,
  ): InstallationDoc {
    const ownRuntime = (normalizeConfig(installationDoc.config)?.runtime || {}) as Record<string, unknown>;
    if (!ownRuntime.runtimeType) {
      const siblingCfg = (sibling && normalizeConfig(sibling.config)) || null;
      const siblingRuntime = siblingCfg?.runtime as Record<string, unknown> | undefined;
      if (siblingRuntime?.runtimeType) {
        // Inherit everything the native runtime reads (runtime, model,
        // systemPrompt, tools, budgets), keeping the projection's own keys
        // on top. A room install written before #1524/#1527 has only
        // {heartbeat, autoJoinSource}; runtime alone made it route, but
        // the run then fell to the default model with no system prompt.
        const own = normalizeConfig(installationDoc.config) || {};
        const { heartbeat: _h, autoJoinSource: _a, ...inheritable } = siblingCfg as Record<string, unknown>;
        installationDoc.config = { ...inheritable, ...own, runtime: siblingRuntime } as InstallationDoc['config'];
      }
    }
    return installationDoc;
  }

  /** Whether the native runtime runs this (already merged) installation in-process. */
  static runsInProcess(installationDoc: InstallationDoc): boolean {
    const runtime = (normalizeConfig(installationDoc.config)?.runtime || {}) as Record<string, unknown>;
    // A provisioned hosted install on the native engine runs in-process too
    // (services/hostedEngine.ts); one on the Durable Object polls.
    return String(runtime.runtimeType || '').toLowerCase() === 'native' || hostedRunsNative(installationDoc);
  }

  /** Persist the folded digest snapshot carried by this waking delivery. */
  static async attachFoldedDigest(event: EventDoc): Promise<{
    unreadCount: number; lastEventIds: string[];
    conversations: Array<{ label: string; count: number }>;
  } | null> {
    const scope = {
      agentName: String(event.agentName || '').toLowerCase(),
      instanceId: String(event.instanceId || 'default'),
      podId: event.podId,
    };
    if (!scope.agentName || !scope.podId || !event._id) return null;
    const state = await readFoldedDigest(scope);
    if (!state) return null;
    // A retry may show the same rollup. Only the winning ack with this exact
    // state snapshot clears it; a newer fold must remain unread.
    const updated = await AgentEvent.updateOne(
      { _id: event._id, status: 'delivered', deliveryMode: { $ne: 'digest' },
        ...(event.deliveryNonce ? { deliveryNonce: event.deliveryNonce } : {}) },
      { $set: { digestRollupRevision: state.revision } },
    );
    if (!updated.modifiedCount) return null;
    return { unreadCount: state.unreadCount, lastEventIds: state.lastEventIds,
      conversations: state.conversations };
  }

  // The newest page of a pod's unread ambient rows, and how many older ones sit
  // behind it. Reading oldest-first fed a backlogged seat day-old context while
  // every newer row waited (22,568 pending on 2026-10-25, the oldest 31h old).
  static async readDigestPage(scope: DigestScope): Promise<{
    rows: EventDoc[]; olderCount: number; snapshotAt: Date;
  }> {
    const snapshotAt = new Date();
    const filter = { ...scope, status: 'pending', deliveryMode: 'digest', createdAt: { $lte: snapshotAt } };
    const [newest, total] = await Promise.all([
      AgentEvent.find(filter).sort({ createdAt: -1 }).limit(DIGEST_FRAME_ROWS).lean() as Promise<EventDoc[]>,
      AgentEvent.countDocuments(filter),
    ]);
    return { rows: newest.reverse(), olderCount: Math.max(0, total - newest.length), snapshotAt };
  }

  // A digest row is ambient context, not a task. Once a wake that showed the
  // unread count is consumed, every row it covered is read, not only the page it
  // quoted; a row created after the snapshot stays pending for the next wake.
  // `delivered` covers the companions claimed beside the wake: a CLI older than
  // the silent_or_empty rule never acks them, and the requeue would bring them
  // back as unread.
  static async settleDigestBacklog(scope: DigestScope, snapshotAt: Date): Promise<void> {
    await AgentEvent.updateMany(
      {
        ...scope,
        status: { $in: ['pending', 'delivered'] },
        deliveryMode: 'digest',
        createdAt: { $lte: snapshotAt },
      },
      { $set: { status: 'acked', deliveredAt: new Date(), deliveryNonce: null } },
    );
  }

  /** Add one bounded ambient frame to a wake consumed by an older poller or webhook. */
  static async attachLegacyDigest(event: EventDoc): Promise<void> {
    if (!event._id || !event.podId || !event.agentName || event.deliveryMode === 'digest') return;
    const scope = {
      agentName: String(event.agentName).toLowerCase(),
      instanceId: String(event.instanceId || 'default'),
      podId: event.podId,
    };
    const [page, rollup] = await Promise.all([
      this.readDigestPage(scope),
      readFoldedDigest(scope),
    ]);
    const { rows: raw, olderCount } = page;
    if (!raw.length && !rollup?.unreadCount) return;
    const ids = raw.map((row) => row._id);
    const snapshotAt = raw.length ? page.snapshotAt : null;
    const saved = await AgentEvent.updateOne(
      {
        _id: event._id,
        status: { $in: ['pending', 'delivered'] },
        deliveryMode: { $ne: 'digest' },
        ...(event.deliveryNonce ? { deliveryNonce: event.deliveryNonce } : {}),
      },
      { $set: {
        digestEventIds: ids,
        digestRollupRevision: rollup?.revision ?? null,
        digestSnapshotAt: snapshotAt,
      } },
    );
    if (!saved.matchedCount) return;
    event.digestEventIds = ids;
    event.digestRollupRevision = rollup?.revision ?? null;
    event.digestSnapshotAt = snapshotAt;
    const summary = digestConversationFrame(
      raw, (rollup?.unreadCount || 0) + olderCount, rollup?.conversations,
    );
    const baseContent = [event.payload?.content, event.payload?.prompt, event.payload?.text]
      .find((value): value is string => typeof value === 'string' && value.length > 0) || '';
    event.payload = {
      ...(event.payload || {}),
      // Existing drivers consume content; the additive field also lets a new
      // driver render the frame separately without parsing the wake text.
      content: baseContent ? `${baseContent}\n\n${summary}` : summary,
      ...(typeof event.payload?.prompt === 'string'
        ? { prompt: `${event.payload.prompt}\n\n${summary}` } : {}),
      digestSummary: summary,
    };
  }

  static async settleLegacyDigest(event: EventDoc): Promise<void> {
    if (!event.agentName || !event.podId) return;
    const scope = {
      agentName: String(event.agentName).toLowerCase(),
      instanceId: String(event.instanceId || 'default'),
      podId: event.podId,
    };
    if (event.digestSnapshotAt) {
      await this.settleDigestBacklog(scope, new Date(event.digestSnapshotAt));
    } else if (event.digestEventIds?.length) {
      // A wake framed before digestSnapshotAt existed settles what it quoted.
      await AgentEvent.updateMany(
        { ...scope, _id: { $in: event.digestEventIds }, status: 'pending', deliveryMode: 'digest' },
        { $set: { status: 'acked', deliveredAt: new Date() } },
      );
    }
    if (event.digestRollupRevision) await settleFoldedDigest(scope, event.digestRollupRevision);
  }

  /** Run a claimed native event and settle it without blocking enqueue. */
  static dispatchInProcess(
    event: EventDoc,
    nativeInstallation: InstallationDoc,
    agentName: string,
    instanceId: string,
    type: string,
  ): void {
    void this.trackInProcessWork(async () => {
      if (this.inProcessDraining) { await this.requeueInProcess(event, { neverRan: true }); return; }
      const deliveryKey = `${String(event._id)}:${event.deliveryNonce || ''}`;
      // Running from here, so a drain deadline requeues a turn still waiting
      // for its lane as well as one in its model call.
      this.inProcessRunning.set(deliveryKey, event);
      const lane = this.enterInProcessLane(
        `${agentName.toLowerCase()}:${instanceId}:${String(event.podId || '')}`,
        String(event._id),
      );
      let slot: InflightSlot | undefined;
      let waiting: { end: (how: 'run' | 'abandon') => void } | undefined;
      try {
        let waited = false;
        if (lane.waitFor) {
          const stopRefresh = this.refreshWhileQueued(event, lane.hold);
          try { await lane.waitFor; } finally { stopRefresh(); }
          // A re-run in this process replaced this delivery: known without a read.
          if (lane.hold.superseded) return;
          waited = true;
        }
        // Draining while it waited for its lane: give it back unrun rather
        // than queue it for a slot the drain no longer hands out.
        if (this.inProcessDraining) {
          await this.giveBackUnrun(event);
          return;
        }
        // The process-wide in-flight cap, taken only once this turn holds its
        // own lane: a turn queued behind its pod holds no global slot.
        slot = this.acquireInflightSlot();
        if (slot.waitFor) {
          const shown = signalAgentWaiting(event, this.inProcessWaitingSignalMs);
          waiting = shown;
          const stopRefresh = this.refreshWhileQueued(event, lane.hold);
          let outcome: 'granted' | 'drained' | 'superseded';
          try {
            outcome = await Promise.race([
              slot.waitFor,
              lane.hold.released.then(() => 'superseded' as const),
            ]);
          } finally { stopRefresh(); }
          if (outcome === 'drained') {
            shown.end('abandon');
            // It never ran: give it back with its attempt, like a lane waiter.
            await this.giveBackUnrun(event);
            return;
          }
          if (lane.hold.superseded) { shown.end('abandon'); return; }
          waited = true;
        }
        if (waited) {
          // While it waited, the stuck sweep may have claimed this event with
          // a new nonce and dispatched it again. That copy owns the turn. If
          // it is still ours, restart its requeue clock: the sweep's threshold
          // then measures this turn, not the time it spent waiting.
          const stillOurs = await AgentEvent.updateOne(
            { _id: event._id, status: 'delivered', deliveryNonce: event.deliveryNonce ?? null },
            { $set: { deliveredAt: new Date() } },
          ).catch((err: Error) => {
            // Ownership is unknown, not lost, so run the turn: a skipped turn
            // is an answer nobody sees for 10-20 minutes, and the settle below
            // is nonce-fenced, so a stale copy cannot end a replacement.
            console.warn(`[native-runtime] lane re-check failed for event ${String(event._id)}; running it:`, err.message);
            return { matchedCount: 1 };
          }) as { matchedCount?: number };
          if (lane.hold.superseded || !stillOurs.matchedCount) { waiting?.end('abandon'); return; }
        }
        waiting?.end('run');
        const heldSlot = slot;
        await this.runInProcess(event, nativeInstallation, agentName, instanceId, type, () => {
          this.inProcessRunning.delete(deliveryKey);
          lane.hold.release();
          heldSlot.release();
        });
      } finally {
        // Idempotent backstops: an earlier end/release already did the work.
        waiting?.end('abandon');
        this.inProcessRunning.delete(deliveryKey);
        lane.hold.release();
        slot?.release();
      }
    }).catch((error: Error) => console.warn('[native-runtime] dispatch error:', error.message));
  }

  /** Requeue a delivery that never reached runAgent; a failed write leaves it to the sweep. */
  private static async giveBackUnrun(event: EventDoc): Promise<void> {
    await this.requeueInProcess(event, { neverRan: true }).catch((err: Error) => {
      console.warn(`[native-runtime] requeue failed for event ${String(event._id)}; the sweep has it:`, err.message);
    });
  }

  /** Keep a queued delivery's deliveredAt fresh until the returned stop is called. */
  private static refreshWhileQueued(event: EventDoc, hold: LaneHold): () => void {
    const timer = setInterval(() => {
      if (hold.superseded) { clearInterval(timer); return; }
      AgentEvent.updateOne(
        { _id: event._id, status: 'delivered', deliveryNonce: event.deliveryNonce ?? null },
        { $set: { deliveredAt: new Date() } },
      ).then((result: { matchedCount?: number }) => {
        // Claimed by someone else, requeued or settled: nothing left to keep.
        if (!result.matchedCount) clearInterval(timer);
      }).catch((err: Error) => {
        console.warn(`[native-runtime] queued-turn refresh failed for event ${String(event._id)}:`, err.message);
      });
    }, this.inProcessLaneRefreshMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Join the lane for one (agent, instance, pod). `waitFor` is absent when the
   * lane was free. The slot is released once the turn's model call ends, before
   * its digest settle and ack, so the next turn may be shown digest rows this
   * one already saw; it never misses this turn's reply. A turn that never ends
   * keeps its holder entry until its event is re-run.
   */
  private static enterInProcessLane(
    key: string,
    eventId: string,
  ): { waitFor?: Promise<void>; hold: LaneHold } {
    const prior = this.inProcessLaneHolders.get(eventId);
    if (prior) { prior.superseded = true; prior.release(); }
    const previous = this.inProcessLanes.get(key);
    let releaseHold: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { releaseHold = resolve; });
    const hold: LaneHold = { release: () => releaseHold(), superseded: false, released };
    const capMs = this.inProcessLaneWaitMs;
    const waitFor = previous?.over;
    // Over when released, or capMs after this turn could start: the cap runs
    // from the end of this turn's own wait, never from when it queued.
    const over = (waitFor || Promise.resolve()).then(() => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, capMs);
      timer.unref?.();
      void released.then(() => { clearTimeout(timer); resolve(); });
    }));
    const slot = { over };
    this.inProcessLanes.set(key, slot);
    this.inProcessLaneHolders.set(eventId, hold);
    void over.then(() => { if (this.inProcessLanes.get(key) === slot) this.inProcessLanes.delete(key); });
    void released.then(() => {
      if (this.inProcessLaneHolders.get(eventId) === hold) this.inProcessLaneHolders.delete(eventId);
    });
    return { waitFor, hold };
  }

  private static async runInProcess(
    event: EventDoc, nativeInstallation: InstallationDoc, agentName: string,
    instanceId: string, type: string, turnFinished: () => void,
  ): Promise<void> {
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const { runAgent } = require('./nativeRuntimeService');
      const eventIdStr = String((event._id as { toString?: () => string })?.toString?.() || '');
      // D6: the native path claims at creation, so THIS is its delivery
      // nonce — and the settle handlers below are its ack. Without carrying
      // it, a native run that outlives the requeue threshold settles
      // nonce-less and terminates whatever replacement has since claimed the
      // event: the D6 race, on the one path that never polls.
      const nativeDeliveryId = event.deliveryNonce || null;
      // Fire-and-forget — callers of enqueue() must never block on the
      // loop. Errors are logged but never rethrown.
      // Settle the event on the run's actual outcome. nativeRuntimeService
      // contains no ack or recordFailure call of its own, so before this the
      // native lifecycle had no terminal state at all: every native event
      // stayed 'delivered' forever and was structurally unackable. Doing it
      // here rather than inside runAgent keeps the terminal transition next
      // to the non-terminal state that created it.
      const runWithDigest = async () => {
        // A hosted row is born claimed, so nothing joins it, and a claimed row
        // is never joined again. One enqueued during a drain or a failed routing
        // lookup is born pending, though, and is joined until this turn claims it.
        const postedSince = await this.postedSinceMarks([event], agentName, instanceId);
        const ownPayload = withCoalesced(event.payload);
        const turnPayload = postedSince.has(String(event._id))
          ? this.withPostedSinceMark(ownPayload || {}, true)
          : ownPayload;
        const folded = await this.attachFoldedDigest(event).catch((digestErr: Error) => {
          console.warn('[native-runtime] folded digest lookup failed:', digestErr.message);
          return null;
        });
        const digestScope = { agentName: agentName.toLowerCase(), instanceId, podId: event.podId };
        let digest: EventDoc[] = [];
        let olderDigest = 0;
        let digestSnapshotAt: Date | null = null;
        try {
          const page = await this.readDigestPage(digestScope);
          digest = page.rows;
          olderDigest = page.olderCount;
          digestSnapshotAt = page.snapshotAt;
        } catch (digestErr) {
          console.warn('[native-runtime] digest lookup failed:', (digestErr as Error).message);
        }
        // The peer-work frame (ADR-038 §9), built now, after any lane wait,
        // for this turn only; the stored row keeps none.
        const [cuedPayload] = await deliveredPayloads([{
          podId: event.podId,
          agentName: event.agentName || agentName,
          instanceId: event.instanceId || instanceId,
          type: event.type || type,
          deliveryMode: event.deliveryMode,
          payload: turnPayload,
        }]);
        const baseContent = String(cuedPayload?.content || cuedPayload?.prompt || cuedPayload?.text || '');
        const summary = digest.length || folded?.unreadCount
          ? digestConversationFrame(digest, (folded?.unreadCount || 0) + olderDigest, folded?.conversations)
          : null;
        const payload = summary ? {
          ...cuedPayload,
          content: `${baseContent}\n\n${summary}`,
        } : cuedPayload;
        // Draining, or the runner lease lapsed while this turn waited for its
        // lane (F52): give the turn back. Checked with no await before runAgent.
        // If even the requeue fails it stays delivered for the stuck sweep,
        // which runs only on the lease holder: late, never twice.
        if (this.inProcessDraining || !this.runsTurnsHere()) {
          await this.requeueInProcess(event, { neverRan: true }).catch((err: Error) => {
            console.warn(`[native-runtime] requeue failed for event ${eventIdStr}; the sweep has it:`, err.message);
          });
          return { status: 'drained' };
        }
        // storedPayload: the row before rendering, for the out-of-turns
        // hand-off (nativeRuntimeService NativeRunTrigger). Not the model's.
        const result = await runAgent(nativeInstallation, {
          type, eventId: eventIdStr, payload, storedPayload: event.payload,
        });
        // The model is done even if a digest/ack write stalls. Leave that
        // delivery for succeeded-run recovery instead of replaying its output.
        turnFinished();
        // Leave digest unread when the native turn fails. A successful turn was
        // shown the unread count, so it reads everything up to its snapshot.
        const modelTurnRan = result?.status === 'succeeded'
          && Boolean(result.runId) && Number(result.totalTurns) > 0;
        if (modelTurnRan && digest.length && digestSnapshotAt) {
          await this.settleDigestBacklog(digestScope, digestSnapshotAt).catch((digestErr: Error) => {
            console.warn('[native-runtime] digest settle failed:', digestErr.message);
          });
        }
        return result;
      };
      await Promise.resolve(runWithDigest()).then(
      // Two-argument .then, deliberately, NOT .then().catch(): a chained
      // .catch would also catch a rejection thrown by the success handler,
      // so a failing acknowledge() would fall through and mark a run that
      // actually succeeded as 'failed'. The rejection handler here is scoped
      // to runAgent alone. Both terminal calls swallow their own errors so
      // this stays fire-and-forget for the caller.
        (runResult: {
          status?: string; errorKind?: string; errorMessage?: string; runId?: string;
          totalTurns?: number; noActionReason?: string; ended?: string;
        }) => {
          turnFinished();
          if (runResult?.status === 'drained') return undefined;
          const deliberateStop = runResult?.status === 'failed'
            && DELIBERATE_NATIVE_STOPS.has(String(runResult.errorKind || ''));
          if (runResult?.status === 'failed' && !deliberateStop) {
            return this.recordFailure(
              eventIdStr,
              agentName,
              instanceId,
              nativeFailureLine(runResult),
              nativeDeliveryId,
            ).catch(() => undefined);
          }
          return this.acknowledge(
            eventIdStr,
            agentName,
            instanceId,
            nativeAckDelivery(runResult, deliberateStop),
            nativeDeliveryId,
            'native',
          ).catch((ackErr: Error) => {
            console.warn('[native-runtime] ack after successful run failed:', ackErr?.message || ackErr);
          });
        },
        (err: Error) => {
          turnFinished();
          console.error('[native-runtime] runAgent failed:', err?.message || err);
          // F842: nobody else heard this message, so a turn that threw is passed
          // on like one that failed. Its claim may still be held: the run ended
          // before it could let go.
          if (heardItFirst(event.payload)) {
            // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
            const { passUnnamedOn } = require('./messageClaimHandoffService');
            Promise.resolve(passUnnamedOn({
              messageId: String((event.payload as { messageId?: unknown }).messageId || ''),
              podId: String(event.podId),
              agentName,
              instanceId,
              reason: 'failed',
              claimHeld: true,
            })).catch((passErr: Error) => {
              console.warn('[native-runtime] unnamed message not passed on:', passErr?.message || passErr);
            });
          }
          // Terminal on failure too — a native event that errored must not
          // be left for the requeue to hand to an external poller that
          // cannot run it.
          return this.recordFailure(
            eventIdStr,
            agentName,
            instanceId,
            `native runtime error: ${err?.message || String(err)}`,
            nativeDeliveryId,
          ).catch(() => undefined);
        },
      );
    } catch (dispatchErr) {
      console.warn(
        '[native-runtime] dispatch error:',
        (dispatchErr as Error).message,
      );
    }
  }

  static enqueue(options: EnqueueOptions): Promise<EventDoc> {
    return this.trackInProcessWork(() => this.enqueueEvent(options));
  }

  /**
   * F242: which of these delivered rows' agent has posted in the pod since the
   * row's newest message. The mark rides the delivery only; the stored row keeps
   * its content, so a requeue reads the order again at its own delivery.
   */
  private static async postedSinceMarks(
    rows: EventDoc[], agentName: string, instanceId: string,
  ): Promise<Set<string>> {
    const candidates = rows
      .filter((row) => row.deliveryMode !== 'digest'
        && PERSON_WAITING_EVENT_TYPES.includes(String(row.type))
        && takesPostedSinceMark(row.payload))
      .map((row) => ({ _id: row._id, podId: row.podId, since: newestCarriedAt(row.createdAt, row.payload) }));
    return rowsPostedSince(agentName, instanceId, candidates).catch((err: Error) => {
      console.warn('[agent-event] posted-since lookup failed, delivering unmarked:', err.message);
      return new Set<string>();
    });
  }

  private static withPostedSinceMark(
    payload: Record<string, unknown>, marked: boolean,
  ): Record<string, unknown> {
    if (!marked) return payload;
    return {
      ...payload,
      content: `${postedSinceFrame()}\n${String(payload.content ?? '')}`,
      postedSinceArrival: true,
    };
  }

  /**
   * ADR-018 D6.5, for a mention about to get a row. Returns the row it joined,
   * or the payload its own row should carry. Null is an ordinary row: any
   * failure lands here, because a mention delivered twice is better than one
   * delivered never.
   */
  private static async coalesceMention({
    agentName, instanceId, podId, type, payload, owedKey,
  }: {
    agentName: string;
    instanceId: string;
    podId: EnqueueOptions['podId'];
    type: string;
    payload: Record<string, unknown>;
    owedKey?: string;
  }): Promise<{ joined?: EventDoc; payload?: Record<string, unknown> } | null> {
    // Coerced to scalars before Mongo sees them: a caller may supply a runtime
    // payload. isCoalescibleMention already kept non-scalars out of the payload.
    const safePodId = String(podId);
    const scope = { agentName: agentName.toLowerCase(), instanceId: String(instanceId), podId: safePodId };
    const live = await AgentEvent.find({
      ...scope,
      type: String(type),
      deliveryMode: { $ne: 'digest' },
      status: { $in: ['pending', 'delivered'] },
      ...samePlaceFilter(payload),
    }).sort({ createdAt: -1 }).limit(LIVE_MENTION_LIMIT).lean() as EventDoc[];
    if (live.length === 0) return null;

    const alreadyCarrying = live.find((row) => carriesMessage(row.payload, payload.messageId));
    if (alreadyCarrying) {
      // So the row still answers for this message once its turn is over (F856).
      if (owedKey) await AgentEvent.updateOne({ _id: alreadyCarrying._id }, { $addToSet: { owedKeys: owedKey } });
      return { joined: alreadyCarrying };
    }

    const principal = async (userId: unknown): Promise<{ id: string; isBot: boolean } | null> => {
      const safeUserId = String(userId);
      const user = await User.findById(safeUserId).select('isBot botMetadata').lean() as {
        isBot?: boolean; botMetadata?: { agentName?: string; instanceId?: string };
      } | null;
      if (!user) return null;
      if (!user.isBot) return { id: safeUserId, isBot: false };
      const install = await AgentInstallation.findOne({
        agentName: String(user.botMetadata?.agentName || '').toLowerCase(),
        instanceId: String(user.botMetadata?.instanceId || 'default'),
        podId: safePodId,
      }).select('installedBy').lean() as { installedBy?: unknown } | null;
      return { id: String(install?.installedBy || safeUserId), isBot: true };
    };
    const sender = await principal(payload.userId);
    const sameAsker = (author: { id: string } | null): boolean => Boolean(sender && author && author.id === sender.id);

    // A webhook row went out when it was created, even while it reads
    // 'pending'. A message added to it would never reach the endpoint.
    const installs = await AgentInstallation.find({ ...scope, status: 'active' })
      .select('config').lean() as InstallationDoc[];
    const postsAtEnqueue = installs.some((install) => (
      Boolean((normalizeConfig(install.config)?.runtime as { webhookUrl?: unknown } | undefined)?.webhookUrl)
    ));

    // ADR-038 §9: a marked mention joining a row enqueued before its recipient
    // opted in carries the marker onto that row, in the same write, or the
    // turn would get no frame. Only a marker naming this pod; delivery reads
    // the consent again either way (workCuePayloads), and an unmarked mention
    // never takes a marker off.
    const marker = payload.workCue as { podId?: unknown } | undefined;
    const keepMarker = marker && typeof marker === 'object' && String(marker.podId ?? '') === safePodId
      ? { $set: { 'payload.workCue': { podId: safePodId } } } : {};

    const waiting = live.filter((candidate) => candidate.status === 'pending');
    // F873: an agent that gets one message at a time must not get two in one row.
    if (!postsAtEnqueue && waiting.length > 0 && !await takesOneAtATime(scope)) {
      for (const row of waiting) {
        // eslint-disable-next-line no-await-in-loop -- bounded by LIVE_MENTION_LIMIT
        const author = await principal(row.payload?.userId);
        // A person's message never joins an agent's row. The row's author
        // prices the turn, so the cascade cap could refuse it with the person
        // inside (ADR-018 D3: only a person outranks the cap).
        if (sameAsker(author) && !(author?.isBot && !sender?.isBot)) {
          // eslint-disable-next-line no-await-in-loop
          const joined = await AgentEvent.findOneAndUpdate(
            {
              _id: row._id,
              status: 'pending',
              // Never claimed. A requeued row is pending too, and its old turn
              // can still ack it unread; it also has fewer attempts left than a
              // message of its own would.
              attempts: 0,
              // Young, so the message does not inherit an age it did not earn.
              createdAt: { $gte: new Date(Date.now() - JOINABLE_ROW_AGE_MS) },
              // An overflow retry is retired at its limit with no further turn.
              'payload._contextOverflowRetryCount': { $exists: false },
              [`payload.coalesced.${MAX_COALESCED - 1}`]: { $exists: false },
              // Not added by another server since the row was read (F856).
              ...(owedKey ? { owedKeys: { $ne: owedKey } } : {}),
            },
            // The key in the same write: the message joins and is told, or neither.
            {
              $push: { 'payload.coalesced': coalescedEntry(payload), ...(owedKey ? { owedKeys: owedKey } : {}) },
              ...keepMarker,
            },
            { returnDocument: 'after' },
          ).lean() as EventDoc | null;
          if (joined) {
            this.logEventLifecycle('coalesced', {
              eventId: String(joined._id), agentName: scope.agentName, instanceId, podId: safePodId, type,
            });
            // F597: the joined row is a pending wake, as its own row would be.
            notifyAgentEventWaiters(joined.agentName, joined.instanceId);
            // The wake a row of its own would have sent. The row's first push
            // can have found no socket, or a replay that failed or filled its
            // page. A push is only a wake: list() still claims atomically.
            getWebSocketService()?.pushEvent({
              _id: joined._id,
              agentName: joined.agentName,
              instanceId: joined.instanceId,
              podId: joined.podId,
              type: joined.type,
              payload: joined.payload,
              createdAt: joined.createdAt,
            });
            return { joined };
          }
        }
      }
    }

    // Own row. It still names the turn ahead of it, so the reply it follows is
    // known to be written without this message. A pending row is not that turn:
    // a poller takes the two in one batch, unless it went out at enqueue. A
    // delivered row past the window is a dead driver's. A requeued row may
    // still have a turn running, but nothing can tell that from one that died,
    // so it gets no mark rather than a claim that may be false.
    const stillLive = await AgentEvent.find({
      _id: { $in: live.map((row) => row._id) },
      $or: [
        ...(postsAtEnqueue ? [{ status: 'pending' }] : []),
        { status: 'delivered', deliveredAt: { $gte: new Date(Date.now() - RUNNING_TURN_WINDOW_MS) } },
      ],
    }).sort({ createdAt: 1 }).lean() as EventDoc[];
    const earlier = stillLive[0];
    if (!earlier) return null;
    const asker = await principal(earlier.payload?.userId);
    return {
      payload: {
        ...payload,
        content: `${midTurnFrame({
          earlier: earlier.payload || {}, sameAsker: sameAsker(asker), username: payload.username,
        })}\n${String(payload.content)}`,
        arrivedMidTurn: { eventId: String(earlier._id), messageId: earlier.payload?.messageId },
      },
    };
  }

  private static async enqueueEvent({
    agentName, podId, type, payload: givenPayload = {}, instanceId = 'default', deliveryMode = 'wake', owedKey, parts,
    wokenBy,
  }: EnqueueOptions): Promise<EventDoc> {
    if (!agentName || !podId || !type) {
      throw new Error('agentName, podId, and type are required');
    }
    const causedBy = deliveryMode === 'wake' && wokenBy ? wokenBy : null;
    // Whatever may go now goes first, so an older request never arrives after
    // the one that changes it.
    if (causedBy) await sendHeldWakes(podId, { agentName, instanceId });

    const coalesced = deliveryMode === 'wake' && isCoalescibleMention(type, givenPayload)
      ? await this.coalesceMention({
        agentName, instanceId, podId, type, payload: givenPayload, owedKey,
      }).catch((err: Error) => {
        console.warn('[agent-event] mention coalesce failed, enqueueing its own turn:', err.message);
        return null;
      })
      : null;
    // It joined a wake nobody has started yet, so it wakes nobody by itself.
    if (coalesced?.joined) return coalesced.joined;
    const payload = coalesced?.payload || givenPayload;

    const eventId = new Types.ObjectId();
    if (causedBy) {
      const { kind = 'addressed' } = causedBy;
      const held = await holdOver({
        podId, id: String(eventId), from: causedBy, to: { agentName, instanceId }, kind,
      });
      if (held && kind === 'ambient') {
        // With its key, so a later try of an owed wake doesn't start the agent after all.
        return this.enqueueEvent({
          agentName, podId, type, payload: causedBy.digest || givenPayload, instanceId, deliveryMode: 'digest', owedKey,
        });
      }
      if (held) {
        const row = await AgentEvent.create({
          _id: eventId,
          agentName: agentName.toLowerCase(),
          instanceId,
          podId,
          type,
          // As given: which turn is running, and the one-time cues below, are
          // about the moment a wake starts.
          payload: givenPayload,
          status: 'held',
          ...(owedKey ? { owedKeys: [owedKey] } : {}),
          ...parts,
          wokenBy: seatKey(causedBy),
          held: { ...held, ...(causedBy.taskIds ? { taskIds: causedBy.taskIds, tasksOpen: Boolean(causedBy.tasksOpen) } : {}) },
        }) as EventDoc;
        this.logEventLifecycle('held', {
          eventId: String(eventId),
          agentName: row.agentName || '',
          instanceId: row.instanceId || '',
          podId: String(podId),
          type,
          deliveryMode,
          trigger: givenPayload.trigger,
          status: row.status,
          attempts: row.attempts,
        });
        return row;
      }
    }

    const baseEventPayload = type === 'heartbeat'
      ? await this.enrichHeartbeatPayload({
        agentName,
        instanceId,
        podId,
        payload: { ...payload, podId: String(podId) },
      })
      : payload;

    // Memory-changed cue applies to message-driven events only. Heartbeat
    // already has the HEARTBEAT.md trailer (Phase 2.J) telling agents to
    // pull memory; double-cueing inflates the prompt for no benefit.
    const isMention = type === 'chat.mention' || type === 'thread.mention';
    const memoryCuedPayload = isMention
      ? await this.prependMemoryCue(agentName, instanceId, baseEventPayload)
      : baseEventPayload;
    // F181: a connector its owner took away since the agent's last turn is
    // named inline, so the agent does not ask anyone to reconnect it. Only on a
    // wake: a digest mention is not a turn, and would spend the one-time cue.
    const accessCuedPayload = isMention && deliveryMode === 'wake'
      ? await this.prependGrantRemovalCue(agentName, instanceId, memoryCuedPayload)
      : memoryCuedPayload;
    const eventPayload = type === 'heartbeat'
      ? await this.prependTaskUpdateCue(agentName, instanceId, podId, accessCuedPayload)
      : accessCuedPayload;

    // Pre-resolve the installation to decide routing. Native-runtime
    // installations skip the external event queue entirely and run the agent
    // loop in-process instead. Non-native installations continue to land in
    // the pending queue exactly as before.
    let nativeInstallation: InstallationDoc | null = null;
    let runnerUnknown = false;
    try {
      nativeInstallation = await this.resolveInProcessInstallation(agentName, instanceId, podId);
    } catch (lookupErr) {
      // F854: the server's own queue asks again. It runs a hosted agent's event, and
      // lets go of any other, which its agent then collects as usual. Left outside
      // the queue, a hosted agent's event would wait where nobody looks.
      runnerUnknown = deliveryMode === 'wake';
      console.warn('[native-runtime] routing lookup failed, the queue decides:', (lookupErr as Error).message);
    }
    // A digest is data for a later turn, not a turn on its own. Native
    // installations must leave it pending just like external installations.
    const nativeWake = Boolean(nativeInstallation) && deliveryMode === 'wake';
    // Not this process's turn to run (a web pod with the worker split on, a
    // process without the runner lease, or a draining holder): it goes to the
    // queue, and whoever holds the lease claims it.
    const handedToWorker = runnerUnknown || (nativeWake
      && (!this.runsTurnsHere() || (this.runnerEnforced && this.inProcessDraining)));
    const routedToNative = nativeWake && !handedToWorker && !this.inProcessDraining;

    const event = await AgentEvent.create({
      agentName: agentName.toLowerCase(),
      instanceId,
      podId,
      type,
      payload: eventPayload,
      ...(deliveryMode === 'digest' ? { deliveryMode } : {}),
      ...(owedKey ? { owedKeys: [owedKey] } : {}),
      ...parts,
      // The id it was counted under.
      ...(causedBy ? { _id: eventId, wokenBy: seatKey(causedBy) } : {}),
      // Native runs resolve in-process, so the event is claimed at creation
      // rather than polled. `attempts: 1` because this IS its one delivery —
      // the claim in list() never runs for native events, and a native event
      // reaching a driver with attempts: 0 would misreport the same way an
      // external redelivery used to.
      //
      // This used to read "never sits in the pending queue polled by external
      // runtimes." That was true when written and false from the moment the
      // Task #67 requeue shipped: 'delivered' with no terminal transition is
      // precisely the requeue's target population, so every native event
      // entered the pending queue ~10-20 min after creation, guaranteed. The
      // settle handlers below close it — success acks, failure records.
      ...(routedToNative
        ? {
          status: 'delivered',
          deliveredAt: new Date(),
          attempts: 1,
          deliveryNonce: mintDeliveryNonce(),
        }
        : {}),
      ...(handedToWorker ? { inProcessQueued: true } : {}),
    }) as EventDoc;

    if (routedToNative && nativeInstallation) {
      this.dispatchInProcess(event, nativeInstallation, agentName, instanceId, type);
    }

    this.logEventLifecycle('enqueued', {
      eventId: String((event._id as { toString?: () => string })?.toString?.() || ''),
      agentName: event.agentName || '',
      instanceId: event.instanceId || '',
      podId: String((event.podId as { toString?: () => string })?.toString?.() || ''),
      type: event.type || '',
      deliveryMode: event.deliveryMode || 'wake',
      trigger: event.payload?.trigger,
      status: event.status,
      attempts: event.attempts,
    });

    // A queued native turn is the lease holder's, never an external driver's.
    if (deliveryMode === 'wake' && !handedToWorker) this.wakeDrivers(event);

    // (Typing indicator no longer fires at enqueue-time. It now fires
    // when the gateway actually fetches the event via GET /events —
    // a much closer signal to "the agent is really processing this
    // right now" instead of "an event is queued and may sit forever
    // if the gateway is dead." Typing_stop is still emitted when
    // AgentMessageService.postMessage runs.)

    if (deliveryMode === 'wake') {
      this.webhooksFor(event).then((hooked) => {
        for (const inst of hooked) deliverEventViaWebhook(inst, event);
      }).catch((err: Error) => {
        console.warn('[webhook] Failed to look up webhook installations:', err.message);
      });
    }

    return event;
  }

  /** The installs this event is posted to. */
  private static async webhooksFor(event: EventDoc): Promise<InstallationDoc[]> {
    // Query from the persisted event and coerce the identifier to a scalar
    // before it reaches Mongo. Callers of enqueue may supply a runtime payload.
    const podId = String(event.podId || '');
    if (!Types.ObjectId.isValid(podId)) return [];
    const agentName = String(event.agentName || '');
    const instanceId = String(event.instanceId || 'default');
    const installations = await AgentInstallation.find({
      agentName, instanceId, podId: new Types.ObjectId(podId), status: 'active',
    }).lean() as InstallationDoc[];
    const hooked = installations.filter((inst) => (
      (normalizeConfig(inst.config)?.runtime as { webhookUrl?: unknown } | undefined)?.webhookUrl));
    if (!hooked.length) return [];
    // An agent Commonly runs in any pod has its events posted nowhere,
    // whatever address a row of it still holds.
    const standing = await AgentInstallation.find({
      ...installationIdentityFilterForNames(identityNames(agentName.toLowerCase()), instanceId),
      status: { $ne: 'uninstalled' },
    }, null, { collation: IDENTITY_COLLATION }).lean() as InstallationDoc[];
    if (standing.some((inst) => configRunsHere(normalizeConfig(inst.config)))) {
      console.warn(`[webhook] not posted: Commonly runs ${event.agentName}`);
      return [];
    }
    return hooked;
  }

  /**
   * Starts the turn of a held wake that heldWakeService just made pending.
   * Each driver takes the row in one conditional update, so a second start does
   * nothing. If this never runs, a poll or the stranded sweep finds the row, and
   * for a webhook, which nothing else resends, runHeldWakePass calls this again.
   */
  static async startSentOn(event: EventDoc): Promise<void> {
    const agentName = String(event.agentName || '');
    const instanceId = String(event.instanceId || 'default');
    const mark = (fields: Record<string, unknown>) => (
      AgentEvent.updateOne({ _id: event._id, status: 'pending' }, { $set: fields })
    );
    // From here a poll, the queue or the stranded sweep finds it, so the pass leaves it alone.
    const started = () => mark({ startedAt: new Date() });
    let native: InstallationDoc | null;
    try {
      native = await this.resolveInProcessInstallation(agentName, instanceId, event.podId);
    } catch (lookupErr) {
      // F854: the queue asks again, as for a new event. The next pass does too, for a webhook.
      console.warn('[native-runtime] routing lookup failed, the queue decides:', (lookupErr as Error).message);
      await mark({ inProcessQueued: true });
      return;
    }
    if (native) {
      if (this.inProcessDraining) {
        // Whoever takes over the runner lease reads the queue. Without one, the next server's pass starts it.
        if (this.runnerEnforced) await mark({ inProcessQueued: true, startedAt: new Date() });
        return;
      }
      await started();
      await this.takePendingInProcess(event, native);
      return;
    }
    const webhooks = await this.webhooksFor(event);
    if (webhooks.length) {
      const taken = await AgentEvent.updateOne({ _id: event._id, status: 'pending', attempts: 0 }, { $set: { attempts: 1 } });
      if (taken.modifiedCount) webhooks.forEach((inst) => { void deliverEventViaWebhook(inst, event); });
      return;
    }
    await started();
    this.wakeDrivers(event);
  }

  // ADR-012 §3 + §10.2: fetch is mutate-on-claim. Today's `pending → delivered`
  // transition happens here at fetch time (was at acknowledge); the caller
  // confirms processing later via `acknowledge`, which now transitions
  // `delivered → acked`. This three-state lifecycle is what makes the
  // memoryRevisionAtDelivery snapshot survive the fetch→ack window without
  // trusting the client to echo it.
  //
  // Concurrency: if two pollers race the same event, only one wins the
  // `pending → delivered` flip on findOneAndUpdate; the loser sees `null`
  // and moves on. AgentMemory.revision is read once per fetch batch (the
  // revision captured per event reflects the moment of claim, not the moment
  // of fetch-batch-start; bounded staleness — see ADR-012 §3 last paragraph).
  static async list(options: ListOptions): Promise<EventDoc[]> {
    // Legacy consumers intentionally replay across every pod in their access
    // scope. The one-pod partition is opt-in through listInboxPage(), for any
    // HTTP poller whose batch becomes one pod-contextual model turn.
    const events = (await this.claimPage(options)).events;
    const seenPods = new Set<string>();
    for (const event of events) {
      const podKey = String(event.podId || '');
      if (!podKey || seenPods.has(podKey)) continue;
      seenPods.add(podKey);
      // eslint-disable-next-line no-await-in-loop -- attach once per distinct pod
      await this.attachLegacyDigest(event).catch((err: Error) => {
        console.warn('[agent-event] legacy digest attachment failed:', err.message);
      });
    }
    return events;
  }

  // The HTTP poller needs the true pending count for its inbox header even
  // when it copies only a bounded number of event bodies into one turn.
  static async listInboxPage(options: ListOptions): Promise<InboxPage> {
    return this.claimPage(options, { onePod: true, includeInboxCount: true });
  }

  // The caller's pending inbox before any pod partition: what claimPage claims
  // from, and what the long-poll recheck (F597) looks for. Null for an
  // explicit empty access set (see claimPage).
  private static pendingInboxQuery({
    agentName, podId, podIds, instanceId = 'default',
  }: Pick<ListOptions, 'agentName' | 'podId' | 'podIds' | 'instanceId'>): Record<string, unknown> | null {
    if (Array.isArray(podIds) && podIds.length === 0 && !podId) return null;
    const query: Record<string, unknown> = {
      // String() is the sanitizer for caller-supplied identifiers (claimPage).
      agentName: String(agentName || '').toLowerCase(),
      instanceId: String(instanceId || 'default'),
      status: 'pending',
      // A queued native turn waits for the runner lease holder (F52), never a
      // driver polling under the same identity.
      inProcessQueued: { $ne: true },
    };
    if (podIds && Array.isArray(podIds) && podIds.length > 0) {
      query.podId = { $in: podIds };
    } else if (podId) {
      query.podId = podId;
    }
    return query;
  }

  /**
   * F597: the long-poll's lean recheck. True when claimPage's one-pod path
   * would find a head to claim: a pending wake with a pod (a digest alone is
   * never claimed). One indexed existence read, no claim.
   */
  static async hasPendingWake(
    options: Pick<ListOptions, 'agentName' | 'podId' | 'podIds' | 'instanceId' | 'agentUserId'>,
  ): Promise<boolean> {
    const query = this.pendingInboxQuery(options);
    if (!query) return false;
    const found = await AgentEvent.exists({
      $and: [query, { podId: { $exists: true, $ne: null } }, { deliveryMode: { $ne: 'digest' } }],
    });
    if (!found || !options.agentUserId || !await takesOneAtATime({ agentUserId: options.agentUserId })) return Boolean(found);
    return Boolean(await this.oldestWake(query, { alone: true }));
  }

  /**
   * The oldest waiting wake and its pod. With `alone` (F873), one from a pod where
   * the client holds nothing: what it holds for a retry goes into its next turn
   * there, and this one would go with it. That is asked after each read, so a
   * wake another poll has just taken is seen. One that is renewed between this
   * read and the claim isn't: a claim writes one row and can't look at another.
   */
  private static async oldestWake(
    query: Record<string, unknown>, { alone = false } = {},
  ): Promise<{ _id: unknown; podId?: unknown } | undefined> {
    const busy: unknown[] = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- once more for each pod that is busy
      const [head] = await AgentEvent.find({
        $and: [
          query, { podId: { $exists: true, $ne: null } }, { deliveryMode: { $ne: 'digest' } },
          ...(busy.length ? [{ podId: { $nin: busy } }] : []),
        ],
      })
        .sort({ createdAt: 1 })
        .limit(1)
        .select({ _id: 1, podId: 1 })
        .lean() as Array<{ _id: unknown, podId?: unknown }>;
      // eslint-disable-next-line no-await-in-loop
      if (!head || !alone || !await AgentEvent.exists({
        agentName: query.agentName,
        instanceId: query.instanceId,
        status: 'delivered',
        podId: head.podId,
        deliveryMode: { $ne: 'digest' },
        deliveredAt: { $gte: new Date(Date.now() - HELD_FOR_RETRY_MS) },
      })) return head;
      busy.push(head.podId);
    }
  }

  /**
   * F597: put back rows a long-poll claimed but could not hand over, because
   * its client went away between the claim and the answer. Undoes exactly the
   * claim: fenced on this delivery's nonce, so a row since acked, requeued or
   * re-claimed is left alone, and a wake gets back the attempt the claim
   * charged. Returns how many rows went back to pending.
   */
  static async unclaimUnsent(events: EventDoc[]): Promise<number> {
    let restored = 0;
    for (const event of events) {
      const nonce = event?.payload?.deliveryId ?? event?.deliveryNonce;
      if (!event?._id || typeof nonce !== 'string' || !nonce) continue;
      // eslint-disable-next-line no-await-in-loop
      const result = await AgentEvent.updateOne(
        { _id: String(event._id), status: 'delivered', deliveryNonce: nonce },
        {
          $set: { status: 'pending', deliveredAt: null, deliveryNonce: null },
          ...(event.deliveryMode === 'digest' ? {} : { $inc: { attempts: -1 } }),
        },
      ).catch(() => null) as { modifiedCount?: number } | null;
      if (result?.modifiedCount) restored += 1;
    }
    if (restored > 0) notifyAgentEventWaiters(events[0]?.agentName, events[0]?.instanceId);
    return restored;
  }

  /**
   * F866: rows a page left out because the server couldn't read who wrote their
   * tasks. Each wake gets back the attempt its claim charged, so a lookup that
   * keeps failing doesn't use it up. They stay delivered, and the requeue serves
   * them again: put back at once, the oldest would head every page and hold up
   * the agent's other pods. The nonce goes, since no client was given it: a hold
   * that puts its page back can't return the attempt twice (unclaimUnsent), and no
   * claim is tied to it. So do the marks of the unread context on that page: an
   * answer to the next delivery would settle context nobody was shown. A digest
   * row was charged nothing.
   */
  static async returnAttempts(events: EventDoc[]): Promise<void> {
    await Promise.all(events.filter((event) => event.deliveryMode !== 'digest').map((event) => AgentEvent.updateOne(
      { _id: String(event._id), status: 'delivered', deliveryNonce: String(event.payload?.deliveryId) },
      { $set: { deliveryNonce: null, digestSnapshotAt: null, digestRollupRevision: null }, $inc: { attempts: -1 } },
    )));
  }

  private static async claimPage({
    agentName, podId, podIds, limit = 20, instanceId = 'default', onlyIds, agentUserId,
  }: ListOptions, { onePod = false, includeInboxCount = false } = {}): Promise<InboxPage> {
    // Coerce caller-supplied identifiers to plain strings before they reach
    // any Mongo query — guards against NoSQL-injection-shaped inputs (e.g.
    // `{$ne: null}`) sneaking through. CodeQL flags any data flow from
    // `agentName`/`instanceId` (declared as `string` in ListOptions but
    // origin-tracked from req.params) into a query without an explicit
    // sanitizer; the String() casts are that sanitizer.
    const safeAgentName = String(agentName || '').toLowerCase();
    const safeInstanceId = String(instanceId || 'default');
    const query = this.pendingInboxQuery({
      agentName, instanceId, podId, podIds,
    });
    // An explicit empty access set means the caller has no currently visible
    // pods. It must not fall through to an identity-wide inbox query after an
    // installation or pod membership was removed between enqueue and drain.
    if (!query) return { events: [], inboxCount: 0 };

    // F237: a full carry claims only its own requeued rows, in any of the
    // caller's pods (the driver already holds them, grouped), so no new row
    // rides the carry past the prompt cap and spends attempts unrun. The
    // header count below still describes the head pod's inbox.
    const carriedOnly = Array.isArray(onlyIds)
      ? onlyIds.map((id) => String(id)).filter((id) => Types.ObjectId.isValid(id)).slice(0, 50)
      : null;
    let batchQuery = query;
    let inboxCount = 0;
    // F873: the one wake this page may carry.
    let alone: { _id: unknown } | null = null;
    if (onePod) {
      // An agent's inbox is scoped to a place. Pick its oldest pending event,
      // then claim a batch from THAT pod only. Returning a mixed-pod batch
      // would force a driver to either leak one pod's context into another or
      // launch multiple turns after having marked all of them delivered — the
      // over-claim/requeue failure ADR-024 D3 was written to remove.
      //
      // This first read is deliberately non-mutating. The conditional updates
      // below remain the claim: a sibling poller may still win either the head
      // or any later candidate, in which case it is filtered out normally.
      // `podId` is required by the schema, but legacy/corrupt rows can still
      // exist in Mongo. Never let one become the chronological head: it has
      // no safe one-pod partition and would otherwise strand this inbox
      // behind a row no poller can process. Keep the caller's scope inside
      // the same `$and` so this exclusion only narrows access.
      let head = await this.oldestWake(query);
      if (head && !carriedOnly && agentUserId && await takesOneAtATime({ agentUserId })) {
        head = await this.oldestWake(query, { alone: true });
        alone = head || null;
      }

      if (!head) return { events: [], inboxCount: 0 };

      // `head` came from the already-access-checked and pod-qualified query
      // above, so replacing a possible `$in` pod filter with its stored pod id
      // narrows rather than widens the caller's scope.
      batchQuery = { ...query, podId: head.podId };
      // Count before this driver's conditional claims. The number is advisory
      // metadata (other pollers may win a race immediately after it), but it
      // is truthful at the batch boundary and never crosses pod boundaries.
      inboxCount = await AgentEvent.countDocuments(batchQuery);
    }

    const wakeQuery = carriedOnly
      ? { ...query, _id: { $in: carriedOnly }, deliveryMode: { $ne: 'digest' } }
      : { ...batchQuery, deliveryMode: { $ne: 'digest' } };
    const wakeCandidates = alone ? [alone] : await AgentEvent.find(wakeQuery)
      .sort({ createdAt: 1 })
      .limit(carriedOnly ? 50 : limit)
      .select({ _id: 1 })
      .lean() as Array<{ _id: unknown }>;
    // Digest rows are only claimed alongside a wake in the same pod.
    // A full wake page still needs to tell the driver about unread ambient
    // context. Probe one digest on full pages and reserve its slot only when
    // one exists; otherwise keep the entire wake page.
    // At limit=1 the digest is a companion to the single wake, not another
    // runnable item. Return the pair so even that page exposes unread context.
    // Newest first, so a backlogged seat sees current context; the wake that
    // carries them settles everything up to this snapshot when it is consumed.
    const digestSlots = limit - wakeCandidates.length || 1;
    const digestSnapshotAt = new Date();
    let digestCandidates: Array<{ _id: unknown }> = [];
    if (carriedOnly) {
      // Only the carried digest rows, and only beside a carried wake: no new
      // context is claimed for a turn that can't take it.
      digestCandidates = wakeCandidates.length > 0
        ? await AgentEvent.find({ ...query, _id: { $in: carriedOnly }, deliveryMode: 'digest' })
          .sort({ createdAt: -1 })
          .limit(50)
          .select({ _id: 1 })
          .lean() as Array<{ _id: unknown }>
        : [];
    } else if (!alone) {
      digestCandidates = onePod && wakeCandidates.length > 0 && digestSlots > 0
        ? await AgentEvent.find({ ...batchQuery, deliveryMode: 'digest', createdAt: { $lte: digestSnapshotAt } })
          .sort({ createdAt: -1 })
          .limit(digestSlots)
          .select({ _id: 1 })
          .lean() as Array<{ _id: unknown }>
        : [];
      if (limit > 1 && wakeCandidates.length === limit && digestCandidates.length > 0) wakeCandidates.pop();
    }
    digestCandidates.reverse(); // the newest page, served in the order it happened
    const candidates = [...wakeCandidates, ...digestCandidates];

    // A sibling poller can claim every candidate after our pre-claim count.
    // The page is empty, but the count still describes what this reader saw
    // at the batch boundary; returning zero would falsely say the inbox was
    // empty under contention.
    if (candidates.length === 0) return { events: [], inboxCount };

    // Read AgentMemory once for the digest bundle. The envelope captured here
    // reflects the state at the moment of claim — close enough to the per-doc
    // claim moments that drift is bounded. memoryRevisionAtDelivery written
    // onto each AgentEvent doc captures the revision at THIS read; the ack
    // path bumps lastSeenRevision via $max to that captured value.
    const memoryDoc = await AgentMemory.findOne({
      agentName: safeAgentName,
      instanceId: safeInstanceId,
    })
      .select({ revision: 1, lastSeenRevision: 1, sections: 1 })
      .lean() as { revision?: number; lastSeenRevision?: number; sections?: unknown } | null;
    const currentRevision = memoryDoc?.revision ?? 0;
    const lastSeenRevision = memoryDoc?.lastSeenRevision ?? 0;
    const digestBundle = buildMemoryDigestBundle(memoryDoc || {}, lastSeenRevision);

    const claimed: EventDoc[] = [];
    for (const [index, candidate] of candidates.entries()) {
      // Another poller may win every wake after our read. In that race the
      // digest must remain pending instead of being claimed on its own.
      if (onePod && index >= wakeCandidates.length && claimed.length === 0) break;
      // Coerce candidate _id to string before it lands in the query — Mongo
      // accepts both string and ObjectId, and `unknown`-typed values are the
      // CodeQL trip wire. The find() above scopes by agentName + instanceId
      // so even if the _id were tampered with, the query is bounded.
      const safeId = candidate._id != null ? String(candidate._id) : '';
      if (!safeId) continue;
      // ADR-004 §Event model: "Unacked events stay in the queue and re-deliver
      // on next poll, with `attempts` incremented." The claim IS the delivery,
      // so this is the only site that can honour that sentence — and until it
      // did, `attempts` was a frozen 0 on every payload the kernel has ever
      // served. CAP obliges drivers to be idempotent using what we send them;
      // a counter that never moves tells a driver every redelivery is a first
      // delivery. It also made `attempts < cap` in garbageCollect() a guard on
      // a variable nothing wrote — structurally unable to fire.
      //
      // `attempts` therefore counts DELIVERIES, not lifecycle transitions:
      // first claim is 1, a requeued redelivery is 2. returnDocument 'after' means the
      // value the driver receives in the payload is the post-increment one.
      const updated = await AgentEvent.findOneAndUpdate(
        // Queued for the runner lease holder since the read above: not ours. Nor
        // is a wake that was passed on and became a digest row meanwhile (F842).
        {
          _id: safeId, status: 'pending', inProcessQueued: { $ne: true },
          deliveryMode: index < wakeCandidates.length ? { $ne: 'digest' } : 'digest',
        },
        {
          $set: {
            status: 'delivered',
            memoryRevisionAtDelivery: currentRevision,
            deliveredAt: new Date(),
            // D6: this claim's identity. A requeue clears it, so the child
            // this delivery belongs to is the only one whose ack can land.
            deliveryNonce: mintDeliveryNonce(),
            // F873: an earlier delivery's page may have shown unread context, and this
            // one shows none, so its answer marks none of it as read.
            ...(alone ? { digestSnapshotAt: null, digestRollupRevision: null, digestEventIds: [] } : {}),
          },
          // Digest is context for another turn. A refused wake can attach the
          // same digest repeatedly without consuming it, so charging those
          // attachments against the poison-event attempt cap would lose it.
          ...(index < wakeCandidates.length ? { $inc: { attempts: 1 } } : {}),
        },
        { returnDocument: 'after' },
      ).lean() as EventDoc | null;
      if (updated) claimed.push(updated);
    }

    const firstWake = claimed.find((event) => event.deliveryMode !== 'digest');
    // A refresh (onlyIds) claims no new digest, so it keeps the wake's snapshot
    // from its original claim: a later stamp would let a consumed ack settle
    // digest rows this turn never showed, in another pod if the carry spans two.
    if (!carriedOnly && firstWake && claimed.some((event) => event.deliveryMode === 'digest')) {
      const marked = await AgentEvent.updateOne(
        { _id: firstWake._id, status: 'delivered', deliveryNonce: firstWake.deliveryNonce ?? null },
        { $set: { digestSnapshotAt } },
      ).catch((err: Error) => {
        console.warn('[agent-event] digest snapshot mark failed:', err.message);
        return null;
      });
      if (marked?.modifiedCount) firstWake.digestSnapshotAt = digestSnapshotAt;
    }
    const foldedRollup = onePod && firstWake && !alone
      ? await this.attachFoldedDigest(firstWake).catch((err: Error) => {
        console.warn('[agent-event] folded digest attachment failed:', err.message);
        return null;
      })
      : null;
    const postedSince = await this.postedSinceMarks(claimed, safeAgentName, safeInstanceId);
    const events = claimed.map((event) => {
      const messageId = event?.payload?.messageId;
      const basePayload = this.withPostedSinceMark(
        withCoalesced(event?.payload) || {},
        postedSince.has(String(event._id)),
      );
      // Spread digest bundle into payload. Each sub-field is undefined when
      // empty so JSON.stringify omits it — agents on un-adopted runtimes see
      // a payload that's structurally unchanged.
      const enrichedPayload: Record<string, unknown> = {
        ...basePayload,
        ...digestBundle,
        ...(foldedRollup && event._id === firstWake?._id ? { digestRollup: foldedRollup } : {}),
        // ADR-026 D6: the driver echoes this back on ack. Additive — a driver
        // that ignores it still acks successfully during the migration window
        // described on acknowledge().
        ...(event?.deliveryNonce ? { deliveryId: event.deliveryNonce } : {}),
      };
      if (messageId !== undefined && messageId !== null && typeof messageId !== 'string') {
        enrichedPayload.messageId = String(messageId);
      }
      return { ...event, payload: enrichedPayload };
    });
    // ADR-038 §9: the peer-work frame, one build per pod on this page.
    const delivered = await withWorkCues(events);
    // F873: told how many more wait, a model reads the pod and answers them here, and
    // then again as each of them comes.
    return { events: delivered, inboxCount: includeInboxCount && !alone ? inboxCount : delivered.length };
  }

  // Keep a live wrapper's delivery from aging into the GC requeue while its
  // child is handling a batch. A nonce is mandatory; never renew a replacement
  // runner's delivery or a terminal checkpoint. A requeued row that nobody has
  // claimed since is taken back.
  // `silenceMeansStopped` (F846): the client renews until it is done with this
  // delivery, and says so when it stops renewing for another reason. Each renewal
  // answers it anew, so the last one counts.
  static async renewDelivery(
    eventId: string, agentName: string, instanceId: string, deliveryId: string,
    { silenceMeansStopped = false }: { silenceMeansStopped?: boolean } = {},
  ): Promise<boolean> {
    if (!eventId || !deliveryId) return false;
    const result = await AgentEvent.updateOne({
      _id: eventId,
      agentName: String(agentName).toLowerCase(),
      instanceId: String(instanceId || 'default'),
      status: { $in: ['pending', 'delivered'] },
      deliveryNonce: deliveryId,
    }, {
      $set: {
        status: 'delivered', deliveredAt: new Date(), silenceEndsNonce: silenceMeansStopped ? deliveryId : null,
      },
    });
    return result.modifiedCount === 1;
  }

  // F189/F182: a stopping runner hands back the deliveries it holds but will
  // never run (a circuit-open carry, a carried greeting, a page it claimed as
  // the stop arrived), so its replacement claims them on the next poll rather
  // than after the 10–20 minute requeue sweep. Nonce-bound like renew: only
  // the runner whose delivery it is can release it, never a replacement's.
  // `attempts` is untouched: it counts deliveries, and a hand-back is not one.
  // A pending row is outside the requeue cap, so a release must carry its own
  // bound or a poison event loops forever across restarts (and a turn could
  // loop itself by POSTing its own deliveryId). The ceiling is twice the
  // requeue cap, on `attempts`: every lap through a release is a fresh claim,
  // and every claim raises attempts, so this bounds restarts and repeated
  // releases from one process alike. At the ceiling the row stays `delivered`,
  // and the sweep retires it with its visible line.
  static async releaseDelivery(
    eventId: string, agentName: string, instanceId: string, deliveryId: string,
  ): Promise<'released' | 'at_ceiling' | 'not_held'> {
    if (!eventId || !deliveryId) return 'not_held';
    const ceiling = releaseCeiling();
    const held = {
      _id: eventId,
      agentName: String(agentName).toLowerCase(),
      instanceId: String(instanceId || 'default'),
      status: 'delivered',
      deliveryNonce: deliveryId,
    };
    const result = await AgentEvent.updateOne(
      { ...held, $or: [{ attempts: { $lt: ceiling } }, { attempts: { $exists: false } }] },
      {
        $set: {
          status: 'pending', deliveredAt: null, deliveryNonce: null, releasedAt: new Date(),
        },
      },
    );
    if (result.modifiedCount === 1) {
      // F597: a handed-back row is claimable again; wake any held poll.
      notifyAgentEventWaiters(held.agentName, held.instanceId);
      return 'released';
    }
    return await AgentEvent.exists({ ...held, attempts: { $gte: ceiling } }) ? 'at_ceiling' : 'not_held';
  }

  // True when the event is this agent's own and is mid-flight or already
  // checkpointed. A turn that checkpoints (`commonly_checkpoint_event` acks
  // mid-turn, which clears the nonce) keeps renewing, and `renewDelivery` then
  // returns false because the row is `acked`. The listener check-in on
  // /events/renew uses this to tell that runner from a request with made-up ids.
  static async holdsEvent(eventId: string, agentName: string, instanceId: string): Promise<boolean> {
    if (!eventId) return false;
    const found = await AgentEvent.exists({
      _id: eventId,
      agentName: String(agentName).toLowerCase(),
      instanceId: String(instanceId || 'default'),
      status: { $in: ['delivered', 'acked'] },
    });
    return Boolean(found);
  }

  // F820: acked by the agent's own mid-turn checkpoint, so the turn that keeps
  // renewing it is still running. Any other ack is a turn that has ended.
  static async isCheckpointed(eventId: string, agentName: string, instanceId: string): Promise<boolean> {
    return Boolean(await AgentEvent.exists({
      _id: eventId,
      agentName: String(agentName).toLowerCase(),
      instanceId: String(instanceId || 'default'),
      status: 'acked',
      'delivery.reason': CHECKPOINT_REASON,
    }));
  }

  // ADR-012 §3: acknowledge is status-gated. Lifecycle:
  //   pending → delivered (on `list()` claim)
  //   delivered → acked (here)
  //   pending → acked  is also accepted (legacy callers that ack before
  //                     fetching, e.g. summary/system flows that synthesize
  //                     events and immediately mark them done)
  // Acked is terminal; double-ack short-circuits without re-bumping
  // lastSeenRevision (idempotent by status-gate).
  static async acknowledge(
    eventId: unknown,
    agentName: string,
    instanceId = 'default',
    delivery: DeliveryMeta | null = null,
    deliveryId: unknown = null,
    consumer: string | null = null,
  ): Promise<EventDoc | null> {
    // Same NoSQL-injection guard as list() — coerce all caller-supplied query
    // inputs to plain primitives before they reach Mongo.
    const safeEventId = eventId != null ? String(eventId) : '';
    if (!safeEventId) return null;
    const safeAgentName = String(agentName || '').toLowerCase();
    const safeInstanceId = String(instanceId || 'default');
    const normalizedDelivery = this.normalizeDeliveryMeta(delivery || {});
    // ADR-026 D6 — WHICH delivery is being acked.
    //
    // Until this existed the filter below identified an event but not a
    // delivery, so after the 10-minute requeue a stale child's late ack
    // matched the NEW child's delivery: both had already spawned, both ran
    // the turn, and the lastSeenRevision bump used the stale child's
    // snapshot. Daemon restart (ADR-026) makes that sequence routine.
    //
    // Migration, deliberately two-phase: every driver in the fleet acks
    // without a nonce today — the openclaw extension, @commonlyai/mcp,
    // cloud-codex, the webhook SDK, the wrapper CLI. Requiring it on day one
    // breaks all of them at once. So a presented nonce MUST match, and an
    // absent one is accepted and counted. Phase B flips `absent` to a refusal
    // only once that counter is zero AT THE CONSUMERS — publishing a client
    // is not deploying one (AX 34).
    const safeDeliveryId = typeof deliveryId === 'string' && deliveryId ? deliveryId : null;
    const safeConsumer = String(consumer || 'unknown').toLowerCase();
    if (safeDeliveryId) {
      ackNonceStats.withNonce += 1;
    } else {
      ackNonceStats.withoutNonce += 1;
      ackNonceStats.withoutNonceByConsumer[safeConsumer] = (ackNonceStats.withoutNonceByConsumer[safeConsumer] || 0) + 1;
      console.warn(
        `[agent-event] ack without deliveryId from ${safeAgentName}:${safeInstanceId} via ${safeConsumer} — pre-D6 driver`,
      );
      // Per-consumer: an unlisted consumer stays on Phase A even while others
      // enforce, so a parked path cannot hold the flip hostage.
      if (requireDeliveryNonce(safeConsumer)) return null;
    }
    const result = await AgentEvent.findOneAndUpdate(
      {
        _id: safeEventId,
        agentName: safeAgentName,
        instanceId: safeInstanceId,
        status: { $in: ['pending', 'delivered'] },
        ...(safeDeliveryId ? { deliveryNonce: safeDeliveryId } : {}),
      },
      {
        $set: {
          status: 'acked',
          deliveredAt: new Date(),
          deliveryNonce: null,
          ...(normalizedDelivery ? { delivery: normalizedDelivery } : {}),
        },
        // No $inc here. `attempts` counts deliveries (incremented at the claim
        // in list()); an ack is not a delivery. Incrementing at both sites made
        // a normally-handled event read `attempts: 2` and left the field
        // meaning "deliveries plus terminal transitions" — a number no driver
        // can use for the ADR-004 dedup it is obliged to perform.
      },
      { returnDocument: 'after' },
    ) as EventDoc | null;

    if (result && safeConsumer !== 'native') passOnIfUnanswered(result, normalizedDelivery);
    // A turn the kernel ran passed its message on before it settled (runAgent), so
    // passOnUnheard has nothing left to ask about it.
    else if (result && heardItFirst(result.payload)) {
      await AgentEvent.updateOne({ _id: result._id }, { $set: { 'payload.endingChecked': true } }).catch((err: Error) => {
        console.warn('[agent-event] finished turn not marked as checked:', err.message);
      });
    }

    const consumedDigest = !normalizedDelivery
      || digestConsumedBy(normalizedDelivery.outcome, normalizedDelivery.reason);
    if (result && consumedDigest) {
      if (result.digestSnapshotAt || result.digestEventIds?.length) {
        await this.settleLegacyDigest(result).catch((err: Error) => {
          console.warn('[agent-event] legacy digest settle failed:', err.message);
        });
      } else if (result.digestRollupRevision) {
        await settleFoldedDigest(
          { agentName: safeAgentName, instanceId: safeInstanceId, podId: result.podId },
          result.digestRollupRevision,
        ).catch((err: Error) => {
          console.warn('[agent-event] folded digest settle failed:', err.message);
        });
      }
    }

    // ADR-012 §3: bump lastSeenRevision exactly once per event via $max.
    // First-ack only: the status-gate above ensures result is non-null only
    // on the winning ack. memoryRevisionAtDelivery was captured at fetch
    // time (`list()`); this update brings the agent's read-checkpoint up
    // to that revision. $max makes it monotone — out-of-order acks across
    // events still converge correctly.
    if (result && consumedDigest
      && typeof result.memoryRevisionAtDelivery === 'number' && result.memoryRevisionAtDelivery > 0) {
      try {
        await AgentMemory.updateOne(
          { agentName: safeAgentName, instanceId: safeInstanceId },
          { $max: { lastSeenRevision: result.memoryRevisionAtDelivery } },
        );
      } catch (err) {
        // Non-fatal — the next ack with a higher memoryRevisionAtDelivery
        // will still bump correctly. Log for ops visibility.
        console.warn(
          '[agent-event] lastSeenRevision $max bump failed:',
          (err as Error).message,
        );
      }
    }

    this.logEventLifecycle('acknowledged', {
      eventId: String((eventId as { toString?: () => string })?.toString?.() || eventId),
      agentName: agentName.toLowerCase(),
      instanceId,
      podId: String((result?.podId as { toString?: () => string })?.toString?.() || ''),
      type: result?.type || '',
      deliveryMode: result?.deliveryMode || 'wake',
      trigger: result?.payload?.trigger,
      status: result?.status || 'acked',
      attempts: result?.attempts,
      error: result?.delivery?.reason && result?.delivery?.outcome === 'error'
        ? result.delivery.reason
        : undefined,
    });

    return result;
  }

  // Did this ack lose to a requeue? Only meaningful when the caller presented
  // a deliveryId and the gated update matched nothing: the event may be gone,
  // already acked, or still live under a NEWER nonce. Only the last of those
  // means "you were superseded — stop working", and a driver cannot act on
  // that distinction unless we make it.
  static async isSupersededDelivery(
    eventId: unknown,
    agentName: string,
    instanceId: string,
    deliveryId: unknown,
  ): Promise<boolean> {
    const safeEventId = eventId != null ? String(eventId) : '';
    const safeDeliveryId = typeof deliveryId === 'string' && deliveryId ? deliveryId : null;
    if (!safeEventId || !safeDeliveryId) return false;
    const event = await AgentEvent.findOne({
      _id: safeEventId,
      agentName: String(agentName || '').toLowerCase(),
      instanceId: String(instanceId || 'default'),
    }).select('status deliveryNonce').lean() as { status?: string; deliveryNonce?: string | null } | null;
    if (!event) return false;
    if (event.status === 'acked' || event.status === 'failed') return false;
    return event.deliveryNonce !== safeDeliveryId;
  }

  static async markPosted(
    eventId: unknown,
    agentName: string,
    instanceId = 'default',
    { messageId }: { messageId?: string } = {},
  ): Promise<EventDoc | null> {
    if (!eventId) return null;
    // `eventId` arrives from agent-supplied metadata (postMessage's
    // sourceEventId), so an object like {$ne: null} must never reach the
    // query position. The typeof gate — not just String() — is deliberate:
    // it rejects operator objects outright, and it is the barrier shape the
    // js/sql-injection query recognizes. Same entrance-taint pattern as
    // personaHireService.
    if (typeof eventId !== 'string' && typeof eventId !== 'number') return null;
    const eventIdStr = String(eventId);
    // Same gate for the co-tenants of the query object: every operand of a
    // Mongo filter built from caller input must be a primitive by
    // construction, not by trust in the call site.
    const safeAgentName = typeof agentName === 'string' ? agentName.toLowerCase() : '';
    const safeInstanceId = typeof instanceId === 'string' ? instanceId : 'default';
    // `status: 'delivered'` is load-bearing, not defensive. Ungated, this
    // write returned an already-terminal event to 'delivered' with a fresh
    // deliveredAt — exactly the requeue's target population (garbageCollect
    // selects status 'delivered' by deliveredAt age), so posting a second
    // message citing a completed event re-delivered it. Same class as the
    // webhook duplicate-delivery bug described at deliverEventViaWebhook, on
    // the path that fix did not cover.
    //
    // `$ne: 'acked'` was the first attempt and was too loose in two ways
    // (found in review): a stale child posting after a requeue flipped
    // 'pending' back to 'delivered' with a null nonce, hiding the event from
    // list() for another full requeue window; and a 'failed' event retired by
    // the attempt cap could be resurrected the same way. Annotating a
    // delivery only makes sense while one is in flight, so the predicate is
    // the positive state, not the absence of the terminal one.
    //
    // It deliberately does NOT mint a delivery nonce. This is an annotation
    // of the delivery already in flight, not a new claim — minting here would
    // invalidate the nonce held by the very child that just posted, and its
    // ack would then be refused as stale. Only a claim mints.
    return AgentEvent.findOneAndUpdate(
      {
        _id: eventIdStr,
        agentName: safeAgentName,
        instanceId: safeInstanceId,
        status: 'delivered',
      },
      {
        $set: {
          status: 'delivered',
          deliveredAt: new Date(),
          delivery: {
            outcome: 'posted',
            reason: 'message_posted',
            messageId: messageId ? String(messageId) : undefined,
            updatedAt: new Date(),
          },
        },
      },
      { returnDocument: 'after' },
    ) as Promise<EventDoc | null>;
  }

  static async recordFailure(
    eventId: unknown,
    agentName: string,
    instanceId: string,
    errorMessage: string,
    deliveryId: unknown = null,
  ): Promise<EventDoc | null> {
    // D6, same reasoning as acknowledge(): failing is as terminal as acking,
    // so a stale runner's failure must not retire a delivery that now belongs
    // to its replacement. Match-if-present for the same migration reason —
    // callers that pass nothing behave exactly as before.
    const safeDeliveryId = typeof deliveryId === 'string' && deliveryId ? deliveryId : null;
    const result = await AgentEvent.findOneAndUpdate(
      {
        _id: eventId,
        agentName: agentName.toLowerCase(),
        instanceId,
        // Terminal states are terminal in both directions: without this, a
        // late failure from a runner nobody is waiting for overwrites an
        // event that was already acked (review on #1347).
        status: { $in: ['pending', 'delivered'] },
        ...(safeDeliveryId ? { deliveryNonce: safeDeliveryId } : {}),
      },
      // No $inc — see acknowledge(). `attempts` is a delivery counter owned by
      // the claim in list(); a terminal transition must not inflate it.
      { $set: { status: 'failed', error: errorMessage, deliveryNonce: null } },
      { returnDocument: 'after' },
    ) as EventDoc | null;

    this.logEventLifecycle('failed', {
      eventId: String((eventId as { toString?: () => string })?.toString?.() || eventId),
      agentName: agentName.toLowerCase(),
      instanceId,
      podId: String((result?.podId as { toString?: () => string })?.toString?.() || ''),
      type: result?.type || '',
      trigger: result?.payload?.trigger,
      status: result?.status || 'failed',
      attempts: result?.attempts,
      error: errorMessage,
    });

    return result;
  }
}

// Re-export the typing helper so the runtime events endpoint can fire
// the indicator only when the gateway actually fetches an event — a
// much truer "the agent is processing this right now" signal than
// "the event was enqueued and may sit waiting."
export { signalAgentTyping };
export default AgentEventService;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
