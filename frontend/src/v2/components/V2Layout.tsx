import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useLocation, useMatch, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import V2NavRail from './V2NavRail';
import V2PodsSidebar from './V2PodsSidebar';
import V2Thread from './V2Thread';
import V2Inspector from './V2Inspector';
import V2InviteModal, { type V2InviteTab } from './V2InviteModal';
import V2FirstRunHero from './V2FirstRunHero';
import V2MobileTabs from './V2MobileTabs';
import { useV2Pods } from '../hooks/useV2Pods';
import { useV2PodDetail } from '../hooks/useV2PodDetail';
import { useRefreshIfSelected } from '../hooks/useRefreshIfSelected';
import { useV2PodAttention, notifyAttentionChanged } from '../hooks/useV2PodAttention';
import { getSignedAttachmentUrl } from '../../utils/signedAttachmentUrl';
import { useAuth } from '../../context/AuthContext';
import { recordPodVisit } from '../lib/podRecency';

interface V2LayoutProps {
  selectionMode?: 'auto' | 'param';
}

const INSPECTOR_PREF_KEY = 'v2.inspectorCollapsed';
// A 1:1 room keeps its own panel state: the d215 dm frame draws the room without the pod panel,
// which carries a team pod's furniture (members, board, files), so the room starts with it closed.
const DIRECT_INSPECTOR_PREF_KEY = 'v2.inspectorCollapsed.direct';
const LAST_POD_KEY = 'v2:lastPodId';
const INVITE_BLOCKED_POD_TYPES = new Set(['agent-room', 'agent-dm']);
const PHONE_MEDIA_QUERY = '(max-width: 760px)';

const isPhoneViewport = (): boolean => (
  typeof window !== 'undefined' && !!window.matchMedia?.(PHONE_MEDIA_QUERY).matches
);

const readInspectorCollapsed = (key: string = INSPECTOR_PREF_KEY): boolean => {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v === '1';
  } catch {
    // Unavailable storage uses the same default as a fresh session.
  }
  if (key === DIRECT_INSPECTOR_PREF_KEY) return true;
  // The artboard opens the desktop inspector by default; narrower viewports
  // keep it closed until requested. Explicit preferences take precedence.
  return !(typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1200px)').matches);
};

const writeInspectorCollapsed = (key: string, next: boolean) => {
  try {
    localStorage.setItem(key, next ? '1' : '0');
  } catch {
    // localStorage unavailable; revert to default on next render.
  }
};

const readLastPodId = (): string | null => {
  try {
    return localStorage.getItem(LAST_POD_KEY);
  } catch {
    return null;
  }
};

const writeLastPodId = (podId: string) => {
  try {
    localStorage.setItem(LAST_POD_KEY, podId);
  } catch {
    // localStorage unavailable; auto-selection falls back to the workspace.
  }
};

const createdAtTime = (createdAt?: string): number => {
  if (!createdAt) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
};

