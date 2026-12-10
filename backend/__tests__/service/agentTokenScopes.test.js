/**
 * What an agent's user token is stored with (#1416). No scopes grants nothing,
 * so a token issued without any gets every scope, and so does one stored that
 * way before. Real Mongo and the real issuer.
 */
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const identity = require('../../services/agentIdentityService');
const tokens = require('../../routes/registry/tokens');
const { effectiveApiTokenScopes } = require('../../services/apiTokenService');
const { AGENT_USER_TOKEN_SCOPES, backfillAgentTokenScopes } = require('../../services/agentTokenScopes');

const EVERY = Array.from(AGENT_USER_TOKEN_SCOPES);

describe('the scopes of an agent user token', () => {
  let pod;
  let bot;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    const owner = await User.create({ username: 'owner', email: 'owner@example.test', password: 'unused' });
    pod = await Pod.create({ name: 'Scopes', createdBy: owner._id, members: [owner._id] });
    bot = await identity.getOrCreateAgentUser('claude', { instanceId: 'default', podId: pod._id });
  });

  const issue = (scopes) => tokens.issueUserTokenForInstallation({
    agentName: 'claude', instanceId: 'default', displayName: 'Scout', podId: pod._id, scopes,
  });
  const inForce = async () => effectiveApiTokenScopes(
    await User.findById(bot._id).select('+apiTokenHash +apiTokenScopesPending apiTokenScopes').lean(),
  );

  test.each([[undefined], [null], [[]]])('issued with scopes %p, it stores every scope', async (scopes) => {
    expect((await issue(scopes)).scopes).toEqual(EVERY);
    expect(await inForce()).toEqual(EVERY);
  });

  test('issued with some, it stores those and drops the ones that don\'t exist', async () => {
    await issue(['agent:events:read', 'agent:nope']);
    expect(await inForce()).toEqual(['agent:events:read']);
  });

  test.each([[['agent:nope']], ['agent:events:read']])('issued with only unknown scopes (%p), nothing is stored', async (scopes) => {
    await expect(issue(scopes)).rejects.toThrow('None of those scopes exist');
    expect((await User.findById(bot._id).select('+apiTokenHash').lean()).apiTokenHash).toBeUndefined();
  });

  test('the backfill writes out every scope for a token stored with none, once', async () => {
    await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: [] });
    expect(await inForce()).toEqual([]);
    expect(await backfillAgentTokenScopes()).toBe(1);
    expect(await inForce()).toEqual(EVERY);
    expect(await backfillAgentTokenScopes()).toBe(0);
  });

  test('the backfill covers a token with no scope list, and one whose scope edit never settled', async () => {
    const { token } = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:events:read'] });
    // eslint-disable-next-line global-require
    const apiTokenHash = require('../../utils/secret').hash(token);
    await User.updateOne({ _id: bot._id }, {
      $set: { apiTokenScopesPending: { rev: 'r', for: apiTokenHash, until: new Date(0), had: false, scopes: [] } },
    });
    expect(await inForce()).toEqual([]);
    await backfillAgentTokenScopes();
    expect(await inForce()).toEqual(EVERY);

    await User.updateOne({ _id: bot._id }, { $unset: { apiTokenScopesPending: 1, apiTokenScopes: 1 } });
    await backfillAgentTokenScopes();
    expect(await inForce()).toEqual(EVERY);
  });

  test('the backfill leaves a narrowed token, a tokenless agent and a person\'s token alone', async () => {
    await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:events:read'] });
    await identity.getOrCreateAgentUser('claude', { instanceId: 'spare', podId: pod._id });
    const person = await User.findOne({ username: 'owner' });
    await User.mintApiTokenIfAbsent(person._id, { apiTokenScopes: [] });
    expect(await backfillAgentTokenScopes()).toBe(0);
    expect(await inForce()).toEqual(['agent:events:read']);
  });
});
