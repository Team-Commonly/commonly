// What an agent's user token may do, and what it is stored with.
import User from '../models/User';

export const AGENT_USER_TOKEN_SCOPES = new Set<string>([
  'agent:events:read',
  'agent:events:ack',
  'agent:context:read',
  'agent:messages:read',
  'agent:messages:write',
]);

export const normalizeScopes = (scopes: unknown): string[] => {
  if (!Array.isArray(scopes)) return [];
  return Array.from(new Set(scopes.filter((scope) => AGENT_USER_TOKEN_SCOPES.has(scope))));
};

/**
 * The scopes to store with a user token. A request that names none gets every
 * scope, written out: an empty list grants nothing. Null when it names scopes
 * and none is one of ours, so a misspelling is refused instead of granting all.
 */
export const tokenScopesFor = (requested: unknown): string[] | null => {
  if (requested == null || (Array.isArray(requested) && requested.length === 0)) {
    return Array.from(AGENT_USER_TOKEN_SCOPES);
  }
  const scopes = normalizeScopes(requested);
  return scopes.length > 0 ? scopes : null;
};

export const UNKNOWN_TOKEN_SCOPES = {
  code: 'unknown_token_scopes',
  error: `None of those scopes exist. Use any of: ${Array.from(AGENT_USER_TOKEN_SCOPES).join(', ')}.`,
};

export const tokenScopeMode = (scopes: string[]): 'all' | 'scoped' | 'none' => {
  if (scopes.length === 0) return 'none';
  return Array.from(AGENT_USER_TOKEN_SCOPES).every((scope) => scopes.includes(scope)) ? 'all' : 'scoped';
};

const HAS_TOKEN = { isBot: true, apiTokenHash: { $type: 'string' as const } };

/**
 * Agent user tokens used to be stored with no scopes to mean every scope. No
 * scopes now means no access, so write out what those tokens could already do.
 * Nothing stores an empty list beside a live token any more, so a second run
 * finds none. Returns how many rows it changed.
 */
export const backfillAgentTokenScopes = async (): Promise<number> => {
  const every = Array.from(AGENT_USER_TOKEN_SCOPES);
  const stored = await User.updateMany(
    { ...HAS_TOKEN, $or: [{ apiTokenScopes: { $size: 0 } }, { apiTokenScopes: { $exists: false } }] },
    { $set: { apiTokenScopes: every } },
  );
  // A scope edit that never settled leaves the token on the scopes it replaced.
  const pending = await User.updateMany(
    {
      ...HAS_TOKEN,
      apiTokenScopesPending: { $type: 'object' },
      $or: [{ 'apiTokenScopesPending.had': false }, { 'apiTokenScopesPending.scopes': { $size: 0 } }],
    },
    { $set: { 'apiTokenScopesPending.had': true, 'apiTokenScopesPending.scopes': every } },
  );
  return stored.modifiedCount + pending.modifiedCount;
};
