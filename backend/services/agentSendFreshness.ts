// A pod-wide read watermark, recorded only after a successful current-tail read.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Cursor = require('../repositories/agentPodReadCursorRepository');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');

type Preview = { id: string; author: string; content: string; createdAt: unknown };
type Hold = { code: 'unseen_messages'; unseenCount: number; messages: Preview[]; message: string } | null;

type ReadStart = { at: Date; revision?: number };
type UnseenOptions = {
  seenThroughMessageId?: unknown; since?: ReadStart; ignoreIds?: string[]; exemptMessageIds?: unknown[]; limit?: number;
};

// A kernel row under the agent's own id is a notice the platform posted for it,
// so it counts as unseen. The one exception is its install intro: that is the
// agent introducing itself, and counting it refused every fresh agent's first
// claim (F140). The marker is server-set at install; an agent cannot set it.
const OWN_INTRO = 'install-intro';
const notOwnIntroSql = (ownParam: string): string => `AND NOT (m.user_id = ${ownParam}
          AND m.author_kind = 'kernel' AND COALESCE(m.payload->>'kind', '') = '${OWN_INTRO}')`;
const ownIntroMongo = (ownId: string) => ({ userId: ownId, authorKind: 'kernel', 'payload.kind': OWN_INTRO });

// How many recent messages the pod context read returns (podContextService's
// RECENT_MESSAGES_READ; a test keeps the two equal). A read marks messages
// read only when it returns every unseen one, so past this backlog the read an
// agent reaches for first can't clear a hold, and the hold names catch-up
// instead (F536).
const CONTEXT_READ_MESSAGES = 12;
const ASKED_BY_NAME = "If you were asked by name, another agent's reply doesn't answer for you "
  + 'unless one answer was all that was asked.';

async function readStart(podId: unknown): Promise<ReadStart> {
  const at = new Date(Date.now() - 1);
  if (pool && process.env.PG_HOST) {
    // Read the committed revision BEFORE fetching the tail. An insert still
    // in flight cannot advance this value until its message is visible too.
    const result = await pool.query(
      'SELECT revision FROM pod_message_revisions WHERE pod_id = $1',
      [String(podId)],
    );
    return { at, revision: Number(result.rows[0]?.revision || 0) };
  }
  const mongo = MongoMessage.db?.db;
  if (!mongo) throw new Error('MongoDB unavailable for freshness read');
  const hello = await mongo.admin().command({ hello: 1 });
  if (!(hello.localTime instanceof Date)) throw new Error('MongoDB did not return a freshness clock');
  return { at: hello.localTime };
}

async function recordRead(
  agentUserId: unknown, podId: unknown, start: ReadStart, observedIds: string[],
): Promise<void> {
  if (!Array.isArray(observedIds)) throw new Error('Read acknowledgement needs returned message IDs');
  const previous = await Cursor.getReadWatermark(agentUserId, podId);
  // The first read also needs evidence: a truncated tail cannot acknowledge
  // older history just because no cursor existed yet.
  if (await omittedMessages(
    agentUserId, podId, previous || { readAt: new Date(0), readRevision: -1 }, start, observedIds,
  )) return;
  await advanceCursor(agentUserId, podId, start);
}

async function advanceCursor(agentUserId: unknown, podId: unknown, start: ReadStart): Promise<void> {
  await Cursor.advanceReadWatermark(agentUserId, podId, {
    readAt: start.at,
    ...(start.revision === undefined ? {} : { readRevision: start.revision }),
  });
}

async function omittedMessages(
  agentUserId: unknown,
  podId: unknown,
  previous: { readAt?: Date; readRevision?: number },
  start: ReadStart,
  observedIds: string[],
  count = false,
): Promise<number> {
  const ownId = String(agentUserId);
  if (pool && process.env.PG_HOST) {
    if (start.revision === undefined) throw new Error('PostgreSQL read revision missing');
    const ids = observedIds.filter((id) => /^\d+$/.test(id)).map(Number);
    const result = await pool.query(`
      SELECT ${count ? 'COUNT(*)::integer AS skipped_count' : '1'} FROM messages m
      WHERE m.pod_id = $1 AND m.freshness_revision > $2 AND m.freshness_revision <= $3
        AND (m.user_id IS DISTINCT FROM $4 OR m.author_kind = 'kernel')
        ${notOwnIntroSql('$4')}
        AND NOT (m.message_type = 'system' AND COALESCE(m.payload->>'kind', '') = 'system-action')
        AND NOT (m.id = ANY($5::int[]))
      ${count ? '' : 'LIMIT 1'}
    `, [String(podId), previous.readRevision ?? -1, start.revision, ownId, ids]);
    return count ? Number(result.rows[0]?.skipped_count || 0) : result.rows.length;
  }
  const observed = observedIds.filter((id) => /^[a-f\d]{24}$/i.test(id));
  const query = {
    podId,
    $nor: [{ messageType: 'system', 'payload.kind': 'system-action' }, ownIntroMongo(ownId)],
    _id: { $nin: observed },
    $and: [
      { $or: [{ userId: { $ne: ownId } }, { authorKind: 'kernel' }] },
      { $or: [
        { freshnessCommittedAt: { $gte: previous.readAt || new Date(0), $lte: start.at } },
        {
          freshnessPending: { $exists: false },
          freshnessCommittedAt: { $exists: false },
          createdAt: { $gt: previous.readAt || new Date(0), $lte: start.at },
        },
      ] },
    ],
  };
  return count ? MongoMessage.countDocuments(query) : Number(Boolean(await MongoMessage.exists(query)));
}

