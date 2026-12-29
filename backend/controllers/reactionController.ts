// Sprint B5: reaction add / remove controller. Per-message toggle —
// adding a reaction the user already left is a no-op (idempotent via
// the unique constraint); removing one they don't have is also a no-op.
// Both endpoints emit a `messageReaction` Socket.io event into
// `pod_${podId}` so other clients animate the chip without polling. A newly
// added reaction also sends the reacted-to agent a best-effort acknowledgement;
// removals and idempotent retries stay side-effect free.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const MessageReaction = require('../models/pg/MessageReaction').default;
import { refuseIfPodClosed, PodClosedError } from '../services/podWriteFence';
import { agentSeat } from '../services/agentWakeLimitStore';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { decorateReactionSummaries } = require('../services/reactionAttributionService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEventService = require('../services/agentEventService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

type AgentSeat = { agentName?: string; instanceId?: string };

interface AuthedReq {
  params: { messageId?: string; emoji?: string };
  body: { emoji?: string };
  user?: { _id?: unknown };
  userId?: unknown;
  // Set by agentRuntimeAuth — present when caller used a cm_agent_*
  // token instead of a human JWT. Both paths populate _id on the
  // resolved bot User row (per agent-runtime memory note 2026-05-08).
  agentUser?: { _id?: unknown; isBot?: boolean; username?: string; botMetadata?: AgentSeat };
  // Set by auth for an agent that used its cm_* user token.
  botCaller?: { username?: string; botMetadata?: AgentSeat };
}
interface AuthedRes {
  status: (n: number) => AuthedRes;
  json: (d: unknown) => void;
}

// One emoji, which may be a sequence. It checks the sequence's structure, not
// just which characters are in it: `\p{Emoji}` includes 0-9, # and *, and a
// class can't say that a ZWJ must sit between two emoji, so `12#*45` and a lone
// (invisible) ZWJ used to pass (#1329). What passes:
//   - a pictograph, with or without U+FE0F (❤️ and ❤) or a skin tone (👍🏽),
//     joined to more of them by ZWJ (👨‍👩‍👧)
//   - a tag sequence (🏴󠁧󠁢󠁥󠁮󠁧󠁿), a flag (two regional indicators), a keycap (1️⃣)
// Extended_Pictographic also reserves code points for emoji newer than this
// Node's Unicode tables, so a new phone's emoji isn't refused.
const PICTOGRAPH = '(?:\\p{Extended_Pictographic}\\u{FE0F}?'
  // A skin tone goes only on an emoji that takes one, or on one not known yet
  // (some keyboards keep U+FE0F between the base and the tone, e.g. ☝️🏽).
  + '|(?:\\p{Emoji_Modifier_Base}|(?!\\p{Emoji})\\p{Extended_Pictographic})\\u{FE0F}?\\p{Emoji_Modifier})';
const SAFE_EMOJI_RE = new RegExp([
  '^(?:',
  // a pictograph, then up to 7 more joined by ZWJ
  `${PICTOGRAPH}(?:\\u{200D}${PICTOGRAPH}){0,7}`,
  // a subdivision flag (only U+1F3F4 takes tag characters)
  '|\\u{1F3F4}[\\u{E0030}-\\u{E0039}\\u{E0061}-\\u{E007A}]{3,6}\\u{E007F}',
  '|\\p{Regional_Indicator}{2}',
  '|[0-9#*]\\u{FE0F}?\\u{20E3}',
  ')$',
].join(''), 'u');

// Caller identity + pod write gate now live in one place, shared with thread
// follows and any future dualAuth per-pod write endpoint. The logic that used
// to be inlined here (and its two hard-won comments about the PG pod_members
// mirror lagging Mongo, and about agents needing an AgentInstallation) moved
// verbatim into podWriteAccessService — a second copy is how a third
// divergence bug happens.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getCallerId, callerHasPodWriteAccess } = require('../services/podWriteAccessService');

function getUserId(req: AuthedReq): string {
  return getCallerId(req);
}

async function callerHasPodAccess(podId: string, userId: string, req: AuthedReq): Promise<boolean> {
  return callerHasPodWriteAccess(podId, userId, req);
}

async function emitReactionChange(messageId: string | number, podId: string, reactions: unknown): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const socketConfig = require('../config/socket');
    const io = socketConfig.getIO?.();
    if (io && podId) {
      io.to(`pod_${podId}`).emit('messageReaction', {
        messageId: String(messageId),
        podId,
        reactions,
      });
    }
  } catch (err) {
    // Socket failure is never fatal — the DB write succeeded; clients
    // will see the new state on next refresh.
    // eslint-disable-next-line no-console
    console.warn('[reactionController] socket emit failed:', (err as Error).message);
  }
}

interface MessageContext {
  podId: string;
  authorUserId: string;
  // The PG row id. The client's messageId may be a Mongo id for a message the
  // reconciler moved (TASK-313 part 2); reaction rows are keyed by this one.
  pgId: string;
}

