// F727: a Slack message relayed after the ack, and run again when that fails.
//
// The events route answers Slack 200 at once and relays afterwards, and Slack
// never sends an acknowledged event again. So the claim row itself carries the
// retry (models/WebhookDelivery.ts):
//   - the event goes in with the claim, before the ack, so a failure or a
//     process that stops after the ack still gets a later run;
//   - a run marks the row `unsure` just before the pod write, durably, so a
//     message that may already be stored is never relayed twice. The pod
//     fence reads after the mark, so a closing pod can't take the write; a run
//     whose fence read fails stored nothing, clears its mark and runs again;
//   - a reply to the chat that failed (a refusal, or "no lead") is kept on its
//     own, with the chat it was written for, and only that text is sent again,
//     only to that chat. A reply that can't be kept fails the run: a refusal
//     sent before anything was stored is then run again whole. A "no lead"
//     reply comes after the message is stored, so the pre-write mark keeps a
//     copy of it. The copy goes to the reply pass when the run fails after the
//     write returned (it couldn't keep the reply), or when the run stopped and
//     the sweep can't tell. A run that failed before its write returned drops
//     it. If a run stops between sending the reply and recording its outcome,
//     the chat can get it twice.
//   - a decision-card reply marks the row `unsure` just before the ruling, so a
//     run that stops after a ruling never comes back as a late reply.
// The sweep runs every minute on every replica. A relay row is claimed by
// moving its `nextAttemptAt` forward (the lease). The run's writes to the row,
// the pre-write mark, keeping a reply and recording the outcome, are fenced on
// that value. A run slower than its lease finds the row taken over, stops
// before the pod write, and records nothing. A kept reply has its own lease,
// moved the same way by the reply pass.

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Integration = require('../models/Integration');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const WebhookDelivery = require('../models/WebhookDelivery');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { relaySlackMessageToPod, sendSlackNoticeAgain } = require('./slackBridgeService');
import type { SlackRelayProgress } from './slackBridgeService';

const PROVIDER = 'slack';

/** The wait before each further run: after the first failure, the second, and so on. */
export const SLACK_RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** Runs in all, the first included; then it gives up. */
export const SLACK_RETRY_MAX_ATTEMPTS = 5;
/** How long a run holds its row. Far longer than a relay takes. */
export const SLACK_RETRY_LEASE_MS = 10 * 60_000;
const SWEEP_BATCH = 20;

type SlackEvent = {
  channel?: string;
  ts?: string;
  text?: string;
  user?: string;
  thread_ts?: string;
  channel_type?: string;
  user_profile?: { real_name?: string; display_name?: string };
};

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** Only what the relay reads, as strings. */
export const keptSlackEvent = (event: any): SlackEvent => {
  const profile = event?.user_profile && typeof event.user_profile === 'object' ? event.user_profile : {};
  const kept: SlackEvent = {
    channel: str(event?.channel),
    ts: str(event?.ts),
    text: str(event?.text),
    user: str(event?.user),
    thread_ts: str(event?.thread_ts),
    channel_type: str(event?.channel_type),
  };
  const realName = str(profile.real_name);
  const displayName = str(profile.display_name);
  if (realName || displayName) kept.user_profile = { real_name: realName, display_name: displayName };
  return Object.fromEntries(Object.entries(kept).filter(([, value]) => value !== undefined)) as SlackEvent;
};

const whereOf = (event: SlackEvent | undefined): string => (
  `channel=${String(event?.channel || '').replace(/[^a-zA-Z0-9_-]/g, '')} `
  + `ts=${String(event?.ts || '').replace(/[^0-9.]/g, '')}`
);

/**
 * The fields the route's claim writes before its ack. The first run's lease
 * keeps the sweep off the row while the route relays it.
 */
export const slackRelayRetryFields = (teamId: string, event: unknown, now = Date.now()) => ({
  relayRetry: {
    teamId: String(teamId || '').replace(/[^a-zA-Z0-9_-]/g, ''),
    event: keptSlackEvent(event),
    attempts: 0,
    nextAttemptAt: new Date(now + SLACK_RETRY_LEASE_MS),
  },
});

