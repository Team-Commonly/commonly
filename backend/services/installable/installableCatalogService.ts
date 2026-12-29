// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Installable = require('../../models/Installable');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const InstallableInstallation = require('../../models/InstallableInstallation');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const Integration = require('../../models/Integration');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { toPublicIntegration, withoutConnectCode } = require('../../models/integrationPublicConfig');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { manifests } = require('../../integrations/manifests');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { mcpComponentOf, projectTools, toolInstallableMetas } = require('./toolInstallables');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const {
  HOSTED_MCP_ENTRIES, findHostedMcpEntry,
}: typeof import('../../integrations/hostedMcp/entries') = require('../../integrations/hostedMcp/entries');
const { isHostedMcpEntryHidden } = require('../../integrations/hostedMcp/visibility');
const { isGithubAppConfigured }: typeof import('../githubAppNames') = require('../githubAppNames');
const { GITHUB_MCP_ENTRY_ID }: typeof import('../githubConnectProof') = require('../githubConnectProof');
const {
  isHostedMcpClientConfigured,
}: typeof import('../hostedMcpIntakeService') = require('../hostedMcpIntakeService');

type ProviderReadiness = { available: boolean; reason?: 'not_configured' };

type ProviderManifest = {
  id: string;
  readiness?: () => ProviderReadiness;
};

const providerInstallableIds = (): string[] => Object.values(manifests as Record<string, ProviderManifest>)
  .filter((manifest) => typeof manifest.readiness === 'function')
  .map((manifest) => manifest.id);

// Only manifests opt into installable readiness. Unknown Installables continue
// to their service-level not-found handling instead of becoming config errors.
const providerReadiness = (installableId: string): ProviderReadiness | null => {
  const manifest = (manifests as Record<string, ProviderManifest>)[installableId];
  return typeof manifest?.readiness === 'function' ? manifest.readiness() : null;
};

// Declaring `readiness` is a claim about CAPABILITY; having a builtin active
// Installable row is the claim about OFFERABILITY. They are different questions
// and only one of them was being asked, which is how a provider could render as
// connectable and then die on Add with `installable_not_found`.
// `offeredByRoster` is the single decision; the two readers below
// differ only in cardinality, because the catalog has the rows in hand and the
// route has one id.
const offeredByRoster = (installable: unknown): boolean => Boolean(installable);

const providerLabel = (installableId: string): string => {
  const manifest = (manifests as Record<string, { catalog?: { label?: string } }>)[installableId];
  return manifest?.catalog?.label || installableId;
};

// The route's reader: one id, so one query. Exported because the install route
// refuses on the same predicate the catalog advertises, and a guard that lives
// only in the UI cannot stop the API being driven into a state the page will not
// offer.
const providerOffered = async (installableId: string): Promise<boolean> => {
  const installable = await Installable.findOne({
    installableId,
    source: 'builtin',
    status: 'active',
  }).lean();
  return offeredByRoster(installable);
};

// Mongoose's Integration toJSON transform is the normal guard. Lean catalog
// reads bypass it, so they run the same strip explicitly: one key list, so a
// credential can never be serialized here that toJSON would have dropped.
const publicIntegration = (integration: unknown): unknown => {
  if (!integration || typeof integration !== 'object') return integration;
  const raw = typeof (integration as { toJSON?: () => unknown }).toJSON === 'function'
    ? (integration as { toJSON: () => unknown }).toJSON()
    : JSON.parse(JSON.stringify(integration));
  if (!raw || typeof raw !== 'object') return raw;
  const result = toPublicIntegration(raw as Record<string, unknown>);
  // A Slack row's connect code is its OAuth state. The catalog has no reader
  // for it; the Connectors page polls on it from the owner's list.
  return result?.type === 'slack' ? withoutConnectCode(result) : result;
};

// The parent has operational fields that are useful to the owner's state
// machine, and several identity/claim fields that are not. Keep this mapper
// explicit so a future parent field cannot become API data by accident.
const publicInstallation = (installation: any): unknown => {
  if (!installation || typeof installation !== 'object') return null;
  const components = Array.isArray(installation.components) ? installation.components.map((component: any) => ({
    name: component.componentName,
    status: component.status,
    ...(component.errorMessage ? { errorMessage: component.errorMessage } : {}),
  })) : [];
  return {
    status: installation.status,
    // The message travels with its provenance. The page prints it only when this
    // is true, so a raw exception from `markProjectionFailure` reaches the
    // client and is deliberately not rendered (TASK-131).
    ...(installation.errorMessage
      ? {
        errorMessage: installation.errorMessage,
        errorMessageUserFacing: installation.errorMessageUserFacing === true,
      }
      : {}),
    ...(installation.boundPodId ? { boundPodId: String(installation.boundPodId) } : {}),
    ...(installation.claimedAt ? { claimedAt: installation.claimedAt } : {}),
    ...(installation.updatedAt ? { updatedAt: installation.updatedAt } : {}),
    components,
  };
};