const V2Layout: React.FC<V2LayoutProps> = ({ selectionMode = 'auto' }) => {
  const { t } = useTranslation();
  // This layout is shared by the index and pod routes. Read the URL directly:
  // parent route params do not include a matched child's :podId.
  const paramPodId = useMatch('/v2/pods/:podId')?.params.podId;
  const location = useLocation();
  const navigate = useNavigate();
  const { currentUser } = useAuth();
  const podsState = useV2Pods();
  const { pods, loading } = podsState;
  const attention = useV2PodAttention();
  const createFromConnectors = location.pathname === '/v2'
    && new URLSearchParams(location.search).get('newPod') === '1';

  // Direction C on the phone: the pods list is a page and a pod is the next
  // page. There is no drawer. `phone` tracks the viewport so `/v2` renders the
  // list instead of redirecting into the last pod.
  const [phone, setPhone] = useState<boolean>(() => isPhoneViewport());
  // ADR-038 (F657): the thread's latest agent-states read, kept with its pod so
  // the inspector never shows one pod's rows under another.
  const [agentStates, setAgentStates] = useState<{ podId: string; rows: unknown[] } | null>(null);
  const onAgentStates = useCallback((podId: string, rows: unknown[]) => setAgentStates({ podId, rows }), []);
  // When the inspector first showed each work report (ADR-038). Kept here, with
  // the rows, because the inspector unmounts while it's hidden.
  const workFirstSeen = useRef(new Map<string, number>());
  // A desktop preference must not leak into the phone sheet. This initializer
  // prevents its first rendered frame from flashing open; the media listener
  // below handles later viewport changes. On phones the sheet opens only
  // through the header or bottom control.
  const [podInspectorCollapsed, setPodInspectorCollapsed] = useState<boolean>(() => (
    isPhoneViewport() ? true : readInspectorCollapsed()
  ));
  const [directInspectorCollapsed, setDirectInspectorCollapsed] = useState<boolean>(() => (
    isPhoneViewport() ? true : readInspectorCollapsed(DIRECT_INSPECTOR_PREF_KEY)
  ));
  // Invite modal lives here (not in V2Inspector) so the chat header
  // invite icon and the inspector "+ Invite" button can both open it. The
  // modal itself is V2InviteModal — this component just owns open/close.
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteInitialTab, setInviteInitialTab] = useState<V2InviteTab>('people');
  const openInvite = useCallback((initialTab: V2InviteTab = 'people') => {
    setInviteInitialTab(initialTab);
    setInviteOpen(true);
  }, []);
  const closeInvite = useCallback(() => setInviteOpen(false), []);
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const phoneViewport = window.matchMedia(PHONE_MEDIA_QUERY);
    const onChange = () => {
      setPhone(phoneViewport.matches);
      if (phoneViewport.matches) {
        setPodInspectorCollapsed(true);
        setDirectInspectorCollapsed(true);
      }
    };
    onChange();
    phoneViewport.addEventListener('change', onChange);
    return () => phoneViewport.removeEventListener('change', onChange);
  }, []);
  // Assume visible until the ownership-status probe resolves. This prevents
  // the empty-state stack from flashing while the shell-level first-run modal
  // decides whether it should open; an established/dismissed user flips it off
  // as soon as the probe resolves.
  const [firstRunVisible, setFirstRunVisible] = useState(true);

  // File pills stay useful without an artifact sub-page in the compact
  // inspector: mint the same authorized ObjectStore URL and open it directly.
  const openFile = useCallback((fileName: string) => {
    if (!fileName) return;
    void getSignedAttachmentUrl(`/api/uploads/${fileName}`).then((signed) => {
      if (signed) window.open(signed, '_blank', 'noopener,noreferrer');
    });
  }, []);
  // Back from a pod on the phone returns to the list page.
  const backToPods = useCallback(() => navigate('/v2'), [navigate]);

  // Remember the last pod for the next automatic desktop selection, and keep
  // the local visit log. Sidebar Recent is ordered by message time.
  useEffect(() => {
    if (!paramPodId) return;
    writeLastPodId(paramPodId);
    recordPodVisit(paramPodId);
  }, [paramPodId]);

  // Resume the last valid pod; a new user without history lands in their
  // self-created invite-only workspace rather than the auto-joined HQ.
  //
  // The phone normally stays on the list — `/v2` IS the pods list page there
  // (#1578 direction C) — and that stays true for anyone who has opened a pod on
  // this device. The exception is a device that has never opened one, which is
  // every first login: the list has nothing to return to, and the workspace
  // thread with its welcome and composer is the actual first screen. So the same
  // resolution runs there too, exactly once. The redirect is self-limiting: it
  // sets LAST_POD_KEY (the paramPodId effect above), so the next `/v2` — the
  // thread's back arrow — finds the key set and stays on the list, and the
  // redirect is a `replace`, so browser-back does not bounce through it either.
  useEffect(() => {
    if (selectionMode !== 'auto' || paramPodId || loading || createFromConnectors) return;
    if (phone && readLastPodId()) return;
    if (pods.length === 0) return;

    const lastPodId = readLastPodId();
    const lastPod = lastPodId ? pods.find((pod) => pod._id === lastPodId) : undefined;
    const ownWorkspace = pods
      .filter((pod) => (
        pod.createdBy?._id === currentUser?._id
        && pod.joinPolicy === 'invite-only'
      ))
      .sort((left, right) => createdAtTime(left.createdAt) - createdAtTime(right.createdAt))[0];
    const destination = lastPod || ownWorkspace || pods[0];

    navigate(`/v2/pods/${destination._id}`, { replace: true });
  }, [selectionMode, paramPodId, pods, loading, navigate, currentUser?._id, phone, createFromConnectors]);

  const selectedPodId = paramPodId || null;
  const detail = useV2PodDetail(selectedPodId);
  const refreshMembersIfSelected = useRefreshIfSelected(selectedPodId, detail.refresh);
  // The sidebar's list knows the type before the detail loads. A room that isn't in the list yet
  // (a cold deep link, a just-opened "Talk to") reads as a team pod until its detail arrives.
  const selectedPodType = pods.find((pod) => pod._id === selectedPodId)?.type ?? detail.pod?.type;
  const directPod = INVITE_BLOCKED_POD_TYPES.has(String(selectedPodType));
  const inspectorCollapsed = directPod ? directInspectorCollapsed : podInspectorCollapsed;
  const toggleInspector = useCallback(() => {
    const next = !inspectorCollapsed;
    (directPod ? setDirectInspectorCollapsed : setPodInspectorCollapsed)(next);
    writeInspectorCollapsed(directPod ? DIRECT_INSPECTOR_PREF_KEY : INSPECTOR_PREF_KEY, next);
  }, [directPod, inspectorCollapsed]);
  const openInspector = useCallback(() => {
    (directPod ? setDirectInspectorCollapsed : setPodInspectorCollapsed)(false);
    writeInspectorCollapsed(directPod ? DIRECT_INSPECTOR_PREF_KEY : INSPECTOR_PREF_KEY, false);
  }, [directPod]);
  // Agent-room creation happens outside this pod-list hook. After navigation,
  // refresh the membership list once if that newly selected room is not in it
  // yet, so it immediately appears in the sidebar instead of waiting for a
  // later full-shell refresh.
  const refreshedMissingPodRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedPodId || loading || pods.some((pod) => pod._id === selectedPodId)) {
      if (pods.some((pod) => pod._id === selectedPodId)) refreshedMissingPodRef.current = null;
      return;
    }
    if (refreshedMissingPodRef.current === selectedPodId) return;
    refreshedMissingPodRef.current = selectedPodId;
    void podsState.refresh();
  }, [selectedPodId, pods, loading, podsState]);
  // Personal DMs are strictly 1:1. Keep agent-admin out of this set: it is
  // intentionally N:1 and remains invitable (ADR-001 §3.10).
  const inviteEnabled = Boolean(
    selectedPodId
    && detail.pod
    && !INVITE_BLOCKED_POD_TYPES.has(String(detail.pod.type)),
  );


  // Phone, no pod selected: the pods list IS the page.
  if (phone && !selectedPodId) {
    return (
      <div className="v2-shell v2-shell--list">
        <V2PodsSidebar
          selectedPodId={null}
          podsState={podsState}
          attentionCountByPod={attention.countByPod}
          variant="page"
        />
        <V2MobileTabs needsYouCount={attention.count ?? 0} />
        <V2FirstRunHero onVisibilityChange={setFirstRunVisible} />
      </div>
    );
  }

  // The inspector is a separate column only when expanded. When collapsed,
  // it's not rendered at all and the chat extends to the right edge — the
  // entry point is the toggle in the pod header (see V2Thread).
  const showInspector = Boolean(selectedPodId && !inspectorCollapsed);
  const shellClass = ['v2-shell', !showInspector ? 'v2-shell--no-inspector' : ''].filter(Boolean).join(' ');

  return (
    <div className={shellClass}>
      <V2NavRail needsYouCount={attention.count} />
      {!phone && (
        <V2PodsSidebar
          selectedPodId={selectedPodId}
          podsState={podsState}
          attentionCountByPod={attention.countByPod}
        />
      )}
      <V2Thread
        detail={detail}
        podsState={podsState}
        firstRunVisible={firstRunVisible}
        inspectorCollapsed={inspectorCollapsed}
        onToggleInspector={selectedPodId ? toggleInspector : undefined}
        onOpenMember={openInspector}
        onOpenInvite={inviteEnabled ? openInvite : undefined}
        onOpenFile={openFile}
        onBack={phone ? backToPods : undefined}
        onDecisionSettled={notifyAttentionChanged}
        onAgentStates={onAgentStates}
      />
      <V2MobileTabs needsYouCount={attention.count ?? 0} />
      {selectedPodId && !inspectorCollapsed && (
        <>
          <button
            type="button"
            className="v2-inspector-backdrop"
            aria-label={t('inspector.workspace.close')}
            onClick={toggleInspector}
          />
          <V2Inspector
            detail={detail}
            currentUserId={currentUser?._id || currentUser?.id}
            onPodChanged={() => podsState.refresh({ silent: true })}
            attentionItems={attention.items}
            attentionCount={attention.count === null ? null : (attention.countByPod[selectedPodId] || 0)}
            onClose={toggleInspector}
            onOpenInvite={inviteEnabled ? () => openInvite() : undefined}
            agentStates={agentStates?.podId === selectedPodId ? agentStates.rows : undefined}
            workFirstSeen={workFirstSeen}
          />
        </>
      )}
      <V2FirstRunHero onVisibilityChange={setFirstRunVisible} />
      {inviteEnabled && detail.pod && (
        <V2InviteModal
          open={inviteOpen}
          podId={detail.pod._id}
          podName={detail.pod.name || 'pod'}
          initialTab={inviteInitialTab}
          canAddMember={Boolean(currentUser && detail.pod.createdBy?._id
            && detail.pod.createdBy._id === (currentUser._id || currentUser.id))}
          onMemberAdded={refreshMembersIfSelected}
          onClose={closeInvite}
        />
      )}
    </div>
  );
};

export default V2Layout;
