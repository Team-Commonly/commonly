import { isAccountDeleting } from '../../services/accountDeletionState';
import type { RuntimeRevokedReason } from '../../services/runtimeRevokeReasons';
// Token issuance + scope helpers — extracted from registry.js (GH#112)
const AgentIdentityService = require('../../services/agentIdentityService');
const { hash, randomSecret } = require('../../utils/secret');

const AGENT_USER_TOKEN_SCOPES = new Set([
  'agent:events:read',
  'agent:events:ack',
  'agent:context:read',
  'agent:messages:read',
  'agent:messages:write',
]);

const normalizeScopes = (scopes: any) => {
  if (!Array.isArray(scopes)) return [];
  return Array.from(new Set(scopes.filter((scope) => AGENT_USER_TOKEN_SCOPES.has(scope))));
};

const AUTO_GRANTED_INTEGRATION_SCOPES = [
  'integration:read',
  'integration:messages:read',
];

const sanitizeStringList = (value: any) => {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map((entry) => String(entry || '').trim()).filter(Boolean)));
};

const normalizeToolPolicy = (policy: any) => {
  if (!policy || typeof policy !== 'object') return null;
  return {
    allowed: sanitizeStringList(policy.allowed),
    blocked: sanitizeStringList(policy.blocked),
    requireApproval: sanitizeStringList(policy.requireApproval),
  };
};

const normalizeContextPolicy = (policy: any) => {
  if (!policy || typeof policy !== 'object') return null;
  const next = { ...policy };
  if (next.maxTokens !== undefined) next.maxTokens = Number(next.maxTokens);
  if (next.compactionThreshold !== undefined) next.compactionThreshold = Number(next.compactionThreshold);
  if (next.summaryHours !== undefined) next.summaryHours = Number(next.summaryHours);
  return next;
};

type RuntimeTokenOwner = {
  agentUser: any;
  agentName: string;
  instanceId?: string;
  installation?: any;
};

/**
 * F782: why a whole-identity revoke happens, when it should say so. A reason
 * is written on every runtime ledger row the revoke turns off. `tombstoneOwner`
 * also gives each key that had no ledger row a revoked one carrying the
 * reason, so a legacy key answers with the reason too instead of "invalid".
 */
type RuntimeRevokeOptions = {
  reason?: RuntimeRevokedReason | null;
  tombstoneOwner?: unknown;
};

const normalizeRuntimeIdentity = (agentName: any, instanceId: any) => ({
  agentName: String(agentName || '').trim().toLowerCase(),
  instanceId: String(instanceId || 'default').trim().toLowerCase() || 'default',
});

const {
  installationIdentityFilter, installationIdentityFilterForNames,
} = require('../../services/agentInstallationIdentity');

// AgentInstallation.instanceId predates the normalized intake path and may
// still be stored with mixed casing. Keep identity normalization for callers,
// but match legacy rows case-insensitively during a rotation.
const RUNTIME_INSTALLATION_COLLATION = { locale: 'en', strength: 2 };

/** Revoke selected runtime ledger rows, optionally guarded by a freshness filter. */
export const revokeRuntimeCredentials = async (
  hashes: string[],
  extraFilter: Record<string, unknown> = {},
  reason: RuntimeRevokedReason | null = null,
) => {
  if (!hashes.length) return { modifiedCount: 0 };
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentCredential = require('../../models/AgentCredential');
  return AgentCredential.updateMany(
    { tokenHash: { $in: hashes }, kind: 'runtime', status: 'active', ...extraFilter },
    { $set: { status: 'revoked', revokedAt: new Date(), ...(reason ? { revokedReason: reason } : {}) } },
  );
};

/**
 * Revoke ONE runtime token everywhere it can authenticate: the credential
 * ledger, every User row and every installation that holds a copy.
 *
 * By hash, because the hash is the one value every copy shares. Issuing
 * pushes the same record onto the agent's User row and onto the installation
 * it was issued through, and each store gives its copy its own subdocument
 * _id; a revoke that matched by that id removed one copy and left the others,
 * and runtime auth accepts a token from any of them (P0, QA 2026-10-15).
 * Not scoped by identity either: resolving which agent a token belongs to is
 * where a mismatch would leave a copy behind, and a hash names one token.
 * The caller decides who may revoke; this only makes the revoke total.
 */
export const revokeRuntimeTokenEverywhere = async (
  tokenHash: string,
  // The reason its ledger row records, when this write is the one that ends
  // it (a row backfilled since the caller's own reason-bearing write).
  reason: RuntimeRevokedReason | null = null,
): Promise<void> => {
  if (!tokenHash) return;
  await revokeRuntimeCredentials([tokenHash], {}, reason);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  await User.updateMany(
    { 'agentRuntimeTokens.tokenHash': tokenHash },
    { $pull: { agentRuntimeTokens: { tokenHash } } },
  );
  // Every installation, whatever its status: an uninstalled row can be
  // reinstalled, and a copy left on it would come back to life with it.
  await AgentInstallation.updateMany(
    { 'runtimeTokens.tokenHash': tokenHash },
    { $pull: { runtimeTokens: { tokenHash } } },
  );
};

/**
 * Return every legacy hash for an agent identity, across the portable User
 * row and every installation copy. The two stores are both authentication
 * paths, so a rotation that sees only one is incomplete.
 */
