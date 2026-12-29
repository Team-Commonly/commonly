/**
 * The dual-store helper (ADR-034 D3): moves one Mongo model to a Postgres table
 * in reversible steps, selected per model by `STORE_MODE_<UPPER_SNAKE_NAME>`.
 *
 *   mongo    Mongo only. No Postgres call of any kind. The default.
 *   dual     Mongo is the system of record; every write is copied to Postgres,
 *            and a sample of reads is compared against the copy.
 *   pg-read  Writes as in dual; reads come from Postgres, except while any
 *            document of the model is flagged, when they read Mongo as in dual.
 *   pg       Postgres only.
 *
 * The repair marker travels in the Mongo write itself: each write bumps
 * `pgVersion` and sets `pgPending` to it in one atomic update, and the marker
 * is cleared only by an update that matches that version. A crash anywhere
 * therefore leaves a flagged document that `repair` finishes, and nothing
 * depends on recording a failure after the fact.
 *
 * Deletes are refused outside mongo unless a store opts in with
 * `deletes: 'tombstone'`, over an adapter created with `tombstones: true`. A
 * delete there stays two-phase in Mongo (mark, then a real delete), and leaves
 * in Postgres a tombstone: the row at the delete's version with every payload
 * column NULL. Every copy goes through the same version-guarded upsert, so a
 * late copy of the deleted document loses to the tombstone under the row lock.
 * Outside mongo, ids are never reused: Mongo mints them, and such a store
 * refuses a caller-supplied `_id` and `upsert(id)`. A mongo-mode period after
 * a rollback can reuse one (docs/runbooks/adr-034-model-move.md).
 */
import { createHash } from 'crypto';
import type { Model, Schema } from 'mongoose';

type StoreMode = 'mongo' | 'dual' | 'pg-read' | 'pg';
const MODES: readonly StoreMode[] = ['mongo', 'dual', 'pg-read', 'pg'];

type Doc = Record<string, unknown>;
type Row = Record<string, unknown>;
type Id = unknown;

/** What the helper needs from a Postgres table. Rows carry their id column. */
interface PgAdapter {
  /** Writes the row unless the stored one is at `version` or newer; true when applied. */
  upsert(row: Row, version: number): Promise<boolean>;
  /**
   * Deletes the row unless the stored one is at `version` or newer. With
   * `tombstones`, writes a tombstone at `version` instead, under the same guard,
   * inserting one when there is no row, and returns false when a live row at
   * `version` or newer refused it (one Mongo never wrote); true when a
   * tombstone at `version` or newer is in place. Without tombstones it returns
   * nothing the store reads.
   */
  remove(id: string, version: number): Promise<boolean | void>;
  /** pg mode: writes the row at `version + 1` only if it is still at `version` (and live); true when applied. */
  replace(row: Row, version: number): Promise<boolean>;
  /**
   * pg mode: deletes the row only if it is still at `version`; true when
   * deleted. With `tombstones`, turns a live row at `version` into a tombstone
   * at `version + 1` instead.
   */
  removeAt(id: string, version: number): Promise<boolean>;
  /** The live row. A tombstone reads as absent. */
  get(id: string): Promise<{ row: Row; version: number } | null>;
  /**
   * Rows with an id above `after` (null: from the start), in id byte order, at
   * most `limit`. Live rows only, unless `includeDeleted`, when each entry also
   * says whether it is a tombstone.
   */
  scan(after: string | null, limit: number, options?: { includeDeleted?: boolean }):
    Promise<Array<{ id: string; row: Row; version: number; deleted?: boolean }>>;
  /**
   * Rows matching `where` (see PgWhere), in id byte order, at most `limit`
   * when given. An undeclared or JSON column, an unsupported operator or a
   * value that is not a scalar throws before any query runs.
   */
  findWhere(where: PgWhere, limit?: number): Promise<Array<{ row: Row; version: number }>>;
  /** The columns `$exists` may test (see pgTableAdapter's `presenceColumns`). None when absent. */
  readonly presenceColumns?: readonly string[];
  /** True when deletes leave a version-keeping tombstone row (see pgTableAdapter's `tombstones`). */
  readonly tombstones?: boolean;
  /** With `tombstones`: the row's version and whether it is a tombstone, or null when there is no row. */
  getAny?(id: string): Promise<{ deleted: boolean; version: number } | null>;
}

/** The range operators a filtered read may use, and their SQL. */
const RANGE_OPS: Record<string, string> = {
  $gt: '>', $gte: '>=', $lt: '<', $lte: '<=',
};
type PgValue = string | number | boolean | Date | null;
/**
 * A filtered read's conditions by column, ANDed: a scalar is equality (null is
 * IS NULL), and an object whose keys are all RANGE_OPS is a range. Two more
 * operators each stand alone in their object: `{ $in: [scalars] }`, a
 * non-empty list with no null, and `{ $exists: boolean }`, only on a column
 * the adapter declares in `presenceColumns`. Nothing else is accepted.
 */
export type PgWhere = Record<string, PgValue | Record<string, PgValue | PgValue[]>>;

/** What a Mongo-decided filter may use on a field, and to combine conditions. */
const FIELD_OPS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists'];
const LOGICAL_OPS = ['$and', '$or', '$nor'];
/** The operators findOneAndUpdateWhere takes. Never $unset. */
const UPDATE_OPS = ['$set', '$inc', '$setOnInsert'];

/** Operators that must be the only key of their condition object. */
const LONE_OPS = ['$in', '$exists'];
const loneOpMixed = (condition: Record<string, unknown>): string | undefined => {
  const keys = Object.keys(condition);
  return keys.length > 1 ? keys.find((op) => LONE_OPS.includes(op)) : undefined;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null
  && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const isPgValue = (value: unknown): value is PgValue => value === null || value instanceof Date
  || ['string', 'number', 'boolean'].includes(typeof value);

interface PgQueryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
}

const warnedModes = new Set<string>();

const modeEnvName = (name: string): string => `STORE_MODE_${name
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
  .replace(/[^A-Za-z0-9]+/g, '_')
  .toUpperCase()}`;

/** Read on every call, so a mode change needs no code path of its own. */
export function storeMode(name: string): StoreMode {
  const env = modeEnvName(name);
  const raw = process.env[env];
  if (raw === undefined || raw === '') return 'mongo';
  if ((MODES as readonly string[]).includes(raw)) return raw as StoreMode;
  if (!warnedModes.has(`${env}=${raw}`)) {
    warnedModes.add(`${env}=${raw}`);
    console.warn(`[dual-store] ${env} is not one of ${MODES.join(', ')}; using mongo`);
  }
  return 'mongo';
}

