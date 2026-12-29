// Claim ids and ingest-token hashes are references to server-side state: they
// fence an install or an OAuth bind, or authenticate an ingest call. They must
// leave through neither the model's toJSON nor the lean catalog read.

const Integration = require('../../../models/Integration');
const { toPublicIntegration, toPublicIntegrationConfig, withoutConnectCode } = require('../../../models/integrationPublicConfig');

const TOKEN_HASH = 'hash_of_an_ingest_token';
const INSTALL_CLAIM = 'install_claim_fence';
const OAUTH_CLAIM = 'oauth_state_claim_fence';

const row = () => ({
  type: 'telegram',
  podId: '64b000000000000000000010',
  createdBy: '64b000000000000000000011',
  installationClaimId: INSTALL_CLAIM,
  ingestTokens: [{
    tokenHash: TOKEN_HASH, label: 'ci', createdBy: '64b000000000000000000011', createdAt: new Date('2026-09-01T00:00:00Z'),
  }],
  config: { connectCode: 'ENABLE123', oauthStateClaimId: OAUTH_CLAIM, botToken: 'bot_secret' },
});

const expectPublic = (out) => {
  const text = JSON.stringify(out);
  expect(text).not.toContain(TOKEN_HASH);
  expect(text).not.toContain(INSTALL_CLAIM);
  expect(text).not.toContain(OAUTH_CLAIM);
  expect(text).not.toContain('bot_secret');
  expect(out.ingestTokens).toHaveLength(1);
  expect(out.ingestTokens[0]).toMatchObject({ label: 'ci' });
  expect(out.ingestTokens[0]).not.toHaveProperty('tokenHash');
  expect(out.config.connectCode).toBe('ENABLE123');
};

describe('toPublicIntegration', () => {
  it('strips claim ids and ingest-token hashes through the model toJSON', () => {
    expectPublic(new Integration(row()).toJSON());
  });

  it('strips the same fields from a lean row', () => {
    expectPublic(toPublicIntegration(JSON.parse(JSON.stringify(row()))));
  });

  it('leaves toObject intact for server code that reads the hash', () => {
    const doc = new Integration(row()).toObject();
    expect(doc.installationClaimId).toBe(INSTALL_CLAIM);
    expect(doc.ingestTokens[0].tokenHash).toBe(TOKEN_HASH);
    expect(doc.config.oauthStateClaimId).toBe(OAUTH_CLAIM);
  });

  it('passes null and non-objects through', () => {
    expect(toPublicIntegration(null)).toBeNull();
    expect(toPublicIntegration(undefined)).toBeUndefined();
  });
});

describe('withoutConnectCode', () => {
  it('drops the connect code and its expiry and keeps the rest of config', () => {
    const out = withoutConnectCode(toPublicIntegration(JSON.parse(JSON.stringify({
      ...row(), config: { connectCode: 'ENABLE123', connectCodeExpiresAt: '2026-09-12T00:10:00Z', chatTitle: 'Ops' },
    }))));
    expect(out.config).toEqual({ chatTitle: 'Ops' });
  });

  it('passes a row without config through', () => {
    expect(withoutConnectCode({ type: 'slack' })).toEqual({ type: 'slack' });
    expect(withoutConnectCode(null)).toBeNull();
  });
});

