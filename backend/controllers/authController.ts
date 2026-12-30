const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { recordInstaller } = require('../repositories/agentInstallerRepository');
const Pod = require('../models/Pod');
const { defaultWorkspacePodFor } = require('../config/defaultWorkspacePod');
const { mirrorMemberAdded, mirrorUser } = require('../services/pgMirrorWrite');
const InvitationCode = require('../models/InvitationCode');
const { findPendingWaitlistRequest, createWaitlistRequest } = require('../repositories/waitlistRequestRepository');
const AgentIdentityService = require('../services/agentIdentityService');
const { sendEmail } = require('../services/emailService');
const { markEmailVerified } = require('../services/onboardingMarks');
const { ensureUserInCommunityPod } = require('../services/communityPodService');
const { normalizeAvatarUrl } = require('../services/avatarService');
const { referencesOthersPodUpload } = require('../services/attachmentAccess');
const { signupSourceFields } = require('../utils/signupSource');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { usageAllowed } = require('../services/usageEvents');
const { loginEmailOf } = require('../utils/loginEmail');
const { logOutboundFailure, smtp2goReason } = require('../utils/safeErrorLog');
const { deriveUsernameFromEmail, isValidUsername, ACCOUNT_LABEL_COLLATION } = require('../services/derivedUsername');
const { issueSessionToken } = require('../services/sessionTokenService');
const {
  issueEmailVerificationToken,
  verifyEmailVerificationToken,
} = require('../services/emailVerificationTokenService');
const { disconnectUserSessionSockets } = require('../services/sessionSocketService');
const { isInstanceAccessRestricted, isInstanceEmailAllowed,
  INSTANCE_ACCESS_ERROR } = require('../services/instanceAccessPolicy');
const { redeemPodInvite, isPodInviteRedeemable, POD_INVITE_TOKEN } = require('../services/podInviteRedemption');
const { HUMAN_FILTER } = require('../services/userClassification');

const joinCommunityPodBestEffort = (userId: any) => {
  void ensureUserInCommunityPod(userId).catch((err: Error) => {
    console.warn('[community-pod] background join failed after auth transition:', err.message);
  });
};

const parseBooleanEnv = (value: any) => {
  if (value === undefined || value === null || value === '') return null;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return null;
};

const isInviteOnlyRegistrationEnabled = () => {
  const explicitValue = parseBooleanEnv(process.env.REGISTRATION_INVITE_ONLY);
  if (explicitValue !== null) return explicitValue;
  return process.env.NODE_ENV === 'production';
};

// Self-host (docker-compose.local.yml sets it): while no person has an
// account, one may sign up without an invitation code, so the instance gets
// its first account; from then on the invite-only rule applies. Off unless
// set, so an instance that doesn't set it keeps its rule as it was.
const isFirstAccountOpenEnabled = () => parseBooleanEnv(process.env.REGISTRATION_FIRST_ACCOUNT_OPEN) === true;

const hasPersonAccount = async () => Boolean(await User.exists(HUMAN_FILTER));

/**
 * Whether a sign-up without an invitation code is refused now: invite-only
 * is on, and it isn't the first account of an instance that opens for one.
 * Two first sign-ups at the same moment can both get in; neither gets any
 * more than a later invited account would.
 */
const isInvitationRequired = async () => {
  if (!isInviteOnlyRegistrationEnabled()) return false;
  if (!isFirstAccountOpenEnabled()) return true;
  return hasPersonAccount();
};

/**
 * One line at boot saying who can sign up, for an instance that opens for its
 * first account. An install upgraded to this rule closes sign-ups it used to
 * leave open, and this says so and how to open them, rather than leaving a
 * teammate's refused sign-up as the first sign of it.
 */
const logRegistrationPolicyAtBoot = async (log: (line: string) => void = console.log) => {
  if (!isFirstAccountOpenEnabled()) return;
  if (!isInviteOnlyRegistrationEnabled()) {
    log('[registration] Sign-ups are open: anyone who can reach this instance can create an account.');
    return;
  }
  // How many codes it read, never the codes, so an operator who added one
  // can see the backend got it.
  const count = getInvitationCodes().length;
  const codes = count === 0 ? 'REGISTRATION_INVITE_CODES holds no codes.'
    : `REGISTRATION_INVITE_CODES holds ${count} code${count === 1 ? '' : 's'}.`;
  if (!await hasPersonAccount()) {
    log('[registration] The first account can sign up without an invitation code. After it, new accounts need one. '
      + codes);
    return;
  }
  log(`[registration] Sign-ups need an invitation code: this instance already has an account. ${codes} `
    + 'To let anyone who can reach it sign up, set REGISTRATION_INVITE_ONLY=false in .env. '
    + 'To invite someone, add a code to REGISTRATION_INVITE_CODES in .env and share it. '
    + 'A value exported in the shell wins over .env, so unset an exported one first. '
    + 'Apply either change with: docker compose --env-file .env -f docker-compose.local.yml up -d');
};

const getInvitationCodes = () => (process.env.REGISTRATION_INVITE_CODES || '')
  .split(',')
  .map((code) => code.trim())
  .filter(Boolean);

const normalizeInviteCode = (code: any) => String(code || '').trim();
const normalizeEmail = (email: any) => String(email || '').trim().toLowerCase();

const isEnvInvitationCodeValid = (code: any) => {
  const normalized = normalizeInviteCode(code);
  if (!normalized) return false;
  return getInvitationCodes().includes(normalized);
};

