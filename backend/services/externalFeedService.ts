// eslint-disable-next-line global-require
const Integration = require('../models/Integration');
// eslint-disable-next-line global-require
const Post = require('../models/Post');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const registry = require('../integrations');
// eslint-disable-next-line global-require
const { normalizeBufferMessage } = require('../integrations/normalizeBufferMessage');
// eslint-disable-next-line global-require
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require
const { storeFeedTokens } = require('./feedCredentials');
// eslint-disable-next-line global-require
const { keepWriteIfPodOpen, PodClosedError } = require('./podWriteFence');

const FEED_TYPES = ['x', 'instagram'];
const DEFAULT_CATEGORY = 'Social';

interface NormalizedMessage {
  externalId?: string | number;
  content?: string;
  attachments?: Array<string | { url?: string }>;
  timestamp?: string;
  authorName?: string;
  metadata?: {
    url?: string;
    authorUrl?: string;
    username?: string;
  };
}

interface IntegrationDoc {
  _id: unknown;
  podId: unknown;
  type: string;
  isActive: boolean;
  status: string;
  createdBy: unknown;
  config?: {
    category?: string;
    messageBuffer?: Array<{ messageId?: string }>;
    lastExternalId?: string;
    lastExternalTimestamp?: Date;
    maxBufferSize?: number;
  };
}

interface SyncMeta {
  userId?: string;
  username?: string;
  lastExternalIdsByUser?: Record<string, string>;
  watchedUserIds?: string[];
  tokenRefreshed?: boolean;
  refreshedAccessToken?: string;
  refreshedRefreshToken?: string;
  refreshedTokenType?: string;
  refreshedScope?: string;
  refreshedExpiresIn?: number;
}

interface SyncResult {
  messages?: NormalizedMessage[];
  content?: string;
  meta?: SyncMeta;
}

interface CuratorDispatch {
  enqueued: number;
  reason?: string;
  targets?: Array<{ agentName: string; instanceId: string }>;
}

interface FeedSyncResult {
  integrationId: unknown;
  success: boolean;
  /** The owner is not a listed member of the target pod, so nothing was written. */
  paused?: boolean;
  messageCount: number;
  createdPosts?: number;
  curatorEventsEnqueued?: number;
  curatorTargets?: Array<{ agentName: string; instanceId: string }>;
  content: string;
}

function shouldPersistExternalFeedPosts(): boolean {
  return process.env.EXTERNAL_FEED_PERSIST_POSTS === '1';
}

const OWNER_LEFT_POD_MESSAGE = 'The account that authorized this connection is no longer a member of the pod it '
  + 'syncs into, so nothing is being synced. Add that account back to the pod, then reconnect this feed.';

/**
 * A feed's owner can stop being a pod member without anyone touching the
 * integration: `leavePod` filters them out of `members`, agent cleanup `$pull`s
 * them, and the row kept syncing as them. This service read no membership at
 * all before TASK-164, so a write could be attributed to an account the pod
 * refused — the flag-on Post path wrote as `integration.createdBy`, and the
 * default path handed their feed to the pod's curator agents.
 *
 * `isListedPodMember` is the predicate `createMessage` and the socket write path
 * implement, so the feed is never more permissive than the pod it writes into.
 * A missing pod pauses too: there is no surface left to write into, and silence
 * would look like a healthy sync.
 *
 * `status: 'error'` takes the row out of the sync query (`status: 'connected'`),
 * so this is written once per connection rather than on every tick, and the row
 * keeps `isActive: true` so it stays on the owner's Connectors page. That page
 * has no action for x/instagram, which is why the copy carries the next step
 * itself, and why it is marked user-facing rather than diagnostic.
 */
async function pauseFeedForDepartedOwner(integrationId: unknown): Promise<void> {
  await Integration.findByIdAndUpdate(integrationId, {
    $set: {
      status: 'error',
      errorMessage: OWNER_LEFT_POD_MESSAGE,
      errorMessageUserFacing: true,
      lastSync: new Date(),
    },
  });
}

function getAttachmentUrl(attachments: NormalizedMessage['attachments'] = []): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const first = attachments[0];
  if (!first) return '';
  if (typeof first === 'string') return first;
  return first.url || '';
}

function getNewestTimestamp(messages: NormalizedMessage[] = []): Date | null {
  let newest: Date | null = null;
  messages.forEach((message) => {
    const ts = new Date(message.timestamp as string);
    if (Number.isNaN(ts.valueOf())) return;
    if (!newest || ts > newest) {
      newest = ts;
    }
  });
  return newest;
}

