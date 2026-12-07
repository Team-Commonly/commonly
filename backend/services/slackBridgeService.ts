import SlackApi = require('./slackApi');

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Integration = require('../models/Integration');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const connectorSecrets = require('./connectorSecrets');
const deliveryFailures = require('./connectorDeliveryFailureService');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const {
  isGatedPodTarget, isRoutedPodTarget, chatPeopleAreListedMembers,
} = require('./connectorRelayPolicy');
import type { DecisionRelayCard } from './decisionCardRelay';
import { resolveDecisionCardReply } from './decisionCardReply';
import { PodClosedError } from './podWriteFence';
import type { ChannelCardEntry } from './decisionCardReply';
import {
  loadInboundAuthor,
  proveInboundSender,
  relayAgentMessageThroughAdapter,
  writeInboundAsLinkedUser,
} from './chatRelay/chatRelayCore';
import type { ChatRelayAdapter, InboundRelayAdapter, OutboundRelayOptions } from './chatRelay/chatRelayCore';

// One implementation, in slackApi.ts one step above the call that posts it. This
// file and decisionCardReconcileService each carried their own copy, which is how
// an escaped call site came to sit beside an unescaped one in the same ternary.
const escapeSlackMrkdwn = SlackApi.escapeSlackMrkdwn;
const OUTBOUND_TEXT_CAP = 900;
const CARD_OUTBOUND_TEXT_CAP = 1_900;

interface SlackIntegrationDoc {
  _id: unknown;
  installationId?: string;
  podId: unknown;
  scope?: 'pod' | 'user';
  type?: string;
  isActive?: boolean;
  status?: string;
  config?: {
    teamId?: string;
    chatId?: string;
    chatType?: string;
    botTokenRef?: string;
    linkedUserId?: string;
    slackUserId?: string;
    liveRelay?: boolean;
    relayAllAgentMessages?: boolean;
    gates?: Record<string, { enabled?: boolean; lead?: string }>;
    leadAgentUsername?: string;
    relayMutedUntil?: Date | string;
    adminPause?: { reason?: string; at?: Date | string; adminId?: string };
    relayMap?: Array<{
      externalMessageId?: string;
      tgMessageId?: string;
      agentUsername?: string;
      podMessageId?: string | null;
      podId?: string;
    }>;
    cards?: ChannelCardEntry[];
  };
}

const isRelayableIntegration = (integration: SlackIntegrationDoc, podId: string): boolean => (
  isGatedPodTarget(integration, podId)
  && integration.type === 'slack'
  && integration.isActive === true
  && integration.status !== 'error'
  && integration.config?.liveRelay === true
  && integration.config?.chatType === 'im'
  && !integration.config?.adminPause
  && Boolean(integration.config?.teamId)
  && Boolean(integration.config?.chatId)
  && Boolean(integration.config?.botTokenRef)
);

const truncateWithEllipsis = (value: string, limit: number): string => {
  if (value.length <= limit) return value;
  if (limit <= 1) return '…'.slice(0, limit);
  return `${value.slice(0, limit - 1)}…`;
};

