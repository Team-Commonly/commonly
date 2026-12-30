#!/usr/bin/env node
/*
 * F371, F819: count, or clear, the words inbox items still hold from messages
 * that are gone.
 *
 * An inbox item copies the start of the message it is about. Deleting the
 * message takes that copy with it (attentionItemService.dropMessageExcerpts),
 * and a request held for its owner takes it when the request is over. Items
 * whose message or request went before that was so still hold theirs, and so
 * does one whose write failed. The daily clean-up also leaves the words of every
 * item made before then (no `textExpires`), until a system_settings row
 * { key: 'inbox.clear-older-text', value: { enabled: true } } says otherwise.
 * --apply clears those whatever the setting says, so run it only once clearing
 * older text is agreed.
 *
 * With no argument it counts them and writes nothing. `--apply` takes the words
 * off. The items stay, with who wrote, when, and the link. An item whose
 * message still exists is never touched, however old, and neither is a request
 * still waiting for its answer. It is safe to run again.
 *
 * Usage:
 *   cd backend && node dist/scripts/inbox-deleted-messages.js
 *   cd backend && node dist/scripts/inbox-deleted-messages.js --apply
 */

/* eslint-disable no-console */
import mongoose from 'mongoose';
import ApprovalAction from '../models/ApprovalAction';
import AttentionItem from '../models/AttentionItem';
import { DELETED_MESSAGE, dropMessageExcerpts, resolve } from '../services/attentionItemService';
import { IS_DELETED_SQL } from '../services/deletedMessage';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- both export CommonJS
const { pool } = require('../config/db-pg') as {
  pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: Array<{ id: unknown; legacy_mongo_id: unknown }> }>; end: () => Promise<void> } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MongoMessage = require('../models/Message');

const BATCH = 500;

export interface LeftBehind { messages: string[]; requests: string[] }

/**
 * Which of these messages neither store has. A store that can't be read throws,
 * so nothing is taken for gone. An id of any other shape is left alone.
 *
 * A Mongo row stamped `reconciledAt` is the leftover of a message that moved to
 * Postgres and can outlive it there, so only Postgres answers for that one.
 * Mongo is read first: a message moved between the two reads is then in both.
 * A row that only keeps a deleted message's place counts as gone.
 */
const gone = async (ids: string[]): Promise<string[]> => {
  if (!pool) throw new Error('PostgreSQL is required: without it every message would look deleted');
  const numbered = ids.filter((id) => /^\d{1,10}$/.test(id));
  const legacy = ids.filter((id) => /^[0-9a-f]{24}$/i.test(id));
  const inMongo = legacy.length
    ? await MongoMessage.find({ _id: { $in: legacy }, reconciledAt: { $exists: false } }).select('_id').lean()
    : [];
  const { rows } = await pool.query(
    `SELECT id, legacy_mongo_id FROM messages
      WHERE (id = ANY($1::bigint[]) OR legacy_mongo_id = ANY($2::text[])) AND NOT (${IS_DELETED_SQL})`,
    [numbered, legacy],
  );
  const here = new Set([
    ...rows.flatMap((row) => [String(row.id), String(row.legacy_mongo_id)]),
    ...inMongo.map((row: { _id: unknown }) => String(row._id)),
  ]);
  return [...numbered, ...legacy].filter((id) => !here.has(id));
};

export const findLeftBehind = async (): Promise<LeftBehind> => {
  const ids: string[] = await AttentionItem.distinct('source.id', {
    'source.type': 'message', 'i18n.detail.key': { $ne: DELETED_MESSAGE['i18n.detail'].key },
  });
  const messages: string[] = [];
  for (let from = 0; from < ids.length; from += BATCH) {
    // eslint-disable-next-line no-await-in-loop -- one batch at a time keeps the read small
    messages.push(...await gone(ids.slice(from, from + BATCH)));
  }
  const over = await ApprovalAction.find({ actionType: 'run_request', status: { $ne: 'flagged' } }).select('_id').lean();
  const requests: string[] = await AttentionItem.distinct('source.id', {
    'source.type': 'approval_action', 'source.id': { $in: over.map((row) => String(row._id)) }, detail: { $exists: true },
  });
  return { messages, requests };
};

const report = async (label: string, { messages, requests }: LeftBehind): Promise<void> => {
  const items = await AttentionItem.countDocuments({ 'source.type': 'message', 'source.id': { $in: messages } });
  console.log(`[inbox-deleted-messages] ${label}: ${messages.length} deleted messages (${items} items), ${requests.length} finished requests`);
};

/** argv is a parameter so the service test can drive it against its own databases. */
export const run = async (argv: string[]): Promise<LeftBehind> => {
  const apply = argv.length === 1 && argv[0] === '--apply';
  if (argv.length && !apply) throw new Error(`unknown argument(s): ${argv.join(' ')} (only --apply, or none to count)`);
  const found = await findLeftBehind();
  await report('the inbox still holds words from', found);
  if (!apply) return found;
  for (let from = 0; from < found.messages.length; from += BATCH) {
    // eslint-disable-next-line no-await-in-loop
    await dropMessageExcerpts(found.messages.slice(from, from + BATCH));
  }
  for (const id of found.requests) {
    // eslint-disable-next-line no-await-in-loop
    await resolve('approval_action', id, { strict: true, dropText: true });
  }
  const left = await findLeftBehind();
  await report('after clearing, it still holds words from', left);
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
