import { escapeRegExp } from '../utils/escape';
import { textRef, type AttentionText, type AttentionTextRef } from './attentionText';
// Recipient-owned attention is written beside its authoritative source. It is
// intentionally not rebuilt from message history or task prose at read time.
// A one-time direct-source backfill materializes facts that predate adoption.
// eslint-disable-next-line global-require
const AttentionItem = require('../models/AttentionItem');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const Message = require('../models/Message');
// eslint-disable-next-line global-require
const PGMessage = require('../models/pg/Message');
const Task = require('../models/Task');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const { sendNeedsYouEmail } = require('./needsYouEmailService');
// eslint-disable-next-line global-require
const { ESCALATION_MARKERS } = require('./connectorRelayPolicy');
// eslint-disable-next-line global-require
const { humansAnsweredBy } = require('./agentAnswerService');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const { isApprovalCard, excludedOwners, cardOwners } = require('./decisionOwnerRule');

type SourceType = 'message' | 'approval' | 'approval_action' | 'decision_request' | 'task' | 'initiative'
  | 'hosted_mcp' | 'stalled_connect' | 'hand_back' | 'spend_cap' | 'agent_down' | 'ownership_transfer' | 'owner_ask';
type Kind = 'mention' | 'approval' | 'decision' | 'handoff' | 'blocked';
type MentionOptions = {
  isAlreadyAcknowledged?: (recipientUserId: unknown, legacyMentionId: string) => boolean;
  suppressEmail?: boolean;
};
type TaskAttentionOptions = { includeBlocked?: boolean; suppressEmail?: boolean };
type RecordOptions = { suppressEmail?: boolean };
type DecisionRecordOptions = RecordOptions & {
  // F675: also bring the card's existing rows in line with who may rule it now.
  reconcile?: boolean;
  // F675: write a new row only for this person. A join can add only them.
  onlyFor?: unknown;
};
type NeedsYouEmail = {
  _id: unknown; recipientUserId: unknown; title: string; detail: string;
  podName: string; actorName: string; podId: unknown;
  /** Fixed, server-written words for the email itself (F783); never names or pod text. */
  notice?: { subject: string; line: string };
};

const compact = (value: unknown, max = 220): string => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
const sourceKey = (type: SourceType, id: unknown): string => String(id || '').trim();
// Membership is Pod.members and nothing else (isListedPodMember, TASK-161/170):
// createdBy keeps a departed creator's id after leavePod, so counting it gave
// that person "waiting on you" rows from a pod they can no longer open.
const currentHumanMembers = async (podId: unknown): Promise<Array<{ _id: unknown; username?: string }>> => {
  const pod = await Pod.findById(podId).select('_id name members').lean();
  if (!pod) return [];
  const ids = (pod.members || []).map((member: any) => String(member?._id || member)).filter(Boolean);
  const users = await User.find({ _id: { $in: ids }, isBot: { $ne: true } })
    .select('_id username isBot').lean();
  return users.filter((user: any) => isListedPodMember(pod, user._id));
};

// Throws on a failed lookup. Use it where the installer is the required
// recipient, so a read error is reported as a failure and not as "no human".
const lookupInstaller = async (
  agentUserId: unknown, podId: unknown, declaredName?: unknown, declaredInstanceId?: unknown,
): Promise<string | null> => {
  const agent = agentUserId
    ? await User.findById(agentUserId).select('isBot username botMetadata').lean() : null;
  const name = String(declaredName || (agent?.isBot && (agent.botMetadata?.agentName || agent.username)) || '').toLowerCase();
  if (name) {
    const instanceId = String(declaredInstanceId || agent?.botMetadata?.instanceId || 'default');
    const installation = await AgentInstallation.findOne({
      podId, agentName: name, instanceId, status: { $ne: 'uninstalled' },
    }).select('installedBy').lean();
    if (installation?.installedBy) return String(installation.installedBy);
  }
  return agent?.isBot && agent.botMetadata?.ownerUserId
    ? String(agent.botMetadata.ownerUserId) : null;
};

const installerForAgent = async (
  agentUserId: unknown, podId: unknown, declaredName?: unknown, declaredInstanceId?: unknown,
): Promise<string | null> => {
  try {
    return await lookupInstaller(agentUserId, podId, declaredName, declaredInstanceId);
  } catch (error) {
    // The attention row still matters if its optional email owner cannot be
    // resolved. Never send to the pod creator as a fallback.
    console.warn('[attention] email owner lookup failed:', (error as Error).message);
    return null;
  }
};

const recordForRecipients = async (
  recipients: Array<{ _id: unknown }>,
  payload: Record<string, unknown>,
): Promise<NeedsYouEmail[]> => {
  const deferred: NeedsYouEmail[] = [];
  await Promise.all(recipients.map(async (recipient) => {
    const result = await AttentionItem.updateOne(
      { recipientUserId: recipient._id, 'source.type': payload.sourceType, 'source.id': payload.sourceId },
      {
        $setOnInsert: {
          recipientUserId: recipient._id,
          podId: payload.podId,
          kind: payload.kind,
          source: { type: payload.sourceType, id: payload.sourceId },
          title: payload.title,
          detail: payload.detail,
          i18n: payload.i18n,
          podName: payload.podName,
          actorName: payload.actorName,
          actorUserId: payload.actorUserId,
          messageId: payload.messageId,
          threadRootId: payload.threadRootId,
          reviewOnCard: payload.reviewOnCard,
          options: payload.options,
          sourceCreatedAt: payload.sourceCreatedAt,
          ...(payload.agentDownReason ? { agentDownReason: payload.agentDownReason } : {}),
          status: 'open',
        },
      },
      { upsert: true },
    );
    // Only the authoritative first insert can email. A retry, a backfill, or
    // another member's copy of the same ask cannot send a second alert.
    if (result?.upsertedId && !payload.suppressEmail && payload.kind !== 'mention'
      && String(payload.emailRecipientId || '') === String(recipient._id)) {
      const email: NeedsYouEmail = {
        _id: result.upsertedId, recipientUserId: recipient._id,
        title: String(payload.title || ''), detail: String(payload.detail || ''),
        podName: String(payload.podName || ''), actorName: String(payload.actorName || ''),
        podId: payload.podId,
      };
      // A caller that may close the row it just wrote sends the email itself,
      // once it knows the row is still open.
      if (payload.deferEmail) deferred.push(email);
      else await sendNeedsYouEmail(email);
    }
  }));
  return deferred;
};

// The name chat shows for the author (AgentIdentityService.chatUsernameFor):
// an agent's display name, or the display name a person chose, falling back to
// their handle; '' when it can't be read. The caller writes its own fallback,
// so a key never carries the English "Someone" as a name (F704). Before F721 a
// person's row read their handle while the Needs you chip beside it read their
// display name.
const resolveAuthorLabel = async (authorId: unknown): Promise<string> => {
  if (!authorId) return '';
  try {
    const author = await User.findById(authorId).select('username displayName isBot botMetadata').lean();
    if (!author) return '';
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentIdentityService = require('./agentIdentityService');
    return String(AgentIdentityService.chatUsernameFor(author) || '');
  } catch {
    return '';
  }
};

/**
 * The people an agent's message is ANSWERING (stickiness Phase 1b).
 * An answer you asked for is not
 * waiting on you: you see it where you asked. So it opens no needs-you row;
 * the message and its @mention stay. Before this, almost every agent-mention
 * row was bulk-acknowledged or left open, and well under 1% was answered.
 *
 * Who counts as answered is agentAnswerService's rule, shared with the
 * onboarding checklist. Asks still reach them: decisions and approvals have
 * their own writers, and an answer that carries an escalation marker
 * ([BLOCKED] ...) is not treated as an answer. Any failure reads as
 * "answering nobody": an extra row beats a lost ask.
 */
const peopleThisAgentIsAnswering = async (
  message: any,
  authorId: unknown,
  content: string,
  podId: unknown,
): Promise<Set<string>> => {
  if (!authorId || ESCALATION_MARKERS.test(content)) return new Set<string>();
  try {
    const author = await User.findById(authorId).select('isBot username botMetadata').lean();
    if (!author?.isBot) return new Set<string>();
    const agentName = String(author.botMetadata?.agentName || author.username || '');
    const instanceId = String(author.botMetadata?.instanceId || 'default');
    const answered = await humansAnsweredBy({
      podId,
      agentName,
      instanceId,
      replyToMessageId: message?.reply_to_message_id ?? message?.replyToMessageId,
      // Carried from the post, never stored on the row (agentAnswerService).
      // Only the PG write carries it: the Mongo fallback's post-save hook
      // (models/Message.ts) passes the document, so with PG down an unclaimed
      // addressed answer still opens a row. That fails toward showing an ask.
      answeringMessageId: message?.answeringMessageId,
    });
    // F578: a first-contact greeting @names the person it is for so their
    // plain answer reaches the agent, and its one question invites them to
    // talk; nothing waits on them. Only the first-contact run's own posts
    // carry greetedUserId (from its event, never the model), handed through
    // like answeringMessageId and never stored. Anyone else the greeting
    // names, and every post from any other run, keeps its row. Not part of
    // agentAnswerService: a greeting is not an answer, and must not complete
    // the onboarding step.
    if (message?.greetedUserId) answered.add(String(message.greetedUserId));
    return answered;
  } catch (error) {
    console.warn('[attention] answer check failed; recording the mention:', (error as Error).message);
    return new Set<string>();
  }
};

export const recordMentionedUsers = async (message: any, options: MentionOptions = {}): Promise<void> => {
  try {
    const podId = message?.podId || message?.pod_id;
    const messageId = message?._id || message?.id;
    if (!podId || messageId === undefined || messageId === null) return;
    const authorId = message?.userId?._id || message?.userId || message?.user_id;
    const content = String(message?.content || message?.text || '');
    if (/^\s*\[BLOCKED\]/i.test(content)) {
      try {
        const installerId = await installerForAgent(authorId, podId);
        if (installerId) {
          const members = await currentHumanMembers(podId);
          const pod = await Pod.findById(podId).select('name type').lean();
          // A room a guest opened with a hosted agent doesn't hold its owner.
          const recipient = members.find((member) => String(member._id) === installerId)
            || (pod?.type === 'agent-room' ? members[0] : undefined);
          if (recipient) {
            const actorLabel = await resolveAuthorLabel(authorId);
            const actorName = actorLabel || 'Someone';
            await recordForRecipients([recipient], {
              podId, kind: 'blocked' as Kind, sourceType: 'message' as SourceType,
              sourceId: sourceKey('message', messageId),
              title: `${actorName} is blocked`, detail: compact(content),
              i18n: { title: actorLabel ? textRef('blocked', { name: actorLabel }) : textRef('blockedUnnamed') },
              actorName, actorUserId: authorId, podName: pod?.name || 'Pod',
              messageId: String(messageId),
              threadRootId: String(message?.threadRootId || message?.thread_root_id || messageId),
              sourceCreatedAt: message?.createdAt || message?.created_at || undefined,
              emailRecipientId: String(recipient._id), suppressEmail: options.suppressEmail,
            });
          }
        }
      } catch (error) {
        // A failing ownership lookup must not hide an explicit @mention.
        console.warn('[attention] blocked-message materialization failed:', (error as Error).message);
      }
    }
    // Message delivery invokes this writer for every post. Avoid two Mongo
    // reads on the common no-mention path; every valid @mention contains this
    // sentinel, so the guard cannot hide a recipient.
    if (!content.includes('@')) return;
    // A platform-authored row (author_kind on PG, authorKind on Mongo) sits
    // under an account that did not write it; its @handle is no one's mention.
    if (message?.author_kind === 'kernel' || message?.authorKind === 'kernel') return;
    const members = await currentHumanMembers(podId);
    const recipients = members.filter((member) => {
      const handle = String(member.username || '').trim();
      if (!handle || String(member._id) === String(authorId)) return false;
      if (options.isAlreadyAcknowledged?.(member._id, 'msg_' + String(messageId))) return false;
      return new RegExp(`(^|[^A-Za-z0-9_-])@${escapeRegExp(handle)}(?![A-Za-z0-9_-])`, 'i').test(content);
    });
    if (!recipients.length) return;
    const answering = await peopleThisAgentIsAnswering(message, authorId, content, podId);
    const waitingOn = recipients.filter((member) => !answering.has(String(member._id)));
    if (!waitingOn.length) return;
    const pod = await Pod.findById(podId).select('name').lean();
    // PG rows arrive with user_id only, so 'Someone' was what every live
    // mention showed. Resolve the author the way chat renders them. A row read
    // back from PG carries users.username, which is already that name (synced
    // through chatUsernameFor), so a caller that passes message.username must
    // pass that name, never the handle. A populated Mongo author is not used,
    // since its username is the handle.
    const authorLabel = String(message?.username || '') || await resolveAuthorLabel(authorId);
    const authorName = authorLabel || 'Someone';
    await recordForRecipients(waitingOn, {
      podId, kind: 'mention' as Kind, sourceType: 'message' as SourceType, sourceId: sourceKey('message', messageId),
      title: `${authorName} mentioned you`,
      i18n: { title: authorLabel ? textRef('mentioned', { name: authorLabel }) : textRef('mentionedUnnamed') },
      actorName: authorName, actorUserId: authorId || undefined, detail: compact(content), podName: pod?.name || 'Pod',
      messageId: String(messageId), threadRootId: String(message?.threadRootId || message?.thread_root_id || messageId),
      sourceCreatedAt: message?.createdAt || message?.created_at || undefined,
    });
  } catch (error) {
    console.warn('[attention] mention materialization failed:', (error as Error).message);
  }
};

