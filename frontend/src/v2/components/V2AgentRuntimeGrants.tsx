import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { machineDisplayName } from '../utils/machineLabel';
import { appDateLocale } from '../utils/appLocale';
import { useV2Api } from '../hooks/useV2Api';
import { useOpensOnDemand } from '../hooks/useOpensOnDemand';
import V2AgentProviderKey from './V2AgentProviderKey';
import V2AgentSettingsIcon from '../agents/V2AgentSettingsIcon';
import ConnectorLogo, { connectorName } from '../connectors/ConnectorLogo';
import V2RuntimeControls, { runtimeNotReady, RuntimeSettings, RuntimeUpdate } from './V2RuntimeControls';
import { browserIsWindows, daemonSetupCommandFor } from '../utils/daemonSetupCommand';
import { usePhone } from '../connectors/usePhone';
import V2AgentMoveSeat from './V2AgentMoveSeat';
import V2DaemonRevokedReason, {
  hasDaemonRevokedReasonText, revokedComputerSetup, RevokedComputerHost, V2KeepsUnsandboxedNote, V2UnsandboxedUnknownNote,
} from './V2DaemonRevokedReason';

export interface Runtime extends RuntimeSettings {}

interface AgentGrant {
  grantId: string;
  tools: string[];
  connector: string | null;
  podId: string | null;
  // Null for a seat grant, and for a pod the viewer isn't in and didn't
  // install the agent into (an admin reaching the agent to revoke).
  podName: string | null;
  grantedBy: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  canRevoke: boolean;
}

interface AgentGrantsResponse {
  grants: AgentGrant[];
}

interface Placement {
  boundMachineId: string | null;
  requestedMachineId: string | null;
  boundMachineRevoked: boolean;
  // F641: why the bound computer's key was revoked, as a stable code, or null.
  boundMachineRevokedReason?: string | null;
  // F641: with a reason, the revoked computer's OS and sandbox opt-in, for its own setup line.
  boundMachineHost?: RevokedComputerHost | null;
  // F476: the computer whose removal unbound this agent, while it sits unplaced.
  removedMachine?: { name: string; at: string } | null;
  activeMachines: Array<{ machineId: string; name: string; createdAt?: string | null }>;
}

interface PlacementFailure {
  response?: { data?: { code?: string; blockers?: Array<{ podName: string; installerName: string }> } };
}

interface Props {
  name: string;
  instanceId: string;
  runtime: Runtime;
  onSaveRuntime?: (update: RuntimeUpdate) => Promise<void>;
  /** Told when the body holds something to act on, so a closed disclosure around it can open. */
  onNeedsAttention?: (needs: boolean) => void;
}

const WALKED_ADAPTERS: Record<string, string> = {
  claude: 'Claude Code',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  dsh: 'DeepSeek Harness',
};

export const describeRuntime = (runtime: Runtime): { mode: 'native' | 'hosted' | 'daemon' | 'cli' | 'unknown'; adapter: string | null } => {
  const type = String(runtime.runtimeType || '').toLowerCase();
  const adapterKey = String(runtime.adapter || type).toLowerCase();
  const mode = type === 'wrapper' ? (runtime.managed === false ? 'cli' : 'daemon')
    : type === 'native' ? 'native'
      : type === 'hosted' || type === 'internal' || runtime.host === 'cloud' ? 'hosted'
      : runtime.host === 'byo' && WALKED_ADAPTERS[adapterKey] ? 'cli' : 'unknown';
  return { mode, adapter: WALKED_ADAPTERS[adapterKey] || null };
};

const dateLabel = (value: string | null): string => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(appDateLocale());
};

const grantEnded = (grant: AgentGrant): boolean => Boolean(grant.revokedAt) || new Date(grant.expiresAt).getTime() <= Date.now();

