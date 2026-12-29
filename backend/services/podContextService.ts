// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const Summary = require('../models/Summary');
// eslint-disable-next-line global-require
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line global-require
const PodAssetService = require('./podAssetService');
// eslint-disable-next-line global-require
const PodSkillService = require('./podSkillService');
// eslint-disable-next-line global-require
const User = require('../models/User');

// The recent messages one context read returns. agentSendFreshness measures a
// hold's backlog against it (CONTEXT_READ_MESSAGES), and a test keeps the two
// equal: past it, a context read can't mark the backlog read (F536).
export const RECENT_MESSAGES_READ = 12;

// What a read does about generated skills. `llm` calls the model and rewrites
// the pod's stored ones, `heuristic` builds candidates from tags, and `none`
// returns every stored skill except the generated ones. A read that names no
// mode, or one not listed, gets `none`: a read must not cost a model call
// nobody asked for (F823).
export const SKILL_MODES = ['llm', 'heuristic', 'none'];
export const DEFAULT_SKILL_MODE = 'none';
// eslint-disable-next-line global-require
const File = require('../models/File');
// eslint-disable-next-line global-require
const AgentMessageService = require('./agentMessageService');
// eslint-disable-next-line global-require
const { resolveAgentDisplayLabel } = require('./agentIdentityService');
// eslint-disable-next-line global-require
const PodFocusService = require('./podFocusService');
// eslint-disable-next-line global-require
const PodConventionsService = require('./podConventionsService');

const CHARS_PER_TOKEN = 3; // Conservative estimate for JSON/markdown content

const GENERIC_TAGS = new Set([
  'active', 'activity', 'bot', 'channel', 'chat', 'commonly-bot',
  'commonly-ai-agent', 'discussion', 'during', 'everyone', 'exchanged',
  'general', 'hour', 'integration', 'last', 'member', 'members', 'message',
  'messages', 'moment', 'pod', 'quiet', 'room', 'summary', 'system', 'thread', 'window',
]);

const ASSET_TYPE_WEIGHTS: Record<string, number> = {
  'integration-summary': 1.35,
  summary: 1.2,
  message: 1.0,
  thread: 1.1,
  file: 1.15,
  doc: 1.25,
  link: 1.05,
};

interface CodedError extends Error {
  code: string;
  status: number;
}

interface AssetDoc {
  _id: unknown;
  title?: string;
  type?: string;
  tags?: string[];
  content?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  relevanceScore?: number;
  metadata?: Record<string, unknown>;
  sourceType?: string;
  sourceRef?: unknown;
  score?: number;
}

interface SummaryDoc extends AssetDoc {
  timeRange?: unknown;
}

interface SummaryWithTags extends SummaryDoc {
  tags: string[];
}

interface TagEntry {
  tag: string;
  count: number;
}

interface SkillCandidate {
  id: string;
  name: string;
  tags: string[];
  score: number;
  frequency: number;
  latestAt: unknown;
  assetIds: string[];
  summaryIds: string[];
  preview: Array<{
    id: string;
    title: string;
    type: string;
    createdAt: unknown;
  }>;
}

interface LoadPodOptions {
  podId: string;
  userId: string;
}

interface GetPodContextOptions {
  podId: string;
  userId: string;
  agentContext?: unknown;
  task?: string;
  summaryLimit?: number;
  assetLimit?: number;
  tagLimit?: number;
  skillLimit?: number;
  skillMode?: string;
  skillRefreshHours?: number;
  maxContextTokens?: number;
}

interface PodDescriptor {
  id: string;
  name: string;
  description: string;
  type: string;
}

function buildError(code: string, message: string, status: number): CodedError {
  const error = new Error(message) as CodedError;
  error.code = code;
  error.status = status;
  return error;
}

function toObjectIdString(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof (value as { toString: unknown }).toString === 'function') {
    return (value as { toString: () => string }).toString();
  }
  return String(value);
}

function ensureMembership(pod: { members?: unknown[] }, userId: unknown): boolean {
  const memberIds = (pod.members || []).map((member) => toObjectIdString(member));
  return memberIds.includes(toObjectIdString(userId));
}

