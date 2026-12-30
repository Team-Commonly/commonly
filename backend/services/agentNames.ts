/**
 * The names one agent goes by. An older name in this map is the same agent as
 * its current one: one bot user, one memory, one key. Anything that decides who
 * may act on an agent asks about all of them (identityNames), so the question
 * and the action always cover the same names.
 */
const LEGACY_AGENT_MAP: Record<string, string> = {
  'commonly-summarizer': 'commonly-bot',
};

/**
 * Agents the instance itself runs as: installing one never makes its installer
 * the owner, and only an instance admin gets its key. An operator names more
 * of them in COMMONLY_PLATFORM_AGENTS, by agent name and separated by commas.
 */
const platformAgents = (): Set<string> => new Set([
  'commonly-bot',
  ...(process.env.COMMONLY_PLATFORM_AGENTS || '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean),
]);

/**
 * Built-in names for an agent somebody runs. Unlike the platform's own, each
 * copy has one owner, the same as a published agent (services/agentHolder).
 */
const PERSON_RUN_BUILT_INS = new Set(['claude-code', 'codex', 'openclaw', 'newshound', 'socialpulse']);

/**
 * Built-in agents every pod shares. They keep no memory between runs: what one
 * pod's run saved would be read in the next pod's.
 */
const AGENTS_WITHOUT_MEMORY = new Set(['commonly-bot', 'pod-summarizer', 'pod-welcomer', 'task-clerk']);

/** The current name for this one, lower-cased. */
export const resolveAgentType = (name: string): string => {
  const normalized = name?.toLowerCase();
  return LEGACY_AGENT_MAP[normalized] || normalized;
};

/** Every name an identity's rows can sit under, its legacy aliases included. */
export const identityNames = (name: string): string[] => {
  const type = resolveAgentType(name);
  const aliases = Object.keys(LEGACY_AGENT_MAP).filter((alias) => LEGACY_AGENT_MAP[alias] === type);
  return Array.from(new Set([name.toLowerCase(), type, ...aliases]));
};

/** Whether this is an older name for an agent that goes by another one now. */
export const isOlderName = (name: string): boolean => resolveAgentType(name) !== name.toLowerCase();

/** Whether this name, or the agent an older name stands for, is the platform's own. */
export const isPlatformAgent = (name: string): boolean => platformAgents().has(resolveAgentType(name));

/** Whether this is a built-in name for an agent a person runs. */
export const isPersonRunBuiltIn = (name: string): boolean => PERSON_RUN_BUILT_INS.has(resolveAgentType(name));

/** Whether the server writes this agent no memory notes, whichever of its names is given. */
export const keepsNoMemory = (name: string): boolean => AGENTS_WITHOUT_MEMORY.has(resolveAgentType(name));

/** The platform's own agents by their current names, for a query that has only their accounts to go on. */
export const platformAgentNames = (): string[] => [...platformAgents()];
