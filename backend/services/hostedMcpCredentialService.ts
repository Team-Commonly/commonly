/**
 * `credentialFor` — the one place a hosted-MCP connection's tokens are opened
 * (TASK-172, scope §10.3).
 *
 * The executing tool never sees which kind of credential it got: this returns
 * the same `{ token, expiresAt }` shape `githubAppService.getInstallationToken`
 * returns for the App row, and nothing that calls it can tell a hosted-MCP
 * member's token from an installation token.
 *
 * ## Why there is a fence
 *
 * A vendor's refresh token is single-use (GitHub's kills both itself and the old
 * access token when used). Two broker calls that both find the access token
 * expired and both refresh would leave one of them holding a dead pair on a
 * working Connection. So the refresh runs behind a conditional update that bumps
 * `refreshGeneration` from the value this caller read — exactly one caller wins
 * it.
 *
 * The rule that matters more than the win: **only the winner may touch the row's
 * status or revoke anything.** A loser re-reads, waits a bounded time for the
 * winner's write, and reports `credential_refreshing` — retryable — if it never
 * arrives. A loser that marked the row `error` or revoked the pair would turn a
 * working Connection into a broken one for a race it was never part of.
 *
 * The re-read is not the end of the fence because the old access token is dead
 * the moment the winner spends the refresh token: a loser that re-reads before
 * the winner has WRITTEN finds the old reference, which by then is already
 * useless. What the loser is waiting for is the winner's write, not the
 * generation bump.
 *
 * ## Why the generation alone is not enough
 *
 * A generation stops a caller holding a STALE pre-image. It does not stop one
 * holding a FRESH one: a call that reads the row after the winner's bump and
 * before its commit sees `refreshGeneration: G+1`, a value no one has consumed
 * yet, so it bumps from G+1, wins its own fence, and refreshes with the same
 * single-use token. The window is the vendor round-trip, which is exactly when
 * calls pile up — an 8-hour token expires and several seats in a room call tools
 * milliseconds apart.
 *
 * So the bump also takes a short LEASE (`config.refreshingUntil`), held by the
 * winner across the round-trip. A caller arriving mid-flight FAILS the bump and
 * becomes a loser, where it already behaves correctly. The lease expires so a
 * winner that crashed cannot strand the row, and the generation guard on
 * `commit`/`markError` is what makes that expiry safe: a timed-out winner
 * returning late can no longer overwrite its successor.
 */

import { Types } from 'mongoose';
import Integration from '../models/Integration';
import { HOSTED_MCP_ENTRIES, findHostedMcpEntry } from '../integrations/hostedMcp/entries';
import type { HostedMcpEntry, HostedMcpOAuthEntry } from './hostedMcpEntryService';
import {
  buildRefreshRequest,
  discoverAuthorizationServer,
  resolvedClientId,
  resolvedClientSecret,
  type HostedMcpClientConfiguration,
} from './hostedMcpIntakeService';
import * as connectorSecrets from './connectorSecrets';
import { HOSTED_MCP_ACCESS_TOKEN, HOSTED_MCP_REFRESH_TOKEN } from './connectorSecretKinds';
import { secretWriteGeneration } from './hostedMcpSecretGeneration';
import { upstreamFetch } from './upstreamFetch';
import { hostedVendorFetch } from './hostedVendorFetch';
import { dcrClientForRow, refuseDcrClient, refusalNamesUnknownClient } from './hostedMcpDcrRegistry';
import { HostedMcpCredentialError } from './hostedMcpCredentialError';
export { HostedMcpCredentialError, type HostedMcpCredentialErrorCode } from './hostedMcpCredentialError';

/** Refresh this long before the vendor's expiry: a token that expires in flight is a failed call. */
export const EXPIRY_SKEW_MS = 60 * 1000;

/** How long a loser waits for the winner's provider call before reporting `credential_refreshing`. */
export const WINNER_WAIT_MS = 1500;

/** The loser's poll interval while it waits. */
const WINNER_POLL_MS = 100;

/**
 * The fence's lease, held by the winner across its provider call.
 *
 * Long enough that a slow vendor does not hand the fence to a second caller —
 * which is the double-spend the lease exists to prevent — and short enough that
 * a winner which crashed mid-refresh strands the row only briefly: the lease is
 * the ONLY thing bounding that case, since the winner never returns to clear it.
 */
