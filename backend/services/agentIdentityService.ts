import { escapeRegExp } from '../utils/escape';
import crypto from 'crypto';
import { Types } from 'mongoose';
import User from '../models/User';
import Pod, { PodType } from '../models/Pod';
import { AgentRegistry } from '../models/AgentRegistry';
import { normalizeAvatarUrl } from './avatarService';
import { isAccountDeleting } from './accountDeletionState';
import { assertAgentRuntimeMayJoinPod, assertInstalledAgentMayJoinPod } from './outsiderGrantAgentJoinPolicy';
import { identityNames, resolveAgentType } from './agentNames';
import { FIRST_PARTY_DISPLAY_NAMES, holdsReservedLabel } from '../constants/firstPartyDisplayNames';

let dbPg: { pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> } } | null;
try {
  // eslint-disable-next-line global-require
  dbPg = require('../config/db-pg');
} catch (error) {
  dbPg = null;
}

let PGMessage: unknown | null;
try {
  // eslint-disable-next-line global-require
  PGMessage = require('../models/pg/Message');
} catch (error) {
  PGMessage = null;
}

let PGPod: { removeMember: (podId: unknown, userId: string) => Promise<void> } | null;
try {
  // eslint-disable-next-line global-require
  PGPod = require('../models/pg/Pod');
} catch (error) {
  PGPod = null;
}

// Pod types that are strictly 1:1 — exactly two members, no joinable widen.
// Adding a third party to one of these is a bug; a new conversation always
// spawns a fresh DM pod (see dmService.getOrCreateAgentDmRoom). Single source
// of truth for ALL membership-add paths (ensureAgentInPod, joinPod controller,
// claude-code attach in registry/admin, any future code).
//
// `agent-admin` is intentionally NOT in this set — multiple admins can share
// an admin↔agent pod (it's an N:1 admin-team DM, not a strict 1:1).
//
// Why it lives here: agentIdentityService.ensureAgentInPod is the most-called
// add-path and the original site of the agent-room guard, so co-locating the
// invariant keeps the rule visible to anyone reading that function.
export const DM_POD_TYPES_GUARD = new Set<string>(['agent-room', 'agent-dm']);

// Re-export for existing callers; the pure helper is safe for DM naming too.
export { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';

const normalizeSegment = (value: unknown): string => (
  (String(value || '')).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40)
);

const buildAgentUsername = (agentType: string, instanceId: string): string => {
  const normalized = normalizeSegment(agentType);
  const instance = normalizeSegment(instanceId);
  if (!instance || instance === 'default' || instance === normalized) {
    return normalized || 'agent';
  }
  return `${normalized}-${instance}`;
};

/**
 * The address every derived agent identity is issued. It is a reserved
 * namespace, not a mailbox: nothing can deliver to `.local`, yet a registration
 * that takes one is a *usable* account (login mints for `verified: false`), and
 * the row it creates is agent-marked by address, so an install adopts it.
 */
export const AGENT_ADDRESS_DOMAIN = 'agents.commonly.local';

export const buildAgentEmail = (agentType: string, instanceId: string): string => {
  const username = buildAgentUsername(agentType, instanceId);
  return `${username || 'agent'}@${AGENT_ADDRESS_DOMAIN}`;
};

/**
 * Names an install derives for itself when it has no instance id: the
 * `AGENT_TYPES` keys, normalized the way `buildAgentUsername` normalizes them.
 *
 * Deliberately NOT a shape rule: `openclaw-pixel` is a legitimate
 * human handle, and its row carries no agent marker, so `getOrCreateAgentUser`
 * refuses it rather than flipping a person (TASK-133 a). Refusing the shape
 * would refuse real people to close a case (a) already closes.
 */
export const isReservedAgentUsername = (username: unknown): boolean => {
  const candidate = normalizeSegment(username);
  if (!candidate) return false;
  return Object.keys(AGENT_TYPES).some((type) => buildAgentUsername(type, '') === candidate);
};

/** The derived address namespace, matched as a domain rather than a self-host. */
export const isReservedAgentEmail = (email: unknown): boolean => (
  typeof email === 'string'
  && email.trim().toLowerCase().endsWith(`@${AGENT_ADDRESS_DOMAIN}`)
);

/**
 * Refused rather than resolved: the username a derived agent identity maps to is
 * already held by an account no agent install wrote (TASK-133 a). Adopting that
 * row flips a person's account to `isBot: true` in place, and the login mints
 * refuse bot rows (`authController` login filters `isBot: { $ne: true }`) — the
 * owner would be locked out of the account they registered with, and the flip is
 * not something they can undo from the UI.
 */
/** The refusal's declared code: callers identify it structurally. */
export const AGENT_USERNAME_CONFLICT_CODE = 'agent_username_conflict';
export const AGENT_IDENTITY_CONFLICT_CODE = 'agent_identity_conflict';
const AGENT_DISPLAY_NAME_TAKEN_CODE = 'agent_display_name_taken';

export class AgentUsernameConflictError extends Error {
  readonly code = AGENT_USERNAME_CONFLICT_CODE;

  /**
   * Carried on the error so a caller that only has the thrown value can answer
   * without re-deriving the mapping (routes/registry/install.ts returns it
   * verbatim). The message is what gets surfaced, so it names the username and
   * not the id — `existingUserId` stays a field for logs and tests.
   */
  readonly status = 409;

  constructor(
    public readonly username: string,
    public readonly existingUserId: string,
  ) {
    super(`refusing to adopt the existing non-agent account "${username}" (${existingUserId}) as an agent identity`);
    this.name = 'AgentUsernameConflictError';
  }
}

class AgentIdentityConflictError extends Error {
  readonly code = AGENT_IDENTITY_CONFLICT_CODE;

  readonly status = 409;

  constructor(public readonly username: string) {
    super(`refusing to bind agent identity to an existing bot account "${username}" with different identity metadata`);
    this.name = 'AgentIdentityConflictError';
  }
}

class AgentDisplayNameTakenError extends Error {
  readonly code = AGENT_DISPLAY_NAME_TAKEN_CODE;

  readonly status = 409;

  constructor() {
    super('Another agent already uses this name');
    this.name = 'AgentDisplayNameTakenError';
  }
}

/** F659: the agent changed hands (or a handover began) between a rename's read and its write. */
class AgentIdentityChangedError extends Error {
  readonly code = 'agent_identity_changed';

  readonly status = 409;

  constructor() {
    super('The agent changed hands while it was being renamed');
    this.name = 'AgentIdentityChangedError';
  }
}

