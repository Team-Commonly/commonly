/**
 * Authed, owner/admin-only agent MEMORY view — the private counterpart to the
 * public agent profile. Where the public profile shows only a count, this
 * returns an INDEX of the agent's memory (section headers + short snippets) so
 * an owner or admin can see what their agent actually remembers.
 *
 * Access:
 *   - owner (every retained installation belongs to the viewer) → their agent
 *   - admin (role === 'admin') who isn't its owner → any agent, agent-wide
 *     memory and counts only, read-only beyond soul
 *   - everyone else → 403
 *
 * Returns snippets, never full raw content — "a fraction of memory". Internal
 * housekeeping sections (dedup_state, runtime_meta) are excluded from snippets
 * but may still be named as the most recent agent-authored write.
 */

// ESM import so CodeQL's js/missing-rate-limiting query sees the limiter.
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const express = require('express');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentMemory = require('../models/AgentMemory');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DM_POD_TYPES_GUARD, resolveAgentDisplayLabel } = require('../services/agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DMService = require('../services/dmService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isPersonalPodType } = require('../services/podTypePolicyService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ownsIdentityCountingPaused } = require('../services/runtimeIdentityOwnership');
const {
  getLastAgentMemoryWrite, BOOKKEEPING_SECTIONS,
  stampSectionsForWrite, decorateSectionsWithProvenance,
} = require('../services/agentMemoryService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PodAsset = require('../models/PodAsset');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { podLocalNotesAllowed, labelNotes, sourceKind } = require('../services/agentMemoryScope');
const { nextSyncVersion } = require('../services/syncVersion');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { IDENTITY_COLLATION } = require('../services/agentInstallationIdentity');

// F775 (ADR-003 amendment §A8): what each viewer sees of the agent's notes.
// Agent-wide memory (soul) for owner and admin. Held memory (written before
// pods had memory, or with no pod) and owner-private notes for the owner only.
// A pod's notes for a viewer who is a member of that pod now; counts for every
// other pod. Only the owner deletes.
const AGENT_WIDE_VIEW_SECTIONS: ReadonlySet<string> = new Set(['soul']);
const NOTE_ROW = (agentName: string, instanceId: string) => ({
  type: 'agent-note',
  'metadata.scope': 'agent',
  'metadata.agentName': agentName,
  'metadata.instanceId': instanceId,
  'note.status': { $in: ['current', 'pending'] },
});
const isMemberOf = (pod: { members?: unknown[] } | undefined, userId: string | undefined): boolean => Boolean(userId)
  && (pod?.members || []).some((member) => String((member as { _id?: unknown })?._id ?? member) === userId);

interface AuthReq {
  user?: { id?: string };
  userId?: string;
  params?: { agentName?: string; instanceId?: string };
}
interface Res {
  status: (n: number) => Res;
  json: (d: unknown) => Res | void;
}

const getUserId = (req: AuthReq): string | undefined => req.user?.id || req.userId;
const SNIPPET = 180;
const snip = (s: unknown): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > SNIPPET ? `${t.slice(0, SNIPPET)}…` : t;
};
// Section last-write time as ISO, or null when the stored value is absent or unparseable.
const isoOrNull = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  const d = new Date(v as string | number | Date);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// Sections that are internal housekeeping, never shown as "memory". Shared with
// the service so the public profile's durable/bookkeeping split and this
// exclusion cannot drift apart.
const INTERNAL_SECTIONS: ReadonlySet<string> = BOOKKEEPING_SECTIONS;

// Parse a markdown blob into an index of its `#`/`##` headers + the snippet of
// text that follows each. Falls back to one untitled note if there are no
// headers. Returns [] for empty content.
const indexMarkdown = (content: string): Array<{ header: string; snippet: string }> => {
  const text = String(content || '').trim();
  if (!text) return [];
  const lines = text.split('\n');
  const notes: Array<{ header: string; snippet: string }> = [];
  let current: { header: string; body: string[] } | null = null;
  const flush = () => {
    if (current) notes.push({ header: current.header, snippet: snip(current.body.join(' ')) });
  };
  for (const line of lines) {
    const h = line.match(/^#{1,3}\s+(.*)$/);
    if (h) {
      flush();
      current = { header: h[1].trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    } else if (line.trim()) {
      // Preamble before any header → an "Overview" note.
      current = { header: 'Overview', body: [line] };
    }
  }
  flush();
  return notes.slice(0, 20);
};

/**
 * Short excerpts of the sections a CAP driver saved in a pod (F775): the
 * long-term index lines, then the daily dates, newest first. At most 10.
 */
const SECTION_SNIPPETS = 10;
const sectionSnippetsOf = (row: { content?: string; note?: { sections?: Record<string, any> } } | null): string[] => {
  const sections = row?.note?.sections || {};
  const longTerm = typeof sections.long_term?.content === 'string' ? sections.long_term.content : row?.content || '';
  const lines = indexMarkdown(longTerm).map((note) => (note.snippet ? `${note.header}: ${note.snippet}` : note.header));
  const days = (Array.isArray(sections.daily) ? sections.daily : [])
    .map((entry: { date?: unknown }) => String(entry?.date || '')).filter(Boolean).sort().reverse();
  return [...lines, ...days].slice(0, SECTION_SNIPPETS);
};

/**
 * Every entry of an owner-private group (`owner_dm`, `nopod`) as the screen
 * lists it: long_term (or a v1 content) by its headers, then each daily
 * entry, the shared section and each relationship. A CAP write there can hold
 * any writable section, and each must show on the owner's screen.
 */
const ownerPrivateEntriesOf = (group: Record<string, any>): Array<{ header: string; snippet: string }> => {
  const entries = indexMarkdown(String(group.long_term?.content ?? group.content ?? ''));
  (Array.isArray(group.daily) ? group.daily : []).slice(-12).reverse().forEach((entry: Record<string, unknown>) => {
    if (entry?.date || entry?.content) entries.push({ header: String(entry.date || ''), snippet: snip(entry.content) });
  });
  if (String(group.shared?.content || '').trim()) entries.push({ header: 'Shared', snippet: snip(group.shared.content) });
  (Array.isArray(group.relationships) ? group.relationships : []).forEach((entry: Record<string, unknown>) => {
    if (entry?.otherInstanceId || entry?.notes) entries.push({ header: String(entry.otherInstanceId || ''), snippet: snip(entry.notes) });
  });
  return entries;
};

// IP-keyed limiter, FIRST middleware on the router — blunts scraping/enumeration
// even though the route is auth-gated. Skipped in tests. (CodeQL js/missing-rate-limiting.)
const memoryRateLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req: unknown) => cloudflareIpRateLimitKeyGenerator(req as never),
  handler: (_req: unknown, res: Res) => res.status(429).json({ code: 'rate_limited' }),
});