const validDate = (value: unknown): Date | null => {
  const date = value instanceof Date ? value : new Date(String(value || ''));
  return Number.isNaN(date.getTime()) ? null : date;
};

// The agents this text @names in this pod, as User ids, read through the pod's
// mention map. A handle the map can't resolve names nobody.
const agentsNamedIn = async (content: string, podId: unknown): Promise<string[]> => {
  if (!content.includes('@')) return [];
  // Loaded here because agentMentionService's own imports lead back to this file.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { extractMentions, loadPodMentionMap } = require('./agentMentionService');
  const handles: string[] = extractMentions(content);
  if (!handles.length) return [];
  const map = await loadPodMentionMap(String(podId));
  const targets = handles.map((handle) => map.get(handle)).filter(Boolean);
  if (!targets.length) return [];
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { buildAgentUsername } = require('./agentIdentityService');
  const usernames = targets.map((target: any) => buildAgentUsername(target.agentName, target.instanceId || 'default'));
  const users = await User.find({ username: { $in: usernames }, isBot: true }).select('_id').lean();
  return users.map((user: any) => String(user._id));
};

/**
 * Ruling (2026-09-06): only a later post in the mention's thread or an
 * explicit reply to its message is a reply. An unrelated pod post is not.
 *
 * A reply that names who it answers, by replying to a message or @mentioning
 * agents, closes only that message's card and those authors' cards: telling one
 * agent to go ahead says nothing to another one blocked in the same thread.
 * That holds when someone it names has, or had, a card for this person here, so
 * a second reply to the same agent still leaves the other one's card open.
 * "Both go ahead" sent as a reply to the thread's first message, or "ask @nova
 * if it fails", names nobody who asked, so like a plain thread post it answers
 * them all.
 */
export const resolveMentionAttentionForReply = async ({
  recipientUserId,
  podId,
  repliedAt,
  threadRootId,
  replyToMessageId,
  content,
}: {
  recipientUserId: unknown;
  podId: unknown;
  repliedAt: unknown;
  threadRootId?: unknown;
  replyToMessageId?: unknown;
  content?: unknown;
}): Promise<number> => {
  const at = validDate(repliedAt);
  if (!recipientUserId || !podId || !at) return 0;
  const targets: Record<string, unknown>[] = [];
  if (threadRootId) targets.push({ threadRootId: String(threadRootId) });
  if (replyToMessageId) targets.push({ messageId: String(replyToMessageId) });
  // Also avoids a Mongo round-trip on ordinary, unthreaded chat writes.
  if (!targets.length) return 0;
  try {
    const inThread = {
      recipientUserId,
      podId,
      // F648: an agent's [BLOCKED] post is answered the way a mention is, so
      // the person's reply in its thread clears it too. Task and hosted-MCP
      // rows carry no thread or message id, so they can't match. An overdue
      // hand-back row does carry its card's ids, but a reply doesn't rule the
      // card: only a ruling or a withdraw closes it (ADR-037 §3).
      kind: { $in: ['mention', 'blocked'] },
      'source.type': { $ne: 'hand_back' },
      $and: [{ $or: targets }],
      // sourceCreatedAt is written on all new rows. The createdAt fallback
      // gives the one-shot sweep's legacy population an honest temporary
      // path until it is examined against its source message.
      $or: [
        { sourceCreatedAt: { $lt: at } },
        { sourceCreatedAt: { $exists: false }, createdAt: { $lt: at } },
      ],
    };
    const waiting: Record<string, unknown> = { ...inThread, status: 'open' };
    const text = String(content || '');
    if (replyToMessageId || text.includes('@')) {
      // Most threaded posts have no card waiting on them, agents' above all.
      // Stop before the reads that work out who the reply names.
      if (!await AttentionItem.exists(waiting)) return 0;
      const cards = await AttentionItem.find(inThread).select('messageId actorUserId').lean();
      const named = new Set(await agentsNamedIn(text, podId));
      if (replyToMessageId) {
        const author = await PGMessage.findAuthor(String(replyToMessageId));
        if (author?.userId) named.add(String(author.userId));
      }
      const answered = cards.filter((card: any) => (
        (replyToMessageId && String(card.messageId) === String(replyToMessageId))
        || (card.actorUserId && named.has(String(card.actorUserId)))
      ));
      if (answered.length) waiting._id = { $in: answered.map((card: any) => card._id) };
    }
    const result = await AttentionItem.updateMany(
      waiting,
      { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'replied' } },
    );
    return Number(result.modifiedCount || 0);
  } catch (error) {
    // A message post is authoritative even if this recipient projection is
    // unavailable. Leave the row open rather than failing the chat write.
    console.warn('[attention] reply resolution storage failed; leaving item visible:', (error as Error).message);
    return 0;
  }
};

const sourceTimeForMention = async (row: any): Promise<Date | null> => {
  const stored = validDate(row?.sourceCreatedAt);
  if (stored) return stored;
  const sourceId = String(row?.source?.id || '');
  if (!sourceId) return null;
  if (/^\d+$/.test(sourceId)) {
    const message = await PGMessage.findById(sourceId);
    return validDate(message?.createdAt);
  }
  const message = await Message.findById(sourceId).select('createdAt').lean();
  return validDate(message?.createdAt);
};

const recipientRepliedAfterMention = async (row: any, sourceCreatedAt: Date): Promise<boolean> => {
  const sourceId = String(row?.source?.id || '');
  if (/^\d+$/.test(sourceId)) {
    return PGMessage.hasReplyByUserAfter(
      String(row.podId),
      String(row.recipientUserId),
      sourceCreatedAt,
      { messageId: row.messageId || sourceId, threadRootId: row.threadRootId },
    );
  }
  // Mongo fallback messages have no persisted reply/thread edges. There is
  // no evidence of a reply to use here; explicit acknowledgement still works.
  return false;
};

/**
 * One-shot repair for mentions created before reply-resolution existed. It
 * reads each source directly, resolves only rows whose recipient actually
 * replied later in the same thread or to the source message, and records the
 * same `replied` stamp as the live write path. Call from the explicit
 * maintenance script; retries are
 * safe because only still-open rows are updated.
 */
export const sweepResolvedMentionAttention = async ({ apply = false }: { apply?: boolean } = {}) => {
  const rows = await AttentionItem.find({ kind: 'mention', status: 'open' })
    .sort({ createdAt: 1 }).lean();
  let eligible = 0;
  let resolved = 0;
  let unavailable = 0;
  for (const row of rows) {
    try {
      const sourceCreatedAt = await sourceTimeForMention(row);
      if (!sourceCreatedAt || !await recipientRepliedAfterMention(row, sourceCreatedAt)) continue;
      eligible += 1;
      if (!apply) continue;
      // The condition is repeated at write time so a concurrent explicit
      // acknowledgement cannot be overwritten with the wrong resolution.
      const result = await AttentionItem.updateOne(
        { _id: row._id, kind: 'mention', status: 'open' },
        {
          $set: {
            status: 'resolved',
            resolvedAt: new Date(),
            resolvedBy: 'replied',
            ...(row.sourceCreatedAt ? {} : { sourceCreatedAt }),
          },
        },
      );
      resolved += Number(result.modifiedCount || 0);
    } catch (error) {
      unavailable += 1;
      console.warn('[attention] mention sweep skipped an unreadable source:', (error as Error).message);
    }
  }
  return { scanned: rows.length, eligible, resolved, unavailable };
};

/**
 * A thread reply is the only reply, so an agent's mention
 * nobody answers in its thread stays open for good. Seats post status and gate
 * notes that name a person, and the 2026-10-20 audit found one founder's queue
 * holding 113 of them, the oldest five weeks old. After
 * AGENT_MENTION_MISSED_DAYS without a reply, such a row leaves the needs-you
 * queue as `missed`: resolved, never counted as acted on, kept in the store,
 * and its message still in the pod.
 *
 * Only an agent's mention expires this way. A person's mention, a decision, an
 * approval and a handoff stay until answered: the person waiting on them is
 * real. A row with no recorded actor is left alone, since it can't be shown to
 * be an agent's.
 */
export const AGENT_MENTION_MISSED_DAYS = 7;

export const sweepMissedAgentMentions = async (
  { now = new Date(), apply = true }: { now?: Date; apply?: boolean } = {},
) => {
  const cutoff = new Date(now.getTime() - AGENT_MENTION_MISSED_DAYS * 24 * 60 * 60 * 1000);
  const rows = await AttentionItem.find({
    kind: 'mention',
    status: 'open',
    actorUserId: { $exists: true, $ne: null },
    $or: [
      { sourceCreatedAt: { $lt: cutoff } },
      { sourceCreatedAt: { $exists: false }, createdAt: { $lt: cutoff } },
    ],
  }).select('_id actorUserId').lean();
  if (!rows.length) return { scanned: 0, eligible: 0, missed: 0 };
  const actorIds = [...new Set((rows as any[]).map((row) => String(row.actorUserId || '')).filter(Boolean))];
  const bots = await User.find({ _id: { $in: actorIds }, isBot: true }).select('_id').lean();
  const botIds = new Set((bots as any[]).map((bot) => String(bot._id)));
  const ids = (rows as any[]).filter((row) => botIds.has(String(row.actorUserId || ''))).map((row) => row._id);
  if (!apply || !ids.length) return { scanned: rows.length, eligible: ids.length, missed: 0 };
  // Still open at write time: a reply or an acknowledgement that lands during
  // the sweep keeps its own resolution.
  const result = await AttentionItem.updateMany(
    { _id: { $in: ids }, kind: 'mention', status: 'open' },
    { $set: { status: 'resolved', resolvedAt: now, resolvedBy: 'missed' } },
  );
  return { scanned: rows.length, eligible: ids.length, missed: Number(result.modifiedCount || 0) };
};