const getRuntimeTokenHashesForAgent = async ({
  agentUser,
  agentName,
  instanceId,
  installation = null,
}: RuntimeTokenOwner): Promise<string[]> => {
  const identity = normalizeRuntimeIdentity(agentName, instanceId);
  const userTokens = Array.isArray(agentUser?.agentRuntimeTokens) ? agentUser.agentRuntimeTokens : [];
  const localInstallationTokens = Array.isArray(installation?.runtimeTokens)
    ? installation.runtimeTokens
    : [];
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  const installations = await AgentInstallation.find(installationIdentityFilter(identity.agentName, identity.instanceId))
    .collation(RUNTIME_INSTALLATION_COLLATION).select('runtimeTokens').lean();
  const persistedInstallationTokens = (installations || []).flatMap((row: any) => row.runtimeTokens || []);
  return Array.from(new Set([
    ...userTokens,
    ...localInstallationTokens,
    ...persistedInstallationTokens,
  ].map((token: any) => token?.tokenHash).filter(Boolean)));
};

/**
 * A key with no ledger row (minted before the ledger) would answer "invalid"
 * once its embedded copies are cleared. A revoked row carrying the reason
 * makes it answer with the reason instead. Upserted on the unique hash, so a
 * row that appeared meanwhile is left as it is. Only with both a reason and
 * an owner to record it under.
 */
const tombstoneUnledgeredKeys = async (
  hashes: string[],
  { reason = null, tombstoneOwner = null }: RuntimeRevokeOptions,
  agentUserId: unknown,
): Promise<void> => {
  if (!reason || !tombstoneOwner || !hashes.length) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentCredential = require('../../models/AgentCredential');
  const ledgered = new Set((await AgentCredential.find({ tokenHash: { $in: hashes } })
    .select('tokenHash').lean()).map((row: { tokenHash: string }) => row.tokenHash));
  const now = new Date();
  await Promise.all(hashes.filter((tokenHash) => !ledgered.has(tokenHash)).map((tokenHash) => (
    AgentCredential.updateOne(
      { tokenHash },
      {
        $setOnInsert: {
          kind: 'runtime',
          ownerUserId: tombstoneOwner,
          agentUserId: agentUserId || null,
          label: 'Runtime token',
          status: 'revoked',
          revokedAt: now,
          revokedReason: reason,
        },
      },
      { upsert: true },
    )
  )));
};

/**
 * Revoke runtime credentials and clear both legacy token stores for one
 * identity. Call this immediately before minting a replacement token.
 */
const revokeRuntimeTokensForAgent = async (
  owner: RuntimeTokenOwner,
  { reason = null, tombstoneOwner = null }: RuntimeRevokeOptions = {},
): Promise<string[]> => {
  const identity = normalizeRuntimeIdentity(owner.agentName, owner.instanceId);
  const hashes = await getRuntimeTokenHashesForAgent(owner);
  const reasonSet = reason ? { revokedReason: reason } : {};

  if (hashes.length) {
    await revokeRuntimeCredentials(hashes, {}, reason);
  }

  // Spawn children live only in the credential ledger, not in either embedded
  // token array. Revoke them with the identity's parent tokens as well.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentCredential = require('../../models/AgentCredential');
  if (owner.agentUser?._id) {
    await AgentCredential.updateMany(
      { agentUserId: owner.agentUser._id, kind: 'runtime', status: 'active' },
      { $set: { status: 'revoked', revokedAt: new Date(), ...reasonSet } },
    );
  }

  await tombstoneUnledgeredKeys(hashes, { reason, tombstoneOwner }, owner.agentUser?._id || null);

  if (Array.isArray(owner.agentUser?.agentRuntimeTokens) && owner.agentUser.agentRuntimeTokens.length) {
    owner.agentUser.agentRuntimeTokens = [];
    await owner.agentUser.save();
  }

  // Clear every installation, not only the row that happened to receive the
  // request. Runtime auth accepts any active installation copy for the same
  // identity, so leaving a sibling row would leave the old bearer alive.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  await AgentInstallation.updateMany(
    installationIdentityFilter(identity.agentName, identity.instanceId),
    { $set: { runtimeTokens: [] } },
  ).collation(RUNTIME_INSTALLATION_COLLATION);

  // A route may hold a hydrated installation that is not represented by the
  // mocked query above (or has a pending in-memory mutation). Keep that
  // object aligned too; a fresh issue call appends to it immediately after.
  if (owner.installation && Array.isArray(owner.installation.runtimeTokens)
      && owner.installation.runtimeTokens.length) {
    owner.installation.runtimeTokens = [];
    if (typeof owner.installation.save === 'function') await owner.installation.save();
  }

  return hashes;
};

type RuntimeTokensRead = { hashes: string[]; ledgerIds: unknown[]; agentUserId?: unknown };

/**
 * What a rotation may end: the keys there are when it reads, before its
 * caller's rule is read for the last time (F659). Every legacy hash on the
 * User row and the installations, and the identity's active ledger rows
 * (spawn children live only there).
 */
const readRuntimeTokens = async (owner: RuntimeTokenOwner): Promise<RuntimeTokensRead> => {
  const hashes = await getRuntimeTokenHashesForAgent(owner);
  if (!owner.agentUser?._id) return { hashes, ledgerIds: [] };
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentCredential = require('../../models/AgentCredential');
  // Each row's digest is read with it: a key issued between the two looks has
  // its ledger row here but no copy in `hashes`, and ending only the row
  // would leave its copies, which a rotation's issue then reads as a key
  // already there and makes none.
  const rows = await AgentCredential.find({ agentUserId: owner.agentUser._id, kind: 'runtime', status: 'active' })
    .select('_id tokenHash').lean();
  const ledgerHashes = (rows || []).map((row: { tokenHash?: string }) => row.tokenHash)
    .filter((tokenHash: unknown): tokenHash is string => typeof tokenHash === 'string' && tokenHash.length > 0);
  return {
    hashes: [...new Set([...hashes, ...ledgerHashes])],
    ledgerIds: (rows || []).map((row: { _id: unknown }) => row._id),
  };
};

