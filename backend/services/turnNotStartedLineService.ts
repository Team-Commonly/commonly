/**
 * F873. A Bring your own agent whose turn ended before its model ran. On Windows
 * a whole command is at most 32,767 characters, and the CLI passes what the agent
 * should read inside it: a few long messages waiting together are over that, so
 * the agent's tool never starts. Each retry sends the same messages again. The
 * agent keeps polling, so it reads as connected, and the person sees nothing.
 *
 * Its computer already reports that the turn failed. That report now puts one
 * line in the chat, beside the newest message a person is waiting on, at most
 * once per agent, pod and UTC day.
 *
 * The report names no message, only the agent. The CLI renews what a turn
 * carries as the turn starts, so the pod of the delivery renewed last is the one
 * whose turn failed.
 */

import { turnNeverStarted, PROMPT_TOO_LONG } from '../config/spawnFailureReasons';
import { emitTurnNotStartedLine, hasTurnNotStartedLineSince } from './systemActionLineService';
import { oneAtATime, personsMessages, startOfUtcDay } from './unsandboxedPodLineService';
import { describeError } from '../utils/safeErrorLog';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');

type AgentRow = {
  _id: unknown;
  username?: string;
  profilePicture?: string | null;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string };
};
type Waiting = { type?: unknown; podId?: unknown; payload?: Record<string, unknown> | null };

// One turn carries ten at most, and a pod can have a few more on hand.
const WAITING_READ = 50;

type Report = Parameters<typeof turnNeverStarted>[0];
type Beside = { messageId: string | number | null; threadRootId?: string | number | null };

const agentKeyOf = (agentName: string, instanceId?: string | null): string => (
  `${agentName.toLowerCase()}:${instanceId || 'default'}`
);

/** Writes the line unless this agent already has one in the pod since `since`. Whether it wrote it. */
const tellOnceSince = (
  agent: AgentRow, agentName: string, podId: string, since: Date, report: Report, beside: Beside,
): Promise<boolean> => {
  const agentKey = agentKeyOf(agentName, agent.botMetadata?.instanceId);
  return oneAtATime(`${podId}|${agentKey}`, async () => {
    if (await hasTurnNotStartedLineSince(podId, agentKey, since)) return false;
    await emitTurnNotStartedLine({
      podId,
      actorUserId: String(agent._id),
      actorUsername: agent.username || agentName,
      actorAvatarUrl: agent.profilePicture || null,
      actorIsBot: true,
      agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
      agentKey,
      messageId: beside.messageId,
      threadRootId: beside.threadRootId ?? null,
      tooLong: report.reason === PROMPT_TOO_LONG,
    });
    return true;
  });
};

/** Posts the line when this report says so and a person is waiting. Never throws: the report already stands. */
export async function noteTurnNotStarted({ agentUserId, report, now = new Date() }: {
  agentUserId: unknown; report: Report; now?: Date;
}): Promise<boolean> {
  if (!turnNeverStarted(report)) return false;
  try {
    const agent = await User.findOne({ _id: agentUserId, isBot: true })
      .select('username profilePicture botMetadata').lean() as AgentRow | null;
    const agentName = agent?.botMetadata?.agentName;
    if (!agent || !agentName) return false;
    const held = await AgentEvent.find({
      agentName: agentName.toLowerCase(), instanceId: agent.botMetadata?.instanceId || 'default', status: 'delivered',
    }).sort({ deliveredAt: -1 }).limit(WAITING_READ).select('type podId payload').lean() as Waiting[];
    const podId = String(held[0]?.podId ?? '');
    if (!podId) return false;
    const [newest] = (await personsMessages(held.filter((event) => String(event.podId) === podId)))
      .sort((a, b) => Number(b.messageId) - Number(a.messageId));
    if (!newest) return false;
    return await tellOnceSince(agent, agentName, podId, startOfUtcDay(now), report, newest);
  } catch (err) {
    console.warn('[turn-not-started] notice failed:', describeError(err).message);
    return false;
  }
}

/**
 * A person's message to this agent is being given up, and "may be offline" would
 * be the wrong thing to say: its turns fail before they start. True when the chat
 * says so since that message, whether it already did or this call wrote it.
 * Several messages given up together share one line. Throws as the caller does.
 */
export async function toldNotStarted({
  agent, agentName, podId, since, beside,
}: {
  agent: AgentRow & { lastTurn?: (Report & { at?: Date }) | null }; agentName: string; podId: string; since: Date; beside: Beside;
}): Promise<boolean> {
  if (await hasTurnNotStartedLineSince(podId, agentKeyOf(agentName, agent.botMetadata?.instanceId), since)) return true;
  const last = agent.lastTurn;
  if (!last?.at || new Date(last.at) < since || !turnNeverStarted(last)) return false;
  await tellOnceSince(agent, agentName, podId, since, last, beside);
  return true;
}

// The CLI posts its own "my last few tries failed" at most once an hour in a pod
// (turn-failure-notice.js), so this line stands in for it that long.
const STANDS_IN_MS = 60 * 60 * 1000;

/**
 * Whether this chat already says so, for the CLI's own line that would follow
 * seconds later and say less. False when it can't be read: a second line is
 * better than none.
 */
export async function toldInTheLastHour({
  podId, agentName, instanceId, now = new Date(),
}: {
  podId: string; agentName: string; instanceId?: string | null; now?: Date;
}): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  if (!require('../config/db-pg').pool) return false;
  return hasTurnNotStartedLineSince(podId, agentKeyOf(agentName, instanceId), new Date(now.getTime() - STANDS_IN_MS))
    .catch((err) => {
      console.warn('[turn-not-started] standing line not read:', describeError(err).message);
      return false;
    });
}