/**
 * F648: an agent's `[BLOCKED]` post opens a row for its installer, and until
 * now only "Mark handled" closed it, so one sat in Needs you for 19 days. The
 * person's reply in its thread now clears it (resolveMentionAttentionForReply);
 * one nobody answers leaves the queue after BLOCKED_STALE_DAYS as `missed`:
 * resolved, never counted as acted on, kept in the store, its message still in
 * the pod.
 *
 * Seven days, the same window as AGENT_MENTION_MISSED_DAYS, because the
 * evidence is the same: an agent post nobody answered in a week. An agent
 * still stuck after that posts again, and each post is its own row, so the
 * age-out retires the old report, never the current one.
 *
 * Only message-sourced rows age out. A blocked TASK closes when its status
 * leaves `blocked` (tasksApi), so while it is open the block is still true; a
 * hosted-MCP drift stays until its operator acknowledges it, by design.
 */
export const BLOCKED_STALE_DAYS = 7;

export const sweepStaleBlockedAttention = async (
  { now = new Date(), apply = true }: { now?: Date; apply?: boolean } = {},
) => {
  const cutoff = new Date(now.getTime() - BLOCKED_STALE_DAYS * 24 * 60 * 60 * 1000);
  const filter = {
    kind: 'blocked',
    'source.type': 'message',
    status: 'open',
    $or: [
      { sourceCreatedAt: { $lt: cutoff } },
      { sourceCreatedAt: { $exists: false }, createdAt: { $lt: cutoff } },
    ],
  };
  const eligible = await AttentionItem.countDocuments(filter);
  if (!apply || !eligible) return { eligible, aged: 0 };
  // The filter is re-applied at write time, so a reply or an acknowledgement
  // that lands during the sweep keeps its own resolution.
  const result = await AttentionItem.updateMany(
    filter,
    { $set: { status: 'resolved', resolvedAt: now, resolvedBy: 'missed' } },
  );
  return { eligible, aged: Number(result.modifiedCount || 0) };
};

// Only the newest day of a spend cap scope stays open.
const closeEarlierSpendCapDays = async (recipientUserId: unknown, sourceId: string): Promise<void> => {
  // The scope is everything up to the last ':', and the day is the rest.
  const cut = sourceId.lastIndexOf(':');
  if (cut < 1) return;
  const scope = sourceId.slice(0, cut + 1);
  const day = sourceId.slice(cut + 1);
  const escaped = scope.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // One segment after the scope: a hosted agent's `agent:instance:` never
  // matches a native row's `agent:instance:pod:day`.
  const rows = await AttentionItem.find({
    recipientUserId,
    'source.type': 'spend_cap',
    'source.id': { $regex: new RegExp(`^${escaped}[^:]+$`) },
  }).select('_id source.id status').lean() as Array<{ _id: unknown; source?: { id?: string }; status?: string }>;
  // Only the newest day stays open (ISO dates sort as text). The newest day is
  // read across every row, handled ones too: a call that waited past midnight
  // closes its own late row, whether the next day's row is open or handled.
  const dayOf = (row: { source?: { id?: string } }) => String(row.source?.id || '').slice(scope.length);
  const newest = rows.reduce((max, row) => (dayOf(row) > max ? dayOf(row) : max), day);
  const older = rows.filter((row) => row.status === 'open' && dayOf(row) < newest).map((row) => row._id);
  if (!older.length) return;
  await AttentionItem.updateMany(
    { _id: { $in: older }, status: 'open' },
    { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'missed' } },
  );
};

/**
 * F695 (ADR-023 A4): tell an install's owner its agent stopped at the daily
 * spend cap. One row a day for what the cap counts (the source id is
 * `<scope>:<day>`), with its email on first insert, sent once the row is
 * known to stay open. Each hit moves the open
 * row to the pod it happened in, because a hosted agent's row spans its pods
 * and the queue shows a row only in a pod its reader is in. The row's
 * `sourceCreatedAt` is its latest hit, and an earlier hit that finishes later
 * doesn't move it back. Writing a day's row leaves only the newest day's row
 * open for that scope, so a cap hit every day leaves one row, not a pile.
 * Throws rather than logs; the caller logs.
 */
export const recordSpendCapHit = async (input: {
  podId: unknown;
  podName?: string;
  sourceId: string;
  recipientUserId: unknown;
  title: string;
  detail: string;
  /** F704: the title and detail as keys for the viewer's language. */
  i18n?: AttentionText;
  actorName?: string;
  /** When the cap stopped the run, taken before anything awaited. */
  hitAt?: Date;
}): Promise<void> => {
  const sourceId = sourceKey('spend_cap', input.sourceId);
  // The order the hits happened in, not the order their writes finish.
  const hitAt = input.hitAt || new Date();
  const emails = await recordForRecipients([{ _id: input.recipientUserId }], {
    kind: 'blocked',
    sourceType: 'spend_cap',
    sourceId,
    podId: input.podId,
    podName: input.podName,
    title: compact(input.title, 200),
    detail: compact(input.detail, 1000),
    i18n: input.i18n,
    actorName: input.actorName,
    sourceCreatedAt: hitAt,
    emailRecipientId: String(input.recipientUserId),
    deferEmail: true,
  });
  await AttentionItem.updateOne(
    {
      recipientUserId: input.recipientUserId,
      'source.type': 'spend_cap',
      'source.id': sourceId,
      status: 'open',
      $or: [{ sourceCreatedAt: { $lte: hitAt } }, { sourceCreatedAt: null }],
    },
    {
      $set: {
        podId: input.podId, podName: input.podName, sourceCreatedAt: hitAt,
        // The detail names the pod and the title the agent, which may have been
        // renamed since the first hit. Both move with their key, so the
        // English and the key never name different agents.
        title: compact(input.title, 200), detail: compact(input.detail, 1000),
        ...(input.i18n ? { i18n: input.i18n } : {}),
      },
      // A hit written without keys leaves none behind to win over its English.
      ...(input.i18n ? {} : { $unset: { i18n: 1 } }),
    },
  );
  await closeEarlierSpendCapDays(input.recipientUserId, sourceId);
  // The first write's email goes out only now, and only if its row is still
  // open: a late hit for a day that's over closes its own row just above, and
  // an email for an item Activity hides would also use up one of the day's.
  await Promise.all(emails.map(async (email) => {
    if (await AttentionItem.exists({ _id: email._id, status: 'open' })) await sendNeedsYouEmail(email);
  }));
};

/**
 * F783: tell an agent's owner it stopped (agentDownNoticeService). One row per
 * agent per UTC day for its owner, source id `<agentUserId>:<day>`: a second
 * hit that day finds the row and writes and emails nothing, and a row the
 * owner already closed today stays closed. Only the newest day's row stays
 * open, read across every row, so an agent down all week leaves one row and a
 * write that lands after midnight for the day before closes itself. The email
 * goes out only once the row is known to stay open, with the fixed words the
 * caller gives. Returns whether this call wrote the row. Throws rather than
 * logs; the caller logs.
 */
export const recordAgentDown = async (input: {
  recipientUserId: unknown;
  podId: unknown;
  podName?: string;
  agentUserId: unknown;
  actorName?: string;
  reason: 'dark' | 'signed-out';
  day: string;
  at: Date;
  title: string;
  detail: string;
  i18n?: AttentionText;
  notice?: { subject: string; line: string };
}): Promise<boolean> => {
  const agentId = String(input.agentUserId);
  const sourceId = sourceKey('agent_down', `${agentId}:${input.day}`);
  const emails = await recordForRecipients([{ _id: input.recipientUserId }], {
    kind: 'blocked',
    sourceType: 'agent_down',
    sourceId,
    podId: input.podId,
    podName: input.podName,
    title: compact(input.title, 200),
    detail: compact(input.detail, 1000),
    i18n: input.i18n,
    actorName: input.actorName,
    actorUserId: input.agentUserId,
    sourceCreatedAt: input.at,
    agentDownReason: input.reason,
    emailRecipientId: String(input.recipientUserId),
    deferEmail: true,
  });
  // Every hit reconciles the days, a repeat included, so an older day a
  // racing write left open closes on the next hit. Only a new row emails.
  await closeEarlierAgentDownDays(input.recipientUserId, agentId);
  if (!emails.length) return false;
  await Promise.all(emails.map(async (email) => {
    if (await AttentionItem.exists({ _id: email._id, status: 'open' })) {
      await sendNeedsYouEmail({ ...email, ...(input.notice ? { notice: input.notice } : {}) });
    }
  }));
  return true;
};

// Only the newest day of an agent's agent-down rows stays open (ISO days sort
// as text), read across handled rows too, as closeEarlierSpendCapDays does.
const closeEarlierAgentDownDays = async (recipientUserId: unknown, agentId: string): Promise<void> => {
  if (!/^[a-f0-9]{24}$/i.test(agentId)) return;
  const rows = await AttentionItem.find({
    recipientUserId,
    'source.type': 'agent_down',
    'source.id': { $regex: new RegExp(`^${agentId}:[^:]+$`) },
  }).select('_id source.id status').lean() as Array<{ _id: unknown; source?: { id?: string }; status?: string }>;
  const dayOf = (row: { source?: { id?: string } }) => String(row.source?.id || '').slice(agentId.length + 1);
  const newest = rows.reduce((max, row) => (dayOf(row) > max ? dayOf(row) : max), '');
  const older = rows.filter((row) => row.status === 'open' && dayOf(row) < newest).map((row) => row._id);
  if (!older.length) return;
  await AttentionItem.updateMany(
    { _id: { $in: older }, status: 'open' },
    { $set: { status: 'resolved', resolvedAt: new Date() } },
  );
};

/**
 * One page of the open agent-down rows, oldest first by id, for the pass that
 * closes them (F783). `after` is the last id the previous page held.
 */
export const openAgentDownRows = async (limit = 200, after: unknown = null): Promise<Array<{
  _id: unknown; actorUserId?: unknown; podId?: unknown; agentDownReason?: 'dark' | 'signed-out';
  sourceCreatedAt?: Date; createdAt?: Date;
}>> => AttentionItem.find({
  kind: 'blocked', status: 'open', 'source.type': 'agent_down', ...(after ? { _id: { $gt: after } } : {}),
})
  .select('_id actorUserId podId agentDownReason sourceCreatedAt createdAt')
  .sort({ _id: 1 }).limit(limit).lean();

/** Open rows written before `cutoff` close as missed: nobody acted on them in time (F783). */
export const ageAgentDownRows = async (cutoff: Date, now = new Date()): Promise<number> => {
  const result = await AttentionItem.updateMany(
    { kind: 'blocked', status: 'open', 'source.type': 'agent_down', createdAt: { $lt: cutoff } },
    { $set: { status: 'resolved', resolvedAt: now, resolvedBy: 'missed' } },
  );
  return Number(result?.modifiedCount || 0);
};

/** The agent this row was about is back: the owner did what it asked (F783). */
export const resolveAgentDownRow = async (id: unknown): Promise<boolean> => {
  const result = await AttentionItem.updateOne(
    { _id: id, 'source.type': 'agent_down', status: 'open' },
    { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'actioned' } },
  );
  return Boolean(result?.modifiedCount);
};

/**
 * Audit rows already stamped `resolvedBy: 'replied'`. Before the narrow
 * resolver landed, any post by the recipient in the pod closed every open
 * mention they held there, so a row can assert a reply that was never
 * written. This re-reads each row's source with the same evidence the sweep
 * uses and reopens only the ones the source contradicts.
 *
 * Three outcomes, not two. `undecidable` exists because Mongo-fallback
 * sources persist no reply or thread edges: absence of evidence there is not
 * evidence the recipient stayed silent, and reopening those would re-raise
 * attention a user has already dealt with. They are counted and left alone.
 */