/** Adds the repair markers. The sparse index makes `repair`'s scan cheap. */
export function dualStorePlugin(schema: Schema): void {
  schema.add({ pgVersion: Number, pgPending: Number, pgDeleted: Boolean });
  schema.index({ pgPending: 1 }, { sparse: true });
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const identifier = (value: string): string => {
  if (!IDENTIFIER.test(value)) throw new Error(`dual-store: unsafe SQL identifier ${JSON.stringify(value)}`);
  return value;
};

/**
 * A PgAdapter over one table with an `INTEGER NOT NULL pg_version` column.
 * Identifiers are interpolated, so they are validated; values are parameters.
 * `jsonColumns` are bound as JSON text: node-postgres binds a JavaScript array
 * as a Postgres array literal, which a json or jsonb column rejects (or, for an
 * empty array, stores as `{}`).
 * `bigintColumns` come back from node-postgres as strings (BIGINT exceeds a
 * 32-bit int); they are read back as numbers, so every caller and the compare
 * see one type, and a value past Number.MAX_SAFE_INTEGER throws, never rounds.
 * `presenceColumns` are the columns a filtered read may test with `$exists`.
 * Mongo tells a missing field from one stored as null, and `$exists: false`
 * matches only the missing one; a Postgres row holds both as NULL, so the two
 * stores agree on `$exists` only for a field that is never written as an
 * explicit null while present. Only the store's author can promise that of a
 * field (its writers set it to a value or leave it out), so it is declared
 * here, column by column, and `$exists` on any other column throws.
 * `tombstones` needs `pg_deleted BOOLEAN NOT NULL DEFAULT false` and
 * `deleted_at TIMESTAMPTZ` columns and nullable payload columns. A delete then
 * keeps the row at its version with every payload column NULL, so a late copy
 * at a lower version is refused by the upsert's own guard, and a dead row
 * never holds a unique key (Postgres treats NULLs as distinct). Every read
 * leaves tombstones out, except `getAny` and a scan that asks for them.
 */
export function pgTableAdapter(
  {
    pool, table, idColumn, columns, jsonColumns = [], bigintColumns = [], presenceColumns = [], tombstones = false,
  }: {
    pool: PgQueryable; table: string; idColumn: string; columns: string[];
    jsonColumns?: string[]; bigintColumns?: string[]; presenceColumns?: string[]; tombstones?: boolean;
  },
): PgAdapter {
  const t = identifier(table);
  const id = identifier(idColumn);
  const cols = columns.map(identifier);
  const json = new Set(jsonColumns.map(identifier));
  if ([...json].some((c) => !cols.includes(c))) throw new Error('dual-store: jsonColumns must be listed in columns');
  const bigint = bigintColumns.map(identifier);
  if (bigint.some((c) => !cols.includes(c))) throw new Error('dual-store: bigintColumns must be listed in columns');
  const presence = presenceColumns.map(identifier);
  if (presence.some((c) => !cols.includes(c) || json.has(c))) {
    throw new Error('dual-store: presenceColumns must be listed in columns and not be JSON');
  }
  const read = (raw: Row): Row => {
    const row = { ...raw };
    bigint.forEach((c) => {
      if (row[c] == null) return;
      const value = Number(row[c]);
      if (!Number.isSafeInteger(value)) throw new Error(`dual-store: ${t}.${c} is past the safe integer range`);
      row[c] = value;
    });
    return row;
  };
  const bind = (row: Row, c: string): unknown => {
    const value = row[c] ?? null;
    return json.has(c) && value !== null ? JSON.stringify(value) : value;
  };
  if (cols.includes(id) || cols.includes('pg_version')) {
    throw new Error('dual-store: columns must not repeat the id column or pg_version');
  }
  if (cols.includes('pg_deleted') || cols.includes('deleted_at')) {
    throw new Error('dual-store: columns must not include pg_deleted or deleted_at, which tombstones own');
  }
  const all = [id, ...cols];
  // A live copy at a higher version also revives the row, so the highest
  // version wins whichever kind it is.
  const revive = tombstones ? ', pg_deleted = false, deleted_at = NULL' : '';
  const upsertSql = `INSERT INTO ${t} (${all.join(', ')}, pg_version)
    VALUES (${all.map((_, i) => `$${i + 1}`).join(', ')}, $${all.length + 1})
    ON CONFLICT (${id}) DO UPDATE SET ${[...cols, 'pg_version'].map((c) => `${c} = EXCLUDED.${c}`).join(', ')}${revive}
    WHERE ${t}.pg_version < EXCLUDED.pg_version`;
  const liveOnly = tombstones ? ' AND NOT pg_deleted' : '';
  const replaceSql = `UPDATE ${t} SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')},
    pg_version = $${cols.length + 2} + 1 WHERE ${id} = $1 AND pg_version = $${cols.length + 2}${liveOnly}`;
  // Every payload column is written NULL explicitly, so no column DEFAULT
  // fills a tombstone.
  const nullSets = cols.map((c) => `${c} = NULL, `).join('');
  const tombstoneSql = `INSERT INTO ${t} (${all.join(', ')}, pg_version, pg_deleted, deleted_at)
    VALUES ($1, ${cols.map(() => 'NULL, ').join('')}$2, true, now())
    ON CONFLICT (${id}) DO UPDATE SET ${nullSets}pg_version = EXCLUDED.pg_version, pg_deleted = true, deleted_at = now()
    WHERE ${t}.pg_version < EXCLUDED.pg_version`;
  const tombstoneAtSql = `UPDATE ${t} SET ${nullSets}pg_version = $2 + 1, pg_deleted = true, deleted_at = now()
    WHERE ${id} = $1 AND pg_version = $2 AND NOT pg_deleted`;
  return {
    presenceColumns: presence,
    tombstones,
    async upsert(row, version) {
      const result = await pool.query(upsertSql, [...all.map((c) => bind(row, c)), version]);
      return (result.rowCount ?? 0) > 0;
    },
    async remove(rowId, version) {
      if (!tombstones) {
        await pool.query(`DELETE FROM ${t} WHERE ${id} = $1 AND pg_version < $2`, [rowId, version]);
        return undefined;
      }
      // rowCount is 0 when the guard refused the update, as for upsert.
      const written = await pool.query(tombstoneSql, [rowId, version]);
      if ((written.rowCount ?? 0) > 0) return true;
      // Refused: the stored row is at this version or newer. A tombstone (a
      // retried delete) is enough; a live row is not, and neither is no row at
      // all (deleted by hand between the two statements): the caller keeps
      // its marker, so the next repair writes the tombstone.
      const { rows } = await pool.query(`SELECT pg_deleted FROM ${t} WHERE ${id} = $1`, [rowId]);
      return rows[0]?.pg_deleted === true;
    },
    async replace(row, version) {
      const result = await pool.query(replaceSql, [row[id], ...cols.map((c) => bind(row, c)), version]);
      return (result.rowCount ?? 0) > 0;
    },
    async removeAt(rowId, version) {
      const result = await pool.query(
        tombstones ? tombstoneAtSql : `DELETE FROM ${t} WHERE ${id} = $1 AND pg_version = $2`,
        [rowId, version],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async get(rowId) {
      const { rows } = await pool.query(
        `SELECT ${all.join(', ')}, pg_version FROM ${t} WHERE ${id} = $1${liveOnly}`,
        [rowId],
      );
      if (!rows[0]) return null;
      const { pg_version: version, ...row } = rows[0];
      return { row: read(row), version: Number(version) };
    },
    ...(tombstones && {
      async getAny(rowId: string) {
        const { rows } = await pool.query(`SELECT pg_version, pg_deleted FROM ${t} WHERE ${id} = $1`, [rowId]);
        if (!rows[0]) return null;
        return { deleted: rows[0].pg_deleted === true, version: Number(rows[0].pg_version) };
      },
    }),
    async findWhere(where, limit) {
      // Everything is checked before the query is built: an identifier is only
      // ever a declared column, and every value is a parameter.
      const params: unknown[] = [];
      const clauses: string[] = [];
      Object.entries(where).forEach(([column, condition]) => {
        if (column !== id && !cols.includes(column)) {
          throw new Error(`dual-store: ${t} has no column ${JSON.stringify(column)} to filter on`);
        }
        if (json.has(column)) throw new Error(`dual-store: ${t}.${column} is JSON and cannot be filtered on`);
        if (isPlainObject(condition)) {
          const ops = Object.entries(condition);
          if (!ops.length) throw new Error(`dual-store: ${t}.${column} has an empty condition`);
          const lone = loneOpMixed(condition);
          if (lone) throw new Error(`dual-store: ${t}.${column} ${lone} cannot be combined with another operator`);
          ops.forEach(([op, value]) => {
            if (op === '$in') {
              // An empty list is refused, never sent: no caller's "none of
              // these" may ever turn into "all of them" downstream.
              if (!Array.isArray(value) || !value.length) {
                throw new Error(`dual-store: ${t}.${column} $in needs a non-empty array`);
              }
              if (value.some((element) => element === null || !isPgValue(element))) {
                throw new Error(`dual-store: ${t}.${column} $in needs strings, numbers, booleans or Dates, never null`);
              }
              // One array parameter; each element is bound as an equality's
              // value is, and Postgres types the array from the column.
              params.push([...value]);
              clauses.push(`${column} = ANY($${params.length})`);
              return;
            }
            if (op === '$exists') {
              if (!presence.includes(column)) {
                throw new Error(`dual-store: $exists is not allowed on ${t}.${column}: Postgres stores a missing`
                  + ' field and an explicit null alike, so only a declared presence column can be tested');
              }
              if (typeof value !== 'boolean') throw new Error(`dual-store: ${t}.${column} $exists needs true or false`);
              clauses.push(`${column} IS ${value ? 'NOT NULL' : 'NULL'}`);
              return;
            }
            if (!Object.prototype.hasOwnProperty.call(RANGE_OPS, op)) {
              throw new Error(`dual-store: operator ${JSON.stringify(op)} is not supported on ${t}.${column}`);
            }
            if (value === null || !isPgValue(value)) {
              throw new Error(`dual-store: ${t}.${column} ${op} needs a string, number, boolean or Date`);
            }
            params.push(value);
            clauses.push(`${column} ${RANGE_OPS[op]} $${params.length}`);
          });
        } else if (condition === null) {
          clauses.push(`${column} IS NULL`);
        } else if (isPgValue(condition)) {
          params.push(condition);
          clauses.push(`${column} = $${params.length}`);
        } else {
          throw new Error(`dual-store: ${t}.${column} needs a scalar or a range, not ${typeof condition}`);
        }
      });
      let limitSql = '';
      if (limit !== undefined) {
        checkBatchSize(limit);
        params.push(limit);
        limitSql = ` LIMIT $${params.length}`;
      }
      if (tombstones) clauses.push('NOT pg_deleted');
      const whereSql = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
      const { rows } = await pool.query(
        `SELECT ${all.join(', ')}, pg_version FROM ${t}${whereSql} ORDER BY ${id} COLLATE "C"${limitSql}`,
        params,
      );
      return rows.map(({ pg_version: version, ...row }) => ({ row: read(row), version: Number(version) }));
    },
    async scan(after, limit, { includeDeleted = false } = {}) {
      const withDeleted = tombstones && includeDeleted;
      // COLLATE "C" pages by byte order whatever the database collation is, so
      // keyset paging never skips or repeats a row.
      const { rows } = await pool.query(
        `SELECT ${all.join(', ')}, pg_version${withDeleted ? ', pg_deleted' : ''} FROM ${t}
          WHERE ($1::text IS NULL OR ${id} COLLATE "C" > $1::text)${withDeleted ? '' : liveOnly}
          ORDER BY ${id} COLLATE "C" LIMIT $2`,
        [after, limit],
      );
      return rows.map(({ pg_version: version, pg_deleted: deleted, ...row }) => ({
        id: String(row[id]),
        row: read(row),
        version: Number(version),
        ...(withDeleted && { deleted: deleted === true }),
      }));
    },
  };
}

// pg-ahead: Postgres holds a version Mongo never wrote, which only a rollback
// from pg that did not carry pg_version back into pgVersion can produce.
// tombstoned: a copy was refused by a tombstone while the Mongo document is
// live, which only a reused id can produce.
type MismatchKind = 'missing' | 'differs' | 'pg-write-failed' | 'pg-ahead' | 'tombstoned';
type Stats = Record<MismatchKind, number>;
const stats = new Map<string, Stats>();

/** Mismatch counts for one model since start (or the last reset). */
export function dualStoreStats(name: string): Stats {
  return {
    missing: 0, differs: 0, 'pg-write-failed': 0, 'pg-ahead': 0, tombstoned: 0, ...stats.get(name),
  };
}
export function resetDualStoreStats(): void {
  stats.clear();
}

const hashId = (id: Id): string => createHash('sha256').update(String(id)).digest('hex').slice(0, 12);

/** Never logs a value or a raw id: only the model, a hashed id, and field names. */
function mismatch(name: string, id: Id, kind: MismatchKind, fields: string[] = []): void {
  const current = dualStoreStats(name);
  current[kind] += 1;
  stats.set(name, current);
  const hashed = hashId(id);
  const listed = fields.length ? ` fields=${fields.join(',')}` : '';
  console.warn(`[dual-store] mismatch model=${name} id=${hashed} kind=${kind}${listed}`);
}

/** Store-neutral form for comparison: Postgres returns Dates, JSONB reorders keys. */
const normalize = (value: unknown): unknown => {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const hex = (value as { toHexString?: () => string }).toHexString;
    if (typeof hex === 'function') return hex.call(value);
    return Object.fromEntries(Object.keys(value as object).sort()
      .map((key) => [key, normalize((value as Doc)[key])]));
  }
  return value;
};
const differingFields = (expected: Row, actual: Row): string[] => Object.keys(expected)
  .filter((key) => JSON.stringify(normalize(expected[key])) !== JSON.stringify(normalize(actual[key])));

const MARKERS = ['__v', 'pgVersion', 'pgPending', 'pgDeleted'];
const plain = (doc: Doc | null): Doc | null => {
  if (!doc) return null;
  const out = { ...doc };
  MARKERS.forEach((key) => { delete out[key]; });
  return out;
};

const FLAG_CACHE_MS = 5000;
const PG_UPDATE_ATTEMPTS = 5;
const UPSERT_ATTEMPTS = 5;
/** removeManyWhere reads the matching ids this many at a time. */
const REMOVE_PAGE = 500;

const checkBatchSize = (batchSize: number): void => {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`dual-store: batchSize must be a positive integer, got ${String(batchSize)}`);
  }
};

/** findOneAndUpdate with includeResultMetadata: the driver's raw result. */
type RawResult = { value?: unknown; lastErrorObject?: { updatedExisting?: boolean } } | null;

const isDuplicateKey = (error: unknown): boolean => (error as { code?: number })?.code === 11000;

