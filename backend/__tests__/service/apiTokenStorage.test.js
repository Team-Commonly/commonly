const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const request = require('supertest');
const mongoose = require('mongoose');
const User = require('../../models/User');
const auth = require('../../middleware/auth');
const { hash } = require('../../utils/secret');
const { backfillApiTokenStorage } = require('../../scripts/backfill-api-token-storage');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const app = express();
// Match the existing database-auth probe fixture (runtimeTokenRevoke.test.js).
const probeLimit = rateLimit({ windowMs: 60000, max: 10000 });
app.get('/private', probeLimit, auth, (req, res) => res.json({ id: req.userId, scopes: req.apiTokenScopes }));
const get = (token) => request(app).get('/private').set('Authorization', `Bearer ${token}`);
const users = () => mongoose.connection.collection('users');
// Auth stamps lastActive asynchronously; migration assertions exclude only
// this unrelated telemetry field while comparing every credential/account field.
const withoutLastActive = ({ lastActive, ...row }) => row;
const create = (name, isBot = false) => User.create({ username: name, email: `${name}@example.test`, isBot, password: 'test-password', apiTokenScopes: ['messages:read'] });
describe('API token storage rollout', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(clearMongoDb);
  it.each([false, true])('issues digest-only, authenticates and revokes (bot=%s)', async (bot) => {
    const user = await create(`issued-${bot}`, bot);
    const token = user.generateApiToken();
    await user.save();
    const stored = await users().findOne({ _id: user._id });
    expect(stored.apiToken).toBeUndefined();
    expect(stored.apiTokenHash).toBe(hash(token));
    expect(stored.apiTokenLast4).toBe(token.slice(-4));
    const hidden = await User.findById(user._id);
    expect(hidden.apiTokenHash).toBeUndefined();
    expect(hidden.apiTokenLast4).toBeUndefined();
    expect((await get(token)).status).toBe(200);
    expect((await get(`${token}wrong`)).status).toBe(401);
    const reloaded = await User.findById(user._id);
    reloaded.revokeApiToken();
    await reloaded.save();
    expect((await get(token)).status).toBe(401);
    expect(await users().findOne({ _id: user._id })).not.toHaveProperty('apiTokenHash');
  });
  it('authenticates a legacy human/bot bearer only once the backfill has stored its digest', async () => {
    // The plaintext reader is gone (runbook step 6). A self-hosted instance that
    // upgrades before running the backfill gets 401s until it runs it, and the
    // backfill still restores every bearer with its metadata.
    const tokens = ['cm_human-secret', 'cm_bot-secret'];
    for (let i = 0; i < tokens.length; i += 1) {
      const user = await create(`legacy-${i}`, Boolean(i));
      await users().updateOne({ _id: user._id }, { $set: { apiToken: tokens[i], apiTokenCreatedAt: new Date('2026-01-01') } });
    }
    for (const token of tokens) expect((await get(token)).status).toBe(401);
    const before = await users().find().toArray();
    expect(await backfillApiTokenStorage()).toMatchObject({ candidates: 2, migrated: 0, remaining: 2 });
    expect((await users().find().toArray()).map(withoutLastActive)).toEqual(before.map(withoutLastActive));
    expect(await backfillApiTokenStorage({ apply: true })).toMatchObject({ migrated: 2, remaining: 0 });
    for (const token of tokens) {
      const response = await get(token);
      expect(response.status).toBe(200);
      expect(response.body.scopes).toEqual(['messages:read']);
    }
    for (const row of before) {
      const after = await users().findOne({ _id: row._id });
      expect(after.apiTokenCreatedAt).toEqual(row.apiTokenCreatedAt);
      expect(after.isBot).toBe(row.isBot);
      expect(after.apiTokenHash).toBe(hash(row.apiToken));
      expect(after.apiTokenLast4).toBe(row.apiToken.slice(-4));
      expect(after.apiToken).toBeUndefined();
    }
    expect(await backfillApiTokenStorage({ apply: true })).toEqual({ candidates: 0, migrated: 0, conflicts: 0, skipped: 0, remaining: 0 });
  });
  it('counts only string bearers as left to migrate', async () => {
    const user = await create('empty-bearer');
    await users().updateOne({ _id: user._id }, { $set: { apiToken: null } });
    expect(await backfillApiTokenStorage({ apply: true })).toEqual({ candidates: 0, migrated: 0, conflicts: 0, skipped: 0, remaining: 0 });
  });
  it('compares fixed-size digests on correct and wrong tokens', async () => {
    const user = await create('constant-time');
    const token = user.generateApiToken();
    await user.save();
    const compare = jest.spyOn(crypto, 'timingSafeEqual');
    expect((await get(token)).status).toBe(200);
    expect((await get('cm_wrong')).status).toBe(401);
    expect(compare).toHaveBeenCalledTimes(2);
    for (const [a, b] of compare.mock.calls) {
      expect(a.length).toBe(64);
      expect(b.length).toBe(64);
    }
    compare.mockRestore();
  });
  it('refuses fallback and backfill when a different digest exists', async () => {
    const user = await create('conflict');
    await users().updateOne({ _id: user._id }, { $set: { apiToken: 'cm_old', apiTokenHash: hash('cm_current') } });
    expect((await get('cm_old')).status).toBe(401);
    expect((await get('cm_current')).status).toBe(200);
    const before = await users().findOne({ _id: user._id });
    expect(await backfillApiTokenStorage({ apply: true })).toMatchObject({ conflicts: 1, migrated: 0, remaining: 1 });
    expect(withoutLastActive(await users().findOne({ _id: user._id }))).toEqual(withoutLastActive(before));
  });
  it.each(['rotate', 'revoke'])('does not undo concurrent %s', async (operation) => {
    const user = await create(`race-${operation}`);
    await users().updateOne({ _id: user._id }, { $set: { apiToken: 'cm_before' } });
    const collection = users();
    const original = collection.updateOne.bind(collection);
    const spy = jest.spyOn(collection, 'updateOne').mockImplementationOnce(async (filter, update) => {
      await original({ _id: user._id }, operation === 'rotate'
        ? { $set: { apiTokenHash: hash('cm_rotated') }, $unset: { apiToken: '' } }
        : { $unset: { apiToken: '', apiTokenHash: '' } });
      return original(filter, update);
    });
    expect(await backfillApiTokenStorage({ apply: true })).toMatchObject({ migrated: 0, skipped: 1 });
    spy.mockRestore();
    expect((await get('cm_before')).status).toBe(401);
    expect((await get('cm_rotated')).status).toBe(operation === 'rotate' ? 200 : 401);
  });
  it.each([false, true])('runs the CLI with apply=%s and prints counts only', async (apply) => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    const user = await create('cli');
    const token = 'cm_cli-secret-sentinel';
    await users().updateOne({ _id: user._id }, { $set: { apiToken: token } });
    const uri = `mongodb://${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`;
    // NODE_NO_WARNINGS keeps Node's own deprecation notices from a dependency
    // off stderr; the script's own output is what this holds to counts only.
    const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'),
      path.resolve(__dirname, '../../scripts/backfill-api-token-storage.ts'), ...(apply ? ['--apply'] : []),
    ], { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, MONGO_URI: uri, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', timeout: 15000 });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({ mode: apply ? 'APPLY' : 'DRY-RUN', migrated: apply ? 1 : 0 });
    for (const secret of [token, hash(token), uri, String(user._id)]) expect(result.stdout).not.toContain(secret);
    const stored = await users().findOne({ _id: user._id });
    expect(stored.apiToken).toBe(apply ? undefined : token);
    expect(stored.apiTokenHash).toBe(apply ? hash(token) : undefined);
  });
  it('preserves device auth and refuses suspended accounts', async () => {
    const user = await create('device');
    user.deviceTokens = [{ tokenHash: hash('cm_device'), label: 'test', createdAt: new Date() }];
    const token = user.generateApiToken();
    await user.save();
    expect((await get('cm_device')).status).toBe(200);
    await users().updateOne({ _id: user._id }, { $set: { banned: true } });
    expect((await get(token)).status).toBe(403);
    expect((await get('cm_device')).status).toBe(403);
  });

  it('rotates a legacy credential loaded with the default hidden projection', async () => {
    const user = await create('rotation');
    await users().updateOne({ _id: user._id }, { $set: { apiToken: 'cm_old' } });
    expect((await get('cm_old')).status).toBe(401);
    const hidden = await User.findById(user._id);
    const token = hidden.generateApiToken();
    await hidden.save();
    expect((await users().findOne({ _id: user._id })).apiToken).toBeUndefined();
    expect((await get('cm_old')).status).toBe(401);
    expect((await get(token)).status).toBe(200);
  });

  it('clears a leftover plaintext field on revoke, on a document saved before', async () => {
    const user = await create('revoke-leftover');
    await users().updateOne({ _id: user._id }, { $set: { apiToken: 'cm_old' } });
    const loaded = await User.findById(user._id);
    loaded.apiTokenScopes = ['messages:write'];
    await loaded.save();
    loaded.revokeApiToken();
    await loaded.save();
    expect((await users().findOne({ _id: user._id })).apiToken).toBeUndefined();
  });

  it('revokes the digest on a document saved before, loaded without selecting it', async () => {
    const user = await create('revoke-digest');
    const token = user.generateApiToken();
    await user.save();
    const loaded = await User.findById(user._id);
    loaded.apiTokenScopes = ['messages:write'];
    await loaded.save();
    loaded.revokeApiToken();
    await loaded.save();
    const stored = await users().findOne({ _id: user._id });
    expect(stored).not.toHaveProperty('apiTokenHash');
    expect(stored).not.toHaveProperty('apiTokenLast4');
    expect((await get(token)).status).toBe(401);
  });

  it('keeps CLI failure output fixed even when invalid input contains a credential', () => {
    const { spawnSync } = require('child_process');
    const path = require('path');
    const sentinel = 'cm_not-for-output';
    const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'),
      path.resolve(__dirname, '../../scripts/backfill-api-token-storage.ts'), sentinel,
    ], { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, MONGO_URI: sentinel, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', timeout: 15000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('[api-token-storage] Failed. No values logged; rerun dry-run to inspect counts.\n');
  });

  it('reuses a digest-only credential through the real agent identity and issuance services', async () => {
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('storage-probe', { instanceId: 'test' });
    const token = bot.generateApiToken();
    await bot.save();
    const result = await issueUserTokenForInstallation({ agentName: 'storage-probe', instanceId: 'test', scopes: ['agent:context:read'] });
    expect(result).toMatchObject({ existing: true, token: null, requiresRotation: true });
    const stored = await users().findOne({ _id: bot._id });
    expect(stored.apiTokenHash).toBe(hash(token));
    expect(stored.apiToken).toBeUndefined();
    expect((await get(token)).status).toBe(200);
  });

  it('leaves a leftover plaintext token for the backfill instead of minting over it', async () => {
    // A provision or reprovision on an instance that skipped the backfill must
    // not erase a bearer the backfill can still restore (an external agent may
    // hold it). Only an explicit force rotation replaces it.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('leftover-probe', { instanceId: 'test' });
    await users().updateOne({ _id: bot._id }, { $set: { apiToken: 'cm_leftover-plaintext' } });
    const issue = (force) => issueUserTokenForInstallation({ agentName: 'leftover-probe', instanceId: 'test', scopes: ['agent:context:read'], force });
    expect(await issue(false)).toMatchObject({ existing: true, token: null, requiresRotation: true });
    expect((await users().findOne({ _id: bot._id })).apiToken).toBe('cm_leftover-plaintext');
    expect(await backfillApiTokenStorage({ apply: true })).toMatchObject({ migrated: 1, remaining: 0 });
    expect((await get('cm_leftover-plaintext')).status).toBe(200);

    await users().updateOne({ _id: bot._id }, { $set: { apiToken: 'cm_second-leftover' }, $unset: { apiTokenHash: '', apiTokenLast4: '' } });
    const forced = await issue(true);
    expect(forced.existing).toBe(false);
    const stored = await users().findOne({ _id: bot._id });
    expect(stored.apiToken).toBeUndefined();
    expect(stored.apiTokenHash).toBe(hash(forced.token));
    expect((await get(forced.token)).status).toBe(200);
  });

  it('keeps a token the backfill stored after issuance loaded the row', async () => {
    // Backfill runs while pods serve. If it finishes between issuance loading the
    // agent and deciding, the stored digest must win over a fresh mint.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('race-probe', { instanceId: 'test' });
    await users().updateOne({ _id: bot._id }, { $set: { apiToken: 'cm_race-plaintext' } });
    const load = identity.getOrCreateAgentUser;
    const spy = jest.spyOn(identity, 'getOrCreateAgentUser').mockImplementationOnce(async (...args) => {
      const loaded = await load.apply(identity, args);
      expect(await backfillApiTokenStorage({ apply: true })).toMatchObject({ migrated: 1 });
      return loaded;
    });
    const result = await issueUserTokenForInstallation({ agentName: 'race-probe', instanceId: 'test', scopes: ['agent:context:read'] });
    spy.mockRestore();
    expect(result).toMatchObject({ existing: true, token: null, requiresRotation: true });
    expect((await users().findOne({ _id: bot._id })).apiTokenHash).toBe(hash('cm_race-plaintext'));
    expect((await get('cm_race-plaintext')).status).toBe(200);
  });

  it('a scope edit is not in force until it settles: auth reads the scopes from before it', async () => {
    // A widening edit (`[]` is every scope) refused after its write, or whose
    // request stopped before it settled, must never let the token use more.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('scope-held', { instanceId: 'test' });
    const first = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: ['agent:events:read'] });
    const edit = (scopes, answers) => {
      let call = 0;
      return issueUserTokenForInstallation({
        agentName: 'scope-held', instanceId: 'test', scopes,
        stillAuthorized: async () => {
          const answer = answers[call];
          call += 1;
          return typeof answer === 'function' ? answer() : answer;
        },
      });
    };
    // Between the write and the caller's last check, the token authenticates
    // with its old scopes; the caller then loses the agent.
    let during;
    await expect(edit([], [true, true, async () => {
      during = await get(first.token);
      return false;
    }])).rejects.toMatchObject({ code: 'mint_authority_lost' });
    expect(during.status).toBe(200);
    expect(during.body.scopes).toEqual(['agent:events:read']);
    expect((await get(first.token)).body.scopes).toEqual(['agent:events:read']);

    // A request that stopped after its write: the marker stays, run out, and
    // the token keeps the scopes from before it.
    await users().updateOne({ _id: bot._id }, {
      $set: {
        apiTokenScopes: [],
        apiTokenScopesPending: {
          rev: 'stopped', for: hash(first.token), until: new Date(Date.now() - 1000), had: true, scopes: ['agent:events:read'],
        },
      },
    });
    expect((await get(first.token)).body.scopes).toEqual(['agent:events:read']);

    // An edit that settles is in force at once.
    await edit(['agent:messages:read'], [true, true, true]);
    expect((await get(first.token)).body.scopes).toEqual(['agent:messages:read']);

    // A marker left for another token (one rotated away) is not this one's.
    await users().updateOne({ _id: bot._id }, {
      $set: { apiTokenScopesPending: { rev: 'old', for: 'f'.repeat(64), until: new Date(), had: true, scopes: ['agent:events:read'] } },
    });
    expect((await get(first.token)).body.scopes).toEqual(['agent:messages:read']);

    // A rotation takes the marker away with the token it named.
    await users().updateOne({ _id: bot._id }, { $set: { 'apiTokenScopesPending.for': hash(first.token) } });
    const rotated = await issueUserTokenForInstallation({ agentName: 'scope-held', instanceId: 'test', scopes: ['agent:context:read'], force: true });
    expect((await users().findOne({ _id: bot._id })).apiTokenScopesPending).toBeUndefined();
    expect((await get(rotated.token)).body.scopes).toEqual(['agent:context:read']);
  });

  it('an edit whose marker another edit took over answers token_changed, never success', async () => {
    // Edit A narrows an unrestricted token and stalls past its hold. Edit B
    // takes the token over, then its caller loses the agent and B puts back
    // what A replaced. A then resumes: its narrowing isn't in force, so it
    // must not report it.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('scope-taken', { instanceId: 'test' });
    const first = await User.mintApiTokenIfAbsent(bot._id, { apiTokenScopes: [] });
    const edit = (scopes, answers) => {
      let call = 0;
      return issueUserTokenForInstallation({
        agentName: 'scope-taken', instanceId: 'test', scopes,
        stillAuthorized: async () => {
          const answer = answers[call];
          call += 1;
          return typeof answer === 'function' ? answer() : answer;
        },
      });
    };
    let afterB;
    const a = edit(['agent:events:read'], [true, true, async () => {
      // A's hold runs out while it waits on its last look.
      await users().updateOne({ _id: bot._id }, { $set: { 'apiTokenScopesPending.until': new Date(Date.now() - 1000) } });
      await expect(edit(['agent:context:read'], [true, true, false])).rejects.toMatchObject({ code: 'mint_authority_lost' });
      afterB = await get(first.token);
      return true;
    }]);
    await expect(a).rejects.toMatchObject({ code: 'token_changed' });
    // B put back what A replaced: the token is unrestricted, as before both.
    expect(afterB.body.scopes).toEqual([]);
    expect((await get(first.token)).body.scopes).toEqual([]);
    expect((await users().findOne({ _id: bot._id })).apiTokenScopesPending).toBeUndefined();
  });

  it('a forced rotation replaces only the token it read, and a token stored since stays', async () => {
    // A handover can complete while an old owner's rotation is under way, and
    // the new owner's token must not be overwritten by it.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('rotate-race', { instanceId: 'test' });
    const issue = (extra) => issueUserTokenForInstallation({ agentName: 'rotate-race', instanceId: 'test', scopes: ['agent:context:read'], ...extra });
    await issue({});
    const theirs = `cm_${'b'.repeat(64)}`;
    let asked = 0;
    // The caller's rule is asked before anything, then again once the
    // rotation has read the stored token. Between that read and the write,
    // another token is stored.
    const stillAuthorized = async () => {
      asked += 1;
      if (asked === 2) await users().updateOne({ _id: bot._id }, { $set: { apiTokenHash: hash(theirs) } });
      return true;
    };
    await expect(issue({ force: true, stillAuthorized })).rejects.toMatchObject({ code: 'token_changed' });
    expect((await users().findOne({ _id: bot._id })).apiTokenHash).toBe(hash(theirs));
    // An uncontended rotation still replaces it and hands the new token back.
    const rotated = await issue({ force: true });
    expect(rotated.existing).toBe(false);
    expect((await users().findOne({ _id: bot._id })).apiTokenHash).toBe(hash(rotated.token));
    expect((await get(rotated.token)).status).toBe(200);
  });

  it('two concurrent issuances for a token-less agent mint one token, and the one returned works', async () => {
    // F61: both calls used to check, find no token, mint and save; the later
    // save replaced the earlier digest, so one caller held a dead bearer.
    // Hold both loads until each has its row, so both decide on the same state.
    const identity = require('../../services/agentIdentityService');
    const { issueUserTokenForInstallation } = require('../../routes/registry/tokens');
    const bot = await identity.getOrCreateAgentUser('mint-race', { instanceId: 'test' });
    const load = identity.getOrCreateAgentUser;
    let arrived = 0; let release;
    const bothLoaded = new Promise((resolve) => { release = resolve; });
    const spy = jest.spyOn(identity, 'getOrCreateAgentUser').mockImplementation(async (...args) => {
      const loaded = await load.apply(identity, args);
      arrived += 1;
      if (arrived === 2) release();
      await bothLoaded;
      return loaded;
    });
    const issue = () => issueUserTokenForInstallation({ agentName: 'mint-race', instanceId: 'test', scopes: ['agent:context:read'] });
    const results = await Promise.all([issue(), issue()]);
    spy.mockRestore();

    const minted = results.filter((r) => r.token);
    expect(minted).toHaveLength(1);
    const kept = results.filter((r) => r.existing && r.requiresRotation && r.token === null);
    expect(kept).toHaveLength(1);
    // The losing call loaded its row before the winner minted; it still reports the stored time.
    expect(kept[0].createdAt).toEqual(minted[0].createdAt);
    expect((await users().findOne({ _id: bot._id })).apiTokenHash).toBe(hash(minted[0].token));
    expect((await get(minted[0].token)).status).toBe(200);
  });

  it.each(['hashed', 'device'])('preserves pending-deletion refusal for %s credentials', async (kind) => {
    const user = await create(`deleting-${kind}`);
    const token = `cm_deleting-${kind}`;
    const credential = kind === 'hashed' ? { apiTokenHash: hash(token) }
      : { deviceTokens: [{ tokenHash: hash(token), label: 'test', createdAt: new Date() }] };
    await users().updateOne({ _id: user._id }, { $set: { ...credential, accountDeletionRequestedAt: new Date() } });
    const response = await get(token);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('ACCOUNT_DELETING');
  });

});