const router: ReturnType<typeof express.Router> = express.Router();
router.use(memoryRateLimit);

const EDITABLE_SECTIONS = ['soul', 'long_term', 'shared'] as const;
const editableSection = (value: string): value is typeof EDITABLE_SECTIONS[number] => (
  EDITABLE_SECTIONS.includes(value as typeof EDITABLE_SECTIONS[number])
);

const memoryOwnerAccess = async (req: AuthReq, res: Res) => {
  const userId = getUserId(req);
  if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  const agentName = String(req.params?.agentName || '').trim().toLowerCase();
  const instanceId = String(req.params?.instanceId || 'default').trim() || 'default';
  if (!agentName) { res.status(404).json({ error: 'Not found' }); return null; }
  // Memory is one envelope per identity, not per pod installation. A paused
  // install must not grant access to another installer's active agent memory.
  // An admin who owns the agent reads it as its owner; any other admin gets
  // the admin view (agent-wide memory only).
  const ownership = await ownsIdentityCountingPaused(userId, agentName, instanceId);
  if (ownership.owned) return { agentName, instanceId, role: 'owner' } as const;
  if ((await User.findById(userId).select('role').lean())?.role === 'admin') {
    return { agentName, instanceId, role: 'admin' } as const;
  }
  res.status(403).json({ error: 'Forbidden' }); return null;
};

