// `agentName:instanceId`, lowercased with a missing instance as `default`, so a
// notice's payload agentKey and an agent-states row meet on one key (F339).
export const agentKeyOf = (agentName?: string, instanceId?: string | null): string => (
  `${String(agentName || '').toLowerCase()}:${String(!instanceId || instanceId === 'undefined' ? 'default' : instanceId).toLowerCase()}`
);
export const normalizeAgentKey = (key: string): string => {
  const at = key.indexOf(':');
  return at < 0 ? agentKeyOf(key) : agentKeyOf(key.slice(0, at), key.slice(at + 1));
};

// reconnect=1 keeps the agent's own name, so the page can't allocate "<name>-2".
export const agentConnectLink = (agent?: {
  agentName?: string;
  instanceId?: string;
  connectPodId?: string;
} | null): string => (
  agent?.connectPodId && agent.agentName
    ? `/v2/agents/byo?pod=${encodeURIComponent(agent.connectPodId)}&name=${encodeURIComponent(agent.agentName)}&instanceId=${encodeURIComponent(agent.instanceId || 'default')}&reconnect=1`
    : ''
);

/**
 * Where the owner of an agent makes it a new key: its connect page, or its
 * settings when no pod of theirs would open that page. Empty for anyone else.
 */
export const newKeyLinkFor = (
  payload?: { agentKey?: unknown; connectPodId?: unknown } | null, ownedAgentKeys?: Set<string>,
): string => {
  if (typeof payload?.agentKey !== 'string') return '';
  const key = normalizeAgentKey(payload.agentKey);
  if (!ownedAgentKeys?.has(key)) return '';
  const agentName = key.slice(0, key.indexOf(':'));
  const instanceId = key.slice(key.indexOf(':') + 1);
  return typeof payload.connectPodId === 'string' && payload.connectPodId
    ? agentConnectLink({ agentName, instanceId, connectPodId: payload.connectPodId })
    : `/v2/agents/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId)}`;
};