// Only the explicit catch-up endpoint may acknowledge omitted history. Its
// snapshot precedes the tail fetch, so later commits remain send-time holds.
async function recordCatchUp(
  agentUserId: unknown, podId: unknown, start: ReadStart, observedIds: string[],
): Promise<{ skippedCount: number }> {
  const previous = await Cursor.getReadWatermark(agentUserId, podId);
  const skippedCount = await omittedMessages(
    agentUserId, podId, previous || { readAt: new Date(0), readRevision: -1 }, start, observedIds, true,
  );
  await advanceCursor(agentUserId, podId, start);
  return { skippedCount };
}

// A delivered event names the message that woke the agent. That message is the
// one the reply answers, so it is treated as seen: only messages after it hold.
// Without this, an inline webhook reply always counts its own trigger as unseen.
//
// `exemptMessageIds` (F490) drops exactly those ids and nothing else: the CAP
// post route passes the message a delivered event named, when the post answers
// it. Unlike `seenThroughMessageId` it never marks older unread messages seen.
// A hosted turn keeps no cursor: `since` is the point its own turn has read to,
// and `ignoreIds` are the turn's own posts (a kernel card is stored under the
// agent, so it would otherwise count as unseen). Both id lists are dropped the
// same way.
async function unseenMessages(
  agentUserId: unknown, podId: unknown, {
    seenThroughMessageId = null, since, ignoreIds = [], exemptMessageIds = [], limit = 3,
  }: UnseenOptions = {},
): Promise<Hold> {
  const cursor = since
    ? { readAt: since.at, readRevision: since.revision }
    : await Cursor.getReadWatermark(agentUserId, podId);
  const after = cursor?.readAt || new Date(0);
  const afterRevision = cursor?.readRevision ?? -1;
  const ownId = String(agentUserId);
  const shown = Math.max(1, Math.floor(limit));
  const dropped = [...ignoreIds, ...exemptMessageIds].map(String);
  let unseenCount: number;
  let messages: Preview[];

  if (pool && process.env.PG_HOST) {
    const seenPgId = /^\d+$/.test(String(seenThroughMessageId ?? '')) ? Number(seenThroughMessageId) : null;
    const result = await pool.query(`
        SELECT m.id, m.content, m.created_at, COALESCE(u.username, 'Unknown') AS author,
          COUNT(*) OVER ()::integer AS unseen_count
        FROM messages m LEFT JOIN users u ON u._id = m.user_id
        WHERE m.pod_id = $1 AND m.freshness_revision > $2
          AND (m.user_id IS DISTINCT FROM $3 OR m.author_kind = 'kernel')
          ${notOwnIntroSql('$3')}
          AND NOT (m.message_type = 'system' AND COALESCE(m.payload->>'kind', '') = 'system-action')
          AND ($4::integer IS NULL OR m.id > $4)
          AND NOT (m.id = ANY($5::int[]))
        ORDER BY m.freshness_revision DESC, m.id DESC LIMIT $6
      `, [String(podId), afterRevision, ownId, seenPgId,
        dropped.filter((id) => /^\d+$/.test(id)).map(Number), shown]);
    unseenCount = Number(result.rows[0]?.unseen_count || 0);
    messages = result.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      author: String(row.author),
      content: String(row.content || '').slice(0, 500),
      createdAt: row.created_at,
    }));
  } else {
    const seenMongoId = /^[a-f\d]{24}$/i.test(String(seenThroughMessageId ?? '')) ? String(seenThroughMessageId) : null;
    const ignored = dropped.filter((id) => /^[a-f\d]{24}$/i.test(id));
    ({ unseenCount, messages } = await unseenFromMongo(podId, ownId, after, seenMongoId, ignored, shown));
  }

  if (!unseenCount) return null;
  const countSentence = unseenCount === 1
    ? 'There is 1 unseen message.'
    : `There are ${unseenCount} unseen messages.`;
  const message = unseenCount > CONTEXT_READ_MESSAGES
    ? `${countSentence} That didn't go through. A read marks messages read only when it returns every one of them, `
      + `and the pod context read returns only the newest ${CONTEXT_READ_MESSAGES}. To clear this many, catch up: `
      + `POST /api/agents/runtime/pods/${String(podId)}/catch-up with confirmSkipHistory:true returns the newest `
      + 'messages and marks the older ones read. Then try again if it still fits, or call again with '
      + 'continueAnyway:true to send '
      + "this one anyway. continueAnyway doesn't mark these messages read, so your later sends are held until you "
      + `catch up. ${ASKED_BY_NAME}`
    : `${countSentence} That didn't go through. Read the conversation and try again if it still fits, or call again `
      + "with continueAnyway:true to send this one anyway. continueAnyway doesn't mark these messages read, so your "
      + `later sends are held until you read the conversation. ${ASKED_BY_NAME}`;
  return {
    code: 'unseen_messages',
    unseenCount,
    messages,
    message,
  };
}

