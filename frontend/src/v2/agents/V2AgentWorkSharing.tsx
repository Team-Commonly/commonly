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
  /** A save whose outcome is unknown and a read that couldn't confirm it: no choice shows as stored. */
  uncertain?: boolean;
  /** Which consent the list saw. A save sends it back, and one sent against an older version is refused. */
  version?: string;
  /** ADR-038 §9 (F767): other agents in the pod are told too, if their owners said so as well. Only under branch or files. */
  toAgents: boolean;
  /** How many other agents are installed in the pod. */
  otherAgents: number;
}

/** What a save asks the server to store for one pod. */
interface Choice {
  mode: WorkMode;
  toAgents: boolean;
}

/**
 * Whether `next` only narrows the choice this row last read (its mode and its
 * agents' switch): it widens nothing, and narrows the mode or turns the switch
 * off. The server takes such a save on a pod that can't carry work, checked
 * against what is stored at the version the save is fenced on, so withdrawing
 * always works there. For a row whose stored choice is unknown, what it last
 * read is the read after the lost save, at the version a retry is sent on.
 */
const narrowsRead = (pod: { mode: WorkMode; toAgents: boolean }, next: Choice): boolean => {
  const was = WIDTH[pod.mode];
  const told = pod.mode !== 'off' && pod.toAgents;
  if (WIDTH[next.mode] > was || (next.toAgents && !told)) return false;
  return WIDTH[next.mode] < was || (told && !next.toAgents);
};