// Every field this renderer is handed goes through the shared escape: mrkdwn
// reads &, < and > as markup, so an agent-authored card could otherwise create
// links and mentions in a human's DM.
export const renderSlackDecisionCard = (opts: {
  card: DecisionRelayCard;
  displayName: string;
  agentUsername: string;
  link: string;
}): string => {
  const { card, displayName, agentUsername, link } = opts;
  const footer = `\n\nReply to this message with a number, or write your ruling.\nopen in Commonly → ${link}`;
  const optionLines = card.options.map((option, index) => (
    `\n${index + 1}. *${escapeSlackMrkdwn(option.label)}*${option.recommended ? ' ★ recommended' : ''}`
  ));
  const title = escapeSlackMrkdwn(card.title);
  const question = escapeSlackMrkdwn(card.question);
  const agent = escapeSlackMrkdwn(displayName || agentUsername);
  const header = `*${agent} needs a ruling · ${title}*\n${question}\n`;
  let remaining = CARD_OUTBOUND_TEXT_CAP - header.length - footer.length
    - optionLines.reduce((sum, line) => sum + line.length, 0);
  const descriptions = card.options.map((option) => (
    option.description ? escapeSlackMrkdwn(truncateWithEllipsis(option.description, 100)) : ''
  ));
  const descriptionLines = descriptions.map((description, index) => {
    if (!description || remaining <= 4) return '';
    const nonEmptyRemaining = descriptions.slice(index).filter(Boolean).length;
    const allowance = Math.max(0, Math.floor(remaining / Math.max(1, nonEmptyRemaining)) - 4);
    if (!allowance) return '';
    const fitted = truncateWithEllipsis(description, allowance);
    const line = `\n   ${fitted}`;
    remaining -= line.length;
    return line;
  });
  return header + optionLines.map((line, index) => `${line}${descriptionLines[index]}`).join('') + footer;
};

// The enabled gate is only the pod → connector subscription. Inbound follows
// the owner's active pod selection and validates membership at receive time.
const isInboundRelayableIntegration = (integration: SlackIntegrationDoc, podId: string): boolean => (
  String(integration.podId) === String(podId)
  && integration.type === 'slack'
  && integration.isActive === true
  && integration.status !== 'error'
  && integration.config?.liveRelay === true
  && integration.config?.chatType === 'im'
  && !integration.config?.adminPause
  && Boolean(integration.config?.teamId)
  && Boolean(integration.config?.chatId)
  && Boolean(integration.config?.botTokenRef)
);

const NO_ACTIVE_POD_REPLY = 'This connector has no active pod. Choose one in Commonly first.';
const NO_LEAD_REPLY = 'Your message reached the pod, but no lead agent is selected there. '
  + 'Choose a lead in Commonly to get replies here.';

// ADR-025 D11: a quote-reply whose pod is no longer reachable is refused in the
// chat and posted nowhere. Naming the pod is the whole point — "your reply did
// not go through" is unactionable, while "that line came from Launch" tells the
// user which pod the fix is in. The label is escaped because postMessage sends
// mrkdwn as-is and a pod name is agent-choosable.
const routedPodRefusal = (podLabel: string): string => (
  `⚠️ That line came from “${escapeSlackMrkdwn(podLabel)}”, which this chat no longer reaches. `
  + 'Nothing was posted — open Commonly to reply there.'
);

/** Where a reply to the chat that failed goes to be sent again (F727). */
export type UnsentNotice = (text: string) => Promise<void>;

// F727: a reply that didn't reach the chat is sent again only when that can
// help. Slack's permanent errors (the channel is gone, the bot was removed, the
// channel was archived) and the shared app's auth errors won't clear in
// minutes; a thrown send, a rate limit or Slack's own error may.
const SHARED_APP_AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'account_inactive']);
const worthSendingAgain = (sent: { ok?: boolean; error?: string } | undefined): boolean => (
  !sent || (sent.ok === false
    && !deliveryFailures.classifySlackDeliveryFailure(sent)
    && !SHARED_APP_AUTH_ERRORS.has(String(sent.error || '').toLowerCase()))
);
/**
 * How long a reply to the chat may take. The run waits for each reply so a
 * failed one is kept while it holds its row, and the Slack client sets no
 * timeout, so a stalled send would hold the run, and on the sweep the whole
 * pass. One that runs out is aborted, counts as failed and is kept. Slack
 * can't take back a message it accepted before the abort, so the chat can
 * still hear that one twice.
 */
export const SLACK_REPLY_TIMEOUT_MS = 15_000;

const postWithin = (
  token: string,
  chatId: string,
  text: string,
  threadTs?: string,
): Promise<{ ok?: boolean; error?: string }> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('the reply took too long to send'));
    }, SLACK_REPLY_TIMEOUT_MS);
  });
  const api = new SlackApi(token);
  const send = api.postMessage(chatId, text, undefined, threadTs, controller.signal);
  return Promise.race([send, expired]).finally(() => clearTimeout(timer));
};

