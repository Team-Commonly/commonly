/**
 * wakeReferenceService: the message that woke an external runtime's turn
 * (F756), so the server knows the person an external agent's post or tool
 * call acts for, as it does for a native run (messageActorService,
 * `answeringMessageId`).
 *
 * A runtime (CAP, MCP, webhook, BYO) is handed each event with its id and the
 * delivery's `deliveryId` (ADR-026 D6: a nonce minted at every claim). It can
 * echo the pair, its wake reference, on a post or a tool call. The server
 * never takes a person from the request. It reads the event and accepts the
 * reference only while that delivery is outstanding:
 *   - the event is the calling agent's, under any name its user goes by
 *     (AgentIdentityService.identityNames), in the instance it calls as;
 *   - it is `delivered`, and its nonce is the presented deliveryId. The ack
 *     clears the nonce, and so do the requeue and a release, so a reference
 *     lives exactly as long as the turn it woke: an old wake can't be used to
 *     name its person on later calls. The CLI poller acks after the turn's
 *     handler returns, so the turn's own calls land inside that window;
 *   - it is in the pod the call is for;
 *   - it is a type a person's message wakes (the native claimable set), and
 *     it names that message.
 * Anything else is no reference: the call goes on and records the owner
 * only, as before (ADR-004: an optional field, absent means today's
 * behaviour). The read never throws.
 *
 * It names a message, not a person: who wrote it, and whether that person may
 * be named, is messageActorService's to decide, the same way for every runtime.
 */
import { Types } from 'mongoose';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const RoomGrant = require('../models/RoomGrant');

/**
 * Where a runtime puts its wake reference, as `<eventId>:<deliveryId>`: this
 * header on a CAP post and on the broker's push and gh routes, and this key
 * in `params._meta` on a broker MCP tool call. Never in a body or in a tool's
 * arguments, which reach the vendor and the call's digest.
 */
export const WAKE_HEADER = 'x-commonly-wake';
export const WAKE_META_KEY = 'commonly/wake';

export interface WakeReference {
  eventId: string;
  deliveryId: string;
}

/** Event types a person's message wakes, as the native runtime claims them. */
export const PERSON_WOKEN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'chat.mention', 'thread.mention', 'mention', 'chat.message', 'message.posted', 'dm.message',
]);

// A deliveryId is a server-minted nonce; anything far longer isn't one.
const MAX_DELIVERY_ID_LENGTH = 128;

/**
 * A wake reference from untrusted input (a header, `_meta`, a body field),
 * or null. Takes an object `{ eventId, deliveryId }` or the string form
 * `<eventId>:<deliveryId>`.
 */
export const parseWakeReference = (raw: unknown): WakeReference | null => {
  let eventId: unknown;
  let deliveryId: unknown;
  if (typeof raw === 'string') {
    const at = raw.indexOf(':');
    if (at <= 0) return null;
    eventId = raw.slice(0, at).trim();
    deliveryId = raw.slice(at + 1).trim();
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    ({ eventId, deliveryId } = raw as { eventId?: unknown; deliveryId?: unknown });
  } else {
    return null;
  }
  if (typeof eventId !== 'string' || !/^[a-fA-F0-9]{24}$/.test(eventId)) return null;
  if (typeof deliveryId !== 'string' || !deliveryId || deliveryId.length > MAX_DELIVERY_ID_LENGTH) return null;
  return { eventId, deliveryId };
};

/**
 * The id of the message that woke the caller's outstanding delivery in this
 * pod, or null when the reference doesn't verify. One warn names why, never
 * the nonce.
 */
