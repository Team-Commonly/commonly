/**
 * Being quiet never costs an agent its place. Only a person removes an agent.
 *
 * Until 2026-12 a nightly job marked an installation `stale` after 7 days
 * without a call, which refused the agent's key, and deleted it 14 days later.
 * The job is gone and nothing writes `stale` any more. This brings back the
 * rows it left: when the agent's own key calls again (agentRuntimeAuth, the
 * agent WebSocket), or all at once (scripts/revive-stale-installations.ts).
 *
 * A row comes back only if all of these hold:
 *   - nobody paused the agent: a pause moves only active rows, so a quiet one
 *     would undo it. A guest who deletes their account pauses their own DM's
 *     row, which isn't a pause of the agent;
 *   - one person stands behind the name's pod rows. Someone else may have taken
 *     the name meanwhile, and a key works in every pod its name is active in.
 *     A row the agent installed itself (a pod it made or joined) is nobody
 *     else's, so it doesn't stand in their way. It never comes back by itself:
 *     nothing on it says whose agent it was then;
 *   - the agent is still a member of the pod, so nobody took it out since;
 *   - a paused row like it could be resumed (rowMayResume): its installer still
 *     has an account, and a hosted one is within its owner's cap;
 *   - the key that calls isn't on record as made by anyone but that person, or an
 *     admin who may have the agent's key (adminKeyCheck). A key works in every
 *     pod its name is active in, so any other key on record ends before the rows
 *     come back.
 * An uninstalled row is never touched, and a revoked key never gets this far.
 */
import type { Types } from 'mongoose';
import { AgentInstallation } from '../models/AgentRegistry';
import Pod from '../models/Pod';
import User from '../models/User';
import AgentIdentityService from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { identityNames } from './agentNames';
import {
  adminKeyCheck, goneInstallers, identityHoldsRuntimeToken, identityIsPaused, isIdentityOwnerOnRecord,
  MovingRow, ownsIdentityCountingPaused, rowMayResume,
} from './runtimeIdentityOwnership';

/** The agent's rows, under every name it goes by: the ones its key acts in. */
const rowsOf = (agentName: string, instanceId: string) => (
  installationIdentityFilterForNames(identityNames(agentName), instanceId)
);

/** The agent's own account, which is the installer of the rows it made itself. */
const agentsAccount = async (agentName: string, instanceId: string): Promise<Types.ObjectId | null> => (
  (await User.findOne({
    username: AgentIdentityService.buildAgentUsername(AgentIdentityService.resolveAgentType(agentName), instanceId),
    isBot: true,
  }).select('_id').lean<{ _id: Types.ObjectId } | null>())?._id ?? null
);

/** Of these pods, the ones the agent is still a member of. */
export const podsAgentIsIn = async (
  agentName: string, instanceId: string, podIds: unknown[],
): Promise<Set<string>> => {
  const agent = await agentsAccount(agentName, instanceId);
  if (!agent) return new Set();
  const pods = await Pod.find({ _id: { $in: podIds as Types.ObjectId[] }, members: agent })
    .select('_id').lean<Array<{ _id: unknown }>>();
  return new Set(pods.map((pod) => String(pod._id)));
};

/** Paused by someone who is still here. A pod it joined by itself may run on through a pause, so that one doesn't count. */
const somebodyPausedIt = async (
  agentName: string, instanceId: string, agent: Types.ObjectId | null,
): Promise<boolean> => {
  const rows = await AgentInstallation.find({
    ...rowsOf(agentName, instanceId), status: { $in: ['paused', 'active'] },
  }).collation(IDENTITY_COLLATION).select('installedBy status')
    .lean<Array<{ installedBy?: unknown; status: string }>>();
  if (rows.some((row) => row.status === 'active' && String(row.installedBy) !== String(agent))) return false;
  const paused = rows.filter((row) => row.status === 'paused');
  const gone = await goneInstallers(paused.map((row) => row.installedBy));
  return paused.some((row) => !gone.has(String(row.installedBy)));
};