// A reply that couldn't be kept fails the run rather than finishing it, so a
// log line is never the only record that the person wasn't told. Before
// anything is stored, the run is tried again whole.
const keepUnsent = async (onUnsent: UnsentNotice | undefined, text: string): Promise<void> => {
  if (!onUnsent) return;
  try {
    await onUnsent(text);
  } catch (error) {
    console.warn('[slack-bridge] an unsent reply could not be kept for a retry:', (error as Error).message);
    throw error;
  }
};

// Sends one reply to the bound chat. Only the send's own failure is kept for a
// retry: noting a delivery failure that throws afterwards never sends twice.
// `logFailure` names the reply in the log; the text never goes there.
const postReply = async (
  integration: SlackIntegrationDoc,
  text: string,
  logFailure: (reason: string) => void,
  onUnsent?: UnsentNotice,
): Promise<void> => {
  const chatId = integration.config?.chatId;
  const botTokenRef = integration.config?.botTokenRef;
  if (!chatId || !botTokenRef) return;
  let sent: { ok?: boolean; error?: string } | undefined;
  try {
    const token = await connectorSecrets.get(String(botTokenRef));
    // Bound channel, so this is one of the sends that may flip the connector.
    sent = await postWithin(token, String(chatId), text);
  } catch (error) {
    logFailure((error as Error).message);
    await keepUnsent(onUnsent, text);
    return;
  }
  if (!sent?.ok) logFailure(String(sent?.error || 'unknown error'));
  try {
    await deliveryFailures.noteBoundChatDeliveryFailure(integration, chatId, sent);
  } catch (error) {
    console.warn('[slack-bridge] could not note a reply\'s delivery failure:', (error as Error).message);
  }
  if (!sent?.ok && onUnsent && worthSendingAgain(sent)) await keepUnsent(onUnsent, text);
};

const replyNoActivePod = (integration: SlackIntegrationDoc, onUnsent?: UnsentNotice): Promise<void> => postReply(
  integration, NO_ACTIVE_POD_REPLY,
  (reason) => console.warn('[slack-bridge] could not send no-active-pod reply:', reason),
  onUnsent,
);

// Same trust level as replyNoActivePod: a refusal that never reaches the chat
// leaves the user believing their message was relayed.
const replyRoutedPodRefused = (
  integration: SlackIntegrationDoc,
  podLabel: string,
  onUnsent?: UnsentNotice,
): Promise<void> => postReply(
  integration, routedPodRefusal(podLabel),
  (reason) => console.warn('[slack-bridge] could not send routed-pod refusal:', reason),
  onUnsent,
);

// F718: a pod being deleted refuses the message before it's stored. Slack has
// its ack by then, so the refusal goes to the chat, or the message is lost
// without a word.
const podClosedReply = (gone: boolean): string => (gone
  ? 'This pod no longer exists, so your message wasn\'t posted.'
  : 'This pod is being deleted, so your message wasn\'t posted.');

// Like the bridge's other refusals, a send that fails is logged with where and
// when, never the message text, and kept to be sent again when that can help.
const replyPodClosed = (
  integration: SlackIntegrationDoc,
  gone: boolean,
  eventTs?: string,
  onUnsent?: UnsentNotice,
): Promise<void> => {
  const chatId = integration.config?.chatId;
  const where = `channel=${String(chatId || '').replace(/[^a-zA-Z0-9_-]/g, '')} `
    + `ts=${String(eventTs || '').replace(/[^0-9.]/g, '')}`;
  if (!chatId || !integration.config?.botTokenRef) {
    // The format string stays constant: channel and ts come from Slack.
    console.warn('[slack-bridge] pod-closed reply not sent %s: no bound chat', where);
    return Promise.resolve();
  }
  return postReply(
    integration, podClosedReply(gone),
    (reason) => console.warn('[slack-bridge] pod-closed reply not sent %s: %s', where, reason),
    onUnsent,
  );
};

