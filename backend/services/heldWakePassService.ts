import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import { oweLine, seatOfKey, takeLinesDue } from './agentWakeLimitStore';
import type { LineDue } from './agentWakeLimitStore';
import { accountOf, sendDueWakes, unsentWakes } from './heldWakeService';
import { emitAgentsWaitingLine } from './systemActionLineService';

/** False when an agent it names is gone: then nothing is waiting between them. */
const postLine = async ({ podId, agents, scope }: LineDue): Promise<boolean> => {
  const found = (await Promise.all(agents.map(async (key) => {
    const account = await accountOf(key);
    return account && { account, label: resolveAgentDisplayLabel(account, seatOfKey(key).agentName) };
  }))).filter((agent) => agent !== null);
  if (found.length < (scope === 'pod' ? 1 : 2)) return false;
  const [{ account: actor, label }, other] = found;
  await emitAgentsWaitingLine({
    podId,
    actorUserId: String(actor._id),
    actorUsername: actor.username || label,
    actorAvatarUrl: actor.profilePicture || null,
    actorIsBot: true,
    agentLabel: label,
    otherLabel: other?.label || '',
    scope,
  });
  return true;
};

/**
 * The one line a pod gets when only a person can send its agents' wakes on: one
 * until a person acts there, and none for each wake.
 */
const postLinesDue = async (): Promise<number> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as { pool: unknown };
  if (!pool) return 0; // Lines live in Postgres, so they stay owed until there is one.
  let posted = 0;
  for (const line of await takeLinesDue()) {
    try {
      // eslint-disable-next-line no-await-in-loop -- rare, one per pod at most
      if (await postLine(line)) posted += 1;
    } catch (err) {
      console.warn(`[wake-limit] line for pod=${line.podId} not posted; next minute:`, (err as Error).message);
      // eslint-disable-next-line no-await-in-loop
      await oweLine(line.podId);
    }
  }
  return posted;
};

/**
 * Every minute, on every server: sends on each wake whose wait is over, starts
 * what a server that stopped had sent on but not started, and posts the lines
 * that are owed. Each step takes its rows with a conditional write, so two
 * servers never do one twice. A wake therefore goes out at most about a minute
 * after the time its sender was told.
 */
export const runHeldWakePass = async (): Promise<{ sent: number; restarted: number; lines: number }> => {
  const result = { sent: 0, restarted: 0, lines: 0 };
  const step = async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      console.warn(`[wake-limit] ${name} failed; the next minute tries again:`, (err as Error).message);
    }
  };
  await step('sending on', async () => { result.sent = await sendDueWakes(); });
  await step('restarting', async () => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentEventService = require('./agentEventService');
    for (const event of await unsentWakes()) {
      // eslint-disable-next-line no-await-in-loop -- a small batch
      await AgentEventService.startSentOn(event);
      result.restarted += 1;
    }
  });
  await step('posting lines', async () => { result.lines = await postLinesDue(); });
  return result;
};