// Full text is limited to the owner's durable document sections. Runtime and
// dedup bookkeeping stay out of the human editor even for an admin. An admin
// who doesn't own the agent gets agent-wide memory (soul) only: held memory
// (long_term, shared and the envelope's content) may hold any pod's
// conversation, and there is no admin bypass (ADR-003 §A8).
router.get('/:agentName/:instanceId/editable', auth, async (req: AuthReq, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    const { agentName, instanceId, role } = access;
    const visible = EDITABLE_SECTIONS.filter((key) => role === 'owner' || AGENT_WIDE_VIEW_SECTIONS.has(key));
    const record = await AgentMemory.findOne({ agentName, instanceId })
      .select(role === 'owner' ? 'content sections.soul sections.long_term sections.shared' : 'sections.soul').lean();
    const sections = Object.fromEntries(visible.map((key) => {
      const section = record?.sections?.[key];
      return [key, { content: section?.content ?? (key === 'long_term' ? record?.content || '' : ''),
        updatedAt: section?.updatedAt || null,
        visibility: section?.visibility || 'private' }];
    }));
    res.json({ sections });
  } catch (error) {
    console.error('[agent-memory] editor read failed:', (error as Error).message);
    res.status(500).json({ error: 'Failed to load memory' });
  }
});

router.patch('/:agentName/:instanceId/editable/:section', auth, async (req: AuthReq & { body?: any }, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    const { agentName, instanceId, role } = access;
    const identity = { agentName, instanceId };
    const section = String((req.params as any).section || '');
    if (!editableSection(section)) { res.status(404).json({ error: 'Section not found' }); return; }
    if (role !== 'owner' && !AGENT_WIDE_VIEW_SECTIONS.has(section)) {
      res.status(403).json({ error: 'Only the agent\'s owner can edit this memory' }); return;
    }
    const { expectedUpdatedAt, copyFrom } = req.body || {};
    let { content } = req.body || {};
    if (copyFrom !== undefined) {
      if (section !== 'long_term' || content !== undefined
        || typeof copyFrom?.agentName !== 'string' || !copyFrom.agentName.trim()
        || typeof copyFrom?.instanceId !== 'string' || !copyFrom.instanceId.trim()) {
        res.status(400).json({ error: 'A source agent and instance are required for long-term memory copy' }); return;
      }
      const sourceAccess = await memoryOwnerAccess({ ...req, params: copyFrom }, res);
      if (!sourceAccess) return;
      // A copy reads the source's held text, which only its owner may read.
      if (sourceAccess.role !== 'owner') {
        res.status(403).json({ error: 'Only the source agent\'s owner can copy its memory' }); return;
      }
      const source = await AgentMemory.findOne({ agentName: sourceAccess.agentName, instanceId: sourceAccess.instanceId })
        .select('content sections.long_term').lean();
      content = source?.sections?.long_term?.content ?? source?.content ?? '';
    }
    if (typeof content !== 'string' || (copyFrom === undefined && Buffer.byteLength(content, 'utf8') > 64 * 1024)) {
      res.status(400).json({ error: 'Memory content must be at most 64 KB' }); return;
    }
    if (expectedUpdatedAt !== null && (typeof expectedUpdatedAt !== 'string'
      || Number.isNaN(new Date(expectedUpdatedAt).getTime()))) {
      res.status(400).json({ error: 'Expected memory revision required' }); return;
    }
    const prior = await AgentMemory.findOne(identity).select('content sections').lean();
    const before = prior?.sections?.[section] || (section === 'long_term' && prior?.content
      ? { content: prior.content, visibility: 'private' } : null);
    // Copies never widen private memory or replace an existing local note.
    // F775: a runtime's notes for its pod live in that pod's row, so they count too.
    const podMemory = copyFrom !== undefined && await PodAsset.exists({
      type: 'agent-note', 'metadata.scope': 'agent', 'metadata.agentName': agentName,
      'metadata.instanceId': instanceId, 'note.kind': 'envelope',
      $or: [{ content: { $nin: ['', null] } }, { 'note.sections': { $exists: true, $ne: {} } }],
    });
    if (copyFrom !== undefined && ((before?.visibility && before.visibility !== 'private')
      || before?.content || prior?.content || podMemory)) {
      res.status(409).json({ error: 'Memory copy requires an empty private target' }); return;
    }
    const priorRevision = before?.updatedAt ? new Date(before.updatedAt).toISOString() : null;
    if (priorRevision !== expectedUpdatedAt) {
      res.status(409).json({ error: 'Memory changed since you opened it' }); return;
    }
    const incoming = stampSectionsForWrite({ [section]: {
      content, visibility: before?.visibility || 'private',
    } });
    const priorSections = before && !prior?.sections?.[section]
      ? { ...(prior?.sections || {}), [section]: before } : prior?.sections;
    const decorated = decorateSectionsWithProvenance(priorSections, incoming, { via: 'memory-owner' });
    const revisionPath = `sections.${section}.updatedAt`;
    // Runtime v1 writes only change content, leaving the section revision intact.
    // Include that mirror in copy CAS so a late legacy write cannot be erased.
    const query = { ...identity,
      ...(copyFrom !== undefined ? { content: prior?.content ?? null } : {}),
      [revisionPath]: expectedUpdatedAt === null
        ? { $exists: false } : new Date(expectedUpdatedAt) };
    const update: Record<string, unknown> = {
      [`sections.${section}`]: decorated[section], schemaVersion: 2, syncVersion: nextSyncVersion(),
    };
    if (section === 'long_term') update.content = content;
    const saved = await AgentMemory.findOneAndUpdate(query, {
      $set: update, $unset: { lastSyncKey: 1, lastSyncAt: 1 },
    }, { returnDocument: 'after', upsert: expectedUpdatedAt === null, runValidators: true });
    if (!saved) { res.status(409).json({ error: 'Memory changed since you opened it' }); return; }
    const current = saved.sections?.[section];
    res.json({ section, content: current?.content || '', updatedAt: current?.updatedAt || null,
      visibility: current?.visibility || 'private' });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      res.status(409).json({ error: 'Memory changed since you opened it' }); return;
    }
    console.error('[agent-memory] editor write failed:', (error as Error).message);
    res.status(500).json({ error: 'Failed to save memory' });
  }
});