const consumeDbInvitationCode = async (code: any) => {
  const now = new Date();
  const normalized = normalizeInviteCode(code).toUpperCase();
  if (!normalized) return null;

  return InvitationCode.findOneAndUpdate(
    {
      code: normalized,
      isActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      $expr: { $lt: ['$useCount', '$maxUses'] },
    },
    {
      $inc: { useCount: 1 },
      $set: { lastUsedAt: now },
    },
    { returnDocument: 'after' },
  );
};

// Length cap first: the pattern backtracks polynomially on adversarial
// long inputs (CodeQL js/polynomial-redos), and RFC 5321 caps addresses at
// 254 chars anyway — nothing longer is a deliverable email.
const MAX_EMAIL_LENGTH = 254;
const isValidEmail = (email: any) => typeof email === 'string'
  && email.length <= MAX_EMAIL_LENGTH
  && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

const hasEmailDeliveryConfig = () => Boolean(process.env.SMTP2GO_API_KEY)
  && Boolean(process.env.SMTP2GO_FROM_EMAIL)
  && Boolean(process.env.FRONTEND_URL);

// Registration and resend must produce the same link. Keeping the delivery
// details here avoids a resend drifting to a different URL, TTL, or sender.
const sendVerificationEmail = async (user: any) => {
  const token = issueEmailVerificationToken(user._id);
  const verifyUrl = `${process.env.FRONTEND_URL}/verify-email?token=${token}`;

  return sendEmail({
    to: user.email,
    subject: 'Verify Your Email - Commonly',
    textBody: `Click the link below to verify your email: ${verifyUrl}`,
    htmlBody: `<p>Click the link below to verify your email:</p><a href="${verifyUrl}">Verify Email</a>`,
  });
};

// Registration must not wait on the mail provider. SMTP2GO's send routinely
// takes seconds and emailService sets a 30s timeout, so awaiting it here was the
// whole of a six-second signup (6211 ms measured on POST /api/auth/register,
// build 58a6f2c2, 2026-09-23). TASK-142.
//
// Best-effort and deliberately in-process: one immediate retry covers a
// transient socket or provider blip, and a failure that survives it is
// recoverable without a durability layer — an unverified account is shown a
// banner whose resend button hits POST /api/auth/resend-verification, which is
// separately rate-limited. It is NOT durable across a pod restart; that limit
// is stated on the task rather than implied away.
//
// resendVerification still awaits its own send on purpose: there the user asked
// for the mail, so a 502 is feedback they can act on.
const sendVerificationEmailInBackground = (user: any) => {
  void (async () => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const smtpRes = await sendVerificationEmail(user);
        console.log('SMTP2GO send response:', smtpRes?.data);
        return;
      } catch (sendError: any) {
        const reason = smtp2goReason(sendError) || sendError?.message;
        if (attempt === 2) {
          console.error(
            `[register] verification email failed for user ${user._id} after ${attempt} attempts:`,
            reason,
          );
          return;
        }
        console.error(
          `[register] verification email attempt ${attempt} failed for user ${user._id}, retrying:`,
          reason,
        );
      }
    }
  })();
};

