/**
 * F854: a wake about an agent's own tasks that waited a long time, or that no turn
 * ever answered. It's owed for as long as one of those tasks is open and still the
 * agent's. When the server gives up on it anyway, the tasks say so.
 */
import Task from '../models/Task';
import { saveTask } from './taskWriteService';
import {
  emitTaskUpdated, holderOf, seatHoldsClaim, seatMatchesAssignee,
} from './taskEventService';

type Row = Record<string, unknown>;

interface Wake {
  agentName?: string;
  instanceId?: string;
  podId?: unknown;
  attempts?: number;
  createdAt?: Date;
  payload?: Row | null;
}

/** The wakes this file is about, as a Mongo filter and for a row already read. */
export const TASK_WAKE_FILTER = {
  $or: [
    { 'payload.boardWake': true },
    { 'payload.assignedTaskWake': true },
    { 'payload.leaseWarningTaskId': { $type: 'string' } },
  ],
};
export const isTaskWake = ({ payload }: Wake): boolean => (
  payload?.boardWake === true || payload?.assignedTaskWake === true || typeof payload?.leaseWarningTaskId === 'string'
);

const aboutFilter = ({ payload, createdAt }: Wake): Row => {
  // A reminder names its rows only in its text: any open one is worth the turn.
  if (payload?.assignedTaskWake) return {};
  const named = [payload?.taskId, payload?.leaseWarningTaskId].filter(Boolean);
  if (Array.isArray(payload?.taskIds)) return { taskId: { $in: [...named, ...payload.taskIds] } };
  // A board wake saved before these lists only counts what joined it. A task that
  // moved since then is the best guess.
  const setFreeBy = ((payload?.unblocked || []) as Array<{ dep?: string }>).map(({ dep }) => dep);
  return {
    $or: [
      { taskId: { $in: named } },
      { dep: { $in: setFreeBy.filter(Boolean) } },
      ...(payload?.boardChanges ? [{ updatedAt: { $gte: createdAt } }] : []),
    ],
  };
};

/** The tasks the wake is about that are open and still the agent's. */
async function openTasksOf(wake: Wake): Promise<Row[]> {
  const seat = { agentName: wake.agentName, instanceId: wake.instanceId };
  const rows = await Task.find({
    podId: wake.podId as never, status: { $in: ['pending', 'claimed', 'blocked'] }, ...aboutFilter(wake),
  }).select('taskId assignee claimedBy').lean() as unknown as Row[];
  const holders = await Promise.all(rows.map((row) => holderOf(row.claimedBy)));
  return rows.filter((row, index) => (
    seatMatchesAssignee(seat, row.assignee)
    // A holder that can't be read might be this agent.
    || holders[index] === undefined || seatHoldsClaim(seat, holders[index])
    // Its last holder is told that a finished task was put back, until somebody has it.
    || (Boolean(wake.payload?.reopened) && !row.assignee && !row.claimedBy)
  ));
}

/** Rejects when the tasks can't be read: the wake then waits. */
export const isStillOwed = async (wake: Wake): Promise<boolean> => (await openTasksOf(wake)).length > 0;

/**
 * One history line on each task the wake was about, now that nobody will be woken
 * for it. It wakes nobody and isn't news that is offered again. Returns whether a
 * line was written. A reminder needs none, because it comes again by itself.
 */
export async function noteUnansweredTaskWake(wake: Wake): Promise<boolean> {
  if (wake.payload?.assignedTaskWake) return false;
  const name = !wake.instanceId || wake.instanceId === 'default' ? wake.agentName : wake.instanceId;
  const text = `The server woke ${name} ${wake.attempts} times about this task and never heard back, so it dropped that wake. `
    + `Mention ${name} to try again, or give the task to somebody else.`;
  const tasks = await openTasksOf(wake);
  for (const task of tasks) {
    // eslint-disable-next-line no-await-in-loop -- one to a few tasks
    const row = await saveTask(
      {
        _id: task._id,
        status: { $ne: 'done' },
        // Not twice, when a later task's line failed and the whole wake is tried again.
        updates: { $not: { $elemMatch: { text, createdAt: { $gte: wake.createdAt } } } },
      },
      {
        $push: {
          updates: {
            text, author: 'kernel-sweep', authorId: null, createdAt: new Date(),
          },
        },
      },
      { returnDocument: 'after', timestamps: false, lean: true },
    );
    if (row) emitTaskUpdated(wake.podId, row, 'updated');
  }
  return tasks.length > 0;
}