interface DualStoreOptions {
  name: string;
  model: Model<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  pg: PgAdapter;
  /** Mongo document → Postgres row, including the id column. */
  toRow: (doc: Doc) => Row;
  /** Postgres row → the plain document a Mongo read returns, so reads keep one shape across modes. */
  fromRow: (row: Row) => Doc;
  /** Share of dual reads also compared against Postgres. */
  sampleRate?: number;
  /**
   * `'tombstone'` lets `remove`, `removeWhere` and `removeManyWhere` run in
   * dual, pg-read and pg, and needs an adapter created with `tombstones: true`
   * (see the header). Such a store refuses, outside mongo, a `create` with a
   * caller-supplied `_id`, `upsert(id)`, and an insert by `insertIfAbsent` or
   * `findOneAndUpdateWhere` whose filter or fields name `_id`, so no id is ever
   * reused. Unset, the delete methods throw outside mongo.
   */
  deletes?: 'tombstone';
  /**
   * With `deletes`: the unique fields a delete frees in its mark step (dual and
   * pg-read only), so a re-insert under the same key while the document is
   * marked gets no duplicate-key error. `'sentinel'` rewrites a string field to
   * `"\0deleted:" + _id`; `'unset'` removes the field, and suits only a partial
   * or sparse unique index: a plain one indexes the missing field as null, so
   * a second marked document's mark fails on a duplicate key (the delete
   * throws; nothing is lost). The marked document already reads as absent
   * through the helper.
   */
  releaseKeys?: Record<string, 'sentinel' | 'unset'>;
  /**
   * The document fields `findOneWhere` and `findWhere` may filter on, and the
   * column each is in. A filter on any other field throws outside mongo.
   */
  filterColumns?: Record<string, string>;
}

export interface DualStore {
  /**
   * Returns the created document, hidden (`select: false`) paths included, as
   * Mongoose's own `create` does. Every other read and write returns a
   * document without them unless a read names them in `fields`.
   */
  create(doc: Doc): Promise<Doc>;
  /** `undefined` unsets a field. Null when there is no such document. */
  update(id: Id, fields: Doc): Promise<Doc | null>;
  /** False when there was no such document. */
  remove(id: Id): Promise<boolean>;
  /**
   * Deletes the one document `filter` matches, as `remove` does; false when
   * none matched. mongo makes exactly one `deleteOne` (a document a dual delete
   * left marked never matches, as for `remove`). In dual and
   * pg-read the mark is a conditional write on the filter, so a document that
   * stops matching is not deleted. The filter takes the shapes
   * `findOneAndUpdateWhere` takes. Refused in pg mode until step 4.
   */
  removeWhere(filter: Doc): Promise<boolean>;
  /**
   * Deletes every document `filter` matches, returning how many. mongo makes
   * exactly one `deleteMany`, which skips marked documents too. In dual and pg-read the matching ids are
   * read from Mongo in `_id` order, 500 at a time, and each is deleted on its
   * own as `removeWhere` deletes it, with the filter checked again, so each
   * takes its own version and tombstone; a crash part-way leaves marked
   * documents that `repair` finishes. Refused in pg mode until step 4.
   */
  removeManyWhere(filter: Doc): Promise<number>;
  findById(id: Id): Promise<Doc | null>;
  /**
   * Atomic create-or-change of one document. `pipeline` is the change as Mongo
   * update-pipeline stages, applied to the stored document or, on a first
   * write, to `{ _id }` alone; `merge` is the same change in JS, applied to
   * the plain current document or null, and used where Postgres is the store.
   * The two must agree; a model that adopts this tests that they do. Values
   * inside `pipeline` are not cast by the schema, so the caller casts them.
   */
  upsert(id: Id, change: { pipeline: Doc[]; merge: (current: Doc | null) => Doc }): Promise<Doc>;
  /**
   * Atomic insert-if-absent: Mongo's `$setOnInsert` upsert. `filter` is a key
   * a unique index enforces; `fields` is the new document. Only an insert
   * writes, so only an insert takes a version (1) and is copied, and a call
   * that finds the document changes nothing. In dual and pg-read a loser of
   * two inserts racing past the unique index is retried once and reads as
   * found, as Mongo's own retry does in mongo mode; a duplicate-key error
   * (code 11000) that survives the retry propagates. A document marked
   * deleted is not replaced; the insert fails that way. In dual and pg-read
   * the model's timestamps are set on the insert only, so a found document
   * keeps its updatedAt, as its row does.
   * Refused in pg mode until step 4.
   */
  insertIfAbsent(filter: Doc, fields: Doc): Promise<{ inserted: boolean }>;
  /**
   * Atomic conditional change of the one document `filter` matches, never an
   * insert: `$set` semantics for `fields`, dotted paths allowed. True when a
   * document matched and changed; only a match takes a version. In dual and
   * pg-read the change is an update pipeline, whose values the schema does not
   * cast, so the caller passes cast values (as for `upsert`). Refused in pg
   * mode until step 4.
   */
  setWhere(filter: Doc, fields: Doc): Promise<boolean>;
  /**
   * Atomic conditional change of the one document `filter` matches, never an
   * insert, where the change is the caller's own update-pipeline stages (an
   * `$inc` as `$add`, a capped `$push` as `$slice` over `$concatArrays`). In
   * dual and pg-read the helper appends the version and the marker to the same
   * write and copies the document when it matched. True when a document
   * matched. Pipeline values are not cast by the schema and a caller-supplied
   * value belongs in `$literal`. Refused in pg mode until step 4.
   */
  updateWhere(filter: Doc, pipeline: Doc[]): Promise<boolean>;
  /**
   * `updateWhere` for every document `filter` matches: Mongo's `updateMany`,
   * returning how many documents matched and changed. In dual and pg-read the
   * matching ids are read from Mongo, then each is changed by its own
   * `updateWhere` on the filter and its id, so the filter is checked again
   * per document and each takes its own version, marker and copy. A document
   * that stops matching between the read and its write is skipped, and a
   * copy that fails leaves its marker for `repair`, as `updateWhere`'s does.
   * Mongo's `updateMany` is not isolated across documents either. One round
   * trip and one copy per document, so it is for small sets. mongo makes one
   * `updateMany`. Refused in pg mode until step 4.
   */
  updateManyWhere(filter: Doc, pipeline: Doc[]): Promise<number>;
  /**
   * Mongoose's `findOneAndUpdate` for one document `filter` matches, with an
   * operator update of `$set`, `$inc` and (with `upsert`) `$setOnInsert` on
   * top-level schema paths, never `$unset`. Returns the document as it was
   * (`returnDocument: 'before'`, null on an insert) or as it is now
   * (`'after'`), or null when nothing matched and `upsert` is off. In dual and
   * pg-read the write is decided on Mongo: an existing document is changed by
   * one pipeline update that also takes the version and the marker (an `$inc`
   * is an `$add` that fails on a non-numeric value, as `$inc` does), and an
   * absent one is inserted as `insertIfAbsent` inserts (version 1, timestamps
   * on the insert only); an insert that loses the unique-key race goes round
   * once more and applies the change onto the winner, where mongo mode's
   * server retries only a filter that is pure equality on the unique key and
   * otherwise throws code 11000 (callers already handle that). The copy is the whole document at its version, so
   * an `$inc` lands in Postgres exactly as Mongo computed it. With
   * `'before'`, the copy reads the document at this write's version and, when
   * a later write has already replaced it, leaves the copy to that write. An
   * upsert whose update is only `$setOnInsert` writes nothing when it finds the
   * document (Mongoose would bump its updatedAt). The filter runs only on Mongo
   * and is refused unless it is equality and `$eq`/`$ne`/ranges/`$in`/`$nin`/
   * `$exists` on fields, under `$and`/`$or`/`$nor`: no RegExp, `$where`,
   * `$expr` or other operator. Refused in pg mode until step 4.
   */
  findOneAndUpdateWhere(
    filter: Doc,
    update: { $set?: Doc; $inc?: Record<string, number>; $setOnInsert?: Doc },
    options: { returnDocument: 'before' | 'after'; upsert?: boolean },
  ): Promise<Doc | null>;
  /**
   * A sorted page read that stays on Mongo in mongo, dual and pg-read (Mongo
   * is the system of record there, so it is never stale), for a list Postgres
   * cannot serve yet, such as a case-insensitive search. Unlike every other
   * filter here it may use a RegExp or `$regex`/`$options`, because Postgres
   * never runs it; `$where`, `$expr` and other operators are still refused.
   * `limit` is required. Refused in pg mode until step 4.
   */
  findPageMongo(filter: Doc, options: {
    sort?: Record<string, 1 | -1>; skip?: number; limit: number; fields?: string[];
  }): Promise<Doc[]>;
  /** The count for `findPageMongo`'s filter, on Mongo; refused in pg mode until step 4. */
  countMongo(filter: Doc): Promise<number>;
  /**
   * Filtered reads. `filter` is equality and `$gt`/`$gte`/`$lt`/`$lte` on the
   * fields the store declares in `filterColumns`, ANDed; `$in` takes a
   * non-empty list without null, and `$exists` only a field whose column the
   * adapter declares in `presenceColumns`. mongo and dual read
   * Mongo; pg-read reads Postgres unless a document is flagged (as `findById`);
   * pg reads Postgres. Either way the result is the plain Mongo shape,
   * narrowed to `fields` (and `_id`) when given. Outside mongo a filter
   * Postgres could not run throws first, so dual rehearses pg-read's filters.
   */
  findOneWhere(filter: Doc, options?: { fields?: string[] }): Promise<Doc | null>;
  findWhere(filter: Doc, options?: { fields?: string[] }): Promise<Doc[]>;
  repair(options?: { limit?: number }): Promise<{ scanned: number; copied: number; deleted: number; failed: number }>;
  /** Step 2's history copy. Dual or pg-read only. */
  backfill(options?: { dryRun?: boolean; batchSize?: number }): Promise<BackfillCounts>;
  /** Every live document against its row. Dual or pg-read only. */
  verify(options?: { batchSize?: number }): Promise<VerifyCounts>;
}

export interface BackfillCounts {
  scanned: number; inserted: number; alreadyCurrent: number;
  /** Pending when scanned, so copied in the final pass; their outcomes are in inserted and alreadyCurrent. */
  deferredPending: number;
}
export interface VerifyCounts {
  mongo: number; pg: number; missing: number; differs: number; extra: number;
  /** Tombstone rows, present only for an adapter with tombstones. `pg` and the checksums count live rows only. */
  tombstones?: number;
  checksumMongo: string; checksumPg: string;
}

