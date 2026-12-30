import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { HistorySearchState, V2Message, V2Start } from '../hooks/useV2PodDetail';
import { UseV2ThreadState } from '../hooks/useV2ThreadState';
import { WELCOME_HOSTED_ACTION, type WelcomeHostedStartState } from '../hooks/useWelcomeHostedStart';
import { orderStarts, primaryStartIds, type WelcomePick } from '../utils/welcomePick';
import { RULING_STAND_IN, ThreadViewItem } from '../utils/threadView';
import { answerText, isDeletedMessage } from '../utils/deletedMessages';
import { isGroupedWithPrevious } from '../utils/messageGrouping';
import V2MessageRow from './V2MessageRow';
import V2ThreadCard from './V2ThreadCard';
import V2Avatar from './V2Avatar';
import { ShellGlyph } from '../icons/glyphs';
import { formatRelativeTime } from '../utils/grouping';
import { V2DecisionCardData, V2DecisionRuling } from './V2DecisionCard';
import V2Fold from './V2Fold';

// Scout's start that asks nothing of the person (id in SCOUT_STARTS,
// backend/config/native-agents/scout.ts). It sends itself as their first message.
export { ASK_START_ID } from '../utils/welcomePick';

// Expanded threads show the newest eight; a `N more replies` line reveals the rest.
const MAX_EXPANDED_REPLIES = 8;
// A transcript load shorter than this never shows a spinner.
const SPINNER_DELAY_MS = 300;
// At most this many threads open themselves for the asker at once.
const MAX_AUTO_OPEN = 3;
// An open thread marks itself read once it has sat rendered this long.
const MARK_READ_DEBOUNCE_MS = 600;

const timeOfMessage = (message: V2Message): number => {
  const at = Date.parse(String(message.created_at || message.createdAt || ''));
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
};

interface V2ThreadMessagesProps {
  messages: V2Message[];
  threadView: ThreadViewItem[];
  threadState: Pick<UseV2ThreadState, 'byRoot' | 'toggleCollapsed' | 'toggleFollowing'>
    & Partial<Pick<UseV2ThreadState, 'setCollapsed' | 'markRead' | 'ready'>>;
  /** The person reading. Their own unanswered-then-answered threads open for them. */
  viewerId?: string | null;
  /**
   * A thread opened itself. The caller follows the new height only if the
   * list was already pinned to the bottom; it never moves a reader who is up.
   */
  onThreadOpened?: () => void;
  decisionByMessageId: Map<string, V2DecisionCardData>;
  settledDecisionByMessageId: Map<string, V2DecisionRuling>;
  agentDisplayNames: Map<string, string>;
  ownerConnectLinks?: Map<string, string>;
  // F509: ids of join notes whose agent is listening now.
  connectedIntroIds?: Set<string>;
  agentTags?: Map<string, string>;
  /** F655: agent user id -> its owner's name, and whether the viewer is that owner. */
  agentOwners?: Map<string, { name: string; mine?: boolean }>;
  agentAuthorKeys: Set<string>;
  onAuthorClick?: (author: string) => void;
  onOpenFile?: (fileName: string) => void;
  onReply?: (message: V2Message) => void;
  onThread?: (message: V2Message) => void;
  onDelete?: (message: V2Message) => void;
  // Scout's starts, keyed by the message that offers them; already filtered to
  // the ones still available to this person (V2Thread).
  startsByMessageId?: Map<string, V2Start[]>;
  /** How the person chose their first agent; decides which starts get the filled key. */
  welcomePick?: WelcomePick;
  onStart?: (start: V2Start, messageId: string) => void;
  startsDisabled?: boolean;
  // The welcome's hosted start while it runs in place, or after it failed.
  hostedStart?: WelcomeHostedStartState;
  /** Only the pod's creator runs the hosted start in place; everyone else follows its link. */
  viewerOwnsPod?: boolean;
  onQuoteNavigate?: (messageId: string | number) => void;
  onDecisionRuled?: (decisionId: string, ruling: V2DecisionRuling) => void;
  onAimAtThread: (rootId: string, preview: string) => void;
  hasMore: boolean;
  /** First minute back: the message the "New since your last visit" divider sits above. */
  newSinceMessageId?: string | null;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  // Direction C history edge: the sentinel V2Thread observes to auto-load the
  // previous page when the reader reaches the top.
  edgeRef?: React.RefObject<HTMLDivElement | null>;
  // Jump-to-latest pill: messages that arrived while the reader was scrolled up.
  jumpCount?: number;
  // Mount the pill once the reader is a viewport up, even before arrivals.
  showJump?: boolean;
  onJump?: () => void;
  /**
   * A message id the reader is landing on (quote link, Activity) that is not
   * in the DOM because its thread is collapsed or folded behind `N more
   * replies`. The transcript opens that thread in full and reports back, so
   * the landing effect can re-run — a reveal, never a history fetch
   * (sprint-review 64477).
   */
  revealMessageId?: string | null;
  onRevealed?: (messageId: string, found: boolean) => void;
  loading: boolean;
  error: string | null;
  starterPanel?: React.ReactNode;
  emptyState?: React.ReactNode;
  afterMessage?: { messageId: string; content: React.ReactNode };
  /** A start that draws itself (its own state and controls), or null for a plain button. */
  renderStart?: (start: V2Start, messageId: string) => React.ReactNode;
  agentDeliveryHint?: { messageId: string; mentionHandle: string; wokenAgent?: string } | null;
  // A pod with no installed agent answers nothing by construction, so there is
  // no handle to suggest — a different row, in the same slot.
  noAgentsHint?: { messageId: string } | null;
  onAddAgent?: () => void;
  messagesContainerRef: React.RefObject<HTMLDivElement | null>;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
}

