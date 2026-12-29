import React, {
  useEffect, useMemo, useRef, useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import V2Avatar from './V2Avatar';
import { UseV2PodDetailResult, V2Agent } from '../hooks/useV2PodDetail';
import { useV2Api } from '../hooks/useV2Api';
import V2PodConventions from './V2PodConventions';
import { V2AttentionItem } from '../hooks/useV2PodAttention';
import type { V2PodMember } from '../hooks/useV2Pods';
import V2Lightbox from './V2Lightbox';
import { isDeletedMessage } from '../utils/deletedMessages';
import { compactAge, compactNow } from '../utils/compactTime';
import V2Segmented from './V2Segmented';
import { useCloseAgentRoom } from '../agentRoomClose';
import './V2CloseDm.css';
import { ShellGlyph, ShellGlyphName } from '../icons/glyphs';
import V2HandOverBody from './V2HandOver';
import { getSignedAttachmentUrl } from '../../utils/signedAttachmentUrl';
import { buildAgentUsername, rawAgentName } from '../utils/threadAgentIdentity';
import { attentionRowText, attentionText, type AttentionTextRef } from '../utils/attentionText';
import V2Fold from './V2Fold';
import V2InspectorWorkLine from './V2InspectorWorkLine';
import {
  AgentWorkRecord, WORK_RECORD_TTL_MS, agentKey, readWork,
} from '../utils/agentWork';

interface V2InspectorProps {
  detail: UseV2PodDetailResult;
  currentUserId?: string;
  onPodChanged?: () => Promise<void>;
  attentionItems?: V2AttentionItem[];
  attentionCount?: number | null;
  onClose?: () => void;
  onOpenInvite?: () => void;
  /** ADR-038 (F657): the thread's latest agent-states rows for this pod; a row may carry `work`. */
  agentStates?: unknown[];
  /**
   * When this browser first showed each work report. The layout keeps it, so
   * it outlives the inspector being hidden and opened again.
   */
  workFirstSeen?: React.MutableRefObject<Map<string, number>>;
}

interface ArtifactRow { id: string; fileName: string; name: string; kind: 'image' | 'page' | 'doc'; createdAt: string | null }
interface ArtifactsPage { items?: ArtifactRow[]; total?: number }

const extOf = (name: string): string => { const m = /\.([a-z0-9]{1,5})$/i.exec(name || ''); return m ? m[1].toUpperCase() : 'FILE'; };
const whenLabel = (value: string | null | undefined): string => {
  if (!value) return '';
  const minutes = Math.floor(Math.max(0, Date.now() - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return compactNow();
  if (minutes < 60) return compactAge('minute', minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return compactAge('hour', hours);
  const days = Math.floor(hours / 24);
  return days < 30 ? compactAge('day', days) : compactAge('month', Math.floor(days / 30));
};

type InspectorView = 'pod' | 'threads';

interface ThreadRow {
  rootId: string;
  author: string;
  snippet: string;
  lastAt: string | null;
  /** The first message is gone: the row says so instead of naming an author. */
  deleted?: boolean;
}

/**
 * The pod's threads, newest activity first, from the messages already loaded.
 * A root outside the loaded window has no text to show, so it waits until
 * history reaches it rather than rendering as a blank row.
 */
export const threadRowsFrom = (messages: UseV2PodDetailResult['messages']): ThreadRow[] => {
  // A reconciled root's `id` is its old Mongo id, while replies carry the
  // root's Postgres id in thread_root_id, so the root answers to both. Rows
  // key on the exposed id, which is what the #message-<id> anchor uses.
  const byId = new Map<string, UseV2PodDetailResult['messages'][number]>();
  messages.forEach((message) => {
    byId.set(String(message.id), message);
    const { pgId } = message as { pgId?: string | number | null };
    if (pgId !== null && pgId !== undefined && pgId !== '') byId.set(String(pgId), message);
  });
  const lastAt = new Map<string, string>();
  messages.forEach((message) => {
    if (message.thread_root_id === null || message.thread_root_id === undefined) return;
    const rootId = String(byId.get(String(message.thread_root_id))?.id ?? message.thread_root_id);
    const at = message.created_at || message.createdAt || '';
    if (!lastAt.has(rootId) || at > (lastAt.get(rootId) || '')) lastAt.set(rootId, at);
  });
  const rows: ThreadRow[] = [];
  lastAt.forEach((at, rootId) => {
    const root = byId.get(rootId);
    if (!root) return;
    if (isDeletedMessage(root)) {
      rows.push({ rootId, author: '', snippet: '', lastAt: at || null, deleted: true });
      return;
    }
    const author = root.user?.username
      || (typeof root.userId === 'object' ? root.userId?.username : undefined)
      || '';
    const snippet = String(root.content || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    rows.push({ rootId, author, snippet, lastAt: at || null });
  });
  return rows.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
};

interface TaskItem {
  taskId: string;
  title: string;
  status: string;
  assignee?: string;
  updatedAt?: string;
}

const isWorkingTask = (task: TaskItem): boolean => (
  task.status === 'claimed' || task.status === 'in_progress'
);


// (TASK-691): the panel folds. Each group is one 44px row at rest and
// opens on demand, except Needs you, which starts open. What a person opens or
// closes stays that way for the session.
type InspectorGroup = 'needs-you' | 'agents' | 'files' | 'conventions' | 'join' | 'handover';
export const INSPECTOR_OPEN_KEY = 'v2:inspector.openGroups';
const DEFAULT_OPEN_GROUPS: InspectorGroup[] = ['needs-you'];
const readOpenGroups = (): Set<InspectorGroup> => {
  try {
    const raw = sessionStorage.getItem(INSPECTOR_OPEN_KEY);
    // The d215 frame opens Needs you; a session that closed it keeps it closed.
    return new Set(raw ? (JSON.parse(raw) as InspectorGroup[]) : DEFAULT_OPEN_GROUPS);
  } catch {
    return new Set(DEFAULT_OPEN_GROUPS);
  }
};
const writeOpenGroups = (groups: Set<InspectorGroup>) => {
  try {
    sessionStorage.setItem(INSPECTOR_OPEN_KEY, JSON.stringify([...groups]));
  } catch {
    // Session storage unavailable: the panel simply opens folded next time.
  }
};

const labelForAgent = (agent: V2Agent, fallback: string): string => {
  // The roster's displayName already went through resolveAgentDisplayLabel on
  // the backend for agents with a User row. This chain stops there on purpose:
  // instanceId and username are raw identifiers, which TASK-551 reports. A
  // profile name may be an older generated ID, so it is only a fallback.
  // agentName is never a label: it names the runtime or the agent type. Each
  // caller passes its own generic fallback, so no label renders blank. A
  // profile name equal to the agentName is that same name, so it is skipped.
  const profileName = agent.profile?.displayName || '';
  const profileLabel = profileName === (agent.agentName || '') ? '' : profileName;
  return agent.displayName || profileLabel || fallback;
};

const matchesAgent = (agent: V2Agent, value?: string): boolean => {
  const candidate = (value || '').trim().toLowerCase();
  if (!candidate) return false;
  // Matching never uses the generic label: '' keeps it out of the comparison.
  return candidate === (agent.agentName || '').toLowerCase()
    || candidate === labelForAgent(agent, '').toLowerCase()
    || candidate === (agent.profile?.displayName || '').toLowerCase()
    || candidate === (agent.instanceId || '').toLowerCase();
};

// An attention actor is an agent or a person. An agent is matched the way
// agentState matches it, then named. F713: a person in the pod is named the
// way the pod names people, by the name they chose, else their handle. A row
// that carries its author's id matches by that id only, so someone who shares
// a handle with an author who left is never named for them; a row without one
// matches by handle. An actor that matches neither gets the generic label,
// never its raw name.
const labelForAttentionActor = (
  agents: V2Agent[], members: V2PodMember[], item: Pick<V2AttentionItem, 'actorName' | 'actorUserId'>, fallback: string,
): string => {
  const actorName = item.actorName || '';
  const agent = agents.find((candidate) => matchesAgent(candidate, actorName));
  if (agent) return labelForAgent(agent, fallback);
  const handle = actorName.trim().toLowerCase();
  const person = members.find((member) => !member.isBot && (item.actorUserId
    ? String(member._id || '') === item.actorUserId
    : Boolean(handle) && (member.username || '').toLowerCase() === handle));
  return person?.displayName || person?.username || fallback;
};

const agentState = (
  agent: V2Agent,
  attention: V2AttentionItem[],
  tasks: TaskItem[],
): { kind: 'needs-you' | 'working' | 'not-connected' | 'idle'; title?: string; titleText?: AttentionTextRef } => {
  const request = attention.find((item) => matchesAgent(agent, item.actorName));
  if (request) return { kind: 'needs-you', title: request.title, titleText: request.i18n?.title };

  if (agent.connection?.state === 'never') return { kind: 'not-connected' };

  const task = tasks.find((item) => isWorkingTask(item) && matchesAgent(agent, item.assignee));
  if (task) return { kind: 'working', title: task.title };

  if (agent.status === 'working') return { kind: 'working' };
  return { kind: 'idle' };
};

const V2Inspector: React.FC<V2InspectorProps> = ({ detail, currentUserId, onPodChanged, attentionItems = [], attentionCount = null, onClose, onOpenInvite, agentStates, workFirstSeen }) => {
  const { pod, agents } = detail;
  const api = useV2Api();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [files, setFiles] = useState<ArtifactRow[]>([]);
  const [filesTotal, setFilesTotal] = useState(0);
  const [lightbox, setLightbox] = useState<ArtifactRow | null>(null);
  const [joinPolicy, setJoinPolicy] = useState<'open' | 'invite-only'>('open');
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [openGroups, setOpenGroups] = useState<Set<InspectorGroup>>(() => readOpenGroups());
  const closeDm = useCloseAgentRoom(onPodChanged);
  // (TASK-734): the panel head switches between the pod and its threads.
  const [view, setView] = useState<InspectorView>('pod');
  useEffect(() => { setView('pod'); }, [pod?._id]);
  const threads = useMemo(() => threadRowsFrom(detail.messages || []), [detail.messages]);
  // ADR-038 (F657): where each agent is working, by agent, when its owner
  // shares it with this pod. The server sends it only to members who are people.
  // The server stops sending a record 20 minutes after it was reported. If no
  // read comes to replace it, the minute clock drops it 20 minutes after this
  // browser first saw it: never sooner than the server would, and the
  // browser's own clock can be off by any amount, so the record's time isn't
  // compared with it. The layout keeps the times, so hiding the inspector and
  // opening it again never starts a report's 20 minutes over.
  const ownFirstSeen = useRef(new Map<string, number>());
  const firstSeen = workFirstSeen || ownFirstSeen;
  const [workClock, setWorkClock] = useState(() => Date.now());
  const hasWork = (agentStates || []).some((row) => Boolean(row && typeof row === 'object' && (row as { work?: unknown }).work));
  useEffect(() => {
    if (!hasWork) return undefined;
    setWorkClock(Date.now());
    const timer = setInterval(() => setWorkClock(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [hasWork]);
  const workByAgent = useMemo(() => {
    const map = new Map<string, AgentWorkRecord>();
    const now = Math.max(workClock, Date.now());
    // A stamp off screen is kept while its 20 minutes run: a pod change swaps
    // the rows, and going back must not start a report's time over. One past
    // its time and off screen is gone, so the map stays small.
    const seen = new Map<string, number>();
    firstSeen.current.forEach((first, stamp) => {
      if (now - first <= WORK_RECORD_TTL_MS) seen.set(stamp, first);
    });
    (agentStates || []).forEach((row) => {
      const { agentName, instanceId, work } = (row || {}) as { agentName?: unknown; instanceId?: unknown; work?: unknown };
      if (typeof agentName !== 'string' || !agentName) return;
      const record = readWork(work);
      if (!record) return;
      const key = agentKey(agentName, typeof instanceId === 'string' ? instanceId : undefined);
      // A new report has a new time, so it starts its own 20 minutes.
      const stamp = `${key}\n${record.receivedAt || ''}`;
      const first = firstSeen.current.get(stamp) ?? now;
      seen.set(stamp, first);
      if (now - first <= WORK_RECORD_TTL_MS) map.set(key, record);
    });
    // A stamp on screen is remembered however old it is, so a record past its
    // time stays dropped while the server still sends it.
    firstSeen.current = seen;
    // ADR-038 §5: an overlap needs both records shown. A peer whose record
    // dropped here leaves it, with the paths only it shared.
    const pathsOf = (peer: { agentName: string; instanceId: string }) => map.get(agentKey(peer.agentName, peer.instanceId))?.paths || [];
    map.forEach((record, key) => {
      if (!record.overlap) return;
      const { paths, with: peers } = record.overlap;
      const live = peers.filter((peer) => paths.some((path) => pathsOf(peer).includes(path)));
      const still = paths.filter((path) => live.some((peer) => pathsOf(peer).includes(path)));
      // A live peer's own shared paths (F712) keep only those its shown record
      // still holds, so its sentence never claims a path it isn't showing.
      const narrowed = live.map(({ paths: own, ...peer }) => {
        const kept = own?.filter((path) => still.includes(path) && pathsOf(peer).includes(path));
        return kept?.length ? { ...peer, paths: kept } : peer;
      });
      map.set(key, { ...record, overlap: live.length && still.length ? { paths: still, with: narrowed } : null });
    });
    return map;
  }, [agentStates, workClock]);
  const toggleGroup = (group: InspectorGroup) => {
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group); else next.add(group);
      writeOpenGroups(next);
      return next;
    });
  };
  useEffect(() => {
    setJoinPolicy(pod?.joinPolicy === 'invite-only' ? 'invite-only' : 'open');
    setPolicyError(null);
  }, [pod?._id, pod?.joinPolicy]);
  // The workspace queue is a global newest-first slice, so filtering it to this pod
  // can come back empty while the per-pod count is not. Ask for this pod's own rows.
  const [podAttention, setPodAttention] = useState<V2AttentionItem[] | null>(null);
  useEffect(() => {
    if (!pod?._id) { setPodAttention(null); return undefined; }
    let active = true;
    api.get<{ items?: V2AttentionItem[] }>(`/api/activity/decision-queue?podId=${encodeURIComponent(pod._id)}&limit=50`)
      .then((data) => { if (active) setPodAttention(Array.isArray(data?.items) ? data.items : null); })
      .catch(() => { if (active) setPodAttention(null); });
    return () => { active = false; };
  }, [api, pod?._id, attentionCount]);
  const attention = useMemo(
    () => podAttention ?? attentionItems.filter((item) => item.podId === pod?._id),
    [podAttention, attentionItems, pod?._id],
  );

  useEffect(() => {
    if (!pod?._id) {
      setTasks([]);
      return undefined;
    }
    let active = true;
    // Only the columns the pane shows, never the rows' history (F762).
    api.get<{ tasks?: TaskItem[] }>(`/api/v1/tasks/${encodeURIComponent(pod._id)}?fields=taskId,title,status,assignee,updatedAt`)
      .then((data) => { if (active) setTasks(Array.isArray(data?.tasks) ? data.tasks : []); })
      .catch(() => { if (active) setTasks([]); });
    return () => { active = false; };
  }, [api, pod?._id]);

  // Files pane (PR 5, 66366 §4): the same /api/artifacts query with podId fixed.
  useEffect(() => {
    if (!pod?._id) { setFiles([]); setFilesTotal(0); return undefined; }
    let active = true;
    api.get<ArtifactsPage>(`/api/artifacts?podId=${encodeURIComponent(pod._id)}&limit=5`)
      .then((data) => {
        if (!active) return;
        setFiles(Array.isArray(data?.items) ? data.items : []);
        setFilesTotal(typeof data?.total === 'number' ? data.total : (Array.isArray(data?.items) ? data.items.length : 0));
      })
      .catch(() => { if (active) { setFiles([]); setFilesTotal(0); } });
    return () => { active = false; };
  }, [api, pod?._id]);

  if (!pod) return null;

  const isOwner = Boolean(currentUserId && pod.createdBy?._id === currentUserId);
  // F370 #5: offered only where Bring your own can select this pod: a member,
  // in a pod that isn't public or a DM-shaped room (V2AgentBYO's pod filter).
  const canAddAgent = Boolean(onOpenInvite) && pod.publicRead !== true
    && !['agent-room', 'agent-dm', 'agent-admin'].includes(String(pod.type))
    && Boolean(currentUserId && detail.members.some((member) => member._id === currentUserId));
  const changeJoinPolicy = async (next: 'open' | 'invite-only') => {
    if (!isOwner || policyBusy || next === joinPolicy) return;
    setPolicyBusy(true);
    setPolicyError(null);
    try {
      await api.patch(`/api/pods/${encodeURIComponent(pod._id)}/join-policy`, { joinPolicy: next });
      setJoinPolicy(next);
      await Promise.all([detail.refresh(), onPodChanged?.()]);
    } catch (requestError) {
      const data = (requestError as { response?: { data?: { message?: string; error?: string } } })?.response?.data;
      setPolicyError(data?.message || data?.error || t('inspector.workspace.joinPolicyError'));
    } finally {
      setPolicyBusy(false);
    }
  };

  const openAttention = (item: V2AttentionItem) => {
    // A handover offer has no message: its Accept and Decline are on Activity.
    if (item.sourceType === 'ownership_transfer') {
      navigate(`/v2/activity${item.attentionItemId ? `?item=${encodeURIComponent(item.attentionItemId)}` : ''}`);
      return;
    }
    const target = item.threadRootId || item.messageId;
    navigate(`/v2/pods/${item.podId}${target ? `#message-${target}` : ''}`);
  };

  const agentStatus = (state: ReturnType<typeof agentState>): string => {
    if (state.kind === 'needs-you') {
      return t('inspector.workspace.agentStatus.needsYou', { title: attentionText(t, state.titleText, state.title || '') });
    }
    if (state.kind === 'working' && state.title) return t('inspector.workspace.agentStatus.workingTask', { title: state.title });
    if (state.kind === 'working') return t('inspector.workspace.agentStatus.working');
    if (state.kind === 'not-connected') return t('agentConnection.never');
    return t('inspector.workspace.agentStatus.idle');
  };

  const workingAgents = agents
    .filter((agent) => agentState(agent, attention, tasks).kind === 'working')
    .map((agent) => labelForAgent(agent, t('common.agent')));
  const emptyAttentionCopy = workingAgents.length > 0
    ? t('inspector.workspace.nothingWorking', { agents: workingAgents.join(' and '), count: workingAgents.length })
    : t('inspector.workspace.nothingOpen');

  const needsYouTotal = attentionCount ?? attention.length;

  // F307: only the room's person may close it; the agent member never sees this.
  const roomMembers = (detail.members || []) as Array<{ _id?: string; isBot?: boolean; username?: string }>;
  const viewerIsRoomHuman = Boolean(currentUserId) && roomMembers.some(
    (m) => m && String(m._id) === String(currentUserId) && !m.isBot,
  );
  // The pod's name is the agent's display label (resolveAgentDisplayLabel);
  // the raw username is the last resort, never the first.
  const roomAgentName = (detail.agents?.[0] as { displayName?: string } | undefined)?.displayName
    || pod?.name || roomMembers.find((m) => m?.isBot)?.username || '';
  // When the agent is gone the thread's notice carries the close, and this
  // card's "or {{name}} writing to you" would promise a reply that can't come.
  const showInspectorClose = viewerIsRoomHuman && !(pod as { agentGone?: boolean } | null)?.agentGone;

  const renderGroup = (
    group: InspectorGroup,
    icon: ShellGlyphName,
    label: string,
    count: number | null,
    content: React.ReactNode,
    extra?: React.ReactNode,
  ) => {
    const open = openGroups.has(group);
    const headId = `workspace-inspector-${group}`;
    return (
      <section className={`v2-workspace-inspector__card v2-workspace-inspector__group${open ? ' v2-workspace-inspector__group--open' : ''}`} aria-labelledby={headId}>
        <h2 className="v2-workspace-inspector__label">
          <button
            type="button"
            id={headId}
            className="v2-workspace-inspector__fold"
            aria-expanded={open}
            aria-controls={`${headId}-body`}
            onClick={() => toggleGroup(group)}
          >
            <span className="v2-workspace-inspector__fold-icon"><ShellGlyph name={icon} /></span>
            <span className="v2-workspace-inspector__fold-label">{label}</span>
            {count !== null && count > 0 && <span className="v2-workspace-inspector__fold-count">{count}</span>}
            {extra}
            <span className="v2-workspace-inspector__fold-chevron"><ShellGlyph name="chevron" /></span>
          </button>
        </h2>
        <V2Fold open={open} id={`${headId}-body`} className="v2-workspace-inspector__group-body">{content}</V2Fold>
      </section>
    );
  };

  return (
    <aside className="v2-pane v2-pane--inspector" aria-label={t('inspector.workspace.ariaLabel')}>
      <div className="v2-workspace-inspector">
        {/* A Pod | Threads segment, then members, manage and Hide panel. */}
        <div className="v2-workspace-inspector__head">
          <V2Segmented<InspectorView>
            className="v2-workspace-inspector__view"
            ariaLabel={t('inspector.workspace.viewLabel')}
            size="sm"
            value={view}
            onChange={setView}
            options={[
              { value: 'pod', label: t('inspector.workspace.viewPod') },
              { value: 'threads', label: t('inspector.workspace.viewThreads') },
            ]}
          />
          <span className="v2-workspace-inspector__head-spacer" aria-hidden="true" />
          {onOpenInvite && (
            <button
              type="button"
              className="v2p-b v2p-b-g v2p-ib v2p-b-sm v2-workspace-inspector__head-button"
              onClick={onOpenInvite}
              aria-label={t('inspector.workspace.members')}
              title={t('inspector.workspace.members')}
            >
              <ShellGlyph name="people" />
            </button>
          )}
          <button
            type="button"
            className="v2p-b v2p-b-g v2p-ib v2p-b-sm v2-workspace-inspector__head-button"
            onClick={() => navigate('/v2/agents')}
            aria-label={t('inspector.workspace.manage')}
            title={t('inspector.workspace.manage')}
          >
            <ShellGlyph name="gear" />
          </button>
          {onClose && (
            <button
              type="button"
              className="v2p-b v2p-b-g v2p-ib v2p-b-sm v2-workspace-inspector__head-button v2-workspace-inspector__hide"
              onClick={onClose}
              aria-label={t('inspector.workspace.hidePanel')}
              title={t('inspector.workspace.hidePanel')}
            >
              <ShellGlyph name="panel" size={17} />
            </button>
          )}
          {onClose && (
            <button
              type="button"
              className="v2-workspace-inspector__close"
              onClick={onClose}
              aria-label={t('inspector.workspace.close')}
              title={t('inspector.workspace.close')}
            >
              <ShellGlyph name="close" size={17} />
            </button>
          )}
        </div>

        {view === 'threads' && (
          <div className="v2-workspace-inspector__threads">
            {threads.length === 0 && <p className="v2-workspace-inspector__empty">{t('inspector.workspace.noThreads')}</p>}
            {threads.map((thread) => (
              <button
                key={thread.rootId}
                type="button"
                className="v2-workspace-inspector__thread"
                onClick={() => navigate(`/v2/pods/${pod._id}#message-${thread.rootId}`)}
              >
                <span className="v2-workspace-inspector__thread-head">
                  <span className="v2-workspace-inspector__thread-author">{thread.author}</span>
                  {thread.lastAt && <span className="v2-workspace-inspector__thread-when">{whenLabel(thread.lastAt)}</span>}
                </span>
                <span className="v2-workspace-inspector__thread-text">{thread.deleted ? t('attentionText.messageDeleted') : thread.snippet}</span>
              </button>
            ))}
          </div>
        )}

        {view === 'pod' && (<>

        {renderGroup('needs-you', 'inbox', t('inspector.workspace.needsYou'), needsYouTotal, (
          <div className="v2-workspace-inspector__rows">
            {attentionCount === 0 && <p className="v2-workspace-inspector__empty">{emptyAttentionCopy}</p>}
            {attentionCount !== null && attentionCount > 0 && (
              <button type="button" className="v2-workspace-inspector__attention" onClick={() => navigate('/v2/activity')}>
                {t('activity.needsYou.countLabel', { count: attentionCount })}
              </button>
            )}
            {attention.map((item) => {
              // F704: server-written text in the viewer's language.
              const text = attentionRowText(t, item);
              return (
              <button
                key={`${item.kind}:${item.id}`}
                type="button"
                className="v2-workspace-inspector__attention v2-workspace-inspector__attention--item"
                title={text.detail ? `${text.title}: ${text.detail}` : undefined}
                onClick={() => openAttention(item)}
              >
                <ShellGlyph name="inbox" size={16} />
                {/* Two requests from one person share a title; the detail, on the
                    same 32px line, is what tells them apart (F372). */}
                <span className="v2-workspace-inspector__attention-title">
                  {text.title}
                  {text.detail && <span className="v2-workspace-inspector__attention-detail"> · {text.detail}</span>}
                </span>
                {item.actorName && (
                  <span className="v2-workspace-inspector__actor">
                    {labelForAttentionActor(agents, detail.members || [], item, t('common.agent'))}
                  </span>
                )}
              </button>
              );
            })}
          </div>
        ))}

        {renderGroup('agents', 'agents', t('inspector.workspace.agents'), agents.length, (
          <div className="v2-workspace-inspector__rows">
            {agents.length === 0 && <p className="v2-workspace-inspector__empty">{t('inspector.workspace.noAgents')}</p>}
            {agents.map((agent) => {
              const name = labelForAgent(agent, t('common.agent'));
              const username = buildAgentUsername(rawAgentName(agent), agent.instanceId);
              const member = detail.members.find((row) => row.username?.toLowerCase() === username);
              const state = agentState(agent, attention, tasks);
              const status = agentStatus(state);
              const work = workByAgent.get(agentKey(rawAgentName(agent), agent.instanceId))
                || workByAgent.get(agentKey(agent.agentName, agent.instanceId)) || null;
              return (
                <React.Fragment key={`${agent.agentName}:${agent.instanceId || 'default'}`}>
                <button
                  type="button"
                  className="v2-workspace-inspector__agent"
                  onClick={() => agent.agentName && navigate(`/v2/agent/${encodeURIComponent(agent.agentName)}/${encodeURIComponent(agent.instanceId || 'default')}`)}
                  disabled={!agent.agentName}
                >
                  <V2Avatar
                    className="v2-workspace-inspector__avatar"
                    name={name}
                    src={member ? (member.profilePicture || undefined) : (agent.profilePicture || undefined)}
                    size="sm"
                    kind="agent"
                    seed={member?._id || agent.userId || `${agent.agentName}:${agent.instanceId || 'default'}`}
                  />
                  <span className="v2-workspace-inspector__agent-copy">
                    <span className="v2-workspace-inspector__agent-name">{name}</span>
                    <span className="v2-workspace-inspector__agent-status" title={status}>{status}</span>
                  </span>
                  <span className={`v2-workspace-inspector__state v2-workspace-inspector__state--${state.kind}`} aria-label={state.kind} />
                </button>
                {work && (
                  <V2InspectorWorkLine
                    work={work}
                    agentLabel={name}
                    labelFor={(peerName, peerInstance) => {
                      const peer = agents.find((candidate) => (
                        agentKey(rawAgentName(candidate), candidate.instanceId) === agentKey(peerName, peerInstance)
                        || agentKey(candidate.agentName, candidate.instanceId) === agentKey(peerName, peerInstance)
                      ));
                      return peer ? labelForAgent(peer, t('common.agent')) : t('common.agent');
                    }}
                    ownsAgent={(peerName, peerInstance) => workByAgent.get(agentKey(peerName, peerInstance))?.viewerOwns === true}
                  />
                )}
                </React.Fragment>
              );
            })}
            {/* F370 #5: the pod is where a person notices an agent is missing,
                so the add path starts here, with this pod already chosen. */}
            {canAddAgent && (
              <button
                type="button"
                className="v2-workspace-inspector__agent v2-workspace-inspector__add-agent"
                data-testid="inspector-add-agent"
                onClick={() => navigate(`/v2/agents/byo?pod=${encodeURIComponent(pod._id)}`)}
              >
                <span className="v2-workspace-inspector__add-agent-mark" aria-hidden="true"><ShellGlyph name="plus" /></span>
                <span className="v2-workspace-inspector__agent-name">{t('inspector.workspace.addAgent')}</span>
              </button>
            )}
          </div>
        ), agents.length > 0 && (
          <span className="v2-workspace-inspector__fold-stack" aria-hidden="true">
            {agents.slice(0, 6).map((agent) => {
              // The same face as the open row below: the member's picture wins.
              const username = buildAgentUsername(rawAgentName(agent), agent.instanceId);
              const member = detail.members.find((row) => row.username?.toLowerCase() === username);
              return (
                <V2Avatar
                  key={`${agent.agentName}:${agent.instanceId || 'default'}`}
                  className="v2-workspace-inspector__fold-avatar"
                  name={labelForAgent(agent, t('common.agent'))}
                  src={member ? (member.profilePicture || undefined) : (agent.profilePicture || undefined)}
                  size="sm"
                  kind="agent"
                  seed={member?._id || agent.userId || `${agent.agentName}:${agent.instanceId || 'default'}`}
                />
              );
            })}
          </span>
        ))}

        {renderGroup('files', 'file', t('inspector.workspace.files'), filesTotal, (
          <div className="v2-workspace-inspector__rows">
            {files.length === 0 && <p className="v2-workspace-inspector__empty">{t('inspector.workspace.noFiles')}</p>}
            {files.map((file) => (
              <button key={file.id} type="button" className="v2-workspace-inspector__file" onClick={() => {
                // ux-lead 66462: a file row opens the file — images in the lightbox, the rest in a new tab.
                if (file.kind === 'image') { setLightbox(file); return; }
                void getSignedAttachmentUrl(`/api/uploads/${file.fileName}`).then((url) => { if (url) globalThis.window.open(url, '_blank', 'noopener'); });
              }}>
                <span className="v2-workspace-inspector__ext" aria-hidden="true">{extOf(file.name)}</span>
                <span>{file.name}</span>
                <span className="v2-workspace-inspector__task-meta">{whenLabel(file.createdAt)}</span>
              </button>
            ))}
            {filesTotal > 0 && (
              <button type="button" className="v2-workspace-inspector__all-files" onClick={() => navigate(`/v2/artifacts?podId=${encodeURIComponent(pod._id)}`)}>
                {t('inspector.workspace.allFiles', { count: filesTotal })}
              </button>
            )}
          </div>
        ))}

        {/* F307: a quiet last card in the person's own direct message. No confirm:
            writing again, Talk to or Undo opens it again. */}
        {pod.type === 'agent-room' && showInspectorClose && (
          <section className="v2-workspace-inspector__card v2-close-dm-group" data-testid="inspector-close-dm" aria-labelledby="workspace-inspector-close">
            <h2 className="v2-workspace-inspector__label" id="workspace-inspector-close">{t('podChat.closeDm.title')}</h2>
            <p>{t('podChat.closeDm.hint', { name: roomAgentName })}</p>
            {closeDm.failed && <p role="alert">{t('podChat.closeDm.failed')}</p>}
            <button
              type="button"
              className="v2-close-dm-link"
              disabled={closeDm.busy}
              onClick={() => { void closeDm.close({ id: pod._id, name: roomAgentName }); }}
            >
              {t('podChat.closeDm.close')}
            </button>
          </section>
        )}

        {/* F498: the pod's working rules, read by every agent turn here (F124). */}
        {!['agent-room', 'agent-dm', 'agent-admin'].includes(String(pod.type)) && pod._id && renderGroup('conventions', 'pencil', t('inspector.conventions.label'), null, (
          openGroups.has('conventions') ? <V2PodConventions key={pod._id} podId={pod._id} /> : null
        ))}

        {!['agent-room', 'agent-dm', 'agent-admin'].includes(String(pod.type)) && renderGroup('join', 'lock', t('podsSidebar.create.whoCanJoin'), null, !isOwner ? (
          // Members see the policy; only the owner can change it.
          <p className="v2-pods__join-policy-hint">
            {joinPolicy === 'open' ? t('inspector.workspace.joinOpen') : t('podsSidebar.create.privateOption')}
          </p>
        ) : (
          <div className="v2-pod-join-settings">
            {/* Two exclusive values read better side by side than as radios. */}
            <V2Segmented
              ariaLabel={t('podsSidebar.create.whoCanJoin')}
              value={joinPolicy}
              disabled={policyBusy}
              onChange={(next) => { void changeJoinPolicy(next); }}
              options={[
                { value: 'open', label: t('inspector.workspace.joinOpen'), ariaLabel: t('podsSidebar.create.teamOption') },
                { value: 'invite-only', label: t('podsSidebar.create.privateOption') },
              ]}
            />
            {joinPolicy === 'open' && <p className="v2-pods__join-policy-hint">{t('podsSidebar.create.teamDescription')}</p>}
            {policyError && <p className="v2-pod-join-settings__error" role="alert">{policyError}</p>}
          </div>
        ))}

        {/* F659: the owner hands the pod to another member, who accepts it from Activity. */}
        {isOwner && !['agent-room', 'agent-dm', 'agent-admin'].includes(String(pod.type)) && pod._id && renderGroup('handover', 'person', t('handOver.podTitle'), null, (
          openGroups.has('handover') ? <V2HandOverBody key={pod._id} target={{ kind: 'pod', podId: pod._id, label: pod.name || '' }} /> : null
        ))}
        </>)}

        {lightbox && <V2Lightbox images={[{ src: `/api/uploads/${lightbox.fileName}`, name: lightbox.name }]} index={0} onClose={() => setLightbox(null)} />}
      </div>
    </aside>
  );
};

export default V2Inspector;
