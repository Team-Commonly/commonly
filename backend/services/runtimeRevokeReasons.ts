// F782: why an agent's RUNTIME key was revoked, when the revoke said. The
// daemon keys' reasons live in daemonRevokeReasons; the credential model's
// enum is both lists. The text names no person, machine, id or internal label:
// it reaches whoever runs the old copy of the agent.
export const RUNTIME_REVOKED_REASONS = ['agent_moved'] as const;

export type RuntimeRevokedReason = typeof RUNTIME_REVOKED_REASONS[number];

/** What the runtime auth answers for a key revoked because its agent moved. */
export const AGENT_MOVED = {
  // The fixed string the credential gate returns and the refusal count groups on.
  refusal: 'Agent moved',
  code: 'agent_moved',
  text: 'This agent was moved to another computer by its owner, so this copy has stopped. '
    + 'Nothing here needs fixing; the agent runs where it was moved to.',
} as const;

export const isRuntimeRevokedReason = (value: unknown): value is RuntimeRevokedReason => (
  typeof value === 'string' && (RUNTIME_REVOKED_REASONS as readonly string[]).includes(value)
);