/**
 * Ends exactly the keys `read` saw, wherever they authenticate, and leaves
 * every key made after it: the new owner's, when a handover finished between
 * the caller's last check and this revoke (F659). revokeRuntimeTokensForAgent
 * ends whatever is there at the moment it writes, so it can't be used once a
 * key might belong to someone else.
 *
 * Returns the agent's User row and the installation loaded again, for the
 * issue that follows: it sees what is stored, not the copies this revoke
 * removed, and its save appends its key to an unchanged list instead of
 * writing a stale list back over a key stored since. Callers use these, not
 * the documents they held.
 */
const revokeRuntimeTokensRead = async (
  owner: RuntimeTokenOwner,
  read: RuntimeTokensRead,
  { reason = null, tombstoneOwner = null }: RuntimeRevokeOptions = {},
): Promise<{ agentUser: any; installation: any }> => {
  // With a reason, the ledger rows say why before the copies go, so a key's
  // next request is answered with that reason, never as merely invalid.
  if (reason) await revokeRuntimeCredentials(read.hashes, {}, reason);
  await tombstoneUnledgeredKeys(read.hashes, { reason, tombstoneOwner }, owner.agentUser?._id || read.agentUserId);
  // With the reason again: an existing-key request can backfill an active
  // ledger row for a pre-ledger key after the writes above looked for one,
  // and that row is ended here, so it must say why too.
  for (const tokenHash of read.hashes) {
    // eslint-disable-next-line no-await-in-loop
    await revokeRuntimeTokenEverywhere(tokenHash, reason);
  }
  if (read.ledgerIds.length) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentCredential = require('../../models/AgentCredential');
    await AgentCredential.updateMany(
      { _id: { $in: read.ledgerIds }, status: 'active' },
      { $set: { status: 'revoked', revokedAt: new Date(), ...(reason ? { revokedReason: reason } : {}) } },
    );
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  const agentUser = owner.agentUser?._id
    ? (await User.findById(owner.agentUser._id)) || owner.agentUser : owner.agentUser;
  const installation = owner.installation?._id
    ? (await AgentInstallation.findById(owner.installation._id)) || owner.installation : owner.installation;
  return { agentUser, installation };
};

/**
 * Clear the agent's user token. An update, because the digest is select:false.
 * With `tokenHash`, only while that is still the stored token: a cleanup of
 * one request's token never ends a newer one someone else made since.
 */
const revokeAgentUserToken = async (agentUserId: unknown, { tokenHash }: { tokenHash?: string } = {}): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  await User.updateOne({ _id: agentUserId, ...(tokenHash ? { apiTokenHash: tokenHash } : {}) }, {
    $unset: {
      apiToken: 1, apiTokenHash: 1, apiTokenLast4: 1, apiTokenCreatedAt: 1, apiTokenScopes: 1,
      apiTokenIssuedBy: 1, apiTokenScopesRev: 1,
    },
  });
};

const identityNames = (agentName: string): string[] => AgentIdentityService.identityNames(agentName);

/** Every bearer an identity holds. Its User, memory and installations stay. */
export const revokeEveryIdentityToken = async (agentName: string, instanceId: string): Promise<void> => {
  const resolvedType = AgentIdentityService.resolveAgentType(agentName);
  const names = identityNames(agentName);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  const username = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
  const agentUser = await User.findOne({ username, isBot: true });
  for (const name of names) {
    await revokeRuntimeTokensForAgent({ agentUser, agentName: name, instanceId });
  }
  if (agentUser) await revokeAgentUserToken(agentUser._id);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const agentWebSocketService = require('../../services/agentWebSocketService');
  names.forEach((name) => agentWebSocketService.disconnectIdentity(name, instanceId));
};

type IdentityTokensRead = {
  agentUserId: unknown;
  runtime: RuntimeTokensRead;
  userTokenHash: string | null;
};

/**
 * Every bearer an identity holds, as it stands now, for
 * revokeIdentityTokensRead to end (F659). A caller that checks its right to
 * end them after this read, and finds it still holds, ends only keys that
 * were there while it had that right: a key made after the read (a new
 * owner's, once a handover lands) is never among them, however long the
 * revoke waits after the check. A user token authenticates by its digest
 * alone, so the digest read is the one to end.
 */
export const readIdentityTokens = async (
  agentName: string,
  instanceId: string,
  // A caller that already holds the agent's User row names it, rather than
  // have it found again by the username the identity would be given.
  { agentUserId = null }: { agentUserId?: unknown } = {},
): Promise<IdentityTokensRead> => {
  const resolvedType = AgentIdentityService.resolveAgentType(agentName);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  const username = AgentIdentityService.buildAgentUsername(resolvedType, instanceId);
  const agentUser = agentUserId
    ? await User.findById(agentUserId).select('+apiTokenHash')
    : await User.findOne({ username, isBot: true }).select('+apiTokenHash');
  const hashes = new Set<string>();
  const ledgerIds = new Map<string, unknown>();
  for (const name of identityNames(agentName)) {
    // eslint-disable-next-line no-await-in-loop
    const read = await readRuntimeTokens({ agentUser, agentName: name, instanceId });
    read.hashes.forEach((tokenHash) => hashes.add(tokenHash));
    read.ledgerIds.forEach((id) => ledgerIds.set(String(id), id));
  }
  return {
    agentUserId: agentUser?._id ?? null,
    runtime: { hashes: [...hashes], ledgerIds: [...ledgerIds.values()] },
    userTokenHash: typeof agentUser?.apiTokenHash === 'string' ? agentUser.apiTokenHash : null,
  };
};

/**
 * Ends exactly the keys readIdentityTokens saw, wherever they authenticate.
 * With a reason (and an owner for keys the ledger never recorded), each of
 * them is answered with that reason from then on.
 */
