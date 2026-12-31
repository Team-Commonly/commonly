import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import {
  clearWakeLimit, countedPods, endLine, seatOfKey, takeLineDue,
} from './agentWakeLimitStore';
import type { LineDue } from './agentWakeLimitStore';
import {
  accountOf, podsHolding, sendDueWakes, unsentWakes,
} from './heldWakeService';
import { installerWroteSince, personActedSince } from './personActivityService';
import { emitAgentsWaitingLine } from './systemActionLineService';

/**
 * Clears the counts where a person acted and they weren't cleared: the server
 * stopped right after it saved what the person did, or the write failed. A
 * message that wakes nobody leaves nothing else to run again. Where the two
 * databases' clocks differ, an act also clears what came that long after it.
 */
const clearMissed = async (): Promise<void> => {
  for (const { podId, since, privateAgents } of await countedPods(await podsHolding())) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one pod at a time, so the pass stays light
      if (await personActedSince(podId, since) || await installerWroteSince(privateAgents, since)) await clearWakeLimit(podId, since);
    } catch (err) {
      console.warn('[wake-limit] looking for a person in pod=%s failed; next minute: %s', podId, (err as Error).message);
    }
  }
};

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
  const tried: string[] = [];
  // One at a time, so a server that stops leaves at most one line waiting its minute.
  /* eslint-disable no-await-in-loop -- rare, one per pod at most */
  for (let line = await takeLineDue(); line; line = await takeLineDue(tried)) {
    tried.push(line.podId);
    let settled: 'posted' | 'nobody' | null = null;
    try {
      settled = await postLine(line) ? 'posted' : 'nobody';
      if (settled === 'posted') posted += 1;
    } catch (err) {
      console.warn('[wake-limit] line for pod=%s not posted; next minute: %s', line.podId, (err as Error).message);
    }
    await endLine(line, settled);
  }
  /* eslint-enable no-await-in-loop */
  return posted;
};

/**
 * Every minute, on every server: clears what a person's act should have
 * cleared, sends on each wake whose wait is over, starts what a server that
 * stopped had sent on but not started, and posts the lines that are owed. Each
 * of the last three takes its rows with a conditional write, so two servers
 * never do one twice. A wake therefore goes out at most about a minute after
 * the time its sender was told.
 */
export const runHeldWakePass = async (): Promise<{ sent: number; restarted: number; lines: number }> => {
  const result = { sent: 0, restarted: 0, lines: 0 };
  const step = async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      console.warn('[wake-limit] %s failed; the next minute tries again: %s', name, (err as Error).message);
    }
  };
  await step('clearing for a person', clearMissed);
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