export function createDualStore(
  {
    name, model: Model, pg, toRow, fromRow, sampleRate = 0.1, deletes, releaseKeys, filterColumns, ...rest
  }: DualStoreOptions,
): DualStore {
  // Without the plugin, strict mode drops pgVersion and pgPending on write, so a
  // failed copy would never be flagged and repair would never see it.
  if (!Model.schema.path('pgVersion') || !Model.schema.path('pgPending')) {
    throw new Error(`dual-store: apply dualStorePlugin to the ${name} schema`);
  }
  if ('allowDeletes' in rest) {
    throw new Error(`dual-store: ${name} passes allowDeletes, which deletes: 'tombstone' replaced`);
  }
  if (deletes !== undefined && deletes !== 'tombstone') {
    throw new Error(`dual-store: ${name} deletes must be 'tombstone'`);
  }
  const tombstones = deletes === 'tombstone';
  if (tombstones && (pg.tombstones !== true || typeof pg.getAny !== 'function')) {
    throw new Error(`dual-store: ${name} deletes: 'tombstone' needs an adapter created with tombstones: true`);
  }
  // The mark step's key release, checked once: each path a top-level string
  // (sentinel) or any top-level path (unset) of the schema.
  const released = Object.entries(releaseKeys ?? {});
  if (released.length && !tombstones) {
    throw new Error(`dual-store: ${name} releaseKeys needs deletes: 'tombstone'`);
  }
  released.forEach(([path, how]) => {
    const type = Model.schema.path(path) as { instance?: string } | undefined;
    if (!type || path.includes('.') || MARKERS.includes(path) || path === '_id') {
      throw new Error(`dual-store: ${name} releaseKeys ${JSON.stringify(path)} is not a top-level field it may change`);
    }
    if (how !== 'sentinel' && how !== 'unset') {
      throw new Error(`dual-store: ${name} releaseKeys ${path} must be 'sentinel' or 'unset'`);
    }
    if (how === 'sentinel' && type.instance !== 'String') {
      throw new Error(`dual-store: ${name} releaseKeys ${path} 'sentinel' needs a String path`);
    }
  });
  const releaseSet = Object.fromEntries(released.filter(([, how]) => how === 'sentinel')
    .map(([path]) => [path, { $concat: ['\0deleted:', { $toString: '$_id' }] }]));
  const releaseUnset = released.filter(([, how]) => how === 'unset').map(([path]) => path);
  /** A document marked pgDeleted reads as absent in every mode. */
  const alive = (id: Id) => ({ _id: id, pgDeleted: { $ne: true } });
  let flagged: { value: boolean; at: number } | null = null;
  /** Counts raises, so a flag check that began before one never overwrites it. */
  let raises = 0;
  const raiseFlag = () => {
    raises += 1;
    flagged = { value: true, at: Date.now() };
  };
  /**
   * Where this process's next repair pass starts. Passes walk the flagged
   * documents in `_id` order and wrap around, so documents that fail on every
   * pass (a `tombstoned` or `pg-ahead` one) can never fill `limit` and hide
   * the rest.
   */
  let repairAfter: Id = null;
  /**
   * While every page above `repairAfter` comes back full, a pass wraps only
   * when one comes back short, so a document flagged below it (a delete or an
   * update of an older document) would wait for as long as newer flags keep
   * coming. So such a pass also gives a quarter of its page to a sweep of its
   * own, from the lowest flagged document up to `repairBelowCeiling`, where
   * the cursor stood when the sweep began, then from the bottom again. A
   * document below the cursor is retried within two sweeps, each at most its
   * share of the flagged documents below the cursor long.
   */
  let repairBelow: Id = null;
  let repairBelowCeiling: Id = null;

  // Paths the schema hides (`select: false`). Mongo leaves them out of every
  // read that does not name them, so a copy, a compare or a backfill mapped
  // from such a read would write them as missing. Every internal read whose
  // result feeds toRow therefore names them (`reveal`), and every document
  // handed back to a caller drops them again (`conceal`) unless the caller
  // named them in `fields`, so a caller sees what Mongo would have returned.
  // A model with no hidden path gets back the very query and document it
  // passed in: both are the identity when `hidden` is empty.
  const hidden: string[] = [];
  Model.schema.eachPath((path: string, type: { options?: { select?: unknown } }) => {
    if (type.options?.select === false) hidden.push(path);
  });
  // eachPath does not descend into sub-documents or arrays of them, so a hidden
  // path inside one would be dropped from every copy with verify none the
  // wiser (it reads Mongo the same way). Walk the child schemas too.
  const hidesInside = (schema: Schema): boolean => schema.childSchemas.some(({ schema: child }) => {
    let found = false;
    child.eachPath((_path: string, type: { options?: { select?: unknown } }) => {
      if (type.options?.select === false) found = true;
    });
    return found || hidesInside(child);
  });
  if (hidden.some((path) => path.includes('.')) || hidesInside(Model.schema)) {
    throw new Error(`dual-store: ${name} hides a nested path with select: false, which the helper cannot strip`);
  }
  const revealed = hidden.map((path) => `+${path}`).join(' ');
  const reveal = <Q>(query: Q): Q => (hidden.length
    ? (query as unknown as { select: (projection: string) => Q }).select(revealed) : query);
  const conceal = (doc: Doc | null, fields?: string[]): Doc | null => {
    if (!doc || !hidden.length) return doc;
    const out = { ...doc };
    hidden.forEach((path) => { if (!fields?.includes(path)) delete out[path]; });
    return out;
  };

  const splitFields = (fields: Doc) => {
    const unset = Object.keys(fields).filter((key) => fields[key] === undefined);
    const toSet = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    const set = Model.castObject(toSet) as Doc;
    // castObject drops a null, but Mongoose's $set of a schema path stores one,
    // so mongo mode would set the field and dual would leave it as it was.
    Object.keys(toSet).forEach((key) => {
      if (toSet[key] === null && Model.schema.path(key)) set[key] = null;
    });
    return { unset, set };
  };
  const bump = { pgVersion: { $add: [{ $ifNull: ['$pgVersion', 0] }, 1] } };
  const markPending = { $set: { pgPending: '$pgVersion' } };

  /** True while any document is flagged. Never trusted across a restart: a new instance asks Mongo. */
  const anyFlagged = async (): Promise<boolean> => {
    if (flagged && Date.now() - flagged.at < FLAG_CACHE_MS) return flagged.value;
    const raisesBefore = raises;
    const value = Boolean(await Model.exists({ pgPending: { $exists: true } }));
    // A flag raised while the query was out (a failed tombstone, say) is newer
    // than what the query saw: keep it.
    if (raises !== raisesBefore) return true;
    flagged = { value, at: Date.now() };
    return value;
  };

  /**
   * Copies one committed write and clears its marker by version. A clear that
   * matches nothing lost to a later write, or to a delete. With tombstones the
   * delete's tombstone has already refused this copy; without them the late
   * upsert may have re-created the row, so its own version is removed.
   */
  const finishCopy = async (id: Id, version: number, doc: Doc, countFailure = true): Promise<boolean> => {
    try {
      // toRow runs inside the try: the caller's Mongo write is committed, so a
      // document toRow cannot map is a failed copy for repair, never a failed write.
      if (!await pg.upsert(toRow(doc), version)) {
        // Postgres already holds this version or a newer one. A newer Mongo
        // write explains that. Postgres read first, so a version above Mongo's
        // latest is one Mongo never wrote: keep the marker, so pg-read stays
        // on Mongo, and say so.
        const inPg = pg.getAny ? await pg.getAny(String(id)) : await pg.get(String(id));
        const latest = await Model.findById(id, { pgVersion: 1, pgDeleted: 1 }).lean() as Doc | null;
        // A tombstone refused the copy of a document Mongo still holds live:
        // only a reused id does that. Keep the marker, so pg-read stays on
        // Mongo, and say so. A late copy of a deleted document is expected.
        if (inPg && (inPg as { deleted?: boolean }).deleted && latest && !latest.pgDeleted) {
          if (countFailure) mismatch(name, id, 'tombstoned');
          raiseFlag();
          return false;
        }
        if (inPg && latest && inPg.version > Number(latest.pgVersion ?? 0)) {
          if (countFailure) mismatch(name, id, 'pg-ahead');
          raiseFlag();
          return false;
        }
      }
    } catch {
      if (countFailure) mismatch(name, id, 'pg-write-failed');
      raiseFlag();
      return false;
    }
    // The copy landed and the caller's Mongo write is committed, so a failure
    // from here on must not fail the caller: the marker stays set, pg-read stays
    // on Mongo for it, and the repair job clears it on its next pass.
    try {
      // timestamps: false, or a model with `timestamps` would bump updatedAt
      // here, after the copy, and its row would differ from the document.
      const cleared = await Model.updateOne(
        { _id: id, pgPending: version }, { $unset: { pgPending: 1 } }, { timestamps: false },
      );
      if (cleared.matchedCount === 0) {
        const now = await Model.findById(id, { pgDeleted: 1 }).lean() as Doc | null;
        if (!now || now.pgDeleted) {
          // A still-flagged delete is finished by repair; a finished one leaves only this log line.
          // With tombstones this writes one at version + 1, which a delete's
          // own tombstone (at a higher version) already outranks.
          await pg.remove(String(id), version + 1).catch((error: Error) => {
            console.warn(`[dual-store] late-row cleanup failed model=${name}:`, error.message);
          });
        }
      }
    } catch (error) {
      raiseFlag();
      console.warn(`[dual-store] marker clear failed model=${name}; repair finishes it:`, (error as Error)?.message);
    }
    return true;
  };

  /** The sampled compare of one settled Mongo read against its row. Never fails the read. */
  const compareSample = async (doc: Doc): Promise<void> => {
    if (doc.pgPending != null || Math.random() >= sampleRate) return;
    try {
      const got = await pg.get(String(doc._id));
      if (!got) {
        // A delete that finished after this read left a tombstone at or above
        // the version read: not a missing row.
        const any = pg.getAny ? await pg.getAny(String(doc._id)) : null;
        if (!(any?.deleted && any.version >= Number(doc.pgVersion ?? 0))) mismatch(name, doc._id, 'missing');
      } else {
        const fields = differingFields(toRow(doc), got.row);
        if (fields.length) mismatch(name, doc._id, 'differs', fields);
      }
    } catch (error) {
      console.warn(`[dual-store] compare read failed model=${name}:`, (error as Error).message);
    }
  };

  const readMongo = async (id: Id, compare: boolean): Promise<Doc | null> => {
    const doc = await reveal(Model.findOne(alive(id))).lean() as Doc | null;
    if (doc && compare) await compareSample(doc);
    return conceal(plain(doc));
  };

  /** pg-read reads Mongo while anything is flagged, and Postgres otherwise. */
  const pgReadUsesMongo = async (): Promise<boolean> => {
    try {
      return await anyFlagged();
    } catch (error) {
      // The flag check is Mongo's. With Mongo down a pg-read still reads its
      // row, which is as current as the last copy that reached it.
      console.warn(`[dual-store] flag check failed model=${name}; reading Postgres:`, (error as Error).message);
      return false;
    }
  };

  /**
   * A Mongo filter as the adapter's PgWhere: each field through its declared
   * column, each value through the schema's setters and cast (a lowercase
   * field compares lowercased, as the Mongo query does), an ObjectId as its
   * hex string. Throws on an undeclared field or an unsupported operator.
   */
  const toPgWhere = (filter: Doc): PgWhere => {
    if (!filterColumns) throw new Error(`dual-store: ${name} declares no filterColumns to filter on`);
    const scalar = (field: string, value: unknown): PgValue => {
      if (value === null || value === undefined) return null;
      const path = Model.schema.path(field) as { applySetters?: (v: unknown, scope: null, init: boolean) => unknown };
      const cast = path?.applySetters ? path.applySetters(value, null, false) : value;
      const hex = (cast as { toHexString?: () => string })?.toHexString;
      if (typeof hex === 'function') return hex.call(cast);
      if (!isPgValue(cast)) throw new Error(`dual-store: ${name} cannot filter ${field} on a non-scalar value`);
      return cast;
    };
    // Mongo matches a RegExp as a pattern (in an equality or an $in), but the
    // schema cast turns it into the string "/^a/", which Postgres compares
    // literally: the stores would disagree. Refused before either is read.
    const noPattern = (field: string, operand: unknown): void => {
      if (operand instanceof RegExp) {
        throw new Error(`dual-store: ${name} cannot filter ${field} with a regular expression in Postgres`);
      }
    };
    return Object.fromEntries(Object.entries(filter).map(([field, value]) => {
      const column = Object.prototype.hasOwnProperty.call(filterColumns, field) ? filterColumns[field] : undefined;
      if (!column) throw new Error(`dual-store: ${name} cannot filter on ${JSON.stringify(field)} in Postgres`);
      noPattern(field, value);
      if (isPlainObject(value)) {
        const lone = loneOpMixed(value);
        if (lone) {
          throw new Error(`dual-store: ${name} cannot combine ${lone} with another operator on ${field} in Postgres`);
        }
        return [column, Object.fromEntries(Object.entries(value).map(([op, operand]) => {
          if (op === '$in') {
            if (!Array.isArray(operand) || !operand.length) {
              throw new Error(`dual-store: ${name} cannot filter ${field} with $in on anything but a non-empty array`);
            }
            // Each element is cast as an equality's value is, and checked after the cast too.
            return [op, operand.map((element) => {
              noPattern(field, element);
              const cast = element === null || element === undefined ? null : scalar(field, element);
              if (cast === null) {
                throw new Error(`dual-store: ${name} cannot filter ${field} with $in holding null in Postgres`);
              }
              return cast;
            })];
          }
          if (op === '$exists') {
            // See pgTableAdapter's presenceColumns: only there do the stores agree.
            if (!pg.presenceColumns?.includes(column)) {
              throw new Error(`dual-store: ${name} cannot filter ${field} with $exists in Postgres:`
                + ' its column is not a declared presence column');
            }
            if (typeof operand !== 'boolean') {
              throw new Error(`dual-store: ${name} $exists on ${field} needs true or false`);
            }
            return [op, operand];
          }
          if (!Object.prototype.hasOwnProperty.call(RANGE_OPS, op)) {
            throw new Error(`dual-store: ${name} cannot filter ${field} with ${JSON.stringify(op)} in Postgres`);
          }
          noPattern(field, operand);
          // Checked after the cast too: a Date setter turns '' into null.
          const cast = operand === null || operand === undefined ? null : scalar(field, operand);
          if (cast === null) {
            throw new Error(`dual-store: ${name} cannot filter ${field} with ${JSON.stringify(op)} against null in Postgres`);
          }
          return [op, cast];
        }))];
      }
      return [column, scalar(field, value)];
    }));
  };

  const pick = (doc: Doc, fields?: string[]): Doc => (fields
    ? Object.fromEntries(['_id', ...fields].filter((key) => key in doc).map((key) => [key, doc[key]]))
    : doc);

  const readWhere = async (filter: Doc, limit: number | undefined, fields?: string[]): Promise<Doc[]> => {
    const mode = storeMode(name);
    // Translated in every mode but mongo, so a filter pg-read could not run fails in dual first.
    const where = mode === 'mongo' ? null : toPgWhere(filter);
    if (mode === 'mongo' || mode === 'dual' || (mode === 'pg-read' && await pgReadUsesMongo())) {
      const query = reveal(Model.find({ ...filter, pgDeleted: { $ne: true } }));
      if (limit !== undefined) query.limit(limit);
      const docs = await query.lean() as Doc[];
      if (mode !== 'mongo') await Promise.all(docs.map(compareSample));
      return docs.map((doc) => pick(conceal(plain(doc), fields) as Doc, fields));
    }
    const rows = await pg.findWhere(where as PgWhere, limit);
    return rows.map(({ row }) => pick(conceal(fromRow(row), fields) as Doc, fields));
  };

  // Step 4 gives these a single-statement Postgres form; until then pg mode refuses them.
  const notYetInPg = (method: string) => new Error(`dual-store: ${name} ${method} is not supported in pg mode`
    + ' until step 4 (docs/runbooks/adr-034-model-move.md)');

  const pgOnly = {
    async create(doc: Doc): Promise<Doc> {
      const casted = plain(new Model(doc).toObject() as Doc) as Doc;
      const row = toRow(casted);
      // A tombstone outranks version 1, so a deleted id is refused here too.
      if (!await pg.upsert(row, 1)) {
        throw new Error(`dual-store: ${name} ${String(casted._id)} already exists or was deleted`);
      }
      return fromRow(row);
    },
    async update(id: Id, fields: Doc): Promise<Doc | null> {
      const { set, unset } = splitFields(fields);
      for (let attempt = 0; attempt < PG_UPDATE_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- read-modify-write, retried on a lost race
        const got = await pg.get(String(id));
        if (!got) return null;
        const merged: Doc = { ...fromRow(got.row), ...set };
        unset.forEach((key) => { delete merged[key]; });
        const row = toRow(merged);
        // Only onto the version just read: a row deleted or rewritten since is
        // read again, so an update never re-creates a deleted row.
        // eslint-disable-next-line no-await-in-loop
        if (await pg.replace(row, got.version)) return conceal(fromRow(row));
      }
      throw new Error(`dual-store: ${name} update lost ${PG_UPDATE_ATTEMPTS} races in a row`);
    },
    async remove(id: Id): Promise<boolean> {
      for (let attempt = 0; attempt < PG_UPDATE_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- read-then-delete, retried on a lost race
        const got = await pg.get(String(id));
        if (!got) return false;
        // With tombstones, a compare-and-set of the live row to a tombstone at
        // the next version, so the version survives the delete.
        // eslint-disable-next-line no-await-in-loop
        if (await pg.removeAt(String(id), got.version)) return true;
      }
      throw new Error(`dual-store: ${name} delete lost ${PG_UPDATE_ATTEMPTS} races in a row`);
    },
    async upsert(id: Id, merge: (current: Doc | null) => Doc): Promise<Doc> {
      for (let attempt = 0; attempt < PG_UPDATE_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- read-modify-write, retried on a lost race
        const got = await pg.get(String(id));
        const row = toRow({ ...merge(got ? fromRow(got.row) : null), _id: id });
        // A first write inserts at version 1 and loses to any row that appeared
        // since the read; a later one applies only onto the version it read.
        // Either way a lost race reads again.
        // eslint-disable-next-line no-await-in-loop
        if (got ? await pg.replace(row, got.version) : await pg.upsert(row, 1)) return conceal(fromRow(row)) as Doc;
      }
      throw new Error(`dual-store: ${name} upsert lost ${PG_UPDATE_ATTEMPTS} races in a row`);
    },
  };

  /**
   * The filter shapes a Mongo-decided write or a Mongo-only read accepts:
   * equality and FIELD_OPS on fields, under LOGICAL_OPS. `allowPattern` lets a
   * Mongo-only read match with a RegExp or $regex, which Postgres never runs.
   */
  const checkMongoFilter = (method: string, filter: unknown, allowPattern = false): void => {
    const fail = (why: string): never => { throw new Error(`dual-store: ${name} ${method} ${why}`); };
    const scalar = (field: string, value: unknown): void => {
      if (value instanceof RegExp) {
        if (!allowPattern) fail(`cannot match ${field} with a regular expression`);
        return;
      }
      const hex = (value as { toHexString?: unknown } | null)?.toHexString;
      if (!isPgValue(value) && typeof hex !== 'function') fail(`needs a scalar to match ${field}`);
    };
    const walk = (where: unknown): void => {
      if (!isPlainObject(where)) fail('needs a plain object filter');
      Object.entries(where as Doc).forEach(([key, value]) => {
        if (key.startsWith('$')) {
          if (!LOGICAL_OPS.includes(key)) fail(`does not support ${key}`);
          if (!Array.isArray(value) || !value.length) fail(`${key} needs a non-empty array`);
          (value as unknown[]).forEach(walk);
          return;
        }
        if (key.split('.').some((part) => !part || part.startsWith('$'))) {
          fail('filter path must not be empty or start with $');
        }
        if (value === undefined) fail(`cannot match ${key} against undefined`);
        if (!isPlainObject(value)) {
          scalar(key, value);
          return;
        }
        const ops = Object.keys(value);
        if (!ops.length || ops.some((op) => !op.startsWith('$'))) fail(`cannot match ${key} against a document`);
        ops.forEach((op) => {
          const operand = value[op];
          if (allowPattern && op === '$regex') {
            if (typeof operand !== 'string' && !(operand instanceof RegExp)) fail(`$regex on ${key} needs a pattern`);
            return;
          }
          if (allowPattern && op === '$options') {
            if (typeof operand !== 'string' || !('$regex' in value)) {
              fail(`$options on ${key} needs a string and $regex`);
            }
            return;
          }
          if (!FIELD_OPS.includes(op)) fail(`does not support ${op} on ${key}`);
          if (op === '$exists') {
            if (typeof operand !== 'boolean') fail(`$exists on ${key} needs true or false`);
            return;
          }
          if (op === '$in' || op === '$nin') {
            if (!Array.isArray(operand)) fail(`${op} on ${key} needs an array`);
            (operand as unknown[]).forEach((element) => scalar(key, element));
            return;
          }
          scalar(key, operand);
        });
      });
    };
    walk(filter);
  };

  /** One top-level schema path's value, cast and set as Mongoose casts a $set (castObject drops null). */
  const castPath = (path: string, value: unknown): unknown => {
    const type = Model.schema.path(path) as unknown as
      { applySetters: (v: unknown, scope: null, init: boolean) => unknown } | undefined;
    if (!type) throw new Error(`dual-store: ${name} has no schema path ${JSON.stringify(path)} to update`);
    return type.applySetters(value, null, false);
  };

  /** Checks a findOneAndUpdateWhere update and casts it; throws before any write. */
  const planUpdate = (update: unknown, upsert: boolean) => {
    const fail = (why: string): never => { throw new Error(`dual-store: ${name} findOneAndUpdateWhere ${why}`); };
    if (!isPlainObject(update)) fail('needs an operator update');
    const given = update as Doc;
    Object.keys(given).forEach((op) => {
      if (!UPDATE_OPS.includes(op)) fail(`does not support ${op}; only ${UPDATE_OPS.join(', ')}`);
      if (!isPlainObject(given[op])) fail(`${op} needs an object`);
    });
    const $set = (given.$set ?? {}) as Doc;
    const $inc = (given.$inc ?? {}) as Doc;
    const $setOnInsert = (given.$setOnInsert ?? {}) as Doc;
    if (Object.keys($setOnInsert).length && !upsert) fail('$setOnInsert needs upsert');
    if (!Object.keys($set).length && !Object.keys($inc).length && !Object.keys($setOnInsert).length) {
      fail('needs at least one field to change');
    }
    const seen = new Set<string>();
    const checkPath = (op: string, path: string) => {
      if (!path || path.includes('.') || path.startsWith('$')) {
        fail(`${op} path ${JSON.stringify(path)} must be a top-level field`);
      }
      if (MARKERS.includes(path) || (path === '_id' && op !== '$setOnInsert')) fail(`${op} must not change ${path}`);
      if (seen.has(path)) fail(`changes ${path} in two operators`);
      seen.add(path);
    };
    const set: Doc = {};
    Object.entries($set).forEach(([path, value]) => {
      checkPath('$set', path);
      if (value === undefined) fail(`$set ${path} is undefined; this helper never unsets`);
      set[path] = castPath(path, value);
    });
    const inc: Record<string, number> = {};
    Object.entries($inc).forEach(([path, value]) => {
      checkPath('$inc', path);
      if ((Model.schema.path(path) as { instance?: string } | undefined)?.instance !== 'Number') {
        fail(`$inc ${path} needs a Number schema path`);
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(`$inc ${path} needs a finite number`);
      inc[path] = value as number;
    });
    Object.entries($setOnInsert).forEach(([path, value]) => {
      checkPath('$setOnInsert', path);
      if (value === undefined) fail(`$setOnInsert ${path} is undefined`);
      castPath(path, value);
    });
    return { set, inc, onInsert: { ...$set, ...inc, ...$setOnInsert } };
  };

  /**
   * `$inc` as a pipeline expression: a missing field becomes `by`, a number
   * gains `by`, and anything else (null, a string, a date) makes the write
   * fail, as `$inc` does: `$add` of a string throws. The string comes from
   * `_id` at run time, so the server cannot fold it into a constant error.
   */
  const incExpression = (path: string, by: number): Doc => {
    const field = `$${path}`;
    return {
      $cond: [
        { $eq: [{ $type: field }, 'missing'] },
        by,
        { $cond: [{ $isNumber: field }, { $add: [field, by] }, { $add: [{ $toString: '$_id' }, by] }] },
      ],
    };
  };

  /**
   * The insert of insertIfAbsent and findOneAndUpdateWhere: a `$setOnInsert`
   * upsert carrying version 1, the marker and the timestamps, so a call that
   * finds the document writes nothing and bumps nothing. Not lean: a lean query
   * drops the result metadata that says whether this call inserted.
   */
  const claimInsert = (live: Doc, fields: Doc): Promise<RawResult> => {
    const stamps = (Model.schema as { $timestamps?: { createdAt?: string | null; updatedAt?: string | null } })
      .$timestamps;
    const at = (Model.base as { now?: () => Date }).now?.() ?? new Date();
    const stamped = Object.fromEntries([stamps?.createdAt, stamps?.updatedAt]
      .filter((path): path is string => Boolean(path)).map((path) => [path, at]));
    return reveal(Model.findOneAndUpdate(
      live,
      // The stamp wins over a caller's own createdAt, as Mongoose's upsert
      // timestamps do in mongo mode (applyTimestampsToUpdate).
      { $setOnInsert: { ...fields, ...stamped, pgVersion: 1, pgPending: 1 } },
      {
        upsert: true, includeResultMetadata: true, setDefaultsOnInsert: true, returnDocument: 'after', timestamps: false,
      },
    )) as unknown as Promise<RawResult>;
  };

  /**
   * A write that returned its pre-image copies the document at its own
   * version. If a later write has replaced it, that write set its own marker
   * and copies itself, so there is nothing left to copy for this one. A failed
   * read leaves this write's marker for repair, never fails the caller.
   */
  const copyFromPreImage = async (before: Doc): Promise<void> => {
    const version = Number(before.pgVersion ?? 0) + 1;
    let doc: Doc | null;
    try {
      doc = await reveal(Model.findOne({ _id: before._id, pgVersion: version })).lean() as Doc | null;
    } catch (error) {
      raiseFlag();
      console.warn(`[dual-store] post-image read failed model=${name}; repair copies it:`,
        (error as Error)?.message);
      return;
    }
    if (doc) await finishCopy(before._id, version, doc);
  };

  const refuseDeletes = (method: string, mode: StoreMode) => new Error(`dual-store: ${name} refuses ${method} in`
    + ` ${mode}: deletes need deletes: 'tombstone' and a tombstone adapter (docs/runbooks/adr-034-model-move.md)`);

  /**
   * A store with tombstones never reuses an id: a recreated id would restart
   * below its own tombstone. Mongo mints every id this store inserts outside
   * mongo, so an insert whose filter or document names `_id` anywhere (top
   * level, or under `$and`, `$or` or `$nor` at any depth: an upsert can take
   * its fields from any of them) is refused there.
   */
  const namesId = (where: unknown): boolean => isPlainObject(where) && Object.entries(where).some(([key, value]) => (
    key === '_id' || (LOGICAL_OPS.includes(key) && Array.isArray(value) && value.some(namesId))));
  const refuseReusedId = (method: string) => new Error(`dual-store: ${name} ${method} refuses a caller-chosen _id`
    + ' outside mongo: a store with tombstones never reuses an id');

  /**
   * The two-phase delete of the one document `live` matches, outside mongo:
   * mark it (taking a version, the marker and, with releaseKeys, freeing its
   * unique keys), tombstone its row at that version, then delete the document
   * by its marker. A crash between any two steps leaves a flagged pgDeleted
   * document for repair.
   */
  const removeMarked = async (live: Doc): Promise<boolean> => {
    const stages: Doc[] = [{ $set: { pgDeleted: true, ...bump, ...releaseSet } }, markPending];
    if (releaseUnset.length) stages.push({ $unset: releaseUnset });
    const marked = await Model.findOneAndUpdate(live, stages, { returnDocument: 'after', updatePipeline: true }).lean() as Doc | null;
    if (!marked) return false;
    const version = marked.pgVersion as number;
    let tombstoned: boolean | void;
    try {
      tombstoned = await pg.remove(String(marked._id), version);
    } catch {
      mismatch(name, marked._id, 'pg-write-failed');
      raiseFlag();
      return true;
    }
    if (tombstoned === false) {
      // Postgres holds a live row at this version or newer, one Mongo never
      // wrote (or held one, deleted by hand before the check). Deleting the
      // document would leave that row for pg-read to return, with no marker
      // left for repair. Keep the marker, so pg-read stays on Mongo, where the
      // document reads as deleted, and say so.
      mismatch(name, marked._id, 'pg-ahead');
      raiseFlag();
      return true;
    }
    await Model.deleteOne({ _id: marked._id, pgPending: version });
    return true;
  };

  const api: DualStore = {
    async create(doc) {
      const mode = storeMode(name);
      // Mongoose's `id` virtual sets `_id` too, unless the schema has a real `id` path.
      if (tombstones && mode !== 'mongo' && doc != null && ((doc as Doc)._id !== undefined
        || ((doc as Doc).id !== undefined && !Model.schema.path('id')))) {
        throw refuseReusedId('create');
      }
      if (mode === 'pg') return pgOnly.create(doc);
      if (mode === 'mongo') return plain((await Model.create(doc)).toObject() as Doc) as Doc;
      const created = (await Model.create({ ...doc, pgVersion: 1, pgPending: 1 })).toObject() as Doc;
      await finishCopy(created._id, 1, created);
      return plain(created) as Doc;
    },

    async update(id, fields) {
      const mode = storeMode(name);
      if (mode === 'pg') return pgOnly.update(id, fields);
      const { set, unset } = splitFields(fields);
      if (mode === 'mongo') {
        const update: Doc = { $set: set };
        if (unset.length) update.$unset = Object.fromEntries(unset.map((key) => [key, 1]));
        return plain(await Model.findOneAndUpdate(alive(id), update, { returnDocument: 'after' }).lean() as Doc | null);
      }
      // One atomic pipeline update: the fields, the version and the marker.
      // $literal keeps a value like "$5 off" from being read as a field path.
      const literal = Object.fromEntries(Object.entries(set).map(([key, value]) => [key, { $literal: value }]));
      const pipeline: Doc[] = [{ $set: { ...literal, ...bump } }, markPending];
      if (unset.length) pipeline.push({ $unset: unset });
      const doc = await reveal(Model.findOneAndUpdate(alive(id), pipeline, { returnDocument: 'after', updatePipeline: true })).lean() as Doc | null;
      if (!doc) return null;
      await finishCopy(doc._id, doc.pgVersion as number, doc);
      return conceal(plain(doc));
    },

    async remove(id) {
      const mode = storeMode(name);
      if (mode === 'mongo') return (await Model.deleteOne(alive(id))).deletedCount > 0;
      if (!tombstones) throw refuseDeletes('remove', mode);
      if (mode === 'pg') return pgOnly.remove(id);
      return removeMarked(alive(id));
    },

    async removeWhere(filter) {
      const mode = storeMode(name);
      checkMongoFilter('removeWhere', filter);
      // A document a dual delete left marked reads as absent, as remove's
      // alive(id) treats it. $and keeps the caller's own condition on the
      // marker, where a spread would replace it.
      const live = { $and: [filter, { pgDeleted: { $ne: true } }] };
      if (mode === 'mongo') return (await Model.deleteOne(live)).deletedCount > 0;
      if (!tombstones) throw refuseDeletes('removeWhere', mode);
      if (mode === 'pg') throw notYetInPg('removeWhere');
      return removeMarked(live);
    },

    async removeManyWhere(filter) {
      const mode = storeMode(name);
      checkMongoFilter('removeManyWhere', filter);
      if (mode === 'mongo') return (await Model.deleteMany({ $and: [filter, { pgDeleted: { $ne: true } }] })).deletedCount;
      if (!tombstones) throw refuseDeletes('removeManyWhere', mode);
      if (mode === 'pg') throw notYetInPg('removeManyWhere');
      let removed = 0;
      let after: Id = null;
      for (;;) {
        const page: Doc[] = [filter, { pgDeleted: { $ne: true } }];
        if (after !== null) page.push({ _id: { $gt: after } });
        // eslint-disable-next-line no-await-in-loop -- keyset paging
        const ids = await Model.find({ $and: page }, { _id: 1 }).sort({ _id: 1 }).limit(REMOVE_PAGE)
          .lean() as Doc[];
        if (!ids.length) break;
        for (const { _id: docId } of ids) {
          // $and keeps any _id condition of the caller's own, and checks the
          // whole filter again against the document as it is now.
          // eslint-disable-next-line no-await-in-loop -- one versioned delete at a time
          if (await removeMarked({ $and: [filter, { _id: docId }], pgDeleted: { $ne: true } })) removed += 1;
        }
        after = ids[ids.length - 1]._id;
        if (ids.length < REMOVE_PAGE) break;
      }
      return removed;
    },

    async upsert(id, { pipeline, merge }) {
      const mode = storeMode(name);
      if (tombstones && mode !== 'mongo') throw refuseReusedId('upsert(id)');
      if (mode === 'pg') return pgOnly.upsert(id, merge);
      // dual and pg-read: the change, the version and the marker in one atomic write.
      const stages = mode === 'mongo' ? pipeline : [...pipeline, { $set: bump }, markPending];
      // Hidden paths are named only where the result is copied.
      const read = <Q>(query: Q): Q => (mode === 'mongo' ? query : reveal(query));
      let doc: Doc | null = null;
      for (let attempt = 0; attempt < UPSERT_ATTEMPTS && !doc; attempt += 1) {
        try {
          // eslint-disable-next-line no-await-in-loop -- retried only on a lost first-write race
          doc = await read(Model.findOneAndUpdate(alive(id), stages, { upsert: true, returnDocument: 'after', updatePipeline: true })).lean() as Doc | null;
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
          // The _id exists, but the alive filter did not match it on the way in.
          // Either two first writes raced, and the loser applies onto the
          // winner without an upsert, or the document is marked deleted.
          // eslint-disable-next-line no-await-in-loop
          doc = await read(Model.findOneAndUpdate(alive(id), stages, { returnDocument: 'after', updatePipeline: true })).lean() as Doc | null;
          if (!doc) {
            // A write onto a document mid-delete is ordered after the delete:
            // it starts from an empty document, exactly as a first write does,
            // and nothing of the deleted one comes back. Its version continues
            // above the delete's, so the delete's late Postgres remove cannot
            // take the new row, and the delete's final conditional deleteOne
            // no longer matches. pgVersion is kept only for that ordering.
            // eslint-disable-next-line no-await-in-loop
            doc = await read(Model.findOneAndUpdate(
              { _id: id, pgDeleted: true },
              [{ $replaceWith: { _id: '$_id', pgVersion: '$pgVersion' } }, ...stages],
              { returnDocument: 'after', updatePipeline: true },
            )).lean() as Doc | null;
          }
        }
      }
      if (!doc) throw new Error(`dual-store: ${name} upsert lost ${UPSERT_ATTEMPTS} races in a row`);
      if (mode !== 'mongo') await finishCopy(doc._id, doc.pgVersion as number, doc);
      return conceal(plain(doc)) as Doc;
    },

    async insertIfAbsent(filter, fields) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('insertIfAbsent');
      if (tombstones && mode !== 'mongo' && (namesId(filter) || namesId(fields))) {
        throw refuseReusedId('insertIfAbsent');
      }
      const options = {
        upsert: true, includeResultMetadata: true, setDefaultsOnInsert: true,
      };
      if (mode === 'mongo') {
        const result = await Model.findOneAndUpdate(
          filter, { $setOnInsert: fields }, { ...options, returnDocument: 'before' },
        ) as unknown as RawResult;
        return { inserted: !(result?.lastErrorObject?.updatedExisting === true || result?.value != null) };
      }
      // The version and the marker ride in $setOnInsert, so a call that finds
      // the document writes nothing and bumps nothing. So do the timestamps:
      // Mongoose would put updatedAt in a $set, which a found document takes
      // without a version or a copy, leaving its row's updated_at behind.
      const claim = () => claimInsert({ ...filter, pgDeleted: { $ne: true } }, fields);
      // The server retries a duplicate-key upsert only when the filter is pure
      // equality on the unique key, which the pgDeleted clause rules out. One
      // retry here restores that: the winner has committed, so it matches and
      // this call reads as found. A document marked deleted still throws.
      let result: RawResult;
      try {
        result = await claim();
      } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        result = await claim();
      }
      if (result?.lastErrorObject?.updatedExisting !== false || !result.value) return { inserted: false };
      // The plain shape a lean read returns (a Map as an object), which toRow expects.
      const doc = (result.value as { toObject: (o: object) => Doc }).toObject({ flattenMaps: true });
      await finishCopy(doc._id, doc.pgVersion as number, doc);
      return { inserted: true };
    },

    async setWhere(filter, fields) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('setWhere');
      const paths = Object.keys(fields);
      if (paths.some((path) => path.split('.').some((part) => !part || part.startsWith('$')))) {
        throw new Error(`dual-store: ${name} setWhere path must not be empty or start with $`);
      }
      if (mode === 'mongo') {
        const result = await Model.findOneAndUpdate(
          filter, { $set: fields }, { returnDocument: 'before', includeResultMetadata: true },
        ) as unknown as RawResult;
        return result?.value != null;
      }
      // One atomic pipeline update: the fields, the version and the marker.
      const literal = Object.fromEntries(paths.map((path) => [path, { $literal: fields[path] }]));
      const doc = await reveal(Model.findOneAndUpdate(
        { ...filter, pgDeleted: { $ne: true } }, [{ $set: { ...literal, ...bump } }, markPending], { returnDocument: 'after', updatePipeline: true },
      )).lean() as Doc | null;
      if (!doc) return false;
      await finishCopy(doc._id, doc.pgVersion as number, doc);
      return true;
    },

    async findById(id) {
      const mode = storeMode(name);
      if (mode === 'mongo') return readMongo(id, false);
      if (mode === 'dual') return readMongo(id, true);
      if (mode === 'pg-read' && await pgReadUsesMongo()) return readMongo(id, true);
      const got = await pg.get(String(id));
      return got ? conceal(fromRow(got.row)) : null;
    },

    async updateWhere(filter, pipeline) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('updateWhere');
      if (!Array.isArray(pipeline) || !pipeline.length) {
        throw new Error(`dual-store: ${name} updateWhere needs pipeline stages`);
      }
      if (mode === 'mongo') {
        const result = await Model.findOneAndUpdate(
          filter, pipeline, { returnDocument: 'before', includeResultMetadata: true, updatePipeline: true },
        ) as unknown as RawResult;
        return result?.value != null;
      }
      // One atomic pipeline update: the caller's change, the version and the marker.
      const doc = await reveal(Model.findOneAndUpdate(
        { ...filter, pgDeleted: { $ne: true } }, [...pipeline, { $set: bump }, markPending], { returnDocument: 'after', updatePipeline: true },
      )).lean() as Doc | null;
      if (!doc) return false;
      await finishCopy(doc._id, doc.pgVersion as number, doc);
      return true;
    },

    async updateManyWhere(filter, pipeline) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('updateManyWhere');
      if (!Array.isArray(pipeline) || !pipeline.length) {
        throw new Error(`dual-store: ${name} updateManyWhere needs pipeline stages`);
      }
      if (mode === 'mongo') return (await Model.updateMany(filter, pipeline, { updatePipeline: true })).matchedCount;
      const matched = await Model.find({ ...filter, pgDeleted: { $ne: true } }, { _id: 1 })
        .sort({ _id: 1 }).lean() as Doc[];
      let updated = 0;
      for (const { _id: id } of matched) {
        // $and keeps any _id condition of the caller's own, and checks the
        // whole filter again against the document as it is now.
        // eslint-disable-next-line no-await-in-loop -- one versioned write and copy at a time
        if (await api.updateWhere({ $and: [filter, { _id: id }] }, pipeline)) updated += 1;
      }
      return updated;
    },

    async findOneAndUpdateWhere(filter, update, options) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('findOneAndUpdateWhere');
      const { returnDocument, upsert = false } = options ?? ({} as { returnDocument?: string; upsert?: boolean });
      if (returnDocument !== 'before' && returnDocument !== 'after') {
        throw new Error(`dual-store: ${name} findOneAndUpdateWhere needs returnDocument 'before' or 'after'`);
      }
      checkMongoFilter('findOneAndUpdateWhere', filter);
      const { set, inc, onInsert } = planUpdate(update, upsert);
      if (tombstones && upsert && mode !== 'mongo' && (namesId(filter) || '_id' in onInsert)) {
        throw refuseReusedId('findOneAndUpdateWhere');
      }
      const after = returnDocument === 'after';
      if (mode === 'mongo') {
        return plain(await Model.findOneAndUpdate(filter, update, {
          returnDocument: after ? 'after' : 'before', upsert, setDefaultsOnInsert: true,
        }).lean() as Doc | null);
      }
      const live = { ...filter, pgDeleted: { $ne: true } };
      const changes = Object.keys(set).length + Object.keys(inc).length > 0;
      // Built fresh for each attempt: Mongoose appends its updatedAt stage to the array it is given.
      // $literal keeps a value like "$5 off" from being read as a field path.
      const stages = (): Doc[] => [{
        $set: {
          ...Object.fromEntries(Object.entries(set).map(([path, value]) => [path, { $literal: value }])),
          ...Object.fromEntries(Object.entries(inc).map(([path, by]) => [path, incExpression(path, by)])),
          ...bump,
        },
      }, markPending];
      let lostInsert = false;
      for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt += 1) {
        if (changes) {
          // eslint-disable-next-line no-await-in-loop -- retried only on a lost first-write race
          const doc = await reveal(Model.findOneAndUpdate(live, stages(), { returnDocument: after ? 'after' : 'before', updatePipeline: true })).lean() as Doc | null;
          if (doc) {
            // eslint-disable-next-line no-await-in-loop
            if (after) await finishCopy(doc._id, doc.pgVersion as number, doc);
            // eslint-disable-next-line no-await-in-loop
            else await copyFromPreImage(doc);
            return conceal(plain(doc));
          }
        } else {
          // $setOnInsert alone changes nothing on a match, so a match is a read.
          // eslint-disable-next-line no-await-in-loop
          const found = await reveal(Model.findOne(live)).lean() as Doc | null;
          if (found) return conceal(plain(found));
        }
        if (!upsert) return null;
        let result: RawResult;
        try {
          // eslint-disable-next-line no-await-in-loop
          result = await claimInsert(live, onInsert);
        } catch (error) {
          // A loser of the unique-key race goes round once more and finds the
          // winner; a duplicate that survives that (a document marked deleted,
          // or another unique index) propagates, as Mongo's own does.
          if (!isDuplicateKey(error) || lostInsert) throw error;
          lostInsert = true;
          continue; // eslint-disable-line no-continue
        }
        if (result?.lastErrorObject?.updatedExisting === false && result.value) {
          const doc = (result.value as { toObject: (o: object) => Doc }).toObject({ flattenMaps: true });
          // eslint-disable-next-line no-await-in-loop
          await finishCopy(doc._id, doc.pgVersion as number, doc);
          return after ? conceal(plain(doc)) : null;
        }
        // Another call inserted between the two steps and this insert wrote
        // nothing: go round and apply the change onto that document.
      }
      throw new Error(`dual-store: ${name} findOneAndUpdateWhere lost ${UPSERT_ATTEMPTS} races in a row`);
    },

    async findPageMongo(filter, options) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('findPageMongo');
      checkMongoFilter('findPageMongo', filter, true);
      const {
        sort, skip = 0, limit, fields,
      } = options ?? ({} as { sort?: Record<string, 1 | -1>; skip?: number; limit?: number; fields?: string[] });
      if (!Number.isInteger(limit) || (limit as number) < 1) {
        throw new Error(`dual-store: ${name} findPageMongo needs a positive integer limit`);
      }
      if (!Number.isInteger(skip) || skip < 0) {
        throw new Error(`dual-store: ${name} findPageMongo needs a non-negative integer skip`);
      }
      if (sort !== undefined && (!isPlainObject(sort) || Object.entries(sort).some(([path, direction]) => (
        path.split('.').some((part) => !part || part.startsWith('$')) || (direction !== 1 && direction !== -1))))) {
        throw new Error(`dual-store: ${name} findPageMongo sort needs field paths, each 1 or -1`);
      }
      // _id last: documents with equal sort values must not swap places between
      // two pages, or one page repeats a document and the next omits another.
      const order: Record<string, 1 | -1> = { ...(sort ?? {}) };
      if (!('_id' in order)) order._id = 1;
      const docs = await reveal(Model.find({ ...filter, pgDeleted: { $ne: true } }))
        .sort(order).skip(skip).limit(limit as number)
        .lean() as Doc[];
      return docs.map((doc) => pick(conceal(plain(doc), fields) as Doc, fields));
    },

    async countMongo(filter) {
      const mode = storeMode(name);
      if (mode === 'pg') throw notYetInPg('countMongo');
      checkMongoFilter('countMongo', filter, true);
      return Model.countDocuments({ ...filter, pgDeleted: { $ne: true } });
    },

    async findOneWhere(filter, { fields } = {}) {
      return (await readWhere(filter, 1, fields))[0] ?? null;
    },

    async findWhere(filter, { fields } = {}) {
      return readWhere(filter, undefined, fields);
    },

    async repair({ limit = 100 } = {}) {
      // Mongo reads a limit of 0 as no limit at all.
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`dual-store: repair limit must be a positive integer, got ${String(limit)}`);
      }
      const counts = {
        scanned: 0, copied: 0, deleted: 0, failed: 0,
      };
      const mode = storeMode(name);
      if (mode === 'mongo' || mode === 'pg') return counts;
      const flaggedPage = (range: Doc | null, max: number) => reveal(Model.find({
        pgPending: { $exists: true }, ...(range && { _id: range }),
      })).sort({ _id: 1 }).limit(max).lean() as Promise<Doc[]>;
      const start = repairAfter;
      // A page of 1 has no room to share; it keeps the plain walk.
      const share = start === null || limit < 2 ? 0 : Math.max(1, Math.floor(limit / 4));
      const upper = await flaggedPage(start === null ? null : { $gt: start }, limit - share);
      let docs = upper;
      if (start !== null && upper.length < limit - share) {
        // Short above the cursor: wrap, and fill the page from the bottom.
        docs = docs.concat(await flaggedPage({ $lte: start }, limit - docs.length));
        repairBelow = null;
        repairBelowCeiling = null;
      } else if (start !== null && share > 0) {
        if (repairBelowCeiling === null) repairBelowCeiling = start;
        const below = await flaggedPage(repairBelow === null
          ? { $lte: repairBelowCeiling }
          : { $gt: repairBelow, $lte: repairBelowCeiling }, share);
        docs = docs.concat(below);
        // A short sweep reached its ceiling: the next one starts from the bottom.
        repairBelow = below.length === share ? below[below.length - 1]._id : null;
        if (repairBelow === null) repairBelowCeiling = null;
      }
      // A full page resumes after its last document; a short one saw them all.
      // With a sweep below, the walk resumes after the last document above.
      if (start !== null && upper.length === limit - share) repairAfter = upper[upper.length - 1]._id;
      else repairAfter = docs.length === limit ? docs[docs.length - 1]._id : null;
      for (const doc of docs) {
        counts.scanned += 1;
        const version = doc.pgPending as number;
        if (doc.pgDeleted) {
          try {
            // eslint-disable-next-line no-await-in-loop -- one document at a time keeps the order
            if (await pg.remove(String(doc._id), version) === false) {
              // A live row at this version or newer: keep the marker, as removeMarked does.
              counts.failed += 1;
            } else {
              // eslint-disable-next-line no-await-in-loop
              await Model.deleteOne({ _id: doc._id, pgPending: version });
              counts.deleted += 1;
            }
          } catch {
            counts.failed += 1;
          }
        // eslint-disable-next-line no-await-in-loop
        } else if (await finishCopy(doc._id, version, doc, false)) {
          counts.copied += 1;
        } else {
          counts.failed += 1;
        }
      }
      flagged = null;
      return counts;
    },

    async backfill({ dryRun = true, batchSize = 500 } = {}) {
      checkBatchSize(batchSize);
      const mode = storeMode(name);
      // Dual must already be on, on every replica, before this runs. A mongo-mode
      // write changes a document without bumping pgVersion or touching
      // Postgres, so a row this copies at version v would go stale under it,
      // and no later copy at the same v could fix it (the adapter refuses a
      // version it already holds). In dual, every write bumps the version and
      // copies itself, so it always beats this copy, whichever lands first.
      if (mode !== 'dual' && mode !== 'pg-read') {
        throw new Error(`dual-store: backfill needs ${modeEnvName(name)}=dual or pg-read, not ${mode}`);
      }
      const counts: BackfillCounts = {
        scanned: 0, inserted: 0, alreadyCurrent: 0, deferredPending: 0,
      };
      const cursor = reveal(Model.find({ pgDeleted: { $ne: true } })).sort({ _id: 1 }).lean().cursor({ batchSize });
      const copy = async (doc: Doc) => {
        const version = Number(doc.pgVersion ?? 0);
        let applied: boolean;
        if (dryRun) {
          // A tombstone refuses a copy at or below its version as a live row does.
          const got = pg.getAny ? await pg.getAny(String(doc._id)) : await pg.get(String(doc._id));
          applied = !got || got.version < version;
        } else {
          applied = await pg.upsert(toRow(doc), version);
        }
        if (applied) counts.inserted += 1;
        else counts.alreadyCurrent += 1;
      };
      const pending: Id[] = [];
      for await (const doc of cursor as AsyncIterable<Doc>) {
        counts.scanned += 1;
        // A flagged document's own copy is in flight or failed: deferred to the end.
        if (doc.pgPending != null) pending.push(doc._id);
        else await copy(doc);
      }
      // A write in flight when the scan passed it may have copied its row
      // before the table was emptied and clear its marker at any point after,
      // even after this pass, which would leave an unflagged document with no
      // row that repair never sees. So each deferred document is read again and
      // copied now, pending or not, at its current version: the copy is
      // version-guarded, so a newer write still wins, and the in-flight copy
      // lands at the same version or is a no-op.
      for (const docId of pending) {
        // eslint-disable-next-line no-await-in-loop -- a handful, in order
        const doc = await reveal(Model.findOne(alive(docId))).lean() as Doc | null;
        if (doc) {
          counts.deferredPending += 1;
          // eslint-disable-next-line no-await-in-loop
          await copy(doc);
        }
      }
      return counts;
    },

    async verify({ batchSize = 500 } = {}) {
      checkBatchSize(batchSize);
      const mode = storeMode(name);
      if (mode !== 'dual' && mode !== 'pg-read') {
        throw new Error(`dual-store: verify needs ${modeEnvName(name)}=dual or pg-read, not ${mode}`);
      }
      // Holds one normalised row per document, so it is sized for the small
      // models moved first; a large model would page both sides in id order.
      // `toRow` must emit exactly the table's columns, or the checksums differ
      // even where the field compare (the sampled compare's) finds nothing.
      const line = (row: Row) => JSON.stringify(normalize(row));
      const mongoRows = new Map<string, Row>();
      const mongoVersions = new Map<string, number>();
      const cursor = reveal(Model.find({ pgDeleted: { $ne: true } })).lean().cursor({ batchSize });
      for await (const doc of cursor as AsyncIterable<Doc>) {
        mongoRows.set(String(doc._id), toRow(doc));
        mongoVersions.set(String(doc._id), Number(doc.pgVersion ?? 0));
      }
      const counts = {
        mongo: mongoRows.size, pg: 0, missing: 0, differs: 0, extra: 0,
      };
      let tombstoneRows = 0;
      const report = (rowId: string, kind: string, fields: string[] = []) => {
        const listed = fields.length ? ` fields=${fields.join(',')}` : '';
        console.warn(`[dual-store] verify model=${name} id=${hashId(rowId)} kind=${kind}${listed}`);
      };
      const pgLines: string[] = [];
      const seen = new Set<string>();
      let after: string | null = null;
      for (;;) {
        // Keyset paging. An adapter without tombstones is called exactly as before.
        // eslint-disable-next-line no-await-in-loop
        const page: Array<{ id: string; row: Row; version: number; deleted?: boolean }> = await (pg.tombstones
          ? pg.scan(after, batchSize, { includeDeleted: true }) : pg.scan(after, batchSize));
        if (!page.length) break;
        for (const {
          id: rowId, row, version, deleted,
        } of page) {
          if (deleted) {
            // A tombstone is counted on its own and left out of `pg` and the
            // checksum. One whose document is live differs: a copy of that
            // document would be refused.
            tombstoneRows += 1;
            if (mongoRows.has(rowId)) {
              seen.add(rowId);
              counts.differs += 1;
              report(rowId, 'differs', ['pg_deleted']);
            }
            continue; // eslint-disable-line no-continue
          }
          counts.pg += 1;
          pgLines.push(line(row));
          const expected = mongoRows.get(rowId);
          if (!expected) {
            counts.extra += 1;
            report(rowId, 'extra');
          } else {
            seen.add(rowId);
            const fields = differingFields(expected, row);
            // Equal payloads at different versions still differ: the next
            // copy's version guard would then keep or drop the wrong row.
            if (version !== mongoVersions.get(rowId)) fields.push('pgVersion');
            if (fields.length) {
              counts.differs += 1;
              report(rowId, 'differs', fields);
            }
          }
        }
        after = page[page.length - 1].id;
      }
      mongoRows.forEach((_, docId) => {
        if (!seen.has(docId)) {
          counts.missing += 1;
          report(docId, 'missing');
        }
      });
      const checksum = (lines: string[]) => createHash('sha256').update(lines.sort().join('\n')).digest('hex');
      return {
        ...counts,
        ...(pg.tombstones && { tombstones: tombstoneRows }),
        checksumMongo: checksum([...mongoRows.values()].map(line)),
        checksumPg: checksum(pgLines),
      };
    },
  };
  return api;
}

const MONGO_READ_PAGE = 500;

/** Every row a Mongo-only read matches, however many pages that takes. */
export async function readAllMongo(store: DualStore, filter: Doc, pageSize = MONGO_READ_PAGE): Promise<Doc[]> {
  const out: Doc[] = [];
  let after: unknown = null;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- keyset paging
    const page = await store.findPageMongo(after == null ? filter : { $and: [filter, { _id: { $gt: after } }] }, {
      sort: { _id: 1 }, limit: pageSize,
    });
    out.push(...page);
    if (page.length < pageSize) return out;
    after = page[page.length - 1]._id;
  }
}
