/**
 * F846: a saved task change and the wakes it owes survive a crash together.
 *
 * The write that makes a change saves the wake with it (`oweWake`, taskWriteService).
 * The writer then sends it, and `sendDueWakes` sends what is still owed a minute
 * later: the server stopped in between, or an agent couldn't be told. Each send
 * carries the wake's id, and one event per agent may carry it, so an agent that
 * was told already isn't woken again. A claim also owes the pod its chat line, which
 * carries the id the same way (F856).
 */
import Task from '../models/Task';
import type { OwedWake } from '../models/Task';
import User from '../models/User';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import { emitSystemActionLine } from './systemActionLineService';
import { saveTask, stampTask } from './taskWriteService';
import { emitTaskUpdated, notifyPodAgents } from './taskEventService';
import type { HeldFor } from './heldWakeService';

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

interface SendHow {
  /** Takes in the agents whose wake is held over the limit on agents waking one another. Each counts as told. */
  held?: HeldFor[];
  /** An earlier send may have told some of the agents. */
  again?: boolean;
}

/** False when an agent is still to be told. */
const tellAgents = async (podId: unknown, task: Row, owed: OwedWake, { held, again }: SendHow): Promise<boolean> => {
  try {
    return await notifyPodAgents(
      podId, task, owed.kind, owed.actor, owed.before, {
        dependentsOnly: owed.dependentsOnly,
        dependentsDue: owed.dependentsDue,
        owedKey: owed.id,
        became: owed.became,
        said: owed.said,
        newsMustBeRead: owed.tries < TELL_WHAT_IS_KNOWN_AFTER,
        held,
        again,
      },
    );
  } catch (err) {
    console.warn('[task-wake] not sent yet:', (err as Error).message);
    return false;
  }
};

/** Write "X claimed TASK-n" in the pod, once per claim. True when none is owed (any more). */
const writeClaimLine = async (podId: unknown, task: Row, owed: OwedWake): Promise<boolean> => {
  if (!owed.claimLine) return true;
  try {
    const actor = await User.findById(owed.actor?.userId)
      .select('username displayName isBot botMetadata profilePicture').lean() as Row | null;
    if (!actor) return true;
    const username = String(actor.username);
    await emitSystemActionLine({
      podId: String(podId),
      actorUserId: String(actor._id),
      actorName: actor.isBot ? resolveAgentDisplayLabel(actor as never, username) : username,
      actorUsername: username,
      actorAvatarUrl: (actor.profilePicture as string | undefined) || null,
      actorIsBot: Boolean(actor.isBot),
      action: 'task-claimed',
      taskId: String(task.taskId),
      onceKey: `task-claimed:${owed.id}`,
    });
    return true;
  } catch (err) {
    console.warn('[task-wake] claim line not written:', (err as Error).message);
    // Without PostgreSQL there is nowhere to write it, now or later.
    return !process.env.PG_HOST;
  }
};

/**
 * One try at everything a wake owes. `allTold` is about the agents alone. The wake
 * comes off the row once all of it is `done`. Neither rejects.
 */
const send = (
  podId: unknown, task: Row, owed: OwedWake, how: SendHow,
): { allTold: Promise<boolean>; done: Promise<boolean> } => {
  const allTold = tellAgents(podId, task, owed, how);
  const done = Promise.all([allTold, writeClaimLine(podId, task, owed)]).then(async (parts) => {
    if (!parts.every(Boolean)) return false;
    try {
      await settle(task._id, owed.id);
    } catch (err) {
      console.warn('[task-wake] sent, but still on the task:', (err as Error).message);
    }
    return true;
  });
  return { allTold, done };
};

/**
 * Send one owed wake. Never rejects: the change is saved, and what fails here is
 * still owed. False when some of it is.
 */
export const sendOwedWake = async (
  podId: unknown, task: Row, owed: OwedWake | null, how: SendHow = {},
): Promise<boolean> => (
  !owed || send(podId, task, owed, how).done
);

/**
 * The writer's own send, with the agents that have to wait for it (heldWakeService,
 * heldAnswer). A claim's line goes on by itself: a slow one mustn't hide them.
 */
export const sendNow = async (podId: unknown, task: Row, owed: OwedWake | null): Promise<{ held: HeldFor[] }> => {
  const held: HeldFor[] = [];
  if (owed) {
    const { allTold, done } = send(podId, task, owed, { held });
    await (owed.claimLine ? allTold : done);
  }
  return { held };
};

/**
 * Drop a wake that failed for a day, and say so on the task in the same write. The
 * line is bookkeeping: it wakes nobody, and it isn't news that is offered again.
 */
const giveUp = async (task: Row, owed: OwedWake, now: Date, allTold: boolean): Promise<void> => {
  const change = owed.said ? `this change: "${owed.said.replace(/\s+/g, ' ').slice(0, 200)}"` : 'this task';
  const text = allTold
    ? 'The line about this claim could not be posted in the pod. The server tried for a day and has stopped.'
    : `Not every agent could be told about ${change}. The server tried for a day and has stopped. Mention whoever should act on it.`;
  const row = await saveTask(
    { _id: task._id, 'owedWakes.id': owed.id },
    {
      $pull: { owedWakes: { id: owed.id } },
      $push: {
        updates: {
          text,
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
      if (!taken.modifiedCount) continue;
      // eslint-disable-next-line no-await-in-loop
      const { allTold, done } = send(task.podId, task, owed, { again: true });
      // Only a try that just failed drops a wake, so none is lost untried.
      // eslint-disable-next-line no-await-in-loop
      if (!await done && owed.tries + 1 >= GIVE_UP_AFTER_TRIES) await giveUp(task, owed, now, await allTold);
    }
  }
};