// The body of the How it runs disclosure: where it runs, the runtime controls and the own-key entry.
const V2AgentRuntimeBody: React.FC<Props> = ({
  name, instanceId, runtime, onSaveRuntime, onNeedsAttention,
}) => {
  const { t, i18n } = useTranslation();
  const api = useV2Api();
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [machineChoice, setMachineChoice] = useState('');
  const [placementError, setPlacementError] = useState('');
  const [moving, setMoving] = useState(false);

  const placementFailure = (error: unknown, fallback: string): string => {
    const data = (error as PlacementFailure)?.response?.data;
    if (data?.code === 'another_installer') {
      const blockers = (data.blockers || []).map(({ podName, installerName }) => t('agentManage.runtime.blocker', { podName, installerName }))
        .join(t('agentManage.runtime.blockerSeparator'));
      return blockers ? t('agentManage.runtime.blockedBy', { blockers }) : t('agentManage.runtime.blockedGeneric');
    }
    const key: Record<string, string> = {
      owner_installation_missing: 'placementOwnerMissing', unknown_installer: 'placementUnknownInstaller',
      target_revoked: 'targetUnavailable', target_missing: 'targetUnavailable',
      binding_changed: 'placementChanged', agent_missing: 'placementError',
      in_process_agent_no_token: 'hostedCannotMove',
    };
    return data?.code && key[data.code] ? t(`agentManage.runtime.${key[data.code]}`) : t(fallback);
  };

  // Placement reads can overlap (mount, focus, visibility, a move's recheck),
  // and the requests are not ordered or cancelled. Only the newest read writes
  // state, so an older one finishing late can't drop a newly added computer.
  // Every read still returns its own snapshot for the caller's check.
  const placementRead = useRef(0);
  const loadPlacement = useCallback(async () => {
    placementRead.current += 1;
    const read = placementRead.current;
    const response = await api.get<Placement>('/api/agent-binding/placement', { params: { agentName: name, instanceId } });
    const next = { ...response, activeMachines: response.activeMachines || [] };
    if (read !== placementRead.current) return next;
    setPlacement(next);
    setMachineChoice((current) => next.activeMachines.some((machine) => machine.machineId === current)
      ? current : next.activeMachines.find((machine) => machine.machineId !== next.boundMachineId)?.machineId || '');
    return next;
  }, [api, name, instanceId]);

  const details = useMemo(() => describeRuntime(runtime), [runtime]);
  // F782: an agent run from a terminal reads where it runs too, for Move this
  // agent. Only its owner may read that, so a refusal there leaves the move
  // out rather than showing an error.
  const readsPlacement = runtime.runtimeType === 'wrapper' || details.mode === 'cli';
  useEffect(() => {
    if (!readsPlacement) return;
    setPlacement(null);
    setPlacementError('');
    void loadPlacement().catch((error) => {
      if (runtime.runtimeType === 'wrapper') setPlacementError(placementFailure(error, 'agentManage.runtime.placementError'));
    });
  }, [readsPlacement, runtime.runtimeType, loadPlacement, t]);
  const moveAgent = async () => {
    if (!placement || !machineChoice || moving) return;
    setMoving(true);
    setPlacementError('');
    try {
      // Recheck sole ownership and the target for immediate feedback. The
      // server move route checks again and updates the binding in one write.
      const current = await loadPlacement();
      if (current.boundMachineId !== placement.boundMachineId || (current.boundMachineId && !current.boundMachineRevoked)) {
        throw new Error(t('agentManage.runtime.placementChanged'));
      }
      if (!current.activeMachines.some((machine) => machine.machineId === machineChoice)) {
        throw new Error(t('agentManage.runtime.targetUnavailable'));
      }
      await api.post('/api/agent-binding/move', {
        agentName: name, instanceId, machineId: machineChoice, fromMachineId: current.boundMachineId,
      });
      await loadPlacement();
    } catch (error) {
      setPlacementError((error instanceof Error && !('response' in error) && error.message)
        || placementFailure(error, 'agentManage.runtime.moveError'));
      void loadPlacement().catch(() => {});
    } finally {
      setMoving(false);
    }
  };

  const machineName = (id: string | null) => placement?.activeMachines.find((machine) => machine.machineId === id)?.name || id;
  const canMove = Boolean(placement && (placement.boundMachineRevoked || !placement.boundMachineId));
  // F476: removal clears the binding, so the agent arrives as a terminal one
  // (managed: false). The placement read still names the computer it lost
  // until a daemon adopts it, so the row stays up while a move waits too.
  const removedMachine = placement && !placement.boundMachineId ? placement.removedMachine : null;
  const showsPlacement = details.mode === 'daemon' || Boolean(removedMachine);
  const waitingForMachine = Boolean(placement?.requestedMachineId && !placement.boundMachineId);
  const needsAttention = Boolean(placementError) || (showsPlacement && canMove)
    || Boolean(runtimeNotReady(runtime));
  useEffect(() => { onNeedsAttention?.(needsAttention); }, [needsAttention, onNeedsAttention]);
  // F641: a computer revoked with a reason gets back ITS setup line (its OS, its
  // sandbox choice); anything else keeps the browser's line, as before.
  const revokedSetup = placement?.boundMachineRevoked && hasDaemonRevokedReasonText(placement.boundMachineRevokedReason)
    ? revokedComputerSetup(placement.boundMachineHost, browserIsWindows() ? 'windows' : 'unix')
    : null;
  // F641: the owner runs that line in a terminal with settings still open, so
  // coming back to the page reads placement again and the new computer joins
  // the Run on picker. No timer: only focus or the page becoming visible.
  const showsRevokedSetup = Boolean(revokedSetup);
  useEffect(() => {
    if (!showsRevokedSetup) return undefined;
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      void loadPlacement().catch(() => {});
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [showsRevokedSetup, loadPlacement]);
  const machineState = placement && <>
    {placement.boundMachineRevoked && <span role="status">{t('agentManage.runtime.machineRevoked')}</span>}
    {removedMachine && !waitingForMachine && <span role="status">{t('agentManage.runtime.machineRemoved', { name: removedMachine.name })}</span>}
    {!placement.boundMachineRevoked && placement.boundMachineId && <span><span className="dot" aria-hidden="true" />{t('agentManage.runtime.currentMachine', { name: machineName(placement.boundMachineId) })}</span>}
    {waitingForMachine && <span role="status">{t('agentManage.runtime.machineRequested', { name: machineName(placement.requestedMachineId) })}</span>}
  </>;
  const alertRow = (text: string, tone?: 'muted', action?: React.ReactNode) => <div className={`lrow v2-agent-settings-page__alert${tone ? ` v2-agent-settings-page__alert--${tone}` : ''}`}>
    <span className="lb" role="alert"><V2AgentSettingsIcon name="alert" />{text}</span>
    {action && <span className="ac">{action}</span>}
  </div>;
  return (
    <section className="v2-agent-settings-page__runs" aria-label={t('agentManage.controls.title')}>
        <div className="list">
          {showsPlacement && placement && (canMove ? (
            <details className="disc" open data-testid="agent-machine-placement">
              <summary>
                <span className="lb"><V2AgentSettingsIcon name="device" />{t('agentManage.runtime.machine')}</span>
                <span className="vl">{machineState}</span>
                <V2AgentSettingsIcon name="chev" className="chev" />
              </summary>
              <div className="dbody">
                {/* F641: why the key was revoked, in the body rather than <summary>. */}
                {revokedSetup && (
                  <p className="v2-agent-settings-page__live" data-testid="agent-machine-revoked-reason">
                    <V2DaemonRevokedReason reason={placement.boundMachineRevokedReason} />
                  </p>
                )}
                {/* F641: that computer's own setup line, from its record, whether
                    or not another computer can take the agent. Never a link to
                    the add-a-computer page, whose line follows the browser's OS
                    and on Windows turns an opt-out into --unsandboxed. */}
                {revokedSetup && <p className="v2-agent-settings-page__live" data-testid="agent-machine-revoked-setup">
                  {placement.activeMachines.length === 0 && <>{t('agentManage.runtime.noActiveMachine')} </>}<code>{revokedSetup.command}</code>
                  {revokedSetup.keepsUnsandboxed && <>{' '}<V2KeepsUnsandboxedNote /></>}
                  {revokedSetup.unsandboxedUnknown && <>{' '}<V2UnsandboxedUnknownNote /></>}
                </p>}
                {placement.activeMachines.length > 0 ? <div className="v2-agent-settings-page__move">
                  <label className="mu" htmlFor="agent-runtime-machine">{t('agentManage.runtime.moveLabel')}</label>
                  <span className="sel">
                    <select id="agent-runtime-machine" value={machineChoice} onChange={(event) => setMachineChoice(event.target.value)}>
                      {placement.activeMachines.map((machine) => <option key={machine.machineId} value={machine.machineId}>{machineDisplayName(machine, placement.activeMachines, t, i18n.language)}</option>)}
                    </select>
                    <V2AgentSettingsIcon name="chev" />
                  </span>
                  <button type="button" className="b b-s b-sm" disabled={!machineChoice || moving} onClick={() => { void moveAgent(); }}>
                    {moving ? t('agentManage.runtime.moving') : t('agentManage.runtime.move')}
                  </button>
                </div> : revokedSetup ? null : <p className="v2-agent-settings-page__live">{t('agentManage.runtime.noActiveMachine')} <code>{daemonSetupCommandFor(browserIsWindows() ? 'windows' : 'unix')}</code></p>}
              </div>
            </details>
          ) : (
            <div className="lrow" data-testid="agent-machine-placement">
              <span className="lb"><V2AgentSettingsIcon name="device" />{t('agentManage.runtime.machine')}</span>
              <span className="vl">{machineState}</span>
              <span className="ac" />
            </div>
          ))}
          {/* F782: the owner moves the agent to another computer. Offered
              whenever the failover move above isn't showing. */}
          {placement && (details.mode === 'daemon' || details.mode === 'cli') && (
            <V2AgentMoveSeat
              name={name}
              instanceId={instanceId}
              adapter={runtime.adapter || runtime.runtimeType || null}
              boundMachineId={placement.boundMachineId}
              activeMachines={placement.activeMachines}
              offered={!(showsPlacement && canMove)}
              onMoved={loadPlacement}
              failureText={placementFailure}
            />
          )}
          {placementError && alertRow(placementError)}
          <V2RuntimeControls runtime={runtime} onSave={onSaveRuntime} />
        </div>
        <V2AgentProviderKey key={`${name}/${instanceId}`} name={name} instanceId={instanceId} editable={Boolean(onSaveRuntime && runtime.managed)} capability={runtime.ownKeyCapability} harness={details.adapter || runtime.adapter || ''} />
      </section>
  );
};

interface ConnectorsProps { name: string; instanceId: string }

// The Identity & access list's Connectors row: the active-grant count, a link to
// the Connectors page (where grants are made), and a toggle for the grants list
// with its revoke flow.
export const V2AgentConnectorsRow: React.FC<ConnectorsProps> = ({ name, instanceId }) => {
  const { t } = useTranslation();
  const phone = usePhone('(max-width: 600px)');
  const api = useV2Api();
  const [grants, setGrants] = useState<AgentGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  // A 403 means this viewer may not see the grants; it is said plainly, not as a failure to retry.
  const [grantsPrivate, setGrantsPrivate] = useState(false);
  const [revokeError, setRevokeError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmGrantId, setConfirmGrantId] = useState<string | null>(null);
  // A failed load or revoke, or a pending confirm, opens the list so its message and action are in view.
  const [open, setOpen] = useOpensOnDemand(loadError, revokeError, confirmGrantId);
  const toggleRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    setGrantsPrivate(false);
    try {
      const next = await api.get<AgentGrantsResponse>(
        `/api/registry/agents/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/grants`,
      );
      setGrants(next.grants || []);
    } catch (requestError) {
      if ((requestError as { response?: { status?: number } })?.response?.status === 403) {
        // Nothing from an earlier load or a revoke in flight may outlive access.
        setGrants([]);
        setRevokeError('');
        setConfirmGrantId(null);
        setGrantsPrivate(true);
      } else setLoadError(t('agentManage.grants.loadError', { defaultValue: 'Could not load connector grants.' }));
    } finally {
      setLoading(false);
    }
  }, [api, name, instanceId, t]);

  useEffect(() => { void load(); }, [load]);
  const revoke = async (grantId: string) => {
    setBusy(true);
    setRevokeError('');
    try {
      await api.post(`/api/grants/${encodeURIComponent(grantId)}/revoke`);
      setConfirmGrantId(null);
      setGrants((current) => current.map((grant) => (
        grant.grantId === grantId ? { ...grant, revokedAt: new Date().toISOString() } : grant
      )));
      await load();
    } catch {
      setRevokeError(t('agentManage.grants.revokeError', { defaultValue: 'Could not revoke the grant.' }));
    } finally {
      setBusy(false);
    }
  };

  const alertRow = (text: string, tone?: 'muted', action?: React.ReactNode) => <div className={`lrow v2-agent-settings-page__alert${tone ? ` v2-agent-settings-page__alert--${tone}` : ''}`}>
    <span className="lb" role="alert"><V2AgentSettingsIcon name="alert" />{text}</span>
    {action && <span className="ac">{action}</span>}
  </div>;
  const activeGrants = grants.filter((grant) => !grantEnded(grant)).length;
  const endedGrants = grants.length - activeGrants;
  const panelId = `agent-grants-${instanceId}`;
  const title = t('agentManage.grants.title', { defaultValue: 'Connector grants' });

  // On a phone an empty row reads as one label, as its frame draws it.
  const emptyOnPhone = phone && !loading && !loadError && !grantsPrivate && grants.length === 0;

  return (
    <>
      <div className="lrow">
        <span className="lb"><V2AgentSettingsIcon name="plug" />{t('agentSettings.connectors')}{emptyOnPhone && ` · ${t('agentSettings.none').toLowerCase()}`}</span>
        <span className="vl">
          {grants.length > 0 ? [t('agentManage.grants.activeCount', { count: activeGrants }),
            endedGrants > 0 && t('agentManage.grants.endedCount', { count: endedGrants })].filter(Boolean).join(' · ')
            : grantsPrivate ? <span className="mu">{t('agentManage.grants.private')}</span>
              : !loadError && !emptyOnPhone && <span className="mu">{loading ? t('agentManage.grants.loading', { defaultValue: 'Loading grants…' }) : t('agentSettings.none')}</span>}
        </span>
        <span className="ac">
          <Link className="b b-g ib b-sm" to="/v2/connectors" title={t('agentSettings.grantConnector')} aria-label={t('agentSettings.grantConnector')}>
            <V2AgentSettingsIcon name="plus" />
          </Link>
          {!grantsPrivate && <button ref={toggleRef} type="button" className="b b-g ib b-sm v2-agent-settings-page__toggle" title={title} aria-label={title}
            aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}>
            <V2AgentSettingsIcon name="chev" />
          </button>}
        </span>
      </div>
      {open && !grantsPrivate && <div id={panelId} role="region" aria-label={title} className="v2-agent-settings-page__panel">
          {loadError && alertRow(loadError, 'muted', <button type="button" className="b b-s b-sm" disabled={loading} onClick={() => { void load().then(() => toggleRef.current?.focus()); }}>{t('agentManage.grants.retry')}</button>)}
          {loading && !grants.length && <div className="lrow v2-agent-settings-page__plain">
            <span className="vl" role="status">{t('agentManage.grants.loading', { defaultValue: 'Loading grants…' })}</span>
          </div>}
          {!loading && !loadError && !grantsPrivate && grants.length === 0 && <div className="lrow v2-agent-settings-page__plain">
            <span className="vl">{t('agentManage.grants.empty', { defaultValue: 'This agent has no connector grants.' })}</span>
          </div>}
          {(grants.length > 0 || revokeError) && <>
            {revokeError && alertRow(revokeError)}
            {grants.map((grant) => {
              const ended = grantEnded(grant);
              const connector = grant.connector || grant.tools[0]?.split('.')[0] || '';
              return (
                <div key={grant.grantId} className={`lrow v2-agent-settings-page__grant${ended ? ' is-ended' : ''}`}>
                  <span className="lg">{connector ? <ConnectorLogo type={connector} size={28} /> : null}</span>
                  <span className="v2-agent-settings-page__grantname">
                    <strong>{connector ? connectorName(connector) : t('agentManage.grants.tool', { defaultValue: 'Tool' })}</strong>
                    <span className="mo">{grant.podName || (grant.podId ? t('connectors.anotherPod', { defaultValue: 'another pod' }) : t('agentManage.grants.direct', { defaultValue: 'Direct to this agent' }))} · {t('agentManage.grants.by', { defaultValue: 'Granted by' })} {grant.grantedBy || t('agentManage.grants.unknown', { defaultValue: 'unknown' })} · {dateLabel(grant.createdAt)}</span>
                    <span className="mo v2-agent-settings-page__tools">{grant.tools.join(', ')}</span>
                  </span>
                  <span className="ac">
                    <span className="mo">{ended ? t('agentManage.grants.ended', { defaultValue: 'Ended' }) : t('agentManage.grants.ends', { defaultValue: 'Ends' })} {dateLabel(grant.revokedAt || grant.expiresAt)}</span>
                    {!ended && grant.canRevoke && (confirmGrantId === grant.grantId ? (
                      <span className="v2-agent-settings-page__confirm">
                        <button type="button" className="b b-p b-sm" disabled={busy} onClick={() => { void revoke(grant.grantId); }}>{t('agentManage.grants.confirmRevoke', { defaultValue: 'Yes, revoke it' })}</button>
                        <button type="button" className="b b-g b-sm" disabled={busy} onClick={() => { setRevokeError(''); setConfirmGrantId(null); }}>{t('agentManage.grants.cancel', { defaultValue: 'Cancel' })}</button>
                      </span>
                    ) : (
                      <button type="button" className="b b-g b-sm" disabled={busy} onClick={() => { setRevokeError(''); setConfirmGrantId(grant.grantId); }}>{t('agentManage.grants.revoke', { defaultValue: 'Revoke' })}</button>
                    ))}
                  </span>
                </div>
              );
            })}
          </>}
      </div>}
    </>
  );
};

export default V2AgentRuntimeBody;
