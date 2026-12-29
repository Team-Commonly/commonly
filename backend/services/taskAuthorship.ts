/**
 * Who wrote each part of a task, so the server can tell a task its owner wrote
 * from one that carries someone else's words.
 *
 * An agent on a personal login may start only on its owner's own request. A
 * board task counts as one when the owner wrote its title and any notes and
 * assigned it to that agent. `ownerWroteTask` answers that, when the wake is
 * served (accountUseStamp.ts). The rule: docs/agents/byo-account-use.md.
 *
 * Every route that writes a task's title, notes, assignee or dependency, or
 * creates or reopens one, records it through `authorshipOnCreate` or
 * `authorshipOnChange`. Each record holds a hash of the value it was made for,
 * so a writer that skips this (the system's own do) leaves no record, or one
 * that no longer matches. The task then reads as unproven, never as the owner's.
 *
 * `by` is the caller's own user id. An agent is recorded as its own bot, never
 * as its owner, and words the server chose as null.
 */
import { createHash } from 'crypto';

type Row = Record<string, any>;

// `epoch` is the task's grantEpoch at the write. Every close moves it, so a
// record from before the last close can be told from one made since.
interface PartRecord { by: string | null; hash: string; epoch: number }
export interface TaskAuthorship {
  title?: PartRecord;
  notes?: PartRecord;
  assignee?: PartRecord;
  dep?: PartRecord;
  opened?: { by: string | null; epoch: number };
}
export interface OwnedSeat { ownerUserId: string; agentUserId: string; boardName: string }

/** What `ownerWroteTask` reads, for a query. */
export const AUTHORSHIP_FIELDS = '+authorship title notes assignee lapsedFrom dep status claimedBy grantEpoch';

const PARTS = ['title', 'notes', 'assignee', 'dep'] as const;
type Part = typeof PARTS[number];

const textOf = (value: unknown): string => (value === undefined || value === null ? '' : String(value));
// Seats match an assignee whatever its letter case, so its record does too.
const hashOf = (part: Part, value: unknown): string => createHash('sha256')
  .update(part === 'assignee' ? textOf(value).toLowerCase() : textOf(value)).digest('hex');
const TITLE_CHANGED = 'title updated';
const epochOf = (task: Row): number => Number(task.grantEpoch) || 0;

/**
 * The record for a new task. `suggested` is for a title the caller was offered
 * and only clicked to add: those aren't their words, so it gets no author.
 */
export function authorshipOnCreate(
  task: Row, by: unknown, { suggested = false }: { suggested?: boolean } = {},
): TaskAuthorship {
  const author = textOf(by) || null;
  const record: TaskAuthorship = { opened: { by: author, epoch: 0 } };
  PARTS.forEach((part) => {
    record[part] = { by: part === 'title' && suggested ? null : author, hash: hashOf(part, task[part]), epoch: 0 };
  });
  return record;
}

// Whether an unrecorded title can only be this person's: a task from before
// records were kept that they typed themselves, whose history shows nobody else
// changing its title.
const mustHaveWrittenTitle = (task: Row, author: string | null): boolean => Boolean(author)
  && !task.authorship?.title
  && !task.sourceRef
  && textOf(task.createdByUserId) === author
  && Array.isArray(task.updates)
  && task.updates.every((entry: Row) => !textOf(entry?.text).includes(TITLE_CHANGED) || textOf(entry.authorId) === author);

/** What `authorshipOnChange` reads, for a query. */
export const AUTHORSHIP_CHANGE_FIELDS = `${AUTHORSHIP_FIELDS} createdByUserId sourceRef updates.text updates.authorId`;

/**
 * The `$set` entries that record a change. `current` is the row as read before
 * the write, with AUTHORSHIP_CHANGE_FIELDS.
 *
 * Words sent back unchanged keep their author: a form that resends a teammate's
 * title doesn't make the sender its author. A task from before records were kept
 * has no author to keep, so saving one again records its title for the person who
 * can only have written it (`mustHaveWrittenTitle`). An assignee is a choice, not
 * words, so a person who names the same agent again has assigned it (`isPerson`). An
 * agent repeating it hasn't, or its own update would undo its owner's choice.
 * An emptied part is always recorded, so clearing an assignee the claim sweep
 * already cleared still withdraws the assignment.
 */
