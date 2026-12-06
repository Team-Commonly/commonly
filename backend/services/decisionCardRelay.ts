/**
 * A decision card is a relay-only view of a server-validated decision
 * request. It crosses the outbound dispatch seam, but deliberately never
 * becomes part of the workspace message payload.
 */
export interface DecisionCardOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface DecisionRelayCard {
  // The request is posted before its DecisionRequest row exists. Channel
  // replies bind through the persisted pod message id, not this optional id.
  decisionId?: string;
  title: string;
  question: string;
  options: DecisionCardOption[];
  context?: string;
  // Who rules on it, when the agent named them. A bridge interrupts only a
  // chat linked to one of these people.
  deciders?: Array<{ userId: string; username: string }>;
  // F655: people who can't rule it (the agent's owners on an approval card,
  // unless every person in the pod is an owner). A bridge never interrupts
  // their chat with it: their reply could only be refused.
  excludedUserIds?: string[];
}
