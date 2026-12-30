/**
 * A decision keeps a copy of the reply that answered it: what was chosen, and
 * the words the person added. The 30-day message clean-up leaves that copy
 * alone, because a decision is the pod's record. A person who deletes or edits
 * the reply changes the copy too. What was chosen, by whom and when always stay.
 */
import { DELETED_CONTENT, isDeletedMessage } from './deletedMessage';
import { getDecisionSubject } from './decisionSubjectRegistry';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const DecisionRequest = require('../models/DecisionRequest');

/** The model's own limit for each of the two. */
const TEXT_MAX = 2000;
/** How long the sweep leaves a delete to finish by itself. */
const SETTLE_MS = 2 * 60 * 1000;
/**
 * A reply still there after this long stays: its delete failed. Before that, the delete
 * may only be slow. Less than a day, the shortest limit on old messages, so the reply of
 * a new ruling can't expire meanwhile. An older one whose delete failed can, and then its
 * words go, as the person had asked.
 */
const GIVE_UP_MS = 12 * 60 * 60 * 1000;

interface Ruling { value: string; reason?: string; messageId: string; replyLeavingSince?: Date }
interface Ruled {
  _id: unknown;
  ruling: Ruling;
  options?: Array<{ label?: string }>;
  allowedValues?: Array<{ value?: string }>;
  subject?: { type?: string };
}
interface Answer { value: string; reason: string }

/** Unless another delete has marked it again since. */
const unmark = (row: Ruled): Promise<unknown> => DecisionRequest.updateOne(
  { _id: row._id, 'ruling.replyLeavingSince': row.ruling.replyLeavingSince },
  { $unset: { 'ruling.replyLeavingSince': 1 } },
  { timestamps: false },
);

const sameText = (a: unknown, b: unknown): boolean => (
  String(a ?? '').trim().toLocaleLowerCase() === String(b ?? '').trim().toLocaleLowerCase()
);

/** Whether the ruling is one of the card's own choices, not the person's words. */
const isChoice = (row: Ruled): boolean => [
  ...(row.options || []).map((option) => option.label),
  ...(row.allowedValues || []).map((allowed) => allowed.value),
].some((choice) => sameText(choice, row.ruling.value));

const withoutWords = (row: Ruled): Answer => ({
  value: isChoice(row) ? row.ruling.value : DELETED_CONTENT,
  reason: row.ruling.reason ? DELETED_CONTENT : '',
});

/** The reply reads `<choice>: <reason>`, or the choice alone, or the person's own answer. */
const fromReply = (row: Ruled, content: string): Answer => {
  const { value, reason } = row.ruling;
  const words = content.trim();
  const choice = isChoice(row);
  if ((choice || reason) && sameText(words.slice(0, value.length + 1), `${value}:`)) {
    return { value, reason: words.slice(value.length + 1).trim() };
  }
  if (!choice) return { value: words || DELETED_CONTENT, reason: '' };
  return { value, reason: sameText(words, value) ? '' : words };
};

/** The decisions these replies answered, as they are with the new text. */
const rewrite = async (
  messageIds: unknown[], answerOf: (row: Ruled) => Answer, deleted: boolean,
): Promise<Ruled[]> => {
  const ids = messageIds.filter(Boolean).map(String);
  if (!ids.length) return [];
  try {
    // Don't hold a message delete on a buffered write while Mongo is away.
    if (DecisionRequest.db.readyState !== 1) throw new Error('MongoDB is not connected');
    const rows: Ruled[] = await DecisionRequest.find({ status: 'ruled', 'ruling.messageId': { $in: ids } }).lean();
    const changed = await Promise.all(rows.map(async (row) => {
      const { value, reason } = answerOf(row);
      const now = await DecisionRequest.findOneAndUpdate(
        // An edit that lands after the delete doesn't bring the words back.
        { _id: row._id, ...(deleted ? {} : { 'ruling.replyDeleted': { $ne: true } }) },
        {
          $set: {
            'ruling.value': value.slice(0, TEXT_MAX),
            ...(reason ? { 'ruling.reason': reason.slice(0, TEXT_MAX) } : {}),
            ...(deleted ? { 'ruling.replyDeleted': true } : {}),
          },
          ...(reason ? {} : { $unset: { 'ruling.reason': 1 } }),
        },
        // Nothing new was decided, so it keeps its place in the pod's history.
        { returnDocument: 'after', timestamps: false },
      );
      if (!now) return null;
      try {
        await getDecisionSubject(now.subject?.type)?.onAnswerChanged?.(now);
        // Only now that the copy above has gone too. Until then the sweep comes back.
        if (deleted && now.ruling.replyLeavingSince) await unmark(now);
      } catch (error) {
        console.warn('[decision-request] a copy of an answer keeps its old text:', (error as Error).message);
      }
      return now;
    }));
    return changed.filter(Boolean);
  } catch (error) {
    console.warn('[decision-request] a decision keeps the old text of its answer:', (error as Error).message);
    return [];
  }
};

