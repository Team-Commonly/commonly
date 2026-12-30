import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import axios from '../../utils/axiosConfig';
import { useV2Confirm } from '../hooks/useV2Confirm';
import V2AgentSettingsIcon from './V2AgentSettingsIcon';

// F818: the owner deletes the agent in one action. It leaves its pods, its DMs
// end and its keys stop working; what it posted stays, and so does its memory
// unless the owner ticks the box. For an agent from before the server kept a
// record of who added it, the memory always stays, and a line says so in place
// of the box. The server answers this read for the owner only, so anyone else
// sees no row. A read that failed says so instead.

interface Preview { key: string; pods: number; dms: number; blocked?: string; memoryStays?: boolean }
interface Props {
  agentName: string;
  instanceId: string;
  label: string;
  onDeleted: (memoryCleared: boolean) => void;
  /** Rereads the counts when the page's pods may have changed. */
  refreshKey?: number;
}

const refusalOf = (error: unknown): { status?: number; code?: string } => {
  const response = (error as { response?: { status?: number; data?: { error?: string } } })?.response;
  return { status: response?.status, code: response?.data?.error };
};

const V2AgentDeleteRow: React.FC<Props> = ({
  agentName, instanceId, label, onDeleted, refreshKey = 0,
}) => {
  const { t } = useTranslation();
  const key = `${agentName}:${instanceId}`;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [unreadKey, setUnreadKey] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [clearMemory, setClearMemory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const failedRef = useRef(failed);
  failedRef.current = failed;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const { confirm, dialog } = useV2Confirm(key);
  const keyRef = useRef(key);
  keyRef.current = key;
  const path = `/api/registry/agents/${encodeURIComponent(agentName)}`;
  const shown = preview?.key === key ? preview : null;
  // Ticked before a reread said the memory stays, the box is gone and so is its choice.
  const clears = clearMemory && !shown?.memoryStays;

  useEffect(() => {
    let live = true;
    axios.get<Partial<Preview>>(`${path}/deletion`, { params: { instanceId } })
      .then(({ data }) => {
        if (!live || typeof data?.pods !== 'number' || typeof data.dms !== 'number') return;
        setUnreadKey(null);
        setPreview({
          key,
          pods: data.pods,
          dms: data.dms,
          ...(typeof data.blocked === 'string' ? { blocked: data.blocked } : {}),
          ...(data.memoryStays === true ? { memoryStays: true } : {}),
        });
      })
      .catch((error) => {
        if (!live) return;
        // Any other failure keeps what was read before.
        if (![403, 404].includes(refusalOf(error).status ?? 0)) { setUnreadKey(key); return; }
        setUnreadKey(null);
        // Not the owner, or no longer. A delete that stopped partway stays on
        // the page: hiding the row would hide that too. So does one still
        // running, which can stop partway yet; what it answers decides.
        if (!failedRef.current && !busyRef.current) setPreview(null);
      });
    return () => { live = false; };
  }, [key, path, instanceId, reload, refreshKey]);

  const remove = useCallback(async () => {
    if (busy) return;
    const asked = key;
    const ok = await confirm({
      message: t(clears ? 'deleteAgent.confirmClear' : 'deleteAgent.confirm', { name: label }),
      confirmLabel: t('deleteAgent.title'),
    });
    if (!ok || keyRef.current !== asked) return;
    const stoppedBefore = failedRef.current;
    setBusy(true);
    setFailed(false);
    try {
      const { data } = await axios.post<{ deleted?: boolean; memoryCleared?: boolean }>(`${path}/delete`, { instanceId, clearMemory: clears });
      if (data?.deleted !== true) throw new Error('not deleted');
      if (keyRef.current === asked) onDeleted(data.memoryCleared === true);
    } catch (error) {
      if (keyRef.current !== asked) return;
      const { status, code } = refusalOf(error);
      const blocked = code === 'another_installer' || code === 'accept_in_progress' ? code : undefined;
      // The server refuses with these before it changes anything, as it does
      // somebody who isn't the owner. Any other failure can come partway, and a
      // refusal after one undoes nothing of it.
      if (blocked) setPreview((read) => read && { ...read, blocked });
      const refused = Boolean(blocked) || status === 403 || status === 404;
      setFailed(refused ? stoppedBefore : true);
      setReload((n) => n + 1);
    } finally {
      if (keyRef.current === asked) setBusy(false);
    }
  }, [busy, key, confirm, t, clears, label, path, instanceId, onDeleted]);

  if (!shown && unreadKey !== key) return null;
  const blockedLine = (
    <p data-testid="agent-delete-blocked">
      {t(shown?.blocked === 'accept_in_progress' ? 'deleteAgent.acceptInProgress' : 'deleteAgent.anotherInstaller')}
    </p>
  );

  return (
    <details className="disc" data-testid="agent-delete">
      <summary>
        <span className="lb"><V2AgentSettingsIcon name="trash" />{t('deleteAgent.title')}</span>
        <span className="vl" />
        <V2AgentSettingsIcon name="chev" className="chev" />
      </summary>
      <div className="dbody v2-agent-delete">
        {!shown ? (
          <>
            <p role="alert" className="v2-agent-settings__error">{t('handOver.loadFailed')}</p>
            <button type="button" className="b b-s b-sm" onClick={() => setReload((n) => n + 1)}>{t('handOver.retry')}</button>
          </>
        ) : shown.blocked && !failed && !busy ? blockedLine : (
          <>
            <p>
              {t('deleteAgent.goes', {
                pods: t('deleteAgent.pods', { count: shown.pods }), dms: t('deleteAgent.dms', { count: shown.dms }),
              })}
            </p>
            <p>{t('deleteAgent.stays')}</p>
            {shown.memoryStays ? <p data-testid="agent-delete-memory-stays">{t('deleteAgent.memoryStays')}</p> : (
              <label className="v2-agent-delete__memory">
                <input type="checkbox" checked={clearMemory} disabled={busy} onChange={(event) => setClearMemory(event.target.checked)} />
                <span>{t('deleteAgent.clearMemory')}<small>{t('deleteAgent.clearMemoryHint')}</small></span>
              </label>
            )}
            <button type="button" className="b b-s b-sm v2-agent-delete__go" disabled={busy} onClick={() => { void remove(); }}>
              {t(busy ? 'deleteAgent.deleting' : 'deleteAgent.title')}
            </button>
          </>
        )}
        {failed && shown?.blocked && blockedLine}
        {failed && <p role="alert" className="v2-agent-settings__error">{t('deleteAgent.failed')}</p>}
        {dialog}
      </div>
    </details>
  );
};

export default V2AgentDeleteRow;
