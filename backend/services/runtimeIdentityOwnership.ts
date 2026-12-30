/**
 * Who may hold a credential for an agent identity.
 *
 * A runtime token belongs to an agent identity (agentName, instanceId), and
 * runtime auth authorizes that token in EVERY pod where the identity has an
 * active installation, whoever installed it (agentRuntimeAuth). So holding the
 * credential for an identity installed by several users means acting in all of
 * their pods. Minting one, or force-rotating it, must therefore require owning
 * the identity outright.
 *
 * SOLE-INSTALLER rule (ruling on #1315, first applied to daemon
 * adoption). Two clauses, both must hold:
 *   - an active installation of the identity installedBy the owner exists;
 *   - no active installation of it exists installedBy anyone else, and no
 *     paused one in a pod either: resuming a row runs no key check, so a key
 *     minted beside another person's paused row would act in their pod as soon
 *     as it runs again.
 * A DM's row is a conversation projection, not ownership: it names whoever
 * opened the DM (dmService, except for a hosted agent's), so it satisfies
 * neither clause. That covers both DM_POD_TYPES_GUARD types. `agent-admin` isn't
 * one of them, and its rows count. The one difference between the two: an
 * `agent-room` row carries the agent's runtime, so an agent can be left with
 * nothing else, and then the person on record as its owner still stands on
 * their own DM (ownershipInstallations).
 *
 * An agent on record as someone else's (`botMetadata.ownerUserId`) is theirs
 * even when no row of theirs is left, until their account is gone.
 *
 * The negative clause stops a shared identity (two humans each installed it)
 * from being bound to, or minted by, one person. Once #609 gives per-owner
 * identities it becomes redundant rather than wrong, so it stays.
 *
 * An agent and its legacy aliases are one identity: one bot user, one key. So
 * every question here covers each name the identity goes by (identityNames),
 * the same names a key acts under. A row a mention wrote names whoever typed
 * it, so it is never that person's claim. The platform's own agent belongs to
 * no installer at all (isPlatformAgent). An admin has their own rule, below
 * (adminKeyCheck).
 *
 * Moved here from routes/agentBinding.ts on 2026-10-14, so the daemon routes
 * and the token routes share one rule. Setting a push webhook URL (install and
 * agent-config routes) applies it too.
 */

import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { installationIdentityFilter, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { identityNames, isPersonRunBuiltIn, isPlatformAgent, resolveAgentType } from './agentNames';
import { PERSONAL_POD_TYPES } from './podTypePolicyService';

export type OwnershipFailure = 'owner_installation_missing' | 'another_installer' | 'unknown_installer' | 'platform_agent'
  | 'held_before';

type OwnershipCheck =
  | { owned: true }
  | { owned: false; failure: OwnershipFailure };

const RUNTIME_INSTALLATION_COLLATION = { locale: 'en', strength: 2 };

type RuntimeInstallation = {
  _id?: unknown; installedBy?: unknown; podId?: unknown; config?: { autoJoinSource?: unknown } | null;
};

/** The owner on the bot's own record. */
const recordedOwner = async (agentName: string, instanceId: string): Promise<string | null> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentIdentityService = require('./agentIdentityService');
  const bot = await User.findOne({
    username: AgentIdentityService.buildAgentUsername(resolveAgentType(agentName), instanceId),
    isBot: true,
  }).select('botMetadata.ownerUserId').lean();
  return bot?.botMetadata?.ownerUserId ? String(bot.botMetadata.ownerUserId) : null;
};

/** The owner on the bot's record while their account is here, else the registry's publisher. Neither is a guest. */
export const isIdentityOwnerOnRecord = async (userId: unknown, agentName: string, instanceId: string): Promise<boolean> => {
  const owner = await recordedOwner(agentName, instanceId);
  // One a publisher's reader installed, or was handed, is that person's.
  if (owner === String(userId)) return true;
  if (owner && !(await goneInstallers([owner])).has(owner)) return false;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentRegistry } = require('../models/AgentRegistry');
  // The entry of the agent itself: one published under an older name says nothing about it.
  const entry = await AgentRegistry.findOne({ agentName: resolveAgentType(agentName) })
    .select('publisher.userId').lean();
  return Boolean(entry?.publisher?.userId) && String(entry.publisher.userId) === String(userId);
};

const ACTIVE_ROWS = { status: 'active' };
const PLACED_ROWS = { status: { $ne: 'uninstalled' } };
const KEPT_ROWS = {};

/** An identity's rows of one reading, under every name it goes by, and the type of each that sits in a DM. */
const identityRows = async (agentName: string, instanceId: string, reading: Record<string, unknown>) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const Pod = require('../models/Pod');
  const installations: RuntimeInstallation[] = await AgentInstallation.find({
    ...installationIdentityFilterForNames(identityNames(agentName), instanceId), ...reading,
  })
    .collation(RUNTIME_INSTALLATION_COLLATION).select('installedBy podId config.autoJoinSource').lean();
  const dmPods = await Pod.find({
    _id: { $in: installations.map((installation) => installation.podId).filter(Boolean) },
    type: { $in: ['agent-dm', 'agent-room'] },
  }).select('_id type').lean();
  const dmPodTypes = new Map<string, string>(
    dmPods.map((pod: { _id: unknown; type?: string }) => [String(pod._id), String(pod.type)]),
  );
  return { installations, dmPodTypes };
};

/**
 * The rows that speak to who owns an identity, as `userId` asks: active ones
 * unless `reading` says otherwise. Rows in other pods answer that alone. When an identity is down to agent-rooms, the
 * owner on record has their own DM's row, and other people's DMs don't count
 * against them. For anyone else their own DM is still not an installation, and
 * other people's rows still stand in their way, so nobody takes over an agent
 * by being the last one talking to it.
 *
 * A row a mention wrote is dropped when it is the caller's: they typed the
 * name, they didn't install the agent. The owner on record keeps it once no
 * other row is left, since it isn't the mention that makes the agent theirs. Someone else's still counts against the
 * caller, since the agent does act in that person's pod.
 */