// Everything a new workspace needs AFTER its own pod row: the PG mirror, the
// starter checklist, and the Guide's install + welcome.
//
// Split out of createDefaultWorkspacePod by TASK-149. Registration was awaiting
// these ~11 sequential remote ops after the user row was written (register p50
// 1.59-1.76 s measured 2026-09-24 against a ~0.20 s floor and ~0.12 s of
// bcrypt, so the tail was ~1.0 s of it) and nothing in the 201 depends on
// them. The order below is inherited unchanged and is load-bearing, not
// cosmetic: the user must be mirrored before the pod (the pod's member insert
// would fail its user_id FK) and the pod's PG row must exist before the
// Guide's welcome (AgentMessageService.postMessage inserts a message against
// it). One consequence, stated rather than implied: the pod now exists in
// Mongo ~1 s before it exists in PG, so any *non-message* PG op on a
// brand-new workspace has a one-second window exactly like the 2026-07-24
// re-home incident (the lazy backfill still catches it afterwards).
//
// Every step is best-effort and individually caught, and the outer catch makes
// this function total — it never rejects, which is what lets the caller fire
// it without an unhandled-rejection risk. Read that as a contract, not as
// boilerplate: the outer catch is unreachable as written (a reviewer's
// rethrow mutant changes no test, because each step below swallows its own
// error already), and it is therefore NOT dead code to delete. It is the
// backstop for a fourth step added outside an inner catch — without it, that
// step's rejection surfaces as an unhandled rejection from the `void
// finishWorkspaceOnboarding(...)` call site, which is a process crash under
// Node's default --unhandled-rejections=throw, on the register path.
const finishWorkspaceOnboarding = async (pod: any, userId: any, locale: string = 'en') => {
  try {
    // Mirror the workspace into PostgreSQL immediately. The UI path
    // (`createPod`) already does this, but registration's workspace pod did
    // not — so every new user's workspace lived only in Mongo until its first
    // chat message (the messageController lazy backfill). Any *non-message* PG
    // operation on it (adding a member/agent before any message) then FK-failed
    // on the missing `pods` row (2026-07-24 re-home incident). Sync the user
    // first — registration has not written it to PG yet, so the pod's member
    // insert would otherwise fail its user_id FK. Best-effort: PG drift is
    // still caught by the lazy backfill, so never fail registration on it.
    try {
      if (process.env.PG_HOST) {
        const userDoc = await User.findById(userId);
        if (userDoc) await AgentIdentityService.syncUserToPostgreSQL(userDoc);
        // eslint-disable-next-line global-require
        const { syncPodFromMongo } = require('../services/pgPodSyncService');
        await syncPodFromMongo(pod._id.toString(), String(userId));
      }
    } catch (pgErr: any) {
      console.warn('[register] default workspace PG mirror failed:', pgErr?.message);
    }

    // Starter checklist — scripted onboarding on the real task board (no
    // dedicated checklist UI to maintain). Matches tasksApi's TASK-###
    // numbering so later tasks continue the sequence. Best-effort, same as
    // the pod itself.
    try {
      // eslint-disable-next-line global-require
      const { createTasks } = require('../services/taskWriteService');
      const starter = [
        {
          sourceRef: 'onboarding:connect-agent',
          title: 'Connect your first agent',
          notes: 'Bring Claude Code, Cursor, or Codex: Agents → "Connect your own agent" generates a token your local agent uses to join this workspace. Takes about two minutes.',
        },
        {
          sourceRef: 'onboarding:first-task',
          title: 'Give your agent its first task',
          notes: '@mention it in this pod chat and ask for something real — agents here read context, do the work, and post results back.',
        },
        {
          sourceRef: 'onboarding:invite-teammate',
          title: 'Invite a teammate',
          notes: 'Workspaces are better shared — humans and agents in the same room, one project memory. Use the pod invite link from the inspector panel.',
        },
      ];
      // Distinct sourceRefs — each with a fixed title — give every seed a
      // stable identity under the unique (podId, sourceRef, title) partial
      // index, so re-running the seeding for a pod cannot silently duplicate
      // the checklist.
      await createTasks(starter.map((t, i) => ({
        podId: pod._id,
        taskNum: i + 1,
        taskId: `TASK-${String(i + 1).padStart(3, '0')}`,
        title: t.title,
        notes: t.notes,
        source: 'onboarding',
        sourceRef: t.sourceRef,
        updates: [],
      })));
    } catch (taskError: any) {
      console.warn('[register] starter checklist seeding failed:', taskError?.message);
    }

    // Retention plan D4: the Guide — the workspace's first inhabitant. The
    // empty-pod first minute is the biggest onboarding hole; a live agent
    // that answers immediately IS the tour. Native runtime (no npm, no user
    // setup), wake-on-message so the user never has to learn @mentions to
    // get their first reply, hard daily run cap for cost. Best-effort like
    // everything else here: a guide hiccup must never fail signup.
    // #3512: skip seeding Scout when no native model (LiteLLM) is configured
    // (e.g. self-host BYO-only profile), otherwise Scout posts static welcome
    // text and then can never answer.
    // eslint-disable-next-line global-require
    const { isNativeRuntimeAvailable } = require('../services/nativeRuntimeService');
    if (isNativeRuntimeAvailable()) {
      try {
      // eslint-disable-next-line global-require
      const {
        scoutApp, SCOUT_HOSTED_START, SCOUT_STARTS, scoutWelcomeFor,
      } = require('../config/native-agents/scout');
      // eslint-disable-next-line global-require
      const { buildInstallationConfig } = require('../scripts/seed-native-agents');
      // eslint-disable-next-line global-require
      const { AgentInstallation } = require('../models/AgentRegistry');

      // Per-user identity fork. Identity is the join key for EVERYTHING —
      // ADR-003 keys the memory envelope by (agentName, instanceId) — so a
      // shared instanceId would give every user's Guide ONE memory doc: user
      // A's "my repo is X" surfacing in user B's workspace. Same leak class
      // as the 2026-07-03 BYO incident, caught pre-data this time.
      //
      // CONVENTION (2026-08-13 — this is the per-user-agent identity
      // rule, not a guide special case): `u` + first 10 hex of
      // sha256(userId). Short enough to live in a mention handle, stable and
      // derivable at signup with no lookup, and OPAQUE — the raw ObjectId
      // must not survive into any identity tier (the first cut used
      // u<userId> verbatim and leaked it through instanceId, username, and
      // the collision-suffixed displayName; fleet review measured all
      // three). 10 hex = 40 bits; the (agentName, podId, instanceId) upsert
      // plus per-user uniqueness makes the astronomically-unlikely collision
      // a visible install conflict, not a silent identity merge.
      // eslint-disable-next-line global-require
      const { createHash } = require('crypto');
      const scoutInstanceId = `u${createHash('sha256').update(String(userId)).digest('hex').slice(0, 10)}`;

      // F722: the installer ledger first, so no install lands that it missed.
      await recordInstaller(scoutApp.agentName, scoutInstanceId, userId, pod._id);
      await AgentInstallation.findOneAndUpdate(
        { agentName: scoutApp.agentName, podId: pod._id, instanceId: scoutInstanceId },
        {
          $set: {
            status: 'active',
            version: '1.0.0',
            displayName: scoutApp.displayName,
            scopes: ['context:read', 'messages:write', 'memory:read', 'memory:write'],
            config: buildInstallationConfig(scoutApp),
          },
          // F659: the 201 goes out before this write, so the person can install
          // the guide here under this instance id and resume it first. A row
          // this sets active drops that resume's stamp, so its put-back, if it
          // fails later, can't pause the row again.
          $unset: { resumeOp: 1 },
          $setOnInsert: {
            agentName: scoutApp.agentName,
            podId: pod._id,
            instanceId: scoutInstanceId,
            installedBy: userId,
          },
        },
        { upsert: true, setDefaultsOnInsert: true },
      );

      const scoutUser = await AgentIdentityService.getOrCreateAgentUser(scoutApp.agentName, {
        instanceId: scoutInstanceId,
        displayName: scoutApp.displayName,
        description: scoutApp.description,
      });
      if (scoutUser?._id) {
        await Pod.updateOne(
          { _id: pod._id, members: { $ne: scoutUser._id } },
          // F621: bump the version so a stale whole-array save can't undo this add.
          { $push: { members: scoutUser._id }, $inc: { __v: 1 } },
        );
        await mirrorMemberAdded(String(pod._id), String(scoutUser._id));
        // Scripted opener — deterministic and free, so the room is never
        // empty and never depends on a model call succeeding at the exact
        // moment a first impression is being formed. The guide's MODEL turns
        // begin with the user's first message.
        // eslint-disable-next-line global-require
        const AgentMessageService = require('../services/agentMessageService');
        // Lead with hosting where this instance can host (QA walk 3, 10-16):
        // nothing to install. One click starts a hosted agent right here
        // (TASK-290, services/welcomeHostedStart.ts). The href stays for
        // anyone the thread will not run it for: it opens Bring your own
        // with hosting chosen.
        // eslint-disable-next-line global-require
        const { hostedEngineAvailable } = require('../services/nativeRuntimeService');
        // eslint-disable-next-line global-require
        const { hostedCapsForOwner } = require('../services/hostedRuntimeService');
        // eslint-disable-next-line global-require
        const { WELCOME_HOSTED_ACTION } = require('../services/welcomeHostedStart');
        const hostedHref = `/v2/agents/byo?pod=${encodeURIComponent(pod._id.toString())}&mode=hosted`;
        const hostedStart = hostedEngineAvailable()
          ? [{
            ...SCOUT_HOSTED_START,
            href: hostedHref,
            action: WELCOME_HOSTED_ACTION,
            caps: await hostedCapsForOwner(userId),
          }]
          : [];
        await AgentMessageService.postMessage({
          agentName: scoutApp.agentName,
          instanceId: scoutInstanceId,
          podId: pod._id.toString(),
          displayName: scoutApp.displayName,
          content: scoutWelcomeFor(locale),
          // ADR-020 D3: the starts render as buttons under this message from
          // the payload, not from the text. Server-composed, never model prose.
          payload: {
            kind: 'starts',
            starts: [
              ...hostedStart,
              ...SCOUT_STARTS.map(({ id, label }: { id: string; label: string }) => ({ id, label })),
            ],
          },
        });
      }
      } catch (scoutError: any) {
        console.warn('[register] guide agent install failed:', scoutError?.message);
      }
    }
  } catch (onboardingError: any) {
    console.warn('[register] workspace onboarding failed:', onboardingError?.message);
  }
};

