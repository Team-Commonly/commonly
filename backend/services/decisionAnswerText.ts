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

interface Ruling { value: string; reason?: string; messageId: string }
interface Ruled {
  _id: unknown;
  ruling: Ruling;
  options?: Array<{ label?: string }>;
  allowedValues?: Array<{ value?: string }>;
  subject?: { type?: string };
}
interface Answer { value: string; reason: string }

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

const rewrite = async (
  messageIds: unknown[], answerOf: (row: Ruled) => Answer, deleted: boolean,
): Promise<void> => {
  const ids = messageIds.filter(Boolean).map(String);
  if (!ids.length) return;
  try {
    // Don't hold a message delete on a buffered write while Mongo is away.
    if (DecisionRequest.db.readyState !== 1) throw new Error('MongoDB is not connected');
    const rows: Ruled[] = await DecisionRequest.find({ status: 'ruled', 'ruling.messageId': { $in: ids } }).lean();
    await Promise.all(rows.map(async (row) => {
      const { value, reason } = answerOf(row);
      const changed = await DecisionRequest.findOneAndUpdate(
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
      if (changed) await getDecisionSubject(changed.subject?.type)?.onAnswerChanged?.(changed);
    }));
  } catch (error) {
    console.warn('[decision-request] a decision keeps the old text of its answer:', (error as Error).message);
  }
};

/** The reply was deleted by hand. Never throws: that has already happened. */
export const dropDecisionAnswer = (messageIds: unknown[]): Promise<void> => rewrite(messageIds, withoutWords, true);

/** The reply was edited. Never throws: that has already happened. */
export const updateDecisionAnswer = (messageIds: unknown[], content: unknown): Promise<void> => (
  rewrite(messageIds, (row) => fromReply(row, String(content ?? '')), false)
);

/**
 * The reply stands in the pod a moment before the ruling is saved. One deleted
 * or edited in that moment found no decision to change, so this looks once after.
 */
export const settleDecisionAnswer = async (messageId: string, posted: unknown): Promise<void> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const reply = await require('../models/pg/Message').findById(messageId);
    if (!reply || isDeletedMessage(reply)) await dropDecisionAnswer([messageId]);
    else if (reply.content !== posted) await updateDecisionAnswer([messageId], reply.content);
  } catch (error) {
    console.warn('[decision-request] an answer could not be compared with its reply:', (error as Error).message);
  }
};
