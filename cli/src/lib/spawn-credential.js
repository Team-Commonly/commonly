/**
 * spawn-credential.js — TASK-102 part B (the cli half of TASK-094).
 *
 * WHAT THIS REPLACES. Every adapter used to hand the child the seat's own
 * runtime token (`ctx.runtimeToken`, sourced from `COMMONLY_AGENT_TOKEN`): one
 * long-lived credential, the full authority of the seat, inherited by every
 * process the child spawns and written to a credential file that outlives the
 * turn. The backend half (TASK-094 PR A, merged as `3e08c328`) can mint a
 * per-spawn child instead — bounded lifetime, named in a ledger, revocable —
 * and this module is the caller that makes that real rather than available.
 *
 * WHY A LEASE AND NOT A SINGLE MINT. The granted TTL is 900s by default
 * (`SPAWN_TTL_MAX_SECONDS`), and a turn can outlive it: a long coding turn
 * would start failing mid-flight with 401s the seat cannot explain, which is
 * strictly worse than the seat token it replaced. So the lease renews at
 * half-life while the child runs (the absolute lifetime is 24h, so renewal is
 * the mechanism the backend already provides for exactly this) and revokes at
 * the end of the turn, which is what bounds a leaked child credential to one
 * turn instead of forever.
 *
 * THE FALLBACK PREDICATE IS ABOUT WHAT A FAILURE TELLS US (vera 71068/`#1823`
 * thread). Four arms, each named here so a reader checking the predicate against
 * this comment does not have to re-derive one:
 *
 *   capacity — 429, 5xx, or no HTTP response at all. The server could not mint
 *     *right now*; that says nothing about whether this seat may mint, and the
 *     seat token is an authority the seat already holds, so falling back grants
 *     nothing new and keeps the seat working. `no status` belongs here because
 *     the request never got a verdict at all: an availability fact, not an
 *     authorization one.
 *   route absent — a 404 whose body carries NO `code`. The mint's own refusals
 *     always name themselves (`REFUSAL_STATUS` in
 *     `backend/routes/spawnCredentials.ts` maps `not_found` → 404), so a bare
 *     404 is Express's default page from a backend deployed before this route
 *     existed. Failing THAT closed would stop every spawn on such a fleet and
 *     re-deliver the event forever — strictly worse than the seat token every
 *     seat was using before this module existed. `readSpawnPolicy` reads its own
 *     404 the same way; one reading of "404" per file, not two.
 *   verdict — every other 4xx (401 dead token, 403 not this seat's installation,
 *     400 malformed spawn id, 409 not renewable, or a 404 that DOES carry a
 *     code). A refusal is about the caller or the request, and falling back
 *     there would silently restore the exact authority the refusal was about,
 *     making the whole mechanism decorative.
 *   malformed success — a 2xx carrying no usable token. Deliberately NOT filed
 *     under capacity: the server answered, and the answer is a server bug
 *     rather than anything about this caller. It falls back for the same reason
 *     route-absent does — the seat's authority is what it already had, and
 *     failing closed would take a fleet down over someone else's bug — but it is
 *     its own arm so that the choice is visible as a choice.
 *
 * The caller's own identity is never used for its own HTTP call: the lease is
 * minted with the SEAT token over the seat's client, and only the CHILD gets
 * the scoped token. The wrapper keeps polling, claiming and posting with the
 * seat token, which is why `performRun` passes `spawnToken.token` to the
 * adapter and keeps `token` for its client.
 *
 * THE POLICY READ EXISTS SO THE CLAMP IS VISIBLE. `GET /policy` publishes the
 * bounds `clampSpawnTtlSeconds` actually applies (`minTtlSeconds`,
 * `maxTtlSeconds`, `absoluteLifetimeSeconds`). A caller that asks for 3600 used
 * to receive a 900s credential with no way to find out; here the ask is
 * compared against the published cap and the difference is logged once at
 * open. The read is best-effort: a missing policy degrades to sending the ask
 * and letting the server clamp, never to refusing to spawn.
 */

export const SPAWN_CREDENTIAL_BASE = '/api/agents/runtime/spawn-credentials';

// Renew at half the granted lifetime: one renewal is missed and the credential
// still has 450s of headroom at the default TTL, which covers a slow span
// between the timer firing and the request landing.
export const RENEW_AT_FRACTION = 0.5;

// Never renew faster than this. A server that grants a TTL shorter than two
// minutes would otherwise produce a renewal loop tight enough to be its own
// traffic; the floor keeps the loop's cadence a function of our intent rather
// than of an unexpectedly small grant.
export const MIN_RENEW_INTERVAL_MS = 30 * 1000;

