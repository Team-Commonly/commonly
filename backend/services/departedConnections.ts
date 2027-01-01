import { Types } from 'mongoose';
import type { IntegrationType } from '../models/Integration';
import type { EndedAction } from './systemActionLineService';
import AccountDeletion, { type IConnectionToAnnounce } from '../models/AccountDeletion';
import App from '../models/App';
import AppInstallation from '../models/AppInstallation';
import ConnectorSecret from '../models/ConnectorSecret';
import Pod from '../models/Pod';
import PodInvite from '../models/PodInvite';
import RoomGrant from '../models/RoomGrant';
import User from '../models/User';
import { findHostedMcpEntry, HOSTED_MCP_ENTRIES } from '../integrations/hostedMcp/entries';
import { escapeHtml } from '../utils/escape';
import { clearProviderKey, findProviderKeysOfOwner } from '../repositories/agentProviderKeyRepository';
import { findGithubGigBindingsOf, removeGithubGigBinding } from '../repositories/githubGigBindingRepository';
import {
  announceLater, nobodyElseInstalled, removeTheirSettings, removeUnrecordedSettings, rowsWithTheirSettings,
  rowsWithUnrecordedSettings,
} from './departedAgentSettings';
import { LATE_WRITE_MS } from './personRecordRetention';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Integration = require('../models/Integration');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DiscordIntegration = require('../models/DiscordIntegration');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const InstallableInstallation = require('../models/InstallableInstallation');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { removeConnection, removeGithubAppRepositoryConnection } = require('./connectionRemovalService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { revokeConnectionGrants, SYSTEM_REVOKER } = require('./roomGrantService');

/**
 * What ends when a person deletes their account: every connection they made,
 * every token they saved or made on someone else's connector, every provider
 * key they saved, the keys they put in an agent's settings, the tokens they
 * made for agents and apps, the webhook of an app they own, and their invite
 * links, in pods that stay too. The account deletion sweep runs this each
 * round until nothing is left, so every step can be repeated.
 */

interface OwnedConnection {
  _id: Types.ObjectId;
  type: IntegrationType;
  createdBy: unknown;
  installationId?: string;
  config?: { installationId?: string };
}

/** False when the row had another owner by then: it's left as it is. */
type EndAccess = (connection: OwnedConnection, userId: string) => Promise<boolean>;
type DeleteRow = (connection: OwnedConnection, userId: string) => Promise<void>;
interface ConnectionRemoval {
  label: string;
  /** Ends what the connection can do. The row stays, so a failure after it is retried. */
  endAccess: EndAccess;
  /** Deletes the row, scoped to this owner. */
  deleteRow: DeleteRow;
}

const ownRow = (connection: OwnedConnection, userId: string) => ({ _id: connection._id, createdBy: userId });

// Chat and feed connections. Turned off first, so nothing more is relayed or
// fetched, then the grants, then the stored secrets. The secrets go by the
// connection's id, whichever kinds it holds. A secret written after this by a
// request already under way is taken by the orphaned-secret sweep.
const endChannelAccess: EndAccess = async (connection, userId) => {
  const mine = await Integration.updateOne(ownRow(connection, userId), {
    $set: { isActive: false, status: 'disconnected', revokedAt: new Date() },
    $unset: {
      'config.connectCode': 1,
      'config.connectCodeExpiresAt': 1,
      'config.botToken': 1,
      'config.signingSecret': 1,
      'config.secretToken': 1,
      'config.webhookUrl': 1,
      'config.accessToken': 1,
      'config.refreshToken': 1,
      'config.pendingBind': 1,
      ingestTokens: 1,
    },
  });
  // Someone took it over since it was read: the grants and secrets are theirs.
  if (mine.matchedCount === 0) return false;
  await revokeConnectionGrants({ connection, revokedBy: SYSTEM_REVOKER });
  await ConnectorSecret.deleteMany({ integrationId: connection._id });
  return true;
};

const deleteChannelRow: DeleteRow = async (connection, userId) => {
  // The install behind a marketplace connector ends with it; left active, it
  // would be reported as a connector whose channel went missing.
  if (connection.installationId && Types.ObjectId.isValid(connection.installationId)) {
    await InstallableInstallation.updateOne(
      { _id: connection.installationId, installedBy: userId, status: { $ne: 'uninstalled' } },
      { $set: { status: 'uninstalled', errorMessage: null } },
    );
  }
  await Integration.deleteOne(ownRow(connection, userId));
};

interface GithubRow { installationId?: string; config?: { installationId?: string; owner?: string; repo?: string } }
type GigBinding = Awaited<ReturnType<typeof findGithubGigBindingsOf>>[number];

const appInstallationOf = (row: { installationId?: string; config?: { installationId?: string } }): string => (
  String(row.installationId || row.config?.installationId || '')
);
const isRepoOf = (row: GithubRow, binding: GigBinding): boolean => (
  `${row.config?.owner}/${row.config?.repo}`.toLowerCase() === `${binding.owner}/${binding.repo}`.toLowerCase()
);

/**
 * GitHub activity posted into a pod through a connection of theirs, or bound
 * by them. One another person's live connection carries as well isn't here: it
 * runs on theirs. A binding doesn't say which connection it was made through,
 * so one somebody else made counts as carried by any other person's connection
 * on the same installation, and one of theirs only by a connection to its
 * repository.
 */
const gigBindingsThatGo = async (
  userId: string, of: { installationIds: string[]; createdBy?: string },
): Promise<GigBinding[]> => {
  const found = await findGithubGigBindingsOf(of);
  if (!found.length) return [];
  const others = await Integration.find({
    type: 'github-app', isActive: { $ne: false }, status: 'connected', revokedAt: null, createdBy: { $ne: userId },
  }).select('installationId config.installationId config.owner config.repo').lean() as GithubRow[];
  return found.filter((binding) => !others.some((row) => appInstallationOf(row) === binding.installationId
    && (String(binding.createdBy) !== userId || !row.config?.repo || isRepoOf(row, binding))));
};

const endGigBindings = async (userId: string, of: { installationIds: string[]; createdBy?: string }): Promise<void> => {
  for (const { installationId, owner, repo } of await gigBindingsThatGo(userId, of)) {
    // eslint-disable-next-line no-await-in-loop
    await removeGithubGigBinding({ installationId, owner, repo });
  }
};

const channel = (label: string): ConnectionRemoval => ({
  label, endAccess: endChannelAccess, deleteRow: deleteChannelRow,
});

/**
 * One entry per connection type. The Record makes a new type a compile error
 * here, and accountDeletionConnections.test.js checks it against the model.
 */
export const CONNECTION_REMOVALS: Record<IntegrationType, ConnectionRemoval> = {
  discord: {
    ...channel('Discord'),
    deleteRow: async (connection, userId) => {
      await DiscordIntegration.deleteOne({ integrationId: connection._id });
      await deleteChannelRow(connection, userId);
    },
  },
  telegram: channel('Telegram'),
  slack: channel('Slack'),
  messenger: channel('Messenger'),
  groupme: channel('GroupMe'),
  whatsapp: channel('WhatsApp'),
  x: channel('X'),
  instagram: channel('Instagram'),
  // F664: the owner's grants on the row end, then the row is deleted, both
  // scoped to this owner. A row someone else took over is left alone.
  'github-app': {
    label: 'GitHub',
    endAccess: async (connection, userId) => {
      await revokeConnectionGrants({ connection, revokedBy: SYSTEM_REVOKER, ownerId: userId });
      const installationId = appInstallationOf(connection);
      await endGigBindings(userId, { installationIds: installationId ? [installationId] : [] });
      return true;
    },
    deleteRow: async (connection) => {
      await removeGithubAppRepositoryConnection({
        connection, removedBy: SYSTEM_REVOKER, revokeGrants: revokeConnectionGrants,
      });
    },
  },
  // Grants, then the token is revoked at the vendor, then the stored material
  // and the row go, in the order a person's own removal runs. It can't be split:
  // the removal deletes the row itself.
  'hosted-mcp': {
    label: 'A connected tool',
    endAccess: async (connection) => {
      await revokeConnectionGrants({ connection, revokedBy: SYSTEM_REVOKER });
      return true;
    },
    deleteRow: async (connection) => {
      const result = await removeConnection({
        connection, removedBy: SYSTEM_REVOKER, revokeGrants: revokeConnectionGrants,
      });
      if (!result.removed) throw Object.assign(new Error('removal did not finish'), { name: String(result.code) });
    },
  },
};

const labelOf = ({ type, entryId }: IConnectionToAnnounce): string => (
  (entryId && findHostedMcpEntry(HOSTED_MCP_ENTRIES, entryId)?.title)
    || CONNECTION_REMOVALS[type as IntegrationType]?.label || 'A connection'
);

const ON = { isActive: { $ne: false }, status: 'connected' };
const ANNOUNCE_FIELDS = 'type podId config.entryId config.gates config.globalAgentAccess config.agentAccessEnabled'
  + ' installationId config.installationId config.owner config.repo';
interface AnnounceRow {
  _id: Types.ObjectId;
  type: IntegrationType;
  podId?: unknown;
  isActive?: boolean;
  status?: string;
  installationId?: string;
  config?: {
    installationId?: string;
    owner?: string;
    repo?: string;
    entryId?: string;
    globalAgentAccess?: boolean;
    agentAccessEnabled?: boolean;
    gates?: Record<string, { enabled?: boolean }>;
  };
}

const theirBotId = (userId: string) => ({ type: 'groupme', createdBy: { $ne: userId }, 'config.botIdSuppliedBy': userId });
const theirIngestTokens = (userId: string) => ({ createdBy: { $ne: userId }, 'ingestTokens.createdBy': userId });

const toAnnounce = (row: AnnounceRow, grantedPodIds: string[] = []): IConnectionToAnnounce => {
  const gated = Object.entries(row.config?.gates || {})
    .filter(([, gate]) => gate?.enabled).map(([podId]) => podId);
  const podIds = [...new Set([...(row.podId ? [String(row.podId)] : []), ...gated, ...grantedPodIds])]
    .filter((podId) => Types.ObjectId.isValid(podId));
  return {
    connectionId: String(row._id),
    type: row.type,
    ...(row.type === 'hosted-mcp' && row.config?.entryId ? { entryId: row.config.entryId } : {}),
    podIds,
    ...(row.config?.globalAgentAccess ? { siteWide: true } : {}),
  };
};

/**
 * The connections that are on right now and will end with this account, with
 * the pods each one reaches: its own pod, each pod it's switched on for, and
 * each pod a live grant takes it into, which is the only way for a connected
 * tool, and for GitHub besides a repository posting its activity into one.
 * Someone else's connector with a token, a bot id or ingest tokens of theirs on
 * it is listed with what was theirs, even when it's off, with no pods then,
 * because its owner is told. Both writers of the deletion receipt save this in
 * it before anything ends. A failed read throws, so no receipt is written and
 * the deletion is tried again.
 */
export const connectionsToAnnounceFor = async (userId: string): Promise<IConnectionToAnnounce[]> => {
  const rows = await Integration.find({ ...ON, createdBy: userId }).select(ANNOUNCE_FIELDS).lean() as AnnounceRow[];
  const grants = await RoomGrant.find({
    ownerId: userId, 'target.kind': 'pod', revokedAt: null, expiresAt: { $gt: new Date() },
  }).select('connectionId connectionRowId target').lean();
  const granted = new Map<string, string[]>();
  for (const grant of grants) {
    const connectionId = String(grant.connectionRowId || grant.connectionId);
    granted.set(connectionId, [...(granted.get(connectionId) || []), grant.target.id]);
  }
  const github = rows.filter((row) => row.type === 'github-app' && appInstallationOf(row));
  const bindings = github.length ? await gigBindingsThatGo(userId, { installationIds: github.map(appInstallationOf) }) : [];
  for (const binding of bindings) {
    const onIt = github.filter((row) => appInstallationOf(row) === binding.installationId);
    const connectionId = String((onIt.find((row) => isRepoOf(row, binding)) || onIt[0])._id);
    granted.set(connectionId, [...(granted.get(connectionId) || []), String(binding.podId)]);
  }

  const tokens = await ConnectorSecret.find({ suppliedBy: userId }).select('integrationId').lean() as SuppliedToken[];
  const ingest = await Integration.find(theirIngestTokens(userId)).select('_id').lean() as Array<{ _id: Types.ObjectId }>;
  const ingestIds = new Set(ingest.map((row) => String(row._id)));
  const bots = await Integration.find(theirBotId(userId)).select('_id').lean() as Array<{ _id: Types.ObjectId }>;
  const botIds = new Set(bots.map((row) => String(row._id)));
  const lent = tokens.length || ingest.length || bots.length ? await Integration.find({
    _id: { $in: [...tokens.map((token) => token.integrationId), ...ingest.map((row) => row._id), ...bots.map((row) => row._id)] },
    createdBy: { $ne: userId },
  }).select(`${ANNOUNCE_FIELDS} isActive status`).lean() as AnnounceRow[] : [];

  const lentEntries = lent.map((row): IConnectionToAnnounce => {
    const id = String(row._id);
    const on = row.isActive !== false && row.status === 'connected';
    const secretIds = tokens.filter((token) => String(token.integrationId) === id).map((token) => String(token._id));
    const ingestTokens = ingestIds.has(id);
    const botId = botIds.has(id);
    const { siteWide, podIds, ...entry } = toAnnounce(row);
    return {
      ...entry,
      podIds: on ? podIds : [],
      // A site-wide feed runs on the saved token, not on ingest tokens.
      ...(siteWide && on && secretIds.length ? { siteWide } : {}),
      ...(secretIds.length ? { secretIds } : {}),
      // GroupMe uses the token only to let agents read, so with that off
      // nothing changes in the pod.
      ...(secretIds.length && row.type === 'groupme' && !row.config?.agentAccessEnabled ? { tokenIdle: true } : {}),
      ...(botId ? { botId } : {}),
      ...(ingestTokens ? { ingestTokens } : {}),
    };
  });
  return [...rows.map((row) => toAnnounce(row, granted.get(String(row._id)))), ...lentEntries];
};

interface Admin { _id: unknown; email?: string }

const currentAdmins = (): Promise<Admin[]> => User.find({
  role: 'admin', isBot: { $ne: true }, accountDeletionRequestedAt: { $exists: false },
}).select('email').lean() as unknown as Promise<Admin[]>;

/** `because` finishes "which account"; `except` was told already. */
const tellAdmins = async (admins: Admin[], label: string, because: string, except?: string): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { sendEmail } = require('./emailService');
  const subject = `The site-wide ${label} feed is no longer connected`;
  const line = `The site-wide ${label} feed has stopped, because the account ${because} was deleted. `
    + `An admin can connect ${label} again in the admin settings.`;
  for (const admin of admins) {
    if (!admin.email || String(admin._id) === except) continue; // eslint-disable-line no-continue
    try {
      // eslint-disable-next-line no-await-in-loop
      await sendEmail({ to: admin.email, subject, textBody: line, htmlBody: `<p>${line}</p>` });
    } catch (error) {
      // Told once, best effort: a mail server that is down or not set up must
      // not keep the connection's row.
      console.warn('[account-deletion] an admin was not emailed that the %s feed ended: %s',
        label, (error as Error)?.name || 'Error');
    }
  }
};

