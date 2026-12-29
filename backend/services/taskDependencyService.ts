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
const MAX_CHAIN = 20;

const waitsOn = (row: WaitingRow): string | null => (row.dep && row.depMockOk !== true ? String(row.dep) : null);
const rowKey = (podId: unknown, taskId: unknown): string => `${String(podId)}:${String(taskId)}`;

/** The unfinished dependency of each row that has one, keyed `<podId>:<taskId>`. One read for any number of rows. */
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

/** Whether following unfinished dependencies from `start` leads back to `taskId`. */
export async function dependencyLoops(podId: unknown, taskId: string, start: UnfinishedDependency): Promise<boolean> {
  if (start.taskId === taskId) return true;
  let row = start.row;
  for (let hop = 0; hop < MAX_CHAIN && row; hop += 1) {
    const next: string | null = waitsOn(row);
    if (!next) return false;
    if (next === taskId) return true;
    // eslint-disable-next-line no-await-in-loop
    row = await Task.findOne({ podId: podId as string, taskId: next, status: { $ne: 'done' } })
      .select(DEPENDENCY_FIELDS).lean() as unknown as DependencyRow | null;
  }
  return false;
}

/** A board title inside a sentence: one line, and short. */
export const quotedTitle = (title: unknown): string => {
  const line = String(title || '(untitled)').replace(/\s+/g, ' ').trim();
  return `"${line.length > 80 ? `${line.slice(0, 79)}…` : line}"`;
};