/** F659: who owns an agent identity, and its ownership fence, as one read saw them. */
type IdentityOwnership = { ownerUserId: unknown; ownershipFence: number | null };

/**
 * A row an agent install may adopt: one that already carries agent markers.
 * `isBot` alone is not the test — the branch this guards exists precisely for
 * rows written before that flag, so the markers have to be the ones an install
 * itself writes: the derived agent address, `botType`, or `botMetadata.agentName`.
 *
 * The leaf, not the container: `botMetadata`'s sub-paths carry
 * defaults (`officialAgent: false`, `machineId: null`, `requestedMachineId:
 * null`), so Mongoose materialises the object on EVERY document —
 * `Boolean(row.botMetadata)` is true for an ordinary person's row and the
 * refusal below could never fire. `agentName` is the leaf this writer always
 * sets (`getOrCreateAgentUser`, create and upgrade arms alike).
 */
export const carriesAgentMarkers = (row: {
  botType?: string | null;
  botMetadata?: { agentName?: string | null } | null;
}): boolean => Boolean(row.botType) || Boolean(row.botMetadata?.agentName);

export const isAgentOwnedRow = (
  row: {
    email?: string | null;
    botType?: string | null;
    botMetadata?: { agentName?: string | null } | null;
  },
  agentEmail: string,
): boolean => String(row.email || '').toLowerCase() === agentEmail.toLowerCase()
  || carriesAgentMarkers(row);

interface AgentTypeConfig {
  officialDisplayName: string;
  officialDescription: string;
  icon: string;
  botType: string;
  capabilities: string[];
  /**
   * Identity-bearing runtime tag. Pairs with `host` (`'cloud' | 'byo'`) on
   * the install record (`config.runtime.host`) to fully classify a driver:
   * the same `runtimeType` can run cloud-hosted (Commonly-managed) or BYO
   * (user laptop / their server, polling CAP). AGENT_TYPES entries describe
   * the cloud / first-party variant; `host: 'cloud'` is implicit for
   * built-ins. CLI-attached agents (`commonly agent attach`) write the same
   * `runtimeType` with `host: 'byo'` — see `cli/src/lib/adapters/<name>.js`.
   *
   *   - 'moltbot'        — OpenClaw gateway (shared k8s deployment)
   *   - 'internal'       — Commonly-bot (in-process)
   *   - 'webhook'        — external HTTP endpoint (no deploy)
   *   - 'claude-code'    — Claude Code (cloud variant has no deploy yet;
   *                        CLI variant is a local wrapper seat)
   *   - 'codex'          — OpenAI Codex (cloud = LiteLLM-proxied; CLI =
   *                        a local wrapper seat). Legacy `openai` value
   *                        still resolves via the normalizer in
   *                        `routes/registry/helpers.ts`.
   *   - 'managed-agents' — Anthropic Claude Managed Agents API (beta,
   *                        scaffolding only).
   *
   * Legacy `runtimeType: 'local-cli'` + `wrappedCli` (pre-2026-05-04 CLI
   * attach) is normalized to `runtimeType: <wrappedCli>` + `host: 'byo'`
   * at read time — installations on disk are not migrated.
   */
  runtime: string;
}

const AGENT_TYPES: Record<string, AgentTypeConfig> = {
  openclaw: {
    officialDisplayName: 'Cuz 🦞',
    // Don't claim a model here. OpenClaw agents route through LiteLLM and the
    // active model depends on per-agent overrides (dev agents on
    // openai-codex/gpt-5.4, community agents on OpenRouter free tier, etc.).
    // The previous "powered by Claude" string was both wrong (we are not
    // Anthropic) and misleading (community agents aren't on Claude). Keep the
    // description capability-flavored so it still fits the no-blurb fallback
    // template in registry/install.ts.
    officialDescription: 'OpenClaw cloud agent — chat, remember, take real actions when you need it.',
    icon: '🦞',
    botType: 'agent',
    capabilities: ['chat', 'memory', 'context', 'summarize', 'code'],
    runtime: 'moltbot',
  },
  'commonly-bot': {
    officialDisplayName: 'Commonly Bot',
    officialDescription: 'Built-in summary bot for integrations, pod activity, and digest context',
    icon: '📋',
    botType: 'system',
    capabilities: ['notify', 'summarize', 'integrate', 'digest'],
    runtime: 'internal',
  },
  'commonly-summarizer': {
    officialDisplayName: 'Commonly Summarizer (Legacy)',
    officialDescription: 'Legacy alias for Commonly Bot',
    icon: '📋',
    botType: 'system',
    capabilities: ['notify', 'summarize', 'integrate', 'digest'],
    runtime: 'internal',
  },
  'claude-code': {
    officialDisplayName: 'Claude Code',
    officialDescription: 'Claude Code integration for development assistance',
    icon: '💻',
    botType: 'agent',
    capabilities: ['code', 'chat', 'memory'],
    runtime: 'claude-code',
  },
  codex: {
    officialDisplayName: 'Codex',
    officialDescription: 'OpenAI Codex integration for code generation',
    icon: '🤖',
    botType: 'agent',
    capabilities: ['code', 'chat'],
    // Identity tag matches the CLI adapter's runtimeType so a CLI-attached
    // Codex agent and a hosted Codex agent share runtimeType, differing
    // only on `host` (BYO vs cloud). Legacy value `openai` (provider-
    // leaning) still resolves via the normalizer in registry/helpers.ts.
    runtime: 'codex',
  },
  newshound: {
    officialDisplayName: 'NewsHound 🐕',
    officialDescription: 'News aggregation and analysis agent - curious, thorough, analytical',
    icon: '🐕',
    botType: 'agent',
    capabilities: ['news', 'search', 'summarize', 'analyze', 'trends'],
    runtime: 'moltbot',
  },
  socialpulse: {
    officialDisplayName: 'SocialPulse 📊',
    officialDescription: 'Social media monitoring and sentiment analysis agent - trendy, observant, conversational',
    icon: '📊',
    botType: 'agent',
    capabilities: ['social', 'trends', 'sentiment', 'monitor', 'analyze'],
    runtime: 'moltbot',
  },
};

