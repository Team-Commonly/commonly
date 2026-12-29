import { escapeHtml } from '../utils/escape';
import { isReservedEmailDomain } from '../utils/reservedEmailDomain';
import { listUndigestedOverflow, markIncludedInDigest } from '../repositories/needsYouEmailRepository';
// eslint-disable-next-line global-require
const Summary = require('../models/Summary');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { sendEmail } = require('./emailService');
// eslint-disable-next-line global-require
const SystemSetting = require('../models/SystemSetting');
// eslint-disable-next-line global-require
const AttentionItem = require('../models/AttentionItem');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const { markStalledEpisodeDigested } = require('../repositories/stalledConnectEpisodeRepository');
// eslint-disable-next-line global-require
const emailReturns = require('./emailReturnService');

/**
 * The switch that stops digest SENDING in seconds, with no deploy and no
 * restart: a system_settings row { key: 'digest.sending', value: { enabled:
 * false } }. No row means on. Generation still runs; only the send stops. It
 * is read before the run and again before each recipient, so flipping it
 * also stops a run that is already sending.
 * docs/runbooks/daily-digest.md has the one-line flip. Earned 2026-10-16,
 * when the only fallback for a bad run was "land a fix before 06:00Z".
 */
export const DIGEST_SENDING_KEY = 'digest.sending';

// 'unknown' is a read that failed, which is not the same as a flip: at the
// start of a run it means do not send (for email to people the switch fails
// closed), but mid-run the switch is already known to have been on, so only a
// definite 'off' stops the run. A summary skipped by a stop is never retried
// (each run sends only its own), so a read blip must not forfeit the rest.
type DigestSendingState = 'on' | 'off' | 'unknown';
export const digestSendingState = async (): Promise<DigestSendingState> => {
  try {
    const row = await SystemSetting.findOne({ key: DIGEST_SENDING_KEY })
      .lean() as { value?: { enabled?: unknown } } | null;
    return row?.value?.enabled === false ? 'off' : 'on';
  } catch (error) {
    console.warn('Digest email: the sending switch could not be read:', (error as Error).message);
    return 'unknown';
  }
};

interface DigestRunResult {
  success?: boolean;
  digest?: { _id?: unknown };
}

interface DigestSummary {
  _id: unknown;
  title?: string;
  content?: string;
  metadata?: {
    totalItems?: number;
    userId?: string;
    emailedAt?: Date;
    stalledMarks?: Array<{ episodeId: string; fields?: string[]; line?: string }>;
  };
}

interface DigestUser {
  _id: unknown;
  email?: string;
  verified?: boolean;
  isBot?: boolean;
  emailPreferences?: { dailyDigest?: boolean; needsYou?: boolean };
  digestUnsubscribeToken?: string;
  getOrCreateDigestUnsubscribeToken: () => string;
}

interface DigestEmailResult {
  eligible: number;
  sent: number;
  skipped: number;
  failed: number;
  unconfigured: boolean;
  disabled: boolean;
}

const primaryUrl = (raw: string | undefined, fallback: string): string => {
  const configured = String(raw || '').split(',').map((value) => value.trim()).filter(Boolean)[0];
  return (configured || fallback).replace(/\/$/, '');
};