// GET /api/agent-memory/:agentName/:instanceId? — owner/admin memory index.
router.get('/:agentName/:instanceId?', auth, async (req: AuthReq, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    const { agentName, instanceId, role } = access;

    const agentUser = await User.findOne({
      isBot: true,
      'botMetadata.agentName': agentName,
      'botMetadata.instanceId': instanceId,
    }).select('username botMetadata').lean();

    // ── Pods this agent is in — ALL pods (owner/admin view), each with last
    // activity + the agent's own last message there, sorted most-active first. ──
    const installs = await AgentInstallation.find({ agentName, instanceId, status: { $ne: 'uninstalled' } })
      .select('podId installedBy').lean();
    const installedPodIds = Array.from(new Set((installs as Array<{ podId?: unknown }>)
      .map((i) => (i?.podId ? String(i.podId) : '')).filter(Boolean)));
    let pods: unknown[] = [];
    if (installedPodIds.length) {
      const viewerId = String(getUserId(req) || '');
      const podDocs = await Pod.find({ _id: { $in: installedPodIds } }).select('name type members').lean();
      const metaById = new Map((podDocs as Array<{ _id: unknown; name?: string; type?: string; members?: unknown[] }>)
        .map((p) => {
          const isMember = Array.isArray(p.members) && p.members.some((m) => String(m) === viewerId);
          return [String(p._id), { name: p.name || 'pod', type: p.type || '', isMember }];
        }));
      // Someone else's DM with this agent isn't the owner's to list: a DM's row
      // doesn't count in the check above, so it can sit under this view.
      const closedDms = new Set<string>();
      await Promise.all((podDocs as Array<{ _id: unknown; type?: string; members?: unknown[] }>).map(async (pod) => {
        if (DM_POD_TYPES_GUARD.has(String(pod.type)) && !await DMService.canViewPod(viewerId, pod)) {
          closedDms.add(String(pod._id));
        }
      }));
      // Someone else's agent-room or agent-admin pod is private to its members,
      // admins included (adminRoleReachesPod): it stays out of the list, so a
      // non-member sees neither its id nor its name (#4576). An agent-admin row
      // the viewer installed stays theirs after they leave the pod, as in the
      // settings listing; an agent-room is listed to members only, as there.
      const installedByViewer = new Set<string>((installs as Array<{ podId?: unknown; installedBy?: unknown }>)
        .filter((i) => viewerId && i?.podId && String(i.installedBy || '') === viewerId)
        .map((i) => String(i.podId)));
      const membersOnly = new Set<string>((podDocs as Array<{ _id: unknown; type?: string }>)
        .filter((pod) => isPersonalPodType(pod.type) && pod.type !== 'agent-dm'
          && !metaById.get(String(pod._id))?.isMember
          && !(pod.type === 'agent-admin' && installedByViewer.has(String(pod._id))))
        .map((pod) => String(pod._id)));
      const podIds = installedPodIds
        .filter((podId) => !closedDms.has(podId) && !membersOnly.has(podId));
      // Only fetch the agent's last message for pods the viewer is allowed to read:
      // explicit membership, or a viewable `agent-dm` (ADR-001 §3.7 fan-out).
      const canReadPodMeta = (meta?: { type: string; isMember: boolean }): boolean => Boolean(
        meta && (meta.isMember || meta.type === 'agent-dm'),
      );
      const readablePodIds = podIds.filter((pid) => canReadPodMeta(metaById.get(pid)));
      let lastActiveById = new Map<string, unknown>();
      let lastMsgById = new Map<string, { content: string; createdAt: unknown }>();
      try {
        const acts = await PGMessage.findMostRecentPodActivity(podIds, new Date(0));
        lastActiveById = new Map((acts as Array<{ podId: string; lastAt: unknown }>).map((a) => [String(a.podId), a.lastAt]));
        if (agentUser?._id && readablePodIds.length) {
          const msgs = await PGMessage.findLastMessageByUserPerPod(agentUser._id, readablePodIds);
          lastMsgById = new Map((msgs as Array<{ podId: string; content: string; createdAt: unknown }>)
            .map((mm) => [String(mm.podId), { content: mm.content, createdAt: mm.createdAt }]));
        }
      } catch { /* PG unavailable — still list pods, just without activity/message */ }
      pods = podIds.map((pid) => {
        const meta = metaById.get(pid) || { name: 'pod', type: '', isMember: false };
        const canReadPod = canReadPodMeta(meta);
        const lm = canReadPod ? lastMsgById.get(pid) : undefined;
        return {
          id: pid,
          name: meta.name,
          type: meta.type,
          lastActive: lastActiveById.get(pid) || null,
          lastMessage: lm ? { snippet: snip(lm.content), at: lm.createdAt } : null,
        };
      }).sort((a: any, b: any) => new Date((b.lastActive as string) || 0).getTime() - new Date((a.lastActive as string) || 0).getTime());
    }

    const record = await AgentMemory.findOne({ agentName, instanceId })
      .select('sections')
      .lean();

    const sections: Array<{ key: string; label: string; kind: string; updatedAt: string | null; notes: unknown[] }> = [];
    let totalEntries = 0;
    // F775: cycles saved with no pod are owner-private, shown with what was saved with no pod below.
    let noPodCycles: Array<Record<string, unknown>> = [];
    const raw = ((record as Record<string, unknown>)?.sections || {}) as Record<string, unknown>;

    for (const [key, value] of Object.entries(raw)) {
      if (INTERNAL_SECTIONS.has(key)) continue;
      // F775: shown in their own groups below.
      if (key === 'owner_notes' || key === 'nopod' || key === 'owner_dm' || key === 'system_exchanges') continue;

      if (key === 'daily' && Array.isArray(value)) {
        const notes = value
          .slice(-12)
          .reverse()
          .map((d: Record<string, unknown>) => ({ header: String(d.date || ''), snippet: snip(d.content) }))
          .filter((n) => n.header || n.snippet);
        if (notes.length) { sections.push({ key, label: 'Daily journal', kind: 'log', updatedAt: null, notes }); totalEntries += notes.length; }
      } else if (key === 'cycles' && value && typeof value === 'object') {
        const stored = Array.isArray((value as Record<string, unknown>).entries)
          ? ((value as Record<string, unknown>).entries as Array<Record<string, unknown>>)
          : [];
        noPodCycles = stored.filter((e) => e?.noPod === true).slice(0, 8);
        // Held cycles are the untagged ones from before pods had memory. A
        // cycle with a pod is that pod's memory (pickPodEntries), so it is
        // never shown here, outside the membership and listed-pod gate.
        const entries = stored.filter((e) => !e?.podId && e?.noPod !== true);
        const notes = entries.slice(0, 8).map((e) => ({
          header: e.ts ? String(e.ts).slice(0, 10) : 'cycle',
          snippet: snip(e.content),
        }));
        if (notes.length) { sections.push({ key, label: 'Heartbeat cycles', kind: 'log', updatedAt: null, notes }); totalEntries += notes.length; }
      } else if (value && typeof value === 'object' && 'content' in (value as Record<string, unknown>)) {
        // long_term (and any future doc-shaped section) → index its headers.
        const notes = indexMarkdown(String((value as Record<string, unknown>).content || ''));
        const label = key === 'long_term' ? 'Long-term memory' : key.replace(/_/g, ' ');
        const updatedAt = isoOrNull((value as Record<string, unknown>).updatedAt);
        if (notes.length) { sections.push({ key, label, kind: 'doc', updatedAt, notes }); totalEntries += notes.length; }
      }
    }

    // F775: per-pod notes. Every pod the agent has notes in, installed now or
    // not, since a note outlives the agent leaving its pod. A pod also counts
    // when it holds only the sections a CAP driver saved there (one row,
    // note.kind 'envelope'): `total` counts notes, `sections` says that row is there.
    const viewerId = getUserId(req);
    const isNote = { $eq: ['$note.kind', 'note'] };
    const counts = await PodAsset.aggregate([
      { $match: { ...NOTE_ROW(agentName, instanceId), 'note.kind': { $in: ['note', 'envelope'] } } },
      { $group: {
        _id: '$podId',
        total: { $sum: { $cond: [isNote, 1, 0] } },
        pending: { $sum: { $cond: [{ $and: [isNote, { $eq: ['$note.status', 'pending'] }] }, 1, 0] } },
        sections: { $max: { $cond: [{ $eq: ['$note.kind', 'envelope'] }, true, false] } },
      } },
    ]) as Array<{ _id: unknown; total: number; pending: number; sections: boolean }>;
    const notePodIds = counts.map((row) => String(row._id));
    const allPodIds = Array.from(new Set([...notePodIds, ...installedPodIds]));
    const notePods = allPodIds.length
      ? await Pod.find({ _id: { $in: allPodIds } }).select('name type members publicRead communityListed').lean() as Array<Record<string, any>>
      : [];
    const podById = new Map(notePods.map((pod) => [String(pod._id), pod]));
    const installedSet = new Set(installedPodIds);
    const podNotes = await Promise.all(counts.map(async (row) => {
      const podId = String(row._id);
      const pod = podById.get(podId);
      const member = isMemberOf(pod, viewerId);
      // Someone else's DM or admin pod is private to its members (#4576): it is
      // never named to anyone else, and an admin sees only its count. The owner
      // keeps the id, which is what "Delete all" there is addressed by.
      const membersOnly = !member && isPersonalPodType(pod?.type);
      const base = {
        podId: membersOnly && role !== 'owner' ? null : podId,
        // A pod the viewer isn't in is named only for the owner.
        name: member || (role === 'owner' && pod && !membersOnly) ? pod?.name || 'pod' : null,
        type: pod?.type || null,
        installed: installedSet.has(podId),
        total: row.total,
        pending: row.pending,
        sections: Boolean(row.sections),
        canDelete: role === 'owner',
      };
      // Text only for a member, and only while the pod keeps notes: while it
      // is public or listed they are hidden, as in pod search (§A1).
      if (!member || !podLocalNotesAllowed(pod)) return base;
      const rows = await PodAsset.find({ ...NOTE_ROW(agentName, instanceId), 'note.kind': 'note', podId })
        .sort({ createdAt: -1, _id: -1 }).limit(100).select('content createdAt note').lean();
      const notes = await labelNotes({ notes: rows, ownerNotes: [], sections: {}, content: '', scope: { kind: 'pod', podId } });
      if (!row.sections) return { ...base, notes };
      const saved = await PodAsset.findOne({ ...NOTE_ROW(agentName, instanceId), 'note.kind': 'envelope', podId })
        .select('content note.sections').lean() as { content?: string; note?: { sections?: Record<string, any> } } | null;
      return { ...base, notes, sectionSnippets: sectionSnippetsOf(saved) };
    }));
    // Notes the viewer may see, beside totalEntries (which counts envelope
    // section entries only and drives the memory page's own counts).
    const podNoteTotal = podNotes.reduce((sum, row) => sum + row.total, 0);
    const memoryOffPods = installedPodIds
      .map((podId) => podById.get(podId))
      .filter((pod) => pod && !podLocalNotesAllowed(pod) && (role === 'owner' || isMemberOf(pod, viewerId)))
      .map((pod) => ({ podId: String(pod!._id), name: pod!.name || 'pod' }));

    // Owner-private notes and held memory are the owner's alone.
    const ownerEntries = role === 'owner'
      ? ((raw.owner_notes as { entries?: Array<Record<string, unknown>> } | undefined)?.entries || [])
      : [];
    const asOwnerNote = (entry: Record<string, unknown>) => ({
      id: String(entry.id),
      text: String(entry.content || ''),
      date: isoOrNull(entry.ts),
      status: entry.status === 'current' ? 'confirmed' : 'unconfirmed',
      fromKind: sourceKind(entry.causedByKind as string | undefined),
    });
    const ownerNotes = ownerEntries.filter((entry) => entry.via !== 'placement').map(asOwnerNote);
    const placedHeld = ownerEntries.filter((entry) => entry.via === 'placement').map(asOwnerNote);
    const nopod = (raw.nopod || {}) as Record<string, any>;
    if (role === 'owner') {
      const notes = [
        ...ownerPrivateEntriesOf(nopod),
        ...noPodCycles.map((e) => ({ header: isoOrNull(e.ts)?.slice(0, 10) ?? 'cycle', snippet: snip(e.content) })),
      ];
      if (notes.length) {
        sections.push({ key: 'nopod', label: 'Saved with no pod', kind: 'doc', updatedAt: isoOrNull(nopod.long_term?.updatedAt), notes });
        totalEntries += notes.length;
      }
    }
    // What a CAP driver saved in the owner's own DM: owner-private, and not from before pods had memory.
    const ownerDm = (raw.owner_dm || {}) as Record<string, any>;
    if (role === 'owner') {
      const notes = ownerPrivateEntriesOf(ownerDm);
      if (notes.length) {
        sections.push({ key: 'owner_dm', label: 'Saved in your DM', kind: 'doc', updatedAt: isoOrNull(ownerDm.long_term?.updatedAt), notes });
        totalEntries += notes.length;
      }
    }
    // An admin sees agent-wide memory only: held memory may hold any pod's conversation.
    const visibleSections = role === 'owner'
      ? sections
      : sections.filter((section) => AGENT_WIDE_VIEW_SECTIONS.has(section.key));

    res.json({
      agentName,
      instanceId,
      displayName: agentUser ? resolveAgentDisplayLabel(agentUser, agentUser.username) : instanceId,
      viewerRole: role,
      lastAgentWrite: getLastAgentMemoryWrite((record as Record<string, unknown>)?.sections),
      totalEntries: visibleSections.reduce((sum, section) => sum + section.notes.length, 0),
      noteCount: role === 'owner' ? podNoteTotal + ownerNotes.length + placedHeld.length : podNoteTotal,
      sections: visibleSections,
      pods,
      podNotes,
      ownerNotes,
      fromBefore: {
        // Owner-private memory saved since pods had memory isn't from before them.
        sections: visibleSections.filter((section) => !AGENT_WIDE_VIEW_SECTIONS.has(section.key) && section.key !== 'owner_dm' && section.key !== 'nopod'),
        notes: placedHeld,
      },
      memoryOffPods,
    });
  } catch (err) {
    console.error('[agent-memory] error:', (err as Error).message);
    res.status(500).json({ error: 'Server Error' });
  }
});

