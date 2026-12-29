/**
 * Config keys the SERVER owns: a request body may not set any of them.
 *
 * `stripServerOwnedConfig` (`routes/integrations.ts`) deletes every key here
 * before a write, and the two Discord refusals run ahead of that strip so a
 * supplied value is a 400 rather than a silent 200. The list lives in its own
 * module because the manifest contract reads it too: `requiredConfig` publishes
 * "what a caller supplies" to `GET /api/integrations/catalog`, and the catalog
 * used to publish `botToken` while this list refused it — one field, two
 * answers, because the two lists lived in different files (TASK-140).
 *
 * Invariants, both guarded by
 * `__tests__/unit/integrations/manifestCallerContract.test.js`:
 *   · the published projection (`integrations/catalog`) names no key in this list
 *     — the predicate may, because a bind or the environment writes it;
 *   · every key a route strips is in this list, and it is the only copy.
 */

// Bridge attribution + binding fields are server-owned. linkedUserId is the
// identity every inbound live-relay message is AUTHORED as; chatId/chatType
// are written only by the /commonly-enable webhook (the code is the proof);
// connectCode is minted here. Accepting any of them from a client body lets a
// caller name someone else as the author or bind a chat without a code.
export const SERVER_OWNED_CONFIG_KEYS = [
  'linkedUserId', 'connectCode', 'connectCodeExpiresAt', 'chatId', 'chatType', 'chatTitle',
  // GitHub App connection identity is administrator-owned. A member may not
  // retarget an existing row that a grant already references.
  'installationId', 'owner', 'repo',
  // F172: which App signs for the installation, and the per-repository key.
  // A body that set `app` would choose the signing key.
  'app', 'repoKey', 'repositoryId',
  // OAuth callback and connectorSecrets own Slack identity and its opaque
  // credential reference. Accepting either from a browser body defeats D6.
  'botTokenRef', 'teamId', 'teamName', 'slackUserId', 'slackUserName', 'pendingBind',
  // The Discord installer's user id (F131), Discord's twin of `slackUserId`:
  // live relay authors that author's channel lines as `linkedUserId`. Written
  // only from the OAuth callback's signed install proof.
  'discordUserId',
  // The token itself, one layer in from the opaque ref above: it is read as a
  // credential by `providers/slackProvider`, by `routes/registry/helpers` (Slack
  // and Telegram, env-only since TASK-140) and by the Discord resolver's legacy
  // fallback. No row-level writer remains: a body's value is refused (Discord,
  // 400) or stripped (every type) ahead of this list, and
  // `scripts/clear-discord-bot-token.ts` only `$unset`s. The entry stays so a
  // supplied value can never drive a row to `status: 'connected'` with a value no
  // provider echoes, and so the two Discord refusals keep running FIRST on both
  // routes — a supplied Discord token is a 400, not a silent 200.
  'botToken',
  // Inbound-verification credentials: `signingSecret` is Slack's
  // event-signature key, `appToken` its app-level (socket-mode) key, and
  // `secretToken` Telegram's webhook key. All three are the INSTANCE's: the
  // readers take them from the environment, and the one place a row copy could
  // still decide a request — the Telegram provider's second gate — is gone
  // (TASK-141). A body-supplied copy only plants a verification key that
  // outlives the access that set it. The legacy Slack route takes no auth at
  // all and answers an inactive row like an unknown id, so the strip and the
  // env-only read are the whole boundary.
  'signingSecret', 'appToken', 'secretToken',
  // The X and Instagram API base is the INSTANCE's, for the same reason: the
  // providers read `X_API_BASE_URL` / `INSTAGRAM_GRAPH_API_BASE` (or the
  // official default) and never the row. A row copy would decide where the
  // connector sends its access token and whose responses it stores.
  'apiBase',
  // The Discord channel webhook URL is a bearer credential of its own — the URL
  // embeds the webhook's token, so posting to it posts AS that channel — and the
  // server derives it from the Discord API on both writers (`routes/integrations`
  // at connect, `services/discordService` on a backfill). No browser sends it, and
  // a caller-planted value would be read as the legacy fallback in
  // `utils/discordWebhookUrl`. `webhookUrlRef` is the pointer to the encrypted
  // copy: like the Slack ref above, accepting it from a body would let a caller
  // point their row at another row's secret.
  'webhookUrl', 'webhookUrlRef',
  // An administrator's pause is projected from the parent installation. An
  // owner's normal config write must never lift that stop.
  'adminPause',
  // A receipt proves this channel was shown the card. Owners may configure
  // gates, but cannot invent, retarget, or close receipts from a browser.
  'cards',
  // Routing state is written by the bridges, never by a browser: relayMap is
  // the reply window, messageBuffer the recent-lines digest a bridge reads to
  // answer context, and webhookListenerEnabled a runtime switch the Discord
  // gateway reads. A body that sets any of the three names a destination or
  // starts a listener the caller was never granted.
  'relayMap', 'messageBuffer', 'webhookListenerEnabled',
  // `hosted-mcp` (TASK-172, scope §2/§4). The OAuth callback is the ONLY writer
  // of a connected row, and the generic POST refuses the type by name as it
  // refuses `github-app`; this list is the second lock on the same door. Every
  // one of these decides something a body must not: `entryId` fixes which
  // catalogue entry the row's tools and grants are checked against, `clientId`
  // snapshots which OAuth client minted the pair and is compared with the
  // current instance config (never used for a call), and `clientSecret` is
  // never row data because its only source is instance configuration.
  // `grantedScope` is the consent a later write tool reads to tell a row that
  // needs re-consent from
  // one that does not, `providerSubject` is what makes a reconnect as a
  // different account revoke the row's grants, `expiresAt`/`refreshGeneration`
  // are the refresh fence's state, `credentialRef`/`refreshTokenRef` point at
  // another row's encrypted secret if a caller supplies them, and `pendingAuth`
  // is a single-use nonce — a supplied one is a state the callback would accept
  // from whoever wrote it. `intake` and `credentialHint` are here for the same
  // reason at lower stakes: no browser decides how a credential is obtained.
  'entryId', 'agentId', 'intake', 'clientId', 'clientSecret', 'providerSubject', 'grantedScope', 'expiresAt',
  'credentialRef', 'refreshTokenRef', 'refreshGeneration', 'authGeneration', 'credentialHint', 'pendingAuth',
  // The mark step 3b of the removal sequence records (`connectionRemovalService`)
  // after the provider revoke TAKES. A body that could write it would make a
  // retry skip the vendor call and delete live material while recording a
  // revoke that never happened — the one field in this list whose forgery
  // destroys the authorization instead of merely mislabelling it.
  'providerRevokedAt',
  // The two leases (F34): a body that could write either could hold a removal
  // off, or let one run while a writer is still storing a token.
  'refreshingUntil', 'removingUntil',
  // The page the connect step copies off the entry (ruling 75780). Forging it
  // cannot un-revoke anything, but it does decide where a person is sent to
  // revoke by hand — a body that could write it would repoint that.
  'revokePage',
  // The X / Instagram feed refs. Only `services/feedCredentials` writes them; a
  // body that supplied one would point its row at another row's secret.
  'feedAccessTokenRef', 'feedRefreshTokenRef',
  // The GroupMe access token's ref, for the same reason. Only
  // `services/chatConnectorTokens` writes it.
  'accessTokenRef',
  // Who entered a GroupMe bot id on someone else's connector: it goes with
  // that person's account, so only the PATCH route writes it.
  'botIdSuppliedBy',
];

export const isServerOwnedConfigKey = (key: string): boolean => SERVER_OWNED_CONFIG_KEYS.includes(key);

export default SERVER_OWNED_CONFIG_KEYS;