// 'again': failed before anything was stored, even after the mark (the pod
// fence's read comes after it), so the relay runs again.
// 'unsure': failed once the message may be stored, before the write returned.
// 'stored': failed after the write returned, so the message is stored.
// 'stopped' (the sweep only): a run stopped after its mark, and nobody knows
// whether its write returned.
type RelayOutcome = 'done' | 'again' | 'unsure' | 'stored' | 'lost';
type SettledOutcome = RelayOutcome | 'stopped';

/** Another run took the row over while this one was slow: it stops before the write. */
class LeaseLost extends Error {
  constructor() { super('another run holds this delivery now'); }
}

/**
 * Keeps a reply that didn't send, for the reply pass. Only the run that holds
 * the row may: a run that lost its lease leaves the reply of the run that took
 * over as it is. The kept reply replaces the "no lead" copy the mark kept, in
 * the same write: once a reply is kept (a refusal of a pod that closed after
 * the mark, or the "no lead" reply itself), that copy is owed to nobody, and a
 * later sweep must not send it after the kept reply has gone.
 */
const keepNotice = async (
  deliveryId: string,
  lease: Date,
  notice: { integrationId: string; chatId: string; text: string },
): Promise<void> => {
  const kept = await WebhookDelivery.updateOne(
    { provider: PROVIDER, deliveryId, 'relayRetry.nextAttemptAt': lease },
    {
      $set: {
        noticeRetry: { ...notice, attempts: 0, nextAttemptAt: new Date(Date.now() + SLACK_RETRY_BACKOFF_MS[0]) },
      },
      $unset: { 'relayRetry.pendingNotice': 1 },
    },
  );
  if (kept?.matchedCount !== 1) throw new LeaseLost();
};

/**
 * Finds the DM's binding and relays the message once, under `lease` (the
 * `nextAttemptAt` this run claimed the row with).
 */
