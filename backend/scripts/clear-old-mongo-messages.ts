#!/usr/bin/env node
/*
 * Count, or delete, the chat messages in MongoDB that will never be copied to
 * PostgreSQL. With PostgreSQL set up nothing shows them any more. They are the
 * ones backfill-local-messages-to-pg skips, by its own filter: older than a
 * message may get here (PG_MESSAGE_RETENTION_DAYS), or from a deleted pod.
 *
 * A pod in PG_RETENTION_EXEMPT_POD_IDS keeps every message, also when the pod
 * itself is gone. The run says how many of its messages are still only here. An
 * entry that isn't a pod id would protect nothing, so the run refuses the list.
 *
 * Without an argument it counts and writes nothing. `--delete=<count>` deletes,
 * and stops when it finds more than 1% above or below that count. It looks
 * again at that moment, so a message copied since the count stays. A pod's
 * recaps that may quote a deleted message go with it, as in the nightly
 * clean-up. It is safe to run again. Run inbox-deleted-messages after it: an
 * inbox item can still quote a message this took.
 *
 * LEAVE_PODS_NAMING holds words, separated by commas. A pod is left alone when
 * its name or description has one of them, whatever the case and spaces. When
 * the pod is gone, each message's own text is what counts. Deleting needs the
 * variable set, and empty means no pod is left out.
 *
 * Usage:
 *   cd backend && node dist/scripts/clear-old-mongo-messages.js
 *   cd backend && LEAVE_PODS_NAMING= node dist/scripts/clear-old-mongo-messages.js --delete=120
 */

/* eslint-disable no-console */
import mongoose from 'mongoose';
import Message from '../models/Message';
import Pod from '../models/Pod';
import PGMessage from '../models/pg/Message';
import { dropRecapsCovering } from '../services/summaryRetention';
import { productionDeps } from './backfill-local-messages-to-pg';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- it exports CommonJS
const { pool } = require('../config/db-pg') as { pool: Parameters<typeof productionDeps>[0] | null };

type Filter = Record<string, unknown>;

export interface Found {
  /** Past the message limit. */
  expired: number;
  /** From a pod that neither store has any more. */
  orphaned: number;
  pods: number;
  leftByName: number;
  leftByList: number;
  cutoff: Date | null;
  matches: Array<{ podId: unknown; match: Filter }>;
}

const squeeze = (text: unknown): string => String(text ?? '').toLowerCase().replace(/\s+/g, '');

const find = async (): Promise<Found> => {
  if (!pool) throw new Error('PostgreSQL is required: without it these messages are the chat itself');
  const wanted = String(process.env.LEAVE_PODS_NAMING ?? '');
  const words = wanted.split(',').map(squeeze).filter(Boolean);
  if (wanted.trim() && !words.length) throw new Error('LEAVE_PODS_NAMING has no word in it');
  const named = (...texts: unknown[]): boolean => {
    const text = texts.map(squeeze).join('\n');
    return words.some((word) => text.includes(word));
  };

  const listed = PGMessage.retentionExemptPodIds();
  const unreadable = listed.filter((id) => !/^[0-9a-f]{24}$/.test(id));
  if (unreadable.length) throw new Error(`PG_RETENTION_EXEMPT_POD_IDS has an entry that is no pod id: ${unreadable.join(', ')}`);
  const { orphaned, expired, cutoff } = await productionDeps(pool).neverCopied();
  const found: Found = {
    expired: 0,
    orphaned: 0,
    pods: 0,
    leftByName: 0,
    leftByList: await Message.countDocuments({ reconciledAt: { $exists: false }, podId: { $in: listed } }),
    cutoff,
    matches: [],
  };
  /* eslint-disable no-await-in-loop -- one pod at a time keeps the reads small */
  const kinds: Array<['expired' | 'orphaned', Filter | null]> = [['expired', expired], ['orphaned', orphaned]];
  for (const [kind, filter] of kinds) {
    const podIds = filter
      ? ((await Message.distinct('podId', filter)) as mongoose.Types.ObjectId[])
        .filter((id) => !listed.includes(String(id)))
      : [];
    // Either store can be the only one that still has the pod, and its name.
    const { rows: mirrored } = await pool.query('SELECT id, name, description FROM pods WHERE id = ANY($1)', [podIds.map(String)]);
    const pods = [
      ...(await Pod.find({ _id: { $in: podIds } }).select('name description').lean())
        .map((pod) => ({ ...pod, id: String(pod._id) })),
      ...mirrored,
    ];
    for (const podId of podIds) {
      const known = pods.filter((pod) => pod.id === String(podId));
      let match: Filter = { $and: [filter, { podId }] };
      let rows = await Message.countDocuments(match);
      let left = named(...known.flatMap((pod) => [pod.name, pod.description])) ? rows : 0;
      if (!known.length && words.length) {
        const ids: unknown[] = [];
        for await (const row of Message.find(match).select('content summary payload metadata').lean().cursor()) {
          if (!named(row.content, row.summary, JSON.stringify(row.payload), JSON.stringify(row.metadata))) ids.push(row._id);
        }
        left = rows - ids.length;
        match = { $and: [filter, { podId }, { _id: { $in: ids } }] };
      }
      rows -= left;
      found.leftByName += left;
      if (rows) {
        found[kind] += rows;
        found.pods += 1;
        found.matches.push({ podId, match });
      }
    }
  }
  /* eslint-enable no-await-in-loop */
  return found;
};

const report = (label: string, found: Found): void => {
  const limit = found.cutoff ? `before ${found.cutoff.toISOString()}` : 'none';
  console.log(`[clear-old-mongo-messages] ${label}: ${found.expired + found.orphaned} in ${found.pods} pods `
    + `(${found.expired} past the message limit, ${found.orphaned} from deleted pods; limit: ${limit}). `
    + `Left alone: ${found.leftByList} in the ${PGMessage.retentionExemptPodIds().length} pods on the keep list, `
    + `${found.leftByName} by name`);
};

/** argv is a parameter so the service test can drive it against its own databases. */
export const run = async (argv: string[]): Promise<Found> => {
  const [option, ...rest] = argv;
  const expected = option === undefined ? null : Number(/^--delete=(\d+)$/.exec(option)?.[1] ?? NaN);
  if ((expected !== null && !Number.isSafeInteger(expected)) || rest.length) {
    throw new Error(`unknown argument(s): ${argv.join(' ')} (none to count, then --delete=<count> to delete)`);
  }
  if (expected !== null && process.env.LEAVE_PODS_NAMING === undefined) {
    throw new Error('LEAVE_PODS_NAMING is not set: say which pods to leave alone, or set it empty for none');
  }
  const found = await find();
  report('to delete', found);
  if (expected === null) return found;
  const rows = found.expired + found.orphaned;
  if (Math.abs(rows - expected) > expected / 100) {
    throw new Error(`expected about ${expected}, found ${rows}: nothing deleted`);
  }
  let deleted = 0;
  /* eslint-disable no-await-in-loop -- one pod at a time, as above */
  for (const { podId, match } of found.matches) {
    const times = await Message.distinct('createdAt', match);
    deleted += (await Message.deleteMany(match)).deletedCount;
    await dropRecapsCovering(podId, times);
  }
  /* eslint-enable no-await-in-loop */
  console.log(`[clear-old-mongo-messages] deleted ${deleted}`);
  const left = await find();
  report('still to delete', left);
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