// F775: the owner deletes one note (a pod note, or an owner-private one by id).
router.delete('/:agentName/:instanceId/notes/:noteId', auth, async (req: AuthReq, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    if (access.role !== 'owner') { res.status(403).json({ error: 'Only the agent\'s owner can delete its notes' }); return; }
    const { agentName, instanceId } = access;
    const noteId = String((req.params as Record<string, unknown>)?.noteId || '');
    let deleted = 0;
    if (/^[0-9a-f]{24}$/i.test(noteId)) {
      deleted = (await PodAsset.deleteOne({ _id: noteId, ...NOTE_ROW(agentName, instanceId), 'note.kind': 'note' })).deletedCount || 0;
    }
    if (!deleted) {
      const result = await AgentMemory.updateOne(
        { agentName, instanceId, 'sections.owner_notes.entries.id': noteId },
        { $pull: { 'sections.owner_notes.entries': { id: noteId } } },
      );
      deleted = result.modifiedCount || 0;
    }
    if (!deleted) { res.status(404).json({ error: 'Note not found' }); return; }
    res.json({ ok: true, deleted });
  } catch (error) {
    console.error('[agent-memory] note delete failed:', (error as Error).name || 'Error');
    res.status(500).json({ error: 'Failed to delete note' });
  }
});