const replyNoLead = (integration: SlackIntegrationDoc, onUnsent?: UnsentNotice): Promise<void> => postReply(
  integration, NO_LEAD_REPLY,
  (reason) => console.warn('[slack-bridge] could not send no-lead reply:', reason),
  onUnsent,
);

/**
 * F727: send a reply that failed again, from the retry sweep. 'final' when it
 * can't help: the connector is gone, off or unbound, it is bound to a chat
 * other than `chatId`, the one the reply was written for, or Slack's error
 * won't clear.
 */
export const sendSlackNoticeAgain = async (
  integrationId: string,
  text: string,
  chatId: string,
): Promise<'sent' | 'retry' | 'final'> => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const mongoose = require('mongoose');
  if (!mongoose.isValidObjectId(integrationId)) return 'final';
  let integration: SlackIntegrationDoc | null;
  try {
    integration = await Integration.findOne({
      _id: String(integrationId),
      type: 'slack',
      isActive: true,
      status: { $ne: 'error' },
      // As the relay reads it: a connector paused or with its relay off since hears nothing more.
      'config.liveRelay': true,
      'config.adminPause': { $exists: false },
    }).lean();
  } catch (error) {
    // Counted as a try, so a store that stays down ends in a give-up.
    console.warn('[slack-bridge] reply retry: could not read the connector:', (error as Error).message);
    return 'retry';
  }
  const boundChatId = integration?.config?.chatId;
  const botTokenRef = integration?.config?.botTokenRef;
  if (!integration || !boundChatId || !botTokenRef) return 'final';
  // A reply names the pod it came from, so it never goes to a chat the
  // connector was bound to after it was written.
  if (!chatId || String(boundChatId) !== String(chatId)) {
    console.warn('[slack-bridge] reply retry dropped: the connector is bound to another chat now');
    return 'final';
  }
  let sent: { ok?: boolean; error?: string } | undefined;
  try {
    const token = await connectorSecrets.get(String(botTokenRef));
    sent = await postWithin(token, String(boundChatId), text);
  } catch (error) {
    console.warn('[slack-bridge] reply retry failed:', (error as Error).message);
    return 'retry';
  }
  try {
    await deliveryFailures.noteBoundChatDeliveryFailure(integration, boundChatId, sent);
  } catch (error) {
    console.warn('[slack-bridge] reply retry: could not note the delivery failure:', (error as Error).message);
  }
  if (sent?.ok) return 'sent';
  return worthSendingAgain(sent) ? 'retry' : 'final';
};

const findLiveIntegration = async (podId: string): Promise<SlackIntegrationDoc | null> => (
  Integration.findOne({
    type: 'slack',
    isActive: true,
    status: { $ne: 'error' },
    podId,
    'config.liveRelay': true,
    'config.chatType': 'im',
    'config.teamId': { $exists: true, $ne: null },
    'config.chatId': { $exists: true, $ne: null },
    'config.botTokenRef': { $exists: true, $ne: null },
    'config.adminPause': { $exists: false },
  }).lean()
);

