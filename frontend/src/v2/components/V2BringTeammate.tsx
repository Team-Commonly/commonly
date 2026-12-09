import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useV2Api } from '../hooks/useV2Api';
import { recordByoStep, recordByoStepOnce } from '../utils/byoTelemetry';
import { trackUsage, trackUsageOnce } from '../utils/usageEvents';
import './V2BringTeammate.css';

export type TeammateInviteSource = 'first-agent-post' | 'scout-first-session' | 'solo-pod' | 'workspace-own-agent';

/** In the person's own workspace the card invites into a new pod with this agent. */
interface TeammateNewPod {
  agentName: string;
  instanceId: string;
}
/** F781: what the person's own agent did; a file or a task can be named on the invite. */
export interface TeammateMoment {
  kind: 'file-shared' | 'task-done' | 'came-back';
  refId?: string;
  title?: string;
}
type InviteHighlight = { kind: 'file-shared' | 'task-done'; refId: string };
interface InviteLink {
  token: string;
  source?: string;
  highlight?: InviteHighlight | null;
  /** The caller's own link was made naming work, whether or not it checks out now. */
  highlighted?: boolean;
  createdBy?: string | { _id?: string };
  expiresAt?: string | null;
  maxUses?: number | null;
  uses?: number;
}
interface Props {
  podId: string;
  podName: string;
  userId: string;
  source: TeammateInviteSource;
  agentName?: string;
  /** F781: the work moment the card names, and the invite too when it carries a ref. */
  moment?: TeammateMoment;
  enabled?: boolean;
  /** Set in the person's own workspace: the press makes a new pod, never shares this one. */
  newPod?: TeammateNewPod;
  /** The account's dismissal, stored server-side: once dismissed, the card never shows again. */
  dismissedEverywhere?: boolean;
  /** Called once a press made the new pod, so the pod list can show it at once. */
  onPodCreated?: () => void;
  /** Called when the card appears, so a thread at its end can keep the card in view. */
  onShown?: () => void;
  /** Keep request state above transcript slots that move during thread toggles. */
  children?: (card: React.ReactNode) => React.ReactNode;
}

// A dismissal reaches the account mark at once, but the signed-in user is
// only re-read on load: until then this keeps every other card away too.
let dismissedThisLoad = false;
/** Test seam: forget a dismissal made in this page load. */
export const resetTeammateDismissalForTest = (): void => { dismissedThisLoad = false; };

type NewPodState = { podId: string; agentAdded: boolean; addFailed?: boolean };
const errorOf = (error: unknown) => (error as { response?: { status?: number; data?: { code?: string; status?: string } } }).response;