// Past this an email that keeps failing is given up, so an address the mail
// server refuses isn't tried every minute for good.
const OWNER_EMAIL_TRY_MS = 3 * 24 * 60 * 60 * 1000;

interface Ended {
  action: EndedAction;
  label: string;
  /** Nothing changed in the pod, so only the connector's owner is told. */
  ownerOnly?: boolean;
}

/** What the connector's owner is told, for each thing on it that was someone else's. */
const OWNER_MAIL: Partial<Record<EndedAction, { subject: (label: string) => string; line: (label: string) => string }>> = {
  'chat-token-ended': {
    subject: (label) => `Your ${label} connector needs a new access token`,
    line: (label) => `The access token on your ${label} connector was removed, because the account that saved it was deleted. `
      + `The connector stays, but agents can't read the ${label} group until a new token is saved and agent access is turned on again.`,
  },
  'feed-token-ended': {
    subject: (label) => `Your ${label} feed needs a new access token`,
    line: (label) => `The access token on your ${label} connector was removed, because the account that saved it was deleted. `
      + 'The connector stays, but it fetches nothing until a new token is saved. Agent access is off until it is turned on again.',
  },
  'bot-id-ended': {
    subject: (label) => `Your ${label} connector needs a new bot ID`,
    line: (label) => `The bot ID on your ${label} connector was removed, because the account that entered it was deleted. `
      + `Until a new one is entered, the connector can't answer commands in the ${label} group, and agents can't read the group.`,
  },
  'ingest-token-ended': {
    subject: (label) => `Ingest tokens on your ${label} connector stopped working`,
    line: (label) => `One or more ingest tokens on your ${label} connector no longer work, because the account that made them `
      + 'was deleted. Messages from any app that used one of them no longer arrive. A new ingest token has to be made for '
      + 'that app before they do. Other ingest tokens on the connector still work.',
  },
};