/** Capacity (the server could not mint) vs verdict (the server refused). */
export const isCapacityRefusal = (status) => (
  status === undefined || status === null || status === 429 || status >= 500
);

/**
 * The events a turn reads: its batch, or the one event it ran. A batch's own
 * `_id` is synthetic, so the batch list is the only real answer for one. Only
 * the wrapper builds that list, so it counts only on the batch type.
 */
export const turnEventIds = (event) => {
  if (event?.type === 'inbox.batch' && Array.isArray(event.payload?.batchEventIds)) return event.payload.batchEventIds;
  return event?._id ? [String(event._id)] : [];
};

/**
 * A 404 with no `code` is the route missing, not this caller being refused.
 *
 * The mint's refusals are always typed (`not_found` → 404 via
 * `REFUSAL_STATUS`), so an untyped 404 cannot have come from the route — it is
 * Express's default page. Treated as its own arm rather than as a verdict
 * because the two call for opposite handling: a verdict must fail the spawn
 * closed, while a route that does not exist yet must not stop the fleet from
 * spawning at all.
 */
export const isRouteAbsentRefusal = (status, body) => (
  status === 404 && !body?.code
);

/**
 * The ledger names the spawn, and the name has to be stable per spawn and
 * unique across spawns: the event id is the only identifier the wrapper has
 * that means "this turn" (a session id recurs across turns, an agent name
 * recurs forever). Truncated to the route's `MAX_SPAWN_ID_LENGTH`, keeping the
 * tail — the event id — because the prefix is the part a reader can infer.
 */
export const buildSpawnId = ({ agentName = 'agent', eventId = null, maxLength = 128 } = {}) => {
  const suffix = eventId === null || eventId === undefined ? 'unknown' : String(eventId);
  const tail = `:${suffix}`;
  // The bound is on the WHOLE id. Bounding only the suffix (the first version)
  // let a long enough agent name through the bound entirely: the backend
  // refuses anything over MAX_SPAWN_ID_LENGTH with `invalid_spawn_id` → 400 →
  // fail closed, so a name would have made its own seat unspawnable. The name is
  // shortened first because it is the part a reader can infer from the pod; the
  // event id is what makes the row unique across turns, so it is kept whole
  // whenever it fits. Longest live `instanceId` is 25 chars (vera, 566 seats),
  // so this guards a future name rather than a live path.
  const nameBudget = Math.max(1, maxLength - tail.length);
  const name = String(agentName).slice(0, nameBudget) || 'agent';
  const id = `${name}${tail}`;
  return id.length > maxLength ? id.slice(0, maxLength) : id;
};

/**
 * The operator's ask, read from `COMMONLY_SPAWN_TTL_SECONDS`.
 *
 * Unset is the normal case and means "the server's published default" — the
 * cli has no business inventing a lifetime for a credential it does not own.
 * A malformed value degrades to unset rather than to a guess: this knob exists
 * so an operator can discover the cap, and a typo must not become a different
 * number that nobody chose.
 */
export const resolveSpawnTtlSeconds = (env = {}) => {
  const raw = String(env.COMMONLY_SPAWN_TTL_SECONDS || '').trim();
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
};

/**
 * Best-effort bounds read. Returns null when the route is absent (an older
 * server) or unreachable — the caller then sends its ask unclamped and lets the
 * server's own clamp decide, which is the pre-policy behaviour and never worse.
 */
export const readSpawnPolicy = async ({ client, log = () => {} }) => {
  try {
    const policy = await client.get(`${SPAWN_CREDENTIAL_BASE}/policy`);
    return policy && typeof policy === 'object' ? policy : null;
  } catch (err) {
    log(`spawn credential policy unavailable (${err?.status ?? 'no response'}) — sending the TTL ask unclamped`);
    return null;
  }
};

/**
 * The boot sweep: collect credentials orphaned by a process that died before it
 * could revoke them (a killed seat, a crashed daemon, a machine that rebooted
 * mid-turn). `POST /revoke-orphans` is the net behind `close()`.
 *
 * Called once per process from the run entry, and best-effort on purpose: it is
 * the SECOND net, so a failure has to leave the seat starting normally. It also
 * cannot be allowed to hold up the first turn, which is why the caller does not
 * await it.
 */
export const revokeOrphanedSpawnCredentials = async ({ client, log = () => {} }) => {
  try {
    const result = await client.post(`${SPAWN_CREDENTIAL_BASE}/revoke-orphans`, {});
    const revoked = typeof result?.revoked === 'number' ? result.revoked : null;
    log(revoked
      ? `spawn credential boot sweep revoked ${revoked} orphan(s)`
      : 'spawn credential boot sweep found no orphans');
    return { ok: true, revoked };
  } catch (err) {
    // Includes the route-absent case: a backend older than the mint has no
    // sweep to run, and that must be a log line, never a failed boot.
    log(`spawn credential boot sweep skipped (${err?.status ?? 'no response'})`);
    return { ok: false, reason: 'sweep-failed' };
  }
};

