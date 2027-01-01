import { Types } from 'mongoose';
import { askedSomeoneElse } from './mentionCoalesce';
import { emitUnansweredMentionLine } from './systemActionLineService';
import { turnNeverStarted } from '../config/spawnFailureReasons';
import { tellGivenUp } from './turnNotStartedLineService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PostModule = require('../models/Post');

const Post = PostModule.default || PostModule;

// F474: a comment is answered on its post, where agentPostedSince (chat rows)
// can't see it. An agent comment there at or after the ask counts when it
// replies to that comment or stands alone; a reply to someone else's comment
// was the agent answering them (the F237 rule, on a post). An id that isn't an
// ObjectId reads as not answered, so the notice is still seen (rule 19).
export async function agentCommentedOnPostSince(
  postId: unknown,
  agentId: unknown,
  since: Date,
  askingCommentId?: unknown,
): Promise<boolean> {
  if (!agentId || !Types.ObjectId.isValid(String(postId ?? ''))) return false;
  type Comments = { comments?: Array<{ userId?: unknown; createdAt?: Date | string; replyTo?: unknown }> } | null;
  let post: Comments;
  try {
    post = await Post.findById(postId).select('comments.userId comments.createdAt comments.replyTo').lean() as Comments;
  } catch {
    // A failed read is not an answer: fall through so the notice still goes out.
    return false;
  }
  return (post?.comments || []).some((comment) => String(comment.userId) === String(agentId)
    && new Date(comment.createdAt || 0).getTime() >= since.getTime()
    && (!comment.replyTo || (askingCommentId != null && String(comment.replyTo) === String(askingCommentId))));
}

/**
 * TASK-656. The event types that mean a person is waiting on this agent: the
 * wrapper's PERSON_WAITING_EVENT_TYPES (cli/src/commands/agent.js). When one
 * exhausts the requeue cap, the person gets one visible line instead of
 * silence.
 */
export const PERSON_WAITING_EVENT_TYPES: readonly string[] = ['chat.mention', 'thread.mention', 'dm.message'];

// The wrapper's line while Commonly's tools aren't ready on the agent's computer
// (TOOLS_WAIT_NOTICE in cli/src/lib/turn-failure-notice.js, pinned by
// service/toolsWaitLine.test.js). It says the answer is still to come. An exact
// match, so an answer that holds these words still counts as one.
const TOOLS_WAIT_LINE = 'I can’t answer yet: the Commonly tools I need aren’t ready on the computer I run on. '
  + 'Whoever runs me can see why in my log. I’ll keep trying and answer your message once they’re ready.';

interface RetiredEvent {
  _id?: unknown;
  agentName?: string;
  instanceId?: string;
  podId?: unknown;
  attempts?: number;
  createdAt?: Date | string;
  payload?: Record<string, unknown> | null;
  unansweredToldMessages?: string[];
  notStartedAt?: Date;
}

/** The line threw; `told` names the row's messages that already have theirs. */
export class UnansweredLineError extends Error {
  constructor(cause: unknown, readonly told: string[]) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'UnansweredLineError';
  }
}

interface PgPool {
  query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}

/**
 * A message a retired row was carrying: its own, then any joined to it
 * (ADR-018 D6.5). Each person waiting gets their own line, and one who asked
 * someone else isn't waiting on this agent. Not `notAnAsk`: a message that
 * carried on from the agent is one too, and that person is waiting.
 */
const carriedMessages = (event: RetiredEvent): Array<{ userId: unknown; messageId: unknown; since: Date }> => {
  const payload = (event.payload || {}) as Record<string, unknown>;
  const rowSince = new Date(event.createdAt || 0);
  const joined = (Array.isArray(payload.coalesced) ? payload.coalesced : []) as unknown[];
  return [
    ...(askedSomeoneElse(payload) ? [] : [{ userId: payload.userId, messageId: payload.messageId, since: rowSince }]),
    ...joined
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
      .filter((entry) => !entry.askedSomeoneElse)
      .map((entry) => {
        const sentAt = new Date(entry.createdAt as string);
        return {
          userId: entry.userId,
          messageId: entry.messageId,
          since: Number.isNaN(sentAt.getTime()) ? rowSince : sentAt,
        };
      }),
  ];
};

/**
 * The messages on this row that a person sent. Empty for a wake from the
 * kernel (assigned work, a board change) and for an agent's message: nobody
 * is waiting on those. The event type can't say this, because an agent's DM
 * arrives as chat.mention too.
 */
export async function messagesFromPeople(
  event: RetiredEvent,
): Promise<ReturnType<typeof carriedMessages>> {
  const payload = (event.payload || {}) as Record<string, unknown>;
  if (payload.triggerAuthor === 'kernel' || payload.assignedTaskWake === true || payload.boardWake === true) {
    return [];
  }
  const people: ReturnType<typeof carriedMessages> = [];
  for (const message of carriedMessages(event)) {
    const senderId = typeof message.userId === 'string' || typeof message.userId === 'number'
      ? String(message.userId) : '';
    if (/^[a-f0-9]{24}$/i.test(senderId)) {
      // eslint-disable-next-line no-await-in-loop -- a row carries at most nine messages
      const sender = await User.findById(senderId).select('isBot').lean() as { isBot?: boolean } | null;
      if (sender && !sender.isBot) people.push(message);
    }
  }
  return people;
}