function rankByTask<T extends AssetDoc>(
  items: T[],
  taskTokens: Set<string>,
  getTags: (item: T) => string[],
): T[] {
  if (!taskTokens.size) return items;

  const scored = items.map((item) => {
    const tags = (getTags(item) || []).map((tag) => String(tag).toLowerCase());
    const matchCount = tags.reduce(
      (count, tag) => (taskTokens.has(tag) ? count + 1 : count),
      0,
    );
    return {
      ...item,
      relevanceScore: matchCount,
    };
  });

  return scored.sort((a, b) => {
    if ((b.relevanceScore || 0) !== (a.relevanceScore || 0)) {
      return (b.relevanceScore || 0) - (a.relevanceScore || 0);
    }
    return new Date(b.createdAt as string || 0).getTime() - new Date(a.createdAt as string || 0).getTime();
  });
}

function addTagCounts(tagCounts: Map<string, number>, tags: string[]): void {
  (tags || []).forEach((tag) => {
    const normalized = String(tag).trim().toLowerCase();
    if (!normalized) return;
    tagCounts.set(normalized, (tagCounts.get(normalized) || 0) + 1);
  });
}

function sortTagCounts(tagCounts: Map<string, number>, limit: number): TagEntry[] {
  return [...tagCounts.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    })
    .slice(0, limit)
    .map(([tag, count]) => ({ tag, count }));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function isGenericTag(tag: string): boolean {
  return GENERIC_TAGS.has(String(tag).trim().toLowerCase());
}

function daysSince(dateValue: unknown): number {
  const date = new Date(dateValue as string | number);
  if (Number.isNaN(date.getTime())) return Number.POSITIVE_INFINITY;
  const diffMs = Date.now() - date.getTime();
  return diffMs / (1000 * 60 * 60 * 24);
}

function hoursSince(dateValue: unknown): number {
  const date = new Date(dateValue as string | number);
  if (Number.isNaN(date.getTime())) return Number.POSITIVE_INFINITY;
  const diffMs = Date.now() - date.getTime();
  return diffMs / (1000 * 60 * 60);
}

function recencyBoost(latestAt: unknown): number {
  const days = daysSince(latestAt);
  if (days <= 1) return 3;
  if (days <= 3) return 2;
  if (days <= 7) return 1.5;
  if (days <= 30) return 1;
  return 0.5;
}

function typeWeightForEntry(entry: AssetDoc & { entryType?: string }): number {
  if (entry.entryType === 'summary') return 1.2;
  return ASSET_TYPE_WEIGHTS[entry.type || ''] || 1.0;
}

