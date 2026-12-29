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
 * The daily pass only counts unless PERSON_RECORD_RETENTION_APPLY is 'true'.
 */
import AccountDeletion from '../models/AccountDeletion';
import { AgentInstallation } from '../models/AgentRegistry';
import AttentionItem from '../models/AttentionItem';
import HookLedgerEvent from '../models/HookLedgerEvent';
import InvitationCode from '../models/InvitationCode';
import Pod from '../models/Pod';
import { expireAuditLogs } from '../repositories/auditLogRepository';
import { expireEmailQuotas } from '../repositories/needsYouEmailQuotaRepository';
import { expireNeedsYouEmails, listNeedsYouEmailsBefore } from '../repositories/needsYouEmailRepository';
import { countEpisodesForPurge, removeEpisodesForPurge } from '../repositories/onboardingSilenceEpisodeRepository';
import {
  AGED_RECORDS, clearPersonRows, deleteReadPoints, expireAged, listReadPointsBefore, type ReadPointKey,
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

const expireNeedsYou = async (cutoff: Date, apply: boolean): Promise<number> => {
  let total = 0;
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page = await listNeedsYouEmailsBefore(cutoff, after, PAGE);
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

const expireStalledConnects = async (cutoff: Date, apply: boolean): Promise<number> => {
  let total = 0;
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page = await listEpisodesResolvedBefore(cutoff, after, PAGE);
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

const expireReadPoints = async (cutoff: Date, apply: boolean): Promise<number> => {
  let total = 0;
  let after: ReadPointKey | null = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- pages, each after the last
    const page: ReadPointKey[] = await listReadPointsBefore(cutoff, after, PAGE);
    if (!page.length) return total;
    after = page[page.length - 1];
    // A pod id from before Mongo ids can't be looked up, and no such pod exists.
    const podIds = [...new Set(page.map((key) => key.podId))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
    // eslint-disable-next-line no-await-in-loop
    const pods = await Pod.find({ _id: { $in: podIds } }).select('members').lean();
    const members = new Map(pods.map((pod) => [String(pod._id), new Set((pod.members || []).map(String))]));
    const left = page.filter((key) => !members.get(key.podId)?.has(key.userId));
    // eslint-disable-next-line no-await-in-loop
    total += apply ? await deleteReadPoints(left, cutoff) : left.length;
  }
};

interface PersonRecordReport { cutoff: Date; applied: boolean; counts: Record<string, number>; failed: string[] }

/** One pass over every record. `apply: false` (the default) only counts what would go. */
export const expirePersonRecords = async (
  { apply = false, now = new Date() }: { apply?: boolean; now?: Date } = {},
): Promise<PersonRecordReport> => {
  const cutoff = personRecordCutoff(now);
  const old = { createdAt: { $lt: cutoff } };
  const steps: Array<[string, () => Promise<number>]> = [
    ['securityLog', () => expireAuditLogs(old, apply)],
    ['newAccountAlerts', () => (apply ? removeEpisodesForPurge : countEpisodesForPurge)({ detectedAt: { $lt: cutoff } })],
    ['stalledConnects', () => expireStalledConnects(cutoff, apply)],
    ['invitationRequests', () => expireWaitlistRequests(old, apply)],
    ['needsYouEmails', () => expireNeedsYou(cutoff, apply)],
    ['needsYouEmailDays', () => expireEmailQuotas({ day: { $lt: cutoff.toISOString().slice(0, 10) } }, apply)],
    ['readPoints', () => expireReadPoints(cutoff, apply)],
    ['hookLog', async () => (apply
      ? (await HookLedgerEvent.deleteMany(old)).deletedCount : HookLedgerEvent.countDocuments(old))],
    ...AGED_RECORDS.map((record): [string, () => Promise<number>] => [record, () => expireAged(record, cutoff, apply)]),
  ];
  const counts: Record<string, number> = {};
  const failed: string[] = [];
  for (const [name, step] of steps) {
    // Each is its own attempt: one store that is down doesn't hold back the rest.
    try {
      // eslint-disable-next-line no-await-in-loop
      counts[name] = await step();
    } catch (error) {
      failed.push(name);
      console.error('[person-records] %s failed:', name, (error as Error)?.name || 'Error');
    }
  }
  return { cutoff, applied: apply, counts, failed };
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
