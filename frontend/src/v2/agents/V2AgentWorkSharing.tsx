import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import axios from '../../utils/axiosConfig';
import { useV2Confirm } from '../hooks/useV2Confirm';

// ADR-038 §4 (F657): the owner's per-pod choice of whether that pod's members
// see where this agent is working. One agent has one workspace for every pod,
// so the choice is per pod, and turning it on says so. Only the agent's owner
// can read the list (the server answers anyone else 403), so anyone else sees
// nothing here.

export type WorkMode = 'off' | 'branch' | 'files';
const MODES: WorkMode[] = ['off', 'branch', 'files'];
const WIDTH: Record<WorkMode, number> = { off: 0, branch: 1, files: 2 };

interface SharedPod {
  podId: string;
  podName: string;
  memberCount: number;
  /** Private, invite-only and not a DM: the only pods that may see it. */
  eligible: boolean;
  mode: WorkMode;
}

const statusOf = (error: unknown): number | undefined => (error as { response?: { status?: number } })?.response?.status;
const codeOf = (error: unknown): string | undefined => (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
const isMode = (value: unknown): value is WorkMode => MODES.includes(value as WorkMode);

const rowsFrom = (data: { pods?: unknown } | undefined): SharedPod[] => (Array.isArray(data?.pods) ? data.pods : [])
  .filter((pod: Partial<SharedPod>) => typeof pod?.podId === 'string' && pod.podId)
  .map((pod: Partial<SharedPod>) => ({
    podId: String(pod.podId),
    podName: String(pod.podName || ''),
    memberCount: Number(pod.memberCount) || 0,
    eligible: pod.eligible === true,
    mode: isMode(pod.mode) ? pod.mode : 'off',
  }));

const V2AgentWorkSharing: React.FC<{ agentName: string; instanceId: string }> = ({ agentName, instanceId }) => {
  const { t } = useTranslation();
  const identity = `${agentName}:${instanceId}`;
  const [pods, setPods] = useState<{ identity: string; rows: SharedPod[] } | null>(null);
  // One save per pod at a time; other pods stay usable while one saves. The ref
  // stops a double click that lands before the state does.
  const [busyPods, setBusyPods] = useState<string[]>([]);
  const busyRef = useRef(new Set<string>());
  const [error, setError] = useState<string | null>(null);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const { confirm, dialog } = useV2Confirm(identity);
  const base = `/api/registry/agents/${encodeURIComponent(agentName)}/work-sharing`;

  useEffect(() => {
    let active = true;
    setPods(null);
    setError(null);
    setBusyPods([]);
    busyRef.current = new Set();
    // Wrapped, so a client that answers nothing, or throws at once, reads as a
    // failed read rather than breaking the page.
    Promise.resolve()
      .then(() => axios.get(`${base}?instanceId=${encodeURIComponent(instanceId)}`))
      .then((response) => {
        if (active) setPods({ identity, rows: rowsFrom(response?.data) });
      })
      // Not the owner, or the list can't be read: nothing shows, rather than a
      // control that can't save.
      .catch(() => { if (active) setPods({ identity, rows: [] }); });
    return () => { active = false; };
  }, [base, identity, instanceId]);

  const choose = async (pod: SharedPod, mode: WorkMode) => {
    if (mode === pod.mode || busyRef.current.has(pod.podId)) return;
    const requested = identity;
    // Turning it on, or adding file names, is when the owner learns who sees
    // what. Narrowing or turning it off only shows less, so it never asks.
    if (WIDTH[mode] > WIDTH[pod.mode]) {
      const confirmed = await confirm({
        message: t(mode === 'files' ? 'agentSettings.workSharing.confirmFiles' : 'agentSettings.workSharing.confirmBranch', {
          count: pod.memberCount, pod: pod.podName,
        }),
        confirmLabel: t('agentSettings.workSharing.turnOn'),
      });
      if (!confirmed || identityRef.current !== requested || busyRef.current.has(pod.podId)) return;
    }
    busyRef.current.add(pod.podId);
    setBusyPods([...busyRef.current]);
    setError(null);
    try {
      const { data } = await axios.put(`${base}/pods/${encodeURIComponent(pod.podId)}`, { mode, instanceId });
      if (identityRef.current !== requested) return;
      const saved = isMode(data?.mode) ? data.mode : mode;
      setPods((current) => current && ({
        ...current,
        rows: current.rows.map((row) => (row.podId === pod.podId ? { ...row, mode: saved } : row)),
      }));
    } catch (requestError) {
      if (identityRef.current !== requested) return;
      const status = statusOf(requestError);
      const code = codeOf(requestError);
      const updateRows = (change: (rows: SharedPod[]) => SharedPod[]) => setPods((current) => (
        current && current.identity === requested ? { ...current, rows: change(current.rows) } : current));
      if (status === 409 && code === 'work_sharing_pod_not_private') {
        // The pod stopped being private and invite-only: only Off is left, so
        // a retry can't run into the same refusal.
        updateRows((rows) => rows.map((row) => (row.podId === pod.podId ? { ...row, eligible: false } : row)));
        setError(t('agentSettings.workSharing.refusedNotPrivate', { pod: pod.podName }));
      } else if (status === 404 && code === 'agent_not_in_pod') {
        // The agent left the pod, or the owner did: there's nothing to choose.
        updateRows((rows) => rows.filter((row) => row.podId !== pod.podId));
        setError(t('agentSettings.workSharing.refusedGone', { pod: pod.podName }));
      } else if (status === 409 && code === 'work_sharing_install_changed') {
        // The agent was removed from the pod, or removed and added back, while
        // this saved, so nothing was stored. The list is read again, so this
        // pod's row shows what is stored now, or goes if the agent is no longer
        // there. Only this row: another pod's save may land after the read.
        setError(t('agentSettings.workSharing.refusedReinstalled', { pod: pod.podName }));
        try {
          const { data } = await axios.get(`${base}?instanceId=${encodeURIComponent(instanceId)}`);
          const fresh = rowsFrom(data).find((row) => row.podId === pod.podId);
          if (identityRef.current === requested) {
            updateRows((rows) => (fresh
              ? rows.map((row) => (row.podId === pod.podId ? fresh : row))
              : rows.filter((row) => row.podId !== pod.podId)));
          }
        } catch {
          // The rows stay as they were; the line above already says to retry.
        }
      } else {
        setError(status === 403 ? t('agentSettings.workSharing.refusedOwner') : t('agentSettings.workSharing.saveFailed'));
      }
    } finally {
      if (identityRef.current === requested) {
        busyRef.current.delete(pod.podId);
        setBusyPods([...busyRef.current]);
      }
    }
  };

  // With no pods left (the last one refused the save as gone), the section
  // still shows while there's a line saying why.
  if (!pods || pods.identity !== identity || (!pods.rows.length && !error)) return null;

  return (
    <section className="v2-agent-settings-page__group v2-agent-work-sharing" aria-labelledby="agent-work-sharing">
      {dialog}
      <h2 id="agent-work-sharing" className="gtitle">
        <svg className="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 13, height: 13 }} aria-hidden="true"><circle cx="6" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="8" r="2" /><path d="M6 8v8M18 10c0 4-6 3-10.5 6.5" /></svg>
        {t('agentSettings.workSharing.title')}
      </h2>
      <p className="v2-agent-work-sharing__intro">{t('agentSettings.workSharing.intro')}</p>
      {error && <p className="v2-agent-work-sharing__error" role="alert">{error}</p>}
      <div className="list">
        {pods.rows.map((pod) => (
          <div className="lrow v2-agent-work-sharing__pod" key={pod.podId} data-pod={pod.podId}>
            <span className="lb"><Link to={`/v2/pods/${pod.podId}`}>{pod.podName}</Link></span>
            <span className="vl">
              <span className="mo">{t('agentSettings.workSharing.members', { count: pod.memberCount })}</span>
            </span>
            <span className="ac">
              <span className="seg seg--sm" role="radiogroup" aria-busy={busyPods.includes(pod.podId)}
                aria-label={t('agentSettings.workSharing.choiceFor', { pod: pod.podName })}>
                {MODES.map((mode) => (
                  <label key={mode}>
                    <input type="radio" name={`work-sharing-${pod.podId}`} value={mode}
                      checked={pod.mode === mode}
                      disabled={busyPods.includes(pod.podId) || (mode !== 'off' && !pod.eligible)}
                      onChange={() => { void choose(pod, mode); }} />
                    <span>{t(`agentSettings.workSharing.mode_${mode}`)}</span>
                  </label>
                ))}
              </span>
            </span>
            {/* Its own line under the row, so a long reason never squeezes the pod's name. */}
            {!pod.eligible && <span className="v2-agent-work-sharing__note">{t('agentSettings.workSharing.notPrivate')}</span>}
          </div>
        ))}
      </div>
    </section>
  );
};

export default V2AgentWorkSharing;