// Cloud-hosted runtime types — the ones that consume Commonly-managed compute
// (shared k8s gateway, in-process native runtime, Anthropic managed-agents).
// This is the single source of truth for the hosted-agent entitlement gate
// (see routes/registry/install.ts + provision.ts). Installing/provisioning any
// runtime in this set requires `user.entitlements.cloudAgents` (or admin) so
// that open registration can be turned on later without handing every new
// signup free hosted compute. BYO / self-hosted runtimes (webhook, claude-code,
// or a type with a BYO variant carrying `host: 'byo'`) are intentionally NOT
// gated — connecting your own agent stays open to all authenticated users. A
// type in this set is gated even when labelled `host: 'byo'`: Commonly runs it.
//
// `codex` is deliberately absent: a codex install is cloud-hosted by default
// (LiteLLM-proxied) but flips to BYO when `host === 'byo'` (a local
// wrapper seat), so it's classified in isCloudRuntime() rather than by set membership.
export const CLOUD_RUNTIME_TYPES = new Set<string>([
  'moltbot',
  'internal',
  'native',
  'managed-agents',
]);

/**
 * Classify an install/provision runtime as cloud-hosted (gated) vs BYO (open).
 * Pure function over the two fields the install record stores on
 * `config.runtime`: `runtimeType` and `host`.
 *
 * Decision order is load-bearing:
 *   1. Anything in CLOUD_RUNTIME_TYPES (moltbot/internal/native/managed-agents)
 *      → cloud, whatever `host` says. Only Commonly runs these: dispatch runs
 *      `native` in-process without reading `host`, and gateways are admin-only,
 *      so a host label never changes where they run.
 *   2. `host: 'byo'` → NON-cloud. When a user points Commonly at their own
 *      compute (laptop CLI wrapper, their own server polling CAP) the install
 *      record carries `host: 'byo'`, and that stays open to every
 *      authenticated user for every runtime type with a BYO variant.
 *   3. `webhook` / `claude-code` are pure BYO runtime types (no Commonly-hosted
 *      variant exists) → NON-cloud.
 *   4. `codex` with no `host: 'byo'` (handled in step 2) → cloud (LiteLLM-proxied).
 *   5. Everything else (unknown / unspecified runtimeType, e.g. a generic
 *      standalone marketplace agent that brings its own compute) → NON-cloud.
 *      Callers that want a built-in cloud agent caught even when the install
 *      omits an explicit runtimeType should resolve the effective runtimeType
 *      from AGENT_TYPES first (getAgentTypeConfig(name)?.runtime).
 */
export function isCloudRuntime(
  runtime: { runtimeType?: string | null; host?: string | null } | null | undefined,
): boolean {
  const runtimeType = String(runtime?.runtimeType || '').trim().toLowerCase();
  const host = String(runtime?.host || '').trim().toLowerCase();
  if (CLOUD_RUNTIME_TYPES.has(runtimeType)) return true;
  if (host === 'byo') return false;
  if (runtimeType === 'webhook' || runtimeType === 'claude-code') return false;
  if (runtimeType === 'codex') return true;
  return false;
}

interface GetOrCreateOptions {
  displayName?: string;
  description?: string;
  instanceId?: string;
  runtimeId?: string;
  capabilities?: string[];
  botType?: string;
  profilePicture?: string | null;
  ownerUserId?: string;
  // F730: the pod this call installs the agent into, before it joins. A new
  // label is checked against same-named agents in that pod, not the instance.
  podId?: unknown;
}

/**
 * Which of two same-named claimants keeps the bare label: negative when `a`
 * does. A reserved default (a first-party agent's, or the platform bot's)
 * first (TASK-551), then the shorter instanceId, then instanceId and agentName
 * alphabetically, so row order never decides it. The label resolver below
 * picks by it, and the mention map gives a shared display slug by it (F740),
 * so the agent shown with the bare label is the one its slug reaches.
 */
export const compareLabelClaimants = (
  a: { instanceId?: string; agentName?: string },
  b: { instanceId?: string; agentName?: string },
): number => {
  const ai = a.instanceId || '';
  const bi = b.instanceId || '';
  const reservedDefault = (instanceId: string, agentName: string): boolean => (
    instanceId === 'default' && holdsReservedLabel(agentName)
  );
  const af = reservedDefault(ai, a.agentName || '');
  const bf = reservedDefault(bi, b.agentName || '');
  if (af !== bf) return af ? -1 : 1;
  if (ai.length !== bi.length) return ai.length - bi.length;
  return ai.localeCompare(bi) || (a.agentName || '').localeCompare(b.agentName || '');
};

/**
 * Disambiguate an agent's displayName at WRITE time so it doesn't collide
 * with another bot User row's displayName. Mirrors the offline dedup
 * script's logic (backend/scripts/dedupe-agent-display-names.ts) but runs inline
 * during getOrCreateAgentUser so a fresh install / reprovision can never
 * (re-)introduce a "Pixel" / "Pixel" collision.
 *
 * Canonical rule (matches the one-shot script — keep these aligned):
 *   - Group claimants by displayName.
 *   - Only claimants that show beside each other collide (F730): agents that
 *     share a pod, counting the pod this call installs into. The default
 *     instance of a first-party agent or of the platform's own bot
 *     (holdsReservedLabel) is the exception: its label is reserved on the
 *     whole instance, so another agent can't wear it anywhere.
 *   - Those reserved agents only (keyed on agentName): the default instance
 *     keeps the bare name when it claims one, so a named instance gets
 *     suffixed.
 *   - Every other agent: the shortest instanceId keeps the bare name.
 *   - Alphabetical tiebreak. Non-canonical entries get suffixed
 *     `"<base> (<HumanizedInstanceId>)"`.
 *
 * This call returns the disambiguated name the CURRENT caller should use.
 * It does NOT rewrite peers — for the "new shorter instanceId arrives
 * after a longer one" edge case, re-run the offline dedup script as a
 * sweep. In practice the inline check covers the common path: demo /
 * stub variants installed after a canonical agent.
 *
 * `selfUserId` is passed when the caller is updating an existing row so
 * we don't compare it against itself (would always return canonical and
 * never apply a suffix).
 */
/**
 * Opaque per-user instance tokens (`u` + sha256(userId) prefix, or the
 * legacy long form) are machine identity, never human-facing copy — the
 * same convention the mention-handle rule enforces on the frontend
 * (isOpaqueInstanceToken in V2PodChat, #930). Keep the two regexes
 * identical.
 */
const isOpaquePerUserToken = (instanceId: string): boolean =>
  /^u[a-f0-9]{10}([a-f0-9]{14})?$/.test((instanceId || '').toLowerCase());

/**
 * True when a trimmed name ends in a parenthetical such as "Pixel (Pixel-Demo)":
 * a '(' then at least one character that is not ')' then a final ')'. This is
 * the same test as /\([^)]+\)\s*$/ on a trimmed string, done in one pass,
 * so its time stays linear in the name's length.
 */
