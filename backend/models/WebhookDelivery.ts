import mongoose, { Document, Schema } from 'mongoose';

// Atomic claim-based webhook dedup (connector hardening, 2026-08-31 study §gap 2).
// Providers redeliver: Telegram re-sends an update until it gets a 200, Slack
// retries on slow acks. Without a claim on the provider's delivery id, every
// redelivery of an already-processed update becomes a duplicate pod message and
// a duplicate agent wake (admitted in the bridge's own comments).
//
// Contract (claim-before-run, route-specific error policy):
//   1. On receipt, atomically create {provider, deliveryId}. A duplicate-key
//      error means another delivery of the same update is processing or done —
//      ack 200 and stop.
//   2. If processing THROWS before relay starts, a route may release the claim
//      before its non-2xx response so the provider's redelivery retries. Once
//      relay starts, retain the claim through downstream errors: a post-write
//      failure must not release and duplicate the pod message.
// The TTL bounds the table: a delivery id only needs to be remembered for as
// long as the provider keeps redelivering it.
//
// Key scope: {provider, deliveryId}. Provider routes that serve more than one
// account namespace their deliveryId with the account identity (for example,
// Slack `team:event` and Discord `webhook:event`). Telegram serves one bot and
// retains its sequential update_id as-is.
//
// Retry after the ack (F727, Slack only today). A provider that never sends an
// acknowledged delivery again leaves the retry to us, so the row also holds it:
//   - `relayRetry`: the event, written with the claim, so a failure or a crash
//     after the ack can run the relay again. Cleared once the relay finishes.
//     `unsure` is set just before the pod write. Once the insert has started,
//     a failure is never retried, because the message may already be stored.
//     A failure between the mark and the insert (the closed-pod check, read
//     after the mark) stored nothing: the run clears the mark and runs again.
//     A "no lead" reply the run will owe once the message is stored goes in
//     the same write (`pendingNotice`), so it outlives a run that stops or
//     can't keep it, and becomes a `noticeRetry` then. Keeping any reply, or
//     the pod refusing the message, drops it.
//   - `noticeRetry`: a reply to the chat (a refusal, or "no lead") whose send
//     failed. Only that text is sent again, and only to the chat it was
//     written for (`chatId`): a connector bound to another chat since drops it.
// Each is claimed by moving its `nextAttemptAt` (the lease), and goes on
// success or after its last attempt. The TTL above bounds both.
interface IRelayRetry {
  teamId: string;
  event: Record<string, unknown>;
  attempts: number;
  nextAttemptAt: Date;
  unsure?: boolean;
  pendingNotice?: { integrationId: string; chatId: string; text: string };
}

interface INoticeRetry {
  integrationId: string;
  chatId: string;
  text: string;
  attempts: number;
  nextAttemptAt: Date;
}

interface IWebhookDelivery extends Document {
  provider: string;
  deliveryId: string;
  expiresAt: Date;
  relayRetry?: IRelayRetry;
  noticeRetry?: INoticeRetry;
  createdAt: Date;
  updatedAt: Date;
}

const WebhookDeliverySchema = new Schema<IWebhookDelivery>(
  {
    provider: { type: String, required: true },
    deliveryId: { type: String, required: true },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
    relayRetry: {
      type: new Schema<IRelayRetry>({
        teamId: { type: String, required: true },
        event: { type: Schema.Types.Mixed, required: true },
        attempts: { type: Number, default: 0 },
        nextAttemptAt: { type: Date, required: true },
        unsure: { type: Boolean },
        pendingNotice: {
          type: new Schema({
            integrationId: { type: String, required: true },
            chatId: { type: String, required: true },
            text: { type: String, required: true },
          }, { _id: false }),
          default: undefined,
        },
      }, { _id: false }),
      default: undefined,
    },
    noticeRetry: {
      type: new Schema<INoticeRetry>({
        integrationId: { type: String, required: true },
        chatId: { type: String, required: true },
        text: { type: String, required: true },
        attempts: { type: Number, default: 0 },
        nextAttemptAt: { type: Date, required: true },
      }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true, collection: 'webhook_deliveries' },
);

WebhookDeliverySchema.index({ provider: 1, deliveryId: 1 }, { unique: true });
WebhookDeliverySchema.index({ 'relayRetry.nextAttemptAt': 1 }, { sparse: true });
WebhookDeliverySchema.index({ 'noticeRetry.nextAttemptAt': 1 }, { sparse: true });

export default mongoose.model<IWebhookDelivery>('WebhookDelivery', WebhookDeliverySchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