const ownershipInstallations = async (
  userId: unknown, agentName: string, instanceId: string, reading: Record<string, unknown> = ACTIVE_ROWS,
): Promise<RuntimeInstallation[]> => {
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, reading);
  const isCallers = (installation: RuntimeInstallation) => String(installation.installedBy) === String(userId);
  const inPods = installations.filter((installation) => !dmPodTypes.has(String(installation.podId)));
  const isMention = (installation: RuntimeInstallation) => isCallers(installation)
    && installation.config?.autoJoinSource === 'mention-resolution';
  const standing = inPods.filter((installation) => !isMention(installation));
  if (standing.length) return standing;
  const rooms = installations.filter((installation) => dmPodTypes.get(String(installation.podId)) === 'agent-room');
  if (!rooms.length && !inPods.length) return [];
  return await isIdentityOwnerOnRecord(userId, agentName, instanceId)
    ? [...inPods, ...rooms.filter(isCallers)]
    : rooms.filter((installation) => !isCallers(installation));
};

/**
 * Other people's paused rows in pods. They count against the owner with the
 * active ones (the sole-installer rule above). A handover whose pod rows were
 * all paused, and a pod row the old owner added while it ran, is one way to
 * get there. DM rows never count, and neither does a row whose installer is
 * gone: their account removed, or its deletion under way (a receipt, which
 * is written once the deletion can't be called off, before it pauses that
 * person's rows). They can't resume those rows, so the owner who stays isn't
 * held by them. Not the deletion request's own marker: a deletion whose
 * billing step fails takes it back, and the person carries on. A row with no
 * installer on record still counts.
 */
/**
 * Of these installers, the ones who are gone: their deletion is past calling
 * off (its receipt is written), or their account no longer exists. An id that
 * isn't a user id is never gone.
 */
export const goneInstallers = async (installerIds: unknown[]): Promise<Set<string>> => {
  const ids = [...new Set(installerIds.filter((id) => id && mongoose.isValidObjectId(id)).map(String))];
  if (!ids.length) return new Set();
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AccountDeletion = require('../models/AccountDeletion');
  const [present, leaving] = await Promise.all([
    User.find({ _id: { $in: ids } }).select('_id').lean(),
    AccountDeletion.find({ _id: { $in: ids } }).select('_id').lean(),
  ]);
  const gone = new Set<string>(leaving.map((receipt: { _id: unknown }) => String(receipt._id)));
  const exists = new Set(present.map((user: { _id: unknown }) => String(user._id)));
  ids.filter((id) => !exists.has(id)).forEach((id) => gone.add(id));
  return gone;
};

/**
 * Why the agent's record keeps it from being `userId`'s, read once. It is on
 * record as someone else's who is still here (their rows can go with a pod; the
 * record stays), or it is a built-in name another person has had, where whoever
 * is left doesn't become the owner (services/agentHolder, hadAnotherPerson).
 */
export const recordFailure = async (
  userId: unknown, agentName: string, instanceId: string,
): Promise<OwnershipFailure | null> => {
  const owner = await recordedOwner(agentName, instanceId);
  if (owner === String(userId)) return null;
  if (owner && !(await goneInstallers([owner])).has(owner)) return 'another_installer';
  if (!isPersonRunBuiltIn(agentName)) return null;
  // Required here, since agentHolder reads this file.
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { hadAnotherPerson, ownerOnAccount } = require('./agentHolder');
  if (!await hadAnotherPerson(userId, agentName, instanceId)) return null;
  // An account that was never marked as an agent's can name an owner too, and recordedOwner doesn't read it.
  const unmarkedOwner = await ownerOnAccount(agentName, instanceId);
  // Handed to them since the first read.
  if (unmarkedOwner === String(userId)) return null;
  return unmarkedOwner && !(await goneInstallers([unmarkedOwner])).has(unmarkedOwner) ? 'another_installer' : 'held_before';
};

const pausedPodRowsOfOthers = async (
  ownerUserId: unknown, agentName: string, instanceId: string,
): Promise<RuntimeInstallation[]> => {
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, { status: 'paused' });
  const others = installations.filter((installation) => !dmPodTypes.has(String(installation.podId))
    && String(installation.installedBy) !== String(ownerUserId));
  const gone = await goneInstallers(others.map((installation) => installation.installedBy));
  return others.filter((installation) => !gone.has(String(installation.installedBy)));
};

/**
 * Whether someone other than `userId`, and not gone themselves, still has this
 * identity placed (active or paused). A DM's row names whoever opened the DM,
 * so it counts only when `userId` never had more than a DM either.
 */
export const othersStillHold = async (userId: unknown, agentName: string, instanceId: string): Promise<boolean> => {
  const theirs = (row: RuntimeInstallation) => String(row.installedBy) === String(userId);
  const kept = await identityRows(agentName, instanceId, KEPT_ROWS);
  const onlyDms = !kept.installations.some((row) => theirs(row) && !kept.dmPodTypes.has(String(row.podId)));
  const placed = await identityRows(agentName, instanceId, PLACED_ROWS);
  const others = placed.installations.filter((row) => !theirs(row)
    && (onlyDms || !placed.dmPodTypes.has(String(row.podId))));
  const gone = await goneInstallers(others.map((row) => row.installedBy));
  return others.some((row) => !gone.has(String(row.installedBy)));
};

/**
 * One runtime per agent identity: it runs in process or it holds a token. The
 * issuers (routes/registry/tokens.ts) refuse an identity with an in-process
 * installation. The routes that write an in-process installation ask this
 * instead: before the write, and again after it, taking the row back. Every
 * installation counts, whatever its status: a key on a stopped row is still a
 * key. Reads the runtime tokens on the bot user and on its installations, and
 * the bot's user token.
 */