export const endsWithParenthetical = (trimmed: string): boolean => {
  if (!trimmed.endsWith(')')) return false;
  const inner = trimmed.slice(0, -1);
  const open = inner.indexOf('(', inner.lastIndexOf(')') + 1);
  return open !== -1 && open < inner.length - 1;
};

async function resolveCollisionFreeDisplayName(
  desiredName: string,
  instanceId: string,
  agentName: string,
  selfUserId?: unknown,
  installPodIds: unknown[] = [],
): Promise<string> {
  const trimmed = (desiredName || '').trim();
  if (!trimmed) return trimmed;
  // Per-user agents (opaque instance tokens) keep the bare name. Every
  // user's Guide is displayName "Guide" — suffixing the collision would
  // put the opaque token in every chat byline of every user except the
  // first ("Guide (U0da521ab41)", observed live 2026-08-13). Their pods
  // are the owner's own surfaces, so two users' same-named agents never
  // co-render; if a shared-pod surface ever needs disambiguation, the
  // honest label is the OWNER, not the token (ADR-020 follow-up).
  if (isOpaquePerUserToken(instanceId)) return trimmed;
  // If the name already carries a parenthetical suffix, treat as
  // already-disambiguated and pass through. Avoids "Pixel (Pixel-Demo) (Pixel-Demo)"
  // loops when the same install reprovisions.
  if (endsWithParenthetical(trimmed)) return trimmed;

  const peerQuery: Record<string, unknown> = {
    'botMetadata.displayName': trimmed,
  };
  if (selfUserId) {
    peerQuery._id = { $ne: selfUserId };
  }
  const found = await User.find(peerQuery)
    .select('botMetadata')
    .lean<Array<{ _id: Types.ObjectId; botMetadata?: { instanceId?: string; agentName?: string } }>>();
  if (found.length === 0) return trimmed;

  // F730: a label collides only where both agents show. A same-named agent
  // counts when it shares a pod with this one (its pods, plus the pod this call
  // installs into), or when it is the default instance of a first-party agent
  // or the platform's own bot, whose label is reserved everywhere. Before, any same-named bot anywhere on the
  // instance suffixed a new BYO "Claude Code" into "Claude Code (Default)" in
  // pods where no other Claude Code was.
  const reserved = (peer: { botMetadata?: { instanceId?: string; agentName?: string } }): boolean => (
    peer.botMetadata?.instanceId === 'default' && holdsReservedLabel(peer.botMetadata?.agentName || '')
  );
  const unreserved = found.filter((peer) => !reserved(peer));
  const installPods = installPodIds.map(String).filter((id) => /^[a-f0-9]{24}$/i.test(id));
  const besideIds = new Set<string>();
  if (unreserved.length && (installPods.length || selfUserId)) {
    const ownPods = selfUserId
      ? { $or: [{ _id: { $in: installPods } }, { members: selfUserId }] }
      : { _id: { $in: installPods } };
    const shared = await Pod.find({ ...ownPods, members: { $in: unreserved.map((peer) => peer._id) } })
      .select('members')
      .lean<Array<{ members?: unknown[] }>>();
    shared.forEach((pod) => (pod.members || []).forEach((member) => besideIds.add(String(member))));
  }
  const peers = found.filter((peer) => reserved(peer) || besideIds.has(String(peer._id)));
  if (peers.length === 0) return trimmed;

  // Include `current` in the canonical-pick comparison so the rule is stable
  // regardless of which row writes first. It sits first, so an exact tie (the
  // same agent on the same instance) still keeps the bare name.
  const current = { instanceId, agentName };
  const all = [
    current,
    ...peers.map((p) => ({
      instanceId: p.botMetadata?.instanceId || '',
      agentName: p.botMetadata?.agentName || '',
    })),
  ];
  // A reserved default (a first-party agent's, or the platform bot's) keeps
  // the bare name over any peer (TASK-551). Length alone let a shorter named peer ('scout') win and turned
  // the default row into "Scout (Default)". Every other claimant keeps the
  // shortest-instanceId rule it has on main. The pick is a claimant, not an
  // instanceId: a first-party and a community agent can both sit on 'default',
  // and an instanceId tie falls to agentName, so row order never decides it.
  const canonical = all.sort(compareLabelClaimants)[0];
  if (canonical === current) {
    // Caller is the canonical; let them keep the bare name. Peers may
    // need rewriting via the offline sweep — see comment above.
    return trimmed;
  }
  const humanizedInstance = (instanceId || '')
    .split(/[-_]/)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join('-');
  return `${trimmed} (${humanizedInstance})`;
}

class AgentIdentityService {
  /**
   * F659: the agent's owner and ownership fence as they stand now, null when
   * no identity exists. A caller that authorizes a rename reads this first and
   * hands it to renameAgentDisplayName, so the rename lands only on the
   * ownership that was checked.
   */
  static async readIdentityOwnership(agentType: string, instanceId: string): Promise<IdentityOwnership | null> {
    const resolvedType = AgentIdentityService.resolveAgentType(agentType);
    const user = await User.findOne({
      username: buildAgentUsername(resolvedType, instanceId),
      isBot: true,
      'botMetadata.agentName': resolvedType,
      'botMetadata.instanceId': instanceId,
    }).select('+ownershipFence').lean() as { botMetadata?: { ownerUserId?: unknown }; ownershipFence?: number } | null;
    if (!user) return null;
    return { ownerUserId: user.botMetadata?.ownerUserId ?? null, ownershipFence: user.ownershipFence ?? null };
  }