async function persistExternalPosts({
  integration, messages,
}: { integration: IntegrationDoc; messages: NormalizedMessage[] }): Promise<{ created: number }> {
  if (!integration || !messages?.length) return { created: 0 };

  const externalIds = messages
    .map((message) => message.externalId)
    .filter(Boolean)
    .map(String);

  if (!externalIds.length) return { created: 0 };

  const existingPosts = await Post.find({
    podId: integration.podId,
    'source.provider': integration.type,
    'source.externalId': { $in: externalIds },
  })
    .select('source.externalId')
    .lean() as Array<{ source?: { externalId?: string } }>;

  const existingIds = new Set(existingPosts.map((post) => post.source?.externalId));
  const category = integration.config?.category || DEFAULT_CATEGORY;
  const { createdBy } = integration;

  const creations = messages
    .filter((message) => message.externalId && !existingIds.has(String(message.externalId)))
    .map((message) => {
      const image = getAttachmentUrl(message.attachments);
      return new Post({
        podId: integration.podId,
        userId: createdBy,
        content: message.content || (image ? 'Shared an attachment' : ''),
        image,
        category,
        source: {
          type: 'external',
          provider: integration.type,
          externalId: String(message.externalId),
          url: message.metadata?.url,
          author: message.authorName,
          authorUrl: message.metadata?.authorUrl,
          channel: message.metadata?.username || null,
        },
      });
    });

  if (!creations.length) return { created: 0 };
  await Post.insertMany(creations);
  // F718: posts mirrored into a pod as it is deleted are removed again; they
  // carry the integration owner's id, which the solo check counts as theirs.
  // The refusal fails this sync, so the feed's seen state doesn't move and a
  // pod whose close is abandoned gets them on the next one.
  if (integration.podId) {
    await keepWriteIfPodOpen(integration.podId, () => Post.deleteMany({ _id: { $in: creations.map((p) => p._id) } }));
  }
  return { created: creations.length };
}

function dedupeBatchByExternalId(messages: NormalizedMessage[] = []): NormalizedMessage[] {
  const seen = new Set<string>();
  return messages.filter((message) => {
    const externalId = message?.externalId ? String(message.externalId) : '';
    if (!externalId) return false;
    if (seen.has(externalId)) return false;
    seen.add(externalId);
    return true;
  });
}

async function filterAlreadySeenMessages({
  integration, messages,
}: { integration: IntegrationDoc; messages: NormalizedMessage[] }): Promise<NormalizedMessage[]> {
  if (!integration || !messages?.length) return [];

  const candidateMessages = dedupeBatchByExternalId(messages);
  if (!candidateMessages.length) return [];

  const bufferedIds = new Set(
    (integration.config?.messageBuffer || [])
      .map((entry) => String(entry?.messageId || '').trim())
      .filter(Boolean),
  );
  const unseenFromBuffer = candidateMessages.filter(
    (message) => !bufferedIds.has(String(message.externalId)),
  );
  if (!unseenFromBuffer.length) return [];

  const externalIds = unseenFromBuffer.map((message) => String(message.externalId));
  const existingPosts = await Post.find({
    podId: integration.podId,
    'source.provider': integration.type,
    'source.externalId': { $in: externalIds },
  })
    .select('source.externalId')
    .lean() as Array<{ source?: { externalId?: string } }>;
  const existingPostIds = new Set(
    existingPosts
      .map((post) => String(post?.source?.externalId || '').trim())
      .filter(Boolean),
  );

  return unseenFromBuffer.filter(
    (message) => !existingPostIds.has(String(message.externalId)),
  );
}

async function appendIntegrationBuffer(
  integrationId: unknown,
  messages: NormalizedMessage[],
  maxBufferSize = 1000,
): Promise<void> {
  const bufferMessages = (messages || [])
    .map((message) => normalizeBufferMessage(message))
    .filter(Boolean);

  if (!bufferMessages.length) return;

  await Integration.findByIdAndUpdate(
    integrationId,
    {
      $push: {
        'config.messageBuffer': {
          $each: bufferMessages,
          $slice: -1 * maxBufferSize,
        },
      },
    },
  );
}

function isCuratorInstallation(installation: Record<string, unknown>): boolean {
  const instanceId = String(installation?.instanceId || '').toLowerCase();
  const displayName = String(installation?.displayName || '').toLowerCase();
  const agentName = String(installation?.agentName || '').toLowerCase();
  if (instanceId.includes('curator')) return true;
  if (displayName.includes('curator')) return true;
  return agentName.includes('curator');
}

