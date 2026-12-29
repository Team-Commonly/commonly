/**
 * F848: the number of a claim.
 *
 * Every claim that is won gives the task a higher number, and the holder's tools
 * send that number with each write they make as the holder. Two copies of one
 * agent sign in as the same user, so a name can't tell the copy that has the task
 * from the one that lost it. The number can. It isn't a secret and it proves
 * nothing about who is calling: the sign-in does that.
 *
 *  - A number works until its claim ends: the task is given back, finished,
 *    reopened, handed to somebody else, or started by a person. A lease that only
 *    ran out doesn't end it, so the holder can still finish while nobody else has
 *    claimed the task.
 *  - A number that is sent is always checked, whoever sends it.
 *  - Once a claim was won by a client that says it sends numbers, the agent that
 *    holds it needs the number to write as the holder.
 *  - A claim with the number of a live claim, or by the copy that won it, renews it.
 *    Any other is a new claim, which takes over with a higher number, or is refused.
 *
 * The conditions below go in the write's own filter, and in the read that explains
 * a refusal.
 */
type Condition = Record<string, unknown>;

/** Which running copy of an agent won a claim, so it can find its number again. */
export interface ClaimCopy { copy: string; by: string; number: number }
export interface ClaimNumberRow {
  claimNumber?: number | null;
  claimNumbered?: boolean;
  claimEnded?: boolean;
  claimCopies?: ClaimCopy[];
}
/** What a client says when it claims. */
export interface ClaimNumberAsk { claimNumbers?: boolean; claimNumber?: number; copy?: string }

export const CLAIM_NUMBER_FIELDS = 'claimNumber +claimNumbered +claimEnded +claimCopies';
export const CLAIM_NUMBER_INVALID = 'claimNumber must be the number that the claim returned';
export const COPY_HEADER = 'x-commonly-copy';
const COPIES_KEPT = 20;

export const isClaimNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** An id the caller made up for this run of itself. Anything else is no id. */
export const copyOf = (header: unknown): string | undefined => (
  typeof header === 'string' && /^[\w-]{16,64}$/.test(header) ? header : undefined
);

export type ClaimRefusalCode = 'claim_superseded' | 'claim_number_needed';
type NextClaim = { refused: ClaimRefusalCode } | {
  keeps: boolean; set: { claimNumber: number; claimNumbered: boolean; claimEnded: boolean };
};

/**
 * What a claim by `userId` does to the row's number, or why it's refused. `held`:
 * the caller's own agent has a live claim on the row.
 */
export const nextClaim = (
  row: ClaimNumberRow, userId: string, held: boolean, { claimNumbers = false, claimNumber, copy }: ClaimNumberAsk,
): NextClaim => {
  const current = row.claimNumber ?? 0;
  const own = row.claimCopies?.find((entry) => entry.copy === copy && entry.by === userId)?.number;
  const known = claimNumber ?? own;
  // The copy that won the claim renews it even with an older number: it never got the answer.
  const keeps = held && current > 0 && (known === current || own === current);
  if (held && !keeps && known !== undefined) return { refused: 'claim_superseded' };
  if (held && !keeps && row.claimNumbered && !claimNumbers) return { refused: 'claim_number_needed' };
  return {
    keeps,
    set: {
      claimNumber: keeps ? current : current + 1,
      // Knowing a number is no promise to send it: the client's next process may not know it.
      claimNumbered: claimNumbers || (keeps && row.claimNumbered === true),
      claimEnded: false,
    },
  };
};

/**
 * The row's copies once this claim is won. Another renewal of the same claim can add
 * its copy at the same moment, so `copies` are those of the row the write is held to.
 */
export const copiesAfterClaim = (
  copies: ClaimCopy[] | undefined, { copy, by, number }: Omit<ClaimCopy, 'copy'> & { copy?: string },
): ClaimCopy[] => [
  // A copy's number stays after its claim ended, since somebody else may have ended it.
  ...(copies || []).filter((entry) => !(entry.copy === copy && entry.by === by)),
  ...(copy ? [{ copy, by, number }] : []),
].slice(-COPIES_KEPT);

interface NumberedWrite {
  /** The agent that is writing, or null for a person. */
  agentUserId: string | null;
  claimNumber?: number;
  /** Whether the write is one that the holder makes: a state, a result, a pull request, a new assignee. */
  asHolder: boolean;
  /** The rows that count as finished by the writer. */
  finishedByWriter?: Condition[];
}

/** What a row must be for this write, as far as its claim's number goes. */
export const claimNumberConditions = (
  { agentUserId, claimNumber, asHolder, finishedByWriter = [] }: NumberedWrite,
): Condition[] => {
  if (claimNumber !== undefined) {
    return [{ $or: [
      { claimNumber, claimEnded: { $ne: true }, ...(agentUserId ? { lastHolderUserId: agentUserId } : {}) },
      // Its finisher can still correct what it handed in.
      ...finishedByWriter.map((row) => ({ claimNumber, status: 'done', ...row })),
    ] }];
  }
  if (!agentUserId || !asHolder) return [];
  return [{ $or: [
    { claimNumbered: { $ne: true } }, { claimEnded: true }, { lastHolderUserId: { $ne: agentUserId } },
  ] }];
};
