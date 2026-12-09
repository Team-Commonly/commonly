import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import axios from '../../utils/axiosConfig';
import { useV2Confirm } from '../hooks/useV2Confirm';
import { appDateLocale } from '../utils/appLocale';

// F659: the owner hands an agent or a pod to another person, who becomes the
// owner once they accept (from their Needs-you row on Activity). Only the owner
// can read the options (the server answers anyone else 403), so anyone else
// sees nothing here. One offer waits at a time, with a way to take it back.
// F788: an instance admin reads an agent's options too once its owner is away
// (`asAdmin`), and gets wording that speaks of the owner, not "you".

export type HandOverTarget =
  | { kind: 'agent'; agentName: string; instanceId: string; label: string }
  | { kind: 'pod'; podId: string; label: string };

interface Candidate { id: string; name: string; username?: string }
// `to` is null when the offer was started for the owner, by an admin or on a
// creator's leaving: the server doesn't say who it's for.
interface Pending { id: string; to: { id: string; name: string } | null; expiresAt: string }
interface Options { candidates: Candidate[]; blocked?: string; pending: Pending | null; asAdmin?: boolean }

const statusOf = (error: unknown): number | undefined => (error as { response?: { status?: number } })?.response?.status;
const codeOf = (error: unknown): string | undefined => (error as { response?: { data?: { error?: string } } })?.response?.data?.error;

const optionsFrom = (data: Partial<Options> | undefined): Options => ({
  candidates: (Array.isArray(data?.candidates) ? data!.candidates : [])
    .filter((c) => typeof c?.id === 'string' && c.id)
    .map((c) => ({ id: String(c.id), name: String(c.name || c.username || ''), username: c.username })),
  ...(typeof data?.blocked === 'string' ? { blocked: data.blocked } : {}),
  ...(data?.asAdmin === true ? { asAdmin: true } : {}),
  pending: data?.pending && typeof data.pending.id === 'string'
    ? {
      id: data.pending.id,
      to: data.pending.to ? { id: String(data.pending.to.id || ''), name: String(data.pending.to.name || '') } : null,
      expiresAt: String(data.pending.expiresAt || ''),
    }
    : null,
});

const dayOf = (value: string, language: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(appDateLocale(language), { month: 'short', day: 'numeric' });
};

const targetKey = (target: HandOverTarget): string => (
  target.kind === 'agent' ? `agent:${target.agentName}:${target.instanceId}` : `pod:${target.podId}`
);

/**
 * The body: who it can go to, the offer, or the offer waiting. `onOwner` is
 * true once the server has answered the owner's read and false on a refusal
 * (403/404). A transient failure leaves it as it was, so a frame that can't
 * otherwise tell who owns it shows only when the server said so, and a frame
 * that already showed keeps its retry (and a pending offer's take-back)
 * reachable. `refreshKey` rereads the options when the page's pods
 * may have changed. Without `onOwner` (the inspector, which knows the pod's
 * owner) a failed read offers a retry. Its second argument is true for an admin
 * reassigning an agent whose owner is away.
 */
