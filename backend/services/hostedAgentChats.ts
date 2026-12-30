/**
 * An agent Commonly runs has no channel outside this server, so nobody but
 * Commonly reads what it is in. When its owner takes it over (a key, a webhook
 * address, a runtime of their own), what runs it can read every pod it is in,
 * so it first leaves each direct chat its owner isn't in. It stays in its
 * owner's own chat, and the other person keeps their messages.
 */
import type { Types } from 'mongoose';
import Pod, { type PodType } from '../models/Pod';
import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import { endDirectChatRows, leaveDirectChats, splitDirectChats } from './agentDirectChats';
import AgentEventService from './agentEventService';
import AgentIdentityService from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { isPlatformAgent } from './agentNames';
import { configRunsHere, RUN_HERE_FILTER } from './hostedEngine';
import { PERSONAL_POD_TYPES } from './podTypePolicyService';
import { goneInstallers, willSolelyInstallRuntimeIdentity } from './runtimeIdentityOwnership';

type Bot = { _id: Types.ObjectId; botMetadata?: { ownerUserId?: unknown } };
type Row = {
  _id: Types.ObjectId; podId: Types.ObjectId; agentName: string; instanceId?: string;
  status?: string; installGeneration?: number; config?: unknown;
};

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

/** A push address standing on any row. A hosted install beside one is refused: a chat opened there copies the newest row's settings. */
export const hasWebhookAddress = async (agentName: string, instanceId: string): Promise<boolean> => Boolean(
  await AgentInstallation.exists({
    $and: [rowsOf(agentName, instanceId)], status: { $ne: 'uninstalled' }, 'config.runtime.webhookUrl': { $gt: '' },
  }).collation(IDENTITY_COLLATION),
);

export const WEBHOOK_AGENT_NOT_HOSTED = {
  code: 'webhook_agent_not_hosted',
  error: 'This agent has a webhook address, so Commonly can\'t run it as well. Clear the address first, or use a different name.',
};

/**
 * Whether this agent is going from Commonly to its owner: Commonly runs it now,
 * or a row it ran on ended and the agent hasn't left its chats since. Chats
 * opened after it left were opened with its owner running it, and stay.
 */
const isLeavingHosting = async (identity: Record<string, unknown>): Promise<boolean> => Boolean(
  await AgentInstallation.exists({
    $and: [identity, RUN_HERE_FILTER, {
      $or: [{ status: { $ne: 'uninstalled' } }, { hostedChatsLeftAt: { $exists: false } }],
    }],
  }).collation(IDENTITY_COLLATION),
);

/**
 * Only once every chat was left, and only on the rows Commonly ran that had
 * ended when this run read them, or that it ended itself (which raises their
 * install generation by one). A row that came back and ended meanwhile can have
 * gained chats this run never saw, so it keeps no mark and the next run looks.
 */
const recordLeft = async (rows: Row[], endedHere: Row[]): Promise<void> => {
  const ended = new Set(endedHere);
  const done = rows.filter((row) => configRunsHere(row.config) && (ended.has(row) || row.status === 'uninstalled'));
  if (!done.length) return;
  await AgentInstallation.updateMany({
    status: 'uninstalled',
    $or: done.map((row) => ({
      _id: row._id,
      installGeneration: ((row.installGeneration || 0) + (ended.has(row) ? 1 : 0)) || { $in: [null, 0] },
    })),
  }, { $set: { hostedChatsLeftAt: new Date() } });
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
  const bot = await User.findOne({ username, isBot: true }).select('_id botMetadata.ownerUserId').lean() as Bot | null;
  if (!await isLeavingHosting(identity)) return;
  const recorded = bot?.botMetadata?.ownerUserId;
  const stays = recorded && !(await goneInstallers([recorded])).size ? recorded : ownerId;

  const rows = await AgentInstallation.find(identity).collation(IDENTITY_COLLATION)
    .select('_id podId agentName instanceId status installGeneration config').lean() as Row[];
  const chats = await Pod.find({
    type: { $in: [...PERSONAL_POD_TYPES] as PodType[] },
    $or: [{ _id: { $in: rows.map((row) => row.podId) } }, ...(bot ? [{ members: bot._id }] : [])],
  }).select('_id type members').lean() as Array<{ _id: unknown; type?: string; members?: unknown[] }>;
  const inChat = new Set(chats.map((chat) => String(chat._id)));
  const { endedRows, left } = splitDirectChats(chats, rows.filter((row) => inChat.has(String(row.podId))), stays);
  if (!left.length) {
    await recordLeft(rows, []);
    return;
  }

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
  await recordLeft(rows, endedRows);
};

/** The same, before an install: only for a caller who would be the agent's only installer. */
export const leaveChatsBeforeOwnInstall = async (
  agentName: string, instanceId: string, userId: unknown,
): Promise<void> => {
  if ((await willSolelyInstallRuntimeIdentity(userId, agentName, instanceId)).owned) {
    await leaveChatsBeforeSelfRun(agentName, instanceId, userId);
  }
};