export const wakeMessageId = async (
  raw: unknown,
  caller: { agentName: string; instanceId?: string | null; podId: unknown },
): Promise<string | null> => {
  const reference = parseWakeReference(raw);
  if (!reference) {
    if (raw != null && raw !== '') console.warn('[wake-reference] malformed reference; recording the owner only');
    return null;
  }
  try {
    const names: string[] = AgentIdentityService.identityNames(String(caller.agentName || ''));
    const event = await AgentEvent.findOne({
      _id: new Types.ObjectId(reference.eventId),
      agentName: { $in: names },
      instanceId: String(caller.instanceId || 'default'),
      status: 'delivered',
      deliveryNonce: reference.deliveryId,
    }).select('podId type payload.messageId').lean() as {
      podId?: unknown; type?: string; payload?: { messageId?: unknown } | null;
    } | null;
    if (!event) {
      console.warn(
        `[wake-reference] ${reference.eventId} is not an outstanding delivery of this agent; recording the owner only`,
      );
      return null;
    }
    if (String(event.podId || '') !== String(caller.podId || '')) {
      console.warn(`[wake-reference] ${reference.eventId} woke another pod; recording the owner only`);
      return null;
    }
    if (!PERSON_WOKEN_EVENT_TYPES.has(String(event.type || ''))) return null;
    const messageId = event.payload?.messageId;
    return messageId != null && messageId !== '' ? String(messageId) : null;
  } catch (error) {
    console.warn('[wake-reference] read failed; recording the owner only:', (error as Error).message);
    return null;
  }
};

/**
 * The pod a broker grant acts in: its target pod, or the pod a seat grant is
 * bound to for a task. A seat grant bound to nothing has no pod, so no one is
 * named on its calls.
 */
const grantPodId = async (grantId: string): Promise<string | null> => {
  const grant = await RoomGrant.findOne({ grantId }).select('target binding').lean() as {
    target?: { kind?: string; id?: unknown }; binding?: { podId?: unknown } | null;
  } | null;
  if (!grant) return null;
  if (grant.target?.kind === 'pod' && grant.target.id) return String(grant.target.id);
  return grant.binding?.podId ? String(grant.binding.podId) : null;
};

/**
 * The wake reference a request carries. A spawn credential minted for one turn
 * holds that turn's (`turnWake`, named at the mint), and it wins: every call
 * the turn's tools make with it, through any adapter or transport, names the
 * turn's wake with nothing to pass along. Otherwise what the caller presented
 * (the header, or `_meta` on an MCP call). It is only a reference: whoever
 * uses it still verifies it.
 */
export const wakeFor = (
  credential: { turnWake?: unknown } | null | undefined,
  presented: unknown,
): unknown => {
  const bound = credential?.turnWake;
  return typeof bound === 'string' && bound ? bound : (presented ?? null);
};

/**
 * F756: the person a seat's broker call acts for, from the wake reference it
 * sent (`BrokerCallInput.onBehalfOfUserId`). It is named only when the
 * delivery woke the agent in the pod the grant acts in, by the rule a post
 * uses (messageActorService.personWhoAsked), so a call on one pod's grant
 * never names someone who asked in another. It decides nothing: the grant and
 * the connection owner still decide the call. Null when there's no reference
 * or it doesn't verify; never throws.
 */
export const askerForGrantCall = async (
  raw: unknown,
  caller: { grantId: string; agentUserId: string; agentName: string; instanceId?: string | null },
): Promise<string | null> => {
  if (raw == null || raw === '') return null;
  try {
    const podId = await grantPodId(caller.grantId);
    if (!podId) return null;
    const messageId = await wakeMessageId(raw, { agentName: caller.agentName, instanceId: caller.instanceId, podId });
    if (!messageId) return null;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { personWhoAsked } = require('./messageActorService');
    return await personWhoAsked(podId, String(caller.agentUserId), messageId) as string | null;
  } catch (error) {
    console.warn('[wake-reference] asker read failed; recording the owner only:', (error as Error).message);
    return null;
  }
};

export default {
  parseWakeReference, wakeMessageId, wakeFor, askerForGrantCall, PERSON_WOKEN_EVENT_TYPES, WAKE_HEADER, WAKE_META_KEY,
};

// CJS compat: let require() return the default export directly
module.exports = exports.default; Object.assign(module.exports, exports);