export const V2HandOverBody: React.FC<{ target: HandOverTarget; onOwner?: (owner: boolean, asAdmin?: boolean) => void; refreshKey?: number }> = ({
  target, onOwner, refreshKey = 0,
}) => {
  const { t, i18n } = useTranslation();
  const key = targetKey(target);
  const [options, setOptions] = useState<{ key: string; value: Options } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [chosen, setChosen] = useState('');
  const [busy, setBusy] = useState<'offer' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;
  const { confirm, dialog } = useV2Confirm(key);
  const onOwnerRef = useRef(onOwner);
  onOwnerRef.current = onOwner;

  useEffect(() => {
    let live = true;
    setLoadFailed(false);
    const params = target.kind === 'agent'
      ? { kind: 'agent', agentName: target.agentName, instanceId: target.instanceId }
      : { kind: 'pod', podId: target.podId };
    axios.get('/api/ownership-transfers/options', { params })
      .then((res) => {
        if (!live) return;
        const value = optionsFrom(res.data);
        setOptions({ key, value });
        setChosen((current) => (value.candidates.some((c) => c.id === current) ? current : value.candidates[0]?.id || ''));
        onOwnerRef.current?.(true, value.asAdmin === true);
      })
      .catch((requestError) => {
        if (!live) return;
        setOptions(null);
        if (statusOf(requestError) === 403 || statusOf(requestError) === 404) {
          onOwnerRef.current?.(false);
          return;
        }
        setLoadFailed(true);
      });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, reload, refreshKey]);

  const shown = options?.key === key ? options.value : null;

  const offer = useCallback(async () => {
    if (busy || !shown) return;
    const person = shown.candidates.find((c) => c.id === chosen);
    if (!person) return;
    const asked = key;
    const ok = await confirm({
      message: target.kind === 'agent'
        ? t(shown.asAdmin ? 'handOver.confirmAgentAdmin' : 'handOver.confirmAgent', { name: target.label, person: person.name })
        : t('handOver.confirmPod', { pod: target.label, person: person.name }),
      confirmLabel: t('handOver.offer'),
    });
    if (!ok || keyRef.current !== asked) return;
    setBusy('offer');
    setError(null);
    try {
      await axios.post('/api/ownership-transfers', target.kind === 'agent'
        ? { kind: 'agent', agentName: target.agentName, instanceId: target.instanceId, toUserId: person.id }
        : { kind: 'pod', podId: target.podId, toUserId: person.id });
      setReload((n) => n + 1);
    } catch (requestError) {
      const code = codeOf(requestError);
      setError(code === 'recipient_not_in_every_pod' ? t('handOver.recipientNotInEveryPod')
        : code === 'another_installer' ? t('handOver.anotherInstaller')
          : code === 'owner_not_in_every_pod' ? t('handOver.ownerNotInEveryPod')
            : t('handOver.failed'));
      // The recipient's eligibility moved under the list: read it again.
      if (code === 'transfer_pending' || code === 'recipient_not_in_every_pod') setReload((n) => n + 1);
    } finally {
      setBusy(null);
    }
  }, [busy, shown, chosen, key, confirm, target, t]);

  const takeBack = useCallback(async () => {
    if (busy || !shown?.pending) return;
    setBusy('cancel');
    setError(null);
    try {
      await axios.post(`/api/ownership-transfers/${encodeURIComponent(shown.pending.id)}/cancel`);
    } catch (requestError) {
      // One that already ended needs no taking back: the reread shows what's true.
      const code = codeOf(requestError);
      if (code === 'accept_in_progress') setError(t('handOver.acceptInProgress'));
      else if (code !== 'transfer_closed') setError(t('handOver.failed'));
    } finally {
      setBusy(null);
      setReload((n) => n + 1);
    }
  }, [busy, shown, t]);

  if (loadFailed) {
    return (
      <div className="v2-hand-over" data-testid="hand-over">
        <p role="alert" className="v2-hand-over__error">{t('handOver.loadFailed')}</p>
        <button type="button" className="v2p-b v2p-b-g v2p-b-sm" onClick={() => setReload((n) => n + 1)}>{t('handOver.retry')}</button>
      </div>
    );
  }
  if (!shown) return null;

  let body: React.ReactNode;
  if (shown.pending) {
    body = (
      <>
        <p className="v2-hand-over__text" data-testid="hand-over-waiting">
          {shown.pending.to
            ? t('handOver.waiting', { person: shown.pending.to.name, date: dayOf(shown.pending.expiresAt, i18n.language) })
            : t('handOver.waitingSomeone', { date: dayOf(shown.pending.expiresAt, i18n.language) })}
        </p>
        <button type="button" className="v2p-b v2p-b-g v2p-b-sm" disabled={busy !== null} onClick={() => { void takeBack(); }}>
          {busy === 'cancel' ? t('handOver.takingBack') : t('handOver.takeBack')}
        </button>
      </>
    );
  } else if (shown.blocked) {
    body = (
      <p className="v2-hand-over__text" data-testid="hand-over-blocked">
        {shown.blocked === 'another_installer' ? t('handOver.anotherInstaller')
          : shown.blocked === 'agent_in_no_pod' ? t('handOver.notInPod')
            : shown.blocked === 'owner_not_in_every_pod' ? t('handOver.ownerNotInEveryPod')
              : t('handOver.notTransferable')}
      </p>
    );
  } else if (!shown.candidates.length) {
    body = (
      <p className="v2-hand-over__text" data-testid="hand-over-nobody">
        {target.kind === 'agent' ? t('handOver.noCandidatesAgent') : t('handOver.noCandidatesPod')}
      </p>
    );
  } else {
    body = (
      <>
        <p className="v2-hand-over__text">{target.kind === 'agent' ? t(shown.asAdmin ? 'handOver.adminIntro' : 'handOver.agentIntro') : t('handOver.podIntro')}</p>
        <div className="v2-hand-over__row">
          <select
            className="v2-hand-over__select"
            aria-label={t('handOver.recipient')}
            value={chosen}
            disabled={busy !== null}
            onChange={(event) => setChosen(event.target.value)}
          >
            {shown.candidates.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <button type="button" className="v2p-b v2p-b-s v2p-b-sm" disabled={busy !== null || !chosen} onClick={() => { void offer(); }}>
            {busy === 'offer' ? t('handOver.offering') : t('handOver.offer')}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className="v2-hand-over" data-testid="hand-over">
      {body}
      {error && <p role="alert" className="v2-hand-over__error">{error}</p>}
      {dialog}
    </div>
  );
};

/**
 * The agent settings page's row: a fold like How it runs, shown to the owner,
 * and to an instance admin once the owner is away (titled for reassigning).
 */
export const V2AgentHandOverRow: React.FC<{
  agentName: string; instanceId: string; label: string; icon: React.ReactNode; chev: React.ReactNode; refreshKey?: number;
}> = ({
  agentName, instanceId, label, icon, chev, refreshKey,
}) => {
  const { t } = useTranslation();
  const [owner, setOwner] = useState<boolean | null>(null);
  const [asAdmin, setAsAdmin] = useState(false);
  const onOwner = useCallback((isOwner: boolean, admin?: boolean) => {
    setOwner(isOwner);
    setAsAdmin(isOwner && admin === true);
  }, []);
  return (
    <details className="disc" data-testid="agent-hand-over" hidden={owner !== true}>
      <summary>
        <span className="lb">{icon}{t(asAdmin ? 'handOver.adminTitle' : 'handOver.agentTitle')}</span>
        <span className="vl" />
        {chev}
      </summary>
      <div className="dbody">
        <V2HandOverBody target={{ kind: 'agent', agentName, instanceId, label }} onOwner={onOwner} refreshKey={refreshKey} />
      </div>
    </details>
  );
};

export default V2HandOverBody;