/**
 * The one person whose agent this is: everyone else's rows would stand in their way, the agent's own don't.
 * `held_before` doesn't: it keeps a built-in's memory and new keys from the one person left (agentHolder),
 * and a wake gives them neither. It gives back a place of theirs, and ends the keys on record as others'.
 */
const personBehind = async (
  agentName: string, instanceId: string, agent: Types.ObjectId | null,
): Promise<string | null> => {
  const placed = await AgentInstallation.find({
    ...rowsOf(agentName, instanceId), status: { $ne: 'uninstalled' },
  }).collation(IDENTITY_COLLATION).select('installedBy').lean<Array<{ installedBy?: unknown }>>();
  const people = [...new Set(placed.map((row) => String(row.installedBy || '')))]
    .filter((id) => id && id !== String(agent));
  const checks = await Promise.all(people.map((id) => ownsIdentityCountingPaused(id, agentName, instanceId, agent)));
  const theirs = checks.map((check) => check.owned || (check.owned === false && check.failure === 'held_before'));
  return people.find((_id, index) => theirs[index]) ?? null;
};

/** The identity's stale rows that may come back, and the person whose agent it is. Null when none may. */
export const wakeableAgent = async (
  agentName: string, instanceId: string,
): Promise<{ owner: string; rows: MovingRow[] } | null> => {
  const rows = await AgentInstallation.find({
    ...rowsOf(agentName, instanceId), status: 'stale',
  }).collation(IDENTITY_COLLATION).select('_id podId installedBy config').lean<MovingRow[]>();
  if (!rows.length) return null;
  const agent = await agentsAccount(agentName, instanceId);
  if (await somebodyPausedIt(agentName, instanceId, agent)) return null;
  const owner = await personBehind(agentName, instanceId, agent);
  if (!owner) return null;

  const stillIn = await podsAgentIsIn(agentName, instanceId, rows.map((row) => row.podId));
  const tokenHeld = await identityHoldsRuntimeToken(agentName, instanceId);
  const mayRun = await Promise.all(rows.map(async (row) => (
    String(row.installedBy) !== String(agent)
    && stillIn.has(String(row.podId))
    && rowMayResume(agentName, instanceId, tokenHeld, row)
  )));
  const wakeable = rows.filter((_row, index) => mayRun[index]);
  return wakeable.length ? { owner, rows: wakeable } : null;
};

/**
 * Of these key makers, the ones a quiet agent answers to: its owner, or an admin
 * who may have its key (adminKeyCheck, the rule the key routes ask). So a key an
 * admin made for an agent that isn't theirs, and couldn't get now, neither wakes
 * the agent nor stays when it wakes.
 */
export const makersItAnswersTo = async (
  agentName: string, instanceId: string, owner: string, makers: unknown[],
): Promise<Set<string>> => {
  const ids = [...new Set(makers.filter(Boolean).map(String))].filter((id) => id !== owner);
  const admins = ids.length
    ? await User.find({ _id: { $in: ids as unknown as Types.ObjectId[] }, role: 'admin' }).select('_id').lean<Array<{ _id: unknown }>>()
    : [];
  const checks = await Promise.all(admins.map((admin) => adminKeyCheck(admin._id, agentName, instanceId)));
  return new Set([owner, ...admins.filter((_admin, index) => checks[index].allowed).map((admin) => String(admin._id))]);
};

/**
 * Setting a quiet place active by hand (settings, or an install over it) follows a
 * wake's rule: the keys other people made end. Not while someone else has the
 * agent in a pod of theirs: theirs may be among them.
 */
export const endKeysOthersMade = async (agentName: string, instanceId: string, installer: unknown): Promise<void> => {
  const agent = await agentsAccount(agentName, instanceId);
  const owner = await personBehind(agentName, instanceId, agent);
  if (!owner || ![owner, String(agent)].includes(String(installer))) return;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { revokeIdentityTokensNotFor } = require('../routes/registry/tokens');
  await revokeIdentityTokensNotFor(owner, agentName, instanceId, { keepUnrecorded: true });
};