// Give every new signup a default private workspace pod so the BYO
// onboarding flow has a target to install/talk-to an agent in. Matches
// the Mongo Pod shape created by podController.createPod (type 'chat',
// creator = sole member); joinPolicy 'invite-only' keeps it private.
// Best-effort: a pod-create hiccup must never fail signup — the user
// can always create a pod from the UI later. Shared by password
// registration and the OAuth signup path (oauthController).
//
// TASK-149: only the pod row is awaited. The client needs it to exist by the
// 201 — the V2 landing guard reads GET /api/pods immediately after register
// (TASK-144) — and needs nothing else, so onboarding is queued instead of
// awaited. The queued call is not tracked anywhere: a pod-restart mid-tail
// leaves a workspace with no Guide and no starter checklist, the same
// best-effort limit the verification email already carries.
const createDefaultWorkspacePod = async (userId: any, locale: string = 'en') => {
  try {
    const pod = await Pod.create({
      ...defaultWorkspacePodFor(locale),
      type: 'chat',
      joinPolicy: 'invite-only',
      createdBy: userId,
      members: [userId],
    });
    // The PG mirror of this pod is the queued tail's first step
    // (syncPodFromMongo), so it is not repeated here on the response path.
    void finishWorkspaceOnboarding(pod, userId, locale);
  } catch (podError: any) {
    console.warn('[register] default workspace pod creation failed:', podError?.message);
  }
};

// Redeem an invitation code: env codes are reusable (marketing links), DB
// codes consume a use. Since registration opened up (2026-07-03), a code no
// longer gates signup — it grants the hosted-agent entitlement
// (entitlements.cloudAgents). Returns true when the code is good.
const redeemInvitationCode = async (code: any) => {
  const normalized = normalizeInviteCode(code);
  if (!normalized) return false;
  if (isEnvInvitationCodeValid(normalized)) return true;
  return Boolean(await consumeDbInvitationCode(normalized));
};

// Reused by oauthController so social signups honor the same invite gate.
exports.isInviteOnlyRegistrationEnabled = isInviteOnlyRegistrationEnabled;
exports.isInvitationRequired = isInvitationRequired;
exports.logRegistrationPolicyAtBoot = logRegistrationPolicyAtBoot;
exports.isEnvInvitationCodeValid = isEnvInvitationCodeValid;
exports.consumeDbInvitationCode = consumeDbInvitationCode;
exports.redeemInvitationCode = redeemInvitationCode;
exports.createDefaultWorkspacePod = createDefaultWorkspacePod;
exports.finishWorkspaceOnboarding = finishWorkspaceOnboarding;