/** Marks who is about to be emailed. False when an earlier round already did. */
const markTold = async (
  userId: string, connectionId: string, mark: 'ownerToldAt' | 'adminsToldAt',
): Promise<boolean> => {
  const marked = await AccountDeletion.updateOne(
    { _id: userId, connectionsToAnnounce: { $elemMatch: { connectionId, [mark]: null } } },
    { $set: { [`connectionsToAnnounce.$.${mark}`]: new Date() } },
  );
  return marked.modifiedCount > 0;
};

/**
 * One email to somebody who stays about what stopped. It's marked as told
 * before it goes out, so a round that stops right after sending doesn't send it
 * again. A send that fails clears the mark and throws, and a later round tries
 * again. Gives back who they are, when it's a person who can be told.
 */
const tellPerson = async (
  entry: IConnectionToAnnounce, personId: Types.ObjectId | string, mail: { subject: string; lines: string[] }, userId: string, since: Date,
): Promise<string | undefined> => {
  const owner = await User.findOne({
    _id: personId, isBot: { $ne: true }, accountDeletionRequestedAt: { $exists: false },
  }).select('email').lean() as { _id: unknown; email?: string } | null;
  if (!owner || !owner.email) return undefined;
  const ownerId = String(owner._id);
  if (entry.ownerToldAt) return ownerId;
  if (!await markTold(userId, entry.connectionId, 'ownerToldAt')) return ownerId;
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('./emailService').sendEmail({
      to: owner.email,
      subject: mail.subject,
      textBody: mail.lines.join('\n\n'),
      htmlBody: mail.lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(''),
    });
  } catch (error) {
    const { code, name } = error as { code?: string; name?: string };
    if (code === 'EMAIL_NOT_CONFIGURED' || since.getTime() < Date.now() - OWNER_EMAIL_TRY_MS) {
      console.warn('[account-deletion] somebody was not emailed what ended (%s): %s', entry.type, name || 'Error');
      return ownerId;
    }
    await AccountDeletion.updateOne(
      { _id: userId, 'connectionsToAnnounce.connectionId': entry.connectionId },
      { $unset: { 'connectionsToAnnounce.$.ownerToldAt': 1 } },
    );
    throw Object.assign(new Error('the owner was not emailed'), { name: 'OwnerNotEmailed' });
  }
  return ownerId;
};

