import { DELETED_ACTION, DELETED_CONTENT } from '../../services/deletedMessage';
import { resolvePgMessageId } from '../../services/pgMessageId';
import { replyExcerpt } from '../../utils/replyExcerpt';
interface PgPool {
  query: (sql: string, params?: unknown[]) => Promise<{
    rows: Record<string, unknown>[];
    rowCount?: number;
  }>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../../config/db-pg') as { pool: PgPool };

// A deleted message's place (services/deletedMessage) takes no edit, no card update and no second delete.
const IS_DELETED = `message_type = 'system' AND COALESCE(payload->>'action', '') = '${DELETED_ACTION}'`;

interface MessageRow {
  id: string;
  pod_id: string;
  user_id: string;
  content: string;
  message_type: string;
  author_kind?: 'kernel' | null;
  // The optional message contract (services/messageContract.ts). NULL
  // unless an agent post carried them; same visibility as `content`.
  summary?: string | null;
  kind?: string | null;
  // A BYO agent's self-reported receipt (services/byoReceipt.ts).
  receipt?: unknown;
  // ADR-020 D3: structured component payload (approval cards). JSONB; null
  // for ordinary messages.
  payload?: unknown;
  // F740 (migration 0035): the agent each @handle reached when the message was
  // sent. JSONB; null on older rows and on a message that reached no agent.
  mention_targets?: MentionTarget[] | null;
  reply_to_message_id?: string;
  thread_root_id?: string | number | null;
  // TASK-313 part 2: the Mongo id this row was reconciled from. Clients keep
  // holding that id, so it is what they see as `id`.
  legacy_mongo_id?: string | null;
  created_at: unknown;
  updated_at?: unknown;
  username?: string;
  profile_picture?: string;
  is_bot?: boolean;
  reply_msg_id?: string;
  reply_content?: string;
  reply_action?: string | null;
  reply_user_id?: string;
  reply_username?: string;
  reply_message_type?: string;
}

export interface MentionTarget {
  handle: string;
  agentName: string;
  instanceId: string;
  label: string;
}

interface FormattedMessage extends MessageRow {
  _id: string;
  // The PG row id. Reaction rows are keyed by it, so enrichment reads this
  // field, never `id`, which is the client-facing id.
  pgId: string;
  text: string;
  messageType: string;
  createdAt: unknown;
  userId: { _id: string; username: string; profilePicture?: string; isBot?: boolean } | string;
  replyTo: {
    id: string; content: string; username: string; userId: string; messageType?: string; deleted?: true;
  } | null;
}

interface ActivityHintResult {
  count: number;
  lastAt: unknown;
  /**
   * True when the query FAILED and `count: 0` is therefore not a measurement.
   * Without this the caller cannot tell a Postgres outage from a quiet pod —
   * they return byte-identical values, and the quiet-pod reading is shipped
   * into every agent's heartbeat prompt (schedulerService.buildHeartbeatActivityHint).
   */
  unavailable?: boolean;
}

interface PodActivityEntry {
  podId: string;
  lastAt: unknown;
}

// F655 (migration 0030): an agent's message stores whose agent it is and the
// person whose message started its run. They are person ids, so no read or
// write of this model hands them back: every returned row and the formatter
// go through this, and a serializer built on the model cannot send them.
const ACTOR_COLUMNS = ['owner_user_id', 'on_behalf_of_user_id'] as const;
function withoutActor<T>(row: T): T {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...(row as Record<string, unknown>) };
  ACTOR_COLUMNS.forEach((column) => { delete copy[column]; });
  return copy as T;
}

const USER_ID = /^[a-f\d]{24}$/i;
/** The largest id a Postgres serial column holds: comparing it with a larger one is an error. */
const MAX_ROW_ID = 2147483647;
const actorId = (value: unknown): string | null => (
  typeof value === 'string' && USER_ID.test(value) ? value : null
);

export interface MessageActor {
  ownerUserId?: string | null;
  onBehalfOfUserId?: string | null;
}

function formatMessage(raw: MessageRow): FormattedMessage {
  const msg = withoutActor(raw);
  const pgId = msg.id ? msg.id.toString() : '';
  // A reconciled row answers to the Mongo id its clients already hold.
  const messageId = msg.legacy_mongo_id || pgId;
  const userId = msg.user_id || '';
  return {
    ...msg,
    _id: messageId,
    id: messageId,
    pgId,
    content: msg.content || '',
    text: msg.content || '',
    messageType: msg.message_type || 'text',
    createdAt: msg.created_at,
    user_id: userId,
    userId: msg.username
      ? {
        _id: userId,
        username: msg.username || 'Unknown User',
        profilePicture: msg.profile_picture,
        // The SELECT has fetched u.is_bot since the beginning; this mapper was
        // dropping it, so the frontend could never tell an agent's message
        // from a human's without a second lookup. Needed by the avatar tier
        // split (humans get faces, agents get robots).
        isBot: msg.is_bot === true,
      }
      : userId,
    replyTo: msg.reply_msg_id
      ? {
          id: msg.reply_msg_id.toString(),
          // F734: cut at a word, with an ellipsis, never inside a file marker.
          content: replyExcerpt(msg.reply_content || ''),
          username: msg.reply_username || 'Unknown',
          userId: msg.reply_user_id || '',
          // A system parent is the platform's, whoever it is stored under (F434).
          ...(msg.reply_message_type ? { messageType: msg.reply_message_type } : {}),
          ...(msg.reply_action === DELETED_ACTION ? { deleted: true as const } : {}),
        }
      : null,
  };
}