export const identityHoldsRuntimeToken = async (agentName: string, instanceId: string): Promise<boolean> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentIdentityService = require('./agentIdentityService');
  const username = AgentIdentityService.buildAgentUsername(
    AgentIdentityService.resolveAgentType(agentName), instanceId,
  );
  const botHolds = await User.exists({
    username,
    isBot: true,
    $or: [{ 'agentRuntimeTokens.0': { $exists: true } }, { apiTokenHash: { $type: 'string' } }],
  });
  if (botHolds) return true;
  const sibling = await AgentInstallation.findOne({
    ...installationIdentityFilterForNames(identityNames(agentName), instanceId), 'runtimeTokens.0': { $exists: true },
  })
    .collation(RUNTIME_INSTALLATION_COLLATION).select('_id').lean();
  return Boolean(sibling);
};

/** The refusal body for an in-process write on an identity that holds a token. */
export const RUNTIME_TOKEN_HELD = {
  code: 'runtime_token_held',
  error: 'This agent already holds a token, so it can\'t run on Commonly as well. '
    + 'Revoke the token first, or use a different name.',
} as const;

/**
 * RUNTIME_TOKEN_HELD for a row that already exists, where a different name is
 * no answer. It names what this caller can do: the revoke route if they pass
 * its rule (DELETE .../tokens, routes/registry/agent-tokens.ts), who can if not.
 */
export const heldTokenOnRowRefusal = ({ podId, agentName, instanceId, mayRevoke }: {
  podId: string; agentName: string; instanceId: string; mayRevoke: boolean;
}) => {
  const held = 'This agent holds a token, so it can\'t run on Commonly as well.';
  if (!mayRevoke) {
    return {
      code: RUNTIME_TOKEN_HELD.code,
      error: `${held} Only its sole installer or an instance admin can revoke that token.`,
    };
  }
  return {
    code: RUNTIME_TOKEN_HELD.code,
    error: `${held} Revoke its tokens, which disconnects anything using them, then set it active again.`,
    revoke: {
      method: 'DELETE',
      path: `/api/registry/pods/${encodeURIComponent(podId)}/agents/${encodeURIComponent(agentName)}`
        + `/tokens?instanceId=${encodeURIComponent(instanceId)}`,
    },
  };
};

/**
 * Nothing active and something uninstalled: the install paths revoke what such
 * an identity left behind (revokeRuntimeTokensAfterLastUninstall). The per-token
 * routes can't reach it first, since each needs an active row; the whole-identity
 * revoke can, on a paused one, which only does the same thing sooner.
 */
export const identityIsDormant = async (agentName: string, instanceId: string): Promise<boolean> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const statusRow = (status: string) => AgentInstallation.exists(
    { agentName, instanceId, status }, { collation: RUNTIME_INSTALLATION_COLLATION },
  );
  return Boolean(await statusRow('uninstalled')) && !(await statusRow('active'));
};

// resumeOp too (F659): a write that sets a row active drops an unfinished
// resume's stamp. If that write is taken back and the resume then fails, the
// resume's put-back matches the row only by its stamp, so the stamp has to be
// there for the row to be paused again.
const RESTORED_FIELDS = [
  'status', 'staleSince', 'version', 'displayName', 'scopes', 'config', 'githubIssueWrite', 'installedBy',
  'resumeOp', 'hostedChatsLeftAt',
];

/** A stored value as plain JSON with sorted keys, so two reads of one value compare equal. */
const comparable = (value: unknown): unknown => {
  if (value instanceof Map) return comparable(Object.fromEntries(value));
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') {
    if (typeof (value as { toHexString?: unknown }).toHexString === 'function') return String(value);
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, item]) => [name, comparable(item)]));
  }
  return value ?? null;
};
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
const plainConfig = (config: unknown): Record<string, unknown> => {
  if (config instanceof Map) return Object.fromEntries(config);
  return config && typeof config === 'object' ? { ...(config as Record<string, unknown>) } : {};
};
const isPlainObject = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
  && !(value instanceof Map) && typeof (value as { toHexString?: unknown }).toHexString !== 'function'
);
/**
 * `now` with what a write changed (`before` to `left`) put back, wherever `now` still holds what
 * the write left. It looks inside objects, so a later edit of one setting doesn't keep its neighbours.
 */
const withoutWrite = (now: unknown, left: unknown, before: unknown): unknown => {
  if (sameValue(now, left)) return before;
  if (!isPlainObject(now) || !isPlainObject(left)) return now;
  const was = isPlainObject(before) ? before : {};
  const names = new Set([...Object.keys(now), ...Object.keys(left), ...Object.keys(was)]);
  const kept = [...names].map((name) => [name, withoutWrite(now[name], left[name], was[name])] as const)
    .filter(([, value]) => value !== undefined);
  return kept.length || isPlainObject(before) ? Object.fromEntries(kept) : before;
};
/** The config keys that decide whether a row runs in process (hostedEngine.configRunsInProcess). */
const IN_PROCESS_CONFIG_KEYS = ['runtime', 'hosted'];

/**
 * Undo an installation write, as the issuer takes a token back after its own
 * re-check. `previous` is the row as it stood before the write, null if there
 * was none. `onlyIf` narrows the undo to a row still as the write left it, so
 * a change that landed since (a handover's cutover, a reinstall) stands.
 *
 * `asLeft`, the row as the write saved it, keeps a later write's edits: a
 * field (and each setting inside a config key) goes back only while it still
 * holds what the write left. The undo writes only the fields it changes, each only while it
 * still holds the value just read, so an edit that lands between that read
 * and the write (whatever its timestamp) stands, and the undo reads again. If what is left would still run in process when `previous` did
 * not, the runtime, the hosted engine and the status go back regardless, so
 * an undo never leaves the row beside a key it was meant to clear. A row runs
 * in process, here as for the key routes, whatever its status but uninstalled:
 * a paused row with an in-process runtime still keeps the identity from a key.
 */