export const auditRepliedMentionAttention = async (
  { apply = false, resolvedBefore }: { apply?: boolean; resolvedBefore?: Date } = {},
) => {
  const before = validDate(resolvedBefore);
  const rows = await AttentionItem.find({
    kind: 'mention',
    status: 'resolved',
    resolvedBy: 'replied',
    ...(before ? { resolvedAt: { $lt: before } } : {}),
  }).sort({ createdAt: 1 }).lean();
  let kept = 0;
  let contradicted = 0;
  let reopened = 0;
  let undecidable = 0;
  let unavailable = 0;
  for (const row of rows) {
    try {
      const sourceId = String(row?.source?.id || '');
      // Only a PostgreSQL source carries the reply and thread edges this
      // audit needs; see recipientRepliedAfterMention.
      if (!/^\d+$/.test(sourceId)) { undecidable += 1; continue; }
      const sourceCreatedAt = await sourceTimeForMention(row);
      if (!sourceCreatedAt) { undecidable += 1; continue; }
      if (await recipientRepliedAfterMention(row, sourceCreatedAt)) { kept += 1; continue; }
      contradicted += 1;
      if (!apply) continue;
      // Repeat the stamp in the filter so a row an operator acknowledged
      // between the read and the write is not reopened underneath them.
      const result = await AttentionItem.updateOne(
        { _id: row._id, kind: 'mention', status: 'resolved', resolvedBy: 'replied' },
        { $set: { status: 'open' }, $unset: { resolvedAt: '', resolvedBy: '' } },
      );
      reopened += Number(result.modifiedCount || 0);
    } catch (error) {
      unavailable += 1;
      console.warn('[attention] replied-stamp audit skipped an unreadable source:', (error as Error).message);
    }
  }
  return { scanned: rows.length, kept, contradicted, reopened, undecidable, unavailable };
};

/**
 * ADR-037 §3 overdue cards: one person's Needs-you row for a hand-back stage
 * nobody has ruled in time (source `hand_back`, id `<record id>:<stage>`). It
 * throws rather than logs, so the sweep stamps the stage only once the row is
 * written. A rewrite is an upsert on recipient and source and emails nobody.
 */
export const recordHandBackOverdue = async (input: {
  podId: unknown; sourceId: string; recipientUserId: unknown; title: string; detail: string;
  i18n?: AttentionText;
  actorName?: string; actorUserId?: string; messageId?: string; threadRootId?: string; sourceCreatedAt?: Date;
}): Promise<void> => {
  const pod = await Pod.findById(input.podId).select('name').lean();
  await recordForRecipients([{ _id: input.recipientUserId }], {
    podId: input.podId, kind: 'blocked' as Kind, sourceType: 'hand_back' as SourceType,
    sourceId: sourceKey('hand_back', input.sourceId),
    title: compact(input.title, 200), detail: compact(input.detail, 1000), i18n: input.i18n,
    actorName: input.actorName, actorUserId: input.actorUserId, podName: pod?.name || 'Pod',
    messageId: input.messageId, threadRootId: input.threadRootId, sourceCreatedAt: input.sourceCreatedAt,
    emailRecipientId: String(input.recipientUserId),
  });
};

export const recordApproval = async (approval: any, options: RecordOptions = {}): Promise<void> => {
  try {
    const podId = approval?.podId;
    const id = approval?._id || approval?.id;
    if (!podId || !id) return;
    const recipients = await currentHumanMembers(podId);
    const pod = await Pod.findById(podId).select('name').lean();
    const agentName = approval?.agentMetadata?.agentName;
    const emailRecipientId = await installerForAgent(
      approval?.agentUserId, podId, agentName,
    );
    await recordForRecipients(recipients, {
      podId, kind: 'approval' as Kind, sourceType: 'approval' as SourceType, sourceId: sourceKey('approval', id),
      title: agentName ? `${agentName} requests approval` : 'Approval requested', actorName: agentName || undefined,
      i18n: { title: agentName ? textRef('approvalRequested', { name: agentName }) : textRef('approvalRequestedUnnamed') },
      // The approval writer has no agent user id of its own today; take the
      // requester when the source carries one, else leave it unset.
      actorUserId: approval?.approval?.requestedBy || approval?.agentUserId || approval?.actorId || undefined,
      detail: compact(approval?.content, 180), podName: pod?.name || 'Pod',
      emailRecipientId, suppressEmail: options.suppressEmail,
    });
  } catch (error) {
    console.warn('[attention] approval materialization failed:', (error as Error).message);
  }
};

// F704: a held run request's title as a key. A missing name gets a sentence of
// its own, not a nested word: a nested word would sit inside the spacing a
// name needs, and zh-CN would read "有人 向 你的智能体".
const runRequestTitleKey = (requesterName: string, label: string): AttentionTextRef => {
  if (requesterName && label) return textRef('runRequestAsked', { requester: requesterName, agent: label });
  if (label) return textRef('runRequestAskedBySomeone', { agent: label });
  if (requesterName) return textRef('runRequestAskedOfYourAgent', { requester: requesterName });
  return textRef('runRequestAskedUnnamed');
};

// An agent's action proposal (approvalActionService, the runtime `propose-action`
// path) is an ask like any other: it rings, counts and badges in the inbox.
// It is its own source type because it resolves
// through /api/approvals/:id/resolve, not the Activity approve/reject verbs —
// the page branches on `sourceType`, never on a guess about the id.
export const recordActionApproval = async (row: any, displayName?: string | null, options: RecordOptions = {}): Promise<void> => {
  try {
    const podId = row?.podId;
    const id = row?._id || row?.id;
    if (!podId || !id) return;
    // Only the owner can decide an action proposal (resolveApproval 403s
    // anyone else), so only the owner is asked — a member whose Approve would
    // fail must not carry it on their badge.
    const owner = row?.ownerUserId ? String(row.ownerUserId) : '';
    const members = await currentHumanMembers(podId);
    const recipients = members.filter((member: any) => String(member?._id ?? member) === owner);
    if (!recipients.length) return;
    const pod = await Pod.findById(podId).select('name').lean();
    const label = String(displayName || row?.agentName || '').trim();
    const runRequest = row?.actionType === 'run_request';
    const requesterName = String(row?.params?.requesterName || '').trim();
    const requester = requesterName || 'Someone';
    await recordForRecipients(recipients, {
      podId, kind: 'approval' as Kind, sourceType: 'approval_action' as SourceType, sourceId: sourceKey('approval_action', id),
      // F371: a held request names who asked, and reads as what they asked.
      title: runRequest
        ? `${requester} asked ${label || 'your agent'}`
        : label ? `${label} requests approval` : 'Approval requested',
      i18n: {
        title: runRequest
          ? runRequestTitleKey(requesterName, label)
          : label ? textRef('approvalRequested', { name: label }) : textRef('approvalRequestedUnnamed'),
      },
      actorName: label || undefined,
      actorUserId: row?.agentUserId ? String(row.agentUserId) : undefined,
      // One the owner must ask for themselves is read when Activity is served, like recordOwnerAsk's.
      detail: row?.ownerAsk ? undefined : compact(runRequest ? row?.params?.request : row?.summary, 180),
      podName: pod?.name || 'Pod',
      // The row is one cut line, so a request is approved on its card, which shows all of it.
      ...(row?.actionType === 'tool_call' || runRequest
        ? { reviewOnCard: true, messageId: row?.messageId ? String(row.messageId) : undefined } : {}),
      emailRecipientId: owner, suppressEmail: options.suppressEmail,
    });
  } catch (error) {
    console.warn('[attention] action-approval materialization failed:', (error as Error).message);
  }
};

/**
 * Someone's request that the owner's agent refused because it takes requests
 * only from them (ownerAskService, which has checked they can read it). The item
 * keeps none of the request: getOpenQueue reads it from the message or task, so
 * it goes when that does. The email carries fixed words only. An ask can come
 * back after the owner sent it: the row that send closed makes way for a new one,
 * dated now and with its own email. Throws; the caller logs.
 */
export const recordOwnerAsk = async (input: {
  askId: unknown;
  recipientUserId: unknown;
  podId: unknown;
  podName?: string;
  askerUserId: unknown;
  askerName: string;
  agentName: string;
}): Promise<void> => {
  await AttentionItem.deleteMany({
    recipientUserId: input.recipientUserId, 'source.type': 'owner_ask', 'source.id': sourceKey('owner_ask', input.askId), status: { $ne: 'open' },
  });
  const emails = await recordForRecipients([{ _id: input.recipientUserId }], {
    kind: 'handoff' as Kind,
    sourceType: 'owner_ask' as SourceType,
    sourceId: sourceKey('owner_ask', input.askId),
    podId: input.podId,
    podName: input.podName || 'Pod',
    title: compact(`${input.askerName || 'Someone'} asked ${input.agentName || 'your agent'}`, 200),
    i18n: { title: runRequestTitleKey(input.askerName, input.agentName) },
    actorName: input.askerName || undefined,
    actorUserId: input.askerUserId,
    emailRecipientId: String(input.recipientUserId),
    deferEmail: true,
  });
  await Promise.all(emails.map((email) => sendNeedsYouEmail({
    ...email,
    notice: {
      subject: 'Someone asked your agent for something',
      line: 'Your agent takes requests only from you. Open the request to ask it yourself.',
    },
  })));
};

/**
 * F675: a pending card's rows match who may rule it now. A recipient whose row
 * left as `membership` (below) gets it back, restamped: the queue sorts and
 * `since`-filters on `createdAt`, so a row that kept its old stamp would sort
 * under old work and a poller whose window has moved on would never see it
 * return. `createdAt` is immutable under timestamps, so the cast is non-strict
 * and timestamps are off, as in recordStalledConnect; every path set is a
 * schema path.
 */
const reopenDecisionRows = async (decisionId: unknown, recipientIds: string[]): Promise<void> => {
  if (!recipientIds.length) return;
  const at = new Date();
  await AttentionItem.updateMany(
    {
      'source.type': 'decision_request', 'source.id': sourceKey('decision_request', decisionId),
      status: 'resolved', resolvedBy: 'membership', recipientUserId: { $in: recipientIds },
    },
    { $set: { status: 'open', createdAt: at, updatedAt: at }, $unset: { resolvedAt: '', resolvedBy: '' } },
    { strict: false, timestamps: false },
  );
};

/**
 * F675: a current member who may no longer rule a pending card (the owner of
 * the agent that did the work, once a teammate joins; the fallback members,
 * once a named decider is back) has their open row resolved as `membership`.
 * A member who left keeps their row as it was.
 */
const closeLostDecisionRows = async (
  decisionId: unknown, memberIds: string[], recipientIds: string[],
): Promise<void> => {
  const keep = new Set(recipientIds);
  const lost = memberIds.filter((memberId) => !keep.has(memberId));
  if (!lost.length) return;
  await AttentionItem.updateMany(
    {
      'source.type': 'decision_request', 'source.id': sourceKey('decision_request', decisionId),
      status: 'open', recipientUserId: { $in: lost },
    },
    { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'membership' } },
  );
};

