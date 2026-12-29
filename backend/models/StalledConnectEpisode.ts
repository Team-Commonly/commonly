import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { dualStorePlugin } from '../repositories/dualStore';

/**
 * Someone installed a seat and never started it.
 *
 * This is the record behind the stalled-connect nudge (W4 item 3; spec by
 * ux-lead, 2026-08-14). It is the recovery path's memory: what we have already
 * explained, to whom, about which token.
 *
 * WHY AN EPISODE IS A TOKEN, NOT AN INSTALL. The spec's no-spam rule is
 * "exactly one nudge per token-episode", where an episode is the life of the
 * current newest token and a reissue resets it. That is deliberate: reissuing
 * a token is a person trying again, which renews the expectation and earns one
 * more explanation. Keying on the installation instead would explain once and
 * then stay silent through every subsequent attempt; keying on time would
 * repeat at someone who already heard it. So the key is
 * (installationId, tokenIssuedAt). The scan adds one rule above that key: a nudge
 * the person can read on one row covers another row on the same token.
 *
 * WHY IT IS SHARED. Two producers can explain the same silence: this timer,
 * and the reactive responder that answers when a human @mentions a seat with
 * no live wrapper (sprint-impl, scoped and not yet built). The spec requires
 * ONE explanation per episode total, whichever fires first — so both write
 * THIS record and `producer` says which won. A second collection would let a
 * user be told the same thing twice by two systems that each believed they
 * were the only one.
 *
 * NOT the same thing as OnboardingSilenceEpisode. That one fires on
 * conversational outcome (someone spoke, nothing answered) and reports to US.
 * This one fires on install state (a token was never used) and speaks to the
 * USER. They catch different failures: a user who never types is invisible to
 * that one and is exactly this one's subject — which is `user-fbd3`, who
 * signed up on 2026-08-15, installed a seat 77 seconds later, never ran it,
 * never spoke, and left.
 */
interface IStalledConnectEpisode extends Document {
  installationId: Types.ObjectId;
  podId: string;
  /** The human who installed it — the nudge is addressed to them by name. */
  installedBy: Types.ObjectId;
  installerUsername?: string;
  agentName: string;
  instanceId: string;
  displayName?: string;
  /**
   * Issue time of the newest runtime token when the episode opened. THIS is
   * the episode identity; a reissue produces a later value and so a new
   * episode.
   */
  tokenIssuedAt: Date;
  /**
   * Which token store minted the episode-defining token.
   *
   * Recorded because the two stores are NOT symmetric: `User.agentRuntimeTokens`
   * carries an `expiresAt` and `AgentInstallation.runtimeTokens` does not, so
   * "the life of the current newest token" ends differently depending on which
   * one it came from — expiry on one path, supersession-only on the other
   * (pod-architect, 53309). Nothing reads this yet; it is here so the reactive
   * responder does not have to infer it.
   */
  tokenSource?: 'installation' | 'user' | null;
  /** Which producer explained it. See the class comment. */
  producer: 'timer' | 'reactive';
  /** When the episode opened. The installer was told only if `noticedAt` (or, before F666, `nudgeMessageId`) is set. */
  nudgedAt: Date;
  /** Legacy: the pod post the nudge made before F666. New episodes never set it. */
  nudgeMessageId?: string;
  /** When the installer's private Needs-you row was written (F666). */
  noticedAt?: Date;
  /** When the episode closed: the agent connected, or there was nothing left to start. */
  resolvedAt?: Date;
  /**
   * Legacy: the "I connected" post a pre-F666 nudge promised and kept. Since
   * F666 nothing is posted, so new episodes never set it.
   */
  resolutionMessageId?: string;
  /**
   * Still unconnected goes to the installer's daily digest, never a second
   * room post (F502; ruling 11-14): one line from +24h, when this is
   * set, and one more from +7d, when `digestedAgainAt` is, then none. A person
   * who never came back to the pod never saw the nudge, so the digest is the
   * only place they hear it. The finish-connecting reminder, when it is on,
   * sets `digestedAt` too: it said the first line (connectReminderService).
   */
  digestedAt?: Date;
  digestedAgainAt?: Date;
  status: 'open' | 'resolved';
}

const StalledConnectEpisodeSchema = new Schema<IStalledConnectEpisode>(
  {
    installationId: { type: Schema.Types.ObjectId, ref: 'AgentInstallation', required: true },
    podId: { type: String, required: true },
    installedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    installerUsername: { type: String },
    agentName: { type: String, required: true },
    instanceId: { type: String, default: 'default' },
    displayName: { type: String },
    tokenIssuedAt: { type: Date, required: true },
    tokenSource: { type: String, enum: ['installation', 'user', null], default: null },
    producer: { type: String, enum: ['timer', 'reactive'], default: 'timer' },
    nudgedAt: { type: Date, required: true },
    nudgeMessageId: { type: String },
    noticedAt: { type: Date },
    resolvedAt: { type: Date },
    resolutionMessageId: { type: String },
    digestedAt: { type: Date },
    digestedAgainAt: { type: Date },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
  },
  { timestamps: true, versionKey: false },
);

// The no-spam rule, held in the database rather than in scan logic. A
// minute-cron overlapping itself, or the timer racing the reactive responder,
// both lose here — and losing means "already explained", not an error.
StalledConnectEpisodeSchema.index(
  { installationId: 1, tokenIssuedAt: 1 },
  { unique: true },
);
// Open episodes by age: the digest's candidate read (F502).
StalledConnectEpisodeSchema.index({ status: 1, nudgedAt: 1 });
// The resolution sweep pages every open episode in _id order (F505).
StalledConnectEpisodeSchema.index({ status: 1, _id: 1 });
// The daily digest's read: one installer's open episodes (F502).
StalledConnectEpisodeSchema.index({ installedBy: 1, status: 1 });
// ADR-034 step 2: the repair markers (pgVersion, pgPending, pgDeleted) and their sparse index.
dualStorePlugin(StalledConnectEpisodeSchema);

const StalledConnectEpisode: Model<IStalledConnectEpisode> =
  (mongoose.models.StalledConnectEpisode as Model<IStalledConnectEpisode>)
  || mongoose.model<IStalledConnectEpisode>('StalledConnectEpisode', StalledConnectEpisodeSchema);

export default StalledConnectEpisode;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
