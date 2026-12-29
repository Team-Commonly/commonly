import {
  emitNotConnectedLine, emitOfflineLine, hasNotConnectedLineToday, hasOfflineLineSince,
} from './systemActionLineService';
import { classifyRuntime, deriveAgentState, type AgentReachState } from './agentStateService';
import { IDENTITY_COLLATION, installationIdentityFilter } from './agentInstallationIdentity';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');

type NeverConnectedAgent = {
  _id: unknown; username?: string; profilePicture?: string | null;
  botMetadata?: { displayName?: string; instanceId?: string };
  agentRuntimeTokens?: Array<{ lastListenedAt?: Date | string | null; lastMcpSeenAt?: Date | string | null }>;
};

/**
 * The agent's bot row and `deriveAgentState` verdict for its active install in
 * this pod, the one derivation the notices below and the wake fan-out
 * (agentMentionService) all read. Null when either row is missing.
 *
 * A push webhook reads as `unknown` here even when its last delivery failed.
 * These readers act on a listener that stopped checking in: the offline line
 * and the hand-off to the pod's host both say so, and a push webhook has no
 * listener. Its mention is still delivered and retried, so handing the ask to
 * another agent would answer it twice once the endpoint is back. The pod's
 * status line says the delivery failed (agent-states).
 *
 * The install is the row event delivery reads (resolveEffectiveInstallation:
 * the name lowercased, the id exactly as given), since that row decides where
 * the agent's events go, and the ask hand-off reads both. Only where delivery
 * finds no active row is the install read in its older shapes, as runtime auth
 * and rowInPod read it: a default row from before instance ids were stored has
 * none, and an older id can be in another case. Mentions still reach such a
 * row (they go to every active row in the pod, by its stored id, or `default`
 * where it has none), so it says whether the agent is there. That holds when
 * the agent's own row is paused: a pause moves the older rows its caller
 * installed, every one for an instance admin (setIdentityOlderRowsStatus), so
 * one another person installed can stay active, and the agent answers there.
 *
 * A native or push webhook row with no stored instance id reads `unknown`:
 * its events carry `default`, which the in-process runtime and the webhook
 * push match exactly, so neither runs them, and no poll comes. A row whose id
 * differs only in case is reached by that id, so it reads as usual. rowInPod
 * picks the oldest row for writes, which can differ from delivery's while a
 * pod keeps a legacy row.
 */
export async function agentReach({
  podId, agentName, instanceId, now = new Date(),
}: {
  podId: string; agentName: string; instanceId: string; now?: Date;
}): Promise<{ agent: NeverConnectedAgent; state: AgentReachState; mcpOnly?: true; placed?: true } | null> {
  const name = String(agentName).toLowerCase();
  const id = String(instanceId || 'default');
  const install = (await AgentInstallation.findOne({
    agentName: name, instanceId: id, podId: { $eq: podId }, status: 'active',
  }).lean() || await AgentInstallation.findOne(
    { ...installationIdentityFilter(name, id.toLowerCase()), podId: { $eq: podId }, status: 'active' },
    null,
    { collation: IDENTITY_COLLATION, sort: { _id: 1 } },
  ).lean()) as Record<string, unknown> | null;
  if (!install) return null;

  const agent = await User.findOne({
    isBot: true,
    'botMetadata.agentName': agentName,
    'botMetadata.instanceId': instanceId,
  }).select('username profilePicture botMetadata agentRuntimeTokens').lean() as NeverConnectedAgent | null;
  if (!agent) return null;

  const row = install as Parameters<typeof deriveAgentState>[0];
  const { isNative, isPushWebhook, isComputerPlaced } = classifyRuntime(row);
  if (install.instanceId == null && (isNative || isPushWebhook)) return { agent, state: 'unknown' };
  const { state, mcpOnly } = deriveAgentState(row, agent.agentRuntimeTokens || [], '', now.getTime());
  if (isPushWebhook && state === 'gone-dark') return { agent, state: 'unknown' };
  return {
    agent, state, ...(mcpOnly ? { mcpOnly } : {}), ...(isComputerPlaced ? { placed: true as const } : {}),
  };
}

const neverConnectedAgent = async (
  args: Parameters<typeof agentReach>[0],
): Promise<{ agent: NeverConnectedAgent; mcpOnly: boolean; placed: boolean } | null> => {
  const reach = await agentReach(args);
  return reach?.state === 'never-connected'
    ? { agent: reach.agent, mcpOnly: Boolean(reach.mcpOnly), placed: Boolean(reach.placed) } : null;
};

/** Has this agent's install in this pod never connected? */
export async function isNeverConnectedAgent(args: {
  podId: string; agentName: string; instanceId: string; now?: Date;
}): Promise<boolean> {
  return Boolean(await neverConnectedAgent(args));
}