// Outbound is intentionally secret-ref-only: legacy Slack rows remain on the
// legacy provider path and cannot be selected by the installable dispatcher.
// The hold/mute/escalate ladder and the relayMap write are the shared core's
// (chatRelay/chatRelayCore); this adapter owns Slack's row shape, its mrkdwn
// rendering, and the send.
export const slackRelayAdapter: ChatRelayAdapter<SlackIntegrationDoc> = {
  provider: 'slack',
  relayMapKey: 'externalMessageId',
  findLiveIntegration,
  isRelayableIntegration,
  send: async ({
    integration, podId, agentUsername, displayName, content, card, link,
  }) => {
    const pod = await Pod.findById(podId).select('name members').lean();
    // F489: the DM's installer (creator and linked user) must still be a listed
    // member. The fallback lookup selects by podId alone, so nothing upstream
    // asks on that path. A missing pod sends nothing.
    if (!chatPeopleAreListedMembers(integration, pod)) {
      console.warn(`[slack-bridge] outbound skipped integration=${String(integration._id)}: `
        + 'its installer left the pod, or the pod is gone');
      return null;
    }
    const token = await connectorSecrets.get(String(integration.config!.botTokenRef));
    const podName = String(pod?.name || 'Commonly');
    const text = card
      ? renderSlackDecisionCard({ card, displayName, agentUsername, link })
      // One ternary, two escape regimes: the card renderer escapes every field it
      // is handed, this fall-through used to interpolate three of them raw. Slice
      // before escaping — the other order can cut a `&amp;` in half.
      : `[${escapeSlackMrkdwn(podName)}] ${escapeSlackMrkdwn(displayName || agentUsername)}: `
        + escapeSlackMrkdwn(String(content).slice(0, OUTBOUND_TEXT_CAP));
    const chatId = integration.config?.chatId;
    const result = await new SlackApi(token).postMessage(String(chatId), text);
    return { chatId, externalMessageId: result.ok && result.ts ? String(result.ts) : null, result };
  },
  // Only an `ok: false` classifies — a missing `ts` on an otherwise successful
  // send says nothing about reachability — but either way the send failed, and
  // Slack's log line says so with the provider's error.
  deliveryFailureError: (result) => new Error(
    `chat.postMessage failed: ${String((result as { error?: unknown })?.error || 'unknown error')}`,
  ),
  logOutboundFailure: (error, opts) => {
    const config = opts.integration?.config;
    console.warn(
      `[slack-bridge] outbound relay failed integration=${String(opts.integration?._id || 'lookup')} `
      + `team=${String(config?.teamId || 'unknown')}: ${error.message}`,
    );
  },
};

export const relayAgentMessageToSlack = async (
  opts: OutboundRelayOptions<SlackIntegrationDoc>,
): Promise<void> => relayAgentMessageThroughAdapter(slackRelayAdapter, opts);

// D11: a Slack thread attached to a relayed line is a direct answer to that
// line's agent. Keep the map generic so Telegram can migrate from tgMessageId
// without changing this reader.
//
// It also returns the pod the quoted line came from. The caller owns the
// decision — the map is data, and this function does no lookups — so a `podId`
// here means "the quoted entry names a pod", not "routing to it is allowed".
export const routeSlackReplyContent = (opts: {
  content: string;
  threadTs?: string | null;
  relayMap?: Array<{
    externalMessageId?: string;
    tgMessageId?: string;
    agentUsername?: string;
    podId?: string | null;
  }>;
}): { content: string; routedAgent: string | null; podId: string | null } => {
  const { content, threadTs, relayMap } = opts;
  if (!threadTs || !Array.isArray(relayMap)) return { content, routedAgent: null, podId: null };
  const hit = relayMap.find((entry) => String(entry.externalMessageId || entry.tgMessageId) === String(threadTs));
  if (!hit?.agentUsername) return { content, routedAgent: null, podId: null };
  const routedPodId = hit.podId ? String(hit.podId) : null;
  const mention = `@${hit.agentUsername}`;
  return content.toLowerCase().includes(mention.toLowerCase())
    ? { content, routedAgent: hit.agentUsername, podId: routedPodId }
    : { content: `${mention} ${content}`, routedAgent: hit.agentUsername, podId: routedPodId };
};

const SLACK_LIVE_RELAY_REFUSAL = 'Live relay requires a direct message with the bot; '
  + 'this connector is bound to a channel';