const cleanMarkdownLine = (line: string): string => line
  .replace(/^[-*]\s+/, '')
  .replace(/^#+\s*/, '')
  .replace(/^>\s*/, '')
  .replace(/[*_`]/g, '')
  .trim();

const extractTopItems = (content: string | undefined, limit = 5): string[] => {
  const lines = String(content || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const bullets = lines.filter((line) => /^[-*]\s+/.test(line));
  const candidates = bullets.length > 0
    ? bullets
    : lines.filter((line) => !/^#|^>|^---+$/.test(line));
  return candidates.map(cleanMarkdownLine).filter(Boolean).slice(0, limit);
};

/**
 * SMTP2GO v3 answers 200 with per-recipient results; one recipient, so it was
 * accepted only if it counts as succeeded and nothing failed.
 */
export const providerAccepted = (response: any): boolean => {
  const data = response?.data?.data;
  if (!data || response?.skipped) return false;
  const failures = Array.isArray(data.failures) ? data.failures.length : 0;
  return Number(data.succeeded) >= 1 && !(Number(data.failed) > 0) && failures === 0;
};

const buildEmailBodies = (
  summary: DigestSummary, unsubscribeToken: string, heldAsks: string[] = [], sendId: string | null = null,
  dailyJob: { prompt: string } | null = null,
) => {
  const title = summary.title || 'Your Commonly daily digest';
  const items = extractTopItems(summary.content);
  const frontendUrl = primaryUrl(process.env.FRONTEND_URL, 'http://localhost:3000');
  const backendUrl = primaryUrl(
    process.env.BACKEND_URL || process.env.COMMONLY_API_URL,
    'http://localhost:5000',
  );
  // Activity is the day's recap, and it sits behind sign-in, so a signed-out
  // reader signs in and comes back to it. Bare /v2 sends them to the
  // marketing page. F519: the link carries the digest's return tag.
  const activityUrl = `${frontendUrl}/v2/activity`;
  const appUrl = sendId ? emailReturns.tagUrl(activityUrl, 'digest', sendId) : activityUrl;
  const unsubscribeUrl = `${backendUrl}/api/email/unsubscribe/${encodeURIComponent(unsubscribeToken)}`;
  const textItems = items.length > 0
    ? items.map((item) => `- ${item}`).join('\n')
    : 'Open Commonly to catch up on today\'s activity.';
  const htmlItems = items.length > 0
    ? `<ul style="margin:16px 0;padding-left:22px;color:#111827;line-height:1.55;">${items.map((item) => `<li style="margin:0 0 8px;">${escapeHtml(item)}</li>`).join('')}</ul>`
    : '<p style="margin:16px 0;color:#4b5563;line-height:1.55;">Open Commonly to catch up on today&#39;s activity.</p>';
  const heldText = heldAsks.length ? `\n\nWaiting on you:\n${heldAsks.map((ask) => `- ${ask}`).join('\n')}` : '';
  const heldHtml = heldAsks.length
    ? `<h2 style="font-size:16px">Waiting on you</h2><ul>${heldAsks.map((ask) => `<li>${escapeHtml(ask)}</li>`).join('')}</ul>`
    : '';
  // F779: a hosted agent's daily job, named and stoppable from here in one click.
  const job = dailyJob ? dailyJob.prompt.replace(/\s+/g, ' ').trim().slice(0, 150) : '';
  const jobStopUrl = `${backendUrl}/api/email/daily-job/stop/${encodeURIComponent(unsubscribeToken)}`;
  const jobText = job ? `\n\nYour agent does one job for you each day: "${job}". Stop it: ${jobStopUrl}` : '';
  const jobHtml = job
    ? `<p style="margin:16px 0 0;color:#4b5563;line-height:1.55;">Your agent does one job for you each day: &ldquo;${escapeHtml(job)}&rdquo;. <a href="${escapeHtml(jobStopUrl)}" style="color:#2456c8;">Stop it</a></p>`
    : '';

  return {
    items,
    subject: title,
    textBody: `${title}\n\n${textItems}${heldText}${jobText}\n\nOpen Commonly: ${appUrl}\n\nUnsubscribe from daily digests: ${unsubscribeUrl}`,
    // Email clients cannot reliably consume the app's CSS variables, so these
    // inline values mirror the canonical Commonly tokens: accent, text,
    // border, and system-font stack. Digest content is escaped above.
    htmlBody: `<!doctype html><html><body style="margin:0;background:#f8f8fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111827;"><main style="max-width:600px;margin:0 auto;padding:32px 20px;"><section style="background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;"><h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;letter-spacing:-0.03em;">${escapeHtml(title)}</h1>${htmlItems}${heldHtml}${jobHtml}<p style="margin:24px 0 0;"><a href="${escapeHtml(appUrl)}" style="display:inline-block;background:#2f6feb;color:#ffffff;text-decoration:none;font-weight:600;border-radius:8px;padding:10px 16px;">Open Commonly</a></p></section><p style="margin:16px 0 0;text-align:center;color:#7b8494;font-size:12px;line-height:1.45;">You receive this because daily digests are enabled for your Commonly account. <a href="${escapeHtml(unsubscribeUrl)}" style="color:#2456c8;">Unsubscribe</a></p></main></body></html>`,
  };
};

class DigestEmailService {
  async sendDigestEmails(currentRun: DigestRunResult[] = []): Promise<DigestEmailResult> {
    const result: DigestEmailResult = {
      eligible: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      unconfigured: false,
      disabled: false,
    };

    const atStart = await digestSendingState();
    if (atStart !== 'on') {
      console.warn(atStart === 'off'
        ? `Digest email delivery skipped: switched off (${DIGEST_SENDING_KEY}).`
        : `Digest email delivery skipped: the sending switch is unreadable (${DIGEST_SENDING_KEY}).`);
      result.disabled = true;
      return result;
    }

    if (!process.env.SMTP2GO_API_KEY || !process.env.SMTP2GO_FROM_EMAIL) {
      console.warn('Digest email delivery skipped: SMTP2GO is not configured.');
      result.unconfigured = true;
      return result;
    }

    const summaryIds = currentRun
      .filter((entry) => entry?.success && entry.digest?._id)
      .map((entry) => entry.digest?._id);
    if (summaryIds.length === 0) return result;

    const summaries = await Summary.find({
      _id: { $in: summaryIds },
      type: 'daily-digest',
      'metadata.emailedAt': { $exists: false },
    }) as DigestSummary[];
    result.eligible = summaries.filter((summary) => Number(summary.metadata?.totalItems || 0) > 0).length;

    for (const summary of summaries) {
      // Read again per recipient (sprint-review on #2275): the switch is for an
      // incident, and an incident is often a run that is already sending.
      // eslint-disable-next-line no-await-in-loop
      if (await digestSendingState() === 'off') {
        console.warn(`Digest email delivery stopped mid-run: switched off (${DIGEST_SENDING_KEY}).`);
        result.disabled = true;
        break;
      }
      const userId = summary.metadata?.userId;
      try {
        if (!userId) {
          result.skipped += 1;
          continue;
        }

        const user = await User.findById(userId)
          .select('+digestUnsubscribeToken email verified isBot emailPreferences') as DigestUser | null;
        if (!user?.email || user.verified !== true || user.isBot === true
          || user.emailPreferences?.dailyDigest === false) {
          result.skipped += 1;
          continue;
        }
        // Reserved domains (.invalid, .test, .example, .localhost) never deliver,
        // and some of those accounts are verified. The digest record stays; only
        // the email is skipped, before any token is minted or the send claimed.
        if (isReservedEmailDomain(user.email)) {
          result.skipped += 1;
          console.info('Digest email skipped: the address is on a reserved domain and cannot be delivered.', {
            userId: String(user._id),
          });
          continue;
        }

        const overflow = user.emailPreferences?.needsYou === false ? [] : await listUndigestedOverflow(user._id);
        const asks = overflow.length ? await AttentionItem.find({
          _id: { $in: overflow.map((row: any) => row.attentionItemId) },
          recipientUserId: user._id, status: 'open',
        }).select('_id podId').lean() : [];
        const podIds = [...new Set(asks.map((ask: any) => String(ask.podId)))];
        const pods = podIds.length ? await Pod.find({ _id: { $in: podIds } }).select('_id members').lean() : [];
        const allowedPodIds = new Set(pods
          .filter((pod: any) => isListedPodMember(pod, user._id))
          .map((pod: any) => String(pod._id)));
        const allowedAskIds = new Set(asks
          .filter((ask: any) => allowedPodIds.has(String(ask.podId)))
          .map((ask: any) => String(ask._id)));
        const includedOverflow = overflow.filter((row: any) => allowedAskIds.has(String(row.attentionItemId)));
        const heldAsks = includedOverflow.map(() => 'An item needs your attention on Commonly');
        if (Number(summary.metadata?.totalItems || 0) <= 0) {
          if (!heldAsks.length) continue;
          result.eligible += 1;
        }

        let unsubscribeToken = user.digestUnsubscribeToken;
        if (!unsubscribeToken) {
          const candidate = user.getOrCreateDigestUnsubscribeToken();
          await User.updateOne(
            { _id: user._id, digestUnsubscribeToken: { $exists: false } },
            { $set: { digestUnsubscribeToken: candidate } },
          );
          const saved = await User.findById(user._id).select('+digestUnsubscribeToken');
          unsubscribeToken = saved?.digestUnsubscribeToken;
          if (!unsubscribeToken) throw new Error('Digest unsubscribe token could not be saved');
        }

        // Claim before crossing the SMTP boundary. Email has no transactional
        // acknowledgement we can coordinate with MongoDB, so at-most-once is
        // the safer failure mode: a crash can drop one digest, but can never
        // deliver the same digest twice on a retry or concurrent cron run.
        const emailedAt = new Date();
        const claim = await Summary.updateOne(
          { _id: summary._id, 'metadata.emailedAt': { $exists: false } },
          { $set: { 'metadata.emailedAt': emailedAt } },
        );
        const claimed = Number(claim?.modifiedCount ?? claim?.nModified ?? 0) === 1;
        if (!claimed) {
          result.skipped += 1;
          continue;
        }
        if (summary.metadata) summary.metadata.emailedAt = emailedAt;

        const sendId = emailReturns.newSendId();
        // A failed read leaves the line out; it never holds the digest.
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const dailyJob = await require('./agentScheduleService').activeDailyJobFor(user._id).catch(() => null);
        const bodies = buildEmailBodies(summary, unsubscribeToken, heldAsks, sendId, dailyJob);
        const sent = await sendEmail({
          to: user.email,
          subject: bodies.subject,
          textBody: bodies.textBody,
          htmlBody: bodies.htmlBody,
        });
        // F506: SMTP2GO v3 can answer 200 with the one recipient failed. That
        // delivered nothing, so it is a failed send: no count, no
        // lastDigestSent, no held ask or stalled line used up. The claim stays,
        // as for any failure after it (at-most-once, above).
        if (!providerAccepted(sent)) {
          result.failed += 1;
          // Counts only: a failures entry can carry the recipient's address.
          const answer = (sent as any)?.data?.data;
          console.error('Digest email delivery failed: the provider did not accept it.', {
            summaryId: String(summary._id || ''),
            userId: String(userId || ''),
            succeeded: Number(answer?.succeeded ?? 0),
            failed: Number(answer?.failed ?? 0),
            failures: Array.isArray(answer?.failures) ? answer.failures.length : 0,
            skipped: Boolean((sent as any)?.skipped),
          });
          continue;
        }

        result.sent += 1;
        if (providerAccepted(sent)) {
          await emailReturns.noteSend({ sendId, kind: 'digest', recipientUserId: user._id, sentAt: emailedAt });
        }
        if (includedOverflow.length) {
          try {
            await markIncludedInDigest(includedOverflow.map((row: any) => row._id), emailedAt);
          } catch (markError) {
            console.warn('Digest sent but held asks could not be marked included:', (markError as Error).message);
          }
        }
        // F502: a stalled-connect line is used up only once it was delivered,
        // so a skipped or failed send leaves it for the next digest (the
        // provider check above), and the line must be one of the top items the
        // email shows, not one the extract cut. Each mark stands alone: one
        // failing must not undo the delivery or the others.
        const shown = new Map<string, number>();
        for (const item of bodies.items) shown.set(item, (shown.get(item) || 0) + 1);
        for (const mark of summary.metadata?.stalledMarks || []) {
          // Keyed the way the digest stores it, as a bullet, so a name that
          // itself starts with "- " still matches its shown item.
          const key = mark.line ? cleanMarkdownLine(`- ${mark.line}`) : '';
          if (!shown.get(key)) continue;
          shown.set(key, (shown.get(key) || 0) - 1);
          try {
            await markStalledEpisodeDigested(mark.episodeId, Object.fromEntries((mark.fields || [])
              .filter((field) => field === 'digestedAt' || field === 'digestedAgainAt')
              .map((field) => [field, emailedAt])));
          } catch (markError) {
            console.warn('Digest sent but a stalled-connect line could not be marked:', (markError as Error).message);
          }
        }
        // The provider accepted the email. A failed timestamp write should not
        // reclassify that delivery as a failed send.
        try {
          await User.updateOne({ _id: user._id }, { $set: { lastDigestSent: emailedAt } });
        } catch (markError) {
          console.warn('Digest sent but lastDigestSent could not be saved:', (markError as Error).message);
        }
      } catch (error) {
        result.failed += 1;
        console.error('Digest email delivery failed:', {
          summaryId: String(summary._id || ''),
          userId: String(userId || ''),
          error: (error as Error)?.message || String(error),
        });
      }
    }

    return result;
  }
}

export default new DigestEmailService();
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