// The viewer projection is applied on every surface that returns a connector
// row: the pod read and the write echoes (PATCH /:id, POST /:id/connect-code).
// Those write routes are gated by canDeleteIntegration, which also admits the
// POD's creator — so "not the connector's creator" is a shape that reaches
// them, and an echo that skips this projection is a leak (#1731 review).
describe('projectIntegrationForViewer', () => {
  const { projectIntegrationForViewer } = require('../../../models/integrationPublicConfig');
  const CREATOR = '64b000000000000000000011';

  const connector = (overrides = {}) => ({
    type: 'telegram',
    createdBy: CREATOR,
    config: {
      chatId: '-1004444',
      chatTitle: 'Ops',
      linkedUserId: CREATOR,
      relayMap: [{ tgMessageId: '900' }],
      messageBuffer: [{ messageId: 'm-1' }],
      accessToken: 'SENTINEL_ACCESS_TOKEN',
    },
    ...overrides,
  });

  it('gives a pod member who is not the connector creator linked + chatTitle, and no routing state', () => {
    const out = projectIntegrationForViewer(connector(), { requesterId: '64b000000000000000000099', isAdmin: false });
    expect(out.config.linked).toBe(true);
    expect(out.config.chatTitle).toBe('Ops');
    expect(out.config).not.toHaveProperty('chatId');
    expect(out.config).not.toHaveProperty('linkedUserId');
    expect(out.config).not.toHaveProperty('relayMap');
    expect(out.config).not.toHaveProperty('messageBuffer');
  });

  it('keeps a Discord installer’s user id from every viewer but the creator and an admin (F131)', () => {
    const discord = () => connector({ type: 'discord', config: { channelId: 'c', linkedUserId: CREATOR, discordUserId: '345678901234567890' } });
    const other = projectIntegrationForViewer(discord(), { requesterId: '64b000000000000000000099', isAdmin: false });
    expect(other.config).not.toHaveProperty('discordUserId');
    expect(projectIntegrationForViewer(discord(), { requesterId: CREATOR, isAdmin: false }).config.discordUserId)
      .toBe('345678901234567890');
    expect(projectIntegrationForViewer(discord(), { requesterId: 'x', isAdmin: true }).config.discordUserId)
      .toBe('345678901234567890');
  });

  it('keeps a GroupMe connector’s bot and group from every viewer but the creator and an admin', () => {
    const groupme = () => connector({
      type: 'groupme',
      config: { botId: 'b1c2d3e4f5', groupId: '12345678', groupUrl: 'https://groupme.com/join_group/12345678/AbCd', groupName: 'Study group' },
    });
    const other = projectIntegrationForViewer(groupme(), { requesterId: '64b000000000000000000099', isAdmin: false });
    expect(other.config).not.toHaveProperty('botId');
    expect(other.config).not.toHaveProperty('groupId');
    expect(other.config).not.toHaveProperty('groupUrl');
    expect(other.config.groupName).toBe('Study group');
    for (const viewer of [{ requesterId: CREATOR, isAdmin: false }, { requesterId: 'x', isAdmin: true }]) {
      const out = projectIntegrationForViewer(groupme(), viewer);
      expect(out.config).toMatchObject({ botId: 'b1c2d3e4f5', groupId: '12345678', groupUrl: 'https://groupme.com/join_group/12345678/AbCd' });
    }
  });

  it('gives the connector creator the row whole, and an admin all but the stored lines', () => {
    for (const viewer of [{ requesterId: CREATOR, isAdmin: false }, { requesterId: 'someone-else', isAdmin: true }]) {
      const out = projectIntegrationForViewer(connector(), viewer);
      expect(out.config.chatId).toBe('-1004444');
      expect('relayMap' in out.config).toBe(!viewer.isAdmin);
      expect('messageBuffer' in out.config).toBe(!viewer.isAdmin);
      expect(out.config.linked).toBe(true);
    }
  });

  it('accepts a document as well as a plain row, so toJSON still strips credentials', () => {
    const out = projectIntegrationForViewer(new Integration(connector()), { requesterId: CREATOR, isAdmin: false });
    expect(out.config.chatId).toBe('-1004444');
    expect(out.config).not.toHaveProperty('accessToken');
  });

  it('treats a populated createdBy and a missing viewer as their own cases', () => {
    const populated = projectIntegrationForViewer(connector({ createdBy: { _id: CREATOR } }), { requesterId: CREATOR, isAdmin: false });
    expect(populated.config.chatId).toBe('-1004444');
    const anonymous = projectIntegrationForViewer(connector(), null);
    expect(anonymous.config).not.toHaveProperty('chatId');
    expect(anonymous.config.linked).toBe(true);
  });
});

// A `hosted-mcp` row (TASK-172, scope §2) holds the pair that acts as the
// member at the vendor. The entry, the consent and the expiry stay readable —
// the Connectors page tells a person which entry their account is connected to
// and what they consented to — while the two refs and the half-finished flow
// leave through neither the model's toJSON nor a lean read.
describe('the hosted-mcp connection row', () => {
  const hostedRow = () => ({
    type: 'hosted-mcp',
    scope: 'user',
    createdBy: '64b000000000000000000011',
    config: {
      entryId: 'linear',
      intake: 'oauth',
      grantedScope: 'read openid',
      expiresAt: new Date('2026-09-27T15:00:00Z'),
      credentialRef: 'secret_access_ref',
      refreshTokenRef: 'secret_refresh_ref',
      pendingAuth: { state: 'nonce_1', codeVerifier: 'verifier_1', expiresAt: new Date('2026-09-27T14:30:00Z') },
    },
  });

  it('withholds both refs and the in-flight flow, and keeps the consented facts', () => {
    const out = toPublicIntegration(hostedRow());
    const text = JSON.stringify(out);

    expect(text).not.toContain('secret_access_ref');
    expect(text).not.toContain('secret_refresh_ref');
    expect(text).not.toContain('verifier_1');
    expect(out.config).not.toHaveProperty('pendingAuth');
    // Positive control: the strip is selective. A reader that dropped `config`
    // whole would satisfy every assertion above.
    expect(out.config.entryId).toBe('linear');
    expect(out.config.grantedScope).toBe('read openid');
    expect(out.config.intake).toBe('oauth');
  });
});

describe('feed credential public config', () => {
  it('withholds both feed refs and legacy token fields while keeping public config', () => {
    const config = {
      feedAccessTokenRef: 'feed-access-ref-sentinel',
      feedRefreshTokenRef: 'feed-refresh-ref-sentinel',
      accessToken: 'feed-access-token-sentinel',
      refreshToken: 'feed-refresh-token-sentinel',
      username: 'public-feed-account',
    };

    const out = toPublicIntegrationConfig({ ...config });

    expect(out).toEqual({ username: 'public-feed-account' });
    for (const key of ['feedAccessTokenRef', 'feedRefreshTokenRef', 'accessToken', 'refreshToken']) {
      expect(out).not.toHaveProperty(key);
      expect(JSON.stringify(out)).not.toContain(config[key]);
    }
  });
});

describe('GroupMe access token', () => {
  it('says a token is saved without the ref or the token', () => {
    const out = toPublicIntegrationConfig({ accessTokenRef: 'ref-sentinel', accessToken: 'token-sentinel', groupName: 'Study group' });
    expect(out).toEqual({ accessTokenSaved: true, groupName: 'Study group' });
    expect(JSON.stringify(out)).not.toMatch(/ref-sentinel|token-sentinel/);
  });

  it('leaves the flag off when no token is stored', () => {
    expect(toPublicIntegrationConfig({ groupName: 'Study group' })).not.toHaveProperty('accessTokenSaved');
  });
});
