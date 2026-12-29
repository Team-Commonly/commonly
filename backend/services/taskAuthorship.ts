/**
 * Who wrote each part of a task, so the server can tell a task its owner wrote
 * from one that carries someone else's words.
 *
 * An agent on a personal login may start only on its owner's own request. A
 * board task counts as one when the owner wrote its title and any notes and
 * assigned it to that agent. `ownerWroteTask` answers that, when the wake is
 * served (accountUseStamp.ts). The rule: docs/agents/byo-account-use.md.
 *
 * Every route that writes a task's title, notes, assignee, dependency or status,
 * or creates one, records it through `authorshipOnCreate` or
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
// record from before the last close can be told from one made since. `undone`
// says who first took away what each person had put here, until that person
// writes it again: an owner's limits, or a wait, that a teammate removed.
interface PartRecord { by: string | null; hash: string; epoch: number; undone?: Record<string, string> }
export interface TaskAuthorship {
  title?: PartRecord;
  notes?: PartRecord;
  assignee?: PartRecord;
  dep?: PartRecord;
  blocked?: PartRecord;
  opened?: { by: string | null; epoch: number };
  /** Whose agent created the task, by user id, when an agent did. Never changes. */
  agentOwner?: string;
  /** Whose claim ran out, by user id (kernelWorkSweepService.ts). */
  lapsedBy?: string | null;
}
/** The words a change replaced, and who wrote them (null when nobody is recorded). */
export interface ReplacedWords { title?: string; notes?: string; titleBy?: string | null; notesBy?: string | null }
/** What a person's form showed when they opened it. `dep` is what the task waited on, or null. */
export interface SeenTask { title?: string | null; notes?: string | null; dep?: string | null; status?: string }
interface Writer { isPerson?: boolean; seen?: SeenTask }
export interface OwnedSeat { ownerUserId: string; agentUserId: string; boardName: string }

/** What `ownerWroteTask` reads, for a query. */
export const AUTHORSHIP_FIELDS = '+authorship title notes assignee lapsedFrom dep depMockOk status claimedBy claimedByUserId grantEpoch';

// `dep` is what the task waits on, so letting it start on a stand-in is a change
// to it. `blocked` is the other way to hold a task back.
const PART_FIELDS = {
  title: ['title'], notes: ['notes'], assignee: ['assignee'], dep: ['dep', 'depMockOk'], blocked: ['status'],
} as const;
type Part = keyof typeof PART_FIELDS;
const PARTS = Object.keys(PART_FIELDS) as Part[];
const HOLDS: readonly Part[] = ['dep', 'blocked'];
// In `undone`: words nobody is recorded for, and a writer nobody is named for.
const UNRECORDED = 'unrecorded';
const NOBODY = 'nobody';

const textOf = (value: unknown): string => (value === undefined || value === null ? '' : String(value));
const valueOf = (part: Part, row: Row): string => {
  if (part === 'dep') return row.depMockOk === true ? '' : textOf(row.dep);
  if (part === 'blocked') return row.status === 'blocked' ? 'blocked' : '';
  return textOf(row[part]);
};
// Seats match an assignee whatever its letter case, so its record does too.
const hashOf = (part: Part, value: unknown): string => createHash('sha256')
  .update(part === 'assignee' ? textOf(value).toLowerCase() : textOf(value)).digest('hex');
const TITLE_CHANGED = 'title updated';
const epochOf = (task: Row): number => Number(task.grantEpoch) || 0;

/**
 * The record for a new task. `suggested` is for a title the caller was offered
 * and only clicked to add: those aren't their words, so it gets no author.
 * `agentOwner` is the owner of an agent that creates it, from its credentials.
 */
