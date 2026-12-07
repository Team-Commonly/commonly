import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { isAbsolute, resolve as pathResolve } from 'node:path';
import {
  auditDeclaredMcp,
  installedStdioEntries,
} from './declared-mcp-guard.js';

import { seatBaseline } from './default-environment.js';
import { canonicalAdapterName, getAdapter } from './adapters/index.js';
import { providerRefusal } from './environment.js';
import { onlyModes } from './work-state.js';
import { withholdGrantBroker } from './grant-broker-guard.js';

/**
 * ADR-026 Phase 2, slice 2: the resident supervision loop behind
 * `commonly daemon run`.
 *
 * The server's work list (GET /api/agent-binding/assigned) is the source of
 * truth (D2): a row `requested` gets adopted (the D3 CAS — the server refuses
 * the loser of a race cleanly), a row `bound` gets provisioned (token file)
 * and supervised (a `commonly agent run <name>` child), and a supervised
 * agent that leaves the list gets stopped. Per-agent state rides every
 * machine heartbeat (D5).
 *
 * D6 discipline: a replacement child is only ever scheduled from the previous
 * child's 'exit' event — there is no code path that spawns a second runner
 * for an agent whose child has not exited.
 *
 * All side effects (client, spawn, token file I/O, adapter detection, timers)
 * are injected so the loop's decisions are testable without processes.
 */

export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_HEARTBEAT_MS = 30_000;
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 60_000;
export const MAX_CONCURRENT_AGENT_STARTS = 3;
export const AGENT_START_WINDOW_MS = 5_000;
export const RECONNECT_MAX_MS = 60_000;

export const reconnectDelayMs = (failures, random = Math.random) => {
  const ceiling = Math.min(RECONNECT_MAX_MS, 1_000 * 2 ** Math.min(failures, 6));
  return Math.floor(1_000 + random() * (ceiling - 1_000));
};

const workspacePathFor = (environment) => {
  const declared = environment?.workspace?.path;
  if (typeof declared !== 'string' || !declared.trim()) return null;
  const expanded = declared === '~'
    ? homedir()
    : (declared.startsWith('~/') ? `${homedir()}/${declared.slice(2)}` : declared);
  return isAbsolute(expanded) ? expanded : pathResolve(expanded);
};

export const backoffMs = (restarts) => Math.min(
  BACKOFF_MAX_MS,
  BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(restarts, 10)),
);

const identityKey = (agentName, instanceId) => `${agentName} ${instanceId || 'default'}`;

// An instance id becomes part of a local file name.
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const isDefaultInstance = (instanceId) => String(instanceId || 'default').toLowerCase() === 'default';
// Instance ids compare case-insensitively, as `agent run` and the server do.
const sameInstance = (a, b) => String(a || 'default').toLowerCase() === String(b || 'default').toLowerCase();

/**
 * The local token record a seat lives in, as `agent run <key>` resolves it
 * (F306, F427): the default instance is `<name>`, another is `<name>@<id>`,
 * except a key an older CLI saved for that instance under the bare name, which
 * is used where it is. So a second instance placed on a computer that already
 * runs the default gets its own record, and neither overwrites the other.
 * Null for an instance id that can't be a file name.
 */
export const recordKeyFor = (row, loadToken) => {
  const { agentName } = row;
  const instanceId = row.instanceId || 'default';
  if (isDefaultInstance(instanceId)) return agentName;
  if (!INSTANCE_ID_PATTERN.test(instanceId)) return null;
  const scoped = `${agentName}@${instanceId}`;
  if (loadToken(scoped)) return scoped;
  const legacy = loadToken(agentName);
  if (legacy && sameInstance(legacy.instanceId, instanceId)) return agentName;
  return scoped;
};

// F637: how long a 429 holds both loops off, at the least.
export const RATE_LIMIT_MIN_WAIT_MS = 60_000;
// ...and at the most, whatever Retry-After says.
export const RATE_LIMIT_MAX_WAIT_MS = 10 * 60_000;
export const RATE_LIMIT_NOTICE = "the server is rate-limiting this computer's daemon key; more than one Commonly daemon may be running on it";

const SHARING_RANK = Object.freeze({ branch: 1, files: 2 });

// ADR-038: whether the list on disk (`listed`, from work-state.js
// listedWorkSharing) shares more than `next` allows. null means the list
// couldn't be read, so it could hold anything.
export const sharesMore = (listed, next) => listed === null || Object.entries(listed || {})
  .some(([podId, mode]) => (SHARING_RANK[mode] || 0) > (SHARING_RANK[next?.[podId]] || 0));

