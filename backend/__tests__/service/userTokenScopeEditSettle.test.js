/**
 * A scope edit on an agent's user token settles only on the token it wrote on.
 *
 * Real Mongo and the real issuer (routes/registry/tokens). The caller's rule
 * (`stillAuthorized`) is scripted per call, so a step can run between the
 * edit's write and its settle.
 */
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const identity = require('../../services/agentIdentityService');
const tokens = require('../../routes/registry/tokens');
const { hash } = require('../../utils/secret');

describe('settling a scope edit on an agent user token', () => {
  let pod;
  let bot;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    const owner = await User.create({
      username: 'settle-owner', email: 'settle-owner@example.test', password: 'unused',
    });
    pod = await Pod.create({ name: 'Settle', createdBy: owner._id, members: [owner._id] });
    bot = await identity.getOrCreateAgentUser('claude', { instanceId: 'default', podId: pod._id });
  });

  const issue = (scopes, answers) => {
    let call = 0;
    return tokens.issueUserTokenForInstallation({
      agentName: 'claude', instanceId: 'default', displayName: 'Scout', podId: pod._id, scopes,
      stillAuthorized: async () => {
        const answer = answers[call];
        call += 1;
        return typeof answer === 'function' ? answer() : answer;
      },
    });
  };
  const stored = async () => User.findById(bot._id)
    .select('+apiTokenHash +apiTokenScopesPending apiTokenScopes').lean();
  const start = async () => {
    const first = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:events:read'] });
    return hash(first.token);
  };

  test('an uncontended edit settles and its scopes are the token\'s', async () => {
    const before = await start();
    const res = await issue(['agent:messages:read'], [true, true, true]);
    expect(res).toMatchObject({ token: null, existing: true, scopes: ['agent:messages:read'] });
    const row = await stored();
    expect(row).toMatchObject({ apiTokenHash: before, apiTokenScopes: ['agent:messages:read'] });
    expect(row.apiTokenScopesPending).toBeUndefined();
  });

  const REPLACED = 'an edit whose token was revoked and replaced before it settled answers 409, '
    + 'and the new token keeps its scopes';
  test(REPLACED, async () => {
    const first = await start();
    let second;
    // Edit A has written on the first token. Before it settles, that token is
    // revoked (which leaves A's marker behind) and a new one is minted with
    // scopes of its own.
    await expect(issue(['agent:messages:read'], [true, true, async () => {
      await tokens.revokeAgentUserToken(bot._id, { tokenHash: first });
      const minted = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:context:read'] });
      second = hash(minted.token);
      return true;
    }])).rejects.toMatchObject({ code: 'token_changed', status: 409 });
    expect(second).not.toBe(first);
    expect(await stored()).toMatchObject({ apiTokenHash: second, apiTokenScopes: ['agent:context:read'] });
    // The next edit on the new token is not held up by A's leftover marker.
    await issue(['agent:events:read'], [true, true, true]);
    expect(await stored()).toMatchObject({ apiTokenHash: second, apiTokenScopes: ['agent:events:read'] });
  });
});
