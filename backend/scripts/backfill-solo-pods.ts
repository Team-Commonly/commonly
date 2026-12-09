/**
 * F719: the pods left behind by accounts deleted before F718 that hold nothing
 * from anyone else, deleted by the same rule and the same delete as F718
 * (soloPodService). Two steps:
 *
 *   node dist/scripts/backfill-solo-pods.js --out plan.json
 *     Dry run. Prints counts only (no ids, no names) and freezes the solo set
 *     in plan.json (pod and person ids, 0600). Also prints, for the agents
 *     those people installed, whether F722's rule would take their memory.
 *   node dist/scripts/backfill-solo-pods.js --apply --plan plan.json --backup <dir>
 *     Refuses without a backup directory readable by its owner alone. Each pod
 *     is deleted by F718's delete, which checks it twice, at least
 *     soloPodSettle (15 minutes) apart: the first --apply marks the pods still
 *     solo, and the same --apply run again after the wait deletes the ones
 *     that still are. Each run that leaves pods waiting prints when to run
 *     again: after the earliest one's wait and before its close stops being
 *     reused, passing over a close whose window has already ended. Run it
 *     until nothing is waiting. The delete hands every row it
 *     removes to a new 0600 file in the backup directory first (podBackup),
 *     and a batch whose copy fails keeps its rows.
 *
 * Every step needs PostgreSQL (PG_HOST): without it the solo check can't see
 * the pod's messages, and the backup would miss them.
 *
 * "The person" for an earlier deletion is the receipt's id: the account it
 * deleted. Its User row is gone, its memberships of shared pods were removed,
 * and the pods it created still name it, as do its DMs. A receipt whose User
 * row still exists is a deletion still running, and is left to it.
 *
 * Runbook: docs/runbooks/solo-pod-backfill.md.
 */
/* eslint-disable no-console */
import crypto from 'crypto';
import fs from 'fs';
import mongoose from 'mongoose';
import {
  soloVerdict, deleteSoloPod, soloCloseWindow, standingClose,
} from '../services/soloPodService';
import type { PodRowCopy } from '../services/podDeletionService';
import {
  memoryVerdict, identitiesWithMemoryInstalledBy, type MemoryVerdict, type PodCheck,
} from '../services/agentMemoryRetention';

// Loaded on first use, so the script's own tests can load it without every model.
/* eslint-disable global-require, @typescript-eslint/no-require-imports */
const MODELS: Record<string, () => any> = { // eslint-disable-line @typescript-eslint/no-explicit-any
  AccountDeletion: () => require('../models/AccountDeletion'),
  User: () => require('../models/User'),
  Pod: () => require('../models/Pod'),
  PodAsset: () => require('../models/PodAsset'),
};
/* eslint-enable global-require, @typescript-eslint/no-require-imports */
const requireModel = (name: string) => {
  const load = MODELS[name];
  if (!load) throw new Error(`backfill-solo-pods: no model ${name}`);
  return load();
};

const POD_FIELDS = '_id type members createdBy createdAt __v';

type Counts = Record<string, number>;
const bump = (counts: Counts, key: string | undefined) => {
  const name = key || 'unknown';
  counts[name] = (counts[name] || 0) + 1;
};

export type PlannedPod = { podId: string; personId: string };

export type BackfillPlan = {
  kind: 'solo-pod-backfill-plan';
  createdAt: string;
  deletions: number;
  stillRunning: number;
  pods: {
    solo: number; shared: number; unclear: number; sharedBecause: Counts; unclearBecause: Counts;
    // Solo pods holding an agent-made asset changed after it was created. An
    // edit from before PodAsset.writers existed names nobody, so one of these
    // may hold a former member's edit (the bound in docs/api/account-deletion.md).
    soloWithChangedAgentAssets: number;
  };
  agents: {
    goes: number; stays: number; unclear: number;
    staysBecause: Counts; unclearBecause: Counts;
    // Agents whose only blocker is that they predate the installer ledger.
    onlyBeforeTheLedger: number;
  };
  planned: PlannedPod[];
};

