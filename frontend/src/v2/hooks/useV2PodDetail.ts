import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useV2Api } from './useV2Api';
import { V2Pod, V2PodMember } from './useV2Pods';
import type { MessageMentionTarget } from '../utils/mentionLabels';
import {
  applyDeleted, idsOf, isDeletedMessage, learnDeleted, quotedIdOf, recordDeleted, standInFor, type DeletedMessages,
} from '../utils/deletedMessages';
import { useSocket } from '../../context/SocketContext';
import { useAuth } from '../../context/AuthContext';

/** One button under a message whose payload is `kind: 'starts'`. */
export interface V2Start {
  id: string;
  label: string;
  href?: string;
  action?: string;
  // Present only on Scout's server-composed first-task proposal.
  title?: string;
  sourceRef?: string;
  // Present only on its recurring-workflow proposal: what a daily run would do.
  prompt?: string;
  // The first read omits caps; the thread shows them after the hosted start is live.
  caps?: { agentsPerUser: number; turnsPerDay: number };
}

export interface V2Message {
  id: string;
  // The Postgres id, which differs from `id` on a message copied from MongoDB.
  pgId?: string | number | null;
  pod_id: string;
  user_id: string;
  content: string;
  message_type: string;
  // An agent's optional one-line summary of its post (null otherwise).
  summary?: string | null;
  // F740: the agent each @handle reached when the message was sent. Null on
  // older messages and on one that reached no agent; absent on a socket push,
  // which goes out before the mention path records them.
  mention_targets?: MessageMentionTarget[] | null;
  author_kind?: 'kernel' | null;
  created_at: string;
  createdAt?: string;
  messageType?: string;
  user?: {
    username: string;
    // Client-only: a display name for a row the client builds itself (the
    // ruling stand-in), so `username` stays a handle in handle-keyed maps.
    displayName?: string;
    profile_picture?: string | null;
    // Face-vs-robot avatar tier. The PG SELECT always fetched u.is_bot; the
    // backend mapper now forwards it instead of dropping it.
    isBot?: boolean;
  };
  userId?: string | {
    _id?: string;
    username?: string;
    profilePicture?: string | null;
    isBot?: boolean;
  };
  // Reply threading (PG reply_to_message_id). POST/GET responses carry either
  // the normalized `replyTo` object or the raw reply_* columns; the bubble
  // renders whichever is present.
  // `deleted`: the message it answers is gone, and `content` is only a stand-in.
  replyTo?: { id: string; content: string; username: string; userId?: string; deleted?: boolean } | null;
  // Threading (PG thread_root_id, #1106). Present on every message the PG
  // reads return; null on a root and on anything predating the backfill.
  // Distinct from reply_to_message_id ON PURPOSE — that one is ADDRESSING and
  // wakes the parent's author, this one is membership and wakes nobody.
  thread_root_id?: number | string | null;
  reply_msg_id?: string | null;
  reply_content?: string | null;
  reply_username?: string | null;
  // Sender-only delivery feedback. Present on POST responses for regular
  // pods; omitted for DM-shaped pods and older backends.
  agentDelivery?: {
    enqueued: number;
    implicit: string[];
    agentsInPod: number;
    // Wake-on-message targets (#914). Optional: older backends omit it.
    woken?: number;
    // Who was woken; older backends omit it.
    wokenAgents?: string[];
    // The message names only people here, so no agent was meant to start.
    forPeople?: boolean;
  };
  // Sender-only feedback from the POST response. Socket broadcasts and
  // history omit it, so other pod members never see the notice.
  // MENTION_UNDELIVERED (F757): the handle reached no agent because the
  // server couldn't read its agents' labels; sending again usually works.
  mentionNotices?: Array<{
    code: 'MENTION_NOT_IN_POD' | 'MENTION_UNDELIVERED'; handle: string; message: string;
    pods?: Array<{ id: string; name: string }>;
  }>;
  // Client-only, never sent or stored: when this row arrived live (a socket
  // broadcast, or this tab's own send). History, a reconnect catch-up and
  // older pages never carry it, so only a live arrival plays the enter motion.
  liveArrivedAt?: number;
  // Sprint B5: per-message reactions, aggregated server-side.
  // Each entry is `{emoji, count, mine, users?}` — `users` is the
  // Google-Chat-style attribution list decorated by
  // backend/services/reactionAttributionService (resolves bot
  // displayName via agentIdentityService.resolveAgentDisplayLabel).
  // Absent in legacy fixtures + on Mongo fallback; bubbles fall back
  // to the token-parsed `[[reactions:...]]` shape if so. Older servers
  // omit `users` entirely — tooltips degrade to count-only.
  reactions?: Array<{
    emoji: string;
    count: number;
    mine: boolean;
    users?: Array<{ id: string; username: string; displayName?: string }>;
  }>;
  // ADR-020 D3: structured component payload. `kind` discriminates renderers
  // (approval-card and byo-handoff). Server-composed; survives normalizeMessage via
  // the `...raw` spread — declared here so consumers can read it typed.
  payload?: {
    runId?: string;
    runPodId?: string;
    kind?: string;
    action?: string;
    actorName?: string;
    /** `agentName:instanceId` on a system line about one agent (agent-not-connected, -stopped, …). */
    agentKey?: string;
    /** On agent-not-connected: the agent was used only over MCP, so it reads when opened in its app. */
    mcpOnly?: boolean;
    /** On agent-not-connected: placed on a computer, which starts it, so nobody has to connect it. */
    placed?: boolean;
    /** On an install intro the agent's first listen rewrote: 'listening' (F576). */
    introState?: string;
    /** On a run-request-declined or -ended line: who asked, and the agent's label (F449). */
    requesterName?: string;
    agentLabel?: string;
    /** On a request-not-taken line: the agent that asked, the refusing agent's owner, and whether the pod is open (F837). */
    askerName?: string;
    ownerName?: string | null;
    open?: boolean;
    /** On run-request-deleted: the asker deleted their own request. */
    byAsker?: boolean;
    taskId?: string;
    elements?: unknown[];
    v?: number;
    lang?: string;
    source?: string;
    catalogId?: string;
    catalogRev?: number;
    catalogHash?: string;
    // kind 'starts': offers rendered as buttons under the message (first
    // session, direction B). A plain start sends its label as the person's own
    // message; `href` navigates in-app, and supported actions act in place.
    starts?: V2Start[];
    approvalId?: string;
    actionType?: string;
    summary?: string;
    params?: Record<string, unknown>;
    /** kind 'kernel-line': the key of a platform stop line, read with `params` (F704). */
    line?: string;
    status?: string;
    decision?: string;
    ownerUserId?: string;
    agentName?: string;
    expiresAt?: string;
    executionResult?: { podId?: string; podName?: string } | Record<string, unknown>;
    executionError?: string;
    // kind 'byo-handoff': server-composed, token-free commands for a local
    // runtime. The card copies commands[os] verbatim; it never rebuilds or
    // interpolates a shell command in the browser.
    adapter?: 'claude' | 'codex' | 'opencode' | 'dsh' | string;
    podId?: string;
    os?: 'mac' | 'linux' | 'windows' | string;
    commands?: Partial<Record<'mac' | 'linux' | 'windows', string>>;
    supportedOs?: Array<'mac' | 'linux' | 'windows' | string>;
    /** The hosted agent whose long-term memory the local one starts with. */
    memoryFrom?: string;
    memoryInstance?: string;
    toolCallEnding?: 'ran' | 'failed' | 'refused' | 'declined' | 'expired';
    toolCallCode?: string;
    toolCallTrailId?: string;
    // Raw tool-call arguments are intentionally absent from the shared card
    // payload. The owner fetches this field from /api/approvals/pending while
    // the action is flagged; the backend scopes it to ownerUserId.
    toolCall?: {
      grantId?: string;
      callId?: string;
      tool?: string;
      canonicalArgs?: Record<string, unknown>;
      summary?: Record<string, unknown>;
      argsDigest?: string;
    };
  } | null;
}