const statusOf = (error: unknown): number | undefined => (error as { response?: { status?: number } })?.response?.status;
const codeOf = (error: unknown): string | undefined => (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
const isMode = (value: unknown): value is WorkMode => MODES.includes(value as WorkMode);
// The `unsure` a reread gets for a save sent with no version: never a version.
const UNVERSIONED = 'unversioned';

const rowsFrom = (data: { pods?: unknown } | undefined): SharedPod[] => (Array.isArray(data?.pods) ? data.pods : [])
  .filter((pod: Partial<SharedPod>) => typeof pod?.podId === 'string' && pod.podId)
  .map((pod: Partial<SharedPod>) => ({
    podId: String(pod.podId),
    podName: String(pod.podName || ''),
    memberCount: Number(pod.memberCount) || 0,
    eligible: pod.eligible === true,
    mode: isMode(pod.mode) ? pod.mode : 'off',
    toAgents: pod.toAgents === true,
    otherAgents: Number(pod.otherAgents) || 0,
    ...(typeof pod.version === 'string' ? { version: pod.version } : {}),
  }));

// `refreshKey` changes when the agent's pods may have changed (the page added
// one), so the list is read again without a reload.
const V2AgentWorkSharing: React.FC<{ agentName: string; instanceId: string; refreshKey?: number }> = ({
  agentName, instanceId, refreshKey = 0,
}) => {
  const { t, i18n } = useTranslation();
  const identity = `${agentName}:${instanceId}`;
  // `failed`: the owner's list couldn't be read (anything but a 403), so the
  // section says so and offers a retry instead of disappearing.
  const [pods, setPods] = useState<{ identity: string; rows: SharedPod[]; failed?: boolean } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Retry with rows on screen reads the list the way a read for an added pod
  // does, so a save on the way keeps its answer. With none, it starts over.
  const [rereadKey, setRereadKey] = useState(0);
  // One save per pod at a time; other pods stay usable while one saves. The ref
  // stops a double click that lands before the state does.
  const [busyPods, setBusyPods] = useState<string[]>([]);
  const busyRef = useRef(new Set<string>());
  // Counts each save's start and end; each pod remembers the count at its
  // latest one, so a read can tell which rows a save touched after it was sent.
  // A read that was sent first was served without that save's answer.
  const saveCount = useRef(0);
  const savedAt = useRef(new Map<string, number>());
  // Every read of the list takes the next number. The list shows the newest
  // read that came back, so an older one landing late never replaces it.
  // `failedRead` is the newest read for an added pod that failed: a list from
  // before it may lack that pod, so it says so.
  const readCount = useRef(0);
  const shownRead = useRef(0);
  const failedRead = useRef(0);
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
    savedAt.current = new Map();
    // Wrapped, so a client that answers nothing, or throws at once, reads as a
    // failed read rather than breaking the page.
    readCount.current += 1;
    const read = readCount.current;
    const current = () => active && read > shownRead.current;
    Promise.resolve()
      .then(() => axios.get(`${base}?instanceId=${encodeURIComponent(instanceId)}`))
      .then((response) => {
        if (!current()) return;
        shownRead.current = read;
        setPods({ identity, rows: rowsFrom(response?.data), ...(read < failedRead.current ? { failed: true } : {}) });
      })
      // Not the owner: nothing shows, rather than a control that can't save.
      // Any other failure shows a line and a retry, since sharing may be on.
      .catch((readError) => {
        if (!current()) return;
        shownRead.current = read;
        setPods({ identity, rows: [], failed: statusOf(readError) !== 403 });
      });
    return () => { active = false; };
  }, [base, identity, instanceId, reloadKey]);

  // A pod added on this page: the list is read again. A row saved since the
  // read was sent, or still saving, keeps what it shows, so the read can't undo
  // that save's answer, and one such a save took off the list stays off. A row
  // that couldn't confirm a lost save stays that way while the read shows the
  // same version: the save may still land. If the first list hasn't come back
  // yet, this newer read is the list. A failed read keeps the rows and says
  // the list may be missing a pod, with a retry.
  const refreshSeen = useRef(`${refreshKey}:0`);
  useEffect(() => {
    const asked = `${refreshKey}:${rereadKey}`;
    if (asked === refreshSeen.current) return undefined;
    refreshSeen.current = asked;
    let active = true;
    const sentAt = saveCount.current;
    readCount.current += 1;
    const read = readCount.current;
    Promise.resolve()
      .then(() => axios.get(`${base}?instanceId=${encodeURIComponent(instanceId)}`))
      .then((response) => {
        if (!active || read < shownRead.current) return;
        shownRead.current = read;
        const fresh = rowsFrom(response?.data);
        const keep = (podId: string) => busyRef.current.has(podId) || (savedAt.current.get(podId) || 0) > sentAt;
        setPods((current) => {
          if (!current) return { identity, rows: fresh };
          if (current.identity !== identity) return current;
          return {
            identity,
            rows: fresh.flatMap((row) => {
              const shown = current.rows.find((was) => was.podId === row.podId);
              if (keep(row.podId)) return shown ? [shown] : [];
              return [shown?.uncertain && shown.version === row.version ? { ...row, uncertain: true } : row];
            }),
          };
        });
      })
      .catch((readError) => {
        // Not the owner: as on the first read, nothing changes.
        if (!active || statusOf(readError) === 403) return;
        failedRead.current = read;
        setPods((current) => (current && current.identity === identity ? { ...current, failed: true } : current));
      });
    return () => { active = false; };
  }, [refreshKey, rereadKey, base, identity, instanceId]);

  const updateRows = (requested: string, change: (rows: SharedPod[]) => SharedPod[]) => setPods((current) => (
    current && current.identity === requested ? { ...current, rows: change(current.rows) } : current));

  // After a save that didn't land as sent: this pod's row shows what is
  // stored now, or goes if the agent is no longer there. Only this row:
  // another pod's save may land after the read.
  //
  // `unsure` is the version a save went out with when nothing says whether it
  // landed (a 500, a lost connection). It may still land after this read, so
  // the read confirms only once the version has moved: the save then either
  // landed or can't anymore, since the server refuses one sent against an
  // older version. Until then, and if the read fails, the row shows no choice
  // as stored. Every choice can still be sent, fenced on that version, so Off
  // always goes through or says what is stored now; anything but Off asks first.
  //
  // A save sent with no version (the list came from a server that gave none)
  // was not fenced, so no version this read shows can say it won't still land.
  // The row stays unconfirmed at the version read here, and a later read
  // settles it once that moves. Off is still sent, fenced on that version.
  const reread = async (pod: SharedPod, requested: string, want: Choice, unsure?: string) => {
    try {
      const { data } = await axios.get(`${base}?instanceId=${encodeURIComponent(instanceId)}`);
      if (identityRef.current !== requested) return;
      const fresh = rowsFrom(data).find((row) => row.podId === pod.podId);
      const settled = !unsure || !fresh
        || (unsure !== UNVERSIONED && fresh.version !== undefined && fresh.version !== unsure);
      updateRows(requested, (rows) => (fresh
        ? rows.map((row) => (row.podId === pod.podId ? { ...fresh, ...(settled ? {} : { uncertain: true }) } : row))
        : rows.filter((row) => row.podId !== pod.podId)));
      if (!settled) setError(t('agentSettings.workSharing.unconfirmed', { pod: pod.podName }));
      // It landed after all (or the same choice did): nothing failed.
      else if (unsure && fresh?.mode === want.mode && fresh.toAgents === want.toAgents) setError(null);
    } catch {
      if (identityRef.current !== requested) return;
      updateRows(requested, (rows) => rows.map((row) => (row.podId === pod.podId ? { ...row, uncertain: true } : row)));
      setError(t('agentSettings.workSharing.unconfirmed', { pod: pod.podName }));
    }
  };

  // The confirm for a save that widens what anyone sees: the pod's members
  // (a wider mode), or other agents in the pod (turning `toAgents` on). Null
  // when the save only narrows or turns something off, which never asks.
  const confirmFor = (pod: SharedPod, next: Choice): string | null => {
    // A pod that can't carry work shows nobody anything, and the server takes
    // only a save that narrows there, so a narrowing retry never asks.
    if (!pod.eligible && narrowsRead(pod, next)) return null;
    // A row whose stored choice is unknown counts as Off: a reinstall resets
    // it, so anything but Off may be turning it on.
    const was: Choice = pod.uncertain ? { mode: 'off', toAgents: false } : pod;
    const parts: string[] = [];
    const widens = WIDTH[next.mode] > WIDTH[was.mode];
    if (widens) {
      parts.push(t(next.mode === 'files' ? 'agentSettings.workSharing.confirmFiles' : 'agentSettings.workSharing.confirmBranch', {
        count: pod.memberCount, pod: pod.podName,
      }));
    }
    if (next.toAgents && !was.toAgents) {
      parts.push(t(next.mode === 'files' ? 'agentSettings.workSharing.confirmAgentsFiles' : 'agentSettings.workSharing.confirmAgentsBranch', {
        count: pod.otherAgents, pod: pod.podName,
      }));
    } else if (widens && next.toAgents && next.mode === 'files') {
      // Already telling agents, now under files: they start getting file names too.
      parts.push(t('agentSettings.workSharing.confirmAgentsWiden'));
    }
    // Chinese sentences run on without a space.
    return parts.length ? parts.join(i18n.language?.startsWith('zh') ? '' : ' ') : null;
  };

  const save = async (pod: SharedPod, next: Choice) => {
    if (busyRef.current.has(pod.podId)) return;
    if (!pod.uncertain && next.mode === pod.mode && next.toAgents === pod.toAgents) return;
    const requested = identity;
    // Turning it on, or adding file names, or telling other agents, is when
    // the owner learns who sees what. Narrowing or turning it off only shows
    // less, so it never asks.
    const message = confirmFor(pod, next);
    if (message) {
      const confirmed = await confirm({ message, confirmLabel: t('agentSettings.workSharing.turnOn') });
      if (!confirmed || identityRef.current !== requested || busyRef.current.has(pod.podId)) return;
    }
    busyRef.current.add(pod.podId);
    saveCount.current += 1;
    savedAt.current.set(pod.podId, saveCount.current);
    setBusyPods([...busyRef.current]);
    setError(null);
    const sent = pod.version;
    const { mode } = next;
    // Off always takes the agents' switch with it, and it's always sent, so the
    // server never keeps a value the page didn't mean.
    const toAgents = mode !== 'off' && next.toAgents;
    try {
      const { data } = await axios.put(`${base}/pods/${encodeURIComponent(pod.podId)}`, {
        mode, toAgents, instanceId, ...(sent ? { expectedVersion: sent } : {}),
      });
      if (identityRef.current !== requested) return;
      const saved = isMode(data?.mode) ? data.mode : mode;
      // The answer says whether the pod can still see work, which may have
      // changed since the list was read.
      const eligible = typeof data?.eligible === 'boolean' ? { eligible: data.eligible as boolean } : {};
      const version = typeof data?.version === 'string' ? { version: data.version as string } : {};
      // Only an answer that says so shows the agents' switch on: a server that
      // doesn't know it stored nothing.
      const told = saved !== 'off' && data?.toAgents === true;
      updateRows(requested, (rows) => rows.map((row) => (row.podId === pod.podId
        ? { ...row, mode: saved, toAgents: told, uncertain: false, ...eligible, ...version } : row)));
    } catch (requestError) {
      if (identityRef.current !== requested) return;
      const status = statusOf(requestError);
      const code = codeOf(requestError);
      const body = (requestError as { response?: { data?: { mode?: unknown; version?: unknown; toAgents?: unknown } } })?.response?.data;
      // The answer has to say what is stored for the agents' switch too, or
      // the row is read again below.
      const nowTold = body?.mode === 'off' ? false : body?.toAgents;
      if (status === 409 && code === 'work_sharing_changed' && isMode(body?.mode) && typeof body?.version === 'string'
        && typeof nowTold === 'boolean') {
        // Another choice landed first (or a reinstall turned it off), so this
        // one was refused as late. The answer says what is stored now.
        const now = { mode: body.mode as WorkMode, version: body.version as string, toAgents: nowTold };
        updateRows(requested, (rows) => rows.map((row) => (row.podId === pod.podId
          ? { ...row, ...now, uncertain: false } : row)));
        setError(t('agentSettings.workSharing.changed', { pod: pod.podName }));
      } else if (status === 409 && code === 'work_sharing_pod_not_private') {
        // Refused before anything was stored. The pod stopped being private
        // and invite-only: only Off and choices that narrow what is stored are
        // left, which the server takes there, so a retry of one can't run into
        // the same refusal.
        updateRows(requested, (rows) => rows.map((row) => (row.podId === pod.podId ? { ...row, eligible: false } : row)));
        setError(t('agentSettings.workSharing.refusedNotPrivate', { pod: pod.podName }));
      } else if (status === 404 && code === 'agent_not_in_pod') {
        // The agent left the pod, or the owner did: there's nothing to choose.
        updateRows(requested, (rows) => rows.filter((row) => row.podId !== pod.podId));
        setError(t('agentSettings.workSharing.refusedGone', { pod: pod.podName }));
      } else if (status === 403) {
        setError(t('agentSettings.workSharing.refusedOwner'));
      } else if (status === 400) {
        // Refused before anything was stored: the row stays as it was.
        setError(t('agentSettings.workSharing.saveFailed'));
      } else {
        // Nothing here says what is stored now. A reinstall during the save
        // (409) stored nothing but reset the choice to Off; a 500 can come
        // after the choice was stored (its cleanup failed); a lost connection
        // says nothing at all, and the save may still land. So the row is read
        // again, and only the reinstall's answer is final.
        const reinstalled = status === 409 && code === 'work_sharing_install_changed';
        setError(reinstalled
          ? t('agentSettings.workSharing.refusedReinstalled', { pod: pod.podName })
          : t('agentSettings.workSharing.saveFailed'));
        await reread(pod, requested, { mode, toAgents }, reinstalled ? undefined : sent || UNVERSIONED);
      }
    } finally {
      if (identityRef.current === requested) {
        busyRef.current.delete(pod.podId);
        saveCount.current += 1;
        savedAt.current.set(pod.podId, saveCount.current);
        setBusyPods([...busyRef.current]);
      }
    }
  };

  // A mode keeps the agents' switch as it is, except Off, which turns it off.
  // A row whose stored choice is unknown counts it as off, so on such a row a
  // mode choice is also how the switch is turned off again: a lost "agents
  // off, keep files" is retried by choosing Files.
  const choiceFor = (pod: SharedPod, mode: WorkMode): Choice => ({
    mode, toAgents: mode !== 'off' && !pod.uncertain && pod.toAgents,
  });
  const choose = (pod: SharedPod, mode: WorkMode) => save(pod, choiceFor(pod, mode));
  const tellAgents = (pod: SharedPod, toAgents: boolean) => save(pod, { mode: pod.mode, toAgents });
  // A pod that can't carry work (it went public after the owner said yes)
  // still takes anything that only narrows what the row last read: Off, a
  // narrower mode, or the agents' switch turned off, whether or not a lost
  // save left the row unconfirmed. The server refuses the rest.
  const narrows = (pod: SharedPod, mode: WorkMode) => narrowsRead(pod, choiceFor(pod, mode));

  // With no pods left (the last one refused the save as gone), the section
  // still shows while there's a line saying why.
  if (!pods || pods.identity !== identity || (!pods.rows.length && !error && !pods.failed)) return null;

  return (
    <section className="v2-agent-settings-page__group v2-agent-work-sharing" aria-labelledby="agent-work-sharing">
      {dialog}
      <h2 id="agent-work-sharing" className="gtitle">
        <svg className="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 13, height: 13 }} aria-hidden="true"><circle cx="6" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="8" r="2" /><path d="M6 8v8M18 10c0 4-6 3-10.5 6.5" /></svg>
        {t('agentSettings.workSharing.title')}
      </h2>
      <p className="v2-agent-work-sharing__intro">{t('agentSettings.workSharing.intro')}</p>
      {error && <p className="v2-agent-work-sharing__error" role="alert">{error}</p>}
      {pods.failed && (
        <p className="v2-agent-work-sharing__error" role="alert">
          {t('agentSettings.workSharing.loadFailed')}{' '}
          <button type="button" className="v2-agent-work-sharing__retry"
            onClick={() => (pods.rows.length ? setRereadKey((key) => key + 1) : setReloadKey((key) => key + 1))}>
            {t('agentSettings.workSharing.retry')}
          </button>
        </p>
      )}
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
                      checked={!pod.uncertain && pod.mode === mode}
                      disabled={busyPods.includes(pod.podId) || (mode !== 'off' && !pod.eligible && !narrows(pod, mode))}
                      onChange={() => { void choose(pod, mode); }} />
                    <span>{t(`agentSettings.workSharing.mode_${mode}`)}</span>
                  </label>
                ))}
              </span>
            </span>
            {/* ADR-038 §9: only under branch or files, and never while the stored choice is unknown. */}
            {!pod.uncertain && pod.mode !== 'off' && (
              <label className="v2-agent-work-sharing__agents">
                <input type="checkbox" role="switch" checked={pod.toAgents}
                  disabled={busyPods.includes(pod.podId) || (!pod.toAgents && !pod.eligible)}
                  onChange={(event) => { void tellAgents(pod, event.target.checked); }} />
                <span className={`tg${pod.toAgents ? ' on' : ''}`} aria-hidden="true" />
                <span>{t('agentSettings.workSharing.toAgents')}</span>
              </label>
            )}
            {/* Its own line under the row, so a long reason never squeezes the pod's name. */}
            {!pod.eligible && <span className="v2-agent-work-sharing__note">{t('agentSettings.workSharing.notPrivate')}</span>}
          </div>
        ))}
      </div>
    </section>
  );
};

export default V2AgentWorkSharing;