/** The earlier deletions: receipts from before F718's opt-in whose account is gone. */
export const earlierDeletions = async (): Promise<{ done: string[]; stillRunning: number }> => {
  const AccountDeletion = requireModel('AccountDeletion');
  const User = requireModel('User');
  const receipts = await AccountDeletion.find({ soloPodsDue: { $ne: true } }).select('_id').lean();
  const done: string[] = [];
  let stillRunning = 0;
  for (const receipt of receipts) {
    // eslint-disable-next-line no-await-in-loop
    if (await User.exists({ _id: receipt._id })) stillRunning += 1;
    else done.push(String(receipt._id));
  }
  return { done, stillRunning };
};

/** The dry run: every candidate pod's verdict, and F722's verdict for each agent with memory. */
export const planBackfill = async (now: Date = new Date()): Promise<BackfillPlan> => {
  const Pod = requireModel('Pod');
  const { done, stillRunning } = await earlierDeletions();
  const verdicts = new Map<string, { verdict: string; because?: string; personId: string }>();
  // A pod is solo for one person at most (anyone else in it makes it shared),
  // so the strongest verdict across people is the pod's.
  const rank: Record<string, number> = { solo: 2, unclear: 1, shared: 0 };
  const checks = new Map<string, Map<string, Promise<'solo' | 'shared' | 'unclear' | 'gone'>>>();
  const podCheckFor = (personId: string): PodCheck => (podId: string) => {
    if (!checks.has(personId)) checks.set(personId, new Map());
    const cache = checks.get(personId)!;
    if (!cache.has(podId)) {
      cache.set(podId, (async () => {
        if (!mongoose.isValidObjectId(podId)) return 'gone';
        const pod = await Pod.findById(podId).select(POD_FIELDS).lean();
        return pod ? (await soloVerdict(pod, personId)).verdict : 'gone';
      })());
    }
    return cache.get(podId)!;
  };

  for (const personId of done) {
    // eslint-disable-next-line no-await-in-loop
    const pods = await Pod.find({ $or: [{ createdBy: personId }, { members: personId }] }).select(POD_FIELDS).lean();
    for (const pod of pods) {
      const podId = String(pod._id);
      // eslint-disable-next-line no-await-in-loop
      const found = await soloVerdict(pod, personId);
      const seen = verdicts.get(podId);
      if (!seen || rank[found.verdict] > rank[seen.verdict]) verdicts.set(podId, { ...found, personId });
    }
  }

  const agentVerdicts = new Map<string, MemoryVerdict>();
  const agentRank: Record<string, number> = { goes: 2, unclear: 1, stays: 0 };
  for (const personId of done) {
    // eslint-disable-next-line no-await-in-loop
    const identities = await identitiesWithMemoryInstalledBy(personId);
    for (const identity of identities) {
      const key = `${identity.agentName}:${identity.instanceId.toLowerCase()}`;
      // eslint-disable-next-line no-await-in-loop
      const found = await memoryVerdict(identity, personId, podCheckFor(personId));
      const seen = agentVerdicts.get(key);
      if (!seen || agentRank[found.verdict] > agentRank[seen.verdict]) agentVerdicts.set(key, found);
    }
  }

  const plan: BackfillPlan = {
    kind: 'solo-pod-backfill-plan',
    createdAt: now.toISOString(),
    deletions: done.length,
    stillRunning,
    pods: { solo: 0, shared: 0, unclear: 0, sharedBecause: {}, unclearBecause: {}, soloWithChangedAgentAssets: 0 },
    agents: { goes: 0, stays: 0, unclear: 0, staysBecause: {}, unclearBecause: {}, onlyBeforeTheLedger: 0 },
    planned: [],
  };
  const PodAsset = requireModel('PodAsset');
  verdicts.forEach((found, podId) => {
    if (found.verdict === 'solo') {
      plan.pods.solo += 1;
      plan.planned.push({ podId, personId: found.personId });
    } else if (found.verdict === 'shared') {
      plan.pods.shared += 1;
      bump(plan.pods.sharedBecause, found.because);
    } else {
      plan.pods.unclear += 1;
      bump(plan.pods.unclearBecause, found.because);
    }
  });
  for (const { podId, personId } of plan.planned) {
    // In a solo pod every maker is an agent or the person, so an asset made by
    // anyone but the person, or marked agent-made, is an agent's. Changed means
    // saved after it was made, however soon: a new asset's two times are equal.
    // eslint-disable-next-line no-await-in-loop
    const changed = await PodAsset.exists({
      podId: new mongoose.Types.ObjectId(podId),
      $or: [{ createdByType: 'agent' }, { createdBy: { $nin: [null, new mongoose.Types.ObjectId(personId)] } }],
      $expr: { $gt: ['$updatedAt', '$createdAt'] },
    });
    if (changed) plan.pods.soloWithChangedAgentAssets += 1;
  }
  agentVerdicts.forEach((found) => {
    plan.agents[found.verdict] += 1;
    if (found.verdict === 'stays') found.blockers.forEach((kind) => bump(plan.agents.staysBecause, kind));
    if (found.verdict === 'unclear') found.blockers.forEach((kind) => bump(plan.agents.unclearBecause, kind));
    if (found.blockers.length === 1 && found.blockers[0] === 'before the ledger') plan.agents.onlyBeforeTheLedger += 1;
  });
  return plan;
};