function buildSkillCandidates({ assets, summariesWithTags, maxSkills = 6 }: {
  assets: AssetDoc[];
  summariesWithTags: SummaryWithTags[];
  maxSkills?: number;
}): SkillCandidate[] {
  type EntryWithType = AssetDoc & { entryType: string };
  const entries: EntryWithType[] = [
    ...assets.map((asset) => ({ ...asset, entryType: 'asset' as const })),
    ...summariesWithTags.map((summary) => ({ ...summary, entryType: 'summary' as const })),
  ];

  interface TagRecord {
    tag: string;
    count: number;
    latestAt: unknown;
    assetIds: Set<string>;
    summaryIds: Set<string>;
    typeWeights: number[];
    entries: Array<{ id: unknown; title?: string; createdAt?: unknown; entryType: string; type?: string }>;
  }

  const tagMap = new Map<string, TagRecord>();

  entries.forEach((entry) => {
    const tags = (entry.tags || [])
      .map((tag) => String(tag).trim().toLowerCase())
      .filter((tag) => tag.length >= 3 && !isGenericTag(tag));

    const weight = typeWeightForEntry(entry);

    tags.forEach((tag) => {
      if (!tagMap.has(tag)) {
        tagMap.set(tag, {
          tag,
          count: 0,
          latestAt: entry.createdAt || entry.updatedAt || new Date(),
          assetIds: new Set<string>(),
          summaryIds: new Set<string>(),
          typeWeights: [],
          entries: [],
        });
      }

      const record = tagMap.get(tag)!;
      record.count += 1;
      record.latestAt = new Date(record.latestAt as string) > new Date(entry.createdAt as string || 0)
        ? record.latestAt
        : (entry.createdAt || record.latestAt);
      record.typeWeights.push(weight);
      record.entries.push({
        id: entry._id,
        title: entry.title,
        createdAt: entry.createdAt,
        entryType: entry.entryType,
        type: entry.type,
      });

      if (entry.entryType === 'asset') {
        record.assetIds.add(toObjectIdString(entry._id));
      } else {
        record.summaryIds.add(toObjectIdString(entry._id));
      }
    });
  });

  const skills = [...tagMap.values()]
    .map((record): SkillCandidate => {
      const avgTypeWeight = record.typeWeights.length
        ? record.typeWeights.reduce((sum, value) => sum + value, 0) / record.typeWeights.length
        : 1;
      const score = (record.count * 2) + recencyBoost(record.latestAt) + avgTypeWeight;
      const preview = [...record.entries]
        .sort((a, b) => new Date(b.createdAt as string || 0).getTime() - new Date(a.createdAt as string || 0).getTime())
        .slice(0, 3)
        .map((entry) => ({
          id: toObjectIdString(entry.id),
          title: (entry.title as string) || (entry.type as string) || 'Untitled',
          type: entry.entryType === 'summary' ? 'summary' : (entry.type || 'asset'),
          createdAt: entry.createdAt || null,
        }));

      return {
        id: `skill:${record.tag}`,
        name: record.tag,
        tags: [record.tag],
        score: Number(score.toFixed(2)),
        frequency: record.count,
        latestAt: record.latestAt,
        assetIds: [...record.assetIds].slice(0, 8),
        summaryIds: [...record.summaryIds].slice(0, 8),
        preview,
      };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return new Date(b.latestAt as string || 0).getTime() - new Date(a.latestAt as string || 0).getTime();
    })
    .slice(0, maxSkills);

  return skills;
}

class PodContextService {
  static async loadPodForMember({ podId, userId }: LoadPodOptions): Promise<Record<string, unknown>> {
    const pod = await Pod.findById(podId)
      .select('_id name description type members focus focusRevision conventions conventionsRevision createdAt updatedAt')
      .lean() as Record<string, unknown> | null;

    if (!pod) {
      throw buildError('POD_NOT_FOUND', 'Pod not found', 404);
    }

    if (!ensureMembership(pod as { members?: unknown[] }, userId)) {
      throw buildError('NOT_A_MEMBER', 'Not authorized for this pod', 403);
    }

    return pod;
  }

  static buildTaskTokens(task: string | null): Set<string> {
    if (!task) return new Set();
    const tokens: string[] = PodAssetService.extractKeywords(task, { limit: 12 });
    return new Set(tokens.map((token: string) => token.toLowerCase()));
  }

  static estimateTokens(text: string | null | undefined): number {
    if (!text) return 0;
    return Math.ceil(String(text).length / CHARS_PER_TOKEN);
  }

  static truncateToTokenBudget<T>(
    items: T[],
    budget: number,
    getContent: (item: T) => string,
  ): T[] {
    if (!budget || budget <= 0) return items;
    let used = 0;
    const result: T[] = [];
    for (const item of items) {
      const tokens = PodContextService.estimateTokens(getContent(item));
      if (used + tokens > budget && result.length > 0) break;
      result.push(item);
      used += tokens;
    }
    return result;
  }

  /**
   * The asset with its content cut to fit `budget` tokens, with a note;
   * unchanged when it fits. A budget too small to hold the note gets a bare
   * ellipsis instead, so the cut asset never outgrows the budget it was cut for.
   */
  static fitToTokenBudget(asset: AssetDoc, budget: number): AssetDoc {
    const content = asset.content || '';
    if (!budget || budget <= 0 || PodContextService.estimateTokens(content) <= budget) return asset;
    const room = budget * CHARS_PER_TOKEN;
    const fullNote = '\n… (cut to fit this read\'s token budget)';
    const note = room > fullNote.length ? fullNote : '…';
    const keep = Math.max(room - note.length, 0);
    let cut = '';
    for (const point of content) {
      if (cut.length + point.length > keep) break;
      cut += point;
    }
    return { ...asset, content: `${cut}${note}` };
  }

