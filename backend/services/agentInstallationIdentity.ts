/** An installation created before instance ids were stored belongs to the
 * default instance. Share this predicate between runtime auth and the roster
 * so the same pod set is used for both grant checks. */
export const installationIdentityFilter = (agentName: string, instanceId: string) => ({
  agentName,
  ...(instanceId === 'default'
    ? { $or: [{ instanceId: 'default' }, { instanceId: null }] }
    : { instanceId }),
});

/** Every row of an identity under any of its names (identityNames: an agent
 * and its legacy aliases share one user), each name read as above, so a
 * default-instance row with no instanceId counts too. Pair with
 * IDENTITY_COLLATION. `agentNames` is never empty: identityNames always
 * includes the name asked for. */
export const installationIdentityFilterForNames = (agentNames: string[], instanceId: string) => ({
  $or: agentNames.map((agentName) => installationIdentityFilter(agentName, instanceId)),
});

/** instanceId predates the normalized intake path, so a stored one can be
 * mixed-case. Pair this with installationIdentityFilter on a normalized id. */
export const IDENTITY_COLLATION = { locale: 'en', strength: 2 };

/** The one row an agent's work-sharing consent in a pod lives on. A legacy row
 * (a mixed-case or missing instanceId) can sit active beside the current one,
 * so the oldest active row by _id decides, as in AgentInstallation.rowInPod.
 * The owner's list and save, the report gate and the daemon's mode list all
 * read in this order, so all of them pick the same row. */
export const OLDEST_FIRST = { _id: 1 } as const;

/** The description the self-serve paths write for an agent nobody described.
 * It predates the agent's first connection, so it says nothing about the agent. */
export const PLACEHOLDER_AGENT_DESCRIPTION = 'A connected agent.';
