import User from '../models/User';

const { hash, safeEqual } = require('../utils/secret');

// Indexed selection followed by fixed-size verification, including misses.
export const findApiTokenUser = async (token: string) => {
  const digest: string = hash(token);
  // `botMetadata` lets auth name a bot caller's agent identity (F149).
  const projection = '_id username email role isBot botMetadata verified apiTokenScopes apiTokenCreatedAt '
    + 'banned accountDeletionRequestedAt +apiTokenHash +apiTokenScopesPending';
  // Digest only. The plaintext reader was removed once staging and production
  // both measured zero legacy rows (docs/runbooks/api-token-storage.md).
  const user = await User.findOne({ apiTokenHash: digest }).select(projection);
  const expected = user?.apiTokenHash || '0'.repeat(64);
  const valid = safeEqual(digest, expected);
  return user && valid ? user : null;
};

type ScopedTokenRow = {
  apiTokenHash?: string | null;
  apiTokenScopes?: string[] | null;
  apiTokenScopesPending?: { for?: string | null; had?: boolean; scopes?: string[] } | null;
};

// F659: a scope edit writes its scopes with a marker naming the token and the
// scopes it replaced, and clears the marker once the caller's rule has been
// asked again. Until then the edit isn't in force: the token authenticates
// with the scopes from before it. So an edit refused after its write, or whose
// request stopped before it settled, never lets the token do more, even for a
// moment. A marker for another token (one rotated since) is ignored.
export const effectiveApiTokenScopes = (user: ScopedTokenRow): string[] => {
  const pending = user.apiTokenScopesPending;
  if (pending && (pending.for ?? null) === (user.apiTokenHash ?? null)) {
    return pending.had && Array.isArray(pending.scopes) ? pending.scopes : [];
  }
  return Array.isArray(user.apiTokenScopes) ? user.apiTokenScopes : [];
};