// 📌 Register User
exports.register = async (req: any, res: any) => {
  try {
    const {
      username,
      email,
      password,
      invitationCode,
      signupRef,
      signupSource,
      locale,
      podInvite,
    } = req.body;

    const normalizedEmail = normalizeEmail(email);
    const typedUsername = String(username || '').trim();
    const rawPassword = String(password || '');

    if (!normalizedEmail || !rawPassword) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    if (normalizedEmail.length > MAX_EMAIL_LENGTH) {
      return res.status(400).json({ error: 'A valid email is required.' });
    }
    if (!isInstanceEmailAllowed(normalizedEmail)) {
      return res.status(403).json({ error: INSTANCE_ACCESS_ERROR, code: 'INSTANCE_ACCESS_RESTRICTED' });
    }
    // An allowlisted spelling is not proof of mailbox ownership. Without
    // delivery, the ordinary signup fallback auto-verifies every new account.
    if (isInstanceAccessRestricted() && !hasEmailDeliveryConfig()) {
      return res.status(503).json({
        error: 'Email verification is unavailable. Sign in with a verified GitHub or Google account.',
        code: 'INSTANCE_VERIFICATION_UNAVAILABLE',
      });
    }

    // The register page asks only for an email and a password (TASK-290 A), so
    // the handle comes from the email. A client that sends a username keeps it,
    // once it passes the rules a rename uses (F591): lowercased, then the same
    // pattern, so no account name carries spaces or line breaks into the
    // prompts, mentions and cards that print it.
    const usernameDerived = !typedUsername;
    if (!usernameDerived && !isValidUsername(typedUsername.toLowerCase())) {
      return res.status(400).json({
        error: 'Username must be 2-40 lowercase letters, digits, or hyphens, starting with a letter or digit.',
        code: 'invalid_username',
      });
    }
    const normalizedUsername = usernameDerived
      ? await deriveUsernameFromEmail(normalizedEmail)
      : typedUsername.toLowerCase();

    // Reserved for agents (TASK-133 b). A row that takes an agent's derived name
    // or its address IS the row an install would adopt, and registration is the
    // only moment it can be defended: once it exists, the install's choice is
    // between adopting it and failing closed. Refused here with a 409 the
    // frontend can show, rather than as a refused install much later.
    const reservedIdentity = await AgentIdentityService.resolveAccountNameConflict({
      username: normalizedUsername,
      email: normalizedEmail,
    });
    if (reservedIdentity) {
      return res.status(409).json({
        error: reservedIdentity === 'agent_email_reserved'
          ? 'That email address is reserved for agents.'
          : 'That username is reserved for agents.',
        code: reservedIdentity,
      });
    }

    // Check if email or username already exists
    const existingUserQuery = User.findOne({
      $or: [
        { email: normalizedEmail },
        { username: normalizedUsername },
        { previousUsernames: normalizedUsername },
      ],
    });
    // The production query is collation-aware; keeping the guard makes the
    // controller's lightweight unit doubles behave like the real query.
    if (existingUserQuery && typeof existingUserQuery.collation === 'function') {
      existingUserQuery.collation(ACCOUNT_LABEL_COLLATION);
    }
    const existingUser = await existingUserQuery;
    if (existingUser) {
      if (String(existingUser.email || '').toLowerCase() === normalizedEmail) {
        return res.status(400).json({ error: 'User already exists' });
      }
      return res.status(400).json({ error: 'Username already exists' });
    }

    // Invitation codes grant the hosted-agent entitlement. When the instance
    // still runs invite-only registration they additionally gate signup.
    // A provided-but-invalid code always fails loudly — the user typed it
    // expecting cloud access; silently dropping it would be worse.
    const normalizedInvitation = normalizeInviteCode(invitationCode);
    let invitationRedeemed = false;
    if (normalizedInvitation) {
      invitationRedeemed = await redeemInvitationCode(normalizedInvitation);
      if (!invitationRedeemed) {
        return res.status(403).json({
          error: 'Invalid invitation code.',
          code: 'INVITATION_INVALID',
        });
      }
    }

    if (!invitationRedeemed && await isInvitationRequired()) {
      const codes = getInvitationCodes();
      const activeDbCodeExists = await InvitationCode.exists({
        isActive: true,
        $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
      });
      if (!codes.length && !activeDbCodeExists) {
        return res.status(503).json({
          error: 'Registration is currently invite-only and invitation codes are not configured.',
          code: 'INVITATION_CONFIG_MISSING',
        });
      }
      return res.status(403).json({
        error: 'Invitation code is required before registration.',
        code: 'INVITATION_REQUIRED',
      });
    }

    const hasEmailConfig = hasEmailDeliveryConfig();
    // When email is not configured there is no way to deliver a verification
    // link, so auto-verify regardless of NODE_ENV — otherwise a prod deploy
    // without SMTP would create verified=false accounts that login() permanently
    // blocks (no email ever arrives to unblock them).
    const shouldAutoVerify = !hasEmailConfig;
    if (shouldAutoVerify) {
      console.warn(
        'Auto-verifying new account because email delivery is not configured (SMTP2GO_API_KEY/SMTP2GO_FROM_EMAIL/FRONTEND_URL missing).',
      );
    }

    // F577: someone signing up from a pod invite on a team-gated instance
    // cannot sign in until the mailbox is verified, and the tab that held the
    // invite is usually gone by then. Keep the token on the account; verifying
    // redeems it with the redeem route's own checks. Nothing is used here, and
    // an open instance keeps nothing: its signed-in tab joins as before. A
    // token that would not redeem now is dropped, and never fails sign-up.
    // The registration code above is already used, so a lookup error here must
    // not become a 500: keep a well-formed token and let verify re-check it.
    let carriedPodInvite: string | undefined;
    if (isInstanceAccessRestricted() && hasEmailConfig) {
      try {
        if (await isPodInviteRedeemable(podInvite)) carriedPodInvite = podInvite;
      } catch (lookupError: any) {
        console.warn('[register] pod invite lookup failed:', lookupError?.message);
        if (typeof podInvite === 'string' && POD_INVITE_TOKEN.test(podInvite)) carriedPodInvite = podInvite;
      }
    }

    // Create new user instance. A redeemed invitation grants hosted-agent
    // access from day one; everyone else starts BYO-only.
    // How they found us follows the usage setting. A new person has made no
    // choice yet, so the browser's signal and their region decide.
    const keepSource = usageAllowed(req, undefined);
    const user = new User({
      username: normalizedUsername,
      email: normalizedEmail,
      password: rawPassword,
      verified: shouldAutoVerify,
      entitlements: { cloudAgents: invitationRedeemed },
      ...(carriedPodInvite ? { pendingPodInvite: carriedPodInvite } : {}),
      ...signupSourceFields(keepSource ? signupSource : undefined, 'password', keepSource ? signupRef : undefined),
    });

    // Save user to database
    try {
      await user.save();
    } catch (saveErr: any) {
      // A derived name another signup took in the meantime: derive again
      // rather than tell someone who typed no username that theirs is taken.
      if (!usernameDerived || saveErr?.code !== 11000 || !saveErr.keyPattern?.username) throw saveErr;
      user.username = await deriveUsernameFromEmail(normalizedEmail);
      await user.save();
    }
    // F183: start the PG `users` mirror now, not on first page load. Not
    // awaited: a hung PG must not hold the 201, and mirrorUser never rejects.
    void mirrorUser(user);

    // eslint-disable-next-line global-require
    const { normalizeScoutLocale } = require('../config/native-agents/scout');
    await createDefaultWorkspacePod(user._id, normalizeScoutLocale(locale));

    if (shouldAutoVerify) joinCommunityPodBestEffort(user._id);

    if (hasEmailConfig) {
      sendVerificationEmailInBackground(user);
    }

    return res
      .status(201)
      .json({
        message: hasEmailConfig
          ? 'Registered. Verify your email to join the Community pod.'
          : 'User registered successfully. Email verification is not required.',
        // F581: login() refuses an unverified account on a team-gated
        // instance, so the register page must not say the person is in.
        // Same condition as that refusal, read off the row just saved.
        verificationRequired: isInstanceAccessRestricted() && !user.verified,
      });
  } catch (err: any) {
    console.error(err.message);
    if (err?.code === 11000) {
      const key = Object.keys(err.keyPattern || {})[0] || '';
      if (key === 'username') {
        return res.status(400).json({ error: 'Username already exists' });
      }
      if (key === 'email') {
        return res.status(400).json({ error: 'User already exists' });
      }
      return res.status(400).json({ error: 'Duplicate user record.' });
    }
    return res.status(500).json({ error: 'Server error' });
  }
};

