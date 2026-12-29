#!/usr/bin/env node
/*
 * F819: count, or delete, pod memory the server wrote by itself and nobody
 * chose to keep. Three kinds, one per run:
 *
 *   recaps  Copies of a pod's chat recaps, saved before every message still in
 *           that pod. What they quote is gone. A copy goes with its messages
 *           now (services/recapCopies.ts); these lost theirs earlier. Pods in
 *           PG_RETENTION_EXEMPT_POD_IDS keep their copies.
 *   skills  Skills a model wrote from a pod's chat, in every pod. All their
 *           marks have to be there, so one that a person imported, wrote or
 *           edited never matches, and neither does one without marks.
 *   chats   Summaries of connected chats, in every pod, and the second record
 *           Discord's had, in both databases. Only those older than a message
 *           may get here, and saved before the server marked them. The nightly
 *           clean-up takes the marked ones (services/connectedChatSummaries.ts).
 *           The count is of both together.
 *
 * With the kind alone it counts and writes nothing. `--delete=<count>` deletes,
 * and stops when it finds more than 1% above or below that count. It looks
 * again at that moment, so a recap whose messages are back stays. It is safe to
 * run again.
 *
 * LEAVE_PODS_NAMING holds words, separated by commas. A pod is left alone when
 * its name or description has one of them, whatever the case and spaces. When
 * the pod is gone, the memory's own text is what counts. Deleting needs the
 * variable set, and empty means no pod is left out.
 *
 * Usage:
 *   cd backend && node dist/scripts/clear-old-pod-memory.js recaps
 *   cd backend && LEAVE_PODS_NAMING= node dist/scripts/clear-old-pod-memory.js recaps --delete=120
 */

/* eslint-disable no-console */
import mongoose from 'mongoose';
import Integration from '../models/Integration';
import Pod from '../models/Pod';
import PodAsset from '../models/PodAsset';
import PGMessage from '../models/pg/Message';
import { discordSummariesBefore, removeDiscordSummaries } from '../repositories/discordSummaryHistoryRepository';
import { oldestKept } from '../services/connectedChatSummaries';
import { retentionWindowDays } from '../services/pgRetentionService';
import { CHAT_COPY, removePodMemory } from '../services/recapCopies';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- it exports CommonJS
const { pool } = require('../config/db-pg') as {
  pool: { query: (sql: string) => Promise<{ rows: Array<{ pod_id: string; oldest: Date }> }>; end: () => Promise<void> } | null;
};

const KINDS: Record<'recaps' | 'skills' | 'chats', Record<string, unknown>> = {
  recaps: CHAT_COPY,
  skills: {
    type: 'skill',
    sourceType: 'llm-skill',
    createdByType: 'system',
    'metadata.generator': { $in: ['llm', 'gemini'] },
    createdBy: null,
    'writers.0': { $exists: false },
    'metadata.scope': null,
    'metadata.sourceUrl': null,
  },
  chats: { type: 'integration-summary', 'metadata.connectedChat': { $ne: true } },
};
type Kind = keyof typeof KINDS;

export interface Found {
  rows: number;
  pods: number;
  leftByName: number;
  matches: Array<Record<string, unknown>>;
  /** Discord's second record, for `chats`. They are in `rows` and `leftByName` too. */
  discord: string[];
}

const squeeze = (text: unknown): string => String(text ?? '').toLowerCase().replace(/\s+/g, '');

/** Chats: what was saved before this is older than any message may get. */
const messageLimit = (): Date => {
  const days = retentionWindowDays();
  if (!Number.isFinite(days)) throw new Error('PG_MESSAGE_RETENTION_DAYS is not a number of days');
  return oldestKept(days);
};

/** When the oldest message still in each pod was posted. */
export const oldestMessages = async (): Promise<Map<string, Date>> => {
  if (!pool) throw new Error('PostgreSQL is required: without it every message would look deleted');
  const { rows } = await pool.query('SELECT lower(pod_id) AS pod_id, MIN(created_at) AS oldest FROM messages GROUP BY 1');
  return new Map(rows.map((row) => [row.pod_id, row.oldest]));
};