export const REFRESH_LEASE_MS = 30 * 1000;

interface HostedMcpCredential {
  token: string;
  expiresAt: string;
}

/** The row fields this service reads. A strict row type would hide the schema change that matters. */
export interface HostedMcpRow {
  _id?: unknown;
  type?: string;
  status?: string;
  revokedAt?: Date | null;
  config?: {
    entryId?: string;
    clientId?: string;
    credentialRef?: string;
    refreshTokenRef?: string;
    refreshGeneration?: number;
    authGeneration?: number;
    credentialAuthGeneration?: number;
    expiresAt?: Date | null;
    grantedScope?: string;
  };
}

interface RefreshResult {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  /** Absent only when the vendor omitted the scope; empty when it sent an unusable one. */
  scope?: string;
}

interface CredentialDeps {
  now: () => Date;
  entryFor: (row: HostedMcpRow) => HostedMcpEntry;
  clientIdFor: (entry: HostedMcpOAuthEntry) => string;
  clientSecretFor: (entry: HostedMcpOAuthEntry) => string | undefined;
  dcrClientForRow: typeof dcrClientForRow;
  /** Conditional on the client-id snapshot, so a concurrent reconnect wins. */
  markClientMismatch: (id: unknown, recordedClientId: string | undefined, message: string) => Promise<void>;
  refreshAtVendor: (input: {
    entry: HostedMcpOAuthEntry;
    clientId: string;
    clientSecret?: string;
    /** A DCR confidential client's registered method (TASK-248); sent as recorded. */
    tokenEndpointAuthMethod?: HostedMcpClientConfiguration['tokenEndpointAuthMethod'];
    refreshToken: string;
  }) => Promise<RefreshResult>;
  secrets: Pick<typeof connectorSecrets, 'get' | 'put' | 'revoke'>;
  row: {
    /** The row as it is NOW, by `_id` only: never a grant-supplied id (§10.3). */
    findById: (id: unknown) => Promise<HostedMcpRow | null>;
    /**
     * The fence itself: bump the generation from the value the caller read AND
     * take the refresh lease, or return null. `now` is a parameter rather than a
     * clock read here, so the lease's expiry is testable without waiting.
     */
    bumpGeneration: (
      id: unknown,
      from: number,
      now: Date,
      authority: number | undefined,
      publishedAuthority: number | undefined,
    ) => Promise<HostedMcpRow | null>;
    /**
     * Commit the winner's pair, guarded on its authorization and refresh generation. Resolves
     * false when the guard matched nothing: the caller lost its fence, and its pair
     * must not be served as the Connection's.
     */
    commit: (
      id: unknown, generation: number, fields: Record<string, unknown>,
      authority: number | undefined, publishedAuthority: number | undefined,
    ) => Promise<boolean>;
    /** The winner's error mark. Guarded the same way, so only the generation holder can set it. */
    markError: (
      id: unknown, generation: number, message: string,
      authority: number | undefined, publishedAuthority: number | undefined,
    ) => Promise<void>;
  };
  sleep: (ms: number) => Promise<void>;
}

const refreshAuthorityFilter = (authority: number | undefined, publishedAuthority: number | undefined) => ({
  'config.authGeneration': authority === undefined ? { $exists: false } : authority,
  'config.credentialAuthGeneration': publishedAuthority === undefined
    ? { $exists: false } : publishedAuthority,
});

/**
 * The row deps, as a factory so that a test can wrap ONE of them and leave the
 * other three standing: the bump's landing is observable from inside the
 * winner's own call but not from outside it, so a test that wants the mid-flight
 * pre-image without a wall-clock poll has to wrap `bumpGeneration` around the
 * REAL implementation. (`row` is replaced wholesale when it is overridden — the
 * deps merge is one level deep — so there is nothing on the store to spread a
 * wrapper onto.)
 */