// A Connection the caller may grant from: the mint requires the connection's
// owner, so only the caller's own rows are offered. `connectionId` is the key
// the mint takes; owner/repo are the card's evidence of what the grant acts on.
//
// A hosted entry can hold several of the caller's rows, an OAuth sign-in and
// operator keys bound per agent (TASK-330), so a hosted row also carries what
// tells them apart: when it was connected, and for a key the agent (bot user
// id) it is bound to.
const publicConnection = (integration: any) => ({
  connectionId: String(integration.installationId || integration._id || ''),
  owner: String(integration.config?.owner || ''),
  repo: String(integration.config?.repo || ''),
  ...(integration.type === 'hosted-mcp' ? {
    ...(integration.createdAt ? { connectedAt: new Date(integration.createdAt).toISOString() } : {}),
    ...(integration.config?.agentId ? { agentId: String(integration.config.agentId) } : {}),
    // TASK-782: only a probe that read everything and found nothing says so.
    ...(integration.config?.reach?.projects === 0 ? { reach: 'none' } : {}),
  } : {}),
});

/**
 * Option A is two lists (tools plan): the Tools page draws these rows,
 * the Connectors page skips them by `list`. A tool row carries what its Add
 * form needs — the allow-list projected from the broker's definitions, the
 * broker it names, and the caller's own Connections — and never a credential.
 *
 * A hosted-mcp row also carries the connect descriptor (`connectionType` and
 * `entryId`), which is what lets the page offer Connect at all: the start route
 * is per ENTRY (`/api/integrations/connect/hosted-mcp/:entryId/start`, §4), and
 * the page has no other way to learn an entry id — an Installable id is the
 * entry id by construction, but reading that as a URL would be a second,
 * unwitnessed spelling of the same fact. `credentialMode` rides beside them
 * for the same reason: which connect route the page calls is the entry's fact.
 */
