import React, {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ShellGlyph } from '../icons/glyphs';
import V2GetStarted from './V2GetStarted';
import V2Avatar from './V2Avatar';
import V2Hint from './V2Hint';
import V2CatchUpStrip from './V2CatchUpStrip';
import V2Composer from './V2Composer';
import {
  toHandBackView, type HandBackRecordWire, type V2DecisionCardData, type V2DecisionRuling, type V2HandBackView,
} from './V2DecisionCard';
import { MentionIdentityLabelsContext, MentionLabelsContext } from './V2MentionChip';
import {
  agentMentionValues, buildAgentDisplayNames, useMentionIdentityLabelMap, useMentionLabelMap,
} from '../utils/mentionLabels';
import V2ThreadMessages, { ASK_START_ID, V2ThreadHistoryStatus } from './V2ThreadMessages';
import { landOnMessage } from './V2MessageRow';
import V2ThreadStarter from './V2ThreadStarter';
import V2BringTeammate from './V2BringTeammate';
import V2GuestAskHint from './V2GuestAskHint';
import {
  clearInviteJoined, guestAskTarget, joinedByInviteHere, viewerHasPosted, type GuestAskCandidate,
} from '../utils/guestAskHint';
import {
  isSoloHumanPod, teammateInviteMoment, type TeammateInviteMomentResult, type TeammateMomentTask,
} from '../utils/teammateInviteMoment';
import {
  HistorySearchState,
  UseV2PodDetailResult,
  V2Start,
} from '../hooks/useV2PodDetail';
import { useCloseAgentRoom } from '../agentRoomClose';
import './V2CloseDm.css';
import { useV2Api } from '../hooks/useV2Api';
import { useDeleteMessage } from '../hooks/useDeleteMessage';
import V2DailySchedule, { ScheduleTarget } from './V2DailySchedule';
import { usePodReadPoint } from '../hooks/usePodReadPoint';
import { firstNewSinceId } from '../utils/newSince';
import { recordByoStepOnce } from '../utils/byoTelemetry';
import { useV2PodHeaderMeta } from '../hooks/useV2PodHeaderMeta';
import { useDocumentTitleText } from '../hooks/useDocumentTitle';
import { podTabName } from '../utils/podTabName';
import { runCommandForThisComputer } from '../utils/agentConnection';
import { harnessLabel } from '../utils/harnessCatalog';
import { UseV2PodsResult } from '../hooks/useV2Pods';
import { useSocket } from '../../context/SocketContext';
import { useAuth } from '../../context/AuthContext';
import { useTranslation } from 'react-i18next';
import type { V2InviteTab } from './V2InviteModal';

import { useV2ThreadState } from '../hooks/useV2ThreadState';
import { useV2ThreadMentions } from '../hooks/useV2ThreadMentions';
import { useWelcomeHostedStart, WELCOME_HOSTED_ACTION } from '../hooks/useWelcomeHostedStart';
import { isHostedStart, type WelcomePick } from '../utils/welcomePick';
import { isDefaultWorkspaceName } from '../utils/defaultWorkspacePod';
import { buildThreadView, freezeOrphanReplyIds } from '../utils/threadView';
import { DELETED_CONTENT, isDeletedMessage } from '../utils/deletedMessages';
import { agentKeyFor } from '../utils/agentKey';
import { runtimeChipLabel } from '../utils/runtimeChip';
import { localizeRelativeTime } from '../utils/localizeRelativeTime';
import {
  buildAgentUsername,
  isOpaqueInstanceToken,
  rawAgentName,
  normalizeAgentSegment,
  slugifyAgentHandle,
} from '../utils/threadAgentIdentity';
import { agentConnectLink, agentKeyOf } from '../utils/agentConnectLink';
import { addressDraftToPod, mentionHandleFor } from '../utils/agentMentionHandle';
import { trackUsage, trackUsageOnce } from '../utils/usageEvents';
import { noteOwnPost } from '../utils/ownPost';

// The connect start's label, as SCOUT_STARTS sends it (id connect-agent)
// (backend/config/native-agents/scout.ts). A click posts exactly this text.
const CONNECT_START_LABEL = 'Connect an agent I already use';
// How long a smooth follow may run before its scroll events count as the reader's.
const FOLLOW_SETTLE_MS = 1500;
// Room left above the "New since your last visit" divider when a pod opens on it.
const NEW_SINCE_TOP_GAP_PX = 12;

const AGENT_DELIVERY_HINT_KEY = 'v2.agentDeliveryHint';
// Same slot, different fact, so a pod can show both over a session: the hint
// above needs an agent to name, and this row exists precisely because there is
// none. Sharing one key would let either suppress the other.
const NO_AGENTS_HINT_KEY = 'v2.noAgentsHint';
const JUST_CREATED_POD_KEY = 'v2.justCreated';
const AGENT_INVITE_TAB: V2InviteTab = 'agent';
const PEOPLE_INVITE_TAB: V2InviteTab = 'people';
const SOLO_INVITE_SOURCE = 'solo-pod';
// A sent direct message is durable in the room, but it is not a reply. Give
// the person a clear, bounded wait state instead of leaving the composer to
// imply that the agent is working. Two minutes is long enough for a normal
// turn and short enough to make an unavailable seat visible.
const AGENT_REPLY_TIMEOUT_MS = 2 * 60 * 1000;

const STARTER_PROMPT_KEYS = [
  'podChat.starters.introduce',
  'podChat.starters.help',
  'podChat.starters.firstQuestion',
] as const;

// #891 surface 1 — per-agent reachability from /api/pods/:podId/agent-states.
// Only the states the kernel can derive HONESTLY for the agent's runtime
// class arrive here. Shared-pod mention affordances stay quiet for
// 'reachable'/'unknown'; a 1:1 room separately states returned uncertainty.
type AgentReachState = 'listening' | 'gone-dark' | 'never-connected' | 'reachable' | 'unknown';
interface AgentStateRow {
  agentName: string;
  instanceId: string;
  displayName?: string;
  state: AgentReachState;
  isOwner: boolean;
  /** Last time the agent's own runtime called in; null when it never has. */
  lastUsedAt?: string | null;
  /** A Commonly-hosted agent; absent from an older backend. */
  hosted?: boolean;
  fixCommand?: string;
  /** The pod Bring your own can connect this agent in; the server sets it only when Connect can work. */
  connectPodId?: string;
  /** Made on the page: no computer has its key, so the bare command can't start it. */
  noSavedKey?: boolean;
  /** A push webhook whose last delivery failed; absent from an older backend. */
  deliveryError?: { at: string; kind: 'http' | 'timeout' | 'network' | 'refused'; status?: number };
  /** F515: why a never-connected agent's first run stopped, as the code it reported. */
  listenReason?: { reason: string; harness: string | null };
  /** Never connected, but its key was used over MCP: it reads when opened in its app, never on a mention. */
  mcpOnly?: boolean;
  /** Placed on a computer, which starts it, so nobody has to connect it. Absent from an older backend. */
  placed?: boolean;
  /** Placed on a computer: the server refuses it a daily schedule. Absent from an older backend. */
  noSchedule?: boolean;
  /** ADR-038 (F657): where it's working, when its owner shares that with this pod; read by the inspector. */
  work?: unknown;
  /** F781: whose turns this viewer's ask spends; only on an agent someone else installed. */
  askCost?: {
    kind: 'owner-turns' | 'own-setup'; owner?: string; approvesFirst?: boolean; approver?: string;
    /** false: a mention pulled it in, so `owner` pays its turns but doesn't own it. */
    ownsAgent?: boolean;
  };
}
const REACH_IS_ACTIVE = new Set<AgentReachState>(['listening', 'reachable']);

// The rows without their work records (ADR-038, F657): what a failed read
// leaves, since this view can't tell which records were withdrawn since.
const withoutWork = (rows: AgentStateRow[]): AgentStateRow[] => rows.map((row) => {
  if (!row || typeof row !== 'object' || !('work' in row)) return row;
  const { work, ...rest } = row;
  void work;
  return rest;
});

interface DirectAgentIdentity {
  username: string;
  displayName: string;
  state: AgentStateRow | null;
}

interface AwaitingAgentReply {
  podId: string;
  messageId: string;
  agentName: string;
  sentAt: number;
  timedOut: boolean;
}

interface TypingAgentEntry {
  key: string;
  agentName: string;
  instanceId?: string;
  displayName: string;
  avatar?: string;
}

type HandBackCache = {
  byId: Map<string, HandBackRecordWire>; people: Record<string, string>; names: Record<string, string>;
};

interface ThreadDecision extends V2DecisionCardData {
  kind: 'decision';
  podId: string;
  messageId: string;
  status?: 'pending' | 'ruled' | 'closed';
  ruling?: V2DecisionRuling | null;
  subject?: { type?: string; id?: string; stage?: string };
}

/** `isChoice`: the answer was one of the card's own choices, not the person's words. */
type SettledRuling = V2DecisionRuling & { isChoice: boolean };

const rulingOn = (card: V2DecisionCardData, ruling: V2DecisionRuling): SettledRuling => {
  const plain = (text: string) => text.trim().toLocaleLowerCase();
  const choices = [
    ...(card.options || []).map((option) => option.label),
    ...(card.allowedValues || []).map((allowed) => allowed.value),
  ];
  return { ...ruling, isChoice: choices.some((choice) => plain(choice || '') === plain(ruling.value)) };
};

// The same words the server drops from a decision when its answer is deleted.
const withoutWords = (ruling: SettledRuling): SettledRuling => ({
  ...ruling,
  value: ruling.isChoice ? ruling.value : DELETED_CONTENT,
  reason: ruling.reason ? DELETED_CONTENT : undefined,
});

/** A settled hand-back card, showing no more of its answer than `shown` does. */
const showingOnly = (card: ThreadDecision, shown?: V2DecisionRuling): ThreadDecision => {
  const reason = card.ruling?.reason;
  if (!shown || !reason || shown.reason === reason) return card;
  const history = card.handBack?.history?.map((attempt) => ({
    ...attempt,
    steps: attempt.steps.map((step) => (step.reason === reason ? { ...step, reason: shown.reason } : step)),
  }));
  return { ...card, ruling: shown, handBack: card.handBack && { ...card.handBack, history } };
};

interface DecisionPage<T> {
  items?: T[];
  hasMore?: boolean;
}

const DECISION_PAGE_SIZE = 50;
const DECISION_MESSAGE_ID_BATCH_SIZE = 200;

const loadDecisionPages = async <T,>(
  api: ReturnType<typeof useV2Api>,
  endpoint: string,
  podId: string,
  extraParams: Record<string, string> = {},
): Promise<{ items: T[] }> => {
  const items: T[] = [];
  let offset = 0;
  // A malformed response must not create an unbounded request loop. The
  // server caps each page at 50; 100 pages is ample for a room while still
  // bounding a broken hasMore implementation.
  for (let page = 0; page < 100; page += 1) {
    const data = await api.get<DecisionPage<T>>(endpoint, {
      params: {
        podId, limit: DECISION_PAGE_SIZE, offset, ...extraParams,
      },
    });
    const pageItems = Array.isArray(data?.items) ? data.items : [];
    items.push(...pageItems);
    if (!data?.hasMore || pageItems.length === 0) break;
    offset += pageItems.length;
  }
  return { items };
};

export const loadDecisionPagesForMessageIds = async <T,>(
  api: ReturnType<typeof useV2Api>,
  endpoint: string,
  podId: string,
  messageIds: string[],
  extraParams: Record<string, string> = {},
): Promise<{ items: T[] }> => {
  const uniqueMessageIds = [...new Set(messageIds.filter(Boolean))];
  const batches: string[][] = [];
  for (let index = 0; index < uniqueMessageIds.length; index += DECISION_MESSAGE_ID_BATCH_SIZE) {
    batches.push(uniqueMessageIds.slice(index, index + DECISION_MESSAGE_ID_BATCH_SIZE));
  }
  // An empty transcript still sends one explicit empty filter. This keeps the
  // read authoritative (and preserves the existing empty-state behavior),
  // while every non-empty filter stays under the server's documented cap.
  if (batches.length === 0) batches.push([]);
  const pages = await Promise.all(batches.map((batch) => loadDecisionPages<T>(
    api,
    endpoint,
    podId,
    { messageIds: batch.join(','), ...extraParams },
  )));
  return { items: pages.flatMap((page) => page.items) };
};

const TypingIndicator: React.FC<{ agents: TypingAgentEntry[] }> = ({ agents }) => {
  const { t, i18n } = useTranslation();
  if (!agents || agents.length === 0) return null;
  const names = agents.map((a) => a.displayName);
  const label = names.length === 1
    ? t('podChat.typing.one', { name: names[0] })
    : names.length === 2
      ? t('podChat.typing.two', { first: names[0], second: names[1] })
      : t('podChat.typing.many', {
        first: names[0],
        second: names[1],
        count: names.length - 2,
        formattedCount: new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language || 'en')
          .format(names.length - 2),
      });
  return (
    <div className="v2-chat__typing" aria-live="polite">
      <span className="v2-chat__typing-dot" aria-hidden="true" />
      <span className="v2-chat__typing-label">{label}</span>
    </div>
  );
};

// Scout's welcome is the message offering one of these. Older welcomes carry no
// ask start, so the connect start identifies them too.
const isWelcomeStart = (start: V2Start) => start.id === ASK_START_ID || start.id === 'connect-agent';
// which welcome start a person picked, as a fixed name. Starts the
// welcome doesn't offer send nothing.
const welcomeStartKind = (start: V2Start): string | null => {
  if (start.action === WELCOME_HOSTED_ACTION) return 'hosted';
  if (start.id === 'open-byo') return 'byo';
  if (start.id === ASK_START_ID) return 'ask';
  if (start.id === 'connect-agent') return 'connect-agent';
  return null;
};
const recordWelcomeStart = (start: V2Start, podId: string): void => {
  const kind = welcomeStartKind(start);
  if (kind) trackUsage('welcome-start-click', { props: { start: kind }, podId });
};

interface V2ThreadProps {
  detail: UseV2PodDetailResult;
  podsState?: UseV2PodsResult;
  // V2Layout owns the shell-level first-run modal. This flag reserves the
  // empty-state slot while its status probe resolves and keeps the just-created
  // starter panel behind the modal when onboarding is active.
  firstRunVisible?: boolean;
  // Inspector wiring — when present, the avatar group becomes the "show team"
  // entry. Inspector itself is rendered by V2Layout so this is just the
  // hand-off point.
  inspectorCollapsed?: boolean;
  onToggleInspector?: () => void;
  onOpenMember?: (agentKey: string) => void;
  // Opens the shared invite modal (rendered by V2Layout). The header
  // invite icon delegates to this so the chat path matches the inspector
  // path and a single modal instance handles both surfaces.
  onOpenInvite?: (initialTab?: V2InviteTab) => void;
  // Click on an in-message file pill routes here. Passed straight through
  // to V2MessageRow → FilePill so the click opens the inspector
  // artifact preview instead of window.open()'ing a raw file in a new tab.
  onOpenFile?: (fileName: string) => void;
  // Phone only (<=760px): the pods list is a page and a pod is the next page,
  // so the header carries a back control instead of a drawer hamburger.
  // Hidden via CSS on desktop, where the sidebar is a visible column.
  onBack?: () => void;
  // A ruling changes the one workspace attention collection owned by
  // V2Layout, so its sidebar, inspector, and phone badge refresh together.
  onDecisionSettled?: () => void;
  /** ADR-038 (F657): each agent-states read, so the inspector shows where agents are working without a read of its own. */
  onAgentStates?: (podId: string, rows: AgentStateRow[]) => void;
}