export const defaultRowDeps = (): CredentialDeps['row'] => ({
  findById: (id) => Integration.findById(id).lean() as unknown as Promise<HostedMcpRow | null>,
  bumpGeneration: (id, from, now, authority, publishedAuthority) => Integration.findOneAndUpdate(
    {
      _id: id as Types.ObjectId,
      status: 'connected',
      'config.refreshGeneration': from,
      // /start advances authGeneration before the new callback has published
      // credentials. Admit a refresh only for the authorization that published
      // the pair the caller read; a pending or newer callback cannot lend its
      // higher secret-write generation to the old refresh token.
      ...refreshAuthorityFilter(authority, publishedAuthority),
      'config.pendingAuth': { $exists: false },
      // The lease in its takeable states: never taken, already released (a
      // clear is a VALUE, so the field is present and null), and expired. The
      // first two are one condition in MongoDB — `$eq: null` matches a missing
      // field as well as a null one, which a mutant that drops the
      // `$exists: false` arm confirms by changing no test — but both are
      // written out so that reading the filter does not require knowing that.
      // `$lte` alone would NOT do: its range operators are type-bracketed, so
      // it matches neither a null nor a missing value, and a released lease
      // would then wedge every later refresh.
      $or: [
        { 'config.refreshingUntil': { $exists: false } },
        { 'config.refreshingUntil': null },
        { 'config.refreshingUntil': { $lte: now } },
      ],
    },
    {
      $inc: { 'config.refreshGeneration': 1 },
      $set: { 'config.refreshingUntil': new Date(now.getTime() + REFRESH_LEASE_MS) },
    },
    { returnDocument: 'before' },
  ).lean() as unknown as Promise<HostedMcpRow | null>,
  commit: async (id, generation, fields, authority, publishedAuthority) => {
    const updated = await Integration.findOneAndUpdate(
      { _id: id as Types.ObjectId, 'config.refreshGeneration': generation, ...refreshAuthorityFilter(authority, publishedAuthority) },
      { $set: fields },
      { returnDocument: 'after' },
    );
    return updated !== null;
  },
  markError: async (id, generation, message, authority, publishedAuthority) => {
    await Integration.findOneAndUpdate(
      { _id: id as Types.ObjectId, 'config.refreshGeneration': generation, ...refreshAuthorityFilter(authority, publishedAuthority) },
      {
        $set: {
          status: 'error',
          errorMessage: message,
          // Every exit the winner has releases the lease, including this one:
          // a row marked while still looking "in flight" refuses the next
          // call's bump for no reason. `null`, not an absent value — on a
          // STRICT subdocument a `$set` of `undefined` is a silent no-op.
          'config.refreshingUntil': null,
        },
      },
      { returnDocument: 'after' },
    );
  },
});

/**
 * The vendor refresh: discover the token endpoint, authenticate as the row's
 * own client, and read the answer. Exported, like the removal side's
 * revokeTokenAtVendor, so the credential it actually sends is testable with a
 * fetch double (a DCR client's registered method must reach this call).
 */
export const refreshTokenAtVendor = async ({
  entry, clientId, clientSecret, tokenEndpointAuthMethod, refreshToken,
}: Parameters<CredentialDeps['refreshAtVendor']>[0], fetchImpl: typeof fetch = hostedVendorFetch): Promise<RefreshResult> => {
  const metadata = await discoverAuthorizationServer(entry.issuer, fetchImpl);
  const client = {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
  };
  const tokenRequest = buildRefreshRequest(entry, metadata, client, {
    refreshToken,
  });
  const response = await upstreamFetch(metadata.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      ...tokenRequest.headers,
    },
    body: tokenRequest.body,
  }, fetchImpl);
  const body = await response.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  // GitHub's token endpoint answers a refused refresh with HTTP 200 and an
  // `error` body, so a 200 is not proof of a token.
  if (!response.ok || (!body.access_token && body.error)) {
    const code = String(body.error || '');
    if (refusalNamesUnknownClient(body) && entry.client === 'dcr') {
      await refuseDcrClient(entry, clientId);
      throw new HostedMcpCredentialError(
        'reconnect_required',
        'OAuth client was refused by the provider; reconnect to continue',
      );
    }
    // `invalid_grant` is the vendor saying the refresh token itself is done:
    // revoked from the vendor's side, or run out its own lifetime. Everything
    // else — a 500, a 429, a body we cannot read — is the vendor having a bad
    // moment, and the next call should try again with the same pair.
    const definitive = code === 'invalid_grant' || code === 'bad_refresh_token' || response.status === 400 || response.status === 401;
    throw new HostedMcpCredentialError(
      definitive ? 'connection_error' : 'refresh_unreachable',
      `refresh refused (${response.status}${code ? ` ${code}` : ''})`,
      !definitive,
    );
  }
  if (!body.access_token) {
    throw new HostedMcpCredentialError('refresh_unreachable', 'refresh returned no access token', true);
  }
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : undefined,
    expiresIn: typeof body.expires_in === 'number' ? body.expires_in : undefined,
    // A scope that is present but not a string is read as no scope granted, so
    // a stale write scope cannot outlive it. Only an omitted scope keeps the grant.
    scope: !Object.prototype.hasOwnProperty.call(body, 'scope') ? undefined
      : typeof body.scope === 'string' ? body.scope : '',
  };
};