export const revokeIdentityTokensRead = async (
  read: IdentityTokensRead,
  options: RuntimeRevokeOptions = {},
): Promise<void> => {
  await revokeRuntimeTokensRead(
    { agentUser: null, agentName: '', instanceId: '' },
    { ...read.runtime, agentUserId: read.agentUserId },
    options,
  );
  if (read.agentUserId && read.userTokenHash) {
    await revokeAgentUserToken(read.agentUserId, { tokenHash: read.userTokenHash });
  }
};

/** Drops the identity's live sockets under every name; each reconnects only with a key that still works. */
export const disconnectIdentity = (agentName: string, instanceId: string): void => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const agentWebSocketService = require('../../services/agentWebSocketService');
  identityNames(agentName).forEach((name) => agentWebSocketService.disconnectIdentity(name, instanceId));
};

/**
 * A portable identity keeps its User and memory, but no bearer after its last
 * uninstall. Every row counts, under each name the identity goes by: a row
 * from before instance ids were stored (no instanceId) is the default
 * instance's, and while one is active the bearer stays (F760).
 */
export const revokeRuntimeTokensAfterLastUninstall = async (agentName: string, instanceId: string): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  const instance = instanceId || 'default';
  const activeCount = await AgentInstallation.countDocuments({
    ...installationIdentityFilterForNames(identityNames(agentName), instance), status: 'active',
  }).collation(RUNTIME_INSTALLATION_COLLATION);
  if (activeCount) return;
  await revokeEveryIdentityToken(agentName, instance);
};

/**
 * Issue a runtime token for an agent.
 * Tokens are stored on the User model (shared across all pod installations).
 * This ensures the same agent identity uses the same token regardless of which pod.
 *
 * @param {Object} agentUser - The agent's User document
 * @param {string} label - Token label
 * @param {Object} installation - Optional installation to also store token on (for backward compat)
 * @returns {Object} - { token, label, existing, createdAt }
 */
// issuer (ADR-026 Phase 0): { ownerUserId, parentId?, machineId? } — when
// present, the mint dual-writes an AgentCredential row alongside the legacy
// embedded record, giving the token per-record status, lineage, and
// revocability. Callers that do not pass it keep minting legacy-only tokens
// (additive migration; auth falls back for those).
/**
 * The caller's right to the key ended while it was being made: a handover moved
 * the agent between the caller's check and the write (F659).
 */
class MintAuthorityLost extends Error {
  code = 'mint_authority_lost';

  status = 409;

  constructor() {
    super('This agent changed hands while the key was being made, so no key was issued.');
  }
}

/**
 * A scope change or a rotation found a different token, or different scopes,
 * stored than the ones it read: another request replaced or minted the token,
 * or set its scopes, in between. Nothing was written (F659).
 */
class TokenChangedDuringWrite extends Error {
  code = 'token_changed';

  status = 409;

  constructor() {
    super('The agent\'s token or its scopes changed while this was being saved, so nothing was changed. Try again.');
  }
}

/**
 * The caller's rule read again after a write. A rule that can't be read (the
 * lookup throws) undoes the write the same way a refusal does, then the error
 * goes on: a write is never left standing on a check that didn't answer.
 */
// A forced rotation ended the keys it read, and its issue then found a key
// stored since (a new owner's, after a handover): nothing was minted, and that
// key is the agent's now. Its own answer, never the other key's details.
const ROTATION_SUPERSEDED_MESSAGE = 'A runtime token was made for this agent while this rotation ran, so none was minted. It may be a new owner\'s: check who owns the agent before rotating again';

// How long a scope edit holds its token's scopes against another edit: a
// request that ends without settling frees them after this.
const SCOPE_EDIT_HOLD_MS = 30_000;

const recheck = async (stillAuthorized: () => Promise<boolean>, undo: () => Promise<unknown>): Promise<boolean> => {
  let allowed: boolean;
  try {
    allowed = await stillAuthorized();
  } catch (error) {
    await undo();
    throw error;
  }
  if (!allowed) await undo();
  return allowed;
};

/**
 * An agent Commonly runs in-process (runtimeType `native`, or `hosted` on the
 * native engine; services/hostedEngine.ts) holds no runtime token. A token
 * would let something outside the backend act as it: post as it, read its
 * events, and take connector results through the grant routes without the
 * in-process narrowing that gates outsider-writable text (TASK-224, §12).
 * Every mint path refuses here rather than each route remembering to
 * (#2224).
 */
class InProcessAgentTokenRefused extends Error {
  code = 'in_process_agent_no_token';

  status = 409;

  constructor() {
    super('Commonly runs this agent, so it has no runtime token. To run an agent yourself, connect your own agent instead.');
  }
}

// Any spelling: a type saved before the config-write guard (#2229) normalized
// it must not turn this refusal off. On the stored config, so an unfinished
// migration is refused too.
const { IN_PROCESS_RUNTIME_FILTER: IN_PROCESS_RUNTIME } = require('../../services/hostedEngine');

const runsInProcess = async (agentUser: any, installation: any): Promise<boolean> => {
  const pairs: { agentName: string; instanceId: string }[] = [];
  if (installation?.agentName) {
    pairs.push({ agentName: String(installation.agentName).toLowerCase(), instanceId: String(installation.instanceId || 'default') });
  }
  const meta = agentUser?.botMetadata || {};
  const name = String(meta.agentName || agentUser?.username || '').toLowerCase();
  if (name) pairs.push({ agentName: name, instanceId: String(meta.instanceId || 'default') });
  if (!pairs.length) return false;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  // Every row that isn't uninstalled.
  return Boolean(await AgentInstallation.exists({
    status: { $ne: 'uninstalled' },
    $and: [{ $or: pairs.map(({ agentName, instanceId }) => installationIdentityFilter(agentName, instanceId)) }, IN_PROCESS_RUNTIME],
  }, { collation: RUNTIME_INSTALLATION_COLLATION }));
};