/**
 * TASK-655 item 3. A person @mentions a Bring your own agent that has never
 * polled. The mention still queues (it is delivered the moment the agent
 * connects), but the room now says so once, as a reply to the mention, so the
 * person is not left waiting on silence.
 *
 * ONE DERIVATION. "Never connected" is `deriveAgentState` returning
 * `never-connected`, the same verdict the Your Team row and the stalled-connect
 * nudge use. There is no second rule here.
 *
 * Silent when: there is no message to reply to, the sender is a bot (agents do
 * not get told they are unseen), the install is not active, the agent is not in
 * the never-connected state, or a line for this agent already sits in the pod
 * today.
 */
export async function noteNeverConnectedMention({
  podId,
  agentName,
  instanceId,
  senderId,
  messageId,
  threadRootId,
  now = new Date(),
}: {
  podId: string;
  agentName: string;
  instanceId: string;
  senderId: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  now?: Date;
}): Promise<boolean> {
  // The line is a reply to the mention, and a comment has no message to reply to.
  if (messageId === null) return false;
  const sender = await User.findById(senderId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!sender || sender.isBot) return false;

  const found = await neverConnectedAgent({ podId, agentName, instanceId, now });
  if (!found) return false;
  const { agent, mcpOnly, placed } = found;

  const agentKey = `${agentName}:${instanceId}`;
  // The day check is read-then-insert, so two mentions racing in one process
  // (`@nova @nova`) would both pass it. An in-flight key closes that window;
  // across replicas the worst case stays one extra line, never a dropped mention.
  const flightKey = `${podId}:${agentKey}`;
  if (inFlight.has(flightKey)) return false;
  inFlight.add(flightKey);
  try {
    return await postOnce(podId, agentKey, agent, agentName, messageId, threadRootId, now, { mcpOnly, placed });
  } finally {
    inFlight.delete(flightKey);
  }
}

const inFlight = new Set<string>();

async function postOnce(
  podId: string,
  agentKey: string,
  agent: { _id: unknown; username?: string; profilePicture?: string | null; botMetadata?: { displayName?: string; instanceId?: string } },
  agentName: string,
  messageId: string | number | null,
  threadRootId: string | number | null | undefined,
  now: Date,
  { mcpOnly, placed }: { mcpOnly: boolean; placed: boolean },
): Promise<boolean> {
  if (await hasNotConnectedLineToday(podId, agentKey, now)) return false;

  await emitNotConnectedLine({
    podId,
    actorUserId: String(agent._id),
    actorUsername: agent.username || agentName,
    actorAvatarUrl: agent.profilePicture || null,
    actorIsBot: true,
    agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
    agentKey,
    messageId,
    threadRootId: threadRootId ?? null,
    ...(mcpOnly ? { mcpOnly: true } : {}),
    ...(placed ? { placed: true } : {}),
  });
  return true;
}

/**
 * F300. A person addressed a Bring your own agent that has stopped checking in
 * (`deriveAgentState` → `gone-dark`). Its wake stays pending, so the retire pass
 * never reaches it and the room would say nothing. Told once a UTC day, as a reply
 * to the message. Silent for an agent sender, with no message to reply to, and for
 * any other state: a never-connected agent has its own line above.
 */
export async function noteOfflineMention({
  podId, agentName, instanceId, senderId, messageId, threadRootId, now = new Date(),
}: {
  podId: string;
  agentName: string;
  instanceId: string;
  senderId: string;
  messageId: string | number | null;
  threadRootId?: string | number | null;
  now?: Date;
}): Promise<boolean> {
  if (messageId === null) return false;
  const sender = await User.findById(senderId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!sender || sender.isBot) return false;

  const reach = await agentReach({ podId, agentName, instanceId, now });
  if (reach?.state !== 'gone-dark') return false;
  const { agent } = reach;

  // F783: the owner hears too, through Needs you and its email, at most once
  // a day per agent. Off the room's path: a failed notice never stops the line,
  // so the require runs inside the promise and a load failure is caught too.
  // Required here, not at the top, because that service reads agentReach.
  Promise.resolve()
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    .then(() => require('./agentDownNoticeService').noteAgentDark({
      podId, agent: { ...agent, isBot: true }, senderId, now, placed: Boolean(reach.placed),
    }))
    .catch((error: Error) => console.warn('[agent-down] owner notice failed:', error.message));

  const agentKey = `${agentName}:${instanceId}`;
  const flightKey = `offline:${podId}:${agentKey}`;
  if (inFlight.has(flightKey)) return false;
  inFlight.add(flightKey);
  try {
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    if (await hasOfflineLineSince(podId, agentKey, midnight)) return false;
    await emitOfflineLine({
      podId,
      actorUserId: String(agent._id),
      actorUsername: agent.username || agentName,
      actorAvatarUrl: agent.profilePicture || null,
      actorIsBot: true,
      agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
      agentKey,
      messageId,
      threadRootId: threadRootId ?? null,
    });
    return true;
  } finally {
    inFlight.delete(flightKey);
  }
}
