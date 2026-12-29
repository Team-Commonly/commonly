import { randomUUID } from 'crypto';
import AgentEvent from '../models/AgentEvent';
import Task from '../models/Task';
import { compareTaskPriority } from '../utils/taskPriority';
import { stampTask, stampTasks } from './taskWriteService';

/**
 * F846: what the kernel sweep has offered, and to whom it got.
 *
 * An offer marks its tasks (Task.offeredAt), so each is offered once and not on every
 * pass. That is only right while the offer can still be read. So a wake keeps the
 * offers it carries through every change that joins it, and tasks whose offer no agent
 * got are unmarked, which makes them due again.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;
export type OfferedRow = {
  _id?: unknown; taskId?: string; title?: string; priority?: string; taskNum?: number; lapsedFrom?: string | null;
};
export type OfferRevision = { _id?: unknown; taskId?: unknown; updatedAt?: unknown; dep?: string | null; stuck?: boolean };
/** The offer in a wake: the tasks it names, and how many there are in all. */
export type Offer = { rows: OfferedRow[]; total: number };

const MAX_NAMED_ITEMS = 5;
const UNCLAIMED = { status: 'pending', assignee: { $in: [null, ''] } };
const NOT_READ = ['failed', 'expired'];
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// An agent that fails on every wake must not be started with the same work all day.
const RETURNS_A_DAY = 3;