/**
 * Posts the unanswered-mention line for an event the requeue cap just retired,
 * for each person waiting on it. Returns whether a line was posted. With
 * `stillPending` (F452) the event stays in the queue, so the line says the
 * agent hasn't answered yet, which stays true if it answers later.
 *
 * Silent for a message when:
 * - the wake came from the kernel (assigned work, a board change) or from an
 *   agent: nobody is waiting on it. A welcome wake is a newcomer's first
 *   message, so a row retired here does get this line, but a native turn that
 *   runs on one and fails posts nothing (personAddressedThisTurn);
 * - it was a comment on a post with no pod: there is no room to tell them in;
 * - it was a comment, and the agent has commented on that post since: that is
 *   where a comment is answered, and no chat row shows it (F474);
 * - the agent has posted since the message where an answer to it would sit:
 *   at top level, in the message's thread, or as a reply to it. It was alive
 *   and may have answered without acknowledging, and a line claiming silence
 *   would then be false. Missing a line is better than a wrong one. A post in
 *   another thread was the agent answering someone else (F237), so it doesn't.
 */
/**
 * Whether the agent has posted in the pod after `since`. A platform line stored
 * under the agent's id (`system`) is not the agent posting, and its wrapper's
 * TOOLS_WAIT_LINE says that the answer is still to come. With `excludeKernel`, a
 * kernel notice stored as text under it (`author_kind = 'kernel'`, e.g. a
 * failed-turn notice) doesn't count either: it answers nobody, so it must not tell
 * the model an earlier turn may have answered. With `answering` (F237), the ids of the
 * messages a row carries, a post in some unrelated thread doesn't count either.
 * An answer sits at top level, replies to one of them, or lands in the thread
 * of one of them: the message's own or the thread it sits in, read from
 * its row, since a payload can leave that out (a welcome wake inside someone's
 * thread). Any carried message counts, because a joined row is answered once,
 * in one of their threads. A post elsewhere was the agent answering someone
 * else. With `repliesOnly` (F873) only a reply to one of them counts: an agent that
 * gets one message at a time answers the others meanwhile, at top level and in the
 * same thread. Postgres only: with no pool there is no answer, and each caller says
 * what that means for it.
 */
export async function agentPostedSince(
  pool: PgPool, agentUserId: unknown, podId: unknown, since: Date,
  { excludeKernel = false, answering = null, repliesOnly = false }: {
    excludeKernel?: boolean;
    answering?: number[] | null;
    repliesOnly?: boolean;
  } = {},
): Promise<boolean> {
  const scoped = Array.isArray(answering);
  const ids = scoped ? answering : [];
  if (repliesOnly && ids.length === 0) return false;
  // One placeholder per id, not `= ANY($4::int[])`: pg-mem matches nothing for
  // an array parameter and says nothing, so its tests would read a false result.
  const list = ids.map((_, index) => `$${index + 4}`).join(', ');
  // Scoped with no usable id still scopes: only a top-level post counts.
  let scopeClause = ids.length
    ? `AND (thread_root_id IS NULL
          OR thread_root_id IN (${list}) OR reply_to_message_id IN (${list})
          OR thread_root_id IN (SELECT asked.thread_root_id FROM messages asked
                                WHERE asked.id IN (${list}) AND asked.thread_root_id IS NOT NULL))`
    : 'AND thread_root_id IS NULL';
  if (repliesOnly) scopeClause = `AND reply_to_message_id IN (${list})`;
  const { rows } = await pool.query(
    `SELECT 1 FROM messages
     WHERE pod_id = $1 AND user_id = $2 AND created_at > $3 AND message_type <> 'system'
     AND content <> $${ids.length + 4}
     ${excludeKernel ? "AND (author_kind IS NULL OR author_kind <> 'kernel')" : ''}
     ${scoped ? scopeClause : ''}
     LIMIT 1`,
    [String(podId), String(agentUserId), since, ...ids, TOOLS_WAIT_LINE],
  );
  return rows.length > 0;
}

// The Postgres row ids among these. An id that isn't one (a Mongo fallback id, or
// a number past a Postgres int, which would make the query throw) is left out, not
// guessed at: its thread can't be matched, so only a top-level post or another
// carried message's thread silences the line. A guard on unexpected input fails
// toward the notice being seen (review-checklist rule 19).
const rowIds = (values: unknown[]): number[] => [...new Set(values
  .filter((value) => /^\d{1,10}$/.test(String(value ?? '')) && Number(value) <= 2147483647)
  .map(Number))];

const carriedIds = (event: RetiredEvent): number[] => rowIds(carriedMessages(event).map((message) => message.messageId));

// For `answering`: every message a retired row carries, and the row's thread.
const answeringIds = (event: RetiredEvent): number[] => rowIds([...carriedIds(event), event.payload?.threadRootId]);

