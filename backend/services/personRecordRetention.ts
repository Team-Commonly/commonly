/**
 * F850: records about a person end after PERSON_RECORD_DAYS, and go when their
 * account goes.
 *
 * One rule for how long: a record that stops us from telling someone twice, or
 * that remembers where they were, stays while the thing it is about is open.
 *   - a "needs you" email's record holds the link in that email, so it stays
 *     while its request is waiting;
 *   - a stalled-connect record is what says "already told" about a key, so it
 *     stays while it is open or the agent is still installed;
 *   - a read point stays while the person is a member of the pod.
 * The rest go at the limit. A new-account alert is raised only about messages
 * from the last 24 hours, and a mention email looks back two hours, so a
 * missing old row can't raise either again.
 *
 * The daily pass deletes only records made since PERSON_RECORDS_END_FROM. It
 * counts older ones, and with the setting missing or malformed it only counts.
 */
import AccountDeletion from '../models/AccountDeletion';
import { AgentInstallation } from '../models/AgentRegistry';
import AttentionItem from '../models/AttentionItem';
import HookLedgerEvent from '../models/HookLedgerEvent';
import InvitationCode from '../models/InvitationCode';
import Pod from '../models/Pod';
import { expireAuditLogs } from '../repositories/auditLogRepository';
import { expireEmailQuotas } from '../repositories/needsYouEmailQuotaRepository';
import { expireNeedsYouEmails, listNeedsYouEmailsMade } from '../repositories/needsYouEmailRepository';
import { countEpisodesForPurge, removeEpisodesForPurge } from '../repositories/onboardingSilenceEpisodeRepository';
import {
  AGED_RECORDS, clearPersonRows, deleteReadPoints, expireAged, listOldReadPoints, type AgeSlice, type ReadPointKey,
} from '../repositories/personRecordRepository';
import { expireStalledConnectEpisodes, listEpisodesResolvedBefore } from '../repositories/stalledConnectEpisodeRepository';
import { expireWaitlistRequests } from '../repositories/waitlistRequestRepository';

export const PERSON_RECORD_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE = 500;
// A request or socket already open when the account went can still write a row
// (a closing socket stamps a visit), so the pass repeats for this long.
const LATE_WRITE_MS = DAY_MS;

export const personRecordCutoff = (now = new Date()): Date => new Date(now.getTime() - PERSON_RECORD_DAYS * DAY_MS);

/** PERSON_RECORDS_END_FROM, or null unless it is a full UTC time such as 2026-01-31T00:00:00Z. */
export const personRecordsEndFrom = (value = process.env.PERSON_RECORDS_END_FROM): Date | null => {
  const text = (value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(text)) return null;
  const at = new Date(text);
  // The same day back: Node turns February 31 into a day in March.
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === text.slice(0, 10) ? at : null;
};

const earlier = (a: Date, b: Date | null): Date => (b && b < a ? b : a);
/** A slice of a record whose age runs from when it was made. */
const madeBefore = ({ cutoff, from, to }: AgeSlice): { $lt: Date; $gte?: Date } => (
  { $lt: earlier(cutoff, to), ...(from && { $gte: from }) });

const expireNeedsYou = async (slice: AgeSlice, apply: boolean): Promise<number> => {
  let total = 0;
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page = await listNeedsYouEmailsMade(madeBefore(slice), after, PAGE);
    if (!page.length) return total;
    after = page[page.length - 1]._id;
    // eslint-disable-next-line no-await-in-loop
    const waiting = await AttentionItem.find({
      _id: { $in: page.map((row) => row.attentionItemId) as string[] }, status: 'open',
    }).select('_id').lean();
    const open = new Set(waiting.map((item) => String(item._id)));
    const done = page.filter((row) => !open.has(String(row.attentionItemId))).map((row) => row._id);
    // eslint-disable-next-line no-await-in-loop
    if (done.length) total += await expireNeedsYouEmails({ _id: { $in: done } }, apply);
  }
};

const expireStalledConnects = async ({ cutoff, from, to }: AgeSlice, apply: boolean): Promise<number> => {
  const made = from || to ? { createdAt: { ...(from && { $gte: from }), ...(to && { $lt: to }) } } : {};
  let total = 0;
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page = await listEpisodesResolvedBefore(cutoff, made, after, PAGE);
    if (!page.length) return total;
    after = page[page.length - 1]._id;
    // eslint-disable-next-line no-await-in-loop
    const live = await AgentInstallation.find({
      _id: { $in: page.map((row) => row.installationId) as string[] }, status: { $ne: 'uninstalled' },
    }).select('_id').lean();
    const installed = new Set(live.map((row) => String(row._id)));
    const done = page.filter((row) => !installed.has(String(row.installationId))).map((row) => row._id);
    // eslint-disable-next-line no-await-in-loop
    if (done.length) total += await expireStalledConnectEpisodes({ _id: { $in: done }, status: 'resolved' }, apply);
  }
};