/** The connector's owner, about everything on it that stopped. */
const tellOwner = async (
  entry: IConnectionToAnnounce, ended: Ended[], userId: string, since: Date,
): Promise<string | undefined> => {
  const parts = ended.flatMap(({ action }) => OWNER_MAIL[action] || []);
  if (!parts.length) return undefined;
  const row = await Integration.findById(entry.connectionId).select('createdBy').lean() as { createdBy?: Types.ObjectId } | null;
  if (!row?.createdBy) return undefined;
  const label = labelOf(entry);
  return tellPerson(entry, row.createdBy, {
    subject: parts.length === 1 ? parts[0].subject(label) : `Some of what your ${label} connector used stopped working`,
    lines: parts.map(({ line }) => line(label)),
  }, userId, since);
};

const agentLabel = async (rowId: string): Promise<string> => {
  const row = await AgentInstallation.findById(rowId).select('displayName agentName').lean() as
    { displayName?: string; agentName?: string } | null;
  return row?.displayName || row?.agentName || 'An agent';
};

/**
 * Someone who stays, whose key went with a tool that also held the departed
 * person's. An agent has its settings in each pod, so the pod is named, to
 * somebody who is still in it.
 */
const tellToolHolder = async (entry: IConnectionToAnnounce, userId: string, since: Date): Promise<void> => {
  const [rowId, personId] = entry.connectionId.split(':');
  const label = await agentLabel(rowId);
  const row = await AgentInstallation.findById(rowId).select('podId').lean() as { podId?: Types.ObjectId } | null;
  const pod = row?.podId ? await Pod.findOne({ _id: row.podId, members: personId }).select('name').lean() : null;
  const where = pod?.name ? `${label} in the pod ${pod.name}` : label;
  await tellPerson(entry, personId, {
    subject: `Something you had a key in was removed from ${label.replace(/[\r\n]+/g, ' ')}`,
    lines: [`A tool or other setting on the agent ${where} was removed, because someone else who had a key in it left and their account was deleted. `
      + 'You had added a key to it too. You can add it again with your own key in the agent\'s settings.'],
  }, userId, since);
};