async function enqueueCuratorEvents({
  integration, messageCount,
}: { integration: IntegrationDoc; messageCount: number }): Promise<CuratorDispatch> {
  if (!integration?.podId) {
    return { enqueued: 0, reason: 'missing_pod' };
  }

  const installations = await AgentInstallation.find({
    podId: integration.podId,
    status: 'active',
  }).select('agentName instanceId displayName config.autonomy').lean() as Array<Record<string, unknown>>;

  const eligibleInstallations = installations
    .filter((installation) => {
      const config = installation?.config as Record<string, unknown> | undefined;
      const autonomy = config?.autonomy as Record<string, unknown> | undefined;
      return autonomy?.enabled !== false;
    })
    .filter((installation) => isCuratorInstallation(installation));

  if (!eligibleInstallations.length) {
    return { enqueued: 0, reason: 'no_curator_installations' };
  }

  const uniqueInstallations = Array.from(
    new Map(
      eligibleInstallations.map((installation) => {
        const key = [
          String(installation.agentName || '').toLowerCase(),
          String(installation.instanceId || 'default'),
        ].join(':');
        return [key, installation];
      }),
    ).values(),
  );

  await Promise.all(
    uniqueInstallations.map((installation) => (
      AgentEventService.enqueue({
        agentName: installation.agentName,
        instanceId: installation.instanceId || 'default',
        podId: integration.podId,
        type: 'curate',
        payload: {
          source: 'external-feed-sync',
          provider: integration.type,
          integrationId: String(integration._id),
          messageCount: Number(messageCount) || 0,
          topN: 3,
          limit: 40,
        },
      })
    )),
  );

  return {
    enqueued: uniqueInstallations.length,
    targets: uniqueInstallations.map((installation) => ({
      agentName: installation.agentName as string,
      instanceId: (installation.instanceId as string) || 'default',
    })),
  };
}