const find = async (kind: Kind): Promise<Found> => {
  const words = String(process.env.LEAVE_PODS_NAMING ?? '').split(',').map(squeeze).filter(Boolean);
  const named = (...texts: unknown[]): boolean => {
    const text = texts.map(squeeze).join('\n');
    return words.some((word) => text.includes(word));
  };
  const marks = KINDS[kind];
  // Nothing saved from here on: a pod with no messages may be written in again.
  const latest = kind === 'chats' ? messageLimit() : new Date();
  const oldest = kind === 'recaps' ? await oldestMessages() : new Map<string, Date>();
  const keepList = new Set(kind === 'recaps' ? PGMessage.retentionExemptPodIds() : []);
  const podIds = ((await PodAsset.distinct('podId', marks)) as mongoose.Types.ObjectId[])
    .filter((id) => !keepList.has(String(id)));
  const pods = new Map((await Pod.find({ _id: { $in: podIds } }).select('name description').lean())
    .map((pod) => [String(pod._id), pod]));

  const found: Found = { rows: 0, pods: 0, leftByName: 0, matches: [], discord: [] };
  for (const podId of podIds) {
    const pod = pods.get(String(podId));
    const before = oldest.get(String(podId));
    let match: Record<string, unknown> = { ...marks, podId, createdAt: { $lt: before ?? latest } };
    /* eslint-disable no-await-in-loop -- one pod at a time keeps the reads small */
    let rows = await PodAsset.countDocuments(match);
    let left = pod && named(pod.name, pod.description) ? rows : 0;
    if (!pod && words.length) {
      const ids: unknown[] = [];
      for await (const row of PodAsset.find(match).select('title content tags metadata').lean().cursor()) {
        if (!named(row.title, row.content, row.tags, JSON.stringify(row.metadata))) ids.push(row._id);
      }
      left = rows - ids.length;
      match = { ...match, _id: { $in: ids } };
    }
    /* eslint-enable no-await-in-loop */
    rows -= left;
    found.leftByName += left;
    if (rows) {
      found.rows += rows;
      found.pods += 1;
      found.matches.push(match);
    }
  }
  if (kind !== 'chats') return found;

  const records = await discordSummariesBefore(latest);
  const podOf = new Map((await Integration.find({
    _id: { $in: records.map((record) => record.integrationId) }, podId: { $ne: null },
  }).select('podId').lean()).map((integration) => [String(integration._id), String(integration.podId)]));
  const podsOfRecords = new Map((await Pod.find({ _id: { $in: [...podOf.values()] } }).select('name description').lean())
    .map((pod) => [String(pod._id), pod]));
  found.discord = records.filter((record) => {
    const pod = podsOfRecords.get(podOf.get(record.integrationId) ?? '');
    return !(pod ? named(pod.name, pod.description) : named(record.content));
  }).map((record) => record.id);
  found.rows += found.discord.length;
  found.leftByName += records.length - found.discord.length;
  return found;
};

const report = (kind: Kind, label: string, found: Found): void => {
  const second = kind === 'chats' ? ` (${found.discord.length} of them in Discord's own record)` : '';
  console.log(`[clear-old-pod-memory] ${kind} ${label}: ${found.rows}${second}, `
    + `pod memory in ${found.pods} pods, ${found.leftByName} left alone by name`);
};

/** argv is a parameter so the service test can drive it against its own databases. */
export const run = async (argv: string[]): Promise<Found> => {
  const [kind, option, ...rest] = argv;
  const expected = option === undefined ? null : Number(/^--delete=(\d+)$/.exec(option)?.[1] ?? NaN);
  if (!Object.keys(KINDS).includes(kind) || Number.isNaN(expected) || rest.length) {
    throw new Error(`unknown argument(s): ${argv.join(' ')} (recaps, skills or chats to count, then --delete=<count> to delete)`);
  }
  if (expected !== null && process.env.LEAVE_PODS_NAMING === undefined) {
    throw new Error('LEAVE_PODS_NAMING is not set: say which pods to leave alone, or set it empty for none');
  }
  const found = await find(kind as Kind);
  report(kind as Kind, 'to delete', found);
  if (expected === null) return found;
  if (Math.abs(found.rows - expected) > expected / 100) {
    throw new Error(`expected about ${expected}, found ${found.rows}: nothing deleted`);
  }
  let deleted = 0;
  for (const match of found.matches) {
    // eslint-disable-next-line no-await-in-loop
    deleted += await removePodMemory(match);
  }
  if (found.discord.length) deleted += await removeDiscordSummaries(found.discord);
  console.log(`[clear-old-pod-memory] deleted ${deleted}`);
  const left = await find(kind as Kind);
  report(kind as Kind, 'still to delete', left);
  return left;
};

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGO_URI;
    if (!uri) throw new Error('MONGO_URI is required');
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    try {
      await run(process.argv.slice(2));
    } finally {
      await mongoose.disconnect();
      await pool?.end();
    }
  })().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
