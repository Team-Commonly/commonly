/**
 * Pod memory keeps a copy of each chat recap (PodAssetService.createChatSummaryAsset),
 * and agents search it long after the recap itself is cleaned up. A copy goes when
 * a message it may quote is deleted or edited, so nothing said there outlives it.
 */
import { unchangedSince, usesPostgres } from './messagesUnchanged';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Summary = require('../models/Summary');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { dropFromIndex } = require('./vectorSearchService');

/** The most messages one read of a pod gives an agent. */
export const MESSAGES_PER_READ = 50;
const HOUR_MS = 60 * 60 * 1000;

/** What marks a chat recap's copy in pod memory. A recap of posts quotes no message. */
export const CHAT_COPY = { type: 'summary', sourceType: 'chat-summary', 'metadata.summaryType': { $ne: 'posts' } };

// Every copy saved since this rule began has `read`, null when it isn't known what
// was read. The ones from before have none and stay: only the script takes them,
// after somebody has seen their number (scripts/clear-old-pod-memory).
const COPY_UNDER_RULE = { ...CHAT_COPY, 'metadata.read': { $exists: true } };

const RECAP_AGENT = 'commonly-bot';

/** What a recap was written from: its first and last message, and when the first read began. */
export interface RecapRead { from: Date | null; to: Date | null; ids: string[]; at: Date }
type Agent = { agentName: string; instanceId?: string | null };
type Copy = {
  _id: unknown;
  createdAt: Date;
  metadata?: { read: { from: Date | null; to: Date | null } | null; timeRange?: { start?: Date; end?: Date } | null };
};

// The bot reads, saves its recap and only then acks, so a run that is still going
// has its request open. A request that timed out waits as pending again.
const REQUEST = 'summary.request';
const OPEN = ['pending', 'delivered'];
const openRequests = ({ agentName, instanceId }: Agent, podId: unknown) => ({
  agentName, instanceId: instanceId || 'default', podId, type: REQUEST, status: { $in: OPEN },
});

/** True for a request another run finished, or that gave up, while its first run still writes. */
export const isOverRecapRequest = (event: { type?: string; status?: string } | null): boolean => (
  event?.type === REQUEST && !OPEN.includes(String(event.status))
);

/**
 * Notes for the recap bot which messages the server just gave it. A read doesn't
 * say which request it is for, so each open one of the pod gets the note. That
 * can only take a recap too many.
 */
export async function noteRecapRead(
  agent: Agent, podId: unknown, messages: Array<Record<string, unknown>>, at: Date,
): Promise<void> {
  if (agent?.agentName !== RECAP_AGENT || !messages.length) return;
  const times = messages.map((message) => new Date(message.createdAt as Date)).sort((a, b) => +a - +b);
  await AgentEvent.updateMany(
    openRequests(agent, podId),
    {
      $min: { 'recapRead.from': times[0], 'recapRead.at': at },
      $max: { 'recapRead.to': times[times.length - 1] },
      $addToSet: { 'recapRead.ids': { $each: messages.map((message) => String(message.id || message._id)) } },
    },
    { timestamps: false },
  );
}

/** Everything the bot was given for the recap it is saving, or null when nothing was noted. */
export async function recapRead(agent: Agent, podId: unknown): Promise<RecapRead | null> {
  if (agent?.agentName !== RECAP_AGENT) return null;
  const events: Array<{ recapRead: { from: Date; to: Date; ids: string[]; at: Date } }> = await AgentEvent.find({
    ...openRequests(agent, podId), 'recapRead.at': { $ne: null },
  }).select('recapRead').lean();
  if (!events.length) return null;
  const reads = events.map((event) => event.recapRead);
  return {
    from: new Date(Math.min(...reads.map((read) => +read.from))),
    to: new Date(Math.max(...reads.map((read) => +read.to))),
    ids: [...new Set(reads.flatMap((read) => read.ids))],
    at: new Date(Math.min(...reads.map((read) => +read.at))),
  };
}

/** Deletes the pod memory that matches, and its text in the pod's search index. */
export async function removePodMemory(match: Record<string, unknown>): Promise<number> {
  const rows: Array<{ _id: unknown; podId: unknown }> = await PodAsset.find(match).select('podId').lean();
  if (!rows.length) return 0;
  const listed = { _id: { $in: rows.map((row) => row._id) } };
  // It has to match still: a skill keeps its id when a person imports their own over it.
  const { deletedCount } = await PodAsset.deleteMany({ $and: [match, listed] });
  const left: Array<{ _id: unknown }> = deletedCount === rows.length ? [] : await PodAsset.find(listed).select('_id').lean();
  const kept = new Set(left.map((row) => String(row._id)));
  await dropFromIndex(rows
    .map((row) => ({ podId: row.podId, assetId: String(row._id) }))
    .filter(({ assetId }) => !kept.has(assetId)));
  return deletedCount;
}

