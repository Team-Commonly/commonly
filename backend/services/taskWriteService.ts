/**
 * F846: the one file in the server that writes a task.
 *
 * A write is a single atomic update or insert, and the rules it depends on (who
 * holds the row, what state it is in) sit in that write's own filter, so a check
 * can't pass on a row that changed a moment later. Routes and services decide
 * what to write and call one of these; none of them calls a write method on the
 * Task model. backend/.eslintrc.js refuses it anywhere but here, in scripts and
 * in tests.
 */
import { randomUUID } from 'crypto';
import Task from '../models/Task';
import type { OwedWake, OwedWakeBecame, OwedWakeBefore } from '../models/Task';
import type { ClaimCopy } from './taskClaimNumber';
import { refuseIfPodClosed } from './podWriteFence';

type Filter = Record<string, unknown>;
type Update = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;

/** What a revision write read, and holds the row to while it writes. */
export interface TaskBefore {
  updatedAt: Date;
  status: string;
  assignee?: string | null;
  claimedBy?: string | null;
  claimedByUserId?: string | null;
  claimedAt?: Date | null;
  claimExpiresAt?: Date | null;
  lapsedFrom?: string | null;
  settledByUserId?: string | null;
  lastHolderUserId?: string | null;
  claimCopies?: ClaimCopy[];
}

// How long the writer has to send a wake itself before the job does
// (taskOwedWakes). Longer than a close's own follow-up work takes.
export const OWED_WAKE_FIRST_TRY_MS = 60 * 1000;

/**
 * F846: a wake that a change owes its pod's agents. Give it to the write that
 * makes the change, as `owes`, then to `sendOwedWake`. It's saved with the change,
 * so a server that stops between the two still sends it.
 */
export const oweWake = (
  kind: OwedWake['kind'],
  actor?: { userId?: unknown; isAgent?: boolean; agentName?: string; instanceId?: string } | null,
  before: OwedWakeBefore | null = null,
  dependentsOnly = false,
): OwedWake => {
  const at = new Date();
  return {
    id: randomUUID(),
    kind,
    actor: actor ? { ...actor, userId: actor.userId ? String(actor.userId) : undefined } : null,
    before: before && {
      status: before.status, assignee: before.assignee, claimedBy: before.claimedBy, settledByUserId: before.settledByUserId,
    },
    dependentsOnly,
    at,
    tryAfter: new Date(at.getTime() + OWED_WAKE_FIRST_TRY_MS),
    tries: 0,
  };
};

const pick = (from: OwedWakeBecame, keys: Array<keyof OwedWakeBecame>): OwedWakeBecame => (
  Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]))
);

const lastLine = (pushed: unknown): string | null => {
  const each = (pushed as { $each?: unknown[] } | undefined)?.$each;
  const line = (Array.isArray(each) ? each[each.length - 1] : pushed) as { text?: string } | undefined;
  return line?.text ?? null;
};

// What the change did goes in with the wake: by the time a later pass sends it,
// the row may have another owner, or be finished a second time. `row` is what the
// write is held to, when the caller read it.
const withOwed = (update: Update, owed?: OwedWake | null, row?: OwedWakeBefore): Update => {
  if (!owed) return update;
  const set = (update.$set || {}) as OwedWakeBecame;
  const push = (update.$push || {}) as Record<string, unknown>;
  const became = {
    ...pick(row || {}, ['status', 'assignee', 'claimedBy']), ...pick(set, ['status', 'assignee', 'claimedBy', 'completedAt']),
  };
  return { ...update, $push: { ...push, owedWakes: { ...owed, became, said: lastLine(push.updates) } } };
};

/** One atomic update, saved with the wake it owes. Null when no row meets the filter. */
export const saveTask = async (
  filter: Filter,
  update: Update,
  { owes, heldTo, ...options }: {
    returnDocument?: 'before' | 'after'; timestamps?: boolean; lean?: boolean; arrayFilters?: Filter[];
    owes?: OwedWake | null;
    /** The row as read, when the filter lets the write land on nothing else. */
    heldTo?: OwedWakeBefore;
  } = { returnDocument: 'after' },
): Promise<Row> => Task.findOneAndUpdate(filter, withOwed(update, owes, heldTo), options);

// Each lost round means somebody else's write landed, so this many writers at
// once all get through.
const REVISION_TRIES = 8;

/**
 * An update that also gives the row its next revision, with the row as it was
 * just before.
 *
 * A pending unassigned row is offered again only when updatedAt advances past
 * offeredAt. Mongoose's wall-clock timestamp can run behind a revision that a
 * concurrent write already bumped, so this reserves the next value against the
 * stored one instead of letting a later write move it back.
 *
 * `update` may be a function of the row read and of the write's time. The write
 * is held to that same row, so what the function decided is still true when it
 * lands; if the row changed, it's asked again.
 *
 * `owes`: the wake this change owes, or a function that decides it from the row
 * read. What it decided comes back as `owed`.
 */
