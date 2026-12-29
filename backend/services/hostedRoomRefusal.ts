const HOSTED_NO_SHARED_OWNER = 'hosted_no_shared_owner';
const AGENT_NOT_OPEN_YET = 'agent_not_open_yet';

/**
 * Nobody who hosts this agent shares a pod with the person opening a DM, so no
 * one's line can carry the turn. It names no account: who hosts an agent isn't
 * the person's to learn from a refusal. No dependencies, so the broker's callers
 * can catch it without loading the hosted runtime.
 */
export class HostedRoomRefusedError extends Error {
  readonly code = HOSTED_NO_SHARED_OWNER;

  readonly status = 403;

  constructor() {
    super("This agent isn't hosted in a pod you're in. Join a pod where someone hosts it to talk to it.");
    this.name = 'HostedRoomRefusedError';
  }
}

/** A built-in agent that isn't open yet (`notOpenYet`) gets no new room either: a room installs it. */
export class AgentNotOpenYetError extends Error {
  readonly code = AGENT_NOT_OPEN_YET;

  readonly status = 403;

  constructor() {
    super("This agent isn't open yet.");
    this.name = 'AgentNotOpenYetError';
  }
}

/** Either reason a room isn't opened, each with its status, code and message for the person asking. */
export const isHostedRoomRefusal = (error: unknown): error is HostedRoomRefusedError | AgentNotOpenYetError => (
  [HOSTED_NO_SHARED_OWNER, AGENT_NOT_OPEN_YET].includes(String((error as { code?: unknown } | null | undefined)?.code))
);