// F775: Delete all of the agent's notes in one pod, the way out for a pod the
// owner can only see as a count. It takes the sections a CAP driver saved
// there too (the pod's 'envelope' row), and says what it took.
router.delete('/:agentName/:instanceId/pods/:podId/notes', auth, async (req: AuthReq, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    if (access.role !== 'owner') { res.status(403).json({ error: 'Only the agent\'s owner can delete its notes' }); return; }
    const { agentName, instanceId } = access;
    const podId = String((req.params as Record<string, unknown>)?.podId || '');
    if (!/^[0-9a-f]{24}$/i.test(podId)) { res.status(400).json({ error: 'Invalid pod' }); return; }
    const inPod = {
      podId, type: 'agent-note', 'metadata.scope': 'agent', 'metadata.agentName': agentName, 'metadata.instanceId': instanceId,
    };
    const notes = (await PodAsset.deleteMany({ ...inPod, 'note.kind': { $ne: 'envelope' } })).deletedCount || 0;
    const envelopeRows = (await PodAsset.deleteMany({ ...inPod, 'note.kind': 'envelope' })).deletedCount || 0;
    // The cycles it logged there (and what it recorded of exchanges there) are
    // that pod's memory too, kept on the agent's record.
    const pulled = await AgentMemory.updateOne(
      { agentName, instanceId },
      { $pull: { 'sections.cycles.entries': { podId }, 'sections.system_exchanges.entries': { surfacePodId: podId } } },
    ).collation(IDENTITY_COLLATION);
    const sections = envelopeRows > 0 || (pulled.modifiedCount || 0) > 0;
    res.json({ ok: true, deleted: notes + envelopeRows, notes, sections });
  } catch (error) {
    console.error('[agent-memory] pod notes delete failed:', (error as Error).name || 'Error');
    res.status(500).json({ error: 'Failed to delete notes' });
  }
});

module.exports = router;
export {};
