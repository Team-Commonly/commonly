import test from 'node:test';
import assert from 'node:assert/strict';
import { ageMongo, agePostgres, HOURS, older } from '../lib/ageing.mjs';

const at = (hour) => new Date(Date.UTC(2030, 0, 10, hour));
const before = (hour) => new Date(at(hour).getTime() - HOURS * 3600_000);

test('every date moves, however deep, and nothing else does', () => {
  class Id { constructor() { this.at = at(1); } }
  const id = new Id();
  const doc = { _id: id, at: at(1), n: 5, text: at(2).toISOString(), none: null, list: [{ deep: { claimEnds: at(3) } }, at(4), 'x'] };
  const count = { dates: 0 };
  assert.deepEqual(older(doc, count), { _id: id, at: before(1), n: 5, text: at(2).toISOString(), none: null, list: [{ deep: { claimEnds: before(3) } }, before(4), 'x'] });
  assert.equal(count.dates, 3);
  assert.equal(older(doc, count)._id, id);
  assert.deepEqual(doc.at, at(1));
});

test('MongoDB: every collection, without knowing any name', async () => {
  const data = { one: [{ _id: 1, someDate: at(1) }, { _id: 2, n: 1 }], another: [{ _id: 3, list: [at(2)] }], 'system.views': [{ _id: 4, at: at(1) }] };
  const asked = [];
  const db = (types = {}) => ({
    listCollections: () => ({ toArray: async () => [...Object.keys(data), 'aView'].map((name) => ({ name, type: types[name] || (name === 'aView' ? 'view' : 'collection') })) }),
    collection: (name) => ({
      find: (...args) => ({ toArray: async () => { asked.push([name, ...args]); return data[name]; } }),
      bulkWrite: async (ops) => ops.forEach(({ replaceOne: { filter, replacement } }) => { data[name][data[name].findIndex((d) => d._id === filter._id)] = replacement; }),
    }),
  });
  assert.equal(await ageMongo(db()), 2);
  // All documents, and each value with the type it was saved with.
  const typed = { promoteValues: false, bsonRegExp: true };
  assert.deepEqual(asked, [['one', {}, typed], ['another', {}, typed]]);
  assert.deepEqual(data, { one: [{ _id: 1, someDate: before(1) }, { _id: 2, n: 1 }], another: [{ _id: 3, list: [before(2)] }], 'system.views': [{ _id: 4, at: at(1) }] });
  await assert.rejects(ageMongo(db({ another: 'timeseries' })), /can't age "another"/);
});

test('Postgres: every timestamp column, with triggers off and in one step', async () => {
  const asked = [];
  const client = {
    async query(sql) {
      asked.push(sql);
      return /information_schema/.test(sql) ? { rows: [{ schema: 'public', name: 'odd"name', columns: ['a_at', 'B'] }] } : { rowCount: 7 };
    },
  };
  assert.equal(await agePostgres(client), 7);
  // Only columns that hold a time, and only in tables: a view has no rows of its own.
  const [catalog] = asked.filter((sql) => /information_schema/.test(sql));
  assert.match(catalog, /WHERE table_type = 'BASE TABLE' AND data_type LIKE 'timestamp%' AND table_schema NOT IN \('pg_catalog', 'information_schema'\)/);
  assert.deepEqual(asked.filter((sql) => !/information_schema/.test(sql)), [
    'BEGIN', 'SET LOCAL session_replication_role = replica',
    `UPDATE "public"."odd""name" SET "a_at" = "a_at" - interval '25 hours', "B" = "B" - interval '25 hours'`, 'COMMIT',
  ]);
});