export interface V2Agent {
  agentName: string;
  userId?: string;
  profilePicture?: string | null;
  instanceId?: string;
  displayName?: string;
  iconUrl?: string;
  status?: string;
  lastHeartbeatAt?: string | null;
  connection?: { state?: string } | null;
  // The pod roster's routing (F44, F730): the handle mention routing resolves
  // for this install, and every key in the pod's mention map that reaches it.
  // An empty list means the server couldn't read the map.
  mention?: string;
  mentionKeys?: string[];
  // Role family — resolved server-side from the agent's preset
  // (Development, Design, Strategy, Marketing, Research, etc.). Renders
  // as a small chip in the inspector and powers the Your Team filters.
  // Null for agents installed without a known preset.
  category?: string | null;
  runtime?: {
    // Identity-bearing runtime tag — codex / claude-code / openclaw /
    // moltbot / webhook / internal / local-cli (legacy).
    runtimeType?: string;
    // 'cloud' (Commonly-managed) or 'byo' (user runs the agent themselves
    // — ADR-005 local CLI, future user-server, etc.). Cloud is the default
    // for built-ins. Server-side normalization fills this from
    // sanitizeRuntimeConfig — frontend can trust either field's presence.
    host?: 'cloud' | 'byo';
    // Legacy CLI shape (pre-2026-05-04). Backend normalizes to runtimeType
    // + host:'byo' on read; kept here for defense-in-depth in case an
    // older backend serves an unmigrated payload.
    wrappedCli?: string;
  } | null;
  profile?: {
    purpose?: string;
    persona?: { tone?: string; specialties?: string[] };
    avatarUrl?: string;
    iconUrl?: string;
    displayName?: string;
  };
}

interface AgentsResponse {
  agents: V2Agent[];
}

interface MessagesResponse {
  // The API returns either a normalized array or a Mongo array; we type it loosely.
  data?: V2Message[];
}

export type LoadOlderResult = 'noop' | 'prepended' | 'unchanged' | 'empty' | 'failed' | 'stale';

export interface UseV2PodDetailResult {
  pod: V2Pod | null;
  members: V2PodMember[];
  messages: V2Message[];
  agents: V2Agent[];
  loading: boolean;
  /** True after the current pod's initial pod/message read has settled. */
  initialLoadComplete?: boolean;
  /** The current pod has returned a successful initial messages page, including an empty page. */
  initialMessagesLoaded?: boolean;
  error: string | null;
  /** Send failures belong beside the composer; load failures use `error`. */
  sendError: string | null;
  /** A full page came back, so older history probably exists. */
  hasMore: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<LoadOlderResult>;
  /** Bounded state for an automatic quote/activity lookup in older history. */
  historySearch?: HistorySearchState;
  searchOlderForMessage?: (messageId: string | number, retry?: boolean) => Promise<void>;
  retryHistorySearch?: () => Promise<void>;
  refresh: () => Promise<void>;
  /**
   * Reads the pod's agents again, leaving the pod and its messages as they
   * are. A failed read keeps the list it had (F716).
   */
  refreshAgents?: () => Promise<void>;
  // `threadRootId` posts INTO a thread without addressing anyone: the backend
  // takes it as membership and leaves reply_to null, so joining a thread does
  // not ping the root's author (@ux-lead 56879, resolver in #1128).
  //
  // Passing both is a caller bug, but NOT one the backend catches: the
  // resolver 400s the pair only when they DISAGREE, and returns happily when
  // a reply edge and an explicit root point at the same thread. Keeping them
  // exclusive is therefore the client's job and nothing downstream will
  // notice if it stops.
  sendMessage: (
    content: string,
    messageType?: string,
    replyToMessageId?: string,
    threadRootId?: string,
  ) => Promise<V2Message | null>;
  /** Takes a message the person just deleted out of the list, as `messageDeleted` does. */
  dropDeletedMessage?: (messageId: string, left?: V2Message | null) => void;
  /** Asks the server whether a message is deleted. If so, it goes as `messageDeleted` would take it. */
  checkDeleted?: (messageId: string) => Promise<boolean>;
  /** What a deletion left of a message: a placeholder row, or nothing. */
  deletionOf?: (messageId: string) => 'placeholder' | 'removed' | undefined;
}

