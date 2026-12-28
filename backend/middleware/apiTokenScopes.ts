import { Request, Response, NextFunction } from 'express';

export function requireApiTokenScopes(requiredScopes: string[] = []) {
  return (req: Request, res: Response, next: NextFunction): void | Response => {
    if (req.authType !== 'apiToken') return next();

    // An empty list grants nothing. A token meant to do everything carries
    // every scope (routes/registry/tokens.ts).
    const scopes = Array.isArray(req.apiTokenScopes) ? req.apiTokenScopes : [];
    const missing = requiredScopes.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      return res.status(403).json({
        message: 'API token missing required permissions',
        missing,
      });
    }

    return next();
  };
}
