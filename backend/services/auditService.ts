/**
 * auditService — thin wrapper over the AuditLog model so route code doesn't
 * import the model directly. Introduced for ADR-002 Phase 1b; grows as more
 * call sites adopt the pattern.
 *
 * Writes are fire-and-forget: a DB failure here must never block the calling
 * route (e.g. failing to record an audit line shouldn't 500 a signed-URL
 * mint). Errors are logged and swallowed.
 */

import { createHash } from 'crypto';
import mongoose, { Types } from 'mongoose';
import { recordAudit } from '../repositories/auditLogRepository';

export const ACTION_ATTACHMENT_TOKEN_MINT = 'attachment.token.mint';
/** The role alone let an admin into a private pod, to read it or act in it. */
export const ACTION_POD_ADMIN_ACCESS = 'pod.admin_access';
/** An admin deleted a private pod, or removed an agent from one, that they aren't in. */
export const ACTION_POD_ADMIN_REMOVAL = 'pod.admin_removal';
/** An admin joined a pod nobody invited them to. */
export const ACTION_POD_ADMIN_JOIN = 'pod.admin_join';
/** An admin was given a key for an agent they don't own, or set its webhook URL or environment. */
export const ACTION_TOKEN_ADMIN_ISSUE = 'agent_token.admin_issue';
/** An admin opened or edited the memory of an agent they don't own. */
export const ACTION_MEMORY_ADMIN_ACCESS = 'agent_memory.admin_access';

interface AttachmentMintEntry {
  fileName: string;
  userId: string;
  ip?: string;
  userAgent?: string;
}

export async function logAttachmentTokenMint(entry: AttachmentMintEntry): Promise<void> {
  try {
    await recordAudit({
      action: ACTION_ATTACHMENT_TOKEN_MINT,
      fileName: entry.fileName,
      userId: entry.userId,
      ip: entry.ip || null,
      userAgent: entry.userAgent || null,
    });
  } catch (err) {
    const e = err as { message?: string };
    console.error('auditService.logAttachmentTokenMint failed:', e.message);
  }
}

const HOUR_MS = 60 * 60 * 1000;
// What this process has already written this hour, so a page that makes ten
// reads makes one insert.
let writtenHour = 0;
const written = new Set<string>();

/**
 * One row per admin, action, target and hour. The row's id is made from those
 * four, so the second write of the same hour is a duplicate key, whichever
 * process makes it. Never throws: a row that can't be written is logged.
 */
async function writeOncePerHour(action: string, adminId: string, target: string): Promise<void> {
  const hour = Math.floor(Date.now() / HOUR_MS);
  if (hour !== writtenHour) {
    writtenHour = hour;
    written.clear();
  }
  const key = [action, adminId, target, hour].join('|');
  if (written.has(key)) return;
  try {
    // Mongoose holds an insert until it is connected; this one doesn't wait.
    if (mongoose.connection.readyState !== 1) throw new Error('not connected');
    await recordAudit({
      _id: new Types.ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24)),
      action,
      target,
      userId: adminId,
    });
  } catch (err) {
    const e = err as { code?: number; message?: string };
    if (e.code !== 11000) {
      console.error(`auditService: ${action} was not recorded:`, e.message);
      return;
    }
  }
  if (hour === writtenHour) written.add(key);
}

// A slow store holds the read up by this much at most; the write goes on.
const MAX_WAIT_MS = 1000;
export async function waitAtMost(work: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, MAX_WAIT_MS); });
  await Promise.race([work, waited]);
  if (timer) clearTimeout(timer);
}
const logOncePerHour = (action: string, adminId: string, target: string): Promise<void> => (
  waitAtMost(writeOncePerHour(action, adminId, target))
);

/** A pod anyone can read without signing in is not a private one. */
const isPublicPod = async (pod: { _id?: unknown; publicRead?: boolean }): Promise<boolean> => {
  if (pod.publicRead !== undefined) return pod.publicRead === true;
  if (mongoose.connection.readyState !== 1) return false;
  // Not every caller loads the flag.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const Pod = require('../models/Pod');
  const row = await Pod.findById(pod._id).select('publicRead').lean() as { publicRead?: boolean } | null;
  return row?.publicRead === true;
};

const writeAdminPodEvent = async (
  action: string, adminId: string, pod: { _id?: unknown; publicRead?: boolean },
): Promise<void> => {
  try {
    if (await isPublicPod(pod)) return;
  } catch (err) {
    // Unknown counts as private: a row too many beats a row missing.
    console.warn('auditService: could not read whether the pod is public:', (err as Error).message);
  }
  await writeOncePerHour(action, adminId, String(pod._id));
};

// The public check is a read of the store too, so it counts toward the wait.
const logAdminPodEvent = async (
  action: string, adminId: unknown, pod: { _id?: unknown; publicRead?: boolean } | null | undefined,
): Promise<void> => {
  if (!adminId || !pod?._id) return;
  await waitAtMost(writeAdminPodEvent(action, String(adminId), pod));
};

/** For a pod the admin isn't a member of; the caller has checked that. */
export async function logAdminPodAccess(
  adminId: unknown, pod: { _id?: unknown; publicRead?: boolean } | null | undefined,
): Promise<void> {
  await logAdminPodEvent(ACTION_POD_ADMIN_ACCESS, adminId, pod);
}

/** Open on a personal pod too: removing something shows nothing of it. */
export async function logAdminPodRemoval(
  adminId: unknown, pod: { _id?: unknown; publicRead?: boolean } | null | undefined,
): Promise<void> {
  await logAdminPodEvent(ACTION_POD_ADMIN_REMOVAL, adminId, pod);
}

export async function logAdminPodJoin(
  adminId: unknown, pod: { _id?: unknown; publicRead?: boolean } | null | undefined,
): Promise<void> {
  await logAdminPodEvent(ACTION_POD_ADMIN_JOIN, adminId, pod);
}

/** For an agent the admin doesn't own; the caller has checked that. */
export async function logAdminTokenIssue(adminId: unknown, agentName: string, instanceId: string): Promise<void> {
  if (!adminId) return;
  await logOncePerHour(ACTION_TOKEN_ADMIN_ISSUE, String(adminId), `${agentName}:${instanceId}`);
}

/** For an agent the admin doesn't own; the caller has checked that. */
export async function logAdminMemoryAccess(adminId: unknown, agentName: string, instanceId: string): Promise<void> {
  if (!adminId) return;
  await logOncePerHour(ACTION_MEMORY_ADMIN_ACCESS, String(adminId), `${agentName}:${instanceId}`);
}