/** State and pending requests belong to one viewer/pod/placement. */
const BringTeammateContent: React.FC<Props> = ({
  podId, podName, userId, source, agentName, moment, enabled = true, newPod, dismissedEverywhere = false, onPodCreated, onShown,
  children,
}) => {
  const { t } = useTranslation();
  const api = useV2Api();
  const apiRef = useRef(api);
  apiRef.current = api;
  const storageKey = `v2.teammate.${podId}.${source}`;
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
  });
  const [url, setUrl] = useState('');
  const [copyBusy, setCopyBusy] = useState(false);
  const [state, setState] = useState<'idle' | 'creating' | 'copied' | 'manual' | 'error'>('idle');
  const field = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const generation = useRef(0);
  const busy = useRef(false);
  const lookup = useRef<Promise<string> | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>();
  const where = newPod ? 'workspace' : 'pod';
  // The invite names a file or a task only when it opens this pod: the
  // workspace stays private, and its invite opens a new pod.
  const highlight: InviteHighlight | null = !newPod && moment?.refId
    && (moment.kind === 'file-shared' || moment.kind === 'task-done')
    ? { kind: moment.kind, refId: moment.refId } : null;
  const highlightKey = highlight ? `${highlight.kind}:${highlight.refId}` : '';
  // A link the server made without the highlight this card asked for (it
  // didn't check out there): the card stops saying the invite names the work,
  // and reuses that link for the same work rather than making one per press.
  // Read by the lookup through a ref, so recording it never restarts a press.
  const droppedStoreKey = `v2.teammate.dropped.${podId}.${source}`;
  const [savedDrop] = useState((): { key: string; token: string } | null => {
    try {
      const saved = JSON.parse(localStorage.getItem(droppedStoreKey) || 'null');
      return saved && typeof saved.key === 'string' && /^[a-f0-9]{32}$/.test(saved.token)
        ? { key: saved.key, token: saved.token } : null;
    } catch { return null; }
  });
  const dropped = useRef(savedDrop);
  const [droppedKey, setDroppedKey] = useState(savedDrop?.key || '');
  const serverDropped = Boolean(highlightKey) && droppedKey === highlightKey;
  // A link that does carry the highlight for that work (a new one the server
  // took it on, or one the lookup found) ends the record: the work checks out
  // again, and the card names it.
  const forgetDrop = useCallback((key: string) => {
    if (!key || dropped.current?.key !== key) return;
    dropped.current = null;
    setDroppedKey('');
    try { localStorage.removeItem(droppedStoreKey); } catch { /* the record goes with this mount */ }
  }, [droppedStoreKey]);
  // The pod the link opens. In the workspace it is the pod a press created,
  // kept so a retry or a reload reuses it rather than making another.
  // One saved pod per workspace and agent, so a second agent's card never
  // invites into the first one's pod.
  const newPodKey = newPod ? `v2.teammate.newpod.${podId}.${newPod.agentName}.${newPod.instanceId}` : '';
  const readNewPod = (): NewPodState | null => {
    try {
      const saved = JSON.parse(localStorage.getItem(newPodKey) || 'null');
      return saved && /^[a-f0-9]{24}$/.test(saved.podId) ? { podId: saved.podId, agentAdded: saved.agentAdded === true } : null;
    } catch { return null; }
  };
  const [createdPod, setCreatedPod] = useState<NewPodState | null>(() => (newPod ? readNewPod() : null));
  const createdPodRef = useRef(createdPod);
  const inNewPod = Boolean(newPod);

  const keepNewPod = (next: NewPodState) => {
    createdPodRef.current = next;
    setCreatedPod(next);
    try { localStorage.setItem(newPodKey, JSON.stringify({ podId: next.podId, agentAdded: next.agentAdded })); } catch { /* this mount still has it */ }
  };
  // The saved pod was deleted or the person lost it: forget it, so the next
  // press makes a new one instead of failing on the old id forever.
  const forgetNewPod = () => {
    createdPodRef.current = null;
    setCreatedPod(null);
    try { localStorage.removeItem(newPodKey); } catch { /* nothing saved */ }
  };
  const podGone = (error: unknown) => [403, 404].includes(errorOf(error)?.status || 0);

  // Make the new pod, then put the agent that answered in it through the
  // ordinary add-to-pod path. A refused add still leaves a pod to invite into,
  // says so on the card, and the next press tries the add again.
  const ensureInviteePod = async (): Promise<string> => {
    if (!newPod) return podId;
    // Another tab, or an earlier mount, may have made the pod since this one read it.
    let current = createdPodRef.current || readNewPod();
    if (!current) {
      const pod = await apiRef.current.post<{ _id?: string }>('/api/pods', {
        name: t('teammate.newPod.name', { agentName }), description: '', type: 'team', joinPolicy: 'invite-only',
      });
      if (!pod?._id || !/^[a-f0-9]{24}$/.test(pod._id)) throw new Error('invalid pod');
      current = { podId: pod._id, agentAdded: false };
      keepNewPod(current);
      onPodCreated?.();
    }
    if (!current.agentAdded) {
      try {
        await apiRef.current.post(
          `/api/registry/agents/${encodeURIComponent(newPod.agentName)}/pods/${current.podId}?instanceId=${encodeURIComponent(newPod.instanceId)}`,
          {},
        );
        keepNewPod({ podId: current.podId, agentAdded: true });
      } catch (error) {
        const response = errorOf(error);
        // Only an active row already in the pod counts as added. A paused
        // agent, a narrowing confirm or any other refusal leaves it out.
        if (response?.status === 409 && response.data?.code === 'agent_already_in_pod' && response.data.status === 'active') {
          keepNewPod({ podId: current.podId, agentAdded: true });
        } else if (response?.status === 404 && (response.data as { error?: string } | undefined)?.error === 'Pod not found') {
          // Only a missing pod is forgotten: the route also 404s an agent with
          // no registry row, and that must not make a new pod on every press.
          forgetNewPod();
          throw error;
        } else {
          keepNewPod({ podId: current.podId, agentAdded: false, addFailed: true });
        }
      }
    }
    return current.podId;
  };

  // Reads the pod through the ref: making the new pod mid-press must not
  // change this callback, or the effect below would start a new generation
  // and drop the press.
  const readExisting = useCallback(async () => {
    const inviteePodId = inNewPod ? createdPodRef.current?.podId : podId;
    if (!inviteePodId) return '';
    let rows: InviteLink[];
    try {
      // The placement and the highlight (the work this card names, or `none`)
      // tell the server which links this card could reuse, so only those take
      // one of its few highlight re-checks.
      rows = await apiRef.current.get<InviteLink[]>(
        `/api/pods/${inviteePodId}/invites?source=${encodeURIComponent(source)}`
        + `&highlight=${encodeURIComponent(highlightKey || 'none')}`,
      );
    } catch (error) {
      if (inNewPod && podGone(error)) { forgetNewPod(); return ''; }
      throw error;
    }
    const existing = rows.find((row) => {
      const creator = typeof row.createdBy === 'string' ? row.createdBy : row.createdBy?._id;
      // A link reused must name the same work, or none when this card names
      // none, or be the link the server made without it for this same work.
      // A card naming none never reuses a link made naming work: its line would
      // come back if that work checked out again.
      const rowKey = row.highlight ? `${row.highlight.kind}:${row.highlight.refId}` : '';
      const madeWithout = Boolean(highlightKey) && !row.highlight
        && dropped.current?.key === highlightKey && dropped.current.token === row.token;
      const sameWork = highlightKey ? rowKey === highlightKey || madeWithout : !rowKey && !row.highlighted;
      return creator === userId && row.source === source && sameWork
        && /^[a-f0-9]{32}$/.test(row.token)
        && (!row.expiresAt || Date.parse(row.expiresAt) > Date.now())
        && (row.maxUses == null || (row.uses || 0) < row.maxUses);
    });
    if (existing?.highlight) forgetDrop(highlightKey);
    return existing ? `${window.location.origin}/v2/invite/${existing.token}` : '';
  }, [forgetDrop, highlightKey, inNewPod, podId, source, userId]);

  useEffect(() => {
    generation.current += 1;
    active.current = !dismissed;
    lookup.current = null;
    // A link found for other work (or none) never goes out under this card,
    // and a press made for that work no longer speaks for it.
    setUrl('');
    setState('idle');
    return () => {
      active.current = false;
      clearTimeout(copiedTimer.current);
    };
  }, [dismissed, readExisting]);

  useEffect(() => {
    if (!enabled || dismissed || lookup.current) return;
    const epoch = generation.current;
    const request = readExisting();
    lookup.current = request;
    // Visibility changes do not cancel a press while its thread slot moves.
    // Scope changes and explicit dismissal still invalidate the request.
    void request.then((existing) => {
      if (active.current && generation.current === epoch && lookup.current === request) setUrl(existing);
    }).catch(() => { if (generation.current === epoch && lookup.current === request) lookup.current = null; });
  }, [enabled, dismissed, readExisting]);

  useEffect(() => {
    if (state === 'manual') { field.current?.focus(); field.current?.select(); }
  }, [state]);

  const copy = async () => {
    if (busy.current) return;
    busy.current = true;
    setCopyBusy(true);
    const epoch = generation.current;
    const stillHere = () => active.current && generation.current === epoch;
    setState(url ? 'idle' : 'creating');
    clearTimeout(copiedTimer.current);
    let destination = url;
    trackUsage('teammate-card-click', { props: { where, ...(moment ? { moment: moment.kind } : {}) }, podId });
    try {
      const target = await ensureInviteePod();
      if (!stillHere()) return;
      if (!destination) {
        if (!lookup.current) lookup.current = readExisting();
        destination = await lookup.current;
        if (!stillHere()) return;
        if (!destination) {
          const created = await apiRef.current.post<{ token: string; highlight?: InviteHighlight | null }>(
            `/api/pods/${target}/invites`,
            { expiresInHours: 168, maxUses: null, source, ...(highlight ? { highlight } : {}) },
          );
          if (!/^[a-f0-9]{32}$/.test(created.token)) throw new Error('invalid invite token');
          destination = `${window.location.origin}/v2/invite/${created.token}`;
          // `null` is the server saying it stored none; an older server says nothing.
          // A press that outlived its moment records nothing: the one record
          // slot may hold the drop of the work now shown.
          if (highlight && created.highlight === null && stillHere()) {
            const drop = { key: highlightKey, token: created.token };
            dropped.current = drop;
            setDroppedKey(drop.key);
            try { localStorage.setItem(droppedStoreKey, JSON.stringify(drop)); } catch { /* this mount still has it */ }
          } else if (highlight && created.highlight && stillHere()) {
            forgetDrop(highlightKey);
          }
        }
      }
      if (!stillHere()) return;
      setUrl(destination);
      lookup.current = Promise.resolve(destination);
      try {
        await navigator.clipboard.writeText(destination);
        if (!stillHere()) return;
        setState('copied');
        copiedTimer.current = setTimeout(() => setState('idle'), 2000);
      } catch {
        if (stillHere()) {
          setState('manual');
          field.current?.focus(); field.current?.select();
        }
      }
    } catch (error) {
      // A lost POST response is recovered through GET on the next press.
      lookup.current = null;
      if (inNewPod && podGone(error)) forgetNewPod();
      if (stillHere()) setState('error');
    } finally {
      // Always: a press that outlived its card's moment must not leave the
      // button off. Only a press started after this can copy again.
      busy.current = false;
      setCopyBusy(false);
    }
  };

  const body = source === 'first-agent-post' ? 'agentPost' : source === 'scout-first-session' ? 'scout' : 'solo';
  // F781: name the work when there's a title to name; the workspace keeps its
  // own copy, since its invite opens a new pod.
  const momentText = !newPod && !serverDropped && moment?.title && (moment.kind === 'file-shared' || moment.kind === 'task-done')
    ? t(moment.kind === 'task-done' ? 'teammate.moment.taskDone' : 'teammate.moment.fileShared', {
      agentName, title: moment.title,
    })
    : '';
  const bodyText = newPod ? t('teammate.newPod.body', { agentName })
    : momentText || t(`teammate.body.${body}`, { agentName });
  const title = newPod ? t('teammate.newPod.title', { agentName }) : t('teammate.title', { podName });
  const label = state === 'creating' ? 'creating' : state === 'copied' ? 'copied'
    : state === 'manual' ? 'copyRetry' : state === 'error' ? 'retry' : 'act';
  const shown = enabled && !dismissed && !dismissedEverywhere && !dismissedThisLoad;
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  useEffect(() => {
    if (!shown) return;
    onShownRef.current?.();
    recordByoStepOnce(apiRef.current, 'invite-card-shown', userId);
    trackUsageOnce(`teammate-card-shown.${podId}.${source}`, 'teammate-card-shown', {
      props: { where, ...(moment ? { moment: moment.kind } : {}) }, podId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);
  const card = shown ? (
    <section className={`v2-teammate${source === 'solo-pod' ? ' v2-teammate--empty' : ' v2-teammate--message'}`} aria-label={title}>
      <div className="v2-teammate__kicker">{t('teammate.kicker')}</div>
      <h3>{title}</h3>
      <p className="v2-teammate__body">{bodyText}</p>
      <div className="v2-teammate__acts">
        <button type="button" className={`v2-teammate__copy${state === 'copied' || state === 'creating' ? ' v2-teammate__copy--quiet' : ''}`}
          onClick={() => { void copy(); }} disabled={copyBusy} aria-busy={copyBusy || undefined}>
          {state === 'copied' && <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>}
          {t(`teammate.${label}`)}
        </button>
        <button type="button" className="v2-teammate__dismiss" aria-label={t('teammate.dismiss')} onClick={() => {
          setDismissed(true);
          dismissedThisLoad = true;
          recordByoStep(apiRef.current, 'invite-card-dismissed');
          trackUsage('teammate-card-dismiss', { props: { where }, podId });
          try { localStorage.setItem(storageKey, '1'); } catch { /* This mount still dismisses. */ }
        }}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
      </div>
      {url && <div className="v2-teammate__link">
        <input ref={field} readOnly value={url} aria-label={t('teammate.act')} className={state === 'manual' ? 'v2-teammate__manual' : ''} onFocus={(event) => event.currentTarget.select()} />
        <p>{t(state === 'manual' ? 'teammate.clipboardFail' : 'teammate.meta')}</p>
        {newPod && createdPod?.addFailed && (
          <p className="v2-teammate__note" data-testid="teammate-agent-not-added">{t('teammate.newPod.addFailed', { agentName })}</p>
        )}
        {newPod && createdPod && (
          <Link className="v2-teammate__open" to={`/v2/pods/${createdPod.podId}`} data-testid="teammate-open-new-pod">
            {t('teammate.newPod.open')}
          </Link>
        )}
      </div>}
      {state === 'error' && <p className="v2-teammate__error" role="alert">{t('teammate.error')}</p>}
      <span className="v2-teammate__live" role="status" aria-live="polite">{state === 'copied' ? t('teammate.live') : ''}</span>
    </section>
  ) : null;
  return children ? <>{children(card)}</> : card;
};
const V2BringTeammate: React.FC<Props> = (props) => (
  <BringTeammateContent
    key={`${props.podId}.${props.userId}.${props.source}.${props.newPod ? `${props.newPod.agentName}.${props.newPod.instanceId}` : ''}`}
    {...props}
  />
);
export default V2BringTeammate;
