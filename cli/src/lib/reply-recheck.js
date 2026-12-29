/**
 * F839: messages that land in the pod while the agent writes its reply.
 *
 * A turn can run for many minutes, and the person who asked may have added
 * something, or taken the question back, before the reply is posted. The run
 * loop compares the pod from before the turn with the pod after it. When a new
 * message matters to this reply, the reply goes back to the agent once, and the
 * agent says whether it goes out as it is, changed, or not at all.
 *
 * Three rules hold throughout:
 *   - what the wrapper read is never taken for what the agent read: no read
 *     after a turn marks anything (see NEWEST_PAGE_BEFORE), and what the reads
 *     before it marked is told apart (whyNotAskAgain);
 *   - one extra run at most, and only for a related message whose author could
 *     have started a turn on this agent, so a busy pod doesn't pay twice for
 *     every reply and nobody spends an owner's login but the owner;
 *   - no failure here loses the reply. It goes out marked as written before
 *     the newer messages.
 */
import { formatNewerMessagesFrame } from './digest-frame.js';
import { isUnseenMessagesHold } from './pod-catch-up.js';

/** What the agent prints to have its first reply posted unchanged. */
export const KEEP_REPLY = 'SEND_AS_IS';
/** The extra run's name in the turn log. */
export const RECHECK_EVENT_TYPE = 'reply.recheck';
/** The extra run gets what is left of the turn's time, up to this. */
export const RECHECK_MAX_MS = 10 * 60_000;
/** With less than this left, a run would only time out. */
export const RECHECK_MIN_MS = 60_000;

const PAGE = 10;
const WIDE_PAGE = 50;

/**
 * The server marks a page of messages as read by this agent only when the
 * request has no `before`. A date past every message returns the same newest
 * page without the mark. A server from before `before` existed ignores it and
 * answers as it always did.
 */
export const NEWEST_PAGE_BEFORE = '9999-12-31T23:59:59.999Z';

export const messageIdOf = (message) => String(message?._id || message?.id || '');
export const authorOf = (message) => String(message.userId?._id ?? message.userId ?? '');
export const idsOf = (messages) => new Set(messages.map(messageIdOf));

const timeOf = (message) => Date.parse(message?.createdAt ?? '');

/** The newest messages, or null when the pod can't be read. Never marks them read. */
export const readNewestMessages = async ({ client, podId, limit = PAGE }) => {
  try {
    const { messages = [] } = await client.get(
      `/api/agents/runtime/pods/${podId}/messages`, { limit, before: NEWEST_PAGE_BEFORE },
    );
    return messages;
  } catch {
    return null;
  }
};

/**
 * The rows in `page` that came after `before` was read. A row missing from
 * `before` may only be older than it reached (a longer page, or a deletion
 * that let an old row back in), so one that isn't later than the oldest known
 * row is left out. At the very same time it can be the old row just before it,
 * and an old post of the agent's taken for a new one loses the reply. One
 * between two known rows was not there yet: two posts can commit in the other
 * order than their times say.
 */
export const messagesSince = (before, page) => {
  const known = idsOf(before);
  const times = before.map(timeOf).filter(Number.isFinite);
  const oldestKnown = times.length ? Math.min(...times) : -Infinity;
  return page.filter((message) => !known.has(messageIdOf(message)) && !(timeOf(message) <= oldestKnown));
};

/** What arrived since `before`, or null when the pod can't be read. */
export const readMessagesSince = async ({ client, podId, before }) => {
  const page = await readNewestMessages({ client, podId });
  if (!page) return null;
  const rows = messagesSince(before, page);
  // Every row of a full page is new, so more may lie behind it.
  if (page.length < PAGE || rows.length < page.length) return rows;
  const wide = await readNewestMessages({ client, podId, limit: WIDE_PAGE });
  return wide ? messagesSince(before, wide) : rows;
};

/** Someone else's words: not this agent's own post, and not a system line. */
export const isFromSomeoneElse = (message) => message.self !== true && message.messageType !== 'system';

const setOf = (values) => new Set(values.filter((value) => value !== null && value !== undefined && value !== '').map(String));

