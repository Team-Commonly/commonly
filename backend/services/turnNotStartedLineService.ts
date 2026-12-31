/**
 * F873. A Bring your own agent whose turn ended before its model ran. On Windows
 * a whole command is at most 32,767 characters, and older CLIs pass what the agent
 * should read inside it: a few long messages waiting together are over that, so
 * the agent's tool never starts. The agent keeps polling, so it reads as
 * connected, and the person sees nothing.
 *
 * Its computer already reports that the turn failed. From that report on, the
 * agent gets one message at a time (oneMessageAtATime), and the chat says so, at
 * most once per agent, pod and UTC day. A message that is given up all the same
 * gets a second line.
 *
 * The report names no message, only the agent. The CLI renews what a turn
 * carries as the turn starts, so the pod of the delivery renewed last is the one
 * whose turn failed.
 */

import { turnNeverStarted, PROMPT_TOO_LONG } from '../config/spawnFailureReasons';
import {
  emitTurnGivenUpLine, emitTurnNotStartedLine, hasTurnNotStartedLineSince, sharesTurnGivenUpLineSince,
} from './systemActionLineService';
import { oneAtATime, personsMessages, startOfUtcDay } from './unsandboxedPodLineService';
import { windowsAgentRunCommand } from './cliNpxCommand';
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
type Waiting = { _id: unknown; type?: unknown; podId?: unknown; payload?: Record<string, unknown> | null };

// One turn carries ten at most, and a pod can have a few more on hand.
const WAITING_READ = 50;
const HOUR_MS = 60 * 60 * 1000;

type Report = Parameters<typeof turnNeverStarted>[0];
type Beside = { messageId: string | number | null; threadRootId?: string | number | null };

const agentKeyOf = (agentName: string, instanceId?: string | null): string => (
  `${agentName.toLowerCase()}:${instanceId || 'default'}`
);

const lineOf = (agent: AgentRow, agentName: string, podId: string, beside: Beside) => ({
  podId,
  actorUserId: String(agent._id),
  actorUsername: agent.username || agentName,
  actorAvatarUrl: agent.profilePicture || null,
  actorIsBot: true as const,
  agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName) as string,
  agentKey: agentKeyOf(agentName, agent.botMetadata?.instanceId),
  messageId: beside.messageId,
  threadRootId: beside.threadRootId ?? null,
});

/** Posts the line when this report says so and a person is waiting. Never throws: the report already stands. */
export async function noteTurnNotStarted({ agentUserId, report, olderCli, now = new Date() }: {
  agentUserId: unknown; report: Report; olderCli: boolean; now?: Date;
}): Promise<boolean> {
  if (!turnNeverStarted(report)) return false;
  try {
    const agent = await User.findOne({ _id: agentUserId, isBot: true })
      .select('username profilePicture botMetadata').lean() as AgentRow | null;
    const agentName = agent?.botMetadata?.agentName;
    if (!agent || !agentName) return false;
    const deliveries = await AgentEvent.find({
      agentName: agentName.toLowerCase(), instanceId: agent.botMetadata?.instanceId || 'default', status: 'delivered',
    }).sort({ deliveredAt: -1 }).limit(WAITING_READ).select('type podId payload').lean() as Waiting[];
    const podId = String(deliveries[0]?.podId ?? '');
    if (!podId) return false;
    const held = deliveries.filter((event) => String(event.podId) === podId);
    await AgentEvent.updateMany(
      { _id: { $in: held.map((event) => event._id) }, status: 'delivered' }, { $set: { notStartedAt: now } },
    );
    const [newest] = (await personsMessages(held)).sort((a, b) => Number(b.messageId) - Number(a.messageId));
    if (!newest) return false;
    const line = lineOf(agent, agentName, podId, newest);
    // Updating helps only a CLI from before long text left the command line. Such a
    // CLI can't name the cause either, and only an agent started by hand on Windows
    // sends that report.
    const tooLong = report.reason === PROMPT_TOO_LONG;
    const updateCommand = olderCli && !tooLong ? windowsAgentRunCommand(agentName, agent.botMetadata?.instanceId) : null;
    return await oneAtATime(`${podId}|${line.agentKey}`, async () => {
      if (await hasTurnNotStartedLineSince(podId, line.agentKey, startOfUtcDay(now))) return false;
      await emitTurnNotStartedLine({ ...line, tooLong, updateCommand });
      return true;
    });
  } catch (err) {
    console.warn('[turn-not-started] notice failed:', describeError(err).message);
    return false;
  }
}

/** Whether this message's turn never started and its chat already says that the agent will try again. */
export async function saysItTriesAgain(event: {
  agentName?: string; instanceId?: string; podId?: unknown; notStartedAt?: Date;
}): Promise<boolean> {
  return Boolean(event.notStartedAt) && hasTurnNotStartedLineSince(
    String(event.podId), agentKeyOf(String(event.agentName), event.instanceId), startOfUtcDay(new Date(event.notStartedAt as Date)),
  );
}

/**
 * Says that a message was given up because the agent couldn't start. Messages
 * given up within an hour of each other share one line, unless the later one was
 * written after it. `onceKey` names this message, whichever line it got, so a try
 * that comes after that hour writes no second one. Throws as its caller does.
 */
export async function tellGivenUp({
  agent, agentName, podId, since, beside, onceKey, now = new Date(),
}: {
  agent: AgentRow; agentName: string; podId: string; since: Date; beside: Beside; onceKey: string; now?: Date;
}): Promise<void> {
  const line = lineOf(agent, agentName, podId, beside);
  const from = new Date(Math.max(since.getTime(), now.getTime() - HOUR_MS));
  await oneAtATime(`${podId}|${line.agentKey}`, async () => {
    if (await sharesTurnGivenUpLineSince(podId, line.agentKey, from, onceKey)) return;
    await emitTurnGivenUpLine({ ...line, onceKey });
  });
}

/**
 * Whether this chat was told so in the last hour, for the CLI's own "my last few
 * tries failed", which would follow seconds later and say less. The CLI posts that
 * at most once an hour in a pod (turn-failure-notice.js). False when it can't be
 * read: a second line is better than none.
 */
export async function toldInTheLastHour({
  podId, agentName, instanceId, now = new Date(),
}: {
  podId: string; agentName: string; instanceId?: string | null; now?: Date;
}): Promise<boolean> {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  if (!require('../config/db-pg').pool) return false;
  return hasTurnNotStartedLineSince(podId, agentKeyOf(agentName, instanceId), new Date(now.getTime() - HOUR_MS))
    .catch((err) => {
      console.warn('[turn-not-started] standing line not read:', describeError(err).message);
      return false;
    });
}
