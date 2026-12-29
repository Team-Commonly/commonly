import type { ReplacedWords } from './taskAuthorship';

/**
 * The words an edit replaced on a task, as its history shows them.
 *
 * They live in `Task.replacedWords`, apart from `Task.updates`, and are never
 * selected by default. An agent reads `updates` on every task it opens, so words
 * kept there would cost tokens on each read and would bring back exactly what
 * someone took out. Only a person's own answer gets them, on the update that
 * replaced them.
 *
 * They can be removed, because someone may have pasted a password. The person who
 * wrote them, the person who replaced them and the pod's owner can do it. The
 * history line stays, and says who did (`replacedRemoved`).
 */
export type StoredWords = ReplacedWords & { updateId?: unknown };
export interface WordsReader { userId: string; ownsPod: boolean }
/** A task keeps the words of this many edits, so it can't grow past what the database takes. */
export const REPLACED_WORDS_KEPT = 50;
type Row = Record<string, any>;

const PARTS = ['title', 'notes'] as const;
type Part = typeof PARTS[number];

/** The part of an aggregation that keeps only the words of the updates a row shows. */
export const LIST_ROW_WORDS = {
  replacedWords: {
    $filter: { input: { $ifNull: ['$replacedWords', []] }, as: 'words', cond: { $in: ['$$words.updateId', '$updates._id'] } },
  },
};

/** The old words this reader may remove: all of them, or the part they wrote. */
export function removableParts(words: StoredWords, update: Row, reader: WordsReader): Part[] {
  const all = reader.ownsPod || (Boolean(update.authorId) && update.authorId === reader.userId);
  return PARTS.filter((part) => words[part] && (all || words[`${part}By`] === reader.userId));
}

/** A row for a person: each update beside the words it replaced, and whether they can remove them. */
export function withReplacedWords(row: Row, stored: StoredWords[] | undefined, reader: WordsReader): Row {
  const { replacedWords: _kept, ...rest } = row;
  const byUpdate = new Map((stored || []).filter((words) => PARTS.some((part) => words[part]))
    .map((words) => [String(words.updateId), words]));
  if (!byUpdate.size) return rest;
  return {
    ...rest,
    updates: (row.updates || []).map((entry: Row) => {
      const words = byUpdate.get(String(entry?._id));
      if (!words) return entry;
      const update = typeof entry.toObject === 'function' ? entry.toObject() : entry;
      return {
        ...update,
        replaced: {
          ...Object.fromEntries(PARTS.filter((part) => words[part]).map((part) => [part, words[part]])),
          ...(removableParts(words, update, reader).length ? { canRemove: true } : {}),
        },
      };
    }),
  };
}
