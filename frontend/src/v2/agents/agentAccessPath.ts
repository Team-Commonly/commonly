/** The ownership and access page for one agent (F788). Its own module, so a page that links here doesn't load the page. */
export const agentAccessPath = (agentName: string, instanceId?: string | null): string => (
  `/v2/agents/${encodeURIComponent(agentName)}/${encodeURIComponent(instanceId || 'default')}/access`
);
