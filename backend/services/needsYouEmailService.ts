import { escapeHtml } from '../utils/escape';
import crypto from 'crypto';
import { isReservedEmailDomain } from '../utils/reservedEmailDomain';
import { claimEmailSlot } from '../repositories/needsYouEmailQuotaRepository';
import {
  claimNeedsYouEmail, setNeedsYouEmailStatus, findNeedsYouClick, markNeedsYouClicked,
} from '../repositories/needsYouEmailRepository';
// eslint-disable-next-line global-require
const { usageAllowed } = require('./usageEvents');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { sendEmail } = require('./emailService');
// eslint-disable-next-line global-require
const emailReturns = require('./emailReturnService');
// eslint-disable-next-line global-require
const { providerAccepted } = require('./digestEmailService');

type EmailItem = {
  _id: unknown;
  recipientUserId: unknown;
  title: string;
  detail?: string;
  podName?: string;
  actorName?: string;
  podId?: unknown;
  /**
   * F783: fixed, server-written words for this email: a subject and one line,
   * such as the fix for an agent that stopped. Never names or pod text, which
   * stay behind Activity like every other ask.
   */
  notice?: { subject: string; line: string };
};

const primaryUrl = (raw: string | undefined, fallback: string): string => (
  String(raw || '').split(',').map((value) => value.trim()).find(Boolean) || fallback
).replace(/\/$/, '');

// A row is claimed before crossing the mail provider boundary. A retry never
// sends the same ask twice, even when a source writer retries after a timeout.
export const sendNeedsYouEmail = async (item: EmailItem): Promise<void> => {
  let claimedId: unknown = null;
  try {
    const user = await User.findById(item.recipientUserId)
      .select('+digestUnsubscribeToken email verified isBot lastActive emailPreferences');
    if (!user?.email || user.verified !== true || user.isBot === true
      || user.emailPreferences?.needsYou === false || isReservedEmailDomain(user.email)) return;
    const now = new Date();
    if (user.lastActive && now.getTime() - new Date(user.lastActive).getTime() < 10 * 60 * 1000) return;
    if (!process.env.SMTP2GO_API_KEY || !process.env.SMTP2GO_FROM_EMAIL) return;

    const clickToken = crypto.randomBytes(24).toString('hex');
    // Null when the item was already claimed: a retry never sends twice.
    const claimId = await claimNeedsYouEmail({
      attentionItemId: item._id, recipientUserId: item.recipientUserId, clickToken,
    });
    if (!claimId) return;
    claimedId = claimId;

    const day = now.toISOString().slice(0, 10);
    // At most three per recipient per UTC day; racing workers never claim a fourth.
    const slot = await claimEmailSlot(item.recipientUserId, day, 3);
    if (!slot) {
      await setNeedsYouEmailStatus(claimId, { status: 'overflow' });
      return;
    }

    let unsubscribeToken = user.digestUnsubscribeToken;
    if (!unsubscribeToken) {
      const candidate = crypto.randomBytes(24).toString('hex');
      await User.updateOne(
        { _id: user._id, digestUnsubscribeToken: { $exists: false } },
        { $set: { digestUnsubscribeToken: candidate } },
      );
      const saved = await User.findById(user._id).select('+digestUnsubscribeToken');
      unsubscribeToken = saved?.digestUnsubscribeToken;
      if (!unsubscribeToken) throw new Error('Unsubscribe token could not be saved');
    }
    const backendUrl = primaryUrl(process.env.BACKEND_URL || process.env.COMMONLY_API_URL, 'http://localhost:5000');
    // F519: the click goes through our redirect, which hands the return tag on.
    const sendId = emailReturns.newSendId();
    const clickUrl = emailReturns.tagUrl(`${backendUrl}/api/email/needs-you/open/${clickToken}`, 'needs-you', sendId);
    const unsubscribeUrl = `${backendUrl}/api/email/unsubscribe/needs-you/${unsubscribeToken}`;
    // Source text and names can contain private pod material. Keep the ask
    // behind the authenticated Activity destination, including in previews.
    // A `notice` is the one exception, and it is no source text: fixed words
    // the server wrote, such as how to restart an agent (F783).
    const subject = item.notice?.subject || 'Your agent needs you on Commonly';
    const lead = item.notice?.line || 'Open Commonly to see what needs your attention.';
    const response = await sendEmail({
      to: user.email,
      subject,
      textBody: `${subject}\n\n${item.notice ? `${lead}\n\nOpen the item: ${clickUrl}` : `Open Commonly to see what needs your attention: ${clickUrl}`}\n\nTurn off needs-you emails: ${unsubscribeUrl}`,
      htmlBody: `<!doctype html><html><body style="margin:0;background:#eef0f4;font-family:Arial,sans-serif;color:#101828"><main style="max-width:560px;margin:0 auto;padding:32px 20px"><section style="background:#fff;border:1px solid #d0d5dd;border-radius:6px;padding:24px"><h1 style="font-size:24px;margin:0 0 16px">${escapeHtml(item.notice ? subject : 'Your agent needs you')}</h1><p>${escapeHtml(lead)}</p><p><a href="${escapeHtml(clickUrl)}" style="color:#1d3fd1">Open the item</a></p></section><p style="font-size:12px;color:#667085"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#1d3fd1">Turn off needs-you emails</a></p></main></body></html>`,
    });
    await setNeedsYouEmailStatus(claimId, { status: 'sent', sentAt: now });
    if (providerAccepted(response)) {
      await emailReturns.noteSend({
        sendId, kind: 'needs-you', recipientUserId: item.recipientUserId, podId: item.podId, sentAt: now,
      });
    }
  } catch (error) {
    if (claimedId) {
      try {
        await setNeedsYouEmailStatus(claimedId, { status: 'failed' });
      } catch (markError) {
        console.warn('[needs-you-email] failure stamp could not be saved:', (markError as Error).message);
      }
    }
    console.warn('[needs-you-email] delivery failed:', (error as Error).message);
  }
};

// F519: `returnTag` is the link's ?em=; only a well-formed tag is handed on.
/**
 * The page a "needs you" email's link opens. The click itself is usage data, so
 * it is noted only where the recipient's usage setting and this browser's
 * signal allow it. The link works either way, also when that check or the note
 * itself fails.
 */
export const recordNeedsYouClick = async (
  token: string, req: Parameters<typeof usageAllowed>[0], returnTag?: unknown,
): Promise<string | null> => {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const row = await findNeedsYouClick(token);
  if (!row) return null;
  try {
    const recipient = await User.findById(row.recipientUserId).select('preferences').lean();
    if (recipient && usageAllowed(req, recipient.preferences?.usageEvents)) await markNeedsYouClicked(row._id);
  } catch (error) {
    console.warn('[needs-you-email] click not noted:', (error as Error).message);
  }
  const frontendUrl = primaryUrl(process.env.FRONTEND_URL, 'http://localhost:3000');
  const url = `${frontendUrl}/v2/activity?item=${encodeURIComponent(String(row.attentionItemId))}`;
  const tag = emailReturns.parseTag(returnTag);
  return tag ? emailReturns.tagUrl(url, tag.kind, tag.sendId) : url;
};