export const updateTaskWithRevisionSnapshot = async (
  filter: Filter,
  update: Update | ((before: TaskBefore, at: Date) => Update | Promise<Update>),
  { owes = null }: { owes?: OwedWake | null | ((before: TaskBefore) => OwedWake | null) } = {},
): Promise<{ task: Row; previous: TaskBefore; at: Date; owed: OwedWake | null } | null> => {
  const key = { podId: filter.podId, taskId: filter.taskId } as Filter;
  // An automatic renewal moves only the lease, not the revision.
  const readsLease = typeof update === 'function' && !('claimExpiresAt' in filter);
  const leaseOf = (row: TaskBefore): number => new Date(row.claimExpiresAt ?? 0).getTime();
  await refuseIfPodClosed(filter.podId);
  for (let attempt = 0; attempt < REVISION_TRIES; attempt += 1) {
    const current = await Task.findOne(key)
      .select('updatedAt claimedBy claimedByUserId claimedAt claimExpiresAt lapsedFrom assignee status settledByUserId lastHolderUserId +claimCopies')
      .lean() as TaskBefore | null;
    if (!current) return null;
    const at = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
    const change = typeof update === 'function' ? await update(current, at) : update;
    const owed = typeof owes === 'function' ? owes(current) : owes;
    const task = await saveTask(
      {
        ...filter,
        updatedAt: current.updatedAt,
        // A caller that already constrains the assignee (a claim on a task a person
        // started) or claimedBy (note renewal) decided on that value, so it stands;
        // otherwise bind the ownership snapshot to this CAS.
        ...('assignee' in filter ? {} : { assignee: current.assignee ?? null }),
        ...('claimedBy' in filter ? {} : { claimedBy: current.claimedBy ?? null }),
        ...(readsLease ? { claimExpiresAt: current.claimExpiresAt ?? null } : {}),
      },
      { ...change, $set: { ...(change.$set as Update || {}), updatedAt: at } },
      {
        returnDocument: 'after',
        timestamps: false,
        owes: owed,
        heldTo: { status: current.status, assignee: current.assignee ?? null, claimedBy: current.claimedBy ?? null },
      },
    );
    // The revision and ownership predicates bind this snapshot to the write.
    if (task) return { task, previous: current, at, owed };
    // Retry a changed revision, owner, or status; otherwise a caller predicate
    // (such as a live lease) refused the write.
    const latest = await Task.findOne(key).select('updatedAt assignee claimedBy claimExpiresAt status').lean() as TaskBefore | null;
    if (!latest || (latest.updatedAt.getTime() === current.updatedAt.getTime()
      && (latest.assignee ?? null) === (current.assignee ?? null)
      && (latest.claimedBy ?? null) === (current.claimedBy ?? null)
      && (!readsLease || leaseOf(latest) === leaseOf(current))
      && latest.status === current.status)) return null;
  }
  return null;
};

export const updateTaskWithRevision = async (
  filter: Filter,
  update: Update,
  options: { owes?: OwedWake | null } = {},
): Promise<Row> => (await updateTaskWithRevisionSnapshot(filter, update, options))?.task || null;

// F845: how often a create asks for a number before it gives up.
const TASK_NUMBER_TRIES = 5;

export const nextTaskId = async (podId: string): Promise<{ taskId: string; taskNum: number }> => {
  // Native runtime rows are N-<num>-<agent>-<ts>, and parse to NaN here.
  // Read as numbers: as text, TASK-999 sorts after TASK-1000. Prod has TASK rows
  // with no taskNum, so that field can't order them.
  const rows = await Task.find({ podId, taskId: /^TASK-\d+$/ }).select('taskId -_id').lean() as Array<{ taskId?: string }>;
  const lastNum = rows.reduce((max, row) => Math.max(max, parseInt((row.taskId || '').replace('TASK-', ''), 10) || 0), 0);
  const num = lastNum + 1;
  return { taskId: `TASK-${String(num).padStart(3, '0')}`, taskNum: num };
};

// Two creates that read the board at the same moment get the same next number, and
// the unique (podId, taskId) index lets one of them in.
const isTaskNumberTaken = (err: unknown): boolean => {
  const duplicate = err as { code?: number; keyPattern?: Record<string, number>; message?: string };
  return duplicate.code === 11000
    && (duplicate.keyPattern ? duplicate.keyPattern.taskId === 1 : !!duplicate.message?.includes('podId_1_taskId_1'));
};

const insertTask = async (fields: Record<string, unknown>, owes?: OwedWake | null): Promise<Row> => {
  if (!owes) return Task.create(fields);
  const became = { status: 'pending', assignee: null, claimedBy: null, ...pick(fields as OwedWakeBecame, ['status', 'assignee']) };
  const task = await Task.create({ ...fields, owedWakes: [{ ...owes, became }] }) as Row;
  // A new document still holds what the schema leaves out of every read.
  task.owedWakes = undefined;
  return task;
};

/**
 * A new row, saved with the wake it owes. One that brings no `taskId` gets the
 * board's next TASK number, and another when somebody took that one first (F845).
 * Any other duplicate, such as the same source and title, is the caller's to answer.
 */
export const createTask = async (
  fields: Record<string, unknown>, owes: OwedWake | null = null, tries = TASK_NUMBER_TRIES,
): Promise<Row> => {
  if (fields.taskId) return insertTask(fields, owes);
  const { taskId, taskNum } = await nextTaskId(String(fields.podId || ''));
  try {
    return await insertTask({ ...fields, taskNum, taskId }, owes);
  } catch (err) {
    if (tries <= 1 || !isTaskNumberTaken(err)) throw err;
    // A short random wait, so creates that clashed don't read the board in step again.
    await new Promise((resolve) => { setTimeout(resolve, Math.random() * 25); });
    return createTask(fields, owes, tries - 1);
  }
};

/** Several new rows that bring their own ids: a new workspace's starter list. */
export const createTasks = async (rows: Array<Record<string, unknown>>): Promise<Row[]> => Task.create(rows) as Promise<Row[]>;

/**
 * Bookkeeping on a row that isn't news on the board: when it was offered, a
 * lease's end, a reminder's last note. It leaves `updatedAt` alone, so the row
 * isn't offered or announced again because of it.
 */
export const stampTask = async (filter: Filter, update: Update): Promise<{ modifiedCount: number; matchedCount: number }> => (
  Task.updateOne(filter, update, { timestamps: false })
);

export const stampTasks = async (filter: Filter, update: Update): Promise<{ modifiedCount: number }> => (
  Task.updateMany(filter, update, { timestamps: false })
);