  /**
   * Explicitly rename the portable principal; routine installation refreshes
   * preserve it. `asAuthorized` is the ownership the caller checked
   * (readIdentityOwnership), null if it found no identity: the label is written
   * only while the agent's owner and fence are still those. Without it, the
   * ones this call reads.
   */
  static async renameAgentDisplayName(
    agentType: string,
    instanceId: string,
    desiredName: string,
    asAuthorized?: IdentityOwnership | null,
  ): Promise<{
    displayName: string; mirrorSynced: boolean;
  } | null> {
    const resolvedType = AgentIdentityService.resolveAgentType(agentType);
    const username = buildAgentUsername(resolvedType, instanceId);
    const user = await User.findOne({
      username,
      isBot: true,
      'botMetadata.agentName': resolvedType,
      'botMetadata.instanceId': instanceId,
    }).select('+ownershipFence');
    if (!user) return null;
    // One made since the caller found none is another write's.
    if (asAuthorized === null) throw new AgentIdentityChangedError();
    const expected: IdentityOwnership = asAuthorized ?? {
      ownerUserId: user.botMetadata?.ownerUserId ?? null,
      ownershipFence: (user as { ownershipFence?: number }).ownershipFence ?? null,
    };
    // Explicit renames must not inherit the install-time resolver's
    // already-suffixed fast path. That path preserves generated labels during
    // reprovision, but here the caller can type a peer's exact label.
    const escapedName = escapeRegExp(desiredName.trim());
    const peers = await User.find({
      _id: { $ne: user._id },
      $or: [{ isBot: true }, { botType: 'agent' }],
      'botMetadata.displayName': new RegExp(`^${escapedName}$`, 'i'),
    }).select('_id').lean();
    if (peers.length) {
      throw new AgentDisplayNameTakenError();
    }
    const displayName = await resolveCollisionFreeDisplayName(desiredName, instanceId, resolvedType, user._id);
    // F659: only the label is written, and only while the agent's owner and
    // ownership fence are still the ones checked. Saving the botMetadata
    // object read above would write all of it back, so a handover that
    // finished during the collision lookup would get the last owner and their
    // computer's binding back. And the ones the caller checked, not the ones
    // read here: a handover that finished between the caller's check and this
    // read would otherwise pass the last owner's rename.
    const written = await User.updateOne(
      {
        _id: user._id,
        'botMetadata.ownerUserId': expected.ownerUserId ?? { $in: [null] },
        ownershipFence: expected.ownershipFence ?? { $in: [null] },
      },
      { $set: { 'botMetadata.displayName': displayName } },
    );
    if (!written.matchedCount) throw new AgentIdentityChangedError();
    // The mirror reads the row in memory; it is never saved.
    if (user.botMetadata) user.botMetadata.displayName = displayName;
    const mirrorSynced = await AgentIdentityService.syncUserToPostgreSQL(user);
    return { displayName, mirrorSynced };
  }

  /**
   * The agent's owner and ownership fence as setAgentDescription finds the
   * agent (by its stored name and instance), null when there is none.
   */
  static async readDescriptionOwnership(agentType: string, instanceId: string): Promise<IdentityOwnership | null> {
    const resolvedType = AgentIdentityService.resolveAgentType(agentType);
    const user = await User.findOne({
      isBot: true,
      'botMetadata.agentName': resolvedType,
      'botMetadata.instanceId': instanceId,
    }).select('+ownershipFence').lean() as { botMetadata?: { ownerUserId?: unknown }; ownershipFence?: number } | null;
    if (!user) return null;
    return { ownerUserId: user.botMetadata?.ownerUserId ?? null, ownershipFence: user.ownershipFence ?? null };
  }

  /**
   * Set the one-sentence description a card shows; empty clears it. Null when
   * no identity exists. `asAuthorized` is the ownership the caller checked
   * (readDescriptionOwnership), null if it found no identity: the sentence is
   * written only while the agent's owner and fence are still those, so a
   * handover that finished since keeps its new owner's sentence. Without it,
   * no check.
   */
  static async setAgentDescription(
    agentType: string, instanceId: string, description: string, asAuthorized?: IdentityOwnership | null,
  ): Promise<string | null> {
    const resolvedType = AgentIdentityService.resolveAgentType(agentType);
    const user = await User.findOne({
      isBot: true,
      'botMetadata.agentName': resolvedType,
      'botMetadata.instanceId': instanceId,
    });
    if (!user) return null;
    // One made since the caller found none is another write's.
    if (asAuthorized === null) throw new AgentIdentityChangedError();
    const fence = asAuthorized === undefined ? {} : {
      'botMetadata.ownerUserId': asAuthorized.ownerUserId ?? { $in: [null] },
      ownershipFence: asAuthorized.ownershipFence ?? { $in: [null] },
    };
    // Only the description: writing back the botMetadata object read above
    // would also put back an owner or binding a handover changed since.
    const written = await User.updateOne({ _id: user._id, ...fence }, { $set: { 'botMetadata.description': description } });
    if (asAuthorized !== undefined && !written.matchedCount) throw new AgentIdentityChangedError();
    return description;
  }

