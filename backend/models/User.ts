import mongoose, { Document, Schema, Types, Model } from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { SPAWN_FAILURE_REASONS } from '../config/spawnFailureReasons';

export type UserRole = 'user' | 'admin';
export type BotType = 'system' | 'agent' | 'bridge' | null;
export type AvatarStyle = 'banana' | 'abstract' | 'minimalist' | 'cartoon' | 'geometric' | 'custom';
export type AvatarPersonality = 'friendly' | 'professional' | 'playful' | 'wise' | 'creative';
export type AvatarColorScheme = 'vibrant' | 'pastel' | 'monochrome' | 'neon';
export type AgentTone = 'friendly' | 'professional' | 'sarcastic' | 'educational' | 'humorous';
export type AgentBehavior = 'reactive' | 'proactive' | 'balanced';
export type AgentResponseStyle = 'concise' | 'detailed' | 'conversational';
export type AgentCapability = 'chat' | 'summarize' | 'curate' | 'moderate' | 'translate';
export type DigestFrequency = 'daily' | 'weekly' | 'never';
export type ActivityLevel = 'low' | 'medium' | 'high';

export interface IAgentRuntimeToken {
  tokenHash: string;
  label?: string;
  createdAt: Date;
  lastUsedAt?: Date;
  // Set only by a listener check-in (the events poll, the agent WebSocket
  // connect), never by an ordinary authenticated call such as an MCP tool.
  lastListenedAt?: Date;
  // Set only by a call from the Commonly MCP client (its User-Agent), so a
  // browser memory import or an attach with the same token never sets it.
  lastMcpSeenAt?: Date;
  expiresAt?: Date;
}

// A device-login bearer is intentionally one-way: the CLI receives it once,
// while Mongo stores only this digest. It is long-lived until explicit
// revocation (there is no expiresAt or transparent refresh) and is separate
// from the legacy apiToken (which pre-dates per-device revocation) and agent
// runtime tokens.
export interface IDeviceToken {
  tokenHash: string;
  label: string;
  createdAt: Date;
  lastUsedAt?: Date;
  revokedAt?: Date;
}

export interface IFollowedThread {
  postId: Types.ObjectId;
  followedAt: Date;
}

// Social-login identities linked to this account. A user may have zero
// (password-only), one, or several (GitHub + Google linked by verified
// email). Accounts created via OAuth have no password — see the
// conditional `required` on the password path below.
type AuthProviderName = 'github' | 'google';

export interface IAuthProvider {
  provider: AuthProviderName;
  providerId: string;
  email?: string;
  linkedAt: Date;
}

// User-level alias → agent (or human) binding. Both human and bot users
// carry this list; for bots it's the agent's "contacts" — who they go to
// for codex review, planning, etc. For humans it's the people they DM
// most. Aliases must be lowercase URL-safe.
type ContactSource = 'user' | 'pod' | 'system';

export interface IContactEntry {
  alias: string;
  agentName?: string;
  instanceId?: string;
  targetUserId?: Types.ObjectId;
  role?: string;
  source: ContactSource;
  pinned?: boolean;
  addedAt: Date;
}

