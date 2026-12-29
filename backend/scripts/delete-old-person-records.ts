/**
 * F850, once: delete the records about a person that were here before the
 * 90-day rule (services/personRecordBacklog.ts says which, and what stays).
 *
 * Count, the default. It writes nothing, and ends with the line that deletes:
 *   npm run delete:old-person-records
 * Some kinds only, as the count names them (deletedAccounts goes as a whole):
 *   npm run delete:old-person-records -- --only=past90.newAccountAlerts,invitationNotes
 * Delete, with the cutoff and counts of that run:
 *   npm run delete:old-person-records -- --apply --cutoff=<time> [--only=<...>] --stores=<...> --expect=<name=count,...>
 *
 * It counts again first, and stops with nothing deleted if any number moved or
 * a store's mode differs. Check the printed modes against the server's own.
 * There is no undo. It prints counts only: no name, email or id. Run it where
 * the backend's own environment is set (the STORE_MODE_* settings included),
 * never inside a serving container.
 *
 * Exit: 0 counted or deleted, 1 failed, 2 stopped with nothing deleted.
 */
/* eslint-disable no-console, global-require, @typescript-eslint/no-require-imports */
import mongoose from 'mongoose';
import {
  countPersonRecordBacklog, deletePersonRecordBacklog, KINDS, storeModes, type Counts,
} from '../services/personRecordBacklog';

type Options = { only?: string[] } & ({ apply: false } | { apply: true; cutoff: Date; stores: string; expected: Counts });

export const formatCounts = (counts: Counts): string => (
  Object.keys(counts).sort().map((key) => `${key}=${counts[key]}`).join(','));

export const parseArgs = (args: string[]): Options => {
  const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const unknown = args.find((arg) => arg !== '--apply' && !/^--(cutoff|stores|expect|only)=/.test(arg));
  if (unknown) throw new Error(`Unknown argument: ${unknown}`);
  const [at, stores, expect] = [value('cutoff'), value('stores'), value('expect')];
  const kinds = value('only');
  const only = kinds === undefined ? undefined : kinds.split(',');
  const wrong = only?.find((kind) => !KINDS.includes(kind));
  if (wrong !== undefined) throw new Error(`--only= takes: ${KINDS.join(', ')}`);
  if (!args.includes('--apply')) {
    if (at || stores || expect) throw new Error('--cutoff, --stores and --expect go with --apply.');
    return { apply: false, ...(only && { only }) };
  }
  const cutoff = new Date(at || '');
  if (!at || Number.isNaN(cutoff.getTime()) || cutoff.toISOString() !== at) {
    throw new Error('--apply needs --cutoff=, copied from the count.');
  }
  if (!stores) throw new Error('--apply needs --stores=, copied from the count.');
  if (!expect) throw new Error('--apply needs --expect=, copied from the count.');
  const expected: Counts = {};
  for (const part of expect.split(',')) {
    const match = /^([A-Za-z0-9.]+)=(\d+)$/.exec(part);
    if (!match || match[1] in expected) throw new Error('--expect= is not the line the count printed.');
    expected[match[1]] = Number(match[2]);
  }
  return {
    apply: true, cutoff, stores, expected, ...(only && { only }),
  };
};

const list = (title: string, counts: Counts): void => {
  console.log(title);
  const keys = Object.keys(counts).sort();
  if (!keys.length) console.log('  none');
  keys.forEach((key) => console.log(`  ${key}: ${counts[key]}`));
};

/** Returns the exit code. */
export const run = async (options: Options): Promise<number> => {
  const stores = storeModes();
  if (!options.apply) {
    const { cutoff, counts, kept, accounts } = await countPersonRecordBacklog(undefined, options.only);
    // Without that kind the deleted accounts weren't looked up, so there is no number.
    const looked = !options.only || options.only.includes('deletedAccounts');
    console.log(`COUNT ONLY, nothing deleted. Cutoff ${cutoff.toISOString()}${looked ? `; ${accounts} accounts already deleted` : ''}.`);
    if (options.only) console.log(`Only: ${options.only.join(',')}`);
    console.log(`Stores: ${stores}`);
    list('Would go:', counts);
    list('Past 90 days, would stay:', kept);
    if (Object.keys(counts).length) {
      console.log(`To delete exactly these:\n  --apply --cutoff=${cutoff.toISOString()}${options.only ? ` --only=${options.only.join(',')}` : ''} --stores=${stores} --expect=${formatCounts(counts)}`);
    }
    return 0;
  }
  if (stores !== options.stores) {
    console.log(`STOPPED, nothing deleted: the stores differ from the count's. Now ${stores}`);
    return 2;
  }
  const { cutoff, expected, only } = options;
  const deleted: Counts = {};
  try {
    const result = await deletePersonRecordBacklog({
      cutoff, expected, only, deleted,
    });
    if (!result.applied) {
      console.log('STOPPED, nothing deleted: these numbers moved since the count.');
      result.moved.forEach((key) => (
        console.log(`  ${key}: ${expected[key] || 0} then, ${result.counts[key] || 0} now`)));
      return 2;
    }
  } catch (error) {
    list('FAILED. The step that failed may have deleted more than this, so count again. Finished before it:', deleted);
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
  // Connecting would otherwise create any collection or index that is missing.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGO_URI);
  try {
    return await run(options);
  } finally {
    await mongoose.disconnect();
    await (require('../config/db-pg') as { pool: { end: () => Promise<void> } | null }).pool?.end();
  }
};

/** A store's error by name only, since its message can quote a row. */
export const describeError = (error: unknown): string => {
  const plain = error instanceof Error && error.constructor === Error && !('code' in error);
  return plain ? (error as Error).message : (error as Error)?.name || 'Error';
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error('delete-old-person-records failed:', describeError(error));
    process.exitCode = 1;
  });
}