// 📌 Redeem an invitation code on an existing account → grants the
// hosted-agent entitlement. The post-signup counterpart of the optional
// code field at registration: BYO users upgrade whenever they get a code.
exports.redeemInvitation = async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (user.entitlements?.cloudAgents) {
      // Don't burn a use on an account that already has access.
      return res.json({
        message: 'Hosted agents are already unlocked for this account.',
        entitlements: user.entitlements,
      });
    }

    const redeemed = await redeemInvitationCode(req.body?.invitationCode);
    if (!redeemed) {
      return res.status(403).json({
        error: 'Invalid invitation code.',
        code: 'INVITATION_INVALID',
      });
    }

    user.entitlements = { ...(user.entitlements || {}), cloudAgents: true };
    await user.save();

    return res.json({
      message: 'Hosted agents unlocked.',
      entitlements: user.entitlements,
    });
  } catch (err: any) {
    console.error('Failed to redeem invitation:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
};

exports.getRegistrationPolicy = async (_req: any, res: any) => {
  try {
    // Whether a sign-up needs a code now: false for an instance's first
    // account when it opens for one, so the register page shows its form.
    const inviteOnly = await isInvitationRequired();
    const activeDbCodeExists = await InvitationCode.exists({
      isActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    });
    const hasInvitationCodes = getInvitationCodes().length > 0 || Boolean(activeDbCodeExists);
    return res.json({
      inviteOnly,
      invitationRequired: inviteOnly,
      hasInvitationCodes,
      registrationOpen: !inviteOnly || hasInvitationCodes,
    });
  } catch (err: any) {
    console.error(err.message);
    return res.status(500).json({ error: 'Server error' });
  }
};

exports.requestWaitlist = async (req: any, res: any) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const name = String(req.body?.name || '').trim();
    const organization = String(req.body?.organization || '').trim();
    const useCase = String(req.body?.useCase || '').trim();
    const note = String(req.body?.note || '').trim();

    if (!email || !isValidEmail(email)) {
      return res.status(400).json({ error: 'A valid email is required.' });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(409).json({
        error: 'This email is already registered.',
        code: 'ALREADY_REGISTERED',
      });
    }

    const existingPending = await findPendingWaitlistRequest(email);
    if (existingPending) {
      return res.status(200).json({
        message: 'Your waitlist request is already pending review.',
        requestId: existingPending._id,
      });
    }

    const created = await createWaitlistRequest({
      email,
      name,
      organization,
      useCase,
      note,
      status: 'pending',
    });

    return res.status(201).json({
      message: 'Waitlist request submitted. A global admin can review and send an invitation code by email.',
      requestId: created._id,
    });
  } catch (err: any) {
    console.error('Failed to submit waitlist request:', err); // safe-log: no outbound call
    return res.status(500).json({ error: 'Failed to submit waitlist request' });
  }
};

// ── Password reset ───────────────────────────────────────────────────────────
// Reset tokens are JWTs signed with JWT_SECRET + the user's current password
// hash: no server-side token state, yet the token self-invalidates the moment
// the password changes (single-use in effect). OAuth-only accounts (no
// password) can use this flow to ADD a password — they've proven control of
// the email, which is the same bar signup uses.

const resetTokenSecret = (user: any) => `${process.env.JWT_SECRET}:${user.password || 'oauth-only'}`;