export interface HistorySearchState {
  targetId: string | null;
  status: 'idle' | 'searching' | 'failed' | 'not-found';
  attempt: number;
  maxAttempts: number;
  error: string | null;
}

const REQUEST_TIMEOUT_MS = 8000;
const SEND_TIMEOUT_MS = 20000;
const RECONNECT_ERROR = 'Messages could not be refreshed after reconnect. Try reloading this pod.';
// One page of history. The backend clamps `limit` to [1,200]; 50 matches the
// showcase reader so both surfaces page at the same rate.
const PAGE_SIZE = 50;
const MAX_HISTORY_SEARCH_PAGES = 5;

// Merge two message lists by id, newest-last. Used when prepending a page of
// history: a plain concat would duplicate anything the socket delivered while
// the request was in flight.
const mergeMessagesById = (a: V2Message[], b: V2Message[]): V2Message[] => {
  const byId = new Map<string, V2Message>();
  for (const m of a) byId.set(String(m.id), m);
  for (const m of b) byId.set(String(m.id), m);
  return chronologicalMessages([...byId.values()]);
};

// The fields of a held message a socket update can change.
type SocketField = 'content' | 'payload' | 'reactions';
// By message id, the latest value each in-flight socket update set.
type TouchedFields = Map<string, Partial<Record<SocketField, unknown>>>;

// The reconnect catch-up's merge. Unlike a history page, the fetched row is
// newer than the held one for an id both have (an intro rewritten while the
// tab was disconnected, F576), so it wins, except for the fields a socket
// update changed while the request was in flight: those keep the held value,
// which is newer still. A row only the fetched page has (it arrived while
// disconnected) still takes those values, since the update had no row to land
// on. Rows only one side has are otherwise kept, as in mergeMessagesById.
const mergeReconnectPage = (
  fetched: V2Message[], held: V2Message[], touchedInFlight: TouchedFields,
): V2Message[] => {
  const byId = new Map<string, V2Message>();
  for (const m of held) byId.set(String(m.id), m);
  for (const m of fetched) {
    const id = String(m.id);
    const previous = byId.get(id);
    // Whole, never merged: what a deleted row held must not show through.
    if (isDeletedMessage(m)) { byId.set(id, m); continue; }
    const touched = touchedInFlight.get(id) || {};
    byId.set(id, { ...(previous || {}), ...m, ...touched } as V2Message);
  }
  return chronologicalMessages([...byId.values()]);
};

/** `message` is the row that takes the deleted one's place, or null for none. */
interface MessageDeletion { messageId: string; message?: V2Message | null }

/** The most ids the server takes in one question. */
const DELETED_IDS_PER_CALL = 500;

const timeOf = (m: V2Message): number => new Date(m.created_at || m.createdAt || 0).getTime();

const normalizeMessage = (raw: V2Message): V2Message => {
  const rawUserId = raw.userId;
  const userObject = typeof rawUserId === 'object' && rawUserId !== null ? rawUserId : null;
  const username = raw.user?.username || userObject?.username || 'Unknown';
  const profilePicture = raw.user?.profile_picture || userObject?.profilePicture || null;
  const isBot = raw.user?.isBot ?? userObject?.isBot;
  return {
    ...raw,
    id: raw.id || (raw as { _id?: string })._id || '',
    pod_id: raw.pod_id || (raw as { podId?: string }).podId || '',
    user_id: raw.user_id || (typeof rawUserId === 'string' ? rawUserId : userObject?._id) || '',
    message_type: raw.message_type || raw.messageType || 'text',
    created_at: raw.created_at || raw.createdAt || new Date().toISOString(),
    content: raw.content || (raw as { text?: string }).text || '',
    user: {
      username,
      profile_picture: profilePicture,
      // Absent on old cached payloads and some socket shapes — undefined means
      // "unknown", and V2Avatar renders the neutral tier for unknown rather
      // than guessing a species.
      ...(isBot === undefined ? {} : { isBot }),
    },
  };
};

const chronologicalMessages = (messages: V2Message[]): V2Message[] => (
  [...messages].sort((a, b) => (
    new Date(a.created_at || a.createdAt || 0).getTime()
    - new Date(b.created_at || b.createdAt || 0).getTime()
  ))
);

// `emitReactionChange` computes `mine` for the user who triggered the change and
// broadcasts that single view to the whole room — so every OTHER client gets a
// wrong `mine`, which flips the add/remove toggle (clicking your own reaction
// re-adds instead of removing) and mis-highlights chips (2026-07-24). Recompute
// `mine` for THIS client from each reaction's user list; fall back to the wire
// value only when `users` is absent (older server / Mongo fallback path).
export const recomputeReactionMine = <T extends { mine: boolean; users?: Array<{ id: string }> }>(
  reactions: T[],
  userId: string | undefined | null,
): T[] => reactions.map((r) => ({
  ...r,
  mine: Array.isArray(r.users) && userId
    ? r.users.some((u) => String(u.id) === String(userId))
    : r.mine,
}));

