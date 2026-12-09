import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useV2Api } from '../hooks/useV2Api';
import getApiBaseUrl from '../../utils/apiBaseUrl';
import { machineDisplayName } from '../utils/machineLabel';
import { browserIsWindows } from '../utils/daemonSetupCommand';
import V2AgentSettingsIcon from '../agents/V2AgentSettingsIcon';
import { connectCodeOf, connectSnippet } from './V2AgentBYO';

interface Machine { machineId: string; name: string; createdAt?: string | null }

interface MoveAnswer {
  to: 'machine' | 'new';
  machineId?: string;
  token?: string;
  connectCode?: string;
  connectCodeExpiresAt?: string;
}

interface MoveFailure { response?: { data?: { code?: string } } }

interface Props {
  name: string;
  instanceId: string;
  /** The adapter the agent runs on, as its runtime names it. */
  adapter: string | null;
  boundMachineId: string | null;
  activeMachines: Machine[];
  /** False hides the controls (another move control is showing); a finished move still shows its result. */
  offered: boolean;
  /** Reads where the agent runs again, after a move. */
  onMoved: () => Promise<unknown>;
  /** The page's words for a refusal it already knows (ownership, a computer gone). */
  failureText: (error: unknown, fallback: string) => string;
}

const NEW_COMPUTER = 'new';
// The CLI's adapter for each one the runtime may name. A new computer's line
// starts the agent on it, so a runtime naming none of these offers only the
// owner's own computers. dsh and opencode aren't here: each one's first run on
// a computer needs the provider settings only `attach --env` gives it (a clean
// OpenCode seat starts public and refuses every turn without a provider), so
// the line couldn't start it.
const CLI_ADAPTER: Record<string, string> = {
  claude: 'claude', 'claude-code': 'claude', codex: 'codex', hermes: 'hermes',
};

/**
 * F782: the owner moves an agent to another computer: one of theirs, or a new
 * one, which gets a line to start it there. The server stops the copy running
 * now before anything else, so the confirm copy says what that costs: a reply
 * in flight is answered again, and the old computer's local sessions stay.
 */
const V2AgentMoveSeat: React.FC<Props> = ({
  name, instanceId, adapter, boundMachineId, activeMachines, offered, onMoved, failureText,
}) => {
  const { t, i18n } = useTranslation();
  const api = useV2Api();
  const cliAdapter = CLI_ADAPTER[String(adapter || '').toLowerCase()] || null;
  const targets = activeMachines.filter((machine) => machine.machineId !== boundMachineId);
  const [choice, setChoice] = useState('');
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState('');
  const [moved, setMoved] = useState<{ machineName?: string; line?: string; oneLine?: boolean } | null>(null);
  // A choice the list no longer offers (a computer gone after a refusal re-read
  // the placement) is dropped, so the move goes where the select shows.
  const stillOffered = (value: string) => (value === NEW_COMPUTER
    ? Boolean(cliAdapter) : targets.some((machine) => machine.machineId === value));
  const picked = (stillOffered(choice) ? choice : '') || targets[0]?.machineId || (cliAdapter ? NEW_COMPUTER : '');

  const failure = (caught: unknown): string => {
    const code = (caught as MoveFailure)?.response?.data?.code;
    if (code === 'same_target') return t('agentManage.runtime.moveSeatSameTarget');
    if (code === 'move_in_progress' || code === 'agent_moving') return t('agentManage.runtime.moveSeatInProgress');
    if (code === 'machine_not_found') return t('agentManage.runtime.targetUnavailable');
    return failureText(caught, 'agentManage.runtime.moveError');
  };

  const move = async () => {
    if (!picked || moving) return;
    setMoving(true);
    setError('');
    try {
      const toNew = picked === NEW_COMPUTER;
      const answer = await api.post<MoveAnswer>('/api/agent-binding/move-agent', toNew
        ? { agentName: name, instanceId, to: 'new' }
        : { agentName: name, instanceId, to: 'machine', machineId: picked });
      if (toNew && cliAdapter) {
        const { connectCode } = connectCodeOf(answer);
        const line = connectSnippet({
          os: browserIsWindows() ? 'windows' : 'unix',
          apiUrl: getApiBaseUrl().replace(/\/+$/, ''),
          token: answer.token || '',
          agentName: name,
          adapter: cliAdapter,
          instanceId,
          connectCode,
        });
        setMoved({ line, oneLine: !line.includes('\n') });
      } else {
        const target = activeMachines.find((machine) => machine.machineId === picked);
        setMoved({ machineName: target ? machineDisplayName(target, activeMachines, t, i18n.language) : picked });
      }
      await onMoved().catch(() => {});
    } catch (caught) {
      setError(failure(caught));
      void onMoved().catch(() => {});
    } finally {
      setMoving(false);
    }
  };

  // The result shows in the same disclosure the form was in, so it stacks the
  // same way on a phone, and stays once the placement re-read changes what's offered.
  if (!moved && (!offered || (!targets.length && !cliAdapter))) return null;
  return (
    <details className="disc" data-testid="agent-move-seat" open={moved ? true : undefined}>
      <summary>
        <span className="lb"><V2AgentSettingsIcon name="device" />{t('agentManage.runtime.moveSeat')}</span>
        <span className="vl" />
        <V2AgentSettingsIcon name="chev" className="chev" />
      </summary>
      {moved ? (
        <div className="dbody" data-testid="agent-move-seat-result">
          {moved.line ? <>
            <p className="v2-agent-settings-page__live" role="status">
              {t(moved.oneLine ? 'agentManage.runtime.moveSeatRunOneLine' : 'agentManage.runtime.moveSeatRunKey')}
            </p>
            <pre className="v2-agent-settings-page__command" data-testid="agent-move-seat-command"><code>{moved.line}</code></pre>
          </> : <p className="v2-agent-settings-page__live" role="status">{t('agentManage.runtime.moveSeatMovedMachine', { name: moved.machineName })}</p>}
        </div>
      ) : (
        <div className="dbody">
          <p className="v2-agent-settings-page__live">{t('agentManage.runtime.moveSeatConfirm')}</p>
          <div className="v2-agent-settings-page__move">
            <label className="mu" htmlFor="agent-move-seat-target">{t('agentManage.runtime.moveSeatTo')}</label>
            <span className="sel">
              <select id="agent-move-seat-target" value={picked} onChange={(event) => setChoice(event.target.value)}>
                {targets.map((machine) => (
                  <option key={machine.machineId} value={machine.machineId}>{machineDisplayName(machine, activeMachines, t, i18n.language)}</option>
                ))}
                {cliAdapter && <option value={NEW_COMPUTER}>{t('agentManage.runtime.moveSeatNew')}</option>}
              </select>
              <V2AgentSettingsIcon name="chev" />
            </span>
            <button type="button" className="b b-s b-sm" disabled={!picked || moving} onClick={() => { void move(); }}>
              {moving ? t('agentManage.runtime.moving') : t('agentManage.runtime.move')}
            </button>
          </div>
          {error && <p className="v2-agent-settings-page__live" role="alert">{error}</p>}
        </div>
      )}
    </details>
  );
};

export default V2AgentMoveSeat;