const namesHandle = (content, handle) => {
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\w.@-])@${escaped}(?![\\w-])`, 'i').test(content);
};

/**
 * Everyone this wake answers. A ruling, an approval and an accepted hand-back
 * name them in fields of their own (the server's list is TRIGGER_FIELDS in
 * accountUseStamp.ts). An owner's own task names its owner only in the server's
 * stamp. The stamp isn't read for other wakes: on the answer to a private
 * question it names the agent that answered.
 */
const askersOf = (payload) => [
  payload.userId, payload.ruledBy?.userId, payload.approvedBy?.userId, payload.acceptedBy?.userId,
  payload.from?.agentUserId,
  ...(payload.ownerTaskIds && Array.isArray(payload.accountUse?.requesterUserIds) ? payload.accountUse.requesterUserIds : []),
];

/**
 * Whether a new message matters to the reply these events asked for: it is
 * from someone they answer, in the same thread or under the ask, or names this
 * agent.
 */
export const relatedTo = ({ events, handles = [] }) => {
  const asks = events
    .flatMap(({ payload = {} }) => [payload, ...(Array.isArray(payload.coalesced) ? payload.coalesced : [])]);
  const askerIds = setOf(asks.flatMap(askersOf));
  const askerNames = setOf(asks.filter((payload) => !payload.userId).map((payload) => payload.username));
  const threads = setOf(asks.flatMap((payload) => [payload.messageId, payload.threadRootId]));
  const names = [...setOf(handles)];
  return (message) => {
    if (askerIds.has(String(message.userId?._id ?? message.userId)) || askerNames.has(message.username)) return true;
    return threads.has(String(message.thread_root_id)) || threads.has(String(message.reply_to_message_id))
      || names.some((handle) => namesHandle(String(message.content ?? ''), handle));
  };
};

/**
 * A newer message as the wake it would be if it asked for a turn of its own,
 * for the account rule (account-use-guard.js) to judge. `facts` are what that
 * rule knew about this turn's events; with none, it reads them itself. `pod` is
 * the pod as it is now, because it can have opened to strangers since.
 */
export const wakeFor = (message, { podId, facts, pod }) => {
  const author = authorOf(message);
  const known = facts.find((fact) => fact.ownerUserId) || facts[0];
  return {
    _id: messageIdOf(message),
    type: 'chat.mention',
    podId,
    payload: {
      messageId: messageIdOf(message),
      userId: author,
      senderIsHuman: message.isBot !== true,
      ...(known ? {
        accountUse: {
          v: 1,
          ownerUserId: known.ownerUserId,
          ownerName: known.ownerName,
          requesterUserIds: [author],
          requesterKind: message.isBot === true ? 'agent' : 'human',
          // Known only for the people this turn's events came from.
          requesterSharesTeamPod: facts.find((fact) => fact.requesterUserIds.includes(author))?.requesterSharesTeamPod ?? null,
          pod,
        },
      } : {}),
    },
  };
};

/**
 * Null when the agent may not have read the new messages and nothing else will
 * show them to it; otherwise the word that says why it isn't asked again.
 * `readByWrapper`: one of them was marked read by the wrapper's own read as the
 * turn began, so the server's "nothing unread" says nothing about the agent.
 */
export const whyNotAskAgain = async ({
  client, podId, timeLeftMs, readByWrapper = false,
}) => {
  if (timeLeftMs < RECHECK_MIN_MS) return 'skipped';
  let freshness;
  try {
    freshness = await client.get(`/api/agents/runtime/pods/${encodeURIComponent(podId)}/send-freshness`);
    if (!readByWrapper) return 'already_read';
  } catch (error) {
    if (!isUnseenMessagesHold(error)) return 'skipped';
    freshness = error.body;
  }
  // A waiting mention gets a turn of its own, which reads the pod. A server
  // that doesn't say might have one waiting, so that isn't risked.
  if (freshness?.wakeWaiting === true) return 'wake_waiting';
  return freshness?.wakeWaiting === false ? null : 'skipped';
};

export const recheckPrompt = ({
  reply, related, newerCount, firstPrompt = null,
}) => [
  ...(firstPrompt ? [firstPrompt] : []),
  '[Your reply is written but not posted yet. While you were writing it, new messages arrived in this pod.]',
  formatNewerMessagesFrame(related, { others: newerCount - related.length }),
  `=== Your reply, not posted yet ===\n${reply}\n=== End of your reply ===`,
  'Decide what happens to your reply, then answer with exactly one of these:\n'
    + `- ${KEEP_REPLY} on its own: post it as it is, because the new messages don't change it.\n`
    + '- A complete new reply: it is posted instead of the one above. Write it for the people in the pod, and '
    + 'don\'t mention this check.\n'
    + '- NO_REPLY on its own: post nothing, because the request was taken back or fully answered. Another agent\'s '
    + 'answer doesn\'t stand in for yours unless one answer was all that was asked for.\n'
    + 'Don\'t post with a tool in this turn; your final text is what gets posted.',
].join('\n\n');

/**
 * The server drops a reply that opens with the sentinel, whatever follows it
 * (agentMessageService `opensWithBareSentinel`), so such a text is silence.
 */
export const opensWithNoReply = (text) => /^(?:NO_REPLY)+(?!\w)/.test(text);

