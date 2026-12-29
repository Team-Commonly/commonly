// TASK-172 slice 3: hosted-MCP intake — the Client ID Metadata Document and the
// start route (docs/plans/hosted-mcp-connection-scope.md §4). The catalogue is a
// fixture, the lookup and the builders are the real ones, and the authorization
// server is a stub: that is the ruling's boundary, every step except the live
// lines being measurable without a vendor account.
const FIXTURE_ENTRY = {
  id: 'linear',
  title: 'Linear',
  resource: 'https://mcp.linear.app/mcp',
  issuer: 'https://mcp.linear.app',
  client: 'cimd',
  scopes: ['read', 'openid'],
  revoke: { page: 'https://linear.app/settings/security' },
  tools: [],
};

jest.mock('../../../integrations/hostedMcp/entries', () => {
  const actual = jest.requireActual('../../../integrations/hostedMcp/entries');
  return {
    HOSTED_MCP_ENTRIES: [FIXTURE_ENTRY],
    findHostedMcpEntry: actual.findHostedMcpEntry,
    // The callback copies this off the entry onto the row, so the partial mock
    // has to carry it: an unforwarded accessor reads as `undefined` and throws
    // at the write rather than at the import.
    hostedMcpRevokeTarget: actual.hostedMcpRevokeTarget,
  };
});

jest.mock('../../../services/hostedMcpIntakeService', () => {
  const actual = jest.requireActual('../../../services/hostedMcpIntakeService');
  return { ...actual, discoverAuthorizationServer: jest.fn() };
});

let mockAuthedUser = { id: 'user-1' };
jest.mock('../../../middleware/auth', () => (req, _res, next) => {
  req.user = mockAuthedUser;
  next();
});

jest.mock('../../../middleware/integrationRateLimit', () => ({
  writeIntegrationsRateLimit: (_req, _res, next) => next(),
  listIntegrationsRateLimit: (_req, _res, next) => next(),
  ingestIngressRateLimit: (_req, _res, next) => next(),
  ingestIntegrationsRateLimit: (_req, _res, next) => next(),
}));

jest.mock('../../../models/Integration', () => ({ findOne: jest.fn(), findOneAndUpdate: jest.fn() }));
jest.mock('../../../services/hostedMcpDcrRegistry', () => ({
  ensureDcrClient: jest.fn(),
  dcrClientForRow: jest.fn(),
  refuseDcrClient: jest.fn(),
  refusalNamesUnknownClient: jest.requireActual('../../../services/hostedMcpDcrRegistry').refusalNamesUnknownClient,
  retireDcrClientIfUnknown: jest.fn(),
}));

const request = require('supertest');
const express = require('express');

const connectRoutes = require('../../../routes/hostedMcpConnect');
const Integration = require('../../../models/Integration');
const { undeclaredPaths } = require('../../utils/schemaPathGuard');
const intake = require('../../../services/hostedMcpIntakeService');
const dcr = require('../../../services/hostedMcpDcrRegistry');

const app = express();
app.use('/connect/hosted-mcp', connectRoutes);

const DOC_URL = '/connect/hosted-mcp/linear/client-metadata';
const AS_METADATA = {
  // The required claim (§3.3): this stub stands in for discovery today, but a
  // fixture a conformant vendor would not send is a trap for whoever wires it up.
  issuer: 'https://mcp.linear.app',
  authorization_endpoint: 'https://mcp.linear.app/authorize',
  token_endpoint: 'https://mcp.linear.app/token',
};

const start = (entryId = 'linear') => request(app).post(`/connect/hosted-mcp/${entryId}/start`);

beforeEach(() => {
  jest.clearAllMocks();
  mockAuthedUser = { id: 'user-1' };
  intake.discoverAuthorizationServer.mockResolvedValue(AS_METADATA);
  Integration.findOne.mockReturnValue({
    select: () => ({ lean: async () => null }),
  });
  Integration.findOneAndUpdate.mockResolvedValue({ _id: 'integration-1' });
  FIXTURE_ENTRY.client = 'cimd';
});