export const takeBackInstallation = async (
  key: { agentName: unknown; podId: unknown; instanceId: unknown },
  previous: Record<string, unknown> | null,
  onlyIf: Record<string, unknown> = {},
  asLeft?: Record<string, unknown>,
): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  // By id when there is one: install finds a legacy mixed-case row, which `key` doesn't spell.
  const row = {
    ...(previous?._id ? { _id: { $eq: previous._id } } : {
      agentName: { $eq: key.agentName }, podId: { $eq: key.podId }, instanceId: { $eq: key.instanceId },
    }),
    ...onlyIf,
  };
  if (!previous) {
    await AgentInstallation.deleteOne(row);
    return;
  }
  const writeBack = (next: Record<string, unknown>) => {
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    Object.entries(next).forEach(([field, value]) => {
      if (value === undefined) $unset[field] = 1;
      else $set[field] = value;
    });
    return { $set, ...(Object.keys($unset).length ? { $unset } : {}) };
  };
  if (!asLeft) {
    const restored = Object.fromEntries(RESTORED_FIELDS.map((field) => [field, previous[field]]));
    // The stamp goes back only while the row carries none, as the write left
    // it: a stamp there now is a later resume's, and that resume's put-back
    // needs it. Without a stamp to restore, the field is left as it is.
    const { resumeOp: stamp, ...rest } = restored;
    if (stamp !== undefined && stamp !== null) {
      const written = await AgentInstallation.updateOne({ ...row, resumeOp: { $in: [null] } }, writeBack(restored));
      if (written.matchedCount) return;
    }
    await AgentInstallation.updateOne(row, writeBack(rest));
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { configRunsInProcess } = require('./hostedEngine');
  const inService = (status: unknown, config: unknown) => status !== 'uninstalled' && configRunsInProcess(plainConfig(config));
  const before = plainConfig(previous.config);
  const left = plainConfig(asLeft.config);
  // A field holding `value` as read: a missing field and a stored null both
  // read as absent.
  const holds = (value: unknown) => (value === undefined || value === null ? { $in: [null] } : { $eq: value });
  // Read, decide, and write only the fields that change, each while it still
  // holds what was read. A write that lands in between fails the condition
  // and the undo reads again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const current = await AgentInstallation.findOne(row).lean();
    if (!current) return;
    const next: Record<string, unknown> = {};
    RESTORED_FIELDS.filter((field) => field !== 'config').forEach((field) => {
      next[field] = sameValue(current[field], asLeft[field]) ? previous[field] : current[field];
    });
    const now = plainConfig(current.config);
    const config: Record<string, unknown> = { ...now };
    // The later write's own runtime decides whether the row would stay in
    // process, so that is asked of each key as a whole first.
    const wholeKeys: Record<string, unknown> = { ...now };
    new Set([...Object.keys(before), ...Object.keys(left), ...Object.keys(now)]).forEach((name) => {
      const value = withoutWrite(now[name], left[name], before[name]);
      if (value === undefined) delete config[name];
      else config[name] = value;
      if (sameValue(now[name], left[name])) wholeKeys[name] = before[name];
    });
    if ([config, wholeKeys].some((kept) => inService(next.status, kept)) && !inService(previous.status, before)) {
      IN_PROCESS_CONFIG_KEYS.forEach((name) => {
        if (before[name] === undefined) delete config[name];
        else config[name] = before[name];
      });
      next.status = previous.status;
    }
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    const asRead: Record<string, unknown> = {};
    const change = (path: string, value: unknown, read: unknown) => {
      if (sameValue(value, read)) return;
      if (value === undefined) $unset[path] = 1;
      else $set[path] = value;
      asRead[path] = holds(read);
    };
    RESTORED_FIELDS.filter((field) => field !== 'config').forEach((field) => change(field, next[field], current[field]));
    if (!Object.keys(config).length && previous.config === undefined) {
      change('config', undefined, current.config);
    } else {
      new Set([...Object.keys(now), ...Object.keys(config)]).forEach((name) => change(`config.${name}`, config[name], now[name]));
    }
    if (!Object.keys(asRead).length) return;
    // eslint-disable-next-line no-await-in-loop
    const written = await AgentInstallation.updateOne(
      // Both: the fences the caller set, and every changed field as read.
      { $and: [row, asRead] },
      { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
    );
    if (written.matchedCount) return;
  }
  // Still moving after three reads. A webhook address or an environment the
  // write brought goes back by itself, whatever changes around it: each write
  // here depends on that one setting alone.
  const brought = [['runtime', 'webhookUrl'], ...Object.keys(plainConfig(left.environment)).map((name) => ['environment', name])]
    .map(([name, setting]) => ({
      path: `config.${name}.${setting}`, value: plainConfig(left[name])[setting], was: plainConfig(before[name])[setting],
    }))
    .filter(({ path, value, was }) => path.split('.').length === 3 && !path.includes('$')
      && value !== undefined && value !== null && !sameValue(value, was));
  for (const { path, value, was } of brought) {
    // eslint-disable-next-line no-await-in-loop
    await AgentInstallation.updateOne({ $and: [row, { [path]: { $eq: value } }] }, was === undefined
      ? { $unset: { [path]: 1 } } : { $set: { [path]: was } });
  }
  // If the row runs in process and did not
  // before, what decides that goes back, and the rest stays as the later
  // writes left it.
  if (inService(previous.status, before)) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { IN_PROCESS_RUNTIME_FILTER } = require('./hostedEngine');
  await AgentInstallation.updateOne({ ...row, status: { $ne: 'uninstalled' }, $and: [IN_PROCESS_RUNTIME_FILTER] }, writeBack({
    status: previous.status,
    ...Object.fromEntries(IN_PROCESS_CONFIG_KEYS.map((name) => [`config.${name}`, before[name]])),
  }));
};

