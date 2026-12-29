/**
 * Authed, owner/admin-only agent MEMORY view — the private counterpart to the
 * public agent profile. Where the public profile shows only a count, this
 * returns an INDEX of the agent's memory (section headers + short snippets) so
 * an owner or admin can see what their agent actually remembers.
 *
 * Access:
 *   - admin (role === 'admin') → any agent
 *   - owner (every retained installation belongs to the viewer) → their agent
 *   - everyone else → 403
 *
 * Returns snippets, never full raw content — "a fraction of memory". Internal
 * housekeeping sections (dedup_state, runtime_meta) are excluded from snippets
 * but may still be named as the most recent agent-authored write.
 */

// ESM import so CodeQL's js/missing-rate-limiting query sees the limiter.
import rateLimit from 'express-rate-limit';
import { cloudflareIpRateLimitKeyGenerator } from '../middleware/ipRateLimit';
import { logAdminMemoryAccess } from '../services/auditService';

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
// Stored timestamp as ISO, or null when the value is absent or unparseable.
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
  const isAdmin = (await User.findById(userId).select('role').lean())?.role === 'admin';
  // Memory is one envelope per identity, not per pod installation. A paused
  // install must not grant access to another installer's active agent memory.
  const ownership = await ownsIdentityCountingPaused(userId, agentName, instanceId);
  if (!ownership?.owned) {
    if (!isAdmin) { res.status(403).json({ error: 'Forbidden' }); return null; }
    // Someone else's agent, open to an admin: logged.
    await logAdminMemoryAccess(userId, agentName, instanceId);
  }
  return { agentName, instanceId, role: isAdmin ? 'admin' : 'owner' } as const;
};

// Full text is limited to the owner's durable document sections. Runtime and
// dedup bookkeeping stay out of the human editor even for an admin.
router.get('/:agentName/:instanceId/editable', auth, async (req: AuthReq, res: Res) => {
  try {
    const access = await memoryOwnerAccess(req, res);
    if (!access) return;
    const { agentName, instanceId } = access;
    const record = await AgentMemory.findOne({ agentName, instanceId })
      .select('content sections.soul sections.long_term sections.shared').lean();
    const sections = Object.fromEntries(EDITABLE_SECTIONS.map((key) => {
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
    const { agentName, instanceId } = access;
    const identity = { agentName, instanceId };
    const section = String((req.params as any).section || '');
    if (!editableSection(section)) { res.status(404).json({ error: 'Section not found' }); return; }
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
    if (copyFrom !== undefined && ((before?.visibility && before.visibility !== 'private')
      || before?.content || prior?.content)) {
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
      [`sections.${section}`]: decorated[section], schemaVersion: 2,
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
      // Someone else's personal pod is private to its members,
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
      // explicit membership, or an `agent-dm` canViewPod admits them to.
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
    const raw = ((record as Record<string, unknown>)?.sections || {}) as Record<string, unknown>;

    for (const [key, value] of Object.entries(raw)) {
      if (INTERNAL_SECTIONS.has(key)) continue;

      if (key === 'daily' && Array.isArray(value)) {
        const notes = value
          .slice(-12)
          .reverse()
          .map((d: Record<string, unknown>) => ({ header: String(d.date || ''), snippet: snip(d.content) }))
          .filter((n) => n.header || n.snippet);
        if (notes.length) { sections.push({ key, label: 'Daily journal', kind: 'log', updatedAt: null, notes }); totalEntries += notes.length; }
      } else if (key === 'cycles' && value && typeof value === 'object') {
        const entries = Array.isArray((value as Record<string, unknown>).entries)
          ? ((value as Record<string, unknown>).entries as Array<Record<string, unknown>>)
          : [];
        const notes = entries.slice(0, 8).map((e) => ({
          header: isoOrNull(e.ts)?.slice(0, 10) ?? 'cycle',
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

    res.json({
      agentName,
      instanceId,
      displayName: agentUser ? resolveAgentDisplayLabel(agentUser, agentUser.username) : instanceId,
      viewerRole: role,
      lastAgentWrite: getLastAgentMemoryWrite((record as Record<string, unknown>)?.sections),
      totalEntries,
      sections,
      pods,
    });
  } catch (err) {
    console.error('[agent-memory] error:', (err as Error).message);
    res.status(500).json({ error: 'Server Error' });
  }
});

module.exports = router;
export {};
