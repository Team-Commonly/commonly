/**
 * pgRetentionService
 *
 * Daily cron that deletes PostgreSQL chat messages older than the configured
 * retention window (default: 30 days). Controlled by the
 * `PG_MESSAGE_RETENTION_DAYS` env var.
 *
 * If after the initial delete the database is still above
 * `PG_USAGE_TARGET_PCT` of `PG_CAPACITY_BYTES`, retention steps down by
 * `PG_RETENTION_STEP_DAYS` (default 1) per pass until usage drops under the
 * target or a floor of 1 day is reached. Keeps as much history as the disk
 * allows.
 *
 * Intentionally kept separate from schedulerService so that other tracks can
 * edit schedulerService without stomping on this cron (and vice versa).
 */

// eslint-disable-next-line global-require
const cron = require('node-cron');
// eslint-disable-next-line global-require
const Message = require('../models/pg/Message') as {
  deleteOlderThan: (days: number, expiringAuthorIds?: string[]) => Promise<{ deleted: number; reRooted: number | null }>;
  retentionExemptPodIds: () => string[];
};
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const { default: AgentIdentityService, carriesAgentMarkers } = require('./agentIdentityService') as {
  default: { identityNames: (name: string) => string[] };
  carriesAgentMarkers: (row: unknown) => boolean;
};
// eslint-disable-next-line global-require
const PgRetentionRun = require('../models/pg/PgRetentionRun') as {
  start: (input: { configuredRetentionDays: number | null; targetBytes: number | null }) => Promise<number>;
  finish: (runId: number, outcome: {
    status: 'completed' | 'aborted' | 'failed' | 'skipped';
    finalRetentionDays: number | null;
    protectedPodCount: number | null;
    deletedMessageCount: number;
    reRootedCount: number | null;
    initialSizeBytes: number | null;
    finalSizeBytes: number | null;
    detail?: string | null;
  }) => Promise<void>;
};
// eslint-disable-next-line global-require
const { pool } = require('../config/db-pg') as {
  pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
};

const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_CAPACITY_BYTES = 8 * 1024 * 1024 * 1024; // Cloud SQL tier: 8 GiB
const DEFAULT_USAGE_TARGET_PCT = 75;
const DEFAULT_STEP_DAYS = 1;
const FLOOR_DAYS = 1;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

interface AuthorRow {
  _id: unknown;
  isBot?: boolean;
  botType?: string;
  botMetadata?: { agentName?: string; instanceId?: string; ownerUserId?: unknown };
}

interface InstallRow { agentName: string; instanceId?: string; installedBy: unknown }

interface CronJob {
  start(): void;
  stop(): void;
}

let scheduledJob: CronJob | null = null;

function resolvePositiveNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return NaN;
  return parsed;
}

export function resolveRetentionDays(): number {
  return resolvePositiveNumber(process.env.PG_MESSAGE_RETENTION_DAYS, DEFAULT_RETENTION_DAYS);
}

/**
 * The window the first delete of a run uses: whole days, never under the floor.
 * The local backfill computes its expiry from this too, so it skips exactly
 * the rows a run would delete.
 */
export function retentionWindowDays(days: number = resolveRetentionDays()): number {
  return Math.max(FLOOR_DAYS, Math.trunc(days));
}

function resolveCapacityBytes(): number {
  return resolvePositiveNumber(process.env.PG_CAPACITY_BYTES, DEFAULT_CAPACITY_BYTES);
}

function resolveUsageTargetPct(): number {
  const pct = resolvePositiveNumber(process.env.PG_USAGE_TARGET_PCT, DEFAULT_USAGE_TARGET_PCT);
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return DEFAULT_USAGE_TARGET_PCT;
  return pct;
}

function resolveStepDays(): number {
  const step = resolvePositiveNumber(process.env.PG_RETENTION_STEP_DAYS, DEFAULT_STEP_DAYS);
  if (!Number.isFinite(step) || step <= 0) return DEFAULT_STEP_DAYS;
  return Math.max(1, Math.trunc(step));
}

async function getDatabaseSizeBytes(): Promise<number | null> {
  try {
    const result = await pool.query('SELECT pg_database_size(current_database())::bigint AS size');
    const raw = result.rows?.[0]?.size;
    const size = typeof raw === 'string' ? Number(raw) : (raw as number | undefined);
    return Number.isFinite(size) ? (size as number) : null;
  } catch (err) {
    console.error('[pg-retention] pg_database_size failed:', (err as Error).message);
    return null;
  }
}