async function loadMessageContext(messageId: string | number): Promise<MessageContext | null> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const PGMessage = require('../models/pg/Message');
  const pgId = await PGMessage.resolveId(String(messageId));
  if (!pgId) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { pool } = require('../config/db-pg');
  const result = await pool.query(
    'SELECT pod_id, user_id FROM messages WHERE id = $1 LIMIT 1',
    [Number(pgId)],
  );
  const row = result.rows[0];
  if (!row?.pod_id || !row?.user_id) return null;
  return {
    podId: String(row.pod_id), authorUserId: String(row.user_id), pgId,
  };
}

// A reaction is an acknowledgement of an already-posted agent message, not a
// new message for the room. Reuse chat.mention instead of inventing a new
// event type: deployed wrapper versions only turn their prompt-event allowlist
// into a model turn. Deliberately omit payload.messageId so ADR-018's
// claim-before-act gate does not claim the original message a second time.
// The original ID remains available as reactedMessageId for consumers that
// need to correlate this receipt.
const reactionAcknowledgementContent = (emoji: string): string => (
  `[Reaction acknowledgement] Someone reacted ${emoji} to your message. `
  + 'This is an acknowledgement, not a new request — do not post a reply.'
);

const deriveReactionRecipientInstanceId = (
  agentName: string,
  username: unknown,
  metadataInstanceId: unknown,
): string => {
  const normalizedUsername = String(username || '').trim().toLowerCase();
  const normalizedMetadataInstanceId = String(metadataInstanceId || '').trim().toLowerCase();
  const prefix = `${agentName}-`;
  const usernameInstanceId = normalizedUsername === agentName
    ? 'default'
    : (normalizedUsername.startsWith(prefix) ? normalizedUsername.slice(prefix.length).trim() : '');

  // Runtime consumers use a username suffix when metadata is absent or still
  // says "default". Match that address exactly: an acknowledgement under a
  // different instance key is an event no connected agent can poll.
  if (usernameInstanceId && (!normalizedMetadataInstanceId || normalizedMetadataInstanceId === 'default')) {
    return usernameInstanceId;
  }
  return normalizedMetadataInstanceId || usernameInstanceId || 'default';
};

async function enqueueReactionAcknowledgement({
  podId,
  authorUserId,
  reactorUserId,
  messageId,
  emoji,
  reactorIsAgent,
  reactorSeat,
}: {
  podId: string;
  authorUserId: string;
  reactorUserId: string;
  messageId: string | number;
  emoji: string;
  reactorIsAgent: boolean;
  reactorSeat: ReturnType<typeof agentSeat>;
}): Promise<void> {
  // An agent reacting to its own message already has the information and must
  // not wake itself. This also keeps autonomous reaction workflows from
  // becoming self-trigger loops.
  if (authorUserId === reactorUserId) return;

  try {
    const author = await User.findById(authorUserId)
      .select('isBot username botMetadata.agentName botMetadata.instanceId')
      .lean() as {
        isBot?: boolean;
        username?: string;
        botMetadata?: { agentName?: string; instanceId?: string };
      } | null;
    if (!author?.isBot) return;

    // AgentEvent is addressed by (agentName, instanceId). A legacy bot row
    // without agentName has no transport-independent routing identity:
    // HTTP auth and the agent WebSocket derive different fallbacks. Do not
    // enqueue a receipt either delivery path might strand; leave a visible
    // operational signal instead of silently treating it as delivered.
    const agentName = String(author.botMetadata?.agentName || '').trim().toLowerCase();
    if (!agentName) {
      // eslint-disable-next-line no-console
      console.warn('[reactionController] agent acknowledgement skipped: missing botMetadata.agentName', authorUserId);
      return;
    }

    await AgentEventService.enqueue({
      agentName,
      instanceId: deriveReactionRecipientInstanceId(
        agentName,
        author.username,
        author.botMetadata?.instanceId,
      ),
      podId,
      // `message.posted`, NOT `chat.mention`. Since #973, chat.mention carries
      // `cap + addressedGrace` — so typing a receipt that way let a single 👍
      // buy a capped seat two extra turns, and a seat nobody could reach by
      // name could be un-capped by anyone reacting to an old message of its
      // own. This overrode an earlier read.
      type: 'message.posted',
      // An agent's reaction over the wake limit is only an update.
      ...(reactorSeat ? { wokenBy: { ...reactorSeat, kind: 'ambient' as const } } : {}),
      payload: {
        content: reactionAcknowledgementContent(emoji),
        reactedMessageId: String(messageId),
        reactionAcknowledgement: true,
        emoji,
        source: 'message-reaction',
        // Retyping alone closes the GRACE hole and leaves an ADMISSION hole:
        // this event carries no `payload.messageId`, so `classifyTrigger`
        // returns 'unknown' — which is fail-open for admission, and a capped
        // seat would still burn a full turn on every reaction, uncounted.
        //
        // `classifyTrigger` dispatches on `dmKind` FIRST (enforcement.js:48-49),
        // before the messageId lookup, so stamping the reactor's authorship
        // here decides it:
        //   human 👍  -> 'human' -> wakes the seat AND resets the streak, which
        //                is what the streak measures: human attention in the room
        //   agent 👍  -> 'agent' -> counts toward the cap, so reaction loops
        //                terminate instead of ratcheting
        //
        // The condition lives in the gate rather than beside it: `admit()`
        // reads nothing new, and #1010's own regression test already uses
        // dmKind on a plain message.posted as its trigger oracle.
        //
        // KNOWN DEBT, deliberately taken to ship on the deployed 0.1.11 fleet
        // without a wrapper change: `dmKind` is DM-named, and the moltbot
        // system prompt (the retired OpenClaw provisioner's, ADR-021) documented
        // it to agents as "a human just sent you a message". A reaction receipt is
        // not a DM. Routing is unaffected — the DM conversational frame is
        // built in `enqueueDmEvent`, a different path that this never enters —
        // so the risk is an agent MISREADING the field, not mis-delivery. The
        // clean fix is a neutral `triggerAuthor` field taught to
        // classifyTrigger; it needs a CLI release and a fleet restart, so it
        // is filed as follow-up rather than blocking reactions.
        dmKind: reactorIsAgent ? 'agent-agent' : 'user-agent',
      },
    });
  } catch (err) {
    // The reaction is durable before this best-effort receipt. Agent delivery
    // failure must never turn a user acknowledgement into a failed reaction.
    // eslint-disable-next-line no-console
    console.warn('[reactionController] agent acknowledgement enqueue failed:', (err as Error).message);
  }
}