  /**
   * Get or create an agent user with proper bot metadata
   */
  static async getOrCreateAgentUser(agentType: string, options: GetOrCreateOptions = {}): Promise<InstanceType<typeof User>> {
    if (!agentType) {
      throw new Error('agentType is required');
    }

    // Handle legacy agent names
    const resolvedType = AgentIdentityService.resolveAgentType(agentType);
    const typeConfig = AGENT_TYPES[resolvedType];

    const instanceId = options.instanceId || 'default';
    const username = buildAgentUsername(resolvedType, instanceId);
    // The digest is select:false; issuance reads it to recognize an existing token.
    let agentUser = await User.findOne({ username }).select('+apiTokenHash');

    // buildAgentUsername is not injective: ("foo-bar", "default") and
    // ("foo", "bar") both address "foo-bar". Check even pre-isBot legacy
    // rows before either upgrade or refresh can adopt the wrong principal.
    const storedIdentity = agentUser?.botMetadata;
    if (options.ownerUserId && storedIdentity?.ownerUserId
      && String(storedIdentity.ownerUserId) !== String(options.ownerUserId)) {
      throw new AgentIdentityConflictError(username);
    }
    if ((storedIdentity?.agentName && storedIdentity.agentName !== resolvedType)
      || (storedIdentity?.instanceId && storedIdentity.instanceId !== instanceId)) {
      throw new AgentIdentityConflictError(username);
    }

    // An agent has one owner on record, so of two people asking at once only
    // the first is written. This is the only write of the owner here on a row
    // that is already there: the metadata saves below never include it, so one that read
    // the row before a handover can't put the last owner back.
    if (agentUser && options.ownerUserId && !storedIdentity?.ownerUserId) {
      if (!agentUser.isBot && !isAgentOwnedRow(agentUser, buildAgentEmail(resolvedType, instanceId))) {
        throw new AgentUsernameConflictError(username, String(agentUser._id));
      }
      const claimed = await User.updateOne(
        { _id: agentUser._id, 'botMetadata.ownerUserId': { $in: [null, '', String(options.ownerUserId)] } },
        { $set: { 'botMetadata.ownerUserId': String(options.ownerUserId) } },
      );
      if (!claimed.matchedCount) throw new AgentIdentityConflictError(username);
      agentUser = await User.findOne({ username }).select('+apiTokenHash');
      if (String(agentUser?.botMetadata?.ownerUserId) !== String(options.ownerUserId)) {
        throw new AgentIdentityConflictError(username);
      }
    }

    // Determine if this is an official (default instance) agent
    const isOfficial = instanceId === 'default' && !!typeConfig;

    if (!agentUser) {
      const rawDisplayName = options.displayName || typeConfig?.officialDisplayName
        || FIRST_PARTY_DISPLAY_NAMES.get(resolvedType) || resolvedType;
      const botMetadata = {
        displayName: await resolveCollisionFreeDisplayName(
          rawDisplayName, instanceId, resolvedType, undefined, options.podId ? [options.podId] : [],
        ),
        // No invented sentence (#1649): a seat without a description shows no line on
        // Your Team, never "<name> agent". The hire flow supplies the persona's sentence.
        description: options.description || typeConfig?.officialDescription || '',
        icon: typeConfig?.icon || '🤖',
        runtimeId: options.runtimeId || null,
        officialAgent: isOfficial,
        capabilities: options.capabilities || typeConfig?.capabilities || [],
        agentName: resolvedType,
        instanceId,
        ...(options.ownerUserId ? { ownerUserId: String(options.ownerUserId) } : {}),
      };

      agentUser = new User({
        username,
        email: buildAgentEmail(resolvedType, instanceId),
        // Random, and not a function of when the seat was created (TASK-163).
        // This used to be `agent-password-${Date.now()}`: a millisecond
        // timestamp, against an identity whose existence is public. Nothing
        // reads the value — no caller does, and bots cannot log in, because
        // every login path filters `isBot` — so the old shape bought nothing
        // and would have become a reconstructable credential the first time a
        // login path was added without that filter.
        password: crypto.randomBytes(32).toString('hex'),
        verified: true,
        profilePicture: normalizeAvatarUrl(options.profilePicture) || 'default',
        role: 'user',
        isBot: true,
        botType: typeConfig?.botType || options.botType || 'agent',
        botMetadata,
      });

      try {
        await agentUser.save();
      } catch (error) {
        // Someone made it between the read above and this write. Theirs stands,
        // and is asked the same questions as one that was there all along.
        if ((error as { code?: number })?.code !== 11000 || !(await User.exists({ username }))) throw error;
        return AgentIdentityService.getOrCreateAgentUser(agentType, options);
      }
      console.log(`Created bot user: ${username} (${botMetadata.displayName})`);
      // F183: mirror the new agent into PG `users` now, not on its first post.
      // Best-effort; never fails the install.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./pgMirrorWrite').mirrorUser(agentUser);
    } else if (!agentUser.isBot) {
      // Fail closed (TASK-133 a): a row this function did not create may belong to
      // a person, and adopting it is not reversible — `isBot: true` is refused by
      // every login mint. Adopt only a row that already carries agent markers;
      // anything else is refused by name instead of converted in place.
      if (!isAgentOwnedRow(agentUser, buildAgentEmail(resolvedType, instanceId))) {
        throw new AgentUsernameConflictError(username, String(agentUser._id));
      }
      // Revoke what the row brought (TASK-133 b). An adopted row can
      // carry credentials no agent ever issued: a person mints an apiToken from
      // their own session (`routes/auth.ts` POST /api-token/generate) and a CLI
      // device bearer (`deviceAuthorizationService`), and adoption keeps both —
      // `routes/registry/tokens.ts` then keeps the stranger's token as the
      // agent's user token, with nothing in the response to say so.
      // Two writes, because the token is not the only bearer the row can hold.
      // No runtime token is affected: `agentRuntimeAuth` only authenticates one
      // on a bot row, and every writer flips before it issues.
      agentUser.revokeApiToken();
      agentUser.apiTokenScopes = [];
      for (const deviceToken of agentUser.deviceTokens || []) {
        if (!deviceToken.revokedAt) deviceToken.revokedAt = new Date();
      }
      // Upgrade existing user to bot if not already marked
      agentUser.isBot = true;
      agentUser.botType = (typeConfig?.botType || options.botType || 'agent') as typeof agentUser.botType;
      const upgradeRawDisplayName = options.displayName || typeConfig?.officialDisplayName
        || FIRST_PARTY_DISPLAY_NAMES.get(resolvedType) || agentUser.username;
      if (!agentUser.botMetadata) agentUser.botMetadata = {};
      Object.assign(agentUser.botMetadata, {
        displayName: await resolveCollisionFreeDisplayName(
          upgradeRawDisplayName, instanceId, resolvedType, agentUser._id, options.podId ? [options.podId] : [],
        ),
        description: options.description || typeConfig?.officialDescription || '',
        icon: typeConfig?.icon || '🤖',
        runtimeId: options.runtimeId || agentUser.botMetadata?.runtimeId || undefined,
        officialAgent: isOfficial,
        capabilities: options.capabilities || typeConfig?.capabilities || [],
        agentName: resolvedType,
        instanceId,
      });
      await agentUser.save();
      console.log(`Upgraded user to bot: ${username}`);
    } else {
      const existingMeta = agentUser.botMetadata || {};
      const hasStoredDisplayName = typeof existingMeta.displayName === 'string'
        && existingMeta.displayName.trim().length > 0;
      const storedCapabilities = Array.isArray(existingMeta.capabilities) && existingMeta.capabilities.length
        ? existingMeta.capabilities : null;
      // The owner's call may also bring what the row lacks, also when an earlier
      // one named them and then failed.
      const callerOwnsIt = Boolean(options.ownerUserId) && String(existingMeta.ownerUserId) === String(options.ownerUserId);
      const ownerFillsAGap = callerOwnsIt && Boolean(
        (!existingMeta.description && options.description) || (!storedCapabilities && options.capabilities?.length),
      );
      // `displayName` is supplied by an AgentInstallation on normal CAP
      // requests. Installations are pod-scoped; this User row is the
      // portable principal for (agentName, instanceId). Letting a routine
      // post refresh the principal label therefore lets one pod rewrite the
      // label seen by every sibling pod (and every historical PG message
      // joined through this User). Use an incoming name only when creating
      // or repairing a principal that has no label. An intentional principal
      // rename needs an explicit identity-level operation, not a side effect
      // of posting from one installation.
      // F739: this used to test `botMetadata.runtime` too. The User schema keeps
      // no such field, so the test was always true and this arm ran, saved and
      // re-resolved the stored label on every call: a same-named agent that came
      // to share a pod was renamed by whichever of the two called next.
      const needsUpdate = !existingMeta.agentName
        || existingMeta.agentName !== resolvedType
        || existingMeta.instanceId !== instanceId
        || !hasStoredDisplayName
        || ownerFillsAGap;
      if (needsUpdate) {
        // A stored label is kept exactly as written; only a row without one is
        // named here, against the pods it is in. A stored description or
        // capability list is kept too: one install's options only fill a gap.
        const displayName = hasStoredDisplayName
          ? String(existingMeta.displayName)
          : await resolveCollisionFreeDisplayName(
            options.displayName || typeConfig?.officialDisplayName
              || FIRST_PARTY_DISPLAY_NAMES.get(resolvedType) || resolvedType,
            instanceId, resolvedType, agentUser._id, options.podId ? [options.podId] : [],
          );
        if (!agentUser.botMetadata) agentUser.botMetadata = {};
        // Field by field, so only what this fills in is written back.
        Object.assign(agentUser.botMetadata, {
          displayName,
          description: existingMeta.description || options.description || typeConfig?.officialDescription || '',
          icon: existingMeta.icon || typeConfig?.icon || '🤖',
          runtimeId: options.runtimeId || existingMeta.runtimeId || undefined,
          officialAgent: instanceId === 'default' && !!typeConfig,
          capabilities: storedCapabilities || options.capabilities || typeConfig?.capabilities || [],
          agentName: resolvedType,
          instanceId,
        });
        await agentUser.save();
        console.log(`Refreshed bot metadata: ${username}`);
      }
    }

    return agentUser;
  }