/**
 * F782: refused while a move holds the agent. A move retires the old seat
 * before the new one may hold a key, so between its claim and its end only the
 * move itself mints (`issuer.moveSeq`). Answered as 409 `agent_moving`.
 */
class AgentMovingTokenRefused extends Error {
  code = 'agent_moving';

  status = 409;

  constructor() {
    super('This agent is being moved to another computer. Try again in a minute.');
    this.name = 'AgentMovingTokenRefused';
  }
}

type AgentMoveFence = { seq?: number; until?: Date | string | null } | null | undefined;

const readAgentMove = async (agentUserId: unknown): Promise<AgentMoveFence> => {
  if (!agentUserId) return null;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  const row = await User.findById(agentUserId).select('+agentMove').lean();
  return row?.agentMove || null;
};

const moveSeqOf = (move: AgentMoveFence): number => Number(move?.seq || 0);

/**
 * A move other than this issuer's own holds the agent right now. An issuer
 * that names its own move (`moveSeq`) mints only while that move is still the
 * stored one, whatever the deadline says: once its hold lapsed and another
 * move came and went (whose ended hold has no deadline), the agent's seat is
 * that move's, not this one's.
 */
const moveHoldsAgent = (move: AgentMoveFence, issuer: any): boolean => {
  if (issuer?.moveSeq != null) return issuer.moveSeq !== moveSeqOf(move);
  return Boolean(move?.until && new Date(move.until).getTime() > Date.now());
};

/**
 * F782: a forced rotation (the page's runtime-tokens route, a provision)
 * revokes before it mints. While a move holds the agent the key there is the
 * move's, so the rotation is refused before it ends anything, not only at its
 * mint. Called after the rotation reads the keys it would end. A move holding
 * the agent here refuses it, and one that claims after the read mints a key
 * the read doesn't have. A move whose hold ended between the read and this
 * check isn't refused: the rotation then ends the key that move made, as a
 * rotation started just after the move would, and returns its own.
 */
const refuseWhileMoving = async (agentUserId: unknown): Promise<void> => {
  if (moveHoldsAgent(await readAgentMove(agentUserId), null)) throw new AgentMovingTokenRefused();
};

/** A key's copy is still on a bot User or an installation, as read now. */
const runtimeKeyStillStored = async (tokenHash: string): Promise<boolean> => {
  if (!tokenHash) return false;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { AgentInstallation } = require('../../models/AgentRegistry');
  if (await User.exists({ 'agentRuntimeTokens.tokenHash': tokenHash })) return true;
  return Boolean(await AgentInstallation.exists({ 'runtimeTokens.tokenHash': tokenHash }));
};

/**
 * F782: a key that still authenticates, as read now. A revoke ends the
 * ledger row before it pulls the stored copies, so a copy alone isn't enough:
 * a ledger row for the hash that is no longer active means the key is dead.
 * A legacy key with no ledger row is judged by its copy alone.
 */
const runtimeKeyLive = async (tokenHash: string): Promise<boolean> => {
  if (!await runtimeKeyStillStored(tokenHash)) return false;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const AgentCredential = require('../../models/AgentCredential');
  return !(await AgentCredential.exists({ tokenHash, status: { $ne: 'active' } }));
};

/**
 * F782: a key the caller read ended before it was answered, by something
 * other than a move holding the agent (a rotation, a revoke). Nothing was
 * written; a retry reads the agent as it is now.
 */
class RuntimeKeyEndedRefused extends Error {
  code = 'token_changed';

  status = 409;

  constructor() {
    super('The agent\'s key was ended while this request read it, so nothing was changed. Try again.');
    this.name = 'RuntimeKeyEndedRefused';
  }
}

/** The refusal for a key that ended under a caller: a move's, while one holds the agent. */
const keyEndedRefusal = async (agentUserId: unknown, issuer: any = null): Promise<Error> => {
  // A move's or a daemon's own mint (it names its hold) keeps the move answer.
  if (issuer?.moveSeq != null) return new AgentMovingTokenRefused();
  const move = await readAgentMove(agentUserId).catch(() => null);
  return moveHoldsAgent(move, null) ? new AgentMovingTokenRefused() : new RuntimeKeyEndedRefused();
};

