/**
 * The one list of Integration fields that never leave the server.
 *
 * Bearer credentials (bot tokens, signing secrets, OAuth access and refresh
 * tokens, webhook URLs that embed their secret) and the references that point
 * at one (a ConnectorSecret ref, a browser-bound OAuth nonce, the claim ids
 * that fence an install or an OAuth bind, and the stored hash of every ingest
 * token). The providers read all of them off the document; no browser needs
 * any of them, and until #1673 the X and Instagram edit forms prefilled
 * accessToken from the pod list because it happened to be there.
 * `connectCode` is deliberately NOT here: it is the one-time enable code a
 * member pastes into Telegram, and the Connectors page reads it from the
 * owner's list. Surfaces with no reader drop it through withoutConnectCode
 * instead: the pod list, the admin list, and a Slack row in the catalog, where
 * the code is the OAuth state. Ingest tokens are listed without
 * their hash by GET /api/integrations/:id/ingest-tokens.
 *
 * Every JSON path an Integration takes out of the server runs through
 * toPublicIntegration: the model's toJSON, and the lean catalog read in
 * installableCatalogService that bypasses toJSON. Add a key here, not at the
 * call sites.
 */
export const INTEGRATION_SECRET_CONFIG_KEYS = [
  'botToken',
  'signingSecret',
  'secretToken',
  'accessToken',
  'refreshToken',
  'webhookUrl',
  'botTokenRef',
  // The pointer to the encrypted Discord webhook URL. Listed with the ref it
  // parallels: a browser is given neither the secret nor its address.
  'webhookUrlRef',
  'oauthStateNonce',
  'oauthStateClaimId',
  // `hosted-mcp` (TASK-172): the two refs point at the row's encrypted pair in
  // ConnectorSecret, and `pendingAuth` holds the single-use state nonce and the
  // PKCE verifier of a flow in progress. A browser is handed the vendor's
  // consent URL and nothing else — the verifier is what makes an intercepted
  // code useless, so it must not travel to the caller that began the flow.
  'credentialRef',
  'refreshTokenRef',
  'pendingAuth',
  // The X / Instagram feed refs (`services/feedCredentials`), withheld like the
  // Slack and hosted-MCP refs beside them.
  'feedAccessTokenRef',
  'feedRefreshTokenRef',
  // The GroupMe access token's ref (`services/chatConnectorTokens`).
  'accessTokenRef',
  // Who entered the GroupMe bot id, kept only so it can go with their account.
  'botIdSuppliedBy',
] as const;