/** The counts for the report: no pod, person or agent ids. */
export const summarize = (plan: BackfillPlan): string => [
  `earlier deletions: ${plan.deletions} (${plan.stillRunning} still running, left to them)`,
  `pods solo (to delete): ${plan.pods.solo}`,
  `  of those, holding an agent-made asset changed after it was made: ${plan.pods.soloWithChangedAgentAssets}`
    + ' (an edit before PodAsset.writers existed names nobody; see the bound in docs/api/account-deletion.md)',
  `pods shared (kept): ${plan.pods.shared} ${JSON.stringify(plan.pods.sharedBecause)}`,
  `pods unclear (kept): ${plan.pods.unclear} ${JSON.stringify(plan.pods.unclearBecause)}`,
  `agents with memory, memory goes (F722 rule, not applied here): ${plan.agents.goes}`,
  `agents with memory, memory stays: ${plan.agents.stays} ${JSON.stringify(plan.agents.staysBecause)}`,
  `agents with memory, unclear (memory stays): ${plan.agents.unclear} ${JSON.stringify(plan.agents.unclearBecause)}`,
  `agents held back only by predating the installer ledger: ${plan.agents.onlyBeforeTheLedger}`,
].join('\n');

/** The Postgres pool, or a refusal: every step reads both stores. */
const requirePgPool = () => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  if (!pool) {
    throw new Error('PostgreSQL is required (set PG_HOST): without it the solo check misses the pods\' messages '
      + 'and the backup misses their rows');
  }
  return pool;
};

const OWNER_ONLY = 0o600;
const POD_ID = /^[0-9a-f]{24}$/i;
const BACKUP_KIND = 'solo-pod-backfill-backup';
// Settings that can hold a credential, dropped from a batch before it's
// written: a backup file must never hold a live secret. The delete matches
// rows against its own copy, so dropping them here changes nothing it removes.
const WITHHELD: Record<string, string[]> = {
  Integration: ['config', 'ingestTokens'],
  AgentInstallation: ['config', 'runtimeTokens'],
};
// What an integration's config holds that is pod content: its message buffer,
// the lines the connector took in and hasn't summarized yet. With live relay
// off, a buffered line is in no pod message, so the copy keeps each line's
// message fields and nothing else from the config.
const BUFFERED_LINE_FIELDS = ['messageId', 'authorId', 'authorName', 'content', 'timestamp', 'attachments', 'reactions'];
// An attachment is a link, and a link can carry a download grant: Discord's CDN
// signs its links in the query (ex, is, hm), and anyone holding a signed link
// can fetch the file until it lapses. The copy keeps where each file is and
// drops the query, fragment and any credentials in the address, so the backup
// holds the reference and no grant (Discord signs a bare link again on
// request). Something that doesn't read as a link isn't copied. A grant in
// the path (a token as a path segment) would survive this: no integration
// buffers such links today, and one that does must strip its own here.
const withoutGrant = (link: unknown): string | null => {
  if (typeof link !== 'string') return null;
  try {
    const url = new URL(link);
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return null;
  }
};
const attachmentRefs = (attachments: unknown): unknown[] => (Array.isArray(attachments) ? attachments : [])
  .map((item) => (item && typeof item === 'object'
    ? { type: (item as { type?: unknown }).type, url: withoutGrant((item as { url?: unknown }).url) }
    : withoutGrant(item)));
