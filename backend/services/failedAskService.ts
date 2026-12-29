import { senderIdsOf, askerOf } from './accountUseStamp';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const Task = require('../models/Task');

/**
 * F853: an agent's message or task started a hosted run, and the run failed
 * for good. A person is answered in the pod (tellAddressedPerson); an agent
 * that asked would wait for an answer that never comes. So it is told once, by
 * a line on the next event that starts it anyway. Nothing here wakes anyone.
 * If the ask was for a task, the task gets one line as well.
 *
 * What it is told is worked out at delivery and never stored in its event. The
 * mark is on the failed event: `failedFor`, one entry per agent that asked.
 */
type Row = Record<string, any>;
type Seat = { agentName: string; instanceId: string };
type Delivered = {
  _id?: unknown; agentName?: string; instanceId?: string; type?: string; deliveryMode?: string; payload?: Row;
};

// Older than this and the line would puzzle more than it helps.
const STILL_NEWS_MS = 7 * 24 * 60 * 60 * 1000;
const LINES = 10;

const seatOf = (agentName: unknown, instanceId: unknown): Seat => ({
  agentName: String(agentName || '').toLowerCase(), instanceId: String(instanceId || 'default'),
});
const same = (a: Seat, b: Seat): boolean => a.agentName === b.agentName && a.instanceId === b.instanceId;

const nameOf = async (seat: Seat): Promise<string> => {
  const bot = await User.findOne({
    isBot: true, 'botMetadata.agentName': seat.agentName, 'botMetadata.instanceId': seat.instanceId,
  }).select('username isBot botMetadata').lean();
  return bot ? resolveAgentDisplayLabel(bot, seat.agentName) : seat.agentName;
};

const findTask = (event: Row): Promise<Row | null> | null => {
  const taskId = event.payload?.taskId || event.payload?.leaseWarningTaskId;
  if (typeof taskId !== 'string' || !taskId) return null;
  return Task.findOne({ podId: event.podId, taskId }).select('createdByUserId updates').slice('updates', -1).lean();
};

/** The agents whose words or task started this run. A person who moved an agent's task started it themselves. */
const askers = async (event: Row, task: Row | null, failed: Seat): Promise<Seat[]> => {
  const ids = senderIdsOf(event).filter(Boolean) as string[];
  if (!ids.length && task?.createdByUserId && event.payload?.dmKind !== 'user-agent') ids.push(task.createdByUserId);
  const bots: Row[] = ids.length
    ? await User.find({ _id: { $in: ids }, isBot: true }).select('botMetadata').lean() : [];
  const asked = askerOf(event);
  const seats = [
    ...bots.filter((bot) => bot.botMetadata?.agentName)
      .map((bot) => seatOf(bot.botMetadata.agentName, bot.botMetadata.instanceId)),
    ...(asked ? [seatOf(asked.agentName, asked.instanceId)] : []),
  ];
  return seats.filter((seat, i) => !same(seat, failed) && seats.findIndex((one) => same(one, seat)) === i);
};

/** Call once the failed event is terminal. Never throws: the failure itself is already recorded. */
export async function noteFailedAsk(event: Row | null): Promise<void> {
  if (!event?._id) return;
  try {
    const failed = seatOf(event.agentName, event.instanceId);
    const task = await findTask(event);
    const seats = await askers(event, task, failed);
    if (seats.length) {
      await AgentEvent.updateOne(
        { _id: event._id, failedFor: { $exists: false } },
        { $set: { failedFor: seats.map((seat) => ({ ...seat, open: true })) } },
        { timestamps: false },
      );
    }
    if (task) {
      const text = `${await nameOf(failed)} tried to work on this, and its run failed. It won't try again on its own.`;
      // An agent that fails on one task again and again leaves one line, not many.
      if (task.updates?.[0]?.text !== text) {
        await Task.updateOne({ _id: task._id }, {
          $push: {
            updates: {
              text, author: 'system', authorId: null, createdAt: new Date(),
            },
          },
        }, { timestamps: false });
      }
    }
  } catch (error) {
    console.warn('[failed-ask] could not be noted:', (error as Error).message);
  }
}