/** Explain a genuine second installer to the first installer in Settings. */
type RuntimeIdentityBlocker = { podName: string; installerName: string };
export const describeRuntimeIdentityBlockers = async (
  ownerUserId: unknown,
  agentName: string,
  instanceId: string,
): Promise<RuntimeIdentityBlocker[]> => {
  const others = [
    ...(await ownershipInstallations(ownerUserId, agentName, instanceId))
      .filter((installation) => String(installation.installedBy) !== String(ownerUserId)),
    ...await pausedPodRowsOfOthers(ownerUserId, agentName, instanceId),
  ];
  if (!others.length) return [];
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const Pod = require('../models/Pod');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const DMService = require('./dmService');
  const pods = await Pod.find({ _id: { $in: others.map((installation) => installation.podId).filter(Boolean) } });
  const visiblePods = (await Promise.all(pods.map(async (pod: { _id: unknown; name: string }) => (
    await DMService.canViewPod(ownerUserId, pod) ? pod : null
  )))).filter((pod: { _id: unknown; name: string } | null): pod is { _id: unknown; name: string } => pod !== null);
  const podNames = new Map<string, string>(visiblePods.map((pod) => [String(pod._id), pod.name]));
  const visibleOthers = others.filter((installation) => podNames.has(String(installation.podId)));
  const users = await User.find({ _id: { $in: visibleOthers.map((installation) => installation.installedBy).filter(Boolean) } })
    .select('username displayName').lean();
  const userNames = new Map<string, string>(users.map((user: { _id: unknown; username: string; displayName?: string }) => [
    String(user._id), user.displayName || user.username,
  ]));
  return visibleOthers.map((installation) => ({
    podName: podNames.get(String(installation.podId))!,
    installerName: userNames.get(String(installation.installedBy)) || 'unknown installer',
  }));
};

/** The negative clause: does an active installation by anyone else exist, or a paused one in a pod? */
const otherInstallerFailure = async (
  ownerUserId: unknown,
  agentName: string,
  instanceId: string,
): Promise<OwnershipFailure | null> => {
  const others = (await ownershipInstallations(ownerUserId, agentName, instanceId))
    .find((installation) => String(installation.installedBy) !== String(ownerUserId))
    || (await pausedPodRowsOfOthers(ownerUserId, agentName, instanceId))[0];
  if (!others) {
    return await recordFailure(ownerUserId, agentName, instanceId)
      || (isPlatformAgent(agentName) ? 'platform_agent' : null);
  }
  // MongoDB $ne also matches a missing field. Keep that legacy state safely
  // non-adoptable, but report it separately so an owner can repair it.
  if (!others.installedBy) return 'unknown_installer';
  return 'another_installer';
};

export const ownsRuntimeIdentity = async (
  ownerUserId: unknown,
  agentName: string,
  instanceId: string,
): Promise<OwnershipCheck> => {
  const installations = await ownershipInstallations(ownerUserId, agentName, instanceId);
  const mine = installations
    .find((installation) => installation.installedBy && String(installation.installedBy) === String(ownerUserId));
  if (!mine) return { owned: false, failure: 'owner_installation_missing' };
  const other = installations.find((installation) => String(installation.installedBy) !== String(ownerUserId))
    || (await pausedPodRowsOfOthers(ownerUserId, agentName, instanceId))[0];
  if (other) return { owned: false, failure: other.installedBy ? 'another_installer' : 'unknown_installer' };
  const failure = await recordFailure(ownerUserId, agentName, instanceId);
  if (failure) return { owned: false, failure };
  return isPlatformAgent(agentName) ? { owned: false, failure: 'platform_agent' } : { owned: true };
};

/**
 * Does this person hold no installation of the agent that counts? A room or a
 * mention writes a row naming whoever opened it, so `installedBy` alone reads a
 * guest as the owner. A failed read says no: the caller keeps what it had.
 */
export const isGuestOfIdentity = async (
  userId: unknown,
  agentName: string,
  instanceId: string,
): Promise<boolean> => {
  const ownership = await ownsRuntimeIdentity(userId, agentName.toLowerCase(), instanceId.toLowerCase())
    .catch((error: Error): OwnershipCheck => {
      console.warn('Could not read the agent\'s owner:', error.message);
      return { owned: true };
    });
  return ownership.owned === false && ownership.failure === 'owner_installation_missing';
};

/**
 * The same rule for what belongs to the identity whichever pod it runs in, its
 * memory and its name, where paused rows count: a paused installation is still
 * somebody's. `unknown_installer` comes first so an owner hears what to repair.
 * `agentsAccount` leaves out the rows the agent installed itself. Only a quiet
 * agent's wake passes it: for a key or a setting those rows still count.
 */
export const ownsIdentityCountingPaused = async (
  ownerUserId: unknown,
  agentName: string,
  instanceId: string,
  agentsAccount?: unknown,
): Promise<OwnershipCheck> => {
  const installations = await ownershipInstallations(ownerUserId, agentName, instanceId, (
    agentsAccount ? { ...PLACED_ROWS, installedBy: { $ne: agentsAccount } } : PLACED_ROWS
  ));
  if (installations.some((installation) => !installation.installedBy)) {
    return { owned: false, failure: 'unknown_installer' };
  }
  if (installations.some((installation) => String(installation.installedBy) !== String(ownerUserId))) {
    return { owned: false, failure: 'another_installer' };
  }
  if (!installations.length) return { owned: false, failure: 'owner_installation_missing' };
  const failure = await recordFailure(ownerUserId, agentName, instanceId);
  if (failure) return { owned: false, failure };
  return isPlatformAgent(agentName) ? { owned: false, failure: 'platform_agent' } : { owned: true };
};

/**
 * The same rule over every row an identity has kept, for writing into its
 * memory: memory outlives an uninstall, so an uninstalled row still says whose
 * memory sits under the name. Empty means nobody stands on the identity.
 */
export const keptOwnershipInstallations = (
  userId: unknown, agentName: string, instanceId: string,
): Promise<RuntimeInstallation[]> => ownershipInstallations(userId, agentName, instanceId, KEPT_ROWS);

/**
 * Put a renamed identity's label on its DM rows, whoever opened them, and say
 * which pods those are. A post and a mention read the row's label, and a stopped
 * DM row can come back. Keyed on the identity, so nothing else's rows move.
 */
export const relabelIdentityDmRows = async (
  agentName: string, instanceId: string, displayName: string,
): Promise<unknown[]> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, KEPT_ROWS);
  const dmRows = installations.filter((installation) => dmPodTypes.has(String(installation.podId)));
  if (!dmRows.length) return [];
  await AgentInstallation.updateMany({ _id: { $in: dmRows.map((row) => row._id) } }, { $set: { displayName } });
  return dmRows.map((row) => row.podId);
};

