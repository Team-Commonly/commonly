import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import axios from 'axios';
import { useAuth } from '../../context/AuthContext';
import V2Avatar from './V2Avatar';
import './V2YourTeamPage.css';
import { AgentConnection, connectionLabel, isRunCommand, runCommandForThisComputer } from '../utils/agentConnection';
import { harnessLabel } from '../utils/harnessCatalog';
import V2Fold from './V2Fold';
import V2PageHead from './V2PageHead';
import V2TeamViewSwitch from './V2TeamViewSwitch';
import { roomRefusal } from '../utils/roomRefusal';
import { attentionText, type AttentionText } from '../utils/attentionText';

// The shared head bar's title and count classes, plus this page's own hook.
const HEAD_TITLE_CLASS = 'v2-feature__title v2-team__title';
const HEAD_META_CLASS = 'v2-team__meta';

/**
 * Your Team — direction C, built to `YourTeam.dc.html` (canvas: Workspace in C)
 * under the Signal identity (`docs/design/signal-identity.md`).
 *
 * One card per agent in a three-column grid. The card is: a 40px square avatar,
 * with state carried by the status line and card ring, the
 * name in display 18, one mono status line, one sentence from the curated
 * description (or no line — never a quote), the pods it sits in as mono
 * chips, and an action row: Answer (ink) + Talk (bordered) when the agent is
 * waiting on you, Talk alone otherwise. The card that needs you carries the
 * 2px cobalt ring — the only cobalt on the page beside the rail mark.
 *
 * Rulings carried:
 *  - the sentence is `description` from the listing (botMetadata), else nothing;
 *  - `working · TASK-nnn` comes from the tasks API: a claimed task whose
 *    `claimedBy` is this seat's User id; `working · <pod>` when the claim has
 *    no task id;
 *  - needs-you is keyed on the queue item's `actorUserId`, never on a name;
 *  - Hire an agent is ink; Bring your own is bordered.
 */

interface PodSummary {
  _id: string;
  name?: string;
  title?: string;
}

interface AgentInstallationSummary {
  name: string;
  instanceId: string;
  displayName?: string;
  iconUrl?: string;
  status?: string;
  installedAt?: string;
  lastHeartbeatAt?: string | null;
  lastActiveAt?: string | null;
  runtime?: { runtimeType?: string; provider?: string; host?: string | null } | null;
  category?: string | null;
  podId?: string;
  podName?: string;
  podCount?: number;
  podNames?: string[];
  internal?: boolean;
  userId?: string | null;
  description?: string | null;
  installedBy?: string | null;
  connection?: AgentConnection;
  fixCommand?: string;
  // Its key is saved on no computer, so the command can't start it: Connect only.
  noSavedKey?: boolean;
  // The pod Connect opens, when it isn't the row's own (a DM's row).
  connectPodId?: string;
  // F459: its computer reports this harness installed and signed out (installer only).
  harnessSignedOut?: string;
}

interface TaskRow {
  taskId?: string;
  status?: string;
  claimedBy?: string | null;
  assignee?: string | null;
}

interface QueueItem {
  id: string;
  kind: string;
  title: string;
  /** F704: the server-written title as a key for the viewer's language. */
  i18n?: AttentionText;
  podId?: string;
  actorUserId?: string;
  actorName?: string;
  messageId?: string;
}

const QUIET_MS = 7 * 24 * 60 * 60 * 1000;

const lastSeenIso = (a: AgentInstallationSummary): string | null | undefined => a.lastActiveAt ?? a.lastHeartbeatAt;
const lastSeenTime = (a: AgentInstallationSummary): number => {
  const iso = lastSeenIso(a);
  const ms = iso ? new Date(iso).getTime() : 0;
  return Number.isNaN(ms) ? 0 : ms;
};