async function vacuumMessages(): Promise<void> {
  try {
    // Plain VACUUM — frees pages for reuse without locking writers.
    // VACUUM FULL would reclaim OS-level disk but takes an ACCESS EXCLUSIVE lock.
    await pool.query('VACUUM ANALYZE messages');
  } catch (err) {
    console.error('[pg-retention] vacuum failed:', (err as Error).message);
  }
}

/** Account ids an operator names as the team, from PG_RETENTION_TEAM_USER_IDS. */
function retentionTeamUserIds(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(String(env.PG_RETENTION_TEAM_USER_IDS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean))];
}

/**
 * Authors whose messages expire even in a pod PG_RETENTION_EXEMPT_POD_IDS lists.
 *
 * The privacy page promises everyone the same window on every plan. An operator
 * may keep its own rooms for longer, but that is its choice to make about its own
 * messages, not a visitor's. So a listed pod keeps what the team wrote, and
 * anybody else's messages there go on the normal schedule.
 *
 * An agent's owners are read as agentOwnerService reads them: whoever installed
 * it and its `ownerUserId`, leaving out agents, since one can be its own
 * installer (ADR-004 C1). It counts as a visitor's only when somebody owns it and
 * nobody on the team does. One with no owner on record is kept: a wrong delete
 * here can't be undone. An author or owner with no account left is a person who
 * deleted it.
 *
 * With no PG_RETENTION_TEAM_USER_IDS there is nobody to tell apart, so listed
 * pods keep everything.
 *
 * Throws when a named account doesn't exist. A typo, or a lookup against the
 * wrong database, would otherwise make the team's own messages look like a
 * visitor's and delete them for good; the caller aborts the run instead.
 */
export async function resolveExpiringAuthorIds(podIds: string[]): Promise<string[]> {
  const team = retentionTeamUserIds();
  if (podIds.length === 0 || team.length === 0) return [];
  const badId = [...podIds, ...team].find((id) => !OBJECT_ID.test(id));
  if (badId) throw new Error(`not an id: ${badId}`);

  const found = await User.find({ _id: { $in: team } }).select('_id').lean();
  if (found.length !== team.length) {
    throw new Error(`PG_RETENTION_TEAM_USER_IDS names ${team.length} accounts, found ${found.length}`);
  }

  const { rows } = await pool.query('SELECT DISTINCT user_id FROM messages WHERE lower(pod_id) = ANY($1)', [podIds]);
  const others = rows.map((r) => String(r.user_id)).filter((id) => OBJECT_ID.test(id) && !team.includes(id));
  if (others.length === 0) return [];

  const authors: AuthorRow[] = await User.find({ _id: { $in: others } })
    .select('_id isBot botType botMetadata').lean();
  const agents = authors.filter(isAgentRow);
  // Removed installs count too: an agent's history outlives its seat in the pod.
  const installs: InstallRow[] = agents.length
    ? await AgentInstallation.find({ podId: { $in: podIds } }).select('agentName instanceId installedBy').lean()
    : [];
  const owners = new Map(agents.map((agent) => [String(agent._id), ownerIds(agent, installs)]));
  const ownerRows: AuthorRow[] = await User.find({ _id: { $in: [...new Set([...owners.values()].flat())] } })
    .select('_id isBot botType botMetadata').lean();
  const agentOwners = new Set(ownerRows.filter(isAgentRow).map((row) => String(row._id)));

  const owned = (id: string) => owners.get(id)!.filter((owner) => !agentOwners.has(owner));
  const unowned = [...owners.keys()].filter((id) => owned(id).length === 0).length;
  if (unowned) console.log(`[pg-retention] kept ${unowned} agent author(s) with no owner on record in listed pods`);

  return others.filter((id) => {
    if (!owners.has(id)) return true;
    const named = owned(id);
    return named.length > 0 && !named.some((owner) => team.includes(owner));
  });
}

const isAgentRow = (row: AuthorRow): boolean => row.isBot === true || carriesAgentMarkers(row);