// The keep word anywhere, however a model wraps it, escapes it or explains it.
// The word has no other use, and it must never reach the pod. Spelled with
// spaces or hyphens it is ordinary English, so that counts in capitals, or when
// it is the whole answer.
const KEEP_WORDS = [
  /(?<![A-Za-z0-9])SEND(?:\\?_|[ -])AS(?:\\?_|[ -])IS(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9])send\\?_as\\?_is(?![A-Za-z0-9])/i,
  /^[\s>`*_"'•-]*send[ -]as[ -]is[\s`*_"'.!]*$/i,
];
const asksToKeep = (answer) => KEEP_WORDS.some((pattern) => pattern.test(answer));

/**
 * The prompt gives NO_REPLY one meaning, so an answer that is the word, opens
 * with it or ends on it has decided, with or without its reasons. In the middle
 * of a text it is part of a reply, and in backticks or a code fence beside
 * other words it is a mention of the sentinel, as on the server.
 */
const ASKS_TO_DROP = [
  // Only the word, in whatever a model wraps it in.
  /^(?:```\w*\r?\n)?(?:[\s>`*_"'•-]|\d+[.)])*(?:NO\\?_REPLY)+[\s`*_"'.!]*$/,
  // First, past any list mark or emphasis.
  /^(?:[\s>*_"'•-]|\d+[.)])*(?:NO\\?_REPLY)+(?!_*[A-Za-z0-9])/,
  // Last.
  /(?:^|[^\w`])[*_"']{0,4}(?:NO\\?_REPLY)+[\s*_"'.!)]*$/,
];
/**
 * The word last, in backticks, on a line of its own. After a line that ends in a
 * colon, or is itself one word in backticks, it is being quoted or listed.
 */
const dropsOnLastLine = (answer) => {
  const [last, before = ''] = answer.split('\n').map((line) => line.trim()).filter(Boolean).reverse();
  return /^`(?:NO\\?_REPLY)+`[.!]?$/.test(last) && !/[:：]$/.test(before) && !/^`[^`]+`$/.test(before);
};
const asksToDrop = (answer) => ASKS_TO_DROP.some((pattern) => pattern.test(answer)) || dropsOnLastLine(answer);
// The word first and set apart from what follows: the answer is given, so a
// keep word after it is part of the reasons. "NO_REPLY would lose it" is not.
const DROPS_FIRST = [
  /^(?:[\s>*_"'•-]|\d+[.)])*(?:NO\\?_REPLY)+[*_"']*[^\S\r\n]*[\r\n.:;!,—–-]/,
  // In backticks. A comma there can be a list of the words.
  /^(?:[\s>*_"'•-]|\d+[.)])*`(?:NO\\?_REPLY)+`[*_"']*[^\S\r\n]*[\r\n.:;!—–-]/,
  // All its reasons in one pair of parentheses.
  /^(?:[\s>*_"'•-]|\d+[.)])*`?(?:NO\\?_REPLY)+`?[*_"']*[^\S\r\n]*[(（][^()（）]*[)）][.!]?$/,
];

/**
 * What the agent decided. `isSilent` is the run loop's own reading of a reply
 * that asks for silence.
 */
export const readAnswer = (text, { reply, isSilent }) => {
  const answer = String(text || '').trim();
  if (!answer) return { word: 'failed' };
  if (answer === reply) return { word: 'same' };
  if (asksToKeep(answer)) return { word: DROPS_FIRST.some((pattern) => pattern.test(answer)) ? 'dropped' : 'same' };
  return isSilent(answer) || asksToDrop(answer) ? { word: 'dropped' } : { word: 'changed', text: answer };
};

/** The first reply, for when the agent couldn't be asked. */
export const writtenBefore = (reply, count) => (
  `_Written before the ${count > 1 ? `${count} newest messages` : 'newest message'} in this pod._\n\n${reply}`
);

const WHAT_HAPPENED = {
  not_related: 'none of them is about this reply, so it goes out as it is',
  not_owner: 'they are not from someone who may start a turn on this agent, so its reply goes out marked as older',
  already_read: 'the agent read them during its turn, so its reply goes out as it is',
  wake_waiting: 'the agent has a wake waiting in this pod, so its reply goes out as it is',
  skipped: 'the agent could not be asked again, so its reply goes out as it is',
  same: 'asked the agent again, and it kept its reply',
  changed: 'asked the agent again, and it changed its reply',
  dropped: 'asked the agent again, and it dropped its reply',
  posted_itself: 'asked the agent again, and it posted with its own tool',
  failed: 'asking the agent again failed, so its first reply goes out marked as older',
};

/** The seat log's line: a count and an outcome, never a message's text. */
export const recheckLine = ({ checked, count }) => (
  `${count} message${count === 1 ? '' : 's'} arrived during this turn: ${WHAT_HAPPENED[checked]}`
);