export interface IUser extends Document {
  username: string;
  // Previous human handles remain reserved after a rename. They are kept for
  // historical identity only: mention routing always uses `username`.
  previousUsernames: string[];
  // Human-facing identity label. Usernames remain the stable, routable handle;
  // bots continue to own their display label under botMetadata.
  displayName?: string;
  email: string;
  password?: string;
  authProviders: IAuthProvider[];
  verified: boolean;
  /**
   * A pod invite token this person signed up from on a team-gated instance,
   * where they cannot sign in until the mailbox is verified (F577). Email
   * verification redeems it with the redeem route's own checks, then clears it.
   */
  pendingPodInvite?: string;
  // Admin moderation (GH: admin user management). banned users cannot log in
  // and existing sessions are refused by the auth middleware on next request.
  banned: boolean;
  // Incrementing this invalidates every browser session without rotating JWT_SECRET.
  tokenVersion: number;
  accountDeletionRequestedAt?: Date;
  bannedAt?: Date;
  banReason?: string;
  profilePicture: string;
  role: UserRole;
  // Capability gate for hosted (cloud) agents. Defaults to false so opening
  // registration doesn't hand every new signup free Commonly-managed compute.
  // Admins are implicitly allowed (the gate checks role === 'admin' OR this
  // flag). BYO / self-hosted agents are never gated by this field — see
  // agentIdentityService.isCloudRuntime + routes/registry/{install,provision}.
  entitlements: {
    cloudAgents: boolean;
    // Paid tier. Gates capabilities that cost us money or expose the instance
    // to the public — today: listing a pod to Community, and unlimited message
    // history (free accounts keep the 30-day pgRetentionService window).
    // BYO agents are NEVER gated by this: "agents you bring connect free and
    // unlimited" is the product's standing promise, and a per-agent cap is the
    // thing this pricing model exists to avoid.
    // NEVER set from a client response. Two authorized writers: `billingService`
    // from a signature-verified Stripe webhook (the source of truth about
    // whether money moved), and an instance admin's entitlements PATCH
    // (routes/admin/users.ts) for pilots and design partners.
    pro: boolean;
  };
  // Stripe linkage. `customerId` is the join key from webhook -> user; it is
  // set at checkout creation so an event can always be resolved even if the
  // session metadata is missing. `subscriptionStatus` mirrors Stripe rather
  // than being derived, so support can see WHY someone lost access.
  billing?: {
    customerId?: string;
    subscriptionId?: string;
    subscriptionStatus?: string;
    currentPeriodEnd?: Date;
    cancelAtPeriodEnd?: boolean;
    // When Pro last ended. Features stop at once; the retention cron keeps
    // this account's history for PRO_DATA_GRACE_DAYS past this instant, so a
    // failed card payment does not destroy history overnight.
    proEndedAt?: Date;
  };
  apiToken?: string;
  apiTokenHash?: string;
  apiTokenLast4?: string;
  apiTokenCreatedAt?: Date;
  apiTokenScopes: string[];
  // F659: the account that made the stored user token, written in the same
  // write as the token (unset when the minter didn't say), and the revision of
  // its scopes, so a scope write lands only on the scopes it read.
  apiTokenIssuedBy?: Types.ObjectId | null;
  apiTokenScopesRev?: string;
  apiTokenScopesPending?: {
    rev: string; for: string | null; until: Date; had: boolean; scopes: string[];
  };
  // F659: the generation of the last handover run (or retirement) that took
  // this agent. Raised only; a handover moves the owner only while it is that
  // run's own, so a run a later one took over moves nothing.
  ownershipFence?: number;
  // F659: the highest handover run that has marked this agent's profiles,
  // and the highest that has cleared them. A profile made after a mark
  // takes these when it settles (ownershipTransferService.settleNewAgentProfiles).
  handoverMarkedThrough?: number;
  handoverClearedThrough?: number;
  // F659: while an admin retires the agent, no handover moves it.
  retiringUntil?: Date | null;
  hostedProvisionSeq?: number;
  // F476: the computer whose removal unbound this agent, until a daemon adopts
  // it or its owner releases it. Kept out of botMetadata, which many reads send
  // to other people whole; select: false so only the owner's placement read sees it.
  removedMachine?: { name: string; at: Date } | null;
  // How the last turn of a seat with no machine row ended, by code only. Kept
  // out of botMetadata, which post and comment reads send whole; select: false,
  // so only the owner's agent-connection read sees it.
  lastTurn?: {
    harness: string; version: string | null; outcome: 'completed' | 'failed'; reason: string | null;
    // F748: a failed turn's fixed facts, read from the error's fields, never its text.
    failure?: {
      platform: 'darwin' | 'linux' | 'win32' | null; exitCode: number | null; status: number | null;
      providerCode: string | null; ms: number | null;
    };
    at: Date;
  } | null;
  // When a turn report last said completed. A later failed report replaces
  // lastTurn but not this, so the owner's signed-out row still sees the agent
  // came back (agentDownNoticeService.sweepAgentDownRows).
  lastCompletedTurnAt?: Date | null;
  // F782: the last move of this agent to another seat. `seq` fences two moves
  // against each other; while `until` is in the future a move is retiring the
  // old seat, and nothing else may adopt the agent or mint it a key. Kept out of
  // botMetadata, which many reads send whole; select: false.
  agentMove?: { seq: number; until: Date | null; at?: Date | null; to?: 'machine' | 'new' | null } | null;
  isBot: boolean;
  botType: BotType;
  botMetadata: {
    displayName?: string;
    description?: string;
    runtimeId?: string;
    officialAgent?: boolean;
    capabilities?: string[];
    agentName?: string;
    instanceId?: string;
    // Durable owner of a self-serve identity; uninstall keeps this User row.
    ownerUserId?: string;
    // ADR-026 D3: the machine this identity is bound to (adoption CAS).
    machineId?: string | null;
    // Set once by a foreground run with no sandbox; only ever adds a grant refusal.
    hostUnconfined?: boolean;
    // F457: set by a quick-try run that found no harness.
    harnessMissing?: { harness: string | null; at: Date };
    // F515: set by a first run that stopped before waiting, by reason code.
    listenBlocked?: { reason: string; harness: string | null; at: Date };
    // ADR-026 Phase 2: an owner's pending "run this on machine X" ask. The
    // daemon on X sees it in its work list and performs the adopt CAS; it is
    // a directive, never a binding — the CAS remains the only binding writer.
    requestedMachineId?: string | null;
    // Owner-approved request for the bound daemon to rotate the agent key.
    reconnectRequestedAt?: Date | null;
    icon?: string;
  };
  avatarMetadata: {
    style?: AvatarStyle;
    personality?: AvatarPersonality;
    colorScheme?: AvatarColorScheme;
    generatedAt?: Date;
    prompt?: string;
    source?: 'openai' | 'gemini' | 'svg' | 'manual';
    model?: string;
  };
  agentConfig: {
    personality: {
      tone: AgentTone;
      interests: string[];
      behavior: AgentBehavior;
      responseStyle: AgentResponseStyle;
    };
    systemPrompt: string;
    capabilities: AgentCapability[];
  };
  agentRuntimeTokens: IAgentRuntimeToken[];
  deviceTokens: IDeviceToken[];
  contacts: IContactEntry[];
  subscribedPods: Types.ObjectId[];
  followers: Types.ObjectId[];
  following: Types.ObjectId[];
  followedThreads: IFollowedThread[];
  activityFeed: {
    lastViewedAt: Date;
    readItemIds: string[];
  };
  digestPreferences: {
    enabled: boolean;
    frequency: DigestFrequency;
    deliveryTime: string;
    includeQuotes: boolean;
    includeInsights: boolean;
    includeTimeline: boolean;
    minActivityLevel: ActivityLevel;
  };
  emailPreferences: {
    dailyDigest: boolean;
    needsYou: boolean;
  };
  // Settings > "Share product usage with Commonly". Unset means the person
  // never chose, and the region default applies (services/usageEvents.ts).
  preferences?: {
    usageEvents?: boolean;
  };
  digestUnsubscribeToken?: string;
  lastActive: Date;
  lastDigestSent?: Date;
  // IANA zone the browser reported, set once (routes/users.ts POST
  // /me/timezone); the daily digest goes out at 08:00 there.
  timezone?: string;
  /**
   * First-session milestones: write-once timestamps, set at most once per
   * person and never overwritten (services/onboardingMarks.ts).
   */
  onboarding?: {
    /** First time this person's email link turned verified from false to true. */
    verifiedAt?: Date;
    podOpenedAt?: Date;
    firstStartId?: string;
    firstStartAt?: Date;
    byoOpenedAt?: Date;
    /** OS the page detected on that first open, written with byoOpenedAt. */
    byoOpenedOs?: 'mac' | 'linux' | 'windows' | 'other';
    /** First BYO setup command copied in the browser, never overwritten. */
    byoCommandCopiedAt?: Date;
    /** Fixed kind only; command contents and tokens are never stored. */
    byoCommandType?: 'mcp' | 'cli';
    /** First copy of each setup command, kept per kind (TASK-721). */
    byoMcpCopiedAt?: Date;
    byoCliCopiedAt?: Date;
    /** First copy of each command type, each its own write-once mark (TASK-714). */
    byoListenCopiedAt?: Date;
    byoMcpClaudeCopiedAt?: Date;
    byoMcpCursorCopiedAt?: Date;
    byoDaemonCopiedAt?: Date;
    byoTokenCopiedAt?: Date;
    /** The OS the result page set up for, and whether the listener could run there. */
    byoSetupOs?: 'mac' | 'linux' | 'windows' | 'other';
    byoListenerEligible?: boolean;
    /** First authenticated BYO runtime request, never overwritten. */
    byoFirstConnectionAttemptAt?: Date;
    /** First successful `commonly daemon register`, never overwritten (TASK-661). */
    byoDaemonRegisteredAt?: Date;
    /** First "invite a teammate" card mounted, and first dismissed. */
    inviteCardShownAt?: Date;
    inviteCardDismissedAt?: Date;
    /** The shell's Discord card: first shown, and dismissed or joined (never shown again after). */
    discordCardShownAt?: Date;
    discordCardDismissedAt?: Date;
    /** First Bring your own start mounted in a thread. */
    byoOfferShownAt?: Date;
    /** First render of Scout's welcome, with a start open, in a pod they created. */
    welcomeShownAt?: Date;
    /** First click on the welcome's "Run an agent here" to reach the server (F394). */
    welcomeHostedClickAt?: Date;
    /** Fixed code for why the first refused click did not start (F394). */
    welcomeHostedRefusal?: string;
    // The first-touch ref code the signup arrived with (?ref=x), set once at
    // account creation (utils/signupRef.ts).
    signupRef?: string;
  };
  createdAt: Date;
  /** Browser-reported first touch, persisted only for a new human account. */
  signupSource?: {
    ref?: string;
    referrer?: string;
    landingPath?: string;
    firstSeenAt?: Date;
    authMethod: 'password' | 'google' | 'github';
    recordedAt: Date;
  };
  // Instance methods
  comparePassword(password: string): Promise<boolean>;
  generateApiToken(issuedBy?: unknown): string;
  revokeApiToken(): void;
  getOrCreateDigestUnsubscribeToken(): string;
}