/** Before the reply goes: marks the decision it answered, so words left behind by a failure go later. */
export const markAnswerLeaving = async (messageIds: unknown[]): Promise<void> => {
  await DecisionRequest.updateMany(
    { status: 'ruled', 'ruling.messageId': { $in: messageIds.filter(Boolean).map(String) } },
    { $set: { 'ruling.replyLeavingSince': new Date() } },
    { timestamps: false },
  );
};

/** The reply was deleted by hand. Never throws: that has already happened. */
export const dropDecisionAnswer = async (messageIds: unknown[]): Promise<Ruled[]> => (
  rewrite(messageIds, withoutWords, true)
);

/**
 * Every minute: looks at the reply behind each recent ruling and each delete, and
 * takes the words that a deleted one left behind when something failed. A store that
 * is away ends it until the next minute.
 */
export const sweepLeavingAnswers = async (): Promise<void> => {
  const rows: Array<Ruled & { ruling: { replyLeavingSince: Date } }> = await DecisionRequest
    .find({ 'ruling.replyLeavingSince': { $lt: new Date(Date.now() - SETTLE_MS) } })
    .select('ruling.messageId ruling.replyLeavingSince').lean();
  for (const row of rows) {
    const { messageId, replyLeavingSince } = row.ruling;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports, no-await-in-loop -- one at a time, there are only a few
    const reply = await require('../models/pg/Message').findById(messageId);
    // eslint-disable-next-line no-await-in-loop
    if (!reply || isDeletedMessage(reply)) await dropDecisionAnswer([messageId]);
    // eslint-disable-next-line no-await-in-loop
    else if (replyLeavingSince.getTime() < Date.now() - GIVE_UP_MS) await unmark(row);
  }
};

/**
 * A decision was just given `written` as the words of this reply. Someone can
 * edit or delete the reply while that happens, and their own change then comes
 * too early for the decision. The reply also stands in the pod a moment before
 * the ruling is saved. So look at the reply again, until the decision has what
 * it says. Returns the decision if that changed it. Never throws, as above. If it
 * fails for a deleted reply, the sweep does it: a ruling is saved with its mark.
 */
export const settleDecisionAnswer = async (messageIds: unknown[], written: unknown): Promise<Ruled | null> => {
  let decision: Ruled | null = null;
  try {
    for (let last = written; ;) {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports, no-await-in-loop -- goes round again only if the reply changed meanwhile
      const reply = await require('../models/pg/Message').findById(String(messageIds[0]));
      if (!reply || isDeletedMessage(reply)) {
        // eslint-disable-next-line no-await-in-loop
        return (await dropDecisionAnswer(messageIds))[0] || decision;
      }
      if (reply.content === last) return decision;
      // eslint-disable-next-line no-await-in-loop
      decision = (await rewrite(messageIds, (row) => fromReply(row, reply.content), false))[0] || decision;
      last = reply.content;
    }
  } catch (error) {
    console.warn('[decision-request] an answer could not be compared with its reply:', (error as Error).message);
    return decision;
  }
};

/** The reply was edited. The first id is the one its own store knows it by. Never throws: that has already happened. */
export const updateDecisionAnswer = async (messageIds: unknown[], content: unknown): Promise<void> => {
  const answered = await rewrite(messageIds, (row) => fromReply(row, String(content ?? '')), false);
  if (answered.length) await settleDecisionAnswer(messageIds, content);
};
