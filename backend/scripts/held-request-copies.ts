#!/usr/bin/env node
/*
 * F371: count, or clear, the copies of messages that finished run requests still
 * hold.
 *
 * A request that asks the owner first keeps the message until the request is
 * over (docs/agents/ask-before-others.md). Rows that finished before that was
 * so still hold theirs, and so does an approval whose run was not recorded as
 * queued: queuing failed, or the save after it did.
 *
 * With no argument it counts them by how they ended and writes nothing.
 * `--apply` takes the copy off those rows. The row stays, with who asked, who
 * answered and when. An open request is never touched: every write asks for a
 * finished row again. Run it once no older backend is still serving, since
 * those finish requests with the copy left on. The count it ends with shows
 * whether any are left, and it is safe to run again.
 *
 * Usage:
 *   cd backend && node dist/scripts/held-request-copies.js
 *   cd backend && node dist/scripts/held-request-copies.js --apply
 */

/* eslint-disable no-console */
import mongoose from 'mongoose';
import ApprovalAction from '../models/ApprovalAction';
import { withoutHeldWords } from '../services/runRequestService';

export interface HeldCopyCount {
  status: string;
  decision: string | null;
  /** Whether the row records that its approved run was queued. */
  started: boolean;
  count: number;
}

/** `params.request` is written with every copy and goes with it, so it stands for all of it. */
const FINISHED_WITH_COPY = {
  actionType: 'run_request', status: { $ne: 'flagged' }, 'params.request': { $exists: true },
} as const;

export const countHeldCopies = (): Promise<HeldCopyCount[]> => ApprovalAction.aggregate<HeldCopyCount>([
  { $match: FINISHED_WITH_COPY },
  {
    $group: {
      _id: {
        status: '$status',
        decision: { $ifNull: ['$decision', null] },
        started: { $gt: ['$executedAt', null] },
      },
      count: { $sum: 1 },
    },
  },
  { $sort: { _id: 1 } },
  { $project: { _id: 0, status: '$_id.status', decision: '$_id.decision', started: '$_id.started', count: 1 } },
]).exec();

/** The rows go one at a time, since what each keeps is its own. Answers how many it cleared. */
export const clearHeldCopies = async (): Promise<number> => {
  const rows = await ApprovalAction.find(FINISHED_WITH_COPY).select('params heldEvent').lean();
  let cleared = 0;
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop -- a handful of rows, and a stop part-way leaves the rest whole
    const { modifiedCount } = await ApprovalAction.updateOne(
      { ...FINISHED_WITH_COPY, _id: row._id },
      { $set: withoutHeldWords(row) },
      // Not something that happened to the request, so its times stay.
      { timestamps: false },
    );
    cleared += modifiedCount;
  }
  return cleared;
};

const report = (label: string, counts: HeldCopyCount[]): void => {
  console.log(`[held-request-copies] ${label}: ${counts.reduce((sum, row) => sum + row.count, 0)}`);
  counts.forEach(({ status, decision, started, count }) => {
    console.log(`  ${decision || status}${decision === 'approved' && !started ? ', not recorded as queued' : ''}: ${count}`);
  });
};

/** argv is a parameter so the service test can drive it against its own mongod. */
export const run = async (argv: string[]): Promise<HeldCopyCount[]> => {
  const apply = argv.length === 1 && argv[0] === '--apply';
  if (argv.length && !apply) throw new Error(`unknown argument(s): ${argv.join(' ')} (only --apply, or none to count)`);
  const held = await countHeldCopies();
  report('finished requests that still hold a copy', held);
  if (!apply) return held;
  console.log(`[held-request-copies] cleared: ${await clearHeldCopies()}`);
  const left = await countHeldCopies();
  report('still holding a copy', left);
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
    }
  })().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
