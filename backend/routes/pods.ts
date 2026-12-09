import { podMemberPopulate } from '../services/podMemberPopulate';
import { attachWorkRecords } from '../services/agentWorkState';
import { closeAgentRoom, reopenAgentRoom } from '../services/agentRoomCloseService';
import { addPodMemberByUsername } from '../services/podMemberAddService';
import { noteUnsandboxedPodSettingsChange, podQualifiesForUnsandboxed } from '../services/unsandboxedPodLineService';
import path from 'path';
import fs from 'fs';
import { createHash, randomBytes } from 'crypto';
import { getObjectStore } from '../services/objectStore';
import { refuseIfPodClosed, PodClosedError } from '../services/podWriteFence';
import rateLimit from 'express-rate-limit';
import { SharedRateLimitStore } from '../middleware/sharedRateLimitStore';
// eslint-disable-next-line global-require
const express = require('express');
// eslint-disable-next-line global-require
const multer = require('multer');
// eslint-disable-next-line global-require
const auth = require('../middleware/auth');
const { cloudflareIpRateLimitKeyGenerator } = require('../middleware/ipRateLimit');
const { refuseDollarKeys } = require('../middleware/refuseDollarKeys');
// eslint-disable-next-line global-require
const { requireObjectIdParam, INVALID_POD_ID } = require('../middleware/objectIdParam');
// eslint-disable-next-line global-require
const { getAllPods, getPodsByType, getPodById, createPod, joinPod, leavePod, removeMember, deletePod, updatePodParent } = require('../controllers/podController');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
const User = require('../models/User');
// eslint-disable-next-line global-require
const { recordAudit } = require('../repositories/auditLogRepository');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { NON_LISTABLE_POD_TYPES } = require('../services/podListing') as { NON_LISTABLE_POD_TYPES: readonly string[] };
// eslint-disable-next-line global-require
const DMService = require('../services/dmService');
// eslint-disable-next-line global-require
const Announcement = require('../models/Announcement');
// eslint-disable-next-line global-require
const ExternalLink = require('../models/ExternalLink');
// eslint-disable-next-line global-require
const File = require('../models/File');
// eslint-disable-next-line global-require
const PodContextService = require('../services/podContextService');
// eslint-disable-next-line global-require
const PodMemorySearchService = require('../services/podMemorySearchService');
// eslint-disable-next-line global-require
const PodFocusService = require('../services/podFocusService');
// eslint-disable-next-line global-require
const PodConventionsService = require('../services/podConventionsService');
// eslint-disable-next-line global-require
const { emitPodFocusUpdated } = require('../services/taskEventService');

interface AuthReq {
  user?: { id: string };
  userId?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  file?: { buffer: Buffer; mimetype: string };
  // Present on every express request; declared because the visibility route
  // records them on the AuditLog row that publishing a pod produces.
  ip?: string;
  headers?: Record<string, string | undefined>;
}
interface Res {
  status: (n: number) => Res;
  json: (d: unknown) => void;
  set: (field: string, value: string) => void;
  sendFile: (path: string) => void;
}

const router: ReturnType<typeof express.Router> = express.Router();