async function syncExternalFeeds(): Promise<FeedSyncResult[]> {
  const integrations = await Integration.find({
    type: { $in: FEED_TYPES },
    isActive: true,
    status: 'connected',
  }).lean() as IntegrationDoc[];

  if (!integrations.length) return [];

  const results = await Promise.all(
    integrations.map(async (integration): Promise<FeedSyncResult> => {
      try {
        // Before the provider call: a departed owner must make no provider
        // request, advance no cursor, and write nothing on either path.
        const pod = await Pod.findById(integration.podId).select('members').lean();
        if (!pod || !isListedPodMember(pod, integration.createdBy)) {
          await pauseFeedForDepartedOwner(integration._id);
          return {
            integrationId: integration._id,
            success: false,
            paused: true,
            messageCount: 0,
            content: OWNER_LEFT_POD_MESSAGE,
          };
        }

        const provider = registry.get(integration.type, integration);
        const sinceId = integration.config?.lastExternalId;
        const sinceTimestamp = integration.config?.lastExternalTimestamp;
        const syncResult: SyncResult = await provider.syncRecent({ sinceId, sinceTimestamp });

        const updateSet: Record<string, unknown> = {
          lastSync: new Date(),
          status: 'connected',
          errorMessage: null,
          isActive: true,
        };
        if (syncResult.meta?.userId) {
          updateSet['config.userId'] = syncResult.meta.userId;
        }
        if (syncResult.meta?.username) {
          updateSet['config.username'] = syncResult.meta.username;
        }
        if (syncResult.meta?.lastExternalIdsByUser && typeof syncResult.meta.lastExternalIdsByUser === 'object') {
          const watchedUserIds = Array.isArray(syncResult.meta?.watchedUserIds)
            ? syncResult.meta.watchedUserIds.map((id) => String(id || '').trim()).filter(Boolean)
            : [];
          const pruned = Object.entries(syncResult.meta.lastExternalIdsByUser).reduce<Record<string, string>>((acc, [key, value]) => {
            const userId = String(key || '').trim();
            const sinceValue = String(value || '').trim();
            if (!userId || !sinceValue) return acc;
            if (watchedUserIds.length && !watchedUserIds.includes(userId)) return acc;
            acc[userId] = sinceValue;
            return acc;
          }, {});
          updateSet['config.lastExternalIdsByUser'] = pruned;
        }
        if (syncResult.meta?.tokenRefreshed) {
          // The refreshed pair goes back through the connector-secret store; the
          // row keeps only the refs (`services/feedCredentials`).
          const refs = await storeFeedTokens(String(integration._id), integration.type, {
            accessToken: syncResult.meta.refreshedAccessToken,
            refreshToken: syncResult.meta.refreshedRefreshToken,
          });
          Object.entries(refs).forEach(([key, ref]) => { updateSet[`config.${key}`] = ref; });
        }
        if (syncResult.meta?.tokenRefreshed && syncResult.meta?.refreshedTokenType) {
          updateSet['config.tokenType'] = syncResult.meta.refreshedTokenType;
        }
        if (syncResult.meta?.tokenRefreshed && syncResult.meta?.refreshedScope) {
          updateSet['config.oauthScopes'] = String(syncResult.meta.refreshedScope)
            .split(/\s+/)
            .map((entry) => entry.trim())
            .filter(Boolean);
        }
        if (syncResult.meta?.tokenRefreshed && syncResult.meta?.refreshedExpiresIn) {
          const seconds = Number(syncResult.meta.refreshedExpiresIn);
          if (Number.isFinite(seconds) && seconds > 0) {
            updateSet['config.tokenExpiresAt'] = new Date(Date.now() + (seconds * 1000));
          }
        }

        const messages = await filterAlreadySeenMessages({
          integration,
          messages: syncResult.messages || [],
        });
        if (!messages.length) {
          await Integration.findByIdAndUpdate(integration._id, { $set: updateSet });
          return {
            integrationId: integration._id,
            success: true,
            messageCount: 0,
            content: syncResult.content || 'No new posts',
          };
        }

        const newestTimestamp = getNewestTimestamp(messages);
        const newestMessage = messages.reduce<NormalizedMessage | null>((acc, message) => {
          if (!message.timestamp) return acc;
          const ts = new Date(message.timestamp);
          if (Number.isNaN(ts.valueOf())) return acc;
          if (!acc || ts > new Date(acc.timestamp as string)) return message;
          return acc;
        }, null);

        const created = shouldPersistExternalFeedPosts()
          ? (await persistExternalPosts({ integration, messages })).created
          : 0;
        await appendIntegrationBuffer(
          integration._id,
          messages,
          integration.config?.maxBufferSize || 1000,
        );
        const curatorDispatch = await enqueueCuratorEvents({
          integration,
          messageCount: messages.length,
        });

        if (newestMessage?.externalId) {
          updateSet['config.lastExternalId'] = String(newestMessage.externalId);
        }
        if (newestTimestamp) {
          updateSet['config.lastExternalTimestamp'] = newestTimestamp;
        }

        await Integration.findByIdAndUpdate(integration._id, { $set: updateSet });

        return {
          integrationId: integration._id,
          success: true,
          messageCount: messages.length,
          createdPosts: created,
          curatorEventsEnqueued: curatorDispatch.enqueued,
          curatorTargets: curatorDispatch.targets || [],
          content: syncResult.content || 'Synced external feed',
        };
      } catch (error) {
        // The pod is being deleted: this batch was withdrawn and nothing moved.
        // The feed stays connected, so a close that's abandoned catches up on
        // the next sync.
        if (error instanceof PodClosedError) {
          return {
            integrationId: integration._id, success: false, messageCount: 0, content: 'Pod is being deleted',
          };
        }
        const err = error as {
          response?: { data?: { error_description?: string; error?: string; detail?: string; title?: string } };
          message?: string;
        };
        const detail = err?.response?.data?.error_description
          || err?.response?.data?.error
          || err?.response?.data?.detail
          || err?.response?.data?.title
          || err?.message
          || 'External feed sync failed';
        try {
          await Integration.findByIdAndUpdate(integration._id, {
            $set: {
              status: 'error',
              // Diagnostic, not copy. This is a provider's error text or a raw
              // exception message, so the detail is kept here for whoever debugs
              // the feed rather than printed in someone's connector list.
              // The flag is stated instead of left out because a `$set`
              // that omits a key inherits the row's stored value: omitting it is
              // only safe on a row that has never carried one, and naming it
              // `false` is what makes the page's generic sentence this row's
              // outcome no matter what it carried before.
              errorMessage: detail,
              errorMessageUserFacing: false,
              lastSync: new Date(),
            },
          });
        } catch (updateError) {
          console.warn('Failed to persist integration sync error state:', (updateError as Error).message);
        }
        return {
          integrationId: integration._id,
          success: false,
          messageCount: 0,
          content: detail,
        };
      }
    }),
  );

  return results;
}

export { syncExternalFeeds, FEED_TYPES, persistExternalPosts };