export function authorshipOnCreate(
  task: Row, by: unknown, { suggested = false, agentOwner }: { suggested?: boolean; agentOwner?: string } = {},
): TaskAuthorship {
  const author = textOf(by) || null;
  const record: TaskAuthorship = { opened: { by: author, epoch: 0 }, ...(agentOwner ? { agentOwner } : {}) };
  (['title', 'notes', 'assignee', 'dep'] as const).forEach((part) => {
    record[part] = { by: part === 'title' && suggested ? null : author, hash: hashOf(part, valueOf(part, task)), epoch: 0 };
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

const recordOf = (task: Row, part: Part): PartRecord | undefined => (task.authorship as TaskAuthorship | undefined)?.[part];

// Who wrote the value now stored, or null when nobody is recorded for it.
const authorOf = (task: Row, part: Part, value: unknown = valueOf(part, task)): string | null => {
  const record = recordOf(task, part);
  return record && record.hash === hashOf(part, value) ? record.by : null;
};

/** Whose own words the title is, as it stands now, or null when nobody is recorded for it. */
export const titleAuthor = (task: Row): string | null => authorOf(task, 'title');

/**
 * The account whose claim this task is under, or was when it last ran out. Empty
 * when it isn't known: someone who presses Start makes no claim, and the row can
 * still name an earlier holder. A note that takes back a claim records no holder
 * on the row, but leaves `lapsedBy` when the same account wrote it.
 */
export const claimHolder = (task: Row): string => (
  textOf((task.status === 'claimed' && task.claimedByUserId) || task.authorship?.lapsedBy));

// Who took away what the recorded person put here, when that write left no
// record of its own. Only a claim does that: it takes a task off blocked.
const unrecordedWriter = (task: Row, part: Part): string => (part === 'blocked' && claimHolder(task)) || NOBODY;

/** Who took away what this person last put here, or null while it stands. */
const undoneBy = (task: Row, part: Part, person: string): string | null => {
  const record = recordOf(task, part);
  if (!record) return null;
  if (record.by === person) return authorOf(task, part) === person ? null : unrecordedWriter(task, part);
  const by = record.undone?.[person] ?? record.undone?.[UNRECORDED] ?? null;
  return by === person ? null : by;
};

// What a new record keeps of the ones before it, so a teammate can't clear the
// owner's limits and have the next write cover it.
const nextUndone = (current: Row, part: Part, by: string | null): Pick<PartRecord, 'undone'> => {
  const record = recordOf(current, part);
  const undone = { ...record?.undone };
  if (record?.by && authorOf(current, part) !== record.by) undone[record.by] = unrecordedWriter(current, part);
  if (valueOf(part, current)) {
    const wrote = authorOf(current, part) || UNRECORDED;
    if (wrote !== by) undone[wrote] = by || NOBODY;
  }
  // Whoever writes here now has said what they want, whatever was undone before.
  if (by && undone[UNRECORDED]) undone[by] = by;
  else if (by) delete undone[by];
  return Object.keys(undone).length ? { undone } : {};
};

/**
 * The `$set` entries that record a change. `current` is the row as read before
 * the write, with AUTHORSHIP_CHANGE_FIELDS.
 *
 * Words sent back unchanged keep their author: a form that resends a teammate's
 * title doesn't make the sender its author. New words from a person count as
 * theirs only when the save says what the form showed (`seen`), because a form
 * that was open while a teammate edited the task sends that teammate's older
 * text back as if it were new. The route refuses a save whose `seen` is out of
 * date (routes/tasksApi.ts).
 *
 * A task from before records were kept has no author to keep, so saving one again
 * records its title for the person who can only have written it
 * (`mustHaveWrittenTitle`). An assignee is a choice, not words, so a person who
 * names the same agent again has assigned it (`isPerson`). An agent repeating it
 * hasn't, or its own update would undo its owner's choice. An emptied part is
 * always recorded, so clearing an assignee the claim sweep already cleared still
 * withdraws the assignment.
 *
 * A person who saves the title, notes or assignee having seen that their own wait
 * on the task is gone accepts it as it stands.
 */
export function authorshipOnChange(
  current: Row, changes: Row, by: unknown, { isPerson = false, seen = {} }: Writer = {},
): Record<string, unknown> {
  const author = textOf(by) || null;
  const epoch = epochOf(current);
  const next = { ...current, ...changes };
  const set: Record<string, unknown> = {};
  const touches = (part: Part): boolean => PART_FIELDS[part].some((field) => changes[field] !== undefined);
  const saves = isPerson && (['title', 'notes', 'assignee'] as const).some(touches);
  const sawAsItIs: Partial<Record<Part, boolean>> = {
    dep: seen.dep !== undefined && textOf(seen.dep) === valueOf('dep', current),
    blocked: seen.status !== undefined && valueOf('blocked', seen) === valueOf('blocked', current),
  };
  PARTS.forEach((part) => {
    const value = valueOf(part, next);
    if (!touches(part)) {
      if (!saves || !author || !sawAsItIs[part] || !undoneBy(current, part, author)) return;
      set[`authorship.${part}`] = { by: author, hash: hashOf(part, value), epoch, ...nextUndone(current, part, author) };
      return;
    }
    const theirs = isPerson && (part === 'assignee' || (part === 'title' && mustHaveWrittenTitle(current, author)));
    // A claim took the block off without recording it, so the next status does.
    const held = part === 'blocked' ? authorOf(current, part) === (recordOf(current, part)?.by ?? null) : value !== '';
    const unchanged = value === valueOf(part, current) && held;
    if (unchanged && !theirs) return;
    const unseen = isPerson && !theirs && value !== '' && (part === 'title' || part === 'notes') && seen[part] === undefined;
    const writer = unseen ? null : author;
    set[`authorship.${part}`] = {
      by: writer, hash: hashOf(part, value), epoch, ...(part === 'notes' || HOLDS.includes(part) ? nextUndone(current, part, writer) : {}),
    };
  });
  // Settled above, so an older claim can't answer for the next one.
  if (changes.status !== undefined) set['authorship.lapsedBy'] = null;
  if (current.status === 'done' && changes.status !== undefined && changes.status !== 'done') {
    set['authorship.opened'] = { by: author, epoch };
  }
  return set;
}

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
 * The title and notes a change replaces, for the task's history, so people can
 * see what it said when an agent stopped starting it. An agent rewriting its own
 * words, such as a progress note, replaces nothing anyone else wrote.
 */
export function replacedWords(
  current: Row, changes: Row, by: unknown, { isPerson = false }: Writer = {},
): ReplacedWords | undefined {
  const words = (['title', 'notes'] as const)
    .filter((part) => changes[part] !== undefined && textOf(current[part]) !== ''
      && textOf(changes[part]) !== textOf(current[part])
      && (isPerson || !textOf(by) || authorOf(current, part) !== textOf(by)))
    .flatMap((part) => [[part, textOf(current[part])], [`${part}By`, authorOf(current, part)]]);
  return words.length ? Object.fromEntries(words) : undefined;
}

// The owner's notes that the agent's own note replaced, from the history.
const overwrittenNotes = (task: Row, writer: string): ReplacedWords | undefined => (
  ((task.replacedWords || []) as ReplacedWords[]).filter((words) => words.notesBy === writer && words.notes).pop());

/**
 * The `$set` entries when someone removes these old words from the history. A
 * wake quotes the owner's notes after the agent wrote over them. Without them it
 * would fall back to notes the owner had already edited out, so the removal is
 * recorded: by the owner, the task has no notes of theirs now. By anyone else,
 * something was taken away from the task.
 */
export function wordsRemoved(task: Row, words: ReplacedWords, by: unknown): Record<string, unknown> {
  const writer = words.notes && words.notesBy;
  if (!writer || overwrittenNotes(task, writer) !== words
    || !recordOf(task, 'notes')?.undone?.[writer]) return {};
  return { [`authorship.notes.undone.${writer}`]: textOf(by) || NOBODY };
}

/**
 * The notes the owner wrote, or no text when there are none. The agent's own
 * note can replace them on the task (`overwritten`). They still say what the
 * owner asked for, so they are read from the history then: read the row with
 * `+replacedWords` too.
 */
export function ownerNotes(
  task: Row, { ownerUserId, agentUserId }: OwnedSeat,
): { text: string; overwritten: boolean } {
  if (authorOf(task, 'notes') === ownerUserId) return { text: textOf(task.notes), overwritten: false };
  const kept = undoneBy(task, 'notes', ownerUserId) === agentUserId ? overwrittenNotes(task, ownerUserId)?.notes : '';
  return { text: textOf(kept), overwritten: Boolean(kept) };
}

/** Whether the owner, or the agent itself, set the dependency the task waits on. */
export function dependencySetBySeat(task: Row, { ownerUserId, agentUserId }: OwnedSeat): boolean {
  return Boolean(valueOf('dep', task)) && [ownerUserId, agentUserId].includes(String(authorOf(task, 'dep')));
}

/** Whether someone other than the owner took away a block or a wait that the agent had set. */
export function holdLiftedByAnother(task: Row, { ownerUserId, agentUserId }: OwnedSeat): boolean {
  return HOLDS.some((part) => ![null, ownerUserId, agentUserId].includes(undoneBy(task, part, agentUserId)));
}

/**
 * Whether this task is its owner's own request to this agent: the owner wrote
 * the title and any notes, and gave it to the agent. Notes the agent wrote
 * itself don't count against it, and a wake leaves them out (`ownerNotes`).
 * Nor may anyone else have taken away what the owner put there: their notes, the
 * task it waits on, or a block. Someone finishing what it waits on is no change
 * to this task. Read the row with AUTHORSHIP_FIELDS: one read without them is
 * unproven.
 */
export function ownerWroteTask(task: Row, seat: OwnedSeat): boolean {
  const { ownerUserId, agentUserId, boardName } = seat;
  return Boolean(ownerUserId && agentUserId && boardName) && ownerUserId !== agentUserId
    && task.status !== 'done'
    && authorOf(task, 'title') === ownerUserId
    && (textOf(task.notes) === '' || [ownerUserId, agentUserId].includes(String(authorOf(task, 'notes'))))
    && (['notes', ...HOLDS] as Part[]).every((part) => [null, agentUserId].includes(undoneBy(task, part, ownerUserId)))
    && ownerAssigned(task, seat)
    && !heldByAnother(task, seat)
    && openedByOwner(task, seat);
}