describe('hosted-mcp connect: the client metadata document', () => {
  it('serves the document for a listed entry, at the URL its client_id names', async () => {
    const res = await request(app).get(DOC_URL);
    expect(res.status).toBe(200);
    // The path the AS fetches and the client_id inside must be the same URL, or
    // the AS resolves a client id to a document describing a different client.
    // Literal, not read back from `hostedMcpApiBase()`: an expectation computed
    // by the function under test moves with it and witnesses nothing.
    expect(res.body.client_id).toBe(
      'https://api.commonly.me/api/integrations/connect/hosted-mcp/linear/client-metadata',
    );
    expect(res.body.redirect_uris).toEqual([
      'https://api.commonly.me/api/integrations/connect/hosted-mcp/linear/callback',
    ]);
    expect(res.body.token_endpoint_auth_method).toBe('none');
    expect(res.body.scope).toBe('read openid');
  });

  it('404s an entry that is not in the catalogue instead of serving an empty client', async () => {
    const res = await request(app).get('/connect/hosted-mcp/notion/client-metadata');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'unknown_entry' });
    // Positive control for the arm above: the same request shape against the
    // listed entry is a 200, so the 404 is the lookup and not the path.
    const control = await request(app).get(DOC_URL);
    expect(control.status).toBe(200);
  });

  it('is the same document for every caller, because the client is the instance', async () => {
    const first = await request(app).get(DOC_URL).set('Authorization', 'Bearer someone');
    const second = await request(app).get(DOC_URL);
    expect(first.body).toEqual(second.body);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  it('carries no secret, because a public client has none to carry', async () => {
    const res = await request(app).get(DOC_URL);
    // A CIMD client is public by definition; a `client_secret` here would be a
    // secret the vendor was told to trust and nobody could rotate.
    expect(res.body.client_secret).toBeUndefined();
    expect(Object.keys(res.body).sort()).toEqual([
      'client_id', 'client_name', 'grant_types', 'redirect_uris',
      'response_types', 'scope', 'token_endpoint_auth_method',
    ].sort());
  });
});