/**
 * F242: the delivered rows whose agent has posted in their pod since their
 * newest message was sent. Ids of the rows to mark; empty without Postgres or
 * when the agent has no user. A failed read throws, and the caller delivers
 * unmarked: a lost turn is worse than a missing mark.
 *
 * `answersOnly` counts only a post where an answer to the row's messages would
 * sit, as `answering` does above (F842).
 */
export async function rowsPostedSince(
  agentName: string, instanceId: string,
  rows: Array<{ _id?: unknown; podId?: unknown; since: Date; payload?: Record<string, unknown> }>,
  { answersOnly = false }: { answersOnly?: boolean } = {},
): Promise<Set<string>> {
  const marked = new Set<string>();
  if (rows.length === 0) return marked;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as { pool: PgPool | null };
  if (!pool) return marked;
  const agent = await User.findOne({
    isBot: true,
    'botMetadata.agentName': AgentIdentityService.resolveAgentType(String(agentName || '')),
    'botMetadata.instanceId': String(instanceId || 'default'),
  }).select('_id').lean() as { _id: unknown } | null;
  if (!agent) return marked;
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- one delivered page, bounded by its limit
    if (await agentPostedSince(pool, agent._id, row.podId, row.since, {
      excludeKernel: true, answering: answersOnly ? answeringIds({ payload: row.payload }) : null,
    })) {
      marked.add(String(row._id));
    }
  }
  return marked;
}

/** Throws when a lookup or the write fails, and returns false when no line is owed. */
export async function noteUnansweredMention(
  event: RetiredEvent,
  { stillPending = false }: { stillPending?: boolean } = {},
): Promise<boolean> {
  const payload = (event.payload || {}) as Record<string, unknown>;
  // A comment on a post with no pod carries some pod of the commenter's.
  const comment = payload.thread as { postPodId?: unknown; postId?: unknown; commentId?: unknown } | null | undefined;
  if (comment && !comment.postPodId) return false;
  const waiting = await messagesFromPeople(event);
  if (waiting.length === 0) return false;

  const agentName = AgentIdentityService.resolveAgentType(String(event.agentName || ''));
  const instanceId = String(event.instanceId || 'default');
  const agent = await User.findOne({
    isBot: true,
    'botMetadata.agentName': agentName,
    'botMetadata.instanceId': instanceId,
  }).select('username profilePicture botMetadata +lastTurn').lean() as {
    _id: unknown; username?: string; profilePicture?: string | null;
    botMetadata?: { displayName?: string; instanceId?: string };
    lastTurn?: (Parameters<typeof turnNeverStarted>[0] & { at?: Date }) | null;
  } | null;
  if (!agent) return false;

  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg') as { pool: PgPool | null };
  if (!pool) return false;
  const podId = String(event.podId || '');
  const told = new Set(event.unansweredToldMessages || []);
  const answering = answeringIds(event);
  const tell = async ({ messageId, since }: (typeof waiting)[number]): Promise<void> => {
    const key = String(messageId ?? since.toISOString());
    if (told.has(key)) return;
    if (comment && await agentCommentedOnPostSince(comment.postId, agent._id, since, comment.commentId)) return;
    // F873: given up because the agent couldn't start. The mark says so of this very
    // row, so only a reply to a message it carries is an answer. The agent's last report
    // can be about another pod's turn, so there any answer counts, as ever.
    const last = agent.lastTurn;
    const itsOwnTurn = !stillPending && Boolean(event.notStartedAt);
    const couldNotStart = itsOwnTurn
      || Boolean(!stillPending && last?.at && new Date(last.at) >= since && turnNeverStarted(last));
    if (!await agentPostedSince(pool, agent._id, podId, since, itsOwnTurn
      ? { answering: carriedIds(event), repliesOnly: true } : { answering })) {
      const beside = {
        messageId: (messageId as string | number | null | undefined) ?? null,
        threadRootId: (payload.threadRootId as string | number | null | undefined) ?? null,
      };
      // An earlier try may have written its line and stopped before the row said so. One
      // key for both lines: the agent's last report can change between two tries.
      const onceKey = `unanswered:${String(event._id)}:${key}`;
      if (couldNotStart) {
        await tellGivenUp({
          agent, agentName, podId, since, beside, onceKey,
        });
      } else {
        await emitUnansweredMentionLine({
          podId,
          actorUserId: String(agent._id),
          actorUsername: agent.username || agentName,
          actorAvatarUrl: agent.profilePicture || null,
          actorIsBot: true,
          agentLabel: AgentIdentityService.resolveAgentDisplayLabel(agent, agentName),
          attempts: Number(event.attempts) || 0,
          ...(stillPending ? { stillPending: true } : {}),
          onceKey,
          ...beside,
        });
      }
      told.add(key);
    }
  };
  for (const message of waiting) {
    try {
      // eslint-disable-next-line no-await-in-loop -- a row carries at most nine messages
      await tell(message);
    } catch (err) {
      throw new UnansweredLineError(err, [...told]);
    }
  }
  return told.size > 0;
}