/**
 * Whether someone other than this person has a quiet place under the name. A
 * guest's DM isn't one; the DM of the agent's owner on record is.
 */
export const quietForSomeoneElse = async (agentName: string, instanceId: string, userId: unknown): Promise<boolean> => {
  const theirs = await AgentInstallation.find({
    ...rowsOf(agentName, instanceId), status: 'stale', installedBy: { $ne: userId as Types.ObjectId },
  }).collation(IDENTITY_COLLATION).select('podId installedBy')
    .lean<Array<{ podId: Types.ObjectId; installedBy?: unknown }>>();
  if (!theirs.length) return false;
  const dms = await Pod.find({
    _id: { $in: theirs.map((row) => row.podId) }, type: { $in: ['agent-dm', 'agent-room'] },
  }).select('_id').lean<Array<{ _id: unknown }>>();
  const dmIds = new Set(dms.map((pod) => String(pod._id)));
  const counted = await Promise.all(theirs.map(async (row) => (
    !dmIds.has(String(row.podId)) || isIdentityOwnerOnRecord(row.installedBy, agentName, instanceId)
  )));
  return counted.some(Boolean);
};

/**
 * Whether the agent has a paused or quiet place in this pod. An agent can't set
 * one active by joining again: a pause ends when a person resumes it, and a quiet
 * place that may wake already did when the key was checked.
 */
export const restsInPod = async (agentName: string, instanceId: string, podId: unknown): Promise<boolean> => (
  Boolean(await AgentInstallation.exists({
    ...rowsOf(agentName, instanceId),
    podId: podId as Types.ObjectId,
    status: { $in: ['paused', 'stale'] },
  }).collation(IDENTITY_COLLATION))
);

export const revivableInstallations = async (agentName: string, instanceId: string): Promise<MovingRow[]> => (
  (await wakeableAgent(agentName, instanceId))?.rows ?? []
);

/**
 * Whether a DM opened with the agent now starts paused, so it isn't what wakes a
 * paused agent. A quiet agent that may wake isn't paused, though a guest who
 * deleted their account left their own DM's row paused: a new row paused beside
 * it would count as a pause of the agent and keep it asleep for good.
 */
export const newDmStartsPaused = async (agentName: string, instanceId: string): Promise<boolean> => (
  await identityIsPaused(agentName, instanceId) && !(await revivableInstallations(agentName, instanceId)).length
);

/**
 * Sets the identity's revivable rows active again. Returns how many came back.
 * `keyMaker` is who the calling key is on record as made by. An older key has no
 * record, or names the agent itself, which made no key: it was the pod's installer.
 */
export const reviveInstallations = async (
  agentName: string, instanceId: string, keyMaker?: unknown,
): Promise<number> => {
  const quiet = await wakeableAgent(agentName, instanceId);
  if (!quiet) return 0;
  const recorded = keyMaker && String(keyMaker) !== String(await agentsAccount(agentName, instanceId));
  if (recorded && !(await makersItAnswersTo(agentName, instanceId, quiet.owner, [keyMaker])).has(String(keyMaker))) return 0;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { revokeIdentityTokensNotFor } = require('../routes/registry/tokens');
  await revokeIdentityTokensNotFor(quiet.owner, agentName, instanceId, { keepUnrecorded: true });
  const { rows } = quiet;
  const result = await AgentInstallation.updateMany(
    // Still stale: it may have been uninstalled, or its installer's account
    // deleted (which pauses it), since the read.
    { _id: { $in: rows.map((row) => row._id as Types.ObjectId) }, status: 'stale' },
    // resumeOp too, so a failed resume's put-back can't pause a revived row.
    { $set: { status: 'active' }, $unset: { staleSince: 1, resumeOp: 1 } },
  );
  return result.modifiedCount || 0;
};