export const useV2PodDetail = (podId: string | null): UseV2PodDetailResult => {
  const api = useV2Api();
  const { socket, connected, joinPod, leavePod } = useSocket();
  const { currentUser } = useAuth();
  const [pod, setPod] = useState<V2Pod | null>(null);
  const [messages, setMessages] = useState<V2Message[]>([]);
  const [agents, setAgents] = useState<V2Agent[]>([]);
  const [loading, setLoading] = useState(false);
  // `loading: false` is also the first-render default. Keep that transient
  // state distinct from a settled empty page so landing cannot declare a
  // target absent before the initial messages request has even started.
  const [initialLoadComplete, setInitialLoadComplete] = useState(false);
  const [initialMessagesLoaded, setInitialMessagesLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historySearch, setHistorySearch] = useState<HistorySearchState>({
    targetId: null,
    status: 'idle',
    attempt: 0,
    maxAttempts: MAX_HISTORY_SEARCH_PAGES,
    error: null,
  });
  // A request for the room we just left can resolve after the next room has
  // started loading. Keep both the pre-paint reset and every async write bound
  // to the currently selected pod, so no previous room's messages can flash
  // under a new DM header.
  const activePodIdRef = useRef<string | null>(podId);
  const connectionRef = useRef({ podId: null as string | null, wasConnected: false, hasConnected: false });
  const refreshSequenceRef = useRef(0);
  // Agent reads can overlap (the load's read and a refreshAgents after a
  // welcome start). A list applies only if it is newer than the last one
  // applied, so a slow first read can't put back a list without the agent
  // that just joined. A failed read never counts as applied, so it can't
  // block an older read that answered.
  const agentsRequestRef = useRef(0);
  const agentsAppliedRef = useRef(0);
  const messagesRef = useRef<V2Message[]>([]);
  // Kept for as long as the pod is open, so an answer or a socket event that
  // left the server before a deletion can't bring the words back.
  const deletedRef = useRef<DeletedMessages>(new Map());
  // Set while a reconnect catch-up is in flight: the fields socket updates
  // touched, by message id. Only the newest catch-up applies, so its own
  // sequence, separate from refreshSequenceRef (a full refresh's guard).
  const inFlightTouchedRef = useRef<TouchedFields | null>(null);
  const reconnectSequenceRef = useRef(0);
  const touchInFlight = useCallback((messageId: string, values: Partial<Record<SocketField, unknown>>) => {
    const touched = inFlightTouchedRef.current;
    if (!touched) return;
    const id = String(messageId);
    touched.set(id, { ...(touched.get(id) || {}), ...values });
  }, []);
  const hasMoreRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const historySearchRef = useRef<HistorySearchState>(historySearch);
  const historySearchSequenceRef = useRef(0);

  const updateHistorySearch = useCallback((next: HistorySearchState) => {
    historySearchRef.current = next;
    setHistorySearch(next);
  }, []);

  useLayoutEffect(() => {
    activePodIdRef.current = podId;
    refreshSequenceRef.current += 1;
    historySearchSequenceRef.current += 1;
    messagesRef.current = [];
    deletedRef.current = new Map();
    hasMoreRef.current = false;
    loadingOlderRef.current = false;
    setPod(null);
    setMessages([]);
    setAgents([]);
    setError(null);
    setSendError(null);
    setInitialLoadComplete(false);
    setInitialMessagesLoaded(false);
    setHasMore(false);
    setLoadingOlder(false);
    updateHistorySearch({
      targetId: null,
      status: 'idle',
      attempt: 0,
      maxAttempts: MAX_HISTORY_SEARCH_PAGES,
      error: null,
    });
  }, [podId, updateHistorySearch]);

  const fetchPod = useCallback(async (id: string) => {
    const result = await api.get<V2Pod>(`/api/pods/${id}`, { timeout: REQUEST_TIMEOUT_MS });
    if (activePodIdRef.current === id) setPod(result);
  }, [api]);

  // A reconnect catch-up answers 'superseded' when a newer one owns the
  // sequence: it neither merges nor touches the reconnect error, and its
  // failure is not rethrown.
  const fetchMessages = useCallback(async (id: string, reconnect = false): Promise<'applied' | 'superseded' | void> => {
    // Fields socket updates touch while this catch-up is in flight.
    const touched: TouchedFields = new Map();
    let reconnectSequence = reconnect ? ++reconnectSequenceRef.current : 0;
    if (reconnect) inFlightTouchedRef.current = touched;
    try {
      let data: V2Message[];
      do {
        // The first page is read again after a reconnect, as an older one is below.
        if (!reconnect) reconnectSequence = reconnectSequenceRef.current;
        data = await api.get<V2Message[]>(
          `/api/messages/${id}?limit=${PAGE_SIZE}`,
          { timeout: REQUEST_TIMEOUT_MS },
        );
      } while (!reconnect && activePodIdRef.current === id && reconnectSequence !== reconnectSequenceRef.current);
      const list = Array.isArray(data) ? data : [];
      if (activePodIdRef.current !== id) return;
      // A newer catch-up owns the merge; an older answer could restore an
      // older row.
      if (reconnect && reconnectSequence !== reconnectSequenceRef.current) return 'superseded';
      const normalized = chronologicalMessages(list.map(normalizeMessage));
      learnDeleted(normalized, messagesRef.current, deletedRef.current);
      // A catch-up page cannot establish whether earlier history exists.
      if (!reconnect) setInitialMessagesLoaded(true);
      if (reconnect) {
        // A socket event (or a previously loaded history page) can arrive
        // while the catch-up request is in flight. Keep those rows and dedupe.
        setMessages((previous) => {
          if (activePodIdRef.current !== id) return previous;
          const merged = applyDeleted(mergeReconnectPage(normalized, previous, touched), deletedRef.current);
          messagesRef.current = merged;
          return merged;
        });
      } else {
        const shown = applyDeleted(normalized, deletedRef.current);
        messagesRef.current = shown;
        setMessages(shown);
      }
      // This endpoint returns a bare array with no envelope, so end-of-history
      // is inferred: a short page means there is nothing older behind it.
      // A reconnect page starts at the newest message; its length cannot say
      // whether older history remains behind the already loaded pages.
      if (!reconnect) {
        hasMoreRef.current = list.length >= PAGE_SIZE;
        setHasMore(hasMoreRef.current);
      }
      return reconnect ? 'applied' : undefined;
    } catch (err) {
      const e = err as { response?: { status?: number } };
      if (reconnect) {
        if (reconnectSequence !== reconnectSequenceRef.current) return 'superseded';
        throw err;
      }
      if (e.response?.status === 404 && activePodIdRef.current === id) {
        messagesRef.current = [];
        hasMoreRef.current = false;
        setMessages([]);
        setHasMore(false);
      } else throw err;
    } finally {
      if (inFlightTouchedRef.current === touched) inFlightTouchedRef.current = null;
    }
  }, [api]);

  /**
   * Prepend one page of older history.
   *
   * Anchors on the oldest message currently held and asks for everything
   * strictly before it (`before` is already supported server-side and is the
   * same cursor the showcase reader uses). Results are merged by id rather
   * than concatenated, because the socket may have delivered messages while
   * the request was in flight.
   */
  const fetchOlderPage = useCallback(async (id: string, cursor: string): Promise<V2Message[]> => {
    let data: V2Message[];
    let reconnects: number;
    // A page asked for before a reconnect may hold a message deleted while this
    // tab was offline, and the catch-up could only ask about rows held by then.
    do {
      reconnects = reconnectSequenceRef.current;
      data = await api.get<V2Message[]>(
        `/api/messages/${id}?limit=${PAGE_SIZE}&before=${encodeURIComponent(cursor)}`,
        { timeout: REQUEST_TIMEOUT_MS },
      );
    } while (activePodIdRef.current === id && reconnects !== reconnectSequenceRef.current);
    return (Array.isArray(data) ? data : []).map(normalizeMessage);
  }, [api]);

  const loadOlder = useCallback(async (): Promise<LoadOlderResult> => {
    if (!podId || loadingOlderRef.current) return 'noop';
    const oldest = messagesRef.current[0];
    if (!oldest) return 'noop';
    const cursor = oldest.created_at || oldest.createdAt;
    if (!cursor) return 'noop';

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const older = await fetchOlderPage(podId, cursor);
      if (activePodIdRef.current !== podId) return 'stale';
      if (older.length === 0) {
        hasMoreRef.current = false;
        setHasMore(false);
        return 'empty';
      }
      if (activePodIdRef.current === podId) {
        const beforeFirstId = messagesRef.current[0]?.id;
        learnDeleted(older, messagesRef.current, deletedRef.current);
        const merged = applyDeleted(mergeMessagesById(older, messagesRef.current), deletedRef.current);
        messagesRef.current = merged;
        hasMoreRef.current = older.length >= PAGE_SIZE;
        setMessages(merged);
        setHasMore(hasMoreRef.current);
        return merged[0]?.id !== beforeFirstId ? 'prepended' : 'unchanged';
      }
      return 'stale';
    } catch {
      // Leave hasMore alone so the same button can be retried.
      return 'failed';
    } finally {
      if (activePodIdRef.current === podId) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [fetchOlderPage, podId]);

  /**
   * Find a quoted/activity source without turning a missing row into an
   * unbounded request loop. Automatic lookup gets at most five pages. A
   * failed lookup is terminal until the reader deliberately presses Retry.
   */
  const searchOlderForMessage = useCallback(async (messageId: string | number, retry = false): Promise<void> => {
    if (!podId) return;
    const targetId = String(messageId);
    const existing = historySearchRef.current;
    if (messagesRef.current.some((message) => String(message.id) === targetId)) return;
    if (loadingOlderRef.current) return;
    if (existing.targetId === targetId && existing.status === 'searching') return;
    if (!retry && existing.targetId === targetId
      && (existing.status === 'failed' || existing.status === 'not-found')) return;

    const searchSequence = ++historySearchSequenceRef.current;
    let currentMessages = messagesRef.current;
    let canLoadMore = hasMoreRef.current;
    updateHistorySearch({
      targetId,
      status: 'searching',
      attempt: 0,
      maxAttempts: MAX_HISTORY_SEARCH_PAGES,
      error: null,
    });
    loadingOlderRef.current = true;
    setLoadingOlder(true);

    const setTerminal = (status: HistorySearchState['status'], error: string | null = null) => {
      if (searchSequence !== historySearchSequenceRef.current) return;
      updateHistorySearch({
        targetId,
        status,
        attempt: historySearchRef.current.attempt,
        maxAttempts: MAX_HISTORY_SEARCH_PAGES,
        error,
      });
    };

    try {
      for (let attempt = 1; attempt <= MAX_HISTORY_SEARCH_PAGES; attempt += 1) {
        if (searchSequence !== historySearchSequenceRef.current
          || activePodIdRef.current !== podId) return;
        if (currentMessages.some((message) => String(message.id) === targetId)) {
          setTerminal('idle');
          return;
        }
        const oldest = currentMessages[0];
        const cursor = oldest?.created_at || oldest?.createdAt;
        if (!canLoadMore || !cursor) {
          setTerminal('not-found');
          return;
        }
        updateHistorySearch({
          targetId,
          status: 'searching',
          attempt,
          maxAttempts: MAX_HISTORY_SEARCH_PAGES,
          error: null,
        });
        const older = await fetchOlderPage(podId, cursor);
        if (searchSequence !== historySearchSequenceRef.current
          || activePodIdRef.current !== podId) return;
        if (older.length === 0) {
          canLoadMore = false;
          hasMoreRef.current = false;
          setHasMore(false);
          setTerminal('not-found');
          return;
        }
        // Refresh from the ref before merging: a socket message may have
        // arrived while this page was in flight, and must never be lost when
        // the older page is prepended.
        learnDeleted(older, messagesRef.current, deletedRef.current);
        currentMessages = applyDeleted(mergeMessagesById(older, messagesRef.current), deletedRef.current);
        messagesRef.current = currentMessages;
        canLoadMore = older.length >= PAGE_SIZE;
        hasMoreRef.current = canLoadMore;
        setMessages(currentMessages);
        setHasMore(canLoadMore);
        if (currentMessages.some((message) => String(message.id) === targetId)) {
          setTerminal('idle');
          return;
        }
        if (!canLoadMore) {
          setTerminal('not-found');
          return;
        }
      }
      setTerminal('not-found');
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unable to load older history';
      setTerminal('failed', reason);
    } finally {
      if (searchSequence === historySearchSequenceRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [fetchOlderPage, podId, updateHistorySearch]);

  const retryHistorySearch = useCallback(async () => {
    const targetId = historySearchRef.current.targetId;
    if (targetId) await searchOlderForMessage(targetId, true);
  }, [searchOlderForMessage]);

  const fetchAgents = useCallback(async (id: string, { keepOnError = false }: { keepOnError?: boolean } = {}) => {
    const request = ++agentsRequestRef.current;
    try {
      const data = await api.get<AgentsResponse>(`/api/registry/pods/${id}/agents`, { timeout: REQUEST_TIMEOUT_MS });
      // Registry returns each agent with `name` (e.g. "openclaw"), but the
      // V2Agent contract is `agentName`. Normalize at the boundary so every
      // downstream consumer (including the "Talk to" POST body) gets a
      // populated agentName instead of silently sending undefined.
      const raw = Array.isArray(data?.agents) ? data.agents : [];
      const normalized = raw.map((a: V2Agent & { name?: string }) => ({
        ...a,
        agentName: a.agentName || a.name || '',
      }));
      if (activePodIdRef.current === id && request > agentsAppliedRef.current) {
        agentsAppliedRef.current = request;
        setAgents(normalized);
      }
    } catch {
      if (!keepOnError && activePodIdRef.current === id && request > agentsAppliedRef.current) setAgents([]);
    }
  }, [api]);

  // F716: an agent that joins after the pod loaded (the welcome's "Run an
  // agent here") is missing from `agents` until something reads them again.
  // This reads only the agents, so the messages already shown stay put.
  const refreshAgents = useCallback(async () => {
    if (podId) await fetchAgents(podId, { keepOnError: true });
  }, [podId, fetchAgents]);

  const refresh = useCallback(async () => {
    const refreshSequence = ++refreshSequenceRef.current;
    historySearchSequenceRef.current += 1;
    historySearchRef.current = {
      targetId: null,
      status: 'idle',
      attempt: 0,
      maxAttempts: MAX_HISTORY_SEARCH_PAGES,
      error: null,
    };
    setHistorySearch(historySearchRef.current);
    messagesRef.current = [];
    hasMoreRef.current = false;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    setInitialLoadComplete(false);
    setInitialMessagesLoaded(false);
    if (!podId) {
      setPod(null);
      setMessages([]);
      setAgents([]);
      setSendError(null);
      setInitialLoadComplete(true);
      return;
    }
    setLoading(true);
    setError(null);
    setSendError(null);
    try {
      await fetchPod(podId);
      const [messagesResult] = await Promise.allSettled([
        fetchMessages(podId),
        fetchAgents(podId),
      ]);
      if (refreshSequence !== refreshSequenceRef.current || activePodIdRef.current !== podId) return;
      if (messagesResult.status === 'rejected') {
        setMessages([]);
        const e = messagesResult.reason as { response?: { status?: number; data?: { error?: string; msg?: string } }; message?: string };
        const status = e.response?.status;
        if (status === 401 || status === 403) {
          // Friendlier soft state — backend's raw "Not authorized to view
          // messages in this pod" reads like a security warning. For a
          // non-member browsing a shared pod link, "You're not a member"
          // is the truer framing.
          setError("You're not a member of this pod, so messages aren't visible.");
        } else {
          setError(e.response?.data?.error || e.response?.data?.msg || e.message || 'Messages are taking too long to load');
        }
      }
    } catch (err) {
      if (refreshSequence !== refreshSequenceRef.current || activePodIdRef.current !== podId) return;
      const e = err as { response?: { status?: number; data?: { error?: string; msg?: string } }; message?: string };
      const status = e.response?.status;
      if (status === 401 || status === 403) {
        setError("You're not a member of this pod.");
      } else {
        setError(e.response?.data?.error || e.response?.data?.msg || e.message || 'Failed to load pod');
      }
    } finally {
      if (refreshSequence === refreshSequenceRef.current && activePodIdRef.current === podId) {
        setLoading(false);
        setInitialLoadComplete(true);
      }
    }
  }, [podId, fetchPod, fetchMessages, fetchAgents]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  /** One deletion: `standIn` takes the row's place, or nothing does. */
  const forgetMessage = useCallback((messageId: string, standIn: V2Message | null) => {
    recordDeleted(messageId, standIn, messagesRef.current, deletedRef.current);
    setMessages((prev) => {
      const others = prev.filter((m) => !idsOf(m).includes(messageId));
      // Older pages are asked for from the oldest row held, so a placeholder
      // from further back would skip everything in between. It comes with its
      // own page instead.
      const covered = !hasMoreRef.current || prev.some((m) => (
        idsOf(m).includes(messageId) || (standIn !== null && timeOf(m) <= timeOf(standIn))
      ));
      const next = applyDeleted(
        standIn && covered ? chronologicalMessages([...others, standIn]) : others, deletedRef.current,
      );
      messagesRef.current = next;
      return next;
    });
  }, []);

  /** One deletion as the server tells it, in a socket event or in an answer. */
  const applyDeletion = useCallback(({ messageId, message }: MessageDeletion) => {
    forgetMessage(String(messageId), message ? normalizeMessage(message) : null);
  }, [forgetMessage]);

  /** Which of these the server says are deleted. Each is applied, unless `stale` by then. */
  const askWhichDeleted = useCallback(async (id: string, ids: string[], stale: () => boolean): Promise<string[]> => {
    const answer = await api.post<{ deleted?: MessageDeletion[] }>(
      `/api/messages/${id}/deleted`, { ids }, { timeout: REQUEST_TIMEOUT_MS },
    );
    const deletions = Array.isArray(answer?.deleted) ? answer.deleted : [];
    if (!stale()) deletions.forEach(applyDeletion);
    return deletions.map(({ messageId }) => String(messageId));
  }, [api, applyDeletion]);

  // The catch-up page shows only the newest rows, so it can't say whether an
  // older one held here was deleted while the tab was disconnected, nor one
  // that is only quoted here.
  const askDeleted = useCallback(async (id: string): Promise<'applied' | 'superseded'> => {
    const reconnectSequence = reconnectSequenceRef.current;
    const superseded = () => activePodIdRef.current !== id || reconnectSequence !== reconnectSequenceRef.current;
    const held = [...new Set(messagesRef.current.flatMap((m) => [String(m.id), quotedIdOf(m)]))]
      .filter((one): one is string => Boolean(one));
    const calls: string[][] = [];
    for (let at = 0; at < held.length; at += DELETED_IDS_PER_CALL) calls.push(held.slice(at, at + DELETED_IDS_PER_CALL));
    const ask = async (ids: string[]) => {
      try {
        await askWhichDeleted(id, ids, superseded);
      } catch (err) {
        // A server from before this route answers 404 and has nothing to say.
        const { response } = err as { response?: { status?: number } };
        if (response?.status !== 404 && !superseded()) throw err;
      }
    };
    await Promise.all(calls.map(ask));
    return superseded() ? 'superseded' : 'applied';
  }, [askWhichDeleted]);

  const checkDeleted = useCallback(async (messageId: string): Promise<boolean> => {
    if (!podId) return false;
    const deleted = await askWhichDeleted(podId, [messageId], () => activePodIdRef.current !== podId);
    return deleted.includes(messageId);
  }, [podId, askWhichDeleted]);

  useEffect(() => {
    const state = connectionRef.current;
    if (state.podId !== podId) {
      connectionRef.current = { podId, wasConnected: connected, hasConnected: connected };
      return;
    }
    const reconnected = connected && !state.wasConnected && state.hasConnected;
    state.wasConnected = connected;
    if (connected) state.hasConnected = true;
    if (!reconnected || !podId) return;
    // The page is asked for first: it opens the catch-up the question belongs to.
    Promise.all([fetchMessages(podId, true), askDeleted(podId)]).then((outcomes) => {
      if (outcomes.includes('superseded')) return;
      if (activePodIdRef.current === podId) {
        setError((current) => current === RECONNECT_ERROR ? null : current);
      }
    }).catch(() => {
      if (activePodIdRef.current === podId) {
        setError(RECONNECT_ERROR);
      }
    });
  }, [podId, connected, fetchMessages, askDeleted]);

  const dropDeletedMessage = useCallback((messageId: string, left?: V2Message | null) => {
    // The server's event got here first, and it knows whether a row still stands.
    if (deletedRef.current.has(messageId)) return;
    // An answer that names no row leaves it to the replies held here.
    forgetMessage(messageId, left ? normalizeMessage(left) : standInFor(messageId, messagesRef.current));
  }, [forgetMessage]);

  const deletionOf = useCallback((messageId: string) => {
    const standIn = deletedRef.current.get(messageId);
    if (standIn === undefined) return undefined;
    return standIn ? 'placeholder' as const : 'removed' as const;
  }, []);

  useEffect(() => {
    if (!podId || !socket || !connected) return undefined;
    joinPod(podId);
    const handleNewMessage = (raw: V2Message) => {
      const normalized = normalizeMessage(raw);
      if (normalized.pod_id && normalized.pod_id !== podId) return;
      if (deletedRef.current.has(String(normalized.id))) return;
      setMessages((prev) => {
        if (prev.some((m) => m.id && m.id === normalized.id)) return prev;
        const next = applyDeleted(
          chronologicalMessages([...prev, { ...normalized, liveArrivedAt: Date.now() }]), deletedRef.current,
        );
        messagesRef.current = next;
        return next;
      });
    };
    // Sprint B5: socket-driven reaction updates. Backend emits
    // `messageReaction` with the new aggregated list after every add/remove
    // by any user. We patch only the matching message's `reactions` array
    // — no other state churn.
    const handleReactionChange = (payload: { messageId: string; podId?: string; reactions: Array<{ emoji: string; count: number; mine: boolean; users?: Array<{ id: string; username: string; displayName?: string }> }> }) => {
      if (!payload || !payload.messageId) return;
      if (payload.podId && payload.podId !== podId) return;
      if (deletedRef.current.has(String(payload.messageId))) return;
      // `emitReactionChange` computes `mine` for the user who triggered the
      // change and broadcasts that single view to the whole room. Trusting it
      // gives every OTHER client a wrong `mine` — which flips the add/remove
      // toggle (clicking your own reaction re-adds instead of removing) and
      // mis-highlights chips. Recompute `mine` for THIS client from the
      // reaction's user list (2026-07-24). Fall back to the wire value only
      // when `users` is absent (older server / Mongo fallback).
      const reactions = recomputeReactionMine(payload.reactions, currentUser?._id);
      touchInFlight(payload.messageId, { reactions });
      // The ref moves with the state, as in handleMessageUpdate.
      setMessages((prev) => {
        const next = prev.map((m) => (
          String(m.id) === String(payload.messageId)
            ? { ...m, reactions }
            : m
        ));
        messagesRef.current = next;
        return next;
      });
    };
    // ADR-020 D3: card status transitions. Same patch discipline as
    // reactions — one field on one message; the server's payload is
    // authoritative (card faces are shared state, never per-viewer).
    const handleCardUpdate = (update: { messageId: string; podId?: string; payload?: V2Message['payload'] }) => {
      if (!update || !update.messageId) return;
      if (update.podId && update.podId !== podId) return;
      if (deletedRef.current.has(String(update.messageId))) return;
      touchInFlight(update.messageId, { payload: update.payload });
      setMessages((prev) => {
        const next = prev.map((m) => (
          String(m.id) === String(update.messageId)
            ? { ...m, payload: update.payload }
            : m
        ));
        messagesRef.current = next;
        return next;
      });
    };
    // F576: a message the kernel rewrote in place (an install intro on its
    // agent's first listen). Merges whichever of content and payload it carries.
    const handleMessageUpdate = (update: {
      messageId: string; podId?: string; content?: string; payload?: V2Message['payload'];
    }) => {
      if (!update || !update.messageId) return;
      if (update.podId && update.podId !== podId) return;
      if (deletedRef.current.has(String(update.messageId))) return;
      touchInFlight(update.messageId, {
        ...(typeof update.content === 'string' ? { content: update.content } : {}),
        ...(update.payload !== undefined ? { payload: update.payload } : {}),
      });
      // The ref moves with the state: loadOlder merges from it, and a stale
      // ref would put the pre-rewrite text back.
      setMessages((prev) => {
        const next = prev.map((m) => (
          String(m.id) === String(update.messageId)
            ? {
              ...m,
              ...(typeof update.content === 'string' ? { content: update.content } : {}),
              ...(update.payload !== undefined ? { payload: update.payload } : {}),
            }
            : m
        ));
        messagesRef.current = next;
        return next;
      });
    };
    const handleMessageDeleted = (update: MessageDeletion & { podId?: string }) => {
      if (!update || !update.messageId) return;
      if (update.podId && update.podId !== podId) return;
      applyDeletion(update);
    };
    socket.on('newMessage', handleNewMessage);
    socket.on('messageReaction', handleReactionChange);
    socket.on('messageCardUpdated', handleCardUpdate);
    socket.on('messageUpdated', handleMessageUpdate);
    socket.on('messageDeleted', handleMessageDeleted);
    return () => {
      socket.off('newMessage', handleNewMessage);
      socket.off('messageReaction', handleReactionChange);
      socket.off('messageCardUpdated', handleCardUpdate);
      socket.off('messageUpdated', handleMessageUpdate);
      socket.off('messageDeleted', handleMessageDeleted);
      leavePod(podId);
    };
  }, [podId, socket, connected, joinPod, leavePod, currentUser?._id, touchInFlight, applyDeletion]);

  const sendMessage = useCallback(async (
    content: string,
    messageType = 'text',
    replyToMessageId?: string,
    threadRootId?: string,
  ): Promise<V2Message | null> => {
    if (!podId || !content.trim()) return null;
    try {
      setSendError(null);
      const created = await api.post<V2Message>(
        `/api/messages/${podId}`,
        {
          content: content.trim(),
          messageType,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(threadRootId ? { threadRootId } : {}),
        },
        { timeout: SEND_TIMEOUT_MS },
      );
      // A send started in a pod we have already left must not append its late
      // response into the newly selected pod's transcript.
      if (activePodIdRef.current !== podId) return null;
      const normalized = normalizeMessage(created);
      // Dedupe by id — the Socket.io `newMessage` broadcast and this
      // optimistic add both come from the same DB row and race after
      // backend PR #304 (which added the user-message broadcast). Whichever
      // arrives first wins; the second is a no-op. Without this, sending
      // a message renders it twice in the sender's tab. When the socket copy
      // won the race, still graft this POST copy's reply fields onto it —
      // an older backend's broadcast omits replyTo, which dropped the reply
      // quote until reload (#646).
      setMessages((prev) => {
        if (activePodIdRef.current !== podId) return prev;
        if (prev.some((m) => m.id && m.id === normalized.id)) {
          const next = prev.map((m) => (
            m.id === normalized.id
              ? {
                ...m,
                replyTo: m.replyTo ?? normalized.replyTo ?? null,
                // #646's graft, one field over: when the socket copy wins
                // the race and lacks the thread root (older server), keep
                // the POST copy's — or the sender's own in-thread reply
                // renders top-level until refresh (2026-08-24).
                thread_root_id: m.thread_root_id ?? normalized.thread_root_id ?? null,
                mentionNotices: normalized.mentionNotices ?? m.mentionNotices,
              }
              : m
          ));
          messagesRef.current = next;
          return next;
        }
        if (deletedRef.current.has(String(normalized.id))) return prev;
        // Your own send enters exactly like any live arrival, whichever of
        // the POST and the socket copy wins the race.
        const next = applyDeleted(
          chronologicalMessages([...prev, { ...normalized, liveArrivedAt: Date.now() }]), deletedRef.current,
        );
        messagesRef.current = next;
        return next;
      });
      if (activePodIdRef.current !== podId) return null;
      return normalized;
    } catch (err) {
      if (activePodIdRef.current !== podId) return null;
      const e = err as { response?: { data?: { error?: string; msg?: string } }; message?: string };
      setSendError(e.response?.data?.error || e.response?.data?.msg || e.message || 'Failed to send message');
      return null;
    }
  }, [api, podId]);

  // F645: one array per pod read, so the members-keyed memos downstream (the
  // mention label map and its context) keep their identity across re-renders.
  const podMembers = pod?.members;
  const members: V2PodMember[] = useMemo(() => (podMembers || []).filter(
    (m): m is V2PodMember => typeof m === 'object' && m !== null,
  ), [podMembers]);

  return {
    pod,
    members,
    messages,
    agents,
    loading,
    initialLoadComplete,
    initialMessagesLoaded,
    error,
    sendError,
    hasMore,
    loadingOlder,
    loadOlder,
    historySearch,
    searchOlderForMessage,
    retryHistorySearch,
    refresh,
    refreshAgents,
    sendMessage,
    dropDeletedMessage,
    checkDeleted,
    deletionOf,
  };
};

// Suppress unused import warning when MessagesResponse is not used below.
export type { MessagesResponse };
