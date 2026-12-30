/**
 * F842: how a person's message that named nobody reached the agent that has it,
 * carried on its event as `payload.unnamed`.
 *
 *   'own'         it is that person's own agent in the pod
 *   'talking-to'  they were already talking with it
 *   'adjacent'    it had just spoken to the pod's one person (ADR-018 D6.4)
 *   'listener'    nobody to pick it for: one of the agents that hear every message
 *   'its-work'    it is hosted, and nobody else has a message that names its task or PR
 *   'handoff'     it hosts the pod, and one of the others didn't answer
 *
 * unnamedListenerService picks 'own', 'talking-to' and 'listener',
 * agentMentionService marks 'adjacent' and 'its-work', and askFallbackService
 * 'handoff'. Absent means the message named the agent, or nobody had to be
 * chosen: it was the only listener, or they all woke.
 */
export type UnnamedVia = 'own' | 'talking-to' | 'adjacent' | 'listener' | 'its-work' | 'handoff';

const viaOf = (payload: unknown): string => String((payload as { unnamed?: unknown } | null | undefined)?.unnamed || '');

/** The marks of an agent that heard the message before the rest of the pod. */
export const HEARD_FIRST: readonly UnnamedVia[] = ['own', 'talking-to', 'adjacent', 'listener', 'its-work'];

/** How the CLI acknowledges a message another agent claimed: that agent has it. */
export const CLAIM_HELD_REASON = 'claim-held';

/**
 * The CLI's reason for a turn that ran and printed nothing. When it was named or
 * replied to it closes its claim as completed then, so only this says what happened.
 */
export const EMPTY_TURN_REASON = 'empty-output';

/**
 * The CLI's reasons for a turn that can't run until somebody is at that computer
 * (claudeSetupFault, cli/src/lib/turn-failure-notice.js). It says so in the pod
 * itself, and that line isn't an answer.
 */
export const CANT_RUN_REASONS: readonly string[] = ['claude-signed-out', 'claude-terms'];

/** The CLI's reason for an event it can't take now, because its agent is at work on something else. */
const BUSY_REASON = 'claimed-work';
/**
 * Endings with a reason that still leave nothing to pass on: a bare NO_REPLY the
 * server took out of a reply, a message another agent has, and an event this
 * agent had finished before.
 */
const NOTHING_TO_PASS_ON = new Set(['silent_or_empty', CLAIM_HELD_REASON, 'duplicate-delivery']);

/**
 * Why the agent that heard a message before the rest of the pod didn't answer it,
 * read from how it settled the event. Null when nobody else has to be asked: it
 * answered, it says it has the message, or it read the message and chose to say
 * nothing, and that ends it. A reason on `no_action`, and `skipped`, say that it
 * didn't act on this event (AckResult in docs/openapi/cap-kernel.yaml), the same
 * line digestConsumedBy draws (agentEventService).
 */
export const unansweredBecause = (
  delivery: { outcome?: unknown; reason?: unknown } | null | undefined,
): 'failed' | 'not-picked-up' | null => {
  const outcome = delivery?.outcome;
  const reason = String(delivery?.reason || '');
  if (outcome === 'error') return 'failed';
  if (outcome !== 'skipped' && !(outcome === 'no_action' && reason)) return null;
  if (NOTHING_TO_PASS_ON.has(reason)) return null;
  return reason === BUSY_REASON ? 'not-picked-up' : 'failed';
};

/**
 * What an agent reads with a message nobody else woke on (F842). Its silence ends
 * it, so an agent that thinks another one should answer has to say so.
 */
export const HEARD_ALONE_CUE = '[No other agent is asked if you stay silent. If another agent here should answer, @mention it.]';

/**
 * The host stands in for an agent the sender would have expected. A message that
 * was nobody's in particular goes to the next listener instead, and so does one
 * about a task, as it does when the task's owner runs on somebody's computer.
 */
export const passesToListener = (payload: unknown): boolean => ['listener', 'its-work'].includes(viaOf(payload));

/** Nobody else woke on this message, so it has to be passed on when this agent's turn fails. */
export const heardItFirst = (payload: unknown): boolean => (HEARD_FIRST as readonly string[]).includes(viaOf(payload));

/**
 * A person's message in the channel that this agent woke on without a mark: it
 * owns a task or PR the message names, was named or replied to, or every listener
 * woke. How its turn ended decides here too, once it is known that it had its turn.
 */
export const heardUnmarked = (payload: unknown): boolean => {
  const { senderIsHuman, threadRootId } = (payload || {}) as { senderIsHuman?: unknown; threadRootId?: unknown };
  return senderIsHuman === true && !threadRootId && !viaOf(payload);
};

/**
 * A hosted agent hears an unnamed message as a mention, because that is the wake
 * it takes, but nobody named it. One agent answers such a message, so it stands
 * down on a claim somebody else holds, as an ambient listener does: while it
 * holds one of these marks, another agent can only have the message because it
 * was passed on.
 */
export const singleAnswerWake = (payload: unknown): boolean => heardItFirst(payload) || viaOf(payload) === 'handoff';