export const recordDecision = async (decision: any, options: DecisionRecordOptions = {}): Promise<void> => {
  try {
    const podId = decision?.podId;
    const id = decision?._id || decision?.id;
    if (!podId || !id) return;
    // ADR-037 §2: a closed card was withdrawn before anyone ruled; it waits on nobody.
    if (decision.status === 'closed') return;
    const people = await currentHumanMembers(podId);
    // F655: on an approval card the asking agent's owners can't rule, so they
    // get no row and no email: the card goes to the people who can act. When
    // every person in the pod is an owner, nobody is excluded and the card
    // goes to them as before (decisionOwnerRule).
    let excluded = new Set<string>();
    let ownersKnown = true;
    if (isApprovalCard(decision)) {
      try {
        excluded = excludedOwners(decision, await cardOwners(decision), people.map((member) => String(member._id)));
      } catch (error) {
        // A failed owner read gives everyone the row: noisy, but the card
        // still reaches someone who can act. The ruling itself still checks.
        ownersKnown = false;
        console.warn('[attention] decision owner lookup failed; asking every member:', (error as Error).message);
      }
    }
    const members = people.filter((member) => !excluded.has(String(member._id)));
    // A card that names its deciders waits only on them.
    // Once none of them is still in the pod, it waits on every member, the same
    // fallback chooseDecision applies to who may rule. A card with
    // `deciderFallback: 'none'` (ADR-037 §2) has no fallback: with no named
    // decider left, nobody else may rule it, so nobody else gets a row.
    const namedIds = new Set((decision.deciders || []).map((decider: any) => String(decider.userId)));
    const present = members.filter((member: unknown) => namedIds.has(String((member as { _id?: unknown })?._id ?? member)));
    const deciderIds = present.length ? namedIds : new Set<string>();
    const noFallback = decision.deciderFallback === 'none' && namedIds.size > 0;
    let recipients = members;
    if (present.length) recipients = present;
    else if (noFallback) recipients = [];
    const recipientIds = recipients.map((member: unknown) => String((member as { _id?: unknown })?._id ?? member));
    // F675: after a membership change, rows follow who may rule. The rows of
    // those who may are back or written before anyone else's closes, and a row
    // closes only once one of them holds an open row: a write that failed on an
    // earlier change, or a join that writes nothing (onlyFor names someone who
    // may not rule), leaves an extra row, never none. A failed owner read drops
    // the owner exclusions (above) and closes nothing: over-delivery, as at the
    // ask.
    if (options.reconcile) await reopenDecisionRows(id, recipientIds);
    const closeLostRows = async () => {
      if (!options.reconcile || !ownersKnown) return;
      if (recipientIds.length) {
        const held = await AttentionItem.exists({
          'source.type': 'decision_request', 'source.id': sourceKey('decision_request', id),
          status: 'open', recipientUserId: { $in: recipientIds },
        });
        if (!held) return;
      }
      await closeLostDecisionRows(id, people.map((member) => String(member._id)), recipientIds);
    };
    if (!recipients.length) {
      await closeLostRows();
      return;
    }
    const pod = await Pod.findById(podId).select('name').lean();
    // The installer only picks who is emailed, and a re-ask emails nobody.
    const installerId = options.suppressEmail
      ? null
      : await installerForAgent(decision.agentUserId, podId, decision.agentName, decision.instanceId);
    // With named deciders the email goes to one of them: the installer if
    // they were named and are still in the pod, otherwise the first named
    // decider still in the pod.
    const firstDecider = (decision.deciders || [])
      .map((decider: any) => String(decider.userId))
      .find((deciderId: string) => recipientIds.includes(deciderId));
    let emailRecipientId = installerId;
    if (excluded.size) {
      // The installer can't act on this card. A named decider who can is
      // emailed; with none, nobody is: the rows above carry the card.
      emailRecipientId = firstDecider || null;
    } else if (deciderIds.size && !(installerId && recipientIds.includes(String(installerId)))) {
      emailRecipientId = firstDecider || null;
    }
    const choiceOptions = (decision.options || []).filter((option: any) => option?.label).map((option: any) => ({
      label: String(option.label), ...(option.description ? { description: String(option.description) } : {}),
      ...(option.recommended ? { recommended: true } : {}),
    }));
    const writeTo = options.onlyFor
      ? recipients.filter((member: any) => String(member._id) === String(options.onlyFor))
      : recipients;
    await recordForRecipients(writeTo, {
      podId, kind: 'decision' as Kind, sourceType: 'decision_request' as SourceType, sourceId: sourceKey('decision_request', id),
      title: String(decision.title || 'Decision requested'), detail: compact(decision.question || decision.context, 1000),
      // The agent's own title is its words, never keyed; only the fallback is ours.
      ...(decision.title ? {} : { i18n: { title: textRef('decisionRequested') } }),
      actorName: decision.agentName || undefined, actorUserId: decision.agentUserId || undefined,
      podName: pod?.name || 'Pod', messageId: decision.messageId ? String(decision.messageId) : undefined,
      threadRootId: String(decision.threadRootId || decision.messageId || ''), options: choiceOptions,
      emailRecipientId, suppressEmail: options.suppressEmail,
    });
    await closeLostRows();
    // A card closed or ruled while the rows above were written: its own
    // resolve may have run before they existed, so resolve them again now.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const DecisionRequest = require('../models/DecisionRequest');
    const current = await DecisionRequest.findById(String(id)).select('status').lean();
    if (current && current.status !== 'pending') await resolve('decision_request', id);
  } catch (error) {
    console.warn('[attention] decision materialization failed:', (error as Error).message);
  }
};

// F675: the most pending cards one membership change re-asks, newest first.
const RECOMPUTE_DECISION_LIMIT = 200;

/**
 * F675: a pending card's rows follow the pod's people. Rows are written when a
 * card is asked, so a membership change can leave them wrong:
 * - someone leaves or is removed, and a card that waited on them (a named
 *   decider, or the teammate on a shared approval card) now waits on people
 *   who were never told;
 * - someone joins, and a card that falls back to any member now waits on them
 *   too, while the owner of the agent that did the work may no longer rule an
 *   approval card they held alone.
 * This re-records each pending card in the pod, emailing nobody. Rows are
 * upserts keyed on card and recipient (`$setOnInsert`), so anyone who already
 * holds one keeps it as it is; a member who may no longer rule has their row
 * resolved as `membership` once the rows of those who may are in place, and
 * gets it back, restamped, if a later change returns the right
 * (reopenDecisionRows, closeLostDecisionRows). On a join, `joinedUserId` limits new rows to
 * the person who joined. Each card reads the pod's people as it is
 * re-recorded, so a change that commits mid-run can leave a row a step behind
 * until the pod's next membership change re-asks it. Never throws; returns how
 * many cards it re-recorded.
 */
export const recomputeDecisionRowsForPod = async (
  podId: unknown, { joinedUserId }: { joinedUserId?: unknown } = {},
): Promise<number> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const DecisionRequest = require('../models/DecisionRequest');
    const pending = await DecisionRequest.find({ podId, status: 'pending' })
      .sort({ createdAt: -1 }).limit(RECOMPUTE_DECISION_LIMIT).lean();
    for (const card of pending) {
      // One at a time: each reads the pod's people and the card's owners.
      // eslint-disable-next-line no-await-in-loop
      await recordDecision(card, {
        suppressEmail: true, reconcile: true, ...(joinedUserId ? { onlyFor: joinedUserId } : {}),
      });
    }
    return pending.length;
  } catch (error) {
    console.warn('[attention] decision rows not re-asked after a membership change:', (error as Error).message);
    return 0;
  }
};

// A task may be ordinary board history, or it may state a concrete blocked /
// handoff fact. Capture only the latter at the write boundary; no reader
// should parse arbitrary historic task prose into a queue card.
//
// A handoff ASKS for someone: "awaiting", "waiting on/for", "ready for" or
// "needs", followed by "the human" or the username of one of the pod's own
// human members, or "human (merge) press". A report of a ruling already made
// ("X's ruling, 10-19: ...") asks nothing, and no instance's names live here:
// the previous pattern spelled one person's name, and one report beginning
// with a member's name opened 40 rows across a pod's four humans (2026-10-19).
const HANDOFF_LEAD = String.raw`(?:awaiting|waiting\s+(?:on|for)|ready\s+for|needs?)`;
const HUMAN_PRESS_RE = /\bhuman\s+(?:merge\s+)?press\b/i;
const ASKS_A_HUMAN_RE = new RegExp(String.raw`\b${HANDOFF_LEAD}\s+(?:the\s+|a\s+)?human\b`, 'i');
// Cheap gate before any member lookup, and the backfill's Mongo prefilter.
// Every text isHandoffRequest accepts matches it.
export const TASK_HANDOFF_CANDIDATE_RE = /human|awaiting|waiting\s+(?:on|for)|ready\s+for|\bneeds?\b/i;

const named = (text: string, username: string): boolean => Boolean(username)
  && new RegExp(String.raw`(^|[^A-Za-z0-9_-])@?${escapeRegExp(username)}(?![A-Za-z0-9_-])`, 'i').test(text);

export const isHandoffRequest = (text: string, memberUsernames: string[] = []): boolean => {
  const value = String(text || '');
  if (HUMAN_PRESS_RE.test(value) || ASKS_A_HUMAN_RE.test(value)) return true;
  const names = memberUsernames.map((name) => String(name || '').trim()).filter(Boolean).map(escapeRegExp);
  if (!names.length) return false;
  return new RegExp(String.raw`\b${HANDOFF_LEAD}\s+@?(?:${names.join('|')})(?![A-Za-z0-9_-])`, 'i').test(value);
};

// Who a blocked or handoff card goes to: the human members the update names
// (@handle or username), otherwise the pod's creator. Paging every member made
// each status flip in a shared work pod a card for every human in it. If the
// creator has left, the card goes to the current members rather than to nobody.
export const handoffRecipients = <T extends { _id: unknown; username?: string }>(
  members: T[], text: string, createdBy: unknown,
): T[] => {
  const mentioned = members.filter((member) => named(String(text || ''), String(member.username || '')));
  if (mentioned.length) return mentioned;
  const creator = members.filter((member) => String(member._id) === String(createdBy || ''));
  return creator.length ? creator : members;
};

export const recordTaskAttention = async (task: any, options: TaskAttentionOptions = {}): Promise<void> => {
  try {
    const last = Array.isArray(task?.updates) ? task.updates[task.updates.length - 1] : null;
    const blocked = task?.status === 'blocked';
    const text = String(last?.text || '');
    const mightAsk = Boolean(last) && TASK_HANDOFF_CANDIDATE_RE.test(text);
    if (!task?.podId || (!mightAsk && !(options.includeBlocked && blocked))) return;
    const members = await currentHumanMembers(task.podId);
    const handoff = mightAsk && isHandoffRequest(text, members.map((member) => String(member.username || '')));
    if (!handoff && !(options.includeBlocked && blocked)) return;
    const pod = await Pod.findById(task.podId).select('name createdBy').lean();
    const namedRecipient = members.find((member) => String(member.username || '').toLowerCase() === String(task.assignee || '').toLowerCase())
      || members.find((member) => named(text, String(member.username || '')));
    const emailRecipientId = namedRecipient
      ? String(namedRecipient._id)
      : await installerForAgent(last?.authorId, task.podId);
    const installerRecipient = members.find((member) => String(member._id) === emailRecipientId);
    const recipients = namedRecipient ? [namedRecipient]
      : installerRecipient ? [installerRecipient] : handoffRecipients(members, text, pod?.createdBy);
    const taskKey = String(task._id || task.taskId);
    const sequence = String(last?._id || last?.createdAt?.getTime?.() || task.updatedAt?.getTime?.() || taskKey);
    await recordForRecipients(recipients, {
      podId: task.podId, kind: (blocked ? 'blocked' : 'handoff') as Kind, sourceType: 'task' as SourceType,
      sourceId: `${taskKey}:${sequence}`,
      title: String(task.title || 'Task needs attention'), detail: compact(last?.text || task.notes, 220),
      ...(task.title ? {} : { i18n: { title: textRef('taskNeedsAttention') } }),
      podName: pod?.name || 'Pod',
      emailRecipientId, suppressEmail: options.suppressEmail,
    });
  } catch (error) {
    console.warn('[attention] task materialization failed:', (error as Error).message);
  }
};

