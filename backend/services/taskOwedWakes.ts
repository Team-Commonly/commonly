/**
 * F846: a saved task change and the wakes it owes survive a crash together.
 *
 * The write that makes a change saves the wake with it (`oweWake`, taskWriteService).
 * The writer then sends it, and `sendDueWakes` sends what is still owed a minute
 * later: the server stopped in between, or an agent couldn't be told. Each send
 * carries the wake's id, and one event per agent may carry it, so an agent that
 * was told already isn't woken again.
 */
import Task from '../models/Task';
import type { OwedWake } from '../models/Task';
import { stampTask } from './taskWriteService';
import { notifyPodAgents } from './taskEventService';

type Row = Record<string, unknown>;

const BATCH = 100;
const MINUTE_MS = 60 * 1000;
const LONGEST_WAIT_MINUTES = 60;
const GIVE_UP_AFTER_MS = 24 * 60 * MINUTE_MS;
// Each agent is told once. So while part of the news can't be read, nobody is
// told, and after this many tries (7 minutes) they hear the part that can.
const TELL_WHAT_IS_KNOWN_AFTER = 3;

const settle = (taskId: unknown, id: string) => stampTask({ _id: taskId }, { $pull: { owedWakes: { id } } });

/**
 * Send one owed wake, and take it off the row once every agent has it. Never
 * rejects: the change is saved, and a wake that fails here is still owed.
 */
export const sendOwedWake = async (podId: unknown, task: Row, owed: OwedWake | null): Promise<void> => {
  if (!owed) return;
  try {
    const allTold = await notifyPodAgents(
      podId, task, owed.kind, owed.actor, owed.before, {
        dependentsOnly: owed.dependentsOnly,
        owedKey: owed.id,
        became: owed.became,
        said: owed.said,
        newsMustBeRead: owed.tries < TELL_WHAT_IS_KNOWN_AFTER,
      },
    );
    if (allTold === true) await settle(task._id, owed.id);
  } catch (err) {
    console.warn('[task-wake] not sent yet:', (err as Error).message);
  }
};

/** Send the wakes whose first send didn't finish. Safe to run in two processes at once. */
export const sendDueWakes = async (now = new Date()): Promise<void> => {
  const rows = await Task.find({ 'owedWakes.tryAfter': { $type: 'date', $lte: now } })
    .select('+owedWakes').sort({ 'owedWakes.tryAfter': 1 }).limit(BATCH).lean() as unknown as Row[];
  for (const { owedWakes, ...task } of rows) {
    for (const owed of (owedWakes as OwedWake[]).filter((wake) => wake.tryAfter <= now)) {
      if (now.getTime() - owed.at.getTime() > GIVE_UP_AFTER_MS) {
        console.error(`[task-wake] gave up on ${String(task.taskId)} in pod ${String(task.podId)} after ${owed.tries} tries`);
        // eslint-disable-next-line no-await-in-loop
        await settle(task._id, owed.id);
        continue;
      }
      const wait = Math.min(2 ** owed.tries, LONGEST_WAIT_MINUTES) * MINUTE_MS;
      // Whoever moves `tries` on sends it. The wait starts first, so one that
      // stops the server or never finishes comes back later, not at once.
      // eslint-disable-next-line no-await-in-loop
      const taken = await stampTask(
        { _id: task._id, owedWakes: { $elemMatch: { id: owed.id, tries: owed.tries } } },
        { $set: { 'owedWakes.$.tryAfter': new Date(now.getTime() + wait) }, $inc: { 'owedWakes.$.tries': 1 } },
      );
      // eslint-disable-next-line no-await-in-loop
      if (taken.modifiedCount) await sendOwedWake(task.podId, task, owed);
    }
  }
};