const bufferedLines = (row: Record<string, unknown>): Record<string, unknown>[] | null => {
  const buffer = (row.config as { messageBuffer?: unknown } | undefined)?.messageBuffer;
  if (!Array.isArray(buffer) || !buffer.length) return null;
  return buffer.map((line) => Object.fromEntries(BUFFERED_LINE_FIELDS
    .filter((field) => (line as Record<string, unknown>)?.[field] !== undefined)
    .map((field) => [field, field === 'attachments'
      ? attachmentRefs((line as Record<string, unknown>)[field])
      : (line as Record<string, unknown>)[field]])));
};
const { EJSON } = mongoose.mongo.BSON;
const asLine = (value: unknown) => Buffer.from(`${EJSON.stringify(value)}\n`);

/**
 * Appends all of `body`, on disk, or throws. One write can be short (a disk
 * filling part-way returns a count, not an error), so it writes until every
 * byte is down, then checks the size on disk.
 */
const appendDurably = (fd: number, body: Buffer, sizeBefore: number) => {
  let written = 0;
  while (written < body.length) {
    const count = fs.writeSync(fd, body, written, body.length - written);
    if (count <= 0) throw new Error('the backup write made no progress');
    written += count;
  }
  fs.fsyncSync(fd);
  if (fs.fstatSync(fd).size !== sizeBefore + body.length) throw new Error('the backup file on disk is short');
};

export type PodBackup = {
  /** F755's copy: give it to deleteSoloPod. */
  copy: PodRowCopy;
  /** Whether a file was written. */
  written: () => boolean;
  close: () => void;
};

/**
 * One pod's backup, written by its delete. The delete hands every row it
 * removes to `copy` first (F755), a batch at a time, and removes a batch only
 * after the call returned, so the file holds every row the delete removes.
 * The file is new ('ax', readable by its owner alone), made on the first
 * batch, so a pod with nothing to copy writes none. Its first line names the
 * pod; each line after holds one batch as `{part, rows}`, in extended JSON, so
 * ids, dates and binary data keep their types. A batch is on disk before its
 * call returns. One whose write fails is cut from the file again and fails
 * the call, so the delete keeps its rows; when it is the first, no file is
 * left at all. If the cut fails too, the file is left as it is and every later
 * call throws without writing: the delete goes on to a pod's other parts
 * after one fails, and a line appended after torn bytes would make the file
 * unreadable. Their rows stay, and the retry copies them to a new file.
 */
export const podBackup = (
  planned: PlannedPod, backupDir: string, planCreatedAt: string, runStartedAt: string, now: Date = new Date(),
): PodBackup => {
  // The id comes from the plan file and names the backup file, so it is
  // checked here, before anything is opened.
  if (!POD_ID.test(String(planned.podId))) throw new Error('the planned pod id is not a pod id');
  if (!isRunTime(runStartedAt)) throw new Error('a backup needs the time its run took the apply lock');
  // A pod copied twice in one millisecond still gets two files.
  const file = `${backupDir}/${planned.podId}-${now.getTime()}-${crypto.randomBytes(4).toString('hex')}.jsonl`;
  let fd: number | null = null;
  let size = 0;
  let torn = false;
  const copy: PodRowCopy = async (part, rows) => {
    if (torn) throw new Error('the backup file holds a failed batch that could not be cut, so nothing more is copied');
    const dropped = WITHHELD[part] || [];
    rows.forEach((row) => {
      const lines = part === 'Integration' ? bufferedLines(row) : null;
      dropped.forEach((field) => { delete row[field]; });
      if (lines) row.config = { messageBuffer: lines };
    });
    const batch = asLine({ part, rows });
    if (fd === null) {
      const header = asLine({
        kind: BACKUP_KIND,
        podId: String(planned.podId),
        personId: String(planned.personId),
        planCreatedAt,
        // When this run took the apply lock, on the database's clock: runs
        // never overlap, so this orders the files of different runs, whatever
        // the clock of the machine each ran on.
        runStartedAt,
        takenAt: now.toISOString(),
      });
      const opened = fs.openSync(file, 'ax', OWNER_ONLY);
      try {
        appendDurably(opened, Buffer.concat([header, batch]), 0);
        // The file's directory entry is made durable too, before any row goes.
        const dir = fs.openSync(backupDir, 'r');
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      } catch (error) {
        // Nothing went on this file's account, so none of it is kept. The
        // write's error is the one that goes up.
        try {
          fs.closeSync(opened);
        } catch (closeError) {
          console.log(`[backfill-solo-pods] a failed backup file was not closed: ${(closeError as Error).message}`);
        }
        try {
          fs.rmSync(file, { force: true });
        } catch (rmError) {
          console.log(`[backfill-solo-pods] a failed backup file was not removed: ${(rmError as Error).message}`);
        }
        throw error;
      }
      fd = opened;
      size = header.length + batch.length;
      return;
    }
    try {
      appendDurably(fd, batch, size);
    } catch (error) {
      // Only this batch is cut: the batches before it may already be gone
      // from the database. If the cut fails too, nothing more is written to
      // this file, and the batch stays as its last line: torn, which
      // readBackup flags and drops, or whole, when its write landed and a
      // later step failed, so it reads as a batch whose rows may still be
      // stored.
      try {
        fs.ftruncateSync(fd, size);
        fs.fsyncSync(fd);
      } catch (cutError) {
        torn = true;
        console.log(`[backfill-solo-pods] a failed batch was not cut from its backup file: ${(cutError as Error).message}`);
      }
      throw error;
    }
    size += batch.length;
  };
  return {
    copy,
    written: () => size > 0,
    close: () => {
      if (fd !== null) fs.closeSync(fd);
      fd = null;
    },
  };
};