/** Every id on record as the agent's installer in these rows, or as its owner. */
function ownerIds(agent: AuthorRow, installs: InstallRow[]): string[] {
  const { agentName, instanceId, ownerUserId } = agent.botMetadata || {};
  const names = agentName ? AgentIdentityService.identityNames(agentName) : [];
  const instance = (value?: string) => (value || 'default').toLowerCase();
  return [
    ownerUserId,
    ...installs
      .filter((row) => names.includes(row.agentName.toLowerCase()) && instance(row.instanceId) === instance(instanceId))
      .map((row) => row.installedBy),
  ].map((id) => String(id || '')).filter((id) => OBJECT_ID.test(id));
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  return `${bytes} B`;
}

export async function runMessageRetention(): Promise<void> {
  let runId: number | null = null;
  let currentDays: number | null = null;
  let totalDeleted = 0;
  let totalReRooted: number | null = 0;
  let protectedPodCount: number | null = null;
  let initialSize: number | null = null;
  let size: number | null = null;

  const finishRun = async (outcome: {
    status: 'completed' | 'aborted' | 'failed' | 'skipped';
    detail?: string | null;
  }): Promise<void> => {
    if (runId === null) return;
    try {
      await PgRetentionRun.finish(runId, {
        status: outcome.status,
        finalRetentionDays: currentDays,
        protectedPodCount,
        deletedMessageCount: totalDeleted,
        reRootedCount: totalReRooted,
        initialSizeBytes: initialSize,
        finalSizeBytes: size,
        detail: outcome.detail || null,
      });
    } catch (recordError) {
      // Do not rewrite a completed run as failed if the *recording* update
      // flakes. Its surviving `running` row is the honest durable signal.
      console.error('[pg-retention] could not persist run outcome:', (recordError as Error).message);
    }
  };

  try {
    const startDays = resolveRetentionDays();
    if (!Number.isFinite(startDays) || startDays <= 0) {
      // This is still a scheduled run. Persist the configuration failure so a
      // restart cannot turn "cron fired but safely skipped" into "cron never
      // fired".
      runId = await PgRetentionRun.start({ configuredRetentionDays: null, targetBytes: null });
      await finishRun({ status: 'skipped', detail: 'invalid PG_MESSAGE_RETENTION_DAYS' });
      console.warn(
        '[pg-retention] invalid PG_MESSAGE_RETENTION_DAYS, skipping (value=%s)',
        process.env.PG_MESSAGE_RETENTION_DAYS,
      );
      return;
    }

    const capacity = resolveCapacityBytes();
    const targetPct = resolveUsageTargetPct();
    const stepDays = resolveStepDays();
    const targetBytes = Math.floor(capacity * (targetPct / 100));

    // Start the durable observation BEFORE touching entitlement or messages.
    // If this fails, the outer catch leaves without deleting invisibly.
    runId = await PgRetentionRun.start({
      configuredRetentionDays: Math.trunc(startDays),
      targetBytes,
    });

    // Resolved ONCE per run and threaded through every tier below, including
    // the step-down. A failure here aborts before a single row is deleted —
    // see resolveExpiringAuthorIds.
    const protectedPodIds = Message.retentionExemptPodIds();
    let expiringAuthorIds: string[];
    try {
      expiringAuthorIds = await resolveExpiringAuthorIds(protectedPodIds);
    } catch (err) {
      await finishRun({
        status: 'aborted',
        detail: `could not tell whose messages listed pods keep: ${(err as Error).message}`,
      });
      console.error(
        '[pg-retention] ABORT: could not tell whose messages listed pods keep, refusing to delete: %s',
        (err as Error).message,
      );
      return;
    }
    protectedPodCount = protectedPodIds.length;

    initialSize = await getDatabaseSizeBytes();
    console.log(
      `[pg-retention] start: size=${initialSize !== null ? formatBytes(initialSize) : 'unknown'} ` +
      `target=${formatBytes(targetBytes)} (${targetPct}% of ${formatBytes(capacity)}) ` +
      `retention=${startDays}d step=${stepDays}d protectedPods=${protectedPodIds.length} ` +
      `expiringAuthors=${expiringAuthorIds.length}`,
    );

    currentDays = retentionWindowDays(startDays);

    const first = await Message.deleteOlderThan(currentDays, expiringAuthorIds);
    totalDeleted += first.deleted || 0;
    if (first.reRooted === null) totalReRooted = null;
    else if (totalReRooted !== null) totalReRooted += first.reRooted || 0;
    await vacuumMessages();
    size = await getDatabaseSizeBytes();
    console.log(
      `[pg-retention] tier ${currentDays}d: deleted ${first.deleted || 0} ` +
      `size=${size !== null ? formatBytes(size) : 'unknown'}`,
    );

    // Bail reason governs the final log. "vacuumCantReclaim" means regular
    // VACUUM can't shrink the physical file — stepping deeper would over-delete
    // history without reclaiming disk (operator needs VACUUM FULL / pg_repack /
    // bigger tier).
    let bailReason: 'underTarget' | 'floorReached' | 'vacuumCantReclaim' = 'underTarget';

    while (true) {
      if (size === null || size <= targetBytes) {
        bailReason = 'underTarget';
        break;
      }
      if (currentDays <= FLOOR_DAYS) {
        bailReason = 'floorReached';
        break;
      }
      const sizeBefore = size;
      currentDays = Math.max(FLOOR_DAYS, currentDays - stepDays);
      const tierResult = await Message.deleteOlderThan(currentDays, expiringAuthorIds);
      totalDeleted += tierResult.deleted || 0;
      if (tierResult.reRooted === null) totalReRooted = null;
      else if (totalReRooted !== null) totalReRooted += tierResult.reRooted || 0;
      await vacuumMessages();
      size = await getDatabaseSizeBytes();
      console.log(
        `[pg-retention] tier ${currentDays}d: deleted ${tierResult.deleted || 0} ` +
        `size=${size !== null ? formatBytes(size) : 'unknown'} ` +
        `(was ${formatBytes(sizeBefore)} > target=${formatBytes(targetBytes)})`,
      );
      if (size !== null && size >= sizeBefore) {
        bailReason = 'vacuumCantReclaim';
        break;
      }
    }

    if (size !== null && size > targetBytes) {
      if (bailReason === 'vacuumCantReclaim') {
        console.warn(
          `[pg-retention] still over target after vacuum stopped reclaiming — ` +
          `size=${formatBytes(size)} target=${formatBytes(targetBytes)} retention=${currentDays}d. ` +
          `Regular VACUUM cannot shrink the physical file; run VACUUM FULL / pg_repack, ` +
          `audit non-message tables, or upgrade the Cloud SQL tier.`,
        );
      } else {
        console.warn(
          `[pg-retention] still over target at floor=${FLOOR_DAYS}d — ` +
          `size=${formatBytes(size)} target=${formatBytes(targetBytes)}. ` +
          `Capacity upgrade or non-message table audit needed.`,
        );
      }
    }

    console.log(
      `[pg-retention] done: totalDeleted=${totalDeleted} finalRetention=${currentDays}d ` +
      `size=${size !== null ? formatBytes(size) : 'unknown'}`,
    );
    await finishRun({ status: 'completed' });
  } catch (err) {
    await finishRun({ status: 'failed', detail: (err as Error).message });
    // Swallow so cron keeps running — never crash the host process from a
    // retention failure. Next run will retry.
    console.error('[pg-retention] failed:', (err as Error).message);
  }
}

// The day's cleanup: chat first, then the connect line's reports past their
// 90 days (F840), then summaries of connected chats as old as a message may get.
// None throws, so one can't keep the others from running.
export async function runDailyRetention(): Promise<void> {
  await runMessageRetention();
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  await (require('./agentRunReportService') as { sweepRunReports: () => Promise<void> }).sweepRunReports();
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  await (require('./connectedChatSummaries') as { sweepConnectedChatSummaries: (days: number) => Promise<void> })
    .sweepConnectedChatSummaries(retentionWindowDays());
}

export function initPgRetention(): void {
  if (scheduledJob) {
    console.log('[pg-retention] already scheduled, skipping re-init');
    return;
  }
  try {
    scheduledJob = cron.schedule('0 3 * * *', runDailyRetention, { timezone: 'UTC' }) as CronJob;
    console.log('[pg-retention] scheduled daily cleanup at 03:00 UTC');
  } catch (err) {
    console.error('[pg-retention] failed to schedule cron:', (err as Error).message);
  }
}

export default {
  runMessageRetention,
  runDailyRetention,
  initPgRetention,
};

// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