/** Text somebody else wrote, on one line, that can't close a bracket and go on as the server. */
export const quotedText = (text: unknown, max: number): string => String(text)
  .replace(/\s+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').slice(0, max);

/** The part of a wake that offers this work. Empty when nothing is left of it. */
export const offerText = (offer?: Offer | null): string => {
  if (!offer?.total) return '';
  // #1080 part 3: a rescued row names who it lapsed from. Without it the wake
  // says "unclaimed" about work that has an open PR against it, and the only
  // thing standing between that and a duplicate implementation is whether a
  // peer happens to be reading the pod.
  const listed = offer.rows.map((row) => {
    const line = `- ${row.taskId || '?'} — [${row.priority || 'P2'}] ${quotedText(row.title || '(untitled)', 80)}`;
    return row.lapsedFrom ? `${line}  [lapsed from ${row.lapsedFrom} — check their work before starting]` : line;
  });
  const more = offer.total - offer.rows.length;
  return [
    `[The kernel found unclaimed work in this pod — ${offer.total} pending, unassigned:]`,
    '',
    ...listed,
    ...(more > 0 ? [`…and ${more} more on the board.`] : []),
    '',
    'Nobody named you; the board did. If one of these is genuinely yours to',
    'do: claim it first (a 409 means a peer got there — move on), then start.',
    'If none fit your role, return NO_REPLY as your ENTIRE reply — anything',
    'written after the token is posted publicly. Do not narrate the list back.',
  ].join('\n');
};

/** An offer of these tasks, with what is still unclaimed of the offers a waiting wake already carries. */
export async function offerOf(podId: string, items: OfferedRow[], total: number, carried: string[] = []): Promise<Offer> {
  // Unchanged since: one that changed is due by itself, or waits for another task now.
  const earlier: OfferedRow[] = carried.length ? await Task.find({
    podId, offerId: { $in: carried }, ...UNCLAIMED, $expr: { $gte: ['$offeredAt', '$updatedAt'] },
  } as Row).select('taskId title priority taskNum lapsedFrom').lean() as Row[] : [];
  const due = new Set(items.map((item) => String(item._id)));
  const kept = earlier.filter((row) => !due.has(String(row._id)));
  const rows = [...items, ...kept].sort(compareTaskPriority as (a: OfferedRow, b: OfferedRow) => number)
    .slice(0, MAX_NAMED_ITEMS)
    .map(({ taskId, title, priority, lapsedFrom }) => ({ taskId, title, priority, lapsedFrom }));
  return { rows, total: total + kept.length };
}

/** The same offer without the tasks that somebody has since. */
export async function stillOffered(podId: string, offer?: Offer | null): Promise<Offer | null> {
  if (!offer?.total) return null;
  try {
    const open = await Task.find({ podId, taskId: { $in: offer.rows.map((row) => row.taskId) }, ...UNCLAIMED } as Row)
      .select('taskId').lean() as Row[];
    const ids = new Set(open.map((row) => row.taskId));
    const rows = offer.rows.filter((row) => ids.has(row.taskId));
    return { rows, total: offer.total - (offer.rows.length - rows.length) };
  } catch (err) {
    console.warn('[task-offer] offered tasks unreadable, so all are named again:', (err as Error).message);
    return offer;
  }
}

export const newOfferId = (): string => randomUUID();

const unmark = (filter: Record<string, unknown>) => (
  stampTasks({ ...filter, ...UNCLAIMED }, { $unset: { offeredAt: 1, offerId: 1 } })
);

/**
 * Mark the exact revisions offered. A board edit made meanwhile has a newer
 * updatedAt, so it doesn't match, and its task stays due for the next sweep.
 */
export async function stampOfferedRevisions(revisions: OfferRevision[], offerId?: string, podId?: string): Promise<void> {
  const candidates = revisions.filter((revision) => revision._id && revision.updatedAt);
  await Promise.all(candidates.map(async (revision) => {
    try {
      await stampTask(
        { _id: revision._id, updatedAt: revision.updatedAt },
        { $set: { offeredAt: revision.updatedAt, ...(offerId ? { offerId } : {}) } },
      );
    } catch (err) {
      console.warn(`[task-event] offered-at stamp failed for ${String(revision.taskId || revision._id)}:`, (err as Error).message);
    }
  }));
  // F822: a finish makes the tasks that waited on it due again. One that came between
  // the offer and the mark did that too early, so the mark comes off here.
  const deps = candidates.filter((revision) => revision.stuck && revision.dep).map((revision) => revision.dep);
  if (!offerId || !deps.length) return;
  try {
    const finished = await Task.distinct('taskId', { podId, taskId: { $in: deps }, status: 'done' } as Row);
    if (finished.length) await unmark({ podId, offerId, dep: { $in: finished } });
  } catch (err) {
    console.warn('[task-event] finished dependencies unreadable after an offer:', (err as Error).message);
  }
}

/**
 * Unmark the tasks of offers that no agent got: every wake that carried them expired,
 * or was given up on. An offer that another agent has, or may still read, stays.
 * So does one that was lost this minute: the sweep that made it may not have marked
 * its tasks yet, and the mark would come after this.
 */
export async function returnLostOffers(now: Date): Promise<void> {
  const lost = await AgentEvent.find({
    offers: { $type: 'string' }, status: { $in: NOT_READ }, offersReturnedAt: null, updatedAt: { $lt: new Date(now.getTime() - MINUTE_MS) },
  } as Row).select('podId +offers').lean() as Row[];
  for (const event of lost) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const [elsewhere, returns] = await Promise.all([
        // `$type` is what lets this use the partial index.
        AgentEvent.distinct('offers', { offers: { $in: event.offers, $type: 'string' }, status: { $nin: NOT_READ } } as Row),
        AgentEvent.distinct('offersReturnedAt', {
          podId: event.podId, offers: { $type: 'string' }, offersReturnedAt: { $gt: new Date(now.getTime() - DAY_MS) },
        } as Row),
      ]);
      const gone = event.offers.filter((id: string) => !elsewhere.includes(id));
      if (!gone.length) {
        // eslint-disable-next-line no-await-in-loop
        await AgentEvent.updateOne({ _id: event._id }, { $unset: { offers: 1 } });
      } else if (returns.length < RETURNS_A_DAY || returns.some((at) => Number(at) === now.getTime())) {
        // eslint-disable-next-line no-await-in-loop
        const { modifiedCount } = await unmark({ podId: event.podId, offerId: { $in: gone } });
        // Somebody has every one of its tasks: nothing went back, so it doesn't count.
        const outcome = modifiedCount ? { $set: { offersReturnedAt: now } } : { $unset: { offers: 1 } };
        // eslint-disable-next-line no-await-in-loop
        await AgentEvent.updateOne({ _id: event._id }, outcome);
      }
    } catch (err) {
      console.warn('[task-offer] an unread offer stays marked until the next pass:', (err as Error).message);
    }
  }
}
