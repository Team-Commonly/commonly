import { Types } from 'mongoose';
import AuditLog from '../models/AuditLog';
import { createDualStore, pgTableAdapter, storeMode, type DualStore } from './dualStore';

const NAME = 'AuditLog';

// The pool is resolved per query: in mongo mode (the default) nothing here
// touches Postgres, and an instance without PG_HOST never needs it.
const lazyPool = {
  query: (sql: string, params?: unknown[]) => {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { pool } = require('../config/db-pg');
    if (!pool) throw new Error('audit_logs: PostgreSQL is not configured (PG_HOST)');
    return pool.query(sql, params);
  },
};

/**
 * A free-form text field as stored: a string, or null when absent. Postgres
 * TEXT can't hold NUL (U+0000) and Mongo can, and a pod or registry name with
 * one reaches `detail` through checks that pass it. Its copy would fail every
 * time and hold `verify` short of step 4, so NUL is stored as U+FFFD, the
 * replacement character. `verify` compares `toRow` output, so it agrees.
 */
// eslint-disable-next-line no-control-regex -- NUL is the character being replaced
const text = (value: unknown): string | null => (value == null ? null : String(value).replace(/\u0000/g, '\uFFFD'));

let store: DualStore | undefined;

/**
 * ADR-034 step 2 for the audit log, selected by STORE_MODE_AUDIT_LOG. Table:
 * config/migrations/0040_audit_logs.sql. Built on first use outside mongo, so
 * mongo mode loads nothing new.
 *
 * Nothing in the backend reads the log, so the store declares no
 * filterColumns. It is a tombstone store (0051): personRecordRetention deletes
 * old entries, and a person's own when their account goes. `toRow` only reads fields and maps a missing one
 * to null; a throw (a stored date that is not a date) is a failed copy for
 * repair, never a failed insert, because the helper maps inside the copy's try.
 */
export function auditLogStore(): DualStore {
  store ??= createDualStore({
    name: NAME,
    model: AuditLog,
    pg: pgTableAdapter({
      pool: lazyPool,
      table: 'audit_logs',
      idColumn: 'id',
      columns: ['action', 'file_name', 'target', 'detail', 'user_id', 'ip', 'user_agent', 'created_at'],
      tombstones: true,
    }),
    deletes: 'tombstone',
    toRow: (doc) => ({
      id: String(doc._id),
      action: text(doc.action),
      file_name: text(doc.fileName),
      target: text(doc.target),
      detail: text(doc.detail),
      user_id: text(doc.userId),
      ip: text(doc.ip),
      user_agent: text(doc.userAgent),
      created_at: doc.createdAt ?? null,
    }),
    // The plain shape a lean Mongo read of a document the schema wrote
    // returns: ObjectIds and Dates, and the six optional fields present as null
    // when unset, since the schema defaults each of them to null.
    fromRow: (row) => ({
      _id: new Types.ObjectId(String(row.id)),
      action: row.action,
      fileName: row.file_name ?? null,
      target: row.target ?? null,
      detail: row.detail ?? null,
      userId: row.user_id == null ? null : new Types.ObjectId(String(row.user_id)),
      ip: row.ip ?? null,
      userAgent: row.user_agent ?? null,
      ...(row.created_at == null ? {} : { createdAt: new Date(row.created_at as string) }),
    }),
  });
  return store;
}

export interface AuditFields {
  /** Set only to make a repeat of the same event the same row; a repeat rejects with 11000. */
  _id?: Types.ObjectId;
  action: string;
  fileName?: string | null;
  target?: string | null;
  detail?: string | null;
  userId?: unknown;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Records one audited action. Resolves when stored; rejects as
 * `AuditLog.create` does (a ValidationError for a missing action, a CastError
 * for a userId that is not an id), so each caller's error handling, which logs
 * and carries on, is unchanged.
 *
 * mongo makes the pre-step-2 `AuditLog.create(fields)`, with no Postgres call.
 * dual and pg-read insert through the helper's `create`, which is
 * `Model.create` (the same validation and defaults) with the version and the
 * marker; a copy that fails after the insert never fails the caller, and the
 * marker stays for `repair`. pg refuses until step 4, before any write: the
 * helper's pg-only `create` builds the row from `new Model(doc)` without
 * `save()`, so it would run no validation.
 */
export async function recordAudit(fields: AuditFields): Promise<void> {
  const mode = storeMode(NAME);
  if (mode === 'pg') {
    throw new Error(`dual-store: ${NAME} recordAudit is not supported in pg mode`
      + ' until step 4 (docs/runbooks/adr-034-model-move.md)');
  }
  if (mode === 'mongo') {
    await AuditLog.create(fields as Parameters<typeof AuditLog.create>[0]);
    return;
  }
  await auditLogStore().create(fields as unknown as Record<string, unknown>);
}

/** One person's entries, or every entry older than a date. */
export type AuditLogExpiry = { userId: string } | { createdAt: { $lt: Date; $gte?: Date } };

/**
 * Counts, or with `apply` deletes, the records `filter` matches (F850,
 * services/personRecordRetention.ts). mongo is one countDocuments or
 * deleteMany; dual and pg-read count on Mongo and delete through the helper,
 * which leaves a tombstone per row. pg refuses until step 4.
 */
export async function expireAuditLogs(filter: AuditLogExpiry, apply: boolean): Promise<number> {
  return apply ? auditLogStore().removeManyWhere(filter) : auditLogStore().countMongo(filter);
}