export function authorshipOnChange(
  current: Row, changes: Row, by: unknown, { isPerson = false }: { isPerson?: boolean } = {},
): Record<string, unknown> {
  const author = textOf(by) || null;
  const epoch = epochOf(current);
  const set: Record<string, unknown> = {};
  PARTS.forEach((part) => {
    if (changes[part] === undefined) return;
    const next = textOf(changes[part]);
    const unchanged = next !== '' && next === textOf(current[part]);
    const theirs = isPerson && (part === 'assignee' || (part === 'title' && mustHaveWrittenTitle(current, author)));
    if (unchanged && !theirs) return;
    set[`authorship.${part}`] = { by: author, hash: hashOf(part, next), epoch };
  });
  if (current.status === 'done' && changes.status !== undefined && changes.status !== 'done') {
    set['authorship.opened'] = { by: author, epoch };
  }
  return set;
}

// Who wrote the value now stored, or null when nobody is recorded for it.
const authorOf = (task: Row, part: Part, value: unknown = task[part]): string | null => {
  const record = (task.authorship as TaskAuthorship | undefined)?.[part];
  return record && record.hash === hashOf(part, value) ? record.by : null;
};

// The claim sweep empties the assignee of a claim that ran out, and keeps who
// held it in `lapsedFrom` until the next claim. It records nothing, so the
// owner's assignment stands. Any other empty assignee was cleared on purpose.
const ownerAssigned = (task: Row, { ownerUserId, boardName }: OwnedSeat): boolean => {
  const assignee = textOf(task.assignee);
  if (assignee) return assignee.toLowerCase() === boardName.toLowerCase() && authorOf(task, 'assignee') === ownerUserId;
  return (task.status !== 'pending' || Boolean(textOf(task.lapsedFrom)))
    && authorOf(task, 'assignee', boardName) === ownerUserId;
};

const heldByAnother = (task: Row, { agentUserId, boardName }: OwnedSeat): boolean => task.status === 'claimed'
  && ![agentUserId, boardName.toLowerCase()].includes(textOf(task.claimedBy).toLowerCase());

// A task that was finished starts again only when the owner or the agent itself
// reopened it, or the owner has written on it since.
const openedByOwner = (task: Row, { ownerUserId, agentUserId }: OwnedSeat): boolean => {
  const record = (task.authorship || {}) as TaskAuthorship;
  const epoch = epochOf(task);
  return (record.opened?.epoch === epoch && [ownerUserId, agentUserId].includes(String(record.opened.by)))
    || (['title', 'notes', 'assignee'] as const).some((part) => record[part]?.by === ownerUserId
      && record[part]?.epoch === epoch);
};

/**
 * The title and notes a change replaces, for the task's history, so anyone can
 * see what it said when an agent stopped starting it. An agent rewriting its own
 * words, such as a progress note, replaces nothing anyone else wrote.
 */
export function replacedWords(
  current: Row, changes: Row, by: unknown, { isPerson = false }: { isPerson?: boolean } = {},
): { title?: string; notes?: string } | undefined {
  const words = (['title', 'notes'] as const)
    .filter((part) => changes[part] !== undefined && textOf(current[part]) !== ''
      && textOf(changes[part]) !== textOf(current[part])
      && (isPerson || !textOf(by) || authorOf(current, part) !== textOf(by)))
    .map((part) => [part, textOf(current[part])]);
  return words.length ? Object.fromEntries(words) : undefined;
}

/** The notes the owner wrote, or an empty string when they are someone else's. */
export function ownerNotes(task: Row, ownerUserId: string): string {
  return authorOf(task, 'notes') === ownerUserId ? textOf(task.notes) : '';
}

/** Whether the owner, or the agent itself, set the dependency the task waits on. */
export function dependencySetBySeat(task: Row, { ownerUserId, agentUserId }: OwnedSeat): boolean {
  return Boolean(textOf(task.dep)) && [ownerUserId, agentUserId].includes(String(authorOf(task, 'dep')));
}

/**
 * Whether this task is its owner's own request to this agent: the owner wrote
 * the title and any notes, and gave it to the agent. Notes the agent wrote
 * itself don't count against it, and a wake leaves them out (`ownerNotes`).
 * Read the row with AUTHORSHIP_FIELDS: one read without them is unproven.
 */
export function ownerWroteTask(task: Row, seat: OwnedSeat): boolean {
  const { ownerUserId, agentUserId, boardName } = seat;
  return Boolean(ownerUserId && agentUserId && boardName) && ownerUserId !== agentUserId
    && task.status !== 'done'
    && authorOf(task, 'title') === ownerUserId
    && (textOf(task.notes) === '' || [ownerUserId, agentUserId].includes(String(authorOf(task, 'notes'))))
    && ownerAssigned(task, seat)
    && !heldByAnother(task, seat)
    && openedByOwner(task, seat);
}