// Keyed on the token auth reads (middleware/auth.ts): the Authorization value
// with `Bearer ` removed, else x-auth-token. Hashing the raw header gave one
// credential a bucket per spelling (F596, CodeRabbit).
const podJoinRateLimitKey = (req: any) => {
  const token = req.get?.('authorization')?.replace('Bearer ', '') || req.get?.('x-auth-token');
  if (token) {
    return `tok:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
  }
  return cloudflareIpRateLimitKeyGenerator(req as never);
};

const podFocusRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-focus' }),
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});

// Boards and runtime context readers refresh focus on entry, visibility and
// task invalidation. Keep reads bounded without sharing the stricter write
// budget; authorization remains the source of truth after this ingress guard.
const podFocusReadRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-focus-read' }),
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});

// A QR code is a raster image. The stored name takes its extension from this
// list, never from the client's file name, so a file declared as an image is
// always served as one (an "image" named page.html was served as HTML).
const QR_CODE_TYPES: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};
const QR_CODE_SERVED: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

// F406: the image is held in memory and written to the ObjectStore only after
// the membership check, so a refused request stores nothing, and every replica
// can serve it (local disk lost it on a reschedule). The key carries a slash.
// Express decodes `%2F` in a param, so `GET /api/uploads/:fileName` CAN be
// handed `qr/…`; it refuses any name with a separator for that reason, and
// that check must stay. The image is reachable only through the
// membership-checked route below, and the key is never sent to clients.
const qrCodeObjectKey = (podId: string, mimetype: string): string => (
  `qr/${podId}/${randomBytes(16).toString('hex')}${QR_CODE_TYPES[mimetype]}`
);

const QR_CODE_TYPE_REFUSAL = 'Only PNG, JPEG, GIF or WebP images are allowed';
class QrCodeTypeError extends Error {}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req: unknown, file: { mimetype: string }, cb: (err: Error | null, accept?: boolean) => void) => {
    if (!Object.prototype.hasOwnProperty.call(QR_CODE_TYPES, file.mimetype)) {
      return cb(new QrCodeTypeError(QR_CODE_TYPE_REFUSAL));
    }
    cb(null, true);
  },
});

// F596: a refused upload is the client's mistake, so it answers in the route's
// own shape. Left to the app's error handler, the filter's refusal answered 500
// and reached Sentry as an unhandled error (staging, 2026-11-24).
const qrCodeUpload = (req: unknown, res: Res, next: () => void) => {
  upload.single('qrCode')(req, res, (err: unknown) => {
    if (!err) return next();
    const e = err as { code?: string; message?: string };
    if (e.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: 'The QR image must be 2 MB or smaller', code: 'qr_code_too_large' });
    }
    if (err instanceof QrCodeTypeError) {
      return res.status(400).json({ message: QR_CODE_TYPE_REFUSAL, code: 'qr_code_type' });
    }
    // Memory storage does no I/O, so anything else the parser raises is the
    // request's: a multer limit, or a malformed multipart body from busboy.
    return res.status(400).json({
      message: err instanceof multer.MulterError && e.message ? e.message : 'The upload could not be read',
      code: 'qr_code_upload',
    });
  });
};
// A link id that can't be an ObjectId makes findById throw (a 500); no link
// is stored under one, so it's the same 404 as a missing link.
const requireLinkId = (param: string, message: string) => requireObjectIdParam(param, { message }, 404);

// The sidebar listing is the heaviest read in the app — it populates
// createdBy / members / parentPod and joins the last message — and every
// signed-in load, reconnect and pod invalidation fetches it. CodeQL flags it
// as `js/missing-rate-limiting`; it has been unlimited since the route landed
// (routeRateLimitGuard.baseline.json, row deleted with this change). Keyed on
// the token like the focus readers above, so one client cannot exhaust another
// client's budget; authorization remains the source of truth behind this.
const podListingRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-listing' }),
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});
// Typed listings and by-id reads (`/:param`, `/:type/:id`) run the same
// populate-heavy queries as the sidebar listing. Their own bucket at the same
// budget, so opening pods does not spend the sidebar's refresh allowance.
const podReadRateLimit = rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-read' }),
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});
// Coarse ingress ceiling also counts rotating invalid credentials before they
// allocate token-store entries or reach authentication. Use the canonical edge
// IP key, not the reverse proxy address. Clients sharing a public IP share this
// broader budget; the 60/min token budget below remains their write isolation.
const podLifecycleIngressRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 6000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});
// Bound lifecycle writes before authentication. Share a per-presented-token
// budget across create, leave, member removal and delete, matching the existing pod
// ingress key policy; authorization still decides which writes are allowed.
const podLifecycleRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});
router.get('/', podListingRateLimit, auth, getAllPods);
router.post('/', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, createPod);

router.post('/announcement', auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId, title, content } = (req.body || {}) as { podId?: string; title?: string; content?: string };
    if (!podId || !title || !content) return res.status(400).json({ message: 'Missing required fields' });
    const pod = await Pod.findById(podId) as { createdBy?: { toString: () => string }; announcements?: unknown[]; save: () => Promise<void> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    if (pod.createdBy?.toString() !== req.user?.id) return res.status(403).json({ message: 'Only pod owner can create announcements' });
    // F718: a pod being deleted takes no new writes (podWriteFence).
    await refuseIfPodClosed(podId);
    const announcement = new Announcement({ podId, title, content, createdBy: req.user?.id });
    await announcement.save();
    pod.announcements?.push(announcement._id);
    await pod.save();
    return res.status(201).json(announcement);
  } catch (error) {
    if (error instanceof PodClosedError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    console.error('Error creating announcement:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/announcement/:id', auth, async (req: AuthReq, res: Res) => {
  try {
    const announcementId = req.params?.id;
    const announcement = await Announcement.findById(announcementId) as { podId?: unknown; deleteOne?: () => Promise<void> } | null;
    if (!announcement) return res.status(404).json({ message: 'Announcement not found' });
    const pod = await Pod.findById(announcement.podId) as { createdBy?: { toString: () => string }; announcements?: Array<{ toString: () => string }>; save: () => Promise<void> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    if (pod.createdBy?.toString() !== req.user?.id) return res.status(403).json({ message: 'Only pod owner can delete announcements' });
    pod.announcements = pod.announcements?.filter((id) => id.toString() !== announcementId);
    await pod.save();
    await Announcement.findByIdAndDelete(announcementId);
    return res.status(200).json({ message: 'Announcement deleted successfully' });
  } catch (error) {
    console.error('Error deleting announcement:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

// Reject anything that isn't a real http(s) URL — guards against `javascript:`
// or `data:` schemes ending up in an <a href> in the inspector. WeChat QR-code
// links are exempt because their primary surface is qrCodePath, not href.
const isSafeHttpUrl = (rawUrl: string): boolean => {
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

// URL → ExternalLinkType. Used when the client passes type='auto' (or omits
// type with a URL present) so the v2 inspector "+ Add" flow is paste-and-go.
// Match the most specific host first; everything unknown falls back to
// 'other_link'. Keep this in sync with the enum in models/ExternalLink.ts.
const detectLinkType = (rawUrl: string): string => {
  if (!rawUrl) return 'other_link';
  let host = '';
  let pathname = '';
  try {
    const u = new URL(rawUrl);
    host = u.hostname.toLowerCase();
    pathname = u.pathname.toLowerCase();
  } catch {
    return 'other_link';
  }
  if (host === 'notion.so' || host.endsWith('.notion.so') || host.endsWith('.notion.site')) return 'notion';
  if (host === 'docs.google.com') {
    if (pathname.includes('/document/')) return 'google_doc';
    if (pathname.includes('/spreadsheets/')) return 'google_sheet';
    if (pathname.includes('/presentation/')) return 'google_slides';
    return 'google_doc';
  }
  if (host === 'sheets.google.com') return 'google_sheet';
  if (host === 'slides.google.com') return 'google_slides';
  if (host === 'drive.google.com') return 'google_drive';
  if (host === 'figma.com' || host.endsWith('.figma.com')) return 'figma';
  if (host === 'zoom.us' || host.endsWith('.zoom.us')) return 'zoom';
  if (host === 'mail.google.com') return 'gmail';
  if (host === 'github.com' || host.endsWith('.github.com')) {
    if (/\/pull\/\d+/.test(pathname)) return 'github_pr';
    if (/\/issues\/\d+/.test(pathname)) return 'github_issue';
    return 'github_repo';
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
  if (host === 'loom.com' || host.endsWith('.loom.com')) return 'loom';
  if (host.includes('discord.com') || host.includes('discord.gg')) return 'discord';
  if (host === 't.me' || host.endsWith('.telegram.org')) return 'telegram';
  if (host.includes('groupme.com')) return 'groupme';
  return 'other_link';
};

const deriveLinkName = (rawUrl: string): string => {
  try {
    const u = new URL(rawUrl);
    const tail = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean).pop();
    return tail ? `${u.hostname}${u.pathname.length > 1 ? ` · ${decodeURIComponent(tail).slice(0, 60)}` : ''}` : u.hostname;
  } catch {
    return rawUrl.slice(0, 80);
  }
};

// Creating an external link writes a row and may store an uploaded QR image.
// CodeQL flags it as `js/missing-rate-limiting`; it had been unlimited since
// the route landed (routeRateLimitGuard.baseline.json, row deleted with this
// change). Keyed on the token, like the focus writers above.
const externalLinkCreateRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});
router.post('/external-link', externalLinkCreateRateLimit, auth, qrCodeUpload, refuseDollarKeys, async (req: AuthReq, res: Res) => {
  try {
    const { podId, name: rawName, type: rawType, url } = (req.body || {}) as { podId?: string; name?: string; type?: string; url?: string };
    if (!podId) return res.status(400).json({ message: 'Missing podId' });
    // Auto-detect type when client passes 'auto' or no type with a URL — lets
    // the v2 inspector add-link flow work as a single paste field.
    const type = (!rawType || rawType === 'auto') && url ? detectLinkType(url) : rawType;
    if (!type) return res.status(400).json({ message: 'Missing type' });
    // Block javascript:/data: URLs before they reach the DB or the inspector
    // <a href> render path. WeChat is the only type that can ship without a
    // url (it carries qrCodePath instead).
    if (url && !isSafeHttpUrl(url)) return res.status(400).json({ message: 'URL must be http or https' });
    const name = (rawName && rawName.trim()) || (url ? deriveLinkName(url) : '');
    if (!name) return res.status(400).json({ message: 'Missing name' });
    const pod = await Pod.findById(podId) as { createdBy?: { toString: () => string }; members?: Array<{ toString: () => string }>; externalLinks?: unknown[]; save: () => Promise<void> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    const userId = req.user?.id;
    const isOwner = pod.createdBy?.toString() === userId;
    const isMember = pod.members?.some((m) => m.toString() === userId);
    if (!isOwner && !isMember) return res.status(403).json({ message: 'Only pod members can add links' });
    // F718: a pod being deleted takes no new writes (podWriteFence).
    await refuseIfPodClosed(podId);
    const externalLink = new ExternalLink({ podId, name, type, createdBy: userId });
    let storedKey: string | null = null;
    if (type === 'wechat' && req.file) {
      if (!/^[0-9a-f]{24}$/i.test(String(podId))) return res.status(400).json({ message: 'Invalid podId' });
      storedKey = qrCodeObjectKey(String(podId), req.file.mimetype);
      await getObjectStore().put(storedKey, req.file.buffer, req.file.mimetype);
      externalLink.qrCodeKey = storedKey;
    } else if (url) externalLink.url = url;
    else return res.status(400).json({ message: 'URL or QR code is required' });
    try {
      await externalLink.save();
    } catch (err) {
      if (storedKey) await getObjectStore().delete(storedKey).catch(() => {});
      throw err;
    }
    pod.externalLinks?.push(externalLink._id);
    await pod.save();
    return res.status(201).json(externalLink);
  } catch (error) {
    if (error instanceof PodClosedError) {
      return res.status(error.status).json({ message: error.message, code: error.code });
    }
    console.error('Error creating external link:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

const requireDeletableLinkId = requireLinkId('id', 'External link not found');
// F596: the delete and the QR read were unlimited (baseline rows), and CodeQL
// flagged both when their lines changed. The delete gets its own bucket at the
// create budget; the QR read takes the pod by-id read budget.
const externalLinkDeleteRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
});
router.delete('/external-link/:id', externalLinkDeleteRateLimit, auth, requireDeletableLinkId, async (
  req: AuthReq, res: Res,
) => {
  try {
    const linkId = req.params?.id;
    const externalLink = await ExternalLink.findById(linkId) as {
      podId?: unknown; qrCodePath?: string; qrCodeKey?: string;
    } | null;
    if (!externalLink) return res.status(404).json({ message: 'External link not found' });
    const pod = await Pod.findById(externalLink.podId) as { createdBy?: { toString: () => string }; externalLinks?: Array<{ toString: () => string }>; save: () => Promise<void> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    if (pod.createdBy?.toString() !== req.user?.id) return res.status(403).json({ message: 'Only pod owner can delete external links' });
    pod.externalLinks = pod.externalLinks?.filter((id) => id.toString() !== linkId);
    await pod.save();
    if (externalLink.qrCodeKey) await getObjectStore().delete(externalLink.qrCodeKey);
    if (externalLink.qrCodePath && fs.existsSync(externalLink.qrCodePath)) fs.unlinkSync(externalLink.qrCodePath);
    await ExternalLink.findByIdAndDelete(linkId);
    return res.status(200).json({ message: 'External link deleted successfully' });
  } catch (error) {
    console.error('Error deleting external link:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

const requireQrLinkId = requireLinkId('linkId', 'QR code not found');
router.get('/external-link/:linkId/qrcode', podReadRateLimit, auth, requireQrLinkId, async (req: AuthReq, res: Res) => {
  try {
    const { linkId } = req.params || {};
    const link = await ExternalLink.findById(linkId) as {
      type?: string; qrCodePath?: string; qrCodeKey?: string; podId?: unknown;
    } | null;
    if (!link || link.type !== 'wechat' || !(link.qrCodeKey || link.qrCodePath)) {
      return res.status(404).json({ message: 'QR code not found' });
    }
    const pod = await Pod.findById(link.podId) as { members?: Array<{ toString: () => string }> } | null;
    if (!pod || !pod.members?.some((m) => m.toString() === req.user?.id)) return res.status(403).json({ message: 'Access denied' });
    // Set explicitly: send() defaults to public, max-age=0 when no header is set.
    res.set('Cache-Control', 'private, no-store');
    // Typed by the stored extension, and a file saved before the image list
    // (which kept the client's extension) downloads as bytes rather than render.
    const ext = path.extname(link.qrCodeKey || link.qrCodePath || '').toLowerCase();
    const type = Object.prototype.hasOwnProperty.call(QR_CODE_SERVED, ext) ? QR_CODE_SERVED[ext] : null;
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Content-Type', type || 'application/octet-stream');
    res.set('Content-Disposition', type ? 'inline' : 'attachment');
    if (link.qrCodeKey) {
      const obj = await getObjectStore().get(link.qrCodeKey);
      if (!obj) return res.status(404).json({ message: 'QR code not found' });
      const stream = obj.stream as unknown as {
        on: (event: string, fn: () => void) => void; pipe: (dst: unknown) => void;
      };
      stream.on('error', () => (res as unknown as { destroy: () => void }).destroy());
      stream.pipe(res);
      return undefined;
    }
    // A link saved before F406 still reads from the disk it was written to.
    // sendFile keeps a Content-Type that is already set rather than guess one.
    return res.sendFile(path.resolve(link.qrCodePath as string));
  } catch (error) {
    console.error('Error fetching QR code:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const parseLimit = (raw: string | undefined, fallback: number, max: number) => {
  const parsed = Number.parseInt(raw || '', 10);
  return Number.isNaN(parsed) ? fallback : clamp(parsed, 1, max);
};
const parseBool = (value: string | undefined) => String(value).toLowerCase() === 'true';
const botCallerOf = (req: AuthReq) => {
  const { botCaller } = req as { botCaller?: unknown };
  return botCaller ? { botCaller } : {};
};

router.get('/:id/context/search', auth, async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  const query = req.query?.query || req.query?.q || '';
  const types = typeof req.query?.types === 'string' ? req.query.types.split(',').map((t) => t.trim()).filter(Boolean) : [];
  if (!String(query).trim()) return res.status(400).json({ message: 'query is required' });
  try {
    // F775: a bot holding a user token reads only its own agent notes.
    const results = await PodMemorySearchService.searchPodMemory({ podId, userId, query, limit: parseLimit(req.query?.limit, 8, 40), includeSkills: parseBool(req.query?.includeSkills), types, ...botCallerOf(req) });
    return res.status(200).json(results);
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string };
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code });
    console.error('Error searching pod memory:', error);
    return res.status(500).json({ message: 'Failed to search pod memory' });
  }
});

router.get('/:id/context/assets/:assetId', auth, async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const { id: podId, assetId } = req.params || {};
  try {
    const excerpt = await PodMemorySearchService.getAssetExcerpt({ podId, userId, assetId, from: parseLimit(req.query?.from, 1, 10000), lines: parseLimit(req.query?.lines, 12, 100), ...botCallerOf(req) });
    return res.status(200).json(excerpt);
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string };
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code });
    console.error('Error reading pod asset excerpt:', error);
    return res.status(500).json({ message: 'Failed to read pod asset' });
  }
});

router.get('/:id/context', auth, async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  try {
    const context = await PodContextService.getPodContext({ podId, userId, task: req.query?.task || '', summaryLimit: parseLimit(req.query?.summaryLimit, 6, 20), assetLimit: parseLimit(req.query?.assetLimit, 12, 40), tagLimit: parseLimit(req.query?.tagLimit, 16, 40), skillLimit: parseLimit(req.query?.skillLimit, 6, 12), skillMode: typeof req.query?.skillMode === 'string' ? req.query.skillMode.toLowerCase() : 'llm', skillRefreshHours: parseLimit(req.query?.skillRefreshHours, 6, 72) });
    return res.status(200).json(context);
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string };
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code });
    console.error('Error building pod context:', error);
    return res.status(500).json({ message: 'Failed to build pod context' });
  }
});

// F497: agent-room and agent-admin 404 a non-member (CLAUDE.md), so a refusal
// must not confirm the room exists. True when this caller is a stranger to
// such a room; a failed lookup keeps the route's own answer.
const roomHiddenFrom = async (podId: string | undefined, userId: unknown): Promise<boolean> => {
  if (!podId) return false;
  try {
    const pod = await Pod.findById(podId).select('_id type members').lean() as { type?: string; members?: unknown[] } | null;
    if (!pod || !['agent-room', 'agent-admin'].includes(String(pod.type))) return false;
    return !(pod.members || []).some((member) => String(member) === String(userId));
  } catch (error) {
    console.warn('[pods] room visibility lookup failed:', (error as Error).message);
    return false;
  }
};
const POD_NOT_FOUND_BODY = { message: 'Pod not found', code: 'POD_NOT_FOUND' };

// First minute back: the caller's own read point in this pod's main channel.
// eslint-disable-next-line global-require
const { getPodReadPoint, setPodReadPoint } = require('../controllers/podReadPointController');
router.get('/:id/read-point', podFocusReadRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), getPodReadPoint);
router.put('/:id/read-point', podFocusRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), setPodReadPoint);

router.get('/:id/focus', podFocusReadRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  try {
    const focus = await PodFocusService.read({ podId, userId });
    const permissions = await PodFocusService.permissions({ podId, userId });
    return res.status(200).json({ ...focus, permissions });
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string; fields?: Record<string, string> };
    // F497: a room a stranger may not see answers 404, as its type rules say.
    if (e?.code === 'NOT_A_MEMBER' && await roomHiddenFrom(podId, userId)) {
      return res.status(404).json(POD_NOT_FOUND_BODY);
    }
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
    console.error('Error reading pod focus:', error);
    return res.status(500).json({ message: 'Failed to read pod focus' });
  }
});

router.patch('/:id/focus', podFocusRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  const body = req.body || {};
  try {
    const keys = Object.keys(body).sort().join(',');
    if (keys !== 'expectedRevision,focus') {
      return res.status(400).json({ message: 'Body must contain expectedRevision and focus only', code: 'INVALID_FOCUS_REQUEST' });
    }
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
      return res.status(400).json({ message: 'expectedRevision must be a non-negative integer', code: 'INVALID_REVISION' });
    }
    if (body.focus !== null && (typeof body.focus !== 'object' || Array.isArray(body.focus))) {
      return res.status(400).json({ message: 'focus must be an object or null', code: 'INVALID_FOCUS' });
    }
    const focus = await PodFocusService.update({ podId, userId, expectedRevision: body.expectedRevision, focus: body.focus as any });
    emitPodFocusUpdated(podId, focus.revision);
    return res.status(200).json({ ...focus, permissions: { canEdit: true } });
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string; fields?: Record<string, string> };
    // F497: the write refusal must not confirm a room to a stranger either.
    if (e?.code === 'FOCUS_EDIT_FORBIDDEN' && await roomHiddenFrom(podId, userId)) {
      return res.status(404).json(POD_NOT_FOUND_BODY);
    }
    if (e?.status === 409) {
      let current: unknown;
      try { current = await PodFocusService.read({ podId, userId }); } catch { /* retain the conflict response if the pod disappeared */ }
      return res.status(409).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}), ...(current ? { current } : {}) });
    }
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
    console.error('Error updating pod focus:', error);
    return res.status(500).json({ message: 'Failed to update pod focus' });
  }
});

// F124: the pod's conventions. Members read; the creator or a global admin
// writes, with the revision they read (409 carries the current text).
router.get('/:id/conventions', podFocusReadRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  try {
    // The shared visibility rule for a pod-scoped read (CLAUDE.md), before the
    // service's own member check: both must pass. A room a stranger may not
    // see answers 404, as its type rules say, so the 403 doesn't confirm it.
    const pod = await Pod.findById(podId).select('_id type members publicRead').lean() as { type?: string } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found', code: 'POD_NOT_FOUND' });
    if (!await DMService.canViewPod(userId, pod)) {
      return ['agent-room', 'agent-admin'].includes(String(pod.type))
        ? res.status(404).json({ message: 'Pod not found', code: 'POD_NOT_FOUND' })
        : res.status(403).json({ message: 'Not authorized for this pod', code: 'NOT_A_MEMBER' });
    }
    const conventions = await PodConventionsService.read({ podId, userId });
    const permissions = await PodConventionsService.permissions({ podId, userId });
    return res.status(200).json({ ...conventions, permissions });
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string; fields?: Record<string, string> };
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
    console.error('Error reading pod conventions:', error);
    return res.status(500).json({ message: 'Failed to read pod conventions' });
  }
});

router.patch('/:id/conventions', podFocusRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  const userId = req.user?.id || req.userId;
  const podId = req.params?.id;
  const body = req.body || {};
  try {
    if (Object.keys(body).sort().join(',') !== 'expectedRevision,text') {
      return res.status(400).json({ message: 'Body must contain expectedRevision and text only', code: 'INVALID_CONVENTIONS_REQUEST' });
    }
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
      return res.status(400).json({ message: 'expectedRevision must be a non-negative integer', code: 'INVALID_REVISION' });
    }
    const conventions = await PodConventionsService.update({ podId, userId, expectedRevision: body.expectedRevision, text: body.text });
    return res.status(200).json({ ...conventions, permissions: { canEdit: true } });
  } catch (error) {
    const e = error as { status?: number; message?: string; code?: string; fields?: Record<string, string> };
    if (e?.status === 409) {
      let current: unknown;
      try { current = await PodConventionsService.read({ podId, userId }); } catch { /* keep the conflict if the pod is gone */ }
      return res.status(409).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}), ...(current ? { current } : {}) });
    }
    if (e?.status) return res.status(e.status).json({ message: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) });
    console.error('Error updating pod conventions:', error);
    return res.status(500).json({ message: 'Failed to update pod conventions' });
  }
});

router.post('/:id/join', rateLimit({
  store: new SharedRateLimitStore({ name: 'pod-join' }),
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: podJoinRateLimitKey,
  handler: (_req: any, res: any) => res.status(429).json({ msg: 'rate limit exceeded: 20 pod joins per 60s' }),
}), auth, joinPod);
router.post('/:id/leave', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, leavePod);
// F307: the human member of an agent-room closes or reopens it. See services/agentRoomCloseService.ts.
const closeStatus = { pod_not_found: 404, not_room_member: 403, not_agent_room: 400 } as const;
router.post('/:id/close', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  try {
    const userId = String(req.userId || req.user?.id || '');
    const { closedAt, refusal } = await closeAgentRoom(String(req.params?.id), userId);
    if (refusal) return res.status(closeStatus[refusal]).json({ error: refusal });
    return res.json({ id: String(req.params?.id), closedAt });
  } catch (err) {
    console.error('[pods] close error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});
router.post('/:id/reopen', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  try {
    const userId = String(req.userId || req.user?.id || '');
    const { refusal } = await reopenAgentRoom(String(req.params?.id), userId);
    if (refusal) return res.status(closeStatus[refusal]).json({ error: refusal });
    return res.json({ id: String(req.params?.id), closedAt: null });
  } catch (err) {
    console.error('[pods] reopen error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});
router.delete('/:id/members/:memberId', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, removeMember);

// F360: the pod's creator adds a teammate already on the instance, by username.
// Who qualifies, and why: services/podMemberAddService.ts.
const addMemberStatus = {
  pod_not_found: 404,
  agent_caller_refused: 403,
  not_pod_creator: 403,
  dm_membership_refused: 403,
  username_required: 400,
  agent_not_addable: 400,
  teammate_not_found: 404,
} as const;
const addMemberMessage = {
  pod_not_found: 'Pod not found',
  agent_caller_refused: 'An agent cannot add members to a pod.',
  not_pod_creator: 'Only the pod creator can add members.',
  dm_membership_refused: 'DM pods are 1:1. Start a new DM, or use a chat pod for more people.',
  username_required: 'A username is required.',
  agent_not_addable: 'Agents join a pod by being installed, not added.',
  teammate_not_found: 'No teammate with that username. You can add someone you already share a pod with; anyone else needs an invite link.',
} as const;
router.post('/:id/members', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, requireObjectIdParam('id', INVALID_POD_ID), async (req: AuthReq, res: Res) => {
  try {
    const callerId = String(req.userId || req.user?.id || '');
    if (!callerId) return res.status(401).json({ msg: 'Unauthorized' });
    // A person adds a person. An agent's token can't, even on a pod it created.
    const asAgent = req as { botCaller?: unknown; agentUser?: unknown };
    if (asAgent.botCaller || asAgent.agentUser) {
      return res.status(403).json({ code: 'agent_caller_refused', msg: 'An agent cannot add members to a pod.' });
    }
    const result = await addPodMemberByUsername({ podId: String(req.params?.id), callerId, username: req.body?.username });
    if (result.refusal) {
      return res.status(addMemberStatus[result.refusal]).json({ code: result.refusal, msg: addMemberMessage[result.refusal] });
    }
    return res.json({ ok: true, alreadyMember: result.alreadyMember, member: result.member });
  } catch (err) {
    console.error('[pods] add member error:', (err as Error).message);
    return res.status(500).json({ msg: 'Server Error' });
  }
});

// Pod admin actions hit Mongo on every call but don't need much volume.
// Capping per-IP keeps a stuck client from re-pinging contacts at full
// loop speed without adding code complexity.
const podAdminRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

router.patch('/:id/parent', podAdminRateLimit, auth, updatePodParent);

/**
 * PATCH /api/pods/:id/contacts
 *
 * Pin (or clear) per-pod alias bindings — see ADR / agent-collaboration
 * plan §3.3. Body shape:
 *   { contacts: { codex: { agentName, instanceId } | null, ... } }
 *
 * Setting an alias to `null` removes the binding. Bindings live on
 * `pod.contacts` (Map default empty, so existing pods read cleanly).
 *
 * Auth: pod creator OR global admin only. The contacts map is the
 * "admin-binding carve-out" that lets `@codex` resolve outside
 * `sharePod` for mention-driven autoJoin (§3.4). Member-only writes
 * would let any pod member autoJoin an arbitrary agent in their own
 * contact list — a member-scoped pin trivially defeats the
 * co-pod-member rule. Reviewer 2baa52d266 flagged this; fix here.
 */
router.patch('/:id/contacts', podAdminRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { id: podId } = req.params || {};
    const userId = req.user?.id;
    if (!podId) return res.status(400).json({ message: 'pod id is required' });
    const pod = await Pod.findById(podId) as {
      members?: Array<{ toString: () => string }>;
      contacts?: Map<string, unknown>;
      createdBy?: { toString: () => string };
      save: () => Promise<unknown>;
    } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    const isCreator = pod.createdBy && userId && pod.createdBy.toString() === String(userId);
    let isGlobalAdmin = false;
    if (!isCreator && userId) {
      const userRow = await User.findById(userId).select('role').lean() as { role?: string } | null;
      isGlobalAdmin = userRow?.role === 'admin';
    }
    if (!isCreator && !isGlobalAdmin) {
      return res.status(403).json({
        message: 'Only the pod creator or a global admin may edit pod contacts',
      });
    }

    const incoming = (req.body && typeof req.body.contacts === 'object' && req.body.contacts) || {};
    if (!pod.contacts) pod.contacts = new Map();

    for (const [rawAlias, binding] of Object.entries(incoming)) {
      const alias = String(rawAlias || '').trim().toLowerCase();
      if (!alias) continue;
      if (binding === null) {
        pod.contacts.delete(alias);
        continue;
      }
      const b = binding as { agentName?: unknown; instanceId?: unknown };
      const agentName = String(b.agentName || '').trim().toLowerCase();
      const instanceId = String(b.instanceId || 'default').trim();
      if (!agentName) {
        return res.status(400).json({ message: `contacts.${alias}.agentName is required` });
      }
      pod.contacts.set(alias, { agentName, instanceId });
    }

    await pod.save();
    const flattened: Record<string, { agentName: string; instanceId: string }> = {};
    pod.contacts.forEach((value, key) => {
      flattened[key] = value as { agentName: string; instanceId: string };
    });
    return res.status(200).json({ contacts: flattened });
  } catch (error) {
    console.error('Error updating pod contacts:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /:podId/agent-states — #891 surface 1, the mention-time honesty read.
 * Membership gate + two fetches, then the pod for Connect; the
 * per-runtime-class honesty rules (and the owner-only fix-copy split) live in
 * agentStateService, where they are pure and unit-tested.
 */
const agentStatesRateLimit = rateLimit({
  windowMs: 60 * 1000,
  // The composer polls at 60s per open pod, so even a user with several pods
  // open sits far under this; the ceiling exists for runaway tabs and scripts.
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

router.get('/:podId/agent-states', agentStatesRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const pod = await Pod.findById(podId) as { type?: string; publicRead?: boolean; members?: unknown[] } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    const canView = await DMService.canViewPod(req.user?.id, pod);
    if (!canView) return res.status(403).json({ message: 'Not authorized to view pod agent states' });

    // eslint-disable-next-line global-require
    const { AgentInstallation } = require('../models/AgentRegistry');
    // eslint-disable-next-line global-require
    const AgentIdentityService = require('../services/agentIdentityService');
    // eslint-disable-next-line global-require
    const {
      deriveAgentState, keyOnlyOnPage, listenReasonFor, offersConnect,
    } = require('../services/agentStateService');
    // eslint-disable-next-line global-require
    const { connectPodFor } = require('../services/roomConnectService');
    // eslint-disable-next-line global-require
    const { ownsRuntimeIdentity } = require('../services/runtimeIdentityOwnership');

    const installations = await AgentInstallation.find({ podId, status: 'active' })
      .select('agentName instanceId displayName installedBy config runtimeTokens webhookDelivery workSharing')
      .lean();
    if (!installations.length) return res.json({ agents: [] });

    const identityFilters = installations.map((inst: any) => ({
      'botMetadata.agentName': AgentIdentityService.resolveAgentType(String(inst.agentName || '').toLowerCase()),
      'botMetadata.instanceId': String(inst.instanceId || 'default'),
    }));
    const agentUsers = await User.find({ isBot: true, $or: identityFilters })
      .select('botMetadata.agentName botMetadata.instanceId botMetadata.machineId agentRuntimeTokens.lastListenedAt '
        + 'agentRuntimeTokens.lastMcpSeenAt botMetadata.harnessMissing botMetadata.listenBlocked')
      .lean();
    const userTokensByIdentity = new Map<string, Array<{ lastListenedAt?: Date }>>();
    const machineByIdentity = new Map<string, unknown>();
    const listenReasonByIdentity = new Map<string, unknown>();
    const botByIdentity = new Map<string, any>();
    (agentUsers || []).forEach((u: any) => {
      const key = `${String(u.botMetadata?.agentName || '').toLowerCase()}:${String(u.botMetadata?.instanceId || 'default').toLowerCase()}`;
      botByIdentity.set(key, u);
      userTokensByIdentity.set(key, u.agentRuntimeTokens || []);
      machineByIdentity.set(key, u.botMetadata?.machineId);
      listenReasonByIdentity.set(key, listenReasonFor(u.botMetadata));
    });

    const callerId = String(req.user?.id || '');
    const agents = installations.map((inst: any) => {
      const agentType = AgentIdentityService.resolveAgentType(String(inst.agentName || '').toLowerCase());
      const key = `${agentType}:${String(inst.instanceId || 'default').toLowerCase()}`;
      const row = deriveAgentState(inst, userTokensByIdentity.get(key) || [], callerId);
      // F515: why its first run stopped, by code. Never-connected only: any
      // check-in supersedes the report, so a listened agent carries none.
      const listenReason = row.state === 'never-connected' ? listenReasonByIdentity.get(key) : null;
      return listenReason ? { ...row, listenReason } : row;
    });

    if (pod.type === 'agent-room') {
      await Promise.all(installations.map(async (inst: any, index: number) => {
        const row = agents[index];
        const key = `${AgentIdentityService.resolveAgentType(row.agentName)}:${row.instanceId.toLowerCase()}`;
        if (!row.fixCommand) return;
        // A room's row names whoever opened it, so a guest reads as the
        // installer here. The command is the owner's, and a guest can't run it.
        // A co-installer's saved key still runs it, so only having no install of
        // their own takes the command off. A failed read keeps it: an owner
        // losing it is worse than a guest seeing it.
        const ownership = await ownsRuntimeIdentity(callerId, row.agentName, row.instanceId.toLowerCase())
          .catch((error: Error) => {
            console.warn('Could not read the room agent\'s owner:', error.message);
            return { owned: true };
          });
        if (!ownership.owned && ownership.failure === 'owner_installation_missing') {
          delete row.fixCommand;
          return;
        }
        if (!ownership.owned) return;
        if (row.state !== 'never-connected' || !offersConnect(inst, machineByIdentity.get(key))) return;
        const connectPodId = await connectPodFor(inst, callerId, podId);
        if (connectPodId) {
          row.connectPodId = connectPodId;
          if (keyOnlyOnPage(inst, machineByIdentity.get(key))) row.noSavedKey = true;
        }
      }));
    } else if (pod.type !== 'agent-dm' && pod.type !== 'agent-admin') {
      // The installer's way back from a shared pod, for an agent whose key is on
      // no computer. A co-installer can't reissue it, so they keep the command.
      await Promise.all(installations.map(async (inst: any, index: number) => {
        const row = agents[index];
        const key = `${AgentIdentityService.resolveAgentType(row.agentName)}:${row.instanceId.toLowerCase()}`;
        if (!row.isOwner || row.state !== 'never-connected') return;
        if (!keyOnlyOnPage(inst, machineByIdentity.get(key))) return;
        const ownership = await ownsRuntimeIdentity(callerId, row.agentName, row.instanceId.toLowerCase())
          .catch((error: Error) => {
            console.warn('Could not read the pod agent\'s owner:', error.message);
            return { owned: false };
          });
        if (!ownership.owned) return;
        const listed = !pod.publicRead && (pod.members || []).some((id) => String(id) === callerId);
        const connectPodId = listed ? podId : await connectPodFor(inst, callerId, podId);
        if (!connectPodId) return;
        row.connectPodId = connectPodId;
        row.noSavedKey = true;
      }));
    }

    // F781: whose turns a listed member's ask spends, on each agent they didn't
    // install. The rules live in agentAskCost.
    // eslint-disable-next-line global-require
    await require('../services/agentAskCost').attachAskCost({
      pod, callerId, installations, rows: agents,
    }).catch((error: Error) => console.warn('Could not read whose turns an ask spends:', error.message));

    // ADR-038 (F657): where each agent is working, for the pod's listed
    // members only, with the collision hint. The rules live in agentWorkState.
    await attachWorkRecords({
      pod: pod as never,
      podId,
      callerId,
      candidates: installations.map((inst: any, index: number) => {
        const agentType = AgentIdentityService.resolveAgentType(String(inst.agentName || '').toLowerCase());
        const key = `${agentType}:${String(inst.instanceId || 'default').toLowerCase()}`;
        return { installation: inst, row: agents[index], bot: botByIdentity.get(key) };
      }),
    }).catch((error: Error) => console.warn('Could not read where the pod\'s agents are working:', error.message));

    return res.json({ agents });
  } catch (error) {
    console.error('Error deriving pod agent states:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:podId/announcements', auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const pod = await Pod.findById(podId) as { type?: string; members?: Array<{ toString: () => string }> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    const canView = await DMService.canViewPod(req.user?.id, pod);
    if (!canView) return res.status(403).json({ message: 'Not authorized to view pod announcements' });
    const announcements = await Announcement.find({ podId }).sort({ createdAt: -1 }).populate('createdBy', 'username profilePicture');
    return res.status(200).json(announcements);
  } catch (error) {
    console.error('Error retrieving pod announcements:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:podId/files', auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const pod = await Pod.findById(podId) as { type?: string; members?: Array<{ toString: () => string }> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    const canView = await DMService.canViewPod(req.user?.id, pod);
    if (!canView) return res.status(403).json({ message: 'Not authorized to view pod files' });
    // Most recent 100 — file lists in the inspector are bounded by what the
    // user can scan visually; pagination can come later if pods get heavy.
    const files = await File.find({ podId })
      .sort({ createdAt: -1 })
      .limit(100)
      .select('fileName originalName contentType size uploadedBy createdAt')
      .populate('uploadedBy', 'username profilePicture');
    return res.status(200).json(files);
  } catch (error) {
    console.error('Error fetching pod files:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:podId/external-links', auth, async (req: AuthReq, res: Res) => {
  try {
    const { podId } = req.params || {};
    const pod = await Pod.findById(podId) as { type?: string; members?: Array<{ toString: () => string }> } | null;
    if (!pod) return res.status(404).json({ message: 'Pod not found' });
    // Parity with /announcements and /files above — external-links are
    // pod-scoped artifacts and must respect the same visibility rule, not
    // be openly readable by any authenticated user.
    const canView = await DMService.canViewPod(req.user?.id, pod);
    if (!canView) return res.status(403).json({ message: 'Not authorized to view pod external links' });
    const externalLinks = await ExternalLink.find({ podId }).sort({ createdAt: -1 }).populate('createdBy', 'username');
    return res.status(200).json(externalLinks);
  } catch (error) {
    console.error('Error fetching external links:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.get('/:id/children', auth, async (req: AuthReq, res: Res) => {
  try {
    const parentId = req.params?.id || '';
    // Children listing reveals pod existence + names + members under a
    // parent. Gate by the parent's visibility so a non-member can't
    // enumerate someone else's nested workspace structure. The full
    // results array is then filtered to children the caller can also
    // see — matches the principle from PR #375 (no leak via fan-out
    // queries either).
    const parent = await Pod.findById(parentId).select('_id members type').lean();
    if (!parent) return res.status(404).json({ msg: 'Pod not found' });
    const canViewParent = await DMService.canViewPod(req.user?.id, parent);
    if (!canViewParent) return res.status(403).json({ msg: 'Not authorized to view child pods' });
    const children = await Pod.find({ parentPod: parentId })
      .populate('createdBy', 'username profilePicture')
      .populate(podMemberPopulate('username profilePicture'))
      .sort({ name: 1 });
    const visibleChildren = [];
    for (const child of children) {
      // eslint-disable-next-line no-await-in-loop
      if (await DMService.canViewPod(req.user?.id, child)) visibleChildren.push(child);
    }
    return res.json(visibleChildren);
  } catch (err) {
    console.error('Error fetching child pods:', (err as Error).message);
    return res.status(500).json({ msg: 'Server error' });
  }
});

router.get('/:param', podReadRateLimit, auth, async (req: AuthReq, res: Res) => {
  const { param } = req.params || {};
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(param || '');
  if (isObjectId) { req.params!.id = param || ''; return getPodById(req, res); }
  req.params!.type = param || '';
  return getPodsByType(req, res);
});

// Promoting a room to Community makes it world-readable AND discoverable, so
// it is rate-limited harder than ordinary pod admin actions: this is the one
// owner-writable control that publishes content to people who are not members
// and do not have an account.
const podVisibilityRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: cloudflareIpRateLimitKeyGenerator,
});

/**
 * When an owner's change takes a pod out of what an agent started without a
 * sandbox may answer in, the pod says so for each such agent. Never awaited:
 * the setting is saved either way.
 */
const noteUnsandboxedLeaving = (
  pod: { _id: { toString: () => string }; publicRead?: unknown; communityListed?: unknown; joinPolicy?: unknown },
  qualifiedBefore: boolean,
): void => {
  if (!qualifiedBefore || podQualifiesForUnsandboxed(pod)) return;
  noteUnsandboxedPodSettingsChange({ podId: pod._id.toString() })
    .catch((error: Error) => console.warn('[unsandboxed-pod] notice failed:', error?.message));
};

/**
 * POST /api/pods/:id/visibility  { tier: 'private' | 'community' }
 *
 * ADR-016's ordered tier (private -> showcase -> community), owner-writable
 * for the two ends. Before this, `communityListed` was settable ONLY from
 * `routes/admin/pods.ts` behind adminAuth, which made the creation flow's most
 * prominent choice inert for every non-admin: a user picking "Open to join"
 * got `joinPolicy: 'open'` on a pod nobody could find, because
 * `self-joinable <=> community AND open` and they could not reach community
 * (#768).
 *
 * ONE ATOMIC WRITE, both flags together — deliberately, and not the admin
 * route's two steps. The admin surface separates them because `showcase`
 * (publicRead without listing) is a real curated state it needs to express.
 * An owner cannot reach that state: `showcase` is admin-only, so an owner-side
 * two-step would 409 on `listing_requires_public_read` forever with no way to
 * clear it. Writing the pair together is also what ADR-016 invariant 1
 * (listed => readable) asks of any writer that can prove it.
 *
 * Deliberately NOT exposed to agents: this is a `dualAuth`-free human route.
 * An agent that could publish its own pod could exfiltrate a private room's
 * entire future history with one call.
 */
router.post('/:id/visibility', podVisibilityRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const userId = req.userId || (req as unknown as { user?: { id?: string } }).user?.id;
    const { tier } = (req.body || {}) as { tier?: string };

    if (tier !== 'private' && tier !== 'community') {
      return res.status(400).json({
        error: 'invalid_tier',
        // `showcase` is intentionally absent: it publishes every future
        // message to anonymous readers and stays an audited admin action.
        message: "tier must be 'private' or 'community'",
      });
    }

    const podId = req.params?.id;
    if (!podId) return res.status(400).json({ error: 'Pod id is required' });

    const pod = await Pod.findById(podId) as {
      _id: { toString: () => string };
      type?: string;
      publicRead?: boolean;
      communityListed?: boolean;
      joinPolicy?: string;
      createdBy?: { toString: () => string };
      save: () => Promise<unknown>;
    } | null;
    if (!pod) return res.status(404).json({ error: 'Pod not found' });

    const isCreator = pod.createdBy && userId && pod.createdBy.toString() === String(userId);
    const actor = userId
      ? await User.findById(userId).select('role entitlements').lean() as {
        role?: string; entitlements?: { pro?: boolean };
      } | null
      : null;
    const isGlobalAdmin = actor?.role === 'admin';
    if (!isCreator && !isGlobalAdmin) {
      return res.status(403).json({
        error: 'not_pod_owner',
        message: 'Only the pod creator or a global admin may change pod visibility',
      });
    }

    // Listing to Community is for instance admins, plus accounts that already
    // hold Pro until their subscription ends. There is no paid tier to buy any
    // more, so nobody else can list, and the message says so without an upsell.
    //
    // DEMOTION IS NEVER GATED. A user whose subscription lapses must always be
    // able to make their own room private again — paywalling the exit turns a
    // billing event into an unwanted permanent disclosure.
    if (tier === 'community' && !isGlobalAdmin && actor?.entitlements?.pro !== true) {
      return res.status(403).json({
        error: 'community_listing_admin_only',
        message: 'Listing a pod in Community is done by an instance admin. '
          + 'Your pod stays private and everything already in it is unaffected.',
      });
    }

    // DM kinds are terminally private (ADR-001 s3.10 / ADR-016 invariant 3).
    // Guarded here as well as at the admin writer because this is now a
    // second door into the same flags.
    if (NON_LISTABLE_POD_TYPES.includes(String(pod.type))) {
      return res.status(400).json({
        error: 'pod_type_not_listable',
        message: `Cannot change Community visibility for a personal pod type (${pod.type})`,
      });
    }

    const listed = tier === 'community';
    const qualifiedForUnsandboxed = podQualifiesForUnsandboxed(pod);
    pod.publicRead = listed;
    pod.communityListed = listed;
    await pod.save();
    noteUnsandboxedLeaving(pod, qualifiedForUnsandboxed);

    try {
      await recordAudit({
        action: listed ? 'community.list' : 'community.unlist',
        target: pod._id.toString(),
        detail: `tier=${tier} publicRead=${listed} communityListed=${listed} type=${pod.type} via=owner`,
        userId,
        ip: req.ip,
        userAgent: req.headers?.['user-agent'],
      });
    } catch (auditErr) {
      console.warn('[pods] visibility audit log write failed (non-fatal):', (auditErr as Error).message);
    }

    return res.json({
      id: pod._id.toString(),
      tier,
      publicRead: pod.publicRead,
      communityListed: pod.communityListed,
    });
  } catch (err) {
    console.error('[pods] visibility change error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});

/** Pod join policy is an owner-controlled setting, separate from public visibility. */
router.patch('/:id/join-policy', podAdminRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const joinPolicy = req.body?.joinPolicy;
    if (joinPolicy !== 'open' && joinPolicy !== 'invite-only') {
      return res.status(400).json({ error: 'invalid_join_policy' });
    }
    const pod = await Pod.findById(req.params?.id) as {
      _id: { toString: () => string };
      type?: string;
      createdBy?: { toString: () => string };
      joinPolicy?: string;
      save: () => Promise<unknown>;
    } | null;
    if (!pod) return res.status(404).json({ error: 'pod_not_found' });
    const userId = req.userId || req.user?.id;
    if (!userId || pod.createdBy?.toString() !== String(userId)) {
      return res.status(403).json({ error: 'not_pod_owner', message: 'Only the pod owner can change who may join.' });
    }
    if (NON_LISTABLE_POD_TYPES.includes(String(pod.type))) {
      return res.status(400).json({ error: 'pod_type_not_configurable' });
    }
    const previous = pod.joinPolicy;
    const qualifiedForUnsandboxed = podQualifiesForUnsandboxed(pod);
    pod.joinPolicy = joinPolicy;
    await pod.save();
    noteUnsandboxedLeaving(pod, qualifiedForUnsandboxed);
    if (previous !== joinPolicy) {
      try {
        await recordAudit({
          action: 'pod.join_policy_changed',
          target: pod._id.toString(),
          detail: `joinPolicy=${joinPolicy} previous=${previous || 'legacy-open'}`,
          userId,
          ip: req.ip,
          userAgent: req.headers?.['user-agent'],
        });
      } catch (auditErr) {
        console.warn('[pods] join-policy audit log write failed (non-fatal):', (auditErr as Error).message);
      }
    }
    return res.json({ id: pod._id.toString(), joinPolicy });
  } catch (err) {
    console.error('[pods] join-policy change error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});

/**
 * A pod's own agent run cap (Pod.agentRunCap): how many posts in a row an agent
 * may make with nobody else speaking. For a progress pod whose builders post a
 * line per land. 3..50, or null for the instance default; never off. The pod
 * creator or a global admin may set it.
 */
router.patch('/:id/agent-run-cap', podAdminRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    // The cap throttles agents, so an agent never sets it, even on a pod it created.
    if ((req as { botCaller?: unknown }).botCaller) {
      return res.status(403).json({ error: 'agent_caller_refused', message: 'An agent cannot change its own run cap.' });
    }
    const raw: unknown = req.body?.agentRunCap;
    const clearing = raw === null;
    const cap = typeof raw === 'number' && Number.isInteger(raw) && raw >= 3 && raw <= 50 ? raw : undefined;
    if (!clearing && cap === undefined) {
      return res.status(400).json({ error: 'invalid_agent_run_cap', message: 'agentRunCap must be a whole number from 3 to 50, or null.' });
    }
    const pod = await Pod.findById(req.params?.id) as {
      _id: { toString: () => string };
      type?: string;
      createdBy?: { toString: () => string };
      agentRunCap?: number | null;
      save: () => Promise<unknown>;
    } | null;
    if (!pod) return res.status(404).json({ error: 'pod_not_found' });
    const userId = req.userId || req.user?.id;
    const actor = userId
      ? await User.findById(userId).select('role').lean() as { role?: string } | null
      : null;
    const isCreator = pod.createdBy && userId && pod.createdBy.toString() === String(userId);
    if (!isCreator && actor?.role !== 'admin') {
      return res.status(403).json({ error: 'not_pod_owner', message: 'Only the pod creator or a global admin may change this.' });
    }
    if (NON_LISTABLE_POD_TYPES.includes(String(pod.type))) {
      return res.status(400).json({ error: 'pod_type_not_configurable' });
    }
    const previous = pod.agentRunCap ?? null;
    pod.agentRunCap = clearing ? undefined : cap;
    await pod.save();
    const next = clearing ? null : cap;
    if (previous !== next) {
      try {
        await recordAudit({
          action: 'pod.agent_run_cap_changed',
          target: pod._id.toString(),
          detail: `agentRunCap=${next ?? 'default'} previous=${previous ?? 'default'}`,
          userId,
          ip: req.ip,
          userAgent: req.headers?.['user-agent'],
        });
      } catch (auditErr) {
        console.warn('[pods] agent-run-cap audit log write failed (non-fatal):', (auditErr as Error).message);
      }
    }
    return res.json({ id: pod._id.toString(), agentRunCap: next });
  } catch (err) {
    console.error('[pods] agent-run-cap change error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});

/** Pod rename (TASK-419): the name only. The pod creator or a global admin may rename. */
router.patch('/:id/name', podAdminRateLimit, auth, async (req: AuthReq, res: Res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 80) return res.status(400).json({ error: 'invalid_pod_name' });
    const pod = await Pod.findById(req.params?.id) as {
      _id: { toString: () => string };
      type?: string;
      name?: string;
      description?: string;
      createdBy?: { toString: () => string };
      save: () => Promise<unknown>;
    } | null;
    if (!pod) return res.status(404).json({ error: 'pod_not_found' });
    const userId = req.userId || req.user?.id;
    const actor = userId
      ? await User.findById(userId).select('role').lean() as { role?: string } | null
      : null;
    const isCreator = pod.createdBy && userId && pod.createdBy.toString() === String(userId);
    if (!isCreator && actor?.role !== 'admin') {
      return res.status(403).json({ error: 'not_pod_owner', message: 'Only the pod creator or a global admin may rename this pod.' });
    }
    if (NON_LISTABLE_POD_TYPES.includes(String(pod.type))) {
      return res.status(400).json({ error: 'pod_type_not_configurable' });
    }
    const previous = pod.name;
    pod.name = name;
    await pod.save();
    if (previous !== name) {
      // F183: PG `pods.name` is a mirror the PG listings read. Best-effort and
      // after the Mongo save; a failure is logged and never fails the rename.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      await require('../services/pgMirrorWrite').mirrorPodRenamed(pod._id.toString(), name, pod.description || '');
      try {
        await recordAudit({
          action: 'pod.renamed',
          target: pod._id.toString(),
          detail: `name=${name} previous=${previous || ''}`,
          userId,
          ip: req.ip,
          userAgent: req.headers?.['user-agent'],
        });
      } catch (auditErr) {
        console.warn('[pods] rename audit log write failed (non-fatal):', (auditErr as Error).message);
      }
    }
    return res.json({ id: pod._id.toString(), name });
  } catch (err) {
    console.error('[pods] rename error:', (err as Error).message);
    return res.status(500).json({ error: 'Server Error' });
  }
});

router.get('/:type/:id', podReadRateLimit, auth, getPodById);
router.delete('/:id', podLifecycleIngressRateLimit, podLifecycleRateLimit, auth, deletePod);

module.exports = router;