/**
 * The transcript is intentionally separate from V2Thread's transport and
 * composer state. It owns only read order: flat rows, reply rails, and the
 * one durable decision card that can replace a request message in either.
 */
export const V2ThreadHistoryStatus: React.FC<{
  historySearch: HistorySearchState;
  onRetryHistorySearch?: () => void;
  viewport?: boolean;
}> = ({ historySearch, onRetryHistorySearch, viewport = false }) => {
  const { t } = useTranslation();
  const className = `v2-thread__history-status${viewport ? ' v2-thread__history-status--viewport' : ''}${historySearch.status === 'failed' ? ' v2-thread__history-status--error' : ''}`;
  if (historySearch.status === 'searching') {
    return (
      <div className={className} role="status" aria-live="polite">
        {t('podChat.history.searchingOlder', {
          attempt: historySearch.attempt,
          max: historySearch.maxAttempts,
        })}
      </div>
    );
  }
  if (historySearch.status === 'failed') {
    return (
      <div className={className} role="alert">
        <span>{t('podChat.history.searchOlderFailed')}</span>
        {onRetryHistorySearch && (
          <button type="button" className="v2-thread__history-retry" onClick={onRetryHistorySearch}>
            {t('podChat.history.retrySearch')}
          </button>
        )}
      </div>
    );
  }
  if (historySearch.status === 'not-found') {
    return (
      <div className={className} role="status" aria-live="polite">
        {t('podChat.history.searchOlderBound', { attempt: historySearch.attempt })}
        {onRetryHistorySearch && (
          <button type="button" className="v2-thread__history-retry" onClick={onRetryHistorySearch}>
            {t('podChat.history.retrySearch')}
          </button>
        )}
      </div>
    );
  }
  return null;
};