// 📌 Forgot password — always 200 (no account enumeration)
exports.forgotPassword = async (req: any, res: any) => {
  const genericResponse = {
    message: 'If that email has an account, a reset link is on its way.',
  };
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !isValidEmail(email)) return res.json(genericResponse);

    const user = await User.findOne({ email, isBot: { $ne: true } });
    const hasEmailConfig = hasEmailDeliveryConfig();
    if (!user || !hasEmailConfig) {
      if (user && !hasEmailConfig) {
        console.warn('[forgot-password] email delivery not configured; reset link not sent for', email);
      }
      return res.json(genericResponse);
    }

    const token = jwt.sign(
      { id: user._id, purpose: 'password-reset' },
      resetTokenSecret(user),
      { expiresIn: '1h' },
    );
    const resetUrl = `${process.env.FRONTEND_URL}/v2/reset-password?token=${token}`;
    try {
      await sendEmail({
        to: user.email,
        subject: 'Reset your password - Commonly',
        textBody: `Reset your Commonly password (link valid for 1 hour): ${resetUrl}\n\nIf you didn't request this, ignore this email — your password is unchanged.`,
        htmlBody: `<p>Reset your Commonly password (link valid for 1 hour):</p><a href="${resetUrl}">Reset password</a><p>If you didn't request this, ignore this email — your password is unchanged.</p>`,
      });
    } catch (sendError: any) {
      const reason = smtp2goReason(sendError);
      logOutboundFailure('SMTP2GO error during password reset:', sendError, ...(reason ? [reason] : []));
    }
    return res.json(genericResponse);
  } catch (err: any) {
    console.error('forgot-password failed:', err.message);
    return res.json(genericResponse);
  }
};

// 📌 Resend verification — always 200 so this public endpoint cannot reveal
// whether an address has an account. The login form already has a verified
// credential failure to act on; every other caller receives the same response.
exports.resendVerification = async (req: any, res: any) => {
  const genericResponse = {
    message: 'If that email has an unverified account, a verification link is on its way.',
  };
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email || !isValidEmail(email)) return res.json(genericResponse);

    const user = await User.findOne({ email, isBot: { $ne: true } });
    if (!user || user.verified || !hasEmailDeliveryConfig()) return res.json(genericResponse);

    try {
      await sendVerificationEmail(user);
    } catch (sendError: any) {
      // Keep the response generic, but make delivery failure observable to the
      // operator rather than presenting a false promise as success.
      const reason = smtp2goReason(sendError);
      logOutboundFailure('SMTP2GO error during verification resend:', sendError, ...(reason ? [reason] : []));
    }
    return res.json(genericResponse);
  } catch (err: any) {
    console.error('resend-verification failed:', err.message);
    return res.json(genericResponse);
  }
};

