import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import axios from '../../utils/axiosConfig';
import V2AgentSettingsIcon from './V2AgentSettingsIcon';
import { useOpensOnDemand } from '../hooks/useOpensOnDemand';
import { localizeRelativeTime } from '../utils/localizeRelativeTime';

interface Props {
  agentName: string;
  instanceId: string;
}

export interface CommonlyCall {
  podId: string;
  podName: string | null;
  taskId: string | null;
  seq: number;
  at: string;
  tool: string;
  status: 'completed' | 'failed';
}

interface CallsResponse { enabled: boolean; calls: CommonlyCall[] }

// The Identity & access list's Commonly calls row (TASK-513 slice 3): the
// newest commonly_* tool calls this agent made, as the server recorded them on
// its pods' records. Only the agent's owner gets an answer, and only from pods
// the record is on for and they belong to, so for anyone else, or with the
// record off, the row isn't drawn at all rather than reading as "no calls".
const V2AgentCommonlyCallsRow: React.FC<Props> = ({ agentName, instanceId }) => {
  const { t } = useTranslation();
  const [calls, setCalls] = useState<CommonlyCall[]>([]);
  const [shown, setShown] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  // A failed load opens the list so its message and retry are in view.
  const [open, setOpen] = useOpensOnDemand(loadError);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // Set on every mount, not only the first: StrictMode mounts twice.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const { data } = await axios.get<CallsResponse>(
        `/api/registry/agents/${encodeURIComponent(agentName)}/instances/${encodeURIComponent(instanceId)}/commonly-calls`,
      );
      if (!active.current) return;
      setCalls(data?.calls || []);
      setShown(Boolean(data?.enabled));
    } catch (requestError) {
      if (!active.current) return;
      const status = (requestError as { response?: { status?: number } })?.response?.status;
      // Not the owner, or no such agent: there is nothing of theirs to show here.
      if (status === 403 || status === 404 || status === 401) {
        setCalls([]);
        setShown(false);
      } else {
        setShown(true);
        setLoadError(t('agentSettings.callsLoadError'));
      }
    } finally {
      if (active.current) setLoading(false);
    }
  }, [agentName, instanceId, t]);

  useEffect(() => { void load(); }, [load]);

  if (!shown) return null;
  const panelId = `agent-calls-${instanceId}`;
  const title = t('agentSettings.callsTitle');
  const failed = calls.filter((call) => call.status === 'failed').length;

  return <>
    <div className="lrow">
      <span className="lb"><V2AgentSettingsIcon name="bolt" />{title}</span>
      <span className="vl">
        {loadError ? <span className="mu">{t('agentSettings.callsUnavailable')}</span>
          : calls.length > 0 ? [t('agentSettings.callsCount', { count: calls.length }),
            failed > 0 && t('agentSettings.callsFailedCount', { count: failed })].filter(Boolean).join(' · ')
            : <span className="mu">{loading ? t('agentSettings.callsLoading') : t('agentSettings.callsNone')}</span>}
      </span>
      <span className="ac">
        <button ref={toggleRef} type="button" className="b b-g ib b-sm v2-agent-settings-page__toggle" title={title} aria-label={title}
          aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}>
          <V2AgentSettingsIcon name="chev" />
        </button>
      </span>
    </div>
    {open && <div id={panelId} role="region" aria-label={title} className="v2-agent-settings-page__panel">
      {loadError && <div className="lrow v2-agent-settings-page__alert v2-agent-settings-page__alert--muted">
        <span className="lb" role="alert"><V2AgentSettingsIcon name="alert" />{loadError}</span>
        <span className="ac">
          <button type="button" className="b b-s b-sm" disabled={loading}
            onClick={() => { void load().then(() => toggleRef.current?.focus()); }}>{t('agentSettings.callsRetry')}</button>
        </span>
      </div>}
      {!loadError && <div className="lrow v2-agent-settings-page__plain">
        {/* A note, not a value: a phone right-aligns values, and two lines of prose read badly that way. */}
        <span className="v2-agent-settings-page__note">{calls.length > 0 ? t('agentSettings.callsNote') : t('agentSettings.callsNoneNote')}</span>
      </div>}
      {!loadError && calls.map((call) => (
        <div key={`${call.podId}:${call.taskId || ''}:${call.seq}`} className="lrow v2-agent-settings-page__plain"
          data-testid="agent-commonly-call">
          <span className="v2-agent-settings-page__grantname">
            <strong>{call.tool}</strong>
            <span className="mo">{[call.podName || t('agentSettings.callsUnknownPod'),
              call.taskId, localizeRelativeTime(call.at, t, { pastEvent: true })].filter(Boolean).join(' · ')}</span>
          </span>
          <span className="ac">{call.status === 'failed' && <span className="mo">{t('agentSettings.callsFailed')}</span>}</span>
        </div>
      ))}
    </div>}
  </>;
};

export default V2AgentCommonlyCallsRow;