const expireReadPoints = async (slice: AgeSlice, apply: boolean): Promise<number> => {
  let total = 0;
  let after: ReadPointKey | null = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page: ReadPointKey[] = await listOldReadPoints(slice, after, PAGE);
    if (!page.length) return total;
    after = page[page.length - 1];
    // A pod id from before Mongo ids can't be looked up, and no such pod exists.
    const podIds = [...new Set(page.map((key) => key.podId))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
    // eslint-disable-next-line no-await-in-loop
    const pods = await Pod.find({ _id: { $in: podIds } }).select('members').lean();
    const members = new Map(pods.map((pod) => [String(pod._id), new Set((pod.members || []).map(String))]));
    const left = page.filter((key) => !members.get(key.podId)?.has(key.userId));
    // eslint-disable-next-line no-await-in-loop
    total += apply ? await deleteReadPoints(left, slice.cutoff) : left.length;
  }
};

interface PersonRecordReport {
  cutoff: Date; from: Date | null; deleted: Record<string, number>; waiting: Record<string, number>; failed: string[];
}

const RECORDS: Array<[string, (slice: AgeSlice, apply: boolean) => Promise<number>]> = [
  ['securityLog', (slice, apply) => expireAuditLogs({ createdAt: madeBefore(slice) }, apply)],
  ['newAccountAlerts', (slice, apply) => (apply ? removeEpisodesForPurge : countEpisodesForPurge)(
    { detectedAt: madeBefore(slice) },
  )],
  ['stalledConnects', expireStalledConnects],
  ['invitationRequests', (slice, apply) => expireWaitlistRequests({ createdAt: madeBefore(slice) }, apply)],
  ['needsYouEmails', expireNeedsYou],
  ['needsYouEmailDays', (slice, apply) => {
    const { $lt, $gte } = madeBefore(slice);
    const day = (at: Date) => at.toISOString().slice(0, 10);
    return expireEmailQuotas({ day: { $lt: day($lt), ...($gte && { $gte: day($gte) }) } }, apply);
  }],
  ['readPoints', expireReadPoints],
  ['hookLog', async (slice, apply) => {
    const old = { createdAt: madeBefore(slice) };
    return apply ? (await HookLedgerEvent.deleteMany(old)).deletedCount : HookLedgerEvent.countDocuments(old);
  }],
  ...AGED_RECORDS.map((record): [string, (slice: AgeSlice, apply: boolean) => Promise<number>] => (
    [record, (slice, apply) => expireAged(record, slice, apply)])),
];

/** One pass over every record: what was made since `from` goes, and what is older is counted. */
export const expirePersonRecords = async (
  { from = null, now = new Date() }: { from?: Date | null; now?: Date } = {},
): Promise<PersonRecordReport> => {
  const cutoff = personRecordCutoff(now);
  const report: PersonRecordReport = {
    cutoff, from, deleted: {}, waiting: {}, failed: [],
  };
  for (const [name, step] of RECORDS) {
    // Each is its own attempt: one store that is down doesn't hold back the rest.
    try {
      // eslint-disable-next-line no-await-in-loop
      if (from) report.deleted[name] = await step({ cutoff, from, to: null }, true);
      // eslint-disable-next-line no-await-in-loop
      report.waiting[name] = await step({ cutoff, from: null, to: from }, false);
    } catch (error) {
      report.failed.push(name);
      console.error('[person-records] %s failed:', name, (error as Error)?.name || 'Error');
    }
  }
  return report;
};

/** Everything here about one person, except an invitation request, which only their email finds. */
const clearPersonRecords = async (userId: string): Promise<void> => {
  // All of them run, whichever fails: one store that is down doesn't hold back
  // the rest. A failure then reaches the caller, whose receipt repeats the pass.
  const results = await Promise.allSettled([
    expireAuditLogs({ userId }, true),
    removeEpisodesForPurge({ userId }),
    expireStalledConnectEpisodes({ installedBy: userId }, true),
    expireNeedsYouEmails({ recipientUserId: userId }, true),
    expireEmailQuotas({ recipientUserId: userId }, true),
    clearPersonRows(userId),
  ]);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
};

/**
 * Run this before the User row goes: afterwards nothing links the request to
 * them. A code made for a request before F850 kept their email in its note.
 */
export const deleteInvitationRequestsOf = async (email: unknown): Promise<void> => {
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!address) return;
  await InvitationCode.updateMany({ note: `waitlist:${address}` }, { $set: { note: 'waitlist' } });
  await expireWaitlistRequests({ email: address }, true);
};

/**
 * Account deletion's step. Only a receipt written since F850 (personRecordsDue)
 * runs it; earlier deletions are a separate, gated clean-up. It repeats until a
 * pass has succeeded a day after the receipt, then comes off.
 */
export const deletePersonRecords = async (userId: string, now = new Date()): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId).select('personRecordsDue createdAt').lean();
  if (!receipt?.personRecordsDue) return;
  await clearPersonRecords(userId);
  if (now.getTime() - new Date(receipt.createdAt).getTime() > LATE_WRITE_MS) {
    await AccountDeletion.updateOne({ _id: userId }, { $unset: { personRecordsDue: 1 } });
  }
};
