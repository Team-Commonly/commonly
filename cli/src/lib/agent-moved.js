/**
 * F782: when its owner moves an agent to another computer, the server revokes
 * every key the old copy holds and answers it with 401 and code `agent_moved`.
 * That copy was retired on purpose, so a loop stops at once instead of
 * counting it as one of three auth failures and printing advice to rotate a
 * key. The server's `error` is the person's text; the fallback covers a
 * server that sent none.
 */
export const AGENT_MOVED_CODE = 'agent_moved';

const FALLBACK_TEXT = 'This agent was moved to another computer by its owner, so this copy has stopped.';

export const isAgentMoved = (error) => error?.status === 401 && error?.body?.code === AGENT_MOVED_CODE;

export const agentMovedError = (error) => {
  const text = typeof error?.body?.error === 'string' && error.body.error.trim() ? error.body.error.trim() : FALLBACK_TEXT;
  const stop = new Error(text);
  stop.code = AGENT_MOVED_CODE;
  return stop;
};