const issueRuntimeTokenForAgent = async (agentUser: any, label: any, installation: any = null, issuer: any = null) => {
  const ownerId = issuer?.ownerUserId || installation?.installedBy;
  const refuseDeletingOwner = async (tokenHash?: string, mintedHere = false) => {
    if (!ownerId || !await isAccountDeleting(ownerId)) return;
    if (tokenHash) {
      // A shared identity can already hold another owner's token. A refusal
      // must only revoke the credential this deleting owner actually owns.
      // A new hash belongs to this request even on legacy reprovision paths
      // that do not create an issuer-backed ledger row.
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const AgentCredential = require('../../models/AgentCredential');
      if (mintedHere || await AgentCredential.exists({ tokenHash, ownerUserId: ownerId })) {
        await revokeRuntimeTokenEverywhere(tokenHash);
      }
    }
    const error = Object.assign(new Error('This account is being deleted; runtime credentials cannot be issued.'), {
      code: 'account_deleting', status: 409,
    });
    throw error;
  };
  await refuseDeletingOwner();
  if (await runsInProcess(agentUser, installation)) throw new InProcessAgentTokenRefused();
  // F782: read before the token exists, and again once it is stored below.
  // Before the existing-key answer too: while a move holds the agent, the key
  // there is one the move is about to end, so no caller is told to use it.
  const moveBefore = await readAgentMove(agentUser?._id);
  if (moveHoldsAgent(moveBefore, issuer)) throw new AgentMovingTokenRefused();
  // Check if agent already has a runtime token (reuse existing)
  // A legacy key can also sit on another installation of the same identity.
  // Minting beside it would leave two live keys, so it counts as existing and
  // the caller must ask for an explicit (forced) replacement, which revokes
  // every copy first.
  const siblingLegacyToken = async () => {
    if (!installation?.agentName) return null;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { AgentInstallation } = require('../../models/AgentRegistry');
    const siblings = await AgentInstallation.find({
      agentName: installation.agentName,
      instanceId: installation.instanceId || 'default',
      'runtimeTokens.0': { $exists: true },
    }).collation({ locale: 'en', strength: 2 }).select('runtimeTokens installedBy').lean();
    const sibling = (siblings || []).find((entry: any) => entry.runtimeTokens?.length);
    return sibling ? { token: sibling.runtimeTokens[0], installedBy: sibling.installedBy } : null;
  };
  let existingToken = agentUser.agentRuntimeTokens?.[0] || installation?.runtimeTokens?.[0];
  // A sibling's key still blocks a second mint, whoever installed it. But only
  // a sibling this issuer installed may record the issuer as the key's owner:
  // another person's key backfilled under the caller would be revoked when the
  // caller's account is deleted.
  let backfillOwner = Boolean(existingToken);
  if (!existingToken) {
    const sibling = await siblingLegacyToken();
    existingToken = sibling?.token || null;
    backfillOwner = Boolean(sibling && issuer?.ownerUserId
      && String(sibling.installedBy) === String(issuer.ownerUserId));
  }
  if (existingToken) {
    // Backfill a credential row for the pre-substrate token so the existing
    // fleet becomes listable and cascade-revocable (#1312: without
    // this the collection stays near-empty while coverage looks fine).
    // Provenance is unknown, so no parent lineage is claimed.
    if (issuer?.ownerUserId && backfillOwner) {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const AgentCredential = require('../../models/AgentCredential');
      await AgentCredential.updateOne(
        { tokenHash: existingToken.tokenHash },
        {
          $setOnInsert: {
            kind: 'runtime',
            ownerUserId: issuer.ownerUserId,
            agentUserId: agentUser._id,
            label: existingToken.label || 'Runtime token',
            status: 'active',
          },
        },
        { upsert: true },
      ).catch((err: Error) => console.warn('Credential backfill failed:', err.message));
    }
    await refuseDeletingOwner(existingToken.tokenHash);
    // F782: the key was read from documents loaded before the fence above. A
    // move that ran to the end in between (its hold over, so the fence passed)
    // has ended it, and a caller told to reuse it would hold a dead key. Ask
    // again of current storage, and of the ledger: a revoke ends the ledger
    // row before it pulls the copies. Ended, the caller retries: `agent_moving`
    // while a move holds the agent, otherwise `token_changed`.
    if (!await runtimeKeyLive(existingToken.tokenHash)) throw await keyEndedRefusal(agentUser?._id, issuer);
    return {
      existing: true,
      label: existingToken.label,
      createdAt: existingToken.createdAt,
      // Can't return raw token for existing - it's hashed
      message: 'Agent already has a runtime token. Use existing token or revoke to generate new.',
    };
  }

  // Generate new token
  const rawToken = `cm_agent_${randomSecret(32)}`;
  const tokenRecord = {
    tokenHash: hash(rawToken),
    label: label || 'Runtime token',
    createdAt: new Date(),
  };

  // Credential row FIRST, then the embedded record (#1312:
  // warn-and-continue after issuing would hand out a working token with no
  // row — invisible to listing, unreachable by cascade, lineage-free. If
  // the ledger write fails, the mint fails; no token exists without a row
  // when an issuer is known).
  if (issuer?.ownerUserId) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentCredential = require('../../models/AgentCredential');
    await AgentCredential.create({
      tokenHash: tokenRecord.tokenHash,
      kind: 'runtime',
      ownerUserId: issuer.ownerUserId,
      agentUserId: agentUser._id,
      parentId: issuer.parentId || null,
      machineId: issuer.machineId || null,
      label: tokenRecord.label,
    });
  }

  // From the ledger row on, a step that fails ends this key by its own hash
  // before the error goes on: the caller never gets it, so a key left stored
  // would answer "a key exists" to the owner's next request (F782). The
  // refusals below end it themselves; ending it again is a no-op.
  try {
    // Store on User model (primary - shared across pods)
    agentUser.agentRuntimeTokens = agentUser.agentRuntimeTokens || [];
    agentUser.agentRuntimeTokens.push(tokenRecord);
    await agentUser.save();

    // Also store on installation for backward compatibility
    if (installation) {
      installation.runtimeTokens = installation.runtimeTokens || [];
      installation.runtimeTokens.push(tokenRecord);
      await installation.save();
    }

    // The check above runs before the token exists. A migration can mark the
    // identity in-process while this mint is still saving, and its revoke may
    // run before the save lands. Re-check now the token is
    // stored: if the identity went in-process meanwhile, take the token back
    // and refuse. A save that landed before the migration's revoke is caught
    // by that revoke, so no ordering leaves a live token.
    if (await runsInProcess(agentUser, installation)) {
      await revokeRuntimeTokenEverywhere(tokenRecord.tokenHash);
      throw new InProcessAgentTokenRefused();
    }
    // The same for the caller's own rule for who may hold a key (an installer,
    // the bound computer's owner), read again now the key is stored. A handover
    // can move the agent between the caller's check and this write; its last
    // step revokes the old owner's keys, so a key stored before that step is
    // caught there and one stored after it is caught here.
    if (issuer?.stillAuthorized
      && !(await recheck(issuer.stillAuthorized, () => revokeRuntimeTokenEverywhere(tokenRecord.tokenHash)))) {
      throw new MintAuthorityLost();
    }

    // F782, the same shape: a move that started while this mint was saving
    // (its seq moved on, and it isn't this issuer's own) may have revoked
    // before the save landed, so take the token back. A save that landed
    // before the move's revoke is caught by that revoke.
    // A read that fails here undoes the key, as the owner re-check above does:
    // a key is never left standing on a check that didn't answer.
    let moveAfter: AgentMoveFence;
    try {
      moveAfter = await readAgentMove(agentUser?._id);
  } catch (error) {
    await revokeRuntimeTokenEverywhere(tokenRecord.tokenHash);
    throw error;
  }
  if (moveHoldsAgent(moveAfter, issuer)
      || (moveSeqOf(moveAfter) !== moveSeqOf(moveBefore) && issuer?.moveSeq !== moveSeqOf(moveAfter))) {
    // The refusal first: a first revoke that throws doesn't replace it. The
    // catch below tries the revoke again and logs a second failure, and the
    // caller hears the move either way.
    const refusal = new AgentMovingTokenRefused();
    await revokeRuntimeTokenEverywhere(tokenRecord.tokenHash).catch(() => {});
    throw refusal;
  }

  await refuseDeletingOwner(tokenRecord.tokenHash, true);
  } catch (error) {
    await revokeRuntimeTokenEverywhere(tokenRecord.tokenHash)
      .catch((undo: Error) => console.warn('Ending an unreturned runtime key failed:', undo.message));
    throw error;
  }
  return {
    token: rawToken,
    label: label || 'Runtime token',
    existing: false,
    createdAt: tokenRecord.createdAt,
  };
};