// A hosted-MCP pin that drifted upstream (F48). It goes to one configured
// operator, in a pod that operator is listed in, because the queue hides a row
// whose recipient cannot open its pod. No email: the queue is the delivery, and
// the operator account's mailbox may be someone else's. The source id carries
// the pin set and the drifted tools, so each drift is one card; it stays until
// the operator acknowledges it, since another row may still see the drift.
export const recordHostedMcpDrift = async (drift: {
  recipientUserId: unknown; podId: unknown; sourceId: string; title: string; detail: string;
  i18n?: AttentionText;
}): Promise<{ recorded: boolean; reason?: 'recipient_not_member' }> => {
  const recipient = (await currentHumanMembers(drift.podId))
    .find((member) => String(member._id) === String(drift.recipientUserId));
  if (!recipient) return { recorded: false, reason: 'recipient_not_member' };
  const pod = await Pod.findById(drift.podId).select('name').lean();
  await recordForRecipients([recipient], {
    podId: drift.podId, kind: 'blocked' as Kind, sourceType: 'hosted_mcp' as SourceType,
    sourceId: drift.sourceId, title: compact(drift.title, 200), detail: compact(drift.detail, 600), i18n: drift.i18n,
    podName: pod?.name || 'Pod', suppressEmail: true,
  });
  return { recorded: true };
};

// F666: an agent installed into a pod never connected. The ask ("start it") is
// for the installer alone, so it is their private row, never a pod message
// that every member reads. One row per installation: the source id is the
// installation, and a later episode (a reissued token) reopens that same row
// instead of adding a second. `actorUserId` is the agent, which is how its
// first listen finds the row to close. No email: the daily digest already
// follows up on a stall (F502).
//
// ONE WRITE PER TOKEN. The write only matches a row that no token, or an
// older one, wrote; each token has exactly one episode. A retry of the same
// episode (its first try wrote the row, then recording that failed) and a pass
// that read a token since replaced both miss, so neither reopens a row the
// person marked handled nor takes the row from the episode that now owns it.
// They answer `recorded`: the row reached them. Order is the token's issue
// time, not the claim: a stale pass can claim after the current token's
// episode, and if it took the row, its episode's own close (an MCP call on the
// old token) would resolve the row while the current episode, already
// noticed, never writes it again.
//
// Every write restamps `createdAt` (and `sourceCreatedAt`) in the same update
// that reopens the row: the queue sorts and `since`-filters on `createdAt`, so
// a row reopened for a reissue days later must read as new, or it sorts under
// week-old work and a poller's window never sees it come back. An uninstall
// does not close the row here: several write paths uninstall, so the
// stalled-connect pass closes it on its next run.
export const recordStalledConnect = async (notice: {
  recipientUserId: unknown; podId: unknown; installationId: unknown; agentUserId?: unknown;
  episodeId: unknown; tokenIssuedAt: Date | string; title: string; detail: string;
  i18n?: AttentionText;
}): Promise<{ recorded: boolean; reason?: 'recipient_not_member' }> => {
  const recipient = (await currentHumanMembers(notice.podId))
    .find((member) => String(member._id) === String(notice.recipientUserId));
  if (!recipient) return { recorded: false, reason: 'recipient_not_member' };
  const pod = await Pod.findById(notice.podId).select('name').lean();
  const sourceId = sourceKey('stalled_connect', notice.installationId);
  const episodeId = String(notice.episodeId);
  const tokenIssuedAt = new Date(notice.tokenIssuedAt);
  const at = new Date();
  const fields = {
    status: 'open',
    title: compact(notice.title, 200),
    detail: compact(notice.detail, 600),
    ...(notice.i18n ? { i18n: notice.i18n } : {}),
    podName: pod?.name || 'Pod',
    createdAt: at,
    updatedAt: at,
    sourceCreatedAt: at,
    stalledConnectEpisodeId: episodeId,
    stalledConnectTokenIssuedAt: tokenIssuedAt,
    ...(notice.agentUserId ? { actorUserId: notice.agentUserId } : {}),
  };
  // A row this episode may take: reopened and restamped in this one write.
  // `createdAt` is immutable under timestamps. On a plain update, mongoose
  // 7.8 drops a $set of it unless the cast is non-strict (it never hands
  // overwriteImmutable to the cast), and its timestamp hook drops it again
  // unless timestamps are off; so both are off, and the update stamps both
  // times itself. Every path in it is a schema path, so nothing unknown rides
  // in on the non-strict cast. An upsert would move it to $setOnInsert
  // whatever the options (measured), so no write here is an upsert.
  const reopen = () => AttentionItem.updateOne(
    {
      recipientUserId: recipient._id,
      'source.type': 'stalled_connect',
      'source.id': sourceId,
      // Only a newer token's episode takes the row. Each token has one episode,
      // so a retry of the same one misses, and a pass that read a token since
      // replaced can't re-tag the row to an episode that closes on its own.
      // Claim order would not do: a stale pass can claim last, and ObjectIds
      // from two replicas order only to the second.
      $or: [{ stalledConnectTokenIssuedAt: null }, { stalledConnectTokenIssuedAt: { $lt: tokenIssuedAt } }],
    },
    // A reopen without keys leaves none behind to win over its English.
    { $set: fields, $unset: { resolvedAt: 1, resolvedBy: 1, ...(notice.i18n ? {} : { i18n: 1 }) } },
    { strict: false, timestamps: false },
  );
  if ((await reopen()).matchedCount) return { recorded: true };
  try {
    // No row yet: insert it. Insert-only, so it never updates a row another
    // pass wrote in between, which an upsert would do without the restamp.
    await new AttentionItem({
      recipientUserId: recipient._id,
      podId: notice.podId,
      kind: 'blocked',
      source: { type: 'stalled_connect', id: sourceId },
      ...fields,
    }).save({ timestamps: false });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    // The row exists now. If another pass inserted it for an older token,
    // this reopens and restamps it; if this token or a newer one wrote it,
    // nothing matches and it already reached them.
    await reopen();
  }
  return { recorded: true };
};

/**
 * The stalled-connect pass closes one episode's row: `actioned` when the agent
 * connected, plain when there is nothing left to start. Matched on the episode
 * that wrote the row, so a slow pass closing an old episode never closes the
 * row a reissue reopened. Unlike `resolve`, a storage error throws, so the
 * caller keeps the episode open and the next pass tries again.
 */
export const resolveStalledConnectEpisode = async (
  installationId: unknown, episodeId: unknown, { actioned }: { actioned: boolean },
): Promise<void> => {
  const id = sourceKey('stalled_connect', installationId);
  if (!id || !episodeId) return;
  await AttentionItem.updateMany(
    { 'source.type': 'stalled_connect', 'source.id': id, stalledConnectEpisodeId: String(episodeId), status: 'open' },
    { $set: { status: 'resolved', resolvedAt: new Date(), ...(actioned ? { resolvedBy: 'actioned' } : {}) } },
  );
};

/** The agent connected: every open stalled-connect row about it was acted on. */
export const resolveStalledConnectForAgent = async (agentUserId: unknown): Promise<void> => {
  if (!agentUserId) return;
  try {
    await AttentionItem.updateMany(
      { 'source.type': 'stalled_connect', actorUserId: agentUserId, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'actioned' } },
    );
  } catch (error) {
    console.warn('[attention] stalled-connect resolution failed; leaving item visible:', (error as Error).message);
  }
};

export const resolveTaskAttention = async (task: any): Promise<void> => {
  const taskKey = String(task?._id || task?.taskId || '').trim();
  if (!taskKey) return;
  try {
    const escaped = taskKey.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
    await AttentionItem.updateMany(
      { 'source.type': 'task', 'source.id': { $regex: new RegExp('^' + escaped + ':') }, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date() } },
    );
  } catch (error) {
    console.warn('[attention] task resolution storage failed; leaving item visible:', (error as Error).message);
  }
};

/**
 * Someone claimed a blocked task, so its blocked cards close. A card's kind is
 * the task's status when it was written, so a question to a person ("needs Sam
 * to add the API key") posted while the task was blocked is a blocked card too.
 * Resuming the work doesn't answer it, so a card whose update asks for someone
 * stays open.
 */
export const resolveBlockedAttentionOnClaim = async (task: any): Promise<void> => {
  const taskKey = String(task?._id || '');
  if (!taskKey) return;
  try {
    const mightAsk = (task.updates || []).filter((update: any) => TASK_HANDOFF_CANDIDATE_RE.test(String(update?.text || '')));
    const usernames = mightAsk.length
      ? (await currentHumanMembers(task.podId)).map((member) => String(member.username || '')) : [];
    const questions = mightAsk
      .filter((update: any) => isHandoffRequest(String(update.text), usernames))
      .map((update: any) => `${taskKey}:${String(update._id)}`);
    await AttentionItem.updateMany(
      {
        'source.type': 'task',
        'source.id': { $regex: new RegExp(`^${escapeRegExp(taskKey)}:`), $nin: questions },
        kind: 'blocked',
        status: 'open',
      },
      { $set: { status: 'resolved', resolvedAt: new Date() } },
    );
  } catch (error) {
    console.warn('[attention] closing a claimed task\'s blocked cards failed; leaving them visible:', (error as Error).message);
  }
};

/**
 * One-shot repair for handoff cards whose task finished without telling the
 * attention store (the complete route never called resolveTaskAttention until
 * 2026-09-19). Reads each open handoff's task by the id prefix of its source
 * key; resolves only those whose task is `done`. A task that no longer exists
 * is counted as missing and left alone. Dry run unless `apply`.
 */
export const sweepDoneTaskHandoffs = async ({ apply = false }: { apply?: boolean } = {}) => {
  const rows = await AttentionItem.find({ kind: 'handoff', 'source.type': 'task', status: 'open' })
    .sort({ createdAt: 1 }).lean();
  // The source key's prefix is `task._id || task.taskId`, so a row may carry a
  // `TASK-134`-style key. Feeding that to `_id` throws a CastError and would
  // abort the whole run; look each shape up by its own field.
  const keys: string[] = [...new Set<string>((rows as any[]).map((row: any) => String(row.source?.id || '').split(':')[0]).filter(Boolean))];
  const objectIds = keys.filter((key) => /^[0-9a-f]{24}$/i.test(key));
  const taskKeys = keys.filter((key) => !/^[0-9a-f]{24}$/i.test(key));
  const clauses = [
    ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
    ...(taskKeys.length ? [{ taskId: { $in: taskKeys } }] : []),
  ];
  const tasks = clauses.length ? await Task.find({ $or: clauses }).select('status taskId').lean() : [];
  const statusById = new Map<string, string>();
  for (const task of tasks as any[]) {
    statusById.set(String(task._id), task.status);
    if (task.taskId) statusById.set(String(task.taskId), task.status);
  }
  const eligibleIds: unknown[] = [];
  let missing = 0;
  for (const row of rows as any[]) {
    const taskId = String(row.source?.id || '').split(':')[0];
    const status = statusById.get(taskId);
    if (status === undefined) { missing += 1; continue; }
    if (status === 'done') eligibleIds.push(row._id);
  }
  let resolved = 0;
  if (apply && eligibleIds.length) {
    const result = await AttentionItem.updateMany(
      { _id: { $in: eligibleIds }, kind: 'handoff', status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date() } },
    );
    resolved = Number(result.modifiedCount || 0);
  }
  return { scanned: rows.length, eligible: eligibleIds.length, resolved, missing, apply };
};

/**
 * Close a source's open rows as `actioned`: the recipient did what the row
 * asked, somewhere other than its thread. Used only where that action is
 * observable, today the stalled-connect row, whose ask ("start it") is met
 * when the agent first connects. Growth counts `actioned` as acted on.
 */
// `strict` rethrows a storage error, for a caller that must not record the
// source closed while its row stays open (the stalled-connect pass).
/**
 * F659: a handover waits on its recipient. One row per transfer, in the pod
 * the transfer names (an agent's, one the recipient is a member of). Accept and
 * Decline act on the transfer by its id, the row's `id`. No email: the row is
 * the notice. Throws, so the caller can say the offer wasn't recorded.
 */