/**
 * Open one lease. Returns `{ token, credentialId, source, expiresAt, grantedSeconds, ownerWoken }`.
 *
 * `source` is `'spawn'` when the child got a scoped credential and
 * `'seat-fallback'` when it got the seat token because the server could not
 * mint. A refusal (a verdict — see the header) throws with
 * `spawnCredentialRefused` set and the status attached, so the caller fails the
 * spawn closed rather than falling back.
 *
 * `ownerWoken` (F145) is true only when the server said exactly that. A seat
 * token can't be marked, and an older backend doesn't answer, so both read as
 * false and the memory tools stay withheld.
 *
 * `turnBound` (F731) is true only when the server said it binds this public
 * turn's hand-back plans to the events that woke it. A seat token, or an older
 * backend, reads false, and a public seat's hand-back tools stay withheld.
 */
export const openSpawnCredential = async ({
  client,
  seatToken,
  spawnId,
  desiredTtlSeconds = null,
  policy = null,
  publicSeat = false,
  eventIds = [],
  // The turn's wake reference (`<eventId>:<deliveryId>`, wakeOf in agent.js).
  // The server keeps it on the child, so every call the turn's tools make with
  // it names the person who woke the turn, whatever the adapter. A backend
  // that predates it ignores the field.
  wake = null,
  log = () => {},
}) => {
  const cap = typeof policy?.maxTtlSeconds === 'number' ? policy.maxTtlSeconds : null;
  let ask = desiredTtlSeconds;
  if (typeof ask === 'number' && Number.isFinite(ask)) {
    if (cap !== null && ask > cap) {
      log(`spawn credential: asked for ${ask}s, the server's cap is ${cap}s — asking for ${cap}s instead`);
      ask = cap;
    }
  } else {
    ask = null;
  }

  let minted;
  try {
    minted = await client.post(
      SPAWN_CREDENTIAL_BASE,
      {
        spawnId,
        ...(ask === null ? {} : { ttlSeconds: ask }),
        ...(publicSeat ? { publicSeat: true, eventIds } : {}),
        ...(wake ? { wake } : {}),
      },
    );
  } catch (err) {
    const status = err?.status ?? null;
    if (isCapacityRefusal(status === null ? undefined : status)) {
      log(`spawn credential unavailable (${status === null ? 'no response' : `HTTP ${status}`}) — spawning with the seat token`);
      return {
        token: seatToken, credentialId: null, source: 'seat-fallback', expiresAt: null, grantedSeconds: null, ownerWoken: false, turnBound: false,
      };
    }
    if (isRouteAbsentRefusal(status, err?.body)) {
      log('spawn credential route absent on this backend (HTTP 404 with no code) — spawning with the seat token');
      return {
        token: seatToken, credentialId: null, source: 'seat-fallback', expiresAt: null, grantedSeconds: null, ownerWoken: false, turnBound: false, reason: 'route-absent',
      };
    }
    const code = err?.body?.code ? ` code=${err.body.code}` : '';
    const refusal = new Error(`spawn credential refused: HTTP ${status}${code}`);
    refusal.spawnCredentialRefused = true;
    refusal.status = status;
    refusal.body = err?.body ?? null;
    throw refusal;
  }

  // A 201 with no usable token is not a credential. Treat it as un-mintable
  // and fall back, rather than handing the child `undefined` — which would
  // look like a scoped credential everywhere downstream while silently being
  // no credential at all. (It is also the shape a stub client returns, so this
  // guard is what keeps a test that does not care about minting on the seat
  // token instead of on nothing.)
  if (typeof minted?.token !== 'string' || !minted.token.trim()) {
    log('spawn credential response carried no token — spawning with the seat token');
    return {
      token: seatToken, credentialId: null, source: 'seat-fallback', expiresAt: null, grantedSeconds: null, ownerWoken: false, turnBound: false, reason: 'no-token',
    };
  }

  const grantedSeconds = minted?.expiresAt
    ? Math.max(0, Math.round((new Date(minted.expiresAt).getTime() - Date.now()) / 1000))
    : (typeof ask === 'number' ? ask : cap);
  return {
    token: minted.token,
    credentialId: minted.credentialId || null,
    source: 'spawn',
    expiresAt: minted.expiresAt || null,
    grantedSeconds,
    ownerWoken: minted.ownerWoken === true,
    turnBound: minted.turnBound === true,
  };
};