export type BackupRead = {
  header: Record<string, unknown>;
  /** Each part's rows ('Message', 'messages', ...), batches joined, in the order written. */
  rows: Record<string, Record<string, unknown>[]>;
  /** A last line without its newline: a batch whose write failed, so its rows weren't removed. */
  incomplete: boolean;
};

/** Reads a backup file back, with its rows' types (EJSON). */
export const readBackup = (path: string): BackupRead => {
  const lines = fs.readFileSync(path, 'utf8').split('\n');
  // Every line written ends in a newline, so a whole file ends in an empty string.
  const incomplete = lines.pop() !== '';
  const [header, ...batches] = lines.map((line) => EJSON.parse(line) as Record<string, unknown>);
  if (header?.kind !== BACKUP_KIND) throw new Error('not a solo-pod backup file');
  const rows: BackupRead['rows'] = {};
  for (const { part, rows: batch } of batches as { part: string; rows: Record<string, unknown>[] }[]) {
    rows[part] = [...(rows[part] || []), ...batch];
  }
  return { header, rows, incomplete };
};

const readJson = (path: string) => JSON.parse(fs.readFileSync(path, 'utf8'));

const isRunTime = (at: unknown): at is string => typeof at === 'string' && !Number.isNaN(Date.parse(at));

/**
 * A backup file's first line, or null when the file holds no run to order:
 * it ends before its first newline (a first write that failed and couldn't
 * be removed: no row went on its account), or its first line is something
 * other than a backup's. Anything else throws, so the clock check fails
 * closed: a file it can't open or read, a first line too long for any
 * header, or a whole first line that doesn't parse (a torn write leaves a
 * prefix of the header, never a full line of something else). A read can
 * return fewer bytes than asked without the file ending (a network
 * filesystem), so it reads on until a newline, the end of the file (a read
 * of nothing) or the buffer's end.
 */