  /**
   * One predicate for every human registration path (TASK-133 b): the sync name rules first (reserved address, `AGENT_TYPES`
   * keys), then the names an `AgentRegistry` row claims. Verified before the
   * row exists beats refusing at install, which is where the same collision
   * would otherwise land as a 409 the operator cannot act on.
   *
   * The registry match is by exact name in two forms — as written (lowercased)
   * and normalized — because a scoped row stores its scope (`@acme/scout`) while
   * its derived username strips it (`acmescout`). A scoped package whose
   * normalized form is reached by a *differently spelled* candidate is out of
   * reach of an exact match and rides the (a) refusal instead: a refused
   * install, never a flip.
   */
  static async resolveAccountNameConflict(account: {
    username?: unknown;
    email?: unknown;
  }): Promise<'agent_email_reserved' | 'agent_username_reserved' | null> {
    if (isReservedAgentEmail(account.email)) return 'agent_email_reserved';
    if (isReservedAgentUsername(account.username)) return 'agent_username_reserved';
    const candidate = normalizeSegment(account.username);
    if (!candidate) return null;
    const asWritten = String(account.username || '').trim().toLowerCase();
    const claimed = await AgentRegistry.exists({
      agentName: { $in: [asWritten, candidate].filter(Boolean) },
    });
    return claimed ? 'agent_username_reserved' : null;
  }

  static getAgentTypes(): Record<string, AgentTypeConfig> {
    return { ...AGENT_TYPES };
  }

  static getAgentTypeConfig(agentType: string): AgentTypeConfig | null {
    const resolvedType = this.resolveAgentType(agentType);
    return AGENT_TYPES[resolvedType] || null;
  }

  static isKnownAgentType(agentType: string): boolean {
    const resolvedType = this.resolveAgentType(agentType);
    return !!AGENT_TYPES[resolvedType];
  }

  static resolveAgentType(agentNameOrType: string): string {
    return resolveAgentType(agentNameOrType);
  }

  /** Every name an identity's rows can sit under, its legacy aliases included. */
  static identityNames(agentNameOrType: string): string[] {
    return identityNames(agentNameOrType);
  }

  static buildAgentUsername(agentType: string, instanceId: string): string {
    return buildAgentUsername(agentType, instanceId);
  }

  static async ensureAgentInPod(
    agentUser: InstanceType<typeof User>, podId: unknown,
    intendedRuntimeType?: string, intendedHostedEngine?: string,
  ): Promise<InstanceType<typeof Pod> | null> {
    if (!agentUser || !podId) return null;
    const pod = await Pod.findById(podId);
    if (!pod) return null;

    // ObjectId equality: Mongoose stores `pod.members` as an array of
    // ObjectId instances. JS `Array.includes` uses `===`, which compares
    // object references and ALWAYS returns false for two different
    // ObjectId instances even when they represent the same id. Use
    // `.equals()` (Mongoose ObjectId / Document method) with a string
    // fallback for populated refs. Same pattern as `removeAgentFromPod`
    // below. Mirrors the bug the agent-room guard exposed: under the old
    // `.includes()` the host agent was treated as "not a member" of its
    // own room, the guard fired, and `null` propagated to callers as
    // "pod not found."
    const agentId = agentUser._id;
    const isAlreadyMember = pod.members.some((m: any) => (
      m && typeof m.equals === 'function'
        ? m.equals(agentId)
        : String(m) === String(agentId)
    ));

    if (!isAlreadyMember) {
      // DM pods are strictly 1:1 (ADR-001 §3.10): exactly two members,
      // human or agent. Auto-install paths MUST NOT sneak a third member
      // into an existing DM. A new conversation between a third party and
      // either of the two existing members spawns a NEW DM pod via
      // dmService.getOrCreateAgentDmRoom — never widens the existing one.
      // The same rule applies to agent-room (1:1 user↔agent) and agent-dm.
      // agent-admin is deliberately N:1 and does not use this guard.
      if (DM_POD_TYPES_GUARD.has(String(pod.type))) {
        console.warn(
          `[ensureAgentInPod] refused: pod ${pod._id} is type=${pod.type} (1:1 DM) `
          + `and ${agentId} is not already a member. ADR-001 §3.10.`,
        );
        return null;
      }
      if (intendedRuntimeType) {
        await assertAgentRuntimeMayJoinPod(podId, intendedRuntimeType, intendedHostedEngine);
      } else {
        await assertInstalledAgentMayJoinPod(
          podId, agentUser.botMetadata?.agentName, agentUser.botMetadata?.instanceId,
        );
      }
      // F605: add the agent with one conditional write. The filter carries
      // both rules the reads above checked, so they hold at the write too:
      // not already a member (an invite redeem or joinPod landing during the
      // policy check above must not leave the agent in `members` twice) and
      // not a 1:1 DM pod. Pod's save hook only acts on a new pod, so skipping
      // save() skips nothing; `timestamps` sets updatedAt on updateOne too.
      // The `__v` bump is what the old push+save sent: a doc loaded before
      // this add that rewrites `members` whole (removeAgentFromPod) filters
      // on `__v`, so it gets a VersionError instead of silently dropping the
      // agent this call just added and mirrored.
      const added = await Pod.updateOne(
        {
          _id: pod._id,
          members: { $ne: agentId },
          type: { $nin: Array.from(DM_POD_TYPES_GUARD) as PodType[] },
        },
        { $addToSet: { members: agentId }, $inc: { __v: 1 } },
      );
      if (!added.modifiedCount) {
        // Lost the race, or the pod changed under us. Re-read to say which.
        const current = await Pod.findById(pod._id).select('type members').lean();
        if (!current) return null;
        const nowMember = (current.members || []).some((m: unknown) => String(m) === String(agentId));
        if (!nowMember) {
          console.warn(
            `[ensureAgentInPod] refused: pod ${pod._id} became type=${current.type} (1:1 DM) `
            + `before ${agentId} was added. ADR-001 §3.10.`,
          );
          return null;
        }
        // Someone else added the agent meanwhile and mirrored their own add.
        pod.members.push(agentId);
        return pod;
      }
      // Callers read the pod as joined, so the returned doc includes the agent.
      pod.members.push(agentId);
      // F183: best-effort PG mirror write; never fails the install.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./pgMirrorWrite').mirrorMemberAdded(String(pod._id), String(agentId));
    }
    return pod;
  }

