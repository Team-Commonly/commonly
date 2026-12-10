const { requireApiTokenScopes } = require('../../../middleware/apiTokenScopes');

const run = (req) => {
  const next = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  requireApiTokenScopes(['agent:messages:write'])(req, res, next);
  return { passed: next.mock.calls.length === 1, status: res.status.mock.calls[0]?.[0] };
};

describe('requireApiTokenScopes', () => {
  it.each([
    ['holds the scope', { authType: 'apiToken', apiTokenScopes: ['agent:events:read', 'agent:messages:write'] }],
    ['is not an API token at all', { authType: 'jwt' }],
  ])('passes a caller that %s', (_name, req) => {
    expect(run(req)).toEqual({ passed: true, status: undefined });
  });

  it.each([
    ['lacks the scope', ['agent:events:read']],
    ['has no scopes', []],
    ['has no scope list', undefined],
  ])('refuses a token that %s', (_name, apiTokenScopes) => {
    expect(run({ authType: 'apiToken', apiTokenScopes })).toEqual({ passed: false, status: 403 });
  });
});