  static async getPodContext({
    podId,
    userId,
    agentContext = null,
    task = '',
    summaryLimit = 6,
    assetLimit = 12,
    tagLimit = 16,
    skillLimit = 6,
    skillMode = DEFAULT_SKILL_MODE,
    skillRefreshHours = 6,
    maxContextTokens = 0,
  }: GetPodContextOptions): Promise<Record<string, unknown>> {
    const pod = await PodContextService.loadPodForMember({ podId, userId });

    const podDescriptor: PodDescriptor = {
      id: toObjectIdString(pod._id),
      name: pod.name as string,
      description: (pod.description as string) || '',
      type: pod.type as string,
    };
    // Focus is the shared, member-scoped read contract. Resolve it from the
    // same Pod snapshot used for the descriptor so board and runtime context
    // cannot silently diverge on revision or ordered task references.
    const focus = await PodFocusService.readForPod({ pod, podId });
    // F124: the pod's conventions, from the same snapshot. A CAP client (the
    // CLI, an SDK bot) carries them into its turn; see docs/agents/pod-conventions.md.
    const conventions = await PodConventionsService.readForPod({ pod, podId });

    // Roster: who else is in this pod, so an agent knows who it can @mention or
    // DM. The `members` field is part of this endpoint's documented contract
    // (the commonly_get_context tool promises it) — resolve names here.
    // Only feed valid 24-hex ObjectIds to the $in query: a stray non-ObjectId
    // member value (corrupt data, or a test fixture) would otherwise throw a
    // Mongoose CastError and take down the whole context response.
    const selfId = toObjectIdString(userId);
    const memberIds = ((pod.members as unknown[]) || [])
      .map((m) => toObjectIdString(m))
      .filter((id) => /^[a-f0-9]{24}$/i.test(id));
    // The pod's mention map, read once: members and recent-message authors get
    // the handle that routes to them here. Best effort, like recent messages:
    // without it agents get no handle and humans get their username.
    // Lazy: agentMentionService loads the event and message services, which
    // most readers of this module never need.
    // eslint-disable-next-line global-require
    const mentions = require('./agentMentionService');
    let mentionMap = new Map<string, { agentName: string; instanceId?: string }>();
    try {
      mentionMap = await mentions.loadPodMentionMap(podId);
    } catch (error) {
      console.warn('Pod mention map unavailable:', (error as Error).message);
    }
    let members: Array<{
      userId?: string; name: string; mention: string; agentName?: string; instanceId?: string; isAgent: boolean; self: boolean;
    }> = [];
    if (memberIds.length) {
      const memberDocs = await User.find({ _id: { $in: memberIds } })
        .select('_id username displayName isBot botMetadata')
        .lean();
      const usersById = new Map((memberDocs as Array<Record<string, unknown>>)
        .map((user) => [toObjectIdString(user._id), user]));
      members = memberIds.map((id) => {
        const user = usersById.get(id);
        const mention = mentions.mentionHandleForUser(mentionMap, user || null);
        // F589: an agent member's identity, the { agentName, instanceId }
        // commonly_dm_agent targets, read from the same map entry its handle
        // routes to. Agents only, and only when the map vouches for it: no
        // map, no guess. A 'default' instance is left out; the agent-dm route
        // assumes it.
        const target = user?.isBot && mention ? mentionMap.get(mention.toLowerCase()) : undefined;
        const identity = target ? {
          agentName: target.agentName,
          ...(target.instanceId && target.instanceId !== 'default' ? { instanceId: target.instanceId } : {}),
        } : {};
        return {
          // The id commonly_request_decision's deciderUserIds takes (F362). A
          // deleted user has no one left to name, so theirs is left out.
          ...(user ? { userId: id } : {}),
          name: user?.isBot
            ? resolveAgentDisplayLabel(user, (user.username as string) || 'agent')
            : (user ? ((user.displayName as string) || (user.username as string) || 'member') : 'Deleted user'),
          // The @handle mention routing resolves, next to the display name.
          mention,
          ...identity,
          isAgent: !!user?.isBot,
          self: id === selfId,
        };
      });
    }

    // Files a human uploaded into this pod, so an agent orienting via
    // get_context discovers them (and can read one with commonly_read_file).
    // Metadata only — content is fetched on demand.
    let files: Array<{ fileName: string; name: string; contentType: string; size: number }> = [];
    try {
      const fileDocs = await File.find({ podId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select('fileName originalName contentType size')
        .lean();
      files = (fileDocs as Array<Record<string, unknown>>).map((f) => ({
        fileName: f.fileName as string,
        name: (f.originalName as string) || (f.fileName as string),
        contentType: (f.contentType as string) || 'application/octet-stream',
        size: (f.size as number) || 0,
      }));
    } catch {
      files = [];
    }

    // Recent messages WITH ids — so an agent orienting via get_context can
    // react to (commonly_react_to_message) or reply to a specific message,
    // not just read a rolled-up summary. Honors the tool's "recent messages"
    // contract. Compact + capped; full history is commonly_get_messages.
    let recentMessages: Array<{
      id: string; author: string; mention?: string; system?: true; content: string; createdAt: unknown;
    }> = [];
    let recentMessagesRead = false;
    try {
      const recent = await AgentMessageService.getRecentMessages(
        podId, RECENT_MESSAGES_READ, undefined, undefined, undefined, { cardOutcome: true },
      );
      recentMessagesRead = !process.env.PG_HOST
        || (recent as typeof recent & { readSource?: string }).readSource === 'postgres';
      const withMention = await AgentMessageService.withMentionHandles(
        Array.isArray(recent) ? recent : [],
        podId,
        { mentionMap },
      );
      recentMessages = withMention.map((m: Record<string, unknown>) => {
        // A system line is stored under the agent it is about, so its author
        // reads as that agent. Mark it, and drop the @handle that would make
        // it look like the agent's own post (F434).
        const system = m.messageType === 'system';
        return {
          id: String(m.id || m._id || ''),
          author: (m.username as string)
            || ((m.userId as { username?: string })?.username)
            || 'unknown',
          ...(system ? { system: true as const } : { mention: m.mention as string }),
          content: String(m.content || '').slice(0, 500),
          createdAt: m.createdAt || m.created_at,
        };
      });
    } catch {
      recentMessages = [];
    }

    const visibilityFilter = PodAssetService.buildAgentScopeFilter(agentContext);
    const assetQuery = PodAssetService.applyVisibilityFilter(
      { podId, status: 'active', type: { $ne: 'skill' } },
      visibilityFilter,
    );

    // The pod's MEMORY.md is written once and then updated in place, so its
    // creation time never moves, and in a busy pod the newest-first page drops
    // it. It is read on its own and leads the page, which keeps its size: every
    // agent in the pod reads the pod's memory however old it is. The calling
    // agent's own private MEMORY.md, if it has one, comes next. One row of
    // each, the newest, so a duplicate pod row can't push the private one out.
    const memoryBase = { podId, status: 'active', type: 'memory', title: 'MEMORY.md' };
    const caller = PodAssetService.normalizeAgentContext(agentContext);
    const [summaries, newestAssets, podMemory, ownMemory] = await Promise.all([
      Summary.find({ podId, type: 'chats' })
        .sort({ createdAt: -1 })
        .limit(summaryLimit)
        .lean() as Promise<SummaryDoc[]>,
      PodAsset.find(assetQuery)
        .sort({ createdAt: -1 })
        .limit(assetLimit)
        .lean() as Promise<AssetDoc[]>,
      PodAsset.find({ ...memoryBase, 'metadata.scope': { $ne: 'agent' } })
        .sort({ updatedAt: -1 })
        .limit(1)
        .lean() as Promise<AssetDoc[]>,
      caller
        ? PodAsset.find({
          ...memoryBase,
          'metadata.scope': 'agent',
          'metadata.agentName': caller.agentName,
          'metadata.instanceId': caller.instanceId,
        })
          .sort({ updatedAt: -1 })
          .limit(1)
          .lean() as Promise<AssetDoc[]>
        : Promise.resolve([] as AssetDoc[]),
    ]);
    const memoryAssets = [...podMemory, ...ownMemory].slice(0, assetLimit);
    const memoryIds = new Set(memoryAssets.map((asset) => String(asset._id)));
    const otherAssets = newestAssets
      .filter((asset) => !memoryIds.has(String(asset._id)))
      .slice(0, Math.max(assetLimit - memoryAssets.length, 0));
    const assets = [...memoryAssets, ...otherAssets];

    const taskTokens = PodContextService.buildTaskTokens(task);
    const tagCounts = new Map<string, number>();

    const summariesWithTags: SummaryWithTags[] = summaries.map((summary) => {
      const tags: string[] = PodAssetService.buildSummaryTags(summary);
      addTagCounts(tagCounts, tags);
      return {
        ...summary,
        tags,
      };
    });

    assets.forEach((asset) => addTagCounts(tagCounts, asset.tags || []));

    // Memory stays first, ahead of the task ranking, so the token budget
    // below reaches it before any other asset.
    const rankedAssets = [...memoryAssets, ...rankByTask(otherAssets, taskTokens, (item) => item.tags || [])];
    const rankedSummaries = rankByTask(
      summariesWithTags,
      taskTokens,
      (item) => item.tags || [],
    );

    const tags = sortTagCounts(tagCounts, tagLimit);
    const normalizedSkillMode = SKILL_MODES.includes(skillMode)
      ? skillMode
      : DEFAULT_SKILL_MODE;
    let skillModeUsed = normalizedSkillMode;
    const skillWarnings: string[] = [];

    const refreshHours = clamp(Number(skillRefreshHours) || 6, 1, 72);
    const latestSkillQuery = PodAssetService.applyVisibilityFilter(
      { podId, type: 'skill', status: 'active' },
      visibilityFilter,
    );
    const latestSkillAsset = await PodAsset.findOne(latestSkillQuery)
      .sort({ updatedAt: -1 })
      .select('updatedAt')
      .lean() as { updatedAt: unknown } | null;
    const skillAgeHours = latestSkillAsset ? hoursSince(latestSkillAsset.updatedAt) : Number.POSITIVE_INFINITY;

    const shouldRefreshSkills = skillModeUsed === 'llm'
      && PodSkillService.isAvailable()
      && (taskTokens.size > 0 || skillAgeHours > refreshHours);

    if (skillModeUsed === 'llm' && !PodSkillService.isAvailable()) {
      skillWarnings.push('LLM skill synthesis is unavailable (not configured, or disabled after a credential failure).');
      skillModeUsed = 'none';
    }

    // Skills are written for the whole pod, so an agent's private assets (its
    // own MEMORY.md above all) never feed them.
    const sharedAssets = rankedAssets.filter(
      (asset) => (asset.metadata as Record<string, unknown> | undefined)?.scope !== 'agent',
    );

    if (shouldRefreshSkills) {
      const synthesisResult = await PodSkillService.synthesizeSkills({
        pod: podDescriptor,
      members,
      files,
      recentMessages,
        task,
        summaries: rankedSummaries,
        assets: sharedAssets,
        skillLimit,
        taskTokens,
      });
      skillWarnings.push(...(synthesisResult.warnings || []));
    }

    // `none` leaves out what a model wrote and nothing else: a skill a member or
    // an agent saved has no sourceType. Installed ones come from the query below.
    const skillAssetsQuery = PodAssetService.applyVisibilityFilter(
      {
        podId,
        type: 'skill',
        status: 'active',
        ...(skillModeUsed === 'none' ? { sourceType: { $nin: ['llm-skill', 'imported-skill'] } } : {}),
      },
      visibilityFilter,
    );
    const skillAssets: AssetDoc[] = await PodAsset.find(skillAssetsQuery)
      .sort({ 'metadata.score': -1, updatedAt: -1 })
      .limit(skillLimit)
      .lean();

    const importedSkillQuery = PodAssetService.applyVisibilityFilter(
      { podId, type: 'skill', status: 'active', sourceType: 'imported-skill' },
      visibilityFilter,
    );
    const importedSkillAssets: AssetDoc[] = await PodAsset.find(importedSkillQuery)
      .sort({ updatedAt: -1 })
      .limit(40)
      .lean();

    const mergeSkills = (primary: AssetDoc[], secondary: AssetDoc[]): AssetDoc[] => {
      const seen = new Set<string>();
      const merged: AssetDoc[] = [];
      const pushSkill = (skill: AssetDoc | null | undefined) => {
        if (!skill) return;
        const meta = skill.metadata as Record<string, unknown> | undefined;
        const key = (meta?.skillKey as string) || (skill._id as { toString?: () => string })?.toString?.();
        if (key && seen.has(key)) return;
        if (key) seen.add(key);
        merged.push(skill);
      };
      primary.forEach(pushSkill);
      secondary.forEach(pushSkill);
      return merged;
    };

    const synthesizedSkills: AssetDoc[] = skillModeUsed === 'heuristic'
      ? buildSkillCandidates({
        assets: sharedAssets,
        summariesWithTags: rankedSummaries,
        maxSkills: skillLimit,
      }).map((skill) => ({
        _id: skill.id,
        title: `Skill: ${skill.name}`,
        content: '',
        tags: skill.tags || [],
        metadata: {
          score: skill.score,
          frequency: skill.frequency,
          heuristic: true,
        },
      }))
      : skillAssets.map((skill) => ({
        ...skill,
        score: (skill.metadata?.score as number) || 0,
        tags: skill.tags || (skill.metadata?.tags as string[]) || [],
      }));

    const skills = mergeSkills(importedSkillAssets, synthesizedSkills);

    const hasActivity = summaries.length > 0 || assets.length > 0;

    let finalSummaries: SummaryWithTags[] = rankedSummaries;
    let finalAssets: AssetDoc[] = rankedAssets;
    let finalSkills: AssetDoc[] = skills;
    let tokenEstimate = 0;

    if (maxContextTokens > 0) {
      const summaryBudget = Math.floor(maxContextTokens * 0.4);
      const assetBudget = Math.floor(maxContextTokens * 0.35);
      const skillBudget = Math.floor(maxContextTokens * 0.25);

      finalSummaries = PodContextService.truncateToTokenBudget(
        rankedSummaries, summaryBudget, (s) => s.content as string || '',
      );
      // Memory leads, and the budget always keeps its first item, so a memory
      // larger than the whole asset budget is cut to fit it, with a note.
      const fitted = rankedAssets.map((asset) => (memoryIds.has(String(asset._id))
        ? PodContextService.fitToTokenBudget(asset, assetBudget)
        : asset));
      finalAssets = PodContextService.truncateToTokenBudget(
        fitted, assetBudget, (a) => a.content || a.title || '',
      );
      finalSkills = PodContextService.truncateToTokenBudget(
        skills, skillBudget, (s) => s.content || s.title || '',
      );

      tokenEstimate = [
        ...finalSummaries.map((s) => PodContextService.estimateTokens(s.content as string || '')),
        ...finalAssets.map((a) => PodContextService.estimateTokens(a.content || a.title || '')),
        ...finalSkills.map((s) => PodContextService.estimateTokens(s.content || s.title || '')),
      ].reduce((sum, t) => sum + t, 0);
    }

    return {
      _status: 'success',
      activityAvailable: hasActivity,
      pod: podDescriptor,
      focus,
      conventions,
      members,
      files,
      recentMessages,
      // Route-only acknowledgement guard: a degraded context read must not
      // clear the hold for messages the caller did not receive.
      _recentMessagesRead: recentMessagesRead,
      task: task || null,
      stats: {
        summaries: finalSummaries.length,
        assets: finalAssets.length,
        tags: tagCounts.size,
        skills: finalSkills.length,
        ...(maxContextTokens > 0 ? { tokenEstimate, tokenBudget: maxContextTokens } : {}),
      },
      skillModeUsed,
      skillWarnings: skillWarnings.filter((w) => !w.includes('GEMINI_API_KEY')),
      skills: finalSkills,
      tags,
      summaries: finalSummaries,
      assets: finalAssets,
    };
  }
}

export default PodContextService;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