/** Renewal cadence for a granted lifetime. */
export const renewIntervalMs = (grantedSeconds) => {
  const half = typeof grantedSeconds === 'number' && grantedSeconds > 0
    ? (grantedSeconds * 1000) * RENEW_AT_FRACTION
    : MIN_RENEW_INTERVAL_MS;
  return Math.max(MIN_RENEW_INTERVAL_MS, Math.round(half));
};

/**
 * A lease owns the credential's lifetime: open, renew while the child runs,
 * revoke when it ends. `setIntervalImpl`/`clearIntervalImpl` are injected so a
 * test can drive the cadence without waiting on wall-clock time.
 */
export const createSpawnCredentialLease = ({
  client,
  seatToken,
  spawnId,
  desiredTtlSeconds = null,
  policy = null,
  publicSeat = false,
  eventIds = [],
  wake = null,
  log = () => {},
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) => {
  let credentialId = null;
  let timer = null;
  let grantedSeconds = null;

  const stopRenewal = () => {
    if (timer !== null) {
      clearIntervalImpl(timer);
      timer = null;
    }
  };

  const renew = async () => {
    if (!credentialId) return;
    // A renewal extends the SAME credential, so the TTL to ask for is the one
    // the server already granted rather than the caller's original desire: a
    // caller that asked for 3600 and was capped at 900 must not turn every
    // renewal into another request for 3600.
    const ask = typeof grantedSeconds === 'number' && grantedSeconds > 0
      ? Math.floor(grantedSeconds)
      : undefined;
    try {
      await client.post(
        `${SPAWN_CREDENTIAL_BASE}/${credentialId}/renew`,
        ask === undefined ? {} : { ttlSeconds: ask },
      );
      log(`spawn credential renewed (${credentialId})`);
    } catch (err) {
      const status = err?.status ?? null;
      if (isCapacityRefusal(status === null ? undefined : status)) {
        // The credential is still live; we simply could not reach the server.
        // Keep the timer: the next tick is a fresh attempt.
        log(`spawn credential renewal deferred (${status === null ? 'no response' : `HTTP ${status}`})`);
        return;
      }
      if (isRouteAbsentRefusal(status, err?.body)) {
        // Same reading of 404 as `openSpawnCredential`: an untyped 404 is the
        // route missing, so keep the timer and do not treat it as a verdict
        // about this credential. The credential keeps its remaining lifetime
        // either way, and a route that comes back is picked up next tick.
        log('spawn credential renewal deferred (route absent, HTTP 404 with no code)');
        return;
      }
      // A verdict — expired or revoked. The route's contract is explicit that
      // this is the caller's signal to stop, not to retry harder: a late
      // renewal must not resurrect a dead child.
      stopRenewal();
      log(`spawn credential renewal refused (HTTP ${status}) — the child keeps its remaining lifetime and is not extended`);
    }
  };

  const startRenewal = () => {
    const interval = renewIntervalMs(grantedSeconds);
    timer = setIntervalImpl(() => { renew(); }, interval);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  return {
    async open() {
      const opened = await openSpawnCredential({
        client, seatToken, spawnId, desiredTtlSeconds, policy, publicSeat, eventIds, wake, log,
      });
      credentialId = opened.credentialId;
      grantedSeconds = opened.grantedSeconds;
      if (opened.source === 'spawn' && credentialId) startRenewal();
      log(opened.source === 'spawn'
        ? `spawn credential minted (${credentialId}, granted ${opened.grantedSeconds}s)`
        : 'spawning with the seat token (spawn credential unavailable)');
      return opened;
    },

    /**
     * End the spawn: stop extending it and revoke it. Revocation is
     * best-effort on purpose — the boot sweep (`revokeOrphanedSpawnCredentials`,
     * called once per process from the run entry) is the second net, and a
     * failed revoke must never fail a turn that already produced an answer.
     */
    async close() {
      stopRenewal();
      if (!credentialId) return { revoked: false, reason: 'no-credential' };
      const id = credentialId;
      credentialId = null;
      try {
        await client.del(`${SPAWN_CREDENTIAL_BASE}/${id}`);
        log(`spawn credential revoked (${id})`);
        return { revoked: true };
      } catch (err) {
        log(`spawn credential revoke failed (${id}, ${err?.status ?? 'no response'}) — the boot sweep will collect it`);
        return { revoked: false, reason: 'revoke-failed' };
      }
    },

    // Exposed for tests and for a caller that wants the cadence it got.
    get credentialId() { return credentialId; },
    get grantedSeconds() { return grantedSeconds; },
  };
};