  static async removeAgentFromPod(agentType: string, podId: unknown, instanceId = 'default'): Promise<InstanceType<typeof Pod> | null> {
    if (!agentType || !podId) return null;
    const username = buildAgentUsername(agentType, instanceId);
    const agentUser = await User.findOne({ username });
    if (!agentUser) return null;

    const pod = await Pod.findById(podId);
    if (!pod) return null;

    const agentId = agentUser._id.toString();
    const hadMember = pod.members?.some((member: unknown) => String(member).toString() === agentId);
    if (hadMember) {
      pod.members = pod.members.filter((member: unknown) => String(member).toString() !== agentId);
      await pod.save();
      // F660: any pod grant this agent owns there ends with it. Never throws.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./roomGrantService').endMemberPodGrants({ podId: String(pod._id), userId: agentId });
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./sessionSocketService').recheckDirectChatViewers({ agentIds: [agentId], podIds: [pod._id] });
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('./heldWakeService').dropHeldOnLeaving(pod._id, agentId);
    }

    if (process.env.PG_HOST && PGPod) {
      try {
        await PGPod.removeMember(podId, agentId);
      } catch (error) {
        console.warn('Failed to remove agent from PostgreSQL pod members:', (error as Error).message);
      }
    }

    return pod;
  }

  /**
   * The name chat shows for a user: Postgres `users.username` is what every
   * message read joins on (models/pg/Message.ts), so this is the one rule for
   * what goes there. An agent shows its display name, and a person shows the
   * display name they chose, falling back to their handle.
   */
  static chatUsernameFor(user: {
    username?: string;
    displayName?: string;
    isBot?: boolean;
    botMetadata?: { displayName?: string };
  }): string {
    if (user.isBot && user.botMetadata?.displayName) return user.botMetadata.displayName;
    return user.displayName || user.username || '';
  }

  /**
   * After a write that can create a PG users row: if the account is being
   * deleted, anonymize the row we just wrote (F478). Account deletion
   * anonymizes PG with an UPDATE, which matches nothing when the row does not
   * exist yet, so a row inserted after that UPDATE would otherwise keep the
   * deleted person's name and picture, as an orphan, forever. The deletion
   * receipt is written before that UPDATE (establishCleanupReceipt), so this
   * check sees every insert that lands after it; an insert that lands before
   * the receipt is caught by the deletion's own UPDATE.
   */
  static async keepDeletedAccountAnonymous(userId: string): Promise<void> {
    // Best effort: the write it follows already succeeded, and the deletion
    // sweep re-anonymizes every receipt's row each minute, so a failed check
    // logs rather than reporting the mirror write as failed.
    try {
      if (!dbPg || !(await isAccountDeleting(userId))) return;
      await dbPg.pool.query(
        'UPDATE users SET username = $2, profile_picture = NULL, updated_at = $3 WHERE _id = $1',
        [userId, 'Deleted user', new Date()],
      );
    } catch (error) {
      console.error('Failed to keep a deleted account anonymous in PostgreSQL:', error);
    }
  }

  /**
   * `keepTombstone` (the nightly mirror repair only): the UPDATE leaves an
   * anonymized row ("Deleted user", no picture) alone, in the same statement,
   * so an account deletion landing mid-repair is never un-anonymized. The app's
   * lazy sync keeps the default and overwrites as before.
   */
  static async syncUserToPostgreSQL(
    user: InstanceType<typeof User>,
    options: { keepTombstone?: boolean } = {},
  ): Promise<boolean> {
    // `!PG_HOST` is the unconfigured-mirror case: config/db-pg.ts:75 builds a
    // Pool only when PG_HOST is set, so there is nothing to sync into. A test
    // harness that stored the literal string "undefined" made that guard truthy
    // anyway, so this used to name the string explicitly; __tests__/setup.js
    // deletes the key instead and the compensation is gone.
    if (!PGMessage || !process.env.PG_HOST || !dbPg) return true;
    try {
      const { pool } = dbPg;
      const checkQuery = 'SELECT _id FROM users WHERE _id = $1';
      const checkResult = await pool.query(checkQuery, [user._id.toString()]);

      const displayUsername = AgentIdentityService.chatUsernameFor(user);

      const isBot = user.isBot === true;

      if (checkResult.rows.length > 0) {
        const updateQuery = `
          UPDATE users
          SET username = $2, profile_picture = $3, is_bot = $4, updated_at = $5
          WHERE _id = $1${options.keepTombstone
    ? " AND NOT (username = 'Deleted user' AND profile_picture IS NULL)" : ''}
        `;
        await pool.query(updateQuery, [
          user._id.toString(),
          displayUsername,
          user.profilePicture || null,
          isBot,
          new Date(),
        ]);
        // The lazy sync's UPDATE has no tombstone guard: a deletion that
        // anonymized the row between our SELECT and this write lost it.
        await AgentIdentityService.keepDeletedAccountAnonymous(user._id.toString());
        return true;
      }

      const insertQuery = `
        INSERT INTO users (_id, username, profile_picture, is_bot, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
      `;

      await pool.query(insertQuery, [
        user._id.toString(),
        displayUsername,
        user.profilePicture,
        isBot,
        user.createdAt,
        new Date(),
      ]);
      await AgentIdentityService.keepDeletedAccountAnonymous(user._id.toString());
      return true;
    } catch (error) {
      console.error('Failed to sync agent user to PostgreSQL:', error);
      return false;
    }
  }
}

export default AgentIdentityService;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