export const runSlackRelay = async (
  deliveryId: string,
  teamId: string,
  event: SlackEvent,
  lease: Date,
): Promise<RelayOutcome> => {
  const where = whereOf(event);
  let progress: SlackRelayProgress | null = null;
  try {
    // Keep provider input scalar before it reaches Mongoose. The direct
    // String/strip form is intentionally adjacent to the selector so both
    // the runtime boundary and CodeQL's NoSQL-injection model see the fence.
    const safeTeamId = String(teamId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const channelId = String(event?.channel || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeTeamId || !channelId) return 'done';
    const integrations = await Integration.find({
      type: 'slack',
      isActive: true,
      'config.teamId': safeTeamId,
      'config.chatId': channelId,
      'config.chatType': 'im',
      'config.liveRelay': true,
      'config.adminPause': { $exists: false },
      status: { $ne: 'error' },
    }).limit(2).lean();
    if (integrations.length > 1) {
      console.error('[slack-events] ambiguous active DM binding:', safeTeamId, channelId);
      return 'done';
    }
    const integration = integrations[0];
    if (!integration) return 'done';
    const integrationId = String(integration._id);
    const chatId = String(integration.config?.chatId || '');
    let marked = false;
    progress = {
      mayHaveWritten: false,
      // Stored before the pod write, and only while this run still holds the
      // row: a run slower than its lease finds the sweep moved it and stops,
      // so it never writes a second copy. If this process stops after the
      // mark, the sweep finds `unsure` and gives up. If the mark throws, the
      // write never runs and the relay is tried again.
      // Once per run: a card reply that becomes a late reply marks before the
      // ruling and again before the pod write.
      beforeWrite: async () => {
        if (marked) return;
        const owed = progress?.pendingNotice;
        const mark = await WebhookDelivery.updateOne(
          { provider: PROVIDER, deliveryId, 'relayRetry.nextAttemptAt': lease },
          {
            $set: {
              'relayRetry.unsure': true,
              ...(owed ? { 'relayRetry.pendingNotice': { integrationId, chatId, text: owed } } : {}),
            },
          },
        );
        if (mark?.modifiedCount !== 1) throw new LeaseLost();
        marked = true;
      },
      onUnsentNotice: (text: string) => keepNotice(deliveryId, lease, { integrationId, chatId, text }),
      dropPendingNotice: async () => {
        await WebhookDelivery.updateOne(
          { provider: PROVIDER, deliveryId, 'relayRetry.nextAttemptAt': lease },
          { $unset: { 'relayRetry.pendingNotice': 1 } },
        );
      },
    };
    await relaySlackMessageToPod({ integration, event, progress });
    return 'done';
  } catch (error) {
    if (error instanceof LeaseLost) {
      console.warn('[slack-events] another run took over, this one stops before the write %s', where);
      return 'lost';
    }
    let outcome: RelayOutcome = 'again';
    if (progress?.stored) outcome = 'stored';
    else if (progress?.mayHaveWritten) outcome = 'unsure';
    // The format string stays constant: channel and ts come from Slack.
    console.error('[slack-events] %s %s: %s', {
      stored: 'failed once the message was stored, not relayed again',
      unsure: 'failed once the message may be stored, not relayed again',
      again: 'not relayed yet, will try again',
    }[outcome as 'stored' | 'unsure' | 'again'], where, (error as Error).message);
    return outcome;
  }
};

/**
 * Records a run's outcome. `lease` is the `nextAttemptAt` this run holds the
 * row with; a write that no longer matches it changes nothing.
 */
const settleRelay = async (
  deliveryId: string,
  outcome: SettledOutcome,
  attemptsBefore: number,
  lease: Date,
  event: SlackEvent | undefined,
  now: number,
): Promise<'done' | 'again' | 'gave-up' | 'lost'> => {
  // The row is another run's now, and its outcome is that run's to record.
  if (outcome === 'lost') return 'lost';
  const fence = { provider: PROVIDER, deliveryId, 'relayRetry.nextAttemptAt': lease };
  const attempts = attemptsBefore + 1;
  if (outcome === 'again' && attempts < SLACK_RETRY_MAX_ATTEMPTS) {
    const wait = SLACK_RETRY_BACKOFF_MS[Math.min(attempts - 1, SLACK_RETRY_BACKOFF_MS.length - 1)];
    // A run that failed before anything was stored may have left its mark (the
    // pod fence's read fails after it): nothing was written, so the mark and
    // its copy go, and the next run relays the message.
    await WebhookDelivery.updateOne(fence, {
      $set: { 'relayRetry.attempts': attempts, 'relayRetry.nextAttemptAt': new Date(now + wait) },
      $unset: { 'relayRetry.unsure': 1, 'relayRetry.pendingNotice': 1 },
    });
    return 'again';
  }
  if (outcome === 'again') {
    console.error('[slack-events] gave up after %d tries %s', attempts, whereOf(event));
  }
  // The message is stored, or a run stopped and nobody knows: a "no lead"
  // reply its mark kept was neither sent nor kept for the reply pass, so it
  // becomes that reply's retry, with the same hold. A run that failed before
  // its write returned owes no reply it knows of, and drops the copy.
  let owed: { integrationId?: string; chatId?: string; text?: string } | null = null;
  if (outcome === 'stored' || outcome === 'stopped') {
    const row = await WebhookDelivery.findOne(fence).select('relayRetry.pendingNotice noticeRetry').lean();
    if (row && !row.noticeRetry && row.relayRetry?.pendingNotice?.text) owed = row.relayRetry.pendingNotice;
  }
  // Done, unsure, or out of tries: the event, and its text, go.
  await WebhookDelivery.updateOne(fence, {
    $unset: { relayRetry: 1 },
    ...(owed ? {
      $set: {
        noticeRetry: {
          integrationId: String(owed.integrationId), chatId: String(owed.chatId), text: String(owed.text),
          attempts: 0, nextAttemptAt: new Date(now),
        },
      },
    } : {}),
  });
  return outcome === 'again' ? 'gave-up' : 'done';
};

/** The route's run, right after its ack, under the lease its claim wrote. */
export const finishSlackEvent = async (
  deliveryId: string,
  teamId: string,
  event: unknown,
  lease: Date,
): Promise<void> => {
  const kept = keptSlackEvent(event);
  const outcome = await runSlackRelay(deliveryId, teamId, kept, lease);
  try {
    await settleRelay(deliveryId, outcome, 0, lease, kept, Date.now());
  } catch (error) {
    // The lease runs out and the sweep picks the row up as it stands.
    console.error('[slack-events] could not record the outcome %s: %s', whereOf(kept), (error as Error).message);
  }
};

/**
 * One pass: due relays first, then due replies, at most SWEEP_BATCH of each.
 * Never throws for one row; a failed write leaves the row to its lease.
 */
export const sweepSlackInboundRetries = async (clock: () => number = Date.now) => {
  const counts = {
    relayed: 0, again: 0, gaveUp: 0, unsure: 0, lost: 0, noticesSent: 0, noticesAgain: 0, noticesDropped: 0,
  };
  for (let i = 0; i < SWEEP_BATCH; i += 1) {
    const now = clock();
    const lease = new Date(now + SLACK_RETRY_LEASE_MS);
    // eslint-disable-next-line no-await-in-loop
    const row = await WebhookDelivery.findOneAndUpdate(
      { provider: PROVIDER, 'relayRetry.nextAttemptAt': { $lte: new Date(now) } },
      { $set: { 'relayRetry.nextAttemptAt': lease } },
      { returnDocument: 'after', sort: { 'relayRetry.nextAttemptAt': 1 } },
    ).lean();
    if (!row) break;
    const retry = row.relayRetry || {};
    try {
      if (retry.unsure) {
        // A run stopped after it marked the write: the message may be stored.
        console.error('[slack-events] a run stopped once the message may be stored, not relayed again %s',
          whereOf(retry.event));
        // eslint-disable-next-line no-await-in-loop
        await settleRelay(row.deliveryId, 'stopped', Number(retry.attempts) || 0, lease, retry.event, clock());
        counts.unsure += 1;
      } else {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await runSlackRelay(row.deliveryId, retry.teamId, retry.event || {}, lease);
        const attempts = Number(retry.attempts) || 0;
        // eslint-disable-next-line no-await-in-loop
        const settled = await settleRelay(row.deliveryId, outcome, attempts, lease, retry.event, clock());
        if (outcome === 'unsure' || outcome === 'stored') counts.unsure += 1;
        else if (settled === 'lost') counts.lost += 1;
        else if (settled === 'done') counts.relayed += 1;
        else if (settled === 'again') counts.again += 1;
        else counts.gaveUp += 1;
      }
    } catch (error) {
      console.error('[slack-events] retry pass failed %s: %s', whereOf(retry.event), (error as Error).message);
    }
  }
  for (let i = 0; i < SWEEP_BATCH; i += 1) {
    const now = clock();
    const lease = new Date(now + SLACK_RETRY_LEASE_MS);
    // eslint-disable-next-line no-await-in-loop
    const row = await WebhookDelivery.findOneAndUpdate(
      { provider: PROVIDER, 'noticeRetry.nextAttemptAt': { $lte: new Date(now) } },
      { $set: { 'noticeRetry.nextAttemptAt': lease } },
      { returnDocument: 'after', sort: { 'noticeRetry.nextAttemptAt': 1 } },
    ).lean();
    if (!row) break;
    const notice = row.noticeRetry || {};
    const fence = { provider: PROVIDER, deliveryId: row.deliveryId, 'noticeRetry.nextAttemptAt': lease };
    try {
      // eslint-disable-next-line no-await-in-loop
      const sent = await sendSlackNoticeAgain(
        String(notice.integrationId), String(notice.text || ''), String(notice.chatId || ''),
      );
      const attempts = (Number(notice.attempts) || 0) + 1;
      if (sent === 'retry' && attempts < SLACK_RETRY_MAX_ATTEMPTS) {
        const wait = SLACK_RETRY_BACKOFF_MS[Math.min(attempts, SLACK_RETRY_BACKOFF_MS.length - 1)];
        // eslint-disable-next-line no-await-in-loop
        await WebhookDelivery.updateOne(fence, {
          $set: { 'noticeRetry.attempts': attempts, 'noticeRetry.nextAttemptAt': new Date(clock() + wait) },
        });
        counts.noticesAgain += 1;
      } else {
        if (sent !== 'sent') {
          console.warn('[slack-events] a reply to the chat was not sent, dropped after %d tries', attempts);
        }
        // eslint-disable-next-line no-await-in-loop
        await WebhookDelivery.updateOne(fence, { $unset: { noticeRetry: 1 } });
        if (sent === 'sent') counts.noticesSent += 1; else counts.noticesDropped += 1;
      }
    } catch (error) {
      console.error('[slack-events] reply retry pass failed: %s', (error as Error).message);
    }
  }
  return counts;
};

module.exports = {
  SLACK_RETRY_BACKOFF_MS,
  SLACK_RETRY_MAX_ATTEMPTS,
  SLACK_RETRY_LEASE_MS,
  keptSlackEvent,
  slackRelayRetryFields,
  runSlackRelay,
  finishSlackEvent,
  sweepSlackInboundRetries,
};
