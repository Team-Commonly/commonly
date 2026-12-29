// Lets 25 hours pass while both servers are off: everything saved gets that much older.
// It goes by type and never by name, so a field that is added later ages too.
import { createRequire } from 'node:module';
import path from 'node:path';

export const HOURS = 25;
const MS = HOURS * 3600_000;

/** A copy in which every date is earlier. Ids, numbers and text stay as they are. */
export function older(value, count = { dates: 0 }) {
  if (value instanceof Date) { count.dates += 1; return new Date(value.getTime() - MS); }
  if (Array.isArray(value)) return value.map((one) => older(one, count));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, older(one, count)]));
}

/** Returns how many documents moved. */
export async function ageMongo(db) {
  let moved = 0;
  for (const { name, type } of await db.listCollections().toArray()) {
    if (type === 'view' || name.startsWith('system.')) continue;
    if (type !== 'collection') throw new Error(`can't age "${name}": it is a ${type}`);
    // Unpromoted, so that every number goes back with the type it had.
    const docs = await db.collection(name).find({}, { promoteValues: false, bsonRegExp: true }).toArray();
    const changes = docs.flatMap((doc) => {
      const count = { dates: 0 };
      const replacement = older(doc, count);
      return count.dates ? [{ replaceOne: { filter: { _id: doc._id }, replacement } }] : [];
    });
    if (changes.length) await db.collection(name).bulkWrite(changes);
    moved += changes.length;
  }
  return moved;
}

const quoted = (name) => `"${name.replaceAll('"', '""')}"`;
/** Returns how many rows moved. */
export async function agePostgres(client) {
  const { rows } = await client.query(`SELECT table_schema AS schema, table_name AS name, array_agg(column_name::text) AS columns
    FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
    WHERE table_type = 'BASE TABLE' AND data_type LIKE 'timestamp%' AND table_schema NOT IN ('pg_catalog', 'information_schema')
    GROUP BY 1, 2`);
  let moved = 0;
  await client.query('BEGIN');
  // No triggers: one that stamps a changed row would undo this.
  await client.query('SET LOCAL session_replication_role = replica');
  for (const { schema, name, columns } of rows) {
    const set = columns.map((column) => `${quoted(column)} = ${quoted(column)} - interval '${HOURS} hours'`).join(', ');
    moved += (await client.query(`UPDATE ${quoted(schema)}.${quoted(name)} SET ${set}`)).rowCount;
  }
  await client.query('COMMIT');
  return moved;
}

/** Both databases, with the backend's own drivers. A mark in each shows that its time did move. */
export async function age({ backendDir, env, say }) {
  const load = createRequire(path.join(backendDir, 'package.json'));
  const mongo = new (load('mongodb').MongoClient)(env.MONGO_URI);
  const pg = new (load('pg').Client)({ host: env.PG_HOST, port: Number(env.PG_PORT), user: env.PG_USER, password: env.PG_PASSWORD, database: env.PG_DATABASE });
  const now = new Date();
  try {
    await Promise.all([mongo.connect(), pg.connect()]);
    const mark = mongo.db().collection('kill_test_mark');
    await mark.insertOne({ at: now });
    await pg.query('CREATE TABLE kill_test_mark (marked_at timestamptz)');
    await pg.query('INSERT INTO kill_test_mark VALUES ($1)', [now]);
    const [documents, rows] = [await ageMongo(mongo.db()), await agePostgres(pg)];
    const seen = [(await mark.findOne()).at, (await pg.query('SELECT marked_at FROM kill_test_mark')).rows[0].marked_at];
    if (seen.some((at) => at.getTime() !== now.getTime() - MS)) throw new Error(`the saved time didn't move by ${HOURS} hours`);
    await mark.drop();
    await pg.query('DROP TABLE kill_test_mark');
    say(`${HOURS} hours passed for ${documents} documents and ${rows} rows`);
  } finally {
    await Promise.all([mongo.close(), pg.end()]);
  }
}