export const removeRecapCopies = (match: Record<string, unknown>): Promise<number> => (
  removePodMemory({ ...match, ...COPY_UNDER_RULE })
);

/**
 * Call it after the recap and its copy are saved. A message deleted or edited
 * while the model was writing had no copy to take along yet, so both go here.
 * True when they did. When it can't tell, they go: the next run writes new ones.
 */
export async function forgetStaleRecap(
  podId: unknown, summary: { _id?: unknown }, read: RecapRead | null,
): Promise<boolean> {
  if (!read?.ids.length) return false;
  const unchanged = await unchangedSince(read.ids, read.at).catch(() => []);
  if (unchanged.length === read.ids.length) return false;
  await Summary.deleteOne({ _id: summary._id });
  await removeRecapCopies({ podId, 'sourceRef.summaryId': summary._id });
  return true;
}

// When the messages still there were posted: all of them between the first and
// the last one lost, and MESSAGES_PER_READ after that. Postgres counts finer than
// a Date does, so an edited message would otherwise come after its own time.
const postedAround = async (podId: string, first: number, last: number): Promise<number[]> => {
  const [after, until] = [new Date(first + 1), new Date(last + 1)];
  if (!usesPostgres()) {
    const times = (createdAt: Record<string, Date>) => (
      MongoMessage.find({ podId, createdAt }).sort({ createdAt: 1 }).select('createdAt').lean()
    );
    const rows: Array<{ createdAt: Date }> = (await Promise.all([
      times({ $gte: after, $lt: until }), times({ $gte: until }).limit(MESSAGES_PER_READ),
    ])).flat();
    return rows.map((row) => +row.createdAt);
  }
  const { rows } = await pool.query(
    `(SELECT created_at FROM messages WHERE pod_id = $1 AND created_at >= $2 AND created_at < $3)
     UNION ALL
     (SELECT created_at FROM messages WHERE pod_id = $1 AND created_at >= $3 ORDER BY created_at LIMIT $4)`,
    [podId, after, until, MESSAGES_PER_READ],
  );
  return rows.map((row: { created_at: Date }) => +row.created_at);
};

/** How many of these sorted times are at or before `moment`. */
const countUntil = (times: number[], moment: number): number => {
  let [low, high] = [0, times.length];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle] <= moment) low = middle + 1; else high = middle;
  }
  return low;
};

/**
 * Messages posted at these times were deleted or edited: the copies that may
 * quote one of them go.
 *
 * A copy that knows what it was written from goes when a message falls in that
 * span. Another one doesn't know, and its own time window says an hour whatever
 * was read. It may quote a message that was among the last MESSAGES_PER_READ
 * when it ended, or was posted in its last hour. Messages deleted earlier make
 * that count smaller, which only takes more copies. So does a count that fails.
 */
export async function dropRecapCopies(podId: unknown, messageTimes: Date[]): Promise<void> {
  const lost = messageTimes.map(Number).sort((a, b) => a - b);
  const first = new Date(lost[0]);
  const copies: Copy[] = await PodAsset
    .find({
      podId,
      ...COPY_UNDER_RULE,
      // What a copy read is timed by the messages' own clock, when it was saved by this server's.
      $or: [{ 'metadata.read.to': { $gte: first } }, { 'metadata.read': null, createdAt: { $gte: first } }],
    })
    .select('createdAt metadata.read metadata.timeRange').lean();
  const posted = copies.every(({ metadata }) => metadata?.read) ? [] : await postedAround(
    String(podId), lost[0], lost[lost.length - 1],
  ).then((others) => [...lost, ...others].sort((a, b) => a - b), (error: Error) => {
    console.warn('[recap-copies] messages not counted for pod=%s: %s', String(podId), error?.message);
    return null;
  });

  const mayQuoteOne = ({ createdAt, metadata }: Copy): boolean => {
    const read = metadata?.read;
    const saved = Number(createdAt);
    // The newest one it can have seen. An older one is less likely to be in it.
    const message = lost[countUntil(lost, read ? Number(read.to) : saved) - 1];
    if (message === undefined) return false;
    if (read) return message >= Number(read.from);
    const end = Math.min(Number(metadata?.timeRange?.end) || saved, saved);
    const start = Math.min(Number(metadata?.timeRange?.start) || end, end - HOUR_MS);
    return message >= start || !posted
      || countUntil(posted, end) - countUntil(posted, message) < MESSAGES_PER_READ;
  };
  const going = copies.filter(mayQuoteOne).map((copy) => copy._id);
  if (going.length) await removeRecapCopies({ _id: { $in: going } });
}