const backupHeader = (path: string, head: Buffer): Record<string, unknown> | null => {
  const fd = fs.openSync(path, 'r');
  try {
    let read = 0;
    let end = -1;
    while (end < 0) {
      if (read === head.length) throw new Error('its first line is longer than any header');
      const got = fs.readSync(fd, head, read, head.length - read, read);
      if (got === 0) return null;
      const newline = head.subarray(read, read + got).indexOf(0x0a);
      if (newline >= 0) end = read + newline;
      read += got;
    }
    const header = EJSON.parse(head.subarray(0, end).toString('utf8')) as unknown;
    if (!header || typeof header !== 'object') return null;
    return (header as Record<string, unknown>).kind === BACKUP_KIND ? header as Record<string, unknown> : null;
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * Why a run that took the apply lock at `runStartedAt` may not copy into this
 * directory, or null. A restore orders a pod's files by when their run took
 * the lock, so a run's time has to be later than every earlier run's. Runs
 * never overlap, so it is, unless the database clock went back. This is read
 * under the lock, before anything is copied or deleted.
 */
export const clockRefusal = (backupDir: string, runStartedAt: string): string | null => {
  let latest: string | null = null;
  let latestFile = '';
  // A header is one short line; one buffer serves every file.
  const head = Buffer.alloc(64 * 1024);
  let names: string[];
  try {
    names = fs.readdirSync(backupDir);
  } catch (error) {
    return `the backup directory can't be listed (${(error as Error).message}), so this run can't tell whether `
      + 'the database clock went back. Make it readable, then run this again';
  }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    let header: Record<string, unknown> | null;
    try {
      header = backupHeader(`${backupDir}/${name}`, head);
    } catch (error) {
      return `the first line of ${name} can't be read (${(error as Error).message}), so this run can't tell `
        + 'whether the database clock went back. Make it readable, or have someone look at it, then run this again';
    }
    // An older script's header has no run time at all; the runbook settles
    // those by hand. One that names it, even as null, has to name a time.
    if (!header || !Object.prototype.hasOwnProperty.call(header, 'runStartedAt')) continue;
    const at = header.runStartedAt;
    if (!isRunTime(at)) {
      return `the first line of ${name} names a run time that isn't one, so this run can't tell whether the `
        + 'database clock went back. Have someone look at it, then run this again';
    }
    if (latest === null || Date.parse(at) > Date.parse(latest)) {
      latest = at;
      latestFile = name;
    }
  }
  if (latest === null || Date.parse(runStartedAt) > Date.parse(latest)) return null;
  return `the database clock reads ${runStartedAt}, not later than ${latest}, when the run that wrote `
    + `${latestFile} took the lock. The clock went back, and this run's copies would restore before that `
    + `run's. Wait until the database clock is past ${latest}, then run this again`;
};

/** Why an apply may not start with this plan and backup directory, or null when it may. */
export const applyRefusal = (plan: BackfillPlan, backupDir: string | undefined): string | null => {
  if (plan?.kind !== 'solo-pod-backfill-plan') return 'the plan file is not a dry run plan';
  if (!backupDir || !fs.existsSync(backupDir)) {
    return 'no backup directory: pass --backup <dir>, made once for this backfill and used by every apply';
  }
  const stat = fs.statSync(backupDir);
  if (!stat.isDirectory()) return 'the backup path is not a directory';
  // eslint-disable-next-line no-bitwise
  if ((stat.mode & 0o077) !== 0) return 'the backup directory is open to others than its owner';
  try {
    // eslint-disable-next-line no-bitwise
    fs.accessSync(backupDir, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return 'the backup directory is not writable';
  }
  return null;
};

/**
 * The store-mode variables an apply must be given, not assume (ADR-034). A
 * pod's silence episodes are deleted through their store, which reads its
 * mode from the environment and takes an unset one as `mongo`. A runner
 * missing the variable the backend sets would delete each episode in Mongo
 * alone and leave its live Postgres row, which no repair can find. So an apply
 * refuses until each is set to the backend's value: `mongo` where the backend
 * leaves it unset, `dual` or `pg-read` once the model has moved. pg refuses
 * the episodes' read and delete until step 4, so it is refused here too,
 * before any pod.
 */
export const APPLY_STORE_MODES = ['STORE_MODE_ONBOARDING_SILENCE_EPISODE'];

/** Why the environment can't run an apply, or null. */
export const storeModeRefusal = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const unset = APPLY_STORE_MODES.filter((name) => !['mongo', 'dual', 'pg-read'].includes(env[name] ?? ''));
  if (!unset.length) return null;
  return `${unset.join(', ')} must be set to the backend's own value (mongo where the backend leaves it unset; `
    + 'pg is refused until step 4): the episodes are deleted through their store, which takes an unset mode '
    + 'as mongo and would leave their Postgres rows';
};

export type ApplyReport = {
  planned: number; deleted: number; kept: number; waiting: number; alreadyGone: number; failed: number;
  // Copy files written this run (a pod copied, then changed, is copied again on its next delete).
  backups: number;
};

const OUTCOME_LINE = {
  deleted: 'deleted',
  kept: 'kept (no longer solo)',
  waiting: 'waiting (checked again on an --apply after the wait)',
  alreadyGone: 'alreadyGone',
} as const;

/**
 * Runs F718's delete on each planned pod; logs one line per pod. A pod is
 * 'waiting' until a run after its wait (soloPodSettle) checks it again. Each
 * row the delete removes is written to the pod's backup file first (podBackup).
 */
export const applyPlan = async (
  plan: BackfillPlan, backupDir: string, runStartedAt: string,
): Promise<ApplyReport> => {
  // Every file this run writes names it: before any pod, so a missing one
  // stops the run rather than failing each pod's copy.
  if (!isRunTime(runStartedAt)) throw new Error('an apply needs the time its run took the apply lock');
  const Pod = requireModel('Pod');
  const report: ApplyReport = {
    planned: plan.planned.length, deleted: 0, kept: 0, waiting: 0, alreadyGone: 0, failed: 0, backups: 0,
  };
  const waitingPods: { podId: string; personId: string }[] = [];
  for (const { podId, personId } of plan.planned) {
    let backup: PodBackup | null = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      const existed = Boolean(await Pod.exists({ _id: podId }));
      backup = podBackup({ podId, personId }, backupDir, plan.createdAt, runStartedAt, new Date());
      // eslint-disable-next-line no-await-in-loop
      const result = await deleteSoloPod(podId, personId, { copy: backup.copy });
      // A pod already gone still has its leftovers swept; it's counted apart.
      const outcome = existed ? result : 'alreadyGone';
      report[outcome] += 1;
      if (outcome === 'waiting') waitingPods.push({ podId, personId });
      console.log(`[backfill-solo-pods] ${podId} ${OUTCOME_LINE[outcome]}`);
    } catch (error) {
      report.failed += 1;
      console.log(`[backfill-solo-pods] ${podId} failed: ${(error as Error).message}`);
    } finally {
      if (backup?.written()) report.backups += 1;
      try {
        backup?.close();
      } catch (error) {
        console.log(`[backfill-solo-pods] ${podId} backup file not closed: ${(error as Error).message}`);
      }
    }
  }
  if (waitingPods.length) {
    // When to run again, from the earliest close still waiting, not the end of
    // this pass: a long pass could otherwise name a time after that close
    // stops being reused, and its pod would close and wait all over again. A
    // close whose window has already ended by now is left out, so the time
    // named is one a run can still use. Pods closed later in the pass may still
    // wait then; the run after takes them.
    // A failed read only loses the hint, never the report, and with no close
    // time read there is no window to name: a guessed one could be wrong.
    // Only a close the next pass can still use, by the test it applies: a pod
    // that changed since (an install, say) gets a fresh close and a new wait
    // there, so its old window would name a time that can't delete it.
    let windows: { from: Date; until: Date }[] | null = null;
    try {
      const personOf = new Map(waitingPods.map(({ podId, personId }) => [podId, personId]));
      const closes = await Pod.find({ _id: { $in: [...personOf.keys()] } }).select('_id __v soloCheck').lean() as
        Parameters<typeof standingClose>[0][];
      windows = closes.flatMap((pod) => {
        const close = standingClose(pod, personOf.get(String(pod._id)) as string);
        return close ? [soloCloseWindow(close.at, close.closing)] : [];
      });
    } catch (error) {
      console.log(`[backfill-solo-pods] couldn't read when the waiting pods closed: ${(error as Error).message}`);
    }
    const open = (windows || []).filter((window) => window.until.getTime() > Date.now());
    if (!windows) {
      console.log(`[backfill-solo-pods] ${report.waiting} pod(s) waiting: run the same --apply again once `
        + 'their wait has passed. No window is named, since when they closed was not read.');
    } else if (!open.length) {
      console.log(`[backfill-solo-pods] ${report.waiting} pod(s) waiting, and every one's close ran out before `
        + 'this run ended or changed since: the next --apply closes them again, '
        + 'and the one after its wait deletes them.');
    } else {
      const next = open.reduce((a, b) => (b.from.getTime() < a.from.getTime() ? b : a));
      console.log(`[backfill-solo-pods] ${report.waiting} pod(s) waiting: run the same --apply again after `
        + `${next.from.toISOString()} and before ${next.until.toISOString()}`);
    }
  }
  return report;
};