// Slack's inbound proof: the event's sender is the Slack user the OAuth bind
// proved (`config.slackUserId`), never a value a request supplied.
export const slackInboundAdapter: InboundRelayAdapter<SlackIntegrationDoc, { user?: string }> = {
  provider: 'slack',
  senderIsLinkedUser: (integration, event) => {
    const slackUserId = integration.config?.slackUserId;
    return Boolean(slackUserId) && event?.user === slackUserId;
  },
  // Slack's own audience test, not the shared private-chat one: the OAuth bind
  // stores the installer's DM as chatType 'im', which that rule read as a group
  // and refused. A DM (`im`) with no channel is 1:1; a channelId, or a bound
  // chat of any other type, is a channel. The same reading as F143's
  // surfaceBindDeclarations.slack and isRelayableIntegration above. A row with
  // no chat yet has nothing to judge.
  liveRelayRefusal: (row) => {
    const config = row.config || {};
    if (config.channelId) return SLACK_LIVE_RELAY_REFUSAL;
    if (config.chatId && config.chatType !== 'im') return SLACK_LIVE_RELAY_REFUSAL;
    return null;
  },
};

// Inbound Slack DM → Commonly pod. The event route has already proven the
// Slack signature and selected the team/channel row; this function repeats
// the ownership-shaped checks because a bridge is never allowed to rely on a
// caller's selection alone.
/**
 * F727: what a caller that retries a failed relay learns while it runs.
 * `mayHaveWritten` turns true just before anything durable is written: the
 * pod message (once the pod fence has passed, at once before the insert), or
 * a decision-card ruling (once `beforeWrite` resolves). From then on a failure
 * must not run the relay again. A failure before it, a card lookup or the
 * pod fence's read included, may run it again, even after `beforeWrite` left
 * its durable mark: the caller clears that mark when it tries again.
 */
export interface SlackRelayProgress {
  mayHaveWritten: boolean;
  beforeWrite?: () => Promise<void>;
  onUnsentNotice?: UnsentNotice;
  // F727: the reply this message is owed once it is stored ("no lead"), set
  // before the write so `beforeWrite` can keep it durably with its mark.
  pendingNotice?: string | null;
  // F727: set once the pod write has returned, so the message is stored. Only
  // then is the kept copy of the "no lead" reply owed after a failure.
  stored?: boolean;
  // F727: drops the kept copy of the "no lead" reply, for a message the pod
  // refused after the mark: nothing was stored, so nobody is owed it.
  dropPendingNotice?: () => Promise<void>;
}