const appName = async (installId: string): Promise<string> => {
  const install = await AppInstallation.findById(installId).select('appId').lean();
  const app = install && await App.findById(install.appId).select('name').lean();
  return app?.name || 'An app';
};

/**
 * What to say about it, or nothing when it didn't end: someone else may have
 * taken the connection over, or replaced the token, meanwhile.
 */
const whatEnded = async (entry: IConnectionToAnnounce, userId: string): Promise<Ended[]> => {
  if (entry.type === 'pod-invite') return [{ action: 'invite-links-ended', label: 'Invite links' }];
  if (entry.type === 'app-install') return [{ action: 'app-install-ended', label: await appName(entry.connectionId) }];
  if (entry.type === 'agent-settings') {
    const label = await agentLabel(entry.connectionId);
    // One with a webhook now gets its events, whoever's the earlier one was.
    const hasWebhook = await AgentInstallation.exists({
      _id: entry.connectionId, 'config.runtime.webhookUrl': { $type: 'string', $ne: '' },
    });
    return (entry.settings || []).filter((what) => what !== 'webhook' || !hasWebhook).map((what) => ({
      action: what === 'webhook' ? 'agent-webhook-ended' as const : 'agent-keys-ended' as const, label,
    }));
  }
  const label = labelOf(entry);
  const row = await Integration.findById(entry.connectionId)
    .select('createdBy config.botId config.accessTokenRef config.feedAccessTokenRef').lean() as
    { createdBy?: unknown; config?: { botId?: string; accessTokenRef?: string; feedAccessTokenRef?: string } } | null;
  if (!entry.secretIds && !entry.botId && !entry.ingestTokens) {
    return !row || String(row.createdBy) === userId ? [{ action: 'connection-ended', label }] : [];
  }
  if (!row) return [];
  // The connector stays, so each part of it that was theirs is named. One with
  // an access token now runs on somebody else's.
  const groupme = entry.type === 'groupme';
  const hasToken = groupme ? row.config?.accessTokenRef : row.config?.feedAccessTokenRef;
  return [
    ...(entry.secretIds && !hasToken ? [{
      action: groupme ? 'chat-token-ended' as const : 'feed-token-ended' as const, label, ownerOnly: Boolean(entry.tokenIdle),
    }] : []),
    ...(entry.botId && !row.config?.botId ? [{ action: 'bot-id-ended' as const, label }] : []),
    ...(entry.ingestTokens ? [{ action: 'ingest-token-ended' as const, label }] : []),
  ];
};