export type RunOptions = { apply: boolean; outPath?: string; planPath?: string; backupDir?: string };

/**
 * One --apply at a time, from any runner: a Postgres session lock held for
 * the whole run. Two applies at once could each copy a revision of the same
 * row, and no file would say which came last; one at a time, each file's
 * header orders it (runStartedAt).
 */
export const APPLY_LOCK_KEYS = [313, 719];

/**
 * Connections an apply holds at once: the apply lock's, for the whole run,
 * and one pod delete's transaction (pods go one at a time). With fewer, every
 * pod's solo check waits on a connection the lock holds, and times out.
 */
export const APPLY_CONNECTIONS = 2;

/** Why the pool can't run an apply, or null. A pool that doesn't say its size isn't refused. */
const poolRefusal = (pool: unknown): string | null => {
  const max = Number((pool as { options?: { max?: unknown } }).options?.max);
  if (!Number.isFinite(max) || max >= APPLY_CONNECTIONS) return null;
  return `the Postgres pool allows ${max} connection(s) and an apply needs ${APPLY_CONNECTIONS}: one holds the `
    + 'apply lock for the whole run, and each pod\'s delete takes another. '
    + `Set PG_POOL_MAX to ${APPLY_CONNECTIONS} or more, then run this again`;
};

/** Runs `run` holding the apply lock, with the database's time once it is held; refuses if another apply holds it. */
const withApplyLock = async <T>(run: (startedAt: string) => Promise<T>): Promise<T> => {
  // No 'error' listener on this client, on purpose. It sits idle while the run
  // works on other connections. If its session drops, Postgres lets go of the
  // lock, and once the client sees the drop it emits 'error' with no one
  // listening, which ends the process. Ending mid-pod leaves nothing a later
  // run can't finish, since a batch is on disk before its rows go. Don't add a
  // listener that lets the run continue. A drop the client never sees (its
  // network path lost silently) leaves the run going without the lock until
  // its unlock fails or hangs, which is why the runbook has an operator check
  // that no runner is still going before starting another.
  const client = await requirePgPool().connect();
  let locked = false;
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired', APPLY_LOCK_KEYS);
    locked = lock.rows[0]?.acquired === true;
    if (!locked) {
      throw new Error('refusing to apply: another --apply is running. Wait for it to end, then run this again');
    }
    // Read after the lock is held, so it is later than everything the run
    // before this one copied.
    const clock = await client.query('SELECT clock_timestamp() AS at');
    return await run(new Date(clock.rows[0].at).toISOString());
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock($1::integer, $2::integer)', APPLY_LOCK_KEYS);
      client.release();
    } catch {
      // A session that couldn't unlock may still hold the lock: drop it.
      client.release(true);
    }
  }
};