async function unseenFromMongo(
  podId: unknown, ownId: string, after: Date, seenMongoId: string | null, ignored: string[] = [], shown = 3,
): Promise<{ unseenCount: number; messages: Preview[] }> {
  const idFilter = {
    ...(seenMongoId ? { $gt: seenMongoId } : {}),
    ...(ignored.length ? { $nin: ignored } : {}),
  };
  const query = {
    podId,
    ...(Object.keys(idFilter).length ? { _id: idFilter } : {}),
    $nor: [{ messageType: 'system', 'payload.kind': 'system-action' }, ownIntroMongo(ownId)],
    $and: [
      { $or: [{ userId: { $ne: ownId } }, { authorKind: 'kernel' }] },
      { $or: [
        { freshnessPending: true },
        // Server clocks are millisecond-granular; equality is a hold, not an
        // acknowledgement of a message that may have committed later.
        { freshnessCommittedAt: { $gte: after } },
        // Rows written before this marker existed retain the old date rule.
        { freshnessPending: { $exists: false }, freshnessCommittedAt: { $exists: false }, createdAt: { $gt: after } },
      ] },
    ],
  };
  const [unseenCount, rows] = await Promise.all([
    MongoMessage.countDocuments(query),
    MongoMessage.find(query)
      .sort({ freshnessPending: -1, freshnessCommittedAt: -1, createdAt: -1, _id: -1 }).limit(shown)
      .populate('userId', 'username').lean(),
  ]);
  return {
    unseenCount,
    messages: rows.map((row: Record<string, any>) => ({
      id: String(row._id),
      author: row.userId?.username || 'Unknown',
      content: String(row.content || '').slice(0, 500),
      createdAt: row.createdAt,
    })),
  };
}

// F490: which messages a post answers that woke this agent. The post names a
// thread root and/or a reply target. A delivered event answers to them when it
// carried one of those ids as its own message or a joined one, or when its
// mention sat inside the named thread: an agent woken in thread R answers with
// threadRootId R, and the mention it got is a reply under R, never R itself.
// The ids returned are the messages that event carried, nothing more. Only an
// event for this agent, this instance and this pod counts, and only one handed
// to the agent: delivered, or acked after. A digest row is left out, since the
// agent may have seen it only as a count. A forged id, a pending event or
// another agent's event names nothing.
// An exempt id is dropped whatever its revision, so an edit to the trigger
// after delivery no longer holds the reply; the agent already answered it.
type Carried = { messageId?: unknown; threadRootId?: unknown };
// A joined message whose text didn't fit was named, not shown, so it isn't read yet.
type CarriedPayload = Carried & { coalesced?: Array<Carried & { textLeftOut?: boolean }> };
async function deliveredTriggerIds({
  agentName, instanceId, podId, candidateIds,
}: { agentName: string; instanceId?: string | null; podId: unknown; candidateIds: unknown[] }): Promise<string[]> {
  const ids = Array.from(new Set(candidateIds.filter((id) => id !== null && id !== undefined && String(id) !== '')
    .map(String)));
  if (!ids.length) return [];
  // A thread root is stored as the producer had it, string or number.
  const roots = [...ids, ...ids.filter((id) => /^\d+$/.test(id)).map(Number)];
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const AgentEvent = require('../models/AgentEvent');
  const rows = await AgentEvent.find({
    agentName: String(agentName).toLowerCase(),
    instanceId: instanceId || 'default',
    podId,
    status: { $in: ['delivered', 'acked'] },
    deliveryMode: { $ne: 'digest' },
    $or: [
      { 'payload.messageId': { $in: ids } },
      { 'payload.coalesced.messageId': { $in: ids } },
      { 'payload.threadRootId': { $in: roots } },
      { 'payload.coalesced.threadRootId': { $in: roots } },
    ],
  }).select('payload.messageId payload.threadRootId payload.coalesced.messageId payload.coalesced.threadRootId '
    + 'payload.coalesced.textLeftOut').lean();
  const named = new Set<string>();
  for (const row of rows as Array<{ payload?: CarriedPayload }>) {
    // A joined message is where the row's own is, unless it says its own place:
    // held wakes go out as one from anywhere in the pod (heldWakeService).
    const shown = (row.payload?.coalesced || []).filter((entry) => !entry?.textLeftOut);
    const carried = [row.payload, ...shown].filter((entry) => entry?.messageId != null);
    for (const entry of carried) {
      const root = entry?.threadRootId === undefined ? row.payload?.threadRootId : entry.threadRootId;
      const id = String(entry?.messageId);
      if (ids.includes(id) || (root != null && ids.includes(String(root)))) named.add(id);
    }
  }
  return [...named];
}

module.exports = {
  readStart, recordRead, recordCatchUp, unseenMessages, deliveredTriggerIds, CONTEXT_READ_MESSAGES,
};
export {};