class Message {
  static async create(
    podId: string,
    userId: string,
    content: string,
    messageType = 'text',
    replyToMessageId: string | null = null,
    payload: unknown = null,
    // Already RESOLVED and validated by services/threadRootResolver — this
    // model does not decide precedence. When null the SQL derives from the
    // reply edge, which is the pre-existing behaviour and what the backfill
    // and explicit replies rely on.
    resolvedThreadRootId: number | null = null,
    // The message the posting run is answering (agentAnswerService), handed to
    // the attention writer and never stored: not a column, not a reply edge.
    answeringMessageId: string | null = null,
    authorKind: 'kernel' | null = null,
    // Already normalized by services/messageContract.ts. Columns are
    // written only when a value is present, so a post without them runs the
    // same INSERT as before.
    contract: { summary?: string | null; kind?: string | null; receipt?: unknown } | null = null,
    // F212: this reply stays top-level. agentAnswerService decides; here it
    // skips the derivation below and marks the row for reRootOrphanedChains.
    topLevelAnswer = false,
    // F578: the person a first-contact greeting is for, handed to the
    // attention writer like answeringMessageId and never stored.
    greetedUserId: string | null = null,
    // F655: whose agent posted this and the person whose message woke it.
    // Derived by services/messageActorService from server state (the
    // installation, the claimed wake message), not from request fields;
    // written only when a value is present, and never returned.
    actor: MessageActor | null = null,
  ): Promise<MessageRow> {
    if (replyToMessageId != null && replyToMessageId !== '') {
      const resolvedReply = await Message.resolveId(replyToMessageId);
      if (!resolvedReply) {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const { ThreadRootError } = require('../../services/threadRootResolver');
        throw new ThreadRootError('reply_target_unavailable', 'the message being replied to is not in this pod');
      }
      replyToMessageId = resolvedReply;
    }
    // Ids and a length only, here and in the catch below: the log is kept apart
    // from the pod, so what people write must not reach it.
    const logged = {
      podId, userId, messageType, contentLength: String(content ?? '').length,
    };
    console.log('Creating message:', logged);
    // Threading (W-T, TASK-029). The root is DERIVED from the reply edge on
    // write and stored, never walked on read: `reply_to_message_id` carries no
    // index (schema.sql indexes pod_id and created_at only), so resolving a
    // root per read is a sequential scan per level of the chain.
    //
    // One level of derivation is enough for any depth. A reply to a root takes
    // that root's id; a reply to a reply inherits the root the parent already
    // stored. Measured on the live instance before this shipped: 227 reply
    // edges, max chain depth 7, and every one of those deeper links resolves
    // by this same inheritance because the parent was written first.
    //
    // COALESCE(parent.thread_root_id, parent.id) is the whole rule — a parent
    // that is itself a root has NULL there and contributes its own id.
    //
    // Deliberately NOT derived from anything but the reply edge: thread_root_id
    // must never acquire addressing semantics (see schema.sql).
    //
    // TWO SHAPES since @ux-lead's 56879 amendment. An ordinary in-thread post
    // carries NO reply edge — the composer sends thread_root_id explicitly, so
    // joining a thread never pings the root's author. Explicit replies and the
    // backfill still derive. `COALESCE($8, <derivation>)` is that precedence in
    // one line: explicit wins, derivation fills. Reconciling the two (and
    // rejecting a mismatch) happens in services/threadRootResolver, before
    // this runs — a model that silently picked a winner would hide a caller's
    // contradictory belief about which thread a message is in.
    //
    // The `::int` casts are explicit on purpose. Postgres infers them fine
    // either way, but without them the scalar subquery is typed as an array by
    // pg-mem — which is what lets this exact query be exercised at the unit
    // tier instead of only against a real server. A cast that costs nothing in
    // production and buys a fast test everywhere is worth writing down.
    const contractColumns: string[] = [];
    const contractValues: unknown[] = [];
    if (contract?.summary) { contractColumns.push('summary'); contractValues.push(contract.summary); }
    if (contract?.kind) { contractColumns.push('kind'); contractValues.push(contract.kind); }
    if (contract?.receipt) { contractColumns.push('receipt'); contractValues.push(JSON.stringify(contract.receipt)); }
    const ownerUserId = actorId(actor?.ownerUserId);
    const onBehalfOfUserId = actorId(actor?.onBehalfOfUserId);
    if (ownerUserId) { contractColumns.push('owner_user_id'); contractValues.push(ownerUserId); }
    if (onBehalfOfUserId) { contractColumns.push('on_behalf_of_user_id'); contractValues.push(onBehalfOfUserId); }
    const extraColumns = contractColumns.map((column) => `, ${column}`).join('')
      + (topLevelAnswer ? ', top_level_answer' : '');
    // JSONB needs its cast: in an INSERT … SELECT list an untyped parameter
    // is text to pg-mem, which then refuses it for a jsonb column.
    const extraParams = contractColumns
      .map((column, index) => `, $${9 + index}${column === 'receipt' ? '::jsonb' : ''}`).join('')
      + (topLevelAnswer ? ', TRUE' : '');
    const query = `
      INSERT INTO messages (
        pod_id, user_id, content, message_type, author_kind, reply_to_message_id, payload, thread_root_id${extraColumns}
      )
      SELECT $1, $2, $3, $4, $5, $6::int, $7,
             ${topLevelAnswer ? 'NULL' : `COALESCE(
               $8::int,
               (SELECT COALESCE(parent.thread_root_id, parent.id)
                  FROM messages parent
                 WHERE parent.id = $6::int)
             )`}::int${extraParams}
       WHERE ($6::int IS NULL
              OR $1::varchar IN (SELECT target.pod_id FROM messages target WHERE target.id = $6::int))
         AND ($8::int IS NULL
              OR $1::varchar IN (SELECT named.pod_id FROM messages named WHERE named.id = $8::int))
      RETURNING *
    `;
    try {
      const result = await (pool as PgPool).query(query, [
        podId, userId, content || '', messageType, authorKind,
        replyToMessageId || null,
        payload == null ? null : JSON.stringify(payload),
        resolvedThreadRootId ?? null,
        ...contractValues,
      ]);
      // No row: the reply target or the named root is not in this pod
      // (services/threadRootResolver). Callers check first; this is the
      // backstop for a path that does not, and for a message deleted in between.
      if (!result.rows[0]) {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const { ThreadRootError } = require('../../services/threadRootResolver');
        throw new ThreadRootError('reply_target_unavailable', 'the message being replied to is not in this pod');
      }
      const row = result.rows[0] as unknown as MessageRow;
      // The INSERT has committed. Nothing below may reject back to the caller:
      // the controller's Mongo fallback would then write a second copy of a
      // message that is already in Postgres (TASK-313). Each step is best
      // effort and logged, the same way the post-write read is.
      try {
        await (pool as PgPool).query(
          'UPDATE pods SET updated_at = CURRENT_TIMESTAMP WHERE id = $1',
          [podId],
        );
      } catch (touchErr) {
        console.warn('[Message.create] pod touch failed after insert:', (touchErr as Error).message);
      }
      try {
        // eslint-disable-next-line global-require
        const {
          recordMentionedUsers,
          resolveMentionAttentionForReply,
        } = require('../../services/attentionItemService');
        await recordMentionedUsers({
          ...row, podId, userId, content, threadRootId: resolvedThreadRootId, answeringMessageId, greetedUserId,
        });
        await resolveMentionAttentionForReply({
          podId,
          recipientUserId: userId,
          repliedAt: row.created_at,
          threadRootId: row.thread_root_id,
          replyToMessageId: row.reply_to_message_id,
        });
      } catch (attentionErr) {
        console.warn('[Message.create] attention bookkeeping failed after insert:', (attentionErr as Error).message);
      }
      return withoutActor(row);
    } catch (error) {
      const e = error as { message?: string };
      console.error('SQL Error in Message.create:', e.message);
      console.error('Message not saved:', logged);
      throw error;
    }
  }