/**
 * The pods that stay get one line for each thing that ended, and the site's
 * admins one email when it was a site-wide feed, marked before it goes out so
 * it's never sent twice. The owner of a connector that
 * had something of theirs on it gets one too, and not the admins' one as well.
 * It works from the saved list, so it doesn't matter whether the row is still
 * there. An entry comes off once everyone was told; a round that stops before
 * that runs it again, and a line already in the pod isn't repeated.
 */
const announceEnded = async (entry: IConnectionToAnnounce, userId: string, since: Date): Promise<void> => {
  const { connectionId } = entry;
  if (entry.type === 'agent-tool') {
    await tellToolHolder(entry, userId, since);
    await AccountDeletion.updateOne({ _id: userId }, { $pull: { connectionsToAnnounce: { connectionId } } });
    return;
  }
  const ended = await whatEnded(entry, userId);
  const forPods = ended.filter(({ ownerOnly }) => !ownerOnly);
  // A line that can't be posted is tried again, and holds up no email.
  let unposted: unknown;
  for (const podId of forPods.length ? entry.podIds : []) {
    // eslint-disable-next-line no-await-in-loop
    if (!await Pod.exists({ _id: podId })) continue; // eslint-disable-line no-continue
    for (const { action, label } of forPods) {
      try {
        // eslint-disable-next-line no-await-in-loop, global-require, @typescript-eslint/no-require-imports
        await require('./systemActionLineService').emitConnectionEndedLine({
          podId, userId, label, connectionId, action,
        });
      } catch (error) {
        unposted = error;
      }
    }
  }
  // The owner's email can be retried, so it goes before the admins' one.
  const toldOwner = await tellOwner(entry, ended, userId, since);
  const feedEnded = entry.siteWide
    && ended.find(({ action }) => action === 'connection-ended' || action === 'feed-token-ended');
  if (feedEnded && !entry.adminsToldAt) {
    // Looked up before the mark: a lookup that fails is tried again.
    const admins = await currentAdmins();
    if (await markTold(userId, connectionId, 'adminsToldAt')) {
      await tellAdmins(admins, labelOf(entry), feedEnded.action === 'connection-ended'
        ? `that connected ${labelOf(entry)}` : 'that saved its access token', toldOwner);
    }
  }
  if (unposted) throw unposted;
  await AccountDeletion.updateOne({ _id: userId }, { $pull: { connectionsToAnnounce: { connectionId } } });
};

interface SuppliedToken { _id: Types.ObjectId; integrationId: Types.ObjectId }

const ACCESS_REFS = ['config.accessTokenRef', 'config.feedAccessTokenRef'];

/**
 * Lets go of a deleted token on the connector it was saved on. With its access
 * token gone, agents lose access through it. Only while the connector still
 * points at that token, so one its maker saved meanwhile keeps working.
 */
const dropTokenRef = async (integrationId: unknown, secretId: string): Promise<void> => {
  for (const path of ACCESS_REFS) {
    // eslint-disable-next-line no-await-in-loop
    await Integration.updateOne({ _id: integrationId, [path]: secretId },
      { $unset: { [path]: 1 }, $set: { 'config.agentAccessEnabled': false } });
  }
  await Integration.updateOne({ _id: integrationId, 'config.feedRefreshTokenRef': secretId },
    { $unset: { 'config.feedRefreshTokenRef': 1 } });
};

/**
 * A token they saved on someone else's connector, which stays its maker's.
 * Deleted only while it's still theirs, so one saved over it meanwhile stays.
 */
const removeSuppliedToken = async (token: SuppliedToken, userId: string): Promise<void> => {
  const removed = await ConnectorSecret.deleteOne({ _id: token._id, suppliedBy: userId });
  if (removed.deletedCount) await dropTokenRef(token.integrationId, String(token._id));
};

/** A round that stopped between the two halves above left the connector pointing at a token that's gone. */
const dropGoneTokenRefs = async (entry: IConnectionToAnnounce): Promise<void> => {
  for (const secretId of entry.secretIds || []) {
    // eslint-disable-next-line no-await-in-loop
    if (!await ConnectorSecret.exists({ _id: secretId })) await dropTokenRef(entry.connectionId, secretId);
  }
};

/**
 * The ingest tokens they made on someone else's connector. Only those go: the
 * connector and its other tokens stay as they are.
 */
const removeIngestTokens = async (integrationId: Types.ObjectId, userId: string): Promise<void> => {
  await Integration.updateOne({ _id: integrationId, ...theirIngestTokens(userId) },
    { $pull: { ingestTokens: { createdBy: userId } } }, { timestamps: false });
};

/** The bot id they entered on someone else's GroupMe connector. It waits for a new one, still its maker's. */
const removeBotId = async (integrationId: Types.ObjectId, userId: string): Promise<void> => {
  const theirs = { _id: integrationId, ...theirBotId(userId) };
  const $unset = { 'config.botId': 1, 'config.botIdSuppliedBy': 1 };
  await Integration.updateOne({ ...theirs, status: 'connected' }, { $set: { status: 'pending' }, $unset });
  await Integration.updateOne(theirs, { $unset });
};