const lineFor = async (rows: Row[]): Promise<string> => {
  const lines = await Promise.all(rows.map(async (row) => {
    const at = new Date(row.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    const about = row.payload?.taskId ? ` about ${row.payload.taskId}` : '';
    return `${await nameOf(seatOf(row.agentName, row.instanceId))} couldn't answer you${about} (${at} UTC)`;
  }));
  return `[${lines.join('. ')}. The run failed, and it won't be tried again on its own, so don't wait for that answer.]`;
};

/**
 * What each of these events leaves with: the first that starts its agent also
 * says which of the agent's own asks failed. An ask is told in one event. If
 * that event ends without having run, the next one tells it.
 */
export async function withFailedAsks(
  events: Delivered[], payloads: Array<Row | undefined>,
): Promise<Array<Row | undefined>> {
  const carriers = new Map<string, number>();
  events.forEach((event, i) => {
    if (!event._id || event.deliveryMode === 'digest' || typeof payloads[i]?.content !== 'string') return;
    const { agentName, instanceId } = seatOf(event.agentName, event.instanceId);
    const key = JSON.stringify([agentName, instanceId]);
    if (agentName && !carriers.has(key)) carriers.set(key, i);
  });
  const out = [...payloads];
  for (const [key, i] of carriers) {
    try {
      const [agentName, instanceId] = JSON.parse(key) as [string, string];
      const mine = { $elemMatch: { agentName, instanceId, open: true } };
      // eslint-disable-next-line no-await-in-loop -- one agent per poll
      const rows: Row[] = await AgentEvent.find({
        failedFor: mine, createdAt: { $gte: new Date(Date.now() - STILL_NEWS_MS) },
      }).sort({ createdAt: 1 }).limit(LINES)
        .select('agentName instanceId createdAt failedFor payload.taskId').lean();
      if (!rows.length) continue;
      const toldIn = (row: Row): string => String(
        row.failedFor.find((one: Row) => one.agentName === agentName && one.instanceId === instanceId)?.toldIn || '');
      const earlier = [...new Set(rows.map(toldIn).filter(Boolean))];
      // eslint-disable-next-line no-await-in-loop
      const before: Row[] = earlier.length ? await AgentEvent.find({ _id: { $in: earlier } }).select('status').lean() : [];
      const statusOf = new Map(before.map((row) => [String(row._id), String(row.status)]));
      const here = String(events[i]._id);
      const set = (row: Row, change: Row, seen: string) => AgentEvent.updateOne(
        { _id: row._id, failedFor: { $elemMatch: { agentName, instanceId, open: true, toldIn: seen || { $exists: false } } } },
        { $set: change },
        { timestamps: false },
      );
      const tell: Row[] = [];
      for (const row of rows) {
        const told = toldIn(row);
        const status = statusOf.get(told);
        if (told === here) {
          // The same event, delivered again.
          tell.push(row);
        } else if (!told || ['failed', 'expired', 'pending'].includes(String(status))) {
          // eslint-disable-next-line no-await-in-loop
          const claimed = await set(row, { 'failedFor.$.toldIn': here }, told);
          if (claimed.modifiedCount === 1) tell.push(row);
        } else if (status !== 'delivered') {
          // eslint-disable-next-line no-await-in-loop
          await set(row, { 'failedFor.$.open': false }, told);
        }
      }
      // eslint-disable-next-line no-await-in-loop
      if (tell.length) out[i] = { ...out[i], content: `${await lineFor(tell)}\n\n${out[i]!.content}` };
    } catch (error) {
      console.warn('[failed-ask] delivered without its line:', (error as Error).message);
    }
  }
  return out;
}

export default { noteFailedAsk, withFailedAsks };
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);