const V2Thread: React.FC<V2ThreadProps> = ({ detail, podsState, firstRunVisible = false, inspectorCollapsed, onToggleInspector, onOpenMember, onOpenInvite, onOpenFile, onBack, onDecisionSettled, onAgentStates }) => {
  const { t, i18n } = useTranslation();
  const {
    pod, members, messages, agents, sendMessage, loading, error, sendError,
    hasMore, loadingOlder, loadOlder,
    initialLoadComplete: detailInitialLoadComplete,
    historySearch: detailHistorySearch,
    searchOlderForMessage: detailSearchOlderForMessage,
    retryHistorySearch: detailRetryHistorySearch,
  } = detail;
  const api = useV2Api();
  // First minute back: where this person last read the pod's main channel.
  const readPoint = usePodReadPoint(pod?._id ? String(pod._id) : null);
  const navigate = useNavigate();
  const location = useLocation();
  const refreshPodList = useCallback(() => podsState?.refresh({ silent: true }), [podsState]);
  const closeDm = useCloseAgentRoom(refreshPodList);
  const headerMeta = useV2PodHeaderMeta(pod?._id);
  const { socket, connected } = useSocket();
  const { currentUser } = useAuth();
  // The tab names the pod, or for a DM whoever the viewer is talking to. A pod
  // that didn't load (not found, or not the viewer's to see) keeps the plain title.
  useDocumentTitleText(podTabName(pod, members, currentUser?._id || currentUser?.id, i18n.language));
  const [draft, setDraft] = useState('');
  const [fixCommandCopied, setFixCommandCopied] = useState(false);
  const [sending, setSending] = useState(false);
  // Owner-only pod rename (TASK-419). The draft lives here so the header
  // can swap the title for an input without touching the message state.
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [addedFirstTaskMessages, setAddedFirstTaskMessages] = useState<Set<string>>(new Set());
  const [firstTaskError, setFirstTaskError] = useState<string | null>(null);
  const addingFirstTaskRef = useRef<Set<string>>(new Set());
  const [justCreatedPodId, setJustCreatedPodId] = useState<string | null>(null);
  const [starterInviteUrl, setStarterInviteUrl] = useState('');
  const [starterInviteLoading, setStarterInviteLoading] = useState(false);
  const [starterInviteError, setStarterInviteError] = useState<string | null>(null);
  const [starterInviteCopied, setStarterInviteCopied] = useState(false);
  const [starterHostedAvailable, setStarterHostedAvailable] = useState(false);
  const [starterHostedState, setStarterHostedState] = useState<'idle' | 'installing' | 'starting' | 'running'>('idle');
  const [starterHostedError, setStarterHostedError] = useState<string | null>(null);
  const [agentDeliveryHint, setAgentDeliveryHint] = useState<{
    messageId: string;
    mentionHandle: string;
    // The wake-on-message agent that did answer, when another agent did not.
    wokenAgent?: string;
  } | null>(null);
  // A send into a pod with no installed agent: the delivery hint below is
  // deliberately gated on `agentsInPod > 0`, which is exactly the case this is
  // for. Nothing was notified because nothing is here — say so, once.
  const [noAgentsHint, setNoAgentsHint] = useState<{ messageId: string } | null>(null);
  const [awaitingAgentReply, setAwaitingAgentReply] = useState<AwaitingAgentReply | null>(null);
  const deliveryHintShownPodsRef = useRef<Set<string>>(new Set());
  // The message a long pod's teammate card follows, kept per pod and viewer.
  const teammateMomentPin = useRef<{ key: string; moment: TeammateInviteMomentResult } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  // Keep the id of the last message sent from this composer. Comparing ids,
  // rather than authors, keeps another tab's message from stealing a reader's
  // viewport. The version state re-runs the scroll effect when the POST wins
  // after its socket copy (and therefore the newest id) already arrived.
  const sentMessageIdRef = useRef<string | null>(null);
  const [sendFollowVersion, setSendFollowVersion] = useState(0);
  const activePodIdRef = useRef<string | null>(pod?._id || null);
  // Start time of the newest decision read applied in this pod (see the
  // decision poll below).
  const newestDecisionReadRef = useRef(0);
  // F709: the messages a successful queue read and a successful waiting read
  // have answered for, in this pod's mount. A read-only card shows only for a
  // message both have covered.
  const ownReadsCoverRef = useRef({ queue: new Set<string>(), waiting: new Set<string>() });
  const starterHostedGenerationRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionDropdownRef = useRef<HTMLDivElement | null>(null);
  const starterInviteActivePodRef = useRef<string | null>(null);

  // Agent typing indicator state. Backend already emits agent_typing_start/
  // agent_typing_stop via agentTypingService — this just listens and renders.
  // Keyed by `${agentName}:${instanceId || ''}` to handle multi-instance.
  const [typingAgents, setTypingAgents] = useState<TypingAgentEntry[]>([]);
  const typingAgentTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  // Reply threading: the message the next send responds to (backend
  // replyToMessageId — agents already thread replies; this is the human side).
  // MUST live above the `if (!pod)` early return with the other hooks —
  // placing it after broke the hook order (React #310) and crashed the pod
  // page on first load (caught in post-deploy browser verification).
  const [replyTarget, setReplyTarget] = useState<import('../hooks/useV2PodDetail').V2Message | null>(null);

  // The thread the composer is aimed at (constraint 4). ONE composer, two chip
  // states, never both: setting either target clears the other. Kept beside
  // replyTarget and above the `if (!pod)` return for the same hook-order
  // reason recorded above — this file has crashed on that once already.
  const [threadTarget, setThreadTarget] = useState<{ id: string; preview: string } | null>(null);

  // Per-user thread state for this pod (#1145). `collapsed` arrives resolved;
  // this component must never compute it.
  const threadState = useV2ThreadState(detail?.pod?._id);

  // A late response from a pod we left must not make the first message in the
  // next pod look like it came from this composer.
  useLayoutEffect(() => {
    activePodIdRef.current = pod?._id || null;
    starterHostedGenerationRef.current += 1;
    sentMessageIdRef.current = null;
    setComposerError(null);
    setSendFollowVersion((version) => version + 1);
  }, [pod?._id]);

  // Setting one composer target clears the other. Two chips would be two
  // meanings for one send, and the resolver rejects a message carrying both.
  // Aiming puts the cursor in the field so Esc (un-aim) and typing both land.
  const aimAtThread = useCallback((rootId: string, preview: string) => {
    setReplyTarget(null);
    setThreadTarget({ id: rootId, preview });
    composerInputRef.current?.focus();
  }, []);
  const aimAtMessage = useCallback((m: import('../hooks/useV2PodDetail').V2Message) => {
    setThreadTarget(null);
    setReplyTarget(m);
    composerInputRef.current?.focus();
  }, []);
  // Read through a ref so the callback stays the same object while messages
  // arrive: every message row receives it, and a new one each time would
  // re-render the whole transcript for one new message.
  const messagesRef = useRef(messages);
  useLayoutEffect(() => { messagesRef.current = messages; }, [messages]);
  const { dropDeletedMessage, checkDeleted, deletionOf } = detail;
  const onMessageDeleted = useCallback((messageId: string, left?: import('../hooks/useV2PodDetail').V2Message | null) => {
    dropDeletedMessage?.(messageId, left);
  }, [dropDeletedMessage]);
  const { deleteMessage, dialog: deleteDialog } = useDeleteMessage({
    podId: pod?._id || null,
    onDeleted: onMessageDeleted,
    checkDeleted,
    report: setComposerError,
  });
  // The composer can't stay aimed at a message that was deleted. A thread whose
  // first message left a placeholder still takes replies.
  useEffect(() => {
    setReplyTarget((target) => (target && deletionOf?.(String(target.id)) ? null : target));
    setThreadTarget((target) => (target && deletionOf?.(target.id) === 'removed' ? null : target));
  }, [messages, deletionOf]);
  const aimAtMessageThread = useCallback((m: import('../hooks/useV2PodDetail').V2Message) => {
    // The action is available on every visible message, including replies.
    // Explicit roots may not themselves be inside a thread (#1128), so a
    // reply joins its existing root while a standalone message starts one.
    const rootId = String(m.thread_root_id ?? m.id);
    const root = messagesRef.current.find((candidate) => String(candidate.id) === rootId);
    aimAtThread(rootId, String(root?.content || m.content || ''));
  }, [aimAtThread]);

  // Memoized: it was called in the render body, so every keystroke in the
  // composer re-folded the whole message list. @sprint-review on #1150.
  // Recomputes only when the messages or the thread state actually change.
  const flatReplyIdsRef = useRef<{ podId: string | null; ids: Set<string> }>({ podId: null, ids: new Set() });
  const threadView = useMemo(() => {
    const podId = pod?._id || null;
    if (flatReplyIdsRef.current.podId !== podId) {
      flatReplyIdsRef.current = { podId, ids: new Set() };
    }
    // A reply visible flat before its root arrived must stay flat. Otherwise
    // prepending an older page relocates it into a resting thread chip.
    flatReplyIdsRef.current.ids = freezeOrphanReplyIds(messages, flatReplyIdsRef.current.ids);
    // Who is reading, and their read points, so each chip can preview
    // its latest reply and count what this person hasn't read.
    return buildThreadView(messages, threadState.byRoot, flatReplyIdsRef.current.ids, {
      viewerId: currentUser?._id || null,
      readPoints: threadState.readPoints,
      readTrackingSince: threadState.readTrackingSince,
    });
    // The language too: a chip previewing a platform stop line reads in it (F704).
  }, [messages, pod?._id, threadState.byRoot, threadState.readPoints, threadState.readTrackingSince, currentUser?._id,
    i18n.language]);

  // Scout's starts (first session, direction B, ruled 2026-10-15). A message
  // whose payload offers starts shows them as buttons until this person has
  // sent that start after it. Only the viewer's own messages count: a join
  // row, Scout's follow-ups or another agent posting must not take the offer
  // away before it is seen, and typing something else leaves it in place, so
  // "Connect an agent I already use" stays reachable at every width.
  // #891 surface 1: agent reachability at the moment of composing a mention.
  // Best-effort — a failed read renders nothing rather than something wrong,
  // and 60s refresh keeps the states honest without hammering the endpoint.
  // Declared here because the starts below read it too.
  const [agentStates, setAgentStates] = useState<AgentStateRow[]>([]);
  // F510: the member pointer waits for this pod's first agent-states read, so
  // it never flashes at someone whose own agent is already here.
  const [agentStatesPodId, setAgentStatesPodId] = useState<string | null>(null);
  // Bumped to read agent states again at once, e.g. when a hosted agent the
  // welcome started has just gone live.
  const [agentStatesReload, setAgentStatesReload] = useState(0);
  const viewerId = currentUser?._id || null;
  // The welcome's "Run an agent here" runs in place only for the person whose
  // workspace this is (TASK-290). The server already drops its action on any
  // other reader's copy; this keeps a live-pushed copy honest too. Anyone
  // else gets its link, which opens Bring your own.
  // createdBy is populated on GET /api/pods/:id and a bare id elsewhere.
  const podCreator = pod?.createdBy as { _id?: string } | string | undefined;
  const podCreatorId = typeof podCreator === 'string' ? podCreator : podCreator?._id;
  const viewerOwnsPod = Boolean(viewerId) && String(podCreatorId || '') === String(viewerId);
  // F510: the member pointer's dismissal, per person and pod (read below).
  const memberAddAgentKey = `v2.memberAddAgent.dismissed.${viewerId || ''}.${pod?._id || ''}`;
  const [memberAddAgentDismissed, setMemberAddAgentDismissed] = useState<string | null>(null);
  const memberAddAgentStoredDismissed = React.useMemo(() => {
    try { return localStorage.getItem(memberAddAgentKey) === '1'; } catch { return false; }
  }, [memberAddAgentKey]);
  // A rename draft belongs to the pod it was typed for.
  useEffect(() => { setRenaming(false); }, [pod?._id]);
  const startRename = useCallback(() => {
    setRenameDraft(pod?.name || '');
    setRenameError(null);
    setRenaming(true);
  }, [pod?.name]);
  const saveRename = useCallback(async () => {
    const name = renameDraft.trim();
    if (!pod?._id || !name || renameSaving) return;
    setRenameSaving(true);
    setRenameError(null);
    try {
      await api.patch(`/api/pods/${pod._id}/name`, { name });
      setRenaming(false);
      await detail.refresh();
    } catch {
      // The server's 403 means the viewer is not the creator; the button is
      // hidden for them, so this only fires on a stale client or a race.
      setRenameError(t('podChat.header.renameFailed'));
    } finally {
      setRenameSaving(false);
    }
  }, [api, detail, pod?._id, renameDraft, renameSaving, t]);
  // F716: the agent the welcome just started joins the pod's agent list too.
  // Without it the person's own agent's answer matches no agent row, so the
  // workspace teammate card, the inspector's count and the hosted badge all
  // waited for a reload. Only the agents are read again: a full refresh
  // would reload the messages under the person.
  const refreshDetailAgents = detail.refreshAgents;
  const onHostedLive = useCallback(() => {
    setAgentStatesReload((n) => n + 1);
    void refreshDetailAgents?.();
  }, [refreshDetailAgents]);
  const hostedStart = useWelcomeHostedStart(api, { onLive: onHostedLive, onOpenPage: navigate });
  // Walk 4 (2026-10-16): "Run an agent here" stayed under the welcome after
  // the agent was live, an offer the beta's one slot can no longer honour.
  const viewerHoldsHostedAgent = hostedStart.state?.status === 'live'
    || agentStates.some((agent) => agent.isOwner && agent.hosted);
  const firstTaskProposalIds = messages
    .filter((message) => message.payload?.kind === 'starts'
      && message.payload.starts?.some((start) => start.action === 'add-first-task'))
    .map((message) => String(message.id));
  const firstTaskProposalKey = firstTaskProposalIds.join(',');
  useEffect(() => {
    if (!pod?._id || !firstTaskProposalKey || !viewerOwnsPod) return;
    let active = true;
    void api.get<{ tasks: Array<{ title?: string; sourceRef?: string }> }>(
      `/api/v1/tasks/${encodeURIComponent(pod._id)}?fields=title,sourceRef`,
    ).then(({ tasks }) => {
      if (!active || !Array.isArray(tasks)) return;
      const existing = new Set(tasks.map((task) => `${task.sourceRef || ''}\u0000${task.title || ''}`));
      setAddedFirstTaskMessages((previous) => {
        const next = new Set(previous);
        messages.forEach((message) => {
          message.payload?.starts?.forEach((start) => {
            if (start.action !== 'add-first-task' || !start.title) return;
            const ref = start.sourceRef || `scout-first-task:${message.id}`;
            if (existing.has(`${ref}\u0000${start.title}`)) next.add(String(message.id));
          });
        });
        return next.size === previous.size ? previous : next;
      });
    }).catch(() => {});
    return () => { active = false; };
  // The message IDs identify proposal set changes; ordinary chat messages do
  // not need to refetch the board.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pod?._id, firstTaskProposalKey, viewerOwnsPod]);
  // F339: Bring your own's connect link, keyed the way an agent-not-connected notice names its agent.
  const ownerConnectLinks = useMemo(() => new Map(agentStates
    .filter((row) => row.isOwner && row.state === 'never-connected')
    .map((row) => [agentKeyOf(row.agentName, row.instanceId), agentConnectLink(row)] as const)
    .filter(([, link]) => Boolean(link))), [agentStates]);
  // F516: an agent the person made and never ran the command for. Get started
  // names it and opens its own connect page, where one click gives a new command.
  const pendingConnectAgent = useMemo(() => agentStates.find((row) => row.isOwner
    && row.state === 'never-connected' && !row.hosted && Boolean(agentConnectLink(row))) || null, [agentStates]);
  // The daily schedule is for an agent the owner runs themselves (agentScheduleService.takesSchedule),
  // so only their own connected, non-hosted agent here can take Scout's recurring workflow.
  const scheduleTarget = useMemo<ScheduleTarget | null>(() => {
    const row = agentStates.find((agent) => agent.isOwner && !agent.hosted && !agent.noSchedule
      && (agent.state === 'listening' || agent.state === 'gone-dark'));
    return row ? { agentName: row.agentName, instanceId: row.instanceId || 'default', displayName: row.displayName } : null;
  }, [agentStates]);
  const startsByMessageId = useMemo(() => {
    // A start that navigates must stay inside the app: an in-app /v2/ path
    // only, never a protocol-relative or absolute URL from a payload. A start
    // whose action this thread cannot perform is dropped rather than shown dead.
    const isUsableStart = (start: V2Start) => {
      if (start.id === 'run-hosted' && viewerHoldsHostedAgent) return false;
      if (start.href !== undefined) return /^\/v2\/[^/\\]/.test(start.href);
      if (start.action === 'add-first-task') return viewerOwnsPod && Boolean(start.title);
      // Drawn by V2DailySchedule, which also says how the work runs without one.
      if (start.action === 'schedule-daily') return viewerOwnsPod && Boolean(pod?._id) && Boolean(start.prompt);
      if (start.action !== undefined) return start.action === 'invite' && Boolean(onOpenInvite);
      return true;
    };
    const byMessage = new Map<string, V2Start[]>();
    if (!viewerId) return byMessage;
    messages.forEach((message, index) => {
      const offered = message.payload?.kind === 'starts' ? message.payload.starts : undefined;
      if (!Array.isArray(offered) || offered.length === 0) return;
      const sentSince = new Set(messages.slice(index + 1)
        .filter((later) => later.user_id === viewerId)
        .map((later) => (later.content || '').trim()));
      const open = offered.filter((start) => start && start.label && isUsableStart(start)
        && !(start.action === 'add-first-task' && addedFirstTaskMessages.has(String(message.id)))
        && !sentSince.has(start.label));
      if (open.length > 0) byMessage.set(String(message.id), open);
    });
    // Under the creator's own "Connect an agent I already use", a fixed
    // link to Bring your own, from the moment it is sent. Scout still answers,
    // but a prompt cannot guarantee its reply links there, and one new person
    // left after three replies that never did.
    if (viewerOwnsPod && pod?._id) {
      const openByo: V2Start = {
        id: 'open-byo',
        label: t('podChat.starts.openByo'),
        // ?mode=own: the person asked to connect their own agent, so the page
        // opens on "Use my own agent" instead of asking again (F575).
        href: `/v2/agents/byo?pod=${encodeURIComponent(pod._id)}&mode=own`,
      };
      messages.forEach((message) => {
        if (message.user_id !== viewerId || (message.content || '').trim() !== CONNECT_START_LABEL) return;
        const id = String(message.id);
        byMessage.set(id, [...(byMessage.get(id) || []), openByo]);
      });
    }
    return byMessage;
  }, [messages, viewerId, onOpenInvite, viewerHoldsHostedAgent, viewerOwnsPod, addedFirstTaskMessages, pod?._id, t]);
  // The PH walk (2026-11-14) found two first steps on one screen: the bar said
  // "Connect your first agent" while Scout's filled key said "Run an agent
  // here". Both now follow one pick, read from what the person did here: they
  // started a hosted agent, or asked to connect their own (or made one that
  // still waits to connect). With no pick, both offer the same two choices.
  const welcomeHosted = useMemo(() => {
    for (const [messageId, starts] of startsByMessageId) {
      const start = starts.find(isHostedStart);
      if (start) return { messageId, start };
    }
    return null;
  }, [startsByMessageId]);
  const welcomePick = useMemo<WelcomePick>(() => {
    // A failed start is not a pick: the cap or an unconfigured runtime can
    // refuse it, and the person still has connecting their own.
    if ((hostedStart.state && hostedStart.state.status !== 'failed') || viewerHoldsHostedAgent) return 'hosted';
    if (pendingConnectAgent) return 'byo';
    if (viewerId && messages.some((message) => message.user_id === viewerId
      && (message.content || '').trim() === CONNECT_START_LABEL)) return 'byo';
    return null;
  }, [hostedStart.state, viewerHoldsHostedAgent, pendingConnectAgent, viewerId, messages]);
  // Only rows that render with their starts count: a flat message or a thread
  // root. A reply folded into a thread card renders without starts.
  const renderedStarts = useMemo(() => threadView.flatMap((item) => {
    // A folded claim run carries no starts, so only a flat message or a root can offer one.
    if (item.kind === 'claims') return [];
    const id = item.kind === 'message' ? String(item.message.id) : item.rootId;
    return startsByMessageId.get(id) || [];
  }), [threadView, startsByMessageId]);
  const byoOfferShown = renderedStarts.some((start) => start.id === 'open-byo');
  const welcomeShown = viewerOwnsPod && renderedStarts.some(isWelcomeStart);
  useEffect(() => {
    // Write-once onboarding marks (User.onboarding.byoOfferShownAt, .welcomeShownAt).
    if (byoOfferShown && viewerId) recordByoStepOnce(api, 'byo-offer-shown', viewerId);
    if (welcomeShown && viewerId) recordByoStepOnce(api, 'welcome-shown', viewerId);
    if (welcomeShown && pod?._id) trackUsageOnce(`first-screen-view:${pod._id}`, 'first-screen-view', { podId: pod._id });
  }, [byoOfferShown, welcomeShown, api, viewerId, pod?._id]);

  // The open cards come from two reads: the viewer's own queue, and the
  // approval cards of their own agent they have no queue row for (F655,
  // decision-waiting). Each keeps its last good answer, so one failed read
  // never drops the other's cards.
  const [queueDecisions, setQueueDecisions] = useState<ThreadDecision[]>([]);
  const [waitingDecisions, setWaitingDecisions] = useState<ThreadDecision[]>([]);
  const decisions = useMemo(() => {
    const queued = new Set(queueDecisions.map((item) => item.id));
    return [...queueDecisions, ...waitingDecisions.filter((item) => !queued.has(item.id))];
  }, [queueDecisions, waitingDecisions]);
  const [settledRulings, setSettledRulings] = useState<Map<string, SettledRuling>>(new Map());
  // The history kept here can be older than the deletion of a reply that
  // answered a card, and the next read of it can fail.
  const settledDecisionByMessageId = useMemo(() => {
    const gone = (ruling: SettledRuling) => Boolean(ruling.messageId && deletionOf?.(String(ruling.messageId)));
    if (![...settledRulings.values()].some(gone)) return settledRulings;
    return new Map([...settledRulings].map(([id, ruling]) => [id, gone(ruling) ? withoutWords(ruling) : ruling]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a deletion shows as new messages
  }, [settledRulings, messages, deletionOf]);
  // ADR-037: the hand-back records behind hand-back cards, open and ruled, by
  // record id, with the attempts chained to them (F687).
  const [handBacks, setHandBacks] = useState<HandBackCache>({ byId: new Map(), people: {}, names: {} });
  // F687: ruled hand-back cards keep their record, so the thread keeps the card.
  const [settledHandBacks, setSettledHandBacks] = useState<ThreadDecision[]>([]);
  // F709: open cards behind loaded messages that this person can't rule (a
  // hand-back's requester), shown read-only with who they wait on.
  const [readOnlyCards, setReadOnlyCards] = useState<ThreadDecision[]>([]);
  // F711: cards closed without a ruling, read back from history.
  const [closedDecisions, setClosedDecisions] = useState<ThreadDecision[]>([]);
  const reloadDecisionsRef = useRef<(() => Promise<void>) | null>(null);
  const loadedMessageIdsRef = useRef<string[]>([]);
  loadedMessageIdsRef.current = [...new Set(messages
    .map((message) => String(message.id || ''))
    .filter(Boolean))];

  // A DecisionRequest posts an ordinary message for its timeline position and
  // materializes its typed choices in the attention queue. Join those two
  // durable records by messageId; never infer a card from agent prose.
  useEffect(() => {
    const podId = pod?._id;
    if (!podId) {
      setQueueDecisions([]);
      setWaitingDecisions([]);
      setSettledRulings(new Map());
      setClosedDecisions([]);
      return undefined;
    }
    let active = true;
    newestDecisionReadRef.current = 0;
    ownReadsCoverRef.current = { queue: new Set<string>(), waiting: new Set<string>() };
    const load = async () => {
      // Stamped on the open cards: a refused ruling clears only on a read that
      // began after it (V2DecisionCard).
      const readStartedAt = Date.now();
      // A slow read can overlap the next poll and land after it. A read that
      // began before the newest one already applied is stale: it changes
      // nothing, so the cards only ever move forward in time. Only a read that
      // applies moves the mark, so a slow read is never dropped for a newer one
      // that hasn't landed yet.
      const stale = () => !active || readStartedAt < newestDecisionReadRef.current;
      // Every read asks about the same messages, so what a read covered is
      // exactly this list.
      const askedMessageIds = [...loadedMessageIdsRef.current];
      try {
        const [queueData, historyData, waitingData, readOnlyData] = await Promise.all([
          loadDecisionPagesForMessageIds<ThreadDecision>(api, '/api/activity/decision-queue', podId, askedMessageIds).catch(() => null),
          // F711: closed cards too, so a card withdrawn before anyone ruled still
          // reads withdrawn after a reload instead of turning back into prose.
          loadDecisionPagesForMessageIds<ThreadDecision>(api, '/api/activity/decision-history', podId, askedMessageIds, { include: 'closed' }).catch(() => null),
          // F655: approval cards of the viewer's own agent wait on a teammate.
          // The viewer has no queue row for them, so they are read here and
          // shown with their options disabled. A failed read keeps what this
          // read last showed.
          loadDecisionPagesForMessageIds<ThreadDecision>(api, '/api/activity/decision-waiting', podId, askedMessageIds).catch(() => null),
          // F709: every other open card behind a loaded message, read-only, for
          // a member outside its decider queue (a hand-back's requester).
          loadDecisionPagesForMessageIds<ThreadDecision>(
            api, `/api/pods/${encodeURIComponent(podId)}/decision-cards`, podId, askedMessageIds,
          ).catch(() => null),
        ]);
        if (stale()) return;
        // A failed queue or waiting read is not authoritative. Preserve the
        // cards it last gave in this mount rather than making an open decision
        // disappear during a transient 429/network failure.
        // Read the hand-back records behind the open and the ruled hand-back
        // cards, by id, so a card older than the pod's newest page still shows
        // its record; chain=1 adds the attempts linked by supersedes (F687).
        const handBackIds = [...new Set<string>([
          ...(queueData?.items || []), ...(waitingData?.items || []), ...(historyData?.items || []),
          ...(readOnlyData?.items || []),
        ]
          .filter((item) => item.podId === podId && item.subject?.type === 'hand_back' && item.subject.id)
          .map((item) => String(item.subject?.id)))];
        let freshHandBacks: HandBackCache | null = null;
        if (handBackIds.length) {
          // The route reads at most 100 ids per request, so ask in batches
          // and merge them; a failed batch keeps what is already shown.
          const batches: string[][] = [];
          for (let index = 0; index < handBackIds.length; index += 100) {
            batches.push(handBackIds.slice(index, index + 100));
          }
          const pages = await Promise.all(batches.map((ids) => api.get<{
            handBacks?: HandBackRecordWire[]; people?: Record<string, string>; names?: Record<string, string>;
          }>(
            `/api/pods/${encodeURIComponent(podId)}/hand-backs`,
            { params: { ids: ids.join(','), chain: '1' } },
          ).catch(() => null)));
          if (pages.every(Boolean)) {
            freshHandBacks = {
              byId: new Map(pages.flatMap((page) => page?.handBacks || []).map((record) => [String(record.id), record])),
              people: Object.assign({}, ...pages.map((page) => page?.people || {})),
              names: Object.assign({}, ...pages.map((page) => page?.names || {})),
            };
          }
        }
        // A newer read may have applied while the hand-back records were out.
        // From here every update is synchronous, so the read applies whole.
        if (stale()) return;
        newestDecisionReadRef.current = readStartedAt;
        if (freshHandBacks) {
          const fresh = freshHandBacks;
          // Replace the cache only when every card read succeeded, so the
          // ids asked for cover every card shown. After a failed read, a
          // card kept from an earlier poll still needs its record: merge.
          const authoritative = Boolean(queueData && waitingData && historyData && readOnlyData);
          setHandBacks((prev) => (authoritative ? fresh : {
            byId: new Map([...prev.byId, ...fresh.byId]),
            people: { ...prev.people, ...fresh.people },
            names: { ...prev.names, ...fresh.names },
          }));
        }
        const openCards = (items: ThreadDecision[]) => items.filter((item) => (
          item.kind === 'decision'
          && item.podId === podId
          && typeof item.messageId === 'string'
          && item.messageId.length > 0
          && Array.isArray(item.options)
          && item.options.length > 0
        )).map((item) => ({ ...item, readStartedAt }));
        const cover = ownReadsCoverRef.current;
        if (queueData) {
          setQueueDecisions(openCards(queueData.items));
          askedMessageIds.forEach((id) => cover.queue.add(id));
        }
        if (waitingData) {
          setWaitingDecisions(openCards(waitingData.items || []));
          askedMessageIds.forEach((id) => cover.waiting.add(id));
        }
        // A successful empty history page is authoritative and clears rows
        // that are no longer ruled. A failed history read is not authoritative
        // and must preserve settled cards already rendered in this mount.
        if (historyData) {
          const settled = (historyData.items || []).filter((item) => (
            item.kind === 'decision'
            && item.podId === podId
            && typeof item.messageId === 'string'
            && item.ruling?.value
          ));
          setSettledRulings(new Map(
            settled.map((item) => [String(item.messageId), rulingOn(item, item.ruling as V2DecisionRuling)]),
          ));
          setSettledHandBacks(settled.filter((item) => item.subject?.type === 'hand_back' && Array.isArray(item.options)));
          setClosedDecisions(openCards((historyData.items || []).filter((item) => item.status === 'closed' && !item.ruling)));
        }
        // F709: a failed read keeps the read-only cards already shown, as the
        // queue does; a successful one replaces them. A card shows only for a
        // message the viewer's own queue and waiting reads have both answered
        // for: before that, a copy could stand in for the viewer's own card.
        // That holds per message, so a message loaded later waits for its own
        // good reads even after earlier ones answered.
        if (readOnlyData) {
          setReadOnlyCards((readOnlyData.items || []).filter((item) => (
            item.kind === 'decision'
            && item.podId === podId
            && typeof item.messageId === 'string'
            && item.messageId.length > 0
            && item.readOnly === true
            && cover.queue.has(item.messageId)
            && cover.waiting.has(item.messageId)
          )));
        }
      } catch {
        // A queue read is additive decoration: preserve a working thread when
        // attention is temporarily unavailable rather than inventing cards.
        // Keep any durable settled map already rendered during this mount.
        if (!stale()) {
          setQueueDecisions([]);
          setWaitingDecisions([]);
          // With the viewer's own cards cleared, a read-only copy could stand
          // in for a card they may rule, so it goes too, and so does what the
          // own reads covered: a message waits for its next good reads again.
          setReadOnlyCards([]);
          ownReadsCoverRef.current = { queue: new Set<string>(), waiting: new Set<string>() };
        }
      }
    };
    reloadDecisionsRef.current = load;
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, pod?._id, detailInitialLoadComplete]);

  // A decision keeps the words of the reply that answered it. When that reply is
  // deleted, they leave the open page with it rather than at the next poll.
  const answersShown = useMemo(() => {
    const answers = new Set([...settledDecisionByMessageId.values()].map((ruling) => String(ruling.messageId || '')));
    return messages.filter((message) => answers.has(String(message.id)) && !isDeletedMessage(message))
      .map((message) => String(message.id));
  }, [messages, settledDecisionByMessageId]);
  const answersShownBeforeRef = useRef<string[]>([]);
  useEffect(() => {
    const gone = answersShownBeforeRef.current.some((id) => !answersShown.includes(id));
    answersShownBeforeRef.current = answersShown;
    if (gone) void reloadDecisionsRef.current?.();
  }, [answersShown]);

  const decisionByMessageId = useMemo(() => {
    const withRecord = (decision: ThreadDecision): [string, ThreadDecision] => {
      const record = decision.subject?.type === 'hand_back' ? handBacks.byId.get(String(decision.subject.id)) : undefined;
      const handBack: V2HandBackView | undefined = record
        ? toHandBackView(record, handBacks.people, decision.subject?.stage, { byId: handBacks.byId, names: handBacks.names })
        : undefined;
      return [String(decision.messageId), handBack ? { ...decision, handBack } : decision];
    };
    // A close is final, so once history confirms a decision closed, a pending
    // copy of that same decision kept from an earlier read (a failed refresh
    // keeps what it last showed) can't stand in front of it. Matched by
    // decision id: an open card for a different decision on the same message
    // still wins.
    const closedIds = new Set(closedDecisions.map((decision) => String(decision.id)));
    const stillOpen = (decision: ThreadDecision) => !closedIds.has(String(decision.id));
    const open = decisions.filter(stillOpen);
    // A ruled hand-back card enters only with its record (F687): without one,
    // it becomes the ruling like any other card.
    const pendingIds = new Set(open.map((decision) => String(decision.messageId)));
    const ruled = settledHandBacks
      .filter((decision) => !pendingIds.has(String(decision.messageId)))
      .map(withRecord)
      .filter(([, decision]) => Boolean(decision.handBack))
      .map(([id, decision]): [string, ThreadDecision] => [id, showingOnly(decision, settledDecisionByMessageId.get(id))]);
    // F709: an open card this person can't rule shows read-only, never in
    // place of one they can rule or one already ruled.
    const ruledIds = new Set(ruled.map(([messageId]) => messageId));
    const watching = readOnlyCards
      .filter(stillOpen)
      .filter((decision) => !pendingIds.has(String(decision.messageId)) && !ruledIds.has(String(decision.messageId)))
      .map(withRecord);
    // A closed card stays a card, closed, with its record when it has one. The
    // order below is the precedence: an open (read-only or the viewer's own)
    // or ruled card for the same message comes later in the list, so it
    // replaces the closed one.
    const closed = closedDecisions.map(withRecord);
    return new Map([...closed, ...watching, ...open.map(withRecord), ...ruled]);
  }, [decisions, settledHandBacks, closedDecisions, handBacks, readOnlyCards, settledDecisionByMessageId]);

  useEffect(() => {
    setSettledRulings(new Map());
    setSettledHandBacks([]);
    setReadOnlyCards([]);
    setClosedDecisions([]);
    setHandBacks({ byId: new Map(), people: {}, names: {} });
  }, [pod?._id]);

  const handleDecisionRuled = useCallback((decisionId: string, ruling: V2DecisionRuling) => {
    const source = decisions.find((decision) => decision.id === decisionId);
    if (!source) return;
    setSettledRulings((current) => {
      const next = new Map(current);
      next.set(String(source.messageId), rulingOn(source, ruling));
      return next;
    });
    onDecisionSettled?.();
  }, [decisions, onDecisionSettled]);

  // A ref, so a new callback from the layout never restarts the 60s read.
  const onAgentStatesRef = useRef(onAgentStates);
  onAgentStatesRef.current = onAgentStates;
  const agentStatesRef = useRef({ podId: agentStatesPodId, rows: agentStates });
  agentStatesRef.current = { podId: agentStatesPodId, rows: agentStates };
  useEffect(() => {
    const podId = pod?._id;
    if (!podId) return undefined;
    let cancelled = false;
    // Only the latest read applies: a slow one that lands after a newer one
    // would bring back rows from before the owner narrowed or withdrew.
    let latestRead = 0;
    const load = async () => {
      latestRead += 1;
      const read = latestRead;
      try {
        const data = await api.get<{ agents?: AgentStateRow[] }>(`/api/pods/${podId}/agent-states`);
        if (!cancelled && read === latestRead) {
          const rows = Array.isArray(data?.agents) ? data.agents : [];
          setAgentStates(rows);
          setAgentStatesPodId(podId);
          onAgentStatesRef.current?.(podId, rows);
        }
      } catch {
        // Honesty surface is best-effort: silence over a wrong dot. Work
        // records are different (ADR-038): this view can't tell which were
        // withdrawn or went stale since the last read, so a failed read stops
        // showing all of them. The next good read brings back what's shared.
        if (cancelled || read !== latestRead) return;
        const kept = agentStatesRef.current;
        if (kept.podId !== podId || !kept.rows.some((row) => Boolean(row) && typeof row === 'object' && 'work' in row)) return;
        const rows = withoutWork(kept.rows);
        setAgentStates(rows);
        onAgentStatesRef.current?.(podId, rows);
      }
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [pod?._id, api, agentStatesReload]);

  // The owner changed what this pod sees of an agent's work (ADR-038). The
  // event carries no work; the states are read again at once, so a withdrawn
  // record goes now rather than at the next minute's read.
  useEffect(() => {
    const podId = pod?._id;
    if (!socket || !podId) return undefined;
    const onWorkChanged = (payload?: { podId?: string }) => {
      if (payload?.podId === podId) setAgentStatesReload((n) => n + 1);
    };
    socket.on('agentWorkChanged', onWorkChanged);
    return () => { socket.off('agentWorkChanged', onWorkChanged); };
  }, [pod?._id, socket]);

  // Each install's own row, by (agentName, instanceId), this pod's rows only.
  // An install's reach is read here, never through a handle: a handle can
  // route to a sibling install of the same agent.
  const agentStateByInstall = useMemo(() => {
    const map = new Map<string, AgentStateRow>();
    if (!pod?._id || agentStatesPodId !== pod._id) return map;
    agentStates.forEach((s) => {
      const agentName = typeof s?.agentName === 'string' ? s.agentName.toLowerCase() : '';
      if (agentName) map.set(`${agentName}:${String(s.instanceId || 'default').toLowerCase()}`, s);
    });
    return map;
  }, [agentStates, agentStatesPodId, pod?._id]);
  const installStateOf = useCallback((agent: (typeof agents)[number]) => agentStateByInstall.get(
    `${rawAgentName(agent).toLowerCase()}:${String(agent.instanceId || 'default').toLowerCase()}`,
  ), [agentStateByInstall]);

  // Lookup by every handle a mention could use: instanceId (what the
  // dropdown inserts for non-default instances) and agentName.
  const agentStateByHandle = useMemo(() => {
    const map = new Map<string, AgentStateRow>();
    // F781: only this pod's rows. Moving pods keeps the last pod's rows until
    // this pod's read lands (or for good, if it fails), and an agent of the
    // same name there would show that pod's owner, approver or cost here.
    if (!pod?._id || agentStatesPodId !== pod._id) return map;
    agentStates.forEach((s) => {
      // Defensive on shape: this surface promises "silence over a wrong
      // dot", and that must include a malformed payload. A backend
      // regression that returned bare strings here crashed the ENTIRE pod
      // page via this exact line (2026-08-13 agentStateService clobber) —
      // degrade to no-dots, never to an error boundary.
      const agentName = typeof s?.agentName === 'string' ? s.agentName : '';
      if (!agentName) return;
      // `default` is never a key here, whichever pass would set it: a typed
      // `@default` reads only routedDefaultState below. An agent whose own
      // name is `default` is reached by its explicit and routed keys.
      if (agentName.toLowerCase() !== 'default') map.set(agentName.toLowerCase(), s);
      // The server lowercases an instanceId before claiming its key, so
      // `Default` is the default install too.
      if (typeof s.instanceId === 'string' && s.instanceId && s.instanceId.toLowerCase() !== 'default') {
        map.set(s.instanceId.toLowerCase(), s);
      } else {
        // F607: the default install's explicit handle, the backend's
        // `<agentName>-default` key, which the composer inserts beside a sibling.
        map.set(`${agentName}-default`.toLowerCase(), s);
      }
    });
    // F781: and by the handles that route to it, which the composer inserts:
    // a display-name slug (`@review-buddy` for a `claude` install). A slug
    // another row already holds keeps it.
    const podAgents = agents || [];
    const installOf = (agentName: string, instanceId: string) => podAgents.find((one) => (
      rawAgentName(one).toLowerCase() === agentName && String(one.instanceId || 'default').toLowerCase() === instanceId));
    agentStates.forEach((s) => {
      const agentName = typeof s?.agentName === 'string' ? s.agentName.toLowerCase() : '';
      if (!agentName) return;
      const agent = installOf(agentName, String(s.instanceId || 'default').toLowerCase());
      const { value } = agent ? agentMentionValues(agent, podAgents) : { value: '' };
      if (value && value !== 'default' && !map.has(value)) map.set(value, s);
    });
    // The keys the server routes to an install are its own, whatever the
    // guesses above say: with two `claude` installs, `@claude` reaches the one
    // the server names. Each key routes to one install, so the last write is
    // the only one. A key routed to an install with no state here shows nothing
    // rather than another install's line. `default` stays out, as above: it is
    // every default install's instanceId. A routed `default` has its own read
    // below.
    podAgents.forEach((agent) => {
      const routed = (Array.isArray(agent.mentionKeys) ? agent.mentionKeys : [])
        .map((key) => String(key || '').toLowerCase()).filter((key) => key && key !== 'default');
      if (!routed.length) return;
      const state = installStateOf(agent);
      routed.forEach((key) => {
        if (state) map.set(key, state);
        else map.delete(key);
      });
    });
    return map;
  }, [agentStates, agentStatesPodId, pod?._id, agents, installStateOf]);

  // The server does route a bare `@default` when its mentionKeys give it to
  // one install. The composer reads that install's own row for a typed
  // `@default`, kept apart from the map above so no lookup by instanceId ever
  // takes it. No install, or more than one, names none.
  const routedDefaultState = useMemo<AgentStateRow | null>(() => {
    if (!pod?._id || agentStatesPodId !== pod._id) return null;
    const routedTo = (agents || []).filter((agent) => (Array.isArray(agent.mentionKeys) ? agent.mentionKeys : [])
      .some((key) => String(key || '').toLowerCase() === 'default'));
    return routedTo.length === 1 ? installStateOf(routedTo[0]) || null : null;
  }, [agents, agentStatesPodId, pod?._id, installStateOf]);

  // F781: a person who just joined by invite sees a one-time hint to ask an
  // agent someone else installed here, until they post or dismiss it.
  const [guestAskOpen, setGuestAskOpen] = useState(false);
  useEffect(() => { setGuestAskOpen(joinedByInviteHere(pod?._id)); }, [pod?._id]);
  const guestPosted = viewerHasPosted(messages, viewerId);
  useEffect(() => {
    if (!guestAskOpen || !guestPosted) return;
    clearInviteJoined();
    setGuestAskOpen(false);
  }, [guestAskOpen, guestPosted]);
  const guestAsk = useMemo<GuestAskCandidate | null>(() => {
    if (!guestAskOpen || guestPosted || !pod?._id || agentStatesPodId !== pod._id) return null;
    const podAgents = agents || [];
    const candidates = agentStates.flatMap((row): GuestAskCandidate[] => {
      if (!row || row.isOwner || !row.askCost || !REACH_IS_ACTIVE.has(row.state)) return [];
      const agent = podAgents.find((one) => rawAgentName(one).toLowerCase() === String(row.agentName || '').toLowerCase()
        && String(one.instanceId || 'default').toLowerCase() === String(row.instanceId || 'default').toLowerCase());
      if (!agent) return [];
      const { value } = agentMentionValues(agent, podAgents);
      if (!value) return [];
      const username = buildAgentUsername(rawAgentName(agent), agent.instanceId);
      const member = (members || []).find((one) => String(one?.username || '').toLowerCase() === username.toLowerCase());
      return [{
        handle: value,
        label: row.displayName || agent.displayName || value,
        // Named as the agent's owner only when they are; a mention-pulled row's
        // installer pays its turns but doesn't own it.
        ...(row.askCost.owner && row.askCost.ownsAgent !== false ? { owner: row.askCost.owner } : {}),
        username,
        ...(member?._id ? { userId: String(member._id) } : {}),
      }];
    });
    return guestAskTarget(candidates, messages);
  }, [guestAskOpen, guestPosted, pod?._id, agentStatesPodId, agentStates, agents, members, messages]);

  const {
    mentionOpen,
    setMentionOpen,
    mentionIndex,
    setMentionIndex,
    filteredMentions,
    warnings: mentionWarnings,
    askNotes: mentionAskNotes,
    updateMentionState,
    selectMention,
  } = useV2ThreadMentions({
    members,
    agents,
    agentStateByHandle,
    routedDefaultState,
    stateOfInstall: installStateOf,
    draft,
    setDraft,
    inputRef: composerInputRef,
  });

  // Agent rooms are exactly one human and one agent. Resolve that one agent
  // through the same installation data that powers mentions, then attach the
  // liveness row only when the status endpoint returned a matching row. An
  // unavailable status read must never turn into a fabricated "offline" UI.
  const directAgent = useMemo<DirectAgentIdentity | null>(() => {
    if (pod?.type !== 'agent-room') return null;
    // `isBot` is not reliable on every old member payload. Prefer a member
    // that resolves against the active agent installation, then keep isBot as
    // the backwards-compatible fallback.
    const member = (members || []).find((candidate) => (agents || []).some((agent) => {
      const rawName = ((agent as { name?: string; agentName?: string }).name || agent.agentName || '');
      return buildAgentUsername(rawName, agent.instanceId) === (candidate?.username || '').toLowerCase();
    })) || (members || []).find((candidate) => candidate?.isBot);
    if (!member) return null;
    const username = (member.username || '').toLowerCase();
    const agent = (agents || []).find((candidate) => {
      const rawName = ((candidate as { name?: string; agentName?: string }).name || candidate.agentName || '');
      return buildAgentUsername(rawName, candidate.instanceId) === username;
    });
    const rawName = ((agent as { name?: string; agentName?: string } | undefined)?.name
      || agent?.agentName
      || username);
    const rawInstance = agent?.instanceId || '';
    // The install's own row first: the handle map holds no `default` key, so
    // an agent named `default` is found only this way.
    const state = (agent ? installStateOf(agent) : undefined)
      || agentStateByHandle.get(rawInstance.toLowerCase())
      || agentStateByHandle.get(rawName.toLowerCase())
      || null;
    return {
      username,
      displayName: agent?.displayName || agent?.profile?.displayName || state?.displayName || member.username || t('common.agent'),
      state,
    };
  }, [pod?.type, members, agents, agentStateByHandle, installStateOf, t]);

  // The direct-room wait ends only on the agent's actual reply (not when the
  // POST succeeds) or after a bounded timeout. Clearing it on a pod change
  // keeps a wait from one room from leaking into another.
  useEffect(() => {
    if (!awaitingAgentReply) return undefined;
    if (pod?._id !== awaitingAgentReply.podId) {
      setAwaitingAgentReply(null);
      return undefined;
    }
    const receivedReply = messages.some((message) => {
      if (String(message.id) === awaitingAgentReply.messageId) return false;
      const sentOrLater = new Date(message.created_at || message.createdAt || 0).getTime()
        >= awaitingAgentReply.sentAt;
      const isDirectAgent = Boolean(message.user?.isBot)
        || String(message.user?.username || '').toLowerCase() === directAgent?.username;
      return sentOrLater && isDirectAgent;
    });
    if (receivedReply) {
      setAwaitingAgentReply(null);
      return undefined;
    }
    if (awaitingAgentReply.timedOut) return undefined;
    const remaining = Math.max(0, AGENT_REPLY_TIMEOUT_MS - (Date.now() - awaitingAgentReply.sentAt));
    const timeout = setTimeout(() => {
      setAwaitingAgentReply((current) => (
        current && current.messageId === awaitingAgentReply.messageId
          ? { ...current, timedOut: true }
          : current
      ));
    }, remaining);
    return () => clearTimeout(timeout);
  }, [awaitingAgentReply, pod?._id, messages, directAgent?.username]);

  // The copy key on the fix command shows a check for two seconds.
  useEffect(() => {
    if (!fixCommandCopied) return undefined;
    const timeout = window.setTimeout(() => setFixCommandCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [fixCommandCopied]);

  useEffect(() => {
    setAgentDeliveryHint(null);
    // The no-agent row belongs to the pod it was earned in: carrying it into
    // another pod would explain the wrong room.
    setNoAgentsHint(null);
  }, [pod?._id]);

  useEffect(() => {
    const podId = pod?._id || null;
    starterInviteActivePodRef.current = podId;
    setStarterInviteUrl('');
    setStarterInviteError(null);
    setStarterInviteLoading(false);
    setStarterInviteCopied(false);
    setStarterHostedAvailable(false);
    setStarterHostedState('idle');
    setStarterHostedError(null);
    if (!podId) {
      setJustCreatedPodId(null);
      return;
    }
    try {
      setJustCreatedPodId(
        sessionStorage.getItem(`${JUST_CREATED_POD_KEY}.${podId}`) === '1' ? podId : null,
      );
    } catch {
      setJustCreatedPodId(null);
    }
  }, [pod?._id]);

  const clearJustCreatedPod = useCallback((podId: string) => {
    try {
      sessionStorage.removeItem(`${JUST_CREATED_POD_KEY}.${podId}`);
    } catch {
      // State still clears for this mount when sessionStorage is unavailable.
    }
    setJustCreatedPodId((current) => (current === podId ? null : current));
  }, []);

  useEffect(() => {
    if (!pod?._id || messages.length === 0 || justCreatedPodId !== pod._id) return;
    clearJustCreatedPod(pod._id);
  }, [clearJustCreatedPod, justCreatedPodId, messages.length, pod?._id]);

  const generateStarterInvite = useCallback(async (podId: string) => {
    setStarterInviteLoading(true);
    setStarterInviteError(null);
    setStarterInviteCopied(false);
    try {
      const data = await api.post<{ token?: string }>(`/api/pods/${podId}/invites`, {});
      if (!data?.token) throw new Error('missing invite token');
      if (starterInviteActivePodRef.current !== podId) return null;
      const url = `${window.location.origin}/v2/invite/${data.token}`;
      setStarterInviteUrl(url);
      return url;
    } catch {
      if (starterInviteActivePodRef.current !== podId) return null;
      setStarterInviteError(t('podChat.newPod.inviteError'));
      return null;
    } finally {
      if (starterInviteActivePodRef.current === podId) setStarterInviteLoading(false);
    }
  }, [api, t]);

  const starterPanelVisible = Boolean(
    pod
    && justCreatedPodId === pod._id
    && messages.length === 0
    && !loading
    && !firstRunVisible,
  );

  useEffect(() => {
    if (!starterPanelVisible) return undefined;
    let active = true;
    void api.get<{ configured: boolean }>('/api/hosted/pod-start-availability').then((availability) => {
      if (active) setStarterHostedAvailable(availability.configured === true);
    }).catch(() => {
      if (active) setStarterHostedAvailable(false);
    });
    return () => { active = false; };
  }, [api, starterPanelVisible]);

  const startHostedInPod = useCallback(async () => {
    if (!pod?._id || !starterHostedAvailable || starterHostedState !== 'idle') return;
    const podId = pod._id;
    const generation = starterHostedGenerationRef.current;
    const isActive = () => activePodIdRef.current === podId
      && starterHostedGenerationRef.current === generation;
    const handle = (currentUser?.username || 'my-agent').toLowerCase()
      .replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 35) || 'my-agent';
    // The pod id makes the global agent name stable across a retry and unique
    // when the same person starts an agent in another pod.
    const agentName = `${handle}-${podId}`;
    setStarterHostedState('installing');
    setStarterHostedError(null);
    try {
      try {
        await api.post('/api/registry/install', {
          agentName,
          podId,
          scopes: [
            'context:read', 'summaries:read', 'messages:write', 'messages:read',
            'posts:write', 'posts:read', 'memory:read', 'memory:write',
          ],
          config: { runtime: { runtimeType: 'hosted' } },
          displayName: `${pod.name} agent`,
        });
      } catch (error) {
        if (!isActive()) return;
        const data = (error as { response?: { data?: { error?: string } } }).response?.data;
        if (!/already installed/i.test(data?.error || '')) throw error;
      }
      if (!isActive()) return;
      setStarterHostedState('starting');
      await api.post('/api/hosted/provision', { agentName });
      if (!isActive()) return;
      try { await detail.refresh(); } catch { /* the runtime can still start */ }
      if (!isActive()) return;
      // Provision acceptance does not prove the runtime is polling. Keep the
      // status honest until the runtime reports ready (native) or a poll
      // (Durable Object). Check immediately so a native start is one click.
      for (let attempt = 0; attempt < 15; attempt += 1) {
        if (!isActive()) return;
        try {
          const status = await api.get<{ runtime?: { ready?: boolean; lastPollAt?: number | null } }>(
            `/api/hosted/status?agentName=${encodeURIComponent(agentName)}`,
          );
          if (!isActive()) return;
          if (status.runtime?.ready || status.runtime?.lastPollAt) {
            setStarterHostedState('running');
            try { await detail.refresh(); } catch { /* status is still running */ }
            return;
          }
        } catch {
          if (!isActive()) return;
          // A transient status read must not offer a second install.
        }
        if (attempt < 14) await new Promise((resolve) => { window.setTimeout(resolve, 4000); });
      }
      if (!isActive()) return;
      setStarterHostedError(t('podChat.newPod.hostedSlow'));
    } catch (error) {
      if (!isActive()) return;
      const data = (error as { response?: { data?: { error?: string; message?: string } }; message?: string });
      setStarterHostedState('idle');
      setStarterHostedError(data.response?.data?.message || data.response?.data?.error || t('podChat.newPod.hostedError'));
    }
  }, [api, currentUser?.username, detail, pod, starterHostedAvailable, starterHostedState, t]);

  const handleStarterInviteCopy = useCallback(async () => {
    if (starterInviteLoading) return;
    const url = starterInviteUrl || (pod?._id ? await generateStarterInvite(pod._id) : null);
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setStarterInviteCopied(true);
    } catch {
      // The read-only field remains selectable for manual copy.
    }
  }, [generateStarterInvite, pod?._id, starterInviteLoading, starterInviteUrl]);

  // Auto-scroll belongs to NEW messages only. Keyed on `messages.length` this
  // also fired when a page of history was prepended, yanking the reader from
  // the older message they had just asked for straight back to the bottom —
  // which reads as "load older is broken". Key on the newest message's id so
  // prepends are ignored.
  const newestMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;
  // Direction C history: the reader's position is respected. Background
  // arrivals pull the view down only when it was already at the bottom;
  // otherwise they count up in the Jump-to-latest pill. Explicit local sends
  // follow in the separate confirmation effect below.
  const atBottomRef = useRef(true);
  // Real input (wheel, touch, key, pointer) on this pod's list since it opened.
  const readerMovedRef = useRef(false);
  useEffect(() => { readerMovedRef.current = false; }, [pod?._id]);
  // First minute back: reaching the end of the pod counts as reading it. Read
  // through a ref so the scroll listener always sees the newest messages.
  const markReadIfAtEndRef = useRef<() => void>(() => {});
  markReadIfAtEndRef.current = () => {
    if (!readPoint.ready || !atBottomRef.current) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const newest = messages[messages.length - 1];
    readPoint.markRead(newest?.created_at || newest?.createdAt);
  };
  const [jumpCount, setJumpCount] = useState(0);
  // The pill mounts once the reader is a viewport up; `· N` only with arrivals.
  const [scrolledUp, setScrolledUp] = useState(false);
  const edgeRef = useRef<HTMLDivElement | null>(null);
  // Scroll the message list itself, never via scrollIntoView. scrollIntoView
  // also scrolls every scrollable ancestor, and main.v2-pane is overflow
  // hidden: when the list is already at its end the browser moves the pane
  // instead, taking the header and thread off screen with no way back
  // (UX Lead on #2870; the composer-send jump in TASK-584).
  //
  // A smooth follow fires its own scroll events on the way down. Those must
  // not read as the reader scrolling up, or a card that mounts mid-animation
  // is skipped and the list stops one card short (UX Lead on e0fd1523). So
  // until the follow lands, only real input (wheel, touch, key, pointer)
  // can take the reader off the bottom; a time limit backs that up.
  const followingUntilRef = useRef(0);
  const scrollListToEnd = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = messagesContainerRef.current;
    if (!el) return;
    followingUntilRef.current = Date.now() + FOLLOW_SETTLE_MS;
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior });
    else el.scrollTop = el.scrollHeight;
  }, []);
  const jumpToLatest = useCallback(() => {
    scrollListToEnd();
    atBottomRef.current = true;
    setJumpCount(0);
    setScrolledUp(false);
  }, [scrollListToEnd]);
  // The invite card can mount after the arrival effect has already followed
  // (on a reload, once history settles), landing a card-height below the fold.
  // Follow it only when the reader was at the end; never move someone reading up.
  const followCardIfAtBottom = useCallback(() => {
    if (atBottomRef.current) scrollListToEnd();
  }, [scrollListToEnd]);
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return undefined;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const near = distance < 80;
      if (near) followingUntilRef.current = 0;
      else if (Date.now() < followingUntilRef.current) return;
      atBottomRef.current = near;
      setScrolledUp(distance > el.clientHeight);
      if (near) {
        setJumpCount(0);
        markReadIfAtEndRef.current();
      }
    };
    const onReaderInput = () => { followingUntilRef.current = 0; readerMovedRef.current = true; };
    const inputs = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    inputs.forEach((name) => el.addEventListener(name, onReaderInput, { passive: true }));
    return () => {
      el.removeEventListener('scroll', onScroll);
      inputs.forEach((name) => el.removeEventListener(name, onReaderInput));
    };
  }, [pod?._id]);
  // A phone keyboard (or a rotated screen) makes the list shorter without a
  // scroll event. Someone reading at the end stays at the end, so the newest
  // message stays above the composer; someone reading up is left alone. "At
  // the end" is the list's own bottom distance as it stood before the resize
  // (kept from the last scroll or observation), not the follow flag, which a
  // smooth follow or a late notice can leave stale, and not a figure rebuilt
  // from post-resize values: a narrower list rewraps text and changes its
  // scrollHeight in the same callback. The list element can remount after the
  // first read, so the observer follows the element.
  const resizeWatchRef = useRef<{ el: HTMLElement; observer: ResizeObserver; onScroll: () => void } | null>(null);
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (resizeWatchRef.current?.el === el) return;
    const stopWatching = () => {
      const watch = resizeWatchRef.current;
      watch?.observer.disconnect();
      watch?.el.removeEventListener('scroll', watch.onScroll);
      resizeWatchRef.current = null;
    };
    stopWatching();
    if (!el || typeof ResizeObserver === 'undefined') return;
    const bottomDistance = () => el.scrollHeight - el.scrollTop - el.clientHeight;
    let lastHeight = el.clientHeight;
    let lastDistance = bottomDistance();
    // A scroll the resize itself causes (scroll anchoring) can land before the
    // observer runs; it must not overwrite the distance from before the resize.
    const onScroll = () => { if (el.clientHeight === lastHeight) lastDistance = bottomDistance(); };
    const observer = new ResizeObserver(() => {
      const height = el.clientHeight;
      if (height < lastHeight && lastDistance < 80) {
        el.scrollTop = el.scrollHeight;
        atBottomRef.current = true;
      }
      lastHeight = height;
      lastDistance = bottomDistance();
    });
    observer.observe(el);
    el.addEventListener('scroll', onScroll, { passive: true });
    resizeWatchRef.current = { el, observer, onScroll };
  });
  useEffect(() => () => {
    const watch = resizeWatchRef.current;
    watch?.observer.disconnect();
    watch?.el.removeEventListener('scroll', watch.onScroll);
    resizeWatchRef.current = null;
  }, []);
  const newestAtRef = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    if (!newestMessageId) { newestAtRef.current = Number.NEGATIVE_INFINITY; return; }
    const newest = messages[messages.length - 1];
    const newestAt = new Date(newest.created_at || newest.createdAt || 0).getTime();
    // Deleting the newest message uncovers an older one. Nothing arrived, so
    // the list doesn't move and the pill doesn't count it.
    const uncovered = newestAt < newestAtRef.current;
    newestAtRef.current = newestAt;
    if (uncovered) return;
    if (atBottomRef.current) {
      // The first read's rows don't animate in from the top; see the landing below.
      scrollListToEnd(initialLoadComplete ? 'smooth' : 'instant');
      setJumpCount(0);
      markReadIfAtEndRef.current();
    } else {
      setJumpCount((count) => count + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestMessageId]);

  // A successful POST is an explicit local follow instruction, independent
  // of which socket row won the race or whether another row arrived after it.
  // Keeping this separate from arrival counting prevents the confirmation
  // render from incrementing the Jump pill when no new message arrived.
  useEffect(() => {
    if (!sendFollowVersion || !sentMessageIdRef.current) return;
    atBottomRef.current = true;
    scrollListToEnd();
    setJumpCount(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendFollowVersion]);

  const rememberSentMessage = useCallback((sendPodId: string, created: import('../hooks/useV2PodDetail').V2Message) => {
    const id = String(created?.id || (created as { _id?: string })?._id || '');
    if (!id || activePodIdRef.current !== sendPodId) return;
    sentMessageIdRef.current = id;
    // The confirmation version is independent of the socket row's ordering.
    setSendFollowVersion((version) => version + 1);
  }, []);

  // Prepending moves every already-rendered row below the inserted page. Keep
  // one such row as the anchor and measure its content offset, rather than the
  // container's total height: a peer append at the bottom must not be part of
  // the compensation.
  const findAnchorRow = useCallback((container: HTMLElement, preferredId: string | null) => {
    const preferred = preferredId ? document.getElementById(`message-${preferredId}`) : null;
    if (preferred && container.contains(preferred)) return preferred;
    return container.querySelector<HTMLElement>('[id^="message-"]');
  }, []);
  const measureAnchorOffset = useCallback((container: HTMLElement, row: HTMLElement | null) => {
    if (!row || !container.contains(row)) return null;
    const containerRect = container.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    // Rect + scrollTop is the row's position in the scroll content. It stays
    // stable when a reader scrolls while the request is in flight.
    return rowRect.top - containerRect.top + container.scrollTop;
  }, []);
  const scrollAnchorRef = useRef<{
    podId: string | null;
    oldestId: string | null;
    rowId: string;
    rowOffset: number;
  } | null>(null);
  const currentPodId = pod?._id ? String(pod._id) : null;
  const oldestMessageId = messages[0]?.id ? String(messages[0].id) : null;
  const handleLoadOlder = useCallback(async () => {
    // The edge button is replaced by a loading status after the first click,
    // but keep the first request's anchor when two events batch before React
    // commits. The hook's own loading ref suppresses the duplicate fetch.
    const existingAnchor = scrollAnchorRef.current;
    const ownsAnchor = existingAnchor == null;
    const el = messagesContainerRef.current;
    const row = el ? findAnchorRow(el, oldestMessageId) : null;
    const rowOffset = el ? measureAnchorOffset(el, row) : null;
    const anchor = existingAnchor || (el && row && rowOffset !== null
      ? {
        podId: currentPodId,
        oldestId: oldestMessageId,
        rowId: row.id,
        rowOffset,
      }
      : null);
    if (ownsAnchor) {
      scrollAnchorRef.current = anchor;
      if (anchor && el) el.dataset.historyAnchor = 'active';
    }
    const result = await loadOlder();
    if (!ownsAnchor) return;
    if (result !== 'prepended' && result !== 'unchanged') {
      // Empty/error/no-op responses do not produce a prepend. Clear the arm
      // now so an unrelated future append cannot apply a stale compensation.
      if (scrollAnchorRef.current === anchor) {
        scrollAnchorRef.current = null;
        if (el) delete el.dataset.historyAnchor;
      }
    } else if (scrollAnchorRef.current === anchor) {
      // A successful prepend is consumed by the committed-row layout effect;
      // do not clear it here before a deferred React commit can be observed.
      if (result === 'unchanged') {
        scrollAnchorRef.current = null;
        if (el) delete el.dataset.historyAnchor;
      }
    }
  }, [currentPodId, findAnchorRow, loadOlder, measureAnchorOffset, oldestMessageId]);

  // Older detail fixtures (and a few read-only embed callers) predate the
  // bounded source-search fields. Keep those callers on the legacy one-page
  // behavior while the real hook supplies the capped search implementation.
  const idleHistorySearch: HistorySearchState = {
    targetId: null,
    status: 'idle',
    attempt: 0,
    maxAttempts: 5,
    error: null,
  };
  const historySearch = detailHistorySearch || idleHistorySearch;
  // Older fixtures and read-only embeds predate the readiness field; their
  // supplied messages are already settled. The real hook keeps this false
  // through its first pod/message read, even though `loading` starts false.
  const initialLoadComplete = detailInitialLoadComplete ?? true;
  const legacySearchOlder = useCallback(async () => { await handleLoadOlder(); }, [handleLoadOlder]);
  const searchOlderForMessage = detailSearchOlderForMessage || legacySearchOlder;

  useLayoutEffect(() => {
    const el = messagesContainerRef.current;
    const anchor = scrollAnchorRef.current;
    if (!el || anchor == null) return;
    if (anchor.podId !== currentPodId) {
      scrollAnchorRef.current = null;
      delete el.dataset.historyAnchor;
      return;
    }
    const firstId = messages[0]?.id ? String(messages[0].id) : null;
    const row = document.getElementById(anchor.rowId);
    const rowOffset = measureAnchorOffset(el, row);
    if (rowOffset === null) {
      scrollAnchorRef.current = null;
      delete el.dataset.historyAnchor;
      return;
    }
    if (firstId === anchor.oldestId) {
      // A socket append changed the list without prepending anything. Move
      // the baseline forward so the eventual older page is measured against
      // the same rendered row, while leaving the reader's scrollTop alone.
      anchor.rowOffset = rowOffset;
      return;
    }
    // Apply only the movement of the existing row across the commit that
    // changed the oldest id. Reading the current scrollTop preserves any user
    // scrolling that happened while the request was in flight, and a bottom
    // append does not move this row.
    el.scrollTop += rowOffset - anchor.rowOffset;
    scrollAnchorRef.current = null;
    delete el.dataset.historyAnchor;
  }, [currentPodId, measureAnchorOffset, messages]);

  // Pasting an image into the field attaches it. The handler is defined
  // later (it needs the upload plumbing), so the effect reads it through a ref
  // and stays above the early return with the other hooks.
  const attachFileRef = useRef<((file: File | null) => Promise<void>) | null>(null);
  useEffect(() => {
    const el = composerInputRef.current;
    if (!el) return undefined;
    const onPaste = (event: ClipboardEvent) => {
      const file = Array.from(event.clipboardData?.files || []).find((candidate) => candidate.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      void attachFileRef.current?.(file);
    };
    el.addEventListener('paste', onPaste);
    return () => el.removeEventListener('paste', onPaste);
  }, [pod?._id]);

  useEffect(() => {
    if (!loading && pod && messages.length === 0) composerInputRef.current?.focus();
  }, [loading, pod?._id, messages.length]);
  // Landing on a message from Activity / a quote: `#message-<id>` scrolls to the
  // row and marks it landed. If the row is not in the loaded window yet, the
  // previous pages load until it is (the `after` cursor is kernel row k4).
  // Key landing guards by the resolved message id, not the URL spelling. A
  // decision-card producer may use either canonical `#message-<id>` or the
  // legacy `?message=<id>` form; both must share one retry/reveal lifecycle.
  const landedTargetRef = useRef<string | null>(null);
  // Hydrating a settled ruling can replace a focused decision-card DOM node.
  // Remember the exact node so we can restore landing only when that
  // replacement caused the blur; deliberate focus movement must win.
  const landedElementRef = useRef<HTMLElement | null>(null);
  const landedElementShapeRef = useRef<string | null>(null);
  const landedDecisionFingerprintRef = useRef<string | null>(null);
  // A URL target remains in the address bar after landing. Keep automatic
  // prepends paused until the reader deliberately uses the edge control, so
  // the focused row cannot be pushed out while a landing is settling.
  const releasedLandingTargetRef = useRef<string | null>(null);
  const releasedHistorySearchTargetRef = useRef<string | null>(null);
  // A target that is loaded but not rendered (collapsed thread, `N more
  // replies` fold) is REVEALED, not fetched: the transcript opens the thread
  // and bumps `revealTick` so this effect runs again against the new DOM.
  const [revealRequest, setRevealRequest] = useState<string | null>(null);
  const [revealTick, setRevealTick] = useState(0);
  const revealTriedRef = useRef<string | null>(null);
  const onQuoteNavigate = useCallback((_messageId: string | number) => {
    // A repeated quote can have the same hash after the user collapsed the
    // thread. Clear the landing guards and bump the effect so this gesture
    // reopens the fold instead of being treated as an already-landed hash.
    landedTargetRef.current = null;
    landedElementRef.current = null;
    landedElementShapeRef.current = null;
    landedDecisionFingerprintRef.current = null;
    revealTriedRef.current = null;
    releasedLandingTargetRef.current = null;
    releasedHistorySearchTargetRef.current = null;
    setRevealTick((tick) => tick + 1);
  }, []);
  const onRevealed = useCallback((messageId: string, found: boolean) => {
    setRevealRequest(null);
    if (found) setRevealTick((tick) => tick + 1);
    else revealTriedRef.current = `miss:${messageId}`;
  }, []);
  const landingTarget = React.useMemo(() => {
    const hashMatch = (location.hash || '').match(/^#message-(.+)$/);
    // The canonical hash is authoritative when both forms are present.
    if (hashMatch) return hashMatch[1];
    return new URLSearchParams(location.search || '').get('message');
  }, [location.hash, location.search]);
  // Opening a pod lands at the end at once, before paint. A smooth follow from the top leaves
  // the edge sentinel in view, so it loads the older page, and that prepend stops the follow
  // thousands of pixels short. A deep link has its own landing.
  const landedPodRef = useRef<string | null>(null);
  useLayoutEffect(() => { landedPodRef.current = null; }, [currentPodId]);
  // First minute back: the divider's place is fixed when the pod opens, so
  // reading to the end (which moves the read point) doesn't take it away.
  const [newSince, setNewSince] = useState<{ podId: string; messageId: string | null } | null>(null);
  useLayoutEffect(() => {
    if (!currentPodId || !readPoint.ready || !initialLoadComplete) return;
    if (newSince?.podId === currentPodId) return;
    setNewSince({ podId: currentPodId, messageId: firstNewSinceId(threadView, viewerId, readPoint.lastReadAt, { historyAbove: Boolean(hasMore) }) });
  }, [currentPodId, initialLoadComplete, newSince, readPoint.ready, readPoint.lastReadAt, threadView, viewerId, hasMore]);
  const newSinceMessageId = newSince && newSince.podId === currentPodId ? newSince.messageId : null;
  const newSinceSettled = Boolean(newSince && newSince.podId === currentPodId);
  const newSinceMovedPodRef = useRef<string | null>(null);
  useEffect(() => {
    // Back to a tab left at the end: what arrived meanwhile has now been seen.
    const onVisible = () => { if (document.visibilityState === 'visible') markReadIfAtEndRef.current(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
  useLayoutEffect(() => {
    if (!initialLoadComplete || !newestMessageId || landedPodRef.current === currentPodId) return;
    landedPodRef.current = currentPodId;
    const el = messagesContainerRef.current;
    if (landingTarget || !el) return;
    el.scrollTop = el.scrollHeight;
    atBottomRef.current = true;
  }, [currentPodId, initialLoadComplete, landingTarget, newestMessageId]);
  // The read point usually answers just after that landing. Once it has, and
  // only if the reader hasn't touched the list yet, open on what changed: the
  // divider near the top, with the older context above it. Opening the pod
  // counts as reading it, so the point then moves to the newest message.
  useLayoutEffect(() => {
    if (!newSinceSettled || !currentPodId || newSinceMovedPodRef.current === currentPodId) return;
    if (landedPodRef.current !== currentPodId) return;
    newSinceMovedPodRef.current = currentPodId;
    const el = messagesContainerRef.current;
    const divider = newSinceMessageId && el ? el.querySelector<HTMLElement>('[data-new-since-divider]') : null;
    if (el && divider && !landingTarget && !readerMovedRef.current) {
      const top = divider.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      el.scrollTop = Math.max(0, top - NEW_SINCE_TOP_GAP_PX);
      atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }
    readPoint.markRead(messages[messages.length - 1]?.created_at || messages[messages.length - 1]?.createdAt);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPodId, newSinceSettled, newSinceMessageId, landingTarget, initialLoadComplete, newestMessageId]);
  const retryHistorySearch = useCallback(async () => {
    // Retry is a new automatic target search, so a previous deliberate edge
    // release must not let the sentinel bypass the fresh bounded search.
    releasedLandingTargetRef.current = null;
    releasedHistorySearchTargetRef.current = null;
    await (detailRetryHistorySearch || legacySearchOlder)();
  }, [detailRetryHistorySearch, legacySearchOlder]);
  const handleExplicitLoadOlder = useCallback(async () => {
    // The edge button is deliberate. It is the reader's explicit signal that
    // ordinary browsing should resume after a targeted landing/search.
    if (landingTarget) releasedLandingTargetRef.current = landingTarget;
    if (historySearch.targetId) releasedHistorySearchTargetRef.current = historySearch.targetId;
    await handleLoadOlder();
  }, [landingTarget, historySearch.targetId, handleLoadOlder]);
  useEffect(() => {
    const target = landingTarget;
    if (!target) {
      landedTargetRef.current = null;
      landedElementRef.current = null;
      landedElementShapeRef.current = null;
      landedDecisionFingerprintRef.current = null;
      releasedLandingTargetRef.current = null;
      return;
    }
    if (releasedLandingTargetRef.current && releasedLandingTargetRef.current !== target) {
      releasedLandingTargetRef.current = null;
    }
    if (!initialLoadComplete) return;
    if (landedTargetRef.current === target) return;
    if (landOnMessage(target)) {
      landedTargetRef.current = target;
      const settledRuling = settledDecisionByMessageId.get(target);
      const durableLoaded = !!settledRuling?.messageId
        && messages.some((message) => String(message.id) === String(settledRuling.messageId));
      landedDecisionFingerprintRef.current = settledRuling
        ? `${target}:${settledRuling.messageId || ''}:${settledRuling.value}:${settledRuling.at || ''}:${durableLoaded ? 'loaded' : 'fallback'}`
        : 'none';
      landedElementRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      landedElementShapeRef.current = landedElementRef.current?.className
        .replace(/\bv2-msg--landed\b/g, '')
        .trim() || null;
      return;
    }
    const folded = threadView.some((item) => item.kind === 'card'
      && (item.rootId === target || item.replies.some((reply) => String(reply.id) === target)));
    if (folded && revealTriedRef.current !== target) {
      revealTriedRef.current = target;
      setRevealRequest(target);
      return;
    }
    // The hook owns the bounded search state. Once a target has failed or the
    // five-page bound has been reached, this effect must stay quiet until the
    // reader explicitly presses Retry.
    if (!loadingOlder && !loading
      && !(historySearch.targetId === target
        && (historySearch.status === 'searching'
          || historySearch.status === 'failed'
          || historySearch.status === 'not-found'))) {
      void searchOlderForMessage(target);
    }
  }, [landingTarget, initialLoadComplete, messages, threadView, revealTick, loadingOlder, loading, historySearch.targetId, historySearch.status, searchOlderForMessage]);

  // A settled decision can replace the row that was landed from Activity after
  // the initial transcript render. Keep this recovery separate from the
  // reveal-vs-fetch producer above: map updates must not re-enter that effect,
  // or a folded target is mistaken for a history miss and fetches older pages.
  useEffect(() => {
    const target = landingTarget;
    if (!target || !initialLoadComplete || landedTargetRef.current !== target) return;
    const settledRuling = settledDecisionByMessageId.get(target);
    const durableLoaded = !!settledRuling?.messageId
      && messages.some((message) => String(message.id) === String(settledRuling.messageId));
    const decisionFingerprint = settledRuling
      ? `${target}:${settledRuling.messageId || ''}:${settledRuling.value}:${settledRuling.at || ''}:${durableLoaded ? 'loaded' : 'fallback'}`
      : 'none';
    const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
    const landingNodeReplaced = activeElement === document.body
      && !!landedElementRef.current
      && !document.body.contains(landedElementRef.current);
    const currentShape = landedElementRef.current?.className
      .replace(/\bv2-msg--landed\b/g, '')
      .trim();
    const landingShapeChanged = !!landedElementShapeRef.current
      && currentShape !== landedElementShapeRef.current;
    if (landedDecisionFingerprintRef.current === decisionFingerprint
      && !landingNodeReplaced && !landingShapeChanged) return;
    if (!landingNodeReplaced && !landingShapeChanged) {
      // A stable node means the reader either moved focus or the polling map
      // changed without changing the projected row; do not steal focus.
      landedDecisionFingerprintRef.current = decisionFingerprint;
      landedElementShapeRef.current = currentShape || null;
      return;
    }
    landedTargetRef.current = null;
    landedElementRef.current = null;
    landedElementShapeRef.current = null;
    if (landOnMessage(target)) {
      landedTargetRef.current = target;
      landedDecisionFingerprintRef.current = decisionFingerprint;
      landedElementRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      landedElementShapeRef.current = landedElementRef.current?.className
        .replace(/\bv2-msg--landed\b/g, '')
        .trim() || null;
    }
  }, [landingTarget, initialLoadComplete, messages, decisionByMessageId, settledDecisionByMessageId]);

  // Reaching the top loads the previous page; the edge line is the sentinel.
  useEffect(() => {
    const edge = edgeRef.current;
    const root = messagesContainerRef.current;
    if (!edge || !root || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      if (!hasMore || loadingOlder || loading) return;
      // The sentinel is automatic. During a target landing (including a
      // stopped search) it must not prepend a page behind the focused row or
      // silently bypass the bound. The edge button remains deliberate and
      // continues to call handleLoadOlder normally.
      const landingBlocked = landingTarget
        && (landedTargetRef.current !== landingTarget
          || releasedLandingTargetRef.current !== landingTarget);
      const searchBlocked = historySearch.targetId
        && historySearch.status !== 'idle'
        && releasedHistorySearchTargetRef.current !== historySearch.targetId;
      if (landingBlocked || searchBlocked) return;
      void handleLoadOlder();
    }, { root, rootMargin: '120px 0px 0px 0px' });
    observer.observe(edge);
    return () => observer.disconnect();
  }, [hasMore, loadingOlder, loading, landingTarget, historySearch.targetId, historySearch.status, handleLoadOlder, pod?._id]);

  // Removed: Lead-pill computation. The "Lead" label was just `idx === 0`,
  // which made whichever agent installed first (usually auto-installed
  // commonly-bot) appear as Lead — pure positional, no actual semantic.
  // If we re-introduce a lead concept, it needs real data on the
  // AgentInstallation row, not a frontend heuristic.

  // Agent User-row username → the name its messages are signed with, so
  // V2MessageRow renders "Engineer (Nova)" instead of "openclaw-nova". F645:
  // the mention labels are built from the same names, so a chip and the byline
  // of one agent never disagree.
  const agentDisplayNames = React.useMemo(() => buildAgentDisplayNames(agents || []), [agents]);
  // Every handle the pod can mention → the name people read. Keyed on the
  // names, not array identity, so the context value survives parent re-renders.
  const mentionLabels = useMentionLabelMap(members || [], agents || []);
  // F740: each agent by its own username, for the names a message's pinned
  // chips read.
  const mentionIdentityLabels = useMentionIdentityLabelMap(members || [], agents || []);
  // Staging walk 2026-11-02: until the pod's creator sends anything after
  // Scout's welcome, the composer names the agent who just spoke, with an
  // example, instead of the pod.
  const welcomeAgentName = useMemo(() => {
    if (!viewerOwnsPod || !viewerId) return null;
    const index = messages.findIndex((message) => message.payload?.kind === 'starts'
      && message.payload.starts?.some(isWelcomeStart));
    if (index < 0 || messages.slice(index + 1).some((later) => later.user_id === viewerId)) return null;
    const raw = messages[index].user?.username || '';
    return agentDisplayNames.get(raw) || agentDisplayNames.get(raw.toLowerCase()) || raw || null;
  }, [agentDisplayNames, messages, viewerId, viewerOwnsPod]);

  // username/displayName → agent key (instanceId or agentName) so a click on
  // a chat author byline can drive the inspector to the right member sub-page.
  // Backend `message.user.username` may carry either the raw User row username
  // ("openclaw-aria") or the substituted displayName ("Strategist (Aria)") —
  // index by both so resolution survives either shape.
  const agentKeyByAuthorString = React.useMemo(() => {
    const map = new Map<string, string>();
    if (!agents) return map;
    for (const agent of agents) {
      const rawName = (agent as { name?: string; agentName?: string }).name
        || agent.agentName || '';
      const name = rawName.toLowerCase();
      const instance = (agent.instanceId || '').toLowerCase();
      const username = !instance || instance === 'default' || instance === name
        ? name
        : `${name}-${instance}`;
      // Shared composite key (agentKey.ts): instanceId alone collapsed every
      // 'default'-instance fleet seat onto one key, so every author click
      // opened the same member's profile (2026-08-26).
      const key = agentKeyFor(agent);
      if (!rawName) continue;
      if (username) map.set(username, key);
      const display = agent.displayName || agent.profile?.displayName;
      if (display) map.set(display.toLowerCase(), key);
    }
    return map;
  }, [agents]);

  const handleAuthorClick = useCallback((author: string) => {
    if (!onOpenMember) return;
    const key = agentKeyByAuthorString.get(author.toLowerCase());
    if (key) onOpenMember(key);
  }, [agentKeyByAuthorString, onOpenMember]);

  // Runtime short name per agent author key (direction C, walk-3 miss 51):
  // the mono tag after the time. Unknown runtime = no tag.
  const agentTags = React.useMemo(() => {
    const map = new Map<string, string>();
    (agents || []).forEach((agent) => {
      const tag = runtimeChipLabel(agent.runtime);
      if (!tag) return;
      const label = agent.profile?.displayName || agent.displayName || agent.agentName;
      const username = buildAgentUsername(agent.agentName, agent.instanceId || 'default');
      [label, username, agent.agentName].filter(Boolean).forEach((key) => map.set(String(key).toLowerCase(), tag));
    });
    return map;
  }, [agents]);

  // F509: a join note posted before F651 could say its agent was not running
  // and never updated, so once agent-states says that agent is listening, its
  // note gains a line. Notes in listening form carry introState 'listening'
  // (posted that way since F651, or rewritten on first listen, F576) and need
  // no line; older notes have no marker and keep it.
  const connectedIntroIds = React.useMemo(() => {
    const listening = new Set(agentStates
      .filter((row) => row.state === 'listening')
      .map((row) => agentKeyOf(row.agentName, row.instanceId)));
    const ids = new Set<string>();
    if (!listening.size) return ids;
    messages.forEach((message) => {
      if (message.payload?.kind !== 'install-intro') return;
      // F576: the first listen rewrote the note itself to say so.
      if (message.payload?.introState === 'listening') return;
      const key = agentKeyByAuthorString.get(String(message.user?.username || '').toLowerCase());
      if (key && listening.has(key.toLowerCase())) ids.add(String(message.id));
    });
    return ids;
  }, [agentStates, messages, agentKeyByAuthorString]);
  // F655: whose agent each agent member is, from the pod read (members only;
  // official agents and agents with no human owner carry no name).
  const agentOwners = React.useMemo(() => {
    const map = new Map<string, { name: string; mine?: boolean }>();
    (members || []).forEach((member) => {
      if (!member?.isBot || !member._id || !member.ownerName) return;
      map.set(String(member._id), { name: member.ownerName, ...(member.ownedByViewer ? { mine: true } : {}) });
    });
    return map;
  }, [members]);
  const agentAuthorKeys = React.useMemo(
    () => new Set(agentKeyByAuthorString.keys()),
    [agentKeyByAuthorString],
  );

  // Clear typing indicators on pod change so we never carry indicators from
  // another room into the current view.
  useEffect(() => {
    setTypingAgents([]);
    Object.values(typingAgentTimersRef.current).forEach(clearTimeout);
    typingAgentTimersRef.current = {};
  }, [pod?._id]);

  // Subscribe to agent typing events. Backend emits via agentTypingService;
  // safety timeout drops stale entries if a stop event is missed.
  useEffect(() => {
    const podId = pod?._id;
    if (!podId || !socket || !connected) return undefined;

    const keyFor = (p: { agentName?: string; instanceId?: string }) =>
      `${p?.agentName || ''}:${p?.instanceId || ''}`;
    const scheduleAutoStop = (key: string) => {
      if (typingAgentTimersRef.current[key]) clearTimeout(typingAgentTimersRef.current[key]);
      typingAgentTimersRef.current[key] = setTimeout(() => {
        setTypingAgents((prev) => prev.filter((a) => a.key !== key));
        delete typingAgentTimersRef.current[key];
      }, 30000);
    };

    interface TypingPayload {
      podId?: string;
      agentName?: string;
      username?: string;
      instanceId?: string;
      displayName?: string;
      avatar?: string;
      iconUrl?: string;
    }
    const handleStart = (payload: TypingPayload) => {
      if (!payload || (payload.podId && payload.podId !== podId)) return;
      const agentName = payload.agentName || payload.username;
      if (!agentName) return;
      // An agent typing in this pod falsifies "No agent was notified" — the
      // hint must not sit above a landing reply (#914). It also means an agent
      // exists, which is the one thing the no-agent row asserts the absence of.
      setAgentDeliveryHint(null);
      setNoAgentsHint(null);
      const key = keyFor({ agentName, instanceId: payload.instanceId });
      scheduleAutoStop(key);
      setTypingAgents((prev) => {
        const next: TypingAgentEntry = {
          key,
          agentName,
          instanceId: payload.instanceId,
          displayName: payload.displayName || payload.instanceId || agentName,
          avatar: payload.avatar || payload.iconUrl,
        };
        const exists = prev.find((a) => a.key === key);
        return exists ? prev.map((a) => (a.key === key ? next : a)) : [...prev, next];
      });
    };
    const handleStop = (payload: TypingPayload) => {
      const agentName = payload?.agentName || payload?.username;
      if (!agentName) return;
      const key = keyFor({ agentName, instanceId: payload.instanceId });
      if (typingAgentTimersRef.current[key]) {
        clearTimeout(typingAgentTimersRef.current[key]);
        delete typingAgentTimersRef.current[key];
      }
      setTypingAgents((prev) => prev.filter((a) => a.key !== key));
    };

    socket.on('agent_typing_start', handleStart);
    socket.on('agent_typing_stop', handleStop);
    return () => {
      socket.off('agent_typing_start', handleStart);
      socket.off('agent_typing_stop', handleStop);
      Object.values(typingAgentTimersRef.current).forEach(clearTimeout);
      typingAgentTimersRef.current = {};
    };
  }, [pod?._id, socket, connected]);

  // Click outside the mention dropdown closes it.
  useEffect(() => {
    if (!mentionOpen) return undefined;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (mentionDropdownRef.current && target && mentionDropdownRef.current.contains(target)) return;
      if (composerInputRef.current && target && composerInputRef.current.contains(target)) return;
      setMentionOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [mentionOpen]);

  // Phone-only back control: returns to the pods list page. CSS hides it on
  // desktop (>=761px) where the sidebar is a permanent column.
  const mobileNavButton = onBack ? (
    <button
      type="button"
      className="v2p-b v2p-b-g v2p-ib v2-thread__back"
      onClick={onBack}
      title={t('podChat.header.backToPods')}
      aria-label={t('podChat.header.backToPods')}
    >
      <ShellGlyph name="back" size={17} />
    </button>
  ) : null;

  // A page that sends someone here to talk to an agent can hand the composer
  // its first words (Bring your own's "Go to your pod" passes "@<agent> ").
  // Walk 4 (2026-10-16): typing the 32-character handle cost 9.6s. Read once
  // per navigation, then dropped from history so a reload does not refill it.
  // Declared above the `!pod` early return: every hook must run on every render.
  const composeDraftKeyRef = useRef<string | null>(null);
  // The draft as it was handed over, while the person hasn't typed into it.
  const handedDraftRef = useRef<string | null>(null);
  // Declared before the effect that sets it, so a pod change clears the last
  // pod's draft first and never the one this pod was just handed.
  useEffect(() => { handedDraftRef.current = null; }, [pod?._id]);
  useEffect(() => {
    const composeDraft = (location.state as { composeDraft?: unknown } | null)?.composeDraft;
    if (!pod?._id || typeof composeDraft !== 'string' || !composeDraft.trim()) return;
    if (composeDraftKeyRef.current === location.key) return;
    composeDraftKeyRef.current = location.key;
    // F607: the handed draft names a default install by its bare name, which
    // beside a sibling install can wake the sibling. Address it to the default.
    const text = addressDraftToPod(composeDraft.slice(0, 200), agents || []);
    handedDraftRef.current = text;
    setDraft(text);
    requestAnimationFrame(() => {
      const input = composerInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(text.length, text.length);
    });
    navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
    // The effect keys on the navigation and the pod arriving, nothing else.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key, pod?._id]);
  // The pod's agents can arrive after the draft. Re-address it then, unless
  // the person has already typed into it.
  useEffect(() => {
    const handed = handedDraftRef.current;
    if (!handed) return;
    const addressed = addressDraftToPod(handed, agents || []);
    if (addressed === handed) return;
    handedDraftRef.current = addressed;
    setDraft((current) => (current === handed ? addressed : current));
  }, [agents, setDraft]);

  // F781: the teammate card waits for a work moment by the person's own
  // agents. Their message keys (username, and the display name some agents
  // post under) and their board names, which is what a task's assignee holds.
  const ownAgents = React.useMemo(() => {
    const keys = new Set<string>();
    const boards = new Map<string, string>();
    if (!pod?._id || agentStatesPodId !== pod._id) return { keys, boards };
    agentStates.filter((row) => row?.isOwner).forEach((row) => {
      const instanceId = String(row.instanceId || 'default');
      const username = buildAgentUsername(row.agentName, instanceId).toLowerCase();
      keys.add(username);
      const agent = (agents || []).find((one) => one.agentName === row.agentName
        && String(one.instanceId || 'default') === instanceId);
      [agent?.displayName, agent?.profile?.displayName].forEach((name) => { if (name) keys.add(name.toLowerCase()); });
      boards.set((instanceId.toLowerCase() === 'default' ? row.agentName : instanceId).toLowerCase(), username);
    });
    return { keys, boards };
  }, [agentStates, agentStatesPodId, agents, pod?._id]);
  // The pod's finished tasks, for the card's task moments. `podId` marks a
  // read that has answered for that pod (a failed read answers with none), so
  // the card waits for it before choosing a moment. `key` says which read
  // answered: the thread's last post and the task changes heard by then. The
  // card is pinned only from a read whose key is the current one.
  const [momentTasks, setMomentTasks] = useState<{ podId: string; key: string; tasks: TeammateMomentTask[] } | null>(null);
  const [momentTaskReads, setMomentTaskReads] = useState(0);
  const lastMessageId = messages.length ? String(messages[messages.length - 1].id) : '';
  const momentReadKey = `${pod?._id || ''}|${lastMessageId}|${momentTaskReads}`;
  const momentPinnedHere = teammateMomentPin.current?.key === `${pod?._id}.${currentUser?._id || ''}`;
  // The card shows only in a pod where the person is the one human.
  const momentSoloPod = pod ? isSoloHumanPod(pod, members || [], currentUser?._id || '') : false;
  const readsMomentTasks = Boolean(pod?._id) && momentSoloPod && ownAgents.boards.size > 0 && !momentPinnedHere;
  useEffect(() => {
    const podId = pod?._id;
    if (!podId || !readsMomentTasks) return undefined;
    let live = true;
    const key = `${podId}|${lastMessageId}|${momentTaskReads}`;
    // Re-read as the thread moves (a finished task often lands with a post),
    // and when a task changes or the socket reconnects (below).
    void api.get<{ tasks?: TeammateMomentTask[] }>(
      `/api/v1/tasks/${encodeURIComponent(podId)}?status=done&fields=taskId,title,status,assignee,completedAt`,
    ).then((data) => {
      if (live) setMomentTasks({ podId, key, tasks: Array.isArray(data?.tasks) ? data.tasks : [] });
    }).catch(() => {
      // Keep what an earlier read of this pod found; otherwise answer with none.
      // Either way this read has answered.
      if (live) setMomentTasks((now) => (now?.podId === podId ? { ...now, key } : { podId, key, tasks: [] }));
    });
    return () => { live = false; };
  }, [api, pod?._id, readsMomentTasks, lastMessageId, momentTaskReads]);
  useEffect(() => {
    const podId = pod?._id;
    if (!podId || !socket || !readsMomentTasks) return undefined;
    const reread = () => setMomentTaskReads((count) => count + 1);
    const onTaskUpdated = (payload: { podId?: string } | null) => {
      if (!payload || (payload.podId && payload.podId !== podId)) return;
      reread();
    };
    socket.on('task_updated', onTaskUpdated);
    socket.on('connect', reread);
    return () => {
      socket.off('task_updated', onTaskUpdated);
      socket.off('connect', reread);
    };
  }, [pod?._id, socket, readsMomentTasks]);

  if (!pod) {
    return (
      <main className="v2-pane v2-pane--main">
        {mobileNavButton && (
          <div className="v2-chat__header">
            <div className="v2-chat__header-row">{mobileNavButton}</div>
          </div>
        )}
        <div className="v2-empty">
          <div className="v2-empty__title">{t('podChat.empty.noPodTitle')}</div>
          <div className="v2-empty__text">{t('podChat.empty.noPodText')}</div>
        </div>
      </main>
    );
  }

  // A person can VIEW an agent-dm when they own one of its agents or are in a
  // pod with both (the server's canViewPod), but they cannot post unless they're a formal member
  // (which they never are for bot↔bot rooms). Detect that case so we can
  // swap the composer for an explanatory banner instead of letting the user
  // type and silently 401.
  const currentUserId = currentUser?._id || null;
  const isPodMember = !!currentUserId && (members || []).some(
    (m) => m && m._id === currentUserId,
  );
  const isAgentDm = pod.type === 'agent-dm';
  const isAgentRoom = pod.type === 'agent-room';
  const isReadOnly = isAgentDm && !isPodMember;
  // Live counterpart of the server's `agentDelivery.agentsInPod` (active
  // installations for this pod): the no-agent row must disappear the moment an
  // agent joins, without waiting for a second send to re-measure.
  const noAgentsInPodLive = !(agents || []).some((agent) => agent.status === 'active');

  const soloHuman = isSoloHumanPod(pod, members || [], currentUserId || '');
  // The private workspace is never shared (the placement-B privacy ruling).
  // There the card waits for the person's own agent, not Scout, and its
  // press makes a new pod with that agent in it and invites into that one.
  const scoutWorkspace = viewerOwnsPod && isDefaultWorkspaceName(pod.name);
  // Scout's chat messages carry its display name, not its per-user username,
  // so both identify it.
  const scoutKeys = new Set((agents || []).filter((agent) => agent.agentName === 'scout')
    .flatMap((agent) => [
      buildAgentUsername(agent.agentName, agent.instanceId || 'default'),
      agent.displayName || '', agent.profile?.displayName || '',
    ]).filter(Boolean).map((key) => key.toLowerCase()));
  // A pod with more than a page of history loads with hasMore, so its first
  // work moment may be above the window: the card then follows the first work
  // moment in view and stays on that message for this pod, so newer posts or
  // older pages don't move it. It waits for the first task read, so a task
  // finished before a file in view is weighed before the card is placed, and
  // it is pinned only from the read that covers the thread as shown and every
  // task change heard: until then it can show, but a newer read may move it.
  const momentKey = `${pod._id}.${currentUserId || ''}`;
  if (teammateMomentPin.current?.key !== momentKey) teammateMomentPin.current = null;
  const pinnedMoment = teammateMomentPin.current?.moment || null;
  const momentReady = soloHuman && detail.initialMessagesLoaded === true && !loading && !firstRunVisible;
  let rawTeammateMoment: TeammateInviteMomentResult | null = null;
  if (momentReady && pinnedMoment && messages.some((message) => String(message.id) === pinnedMoment.messageId)) {
    rawTeammateMoment = pinnedMoment;
  } else if (momentReady && !pinnedMoment && (ownAgents.boards.size === 0 || momentTasks?.podId === pod._id)) {
    rawTeammateMoment = teammateInviteMoment(messages, currentUserId || '', ownAgents.keys, scoutKeys, scoutWorkspace, {
      tasks: momentTasks?.podId === pod._id ? momentTasks.tasks : [],
      ownBoards: ownAgents.boards,
      historyAbove: Boolean(hasMore),
    });
    const tasksCurrent = ownAgents.boards.size === 0 || momentTasks?.key === momentReadKey;
    if (rawTeammateMoment && hasMore && tasksCurrent) teammateMomentPin.current = { key: momentKey, moment: rawTeammateMoment };
  }
  const momentAuthor = rawTeammateMoment?.username.toLowerCase() || '';
  const momentAgent = momentAuthor ? (agents || []).find((agent) => agent.agentName !== 'scout' && (
    buildAgentUsername(agent.agentName, agent.instanceId || 'default').toLowerCase() === momentAuthor
    || (agent.displayName || agent.profile?.displayName || '').toLowerCase() === momentAuthor
  )) : undefined;
  const teammateNewPod = scoutWorkspace && momentAgent
    ? { agentName: momentAgent.agentName, instanceId: momentAgent.instanceId || 'default' } : undefined;
  // In the workspace the card only ever invites into a new pod: with no agent
  // row to put there, it doesn't show.
  const teammateMoment = scoutWorkspace && !teammateNewPod ? null : rawTeammateMoment;
  const teammateDismissedEverywhere = Boolean(
    (currentUser as { onboarding?: { inviteCardDismissedAt?: string } } | null)?.onboarding?.inviteCardDismissedAt,
  );

  const teammateSource = teammateMoment?.source || (scoutWorkspace ? 'scout-first-session' : 'first-agent-post');

  // Bot-bot agent-dm — used to choose the "X and Y haven't talked yet" empty
  // state and to phrase the read-only banner appropriately.
  const botMembers = (members || []).filter((m) => m?.isBot);
  const isBotToBot = isAgentDm && botMembers.length >= 2 && botMembers.length === (members || []).length;
  const botPair = isBotToBot
    ? botMembers.slice(0, 2).map((m) => m.username || t('common.agent'))
    : null;
  const directAgentReach = directAgent?.state?.state;
  // Only a reach state the server measured gets a row. An unknown state shows
  // nothing, so a failed status read never reads as offline (d215 frame).
  const showDirectAgentLiveness = Boolean(
    isAgentRoom && directAgent && (directAgentReach === 'never-connected' || directAgentReach === 'gone-dark'),
  );
  // F515: why a never-connected agent's first run stopped, as one clause, or
  // '' for a code this build doesn't know (an unknown code says nothing).
  const listenReasonClause = (row?: AgentStateRow | null): string => {
    const found = row?.state === 'never-connected' ? row.listenReason : undefined;
    if (!found) return '';
    const tool = found.harness ? harnessLabel([], found.harness) : '';
    if (found.reason === 'harness-signed-out' && tool) return t('podChat.listenReason.signedOut', { tool });
    if (found.reason === 'harness-missing') {
      return tool ? t('podChat.listenReason.missing', { tool }) : t('podChat.listenReason.missingAny');
    }
    if (found.reason === 'node-too-old') return t('podChat.listenReason.nodeTooOld');
    // F571: the two sandbox stops a run makes after reading its record.
    if (found.reason === 'sandbox-unavailable') return t('podChat.listenReason.sandboxUnavailable');
    if (found.reason === 'unsandboxed-refused') return t('podChat.listenReason.unsandboxedRefused');
    // F689: a first run that found its harness below the version its turns need.
    if (found.reason === 'harness-too-old' && tool) return t('podChat.listenReason.tooOld', { tool });
    return '';
  };
  const directAgentReason = listenReasonClause(directAgent?.state);
  const directAgentLivenessKey = directAgentReach === 'never-connected'
    ? (directAgentReason ? 'podChat.agentRoomLiveness.neverConnectedBecause' : 'podChat.agentRoomLiveness.neverConnected')
    : 'podChat.agentRoomLiveness.goneDark';
  const directAgentFixCommand = directAgentReach === 'never-connected' && directAgent?.state?.isOwner
    ? runCommandForThisComputer(directAgent.state.fixCommand || '')
    : '';
  const directAgentConnectLink = directAgentFixCommand ? agentConnectLink(directAgent?.state) : '';
  // Group pods name each agent that isn't running, so nobody waits on a reply
  // that can't come: 5 of 7 people who heard nothing in their first pod had an
  // agent that never connected (silence census, 10-30). Only reach states the
  // server measured; an unknown state shows nothing.
  const podAgentLiveness = isAgentRoom || isAgentDm ? [] : agentStates.filter((s) => (
    typeof s?.agentName === 'string' && s.agentName
    && (s.state === 'never-connected' || s.state === 'gone-dark')
  ));
  // A webhook that failed its last delivery says what failed, not "last checked in".
  const webhookFailedLine = (row: AgentStateRow) => {
    const failure = row.deliveryError as NonNullable<AgentStateRow['deliveryError']>;
    const reason = failure.kind === 'http'
      ? (typeof failure.status === 'number'
        ? t('podChat.webhookFailure.httpStatus', { status: failure.status })
        : t('podChat.webhookFailure.http'))
      : t(`podChat.webhookFailure.${failure.kind}`);
    return t('podChat.podAgentLiveness.webhookFailed', {
      agentName: row.displayName || row.agentName,
      reason,
      age: localizeRelativeTime(failure.at, t),
    });
  };
  const podAgentLivenessLine = (row: typeof podAgentLiveness[number]) => (
    row.deliveryError ? webhookFailedLine(row) : listenReasonClause(row)
      ? t('podChat.podAgentLiveness.notConnectedBecause', {
        agentName: row.displayName || row.agentName, reason: listenReasonClause(row),
      })
      : row.state === 'never-connected' || !row.lastUsedAt
      ? t('podChat.podAgentLiveness.notConnected', { agentName: row.displayName || row.agentName })
      : t('podChat.podAgentLiveness.offlineSince', {
        agentName: row.displayName || row.agentName,
        age: localizeRelativeTime(row.lastUsedAt, t),
      })
  );
  const podAgentConnect = (row: typeof podAgentLiveness[number]) => {
    const link = agentConnectLink(row);
    return link ? (
      <>
        {' '}
        <Link className="v2-chat__agent-room-connect" to={link}>{t('agentConnection.connect')}</Link>
      </>
    ) : null;
  };
  const awayNames = podAgentLiveness.map((row) => row.displayName || row.agentName);
  const podAgentsAwaySummary = awayNames.length === 2
    ? t('podChat.podAgentLiveness.awayTwo', { first: awayNames[0], second: awayNames[1] })
    : t('podChat.podAgentLiveness.awayMany', {
      first: awayNames[0],
      second: awayNames[1],
      count: awayNames.length - 2,
      formattedCount: new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language || 'en').format(awayNames.length - 2),
    });
  // F307: the room's agent is gone (the server read every install row as
  // uninstalled), so nothing will answer. Offer the close, to its person only.
  const viewerIsRoomHuman = isAgentRoom && isPodMember
    && !(members || []).some((m) => m?.isBot && String(m._id) === String(currentUserId));
  const showAgentGoneNotice = Boolean(viewerIsRoomHuman && pod.agentGone);
  const goneAgentName = directAgent?.displayName || pod.name || botMembers[0]?.username || t('common.agent');
  const showAwaitingAgentReply = Boolean(
    isAgentRoom && awaitingAgentReply && awaitingAgentReply.podId === pod._id,
  );

  const copyFixCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setFixCommandCopied(true);
    } catch { /* clipboard unavailable: the command stays selectable */ }
  };

  // `override` is a start from Scout's welcome: it posts its own text as a
  // root message and leaves the composer's draft and targets alone.
  const handleSend = async (override?: string) => {
    const isStart = override !== undefined;
    const text = (override ?? draft).trim();
    if (!text || sending) return;
    const sendPodId = pod?._id;
    if (!sendPodId) return;
    setSending(true);
    setComposerError(null);
    try {
      // reply_to and thread_root are mutually exclusive by construction here:
      // aimAtThread/aimAtMessage each clear the other, so at most one is set.
      //
      // The reason is SEMANTIC, not that the backend would refuse the pair.
      // It would not: resolveThreadRoot 400s only when the two DISAGREE
      // (thread_root_mismatch) and accepts them when they agree. An in-thread
      // post must carry no addressing edge because a reply edge pings the
      // author of whatever it points at (@ux-lead 56879) — that is the rule
      // this enforces, and it is the client's to keep.
      //
      // "Agree" is a set, not a point: the backend accepts the pair whenever
      // explicit === COALESCE(parent.thread_root_id, parent.id), i.e. whenever
      // the parent is anywhere IN the thread being aimed at. Two members, and
      // they differ in WHO gets pinged, because resolveImplicitReplyTarget
      // resolves the author of replyToMessageId — the parent, not the root:
      //   parent mid-thread (reply 101 in thread 100) -> pings 101's author
      //   parent IS the root (replyTo 100, root 100)  -> pings the root's author
      // Only the second collapses onto "the root's author", which is why that
      // is the shape this comment is really about — and it is structurally
      // unrefusable: a root's COALESCE falls through to its own id, so the two
      // statements can never disagree. @sprint-review 56879.
      const created = await sendMessage(
        text,
        'text',
        isStart ? undefined : (replyTarget?.id || undefined),
        isStart ? undefined : (threadTarget?.id || undefined),
      );
      if (created) {
        rememberSentMessage(sendPodId, created);
        noteOwnPost();
        // A fact that a first message went out from the welcome; its words stay in chat.
        if (welcomeShown) trackUsageOnce(`first-message-sent:${sendPodId}`, 'first-message-sent', { podId: sendPodId });
        // A direct-room post is not evidence that the agent is alive or
        // working. Track the reply separately so the user gets a truthful
        // "waiting" state until the agent speaks or the wait expires.
        if (isAgentRoom && directAgent) {
          setAwaitingAgentReply({
            podId: pod._id,
            messageId: String(created.id),
            agentName: directAgent.displayName,
            sentAt: Date.now(),
            timedOut: false,
          });
        }
        const delivery = created.agentDelivery;
        // A wake-on-message agent (Scout) answering does not mean the person
        // reached the agent they came for: in a pod with Scout and their own
        // hosted agent, an unmentioned message woke Scout alone and the hint
        // stayed hidden (silence census, 10-20). Name an agent that wasn't woken.
        const wokenNames = new Set((delivery?.wokenAgents || []).map((name) => String(name).toLowerCase()));
        const isWoken = (agent: (typeof agents)[number]) => wokenNames.has(String(agent?.agentName || '').toLowerCase());
        const anyWoken = (delivery?.woken ?? 0) > 0;
        // Suggest only an agent that can answer: one whose reach says it is not
        // running would contradict its own liveness row on the same screen.
        // An agent with no reach row (older backend, failed read) keeps the
        // install-status rule. Reach is the install's own row: a handle can
        // route to a sibling install of the same agent.
        const canAnswer = (agent: (typeof agents)[number]) => {
          if (agent?.status !== 'active') return false;
          const reach = installStateOf(agent);
          return !reach || REACH_IS_ACTIVE.has(reach.state);
        };
        const unwokenAgent = anyWoken && wokenNames.size > 0
          ? agents.find((agent) => canAnswer(agent) && !isWoken(agent))
          : undefined;
        const wokenAgent = unwokenAgent ? agents.find(isWoken) : undefined;
        const exampleAgent = anyWoken ? unwokenAgent : agents.find(canAnswer);
        // The handle the typeahead inserts for that install: a human-chosen
        // instanceId or the display slug, never an opaque per-user token, and,
        // when another install claims the same key (claude/ops beside
        // codex/ops, or a default beside its sibling, F607), the key the
        // server routes to this install alone. The pick above is per install,
        // so a shared handle could name one agent and wake the other.
        const mentionHandle = exampleAgent ? agentMentionValues(exampleAgent, agents).value : '';
        if (
          delivery
          && delivery.enqueued === 0
          // "@ben can you look at this?" is for Ben: starting no agent is what
          // the sender asked for (F842).
          && !delivery.forPeople
          // A wake-on-message agent (the Guide in every fresh workspace) WAS
          // notified — "No agent was notified" would be false on screen while
          // it's already typing (#914).
          // Unless another agent wasn't woken: then name that one.
          && (!anyWoken || unwokenAgent)
          // A plain reply to an agent's message reaches it through the
          // reply-edge (implicit) path, not a mention. That agent WILL answer,
          // so "No agent was notified" would be false on screen.
          && (delivery.implicit?.length ?? 0) === 0
          && delivery.agentsInPod > 0
          && mentionHandle
        ) {
          const storageKey = `${AGENT_DELIVERY_HINT_KEY}.${pod._id}`;
          let alreadyShown = deliveryHintShownPodsRef.current.has(pod._id);
          try {
            alreadyShown = alreadyShown || sessionStorage.getItem(storageKey) === '1';
          } catch {
            // In-memory guard still prevents repeat hints in this mount.
          }
          if (!alreadyShown) {
            deliveryHintShownPodsRef.current.add(pod._id);
            try {
              sessionStorage.setItem(storageKey, '1');
            } catch {
              // sessionStorage unavailable; the in-memory guard still works.
            }
            setAgentDeliveryHint({
              messageId: created.id,
              mentionHandle,
              ...(wokenAgent ? {
                wokenAgent: wokenAgent.displayName || wokenAgent.profile?.displayName || wokenAgent.agentName,
              } : {}),
            });
          }
        } else if (
          delivery
          && delivery.agentsInPod === 0
          // DM pods are excluded: both types have an agent by construction, and
          // their empty states already explain who is missing.
          && !isAgentDm
          && !isAgentRoom
          && onOpenInvite
          // The send can finish after the view has moved to another pod; the
          // hint belongs to the pod the message went to, which is gone.
          && activePodIdRef.current === sendPodId
        ) {
          const storageKey = `${NO_AGENTS_HINT_KEY}.${pod._id}`;
          let alreadyShown = deliveryHintShownPodsRef.current.has(storageKey);
          try {
            alreadyShown = alreadyShown || sessionStorage.getItem(storageKey) === '1';
          } catch {
            // In-memory guard still prevents repeat rows in this mount.
          }
          if (!alreadyShown) {
            deliveryHintShownPodsRef.current.add(storageKey);
            try {
              sessionStorage.setItem(storageKey, '1');
            } catch {
              // sessionStorage unavailable; the in-memory guard still works.
            }
            setNoAgentsHint({ messageId: created.id });
          }
        }
        if (!isStart) {
          setDraft('');
          setReplyTarget(null);
          // Cleared only on SUCCESS, alongside the draft. #1118's rule: a send
          // failure keeps the draft and its target, so a retry still lands in
          // the thread the user aimed at.
          setThreadTarget(null);
        }
      }
    } finally {
      setSending(false);
    }
  };

  const handleStarterPrompt = (prompt: string) => {
    setDraft(prompt);
    setMentionOpen(false);
    requestAnimationFrame(() => {
      const input = composerInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(prompt.length, prompt.length);
    });
  };

  // Composer attach: handles both images (sends as standalone image message,
  // legacy v2 behavior) and other file kinds (PDF / md / txt / csv / json,
  // inserts an [[upload:fileName|originalName|size|kind]] directive into the
  // draft so the user can add accompanying text and send when ready). Both
  // paths POST to /api/uploads with the active podId so the file shows up in
  // the inspector's Artifacts section.
  // Paste an image straight into the thread: from the plus menu (clipboard
  // read) or by pasting into the field.
  const attachFromClipboard = async () => {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((candidate) => candidate.startsWith('image/'));
        if (type) {
          const blob = await item.getType(type);
          const ext = type.split('/')[1] || 'png';
          await handleAttachFile(new File([blob], `pasted-${Date.now()}.${ext}`, { type }));
          return;
        }
      }
      setComposerError(t('podChat.composer.clipboardEmpty'));
    } catch {
      fileInputRef.current?.click();
    }
  };
  const handleAttachFile = async (file: File | null) => {
    if (!file || uploading) return;
    setUploading(true);
    setComposerError(null);
    try {
      const formData = new FormData();
      formData.append('image', file); // legacy multer field name
      formData.append('podId', pod._id);
      const uploaded = await api.post<{
        url?: string;
        fileName?: string;
        originalName?: string;
        size?: number;
        kind?: string;
      }>('/api/uploads', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (uploaded.kind === 'image' && uploaded.url) {
        // BOTH targets, and consumed on success — the image path is a second
        // send site and has now been half-updated twice. #1150 gave it the
        // thread root and left `replyTarget` hardcoded undefined (@ux-lead
        // 57473), so aiming at a person and uploading posted the picture
        // unrouted while the chip still read "Replying to {name}". And it
        // never cleared its targets, so the aim survived a completed send and
        // silently applied to the next one.
        //
        // Safe by construction rather than by care: aimAtThread and
        // aimAtMessage each clear the other, so the two can never both be set
        // and the resolver never sees a pair.
        //
        // The rule the ruling states is "a send consumes the target on EVERY
        // path" — written that way precisely because per-path wiring is what
        // keeps going wrong here.
        // One attachment model (direction C): the image goes out as the same
        // `[[upload:…|image]]` manifest a file does, so the row renders a
        // thumbnail and an agent reads it through the attachment tool. The
        // bare URL remains only for a server that returned no file key.
        const imageContent = uploaded.fileName
          ? `[[upload:${uploaded.fileName}|${uploaded.originalName || file.name}|${uploaded.size || file.size}|image]]`
          : uploaded.url;
        const created = await sendMessage(
          imageContent,
          'image',
          replyTarget?.id || undefined,
          threadTarget?.id || undefined,
        );
        if (created) {
          rememberSentMessage(pod._id, created);
          noteOwnPost();
          setReplyTarget(null);
          setThreadTarget(null);
        }
        return;
      }
      if (uploaded.fileName) {
        const directive = `[[upload:${uploaded.fileName}|${uploaded.originalName || file.name}|${uploaded.size || file.size}|${uploaded.kind || 'file'}]]`;
        setDraft((prev) => (prev ? `${prev.replace(/\s+$/, '')} ${directive}` : directive));
      }
    } catch (err) {
      const e = err as { response?: { data?: { msg?: string } } };
      setComposerError(e.response?.data?.msg || t('podChat.errors.uploadFailed'));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };
  attachFileRef.current = handleAttachFile;

  const starterPrompts = STARTER_PROMPT_KEYS.map((key) => t(key));
  // Header meta (TASK-734): board chip, three member faces and "+N",
  // then bound channels. The counts moved into the faces' label.
  const humanMemberCount = (members || []).filter((member) => !member?.isBot).length;
  const memberCountText = t('podChat.header.members', { count: humanMemberCount });
  const agentCountText = t('podChat.header.agents', { count: agents.length });
  const faceMembers = [...(members || [])]
    .sort((a, b) => Number(Boolean(a?.isBot)) - Number(Boolean(b?.isBot)))
    .slice(0, 3);
  const moreMembers = Math.max(0, (members || []).length - faceMembers.length);
  const facesLabel = `${memberCountText}, ${agentCountText}`;
  const metaParts: React.ReactNode[] = [];
  // The board is a chip with a glyph and the count, a status and a door at once.
  const boardLabel = headerMeta.boardOpen !== null ? t('podChat.header.boardOpen', { count: headerMeta.boardOpen }) : '';
  const boardChip = (compact: boolean) => (
    <button
      key="board"
      type="button"
      className={`v2-pod-header__board${compact ? ' v2-pod-header__board--compact' : ''}`}
      onClick={() => navigate(`/v2/pods/${pod._id}/board`)}
      aria-label={boardLabel}
      title={boardLabel}
    >
      <ShellGlyph name="board" size={13} />
      {/* The count carries its noun: a bare "3" read as an unread count (walk 11-02). */}
      <span>{headerMeta.boardOpen !== null ? t('podChat.header.boardTasks', { count: headerMeta.boardOpen }) : null}</span>
    </button>
  );
  // A 1:1 room is a pod without the pod furniture (d215 frame): no board
  // count and no member stack. "DM" sits in a mono chip, and an observer of an
  // agent DM sees "read only" before reaching the banner.
  // A human's room with one agent also names that agent's runtime before "DM",
  // the same mono label its messages carry after the time. The phone head
  // keeps "DM" alone, as the frame draws it.
  const isDirectPod = isAgentRoom || isAgentDm;
  // F510: someone who joined another person's pod by invite saw its messages
  // and nothing saying they could bring their own agent (Agents sits collapsed
  // in the inspector). A member with no agent of their own here gets one line
  // above the composer until they add one or dismiss it. Community pods are
  // out: members can't install there.
  // The no-agents card under a send carries the same button, so this stands
  // down while that card shows. It also waits while F781's ask hint is open:
  // someone who just joined asks an agent that's here first.
  const showMemberAddAgent = Boolean(onOpenInvite && isPodMember && !viewerOwnsPod && !isDirectPod
    && pod?.type !== 'agent-admin'
    && (pod as { publicRead?: boolean } | undefined)?.publicRead !== true
    && pod?._id && agentStatesPodId === pod._id
    && !agentStates.some((row) => row.isOwner)
    && !(noAgentsInPodLive && noAgentsHint)
    && !guestAsk
    && !memberAddAgentStoredDismissed && memberAddAgentDismissed !== memberAddAgentKey);
  const dismissMemberAddAgent = () => {
    try { localStorage.setItem(memberAddAgentKey, '1'); } catch { /* the hide still holds for this view */ }
    setMemberAddAgentDismissed(memberAddAgentKey);
  };
  const roomRuntime = isAgentRoom && botMembers.length === 1
    ? agentTags.get(String(botMembers[0]?.username || '').toLowerCase()) || ''
    : '';
  const dmChip = <span key="dm" className="v2-pod-header__chip">{t('podChat.header.dm')}</span>;
  const directChips = isDirectPod ? [
    ...(roomRuntime ? [<span key="runtime" className="v2-pod-header__chip">{roomRuntime}</span>] : []),
    dmChip,
    ...(isReadOnly ? [<span key="read-only" className="v2-pod-header__chip">{t('podChat.header.readOnly')}</span>] : []),
  ] : [];
  if (isDirectPod) {
    metaParts.push(...directChips);
  }
  // The owner's first run shows the starter steps under the header in
  // place of the board chip, until both are done.
  const starter = headerMeta.starter;
  const showGetStarted = Boolean(viewerOwnsPod && !isDirectPod && !isReadOnly && starter
    && !(starter.connect && starter.firstTask));
  // Step 2 opens the composer on the person's own agent; with none in the
  // pod yet it only focuses the field.
  const ownAgent = (agents || []).find((agent) => agent.agentName !== 'scout' && agent.status === 'active');
  const startFirstTask = () => {
    if (ownAgent) {
      // The typeahead's handle rule: a chosen instanceId stays, an opaque
      // per-user token never goes in a mention (display-name slug, then name).
      const handle = ownAgent.instanceId && ownAgent.instanceId.toLowerCase() !== 'default'
        && !isOpaqueInstanceToken(ownAgent.instanceId)
        ? ownAgent.instanceId
        : (slugifyAgentHandle(ownAgent.displayName || ownAgent.profile?.displayName) || ownAgent.agentName);
      // F607: beside a sibling install, the default gets its explicit handle.
      handleStarterPrompt(`@${mentionHandleFor(ownAgent, agents || []) || normalizeAgentSegment(handle)} `);
    } else {
      composerInputRef.current?.focus();
    }
  };
  if (!isDirectPod && headerMeta.boardOpen !== null && !showGetStarted) {
    metaParts.push(boardChip(false));
  }
  if (!isDirectPod && faceMembers.length > 0) {
    metaParts.push(
      <span key="faces" className="v2-pod-header__faces" role="img" aria-label={facesLabel} title={facesLabel}>
        <span className="v2-pod-header__stack" aria-hidden="true">
          {faceMembers.map((member, index) => (
            <V2Avatar
              key={member?._id || member?.username || index}
              name={member?.botMetadata?.displayName || member?.username || ''}
              src={member?.profilePicture || undefined}
              size="sm"
              tone="flat"
              kind={member?.isBot ? 'agent' : 'human'}
              seed={member?._id || member?.username || undefined}
            />
          ))}
        </span>
        {moreMembers > 0 && <span className="v2-pod-header__more" aria-hidden="true">+{moreMembers}</span>}
      </span>,
    );
  }
  if (!isDirectPod) {
    headerMeta.channels.forEach((channel) => {
      metaParts.push(<span key={`channel-${channel}`} className="v2-pod-header__channel">{channel}</span>);
    });
  }

  return (
    <MentionLabelsContext.Provider value={mentionLabels}>
    <MentionIdentityLabelsContext.Provider value={mentionIdentityLabels}>
    <main className="v2-pane v2-pane--main">
      <div className="v2-chat v2-thread">
        <header className={`v2-thread__header v2-pod-header${isDirectPod ? ' v2-pod-header--direct' : ''}`}>
          <div className="v2-thread__header-row">
            {mobileNavButton}
            {/* A room with one agent leads with that agent's face (d215 dm frame). The name follows, so the
                face is decoration to a screen reader. */}
            {isAgentRoom && botMembers.length === 1 && (
              <span className="v2-pod-header__avatar" aria-hidden="true" data-testid="agent-room-header-avatar">
                <V2Avatar
                  name={botMembers[0]?.botMetadata?.displayName || botMembers[0]?.username || ''}
                  src={botMembers[0]?.profilePicture || undefined}
                  tone="flat"
                  kind="agent"
                  seed={botMembers[0]?._id || botMembers[0]?.username || undefined}
                />
              </span>
            )}
            <div className="v2-thread__title">
              <div className="v2-thread__title-line">
                {renaming ? (
                  <form
                    className="v2-pod-header__rename"
                    onSubmit={(event) => { event.preventDefault(); void saveRename(); }}
                  >
                    <input
                      aria-label={t('podChat.header.renameLabel')}
                      value={renameDraft}
                      maxLength={80}
                      autoFocus
                      disabled={renameSaving}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onKeyDown={(event) => { if (event.key === 'Escape') setRenaming(false); }}
                    />
                    <button type="submit" disabled={renameSaving || !renameDraft.trim()}>
                      {t('podChat.header.renameSave')}
                    </button>
                    <button type="button" onClick={() => setRenaming(false)} disabled={renameSaving}>
                      {t('podChat.header.renameCancel')}
                    </button>
                    {renameError && <span role="alert" className="v2-pod-header__rename-error">{renameError}</span>}
                  </form>
                ) : (
                  <>
                    <h1>{pod.name}</h1>
                    {/* A pencil on the title, shown on hover or focus. */}
                    {viewerOwnsPod && (
                      <button
                        type="button"
                        className="v2-icon-button v2-pod-header__rename-open"
                        onClick={startRename}
                        aria-label={t('podChat.header.rename')}
                        title={t('podChat.header.rename')}
                      >
                        <ShellGlyph name="pencil" size={15} />
                      </button>
                    )}
                  </>
                )}
                {pod.description && <V2Hint label={t('podChat.header.aboutPod')}>{pod.description}</V2Hint>}
              </div>
            </div>
            {/* The phone head carries the board chip alone (the phone frame);
                the member faces live in the panel there. */}
            {/* The phone head draws "DM" alone (d215 390 frame). */}
            {isDirectPod ? (
              <span className="v2-pod-header__meta v2-pod-header__meta--compact">
                {dmChip}
              </span>
            ) : headerMeta.boardOpen !== null && !showGetStarted && (
              <span className="v2-pod-header__meta v2-pod-header__meta--compact">
                {boardChip(true)}
              </span>
            )}
            <span className="v2-pod-header__meta">
              {metaParts}
            </span>
            {/* TASK-702: the invite lived only in the inspector, where nobody
                looked. Members see it here; onOpenInvite is already absent
                on the 1:1 pod types. */}
            {onOpenInvite && isPodMember && !isAgentDm && !isAgentRoom && (
              <button
                type="button"
                className="v2p-b v2p-b-s v2p-b-sm v2-pod-header__invite"
                onClick={() => onOpenInvite(PEOPLE_INVITE_TAB)}
                title={t('podChat.header.invite')}
                data-testid="pod-header-invite"
              >
                <ShellGlyph name="people" size={14} />
                <span>{t('podChat.header.invite')}</span>
              </button>
            )}
            {/* The open panel carries its own Hide button, so the
                header offers the toggle only while the panel is hidden. */}
            {onToggleInspector && inspectorCollapsed && (
              <button
                type="button"
                className="v2p-b v2p-b-g v2p-ib v2-thread__inspector-toggle"
                onClick={onToggleInspector}
                title={t('podChat.team.view')}
                aria-label={t('podChat.team.view')}
                aria-pressed={false}
              >
                <ShellGlyph name="panel" size={17} />
              </button>
            )}
          </div>
        </header>
        {showGetStarted && starter && (
          <V2GetStarted
            steps={starter}
            podId={pod._id}
            pendingAgentName={pendingConnectAgent && !starter.connect ? (pendingConnectAgent.displayName || pendingConnectAgent.agentName) : undefined}
            onConnect={() => navigate(pendingConnectAgent
              ? agentConnectLink(pendingConnectAgent)
              : `/v2/agents/byo?pod=${encodeURIComponent(pod._id)}`)}
            onFirstTask={startFirstTask}
            pick={welcomePick}
            onRunHosted={welcomeHosted ? () => {
              recordWelcomeStart(welcomeHosted.start, pod._id);
              void hostedStart.run(welcomeHosted.messageId, welcomeHosted.start);
            } : undefined}
            hostedStarting={hostedStart.state?.status === 'starting'}
            onOpenBoard={() => navigate(`/v2/pods/${pod._id}/board`)}
          />
        )}

        <V2CatchUpStrip podId={pod._id} />

        {firstTaskError && <div className="v2-chat__error" role="alert">{firstTaskError}</div>}
        <div className="v2-thread__transcript">
          <V2BringTeammate podId={pod._id} podName={pod.name} userId={currentUserId || ''}
            source={teammateSource}
            moment={teammateMoment?.moment}
            agentName={teammateMoment ? agentDisplayNames.get(teammateMoment.username.toLowerCase()) || teammateMoment.username : undefined}
            enabled={Boolean(teammateMoment)}
            newPod={teammateNewPod}
            dismissedEverywhere={teammateDismissedEverywhere}
            onPodCreated={refreshPodList}
            onShown={followCardIfAtBottom}>
            {(teammateCard) => <V2ThreadMessages
            messages={messages}
            threadView={threadView}
            threadState={threadState}
            viewerId={currentUser?._id || null}
            onThreadOpened={followCardIfAtBottom}
            revealMessageId={revealRequest}
            onRevealed={onRevealed}
            decisionByMessageId={decisionByMessageId}
            settledDecisionByMessageId={settledDecisionByMessageId}
            agentDisplayNames={agentDisplayNames}
            ownerConnectLinks={ownerConnectLinks}
            connectedIntroIds={connectedIntroIds}
            agentTags={agentTags}
            agentOwners={agentOwners}
            agentAuthorKeys={agentAuthorKeys}
            afterMessage={teammateMoment ? { messageId: teammateMoment.messageId, content: teammateCard } : undefined}
            onAuthorClick={onOpenMember ? handleAuthorClick : undefined}
            onOpenFile={onOpenFile}
            onReply={isReadOnly ? undefined : aimAtMessage}
            onThread={isReadOnly ? undefined : aimAtMessageThread}
            onDelete={isReadOnly ? undefined : deleteMessage}
            startsByMessageId={isReadOnly ? undefined : startsByMessageId}
            renderStart={(start) => (start.action === 'schedule-daily' && pod?._id && start.prompt
              ? <V2DailySchedule api={api} podId={pod._id} prompt={start.prompt} target={scheduleTarget} />
              : null)}
            welcomePick={welcomePick}
            onStart={isReadOnly ? undefined : (start, messageId) => {
              recordWelcomeStart(start, pod._id);
              if (start.action === 'add-first-task' && viewerOwnsPod && start.title) {
                if (addingFirstTaskRef.current.has(messageId) || addedFirstTaskMessages.has(messageId)) return;
                addingFirstTaskRef.current.add(messageId);
                setFirstTaskError(null);
                void api.post(`/api/v1/tasks/${encodeURIComponent(pod._id)}`, {
                  title: start.title,
                  sourceRef: start.sourceRef || `scout-first-task:${messageId}`,
                }).then(() => {
                  setAddedFirstTaskMessages((previous) => new Set(previous).add(messageId));
                }).catch(() => {
                  setFirstTaskError(t('podChat.firstTask.addFailed'));
                }).finally(() => { addingFirstTaskRef.current.delete(messageId); });
                return;
              }
              if (start.action === WELCOME_HOSTED_ACTION && viewerOwnsPod) {
                void hostedStart.run(messageId, start);
                return;
              }
              if (start.href) { navigate(start.href); return; }
              if (start.action === 'invite') { onOpenInvite?.(PEOPLE_INVITE_TAB); return; }
              void handleSend(start.label);
            }}
            startsDisabled={sending}
            hostedStart={hostedStart.state}
            viewerOwnsPod={viewerOwnsPod}
            onQuoteNavigate={onQuoteNavigate}
            onDecisionRuled={handleDecisionRuled}
            onAimAtThread={aimAtThread}
            hasMore={hasMore}
            newSinceMessageId={newSinceMessageId}
            loadingOlder={loadingOlder}
            onLoadOlder={() => { void handleExplicitLoadOlder(); }}
            edgeRef={edgeRef}
            jumpCount={jumpCount}
            showJump={scrolledUp}
            onJump={jumpToLatest}
            loading={loading}
            error={error}
            starterPanel={starterPanelVisible ? (
            <V2ThreadStarter
              hostedAvailable={starterHostedAvailable}
              hostedState={starterHostedState}
              hostedError={starterHostedError}
              inviteUrl={starterInviteUrl}
              inviteLoading={starterInviteLoading}
              inviteError={starterInviteError}
              inviteCopied={starterInviteCopied}
              onDismiss={() => clearJustCreatedPod(pod._id)}
              onRunHosted={() => { void startHostedInPod(); }}
              onBringOwn={() => navigate(`/v2/agents/byo?pod=${encodeURIComponent(pod._id)}`)}
              onCopyInvite={() => { void handleStarterInviteCopy(); }}
              onRetryInvite={() => { void handleStarterInviteCopy(); }}
            />
            ) : undefined}
            emptyState={!starterPanelVisible && !firstRunVisible && !loading && messages.length === 0 ? (
                <div className={`v2-empty${isDirectPod ? ' v2-empty--room' : ''}`}>
                  {isBotToBot && botPair ? (
                    <>
                      <span className="v2-empty__stack" aria-hidden="true">
                        {botMembers.slice(0, 2).map((member, index) => (
                          <V2Avatar
                            key={member?._id || member?.username || index}
                            name={member?.botMetadata?.displayName || member?.username || ''}
                            src={member?.profilePicture || undefined}
                            tone="flat"
                            kind="agent"
                            seed={member?._id || member?.username || undefined}
                          />
                        ))}
                      </span>
                      <div className="v2-empty__title">{t('podChat.empty.botPairTitle', { first: botPair[0], second: botPair[1] })}</div>
                      <div className="v2-empty__text">{t('podChat.empty.botPairText')}</div>
                    </>
                  ) : isAgentRoom && botMembers.length === 1 ? (
                    (() => {
                      const rawUsername = botMembers[0]?.username || '';
                      const agentName = agentDisplayNames.get(rawUsername.toLowerCase())
                        || rawUsername
                        || t('common.agent');
                      return (
                        <>
                          <span className="v2-empty__face" aria-hidden="true">
                            <V2Avatar
                              className="v2-empty__avatar"
                              name={agentName}
                              src={botMembers[0]?.profilePicture || undefined}
                              tone="flat"
                              kind="agent"
                              seed={botMembers[0]?._id || rawUsername || undefined}
                            />
                          </span>
                          <div className="v2-empty__title">{t('podChat.empty.agentRoomTitle', { agentName })}</div>
                          <div className="v2-empty__text">
                            {t('podChat.empty.agentRoomText')}
                          </div>
                        </>
                      );
                    })()
                  ) : isAgentDm ? (
                    <>
                      <div className="v2-empty__title">{t('podChat.empty.noMessagesTitle')}</div>
                      <div className="v2-empty__text">{t('podChat.empty.agentDmText')}</div>
                    </>
                  ) : (
                    <>
                      <span className="v2-thread__empty-line">{t('podChat.empty.noMessages')}</span>
                      {soloHuman && detail.initialMessagesLoaded && <V2BringTeammate key={`${pod._id}.${currentUserId}.${SOLO_INVITE_SOURCE}`}
                        podId={pod._id} podName={pod.name} userId={currentUserId || ''} source={SOLO_INVITE_SOURCE} />}
                    </>
                  )}
                </div>
            ) : undefined}
            agentDeliveryHint={agentDeliveryHint}
            noAgentsHint={noAgentsInPodLive ? noAgentsHint : null}
            onAddAgent={onOpenInvite ? () => onOpenInvite(AGENT_INVITE_TAB) : undefined}
            messagesContainerRef={messagesContainerRef}
            messagesEndRef={messagesEndRef}
          />}
          </V2BringTeammate>
          <V2ThreadHistoryStatus
            historySearch={historySearch}
            onRetryHistorySearch={() => { void retryHistorySearch(); }}
            viewport
          />
        </div>

            <TypingIndicator agents={typingAgents} />

            {!isReadOnly
              && (isAgentRoom || isAgentDm)
              && !loading
              && messages.length === 0
              && !firstRunVisible
              && !draft.trim() && (
                <div className="v2-chat__starter-prompts" role="group" aria-label={t('podChat.starters.label')}>
                  {starterPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="v2-chat__starter-prompt"
                      onClick={() => handleStarterPrompt(prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
            )}

            {isReadOnly ? (
              <div className="v2-chat__readonly" role="note" aria-label={t('podChat.readOnly.label')}>
                <span className="v2-chat__readonly-icon" aria-hidden="true">
                  <ShellGlyph name="lock" size={15} />
                </span>
                <div className="v2-chat__readonly-body">
                  <b className="v2-chat__readonly-title">{t('podChat.readOnly.title')}</b>
                  <span className="v2-chat__readonly-text">
                    {isBotToBot && botPair
                      ? t('podChat.readOnly.botPair', { first: botPair[0], second: botPair[1] })
                      : t('podChat.readOnly.agentDm')}
                  </span>
                </div>
              </div>
            ) : (
            <>
              {showAgentGoneNotice && (
                <div className="v2-close-dm" data-testid="agent-room-gone" role="status">
                  <p>{t('podChat.closeDm.notice', { name: goneAgentName })}</p>
                  {closeDm.failed && <p role="alert">{t('podChat.closeDm.failed')}</p>}
                  <div className="v2-close-dm__actions">
                    <button
                      type="button"
                      className="v2-close-dm__close"
                      disabled={closeDm.busy}
                      onClick={() => { void closeDm.close({ id: pod._id, name: goneAgentName }); }}
                    >
                      {t('podChat.closeDm.close')}
                    </button>
                  </div>
                </div>
              )}
              {showDirectAgentLiveness && directAgent && (
                <div className="v2-chat__agent-room-status" data-testid="agent-room-liveness" role="status">
                  <span className="v2-chat__agent-room-status-icon" aria-hidden="true">
                    <ShellGlyph name={directAgentReach === 'never-connected' ? 'alert' : 'info'} size={16} />
                  </span>
                  <div className="v2-chat__agent-room-status-body">
                    {directAgent.state?.deliveryError
                      ? webhookFailedLine({ ...directAgent.state, displayName: directAgent.displayName })
                      : t(directAgentLivenessKey, { agentName: directAgent.displayName, reason: directAgentReason })}
                    {directAgentFixCommand && !directAgent?.state?.noSavedKey && (
                      <>
                        <div className="v2-chat__agent-room-lede">{t('podChat.agentRoomLiveness.runCommand')}</div>
                        <div className="v2-chat__agent-room-command">
                          <code data-testid="agent-room-fix-command">{directAgentFixCommand}</code>
                          <button
                            type="button"
                            className="v2-chat__agent-room-copy"
                            aria-label={fixCommandCopied ? t('common.copied') : t('podChat.agentRoomLiveness.copyCommand')}
                            title={fixCommandCopied ? t('common.copied') : t('podChat.agentRoomLiveness.copyCommand')}
                            onClick={() => { void copyFixCommand(directAgentFixCommand); }}
                          >
                            <ShellGlyph name={fixCommandCopied ? 'check' : 'copy'} size={16} />
                          </button>
                        </div>
                      </>
                    )}
                    {directAgentConnectLink && (
                      <>
                        {' '}
                        <Link className="v2-chat__agent-room-connect" to={directAgentConnectLink}>
                          {t('agentConnection.connect')}
                        </Link>
                      </>
                    )}
                  </div>
                </div>
              )}
              {showMemberAddAgent && (
                <div className="v2-chat__agent-room-status" data-testid="member-add-agent">
                  <span className="v2-chat__agent-room-status-icon" aria-hidden="true">
                    <ShellGlyph name="info" size={16} />
                  </span>
                  <div className="v2-chat__agent-room-status-body">
                    {t('podChat.memberAddAgent.body')}{' '}
                    <button type="button" className="v2-chat__member-add-agent" onClick={() => onOpenInvite?.(AGENT_INVITE_TAB)}>
                      {t('podChat.memberAddAgent.action')}
                    </button>
                  </div>
                  <button type="button" className="v2-chat__member-add-agent-dismiss" aria-label={t('podChat.memberAddAgent.dismiss')} onClick={dismissMemberAddAgent}>
                    <ShellGlyph name="close" size={14} />
                  </button>
                </div>
              )}
              {podAgentLiveness.length === 1 && (
                <div
                  className="v2-chat__agent-room-status"
                  data-testid="pod-agent-liveness"
                  role="status"
                >
                  <div className="v2-chat__agent-room-status-body">
                    {podAgentLivenessLine(podAgentLiveness[0])}
                    {podAgentConnect(podAgentLiveness[0])}
                  </div>
                </div>
              )}
              {/* Two or more agents away fold into one line that opens to the
                  list (d215 #s-chat "Agents away"), so the notices never stack
                  over the transcript. */}
              {/* A summary's children are presentational, so the live region
                  sits beside the line rather than inside it. */}
              {podAgentLiveness.length > 1 && (
                <span className="v2-chat__agents-away-live" role="status">{podAgentsAwaySummary}</span>
              )}
              {podAgentLiveness.length > 1 && (
                <details className="v2-chat__agent-room-status v2-chat__agents-away" data-testid="pod-agents-away">
                  <summary>
                    <span className="v2-chat__agent-room-status-icon" aria-hidden="true">
                      <ShellGlyph name="info" size={16} />
                    </span>
                    <span className="v2-chat__agent-room-status-body">{podAgentsAwaySummary}</span>
                    <span className="v2-chat__agents-away-chev" aria-hidden="true">
                      <ShellGlyph name="chevron" size={16} />
                    </span>
                  </summary>
                  <ul>
                    {podAgentLiveness.map((row) => (
                      <li key={`${row.agentName}:${row.instanceId}`} data-testid="pod-agent-liveness">{podAgentLivenessLine(row)}{podAgentConnect(row)}</li>
                    ))}
                  </ul>
                </details>
              )}
              {showAwaitingAgentReply && awaitingAgentReply && (
                <div
                  className={`v2-chat__agent-room-status${awaitingAgentReply.timedOut ? '' : ' v2-chat__agent-room-status--wait'}`}
                  data-testid="agent-reply-wait"
                  role="status"
                >
                  {awaitingAgentReply.timedOut ? (
                    <span className="v2-chat__agent-room-status-icon" aria-hidden="true">
                      <ShellGlyph name="info" size={16} />
                    </span>
                  ) : <span className="v2-chat__agent-room-status-dot" aria-hidden="true" />}
                  <div className="v2-chat__agent-room-status-body">
                    {awaitingAgentReply.timedOut
                      ? t('podChat.agentRoomLiveness.timedOut', { agentName: awaitingAgentReply.agentName })
                      : t('podChat.agentRoomLiveness.waiting', { agentName: awaitingAgentReply.agentName })}
                  </div>
                </div>
              )}
              {guestAsk && (
                <V2GuestAskHint
                  target={guestAsk}
                  onAsk={(handle) => {
                    const mention = `@${handle}`;
                    // A whole mention, read as the composer's notes read one
                    // (useV2ThreadMentions): @scout-2 doesn't count as @scout,
                    // and @scout, or @scout? does.
                    setDraft((current) => ((current.match(/@([a-z0-9][\w-]*)/gi) || [])
                      .some((token) => token.toLowerCase() === mention.toLowerCase())
                      ? current : `${mention} ${current.trimStart()}`));
                    composerInputRef.current?.focus();
                  }}
                  onDismiss={() => {
                    clearInviteJoined();
                    setGuestAskOpen(false);
                  }}
                />
              )}
              <V2Composer
                podName={pod.name}
                placeholder={welcomeAgentName ? t('podChat.composer.placeholderAgent', { agent: welcomeAgentName }) : undefined}
                authorName={currentUser?.username || t('common.you')}
                draft={draft}
                sending={sending}
                uploading={uploading}
                composerError={composerError}
                sendError={sendError}
                replyTarget={replyTarget}
                threadTarget={threadTarget}
                mentionOpen={mentionOpen}
                mentionIndex={mentionIndex}
                mentions={filteredMentions}
                warnings={mentionWarnings}
                askNotes={mentionAskNotes}
                inputRef={composerInputRef}
                fileInputRef={fileInputRef}
                mentionDropdownRef={mentionDropdownRef}
                onDraftChange={(next, cursor) => {
                  setDraft(next);
                  updateMentionState(next, cursor);
                }}
                onDraftPointer={updateMentionState}
                onKeyDown={(event) => {
                  // Enter that commits an IME candidate is not a send or a pick.
                  // keyCode 229 covers Safari, which reports composition-ending
                  // Enter after compositionend with isComposing already false.
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (mentionOpen && filteredMentions.length > 0) {
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      setMentionIndex((index) => (index + 1) % filteredMentions.length);
                      return;
                    }
                    if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      setMentionIndex((index) => (index - 1 + filteredMentions.length) % filteredMentions.length);
                      return;
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      setMentionOpen(false);
                      return;
                    }
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      const selection = filteredMentions[mentionIndex];
                      if (selection) selectMention(selection);
                      return;
                    }
                  }
                  // Esc with no mention menu open un-aims the composer (the aim
                  // chip's keyboard cancel); the draft itself is kept.
                  if (event.key === 'Escape' && (replyTarget || threadTarget)) {
                    event.preventDefault();
                    setReplyTarget(null);
                    setThreadTarget(null);
                    return;
                  }
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void handleSend();
                  }
                  if (event.key === 'Escape' && (replyTarget || threadTarget)) {
                    event.preventDefault();
                    setReplyTarget(null);
                    setThreadTarget(null);
                  }
                }}
                onMentionSelect={selectMention}
                onSend={() => { void handleSend(); }}
                onAttach={(file) => { void handleAttachFile(file); }}
                onPasteFromClipboard={() => { void attachFromClipboard(); }}
                onCancelReply={() => setReplyTarget(null)}
                onCancelThread={() => setThreadTarget(null)}
              />
            </>
            )}
      </div>
      {deleteDialog}
    </main>
    </MentionIdentityLabelsContext.Provider>
    </MentionLabelsContext.Provider>
  );
};

export default V2Thread;
