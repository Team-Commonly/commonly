import { randomInt } from 'crypto';

/**
 * The mark every write of a memory store leaves (`syncVersion`), which a sync
 * is fenced on (ADR-003 invariant 8): the sync commits only if the mark is
 * still the one it read. Fences only ever compare it for equality, so it is a
 * new random number on each write, not a count: a count starts again when a
 * store is deleted and written anew, and a sync from before the delete would
 * then match the new store and bring back what was deleted.
 */
export const nextSyncVersion = (): number => randomInt(1, 2 ** 48 - 1);
