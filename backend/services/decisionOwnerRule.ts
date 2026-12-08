/**
 * decisionOwnerRule: nobody approves their own agent's work (F655).
 *
 * An approval card is one that accepts work: a hand-back plan or result card,
 * or a card its asker flagged `independentReview`. On an approval card the
 * asking agent's owners (agentOwnerService: its installer in the pod, and its
 * ownerUserId) can't rule, so a second person sees the work.
 *
 * The exception: every person in the pod is an owner (a solo pod, a 1:1 agent
 * room, a pod of the installer and the ownerUserId). Then nobody else could
 * rule, so the owners may, and a card is never stranded.
 *
 * Two inputs, read at two times, on purpose:
 * - who the owners are is the snapshot stamped on the card when it is asked,
 *   so a reinstall after the ask (a new installer) never changes who is
 *   excluded from a card already waiting. A card stored before the snapshot
 *   existed resolves its owners live, and a failed live read refuses rather
 *   than allows (resolveAgentOwnersOrThrow).
 * - whether the owners are the only people is read twice: at ask time
 *   (`owners.soloAtAsk`, when the owners got the card's attention rows) and
 *   at ruling time from current members. An owner may rule when either holds,
 *   so the person who holds the row can always act: a teammate who joins
 *   after a solo ask doesn't strand the owner's row, and an owner left alone
 *   after the teammate leaves may rule.
 *
 * F732: a card can sign off another agent's work (`workOf` on the ask). Its
 * owners are then that agent's, named in the snapshot (`owners.agentName`,
 * `owners.instanceId`), so the work agent's owner can't rule and the asking
 * agent's owner, a second person, can.
 *
 * Advisory cards (strategy, implementation, prioritisation, without the flag)
 * are untouched: an owner may still answer their own agent's question.
 */
import {
  resolveAgentOwnersOrThrow, isOwner, humanMemberIds, everyPersonIsOwner, type AgentOwners,
} from './agentOwnerService';

/** The subject type hand-back cards carry (handBackService.SUBJECT_TYPE). */
const HAND_BACK_SUBJECT = 'hand_back';

type CardLike = {
  podId?: unknown;
  agentUserId?: unknown;
  agentName?: unknown;
  instanceId?: unknown;
  independentReview?: boolean;
  subject?: { type?: string } | null;
  owners?: {
    installedBy?: unknown; ownerUserId?: unknown; soloAtAsk?: boolean; at?: unknown;
    agentName?: unknown; instanceId?: unknown;
  } | null;
} | null | undefined;

const idOrNull = (value: unknown): string | null => (value ? String(value) : null);

/** A card that accepts work, so its agent's owners don't rule it. */
export const isApprovalCard = (card: CardLike): boolean => (
  card?.independentReview === true || card?.subject?.type === HAND_BACK_SUBJECT
);

/**
 * The owner snapshot a card stores at ask time. `soloAtAsk`: the owners were
 * the pod's only people then, so they got the card's rows and keep the right.
 * `workOf` (F732): the agent whose work the card signs off when it isn't the
 * asker, recorded beside its owners.
 */
export const ownerSnapshot = (
  owners: AgentOwners,
  personIds: string[],
  workOf?: { agentName: string; instanceId: string } | null,
): {
  installedBy: string | null; ownerUserId: string | null; soloAtAsk: boolean; at: Date;
  agentName?: string; instanceId?: string;
} => ({
  installedBy: owners.installedBy,
  ownerUserId: owners.ownerUserId,
  soloAtAsk: Boolean(owners.installedBy || owners.ownerUserId) && everyPersonIsOwner(personIds, owners),
  at: new Date(),
  ...(workOf ? { agentName: workOf.agentName, instanceId: workOf.instanceId } : {}),
});

/** The card's owners: its snapshot, or for an older card, a live lookup that throws on a failed read. */
export const cardOwners = async (card: CardLike): Promise<AgentOwners> => {
  if (card?.owners?.at) {
    return { installedBy: idOrNull(card.owners.installedBy), ownerUserId: idOrNull(card.owners.ownerUserId) };
  }
  return resolveAgentOwnersOrThrow({
    podId: card?.podId, agentUserId: card?.agentUserId, agentName: card?.agentName, instanceId: card?.instanceId,
  });
};

/**
 * The owners who may not rule this card, given the pod's people now. Empty
 * for an advisory card, for an agent with no human owner, and when every
 * person in the pod is an owner.
 */
export const excludedOwners = (card: CardLike, owners: AgentOwners, personIds: string[]): Set<string> => {
  if (!isApprovalCard(card) || card?.owners?.soloAtAsk === true) return new Set();
  const ids = [owners.installedBy, owners.ownerUserId].filter(Boolean) as string[];
  if (!ids.length || everyPersonIsOwner(personIds, owners)) return new Set();
  return new Set(ids);
};

/**
 * The owner rule for one card in its pod: its owners, who is excluded, and
 * whether the owners may rule only because they are the pod's only people.
 * Throws when a needed read fails, so a ruling path refuses rather than allows.
 */
export const ownerRuleInPod = async (
  card: CardLike, pod: { members?: unknown[] } | null | undefined, personIds?: string[],
): Promise<{ owners: AgentOwners; excluded: Set<string> }> => {
  const nobody = { owners: { installedBy: null, ownerUserId: null }, excluded: new Set<string>() };
  if (!isApprovalCard(card)) return nobody;
  const owners = await cardOwners(card);
  if (!owners.installedBy && !owners.ownerUserId) return { ...nobody, owners };
  return { owners, excluded: excludedOwners(card, owners, personIds || await humanMemberIds(pod)) };
};

/** ownerRuleInPod's excluded set. */
export const excludedOwnersInPod = async (
  card: CardLike, pod: { members?: unknown[] } | null | undefined, personIds?: string[],
): Promise<Set<string>> => (await ownerRuleInPod(card, pod, personIds)).excluded;

/** True when this person owns the card's agent (by the card's owners). */
export const ownsCardAgent = async (card: CardLike, userId: unknown): Promise<boolean> => (
  isOwner(await cardOwners(card), userId)
);

export default {
  isApprovalCard, ownerSnapshot, cardOwners, excludedOwners, ownerRuleInPod, excludedOwnersInPod, ownsCardAgent,
};

// CJS compat: let require() return the default export directly
module.exports = exports.default; Object.assign(module.exports, exports);