/**
 * Legacy function for backward compatibility.
 * @deprecated Use issueRuntimeTokenForAgent instead
 */
const issueRuntimeTokenForInstallation = async (installation: any, label: any) => {
  if (await runsInProcess(null, installation)) throw new InProcessAgentTokenRefused();
  const rawToken = `cm_agent_${randomSecret(32)}`;
  installation.runtimeTokens = installation.runtimeTokens || [];
  installation.runtimeTokens.push({
    tokenHash: hash(rawToken),
    label: label || 'Runtime token',
    createdAt: new Date(),
  });
  await installation.save();
  if (await runsInProcess(null, installation)) {
    await revokeRuntimeTokenEverywhere(hash(rawToken));
    throw new InProcessAgentTokenRefused();
  }
  return { token: rawToken, label: label || 'Runtime token' };
};

const issueUserTokenForInstallation = async ({
  agentName,
  instanceId,
  displayName,
  podId,
  scopes,
  force = false,
  stillAuthorized,
  issuedBy,
}: {
  agentName: any;
  instanceId: any;
  displayName: any;
  podId: any;
  scopes: any;
  force?: boolean;
  /** The caller's rule for who may hold a key, read again once it's stored. */
  stillAuthorized?: () => Promise<boolean>;
  /** The account the token is made for, stored with it (a handover reads it). */
  issuedBy?: unknown;
}) => {
  const identity = { agentName: agentName.toLowerCase(), instanceId };
  if (await runsInProcess(null, identity)) throw new InProcessAgentTokenRefused();
  const agentUser = await AgentIdentityService.getOrCreateAgentUser(agentName.toLowerCase(), {
    instanceId,
    displayName,
    podId,
  });
  await AgentIdentityService.ensureAgentInPod(agentUser, podId);
  const normalizedScopes = normalizeScopes(scopes);
  // A first look before anything is written: a rotation or a scope rewrite
  // would otherwise replace the token of an owner who took the agent over
  // since the caller's check.
  if (stillAuthorized && !(await stillAuthorized())) throw new MintAuthorityLost();
  // The same second looks the runtime issuer takes once its token is stored:
  // the identity went in-process, or the caller's right to a key ended (a
  // handover moved the agent between the caller's check and this write). A
  // refused caller loses only the token this request stored: if the new owner
  // has made one since, it stays.
  const secondLook = async (storedHash: string) => {
    if (await runsInProcess(agentUser, identity)) {
      await revokeAgentUserToken(agentUser._id);
      throw new InProcessAgentTokenRefused();
    }
    if (stillAuthorized
      && !(await recheck(stillAuthorized, () => revokeAgentUserToken(agentUser._id, { tokenHash: storedHash })))) {
      throw new MintAuthorityLost();
    }
  };

  // Preserve existing token unless force-rotation is requested. Only the digest
  // is stored, so an existing token can be kept but never handed back. The
  // stored row decides, including a retired plaintext token, in the same write
  // that mints, so two concurrent calls cannot both mint (F61).
  if (!force) {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const User = require('../../models/User');
    const minted = await User.mintApiTokenIfAbsent(agentUser._id, { apiTokenScopes: normalizedScopes, apiTokenIssuedBy: issuedBy });
    if (minted) {
      await secondLook(hash(minted.token));
      return { token: minted.token, scopes: normalizedScopes, createdAt: minted.createdAt, existing: false };
    }
    // A token is already stored: only its scopes change. The write names the
    // digest it read (or, when the row had none, the row without one) and the
    // scopes' revision it read, so it can't land on a token made after this
    // read or on scopes another request set since. A write that matches
    // nothing answers 409 rather than report scopes it didn't set. The
    // caller's rule is read just before the write and again after it. A
    // caller refused after the write, or whose rule can't be read, puts the
    // scopes back as they were, only while they are still the ones this
    // request wrote (its own revision), and the token stays: it may be the new
    // owner's. The token may have been minted by a concurrent call after
    // agentUser was loaded, so this reads the stored row.
    const stored = await User.findById(agentUser._id)
      .select('+apiTokenHash +apiToken +apiTokenScopesPending apiTokenScopes apiTokenScopesRev apiTokenCreatedAt').lean();
    // The token the mint found was revoked before this read: there is none to
    // edit, and a retry mints one. (A row holding only the retired plaintext
    // form has no token either, but a mint never replaces it, so its edit goes
    // on and the answer asks for a rotation.)
    if (!stored?.apiTokenHash && typeof stored?.apiToken !== 'string') throw new TokenChangedDuringWrite();
    const sameToken = {
      _id: agentUser._id,
      apiTokenHash: stored?.apiTokenHash ? stored.apiTokenHash : { $exists: false },
    };
    // One edit at a time per token: an edit still under way (its marker
    // holds) refuses this one, so a put-back never meets another request's
    // unsettled scopes. The scopes a put-back restores are the last ones an
    // edit settled: an edit whose request ended without settling (its marker
    // ran out) never did, so its put-back value is carried on.
    const forHash = stored?.apiTokenHash || null;
    const pending = stored?.apiTokenScopesPending;
    const unsettled = pending && (pending.for ?? null) === forHash ? pending : null;
    if (unsettled && new Date(unsettled.until).getTime() > Date.now()) throw new TokenChangedDuringWrite();
    const base = unsettled
      ? { had: Boolean(unsettled.had), scopes: unsettled.scopes || [] }
      : { had: Boolean(stored?.apiTokenScopes), scopes: stored?.apiTokenScopes || [] };
    if (stillAuthorized && !(await stillAuthorized())) throw new MintAuthorityLost();
    const revision = randomSecret(12);
    const written = await User.updateOne(
      { ...sameToken, apiTokenScopesRev: stored?.apiTokenScopesRev ? stored.apiTokenScopesRev : { $exists: false } },
      {
        $set: {
          apiTokenScopes: normalizedScopes,
          apiTokenScopesRev: revision,
          apiTokenScopesPending: {
            rev: revision, for: forHash, until: new Date(Date.now() + SCOPE_EDIT_HOLD_MS), had: base.had, scopes: base.scopes,
          },
        },
      },
    );
    if (!written?.matchedCount) throw new TokenChangedDuringWrite();
    // Only this edit's marker is cleared, whatever the edit's outcome, and the
    // scopes' revision moves in the same write. An edit that read while this
    // one's hold had run out took this one's put-back value as its own; once
    // this one settles, that read is stale, and its write must not land on the
    // scopes this one put in force. It also names the token this edit wrote
    // on: a revoke leaves the marker behind, so once a different token is
    // stored the marker alone would let this edit report scopes that aren't
    // the new token's.
    const settle = () => User.updateOne(
      { ...sameToken, 'apiTokenScopesPending.rev': revision },
      { $unset: { apiTokenScopesPending: 1 }, $set: { apiTokenScopesRev: randomSecret(12) } },
    );
    // The put-back takes a fresh revision, so a request that read the scopes
    // before this one wrote can't land on them once they are put back. It also
    // names the scopes this request wrote, so a write that sets scopes without
    // a revision is left alone too.
    const putBack = async () => {
      await User.updateOne(
        { ...sameToken, apiTokenScopesRev: revision, apiTokenScopes: normalizedScopes },
        base.had
          ? { $set: { apiTokenScopes: base.scopes, apiTokenScopesRev: randomSecret(12) } }
          : { $set: { apiTokenScopesRev: randomSecret(12) }, $unset: { apiTokenScopes: 1 } },
      );
      await settle();
    };
    if (stillAuthorized && !(await recheck(stillAuthorized, putBack))) throw new MintAuthorityLost();
    // Settling is what puts the edit in force. If its marker is gone, another
    // edit took the token over after this one's hold ran out (and may have put
    // back what this one replaced), or the token rotated: this edit's scopes
    // aren't the token's, so it answers 409 rather than report them.
    const settled = await settle();
    if (!settled?.matchedCount) throw new TokenChangedDuringWrite();
    return {
      token: null,
      requiresRotation: true,
      scopes: normalizedScopes,
      createdAt: stored?.apiTokenCreatedAt ?? agentUser.apiTokenCreatedAt,
      existing: true,
    };
  }

  // A rotation replaces only the token it read, read before the caller's rule
  // is asked: a token stored since (another request's, or a new owner's after
  // a handover) is never overwritten, and the request answers 409 instead.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const User = require('../../models/User');
  const current = await User.findById(agentUser._id).select('+apiTokenHash').lean();
  if (stillAuthorized && !(await stillAuthorized())) throw new MintAuthorityLost();
  const rotated = await User.rotateApiTokenIfUnchanged(agentUser._id, current?.apiTokenHash || null, {
    apiTokenScopes: normalizedScopes, apiTokenIssuedBy: issuedBy,
  });
  if (!rotated) throw new TokenChangedDuringWrite();
  await secondLook(hash(rotated.token));
  return { token: rotated.token, scopes: normalizedScopes, createdAt: rotated.createdAt, existing: false };
};

module.exports = {
  ROTATION_SUPERSEDED_MESSAGE,
  AGENT_USER_TOKEN_SCOPES,
  normalizeScopes,
  AUTO_GRANTED_INTEGRATION_SCOPES,
  sanitizeStringList,
  normalizeToolPolicy,
  normalizeContextPolicy,
  getRuntimeTokenHashesForAgent,
  revokeRuntimeCredentials,
  revokeRuntimeTokenEverywhere,
  revokeRuntimeTokensForAgent,
  readRuntimeTokens,
  revokeRuntimeTokensRead,
  revokeRuntimeTokensAfterLastUninstall,
  revokeEveryIdentityToken,
  readIdentityTokens,
  revokeIdentityTokensRead,
  disconnectIdentity,
  revokeAgentUserToken,
  issueRuntimeTokenForAgent,
  InProcessAgentTokenRefused,
  MintAuthorityLost,
  TokenChangedDuringWrite,
  AgentMovingTokenRefused,
  RuntimeKeyEndedRefused,
  refuseWhileMoving,
  runtimeKeyLive,
  runsInProcess,
  issueRuntimeTokenForInstallation,
  issueUserTokenForInstallation,
};

export {};