export const createDaemonSupervisor = ({
  record,
  client,
  spawnChild, // (agentName) => child emitting 'exit'; must expose .kill()
  loadToken, // (agentName) => token record | null
  saveToken, // (agentName, record) => void
  // F706: (recordKey) => void, just before each seat start. It tells a
  // foreground run of the same agent on this HOME, started earlier, to stop
  // (seat-handoff.js), since the two share one token record.
  markStarted = () => {},
  runtimeInventory = async () => undefined,
  // Machine-level facts for the check-in, read locally each beat (the
  // Windows unsandboxed opt-in). Never derived from anything the server sent.
  machineReport = () => ({}),
  resolveAdapter, // async (runtime) => adapter name for THIS machine
  persistState = () => {}, // (agentStates) => void; must not persist secrets
  // ADR-038: (recordKey, { podId: mode }) => void. The pods a seat may report
  // its workspace for, written beside its record (work-state.js), never in it.
  saveWorkSharing = () => {},
  // (recordKey) => void: takes a seat's list away when a save fails.
  clearWorkSharing = () => {},
  // (recordKey) => { podId: mode } | null: what the seat's list on disk
  // names, whatever its date (work-state.js listedWorkSharing); null when it
  // can't be read. Read only when neither a save nor a clear worked.
  readListedWorkSharing = () => null,
  log = () => {},
  isTerminalAuthError = () => false,
  onTerminalAuthError = () => {},
  now = Date.now,
  random = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) => {
  // key → { agentName, instanceId, child, state, restarts, backoffTimer, desired }
  const seats = new Map();
  let stopped = false;
  let reconnectFailures = 0;
  let reconnectAfter = 0;
  const recentStarts = [];

  // F637: true from a 429 until the next success, so the duplicate-daemon
  // notice is logged once per stretch of rate limiting.
  let rateLimited = false;
  // F637 review: bumped by every failure that sets a wait. A request records
  // it when it starts, and its success clears the wait only if no failure came
  // after that start: a heartbeat in flight when a tick got a 429 must not
  // cut the cooldown short by succeeding (or, below, by failing some other way).
  let failureEpoch = 0;

  const connectionFailure = (error, label) => {
    if (isTerminalAuthError(error)) {
      stopped = true;
      onTerminalAuthError(error);
      return;
    }
    reconnectFailures += 1;
    failureEpoch += 1;
    if (error?.status === 429) {
      // The server's limiter keys on this computer's daemon key. Retrying in
      // a second or two keeps it shut, for every copy sharing the key, so wait
      // at least a minute, or longer if the server asked for longer, but never
      // past 10 minutes: a proxy or self-hosted limiter sending
      // `Retry-After: 86400` must not silence the poll and heartbeat for a day.
      const wait = Math.min(
        Math.max(Number(error.retryAfterMs) || 0, RATE_LIMIT_MIN_WAIT_MS),
        RATE_LIMIT_MAX_WAIT_MS,
      );
      reconnectAfter = Math.max(reconnectAfter, now() + wait);
      if (!rateLimited) {
        rateLimited = true;
        log(RATE_LIMIT_NOTICE);
      }
    } else {
      // Never shorter than a wait already set (a 429's cooldown).
      reconnectAfter = Math.max(reconnectAfter, now() + reconnectDelayMs(reconnectFailures, random));
    }
    log(`${label}: ${error.message}; reconnect after ${Math.round((reconnectAfter - now()) / 1000)}s`);
  };

  const connectionRestored = (startedAtEpoch) => {
    if (startedAtEpoch !== failureEpoch) return;
    reconnectFailures = 0;
    reconnectAfter = 0;
    rateLimited = false;
  };

  const persist = () => {
    try {
      // The local record key too, for this host's own readouts (the last turn
      // is kept per record); the heartbeat reports agentStates() without it.
      const keys = Array.from(seats.values()).map((s) => s.recordKey || s.agentName);
      persistState(agentStates().map((state, i) => ({ ...state, recordKey: keys[i] })));
    } catch (error) {
      // A diagnostic state file must never take the daemon down. The log is
      // still useful, and the next state transition retries the write.
      log(`could not persist local daemon state: ${error.message}`);
    }
  };

  const agentStates = () => Array.from(seats.values()).map((s) => ({
    agentName: s.agentName,
    instanceId: s.instanceId,
    state: s.state,
    restarts: s.restarts,
    adapter: s.adapter || null,
    model: s.model || null,
    effort: s.effort || null,
    pid: Number.isInteger(s.pid) ? s.pid : null,
    lastTurnAt: s.lastTurnAt || null,
    lastError: s.lastError || null,
  }));

  // A seat starts, by any path (a tick, a held seat's review, a respawn after
  // an exit, a delayed start), only while the last work list's token check let
  // it (seat.tokenReady, set in tick). A refused change, such as an adapter
  // this machine doesn't have, keeps a running child but never starts one.
  const startChild = (seat) => {
    if (stopped || !seat.desired || seat.sharingHeld || !seat.tokenReady || seat.child || seat.startDelayTimer) return;
    const at = now();
    while (recentStarts.length && recentStarts[0] + AGENT_START_WINDOW_MS <= at) {
      recentStarts.shift();
    }
    if (recentStarts.length >= MAX_CONCURRENT_AGENT_STARTS) {
      seat.startDelayTimer = setTimeoutFn(() => {
        seat.startDelayTimer = null;
        startChild(seat);
      }, Math.max(1, recentStarts[0] + AGENT_START_WINDOW_MS - at));
      return;
    }
    recentStarts.push(at);
    const key = seat.recordKey || seat.agentName;
    const child = spawnChild(key);
    seat.child = child;
    // F706: marked once Node reports the child started ('spawn'), so a start
    // that throws or fails never stops a terminal run of this agent with
    // nothing serving it. A mark that can't be written never keeps the seat
    // from running.
    let spawned = false;
    child.on('spawn', () => {
      spawned = true;
      try {
        markStarted(key);
      } catch (error) {
        log(`[${key}] could not mark the seat's start: ${error.message}`);
      }
    });
    seat.state = 'running';
    seat.pid = Number.isInteger(seat.child?.pid) ? seat.child.pid : null;
    seat.lastTurnAt = new Date().toISOString();
    seat.lastError = null;
    persist();
    log(`[${seat.recordKey || seat.agentName}] supervising (restarts so far: ${seat.restarts})`);
    // `failure`: the child never started, so there is no exit code.
    const onGone = (code, failure = null) => {
      seat.child = null;
      seat.pid = null;
      if (stopped || !seat.desired || seat.sharingHeld) {
        seat.state = 'stopped';
        persist();
        return;
      }
      seat.state = code === 0 && !failure ? 'stopped' : 'crashed';
      seat.lastError = failure ? `child failed to start: ${failure}`
        : code === 0 ? null : `child exited with code ${code}`;
      if (!seat.tokenReady) {
        // A token check is still running (tick): it decides. A pass respawns
        // with the usual restart count and backoff, and a refusal or a throw
        // keeps the seat down, so the exit is kept for it rather than lost.
        if (seat.tokenCheckPending) {
          seat.exitDuringCheck = { code };
          log(`[${seat.recordKey || seat.agentName}] exited (code ${code}) while its token check runs; the check decides the respawn`);
          persist();
          return;
        }
        // The last token check refused (startChild would do nothing), so say
        // what it waits for instead of promising a respawn. A work list that
        // passes the check starts it.
        seat.lastError = 'waiting for a work list whose token check passes';
        log(`[${seat.recordKey || seat.agentName}] exited (code ${code}); not respawning until a work list passes its token check`);
        persist();
        return;
      }
      respawnAfterBackoff(seat, code);
    };
    child.on('exit', (code) => onGone(code));
    // Node reports a child that fails to spawn (EAGAIN, ENOENT, ...) with
    // 'error' and never 'exit', so that error is the seat's exit: it is
    // cleared and respawned like one. After a start, an 'error' (a kill that
    // failed) is only logged; the child's own exit still comes.
    child.on('error', (error) => {
      if (spawned) {
        log(`[${key}] child error: ${error.message}`);
        return;
      }
      onGone(null, error.message);
    });
  };

  // An exit counts as a restart and waits out the backoff, whether the respawn
  // is armed at the exit or after a token check that was running then. A seat
  // stopped, dropped or held since then (a stop can land during the check)
  // gets no respawn, no count and no timer to keep the process alive.
  const respawnAfterBackoff = (seat, code) => {
    if (stopped || !seat.desired || seat.sharingHeld) return;
    seat.restarts += 1;
    const delay = backoffMs(seat.restarts - 1);
    log(`[${seat.recordKey || seat.agentName}] exited (code ${code}) — respawn in ${Math.round(delay / 1000)}s`);
    seat.backoffTimer = setTimeoutFn(() => {
      seat.backoffTimer = null;
      startChild(seat);
    }, delay);
    persist();
  };

  // ADR-038: while the list on disk shares more than the owner now allows and
  // can be neither saved nor removed, a running seat would read under it, and
  // a read already running would post under it. So the seat stops (a stopping
  // seat reads and posts no work, agent.js) and doesn't start again until
  // the list on disk names no more than the owner allows: a save or a clear
  // works, or the owner's choice widens to cover it. Nothing here depends on a
  // write succeeding, or on the clock: the list's date is left out, because a
  // clock that moves back, before the seat starts or after, can make an old
  // list current again for the seat.
  const holdForSharing = (seat, hold) => {
    const name = seat.recordKey || seat.agentName;
    if (!hold) {
      if (seat.sharingHeld) log(`[${name}] nothing on disk shares more than its owner allows now; starting again`);
      seat.sharingHeld = false;
      return;
    }
    if (seat.sharingHeld) return;
    seat.sharingHeld = true;
    seat.lastError = 'stopped until it can save which pods it shares work with';
    log(`[${name}] stopped: its list of pods to share work with could be neither saved nor removed, and the old one shares more than its owner now allows`);
    if (seat.startDelayTimer) {
      clearTimeoutFn(seat.startDelayTimer);
      seat.startDelayTimer = null;
    }
    if (seat.backoffTimer) {
      clearTimeoutFn(seat.backoffTimer);
      seat.backoffTimer = null;
    }
    if (seat.child) seat.child.kill('SIGTERM');
    else seat.state = 'stopped';
  };

  const stopSeat = (seat) => {
    seat.desired = false;
    if (seat.startDelayTimer) {
      clearTimeoutFn(seat.startDelayTimer);
      seat.startDelayTimer = null;
    }
    if (seat.backoffTimer) {
      clearTimeoutFn(seat.backoffTimer);
      seat.backoffTimer = null;
    }
    if (seat.child) {
      log(`[${seat.recordKey || seat.agentName}] no longer assigned here — stopping`);
      seat.child.kill('SIGTERM');
    } else {
      seat.state = 'stopped';
      seat.pid = null;
      persist();
    }
  };

  // Preserve the complete ADR-008 environment when the daemon receives it.
  // Older installs only expose runtime.model/effort; those fields are a
  // compatibility overlay and must merge into an existing local environment
  // rather than erasing its workspace, skills, or MCP declarations.
  const environmentFor = (row) => {
    const declared = row.environment && typeof row.environment === 'object'
      && !Array.isArray(row.environment) ? { ...row.environment } : null;
    const runtime = row.runtime && typeof row.runtime === 'object' ? row.runtime : {};
    if (declared) {
      if (runtime.model && declared.model === undefined) declared.model = String(runtime.model);
      if (runtime.effort && declared.effort === undefined) declared.effort = String(runtime.effort);
      return { value: declared, declared: true };
    }
    const fallback = {};
    if (runtime.model) fallback.model = String(runtime.model);
    if (runtime.effort) fallback.effort = String(runtime.effort);
    return Object.keys(fallback).length ? { value: fallback, declared: false } : null;
  };

  // `provider` is host-local authority: /assigned intentionally omits it.
  // Ignore a provider field even if a future or malformed row carries one,
  // then restore only the local token record's value during adoption.
  // `provider` and `acp` are authored on this host only (environmentForServer
  // keeps both off the server): a provider picks an endpoint and a key file,
  // and `acp.command` is an argv this host runs. One from a server row is
  // never taken, and the local record's is put back.
  const HOST_LOCAL_KEYS = ['provider', 'acp'];
  const withoutHostLocal = (environment) => {
    const safe = { ...(environment || {}) };
    for (const key of HOST_LOCAL_KEYS) delete safe[key];
    return safe;
  };

  // A declared environment runs on THIS machine as the operator. Refuse any
  // declared stdio command that is not the shipped commonly MCP server or one
  // the operator already installed here, and any http server that would
  // receive the seat token off-origin. Provider blocks are ignored from rows;
  // the host-local token record is their only source.
  const admitDeclared = (row, environment, existing) => {
    const mcpAudit = auditDeclaredMcp(environment, {
      instanceUrl: existing?.instanceUrl || record.instanceUrl,
      allowedStdioEntries: installedStdioEntries(existing),
    });
    if (mcpAudit.refusals.length === 0) return true;
    log(`[${row.agentName}] refusing the declared environment — it would not stay on this machine's terms:`);
    for (const refusal of mcpAudit.refusals) log(`[${row.agentName}]   ${refusal}`);
    return false;
  };

  // The mint refuses to clobber an existing token (409 token_exists); the
  // binding to THIS machine is the owner's explicit takeover choice (D3), so
  // that refusal is answered with rotate:true — loudly.
  // Returns 'ready' | 'changed' (record updated — the seat must restart to
  // load it) | false.
  const ensureToken = async (row, recordKey) => {
    // One derive for this seat, so the broker refusal cannot be applied at three
    // of four sites: `seatBaseline` is where an environment becomes the one the
    // seat RUNS under, and `withholdGrantBroker` asks the same question the
    // server asks (`can this seat confine a granter's authority?`) for the cases
    // the server cannot see — a row naming no adapter, a backend older than the
    // refusal, a record written by hand. Entry-level: the broker
    // entry is withheld and the seat still starts, because it was never promised
    // confinement. `record.instanceUrl` is what makes the injected url
    // identifiable at all — the record holds the UNRESOLVED
    // `${COMMONLY_API_URL}/api/mcp/grants/<id>` placeholder.
    const derive = (environment, adapter, options) => withholdGrantBroker(
      seatBaseline(environment, adapter, options),
      adapter,
      {
        instanceUrl: record.instanceUrl,
        onRefuse: (refusal, names) => log(
          `[${recordKey}] ${refusal.code} (${refusal.reason}) — withholding ${names.join(', ')}: ${refusal.detail}`,
        ),
      },
    );

    const existing = loadToken(recordKey);
    if (existing) {
      // recordKeyFor gives each instance its own record; a record that still
      // names another instance (written by hand, or the bare name holding a
      // non-default instance when the default is placed) is never rotated or
      // launched as this one, which would overwrite that seat's bearer.
      if (!sameInstance(existing.instanceId, row.instanceId)) {
        log(`[${recordKey}] local token belongs to instance '${existing.instanceId || 'default'}'; refusing '${row.instanceId || 'default'}'`);
        return false;
      }
      // A human owner can request a fresh key from Settings after revocation.
      // The daemon owns its local token file, so the browser only stamps the
      // directive; this host rotates the key and restarts its child once.
      const requestedAt = row.reconnectRequestedAt && new Date(row.reconnectRequestedAt).getTime();
      const appliedAt = existing.reconnectRequestAppliedAt
        && new Date(existing.reconnectRequestAppliedAt).getTime();
      if (Number.isFinite(requestedAt) && requestedAt > (appliedAt || 0)) {
        try {
          const minted = await client.post('/api/agent-binding/runtime-token', {
            agentName: row.agentName, instanceId: row.instanceId, rotate: true,
          });
          if (!minted?.token) throw new Error('mint returned no token');
          saveToken(recordKey, {
            ...existing,
            runtimeToken: minted.token,
            reconnectRequestAppliedAt: row.reconnectRequestedAt,
          });
          log(`[${recordKey}] owner-requested key rotation applied; restarting the seat`);
          return 'changed';
        } catch (error) {
          log(`[${recordKey}] owner-requested key rotation failed: ${error.message}`);
          return false;
        }
      }
      // A model changed in the UI reaches the seat here: update the record,
      // and let the caller restart the child (`agent run` reads its record
      // once at boot). A row with NO declared model leaves the record alone —
      // never strip an operator's hand-set environment.
      const wanted = environmentFor(row);
      if (wanted?.declared && !admitDeclared(row, wanted.value, existing)) return false;
      const declaredAdapter = row.runtime && typeof row.runtime === 'object'
        ? canonicalAdapterName(row.runtime.adapter)
        : null;
      let adapterChanged = false;
      let nextAdapter = existing.adapter;
      if (declaredAdapter) {
        // The seat's local record carries what only this host knows, such as
        // acp's `acp.command`, which the server never holds.
        const detectedAdapter = await resolveAdapter(row.runtime || null, existing.environment || null);
        // resolveAdapterForRuntime historically probes fallbacks when a
        // declared adapter is absent. A configuration edit must never accept
        // that fallback: it would report claude while running codex (or vice
        // versa). Keep the existing child/token untouched until the exact
        // requested adapter is detected locally.
        if (detectedAdapter !== declaredAdapter) {
          log(`[${recordKey}] requested adapter '${declaredAdapter}' is not available on this machine — keeping the current seat`);
          return false;
        }
        nextAdapter = declaredAdapter;
        adapterChanged = existing.adapter !== nextAdapter;
      }
      const providerRefused = existing.environment?.provider
        ? providerRefusal(existing.environment, getAdapter(nextAdapter)) : null;
      if (providerRefused) {
        // The record stays as it is, and the seat is not started: a retained
        // adapter that needs a server binding (opencode) refuses to run under
        // the server's new one, so starting it would only crash-loop. The
        // owner sets the adapter back, or moves the provider to one it speaks.
        log(`[${recordKey}] host-local provider: ${providerRefused} — keeping the current record and not starting it; `
          + `set the adapter back to ${existing.adapter || 'the previous one'} in Commonly, or change the provider`);
        return false;
      }
      if (wanted) {
        const serverEnvironment = withoutHostLocal(wanted.value);
        const merged = wanted.declared
          ? serverEnvironment
          : { ...(existing.environment || {}), ...serverEnvironment };
        // /assigned omits the host-local blocks; rehydrate the local ones
        // after applying the server's environment, declared or not.
        for (const key of HOST_LOCAL_KEYS) {
          if (existing.environment?.[key]) merged[key] = existing.environment[key];
        }
        // A server-declared environment replaces the local one, so a seat whose
        // declaration carries no mcp[] would come back tool-less. Re-apply the
        // shipped default here and below, or the seat silently loses every
        // commonly_* tool the next time the UI edits its model (TASK-048).
        //
        // A DECLARED environment also gets the sandbox default when it names
        // none: the declaration is not the operator's, and `sandbox.mode`
        // defaults to 'none' in the adapters, so an omitted block is an
        // unconfined seat (TASK-052). A local record with no environment at
        // all is in the same position — nobody has authored anything.
        const nextEnvironment = derive(merged, nextAdapter, {
          sandbox: wanted.declared || !existing.environment,
        });
        const workspacePath = workspacePathFor(nextEnvironment);
        const nextRecord = {
          ...existing,
          machineId: record.machineId,
          ...(adapterChanged ? { adapter: nextAdapter } : {}),
          environment: nextEnvironment,
          ...(workspacePath ? { workspacePath } : {}),
        };
        if (adapterChanged
          || !isDeepStrictEqual(existing.environment || null, nextEnvironment)
          || (workspacePath && existing.workspacePath !== workspacePath)) {
          saveToken(recordKey, nextRecord);
          log('runtime config changed — restarting the seat to load it');
          return 'changed';
        }
      }
      if (adapterChanged) {
        // An adapter that consumes mcp[] must not be started on a record that
        // declares none, even when only the adapter itself changed.
        const nextEnvironment = derive(existing.environment, nextAdapter, {
          sandbox: !existing.environment,
        });
        saveToken(recordKey, {
          ...existing,
          adapter: nextAdapter,
          ...(nextEnvironment ? { environment: nextEnvironment } : {}),
        });
        log('runtime adapter changed — restarting the seat to load it');
        return 'changed';
      }
      if (!wanted) {
        // A record written by a CLI older than the shipped default carries no
        // mcp[] — the c4-smoke record was exactly this, and the operator had to
        // hand-add the entry. Behind a row that declares nothing there is no
        // other write path: the record is never touched again, so the seat
        // stays tool-less for as long as it runs. Heal it here, and only when
        // the environment actually changed — otherwise every tick rewrites the
        // file and restarts the seat forever.
        const nextEnvironment = derive(existing.environment, existing.adapter, {
          sandbox: !existing.environment,
        });
        if (!isDeepStrictEqual(existing.environment || null, nextEnvironment || null)) {
          saveToken(recordKey, { ...existing, environment: nextEnvironment });
          log('record predates the commonly MCP baseline — restarting the seat to load it');
          return 'changed';
        }
      }
      return 'ready';
    }
    const requestedAdapter = row.runtime && typeof row.runtime === 'object'
      ? canonicalAdapterName(row.runtime.adapter)
      : null;
    let adapter = null;
    if (requestedAdapter) {
      adapter = await resolveAdapter(row.runtime || null);
      if (adapter !== requestedAdapter) {
        log(`[${recordKey}] requested adapter '${requestedAdapter}' is not available on this machine — skipping token mint`);
        return false;
      }
    }
    const declaredAtMint = environmentFor(row);
    if (declaredAtMint?.declared && !admitDeclared(row, declaredAtMint.value, null)) return false;
    const body = { agentName: row.agentName, instanceId: row.instanceId };
    let minted;
    try {
      minted = await client.post('/api/agent-binding/runtime-token', body);
    } catch (error) {
      if (error?.status === 409 && error?.body?.code === 'token_exists') {
        log(`[${recordKey}] a runtime token exists elsewhere — rotating it to this machine (the old token stops working)`);
        try {
          minted = await client.post('/api/agent-binding/runtime-token', { ...body, rotate: true });
        } catch (rotateError) {
          log(`[${recordKey}] token rotation failed: ${rotateError.message}`);
          return false;
        }
      } else {
        log(`[${recordKey}] token mint failed: ${error.message}`);
        return false;
      }
    }
    if (!minted?.token) {
      log(`[${recordKey}] mint returned no token — skipping`);
      return false;
    }
    if (!adapter) adapter = await resolveAdapter(row.runtime || null);
    if (!adapter) {
      log(`[${recordKey}] no usable CLI adapter on this machine — install claude, codex, opencode, qwen, or dsh, or attach manually`);
      return false;
    }
    const environment = environmentFor(row);
    // A seat installed server-side (no local `agent attach`) arrives with no
    // mcp[] at all: without the default it spawns a CLI that has no commonly_*
    // tools and cannot post. See lib/default-environment.js. Nothing here is
    // operator-authored, so this seat also gets the sandbox default — the
    // self-serve install's seat used to be born unconfined (TASK-052).
    const recordEnvironment = derive(
      environment ? withoutHostLocal(environment.value) : null,
      adapter,
      { sandbox: true },
    );
    saveToken(recordKey, {
      agentName: row.agentName,
      instanceId: row.instanceId,
      runtimeToken: minted.token,
      instanceUrl: record.instanceUrl,
      machineId: record.machineId,
      podId: row.podIds?.[0] || null,
      adapter,
      ...(recordEnvironment ? { environment: recordEnvironment } : {}),
      ...(recordEnvironment ? (() => {
        const workspacePath = workspacePathFor(recordEnvironment);
        return workspacePath ? { workspacePath } : {};
      })() : {}),
    });
    log(`[${recordKey}] provisioned runtime token (adapter: ${adapter}${environment?.value?.model ? `, model: ${environment.value.model}` : ''})`);
    return 'ready';
  };

  // ADR-038: a tick that gets no work list (a cooldown, a failed fetch) still
  // looks at each held seat again, so it starts once a clear works or its
  // list names no more than allowed, without waiting for the server. Nothing
  // is saved here, because a list is confirmed only from a work list just
  // fetched; the seat is weighed against what its owner allowed at the last
  // one, and startChild starts it only if that work list's token check let it
  // (a refused adapter change, say, keeps it down as a normal tick would).
  const reviewHolds = () => {
    for (const seat of seats.values()) {
      if (!seat.sharingHeld || !seat.desired || !seat.recordKey) continue;
      let hold = false;
      try {
        clearWorkSharing(seat.recordKey);
      } catch {
        let listed = null;
        try { listed = readListedWorkSharing(seat.recordKey); } catch { /* unknown: could hold anything */ }
        hold = sharesMore(listed, seat.sharingAllowed);
      }
      holdForSharing(seat, hold);
      let record = null;
      try { record = loadToken(seat.recordKey); } catch { /* no record: wait for a work list */ }
      if (!hold && record) startChild(seat);
    }
    persist();
  };

  // The poll timer doesn't wait for the last tick. A tick called while one is
  // still running shares that run, so an older token check can never pass
  // after a newer work list refused the seat and start it on the stale pass.
  let tickInFlight = null;
  let runTick;
  const tick = () => {
    if (!tickInFlight) tickInFlight = runTick().finally(() => { tickInFlight = null; });
    return tickInFlight;
  };
  runTick = async () => {
    if (stopped) return;
    if (now() < reconnectAfter) {
      reviewHolds();
      return;
    }
    const startedAtEpoch = failureEpoch;
    let assigned;
    try {
      assigned = await client.get('/api/agent-binding/assigned');
    } catch (error) {
      connectionFailure(error, 'work-list fetch failed');
      reviewHolds();
      return;
    }
    connectionRestored(startedAtEpoch);
    const rows = Array.isArray(assigned?.agents) ? assigned.agents : [];

    const bound = [];
    for (const row of rows) {
      if (row.state === 'requested') {
        try {
          // eslint-disable-next-line no-await-in-loop
          await client.post('/api/agent-binding/adopt', {
            agentName: row.agentName, instanceId: row.instanceId,
          });
          log(`[${row.agentName}] adopted onto this machine`);
          bound.push(row);
        } catch (error) {
          // A clean CAS refusal (409) means another machine won — drop it.
          log(`[${row.agentName}] adopt refused: ${error.message}`);
        }
      } else {
        bound.push(row);
      }
    }

    const desiredKeys = new Set();
    for (const row of bound) {
      const key = identityKey(row.agentName, row.instanceId);
      desiredKeys.add(key);
      let seat = seats.get(key);
      if (!seat) {
        seat = {
          agentName: row.agentName,
          instanceId: row.instanceId || 'default',
          child: null,
          state: 'stopped',
          restarts: 0,
          backoffTimer: null,
          startDelayTimer: null,
          desired: true,
          adapter: null,
          model: null,
          effort: null,
          pid: null,
          lastTurnAt: null,
          lastError: null,
          sharingHeld: false,
          tokenCheckPending: false,
          exitDuringCheck: null,
        };
        seats.set(key, seat);
      }
      seat.desired = true;
      const recordKey = recordKeyFor(row, loadToken);
      if (!recordKey) {
        log(`[${row.agentName}] instance id '${row.instanceId}' is not a plain id (letters, digits, '.', '_' or '-'); not starting it`);
        continue;
      }
      seat.recordKey = recordKey;
      // Before the seat starts, so its first turn reads the current list. A
      // change is written without touching the record, so it restarts nothing.
      // Saved on every tick, changed or not: the seat trusts the list only
      // while the daemon keeps confirming it (work-state.js
      // WORK_SHARING_LEASE_MS). A save that fails takes the old list away at
      // once, so a narrowed or revoked grant can't stay readable. If that
      // fails too and the list on disk names more than the owner now allows,
      // whatever its date, the seat is held (holdForSharing) until it doesn't.
      const modes = onlyModes(row.workSharing);
      seat.sharingAllowed = modes;
      let hold = false;
      try {
        saveWorkSharing(recordKey, modes);
        seat.workSharingFailed = false;
      } catch (error) {
        if (!seat.workSharingFailed) {
          log(`[${row.agentName}] could not save which pods it shares work with, so it shares none until a save works: ${error.message}`);
        }
        seat.workSharingFailed = true;
        try {
          clearWorkSharing(recordKey);
        } catch {
          let listed = null;
          try { listed = readListedWorkSharing(recordKey); } catch { /* unknown: could hold anything */ }
          hold = sharesMore(listed, modes);
        }
      }
      holdForSharing(seat, hold);
      // Every start path asks this (startChild). Cleared first, so a check that
      // throws counts as not ready. While it runs, an exit is kept for it
      // (exitDuringCheck) and handled below.
      seat.tokenReady = false;
      seat.tokenCheckPending = true;
      let ready;
      try {
        // eslint-disable-next-line no-await-in-loop
        ready = await ensureToken(row, recordKey);
      } catch (error) {
        if (seat.exitDuringCheck) seat.lastError = 'waiting for a work list whose token check passes';
        seat.exitDuringCheck = null;
        throw error;
      } finally {
        seat.tokenCheckPending = false;
      }
      seat.tokenReady = Boolean(ready);
      const exited = seat.exitDuringCheck;
      seat.exitDuringCheck = null;
      if (exited && !ready) {
        seat.lastError = 'waiting for a work list whose token check passes';
        log(`[${recordKey}] exited (code ${exited.code}) during a token check that refused; not respawning until a work list passes it`);
      }
      // Report what the seat actually RUNS, which is the record: `agent run`
      // reads it once at boot, and ensureToken above may have just rewritten it
      // (a mint, or a config change). Reading it AFTER ensureToken is the point
      // — the same tick's write is the record the seat starts from, so the very
      // first heartbeat is already about the running seat.
      //
      // The row's runtime is a COMPATIBILITY OVERLAY for a seat with no record
      // at all, never an override of a declared environment (see the overlay
      // comment above ensureToken): leading with it here reported a model the
      // seat was not running, because the spawn path gives the declared
      // environment precedence over runtime.model/effort (environmentFor, and
      // the TASK-065 measurement). ensureToken also REFUSES a change it cannot
      // apply — a requested adapter this machine does not have — so the record
      // is the honest answer there too: it names the adapter that kept running.
      const current = loadToken(recordKey);
      seat.adapter = current ? (current.adapter || null) : canonicalAdapterName(row.runtime?.adapter);
      seat.model = current ? (current.environment?.model || null) : (row.runtime?.model || null);
      seat.effort = current ? (current.environment?.effort || null) : (row.runtime?.effort || null);
      if (ready === 'changed' && seat.child) {
        // desired stays true, so the exit handler respawns with the updated
        // record — the restart path IS the D6 path, no second spawner.
        seat.child.kill('SIGTERM');
      } else if (ready && !seat.child && !seat.backoffTimer) {
        // A child that exited while the check ran restarts with its backoff,
        // as it would have at the exit; otherwise the seat starts now.
        if (exited) respawnAfterBackoff(seat, exited.code);
        else startChild(seat);
      }
      persist();
    }

    for (const [key, seat] of seats) {
      if (!desiredKeys.has(key) && seat.desired) stopSeat(seat);
    }
    persist();
  };

  const heartbeat = async () => {
    if (stopped || now() < reconnectAfter) return;
    const startedAtEpoch = failureEpoch;
    try {
      const inventory = await runtimeInventory();
      // F637 review: a 429 (or a stop) can land while the inventory is read;
      // the post must honour it, not go out on the check made before.
      if (stopped || now() < reconnectAfter) return;
      await client.post(`/api/machines/${record.machineDbId}/heartbeat`, {
        ...machineReport(),
        agents: agentStates(),
        runtimeInventory: inventory,
      });
      connectionRestored(startedAtEpoch);
    } catch (error) {
      connectionFailure(error, 'heartbeat failed');
    }
  };

  const stop = () => {
    stopped = true;
    for (const seat of seats.values()) {
      stopSeat(seat);
      seat.state = 'stopped';
      seat.pid = null;
    }
    persist();
  };

  return {
    tick, heartbeat, stop, agentStates,
  };
};
