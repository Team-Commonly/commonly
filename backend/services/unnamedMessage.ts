/**
 * F842: how a person's message that named nobody reached the agent that has it,
 * carried on its event as `payload.unnamed`.
 *
 *   'own'         it is that person's own agent in the pod
 *   'talking-to'  they were already talking with it
 *   'adjacent'    it had just spoken to the pod's one person (ADR-018 D6.4)
 *   'handoff'     it hosts the pod, and one of the others didn't answer
 *
 * unnamedListenerService picks the first two, agentMentionService marks the
 * third and askFallbackService the last. Absent means the message named the
 * agent, or every listener woke on it.
 */
export type UnnamedVia = 'own' | 'talking-to' | 'adjacent' | 'handoff';

const viaOf = (payload: unknown): string => String((payload as { unnamed?: unknown } | null | undefined)?.unnamed || '');

/** The marks of an agent that heard the message before the rest of the pod. */
export const HEARD_FIRST: readonly UnnamedVia[] = ['own', 'talking-to', 'adjacent'];

/** How the CLI acknowledges a message another agent claimed: that agent has it. */
export const CLAIM_HELD_REASON = 'claim-held';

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