// Short mono age for the idle line: `41m`, `2h`, `3d` — data, not a
// sentence, so no "ago" (ux-lead 66246 (2)). A seat that never connected
// keeps saying so: that is a fact about the wrapper, not an age.
const shortAge = (iso: string | null | undefined, t: (key: string, opts?: Record<string, unknown>) => string): string => {
  if (!iso) return t('yourTeam.activity.neverConnected');
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return t('yourTeam.activity.noRecent');
  const min = Math.floor(ms / 60000);
  if (min < 1) return t('yourTeam.card.age.now');
  if (min < 60) return t('yourTeam.card.age.minutes', { count: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('yourTeam.card.age.hours', { count: hr });
  const d = Math.floor(hr / 24);
  return t('yourTeam.card.age.days', { count: d });
};
const formatRelative = shortAge;

type CardState = 'needsYou' | 'working' | 'idle';
// The state glyph is data, not copy: mono `● working · TASK-131`.
const STATE_DOT = '\u25CF';

const agentKey = (a: { name: string; instanceId?: string }) => `${a.name}:${a.instanceId || 'default'}`;

// Where a seat runs. A stamped host decides it: config.runtime.host is 'cloud'
// (Commonly runs it) or 'byo' (a machine polling in). A runtime type with no BYO
// form has only one possible location, so it reads as cloud without a stamp:
// hosted, native, internal and moltbot (the cluster gateway). Nothing stamps host
// on a new hosted install, so these need the type. Every other type (codex,
// claude-code, webhook, wrapper) can run on someone's machine, so it gets no mark
// unless its host is stamped. A laptop mark means the viewer's own machine, so a
// byo seat another teammate installed gets no laptop mark either.
type RunsOn = 'cloud' | 'laptop' | null;
const CLOUD_ONLY_RUNTIME_TYPES = new Set(['hosted', 'native', 'internal', 'moltbot']);
const runsOn = (a: AgentInstallationSummary, viewerId: string | undefined): RunsOn => {
  const host = (a.runtime?.host || '').trim().toLowerCase();
  const type = (a.runtime?.runtimeType || '').trim().toLowerCase();
  if (host === 'cloud' || (!host && CLOUD_ONLY_RUNTIME_TYPES.has(type))) return 'cloud';
  if (host === 'byo') return a.installedBy === viewerId ? 'laptop' : null;
  return null;
};

// Outline glyphs for the location mark (artboard 360: cloud = runs on Commonly,
// laptop = runs on your machine). Decorative: the mark's label carries the meaning.
const CloudGlyph: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 18a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 9.5a4 4 0 0 1-.5 8.5H7Z" />
  </svg>
);
const LaptopGlyph: React.FC = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="5" width="14" height="10" rx="1.5" />
    <path d="M3 19h18" />
  </svg>
);

// Pods are titled `Sharpen — pod model, attention routing, hardening`; the
// chip and the status line carry the name before the subtitle.
const shortPodName = (name: string): string => name.split(' — ')[0].split(' - ')[0].trim();

const isTemplateDescription = (description: string, displayName: string): boolean => {
  const value = description.trim().toLowerCase();
  const nameTemplate = `${displayName.trim().toLowerCase()} agent`;
  return value === '<name> agent'
    || value === nameTemplate
    || value.startsWith('your friendly ai assistant powered by claude');
};

// A seat can be installed in several pods; the listing is per pod. Fold to
// one card per identity and keep every pod's name for the chips.
const dedupeAgents = (rows: Array<AgentInstallationSummary & { podName?: string }>): AgentInstallationSummary[] => {
  const seen = new Map<string, AgentInstallationSummary>();
  const pods = new Map<string, Set<string>>();
  for (const a of rows) {
    const key = agentKey(a);
    const set = pods.get(key) || new Set<string>();
    if (a.podName) set.add(a.podName);
    pods.set(key, set);
    const existing = seen.get(key);
    if (!existing || lastSeenTime(a) > lastSeenTime(existing)) seen.set(key, { ...(existing || {}), ...a });
  }
  return Array.from(seen.values()).map((a) => {
    const names = Array.from(pods.get(agentKey(a)) || []);
    return { ...a, podNames: names, podCount: names.length || (a.podId ? 1 : 0) };
  });
};

