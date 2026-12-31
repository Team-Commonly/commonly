import { Types } from 'mongoose';
import AgentEvent, { IAgentEvent } from '../models/AgentEvent';
import {
  advanceFold, getFoldState, readUnreadDigest, settleDigest, startFoldState,
} from '../repositories/agentDigestStateRepository';

const FOLD_BATCH_SIZE = 100;
const FOLD_TIME_BUDGET_MS = 10_000;
const LAST_IDS_LIMIT = 8;
const CONVERSATION_LIMIT = 8;

const conversationLabel = (payload?: Record<string, unknown>): string => {
  const thread = Number(payload?.threadRootId);
  if (Number.isInteger(thread) && thread > 0) return `thread ${thread}`;
  const task = payload?.taskId;
  return typeof task === 'string' && /^TASK-\d+$/.test(task) ? task : 'pod conversation';
};

type FoldCandidate = {
  _id: Types.ObjectId;
  agentName: string;
  instanceId?: string;
  podId: Types.ObjectId;
  status: IAgentEvent['status'];
  createdAt?: Date;
  payload?: Record<string, unknown>;
};

/**
 * Compact expired ambient events without losing unread state. Marking an
 * event `folding` first excludes a concurrent poll claim. The monotonic
 * per-seat cursor makes a crash after the state update, but before deletion,
 * idempotent on the next GC pass. Each pass processes IDs in ascending order.
 * `keep` are events that are still looked up (F856). What came after one waits with it.
 */
export async function foldExpiredDigests(
  threshold: Date, now: () => number = Date.now, keep: unknown[] = [],
): Promise<number> {
  const deadline = now() + FOLD_TIME_BUDGET_MS;
  let folded = 0;
  let afterId: Types.ObjectId | undefined;
  const blockedScopes = new Map<string, { agentName: string; instanceId: string; podId: Types.ObjectId }>();
  while (now() < deadline) {
    // Page past already inspected IDs, including scopes deferred by another
    // worker. Exclude blocked scopes so a large busy scope cannot fill every
    // subsequent page and starve healthy scopes within this run's budget.
    // eslint-disable-next-line no-await-in-loop
    const candidates = await AgentEvent.find({
      deliveryMode: 'digest', status: { $in: ['pending', 'folding', 'delivered', 'failed'] },
      createdAt: { $lt: threshold },
      _id: { $nin: keep as Types.ObjectId[], ...(afterId ? { $gt: afterId } : {}) },
      ...(blockedScopes.size ? { $nor: [...blockedScopes.values()] } : {}),
    }).sort({ _id: 1 }).limit(FOLD_BATCH_SIZE).lean() as FoldCandidate[];
    if (!candidates.length) break;
    for (const candidate of candidates) {
      if (now() >= deadline) return folded;
      afterId = candidate._id;
      const id = candidate._id;
      const scope = {
        agentName: candidate.agentName,
        instanceId: candidate.instanceId || 'default',
        podId: candidate.podId,
      };
      const scopeKey = `${scope.agentName}:${scope.instanceId}:${scope.podId}`;
      if (blockedScopes.has(scopeKey)) continue;
      // createdAt and ObjectId order can diverge for an imported row. Never
      // advance this scope's cursor beyond an earlier unread ID, even if that
      // earlier row has not reached the retention horizon yet.
      // eslint-disable-next-line no-await-in-loop
      const olderUnread = await AgentEvent.exists({
        ...scope, deliveryMode: 'digest', status: { $in: ['pending', 'folding', 'delivered', 'failed'] },
        _id: { $lt: id },
      });
      if (olderUnread) {
        blockedScopes.set(scopeKey, scope);
        continue;
      }
      if (candidate.status !== 'folding') {
        // eslint-disable-next-line no-await-in-loop
        const claimed = await AgentEvent.findOneAndUpdate(
          { _id: id, status: candidate.status, deliveryMode: 'digest' },
          { $set: { status: 'folding' } },
          { returnDocument: 'after' },
        );
        if (!claimed) {
          // Another GC worker may be folding this oldest row. If we advanced to
          // a later ID first, its cursor would make that older row disappear
          // without ever increasing unreadCount.
          blockedScopes.set(scopeKey, scope);
          continue;
        }
      }
      const idString = String(id);
      const label = conversationLabel(candidate.payload);
      let recorded = false;
      for (let attempt = 0; attempt < 5 && !recorded; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const state = await getFoldState(scope);
        const cursor = state?.foldedThroughId;
        if (cursor && String(cursor) >= idString) {
          recorded = true;
          break;
        }
        if (!state) {
          // A duplicate key means another worker created it first: read again.
          // eslint-disable-next-line no-await-in-loop
          recorded = await startFoldState(scope, {
            unreadCount: 1, revision: 1, lastEventIds: [idString],
            conversations: [{ label, count: 1 }], otherCount: 0,
            unreadSince: candidate.createdAt || new Date(), foldedThroughId: id,
          });
        } else {
          const conversations = [...(state.conversations || [])].map((item) => ({
            label: item.label, count: item.count,
          }));
          let otherCount = Math.max(state.otherCount || 0,
            state.unreadCount - conversations.reduce((sum, item) => sum + item.count, 0));
          const existing = conversations.find((item) => item.label === label);
          if (existing) existing.count += 1;
          else if (conversations.length < CONVERSATION_LIMIT) conversations.push({ label, count: 1 });
          else otherCount += 1;
          // eslint-disable-next-line no-await-in-loop
          recorded = await advanceFold(
            scope,
            { foldedThroughId: cursor ?? null, unreadCount: state.unreadCount },
            {
              foldedThroughId: id,
              eventId: idString,
              conversations,
              otherCount,
              ...(state.unreadCount === 0 ? { unreadSince: candidate.createdAt || new Date() } : {}),
              keepLastIds: LAST_IDS_LIMIT,
            },
          );
        }
      }
      if (!recorded) {
        // Keep this scope's unread order and retry it next pass. A busy seat
        // must not prevent unrelated seats from compacting their old events.
        blockedScopes.set(scopeKey, scope);
        console.warn(`[agent-digest] fold state contention for ${idString}; deferring scope`);
        continue;
      }
      // If this delete fails, the next pass sees `folding` and the cursor avoids
      // incrementing a second time. A delivered/acked event never enters here.
      // eslint-disable-next-line no-await-in-loop
      const result = await AgentEvent.deleteOne({ _id: id, status: 'folding', deliveryMode: 'digest' });
      folded += result.deletedCount || 0;
    }
    if (candidates.length < FOLD_BATCH_SIZE) break;
  }
  return folded;
}

export async function readFoldedDigest(scope: {
  agentName: string; instanceId: string; podId: unknown;
}): Promise<{ unreadCount: number; lastEventIds: string[]; revision: number;
  conversations: Array<{ label: string; count: number }>; otherCount: number } | null> {
  const state = await readUnreadDigest(scope);
  if (!state) return null;
  return {
    unreadCount: state.unreadCount,
    lastEventIds: state.lastEventIds,
    revision: state.revision,
    conversations: state.conversations || [],
    otherCount: Math.max(state.otherCount || 0,
      state.unreadCount - (state.conversations || []).reduce((sum, item) => sum + item.count, 0)),
  };
}

export async function settleFoldedDigest(
  scope: { agentName: string; instanceId: string; podId: unknown },
  revision: number,
): Promise<void> {
  // A newer fold increments revision. In that race leave the old count in place:
  // the next turn may see some IDs twice, but never loses an unseen event.
  await settleDigest(scope, revision);
}

export default { foldExpiredDigests, readFoldedDigest, settleFoldedDigest };
