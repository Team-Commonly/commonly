/**
 * An agent Commonly runs has no channel outside this server, so nobody but
 * Commonly reads what it is in. When its owner takes it over (a key, a webhook
 * address, a runtime of their own), what runs it can read every pod it is in,
 * so it first leaves each direct chat its owner isn't in. It stays in its
 * owner's own chat, and the other person keeps their messages.
 */
import type { Types } from 'mongoose';
import Pod from '../models/Pod';
import User from '../models/User';
import AgentCredential from '../models/AgentCredential';
import { AgentInstallation } from '../models/AgentRegistry';
import { endDirectChatRows, leaveDirectChats, splitDirectChats } from './agentDirectChats';
import AgentEventService from './agentEventService';
import AgentIdentityService from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { isPlatformAgent } from './agentNames';
import { RUN_HERE_FILTER } from './hostedEngine';
import { PERSONAL_POD_TYPES } from './podTypePolicyService';
import { goneInstallers, willSolelyInstallRuntimeIdentity } from './runtimeIdentityOwnership';

type Bot = { _id: Types.ObjectId; apiTokenCreatedAt?: Date; botMetadata?: { ownerUserId?: unknown } };
type Row = { _id: unknown; podId: unknown; agentName: string; instanceId?: string };

const rowsOf = (agentName: string, instanceId: string) => (
  installationIdentityFilterForNames(AgentIdentityService.identityNames(agentName.toLowerCase()), instanceId || 'default')
);

/** Whether Commonly runs this agent now: any row of it, in any pod, that isn't uninstalled. */
export const commonlyRunsAgent = async (agentName: string, instanceId: string): Promise<boolean> => Boolean(
  await AgentInstallation.exists({
    status: { $ne: 'uninstalled' }, $and: [rowsOf(agentName, instanceId), RUN_HERE_FILTER],
  }).collation(IDENTITY_COLLATION),
);

export const HOSTED_AGENT_NO_WEBHOOK = {
  code: 'hosted_agent_no_webhook',
  error: 'Commonly runs this agent, so it can\'t have a webhook address. Remove it first, or connect an agent of your own.',
};

/**
 * Whether this agent is going from Commonly to its owner. Not when Commonly
 * never ran it, and not when its owner has had it since: a key made, or a
 * webhook address stored, after the last hosted row was written. That one has
 * left already, and its direct chats now were opened with its owner running it.
 */
const isLeavingHosting = async (
  identity: Record<string, unknown>, bot: Bot | null,
): Promise<boolean> => {
  const hosted = await AgentInstallation.find({ $and: [identity, RUN_HERE_FILTER] })
    .collation(IDENTITY_COLLATION).select('status updatedAt').lean() as Array<{ status?: string; updatedAt?: Date }>;
  if (!hosted.length) return false;
  if (hosted.some((row) => row.status !== 'uninstalled' || !row.updatedAt)) return true;
  const last = new Date(Math.max(...hosted.map((row) => new Date(row.updatedAt as Date).getTime())));
  const since = { $gt: last };
  if (bot?.apiTokenCreatedAt && new Date(bot.apiTokenCreatedAt) > last) return false;
  const [key, hook] = await Promise.all([
    bot ? AgentCredential.exists({ agentUserId: bot._id, kind: 'runtime', createdAt: since }) : null,
    AgentInstallation.exists({
      $and: [identity], status: { $ne: 'uninstalled' }, updatedAt: since, 'config.runtime.webhookUrl': { $gt: '' },
    }).collation(IDENTITY_COLLATION),
  ]);
  return !key && !hook;
};

/**
 * Run before a key, a webhook address or a runtime of the owner's own is
 * saved for an agent. Does nothing for one its owner already runs
 * (isLeavingHosting), or for the platform's own. It stays in the chats of its
 * owner on record, or with none, of `ownerId`: who is taking it over, which the
 * caller has checked they may. It throws if any step fails, and the caller then
 * saves nothing: a second run finds what is left by the agent's rows and its
 * membership.
 */
export const leaveChatsBeforeSelfRun = async (
  agentName: string, instanceId: string, ownerId: unknown,
): Promise<void> => {
  if (isPlatformAgent(agentName)) return;
  const identity = rowsOf(agentName, instanceId);
  const username = AgentIdentityService.buildAgentUsername(
    AgentIdentityService.resolveAgentType(agentName), instanceId || 'default',
  );
  const bot = await User.findOne({ username, isBot: true }).select('_id apiTokenCreatedAt botMetadata.ownerUserId').lean() as Bot | null;
  if (!await isLeavingHosting(identity, bot)) return;
  const recorded = bot?.botMetadata?.ownerUserId;
  const stays = recorded && !(await goneInstallers([recorded])).size ? recorded : ownerId;

  const rows = await AgentInstallation.find(identity).collation(IDENTITY_COLLATION)
    .select('_id podId agentName instanceId').lean() as Row[];
  const chats = await Pod.find({
    type: { $in: [...PERSONAL_POD_TYPES] },
    $or: [{ _id: { $in: rows.map((row) => row.podId) } }, ...(bot ? [{ members: bot._id }] : [])],
  }).select('_id type members').lean() as Array<{ _id: unknown; type?: string; members?: unknown[] }>;
  const inChat = new Set(chats.map((chat) => String(chat._id)));
  const { endedRows, left } = splitDirectChats(chats, rows.filter((row) => inChat.has(String(row.podId))), stays);
  if (!left.length) return;

  await endDirectChatRows(endedRows);
  // Not brought back by the agent's next install (reviveDmRows).
  await AgentInstallation.updateMany(
    { _id: { $in: endedRows.map((row) => row._id) } }, { $unset: { retiredWithAgentAt: 1 } },
  );
  // What was still waiting there would otherwise be handed to the new runtime.
  for (const row of endedRows) {
    // eslint-disable-next-line no-await-in-loop
    const waiting = await AgentEventService.waitingInPod(row.podId, row);
    // eslint-disable-next-line no-await-in-loop
    await AgentEventService.expireWaitingInPod(row.podId, { only: waiting });
  }
  if (bot) await leaveDirectChats(bot._id, left);
};

/** The same, before an install: only for a caller who would be the agent's only installer. */
export const leaveChatsBeforeOwnInstall = async (
  agentName: string, instanceId: string, userId: unknown,
): Promise<void> => {
  if ((await willSolelyInstallRuntimeIdentity(userId, agentName, instanceId)).owned) {
    await leaveChatsBeforeSelfRun(agentName, instanceId, userId);
  }
};
