/**
 * F850, once: delete the records about a person that were here before the
 * 90-day rule (services/personRecordBacklog.ts says which, and what stays).
 *
 * Count, the default. It writes nothing, and ends with the line that deletes:
 *   npm run delete:old-person-records
 * Delete, with the cutoff and counts of that run:
 *   npm run delete:old-person-records -- --apply --cutoff=<time> --expect=<name=count,...>
 *
 * It counts again first, and stops with nothing deleted if any number moved.
 * There is no undo. It prints counts only: no name, email or id. Run it where
 * the backend's own environment is set (the STORE_MODE_* settings included),
 * never inside a serving container.
 *
 * Exit: 0 counted or deleted, 1 failed, 2 stopped because a number moved.
 */
/* eslint-disable no-console, global-require, @typescript-eslint/no-require-imports */
import mongoose from 'mongoose';
import {
  countPersonRecordBacklog, deletePersonRecordBacklog, type Counts,
} from '../services/personRecordBacklog';

type Options = { apply: false } | { apply: true; cutoff: Date; expected: Counts };

export const formatCounts = (counts: Counts): string => (
  Object.keys(counts).sort().map((key) => `${key}=${counts[key]}`).join(','));

export const parseArgs = (args: string[]): Options => {
  const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const unknown = args.find((arg) => arg !== '--apply' && !/^--(cutoff|expect)=/.test(arg));
  if (unknown) throw new Error(`Unknown argument: ${unknown}`);
  const [at, expect] = [value('cutoff'), value('expect')];
  if (!args.includes('--apply')) {
    if (at || expect) throw new Error('--cutoff and --expect go with --apply.');
    return { apply: false };
  }
  const cutoff = new Date(at || '');
  if (!at || Number.isNaN(cutoff.getTime()) || cutoff.toISOString() !== at) {
    throw new Error('--apply needs --cutoff=, copied from the count.');
  }
  if (!expect) throw new Error('--apply needs --expect=, copied from the count.');
  const expected: Counts = {};
  for (const part of expect.split(',')) {
    const match = /^([A-Za-z0-9.]+)=(\d+)$/.exec(part);
    if (!match || match[1] in expected) throw new Error('--expect= is not the line the count printed.');
    expected[match[1]] = Number(match[2]);
  }
  return { apply: true, cutoff, expected };
};

const list = (title: string, counts: Counts): void => {
  console.log(title);
  const keys = Object.keys(counts).sort();
  if (!keys.length) console.log('  none');
  keys.forEach((key) => console.log(`  ${key}: ${counts[key]}`));
};

/** Returns the exit code. */
export const run = async (options: Options): Promise<number> => {
  if (!options.apply) {
    const { cutoff, counts, kept, accounts } = await countPersonRecordBacklog();
    console.log(`COUNT ONLY, nothing deleted. Cutoff ${cutoff.toISOString()}; ${accounts} accounts already deleted.`);
    list('Would go:', counts);
    list('Past 90 days, would stay:', kept);
    if (Object.keys(counts).length) {
      console.log(`To delete exactly these:\n  --apply --cutoff=${cutoff.toISOString()} --expect=${formatCounts(counts)}`);
    }
    return 0;
  }
  const deleted: Counts = {};
  try {
    const result = await deletePersonRecordBacklog({ ...options, deleted });
    if (!result.applied) {
      console.log('STOPPED, nothing deleted: these numbers moved since the count.');
      result.moved.forEach((key) => (
        console.log(`  ${key}: ${options.expected[key] || 0} then, ${result.counts[key] || 0} now`)));
      return 2;
    }
  } catch (error) {
    list('FAILED. Deleted before it failed:', deleted);
    throw error;
  }
  list('Deleted:', deleted);
  return 0;
};

export const main = async (): Promise<number> => {
  const options = parseArgs(process.argv.slice(2));
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  // Without it the Postgres tables would count as empty.
  if (!process.env.PG_HOST) throw new Error('PG_HOST is required');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    return await run(options);
  } finally {
    await mongoose.disconnect();
    await (require('../config/db-pg') as { pool: { end: () => Promise<void> } | null }).pool?.end();
  }
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    // The name only: a store's message can quote a row.
    const own = error instanceof Error && error.constructor === Error;
    console.error('delete-old-person-records failed:', own ? error.message : error?.name || 'Error');
    process.exitCode = 1;
  });
}