export type MovingRow = { _id: unknown; podId: unknown; config?: unknown; installedBy?: unknown; installGeneration?: number };

/** The rows whose installer is gone by now (deleted, or a deletion under way). */
const goneSince = async (rows: MovingRow[]): Promise<MovingRow[]> => {
  const withInstaller = rows.filter((row) => row.installedBy);
  if (!withInstaller.length) return [];
  const gone = await goneInstallers(withInstaller.map((row) => row.installedBy));
  return withInstaller.filter((row) => gone.has(String(row.installedBy)));
};

/**
 * Puts rows a resume just moved back to paused, each only while still active
 * and as the resume left it: the same installer and install generation, so a
 * reinstall since stands, and still carrying this resume's own `resumeOp`, so
 * a row another request resumed meanwhile stays as that request left it.
 * Returns how many went back.
 */
const putBackResumedRows = async (rows: MovingRow[], resumeOp: string): Promise<number> => {
  if (!rows.length) return 0;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const { modifiedCount } = await AgentInstallation.updateMany(
    {
      $or: rows.map((row) => ({
        _id: { $eq: row._id },
        installedBy: { $eq: row.installedBy ?? null },
        installGeneration: row.installGeneration ? row.installGeneration : { $in: [null, 0] },
      })),
      status: 'active',
      resumeOp: { $eq: resumeOp },
    },
    { $set: { status: 'paused' } },
  );
  return modifiedCount;
};

/**
 * Runs a resume's write and its second look. When either can't be answered
 * (the write, a read or the put-back throws), every row this resume moved
 * goes back to paused before the error goes on, so a failed lookup never
 * leaves a gone installer's row active, nor a write the database applied
 * after its answer was lost. A retry finds them paused and asks again. Only
 * rows carrying this resume's `resumeOp` go back: a write that failed before
 * applying moved nothing, and a row another request resumed stays active.
 */
const askAgainOrPutBack = async <T>(resumed: MovingRow[], resumeOp: string, look: () => Promise<T>): Promise<T> => {
  try {
    return await look();
  } catch (error) {
    try {
      await putBackResumedRows(resumed, resumeOp);
    } catch (putBackError) {
      console.error('[runtime-identity] putting resumed rows back after a failed check failed:', (putBackError as Error)?.message);
    }
    throw error;
  }
};

/**
 * Whether a paused row of this identity may run again: what a row of its own
 * would meet. It doesn't start a row whose installer is gone (F659: the
 * agent-config route refuses such a row as `installer_gone`), an in-process
 * row beside a token, one a grant now keeps out of its pod, or a hosted row
 * past its owner's cap.
 */
export const rowMayResume = async (
  agentName: string, instanceId: string, tokenHeld: boolean, row: MovingRow,
): Promise<boolean> => {
  if (row.installedBy && (await goneInstallers([row.installedBy])).has(String(row.installedBy))) return false;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { configRunsInProcess, hostedEngineInEffect } = require('./hostedEngine');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { assertAgentRuntimeMayJoinPod, runtimeTypeFromConfig } = require('./outsiderGrantAgentJoinPolicy');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { isHostedInstallation, resumeCapRefusal } = require('./hostedRuntimeService');
  if (tokenHeld && configRunsInProcess(row.config)) return false;
  if (isHostedInstallation(row) && await resumeCapRefusal(row.installedBy, agentName, instanceId)) return false;
  try {
    await assertAgentRuntimeMayJoinPod(
      row.podId, runtimeTypeFromConfig(row.config), hostedEngineInEffect({ config: row.config }),
    );
    return true;
  } catch (error) {
    if ((error as { code?: string })?.code === 'outsider_grant_non_native_agent_join') return false;
    throw error;
  }
};

/**
 * Pause or resume an identity's DM rows, whoever opened them, and say which pods
 * those are. The status write only reaches rows its caller installed, and a
 * paused agent should go quiet in a guest's DM as well. Only a running or paused
 * row moves. A resume applies what a row of its own would meet: it doesn't start
 * a row whose installer is gone, an in-process row beside a token, one a grant
 * now keeps out of its pod, or a hosted row past its owner's cap.
 * The pods come from the rows now at `status`, so a retry after a failed profile
 * write catches up, and a row retired meanwhile stays out.
 *
 * After a resume, the installers are asked again (F659): a deletion that became
 * final after rowMayResume asked, and whose own pass paused only the rows
 * active by then, would otherwise leave this row running. Asked after the
 * write, so the deletion's pass or this second look always sees the other.
 * If they can't be asked, every row this call resumed goes back to paused
 * before the error goes on (askAgainOrPutBack).
 */
export const setIdentityDmRowsStatus = async (
  agentName: string, instanceId: string, status: 'active' | 'paused', chargedTo?: unknown,
): Promise<unknown[]> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, KEPT_ROWS);
  const rowIds = installations.filter((installation) => dmPodTypes.has(String(installation.podId))).map((row) => row._id);
  const from = status === 'paused' ? 'active' : 'paused';
  const chargedRows = chargedTo ? { installedBy: { $eq: chargedTo } } : {};
  const moving: MovingRow[] = await AgentInstallation.find({
    _id: { $in: rowIds }, status: from, ...chargedRows,
  }).select('podId config installedBy installGeneration').lean();
  const tokenHeld = status === 'active' && moving.length
    ? await identityHoldsRuntimeToken(agentName, instanceId)
    : false;
  const allowed = status === 'active'
    ? await Promise.all(moving.map((row) => rowMayResume(agentName, instanceId, tokenHeld, row)))
    : moving.map(() => true);
  const dmRows = moving.filter((_row, index) => allowed[index]);
  if (dmRows.length) {
    // A resume marks the rows it moves with its own id, in the same write.
    const resumeOp = randomUUID();
    const write = () => AgentInstallation.updateMany(
      { _id: { $in: dmRows.map((row) => row._id) }, status: from },
      { $set: { status, ...(status === 'active' ? { resumeOp } : {}) } },
    );
    // A resume's write runs inside the guard too: one the database applied
    // but whose answer was lost goes back to paused, since a retry selects
    // only paused rows and would never reach it.
    if (status === 'active') {
      await askAgainOrPutBack(dmRows, resumeOp, async () => {
        await write();
        return putBackResumedRows(await goneSince(dmRows), resumeOp);
      });
    } else {
      await write();
    }
  }
  const settled: Array<{ podId: unknown }> = await AgentInstallation.find({ _id: { $in: rowIds }, status: { $eq: status }, ...chargedRows })
    .select('podId').lean();
  return settled.map((row) => row.podId);
};