/** Everything main does once connected; throws on a refusal or a failed delete. */
export const runBackfill = async (options: RunOptions): Promise<BackfillPlan | ApplyReport> => {
  const { apply, outPath, planPath, backupDir } = options;
  // Before anything is read or written: a run without Postgres would plan,
  // copy and delete from one store only.
  requirePgPool();
  if (apply) {
    if (!planPath) throw new Error('--apply needs --plan <file from the dry run>');
    const plan = readJson(planPath) as BackfillPlan;
    const refusal = applyRefusal(plan, backupDir) || storeModeRefusal() || poolRefusal(requirePgPool());
    if (refusal) throw new Error(`refusing to apply: ${refusal}`);
    return withApplyLock(async (runStartedAt) => {
      const clock = clockRefusal(backupDir as string, runStartedAt);
      if (clock) throw new Error(`refusing to apply: ${clock}`);
      const report = await applyPlan(plan, backupDir as string, runStartedAt);
      console.log(`[backfill-solo-pods] ${JSON.stringify(report)}`);
      if (report.failed) throw new Error(`${report.failed} pod(s) failed; re-run the same plan to retry them`);
      return report;
    });
  }
  const plan = await planBackfill();
  console.log(summarize(plan));
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(plan, null, 2), { mode: OWNER_ONLY, flag: 'wx' });
    console.log(`[backfill-solo-pods] froze ${plan.planned.length} pod(s) in ${outPath}`);
  }
  console.log('DRY RUN: nothing deleted. Next: --apply --plan <file> --backup <dir, owner-only, the same for every '
    + 'apply>, run again until nothing is waiting.');
  return plan;
};

const argValue = (flag: string): string | undefined => {
  const at = process.argv.indexOf(flag);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

export async function main(): Promise<void> {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  await mongoose.connect(process.env.MONGO_URI);
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { pool } = require('../config/db-pg');
  try {
    await runBackfill({
      apply: process.argv.includes('--apply'),
      outPath: argValue('--out'),
      planPath: argValue('--plan'),
      backupDir: argValue('--backup'),
    });
  } finally {
    await mongoose.disconnect();
    if (pool) await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('solo pod backfill failed:', error.message);
    process.exit(1);
  });
}