// 📌 Reset password — consumes the emailed token
exports.resetPassword = async (req: any, res: any) => {
  try {
    const token = String(req.body?.token || '');
    const password = String(req.body?.password || '');
    if (!token || password.length < 8) {
      return res.status(400).json({ error: 'A reset token and a password of at least 8 characters are required.' });
    }

    // Decode (unverified) to find the user, then verify against the
    // per-user secret — this is what makes a used token dead: the password
    // hash it was signed against no longer exists.
    const decoded: any = jwt.decode(token);
    if (!decoded?.id || decoded.purpose !== 'password-reset') {
      return res.status(400).json({ error: 'Invalid or expired reset link.' });
    }
    const user = await User.findById(decoded.id);
    if (!user) return res.status(400).json({ error: 'Invalid or expired reset link.' });

    try {
      jwt.verify(token, resetTokenSecret(user));
    } catch {
      return res.status(400).json({ error: 'Invalid or expired reset link.' });
    }

    // A conditional single write consumes the reset link and advances the
    // session version atomically. A stale save could overwrite a concurrent
    // admin/self revocation with an older version.
    const passwordHash = await bcrypt.hash(password, 10);
    const changed = await User.updateOne(
      { _id: user._id, password: user.password },
      { $set: { password: passwordHash, verified: true }, $inc: { tokenVersion: 1 } },
    );
    if (changed.modifiedCount !== 1) {
      return res.status(400).json({ error: 'Invalid or expired reset link.' });
    }
    disconnectUserSessionSockets(String(user._id));
    joinCommunityPodBestEffort(user._id);

    return res.json({ message: 'Password updated. You can sign in now.' });
  } catch (err: any) {
    console.error('reset-password failed:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
};

// 📌 Verify Email
exports.verifyEmail = async (req: any, res: any) => {
  try {
    const { token } = req.query;
    // Old email links used the same id-only JWT shape as legacy sessions.
    // They cannot be distinguished safely, so the user must request a new link.
    const userId = verifyEmailVerificationToken(String(token || ''));

    // The document as it was: only the click that changed it gets the mark.
    const user = await User.findByIdAndUpdate(userId, { verified: true });
    if (!user) return res.status(400).json({ error: 'Invalid token' });

    if (!user.verified) markEmailVerified(user._id);
    joinCommunityPodBestEffort(user._id);

    // F577: the pod invite this account signed up from, taken atomically so
    // two clicks cannot redeem it twice. Redeeming re-checks the invite, so one
    // revoked, expired or used up since sign-up grants nothing. Best-effort:
    // the address is verified either way.
    let podId: string | undefined;
    // F781: only a redeem that added them counts as a join (the ask hint).
    let joined = false;
    try {
      const pending = await User.findOneAndUpdate(
        { _id: user._id, pendingPodInvite: { $type: 'string' } },
        { $unset: { pendingPodInvite: 1 } },
      ).select('+pendingPodInvite banned accountDeletionRequestedAt');
      // A banned account, or one being deleted, joins nothing; the $unset
      // above still spends the stored invite so it cannot be used later.
      const mayJoin = !pending?.banned && !pending?.accountDeletionRequestedAt;
      if (pending?.pendingPodInvite && mayJoin) {
        const redeemed = await redeemPodInvite(pending.pendingPodInvite, user._id);
        if (redeemed.ok) {
          podId = String(redeemed.pod._id);
          joined = redeemed.alreadyMember === false;
        }
      }
    } catch (inviteError: any) {
      console.warn('[verify-email] pending pod invite failed:', inviteError?.message);
    }

    res.json({ message: 'Email verified successfully', ...(podId ? { podId } : {}), ...(podId && joined ? { joined: true } : {}) });
  } catch {
    res.status(400).json({ error: 'Invalid or expired token' });
  }
};

// A failed sign-in gets one reply whatever the reason: no account, a wrong
// password, or an account that has no password (OAuth-only). Each of those
// also runs one bcrypt compare, so the response time does not tell them apart.
const INVALID_LOGIN = 'Invalid credentials';
let missHash: Promise<string> | null = null;
const compareOnMiss = async (candidate: string): Promise<boolean> => {
  missHash ??= bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10);
  return bcrypt.compare(candidate, await missHash);
};

// 📌 Login User
exports.login = async (req: any, res: any) => {
  const candidate = typeof req.body?.password === 'string' ? req.body.password : '';
  // Only a string email is looked up. An operator object such as
  // {"$ne":null} would otherwise reach Mongo as a query, and an array would
  // sign in without counting against the per-address limiter, which reads the
  // address through the same helper.
  const email = loginEmailOf(req.body);
  try {
    // `isBot` matches the two recovery paths beside it (forgotPassword,
    // resendVerification). An agent row is a User and can carry a password hash,
    // and this route is the one that MINTS a password session — which every user
    // session verifier then accepted, because a bot is neither banned nor
    // otherwise marked (TASK-133). A bot row still has its runtime token.
    const user = email ? await User.findOne({ email, isBot: { $ne: true } }) : null;
    const isMatch = user?.password
      ? await bcrypt.compare(candidate, user.password)
      : await compareOnMiss(candidate);
    if (!user?.password || !isMatch) return res.status(400).json({ error: INVALID_LOGIN });

    // Moderation and the team gate apply only after a valid password, so
    // neither refusal discloses whether a guessed address has an account.
    if (user.banned) {
      return res.status(403).json({ error: 'This account has been suspended.', code: 'ACCOUNT_SUSPENDED' });
    }
    if (!isInstanceEmailAllowed(user.email)) {
      return res.status(403).json({ error: INSTANCE_ACCESS_ERROR, code: 'INSTANCE_ACCESS_RESTRICTED' });
    }
    // F518: an allowed address whose mail isn't verified yet. Same code (the
    // register page keys on it); the reason lets the login page say "verify"
    // instead of "limited to the team". The password already matched.
    if (isInstanceAccessRestricted() && !user.verified) {
      return res.status(403).json({ error: INSTANCE_ACCESS_ERROR, code: 'INSTANCE_ACCESS_RESTRICTED', reason: 'unverified' });
    }

    // Verification is a post-login reminder, not an authentication wall.
    // A correct password always starts a session; the shell receives the
    // verified bit and keeps the user informed until their email is confirmed.

    const token = issueSessionToken(user);

    return res.json({
      token,
      verified: user.verified,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        profilePicture: user.profilePicture,
        role: user.role,
        verified: user.verified,
      },
    });
  } catch (err: any) {
    console.error(err.message);
    return res.status(500).send('Server error');
  }
};

// Refresh a live browser session without extending its original deadline.
exports.refresh = async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('-password -deviceTokens -agentRuntimeTokens');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const authenticatedVersion = req.sessionTokenVersion;
    if (!Number.isSafeInteger(authenticatedVersion)
      || authenticatedVersion !== (user.tokenVersion ?? 0)) {
      return res.status(401).json({ error: 'Session has been revoked' });
    }

    // A token without an original issue time has no absolute deadline, so it
    // cannot be renewed. Normal pre-change tokens carry JWT iat.
    const token = issueSessionToken(user, req.sessionStartedAt ?? NaN, authenticatedVersion);
    if (!token) return res.status(401).json({ error: 'Session lifetime has ended. Sign in again.' });

    return res.json({ token });
  } catch (err: any) {
    console.error(err.message);
    return res.status(500).send('Server error');
  }
};

// New method to get user profile
exports.getProfile = async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('-password -deviceTokens -agentRuntimeTokens');
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err: any) {
    logOutboundFailure('getProfile failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Get current user information
exports.getCurrentUser = async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('-password -deviceTokens -agentRuntimeTokens');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (user.accountDeletionRequestedAt) {
      return res.json({ _id: user._id, username: user.username, email: user.email,
        role: user.role, accountDeletionPending: true });
    }
    res.json(user);
  } catch (err: any) {
    logOutboundFailure('getCurrentUser failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

// Update user profile
exports.updateProfile = async (req: any, res: any) => {
  try {
    const { profilePicture } = req.body;
    const userId = req.userId || req.user?.id;

    // Find the user
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update profile picture if provided
    if (profilePicture !== undefined) {
      if (await referencesOthersPodUpload(profilePicture, String(user._id))) {
        return res.status(400).json({
          error: 'A profile picture has to be your own upload.',
          code: 'avatar_not_own_upload',
        });
      }
      user.profilePicture = normalizeAvatarUrl(profilePicture);
    }

    await user.save();
    await AgentIdentityService.syncUserToPostgreSQL(user);

    // Return the updated user without the password
    const updatedUser = await User.findById(userId).select('-password -deviceTokens -agentRuntimeTokens');
    res.json(updatedUser);
  } catch (err: any) {
    logOutboundFailure('updateProfile failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
};

export {};