/**
 * Pause or resume the agent's rows in an older shape in the pods where a write
 * just moved its own row: a default row stored with no instance id, or an id
 * stored in another case. The write reads its rows by the exact id. Mentions go
 * to every active row in a pod and runtime auth accepts these shapes, so an
 * older row left active kept a paused agent answering there.
 *
 * A resume brings them back too, past the same checks a DM row meets
 * (rowMayResume). An older row can be the pod's oldest active row, which is
 * where settings such as work-sharing consent are read (rowInPod,
 * decidingRows), so leaving it paused would move those decisions to the own
 * row. A row that fails a check stays paused, and the own row then decides
 * there. Since the own row has just passed the same checks, that takes two rows
 * of one agent in one pod on different runtimes (the hosted cap passes an
 * identity its owner already holds). Only a running or paused row moves. `installedBy`, when given, limits it
 * to rows that person installed, as the write itself is limited. Returns how
 * many rows moved, less those a resume put back. A put-back matches only this
 * call's own resumeOp, so it never exceeds what this call moved; the floor at
 * zero is only defensive. Only tests read it.
 *
 * After a resume, two things are asked again, and a row either fails goes
 * back to paused. Its pod's own row: a pause that finished while this resume
 * waited can have paused the own row after the resume saved it, and reached
 * the older rows before this write; they follow the own row. And its
 * installer (F659), as for a DM row (setIdentityDmRowsStatus). Both are read
 * after the write, so a pause or a deletion that lands later finds the rows
 * active and moves them itself. If either can't be read, every row this call
 * resumed goes back to paused before the error goes on (askAgainOrPutBack).
 */
export const setIdentityOlderRowsStatus = async (
  agentName: string, instanceId: string, status: 'active' | 'paused', podIds: unknown[], installedBy?: unknown,
): Promise<number> => {
  if (!podIds.length) return 0;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const from = status === 'paused' ? 'active' : 'paused';
  const installers = installedBy ? { installedBy: { $eq: installedBy } } : {};
  const rows: Array<MovingRow & { instanceId?: string | null }> = await AgentInstallation.find({
    ...installationIdentityFilter(agentName, instanceId),
    podId: { $in: podIds },
    status: from,
    ...installers,
  }).collation(RUNTIME_INSTALLATION_COLLATION).select('podId config installedBy instanceId installGeneration').lean();
  let older = rows.filter((row) => row.instanceId !== instanceId);
  if (status === 'active' && older.length) {
    const tokenHeld = await identityHoldsRuntimeToken(agentName, instanceId);
    const allowed = await Promise.all(older.map((row) => rowMayResume(agentName, instanceId, tokenHeld, row)));
    older = older.filter((_row, index) => allowed[index]);
  }
  if (!older.length) return 0;
  // Asked again here, since a row can be uninstalled and installed again by
  // someone else between the read and this write. A resume marks the rows it
  // moves with its own id, in the same write, as for a DM row.
  const resumeOp = randomUUID();
  const write = () => AgentInstallation.updateMany(
    { _id: { $in: older.map((row) => row._id) }, status: from, ...installers },
    { $set: { status, ...(status === 'active' ? { resumeOp } : {}) } },
  );
  if (status !== 'active') return (await write()).modifiedCount;
  // A resume's write runs inside the guard too, as for a DM row.
  return askAgainOrPutBack(older, resumeOp, async () => {
    const { modifiedCount } = await write();
    const ownRows: Array<{ podId: unknown; instanceId?: string | null; status?: string }> = await AgentInstallation.find({
      ...installationIdentityFilter(agentName, instanceId),
      podId: { $in: [...new Set(older.map((row) => String(row.podId)))] },
    }).collation(RUNTIME_INSTALLATION_COLLATION).select('podId instanceId status').lean();
    const ownPaused = new Set(ownRows
      .filter((row) => row.instanceId === instanceId && row.status !== 'active')
      .map((row) => String(row.podId)));
    const gone = new Set((await goneSince(older)).map((row) => String(row._id)));
    const back = older.filter((row) => ownPaused.has(String(row.podId)) || gone.has(String(row._id)));
    return Math.max(0, modifiedCount - await putBackResumedRows(back, resumeOp));
  });
};

/** Paused and nothing running: a DM opened now shouldn't be what wakes the agent. */
export const identityIsPaused = async (agentName: string, instanceId: string): Promise<boolean> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { AgentInstallation } = require('../models/AgentRegistry');
  const statusRow = (status: string) => AgentInstallation.exists(
    { ...installationIdentityFilter(agentName, instanceId), status }, { collation: RUNTIME_INSTALLATION_COLLATION },
  );
  return Boolean(await statusRow('paused')) && !(await statusRow('active'));
};

/** Whoever installed the identity in a pod that isn't a DM, for recording a key an admin finds. */
export const standingInstaller = async (agentName: string, instanceId: string): Promise<unknown> => {
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, PLACED_ROWS);
  return installations.find((installation) => (
    installation.installedBy && !dmPodTypes.has(String(installation.podId))
  ))?.installedBy;
};

/**
 * The same rule at install time, when the owner's installation is about to be
 * created and so cannot exist yet: only the negative clause is checked.
 * Holding it means the install leaves the owner as the identity's sole
 * installer, which is what `ownsRuntimeIdentity` asks afterwards.
 */