  static async findByPodId(
    podId: string,
    limit = 50,
    before: string | null = null,
    // Scope the read to one thread: rows whose thread_root_id matches, PLUS
    // the root row itself (a root carries NULL, not its own id — see the
    // derivation in create()). This is what makes agent-side thread reads
    // cheaper than paging the whole pod (TASK-052's cue depends on it).
    threadRootId: string | null = null,
    options: { excludeSystemActions?: boolean } = {},
  ): Promise<FormattedMessage[]> {
    // Defense-in-depth clamp at the data layer: callers should pass a bounded
    // limit, but a stray unbounded value must never turn into a million-row
    // SELECT streamed into Node memory.
    const safeLimit = Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 50));
    limit = safeLimit;
    try {
      let query = `
        SELECT
          m.id, m.legacy_mongo_id, m.pod_id, m.user_id, m.content, m.message_type, m.author_kind, m.payload,
          m.summary, m.kind, m.receipt, m.mention_targets,
          m.reply_to_message_id,
          -- MUST be selected. Late columns are easy to miss in an explicit
          -- projection, and this one is read by the wake path.
          m.thread_root_id,
          m.created_at, m.updated_at,
          u._id as user_db_id, u.username, u.profile_picture, u.is_bot,
          rm.id as reply_msg_id, rm.content as reply_content,
          rm.user_id as reply_user_id, rm.message_type as reply_message_type,
          CASE WHEN rm.message_type = 'system' THEN rm.payload->>'action' END as reply_action,
          ru.username as reply_username
        FROM messages m
        LEFT JOIN users u ON m.user_id = u._id
        LEFT JOIN messages rm ON m.reply_to_message_id = rm.id AND rm.pod_id = m.pod_id
        LEFT JOIN users ru ON rm.user_id = ru._id
        WHERE m.pod_id = $1
      `;
      const queryParams: unknown[] = [podId];
      if (options.excludeSystemActions) {
        query += " AND NOT (m.message_type = 'system' AND COALESCE(m.payload->>'kind', '') = 'system-action')";
      }
      if (before) {
        query += ' AND m.created_at < $2';
        queryParams.push(before);
      }
      if (threadRootId) {
        const p = queryParams.length + 1;
        query += ` AND (m.thread_root_id = $${p}::int OR m.id = $${p}::int)`;
        queryParams.push(threadRootId);
      }
      query += ` ORDER BY m.created_at DESC LIMIT $${queryParams.length + 1}`;
      queryParams.push(limit);

      const result = await (pool as PgPool).query(query, queryParams);
      const rows = (result.rows as unknown as MessageRow[]).slice().reverse();
      return rows.map(formatMessage);
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findByPodId:', e.message);
      throw error;
    }
  }

  /**
   * Maps a message id a client sent to the PG row id. A numeric id is already
   * one. A 24-hex id is a Mongo id: it resolves only if the reconciler moved
   * that message. Returns null for anything else, including a Mongo id that
   * was never moved, which is the caller's to look up in Mongo.
   */
  static async resolveId(id: string | number): Promise<string | null> {
    return resolvePgMessageId(id);
  }

  /**
   * F655: who wrote one message, and in which pod, for the actor lookup on an
   * agent's reply. Numeric PG ids only; anything else is nobody.
   */
  static async findAuthor(id: string | number): Promise<{ userId: string; podId: string } | null> {
    if (!/^\d{1,10}$/.test(String(id))) return null;
    const result = await (pool as PgPool).query(
      'SELECT user_id, pod_id FROM messages WHERE id = $1',
      [Number(id)],
    );
    const row = result.rows[0] as { user_id?: unknown; pod_id?: unknown } | undefined;
    if (!row?.user_id) return null;
    return { userId: String(row.user_id), podId: String(row.pod_id || '') };
  }

  static async findById(id: string): Promise<FormattedMessage | null> {
    const pgId = await Message.resolveId(id);
    if (!pgId) return null;
    try {
      const query = `
        SELECT
          m.id, m.legacy_mongo_id, m.pod_id, m.user_id, m.content, m.message_type, m.author_kind, m.payload,
          m.summary, m.kind, m.receipt, m.mention_targets,
          m.reply_to_message_id,
          -- MUST be selected. The controller prefers THIS row over create()'s
          -- RETURNING * (message = populated || created) and hands it to
          -- enqueueMentions, so a column absent from this projection is a
          -- column the wake path cannot see. Ambient thread scoping read
          -- undefined for every message until this line existed — while its
          -- own tests passed, because they build the message object directly
          -- and never travel this path.
          m.thread_root_id,
          m.created_at, m.updated_at,
          u._id as user_db_id, u.username, u.profile_picture, u.is_bot,
          rm.id as reply_msg_id, rm.content as reply_content,
          rm.user_id as reply_user_id, rm.message_type as reply_message_type,
          CASE WHEN rm.message_type = 'system' THEN rm.payload->>'action' END as reply_action,
          ru.username as reply_username
        FROM messages m
        LEFT JOIN users u ON m.user_id = u._id
        LEFT JOIN messages rm ON m.reply_to_message_id = rm.id AND rm.pod_id = m.pod_id
        LEFT JOIN users ru ON rm.user_id = ru._id
        WHERE m.id = $1
      `;
      const result = await (pool as PgPool).query(query, [pgId]);
      if (result.rows.length === 0) return null;
      return formatMessage(result.rows[0] as unknown as MessageRow);
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findById:', e.message);
      throw error;
    }
  }

  /**
   * Which of these messages are no longer in this pod, each with the row in its
   * place if one stays. An id no message can have is left out.
   */
  static async deletedAmong(
    podId: string, ids: string[],
  ): Promise<Array<{ messageId: string; message: FormattedMessage | null }>> {
    const numeric = ids.filter((id) => /^\d{1,10}$/.test(id) && Number(id) <= MAX_ROW_ID);
    const legacy = ids.filter((id) => USER_ID.test(id));
    if (!numeric.length && !legacy.length) return [];
    const { rows } = await (pool as PgPool).query(
      `SELECT id, legacy_mongo_id, (${IS_DELETED}) AS deleted FROM messages
       WHERE pod_id = $1 AND (id = ANY($2::int[]) OR legacy_mongo_id = ANY($3::text[]))`,
      [podId, numeric, legacy],
    );
    const found = new Map(rows.flatMap((row) => [[String(row.id), row], [String(row.legacy_mongo_id), row]]));
    return Promise.all([...new Set([...numeric, ...legacy])]
      .filter((id) => found.get(id)?.deleted !== false)
      .map(async (id) => ({ messageId: id, message: found.has(id) ? await Message.findById(id) : null })));
  }

  // The attention sweep needs an existence check, not a bounded page of
  // messages. Keep that fact at the message store so an old mention can be
  // resolved without reconstructing a pod's history in application memory.
  static async hasReplyByUserAfter(
    podId: string,
    userId: string,
    after: Date,
    target: { messageId: string; threadRootId?: string | null },
  ): Promise<boolean> {
    const result = await (pool as PgPool).query(
      `SELECT 1 FROM messages WHERE pod_id = $1 AND user_id = $2 AND created_at > $3
       AND (reply_to_message_id = $4::int OR thread_root_id = $5::int) LIMIT 1`,
      [podId, userId, after, target.messageId, target.threadRootId || null],
    );
    return result.rows.length > 0;
  }

  // The top-level message just before `beforeId` in a pod, for adjacency
  // addressing (ADR-018 D6.4): a person's unaddressed message that directly
  // follows an agent's answers that agent. Thread replies are not adjacent to
  // the room, so only top-level rows count, on either side.
  //
  // `since` bounds the read to the rule's own window, and the answer is the
  // same with or without it: a previous message older than the window
  // disqualifies the rule, and so does every message before it. What the bound
  // buys is the quiet pod. Without it the planner walks messages_pkey backwards
  // from `beforeId`, which is free when this pod spoke recently but reads other
  // pods' rows until it finds one of this pod's otherwise (measured on Postgres
  // 16, 150k rows: 48.6 ms and 2,965 buffers, against 0.09 ms with the bound;
  // the bound costs about 0.12 ms on a busy pod). sprint-review on #2359.
  static async findPreviousTopLevel(
    podId: string,
    beforeId: string,
    since: Date,
  ): Promise<{ id: number; user_id: string; created_at: Date; message_type: string; content: string } | null> {
    const result = await (pool as PgPool).query(
      `SELECT id, user_id, created_at, message_type, content FROM messages
       WHERE pod_id = $1 AND id < $2::int AND thread_root_id IS NULL AND created_at > $3
       ORDER BY id DESC LIMIT 1`,
      [podId, beforeId, since],
    );
    return (result.rows[0] as { id: number; user_id: string; created_at: Date; message_type: string; content: string } | undefined) || null;
  }

  /**
   * The top-level messages just before `beforeId`, newest first: who a person
   * was last talking to (F842, unnamedListenerService). Bounded in rows and in
   * time, for the reason above.
   */
  static async recentTopLevelBefore(
    podId: string,
    beforeId: string,
    since: Date,
    limit: number,
  ): Promise<Array<{ id: number; user_id: string; message_type: string; content: string }>> {
    const result = await (pool as PgPool).query(
      `SELECT id, user_id, message_type, content FROM messages
       WHERE pod_id = $1 AND id < $2::int AND thread_root_id IS NULL AND created_at > $3
       ORDER BY id DESC LIMIT $4`,
      [podId, beforeId, since, limit],
    );
    return result.rows as Array<{ id: number; user_id: string; message_type: string; content: string }>;
  }

  // Has this user ever said anything in this pod? The Activity day-zero card's
  // "Say something to it" step closes on the caller's own act (#1648, ux-lead
  // 67071): a seat's install intro or heartbeat is not the human speaking, so
  // the seat's last message cannot answer this. Existence check, like above.
  static async hasMessageByUserInPod(podId: unknown, userId: unknown): Promise<boolean> {
    if (!podId || !userId) return false;
    const result = await (pool as PgPool).query(
      `SELECT 1 FROM messages WHERE pod_id = $1 AND user_id = $2 AND message_type != 'system' LIMIT 1`,
      [(podId as { toString(): string }).toString(), (userId as { toString(): string }).toString()],
    );
    return result.rows.length > 0;
  }

  /**
   * What one author posted in a pod since `since`, newest first: content only,
   * system rows excluded, at most `limit` rows. The handoff cue
   * (agentMentionService) reads it to ask whether an agent recently
   * @mentioned another, in which case a mention back is an answer rather
   * than a new handoff.
   */
  static async recentContentByAuthor(podId: unknown, userId: unknown, since: Date, limit = 20): Promise<string[]> {
    if (!podId || !userId) return [];
    const result = await (pool as PgPool).query(
      `SELECT content FROM messages
       WHERE pod_id = $1 AND user_id = $2 AND created_at > $3 AND message_type != 'system'
       ORDER BY id DESC LIMIT $4`,
      [(podId as { toString(): string }).toString(), (userId as { toString(): string }).toString(), since, limit],
    );
    return (result.rows as Array<{ content?: unknown }>).map((row) => String(row.content || ''));
  }

  /**
   * Recent words by one person across pods, for their first greeting language.
   * Newest by created_at, not id: the TASK-503 history copy gives old rows high ids.
   * created_at is nullable, and DESC puts NULL first, so an undated row sorts last.
   */
  static async recentContentByUser(userId: unknown, limit = 10): Promise<string[]> {
    if (!userId) return [];
    const result = await (pool as PgPool).query(
      `SELECT content FROM messages
       WHERE user_id = $1 AND message_type = 'text' AND content <> ''
       ORDER BY created_at DESC NULLS LAST, id DESC LIMIT $2`,
      [String(userId), limit],
    );
    return (result.rows as Array<{ content?: unknown }>).map((row) => String(row.content || ''));
  }

  // An edit clears the summary: it described the old content, and a
  // stale summary would keep text the edit removed visible beside the new one.
  static async update(id: string, content: string): Promise<MessageRow | undefined> {
    const pgId = await Message.resolveId(id);
    if (!pgId) return undefined;
    const query = `
      UPDATE messages
      SET content = $1, summary = NULL, receipt = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND NOT (${IS_DELETED})
      RETURNING *
    `;
    const result = await (pool as PgPool).query(query, [content, pgId]);
    const edited = withoutActor(result.rows[0] as unknown as MessageRow | undefined);
    // F819: a recap that read the old text must not keep it.
    // eslint-disable-next-line global-require
    const { dropRecapsCovering } = require('../../services/summaryRetention');
    await dropRecapsCovering(edited?.pod_id, edited?.created_at);
    if (edited) {
      // eslint-disable-next-line global-require
      const { updateMessageExcerpts } = require('../../services/attentionItemService');
      await updateMessageExcerpts([edited.id, edited.legacy_mongo_id], edited.content);
      // eslint-disable-next-line global-require
      const { updateDecisionAnswer } = require('../../services/decisionAnswerText');
      await updateDecisionAnswer([edited.id, edited.legacy_mongo_id], edited.content);
    }
    return edited;
  }

  /**
   * F740: records the agent each @handle reached, once. The first send is what
   * a chip names, so a later call never rewrites it (the `IS NULL` guard). An
   * empty list writes nothing. True when it wrote; false for an unknown id, a
   * row that already has targets, or nothing to write. An edit keeps them: a
   * handle still in the text still names the agent it reached.
   */
  static async setMentionTargets(id: string, targets: MentionTarget[]): Promise<boolean> {
    if (!pool || !Array.isArray(targets) || targets.length === 0) return false;
    const pgId = await Message.resolveId(id);
    if (!pgId) return false;
    const result = await (pool as PgPool).query(
      'UPDATE messages SET mention_targets = $1::jsonb WHERE id = $2 AND mention_targets IS NULL',
      [JSON.stringify(targets), pgId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ADR-020 D3: card status transitions rewrite the message's payload so
  // every client (and late loaders) see the authoritative card face.
  static async updatePayload(id: string, payload: unknown): Promise<MessageRow | undefined> {
    const pgId = await Message.resolveId(id);
    if (!pgId) return undefined;
    const query = `
      UPDATE messages
      SET payload = $1, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND NOT (${IS_DELETED})
      RETURNING *
    `;
    const result = await (pool as PgPool).query(query, [
      payload == null ? null : JSON.stringify(payload), pgId,
    ]);
    return withoutActor(result.rows[0] as unknown as MessageRow | undefined);
  }

  /**
   * Delete one message. The words go first, in one write that also names the
   * row as deleted (services/deletedMessage). Then the row goes, unless another
   * message replies to it: the thread keeps its place. Whatever stops the second
   * step, the words are gone. A reply that lands during it stays, without a parent.
   */
  static async delete(id: string): Promise<MessageRow | undefined> {
    const pgId = await Message.resolveId(id);
    if (!pgId) return undefined;
    const query = `
      UPDATE messages
      SET content = $2, message_type = 'system', payload = $3::jsonb, author_kind = NULL,
          summary = NULL, kind = NULL, receipt = NULL, mention_targets = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND NOT (${IS_DELETED})
      RETURNING *
    `;
    const result = await (pool as PgPool).query(query, [
      pgId, DELETED_CONTENT, JSON.stringify({ kind: 'system-action', action: DELETED_ACTION }),
    ]);
    const deleted = withoutActor(result.rows[0] as unknown as MessageRow | undefined);
    if (deleted) await Message.removeDeleted(pgId);
    // eslint-disable-next-line global-require
    const { dropRecapsCovering } = require('../../services/summaryRetention');
    await dropRecapsCovering(deleted?.pod_id, deleted?.created_at);
    // eslint-disable-next-line global-require
    const { dropMessageExcerpts } = require('../../services/attentionItemService');
    await dropMessageExcerpts([pgId, deleted?.legacy_mongo_id]);
    // eslint-disable-next-line global-require
    const { dropDecisionAnswer } = require('../../services/decisionAnswerText');
    await dropDecisionAnswer([pgId, deleted?.legacy_mongo_id]);
    return deleted;
  }

  private static async removeDeleted(pgId: string): Promise<void> {
    try {
      const { rows } = await (pool as PgPool).query(
        `DELETE FROM messages
          WHERE id = $1
            AND id NOT IN (SELECT reply_to_message_id FROM messages WHERE reply_to_message_id = $1)
            AND id NOT IN (SELECT thread_root_id FROM messages WHERE thread_root_id = $1)
          RETURNING id`,
        [pgId],
      );
      if (rows.length === 0) {
        await (pool as PgPool).query('DELETE FROM message_reactions WHERE message_id = $1', [pgId]);
      }
    } catch (error) {
      console.warn('[Message.delete] a deleted message keeps its place:', (error as Error).message);
    }
  }

  static async deleteByPodId(podId: string): Promise<MessageRow[]> {
    const query = `DELETE FROM messages WHERE pod_id = $1 RETURNING *`;
    const result = await (pool as PgPool).query(query, [podId]);
    const rows = (result.rows as unknown as MessageRow[]).map(withoutActor);
    // eslint-disable-next-line global-require
    const { dropMessageExcerpts } = require('../../services/attentionItemService');
    await dropMessageExcerpts(rows.flatMap((row) => [row.id, row.legacy_mongo_id]));
    return rows;
  }

  /**
   * Bulk-delete messages older than `days` days. Used by the retention cron
   * (pgRetentionService) to enforce the 30-day message retention window on
   * the PostgreSQL chat store.
   *
   * Pods named in PG_RETENTION_EXEMPT_POD_IDS (comma-separated) are skipped,
   * except for messages by `expiringAuthorIds`: people outside the team, whose
   * window is the same everywhere (pgRetentionService.resolveExpiringAuthorIds).
   * The exemption exists because the delete used to be unconditional and, on
   * 2026-08-05, was discovered to have silently emptied the public showcase
   * pod the landing page points at — the room the product uses to prove
   * itself was erased by the product's own retention policy, and nothing
   * anywhere said so. A showroom, or any publicly-linked pod, must not be on
   * a rolling 30-day self-destruct.
   *
   * An env list rather than a pod flag, deliberately: it names specific
   * operator-owned pods and cannot drift into a paid tier. Retention is the
   * same on every plan.
   */
  /**
   * Re-root chains an ancestor's deletion orphaned (TASK-043).
   *
   * `thread_root_id` is ON DELETE SET NULL, which is right for the row being
   * pointed at and wrong for everything below it. Delete root R from
   * R <- C <- G and Postgres nulls BOTH pointers:
   *
   *   C : reply_to -> NULL (its own FK), thread_root_id -> NULL   correct — C
   *       is now a root, and a root's thread_root_id is NULL by design.
   *   G : reply_to = C (ALIVE), thread_root_id -> NULL            WRONG — G's
   *       root should now be C, and nothing sets it.
   *
   * G then matches `reply_to_message_id IS NOT NULL AND thread_root_id IS NULL`
   * permanently: it is not a dangling edge (its parent is alive), so the
   * `reply_to_message_id` FK cannot help, and no write path revisits it.
   * @sprint-review found it (57204) and the distinction from the dangling-edge
   * case is the part that makes it easy to mis-close.
   *
   * The data is recoverable because the CHAIN is intact — only the pointer was
   * cleared. So this is derivation-on-write applied repeatedly: the same
   * COALESCE-of-parent expression `create` uses, run against parents that
   * already know their own root. Each pass fixes one level, so a chain of
   * depth d converges in d passes.
   *
   * (Deliberately not quoting that expression verbatim here. It appears twice
   * in this file — once in create's comment, once in its SQL — and
   * threadRootDerivation.pgmem.test.js pins the count at two, because a
   * first-match text mutation must land on the comment and not the SQL. A
   * third copy silently changes which one a probe hits. My own guard caught
   * this edit, which is the guard working.)
   *
   * Iterative rather than a recursive CTE ON PURPOSE. The backfill uses
   * `WITH RECURSIVE` and pg-mem cannot run it, which pushes its only coverage
   * to tier 1. This form is plain SQL, so the repair and its regression test
   * run at the unit tier — which is where a retention bug should be provable,
   * since reproducing it needs a DELETE and not a fixture.
   *
   * A row marked `top_level_answer` (F212, and a system line beside a top-level
   * message) has the same shape as an orphan: a live parent, no root. It is
   * top-level on purpose, so this skips it.
   *
   * `maxPasses` caps the passes that write. `converged` is false when orphans
   * were still there after the last of them.
   */
  static async reRootOrphanedChains(
    maxPasses = 32,
  ): Promise<{ reRooted: number; passes: number; converged: boolean }> {
    let reRooted = 0;
    for (let passes = 1; ; passes += 1) {
      // Read the level, then write it by id. `UPDATE ... FROM` with a
      // self-join is the natural single statement and pg-mem cannot run it
      // ("Unknown alias"), which would push this repair's only coverage to
      // tier 1 — the same trap the recursive CTE in the backfill fell into.
      // A JOINed SELECT plus keyed UPDATEs runs on both, and the population
      // is bounded by one delete's orphans.
      //
      // Only from a parent that KNOWS its root: either it is itself a root
      // (reply_to IS NULL) or it has been rooted already. Without that guard a
      // pass could copy one NULL onto another and report progress forever.
      // eslint-disable-next-line no-await-in-loop
      const { rows } = await (pool as PgPool).query(
        `SELECT m.id AS id, COALESCE(p.thread_root_id, p.id) AS root
           FROM messages m
           JOIN messages p ON m.reply_to_message_id = p.id
          WHERE m.thread_root_id IS NULL
            AND m.top_level_answer IS NOT TRUE
            AND (p.reply_to_message_id IS NULL OR p.thread_root_id IS NOT NULL)`,
      );
      if (rows.length === 0) return { reRooted, passes, converged: true };
      // This read only checked what the last write left behind.
      if (passes > maxPasses) return { reRooted, passes: maxPasses, converged: false };
      for (const r of rows as Array<{ id: number; root: number }>) {
        // eslint-disable-next-line no-await-in-loop
        await (pool as PgPool).query(
          'UPDATE messages SET thread_root_id = $2::int WHERE id = $1::int',
          [r.id, r.root],
        );
      }
      reRooted += rows.length;
    }
  }

  /**
   * Pods an operator exempts from the retention delete, from
   * PG_RETENTION_EXEMPT_POD_IDS. The backfill reads the same list, so a row the
   * delete would keep is never skipped as expired.
   */
  static retentionExemptPodIds(env: NodeJS.ProcessEnv = process.env): string[] {
    return String(env.PG_RETENTION_EXEMPT_POD_IDS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  /**
   * Delete what is older than `days`. An open run request ends with its card
   * (F371), so those are closed first; a card whose request couldn't be closed
   * stays for the next run. Requests that old whose card is already gone end
   * after the delete. Every step reads one cutoff, taken once, so a card can't
   * age into the delete after the close looked.
   */
  static async deleteOlderThan(
    days: number,
    expiringAuthorIds: string[] = [],
  ): Promise<{ deleted: number; reRooted: number | null }> {
    if (!Number.isFinite(days) || days <= 0) {
      return { deleted: 0, reRooted: 0 };
    }
    const exempt = [...new Set(Message.retentionExemptPodIds())];
    const { rows: [{ cutoff }] } = await (pool as PgPool).query(
      'SELECT NOW() - $1::interval AS cutoff', [`${Math.trunc(days)} days`],
    );
    const params: unknown[] = [cutoff];
    let keep = '';
    if (exempt.length > 0) {
      params.push(exempt);
      // An id in a request can be stored in capitals, as it was typed. The list
      // is lowercase, so both sides have to be.
      keep = ' AND lower(pod_id) != ALL($2)';
      if (expiringAuthorIds.length > 0) {
        params.push(expiringAuthorIds);
        keep = ' AND (lower(pod_id) != ALL($2) OR user_id = ANY($3))';
      }
    }
    const expiring = `created_at < $1::timestamptz${keep}`;
    const { rows: cards } = await (pool as PgPool).query(
      `SELECT id, payload->>'approvalId' AS approval_id FROM messages
        WHERE ${expiring} AND message_type = 'card' AND payload->>'actionType' = 'run_request'`,
      params,
    );
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { endRunRequestsWithCards, endRunRequestsWithoutCards } = require('../../services/approvalActionService');
    const unclosed: string[] = cards.length > 0 ? await endRunRequestsWithCards(cards) : [];
    const spare = unclosed.length > 0
      ? ` AND id NOT IN (${unclosed.map((_, i) => `$${params.length + i + 1}::int`).join(', ')})` : '';
    const query = `DELETE FROM messages WHERE ${expiring}${spare} RETURNING id, legacy_mongo_id, pod_id, created_at`;
    const result = await (pool as PgPool).query(query, [...params, ...unclosed]);
    await endRunRequestsWithoutCards(cutoff);
    const deleted = typeof result.rowCount === 'number'
      ? result.rowCount
      : (Array.isArray(result.rows) ? result.rows.length : 0);
    // eslint-disable-next-line global-require
    const { dropMessageExcerpts } = require('../../services/attentionItemService');
    await dropMessageExcerpts((result.rows || []).flatMap((row) => [row.id, row.legacy_mongo_id]), { aged: true });

    // F819: once per pod, with when each message it lost was posted.
    const lost = new Map<string, Date[]>();
    ((result.rows || []) as unknown as Array<{ pod_id: string; created_at: Date }>).forEach((row) => {
      const times = lost.get(row.pod_id);
      if (times) times.push(row.created_at); else lost.set(row.pod_id, [row.created_at]);
    });
    // eslint-disable-next-line global-require
    const { dropRecapsCovering } = require('../../services/summaryRetention');
    for (const [podId, times] of lost) {
      // eslint-disable-next-line no-await-in-loop
      await dropRecapsCovering(podId, times);
    }

    // Repair before returning. Deleting a thread root orphans everything below
    // it (see reRootOrphanedChains), and the caller has no way to know it
    // happened — the delete reports rows removed, not rows corrupted. Doing it
    // here rather than in the retention cron means every caller of this method
    // gets it, including a future one written by someone who never read
    // TASK-043.
    let reRooted: number | null = 0;
    if (deleted > 0) {
      try {
        const repair = await Message.reRootOrphanedChains();
        reRooted = repair.reRooted;
        // Logged even at zero, so a missing line means the repair never ran.
        console.log(
          `[pg-retention] re-rooted ${repair.reRooted} orphaned reply row(s) `
          + `in ${repair.passes} pass(es) after deleting ${deleted}`,
        );
        if (!repair.converged) {
          console.warn(
            `[pg-retention] re-root stopped after ${repair.passes} pass(es) with orphaned reply rows left; `
            + 'the next delete continues from there',
          );
        }
      } catch (err) {
        // Never fail the delete for a repair. The rows are already gone; a
        // failed re-root leaves an over-expand, which the reader treats as
        // unknown and renders expanded — noisy and non-destructive. Throwing
        // here would make retention look broken for a cosmetic consequence.
        console.warn('[pg-retention] re-root after delete failed:', (err as Error).message);
        // The delete happened; retaining a zero here would make the ledger
        // claim the repair executed and found nothing. Preserve that unknown.
        reRooted = null;
      }
    }
    return { deleted, reRooted };
  }

  /**
   * Counts and a last-seen stamp for the heartbeat's pod-selection pass.
   *
   * Metadata ONLY, and deliberately so. This used to run a second query — the
   * three most recent messages, joined to `users` for a username — because
   * 089d0058 shipped them into `activityHint.recentMessages` for the model to
   * read. 8608060d removed that field 23 minutes later ("agents fetch chat
   * messages themselves via commonly_get_messages"), but removed it only from
   * the CONSUMER. The producer kept running the join, per pod, per heartbeat
   * tick, for five months, and nothing in the repo ever read the result.
   *
   * Found by @sprint-review (57711) auditing this query for a MISSING column
   * (`thread_root_id`). The right answer was that adding one would have been
   * adding a field to dead code. Worth remembering when a projection looks
   * incomplete: check that it has a reader before deciding what it owes them.
   */
  static async findActivityHint(podId: unknown, since: unknown): Promise<ActivityHintResult> {
    const podIdStr = (podId as { toString(): string } | undefined)?.toString();
    if (!podIdStr) return { count: 0, lastAt: null };
    try {
      const statsResult = await (pool as PgPool).query(
        `SELECT COUNT(*) AS count, MAX(created_at) AS last_at
           FROM messages
          WHERE pod_id = $1 AND created_at >= $2 AND message_type != 'system'`,
        [podIdStr, since],
      );
      const stats = (statsResult.rows[0] || {}) as { count?: string; last_at?: unknown };
      return {
        count: parseInt(String(stats.count || 0), 10),
        lastAt: stats.last_at || null,
      };
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findActivityHint:', e.message);
      return { count: 0, lastAt: null, unavailable: true };
    }
  }

  // What other people wrote in these pods after `since` (F503: the daily
  // digest's teammate lines), one row per pod and author: how many messages,
  // when the last one was, and its words. Grouped, never a capped list of
  // rows, so a busy pod or a chatty agent can't push a quiet teammate out or
  // make the count untrue. The caller drops agents; this read only drops the
  // reader's own words, system rows and empty ones. Throws, like the read
  // below, so the digest can tell "nobody wrote" from "could not read".
  static async findByOthersSince(
    podIds: string[],
    excludeUserId: string,
    since: Date,
  ): Promise<Array<{ podId: string; userId: string; messageId: string; content: string; count: number; lastAt: unknown }>> {
    // No Postgres configured (PG_HOST unset) means no chat messages to read,
    // not a failed read: the digest saves its empty day instead of retrying.
    if (!podIds.length || !pool) return [];
    const where = `pod_id = ANY($1) AND user_id <> $2 AND created_at > $3
          AND message_type != 'system' AND content <> ''`;
    const counts = await (pool as PgPool).query(
      `SELECT pod_id, user_id, COUNT(*) AS n, MAX(created_at) AS last_at
         FROM messages WHERE ${where}
        GROUP BY pod_id, user_id`,
      [podIds, excludeUserId, since],
    );
    if (!counts.rows.length) return [];
    const latest = await (pool as PgPool).query(
      `SELECT DISTINCT ON (pod_id, user_id) pod_id, user_id, id, legacy_mongo_id, content
         FROM messages WHERE ${where}
        ORDER BY pod_id, user_id, created_at DESC NULLS LAST, id DESC`,
      [podIds, excludeUserId, since],
    );
    type Latest = { pod_id: string; user_id: string; id: unknown; legacy_mongo_id?: string | null; content: string };
    const newest = new Map((latest.rows as Latest[]).map((r) => [`${r.pod_id}:${r.user_id}`, {
      messageId: String(r.legacy_mongo_id || r.id), content: String(r.content || ''),
    }]));
    return (counts.rows as Array<{ pod_id: string; user_id: string; n: string | number; last_at: unknown }>).map((r) => ({
      podId: String(r.pod_id),
      userId: String(r.user_id),
      ...(newest.get(`${r.pod_id}:${r.user_id}`) || { messageId: '', content: '' }),
      count: parseInt(String(r.n), 10),
      lastAt: r.last_at,
    }));
  }

  // Everyone who posted in the pod after `since`, however many messages that
  // was. Throws, so a caller can tell "nobody" from "could not read".
  static async findAuthorIdsSince(podId: unknown, since: Date): Promise<string[]> {
    const result = await (pool as PgPool).query(
      `SELECT DISTINCT user_id
         FROM messages
        WHERE pod_id = $1 AND created_at > $2 AND message_type != 'system'`,
      [String(podId), since],
    );
    return (result.rows as Array<{ user_id: string }>).map((r) => String(r.user_id));
  }

  // What people wrote in the pod since this user's own last post there: when
  // that was (null if never), how many messages, and the newest `limit` of them,
  // oldest first. An agent's posts, system lines and empty rows aren't counted.
  // One statement, so the three agree, and the start is compared as stored: a
  // JS Date would cut its microseconds. Throws.
  static async findFromPeopleSinceOwnPost(
    podId: unknown,
    ownUserId: unknown,
    limit: number,
  ): Promise<{ since: Date | null; total: number; messages: FormattedMessage[] }> {
    const result = await (pool as PgPool).query(
      `SELECT own.last_at, found.*
         FROM (SELECT MAX(created_at) AS last_at
                 FROM messages
                WHERE pod_id = $1 AND user_id = $2 AND message_type != 'system') own
         LEFT JOIN LATERAL (
           SELECT m.id, m.legacy_mongo_id, m.pod_id, m.user_id, m.content, m.message_type, m.payload,
                  m.created_at, u.username, u.is_bot, COUNT(*) OVER () AS total
             FROM messages m
             JOIN users u ON m.user_id = u._id
            WHERE m.pod_id = $1 AND (own.last_at IS NULL OR m.created_at > own.last_at)
              AND m.message_type != 'system' AND u.is_bot IS NOT TRUE AND m.content <> ''
            ORDER BY m.created_at DESC, m.id DESC
            LIMIT $3
         ) found ON TRUE
        ORDER BY found.created_at DESC, found.id DESC`,
      [String(podId), String(ownUserId), limit],
    );
    type Row = MessageRow & { last_at: Date | string | null; total: string | number | null };
    const rows = result.rows as unknown as Row[];
    const since = rows[0]?.last_at;
    // With nothing found there is still one row, holding only the start.
    const found = rows.filter((row) => row.id !== null);
    return {
      since: since ? new Date(since) : null,
      total: Number(found[0]?.total || 0),
      messages: found.reverse().map(formatMessage),
    };
  }

  static async findMostRecentPodActivity(
    podIds: unknown[],
    since: unknown,
  ): Promise<PodActivityEntry[]> {
    if (!podIds || !podIds.length) return [];
    try {
      const podIdStrs = podIds.map((id) => (id as { toString(): string } | undefined)?.toString()).filter(Boolean);
      if (!podIdStrs.length) return [];
      const result = await (pool as PgPool).query(
        `SELECT pod_id, MAX(created_at) AS last_at
         FROM messages
         WHERE pod_id = ANY($1) AND created_at >= $2 AND message_type != 'system'
         GROUP BY pod_id
         ORDER BY last_at DESC`,
        [podIdStrs, since],
      );
      return (result.rows as Array<{ pod_id: string; last_at: unknown }>).map((r) => ({
        podId: r.pod_id,
        lastAt: r.last_at,
      }));
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findMostRecentPodActivity:', e.message);
      return [];
    }
  }

  // One row per user: each given user's most-recent non-system message in ONE
  // pod. Powers the Your Team featured card's line 2 (last-message snippet) —
  // the inverse shape of findLastMessageByUserPerPod below.
  static async findLastMessagePerUserInPod(
    podId: unknown,
    userIds: unknown[],
  ): Promise<Array<{ userId: string; content: string; createdAt: unknown }>> {
    if (!podId || !userIds || !userIds.length) return [];
    try {
      const pid = (podId as { toString(): string }).toString();
      const userIdStrs = userIds.map((id) => (id as { toString(): string } | undefined)?.toString()).filter(Boolean);
      if (!userIdStrs.length) return [];
      const result = await (pool as PgPool).query(
        `SELECT DISTINCT ON (user_id) user_id, content, created_at
         FROM messages
         WHERE pod_id = $1 AND user_id = ANY($2) AND message_type != 'system'
         ORDER BY user_id, created_at DESC`,
        [pid, userIdStrs],
      );
      return (result.rows as Array<{ user_id: string; content: string; created_at: unknown }>).map((r) => ({
        userId: r.user_id,
        content: r.content,
        createdAt: r.created_at,
      }));
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findLastMessagePerUserInPod:', e.message);
      return [];
    }
  }

  // One row per pod: the given user's most-recent non-system message in each pod.
  // Powers the agent-profile "pods" list (their last message + when, per pod).
  static async findLastMessageByUserPerPod(
    userId: unknown,
    podIds: unknown[],
  ): Promise<Array<{ podId: string; content: string; createdAt: unknown }>> {
    if (!userId || !podIds || !podIds.length) return [];
    try {
      const uid = (userId as { toString(): string }).toString();
      const podIdStrs = podIds.map((id) => (id as { toString(): string } | undefined)?.toString()).filter(Boolean);
      if (!podIdStrs.length) return [];
      const result = await (pool as PgPool).query(
        `SELECT DISTINCT ON (pod_id) pod_id, content, created_at
         FROM messages
         WHERE user_id = $1 AND pod_id = ANY($2) AND message_type != 'system'
         ORDER BY pod_id, created_at DESC`,
        [uid, podIdStrs],
      );
      return (result.rows as Array<{ pod_id: string; content: string; created_at: unknown }>).map((r) => ({
        podId: r.pod_id,
        content: r.content,
        createdAt: r.created_at,
      }));
    } catch (error) {
      const e = error as { message?: string };
      console.error('Error in findLastMessageByUserPerPod:', e.message);
      return [];
    }
  }
}

export default Message;
export { Message, MessageRow };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
