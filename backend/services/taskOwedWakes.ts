/**
 * F846: a saved task change and the wakes it owes survive a crash together.
 *
 * The write that makes a change saves the wake with it (`oweWake`, taskWriteService).
 * The writer then sends it, and `sendDueWakes` sends what is still owed a minute
 * later: the server stopped in between, or an agent couldn't be told. Each send
 * carries the wake's id, and one event per agent may carry it, so an agent that
 * was told already isn't woken again.
 *
 * It has two parts, and one failing never holds back or repeats the other: the
 * pod's agents (notifyPodAgents), and whoever created the task (tellTaskCreator).
 * Only a creator whose news is a line in the pod's part waits for that line.
 */
import Task from '../models/Task';
import type { OwedWake } from '../models/Task';
import { saveTask, stampTask } from './taskWriteService';
import { emitTaskUpdated, notifyPodAgents } from './taskEventService';
import { tellTaskCreator } from './taskOutcomeNoticeService';

type Row = Record<string, unknown>;

const BATCH = 100;
const MINUTE_MS = 60 * 1000;
const LONGEST_WAIT_MINUTES = 60;
// The waits double from 1 to 60 minutes, so the 30th try comes a day after the
// first. Tries are counted, not hours since the save, because only a running server
// makes one: a server that was off for a weekend still sends what it owes.
const GIVE_UP_AFTER_TRIES = 30;
// Each agent is told once. So while part of the news can't be read, nobody is
// told, and after this many tries (7 minutes) they hear the part that can.
const TELL_WHAT_IS_KNOWN_AFTER = 3;

const settle = (taskId: unknown, id: string) => stampTask({ _id: taskId }, { $pull: { owedWakes: { id } } });

// Why it isn't sent stays in the log; the wake is still owed.
const attempt = async (send: () => Promise<boolean>): Promise<boolean> => {
  try {
    return await send() === true;
  } catch (err) {
    console.warn('[task-wake] not sent yet:', (err as Error).message);
    return false;
  }
};

/**
 * Send one owed wake, and take it off the row once everyone has it. Never
 * rejects: the change is saved, and a wake that fails here is still owed. False
 * when someone is still to be told.
 */
export const sendOwedWake = async (podId: unknown, task: Row, owed: OwedWake | null): Promise<boolean> => {
  if (!owed) return true;
  let allTold = false;
  try {
    const agentsTold = await attempt(() => notifyPodAgents(
      podId, task, owed.kind, owed.actor, owed.before, {
        dependentsOnly: owed.dependentsOnly,
        owedKey: owed.id,
        became: owed.became,
        said: owed.said,
        newsMustBeRead: owed.tries < TELL_WHAT_IS_KNOWN_AFTER,
      },
    ));
    // Second, because a line in the pod's news can stand in for the creator's notice.
    const creatorTold = owed.creatorTold || await attempt(() => tellTaskCreator(podId, task, owed, agentsTold));
    allTold = agentsTold && creatorTold;
    if (allTold) await settle(task._id, owed.id);
    // Kept, because a later try could decide differently: the creator's own next
    // task may no longer be waiting on this one.
    else if (creatorTold && !owed.creatorTold) {
      await stampTask({ _id: task._id, 'owedWakes.id': owed.id }, { $set: { 'owedWakes.$.creatorTold': true } });
    }
  } catch (err) {
    console.warn('[task-wake] not sent yet:', (err as Error).message);
  }
  return allTold;
};

/**
 * Drop a wake that failed for a day, and say so on the task in the same write. The
 * line is bookkeeping: it wakes nobody, and it isn't news that is offered again.
 */
const giveUp = async (task: Row, owed: OwedWake, now: Date): Promise<void> => {
  const change = owed.said ? `this change: "${owed.said.replace(/\s+/g, ' ').slice(0, 200)}"` : 'this task';
  const row = await saveTask(
    { _id: task._id, 'owedWakes.id': owed.id },
    {
      $pull: { owedWakes: { id: owed.id } },
      $push: {
        updates: {
          text: `Not every agent could be told about ${change}. The server tried for a day and has stopped. Mention whoever should act on it.`,
          author: 'kernel-sweep',
          authorId: null,
          createdAt: now,
        },
      },
    },
    { returnDocument: 'after', timestamps: false, lean: true },
  );
  if (!row) return;
  console.error(`[task-wake] gave up on ${String(task.taskId)} in pod ${String(task.podId)} after ${owed.tries + 1} tries; owed since ${owed.at.toISOString()}`);
  emitTaskUpdated(task.podId, row, 'updated');
};

/** Send the wakes whose first send didn't finish. Safe to run in two processes at once. */
export const sendDueWakes = async (now = new Date()): Promise<void> => {
  const rows = await Task.find({ 'owedWakes.tryAfter': { $type: 'date', $lte: now } })
    .select('+owedWakes').sort({ 'owedWakes.tryAfter': 1 }).limit(BATCH).lean() as unknown as Row[];
  for (const { owedWakes, ...task } of rows) {
    for (const owed of (owedWakes as OwedWake[]).filter((wake) => wake.tryAfter <= now)) {
      const wait = Math.min(2 ** owed.tries, LONGEST_WAIT_MINUTES) * MINUTE_MS;
      // Whoever moves `tries` on sends it. The wait starts first, so one that
      // stops the server or never finishes comes back later, not at once.
      // eslint-disable-next-line no-await-in-loop
      const taken = await stampTask(
        { _id: task._id, owedWakes: { $elemMatch: { id: owed.id, tries: owed.tries } } },
        { $set: { 'owedWakes.$.tryAfter': new Date(now.getTime() + wait) }, $inc: { 'owedWakes.$.tries': 1 } },
      );
      // eslint-disable-next-line no-await-in-loop
      if (!taken.modifiedCount || await sendOwedWake(task.podId, task, owed)) continue;
      // Only a try that just failed drops a wake, so none is lost untried.
      // eslint-disable-next-line no-await-in-loop
      if (owed.tries + 1 >= GIVE_UP_AFTER_TRIES) await giveUp(task, owed, now);
    }
  }
};