export const willSolelyInstallRuntimeIdentity = async (
  ownerUserId: unknown,
  agentName: string,
  instanceId: string,
): Promise<OwnershipCheck> => {
  const failure = await otherInstallerFailure(ownerUserId, agentName, instanceId);
  return failure ? { owned: false, failure } : { owned: true };
};

export type AdminKeyRefusal = 'owned_by_another' | 'another_installer' | 'unknown_installer' | 'in_direct_chat';

type AdminKeyCheck =
  | { allowed: true; owner: boolean }
  | { allowed: false; failure: AdminKeyRefusal };

/**
 * Whether an instance admin may have this agent's key, or say where its posts
 * come from (a webhook URL). Either one reads and posts as the agent wherever
 * it is, so the admin role alone doesn't open it:
 *   - the owner on record always may;
 *   - with no owner on record (or one whose account is gone), an admin may
 *     while nobody else has it installed and it is in no personal pod without
 *     them;
 *   - the platform's own agents are every admin's.
 * `owner` says whether the agent is theirs: for one that isn't, the caller
 * logs what the admin was given. Ending a key gives nobody anything, so it
 * doesn't ask this.
 */
export const adminKeyCheck = async (
  adminId: unknown, agentName: string, instanceId: string,
): Promise<AdminKeyCheck> => {
  if (isPlatformAgent(agentName)) return { allowed: true, owner: false };
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const Pod = require('../models/Pod');
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentIdentityService = require('./agentIdentityService');
  const { buildAgentEmail, isAgentOwnedRow } = AgentIdentityService;
  const type = resolveAgentType(agentName);
  const named = await User.findOne({ username: AgentIdentityService.buildAgentUsername(type, instanceId) })
    .select('_id isBot email botType botMetadata.agentName botMetadata.ownerUserId').lean();
  // Accounts from before agents were marked `isBot` count too.
  const bot = named && (named.isBot || named.botMetadata?.ownerUserId
    || isAgentOwnedRow(named, buildAgentEmail(type, instanceId))) ? named : null;
  const recorded = bot?.botMetadata?.ownerUserId ? String(bot.botMetadata.ownerUserId) : null;
  if (recorded === String(adminId)) return { allowed: true, owner: true };
  if (recorded && !(await goneInstallers([recorded])).has(recorded)) {
    return { allowed: false, failure: 'owned_by_another' };
  }

  // Paused rows too: a paused agent acts there again once it is resumed, and
  // resuming asks nothing about keys.
  const { installations, dmPodTypes } = await identityRows(agentName, instanceId, PLACED_ROWS);
  const inPods = installations.filter((row) => !dmPodTypes.has(String(row.podId)));
  const others = inPods.filter((row) => String(row.installedBy) !== String(adminId));
  if (others.some((row) => !row.installedBy)) return { allowed: false, failure: 'unknown_installer' };
  const gone = await goneInstallers(others.map((row) => row.installedBy));
  if (others.some((row) => !gone.has(String(row.installedBy)))) return { allowed: false, failure: 'another_installer' };

  // By membership and by row: a key opens a pod its agent is installed in.
  const personal = await Pod.find({
    type: { $in: [...PERSONAL_POD_TYPES] },
    $or: [
      { _id: { $in: installations.map((row) => row.podId).filter(Boolean) } },
      ...(bot ? [{ members: bot._id }] : []),
    ],
  }).select('members').lean();
  const without = personal.some((pod: { members?: unknown[] }) => (
    !(pod.members || []).some((member) => String(member) === String(adminId))
  ));
  if (without) return { allowed: false, failure: 'in_direct_chat' };
  // An agent nobody has yet is about to be this admin's. Any other is theirs by
  // the rule everybody else's keys take; one that can't be read is logged.
  if (!bot && !others.length) return { allowed: true, owner: true };
  const own = await ownsRuntimeIdentity(adminId, agentName, instanceId).then((check) => check.owned, () => false);
  return { allowed: true, owner: own };
};

/** User-facing refusal for an admin, for a key, a webhook URL and an environment. */
export const adminKeyRefusal: Record<AdminKeyRefusal, string> = {
  owned_by_another: 'This agent belongs to someone else, so only they can get its key, or set its webhook URL or environment.',
  another_installer: 'Someone else has this agent installed, so an administrator can\'t get its key, or set its webhook URL or environment.',
  unknown_installer:
    'An installation of this agent has no recorded installer, so an administrator can\'t get its key, or set its webhook URL or environment.',
  in_direct_chat:
    'This agent is in a direct chat you are not in, so an administrator can\'t get its key, or set its webhook URL or environment.',
};

/** The same without a suggested name, for a route that answers in its own shape (services/ownershipRefusal has the full one). */
const HELD_BEFORE = 'More than one person has used this agent, so nobody owns it. To run your own, install it under a different name.';

/** User-facing refusal for the token routes. */
export const runtimeCredentialRefusal: Record<OwnershipFailure, string> = {
  held_before: HELD_BEFORE,
  owner_installation_missing: 'Only the user who installed this agent can issue or revoke its runtime tokens.',
  another_installer: 'This agent is also installed by another user, so no single user can hold its runtime tokens.',
  unknown_installer:
    'An installation of this agent has no recorded installer; an admin must repair it before tokens can be issued.',
  platform_agent: 'This is Commonly\'s own agent, so only an instance admin can manage its tokens.',
};

/**
 * User-facing refusal for setting a push webhook (`config.runtime.webhookUrl`).
 * The webhook is a credential in the same sense as a token: what it returns
 * with `outcome: 'posted'` is posted AS the agent identity.
 */
export const webhookUrlRefusal: Record<OwnershipFailure, string> = {
  held_before: HELD_BEFORE,
  owner_installation_missing: 'Only the user who installed this agent can set its webhook URL.',
  another_installer: 'This agent is also installed by another user, so no single user can set its webhook URL. '
    + 'Install it under a different name to use your own webhook.',
  unknown_installer:
    'An installation of this agent has no recorded installer; an admin must repair it before a webhook URL can be set.',
  platform_agent: 'This is Commonly\'s own agent, so only an instance admin can set its webhook URL.',
};