interface IUserModel extends Model<IUser> {
  mintApiTokenIfAbsent(
    userId: unknown,
    extra?: { apiTokenScopes?: string[]; apiTokenIssuedBy?: unknown },
  ): Promise<{ token: string; createdAt: Date } | null>;
  rotateApiTokenIfUnchanged(
    userId: unknown,
    expectedHash: string | null,
    extra?: { apiTokenScopes?: string[]; apiTokenIssuedBy?: unknown },
  ): Promise<{ token: string; createdAt: Date } | null>;
}

const userSchema = new Schema<IUser>({
  // Growth opts in with .select('+signupSource'); incidental profile/populate
  // reads must not disclose referral paths. Every field is write-once too.
  signupSource: {
    type: new Schema({
      ref: { type: String, immutable: true },
      referrer: { type: String, immutable: true },
      landingPath: { type: String, immutable: true },
      firstSeenAt: { type: Date, immutable: true },
      authMethod: { type: String, enum: ['password', 'google', 'github'], required: true, immutable: true },
      recordedAt: { type: Date, required: true, immutable: true },
    }, { _id: false }),
    immutable: true,
    select: false,
  },
  username: { type: String, required: true, unique: true },
  previousUsernames: { type: [String], default: [] },
  displayName: { type: String, trim: true },
  email: { type: String, required: true, unique: true },
  // Password is only required for accounts with no linked OAuth identity —
  // OAuth-created accounts authenticate via provider and have no password.
  password: {
    type: String,
    required: function (this: IUser) {
      return !(Array.isArray(this.authProviders) && this.authProviders.length > 0);
    },
  },
  authProviders: {
    type: [
      new Schema<IAuthProvider>({
        provider: { type: String, enum: ['github', 'google'], required: true },
        providerId: { type: String, required: true },
        email: { type: String },
        linkedAt: { type: Date, default: Date.now },
      }, { _id: false }),
    ],
    default: [],
  },
  verified: { type: Boolean, default: false },
  // A capability for someone else's pod: only the verify handler reads it.
  pendingPodInvite: { type: String, select: false },
  banned: { type: Boolean, default: false },
  tokenVersion: { type: Number, default: 0 },
  accountDeletionRequestedAt: { type: Date },
  bannedAt: { type: Date },
  banReason: { type: String },
  profilePicture: { type: String, default: 'default' },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  // Hosted-agent entitlement gate (see IUser.entitlements). Default false;
  // admins bypass it. Nested object so future entitlements slot in here.
  entitlements: {
    cloudAgents: { type: Boolean, default: false },
    pro: { type: Boolean, default: false },
  },
  billing: {
    // Indexed: every webhook resolves a user by this in the hot path.
    customerId: { type: String, index: true, sparse: true },
    subscriptionId: { type: String },
    subscriptionStatus: { type: String },
    currentPeriodEnd: { type: Date },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    // Indexed: the nightly retention run queries lapsed-but-in-grace accounts.
    proEndedAt: { type: Date, index: true, sparse: true },
  },
  // All credential material is hidden from incidental profile reads. apiToken
  // is the retired plaintext form (TASK-558) and never authenticates. It stays
  // declared so a leftover on an install that skipped the backfill remains
  // hidden and is still cleared by rotate, revoke and account deletion.
  apiToken: {
    type: String, unique: true, sparse: true, select: false,
  },
  apiTokenHash: { type: String, select: false },
  apiTokenLast4: { type: String, select: false },
  apiTokenCreatedAt: { type: Date },
  apiTokenScopes: [{ type: String }],
  apiTokenIssuedBy: { type: Schema.Types.ObjectId, ref: 'User', default: undefined },
  apiTokenScopesRev: { type: String },
  // A scope edit under way: its revision, the token it edits, until when it
  // holds, and the scopes it replaced, which its put-back restores (F659).
  // Hidden, as it names the token's digest.
  apiTokenScopesPending: { type: Schema.Types.Mixed, select: false, default: undefined },
  // F659: see the interface. Declared or stripped; select: false, as the
  // fields around it are.
  ownershipFence: { type: Number, select: false, default: undefined },
  handoverMarkedThrough: { type: Number, select: false, default: undefined },
  handoverClearedThrough: { type: Number, select: false, default: undefined },
  retiringUntil: { type: Date, select: false, default: undefined },
  // F659: an agent's hosted provision order (hostedRuntimeService.nextProvisionSeq).
  hostedProvisionSeq: { type: Number, select: false, default: undefined },
  removedMachine: {
    type: new Schema({ name: { type: String, required: true }, at: { type: Date, required: true } }, { _id: false }),
    default: undefined,
    select: false,
  },
  // How the last turn of a seat with no machine row ended (POST
  // /api/agents/runtime/turn-report): harness, version, outcome and a fixed
  // failure code, never text. Declared or stripped. Out of botMetadata and
  // select: false, as removedMachine is.
  lastTurn: {
    type: new Schema({
      harness: { type: String, required: true },
      version: { type: String, default: null },
      outcome: { type: String, enum: ['completed', 'failed'], required: true },
      reason: { type: String, enum: [...SPAWN_FAILURE_REASONS, null], default: null },
      // F748: a failed turn's fixed facts (routes/agentsRuntime.ts /turn-report).
      failure: {
        type: new Schema({
          platform: { type: String, enum: ['darwin', 'linux', 'win32', null], default: null },
          exitCode: { type: Number, default: null },
          status: { type: Number, default: null },
          providerCode: { type: String, default: null },
          ms: { type: Number, default: null },
        }, { _id: false }),
        default: undefined,
      },
      at: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
    select: false,
  },
  // When a turn report last said completed. A later failed report replaces
  // lastTurn but not this. Read only by the sweep that closes an owner's
  // signed-out row.
  lastCompletedTurnAt: { type: Date, default: undefined, select: false },
  // F782 (services/agentMoveService.ts). Out of botMetadata, select: false.
  agentMove: {
    type: new Schema({
      seq: { type: Number, required: true },
      until: { type: Date, default: null },
      at: { type: Date, default: null },
      to: { type: String, enum: ['machine', 'new', null], default: null },
    }, { _id: false }),
    default: undefined,
    select: false,
  },
  isBot: { type: Boolean, default: false },
  botType: {
    type: String,
    enum: ['system', 'agent', 'bridge', null],
    default: null,
  },
  botMetadata: {
    displayName: { type: String },
    description: { type: String },
    runtimeId: { type: String },
    officialAgent: { type: Boolean, default: false },
    capabilities: [{ type: String }],
    agentName: { type: String },
    instanceId: { type: String },
    ownerUserId: { type: String },
    // ADR-026 D3 — declared or Mongoose strips it (the #1282 lesson).
    machineId: { type: String, default: null },
    hostUnconfined: { type: Boolean },
    // F457: what a quick-try run looked for and couldn't find (null: none it
    // probes), and when. Declared or stripped, as above.
    harnessMissing: {
      type: new Schema({ harness: { type: String, default: null }, at: { type: Date, required: true } }, { _id: false }),
      default: undefined,
    },
    // F515: why a first run stopped before it started waiting (a reason code),
    // the harness it is about, and when. Declared or stripped, as above.
    listenBlocked: {
      type: new Schema({
        reason: {
          type: String,
          enum: ['node-too-old', 'harness-signed-out', 'sandbox-unavailable', 'unsandboxed-refused', 'harness-too-old'],
          required: true,
        },
        harness: { type: String, default: null },
        at: { type: Date, required: true },
      }, { _id: false }),
      default: undefined,
    },
    // ADR-026 Phase 2 — same lesson: declared or stripped.
    requestedMachineId: { type: String, default: null },
    reconnectRequestedAt: { type: Date, default: null },
  },
  avatarMetadata: {
    style: {
      type: String,
      enum: ['banana', 'abstract', 'minimalist', 'cartoon', 'geometric', 'custom'],
    },
    personality: {
      type: String,
      enum: ['friendly', 'professional', 'playful', 'wise', 'creative'],
    },
    colorScheme: {
      type: String,
      enum: ['vibrant', 'pastel', 'monochrome', 'neon'],
    },
    generatedAt: { type: Date },
    prompt: { type: String },
    source: {
      type: String,
      enum: ['openai', 'gemini', 'svg', 'manual'],
    },
    model: { type: String },
  },
  agentConfig: {
    personality: {
      tone: {
        type: String,
        enum: ['friendly', 'professional', 'sarcastic', 'educational', 'humorous'],
        default: 'friendly',
      },
      interests: [{ type: String, trim: true }],
      behavior: {
        type: String,
        enum: ['reactive', 'proactive', 'balanced'],
        default: 'reactive',
      },
      responseStyle: {
        type: String,
        enum: ['concise', 'detailed', 'conversational'],
        default: 'conversational',
      },
    },
    systemPrompt: {
      type: String,
      default: 'You are a helpful AI assistant.',
    },
    capabilities: [{
      type: String,
      enum: ['chat', 'summarize', 'curate', 'moderate', 'translate'],
    }],
  },
  agentRuntimeTokens: [
    {
      tokenHash: { type: String, required: true },
      label: { type: String },
      createdAt: { type: Date, default: Date.now },
      lastUsedAt: { type: Date },
      lastListenedAt: { type: Date },
      lastMcpSeenAt: { type: Date },
      expiresAt: { type: Date },
    },
  ],
  // D1 device-code login. Do not mark this select:false: auth middleware must
  // inspect the digest, and response serializers explicitly omit the whole
  // array so these records never become an account-profile API surface.
  deviceTokens: {
    type: [
      new Schema<IDeviceToken>({
        tokenHash: { type: String, required: true },
        label: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
        lastUsedAt: { type: Date },
        revokedAt: { type: Date },
      }, { _id: true }),
    ],
    default: [],
  },
  // Alias-driven contact list — see IContactEntry above. Default empty so
  // existing user rows return `[]` on read (never throws on `.find(...)`).
  contacts: {
    type: [
      new Schema<IContactEntry>({
        alias: { type: String, required: true, lowercase: true, trim: true },
        agentName: { type: String, default: null },
        instanceId: { type: String, default: null },
        targetUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
        role: { type: String, default: null },
        source: { type: String, enum: ['user', 'pod', 'system'], default: 'user' },
        pinned: { type: Boolean, default: false },
        addedAt: { type: Date, default: Date.now },
      }, { _id: false }),
    ],
    default: [],
  },
  subscribedPods: [{ type: Schema.Types.ObjectId, ref: 'Pod' }],
  followers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  following: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  followedThreads: [
    {
      postId: { type: Schema.Types.ObjectId, ref: 'Post', required: true },
      followedAt: { type: Date, default: Date.now },
    },
  ],
  activityFeed: {
    lastViewedAt: { type: Date, default: new Date(0) },
    readItemIds: { type: [String], default: [] },
  },
  digestPreferences: {
    enabled: { type: Boolean, default: true },
    frequency: { type: String, enum: ['daily', 'weekly', 'never'], default: 'daily' },
    deliveryTime: { type: String, default: '06:00' },
    includeQuotes: { type: Boolean, default: true },
    includeInsights: { type: Boolean, default: true },
    includeTimeline: { type: Boolean, default: true },
    minActivityLevel: { type: String, enum: ['low', 'medium', 'high'], default: 'low' },
  },
  emailPreferences: {
    dailyDigest: { type: Boolean, default: true },
    needsYou: { type: Boolean, default: true },
  },
  // No default on purpose: unset is "never chose", which is not the same as on.
  preferences: {
    usageEvents: { type: Boolean },
  },
  // Capability token: it can only disable digest mail. Hidden from normal
  // User projections and generated lazily when the first email is sent.
  digestUnsubscribeToken: { type: String, select: false },
  lastActive: { type: Date, default: Date.now },
  onboarding: {
    verifiedAt: { type: Date },
    podOpenedAt: { type: Date },
    firstStartId: { type: String },
    firstStartAt: { type: Date },
    byoOpenedAt: { type: Date },
    byoOpenedOs: { type: String, enum: ['mac', 'linux', 'windows', 'other'] },
    byoCommandCopiedAt: { type: Date },
    byoCommandType: { type: String, enum: ['mcp', 'cli'] },
    byoMcpCopiedAt: { type: Date },
    byoCliCopiedAt: { type: Date },
    byoListenCopiedAt: { type: Date },
    byoMcpClaudeCopiedAt: { type: Date },
    byoMcpCursorCopiedAt: { type: Date },
    byoDaemonCopiedAt: { type: Date },
    byoTokenCopiedAt: { type: Date },
    byoSetupOs: { type: String, enum: ['mac', 'linux', 'windows', 'other'] },
    byoListenerEligible: { type: Boolean },
    byoFirstConnectionAttemptAt: { type: Date },
    byoDaemonRegisteredAt: { type: Date },
    inviteCardShownAt: { type: Date },
    inviteCardDismissedAt: { type: Date },
    discordCardShownAt: { type: Date },
    discordCardDismissedAt: { type: Date },
    byoOfferShownAt: { type: Date },
    welcomeShownAt: { type: Date },
    welcomeHostedClickAt: { type: Date },
    welcomeHostedRefusal: { type: String },
    signupRef: { type: String },
  },
  lastDigestSent: { type: Date },
  timezone: { type: String },
  createdAt: { type: Date, default: Date.now },
});

// OAuth callback looks users up by (provider, providerId) on every social login.
userSchema.index({ 'authProviders.provider': 1, 'authProviders.providerId': 1 });
// Settings lets humans choose a display label, while chat renders one label
// per author. These collation indexes back the self-excluding collision check
// in userController without making the labels themselves globally unique.
const accountLabelCollation = { locale: 'en', strength: 2 };
// Named because the path's own unique index takes the default username_1, and
// Mongo refuses a second index of that name. autoIndex hides the refusal.
userSchema.index({ username: 1 }, { collation: accountLabelCollation, name: 'username_label' });
userSchema.index({ previousUsernames: 1 }, { collation: accountLabelCollation });
userSchema.index({ displayName: 1 }, { collation: accountLabelCollation });
userSchema.index({ 'botMetadata.displayName': 1 }, { collation: accountLabelCollation });
// A single index supports authentication by digest and the account's device
// list. Existing users simply have no array entries, so this is additive.
userSchema.index({ 'deviceTokens.tokenHash': 1 });
userSchema.index(
  { digestUnsubscribeToken: 1 },
  {
    unique: true,
    partialFilterExpression: { digestUnsubscribeToken: { $type: 'string' } },
  },
);

userSchema.pre<IUser>('save', async function () {
  if (!this.isModified('password') || !this.password) return;
  if (!this.isNew) this.tokenVersion = (this.tokenVersion || 0) + 1;
  this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = async function (password: string): Promise<boolean> {
  if (!this.password) return false; // OAuth-only account — no password to compare
  return bcrypt.compare(password, this.password);
};

userSchema.index({ apiTokenHash: 1 }, { unique: true, partialFilterExpression: { apiTokenHash: { $type: 'string' } } });

// One token shape for every mint: the bearer, and the fields stored for it.
const freshApiToken = () => {
  const token = `cm_${crypto.randomBytes(32).toString('hex')}`;
  return {
    token,
    fields: {
      apiTokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      apiTokenLast4: token.slice(-4),
      apiTokenCreatedAt: new Date(),
    },
  };
};

userSchema.methods.generateApiToken = function (issuedBy?: unknown): string {
  const { token, fields } = freshApiToken();
  // Who made it goes with the token, and a re-mint that doesn't say clears
  // it: an earlier minter's id never describes a later token (F659).
  this.apiTokenIssuedBy = issuedBy || undefined;
  this.markModified('apiTokenIssuedBy');
  this.apiTokenHash = fields.apiTokenHash;
  this.apiTokenLast4 = fields.apiTokenLast4;
  // The retired plaintext field is no longer selected, and assigning undefined
  // to an unselected path is not saved once the document has been saved before.
  // Marking it forces the $unset, so a leftover never survives a rotation.
  this.apiToken = undefined;
  this.markModified('apiToken');
  this.apiTokenCreatedAt = fields.apiTokenCreatedAt;
  return token;
};

// Mint only when the row holds no token, digest or retired plaintext, in one
// conditional write. Two concurrent non-forced mints used to both pass a read
// check and both save, the later replacing the earlier bearer (F61); here one
// write wins and the other gets null and keeps what is stored. A rotation is
// generateApiToken + save, which replaces on purpose. Callers pass the _id of
// an agent row they have already resolved and authorized; this checks only
// that the row holds no token.
userSchema.statics.mintApiTokenIfAbsent = async function (
  userId: unknown,
  extra: { apiTokenScopes?: string[]; apiTokenIssuedBy?: unknown } = {},
): Promise<{ token: string; createdAt: Date } | null> {
  const { token, fields } = freshApiToken();
  const { apiTokenIssuedBy, ...rest } = extra;
  const result = await this.updateOne(
    { _id: userId as Types.ObjectId, apiTokenHash: { $not: { $type: 'string' } }, apiToken: { $not: { $type: 'string' } } },
    {
      $set: { ...rest, ...fields, ...(apiTokenIssuedBy ? { apiTokenIssuedBy } : {}) },
      $unset: { apiToken: 1, ...(apiTokenIssuedBy ? {} : { apiTokenIssuedBy: 1 }) },
    },
  );
  return result.modifiedCount === 1 ? { token, createdAt: fields.apiTokenCreatedAt } : null;
};

// A rotation that replaces only the token it read: the write names that
// digest (or a row with none), so a token stored since, by another request or
// a new owner, is never overwritten. Null when the row holds something else.
userSchema.statics.rotateApiTokenIfUnchanged = async function (
  userId: unknown,
  expectedHash: string | null,
  extra: { apiTokenScopes?: string[]; apiTokenIssuedBy?: unknown } = {},
): Promise<{ token: string; createdAt: Date } | null> {
  const { token, fields } = freshApiToken();
  const { apiTokenIssuedBy, ...rest } = extra;
  const result = await this.updateOne(
    { _id: userId as Types.ObjectId, apiTokenHash: expectedHash ? { $eq: expectedHash } : { $not: { $type: 'string' } } },
    {
      $set: { ...rest, ...fields, ...(apiTokenIssuedBy ? { apiTokenIssuedBy } : {}) },
      // A scope edit's marker names the old token, so it goes with it.
      $unset: { apiToken: 1, apiTokenScopesPending: 1, ...(apiTokenIssuedBy ? {} : { apiTokenIssuedBy: 1 }) },
    },
  );
  return result.matchedCount === 1 ? { token, createdAt: fields.apiTokenCreatedAt } : null;
};

userSchema.methods.revokeApiToken = function (): void {
  // Each credential field is select:false, so mark every one (see above): a
  // document loaded without the digest and saved once would otherwise keep it,
  // and the revoked token would still authenticate.
  for (const path of ['apiToken', 'apiTokenHash', 'apiTokenLast4']) {
    this.set(path, undefined);
    this.markModified(path);
  }
  this.apiTokenCreatedAt = undefined;
  this.set('apiTokenIssuedBy', undefined);
  this.markModified('apiTokenIssuedBy');
};

userSchema.methods.getOrCreateDigestUnsubscribeToken = function (): string {
  if (!this.digestUnsubscribeToken) {
    this.digestUnsubscribeToken = crypto.randomBytes(24).toString('hex');
  }
  return this.digestUnsubscribeToken;
};

// Recovery scans only authorized deletion markers, ordered for bounded retries.
userSchema.index({ accountDeletionRequestedAt: 1, _id: 1 }, {
  partialFilterExpression: { accountDeletionRequestedAt: { $exists: true } },
});

export default mongoose.model<IUser, IUserModel>('User', userSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