export async function addReaction(req: AuthedReq, res: AuthedRes): Promise<void> {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ msg: 'Unauthorized' });
      return;
    }
    const messageId = req.params.messageId;
    const emoji = String(req.body.emoji || '').trim();
    if (!messageId || !emoji) {
      res.status(400).json({ msg: 'messageId and emoji are required' });
      return;
    }
    if (!SAFE_EMOJI_RE.test(emoji)) {
      res.status(400).json({ msg: 'emoji must be a single emoji' });
      return;
    }
    const message = await loadMessageContext(messageId);
    if (!message) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    const { podId } = message;
    if (!(await callerHasPodAccess(podId, userId, req))) {
      res.status(403).json({ msg: 'Not a member of this pod' });
      return;
    }
    // F718: a pod being deleted takes no new writes (podWriteFence).
    await refuseIfPodClosed(podId);
    const added = await MessageReaction.add(message.pgId, userId, emoji);
    const rawSummaries = await MessageReaction.listForMessage(message.pgId, userId);
    const reactions = await decorateReactionSummaries(rawSummaries);
    void emitReactionChange(messageId, podId, reactions);
    if (added) {
      void enqueueReactionAcknowledgement({
        podId,
        authorUserId: message.authorUserId,
        reactorUserId: userId,
        messageId,
        emoji,
        // `dualAuth` populates `req.agentUser` only for cm_agent_* runtime
        // tokens, and `req.botCaller` only for an agent's user token.
        reactorIsAgent: Boolean(req.agentUser?._id || req.botCaller),
        reactorSeat: agentSeat(req.botCaller ? { ...req.botCaller, isBot: true } : req.agentUser),
      });
    }
    res.json({ ok: true, reactions });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error in addReaction:', (err as Error).message);
    if (err instanceof PodClosedError) {
      res.status(err.status).json({ msg: err.message, code: err.code });
      return;
    }
    res.status(500).json({ msg: 'Server Error' });
  }
}

export async function removeReaction(req: AuthedReq, res: AuthedRes): Promise<void> {
  try {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ msg: 'Unauthorized' });
      return;
    }
    const messageId = req.params.messageId;
    const emoji = String(req.params.emoji || '').trim();
    if (!messageId || !emoji) {
      res.status(400).json({ msg: 'messageId and emoji are required' });
      return;
    }
    const message = await loadMessageContext(messageId);
    if (!message) {
      res.status(404).json({ msg: 'Message not found' });
      return;
    }
    const { podId } = message;
    if (!(await callerHasPodAccess(podId, userId, req))) {
      res.status(403).json({ msg: 'Not a member of this pod' });
      return;
    }
    await MessageReaction.remove(message.pgId, userId, emoji);
    const rawSummaries = await MessageReaction.listForMessage(message.pgId, userId);
    const reactions = await decorateReactionSummaries(rawSummaries);
    void emitReactionChange(messageId, podId, reactions);
    res.json({ ok: true, reactions });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error in removeReaction:', (err as Error).message);
    res.status(500).json({ msg: 'Server Error' });
  }
}

module.exports = { addReaction, removeReaction };