/** Their links into pods. Each pod that had a working one is told once. */
const endPodInvites = async (userId: string): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { usableInviteFilter } = require('./podInviteRedemption');
  const podIds = await PodInvite.distinct('podId', { createdBy: userId, ...usableInviteFilter(new Date()) });
  for (const podId of podIds) {
    // eslint-disable-next-line no-await-in-loop
    await announceLater(userId, { connectionId: String(podId), type: 'pod-invite', podIds: [String(podId)] });
  }
  await PodInvite.updateMany({ createdBy: userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
};

/** The apps they installed. Each pod that had a working one is told once for each app. */
const endAppInstalls = async (userId: string): Promise<void> => {
  const installs = await AppInstallation.find({
    createdBy: userId, status: 'active', targetType: 'pod', $or: [{ tokenExpiresAt: null }, { tokenExpiresAt: { $gt: new Date() } }],
  }).select('targetId').lean();
  for (const { _id, targetId } of installs) {
    // eslint-disable-next-line no-await-in-loop
    await announceLater(userId, { connectionId: String(_id), type: 'app-install', podIds: [String(targetId)] });
  }
  await AppInstallation.updateMany({ createdBy: userId, status: 'active' }, { $set: { status: 'revoked' } });
};

/**
 * Everything ends first, then the pods are told. Every row gets its attempt
 * even when an earlier one failed. One that can't finish makes this throw once
 * all have been tried, so the next round retries. A connection made after the
 * receipt, by a request already under way, ends with no line.
 *
 * Only a receipt written since this pass existed (connectionsDue) covers every
 * type. Older ones keep to the two types they always covered, with no line.
 */
export const removeOwnedConnections = async (userId: string): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId).select('createdAt connectionsDue agentsToClear').lean();
  const all = Boolean(receipt?.connectionsDue);
  const rows = await Integration.find({
    createdBy: userId, ...(all ? {} : { type: { $in: ['hosted-mcp', 'github-app'] } }),
  }) as OwnedConnection[];
  const unfinished: string[] = [];
  // Connections whose access hasn't ended yet. Their pods are told later.
  const stillOn = new Set<string>();
  const attempt = async (id: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error) {
      unfinished.push(`${id}:${(error as Error)?.name || 'Error'}`);
    }
  };
  const attemptSettings = (rowId: Types.ObjectId, step: () => Promise<void>): Promise<void> => {
    const id = String(rowId);
    return attempt(id, async () => {
      stillOn.add(id);
      await step();
      stillOn.delete(id);
    });
  };
  for (const connection of rows) {
    const id = String(connection._id);
    // eslint-disable-next-line no-await-in-loop
    await attempt(id, async () => {
      stillOn.add(id);
      const removal = CONNECTION_REMOVALS[connection.type];
      if (!removal) throw Object.assign(new Error('no removal for this type'), { name: 'UnknownConnectionType' });
      const ended = !all || await removal.endAccess(connection, userId);
      stillOn.delete(id);
      if (ended) await removal.deleteRow(connection, userId);
    });
  }
  // One connector can hold several things of theirs. A step that fails leaves it
  // marked, and a later one that works doesn't take the mark off.
  const attemptLent = (id: string, step: () => Promise<void>): Promise<void> => {
    const failedBefore = stillOn.has(id);
    return attempt(id, async () => {
      stillOn.add(id);
      await step();
      if (!failedBefore) stillOn.delete(id);
    });
  };
  if (all) {
    const tokens = await ConnectorSecret.find({ suppliedBy: userId }).select('integrationId').lean() as SuppliedToken[];
    for (const token of tokens) {
      // eslint-disable-next-line no-await-in-loop
      await attemptLent(String(token.integrationId), () => removeSuppliedToken(token, userId));
    }
    const listed = await AccountDeletion.findById(userId).select('connectionsToAnnounce').lean();
    for (const entry of listed?.connectionsToAnnounce || []) {
      // eslint-disable-next-line no-await-in-loop
      if (entry.secretIds) await attemptLent(entry.connectionId, () => dropGoneTokenRefs(entry));
    }
    const ingest = await Integration.find(theirIngestTokens(userId)).select('_id').lean() as Array<{ _id: Types.ObjectId }>;
    for (const { _id } of ingest) {
      // eslint-disable-next-line no-await-in-loop
      await attemptLent(String(_id), () => removeIngestTokens(_id, userId));
    }
    const bots = await Integration.find(theirBotId(userId)).select('_id').lean() as Array<{ _id: Types.ObjectId }>;
    for (const { _id } of bots) {
      // eslint-disable-next-line no-await-in-loop
      await attemptLent(String(_id), () => removeBotId(_id, userId));
    }
    await attempt('github-activity', () => endGigBindings(userId, { installationIds: [], createdBy: userId }));
    await attempt('pod-invites', async () => {
      stillOn.add('pod-invite');
      await endPodInvites(userId);
      stillOn.delete('pod-invite');
    });
    await attempt('app-installs', async () => {
      stillOn.add('app-install');
      await endAppInstalls(userId);
      stillOn.delete('app-install');
    });
    // Theirs first, so a row holding both kinds is read again for the second.
    await attempt('agent-settings', async () => {
      stillOn.add('agent-settings');
      stillOn.add('agent-tool');
      const failedBefore = unfinished.length;
      for (const row of await rowsWithTheirSettings(userId)) {
        // eslint-disable-next-line no-await-in-loop
        await attemptSettings(row._id, () => removeTheirSettings(row, userId));
      }
      for (const row of await rowsWithUnrecordedSettings(userId, receipt?.agentsToClear)) {
        // eslint-disable-next-line no-await-in-loop
        await attemptSettings(row._id, () => removeUnrecordedSettings(row, userId));
      }
      stillOn.delete('agent-settings');
      stillOn.delete('agent-tool');
      // No request that could still copy a setting outlives a day.
      if (receipt?.agentsToClear && unfinished.length === failedBefore
        && Date.now() - receipt.createdAt.getTime() > LATE_WRITE_MS) {
        await AccountDeletion.updateOne({ _id: userId }, { $unset: { agentsToClear: 1 } });
      }
    });
    // Read now, because the steps above add to it.
    const told = await AccountDeletion.findById(userId).select('connectionsToAnnounce').lean();
    for (const entry of told?.connectionsToAnnounce || []) {
      if (stillOn.has(entry.connectionId.split(':')[0]) || stillOn.has(entry.type)) continue; // eslint-disable-line no-continue
      // eslint-disable-next-line no-await-in-loop
      await attempt(entry.connectionId, () => announceEnded(entry, userId, receipt?.createdAt || new Date()));
    }
    await AccountDeletion.updateOne({ _id: userId, connectionsToAnnounce: { $size: 0 } },
      { $unset: { connectionsToAnnounce: 1 } });
  }
  if (unfinished.length) throw new Error(`connections not removed yet: ${unfinished.join(', ')}`);
};