const toolEntriesFor = async (userId: string): Promise<{ entries: unknown[]; hiddenConnections: unknown[] }> => {
  const metas = toolInstallableMetas();
  const catalogueRows = (await Installable.find({
    source: 'builtin',
    status: 'active',
    'components.type': 'mcp-server',
  }).lean() as any[]).filter((row) => mcpComponentOf(row));
  const allRows = catalogueRows.filter((row) => metas[row.installableId]);
  const isHidden = (row: any): boolean => {
    const meta = metas[row.installableId];
    if (meta.connectionType !== 'hosted-mcp') return false;
    const entry = findHostedMcpEntry(HOSTED_MCP_ENTRIES, meta.entryId || '');
    return isHostedMcpEntryHidden(meta.entryId, process.env, userId) || !entry || !isHostedMcpClientConfigured(entry);
  };
  const rows = allRows.filter((row) => !isHidden(row));
  // A person connects their own repository at /github-app/repositories, which
  // reads their hosted GitHub sign-in, so it needs that entry offered to them.
  // Both GitHub rows carry it: a member with no connection sees only the hosted one.
  const repositoryConnect = isGithubAppConfigured('connect')
    && rows.some((row) => metas[row.installableId].entryId === GITHUB_MCP_ENTRY_ID);
  // Every hosted connection of theirs without a tile, asked that way round: an
  // entry can be hidden, or its code can be gone while rows naming it live on
  // (`connectionRemovalService`), and both still have to be seen to be removed.
  const shownEntryIds = rows.map((row) => metas[row.installableId].entryId).filter(Boolean);
  const hiddenIntegrations = await Integration.find({
    type: 'hosted-mcp', createdBy: userId, 'config.entryId': { $nin: shownEntryIds },
  }).lean() as any[];
  const connectionTypes = Array.from(new Set(rows.map((row) => metas[row.installableId].connectionType)));
  const connections = connectionTypes.length ? await Integration.find({
    type: { $in: connectionTypes },
    createdBy: userId,
    status: 'connected',
    revokedAt: null,
  }).lean() as any[] : [];
  return { hiddenConnections: hiddenIntegrations.map((integration) => ({
    connectionId: String(integration._id),
    entryId: String(integration.config?.entryId || ''),
    // A hosted entry's Installable id is its entry id (buildHostedMcpToolInstallable).
    label: catalogueRows.find((row) => row.installableId === integration.config?.entryId)?.name
      || integration.config?.entryId || '',
    status: String(integration.status || ''),
    // The entry's page while there is an entry, else the copy the connect step left.
    revokePage: findHostedMcpEntry(HOSTED_MCP_ENTRIES, String(integration.config?.entryId || ''))?.revoke?.page
      || integration.config?.revokePage || null,
  })), entries: rows.map((row) => {
    const meta = metas[row.installableId];
    const component = mcpComponentOf(row);
    const hostedEntry = meta.connectionType === 'hosted-mcp'
      ? findHostedMcpEntry(HOSTED_MCP_ENTRIES, meta.entryId || '') || null
      : undefined;
    const readiness = meta.readiness();
    return {
      installableId: row.installableId,
      list: 'tools',
      label: row.name || row.installableId,
      description: row.description || '',
      ...(hostedEntry?.connectNotice ? { connectNotice: hostedEntry.connectNotice } : {}),
      ...(hostedEntry?.accessPage ? { accessPage: hostedEntry.accessPage } : {}),
      ...(hostedEntry?.revoke?.page ? { revokePage: hostedEntry.revoke.page } : {}),
      // How a person connects: absent means the OAuth start route; an
      // operator-key entry takes a pasted key per agent at its own route, and
      // its start route answers 404, so the page must know before it offers.
      ...(hostedEntry?.credentialMode === 'operator_key' ? { credentialMode: 'operator_key' } : {}),
      connectionType: meta.connectionType,
      ...(meta.entryId ? { entryId: meta.entryId } : {}),
      ...(repositoryConnect && (meta.connectionType === 'github-app' || meta.entryId === GITHUB_MCP_ENTRY_ID)
        ? { repositoryConnect: true } : {}),
      available: readiness.available,
      ...(readiness.available ? {} : { unavailableReason: readiness.reason }),
      broker: { id: String(component?.name || '') },
      tools: projectTools(component, hostedEntry),
      connections: connections
        // Two vendors' rows share one connection type, so an entry-scoped meta
        // matches its own rows only: without the entryId half, a person
        // connected to one vendor would be offered as connected to the other.
        .filter((integration) => integration.type === meta.connectionType
          && (!meta.entryId || String(integration.config?.entryId || '') === meta.entryId))
        .map(publicConnection),
      installation: null,
      integration: null,
    };
  }) };
};

const catalogFor = async (userId: string): Promise<{ installables: unknown[]; hiddenToolConnections: unknown[] }> => {
  const installableIds = providerInstallableIds();
  const [installables, installations] = await Promise.all([
    Installable.find({
      installableId: { $in: installableIds },
      source: 'builtin',
      status: 'active',
    }).lean(),
    InstallableInstallation.find({
      installableId: { $in: installableIds },
      targetType: 'user',
      targetId: userId,
      status: { $ne: 'uninstalled' },
    }).lean(),
  ]);
  const installableById = new Map(
    (installables as any[]).map((installable) => [installable.installableId, installable]),
  );
  const installationById = new Map(
    (installations as any[]).map((installation) => [installation.installableId, installation]),
  );
  const installationIds = (installations as any[]).map((installation) => String(installation._id));
  const integrations = installationIds.length
    ? await Integration.find({ installationId: { $in: installationIds } }).lean()
    : [];
  const integrationByInstallationId = new Map(
    (integrations as any[]).map((integration) => [integration.installationId, integration]),
  );

  const tools = await toolEntriesFor(userId);
  return {
    hiddenToolConnections: tools.hiddenConnections,
    installables: [...installableIds.map((installableId) => {
      const installable = installableById.get(installableId);
      const installation = installationById.get(installableId);
      const readiness = providerReadiness(installableId) || { available: true };
      return {
        installableId,
        list: 'channels',
        // The row's name comes from the roster when there is one, and from the
        // manifest's own catalog block when there is not. Falling back to the
        // raw id is what put a lowercase `discord` on the page.
        label: installable?.name || providerLabel(installableId),
        description: installable?.description || '',
        available: readiness.available,
        offered: offeredByRoster(installable),
        ...(readiness.reason ? { unavailableReason: readiness.reason } : {}),
        installation: publicInstallation(installation),
        integration: installation
          ? publicIntegration(integrationByInstallationId.get(String(installation._id)) || null)
          : null,
      };
    }), ...tools.entries],
  };
};

module.exports = { catalogFor, providerReadiness, providerOffered, publicIntegration };

export {};