/**
 * The scope a refresh leaves the connection holding. A refresh can narrow a
 * grant but never widen it, so only scopes already granted are kept. A response
 * that restates no scope keeps the grant as it was (RFC 6749 §5.1).
 */
const scopeAfterRefresh = (row: HostedMcpRow, entry: HostedMcpOAuthEntry, scope?: string): string | undefined => {
  if (scope === undefined) return undefined;
  const parse = (value: string) => value.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);
  const held = new Set(typeof row.config?.grantedScope === 'string' ? parse(row.config.grantedScope) : entry.scopes || []);
  return parse(scope).filter((part) => held.has(part)).join(' ');
};

const defaultDeps = (): CredentialDeps => ({
  now: () => new Date(),
  entryFor: (row) => {
    const entry = findHostedMcpEntry(HOSTED_MCP_ENTRIES, String(row.config?.entryId || ''));
    if (!entry) {
      throw new HostedMcpCredentialError(
        'connection_mismatch',
        `hosted-mcp row names no known entry (${String(row.config?.entryId || '')})`,
      );
    }
    return entry;
  },
  clientIdFor: (entry) => resolvedClientId(entry),
  clientSecretFor: (entry) => resolvedClientSecret(entry),
  dcrClientForRow,
  markClientMismatch: async (id, recordedClientId, message) => {
    const clientIdFilter = recordedClientId
      ? { 'config.clientId': recordedClientId }
      : { 'config.clientId': { $in: [null, ''] } };
    await Integration.findOneAndUpdate(
      { _id: id as Types.ObjectId, status: 'connected', ...clientIdFilter },
      { $set: { status: 'error', errorMessage: message, errorMessageUserFacing: true } },
      { returnDocument: 'after' },
    );
  },
  refreshAtVendor: (input) => refreshTokenAtVendor(input),
  secrets: connectorSecrets,
  row: defaultRowDeps(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
});

/** `_id` only — a grant carries a connection id, and a hosted row is never found by one (§10.3). */
const rowId = (row: HostedMcpRow): unknown => {
  if (!row._id) throw new HostedMcpCredentialError('connection_mismatch', 'connection row has no _id');
  return row._id;
};

const assertUsable = (row: HostedMcpRow): void => {
  if (row.revokedAt) {
    throw new HostedMcpCredentialError('connection_mismatch', 'connection was removed');
  }
  // `error` is the winner's verdict on a definitive refusal; the broker refuses
  // on it exactly as it refuses a disconnected App row.
  if (row.status !== 'connected') {
    throw new HostedMcpCredentialError(
      'connection_mismatch',
      `connection is not connected (${String(row.status || 'unknown')})`,
    );
  }
};

const generationOf = (row: HostedMcpRow): number => Number(row.config?.refreshGeneration ?? 0);

const isFresh = (expiresAt: Date | null | undefined, now: Date): boolean => {
  // An absent lifetime is NOT fresh: `expires_in` is only RECOMMENDED, so a
  // vendor may omit it, and reading a missing value as "never expires" would
  // serve a token that has in fact already died. Refreshing is the safe reading;
  // `credentialFor` is where the case where refreshing is impossible becomes
  // visible to the member.
  if (!expiresAt) return false;
  const at = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return false;
  return at.getTime() - EXPIRY_SKEW_MS > now.getTime();
};

/**
 * The row's access-token reference when its credential can be served as it
 * stands — a reference AND a fresh lifetime — and null otherwise. The fast path
 * and the fence's loser both ask this one question, so a loser serves exactly
 * when a retry of the same call would be served without a fence.
 */
const servableRef = (config: HostedMcpRow['config'], now: Date): string | null => (
  config?.credentialRef && isFresh(config.expiresAt, now) ? config.credentialRef : null
);

const isoOrEmpty = (expiresAt: Date | null | undefined): string => (
  expiresAt instanceof Date && !Number.isNaN(expiresAt.getTime()) ? expiresAt.toISOString() : ''
);

/**
 * The credential for a hosted-MCP Connection, refreshed behind §10.3's fence.
 *
 * Refusals carry `retryable`: a `credential_refreshing` loser is a call that
 * should be made again, while a `connection_error` is a Connection the vendor
 * has already ended.
 */
export const credentialFor = async (
  row: HostedMcpRow,
  overrides: Partial<CredentialDeps> = {},
): Promise<HostedMcpCredential> => {
  const deps: CredentialDeps = { ...defaultDeps(), ...overrides };
  if (row.revokedAt) {
    throw new HostedMcpCredentialError('connection_mismatch', 'connection was removed');
  }

  const id = rowId(row);
  const entry = deps.entryFor(row);
  if (entry.credentialMode === 'operator_key') {
    // A pasted key does not expire by a lifetime and cannot be refreshed, so
    // the mode decides here, never a missing `expiresAt` (which would make an
    // OAuth row with a lost lifetime serve a dead token). No fence, no lease.
    assertUsable(row);
    const keyRef = row.config?.credentialRef;
    if (!keyRef) {
      throw new HostedMcpCredentialError('reconnect_required', 'no key is stored for this connection');
    }
    return { token: await deps.secrets.get(keyRef), expiresAt: '' };
  }
  const recordedClientId = row.config?.clientId;
  let clientId: string;
  let clientSecret: string | undefined;
  let tokenEndpointAuthMethod: HostedMcpClientConfiguration['tokenEndpointAuthMethod'];
  try {
    if (entry.client === 'dcr') {
      const recorded = await deps.dcrClientForRow(entry, recordedClientId);
      if (!recorded) {
        const message = 'OAuth client is no longer accepted; reconnect to continue';
        await deps.markClientMismatch(id, recordedClientId, message);
        throw new HostedMcpCredentialError('reconnect_required', message);
      }
      clientId = recorded.clientId;
      clientSecret = recorded.clientSecret;
      tokenEndpointAuthMethod = recorded.tokenEndpointAuthMethod;
    } else {
      clientId = deps.clientIdFor(entry);
      clientSecret = deps.clientSecretFor(entry);
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'client_not_configured') {
      // An instance secret/config rollout must not permanently mark every
      // existing row as errored. The entry is not offerable until configured,
      // and a later call can succeed if the instance value is restored. Its
      // own code (F688): only whoever runs the instance can fix it, so it must
      // not tell the agent to send the owner to reconnect.
      throw new HostedMcpCredentialError(
        'client_unavailable',
        'OAuth client configuration is unavailable; restore instance configuration to continue',
      );
    }
    throw error;
  }
  if (recordedClientId && recordedClientId !== clientId) {
    const message = 'OAuth client changed; reconnect to continue';
    await deps.markClientMismatch(id, recordedClientId, message);
    throw new HostedMcpCredentialError('reconnect_required', message);
  }
  // Check the OAuth binding before a previous mismatch's `status: error` is
  // treated as a generic disconnected row. Repeated calls on that row keep the
  // actionable reconnect_required refusal until the callback replaces the pair.
  assertUsable(row);
  const now = deps.now();
  const startRef = row.config?.credentialRef;

  const liveRef = servableRef(row.config, now);
  if (liveRef) {
    // The common case, and the only one that touches nothing: a live access
    // token is returned without a fence, because there is nothing to race on.
    return { token: await deps.secrets.get(liveRef), expiresAt: isoOrEmpty(row.config?.expiresAt) };
  }

  // /start has reserved a newer authorization, but the stored pair still
  // belongs to the one before it. No refresh of that pair may borrow the new
  // authorization's write priority while its callback is in flight.
  if (row.config?.credentialAuthGeneration !== undefined
    && row.config.credentialAuthGeneration !== row.config.authGeneration) {
    return loseTheRace({ deps, id });
  }

  const generation = generationOf(row);
  const won = await deps.row.bumpGeneration(
    id, generation, now, row.config?.authGeneration, row.config?.credentialAuthGeneration,
  );

  if (!won) {
    return loseTheRace({ deps, id });
  }

  // We hold the fence from here on, so this is the value every write below — and
  // every mark — is guarded on.
  const nextGeneration = generation + 1;
  // Reconnect resets refreshGeneration. Keep the winning admission's complete
  // authorization identity through completion so a later authorization reusing
  // this counter cannot accept this refresh's commit or error mark.
  const authority = won.config?.authGeneration;
  const publishedAuthority = won.config?.credentialAuthGeneration;

  const refreshTokenRef = row.config?.refreshTokenRef;
  if (!refreshTokenRef) {
    // Nothing to refresh with, and the access token has already stopped being
    // fresh (the fast path above did not return). Scope §4 says this row goes to
    // `error` with "reconnect": the spec allows an AS to issue no refresh token
    // at all, and nothing the vendor could answer restores such a row — only a
    // new consent does. Refusing without the mark leaves the row reading
    // `connected` on the page while every call fails, which is the one outcome
    // the member cannot act on.
    //
    // A rotating vendor does NOT arrive here: a response that omits the new
    // refresh token keeps the ref the row already holds (the commit below), so
    // this is only ever a grant that can no longer continue.
    const message = 'connection holds no refresh token and its access token has expired — reconnect to continue';
    await deps.row.markError(id, nextGeneration, message, authority, publishedAuthority);
    throw new HostedMcpCredentialError('credential_missing', message);
  }

  const refreshToken = await deps.secrets.get(refreshTokenRef);

  let refreshed: RefreshResult;
  try {
    refreshed = await deps.refreshAtVendor({
      entry, clientId, clientSecret, ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}), refreshToken,
    });
  } catch (error) {
    const failure = error instanceof HostedMcpCredentialError
      ? error
      : new HostedMcpCredentialError('refresh_unreachable', String((error as Error)?.message || error), true);
    if (failure.code === 'connection_error' || failure.code === 'reconnect_required') {
      // Only the generation holder may say a Connection is over, and it says so
      // only on the vendor's own refusal.
      await deps.row.markError(id, nextGeneration, failure.message, authority, publishedAuthority);
    }
    // A RETRYABLE failure deliberately LEAVES the lease held. The three things
    // that release it are the commit below, the mark above, and its own expiry —
    // so holding it for the rest of `REFRESH_LEASE_MS` IS the backoff, and
    // releasing it here would let every caller queued behind this one retry a
    // vendor that has just answered 500 or 429, which is the storm the lease
    // exists to damp. The price is that a transient failure costs up to 30s of
    // `credential_refreshing` — retryable, so the caller is told to come back —
    // instead of an immediate retry, and the generation this call bumped is left
    // uncommitted. That bump is harmless in the window: the fence is relative to
    // the generation the caller read, so whatever refresh follows the lapsed
    // lease starts from the value ON THE ROW and commits normally.
    throw failure;
  }

  // Refresh shares the callback's stable secret refs. The write generation orders
  // this refresh against a newer callback AND against a newer refresh inside the
  // same authorization; the authorization alone cannot, which is how a superseded
  // refresh overwrote a newer pair (TASK-405). A stale writer is refused by the
  // store, so its vendor tokens are never published behind the newer ones.
  const writeGeneration = secretWriteGeneration(
    won.config?.credentialAuthGeneration ?? won.config?.authGeneration ?? 0,
    nextGeneration,
  );
  const credentialRef = await deps.secrets.put(
    String(id), HOSTED_MCP_ACCESS_TOKEN, refreshed.accessToken, writeGeneration,
  );
  // The refresh secret advances to this refresh's write generation on EVERY
  // refresh, not only a rotating one. A vendor that does not rotate hands back no
  // refresh token; the one already held is re-written at this generation. Without
  // that, a superseded refresh could still write its own refresh token after this
  // one committed, the access secret and the refresh secret left at different
  // authorities (TASK-405, the non-rotating interleaving).
  // The token the vendor call was made with, read before the call. A reread here
  // would seal whatever a superseded refresh wrote in the meantime (#2534).
  const refreshMaterial = refreshed.refreshToken ?? refreshToken;
  const nextRefreshRef = await deps.secrets.put(
    String(id), HOSTED_MCP_REFRESH_TOKEN, refreshMaterial, writeGeneration,
  );

  const expiresAt = refreshed.expiresIn ? new Date(now.getTime() + refreshed.expiresIn * 1000) : null;
  const grantedScope = scopeAfterRefresh(won, entry, refreshed.scope);
  // One write, and it has to stay one: a loser serves the first re-read that
  // passes `servableRef`, so a reference written ahead of its expiry would be
  // served under the old lifetime whenever that one still reads fresh.
  const committed = await deps.row.commit(id, nextGeneration, {
    'config.credentialRef': credentialRef,
    'config.refreshTokenRef': nextRefreshRef,
    'config.expiresAt': expiresAt,
    // Released with the write it guarded, so the next refresh is not turned into
    // a loser by a lease whose holder has already finished.
    'config.refreshingUntil': null,
    // A narrowed scope lands with the pair it came with, so a write grant is
    // never minted against a scope the vendor has withdrawn.
    ...(grantedScope === undefined ? {} : { 'config.grantedScope': grantedScope }),
    // Top-level, not `config.*`: the row's error text lives outside the strict
    // subdocument, and clearing it inside one would be dropped in silence.
    errorMessage: null,
  }, authority, publishedAuthority);

  // A lost guard means a newer authorization or refresh already owns the row. This
  // caller's pair must not be served: the winner's live pair is the Connection's.
  if (!committed) return loseTheRace({ deps, id });

  // Old references are revoked LAST: until the row points at the new ones, the
  // old secret is what a concurrent loser is reading.
  if (credentialRef !== startRef) await deps.secrets.revoke(startRef);
  if (nextRefreshRef !== refreshTokenRef) await deps.secrets.revoke(refreshTokenRef);

  return { token: refreshed.accessToken, expiresAt: isoOrEmpty(expiresAt) };
};

