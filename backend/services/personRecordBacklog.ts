/**
 * F850, once: the records about a person that were already here when the
 * 90-day rule began, which the daily pass only counts. Three parts:
 *   - `past90`: records past 90 days, by the same steps and keep rules as the
 *     daily pass (RECORDS);
 *   - `deletedAccounts`: records of accounts deleted before the rule, at any
 *     age, by the same step a new deletion runs (personRecordsOf);
 *   - `invitationNotes`: the email in the note of a code made for a request.
 *     The code itself stays.
 *
 * Counting is the default. Deleting takes the cutoff and the counts of an
 * earlier count, counts again at that same cutoff, and deletes nothing unless
 * every number still matches. Records that pass 90 days in between are past the
 * cutoff, so they change nothing. A record can be in two parts, so the
 * parts don't add up to a total.
 */
import AccountDeletion from '../models/AccountDeletion';
import InvitationCode from '../models/InvitationCode';
import User from '../models/User';
import { storeMode } from '../repositories/dualStore';
import { personRecordCutoff, personRecordsOf, RECORDS } from './personRecordRetention';

export type Counts = Record<string, number>;
export interface BacklogCount { cutoff: Date; counts: Counts; kept: Counts; accounts: number }

const add = (counts: Counts, key: string, count: number): void => {
  if (count) counts[key] = (counts[key] || 0) + count;
};
// An address, so a note an admin typed after "waitlist:" stays as it is.
const EMAIL_NOTE = { note: /^waitlist:\S+@\S+$/ };

/**
 * Where each moving store keeps its rows in this process. The setting defaults
 * to mongo, so a run that lacks the server's own would miss the Postgres copies.
 */
export const storeModes = (): string => [
  'AuditLog', 'NeedsYouEmail', 'NeedsYouEmailQuota', 'OnboardingSilenceEpisode', 'StalledConnectEpisode', 'WaitlistRequest',
].map((name) => `${name}:${storeMode(name)}`).join(',');

/** Accounts deleted before the rule: a receipt the sweep has no work left on, and no User row. */
const deletedAccounts = async (): Promise<string[]> => {
  const receipts = await AccountDeletion.find({ personRecordsDue: { $ne: true } }).select('_id').lean();
  const ids = receipts.map((receipt) => receipt._id);
  const there = await User.find({ _id: { $in: ids } }).select('_id').lean();
  const live = new Set(there.map((user) => String(user._id)));
  return ids.map(String).filter((id) => !live.has(id));
};

const pass = async (cutoff: Date, apply: boolean, counts: Counts, kept: Counts): Promise<number> => {
  /* eslint-disable no-await-in-loop -- one store at a time, on a live server */
  for (const [name, step] of RECORDS) {
    add(counts, `past90.${name}`, await step(
      { cutoff, from: null, to: null }, apply, (why, count) => add(kept, `${name}: ${why}`, count),
    ));
  }
  const accounts = await deletedAccounts();
  for (const userId of accounts) {
    const found = await personRecordsOf(userId, apply);
    Object.entries(found).forEach(([name, count]) => add(counts, `deletedAccounts.${name}`, count));
  }
  /* eslint-enable no-await-in-loop */
  add(counts, 'invitationNotes', apply
    ? (await InvitationCode.updateMany(EMAIL_NOTE, { $set: { note: 'waitlist' } })).modifiedCount
    : await InvitationCode.countDocuments(EMAIL_NOTE));
  return accounts.length;
};

/** Counts what would go and what would stay. Any store failing fails the count. */
export const countPersonRecordBacklog = async (cutoff = personRecordCutoff()): Promise<BacklogCount> => {
  const counts: Counts = {};
  const kept: Counts = {};
  const accounts = await pass(cutoff, false, counts, kept);
  return { cutoff, counts, kept, accounts };
};

export type BacklogResult = BacklogCount & (
  { applied: true; deleted: Counts } | { applied: false; moved: string[] });

/**
 * Deletes, if counting again at the earlier count's cutoff gives exactly
 * `expected`. `deleted` is filled as it goes, so a caller that passes its own
 * can say how far a failed run got.
 */
export const deletePersonRecordBacklog = async (
  { cutoff, expected, now = new Date(), deleted = {} }: { cutoff: Date; expected: Counts; now?: Date; deleted?: Counts },
): Promise<BacklogResult> => {
  if (!(cutoff <= personRecordCutoff(now))) throw new Error('The cutoff must be at least 90 days ago.');
  const count = await countPersonRecordBacklog(cutoff);
  const moved = [...new Set([...Object.keys(expected), ...Object.keys(count.counts)])]
    .filter((key) => (expected[key] || 0) !== (count.counts[key] || 0));
  if (moved.length) return { ...count, applied: false, moved };
  await pass(cutoff, true, deleted, {});
  return { ...count, applied: true, deleted };
};