/** The binding is cleared before its secret, as on the owner's own remove. */
export const removeOwnedProviderKeys = async (userId: string): Promise<void> => {
  if (!await AccountDeletion.exists({ _id: userId, connectionsDue: true })) return;
  // The binding row stays with no key, as after the owner's own remove.
  for (const key of (await findProviderKeysOfOwner(userId)).filter((row) => row.secretRef)) {
    // eslint-disable-next-line no-await-in-loop
    const removed = await clearProviderKey({ agentUserId: key.agentUserId, ownerUserId: key.ownerUserId });
    // eslint-disable-next-line no-await-in-loop
    if (removed?.secretRef) await ConnectorSecret.deleteOne({ _id: removed.secretRef });
  }
};

/**
 * The user tokens they made for agents, which would sign in as the agent. A
 * token from before its maker was recorded counts as theirs when they own the
 * agent and nobody else ever installed it, and otherwise stays. An app
 * they own stays installed and listed, but its events no longer go to the
 * address they gave. The agents, the apps and other people's tokens stay.
 */
export const removeTokensTheyMade = async (userId: string): Promise<void> => {
  if (!await AccountDeletion.exists({ _id: userId, connectionsDue: true })) return;
  const agentWithToken = { isBot: true, $or: [{ apiTokenHash: { $type: 'string' as const } }, { apiToken: { $type: 'string' as const } }] };
  const withoutToken = {
    $unset: {
      apiToken: 1, apiTokenHash: 1, apiTokenLast4: 1, apiTokenCreatedAt: 1, apiTokenScopes: 1, apiTokenIssuedBy: 1, apiTokenScopesRev: 1,
    },
  };
  await User.updateMany({ ...agentWithToken, apiTokenIssuedBy: userId }, withoutToken);
  const unrecorded = await User.find({ ...agentWithToken, apiTokenIssuedBy: null, 'botMetadata.ownerUserId': userId })
    .select('botMetadata.agentName botMetadata.instanceId').lean() as Array<{
      _id: Types.ObjectId; botMetadata?: { agentName?: string; instanceId?: string };
    }>;
  for (const { _id, botMetadata } of unrecorded) {
    const instanceId = String(botMetadata?.instanceId || 'default').toLowerCase();
    // eslint-disable-next-line no-await-in-loop
    if (botMetadata?.agentName && await nobodyElseInstalled(botMetadata.agentName, instanceId, userId)) {
      // eslint-disable-next-line no-await-in-loop
      await User.updateOne({ _id, apiTokenIssuedBy: null }, withoutToken);
    }
  }
  await App.updateMany({ ownerId: userId, webhookUrl: { $ne: '' } }, { $set: { webhookUrl: '' } });
};