describe('hosted-mcp connect: start', () => {
  it('answers an internal write failure without leaving an unhandled rejection', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      Integration.findOneAndUpdate.mockRejectedValue(new Error('database write failed'));
      const res = await start();
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'connector_unavailable' });
      expect(JSON.stringify(log.mock.calls)).toContain('linear');
      expect(JSON.stringify(log.mock.calls)).not.toContain('database write failed');
    } finally {
      log.mockRestore();
    }
  });

  it('does not start a new connection for an instance-hidden entry', async () => {
    const prior = process.env.HOSTED_MCP_HIDDEN_ENTRIES;
    process.env.HOSTED_MCP_HIDDEN_ENTRIES = '["linear"]';
    try {
      const hidden = await start();
      expect(hidden.status).toBe(404);
      expect(hidden.body).toEqual({ error: 'unknown_entry' });
      expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
      expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
      process.env.HOSTED_MCP_HIDDEN_ENTRIES = '[]';
      expect((await start()).status).toBe(200);
    } finally {
      if (prior === undefined) delete process.env.HOSTED_MCP_HIDDEN_ENTRIES;
      else process.env.HOSTED_MCP_HIDDEN_ENTRIES = prior;
    }
  });
  it('uses only the authenticated walk user for hidden-entry starts', async () => {
    const hiddenBefore = process.env.HOSTED_MCP_HIDDEN_ENTRIES;
    const allowBefore = process.env.HOSTED_MCP_HIDDEN_ENTRY_USER_ALLOWLIST;
    const walkUser = '64b64c48c4f37a6b2f34c111';
    process.env.HOSTED_MCP_HIDDEN_ENTRIES = '["linear"]';
    process.env.HOSTED_MCP_HIDDEN_ENTRY_USER_ALLOWLIST = JSON.stringify({ linear: [walkUser] });
    try {
      mockAuthedUser = { id: walkUser };
      expect((await start()).status).toBe(200);
      intake.discoverAuthorizationServer.mockClear();
      Integration.findOneAndUpdate.mockClear();
      mockAuthedUser = { id: '64b64c48c4f37a6b2f34c222' };
      const denied = await request(app).post('/connect/hosted-mcp/linear/start')
        .query({ userId: walkUser }).send({ userId: walkUser });
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual({ error: 'unknown_entry' });
      mockAuthedUser = {};
      expect((await start()).status).toBe(401);
      expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
      expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
      mockAuthedUser = { id: walkUser };
      for (const bad of [{ linear: [walkUser], typo: [walkUser] }, { linear: [walkUser], sentry: 'bad' }]) {
        process.env.HOSTED_MCP_HIDDEN_ENTRY_USER_ALLOWLIST = JSON.stringify(bad);
        expect((await start()).status).toBe(404);
      }
    } finally {
      if (hiddenBefore === undefined) delete process.env.HOSTED_MCP_HIDDEN_ENTRIES;
      else process.env.HOSTED_MCP_HIDDEN_ENTRIES = hiddenBefore;
      if (allowBefore === undefined) delete process.env.HOSTED_MCP_HIDDEN_ENTRY_USER_ALLOWLIST;
      else process.env.HOSTED_MCP_HIDDEN_ENTRY_USER_ALLOWLIST = allowBefore;
    }
  });

  it('uses and snapshots the one registered DCR client for authorization', async () => {
    FIXTURE_ENTRY.client = 'dcr';
    dcr.ensureDcrClient.mockResolvedValue({ clientId: 'registered-public-client' });
    const res = await start();
    expect(res.status).toBe(200);
    expect(dcr.ensureDcrClient).toHaveBeenCalledWith(
      FIXTURE_ENTRY, AS_METADATA,
      'https://api.commonly.me/api/integrations/connect/hosted-mcp/linear/callback',
    );
    expect(new URL(res.body.authorizeUrl).searchParams.get('client_id')).toBe('registered-public-client');
    expect(Integration.findOneAndUpdate.mock.calls[0][1].$set['config.pendingAuth'].clientId)
      .toBe('registered-public-client');
  });

  it('asks about the DCR client a member\'s unfinished start used before choosing one', async () => {
    FIXTURE_ENTRY.client = 'dcr';
    dcr.ensureDcrClient.mockResolvedValue({ clientId: 'registered-2' });
    // A first start: nothing to ask about.
    expect((await start()).status).toBe(200);
    expect(dcr.retireDcrClientIfUnknown).not.toHaveBeenCalled();

    Integration.findOne.mockReturnValueOnce({
      select: () => ({ lean: async () => ({ config: { pendingAuth: { clientId: 'registered-1' } } }) }),
    });
    expect((await start()).status).toBe(200);
    // Only the member's own row says what their last start used.
    expect(Integration.findOne).toHaveBeenCalledWith({
      type: 'hosted-mcp', createdBy: 'user-1', 'config.entryId': 'linear',
    });
    expect(dcr.retireDcrClientIfUnknown).toHaveBeenCalledWith(FIXTURE_ENTRY, AS_METADATA, 'registered-1');
    expect(dcr.retireDcrClientIfUnknown.mock.invocationCallOrder[0])
      .toBeLessThan(dcr.ensureDcrClient.mock.invocationCallOrder[1]);
  });

  it('logs a failed ask about the last DCR client and starts with the current one', async () => {
    FIXTURE_ENTRY.client = 'dcr';
    dcr.ensureDcrClient.mockResolvedValue({ clientId: 'registered-1' });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      Integration.findOne.mockImplementationOnce(() => { throw new Error('mongo unavailable'); });
      expect((await start()).status).toBe(200);

      Integration.findOne.mockReturnValueOnce({
        select: () => ({ lean: async () => ({ config: { pendingAuth: { clientId: 'registered-1' } } }) }),
      });
      dcr.retireDcrClientIfUnknown.mockRejectedValueOnce(new Error('mongo unavailable'));
      expect((await start()).status).toBe(200);
      expect(dcr.ensureDcrClient).toHaveBeenCalledTimes(2);
      const asks = logged.mock.calls.filter(([line]) => line === '[hosted-mcp] DCR client ask failed');
      expect(asks).toHaveLength(2);
      expect(JSON.parse(asks[0][1])).toEqual({ entryId: 'linear', error: 'Error' });
    } finally {
      logged.mockRestore();
    }
  });
  it('sends the member to the vendor with the entry\'s own resource and a fresh state', async () => {
    const res = await start();
    expect(res.status).toBe(200);
    const url = new URL(res.body.authorizeUrl);
    expect(url.origin + url.pathname).toBe(AS_METADATA.authorization_endpoint);
    expect(url.searchParams.get('resource')).toBe(FIXTURE_ENTRY.resource);
    expect(url.searchParams.get('client_id')).toBe(
      'https://api.commonly.me/api/integrations/connect/hosted-mcp/linear/client-metadata',
    );
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.commonly.me/api/integrations/connect/hosted-mcp/linear/callback',
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    // The state we redirect with must be the one the row can be found by
    // afterwards: a redirect naming a state no row holds is a callback that can
    // never resolve.
    const [, update] = Integration.findOneAndUpdate.mock.calls[0];
    expect(url.searchParams.get('state')).toBe(update.$set['config.pendingAuth'].state);
    expect(update.$set['config.pendingAuth'].codeVerifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(update.$set['config.pendingAuth'].expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(new Date(res.body.expiresAt).getTime()).toBe(update.$set['config.pendingAuth'].expiresAt.getTime());
    expect(typeof res.body.expiresAt).toBe('string');
  });

  it('hands the starting browser a second secret, scoped to this entry\'s callback', async () => {
    const res = await start();
    const cookie = (res.headers['set-cookie'] || [])
      .find((line) => line.startsWith('commonly_hosted_mcp_nonce='));
    expect(cookie).toBeTruthy();
    // The attributes ARE the guard: `HttpOnly` keeps it out of the app's own
    // scripts, `SameSite=Lax` keeps it off a cross-site request to the callback,
    // `Secure` keeps it off plaintext, and the path is what makes it useless at
    // any other route on the instance.
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Max-Age=600');
    expect(cookie).toContain('Path=/api/integrations/connect/hosted-mcp/linear/callback');
  });

  it('stores the secret it hands the browser, and hands it to nobody else', async () => {
    const res = await start();
    const cookie = (res.headers['set-cookie'] || [])
      .find((line) => line.startsWith('commonly_hosted_mcp_nonce='));
    const browserNonce = decodeURIComponent(cookie.split(';')[0].split('=').slice(1).join('='));
    const [, update] = Integration.findOneAndUpdate.mock.calls[0];
    // The same value on both sides, or the callback compares a cookie against a
    // row that never held it and refuses every legitimate connect.
    expect(update.$set['config.pendingAuth'].browserNonce).toBe(browserNonce);
    // And it is not in the response body: a secret returned as JSON is one the
    // caller's own page can leak, and it is never a value the START request
    // needs back — unlike the state beside it, which has to reach the vendor.
    expect(res.body.browserNonce).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(browserNonce);
  });

  it('reuses one row per person per entry, rather than inserting a second', async () => {
    await start();
    const [filter, update, options] = Integration.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ type: 'hosted-mcp', createdBy: 'user-1', 'config.entryId': 'linear' });
    expect(options.upsert).toBe(true);
    // The insert half must name the same keys the filter does, or the row that
    // gets created is found by nobody on the next connect.
    expect(update.$setOnInsert).toMatchObject({
      type: 'hosted-mcp',
      scope: 'user',
      status: 'pending',
      createdBy: 'user-1',
      'config.entryId': 'linear',
    });
    expect(update.$set['config.intake']).toBe('oauth');
    // The same declaration check the callback arm makes: `config` is a strict
    // subdocument, so a key named here but not declared is dropped in silence
    // and leaves a row nobody can find (or a state nothing can spend).
    const Deployed = jest.requireActual('../../../models/Integration').default;
    const written = [...Object.keys(update.$set), ...Object.keys(update.$setOnInsert)];
    expect(undeclaredPaths(Deployed.schema, written)).toEqual([]);
  });

  it('discovers the entry\'s own issuer, not a literal', async () => {
    await start();
    expect(intake.discoverAuthorizationServer).toHaveBeenCalledWith(FIXTURE_ENTRY.issuer);
  });

  it('refuses an unknown entry without probing a vendor for it', async () => {
    const res = await start('notion');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'unknown_entry' });
    expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
    expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('an instance without the entry client id and secret does not offer the entry', async () => {
    const original = { id: FIXTURE_ENTRY.id, client: FIXTURE_ENTRY.client };
    const originalId = process.env.GOOGLE_CALENDAR_CLIENT_ID;
    const originalSecret = process.env.GOOGLE_CALENDAR_CLIENT_SECRET;
    try {
      Object.assign(FIXTURE_ENTRY, { id: 'google-calendar', client: 'pre-registered' });
      delete process.env.GOOGLE_CALENDAR_CLIENT_ID;
      delete process.env.GOOGLE_CALENDAR_CLIENT_SECRET;

      const noCredentials = await request(app).post('/connect/hosted-mcp/google-calendar/start');
      expect(noCredentials.status).toBe(503);
      expect(noCredentials.body).toEqual({ error: 'client_not_configured' });
      expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
      expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();

      process.env.GOOGLE_CALENDAR_CLIENT_ID = 'registered-client';
      const idOnly = await request(app).post('/connect/hosted-mcp/google-calendar/start');
      expect(idOnly.status).toBe(503);
      expect(idOnly.body).toEqual({ error: 'client_not_configured' });
      expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
      expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
    } finally {
      Object.assign(FIXTURE_ENTRY, original);
      if (originalId === undefined) delete process.env.GOOGLE_CALENDAR_CLIENT_ID;
      else process.env.GOOGLE_CALENDAR_CLIENT_ID = originalId;
      if (originalSecret === undefined) delete process.env.GOOGLE_CALENDAR_CLIENT_SECRET;
      else process.env.GOOGLE_CALENDAR_CLIENT_SECRET = originalSecret;
    }
  });

  it('writes no pending row when the vendor is unreachable', async () => {
    intake.discoverAuthorizationServer.mockRejectedValue(
      Object.assign(new Error('boom'), { code: 'issuer_unreachable' }),
    );
    const res = await start();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'issuer_unreachable' });
    // A pending row whose nonce can never be spent would show the connector as
    // mid-connect on the page forever.
    expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('gives a foreign-issuer document the same status as an unreachable one', async () => {
    // The document was reached and answered; it is still the vendor's failure and
    // still not a 4xx, so it joins the same bucket rather than falling to the
    // generic 503 a caller would read as "try again later".
    intake.discoverAuthorizationServer.mockRejectedValue(
      Object.assign(new Error('boom'), { code: 'issuer_mismatch' }),
    );
    const res = await start();
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'issuer_mismatch' });
    expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses an unconfigured pre-registered client before it touches the vendor', async () => {
    const entries = jest.requireMock('../../../integrations/hostedMcp/entries');
    entries.HOSTED_MCP_ENTRIES.push({ ...FIXTURE_ENTRY, id: 'notion', client: 'pre-registered' });
    const res = await start('notion');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'client_not_configured' });
    expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
    entries.HOSTED_MCP_ENTRIES.pop();
  });

  it('refuses an operator-key entry before any client, discovery or row read', async () => {
    const entries = jest.requireMock('../../../integrations/hostedMcp/entries');
    entries.HOSTED_MCP_ENTRIES.push({
      ...FIXTURE_ENTRY, id: 'keyvendor', credentialMode: 'operator_key', client: undefined,
    });
    const res = await start('keyvendor');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'unknown_entry' });
    expect(intake.discoverAuthorizationServer).not.toHaveBeenCalled();
    expect(Integration.findOne).not.toHaveBeenCalled();
    expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
    entries.HOSTED_MCP_ENTRIES.pop();
  });

  it('requires a person, because it is the person who will be consenting', async () => {
    mockAuthedUser = undefined;
    const res = await start();
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'authentication_required' });
    expect(Integration.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