const V2YourTeamPage: React.FC = () => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { user, mergeUser } = useAuth();
  const entitledFromUser = useMemo(() => {
    const entitlements = (user as { entitlements?: { cloudAgents?: boolean } } | null)?.entitlements;
    return Boolean(entitlements?.cloudAgents) || user?.role === 'admin';
  }, [user]);

  const [agents, setAgents] = useState<AgentInstallationSummary[]>([]);
  // holder → the claim it holds: the task id when the row has one, else the pod it lives in.
  const [tasksByClaimer, setTasksByClaimer] = useState<Map<string, { taskId: string | null; podName: string }>>(new Map());
  const [queue, setQueue] = useState<QueueItem[]>([]);
  // Today's hosted meter per hosted seat, read from the server's caps. A seat with
  // no entry shows no meter: nothing here hardcodes the limit.
  const [meters, setMeters] = useState<Map<string, { used: number; cap: number }>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [internalOpen, setInternalOpen] = useState(false);

  // Invite gate for hosted agents: while the account is not entitled, Hire opens
  // the redeem form, and the head's hint says why.
  const [redeemOpen, setRedeemOpen] = useState(false);
  const [redeemCode, setRedeemCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [redeemed, setRedeemed] = useState(false);
  const isEntitled = entitledFromUser || redeemed;

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = redeemCode.trim();
    if (!code) return;
    setRedeeming(true);
    setRedeemError(null);
    try {
      const token = localStorage.getItem('token');
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      const res = await axios.post<{ entitlements?: Record<string, unknown> }>('/api/auth/redeem-invitation', { invitationCode: code }, { headers });
      // The grant belongs to the account that asked, so a sign-out mid-request doesn't pass it on.
      if (res.data?.entitlements && localStorage.getItem('token') === token) mergeUser?.({ entitlements: res.data.entitlements });
      setRedeemed(true);
      setRedeemOpen(false);
      setRedeemCode('');
    } catch (err: unknown) {
      // The server's text is English only. A rate limit, a server error and a dropped connection
      // aren't about the code, so a good code mustn't read as a bad one. The rate limit is shared
      // with sign-in on this IP, and a server error can land after the code was spent.
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 429) setRedeemError(t('yourTeam.errors.redeemRateLimited'));
      else if (!status || status >= 500) setRedeemError(t('yourTeam.errors.redeemServerFailed'));
      else setRedeemError(t('yourTeam.errors.redeemFailed'));
    } finally {
      setRedeeming(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const token = localStorage.getItem('token');
        const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
        const podsRes = await axios.get<PodSummary[] | { pods: PodSummary[] }>('/api/pods', { headers });
        const podList: PodSummary[] = Array.isArray(podsRes.data) ? podsRes.data : podsRes.data?.pods || [];
        const perPod = await Promise.all(podList.map(async (p) => {
          try {
            const r = await axios.get<{ agents: AgentInstallationSummary[] }>(
              `/api/registry/pods/${p._id}/agents`,
              { headers },
            );
            return (r.data?.agents || []).map((a) => ({
              ...a, podId: p._id, podName: p.name || p.title || t('yourTeam.untitledProject'),
            }));
          } catch {
            return [];
          }
        }));
        // Claimed tasks per pod → who holds which task. Advisory: a pod whose
        // board fails to load just shows `working · <pod>`.
        const claims = new Map<string, { taskId: string | null; podName: string }>();
        await Promise.all(podList.map(async (p) => {
          try {
            const r = await axios.get<{ tasks: TaskRow[] } | TaskRow[]>(`/api/v1/tasks/${p._id}?status=claimed&fields=taskId,claimedBy`, { headers });
            const rows = Array.isArray(r.data) ? r.data : r.data?.tasks || [];
            for (const task of rows) {
              // `claimedBy` only: `assignee` is written by PATCH and can sit on a
              // row nobody claimed (sprint-review, PR review at fa98adf7). A
              // claimed row without an id still marks its holder — the status
              // then reads `working · <pod>` (ruling 66163 (2)).
              // `claimedBy` is the claimer's User id: tasksApi's agent branch gates on
              // `req.user.isBot`, which no auth path sets, so every claim falls through
              // to `userId.toString()` (sprint-review at 9774aedc). The listing's
              // `userId` (4a) is the same id, so the two keys already agree.
              const holder = task.claimedBy ? String(task.claimedBy) : '';
              if (holder && !claims.has(holder)) claims.set(holder, { taskId: task.taskId ? String(task.taskId) : null, podName: p.name || p.title || '' });
            }
          } catch { /* advisory */ }
        }));
        let items: QueueItem[] = [];
        try {
          const q = await axios.get<{ items: QueueItem[] }>('/api/activity/decision-queue', { headers });
          items = q.data?.items || [];
        } catch { /* advisory */ }
        if (cancelled) return;
        setAgents(dedupeAgents(perPod.flat()));
        setTasksByClaimer(claims);
        setQueue(items);
      } catch (e: unknown) {
        if (cancelled) return;
        const msg = (e as { message?: string })?.message || t('yourTeam.errors.loadFailed');
        setError(msg);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [t]);

  // The claim this seat holds, or null. A claim without a task id still counts.
  // Keyed on the User id — the one key both `claimedBy` and `actorUserId` are
  // written in — so an id names exactly one seat and nothing needs filtering.
  const claimedTaskFor = (a: AgentInstallationSummary): { taskId: string | null; podName: string } | null => (
    (a.userId && tasksByClaimer.get(a.userId)) || null
  );

  // Needs-you per agent, keyed on the principal's id (never a name).
  const asksByActor = useMemo(() => {
    const map = new Map<string, QueueItem[]>();
    for (const item of queue) {
      if (!item.actorUserId) continue;
      const list = map.get(item.actorUserId) || [];
      list.push(item);
      map.set(item.actorUserId, list);
    }
    return map;
  }, [queue]);

  // `working` means holding a claimed task. `lastActiveAt` is refreshed by
  // every runtime-token use, and a BYO seat polls every few seconds, so
  // recency alone read 8 of 10 seats as working on the first live walk —
  // liveness is what the idle line's age already says.
  const stateOf = (a: AgentInstallationSummary): CardState => {
    if (a.userId && asksByActor.has(a.userId)) return 'needsYou';
    if (claimedTaskFor(a) !== null) return 'working';
    return 'idle';
  };

  const cards = useMemo(() => {
    const rank: Record<CardState, number> = { needsYou: 0, working: 1, idle: 2 };
    const visible = agents.filter((a) => a.internal !== true);
    return visible
      .map((a) => ({ a, state: stateOf(a) }))
      .sort((x, y) => rank[x.state] - rank[y.state] || lastSeenTime(y.a) - lastSeenTime(x.a));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, asksByActor, tasksByClaimer]);

  // Hosted seats the viewer owns only: /api/hosted/status is owner-scoped, and the
  // meter is the server's count against the server's cap.
  useEffect(() => {
    let cancelled = false;
    const hosted = agents.filter((a) => a.internal !== true
      && a.runtime?.runtimeType === 'hosted'
      && a.installedBy === String(user?._id));
    if (hosted.length === 0) return undefined;
    const headers = localStorage.getItem('token') ? { Authorization: `Bearer ${localStorage.getItem('token')}` } : undefined;
    void Promise.all(hosted.map(async (a) => {
      try {
        const r = await axios.get<{ meter?: { used: number; cap: number } }>('/api/hosted/status', {
          headers,
          params: { agentName: a.name, instanceId: a.instanceId || 'default' },
        });
        return r.data?.meter ? [agentKey(a), { used: r.data.meter.used, cap: r.data.meter.cap }] as const : null;
      } catch {
        return null;
      }
    })).then((rows) => {
      if (cancelled) return;
      setMeters(new Map(rows.filter((row): row is readonly [string, { used: number; cap: number }] => row !== null)));
    });
    return () => { cancelled = true; };
  }, [agents, user?._id]);

  const internal = useMemo(() => agents.filter((a) => a.internal === true), [agents]);
  const counts = useMemo(() => ({
    agents: cards.length,
    working: cards.filter((c) => c.state === 'working').length,
    needsYou: cards.filter((c) => c.state === 'needsYou').length,
  }), [cards]);

  const handleTalk = async (a: AgentInstallationSummary, e: React.MouseEvent) => {
    e.stopPropagation();
    const key = agentKey(a);
    setOpening(key);
    setError(null);
    try {
      const token = localStorage.getItem('token');
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      const res = await axios.post<{ room?: { _id?: string } }>(
        '/api/agents/runtime/room',
        { agentName: a.name, instanceId: a.instanceId || 'default', podId: a.podId || undefined },
        { headers },
      );
      const roomId = res.data?.room?._id;
      if (!roomId) throw new Error('Agent room not returned');
      navigate(`/v2/pods/${roomId}`);
    } catch (err: unknown) {
      const resp = (err as { response?: { data?: { message?: string } } })?.response;
      setError(roomRefusal(err, t) || resp?.data?.message || t('yourTeam.errors.openRoomFailed'));
      setOpening(null);
    }
  };

  // Answer lands on the ask itself when it is a message in a pod; otherwise
  // on Activity, where every open ask lives.
  const handleAnswer = (a: AgentInstallationSummary) => {
    const ask = a.userId ? asksByActor.get(a.userId)?.[0] : undefined;
    if (ask?.podId && ask.messageId) navigate(`/v2/pods/${ask.podId}#message-${ask.messageId}`);
    else navigate('/v2/activity');
  };

  const goToProfile = (a: AgentInstallationSummary) => {
    navigate(`/v2/agent/${encodeURIComponent(a.name)}/${encodeURIComponent(a.instanceId || 'default')}`);
  };

  const handleHire = () => {
    if (isEntitled) navigate('/v2/agents/byo?mode=hosted');
    else setRedeemOpen(true);
  };

  const renderCard = ({ a, state }: { a: AgentInstallationSummary; state: CardState }) => {
    const display = a.displayName || a.name;
    const description = a.description?.trim();
    const key = agentKey(a);
    const where = runsOn(a, user?._id ? String(user._id) : undefined);
    const ask = a.userId ? asksByActor.get(a.userId)?.[0] : undefined;
    // The card already names who's asking, so "Mia mentioned you" reads "mentioned you".
    // Other titles keep their name: "Mia is blocked" needs its subject.
    const askTitle = ask?.kind === 'mention' && ask.actorName && ask.title?.startsWith(`${ask.actorName} `)
      ? t('yourTeam.card.mentionedYou') : ask && attentionText(t, ask.i18n?.title, ask.title);
    const task = claimedTaskFor(a);
    const needsReconnect = a.connection && ['revoked', 'stale'].includes(a.connection.state);
    // An ask still waits on a seat that dropped off, so its card keeps the ring.
    const visualState = state !== 'needsYou' && ((a.connection && a.connection.state !== 'connected') || a.harnessSignedOut) ? 'idle' : state;
    // F459: a seat whose harness is signed out answers nothing, though it polls,
    // so it reads like an offline one and never as idle.
    const signedOut = a.harnessSignedOut ? t('yourTeam.card.signedOut', { harness: harnessLabel([], a.harnessSignedOut) }) : '';
    const offline = Boolean(a.connection && a.connection.state !== 'connected') || Boolean(signedOut);
    // The ask stays the line's content, so the connection gets a quiet line of its own.
    const askOffline = offline && state === 'needsYou';
    const offlineText = signedOut || (a.connection ? connectionLabel(a.connection, t) : '');
    const statusText = offline && !askOffline
      ? offlineText
      : state === 'needsYou'
      ? `${t('yourTeam.card.needsYou')} · ${askTitle || ''}`.replace(/ · $/, '')
      : state === 'working'
        ? `${t('yourTeam.card.working')} · ${task?.taskId || shortPodName(task?.podName || a.podName || '')}`.replace(/ · $/, '')
        : `${t('yourTeam.card.idle')} · ${formatRelative(lastSeenIso(a), t).toLowerCase()}`;
    return (
      <article
        key={key}
        className={`v2-team-card v2-team-card--${visualState}`}
        data-testid="team-card"
        data-state={visualState}
      >
        <div className="v2-team-card__head">
          <button
            type="button"
            className={`v2-team-card__mark v2-team-card__mark--${visualState}`}
            onClick={() => goToProfile(a)}
            aria-label={t('yourTeam.card.viewProfileAria', { name: display })}
          >
            <V2Avatar name={display} src={a.iconUrl} kind="agent" seed={a.userId || `${a.name}:${a.instanceId}`} />
          </button>
          <div className="v2-team-card__title">
            <div className="v2-team-card__name">{display}</div>
            <div className={`v2-team-card__status v2-team-card__status--${visualState}`}>
              {(!offline || askOffline) && state !== 'idle' && <span className="v2-team-card__dot" aria-hidden="true">{STATE_DOT}</span>}
              {(!offline || askOffline) && state !== 'idle' ? ' ' : ''}
              {statusText}
            </div>
            {askOffline && <div className="v2-team-card__status" data-testid="team-card-offline">{offlineText}</div>}
            {a.connection?.state === 'never' && a.fixCommand && !a.noSavedKey && (
              <code className="v2-team-card__fix" data-testid="team-card-fix-command">{runCommandForThisComputer(a.fixCommand)}</code>
            )}
          </div>
          {where && (
            <span
              className="v2-team-card__where"
              role="img"
              aria-label={where === 'cloud' ? t('yourTeam.card.where.hosted') : t('yourTeam.card.where.local')}
              title={where === 'cloud' ? t('yourTeam.card.where.hosted') : t('yourTeam.card.where.local')}
            >
              {where === 'cloud' ? <CloudGlyph /> : <LaptopGlyph />}
            </span>
          )}
        </div>
        {description && !isTemplateDescription(description, display) && <p className="v2-team-card__desc">{description}</p>}
        {a.runtime?.runtimeType === 'hosted' && meters.has(key) && (() => {
          const meter = meters.get(key)!;
          const fill = Math.min(100, (meter.used / Math.max(meter.cap, 1)) * 100);
          return (
            <div className="v2-team-card__meter" data-testid="team-card-meter">
              <span className="v2-team-card__meter-track" aria-hidden="true">
                <span className="v2-team-card__meter-fill" style={{ width: `${fill}%` }} />
              </span>
              <span className="v2-team-card__meter-text">{t('yourTeam.card.meter', { used: meter.used, cap: meter.cap })}</span>
            </div>
          );
        })()}
        {(a.podNames?.length || 0) > 0 && (
          <div className="v2-team-card__pods" aria-label={t('yourTeam.card.podsAria')}>
            {(a.podNames || []).slice(0, 2).map((name) => (
              <span key={name} className="v2-team-card__pod">{shortPodName(name).toLowerCase()}</span>
            ))}
            {(a.podNames || []).length > 2 && (
              <span className="v2-team-card__pod v2-team-card__pod--more" aria-label={t('yourTeam.card.morePodsAria', { count: (a.podNames || []).length - 2 })}>
                +{(a.podNames || []).length - 2}
              </span>
            )}
          </div>
        )}
        <div className="v2-team-card__actions">
          {state === 'needsYou' && (
            <button type="button" className="v2p-b v2p-b-p v2p-b-sm v2-team-card__answer" onClick={() => handleAnswer(a)}>
              {t('yourTeam.card.answer')}
            </button>
          )}
          {needsReconnect && (a.installedBy === String(user?._id) || user?.role === 'admin') ? (
            <button type="button" className="v2p-b v2p-b-s v2p-b-sm v2-team-card__talk" onClick={() => navigate(`/v2/agents/byo?pod=${encodeURIComponent(a.podId || '')}&name=${encodeURIComponent(a.name)}&instanceId=${encodeURIComponent(a.instanceId || 'default')}&reconnect=1${a.runtime?.runtimeType === 'wrapper' ? '&mode=machine' : ''}`)}>
              {t('agentConnection.reconnect')}
            </button>
          ) : null}
          {/* The command needs a key on that machine, and this page hands one out. A wrapper
              never bound to a computer would dead-end: its Reconnect refuses. A second instance
              is connected as itself: the link carries its instanceId. */}
          {a.connection?.state === 'never' && isRunCommand(a.fixCommand) && a.runtime?.runtimeType !== 'wrapper' && (
            <button type="button" className="v2p-b v2p-b-s v2p-b-sm v2-team-card__talk" data-testid="team-card-connect" onClick={() => navigate(`/v2/agents/byo?pod=${encodeURIComponent(a.connectPodId || a.podId || '')}&name=${encodeURIComponent(a.name)}&instanceId=${encodeURIComponent(a.instanceId || 'default')}&reconnect=1`)}>
              {t('agentConnection.connect')}
            </button>
          )}
          {!needsReconnect && <button
            type="button"
            className="v2p-b v2p-b-s v2p-b-sm v2-team-card__talk"
            onClick={(e) => handleTalk(a, e)}
            disabled={opening === key}
            aria-label={t('yourTeam.card.talkToAria', { name: display })}
          >
            {opening === key ? t('yourTeam.card.opening') : t('yourTeam.card.talk')}
          </button>}
        </div>
      </article>
    );
  };

  return (
    <div className="v2-team">
      {/* The shared page head bar (.v2-feature__header), as Settings and Connectors draw it. */}
      <V2PageHead
        className="v2-feature__header v2-page-head--wrap v2-team__head"
        titleClassName={HEAD_TITLE_CLASS}
        title={t('yourTeam.title')}
        aside={<V2TeamViewSwitch value="agents" />}
        metaClassName={HEAD_META_CLASS}
        hint={isEntitled ? undefined : t('yourTeam.redeem.gated')}
        hintLabel={t('common.aboutPage', { title: t('yourTeam.title') })}
        meta={loading
          ? t('yourTeam.loading')
          : t('yourTeam.head.meta', { count: counts.agents, agents: counts.agents, working: counts.working, needsYou: counts.needsYou })}
        actions={(
          <>
            <button type="button" className="v2p-b v2p-b-s v2p-b-sm v2-team__byo" onClick={() => navigate('/v2/agents/byo')}>
              {t('yourTeam.actions.bringYourOwn')}
            </button>
            <button type="button" className="v2p-b v2p-b-p v2p-b-sm v2-team__hire" onClick={handleHire}>
              {t('yourTeam.actions.hire')}
            </button>
          </>
        )}
      />
      <div className="v2-feature__scroll v2-team__body">

      {!isEntitled && redeemOpen && (
        <div className="v2-team__notice">
          <form className="v2-team__redeem" onSubmit={handleRedeem}>
            <input
              className="v2-team__redeem-input"
              type="text"
              placeholder={t('yourTeam.redeem.placeholder')}
              value={redeemCode}
              onChange={(e) => setRedeemCode(e.target.value)}
              autoFocus
            />
            <button type="submit" className="v2p-b v2p-b-p v2p-b-sm v2-team__hire" disabled={redeeming || !redeemCode.trim()}>
              {redeeming ? t('yourTeam.redeem.unlocking') : t('yourTeam.redeem.unlock')}
            </button>
            <button type="button" className="v2p-b v2p-b-s v2p-b-sm v2-team__byo" onClick={() => { setRedeemOpen(false); setRedeemError(null); }}>
              {t('yourTeam.actions.cancel')}
            </button>
            {redeemError && <span className="v2-team__redeem-error" role="alert">{redeemError}</span>}
          </form>
        </div>
      )}
      {redeemed && <div className="v2-team__notice v2-team__notice--ok">{t('yourTeam.redeem.success')}</div>}
      {error && <div className="v2-team__error" role="alert">{error}</div>}

      {!loading && cards.length === 0 && !error && (
        <div className="v2-team__empty">
          <div className="v2-team__empty-title">{t('yourTeam.empty.title')}</div>
          <div className="v2-team__empty-text">{t('yourTeam.empty.text')}</div>
        </div>
      )}

      <div className="v2-team__grid">
        {cards.map(renderCard)}
        <article className="v2-team-card v2-team-card--own" data-testid="team-own-card">
          <div className="v2-team-card__head">
            <div className="v2-team-card__title">
              <div className="v2-team-card__name">{t('yourTeam.own.title')}</div>
            </div>
            <span className="v2-team-card__where" role="img" aria-label={t('yourTeam.card.where.local')} title={t('yourTeam.card.where.local')}>
              <LaptopGlyph />
            </span>
          </div>
          <p className="v2-team-card__desc">{t('yourTeam.own.text')}</p>
          {/* No bare command here: `npx @commonlyai/cli agent attach claude`
              exited 1 on a clean machine (missing --pod, then --name). The
              walked path is the setup page, which issues the full command. */}
          <div className="v2-team-card__actions">
            <button type="button" className="v2p-b v2p-b-s v2p-b-sm v2-team-card__talk" onClick={() => navigate('/v2/agents/byo')}>
              {t('yourTeam.own.setup')}
            </button>
          </div>
        </article>
      </div>

      {internal.length > 0 && (
        <section className="v2-team__internal" aria-label={t('yourTeam.tiers.internal')}>
          <button
            type="button"
            className="v2-team__link v2-team__internal-toggle"
            aria-expanded={internalOpen}
            data-testid="team-internal-toggle"
            onClick={() => setInternalOpen((v) => !v)}
          >
            {t('yourTeam.tiers.internalCount', { count: internal.length })}
          </button>
          <V2Fold open={internalOpen} className="v2-team__internal-list">
            {internal.map((a) => (
              <span key={agentKey(a)} className="v2-team-card__pod">{a.displayName || a.name}</span>
            ))}
          </V2Fold>
        </section>
      )}
      </div>
    </div>
  );
};

export default V2YourTeamPage;
