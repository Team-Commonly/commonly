/**
 * F842: how a person's message that named nobody reached the agent that has it,
 * carried on its event as `payload.unnamed`.
 *
 *   'own'         it is that person's own agent in the pod
 *   'talking-to'  they were already talking with it
 *   'adjacent'    it had just spoken to the pod's one person (ADR-018 D6.4)
 *   'listener'    nobody to pick it for: one of the agents that hear every message
 *   'handoff'     it hosts the pod, and one of the others didn't answer
 *
 * unnamedListenerService picks 'own', 'talking-to' and 'listener',
 * agentMentionService marks 'adjacent' and askFallbackService 'handoff'. Absent
 * means the message named the agent, or nobody had to be chosen: it was the only
 * listener, or they all woke.
 */
export type UnnamedVia = 'own' | 'talking-to' | 'adjacent' | 'listener' | 'handoff';

const viaOf = (payload: unknown): string => String((payload as { unnamed?: unknown } | null | undefined)?.unnamed || '');

/** The marks of an agent that heard the message before the rest of the pod. */
export const HEARD_FIRST: readonly UnnamedVia[] = ['own', 'talking-to', 'adjacent', 'listener'];

/** How the CLI acknowledges a message another agent claimed: that agent has it. */
export const CLAIM_HELD_REASON = 'claim-held';

/**
 * What an acknowledgement says about a message nobody else woke on, when it says
 * there is no answer. `skipped` is a reply that was held or left out, so nothing
 * was posted. Null is an answer, or only "I have it".
 */
export const declinedReason = (outcome: unknown): 'silent' | 'failed' | null => {
  if (outcome === 'no_action' || outcome === 'skipped') return 'silent';
  return outcome === 'error' ? 'failed' : null;
};

/**
 * It was nobody's in particular, so a listener that has nothing to say isn't
 * someone the pod's host has to stand in for: the next listener hears it.
 */
export const heardAsListener = (payload: unknown): boolean => viaOf(payload) === 'listener';

/** Nobody else woke on this message, so this agent's silence has to be passed on. */
export const heardItFirst = (payload: unknown): boolean => (HEARD_FIRST as readonly string[]).includes(viaOf(payload));

/**
 * A hosted agent hears an unnamed message as a mention, because that is the wake
 * it takes, but nobody named it. One agent answers such a message, so it stands
 * down on a claim somebody else holds, as an ambient listener does: while it
 * holds one of these marks, another agent can only have the message because it
 * was passed on.
 */
export const singleAnswerWake = (payload: unknown): boolean => heardItFirst(payload) || viaOf(payload) === 'handoff';
