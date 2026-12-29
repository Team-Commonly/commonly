const crypto = require('crypto');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const User = require('../../../models/User');
const OAuthLoginState = require('../../../models/OAuthLoginState');
const InvitationCode = require('../../../models/InvitationCode');

jest.mock('../../../services/communityPodService', () => ({
  ensureUserInCommunityPod: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/emailService', () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
const { ensureUserInCommunityPod } = require('../../../services/communityPodService');
const Pod = require('../../../models/Pod');
const oauthController = require('../../../controllers/oauthController');
const AgentMessageService = require('../../../services/agentMessageService');
const { SCOUT_WELCOME, scoutWelcomeFor } = require('../../../config/native-agents/scout');
const authController = require('../../../controllers/authController');
const {
  setupMongoDb,
  closeMongoDb,
  clearMongoDb,
  waitFor,
} = require('../../utils/testUtils');

const SCOUT_WELCOME_ZH = scoutWelcomeFor('zh-CN');

jest.mock('axios', () => ({
  post: jest.fn(),
  get: jest.fn(),
}));

jest.mock('jsonwebtoken', () => ({
  sign: jest.fn().mockReturnValue('test-jwt-token'),
  verify: jest.fn(),
}));

const mockRes = () => ({
  cookie: jest.fn(),
  clearCookie: jest.fn(),
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
  redirect: jest.fn(),
});

const browserNonce = 'a'.repeat(64);
const browserNonceHash = crypto.createHash('sha256').update(browserNonce).digest('hex');
const browserHeaders = (state) => ({ cookie: `__Host-cm-oauth-${state}=${browserNonce}` });

const startReq = (provider, query = {}) => ({
  params: { provider },
  query,
  protocol: 'https',
  get: () => 'api.test.local',
});

// Wire axios mocks for a successful GitHub round-trip.
const mockGithubProfile = ({ id = 4242, login = 'octo-dev', email = 'octo@example.com', verified = true } = {}) => {
  axios.post.mockResolvedValueOnce({ data: { access_token: 'gh-access-token' } });
  axios.get.mockImplementation((url) => {
    if (url.includes('/user/emails')) {
      return Promise.resolve({ data: [{ email, primary: true, verified }] });
    }
    return Promise.resolve({ data: { id, login } });
  });
};

describe('OAuth Controller', () => {
  beforeAll(async () => {
    await setupMongoDb();
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  beforeEach(() => {
    process.env.GITHUB_OAUTH_CLIENT_ID = 'gh-client';
    process.env.GITHUB_OAUTH_CLIENT_SECRET = 'gh-secret';
    process.env.FRONTEND_URL = 'https://app.test.local';
    process.env.JWT_SECRET = 'test-secret';
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.REGISTRATION_INVITE_ONLY;
    delete process.env.REGISTRATION_INVITE_CODES;
    delete process.env.AUTH_ALLOWED_EMAILS;
    delete process.env.AUTH_ALLOWED_DOMAINS;
  });

  afterEach(async () => {
    await clearMongoDb();
    jest.clearAllMocks();
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    delete process.env.AUTH_ALLOWED_EMAILS;
    delete process.env.AUTH_ALLOWED_DOMAINS;
  });

  describe('signup source round trips', () => {
    it.each(['password', 'github', 'google'].flatMap((method) => [[method, false], [method, true]]))(
      'persists sanitized %s first touch once, never from callback parameters (invite path: %s)', async (method, invitePath) => {
      const touch = {
        ref: 'HN', referrer: invitePath ? 'https://search.example/v2/invite/SECRETinviteTOKEN123' : 'https://search.example/results?email=private#token',
        landingPath: invitePath ? '/v2/invite/SECRETinviteTOKEN123' : '/guides/start?invite=private#token', firstSeenAt: '2026-01-01T00:00:00.000Z',
        authMethod: 'forged', recordedAt: '1900-01-01',
      };
      if (method === 'password') {
        const res = mockRes();
        await authController.register({ body: {
          username: 'source-user', email: 'source@example.com', password: 'Password123!', signupSource: touch,
        }, headers: { 'cf-ipcountry': 'US' } }, res);
        expect(res.status).toHaveBeenCalledWith(201);
      } else {
        if (method === 'google') {
          process.env.GOOGLE_OAUTH_CLIENT_ID = 'google-client';
          process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google-secret';
        }
        const signIn = async (source) => {
          const startRes = mockRes();
          await oauthController.startOAuth({ ...startReq(method), method: 'POST',
            body: { signupSource: JSON.stringify(source) } }, startRes);
          const location = startRes.redirect.mock.calls[0][0];
          expect(location).not.toMatch(/search\.example|landingPath|signupSource|private|firstSeenAt/);
          const state = new URL(location).searchParams.get('state');
          const storedState = await OAuthLoginState.findOne({ state });
          expect(JSON.stringify(storedState.signupSource)).not.toContain('private');
          expect(JSON.stringify(storedState.signupSource)).not.toContain('SECRETinviteTOKEN123');
          if (method === 'github') mockGithubProfile({ email: 'source@example.com' });
          else {
            axios.post.mockResolvedValueOnce({ data: { access_token: 'google-access-token' } });
            axios.get.mockResolvedValue({ data: { sub: 'google-source', email: 'source@example.com',
              email_verified: true, name: 'source-user' } });
          }
          const callbackRes = mockRes();
          await oauthController.oauthCallback({ ...startReq(method),
            headers: { cookie: startRes.cookie.mock.calls.map(([name, value]) => `${name}=${value}`).join('; ') },
            query: { code: 'provider-code', state, signupSource: JSON.stringify({ ref: 'forged' }), ref: 'forged' } }, callbackRes);
          expect(callbackRes.redirect).toHaveBeenCalledWith(expect.stringContaining('/v2/oauth/complete?'));
          expect(callbackRes.redirect.mock.calls[0][0]).not.toMatch(/signupSource|firstSeenAt|search\.example|private/);
          return { state, callbackRes };
        };
        const first = await signIn(touch);
        // A replay cannot create an account or overwrite its attribution.
        const replay = mockRes();
        await oauthController.oauthCallback({ ...startReq(method), query: { state: first.state, code: 'replay' } }, replay);
        expect(replay.redirect).toHaveBeenCalledWith(expect.stringContaining('oauthError=state_invalid'));
        await signIn({ ref: 'later', landingPath: '/later' });
      }
      const user = await User.findOne({ email: 'source@example.com' }).select('+signupSource');
      expect(user.signupSource.toObject()).toEqual({
        ref: 'hn', referrer: 'https://search.example', ...(invitePath ? {} : { landingPath: '/guides/start' }),
        firstSeenAt: new Date('2026-01-01T00:00:00.000Z'), authMethod: method, recordedAt: expect.any(Date),
      });
      expect(user.onboarding.signupRef).toBe('hn');
      expect((await User.findById(user._id).lean()).signupSource).toBeUndefined();
      // Neither a later save nor a dotted update may rewrite a created source.
      user.signupSource.ref = 'changed';
      await user.save();
      await User.updateOne({ _id: user._id }, { $set: { 'signupSource.ref': 'also-changed' } });
      expect((await User.findById(user._id).select('+signupSource')).signupSource.ref).toBe('hn');
    });
  });

  describe('getOAuthProviders', () => {
    it('lists only configured providers', () => {
      const res = mockRes();
      oauthController.getOAuthProviders({}, res);
      expect(res.json).toHaveBeenCalledWith({
        providers: [{ id: 'github', label: 'GitHub' }],
      });
    });

    it('returns empty list when nothing is configured', () => {
      delete process.env.GITHUB_OAUTH_CLIENT_ID;
      const res = mockRes();
      oauthController.getOAuthProviders({}, res);
      expect(res.json).toHaveBeenCalledWith({ providers: [] });
    });
  });

  describe('startOAuth', () => {
    it('mints a state row and redirects to the provider', async () => {
      const res = mockRes();
      await oauthController.startOAuth(startReq('github', { next: '/v2/pods/abc', invite: 'CODE1' }), res);

      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = new URL(res.redirect.mock.calls[0][0]);
      expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(url.searchParams.get('client_id')).toBe('gh-client');
      expect(url.searchParams.get('redirect_uri')).toBe('https://api.test.local/api/auth/oauth/github/callback');

      const state = await OAuthLoginState.findOne({ state: url.searchParams.get('state') });
      expect(state).toBeTruthy();
      expect(state.next).toBe('/v2/pods/abc');
      expect(state.invitationCode).toBe('CODE1');
    });

    it('a form POST start reads next, invite and ref from the body, so the code stays out of the URL', async () => {
      const res = mockRes();
      await oauthController.startOAuth({
        method: 'POST',
        params: { provider: 'github' },
        // A query invite on a POST is ignored: only the body counts.
        query: { invite: 'FROM-QUERY' },
        body: {
          next: '/v2/pods/abc', invite: 'CODE2', ref: 'x', locale: 'zh-CN',
        },
        protocol: 'https',
        get: () => 'api.test.local',
      }, res);

      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = new URL(res.redirect.mock.calls[0][0]);
      expect(url.toString()).not.toContain('CODE2');
      const state = await OAuthLoginState.findOne({ state: url.searchParams.get('state') });
      expect(state.invitationCode).toBe('CODE2');
      expect(state.next).toBe('/v2/pods/abc');
      expect(state.signupRef).toBe('x');
      expect(state.locale).toBe('zh-CN');
    });

    it('serves consecutive starts — pending rows must not collide on the exchangeCode index', async () => {
      // Regression: exchangeCode had `default: null` + a sparse unique index.
      // Sparse skips MISSING fields but still indexes explicit nulls, so the
      // SECOND /start ever served threw E11000 and 500'd (2026-07-03 live
      // incident — GitHub worked once, then every provider start failed).
      const res1 = mockRes();
      const res2 = mockRes();
      await oauthController.startOAuth(startReq('github'), res1);
      await oauthController.startOAuth(startReq('github'), res2);

      expect(res1.redirect).toHaveBeenCalledTimes(1);
      expect(res2.redirect).toHaveBeenCalledTimes(1);
      expect(res2.status).not.toHaveBeenCalledWith(500);
      expect(await OAuthLoginState.countDocuments({})).toBe(2);
    });

    it('rejects absolute next URLs (open-redirect guard)', async () => {
      const res = mockRes();
      await oauthController.startOAuth(startReq('github', { next: 'https://evil.example' }), res);
      const url = new URL(res.redirect.mock.calls[0][0]);
      const state = await OAuthLoginState.findOne({ state: url.searchParams.get('state') });
      expect(state.next).toBe('/v2');
    });

    it.each([
      ['protocol-relative', '//evil.example/x'],
      ['backslash, which browsers read as //', '/\\evil.example/x'],
      ['a control character', '/\t/evil.example'],
      ['dot-segment (normalises to //)', '/.//evil.example/x'],
      ['parent-segment (normalises to //)', '/x/..//evil.example/x'],
      ['encoded dot-segment', '/%2e//evil.example/x'],
    ])('rejects a %s next (open-redirect guard)', async (_label, next) => {
      const res = mockRes();
      await oauthController.startOAuth(startReq('github', { next }), res);
      const url = new URL(res.redirect.mock.calls[0][0]);
      const state = await OAuthLoginState.findOne({ state: url.searchParams.get('state') });
      expect(state.next).toBe('/v2');
    });

    it('carries a clean ?ref= into the login state, and drops a dirty one', async () => {
      const stateFor = async (ref) => {
        const res = mockRes();
        await oauthController.startOAuth(startReq('github', { ref }), res);
        const state = new URL(res.redirect.mock.calls[0][0]).searchParams.get('state');
        return OAuthLoginState.findOne({ state });
      };

      expect((await stateFor('X')).signupRef).toBe('x');
      expect((await stateFor('https://evil.example')).signupRef).toBe('');
    });

    it('keeps the language the person started in, and anything else is English', async () => {
      const stateFor = async (locale) => {
        const res = mockRes();
        await oauthController.startOAuth(startReq('github', { locale }), res);
        const state = new URL(res.redirect.mock.calls[0][0]).searchParams.get('state');
        return OAuthLoginState.findOne({ state });
      };

      expect((await stateFor('zh-CN')).locale).toBe('zh-CN');
      expect((await stateFor('fr')).locale).toBe('en');
      expect((await stateFor(['zh-CN'])).locale).toBe('en');
      expect((await stateFor(undefined)).locale).toBe('en');
    });

    it('keeps a deep link with its query (the re-engagement link)', async () => {
      const res = mockRes();
      await oauthController.startOAuth(startReq('github', { next: '/v2/agents/byo?mode=hosted' }), res);
      const url = new URL(res.redirect.mock.calls[0][0]);
      const state = await OAuthLoginState.findOne({ state: url.searchParams.get('state') });
      expect(state.next).toBe('/v2/agents/byo?mode=hosted');
    });

    it('404s an unconfigured provider', async () => {
      const res = mockRes();
      await oauthController.startOAuth(startReq('google'), res);
      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('oauthCallback', () => {
    const seedState = (overrides = {}) => OAuthLoginState.create({
      provider: 'github',
      browserNonceHash,
      pkceVerifier: 'v'.repeat(43),
      state: '111111111111111111111111111111111111111111111111',
      expiresAt: new Date(Date.now() + 60000),
      ...overrides,
    });

    const callbackReq = (query = {}) => ({
      params: { provider: 'github' },
      protocol: 'https',
      headers: browserHeaders('111111111111111111111111111111111111111111111111'),
      query: { code: 'gh-code', state: '111111111111111111111111111111111111111111111111', ...query },
      get: () => 'api.test.local',
    });

    it('admits a verified, allowlisted provider email', async () => {
      process.env.AUTH_ALLOWED_EMAILS = ' OCTO@EXAMPLE.COM ';
      await seedState();
      mockGithubProfile();
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/v2/oauth/complete?'));
      expect(await User.findOne({ email: 'octo@example.com' })).toBeTruthy();
    });

    it('names a new account\'s first pod in the language the signup started in', async () => {
      process.env.AUTH_ALLOWED_EMAILS = 'octo@example.com';
      await seedState({ locale: 'zh-CN' });
      mockGithubProfile();
      await oauthController.oauthCallback(callbackReq(), mockRes());
      const user = await User.findOne({ email: 'octo@example.com' });
      const pod = await Pod.findOne({ createdBy: user._id });
      expect({ name: pod.name, description: pod.description })
        .toEqual({ name: '我的工作空间', description: '你的私人工作空间' });
    });

    it('uses a verified team email when a personal email is primary on GitHub', async () => {
      process.env.AUTH_ALLOWED_DOMAINS = 'team.example';
      await seedState();
      axios.post.mockResolvedValueOnce({ data: { access_token: 'gh-access-token' } });
      axios.get.mockImplementation((url) => Promise.resolve(url.includes('/user/emails')
        ? { data: [
          { email: 'octo@personal.example', primary: true, verified: true },
          { email: 'octo@team.example', primary: false, verified: true },
        ] }
        : { data: { id: 4242, login: 'octo-dev' } }));
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/v2/oauth/complete?'));
      expect(await User.findOne({ email: 'octo@team.example' })).toBeTruthy();
      expect(await User.findOne({ email: 'octo@personal.example' })).toBeNull();
    });

    it('prefers an allowed primary over an allowed secondary even when listed second', async () => {
      process.env.AUTH_ALLOWED_DOMAINS = 'team.example';
      await seedState();
      axios.post.mockResolvedValueOnce({ data: { access_token: 'gh-access-token' } });
      axios.get.mockImplementation((url) => Promise.resolve(url.includes('/user/emails')
        ? { data: [
          { email: 'secondary@team.example', primary: false, verified: true },
          { email: 'primary@team.example', primary: true, verified: true },
        ] }
        : { data: { id: 4242, login: 'octo-dev' } }));
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/v2/oauth/complete?'));
      expect(await User.findOne({ email: 'primary@team.example' })).toBeTruthy();
      expect(await User.findOne({ email: 'secondary@team.example' })).toBeNull();
    });

    it('refuses an unlisted verified email before creating a user or exchange code', async () => {
      process.env.AUTH_ALLOWED_DOMAINS = 'team.example';
      await seedState();
      mockGithubProfile();
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=team_only');
      expect(await User.countDocuments({ email: 'octo@example.com' })).toBe(0);
      expect((await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' })).exchangeCode).toBeUndefined();
    });

    it('refuses an existing linked account whose current address is outside the allowlist', async () => {
      process.env.AUTH_ALLOWED_EMAILS = 'octo@example.com';
      await User.create({ username: 'octo', email: 'old@example.com', verified: true,
        authProviders: [{ provider: 'github', providerId: '4242', email: 'octo@example.com' }] });
      await seedState();
      mockGithubProfile();
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=team_only');
    });

    // An email link sends a signed-out reader through sign-in. When the
    // provider leg fails, the page they came for has to survive the trip back.
    describe('a failed sign-in keeps the page it started from', () => {
      it('a cancel on the provider returns to sign-in with next, and leaves the state unclaimed', async () => {
        await seedState({ next: '/v2/pods/abc?x=1' });
        const res = mockRes();
        await oauthController.oauthCallback(callbackReq({ code: undefined, error: 'access_denied' }), res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=provider_denied&next=%2Fv2%2Fpods%2Fabc%3Fx%3D1');
        expect((await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' })).usedAt).toBeFalsy();
      });

      it('a cancel from another browser carries no next', async () => {
        await seedState({ next: '/v2/pods/abc' });
        const res = mockRes();
        await oauthController.oauthCallback({ ...callbackReq({ error: 'access_denied' }), headers: {} }, res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=provider_denied');
      });

      it('a refusal after the state is claimed keeps next too', async () => {
        process.env.AUTH_ALLOWED_EMAILS = 'octo@example.com';
        await seedState({ next: '/v2/activity?item=a1' });
        mockGithubProfile({ verified: false });
        const res = mockRes();
        await oauthController.oauthCallback(callbackReq(), res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=email_unverified&next=%2Fv2%2Factivity%3Fitem%3Da1');
      });

      it.each([
        ['a different browser nonce', {}, { cookie: `__Host-cm-oauth-111111111111111111111111111111111111111111111111=${'b'.repeat(64)}` }],
        ['a state already used', { usedAt: new Date() }, null],
        ['an expired state', { expiresAt: new Date(Date.now() - 1000) }, null],
      ])('a cancel with %s carries no next and changes nothing', async (_label, overrides, headers) => {
        await seedState({ next: '/v2/pods/abc', ...overrides });
        const before = await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' }).lean();
        const res = mockRes();
        const req = callbackReq({ code: undefined, error: 'access_denied' });
        await oauthController.oauthCallback(headers ? { ...req, headers } : req, res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=provider_denied');
        expect(axios.post).not.toHaveBeenCalled();
        const after = await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' }).lean();
        expect(after.usedAt).toEqual(before.usedAt);
        expect(after.exchangeCode).toBeUndefined();
      });

      it('a provider exchange that throws after the claim keeps next', async () => {
        await seedState({ next: '/v2/pods/abc?x=1' });
        axios.post.mockRejectedValueOnce(new Error('token endpoint down'));
        const res = mockRes();
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        await oauthController.oauthCallback(callbackReq(), res);
        spy.mockRestore();
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=provider_error&next=%2Fv2%2Fpods%2Fabc%3Fx%3D1');
      });

      it('the plain /v2 default adds nothing', async () => {
        process.env.AUTH_ALLOWED_EMAILS = 'octo@example.com';
        await seedState({ next: '/v2' });
        mockGithubProfile({ verified: false });
        const res = mockRes();
        await oauthController.oauthCallback(callbackReq(), res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=email_unverified');
      });
    });

    it('refuses an unverified provider email even if listed', async () => {
      process.env.AUTH_ALLOWED_EMAILS = 'octo@example.com';
      await seedState();
      mockGithubProfile({ verified: false });
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=email_unverified');
      expect((await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' })).exchangeCode).toBeUndefined();
    });

    it.each([
      [true, '/v2/oauth/complete?'],
      [false, 'oauthError=email_unverified'],
    ])('uses Google’s verified email claim before team sign-in (verified=%s)', async (verified, destination) => {
      process.env.GOOGLE_OAUTH_CLIENT_ID = 'google-client';
      process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google-secret';
      process.env.AUTH_ALLOWED_DOMAINS = 'team.example';
      await seedState({ provider: 'google' });
      axios.post.mockResolvedValueOnce({ data: { access_token: 'google-token' } });
      axios.get.mockResolvedValueOnce({ data: { sub: 'google-42', email: 'person@team.example',
        email_verified: verified, name: 'Person' } });
      const res = mockRes();
      await oauthController.oauthCallback({ ...callbackReq(), params: { provider: 'google' } }, res);
      expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining(destination));
      expect(await User.countDocuments({ email: 'person@team.example' })).toBe(verified ? 1 : 0);
    });

    it('redirects a failed token exchange without logging token-shaped error text', async () => {
      await seedState();
      axios.post.mockRejectedValueOnce(new Error('access_token=secret-value'));
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = mockRes();
        await oauthController.oauthCallback(callbackReq(), res);
        expect(res.redirect).toHaveBeenCalledWith('https://app.test.local/v2/login?oauthError=provider_error');
        expect(JSON.stringify(log.mock.calls)).not.toContain('secret-value');
      } finally {
        log.mockRestore();
      }
    });

    it.each(['github', 'google'].flatMap((provider) => [[provider, false], [provider, true]]))(
      'resolves the %s linked identity as one record (existing link: %s)', async (provider, linked) => {
        process.env.GOOGLE_OAUTH_CLIENT_ID = 'google-client';
        process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'google-secret';
        const otherProvider = provider === 'github' ? 'google' : 'github';
        const unrelated = await User.create({
          username: 'unrelated-person', email: 'unrelated@example.com', verified: true,
          authProviders: [
            { provider: otherProvider, providerId: '12345' },
            { provider, providerId: 'other-id' },
          ],
        });
        const intended = await User.create({
          username: 'intended-person', email: 'intended@example.com', verified: true, password: 'test-password',
          authProviders: linked ? [{ provider, providerId: '12345' }] : [],
        });
        const before = (await User.findById(unrelated._id)).toObject();
        await seedState({ provider });
        // An existing provider link must work even when its asserted email changes.
        const email = linked ? 'changed@example.com' : intended.email;
        if (provider === 'github') mockGithubProfile({ id: 12345, email });
        else {
          axios.post.mockResolvedValueOnce({ data: { access_token: 'google-token' } });
          axios.get.mockResolvedValueOnce({ data: {
            sub: '12345', email, email_verified: true, name: 'Intended Person',
          } });
        }
        const res = mockRes();
        await oauthController.oauthCallback({ ...callbackReq(), params: { provider } }, res);
        expect(res.redirect).toHaveBeenCalledWith(expect.stringContaining('/v2/oauth/complete?'));
        const state = await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' });
        expect(String(state.userId)).toBe(String(intended._id));
        expect(state.exchangeCode).toEqual(expect.any(String));
        expect(await User.countDocuments({ isBot: { $ne: true } })).toBe(2);
        expect((await User.findById(unrelated._id)).toObject()).toEqual(before);
        expect((await User.findById(intended._id)).authProviders.map((entry) => ({
          provider: entry.provider, providerId: entry.providerId,
        }))).toEqual([{ provider, providerId: '12345' }]);
      },
    );

    it('creates a new verified passwordless user and redirects with an exchange code', async () => {
      await seedState();
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user).toBeTruthy();
      expect(user.verified).toBe(true);
      expect(user.password).toBeUndefined();
      expect(user.username).toBe('octo-dev');
      expect(user.authProviders).toHaveLength(1);
      expect(user.authProviders[0]).toMatchObject({ provider: 'github', providerId: '4242' });
      expect(ensureUserInCommunityPod).toHaveBeenCalledWith(user._id);

      const redirectUrl = new URL(res.redirect.mock.calls[0][0]);
      expect(redirectUrl.origin).toBe('https://app.test.local');
      expect(redirectUrl.pathname).toBe('/v2/oauth/complete');
      expect(redirectUrl.searchParams.get('code')).toBeTruthy();
      expect(redirectUrl.searchParams.get('inviteSignup')).toBeNull();

      const state = await OAuthLoginState.findOne({ state: '111111111111111111111111111111111111111111111111' });
      expect(String(state.userId)).toBe(String(user._id));
      expect(state.usedAt).toBeTruthy();
    });

    // #3500 review: a hung PG must not hold the sign-in redirect. The user
    // mirror is started at creation and never awaited.
    it('redirects a new account while the PG users mirror hangs, and still starts the mirror', async () => {
      const oldPgHost = process.env.PG_HOST;
      process.env.PG_HOST = 'localhost';
      // eslint-disable-next-line global-require
      const AgentIdentityService = require('../../../services/agentIdentityService');
      // eslint-disable-next-line global-require
      const { MIRROR_TIMEOUT_MS } = require('../../../services/pgMirrorWrite');
      const syncSpy = jest.spyOn(AgentIdentityService, 'syncUserToPostgreSQL')
        .mockImplementation(() => new Promise(() => {}));
      try {
        await seedState();
        mockGithubProfile();
        const res = mockRes();
        const started = Date.now();
        await oauthController.oauthCallback(callbackReq(), res);
        const elapsed = Date.now() - started;

        expect(res.redirect.mock.calls[0][0]).toContain('/v2/oauth/complete');
        expect(elapsed).toBeLessThan(MIRROR_TIMEOUT_MS);
        expect(syncSpy).toHaveBeenCalledWith(expect.objectContaining({ email: 'octo@example.com' }));
      } finally {
        syncSpy.mockRestore();
        if (oldPgHost === undefined) delete process.env.PG_HOST;
        else process.env.PG_HOST = oldPgHost;
      }
    });

    // ?ref=x on the first visit reaches the provider round trip and is kept
    // on the account it creates; signing in to an existing one never sets it.
    it('a new account made through the provider keeps the signup ref', async () => {
      await seedState({ signupRef: 'x' });
      mockGithubProfile();

      await oauthController.oauthCallback(callbackReq(), mockRes());

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user.onboarding.signupRef).toBe('x');
    });

    it.each([
      ['zh-CN', SCOUT_WELCOME_ZH],
      ['en', SCOUT_WELCOME],
    ])('a new account started in %s gets the welcome in that language', async (locale, body) => {
      const prevBaseUrl = process.env.LITELLM_BASE_URL;
      const prevApiKey = process.env.LITELLM_API_KEY;
      process.env.LITELLM_BASE_URL = 'http://litellm.local';
      process.env.LITELLM_API_KEY = 'test-key';
      const post = jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({});
      try {
        await seedState({ locale });
        mockGithubProfile();
        const res = mockRes();

        await oauthController.oauthCallback(callbackReq(), res);

        const completion = new URL(res.redirect.mock.calls[0][0]);
        expect(completion.pathname).toBe('/v2/oauth/complete');
        expect(completion.searchParams.get('code')).toBeTruthy();
        expect(completion.searchParams.get('locale')).toBeNull();

        // Onboarding finishes after the response, so an earlier test's welcome can land here too.
        const user = await User.findOne({ email: 'octo@example.com' });
        const pod = await Pod.findOne({ createdBy: user._id });
        const welcomes = () => post.mock.calls.map(([message]) => message).filter(({ podId }) => podId === String(pod._id));
        await waitFor(() => welcomes().length > 0);
        expect(welcomes()[0].content).toBe(body);
      } finally {
        post.mockRestore();
        if (prevBaseUrl === undefined) delete process.env.LITELLM_BASE_URL;
        else process.env.LITELLM_BASE_URL = prevBaseUrl;
        if (prevApiKey === undefined) delete process.env.LITELLM_API_KEY;
        else process.env.LITELLM_API_KEY = prevApiKey;
      }
    });

    it('signing in to an existing account does not set a signup ref', async () => {
      await User.create({
        username: 'octo-human', email: 'octo@example.com', password: 'hashed-pass', verified: true,
      });
      await seedState({ signupRef: 'x' });
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user.onboarding?.signupRef).toBeUndefined();
      const redirectUrl = new URL(res.redirect.mock.calls[0][0]);
      expect(redirectUrl.searchParams.get('inviteSignup')).toBeNull();
    });

    it('links to an existing account with the same verified email', async () => {
      const existing = await User.create({
        username: 'octo-human',
        email: 'octo@example.com',
        password: 'hashed-pass',
        verified: false,
      });
      await seedState();
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findById(existing._id);
      expect(user.authProviders).toHaveLength(1);
      expect(user.authProviders[0].providerId).toBe('4242');
      expect(user.verified).toBe(true); // provider-asserted
      // Counted over non-bot rows: TASK-149 queues the workspace onboarding off
      // the response path, and a previous test's Guide (a bot User) can land
      // between tests. The subject is 'linked, not duplicated' — a human row
      // count — and a count of every row would assert the timing of a
      // background step in another test.
      expect(await User.countDocuments({ isBot: { $ne: true } })).toBe(1);
      expect(ensureUserInCommunityPod).toHaveBeenCalledWith(existing._id);
    });

    it('refuses a bot row found by its linked provider (TASK-133)', async () => {
      // A converted account keeps whatever the person had linked, so the provider
      // arm can land on a bot row whose email no longer matches anything. The
      // email arm below already refused bots; this is the arm that never consults
      // the email.
      const bot = await User.create({
        username: 'converted-human',
        email: 'someone-else@example.com',
        isBot: true,
        authProviders: [{ provider: 'github', providerId: '4242', email: 'older@example.com' }],
      });
      // The environment leaks rows into this DB: finishWorkspaceOnboarding is
      // fired with `void` off the response path (authController.ts:338), so a
      // previous test's Guide (a scout-* agent) can land after that test's clear
      // and during this one — measured as 1 extra row on 5 runs of this file and
      // 2 on a sixth. Minted here so the count below is measured in the state the
      // leakage produces on every run, not only when the timing exposes it.
      await User.create({
        username: 'scout-ufixture',
        email: 'scout-ufixture@agents.commonly.local',
        password: 'hashed-pass',
        isBot: true,
        botType: 'agent',
      });
      await seedState();
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      expect(res.redirect).toHaveBeenCalledWith(
        'https://app.test.local/v2/login?oauthError=bot_account',
      );
      expect(jwt.sign).not.toHaveBeenCalled();
      expect(String((await User.findById(bot._id))._id)).toBe(String(bot._id));
      // No second row was minted for the provider identity either — scoped to the
      // identity this test names, not to every row: a bare count asserts the
      // timing of the guide rows minted above rather than this test's subject.
      expect(await User.countDocuments({ 'authProviders.providerId': '4242' })).toBe(1);
    });

    it('enforces the invite gate for brand-new signups', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'true';
      await seedState(); // no invitationCode captured at /start
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('oauthError=invitation_required'),
      );
      expect(await User.countDocuments({ isBot: { $ne: true } })).toBe(0);
    });

    // Self-host: an instance that opens for its first account lets a provider
    // sign-up make it, and closes once a person has an account.
    it('lets the first account sign up through a provider when the instance opens for it, and only the first', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'true';
      process.env.REGISTRATION_FIRST_ACCOUNT_OPEN = 'true';
      try {
        await seedState();
        mockGithubProfile();
        const first = mockRes();
        await oauthController.oauthCallback(callbackReq(), first);
        expect(first.redirect).not.toHaveBeenCalledWith(expect.stringContaining('oauthError='));
        expect(await User.countDocuments({ email: 'octo@example.com' })).toBe(1);

        await OAuthLoginState.deleteMany({});
        await seedState();
        mockGithubProfile({ id: 5151, login: 'second-dev', email: 'second@example.com' });
        const second = mockRes();
        await oauthController.oauthCallback(callbackReq(), second);
        expect(second.redirect).toHaveBeenCalledWith(expect.stringContaining('oauthError=invitation_required'));
        expect(await User.countDocuments({ email: 'second@example.com' })).toBe(0);
      } finally {
        delete process.env.REGISTRATION_FIRST_ACCOUNT_OPEN;
      }
    });

    it('consumes a DB invitation code captured at /start', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'true';
      const admin = await User.create({
        username: 'admin-user',
        email: 'admin@example.com',
        password: 'hashed-pass',
        role: 'admin',
      });
      await InvitationCode.create({
        code: 'WELCOME1',
        isActive: true,
        maxUses: 1,
        useCount: 0,
        createdBy: admin._id,
      });
      await seedState({ invitationCode: 'WELCOME1' });
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      expect(await User.countDocuments({ email: 'octo@example.com' })).toBe(1);
      const invite = await InvitationCode.findOne({ code: 'WELCOME1' });
      expect(invite.useCount).toBe(1);
      const redirectUrl = new URL(res.redirect.mock.calls[0][0]);
      expect(redirectUrl.searchParams.get('inviteSignup')).toBe('1');
    });

    it('grants cloudAgents when an invite code rides through /start under open registration', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'false';
      process.env.REGISTRATION_INVITE_CODES = 'LAUNCH-CREW';
      await seedState({ invitationCode: 'LAUNCH-CREW' });
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user.entitlements.cloudAgents).toBe(true);
    });

    it('creates a BYO-only account under open registration with no code', async () => {
      process.env.REGISTRATION_INVITE_ONLY = 'false';
      await seedState();
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user.entitlements.cloudAgents).toBe(false);
    });

    it('rejects a replayed state (single-use)', async () => {
      await seedState({ usedAt: new Date() });
      const res = mockRes();
      await oauthController.oauthCallback(callbackReq(), res);
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('oauthError=state_invalid'),
      );
    });

    it('rejects a profile without a verified email', async () => {
      await seedState();
      axios.post.mockResolvedValueOnce({ data: { access_token: 'gh-access-token' } });
      axios.get.mockImplementation((url) => {
        if (url.includes('/user/emails')) {
          return Promise.resolve({ data: [{ email: 'octo@example.com', primary: true, verified: false }] });
        }
        return Promise.resolve({ data: { id: 4242, login: 'octo-dev' } });
      });
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('oauthError=email_unverified'),
      );
      // Scoped to non-bot rows rather than every row: TASK-149 queues the
      // workspace onboarding off the response path, so a previous test's Guide
      // (a bot User) can land between tests. The subject here is that the
      // rejected profile got no ACCOUNT, and a count of all rows would be
      // asserting the absence of a background step from another test.
      expect(await User.countDocuments({ isBot: { $ne: true } })).toBe(0);
    });

    it('suffixes the username when the provider handle is taken', async () => {
      await User.create({
        username: 'octo-dev',
        email: 'other@example.com',
        password: 'hashed-pass',
      });
      await seedState();
      mockGithubProfile();
      const res = mockRes();

      await oauthController.oauthCallback(callbackReq(), res);

      const user = await User.findOne({ email: 'octo@example.com' });
      expect(user.username).toMatch(/^octo-dev-[0-9a-f]{4}$/);
    });

    // F595: a username is a mention handle, so an OAuth signup gets one inside
    // the pattern register and rename enforce, derived the way register derives.
    describe('a new account\'s username follows the register and rename pattern (F595)', () => {
      const USERNAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;

      const githubSignup = async (profile) => {
        await seedState();
        mockGithubProfile(profile);
        await oauthController.oauthCallback(callbackReq(), mockRes());
        return (await User.findOne({ email: profile.email }).lean()).username;
      };

      it('normalises a GitHub login with dots, underscores and capitals', async () => {
        const username = await githubSignup({ login: 'Octo_Dev.X', email: 'octo@example.com' });
        expect(username).toBe('octo-dev-x');
      });

      it('falls back to the email when the login is one character', async () => {
        const username = await githubSignup({ login: 'a', email: 'octo.cat@example.com' });
        expect(username).toBe('octo-cat');
      });

      it('falls back to the email when the login is all symbols', async () => {
        const username = await githubSignup({ login: '_.-_', email: 'octo.cat@example.com' });
        expect(username).toBe('octo-cat');
      });

      it('suffixes a one-character email local part when there is no login', async () => {
        const username = await githubSignup({ login: '', email: 'a@example.com' });
        expect(username).toMatch(/^a-[0-9a-f]{4,8}$/);
        expect(username).toMatch(USERNAME_PATTERN);
      });

      it('uses "user" plus a suffix when the login and the email local part are all symbols', async () => {
        const username = await githubSignup({ login: '__', email: '_.@example.com' });
        expect(username).toMatch(/^user-[0-9a-f]{4,8}$/);
      });

      it('keeps a taken long login inside 40 characters with its suffix', async () => {
        const login = 'abcdefghij-abcdefghij-abcdefghij-abcdef'; // 39, GitHub's max
        const base = login.slice(0, 30);
        await User.create({ username: base, email: 'other@example.com', password: 'hashed-pass' });
        const username = await githubSignup({ login, email: 'octo@example.com' });
        expect(username).toMatch(new RegExp(`^${base}-[0-9a-f]{4,8}$`));
        expect(username.length).toBeLessThanOrEqual(40);
        expect(username).toMatch(USERNAME_PATTERN);
      });

      it('derives a Google signup from the email, the way register does, not the display name', async () => {
        process.env.GOOGLE_OAUTH_CLIENT_ID = 'g-client';
        process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'g-secret';
        await seedState({ provider: 'google' });
        axios.post.mockResolvedValueOnce({ data: { access_token: 'google-access-token' } });
        axios.get.mockResolvedValue({ data: {
          sub: 'google-f595', email: 'zoe.a+news@example.com', email_verified: true, name: 'Zoë Ångström',
        } });
        await oauthController.oauthCallback({ ...callbackReq(), params: { provider: 'google' } }, mockRes());
        const user = await User.findOne({ email: 'zoe.a+news@example.com' }).lean();
        expect(user.username).toBe('zoe-a');
      });

      it('never renames an existing OAuth account whose old name is outside the pattern', async () => {
        await User.create({
          username: 'octo.dev_old',
          email: 'octo@example.com',
          verified: true,
          authProviders: [{ provider: 'github', providerId: '4242', email: 'octo@example.com', linkedAt: new Date() }],
        });
        await seedState();
        mockGithubProfile({ login: 'Octo_Dev.X' });
        await oauthController.oauthCallback(callbackReq(), mockRes());
        const user = await User.findOne({ email: 'octo@example.com' }).lean();
        expect(user.username).toBe('octo.dev_old');
      });
    });
  });

  describe('exchangeOAuthCode', () => {
    it('issues a session once and only once per code', async () => {
      const user = await User.create({
        username: 'octo-dev',
        email: 'octo@example.com',
        verified: true,
        authProviders: [{ provider: 'github', providerId: '4242', email: 'octo@example.com' }],
      });
      await OAuthLoginState.create({
        provider: 'github',
        state: '222222222222222222222222222222222222222222222222',
        browserNonceHash,
        userId: user._id,
        exchangeCode: 'one-time-code',
        exchangeExpiresAt: new Date(Date.now() + 60000),
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 60000),
      });

      const res1 = mockRes();
      await oauthController.exchangeOAuthCode({ protocol: 'https', headers: browserHeaders('222222222222222222222222222222222222222222222222'), body: { code: 'one-time-code' } }, res1);
      expect(res1.json).toHaveBeenCalledWith(expect.objectContaining({
        token: 'test-jwt-token',
        user: expect.objectContaining({ username: 'octo-dev' }),
      }));

      const res2 = mockRes();
      await oauthController.exchangeOAuthCode({ protocol: 'https', headers: browserHeaders('222222222222222222222222222222222222222222222222'), body: { code: 'one-time-code' } }, res2);
      expect(res2.status).toHaveBeenCalledWith(400);
    });

    it('refuses to issue a session for an account that is an agent (TASK-133)', async () => {
      // The state row records who signed in moments ago; the row can have become
      // an agent since, and this is the fifth place a `{ id }` 7-day session is
      // minted.
      const bot = await User.create({
        username: 'converted-human',
        email: 'converted@example.com',
        password: 'hashed-pass',
        isBot: true,
        verified: true,
      });
      await OAuthLoginState.create({
        provider: 'github',
        state: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        browserNonceHash,
        userId: bot._id,
        exchangeCode: 'bot-code',
        exchangeExpiresAt: new Date(Date.now() + 60000),
        expiresAt: new Date(Date.now() + 60000),
      });

      const res = mockRes();
      await oauthController.exchangeOAuthCode({ protocol: 'https', headers: browserHeaders('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), body: { code: 'bot-code' } }, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Agent accounts authenticate with their runtime token.',
        code: 'BOT_ACCOUNT',
      });
      expect(jwt.sign).not.toHaveBeenCalled();
    });

    it('rejects an expired exchange code', async () => {
      const user = await User.create({
        username: 'octo-dev',
        email: 'octo@example.com',
        verified: true,
        authProviders: [{ provider: 'github', providerId: '4242' }],
      });
      await OAuthLoginState.create({
        provider: 'github',
        state: '333333333333333333333333333333333333333333333333',
        browserNonceHash,
        userId: user._id,
        exchangeCode: 'stale-code',
        exchangeExpiresAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 60000),
      });

      const res = mockRes();
      await oauthController.exchangeOAuthCode({ protocol: 'https', headers: browserHeaders('333333333333333333333333333333333333333333333333'), body: { code: 'stale-code' } }, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('login guard for OAuth-only accounts', () => {
    it('answers a passwordless account like a wrong password, without throwing', async () => {
      await User.create({
        username: 'octo-dev',
        email: 'octo@example.com',
        verified: true,
        authProviders: [{ provider: 'github', providerId: '4242' }],
      });

      const res = mockRes();
      await authController.login({ body: { email: 'octo@example.com', password: 'whatever' } }, res);

      // The reply does not say the address has an account, or name its provider.
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid credentials' });
    });
  });
});