export const relaySlackMessageToPod = async (opts: {
  integration: SlackIntegrationDoc;
  event: {
    text?: string;
    user?: string;
    ts?: string;
    thread_ts?: string;
    user_profile?: { real_name?: string; display_name?: string };
  };
  progress?: SlackRelayProgress;
}): Promise<{ relayed: boolean; routedAgent?: string | null }> => {
  const { integration, event, progress } = opts;
  const onUnsent = progress?.onUnsentNotice;
  const rawText = String(event.text || '').trim();
  if (!rawText || rawText.startsWith('/')) return { relayed: false };
  if (!integration.podId && !integration.config?.cards?.length) {
    // A user-scoped connector may have gates without an active inbound
    // destination. Fail closed rather than querying/authoring under
    // `String(undefined)`.
    console.warn('[slack-bridge] inbound dropped — connector has no active pod');
    await replyNoActivePod(integration, onUnsent);
    return { relayed: false };
  }
  const config = integration.config || {};
  // The proof is slackInboundAdapter.senderIsLinkedUser: the DM sender is the
  // Slack user the OAuth bind proved. The core mints the ProvenSender every
  // write below requires only when it passes.
  const sender = isInboundRelayableIntegration(integration, String(integration.podId))
    ? proveInboundSender(slackInboundAdapter, integration, event)
    : null;
  if (!sender) {
    console.warn(
      `[slack-bridge] inbound dropped integration=${String(integration._id)}: `
      + 'unbound or mismatched DM sender',
    );
    return { relayed: false };
  }
  const cardReply = await resolveDecisionCardReply({
    integrationId: integration._id,
    linkedUserId: String(config.linkedUserId),
    cards: config.cards,
    provider: 'slack',
    text: rawText,
    replyToExternalId: event.thread_ts,
    // Just before the ruling: a run that stops after it is never run again,
    // so a ruling can't come back as a late reply of the same message.
    beforeRuling: progress ? async () => {
      if (progress.beforeWrite) await progress.beforeWrite();
      progress.mayHaveWritten = true;
    } : undefined,
  });
  if (cardReply.confirmation) {
    try {
      const token = await connectorSecrets.get(String(config.botTokenRef));
      // Within the same deadline as a reply: a stalled send would hold the run,
      // and on the sweep the whole pass. One that runs out is logged, not kept.
      const sent = await postWithin(
        token, String(config.chatId), escapeSlackMrkdwn(cardReply.confirmation), cardReply.externalMessageId,
      );
      if (!sent.ok) {
        console.warn('[slack-bridge] card confirmation was not sent');
        await deliveryFailures.noteBoundChatDeliveryFailure(integration, config.chatId, sent);
      }
    } catch (error) {
      console.warn('[slack-bridge] card confirmation failed:', (error as Error).message);
    }
  }
  if (cardReply.handled && !cardReply.lateReply) return { relayed: false };
  if (!cardReply.lateReply && !integration.podId) {
    await replyNoActivePod(integration, onUnsent);
    return { relayed: false };
  }
  const routed = routeSlackReplyContent({
    content: rawText,
    threadTs: event.thread_ts,
    relayMap: cardReply.lateReply ? [] : config.relayMap,
  });
  // ADR-025 D11: a thread reply answers the line it quotes, so it belongs in THAT
  // pod — not in whichever pod is this connector's active destination. The quoted
  // pod is re-derived here rather than trusted from the map: the map is written
  // at send time and an entry can outlive its gate, its pod, or the owner's
  // membership (100-entry cap, owner-editable gates). Any failure refuses in the
  // chat and posts nothing. Falling back to the active pod is the defect this
  // rule exists for — the user's answer to B would be authored into A and the
  // agent it names would wake there without B's thread.
  //
  // An entry with no `podId` is not this case: it was written before multi-pod
  // routing shipped, carries no pod to check, and routes as it always has.
  //
  // The predicate is `isRoutedPodTarget` (gate + membership, one home in
  // connectorRelayPolicy): the same rule the outbound relay and decision-card
  // delivery read, so a fix to the rule reaches all of them. Note what it does
  // NOT bound — the ACTIVE pod is exempt from the gate by design (see
  // isInboundRelayableIntegration above), so this check applies only to the
  // quoted pod, and only when it differs from the active one. The shared
  // predicate answers gate + membership; the bridge's own predicate adds the
  // protocol-health conditions only Slack knows (liveRelay, chatType, teamId).
  let podId = cardReply.lateReply?.podId || String(integration.podId);
  if (routed.podId && String(routed.podId) !== String(podId)) {
    const routedPod = await Pod.findById(routed.podId).select('name type createdBy members').lean();
    if (!isRoutedPodTarget({
      integration,
      pod: routedPod,
      podId: routed.podId,
      userId: config.linkedUserId,
    }) || !isRelayableIntegration(integration, routed.podId)) {
      console.warn(
        `[slack-bridge] thread reply refused — quoted pod ${routed.podId} is no longer routed to this chat`,
      );
      await replyRoutedPodRefused(
        integration,
        routedPod?.name ? String(routedPod.name) : `pod ${routed.podId}`,
        onUnsent,
      );
      return { relayed: false };
    }
    podId = String(routed.podId);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { extractMentions } = require('./agentMentionService');
  const lead = config.gates?.[podId]?.lead;
  const plainMessage = !routed.routedAgent && !event.thread_ts && !cardReply.lateReply
    // Slack wraps emails (<mailto:a@b.com|a@b.com>) and user mentions (<@U123>) in <...>;
    // neither addresses an agent, so they must not turn a plain DM into a mention.
    && extractMentions(String(rawText).replace(/<[^<>]*>/g, ' ')).length === 0;
  const replyToMessageId = cardReply.lateReply?.messageId || null;
  const senderName = event.user_profile?.display_name || event.user_profile?.real_name;

  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const User = require('../models/User');

  const author = await loadInboundAuthor({
    podId,
    sender,
    logPrefix: '[slack-bridge]',
    onNotMember: () => replyNoActivePod(integration, onUnsent),
  });
  if (!author) return { relayed: false };
  const { pod, linkedUser } = author;
  let addressedLead: string | null = null;
  if (plainMessage && typeof lead === 'string' && /^[a-z0-9_-]{2,}$/i.test(lead)) {
    try {
      const member = await User.findOne({ _id: { $in: pod.members }, username: lead, isBot: true });
      if (member) addressedLead = lead;
    } catch (error) {
      console.warn('[slack-bridge] lead membership lookup failed:', (error as Error).message);
    }
  }
  const routedText = addressedLead ? `@${addressedLead} ${routed.content}` : routed.content;
  const routedAgent = routed.routedAgent || addressedLead;
  const noLead = plainMessage && !addressedLead;
  if (progress) progress.pendingNotice = noLead ? NO_LEAD_REPLY : null;
  const content = senderName
    ? `💬 ${senderName} (via Slack): ${routedText}`
    : `💬 (via Slack): ${routedText}`;
  // A post is durable. As in the Telegram bridge, the core does not turn a later
  // wake or socket failure into a Slack retry that writes the same message again.
  try {
    await writeInboundAsLinkedUser({
      podId,
      podType: pod.type,
      sender,
      linkedUser,
      content,
      replyToMessageId,
      lateReplyThreadRootId: cardReply.lateReply?.threadRootId,
      logPrefix: '[slack-bridge]',
      beforeWrite: progress?.beforeWrite,
      // Not at the mark: a fence read that fails between the two stored
      // nothing, and that relay may run again.
      beforeInsert: () => { if (progress) progress.mayHaveWritten = true; },
    });
    if (progress) progress.stored = true;
  } catch (error) {
    if (!(error instanceof PodClosedError)) throw error;
    // Nothing was stored. The event finishes as handled, so a Slack retry of
    // it is deduplicated and the chat hears this once.
    // F727: the mark kept a "no lead" copy, owed only once the message is
    // stored. It goes before the refusal, so a sweep that finds this row
    // (its outcome unrecorded) can't say the message reached the pod. A drop
    // that fails is logged: that leaves the copy only if the outcome then
    // isn't recorded either.
    if (progress?.pendingNotice && !progress.mayHaveWritten && progress.dropPendingNotice) {
      try {
        await progress.dropPendingNotice();
      } catch (dropError) {
        console.warn('[slack-bridge] the no-lead copy was not dropped:', (dropError as Error).message);
      }
    }
    await replyPodClosed(integration, error.code === 'pod_gone', event.ts, onUnsent);
    return { relayed: false };
  }
  // The run waits for the notice, so a send that fails is kept for its own
  // retry while the run still holds the row. Slack has had its ack since
  // before the relay began, so the wait holds up nothing it sees. A notice that
  // can't be kept fails the run after the message is stored, so it is never
  // relayed again, and the copy the pre-write mark kept becomes the notice's
  // retry (slackInboundRetryService).
  if (noLead) await replyNoLead(integration, onUnsent);
  return { relayed: true, routedAgent };
};

module.exports = {
  SLACK_REPLY_TIMEOUT_MS,
  relayAgentMessageToSlack,
  relaySlackMessageToPod,
  sendSlackNoticeAgain,
  routeSlackReplyContent,
  renderSlackDecisionCard,
  isRelayableIntegration,
  isInboundRelayableIntegration,
  slackRelayAdapter,
  slackInboundAdapter,
};