const V2ThreadMessages: React.FC<V2ThreadMessagesProps> = ({
  messages,
  threadView,
  threadState,
  decisionByMessageId,
  settledDecisionByMessageId,
  agentDisplayNames,
  ownerConnectLinks,
  connectedIntroIds,
  agentTags,
  agentOwners,
  agentAuthorKeys,
  onAuthorClick,
  onOpenFile,
  onReply,
  onThread,
  onDelete,
  startsByMessageId,
  welcomePick,
  onStart,
  startsDisabled = false,
  hostedStart = null,
  viewerOwnsPod = false,
  onQuoteNavigate,
  onDecisionRuled,
  onAimAtThread,
  hasMore,
  newSinceMessageId = null,
  loadingOlder,
  onLoadOlder,
  edgeRef,
  jumpCount = 0,
  showJump = false,
  onJump,
  revealMessageId,
  onRevealed,
  loading,
  error,
  starterPanel,
  emptyState,
  afterMessage,
  renderStart,
  agentDeliveryHint,
  noAgentsHint,
  onAddAgent,
  messagesContainerRef,
  messagesEndRef,
  viewerId = null,
  onThreadOpened,
}) => {
  const { t } = useTranslation();
  // Loading → content: whatever replaces the spinner fades in once, over
  // --v2-dur. A load that never showed the spinner (an older page, a
  // reconnect catch-up) gets nothing, and a re-render never replays it.
  // The spinner itself waits SPINNER_DELAY_MS, so a fast load shows content with
  // no flash of a loader.
  const waiting = loading && messages.length === 0;
  const [showSpinner, setShowSpinner] = useState(false);
  // F729: a hand-back card previews a message it names from the ones loaded
  // here. Only rows with such a card get it, so the rest keep their memo.
  const messageById = useMemo(() => new Map(messages.map((m) => [String(m.id), m])), [messages]);
  const messageForId = useCallback((id: string) => messageById.get(String(id)) || null, [messageById]);
  const lookupFor = (decision?: V2DecisionCardData) => (decision?.handBack ? messageForId : undefined);
  useEffect(() => {
    if (!waiting) {
      setShowSpinner(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowSpinner(true), SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  const spinnerShownRef = useRef(showSpinner);
  const [revealed, setRevealed] = useState(false);
  useLayoutEffect(() => {
    if (showSpinner) {
      spinnerShownRef.current = true;
      setRevealed(false);
    } else if (spinnerShownRef.current) {
      spinnerShownRef.current = false;
      setRevealed(true);
    }
  }, [showSpinner]);
  // Expanded threads show the newest MAX_EXPANDED_REPLIES; "N more replies"
  // reveals the rest for that root (walk-3 §3).
  const [expandedAll, setExpandedAll] = useState<Set<string>>(() => new Set());
  // The resting state of a thread is the chip (ux-lead 64476 (4)). Which
  // roots are open is a session gesture held here and nowhere else: opening
  // or closing a thread writes nothing to the server (F649). The stored
  // `collapsed` row has no reader — not the wake path, not this render, which
  // mounts chips — so a PUT per peek bought nothing and spent the caller's
  // shared reaction rate-limit bucket. The one exception to chips: a thread
  // whose root I wrote opens for me while it holds an agent reply I haven't
  // read — see the asker auto-open below.
  const [openRoots, setOpenRoots] = useState<Set<string>>(() => new Set());
  // A run of claim lines folds to one summary row; this is the open ones.
  const [openClaimRuns, setOpenClaimRuns] = useState<Set<string>>(() => new Set());
  const toggleClaimRun = useCallback((key: string) => {
    setOpenClaimRuns((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  // Asker auto-open. Per root, the newest agent reply (ms) already acted
  // on: the thread opened for it, was passed over by the cap, or was closed by
  // hand after it. Only a newer unread agent reply opens that thread again.
  const settledAgentAtRef = useRef<Map<string, number>>(new Map());
  const autoOpenedRef = useRef<Set<string>>(new Set());
  const [autoOpenTick, setAutoOpenTick] = useState(0);
  const setOpen = useCallback((rootId: string, open: boolean) => {
    setOpenRoots((current) => {
      const next = new Set(current);
      if (open) next.add(rootId); else next.delete(rootId);
      return next;
    });
    if (!open) {
      // Closed by hand: stays closed until a newer agent reply arrives.
      autoOpenedRef.current.delete(rootId);
      const card = threadView.find((item) => item.kind === 'card' && item.rootId === rootId);
      const newest = card && card.kind === 'card' ? card.newestAgentReplyAt : null;
      if (typeof newest === 'number') {
        const settled = settledAgentAtRef.current.get(rootId);
        if (settled === undefined || newest > settled) settledAgentAtRef.current.set(rootId, newest);
      }
    }
  }, [threadView]);

  // The asker's view: a thread whose root I wrote and that holds an
  // agent reply I haven't read opens for me, on mount and as replies land.
  // Waits for the state fetch, or a thread I already read would open on its
  // own-message fallback before the server's read point arrives. The open is
  // local, like every open (F649).
  const stateReady = threadState.ready !== false;
  useEffect(() => {
    if (!stateReady || !viewerId) return;
    const settled = settledAgentAtRef.current;
    const eligible = threadView.flatMap((item) => {
      if (item.kind !== 'card' || !item.viewerIsRootAuthor) return [];
      if (!item.unreadAgentCount || typeof item.newestUnreadAgentAt !== 'number') return [];
      if (openRoots.has(item.rootId) || settledDecisionByMessageId.has(item.rootId)) return [];
      const done = settled.get(item.rootId);
      if (done !== undefined && item.newestUnreadAgentAt <= done) return [];
      return [{ rootId: item.rootId, at: item.newestUnreadAgentAt }];
    });
    if (eligible.length === 0) return;
    eligible.sort((a, b) => b.at - a.at);
    const stillOpen = Array.from(autoOpenedRef.current).filter((rootId) => openRoots.has(rootId)).length;
    const toOpen = eligible.slice(0, Math.max(0, MAX_AUTO_OPEN - stillOpen));
    // Passed-over threads settle too, so they rest as chips rather than open
    // later when a slot frees.
    eligible.forEach(({ rootId, at }) => settled.set(rootId, at));
    if (toOpen.length === 0) return;
    toOpen.forEach(({ rootId }) => autoOpenedRef.current.add(rootId));
    setOpenRoots((current) => {
      const next = new Set(current);
      toOpen.forEach(({ rootId }) => next.add(rootId));
      return next;
    });
    setAutoOpenTick((tick) => tick + 1);
  }, [stateReady, viewerId, threadView, openRoots, settledDecisionByMessageId]);

  // A thread that opened itself grows the list. Keep a pinned list pinned;
  // never scroll a reader who is up the transcript.
  useEffect(() => {
    if (autoOpenTick > 0) onThreadOpened?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoOpenTick]);

  // Which open bands are on screen, and whether the tab is. A thread is read
  // only when someone could have seen it: an asker whose answer opened in a
  // background tab, or below the fold, must still find it unread later.
  const [pageVisible, setPageVisible] = useState(() => (
    typeof document === 'undefined' || document.visibilityState !== 'hidden'
  ));
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibility = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const [onScreenRoots, setOnScreenRoots] = useState<Set<string>>(() => new Set());
  const bandObserverRef = useRef<IntersectionObserver | null>(null);
  const bandElementsRef = useRef<Map<string, Element>>(new Map());
  const setRootOnScreen = useCallback((rootId: string, onScreen: boolean) => {
    setOnScreenRoots((current) => {
      if (current.has(rootId) === onScreen) return current;
      const next = new Set(current);
      if (onScreen) next.add(rootId); else next.delete(rootId);
      return next;
    });
  }, []);
  useEffect(() => {
    // No IntersectionObserver, no way to know a band was seen: mark nothing.
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const rootId = entry.target.getAttribute('data-thread-root');
        if (rootId) setRootOnScreen(rootId, entry.isIntersecting);
      });
    });
    bandObserverRef.current = observer;
    bandElementsRef.current.forEach((element) => observer.observe(element));
    return () => {
      observer.disconnect();
      bandObserverRef.current = null;
    };
  }, [setRootOnScreen]);
  // One stable ref callback per root, so a re-render doesn't unobserve and
  // re-observe every open band.
  const bandRefCallbacksRef = useRef<Map<string, (element: HTMLDivElement | null) => void>>(new Map());
  const bandRef = (rootId: string) => {
    let callback = bandRefCallbacksRef.current.get(rootId);
    if (!callback) {
      callback = (element: HTMLDivElement | null) => {
        const previous = bandElementsRef.current.get(rootId);
        if (previous && previous !== element) {
          bandObserverRef.current?.unobserve(previous);
          bandElementsRef.current.delete(rootId);
          setRootOnScreen(rootId, false);
        }
        if (element && previous !== element) {
          bandElementsRef.current.set(rootId, element);
          bandObserverRef.current?.observe(element);
        }
      };
      bandRefCallbacksRef.current.set(rootId, callback);
    }
    return callback;
  };

  // An open thread, opened by hand or by itself, marks itself read up to its
  // newest reply once its band has been on screen, in a visible tab, for the
  // settle. Leaving the screen or the tab restarts the settle. Nothing is
  // marked until the thread state has loaded: without the server's points the
  // view can't tell what was already read. The newest reply is always among
  // the rendered ones: the band shows the newest eight.
  const markRead = threadState.markRead;
  useEffect(() => {
    if (!markRead || !stateReady || !pageVisible) return undefined;
    const marks: Array<[string, string]> = [];
    threadView.forEach((item) => {
      if (item.kind !== 'card' || !openRoots.has(item.rootId) || !onScreenRoots.has(item.rootId)) return;
      const newest = item.replies.reduce((acc, reply) => Math.max(acc, timeOfMessage(reply)), Number.NEGATIVE_INFINITY);
      if (Number.isFinite(newest)) marks.push([item.rootId, new Date(newest).toISOString()]);
    });
    if (marks.length === 0) return undefined;
    const timer = window.setTimeout(() => {
      marks.forEach(([rootId, at]) => markRead(rootId, at));
    }, MARK_READ_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [markRead, stateReady, pageVisible, threadView, openRoots, onScreenRoots]);

  // Landing on a folded reply: open its thread, drop the `N more replies`
  // fold, then tell the caller so it can land on the now-rendered row.
  useEffect(() => {
    if (!revealMessageId) return;
    const target = String(revealMessageId);
    const owner = threadView.find((item) => item.kind === 'card'
      && (item.rootId === target || item.replies.some((reply) => String(reply.id) === target)));
    if (owner && owner.kind === 'card') {
      setOpenRoots((current) => (current.has(owner.rootId) ? current : new Set(current).add(owner.rootId)));
      setExpandedAll((current) => (current.has(owner.rootId) ? current : new Set(current).add(owner.rootId)));
    }
    onRevealed?.(target, Boolean(owner));
  }, [revealMessageId, threadView, onRevealed]);

  const rootPreview = (rootId: string): string => String(
    messages.find((message) => String(message.id) === rootId)?.content || '',
  );

  const rulingMessage = (source: V2Message, ruling: V2DecisionRuling): V2Message => {
    // `chooseDecision` creates an ordinary PG reply before acknowledging the
    // choice, so a socket-connected view normally already has this durable
    // row. Reuse it for valid reactions, timestamps, and identity; the small
    // fallback only covers the short response-before-socket race.
    const durable = ruling.messageId
      ? messages.find((message) => String(message.id) === String(ruling.messageId))
      : undefined;
    // The PG readers select only the ruler's username, so the loaded row has
    // no display name. It takes the ruling's byName, as the stand-in below
    // does, so the name never depends on load order (F645). Content and the
    // `username` handle stay as stored.
    // A deleted reply has no words to show, only the decision does.
    if (durable && !isDeletedMessage(durable)) {
      return ruling.byName && !durable.user?.displayName
        ? { ...durable, user: { ...durable.user, displayName: ruling.byName } }
        : durable;
    }
    return {
      ...source,
      id: `${RULING_STAND_IN}${source.id}`,
      user_id: 'decision-ruling',
      content: [ruling.value, ruling.reason].filter(Boolean).map((text) => answerText(text, t)).join(': '),
      created_at: ruling.at || source.created_at,
      createdAt: ruling.at || source.createdAt,
      // `username` stays the handle; the name people read rides in displayName (F645).
      user: {
        username: ruling.by || t('common.you'),
        ...(ruling.byName ? { displayName: ruling.byName } : {}),
        isBot: false,
      },
      replyTo: null,
      reply_msg_id: null,
      reply_content: null,
      reply_username: null,
    };
  };

  // F687: a ruled hand-back card keeps its record, so it stays a card, settled,
  // instead of turning into the reviewer's ruling reply. Other ruled cards do.
  const keptCard = (sourceId: string): V2DecisionCardData | undefined => {
    const ruling = settledDecisionByMessageId.get(sourceId);
    const card = ruling ? decisionByMessageId.get(sourceId) : undefined;
    return card?.handBack ? { ...card, ruling: card.ruling || ruling } : undefined;
  };

  // A settled ruling keeps the ordinary reply id it created when the choice
  // was acknowledged. When that source request is rendered inside an
  // expanded thread, replace the request with the ruling and omit the
  // durable reply row so the answer appears once with the ruled marker.
  const renderedReplyEntries = (replies: V2Message[]) => {
    const visibleReplyIds = new Set(replies.map((reply) => String(reply.id)));
    const settledRulingReplyIds = new Set(
      Array.from(settledDecisionByMessageId.entries())
        .filter(([sourceId, ruling]) => visibleReplyIds.has(String(sourceId)) && ruling.messageId)
        .map(([, ruling]) => String(ruling.messageId)),
    );
    return replies
      .filter((reply) => (
        !settledRulingReplyIds.has(String(reply.id))
        || settledDecisionByMessageId.has(String(reply.id))
      ))
      .map((reply) => {
        const settledRuling = settledDecisionByMessageId.get(String(reply.id));
        const kept = keptCard(String(reply.id));
        return {
          sourceId: String(reply.id),
          message: settledRuling && !kept ? rulingMessage(reply, settledRuling) : reply,
          ruling: kept ? undefined : settledRuling,
          kept,
        };
      });
  };

  return (
    <div className={`v2-chat__messages${revealed ? ' v2-chat__messages--reveal' : ''}`} ref={messagesContainerRef}>
      {/* History edge: one mono line. Loads on scroll (observer in V2Thread);
          the button form stays reachable by keyboard. */}
      <div className="v2-thread__edge" ref={edgeRef} data-state={loadingOlder ? 'loading' : hasMore ? 'more' : messages.length > 0 ? 'beginning' : 'empty'}>
        {loadingOlder ? (
          <span className="v2-thread__edge-line" role="status">{t('podChat.history.loadingEarlier')}</span>
        ) : hasMore ? (
          <button type="button" className="v2-thread__edge-line" onClick={onLoadOlder}>{t('podChat.history.loadEarlier')}</button>
        ) : messages.length > 0 ? (
          <span className="v2-thread__edge-line">{t('podChat.history.beginning')}</span>
        ) : null}
      </div>
      {error && <div className="v2-chat__error">{error}</div>}
      {showSpinner && <div className="v2-empty"><span className="v2-spinner" /></div>}
      {starterPanel}
      {emptyState}
      {threadView.map((item, index, view) => {
        const renderMessage = (message: V2Message, previous: ThreadViewItem | undefined) => {
          // A held agent answers the welcome click with no install, so the
          // running line must not depend on the start carrying its limits.
          const liveHosted = hostedStart?.status === 'live' && hostedStart.messageId === String(message.id)
            ? hostedStart
            : null;
          const liveHostedCaps = liveHosted
            ? message.payload?.starts?.find((start) => start.action === WELCOME_HOSTED_ACTION)?.caps
            : undefined;
          const kept = keptCard(String(message.id));
          const settledRuling = kept ? undefined : settledDecisionByMessageId.get(String(message.id));
          const renderedMessage = settledRuling ? rulingMessage(message, settledRuling) : message;
          const previousMessage = previous && previous.kind === 'message'
            ? (() => {
              const previousRuling = keptCard(String(previous.message.id))
                ? undefined
                : settledDecisionByMessageId.get(String(previous.message.id));
              return previousRuling ? rulingMessage(previous.message, previousRuling) : previous.message;
            })()
            : undefined;
          const newSince = newSinceMessageId !== null && String(message.id) === newSinceMessageId;
          const rowDecision = kept || (settledRuling ? undefined : decisionByMessageId.get(String(message.id)));
          return (
            <React.Fragment key={message.id}>
              {newSince && (
                <div className="v2-chat__new-since" data-testid="new-since-divider" data-new-since-divider="" role="separator" aria-label={t('podChat.newSince')}>
                  <span className="v2-chat__new-since-label" aria-hidden="true">{t('podChat.newSince')}</span>
                </div>
              )}
              <V2MessageRow
                message={renderedMessage}
                // A kept hand-back card answers for its hidden ruling reply too,
                // so links to that reply still land here.
                sourceMessageId={settledRuling ? message.id : kept?.ruling?.messageId}
                decision={rowDecision}
                messageForId={lookupFor(rowDecision)}
                isDecisionRuling={Boolean(settledRuling)}
                onDecisionRuled={onDecisionRuled}
                agentDisplayNames={agentDisplayNames}
                ownerConnectLinks={ownerConnectLinks}
                introConnectedNow={Boolean(connectedIntroIds?.has(String(message.id)))}
                agentTags={agentTags}
                agentOwners={agentOwners}
                agentAuthorKeys={agentAuthorKeys}
                onAuthorClick={onAuthorClick}
                onOpenFile={onOpenFile}
                onReply={onReply}
                onThread={onThread}
                onDelete={onDelete}
                onQuoteNavigate={onQuoteNavigate}
                grouped={!newSince && isGroupedWithPrevious(renderedMessage, previousMessage)}
              />
              {onStart && (startsByMessageId?.get(String(message.id))?.length ?? 0) > 0 && (
                <div className="v2-chat__starts" role="group" aria-label={t('podChat.starts.label')}>
                  {(() => {
                    const starts = startsByMessageId?.get(String(message.id)) || [];
                    // The filled keys follow the person's pick, the same way the
                    // Get started bar does (utils/welcomePick.ts).
                    const primaryIds = primaryStartIds(starts, welcomePick ?? null);
                    return orderStarts(starts, primaryIds).map((start) => ({ start, primary: primaryIds.has(start.id) }));
                  })().map(({ start, primary }) => {
                    const hostedHere = start.action === WELCOME_HOSTED_ACTION
                      && hostedStart?.messageId === String(message.id) ? hostedStart : null;
                    const starting = hostedHere?.status === 'starting';
                    const drawn = renderStart?.(start, String(message.id));
                    if (drawn) return <React.Fragment key={start.id}>{drawn}</React.Fragment>;
                    return (
                      <React.Fragment key={start.id}>
                        <button
                          type="button"
                          className={`v2-chat__start${primary ? ' v2-chat__start--primary' : ''}`}
                          disabled={startsDisabled || starting}
                          aria-busy={starting || undefined}
                          onClick={() => onStart(start, String(message.id))}
                        >
                          {starting ? t('agentByo.actions.starting') : t(`podChat.starts.labels.${start.id}`, { defaultValue: start.label })}
                        </button>
                        {hostedHere?.status === 'failed' && (
                          <p className="v2-chat__start-note v2-chat__start-note--error" role="alert">{hostedHere.error}</p>
                        )}
                        {/* Says what the click gives back. It is the one start that answers
                            with no typing, and nothing else on the welcome says so. */}
                        {viewerOwnsPod && start.action === WELCOME_HOSTED_ACTION && !hostedHere && (
                          <p className="v2-chat__start-note">{t('podChat.starts.hostedNote')}</p>
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
              {liveHosted && (
                <p className="v2-chat__start-note" role="status">
                  {t('agentByo.hosted.running', { name: liveHosted.agentName })}
                  {liveHostedCaps && (
                    <>
                      {' '}
                      {t('agentByo.compact.limits', { agents: liveHostedCaps.agentsPerUser, turns: liveHostedCaps.turnsPerDay })}
                    </>
                  )}
                </p>
              )}
              {afterMessage?.messageId === String(message.id) && afterMessage.content}
              {agentDeliveryHint?.messageId === message.id && (
                <div className="v2-chat__delivery-hint" role="status">
                  <Trans
                    i18nKey={agentDeliveryHint.wokenAgent ? 'podChat.deliveryHintOthers' : 'podChat.deliveryHint'}
                    components={{
                      handle: <strong>@{agentDeliveryHint.mentionHandle}</strong>,
                      woken: <>{agentDeliveryHint.wokenAgent}</>,
                    }}
                  />
                </div>
              )}
              {noAgentsHint?.messageId === message.id && (
                <div className="v2-chat__no-agents" role="status">
                  <div className="v2-chat__no-agents-kicker">{t('podChat.noAgentsInPod.kicker')}</div>
                  <div className="v2-chat__no-agents-body">{t('podChat.noAgentsInPod.body')}</div>
                  {onAddAgent && (
                    <button
                      type="button"
                      className="v2-chat__no-agents-action"
                      onClick={onAddAgent}
                    >
                      {t('podChat.noAgentsInPod.action')}
                    </button>
                  )}
                </div>
              )}
            </React.Fragment>
          );
        };

        if (item.kind === 'claims') {
          const open = openClaimRuns.has(item.key);
          const first = item.messages[0].payload?.taskId ?? '';
          const last = item.messages[item.messages.length - 1].payload?.taskId ?? '';
          // Design .sumrow: up to four distinct claimers' faces and the run's
          // last time. The accessible name stays the one-line label.
          const claimers = item.messages.filter((message, claimIndex) => item.messages
            .findIndex((other) => (other.user_id || other.payload?.actorName) === (message.user_id || message.payload?.actorName)) === claimIndex)
            .slice(0, 4);
          const lastAt = item.messages[item.messages.length - 1].created_at;
          return (
            <div className="v2-claim-run" key={`claims-${item.key}`}>
              <button
                type="button"
                className="v2-claim-run__toggle"
                aria-expanded={open}
                aria-label={t('podChat.claimRun.label', { count: item.messages.length, first, last })}
                onClick={() => toggleClaimRun(item.key)}
              >
                <ShellGlyph name="board" size={18} />
                <span className="v2-claim-run__faces" aria-hidden="true">
                  {claimers.map((message) => (
                    <V2Avatar
                      key={String(message.id)}
                      name={message.payload?.actorName || message.user?.username || ''}
                      src={message.user?.profile_picture || undefined}
                      size="sm"
                      tone="flat"
                      kind={message.user?.isBot === false ? 'human' : 'agent'}
                      seed={message.user_id || undefined}
                    />
                  ))}
                </span>
                <span className="v2-claim-run__label" aria-hidden="true">
                  <b>{t('podChat.claimRun.count', { count: item.messages.length })}</b>
                  {' · '}
                  {t('podChat.claimRun.range', { first, last })}
                </span>
                {lastAt && <span className="v2-claim-run__time" aria-hidden="true">{formatRelativeTime(lastAt)}</span>}
                <span className="v2-claim-run__chev" aria-hidden="true"><ShellGlyph name="chevron" size={15} /></span>
              </button>
              <V2Fold open={open} className="v2-claim-run__list">
                {item.messages.map((message, claimIndex) => renderMessage(
                  message,
                  claimIndex === 0 ? view[index - 1] : { kind: 'message', message: item.messages[claimIndex - 1] },
                ))}
              </V2Fold>
            </div>
          );
        }

        if (item.kind === 'message') {
          const next = view[index + 1];
          // A root with a live thread renders INSIDE its band (below), so the
          // root and its replies share one surface — ux-lead 64476 (2).
          if (next && next.kind === 'card' && next.rootId === String(item.message.id)
            && !settledDecisionByMessageId.has(next.rootId)) return null;
          return renderMessage(item.message, view[index - 1]);
        }

        const state = threadState.byRoot.get(item.rootId);
        // A settled request either became the human's ruling in the flat
        // transcript above, or (a hand-back) stayed a card that shows the
        // ruling itself. Its durable ruling reply remains in the server list,
        // but rendering it too would show the same pick twice.
        if (settledDecisionByMessageId.has(item.rootId)) return null;
        const rootItem = view[index - 1];
        const rootMessage = rootItem && rootItem.kind === 'message' && String(rootItem.message.id) === item.rootId
          ? rootItem.message
          : messages.find((message) => String(message.id) === item.rootId);
        const collapsed = !openRoots.has(item.rootId);
        const shownReplies = collapsed || expandedAll.has(item.rootId) || item.replies.length <= MAX_EXPANDED_REPLIES
          ? item.replies
          : item.replies.slice(item.replies.length - MAX_EXPANDED_REPLIES);
        const hiddenReplies = item.replies.length - shownReplies.length;
        const hiddenHasAfter = hiddenReplies > 0
          && item.replies.slice(0, hiddenReplies).some((reply) => String(reply.id) === afterMessage?.messageId);
        const following = state ? state.following : null;
        const followLabel = following === true ? t('podChat.thread.following') : following === false ? t('podChat.thread.muted') : t('podChat.thread.follow');
        return (
          <div className={`v2-thread-block${collapsed ? '' : ' v2-thread-block--open'}`} key={`thread-${item.rootId}`}>
            {rootMessage && renderMessage(rootMessage, view[index - 2])}
            <div className="v2-thread-block__inner">
            {collapsed && (
              <V2ThreadCard
                replyCount={item.replyCount}
                participants={item.participants}
                latestReply={item.latestReply ? {
                  ...item.latestReply,
                  // The chip names a replier the way their row does.
                  name: agentDisplayNames.get(item.latestReply.name) || item.latestReply.name,
                } : null}
                unreadCount={item.unreadCount ?? 0}
                collapsed
                onToggleCollapsed={() => setOpen(item.rootId, true)}
              />
            )}
            {!collapsed && (
              <div
                className="v2-thread-replies"
                ref={bandRef(item.rootId)}
                data-thread-root={item.rootId}
                role="group"
                aria-label={t('podChat.thread.groupLabel', {
                  count: item.replyCount,
                  unit: item.replyCount === 1 ? t('podChat.thread.replyOne') : t('podChat.thread.replyOther'),
                })}
              >
                {hiddenReplies > 0 && (
                  <button type="button" className="v2-thread-replies__more" onClick={() => setExpandedAll((current) => new Set(current).add(item.rootId))}>
                    {t('podChat.thread.moreReplies', { count: hiddenReplies })}
                  </button>
                )}
                {hiddenHasAfter && afterMessage?.content}
                {renderedReplyEntries(shownReplies).map(({ sourceId, message: reply, ruling, kept }, replyIndex, renderedReplies) => (
                  <React.Fragment key={reply.id}>
                  <V2MessageRow
                    message={reply}
                    sourceMessageId={ruling ? sourceId : kept?.ruling?.messageId}
                    decision={kept || (ruling ? undefined : decisionByMessageId.get(sourceId))}
                    messageForId={lookupFor(kept || (ruling ? undefined : decisionByMessageId.get(sourceId)))}
                    isDecisionRuling={Boolean(ruling)}
                    onDecisionRuled={onDecisionRuled}
                    agentDisplayNames={agentDisplayNames}
                    ownerConnectLinks={ownerConnectLinks}
                    introConnectedNow={Boolean(connectedIntroIds?.has(String(reply.id)))}
                    agentTags={agentTags}
                    agentOwners={agentOwners}
                    agentAuthorKeys={agentAuthorKeys}
                    onAuthorClick={onAuthorClick}
                    onOpenFile={onOpenFile}
                    onReply={onReply}
                    onThread={onThread}
                    onDelete={onDelete}
                    onQuoteNavigate={onQuoteNavigate}
                    grouped={isGroupedWithPrevious(reply, renderedReplies[replyIndex - 1]?.message)}
                    insideThreadRoot={item.rootId}
                  />
                  {afterMessage?.messageId === sourceId && afterMessage.content}
                  </React.Fragment>
                ))}
                <div className="v2-thread-replies__foot">
                  {onReply && (
                    <button
                      type="button"
                      className="v2p-b v2p-b-s v2p-b-sm v2-thread-replies__aim"
                      aria-label={t('podChat.thread.replyFromExpandedThread')}
                      onClick={() => onAimAtThread(item.rootId, rootPreview(item.rootId))}
                    >
                      <ShellGlyph name="reply" size={16} />
                      {t('podChat.thread.replyInThread')}
                    </button>
                  )}
                  <button type="button" className="v2p-b v2p-b-g v2p-b-sm v2-thread-replies__collapse" onClick={() => setOpen(item.rootId, false)}>
                    <ShellGlyph name="chevron" size={16} />
                    {t('podChat.thread.collapse')}
                  </button>
                  <span className="v2-thread-replies__count">{t('podChat.thread.replyCount', { count: item.replyCount })}</span>
                  <button
                    type="button"
                    className={`v2-thread-replies__follow${following === true ? ' v2-thread-replies__follow--on' : ''}${following === false ? ' v2-thread-replies__follow--muted' : ''}`}
                    aria-pressed={following === true}
                    onClick={() => threadState.toggleFollowing(item.rootId)}
                  >
                    {followLabel}
                  </button>
                </div>
              </div>
            )}
            </div>
            {collapsed && item.replies.some((reply) => String(reply.id) === afterMessage?.messageId) && afterMessage?.content}
          </div>
        );
      })}
      <div ref={messagesEndRef} />
      {onJump && (showJump || jumpCount > 0) && (
        <div className="v2-thread__jump-wrap">
          <button type="button" className="v2-thread__jump" onClick={onJump}>
            {t('podChat.history.jumpToLatest')}
            {jumpCount > 0 && <span className="v2-thread__jump-count">· {jumpCount}</span>}
          </button>
        </div>
      )}
    </div>
  );
};

export default V2ThreadMessages;