export const toPublicIntegrationConfig = (
  config: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined => {
  if (!config || typeof config !== 'object') return config;
  // The GroupMe form needs to know a token is stored, so a save that leaves the
  // field blank doesn't ask for it again. A flag, never the ref or the token.
  if (config.accessTokenRef) config.accessTokenSaved = true;
  INTEGRATION_SECRET_CONFIG_KEYS.forEach((key) => { delete config[key]; });
  const pending = config.pendingBind;
  if (pending && typeof pending === 'object') {
    delete (pending as Record<string, unknown>).botTokenRef;
  }
  const adminPause = config.adminPause;
  if (adminPause && typeof adminPause === 'object') {
    const { reason, at } = adminPause as { reason?: unknown; at?: unknown };
    config.adminPause = { reason, at };
  }
  return config;
};

export const toPublicIntegration = (
  integration: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined => {
  if (!integration || typeof integration !== 'object') return integration;
  delete integration.installationClaimId;
  if (Array.isArray(integration.ingestTokens)) {
    integration.ingestTokens = integration.ingestTokens.map((token) => {
      if (!token || typeof token !== 'object') return token;
      const { tokenHash: _omit, ...rest } = token as Record<string, unknown>;
      return rest;
    });
  }
  toPublicIntegrationConfig(integration.config as Record<string, unknown> | null | undefined);
  return integration;
};

/**
 * Routing state a connector keeps about its own chat: the external chat
 * identity (`chatId`), the pod member every inbound live-relay message is
 * AUTHORED as (`linkedUserId`), and the two tables that map an external
 * message back into the pod (`relayMap`, the reply window; `messageBuffer`,
 * the recent-lines digest).
 *
 * This is the connector owner's, not the pod's. GET /api/integrations/:podId
 * answers every member of the pod, so a member of a shared pod could
 * otherwise read where another member's replies land and who they are
 * authored as. `chatTitle` is deliberately NOT here: a member may see which
 * chat a connector is bound to.
 */
export const INTEGRATION_ROUTING_STATE_CONFIG_KEYS = [
  'chatId',
  'linkedUserId',
  // The Discord installer's own user id (F131): whose channel lines are
  // authored as `linkedUserId`. The creator's, like the line above.
  'discordUserId',
  'messageBuffer',
  'relayMap',
  // A GroupMe connector's bot and group. Posting as a GroupMe bot takes only
  // its bot id, so the id is the creator's to hold, like the routing above.
  // `groupName` stays visible, as `chatTitle` does.
  'botId',
  'groupId',
  'groupUrl',
] as const;

/**
 * `linked` is the derived read every viewer gets in place of `chatId`, because
 * the browser must not branch on an id a pod member is no longer given. It is
 * written on both paths: an owner who stopped receiving `chatId` would show a
 * connected connector as unconnected.
 */
const withLinkedFlag = <T extends Record<string, unknown> | null | undefined>(integration: T): T => {
  const config = integration?.config as Record<string, unknown> | undefined;
  if (config && typeof config === 'object') {
    config.linked = Boolean(config.chatId);
  }
  return integration;
};

/** The connector's creator, or an administrator (who gets it without the stored lines). */
const withRoutingState = <T extends Record<string, unknown> | null | undefined>(
  integration: T,
): T => withLinkedFlag(integration);

/**
 * An administrator who didn't create the connector sees how it is wired, not
 * the chat it carried: the recent lines and the reply table stay the creator's.
 */
export const withoutStoredLines = <T extends Record<string, unknown> | null | undefined>(integration: T): T => {
  const config = integration?.config as Record<string, unknown> | undefined;
  if (config && typeof config === 'object') {
    delete config.messageBuffer;
    delete config.relayMap;
  }
  return integration;
};

/**
 * A pod member who did not create this connector: `linked` and `chatTitle`
 * instead of the routing state. Mutates the object it is handed, like
 * toPublicIntegrationConfig, so it is applied to a JSON projection.
 */
const withoutRoutingState = <T extends Record<string, unknown> | null | undefined>(
  integration: T,
): T => {
  const projected = withLinkedFlag(integration);
  const config = projected?.config as Record<string, unknown> | undefined;
  if (config && typeof config === 'object') {
    INTEGRATION_ROUTING_STATE_CONFIG_KEYS.forEach((key) => { delete config[key]; });
  }
  return projected;
};

/**
 * The viewer projection for ONE connector row, on whatever surface returns it:
 * the pod read AND the write echoes (PATCH /:id, POST /:id/connect-code). All
 * three answer people `canDeleteIntegration` admits, and that predicate also
 * admits the POD's creator — who may not have created this connector. A
 * response that skips this projection hands that member back exactly the fields
 * the pod read withholds (#1731 review: the PATCH echo returned chatId,
 * linkedUserId, relayMap and messageBuffer whole).
 *
 * `toJSON` runs first when the row is a document: that is the transform which
 * strips bearer credentials, and this projection mutates what it returns, so it
 * is applied to a JSON projection either way. Accepts a document or a plain
 * row. The admin flag and requester id are resolved by the caller — this module
 * reads the row, not the database.
 */
export const projectIntegrationForViewer = (
  row: unknown,
  viewer: { requesterId?: unknown; isAdmin?: boolean } | null | undefined,
): Record<string, unknown> => {
  const typed = row as { toJSON?: () => Record<string, unknown> } | null;
  const plain = (typed && typeof typed.toJSON === 'function') ? typed.toJSON() : ((row || {}) as Record<string, unknown>);
  const creator = plain.createdBy as { _id?: unknown } | string | undefined;
  const creatorId = String((creator as { _id?: unknown })?._id ?? creator ?? '');
  if (creatorId === String(viewer?.requesterId || '')) return withRoutingState(plain);
  return viewer?.isAdmin ? withRoutingState(withoutStoredLines(plain)) : withoutRoutingState(plain);
};

// For an already-public Integration on a surface that has no reader for the
// connect code: drops the code and its expiry together.
export const withoutConnectCode = (
  integration: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined => {
  const config = integration?.config;
  if (config && typeof config === 'object') {
    delete (config as Record<string, unknown>).connectCode;
    delete (config as Record<string, unknown>).connectCodeExpiresAt;
  }
  return integration;
};

// CJS compat: let require() return the named exports directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports;