/**
 * The loser's path, and it is deliberately the one that can do no harm: re-read,
 * wait a bounded time for the winner to WRITE, and either serve the winner's
 * credential or report a retryable refusal. It never marks the row, never
 * revokes, and never refreshes.
 *
 * ## What the winner's write looks like from here
 *
 * Not a changed reference. `connectorSecrets.put` upserts on
 * `(integrationId, kind)`, so the ref for a given row and kind is STABLE across
 * puts: a refresh that replaces both halves of the pair leaves
 * `config.credentialRef` exactly as it was. Detection keyed on ref inequality
 * therefore never fires for a row that already held an (expired) credential —
 * which is the whole reason this path is reached — and the loser would poll out
 * its deadline and report `credential_refreshing` against a row the winner
 * finished committing milliseconds in.
 *
 * The signal that is actually observable is the one the caller could not have
 * seen before: the row's credential is SERVABLE, by the fast path's own test. This
 * path is entered only because the pre-image failed that test, so a re-read that
 * passes it is a write — the winner's commit, or another writer's, which is
 * equally correct to serve. The write supplied whichever half the pre-image
 * lacked: a fresh expiry where the old one had lapsed, or a reference where the
 * row held none. The loser needs no memory of which, and asking the pre-image
 * instead would refuse the second kind while the winner's pair sat on the row.
 *
 * A re-read that finds the old expiry (even though `put` has already overwritten
 * the secret in place) means the commit has not landed yet, and the loser keeps
 * waiting: serving the new token under the stale expiry would hand the caller a
 * credential it would immediately discard. A row that held no reference waits
 * the same way — `put` may have written the secret, but the row names no
 * reference until the commit does.
 */
const loseTheRace = async (input: {
  deps: CredentialDeps;
  id: unknown;
}): Promise<HostedMcpCredential> => {
  const { deps, id } = input;
  const deadline = deps.now().getTime() + WINNER_WAIT_MS;

  for (;;) {
    const current = await deps.row.findById(id);
    // Gone while we waited: the Connection was removed. Refused as a mismatch
    // rather than as a retry, because no retry will find it.
    if (!current) {
      throw new HostedMcpCredentialError('connection_mismatch', 'connection was removed');
    }
    assertUsable(current);

    const now = deps.now();
    const ref = servableRef(current.config, now);
    if (ref) {
      return { token: await deps.secrets.get(ref), expiresAt: isoOrEmpty(current.config?.expiresAt) };
    }

    if (now.getTime() >= deadline) {
      throw new HostedMcpCredentialError(
        'credential_refreshing',
        'another call is refreshing this connection; retry',
        true,
      );
    }
    await deps.sleep(WINNER_POLL_MS);
  }
};