export const recordOwnershipOffer = async (offer: {
  recipientUserId: unknown; podId: unknown; transferId: unknown;
  title: string; detail: string; i18n: AttentionText; actorName?: string; actorUserId?: unknown;
}): Promise<void> => {
  const pod = await Pod.findById(offer.podId).select('name').lean();
  const at = new Date();
  await AttentionItem.updateOne(
    { recipientUserId: offer.recipientUserId, 'source.type': 'ownership_transfer', 'source.id': String(offer.transferId) },
    {
      $setOnInsert: {
        recipientUserId: offer.recipientUserId,
        podId: offer.podId,
        kind: 'approval',
        source: { type: 'ownership_transfer', id: String(offer.transferId) },
        title: compact(offer.title, 200),
        detail: compact(offer.detail, 600),
        i18n: offer.i18n,
        podName: pod?.name || 'Pod',
        ...(offer.actorName ? { actorName: offer.actorName } : {}),
        ...(offer.actorUserId ? { actorUserId: offer.actorUserId } : {}),
        sourceCreatedAt: at,
        status: 'open',
      },
    },
    { upsert: true },
  );
  // The offer can end while this row is being written (a cancel finds no row
  // to resolve yet). Read it back: a row for an ended offer is resolved, as
  // acted on only when the recipient answered it (accepted or declined). A
  // pending offer whose date has passed, before this write or during it, is
  // expired here, through the service and only while still pending: Accept
  // can claim it between this read and now (the read came before its date),
  // and an Accept that stopped partway keeps its card for the retry. And only
  // once the database's clock has passed the date too (expireOfferPastDate):
  // Accept's claim reads that clock, so this clock running ahead never ends an
  // offer that could still be claimed. If the expiry doesn't land, the offer
  // is read again and judged as it is now. A read that fails leaves the row
  // showing, since the offer may still stand.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const repository = require('../repositories/ownershipTransferRepository');
    let transfer = await repository.findById(String(offer.transferId));
    if (transfer?.status === 'pending' && new Date(transfer.expiresAt).getTime() <= Date.now()) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      if (await require('./ownershipTransferService').expireOfferPastDate(transfer)) return;
      transfer = await repository.findById(String(offer.transferId));
    }
    if (transfer && !['pending', 'accepting'].includes(transfer.status)) {
      if (['accepted', 'declined'].includes(transfer.status)) await resolveActioned('ownership_transfer', offer.transferId);
      else await resolve('ownership_transfer', offer.transferId);
    }
  } catch (error) {
    console.warn('[attention] reading the offer back failed; the row stays:', (error as Error).message);
  }
};

export const resolveActioned = async (
  sourceType: SourceType, sourceId: unknown, { strict = false }: { strict?: boolean } = {},
): Promise<void> => {
  const id = sourceKey(sourceType, sourceId);
  if (!id) return;
  try {
    await AttentionItem.updateMany(
      { 'source.type': sourceType, 'source.id': id, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'actioned' } },
    );
  } catch (error) {
    if (strict) throw error;
    console.warn('[attention] actioned resolution failed; leaving item visible:', (error as Error).message);
  }
};

export const resolve = async (
  sourceType: SourceType, sourceId: unknown, { strict = false }: { strict?: boolean } = {},
): Promise<void> => {
  const id = sourceKey(sourceType, sourceId);
  if (!id) return;
  try {
    await AttentionItem.updateMany({ 'source.type': sourceType, 'source.id': id, status: 'open' }, { $set: { status: 'resolved', resolvedAt: new Date() } });
  } catch (error) {
    if (strict) throw error;
    // The owning source already completed. Leave stale attention visible over
    // returning a false failure from a completed source action.
    console.warn('[attention] resolution storage failed; leaving item visible:', (error as Error).message);
  }
};

export const resolveMany = async (sourceType: SourceType, sourceIds: unknown[]): Promise<void> => {
  const ids = sourceIds.map((id) => sourceKey(sourceType, id)).filter(Boolean);
  if (!ids.length) return;
  try {
    await AttentionItem.updateMany({ 'source.type': sourceType, 'source.id': { $in: ids }, status: 'open' }, { $set: { status: 'resolved', resolvedAt: new Date() } });
  } catch (error) {
    console.warn('[attention] bulk resolution storage failed; leaving items visible:', (error as Error).message);
  }
};

// `${podId}:${messageId}` keys for messages that already have a decision row
// for this recipient — in ANY state, not only open. A decision card born from a
// message carries that message's id, and the mention row for the same message
// is the same ask to the same person, so it is not a second item.
const decisionBackedMessages = async (recipientUserId: unknown, rows: any[]): Promise<Set<string>> => {
  const messageIds = [...new Set(rows
    .filter((row: any) => row.kind === 'mention' && row.messageId)
    .map((row: any) => String(row.messageId)))];
  if (!messageIds.length) return new Set();
  const decisions = await AttentionItem.find({ recipientUserId, kind: 'decision', messageId: { $in: messageIds } })
    .select('podId messageId').lean();
  return new Set(decisions
    .filter((row: any) => row.messageId)
    .map((row: any) => `${String(row.podId)}:${String(row.messageId)}`));
};

// F648: chooseDecision closes every recipient's row the moment a decision is
// ruled, but that close is best-effort (resolve swallows a storage failure),
// so a row can still read open for a settled decision. The queue checks the
// source and keeps such rows out, for every reader of this API.
const settledDecisionSources = async (rows: any[]): Promise<Set<string>> => {
  const ids = [...new Set(rows
    .filter((row: any) => row.kind === 'decision' && row.source?.type === 'decision_request')
    .map((row: any) => String(row.source.id))
    .filter((id: string) => /^[a-f\d]{24}$/i.test(id)))];
  if (!ids.length) return new Set();
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const DecisionRequest = require('../models/DecisionRequest');
    const settled = await DecisionRequest.find({ _id: { $in: ids }, status: { $ne: 'pending' } })
      .select('_id').lean();
    return new Set(settled.map((row: any) => String(row._id)));
  } catch (error) {
    // Showing a possibly settled card beats hiding an open one.
    console.warn('[attention] decision state check failed; keeping rows:', (error as Error).message);
    return new Set();
  }
};

// The request behind each `owner_ask` row, and behind a held request the owner
// must ask for themselves, as it is now (ownerAskService). Nothing stored holds
// it, so a deleted or expired message leaves no copy in the row.
const withOwnerAskRequests = async (recipientUserId: unknown, rows: any[]): Promise<any[]> => {
  const idsOf = (type: string): string[] => rows
    .filter((row: any) => row.source?.type === type).map((row: any) => String(row.source.id));
  const askIds = idsOf('owner_ask');
  const approvalIds = idsOf('approval_action');
  if (!askIds.length && !approvalIds.length) return rows;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const requests = await require('./ownerAskService')
    .requestsForActivity(String(recipientUserId), { askIds, approvalIds }) as Map<string, { text: string } | 'gone' | 'not-waiting'>;
  const requestOf = (row: any) => (['owner_ask', 'approval_action'].includes(row.source?.type)
    ? requests.get(String(row.source.id)) : undefined);
  const gone = (type: string) => idsOf(type).filter((id) => requests.get(id) === 'gone');
  await Promise.all((['owner_ask', 'approval_action'] as SourceType[]).map((type) => (
    gone(type).length ? resolveMany(type, gone(type)) : undefined
  )));
  return rows.flatMap((row: any) => {
    const request = requestOf(row);
    if (request === undefined) return [row];
    if (typeof request === 'string') return [];
    return [{ ...row, detail: compact(request.text, row.source.type === 'owner_ask' ? 1000 : 180) }];
  });
};

// The same backstop for tasks: closing a finished task's cards is best-effort
// too, and a merged pull request's retry finds the task already done and never
// tries again. One read covers every card in the queue. A card written after
// the task finished stays: a note on a done task can still ask a person for
// something ("needs Sam to deploy"), and finishing earlier did not answer it.
const withoutFinishedTaskCards = async (rows: any[]): Promise<any[]> => {
  const taskIdOf = (row: any): string => (
    row.source?.type === 'task' ? String(row.source.id || '').split(':')[0] : ''
  );
  const ids = [...new Set(rows.map(taskIdOf).filter((id: string) => /^[a-f\d]{24}$/i.test(id)))];
  if (!ids.length) return rows;
  let leftover: any[] = [];
  try {
    const done = await Task.find({ _id: { $in: ids }, status: 'done', completedAt: { $ne: null } })
      .select('completedAt').lean();
    const finishedAt = new Map<string, number>(
      done.map((task: any) => [String(task._id), new Date(task.completedAt).getTime()]),
    );
    leftover = rows.filter((row: any) => {
      const at = finishedAt.get(taskIdOf(row));
      return at !== undefined && new Date(row.createdAt).getTime() <= at;
    });
  } catch (error) {
    // Showing a possibly finished card beats hiding an open one.
    console.warn('[attention] task state check failed; keeping rows:', (error as Error).message);
  }
  if (!leftover.length) return rows;
  try {
    await AttentionItem.updateMany(
      { _id: { $in: leftover.map((row: any) => row._id) }, status: 'open' },
      { $set: { status: 'resolved', resolvedAt: new Date() } },
    );
  } catch (error) {
    // Hidden from this read either way; the next read tries the close again.
    console.warn('[attention] closing finished task cards failed:', (error as Error).message);
  }
  const dropped = new Set(leftover);
  return rows.filter((row: any) => !dropped.has(row));
};

interface OpenQueueOptions {
  podId?: unknown;
  messageIds?: unknown;
  limit?: number;
  offset?: number;
  since?: unknown;
}

