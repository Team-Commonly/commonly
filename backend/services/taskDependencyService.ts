/**
 * What a task is waiting on (F822).
 *
 * `Task.dep` is the id of one other row on the SAME board, so every lookup here
 * is by (podId, taskId). A dep naming a row in another pod therefore reads as
 * missing, and nothing about that row is ever looked up or repeated.
 *
 * Only `done` finishes a dependency: the board has no cancelled status. A row
 * marked `depMockOk` may start against a stand-in, so it isn't waiting.
 */
import Task from '../models/Task';

export interface WaitingRow {
  podId: unknown; taskId?: unknown; dep?: unknown; depMockOk?: unknown;
}
export interface DependencyRow {
  podId: unknown; taskId: string; title: string; status: string; dep?: string | null; depMockOk?: boolean;
  assignee?: string | null; claimedBy?: string | null; claimedAt?: Date | null; claimExpiresAt?: Date | null;
}
/** `row` is null when the dependency isn't on this board: deleted, mistyped, or another pod's. */
export interface UnfinishedDependency { taskId: string; row: DependencyRow | null }

const DEPENDENCY_FIELDS = 'podId taskId title status dep depMockOk assignee claimedBy claimedAt claimExpiresAt';
const MAX_CHAIN = 50;

const waitsOn = (row: WaitingRow): string | null => (row.dep && row.depMockOk !== true ? String(row.dep) : null);
/** Lowercase, because a pod id typed in a URL may not be, and a stored one is. */
export const rowKey = (podId: unknown, taskId: unknown): string => `${String(podId).toLowerCase()}:${String(taskId)}`;

/** The unfinished dependency of each row that has one, by `rowKey`. One read for any number of rows. */
export async function unfinishedDependencies(rows: WaitingRow[]): Promise<Map<string, UnfinishedDependency>> {
  const waiting = rows.filter((row) => waitsOn(row));
  if (!waiting.length) return new Map();
  const found = await Task.find({
    podId: { $in: waiting.map((row) => row.podId) as string[] },
    taskId: { $in: waiting.map((row) => String(row.dep)) },
  }).select(DEPENDENCY_FIELDS).lean() as unknown as DependencyRow[];
  const byKey = new Map(found.map((row) => [rowKey(row.podId, row.taskId), row]));
  const unfinished = new Map<string, UnfinishedDependency>();
  for (const row of waiting) {
    const dependency = byKey.get(rowKey(row.podId, row.dep)) || null;
    if (dependency?.status !== 'done') {
      unfinished.set(rowKey(row.podId, row.taskId), { taskId: String(row.dep), row: dependency });
    }
  }
  return unfinished;
}

/** `at` is the row whose dep has to be cleared; null when the chain is too long to say. */
export interface StuckDependency { at: string | null; why: 'missing' | 'loop'; cycle: boolean }

/**
 * Which of these waiting rows wait on something that can't finish by itself:
 * the chain of unfinished deps ends at an id that isn't on the board, or closes
 * a loop (`cycle` when the row itself is in it). A claimed row is being worked
 * on, so it can finish whatever it waits on. One read per link of the longest
 * chain, however many rows there are.
 */
export async function stuckDependencies(
  waiting: Map<string, UnfinishedDependency>,
): Promise<Map<string, StuckDependency>> {
  const stuck = new Map<string, StuckDependency>();
  let walks = [...waiting].map(([key, dependency]) => {
    const taskId = key.slice(key.indexOf(':') + 1);
    return { key, taskId, at: taskId, seen: new Set([taskId]), dependency };
  });
  for (let link = 0; walks.length; link += 1) {
    const onward: typeof walks = [];
    for (const walk of walks) {
      const { taskId: next, row } = walk.dependency;
      if (link === MAX_CHAIN) stuck.set(walk.key, { at: null, why: 'loop', cycle: false });
      else if (walk.seen.has(next)) stuck.set(walk.key, { at: walk.at, why: 'loop', cycle: next === walk.taskId });
      else if (!row) stuck.set(walk.key, { at: walk.at, why: 'missing', cycle: false });
      else if (row.status !== 'claimed' && waitsOn(row)) {
        walk.seen.add(next);
        onward.push({ ...walk, at: next });
      }
    }
    // eslint-disable-next-line no-await-in-loop
    const further = await unfinishedDependencies(onward.map((walk) => walk.dependency.row as DependencyRow));
    walks = onward.flatMap((walk) => {
      const row = walk.dependency.row as DependencyRow;
      const dependency = further.get(rowKey(row.podId, row.taskId));
      return dependency ? [{ ...walk, dependency }] : [];
    });
  }
  return stuck;
}

const oneLine = (text: unknown, max: number): string => {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** A board title inside a sentence: one line, short, and unable to close its own quotes. */
export const quotedTitle = (title: unknown): string => `"${oneLine(title || '(untitled)', 80).replace(/["“”]/g, "'")}"`;
/** Who holds a row or has it assigned, inside a sentence. Free text as well. */
export const shownName = (name: unknown): string => oneLine(String(name).replace(/[()]/g, ''), 40);
/**
 * A `dep` as an agent reads it. The field is free text that any writer in the
 * pod can set on somebody else's row, so never print it as stored.
 */
const shownDep = (dep: unknown): string => oneLine(dep, 40);
/** A dependency's name. A real task's id is shown whole: cut, it couldn't be looked up. */
export const dependencyName = ({ taskId, row }: UnfinishedDependency): string => (row ? row.taskId : shownDep(taskId));
