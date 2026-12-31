/**
 * F873. An agent whose turn ended before its model ran is given one waiting
 * message at a time, for a week after its last such report. On Windows the CLI
 * passes what the agent should read inside a command of at most 32,767
 * characters. Several long messages in one turn are over that, so every retry
 * failed, and every new message joined them and failed too. One by one, each has
 * that room to itself.
 *
 * A completed turn doesn't end it: the next one could carry them all again. Nor
 * does a move to another computer, so there it can last a few days for nothing.
 */
import { turnNeverStarted } from '../config/spawnFailureReasons';
import { resolveAgentType } from './agentNames';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

// A message nobody takes waits a week (agentEventService.garbageCollect). A
// computer that comes back within it shouldn't get all of them in one turn.
const LASTS_MS = 7 * 24 * 60 * 60 * 1000;

type Agent = { agentUserId: unknown } | { agentName: string; instanceId: string };
type Row = {
  _id: unknown;
  turnNotStartedAt?: Date | null;
  lastTurn?: (Parameters<typeof turnNeverStarted>[0] & { at: Date }) | null;
};

/** Keeps when this agent last reported a turn that never started. It never moves back. */
export const noteTurnNeverStarted = (agentUserId: unknown, at: Date): Promise<unknown> => (
  User.updateOne({ _id: agentUserId }, { $max: { turnNotStartedAt: at } }));

/** False when it can't be read: the agent then gets the page any agent gets. */
export async function takesOneAtATime(agent: Agent, now = Date.now()): Promise<boolean> {
  try {
    const row = await User.findOne('agentUserId' in agent ? { _id: agent.agentUserId, isBot: true } : {
      isBot: true,
      'botMetadata.agentName': resolveAgentType(agent.agentName),
      'botMetadata.instanceId': agent.instanceId,
    }).select({ turnNotStartedAt: 1, lastTurn: 1 }).lean() as Row | null;
    if (!row) return false;
    const noted = Number(row.turnNotStartedAt || 0);
    // A report from before this was kept stands only in `lastTurn`, which the next one replaces.
    const reported = row.lastTurn && turnNeverStarted(row.lastTurn) ? row.lastTurn.at : null;
    if (reported && Number(reported) > noted) await noteTurnNeverStarted(row._id, reported);
    return Math.max(noted, Number(reported || 0)) > now - LASTS_MS;
  } catch (err) {
    console.warn('[one-at-a-time] not read, so the whole page goes out:', (err as Error).message);
    return false;
  }
}