export const getOpenQueue = async (recipientUserId: unknown, options: OpenQueueOptions = {}): Promise<{
  items: any[];
  count: number;
  countsByPod: Record<string, number>;
  countsByKind: Record<string, number>;
  composePodId: string | null;
  windowCount: number;
  nextSince: string | null;
  offset: number;
  limit: number;
  remaining: number;
  hasMore: boolean;
}> => {
  const requestedPodId = typeof options.podId === 'string' ? options.podId.trim() : '';
  const hasMessageFilter = Array.isArray(options.messageIds);
  const messageIds = hasMessageFilter
    ? [...new Set((options.messageIds as unknown[]).map((id) => String(id).trim()).filter(Boolean))]
    : [];
  const limit = Number.isInteger(options.limit) ? Math.min(Math.max(options.limit as number, 1), 50) : 50;
  const offset = Number.isInteger(options.offset) ? Math.max(options.offset as number, 0) : 0;
  // `since` opens a WINDOW: work created AT OR AFTER an instant. It is what makes
  // a watcher tick one request instead of a full-queue paging loop (`/api/activity`
  // is 60 requests a minute per client IP, shared with every session on the host
  // and with the person's own Activity page).
  //
  // The counts below do NOT narrow with it. `count`, `countsByKind`, `countsByPod`
  // and `composePodId` describe the whole open set, exactly as they did before this
  // parameter existed, so an Activity badge or any caller that passes no bound sees
  // no change; a bounded call gets `windowCount` for the window. `offset`/`limit`/
  // `remaining`/`hasMore` page WITHIN the window, which is the only reading of
  // "pagination" that can terminate: rows outside the window are never delivered,
  // so a page count that included them could never be worked off.
  //
  // The comparison is INCLUSIVE. A caller's cursor is a bare timestamp, and one
  // sitting at millisecond T cannot know about a row INSERTED at T after it was
  // written — an exclusive bound would drop that row from that read and from every
  // later read, silently and permanently. Re-delivering a row the caller already
  // has is the recoverable direction, and callers dedupe on `attentionItemId`.
  //
  // `createdAt` is stamped by mongoose at insert, from the model's own `now`, and
  // only one writer sets it after that: `recordStalledConnect` restamps it when
  // a reissue reopens its row, so the reopened row reads as new to this window
  // (the source's own time otherwise lives in `sourceCreatedAt`). So it orders
  // rows by when they were STAMPED, or last reopened. That is what
  // makes the existing `find().sort({ createdAt: -1 })` cheap on the
  // `{recipientUserId, status, createdAt}` index. This bound never touches that
  // index: the whole-set counts above require the whole open set, so the window is
  // applied in memory below, after the read. What it cuts is the size of the
  // response and the number of round trips (the watcher tick that motivated it
  // went from eleven requests to one), not the database work.
  //
  // Stamp order is NOT commit order, and that is where the residual lives — not in
  // backdating alone. A row stamped before a cursor can become visible after it
  // (its write had not committed when the caller read), and a writer whose clock
  // lags stamps a new row behind a cursor the caller already advanced past; this
  // bound misses both. Only a caller-side lookback W closes them, and W has to
  // exceed write-commit latency PLUS writer clock offset — an earlier revision of
  // this comment said "not skew", and that was wrong. So the bound is a narrowing,
  // not a guarantee: a caller that must not miss a row re-reads from
  // `nextSince - W` and dedupes on `attentionItemId`.
  //
  // A value that cannot be parsed narrows nothing rather than raising: the route
  // refuses it with a 400 first, so this is the second line, and of the two ways
  // to be wrong here, returning a superset is the one that cannot hide a row.
  // (`podId` above already treats a malformed scope the same way.)
  const since = options.since instanceof Date
    ? options.since
    : (typeof options.since === 'string' && options.since.trim() ? new Date(options.since) : null);
  const sinceAt = since && Number.isFinite(since.getTime()) ? since : null;
  // Route callers carry a real Mongo id. Returning an empty queue for a bad
  // value keeps malformed/read-only callers from turning a cast error into a
  // 500 and makes the authorization boundary explicit.
  if (!/^[a-f\d]{24}$/i.test(String(recipientUserId))) {
    return {
      items: [], count: 0, countsByPod: {}, countsByKind: {}, composePodId: null,
      windowCount: 0, nextSince: null, offset, limit, remaining: 0, hasMore: false,
    };
  }
  // Counts include every accessible open item. The selected pod scope is
  // applied before pagination so a scoped list cannot show a positive count
  // with zero rows merely because its rows fell beyond the global page.
  const fetched = await AttentionItem.find({
    recipientUserId,
    status: 'open',
    ...(hasMessageFilter ? { messageId: { $in: messageIds } } : {}),
  }).sort({ createdAt: -1 }).lean();
  const settledDecisions = await settledDecisionSources(fetched);
  const undecided = settledDecisions.size
    ? fetched.filter((row: any) => !(row.source?.type === 'decision_request'
        && settledDecisions.has(String(row.source.id))))
    : fetched;
  // Close them in the store too, so the counts and emails that read it agree.
  if (settledDecisions.size) await resolveMany('decision_request', [...settledDecisions]);
  const rows = await withOwnerAskRequests(recipientUserId, await withoutFinishedTaskCards(undecided));
  // Suppressed before anything is counted, so every number the caller reads —
  // per-pod, per-kind, total, remaining — counts rows the person can actually
  // see, in every scope. Keyed on a decision row existing in any state: hiding
  // only while the decision is open would surface the leftover mention the
  // moment the decision is answered, i.e. the duplicate arriving in two acts.
  // The decision row is that message's one presentation for good.
  const superseded = await decisionBackedMessages(recipientUserId, rows);
  const visible = superseded.size
    ? rows.filter((row: any) => !(row.kind === 'mention'
        && row.messageId && superseded.has(`${String(row.podId)}:${String(row.messageId)}`)))
    : rows;
  const podIds = [...new Set(visible.map((row: any) => String(row.podId)))];
  const pods = await Pod.find({ _id: { $in: podIds } }).select('_id name members').lean();
  const allowed = new Map(pods.filter((pod: any) => isListedPodMember(pod, recipientUserId)).map((pod: any) => [String(pod._id), pod]));
  const priority: Record<string, number> = { approval: 0, decision: 1, handoff: 1, blocked: 1, mention: 2 };
  const renderKind = (row: any): Kind => (
    row.kind === 'decision' && row.source?.type === 'task' ? 'handoff' : row.kind
  );
  // A handover offer is addressed to its recipient, not to its pod: it stays
  // while the offer stands, even if they've since left the pod it was shown in
  // (Accept says so if that now refuses it).
  const valid = visible.filter((row: any) => (
    allowed.has(String(row.podId)) || row.source?.type === 'ownership_transfer'
  )).sort((a: any, b: any) => (
    (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9)
    || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  ));
  const countsByPod = valid.reduce((counts: Record<string, number>, row: any) => {
    const podId = String(row.podId);
    counts[podId] = (counts[podId] || 0) + 1;
    return counts;
  }, {});
  // The composer target is an account-level fact, not a property of the
  // rendered page. A priority-heavy first page can contain no mentions even
  // while an accessible mention exists later in the global ordering.
  const composeMention = valid.find((row: any) => row.kind === 'mention');
  const composePodId = composeMention?.podId ? String(composeMention.podId) : null;
  const scoped = requestedPodId
    ? valid.filter((row: any) => String(row.podId) === requestedPodId)
    : valid;
  // Per-kind totals describe the requested view, but are calculated before
  // pagination. Legacy task rows are projected through renderKind so their
  // handoff bucket agrees with the card and acknowledgement semantics.
  const countsByKind = scoped.reduce((counts: Record<string, number>, row: any) => {
    const kind = renderKind(row);
    counts[kind] = (counts[kind] || 0) + 1;
    return counts;
  }, {});
  // The window is applied AFTER the whole-set counts and BEFORE the slice, so
  // the counts keep their meaning and the page is drawn from the window.
  const window = sinceAt
    ? scoped.filter((row: any) => new Date(row.createdAt).getTime() >= sinceAt.getTime())
    : scoped;
  const page = window.slice(offset, offset + limit);
  const picked: any[] = [];
  for (const row of page) {
    picked.push({
      id: String(row.source.id), attentionItemId: String(row._id), kind: renderKind(row), sourceType: row.source.type, title: row.title, actorName: row.actorName || undefined, actorUserId: row.actorUserId ? String(row.actorUserId) : undefined, detail: row.detail || '',
      podId: String(row.podId), podName: (allowed.get(String(row.podId)) as any)?.name || row.podName || 'Pod',
      // F659: a handover shown in a pod that's gone, or that they've left,
      // still stands, but there's no pod to open.
      ...(row.source?.type === 'ownership_transfer' && !allowed.has(String(row.podId)) ? { podUnavailable: true } : {}),
      messageId: row.messageId, threadRootId: row.threadRootId, options: row.options || [], createdAt: row.createdAt,
      ...(row.reviewOnCard ? { reviewOnCard: true } : {}),
      ...(row.i18n ? { i18n: row.i18n } : {}),
    });
  }
  const remaining = Math.max(window.length - offset - picked.length, 0);
  // The newest instant actually DELIVERED, so a caller can resume from it. It is
  // the max over the page rather than over the window: a value the caller has not
  // seen must not be skipped past.
  const nextSince = picked.length
    ? new Date(Math.max(...picked.map((row: any) => new Date(row.createdAt).getTime()))).toISOString()
    : null;
  return {
    items: picked,
    count: scoped.length,
    countsByPod,
    countsByKind,
    composePodId,
    windowCount: window.length,
    nextSince,
    offset,
    limit,
    remaining,
    hasMore: remaining > 0,
  };
};

export const acknowledgeAttention = async (recipientUserId: unknown, attentionItemId: string): Promise<{ success: boolean; error?: string }> => {
  if (!/^[a-f\d]{24}$/i.test(String(attentionItemId))) return { success: false, error: 'Invalid attention item' };
  // Same guard `getOpenQueue` already carries (`:466`), for the same reason and
  // one more. A recipient id that is not an ObjectId does not reach the update
  // as "no recipient": it is cast on the way in and throws a CastError, which
  // the route reports as a 500 'Failed to acknowledge attention'. A malformed
  // caller id is a client-side fact, so it belongs in the 400 lane beside the
  // item-id refusal, not in an unhandled throw.
  //
  // The cross-recipient read this was first proposed for is NOT what happens:
  // measured on `bbab5c31`, `recipientUserId: undefined` and `null` are refused
  // ('Attention item not found') and the other recipient's row stays open, while
  // `''` and `'not-an-id'` throw. Refuse both shapes here rather than rely on the
  // filter's behaviour for one of them.
  if (!/^[a-f\d]{24}$/i.test(String(recipientUserId))) return { success: false, error: 'Invalid recipient' };
  const result = await AttentionItem.updateOne(
    {
      _id: attentionItemId,
      recipientUserId,
      status: 'open',
      $or: [
        { kind: 'mention' },
        { kind: 'handoff' },
        { kind: 'blocked' },
        { kind: 'decision', 'source.type': 'task' },
      ],
    },
    { $set: { status: 'resolved', resolvedAt: new Date(), resolvedBy: 'acknowledged' } },
  );
  return result.modifiedCount === 1 ? { success: true } : { success: false, error: 'Attention item not found' };
};

/**
 * Whether this recipient has ever had an attention item, regardless of its
 * current status. Resolved rows are retained deliberately, so this answers
 * the Activity day-zero question without reconstructing history from source
 * stores (or imposing a retention window).
 */
export const hasEverHadAttention = async (recipientUserId: unknown): Promise<boolean> => {
  if (!recipientUserId) return false;
  const row = await AttentionItem.exists({ recipientUserId });
  return Boolean(row);
};

// Kept as the public name for the existing Activity route. The selector is
// now deliberately recipient-owned and covers mentions plus handoffs while
// excluding true decisions and approvals.
export const acknowledgeMention = acknowledgeAttention;

export default { recordMentionedUsers, resolveMentionAttentionForReply, sweepResolvedMentionAttention, auditRepliedMentionAttention, sweepMissedAgentMentions, sweepStaleBlockedAttention, sweepDoneTaskHandoffs, recordApproval, recordActionApproval, recordOwnerAsk, recordDecision, recomputeDecisionRowsForPod, recordHandBackOverdue, recordTaskAttention, resolveTaskAttention, resolveBlockedAttentionOnClaim, recordHostedMcpDrift, recordStalledConnect, recordSpendCapHit, recordAgentDown, openAgentDownRows, ageAgentDownRows, resolveAgentDownRow, recordOwnershipOffer, resolveStalledConnectEpisode, resolveStalledConnectForAgent, resolve, resolveActioned, resolveMany, getOpenQueue, hasEverHadAttention, acknowledgeAttention, acknowledgeMention };
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = { recordMentionedUsers, resolveMentionAttentionForReply, sweepResolvedMentionAttention, auditRepliedMentionAttention, sweepMissedAgentMentions, AGENT_MENTION_MISSED_DAYS, sweepStaleBlockedAttention, BLOCKED_STALE_DAYS, sweepDoneTaskHandoffs, recordApproval, recordActionApproval, recordOwnerAsk, recordDecision, recomputeDecisionRowsForPod, recordHandBackOverdue, recordTaskAttention, resolveTaskAttention, resolveBlockedAttentionOnClaim, recordHostedMcpDrift, recordStalledConnect, recordSpendCapHit, recordAgentDown, openAgentDownRows, ageAgentDownRows, resolveAgentDownRow, recordOwnershipOffer, resolveStalledConnectEpisode, resolveStalledConnectForAgent, resolve, resolveActioned, resolveMany, getOpenQueue, hasEverHadAttention, acknowledgeAttention, acknowledgeMention, TASK_HANDOFF_CANDIDATE_RE, isHandoffRequest, handoffRecipients };
