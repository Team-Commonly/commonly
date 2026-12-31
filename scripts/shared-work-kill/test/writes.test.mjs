import test from 'node:test';
import assert from 'node:assert/strict';
import writes from '../preload/writes.cjs';

const { mongoWrite, pgWrite, pgTransactionWord } = writes;
const short = (w) => w && `${w.store}:${w.table}:${w.kind}`;

test('MongoDB commands', () => {
  assert.equal(short(mongoWrite({ insert: 'tasks', documents: [{ secret: 1 }] })), 'mongo:tasks:insert');
  assert.equal(short(mongoWrite({ findAndModify: 'tasks', update: {} })), 'mongo:tasks:update');
  assert.equal(short(mongoWrite({ findAndModify: 'tasks', remove: true })), 'mongo:tasks:delete');
  assert.equal(short(mongoWrite({ bulkWrite: 1, nsInfo: [{ ns: 'db.a.b' }] })), 'mongo:a.b:bulk');
  assert.equal(short(mongoWrite({ aggregate: 'x', pipeline: [{ $merge: {} }] })), 'mongo:x:aggregate');
  for (const read of [{ find: 'tasks' }, { aggregate: 'x', pipeline: [{ $match: {} }] }, { hello: 1 }, null]) {
    assert.equal(mongoWrite(read), null);
  }
});

test('SQL statements', () => {
  assert.equal(short(pgWrite('  -- note\n INSERT INTO messages (a) VALUES ($1)')), 'pg:messages:insert');
  assert.equal(short(pgWrite('UPDATE pods SET updated_at = NOW()')), 'pg:pods:update');
  assert.equal(short(pgWrite('delete from only "public"."pods" where id=1')), 'pg:public.pods:delete');
  assert.equal(short(pgWrite('INSERT INTO a (x) VALUES (1) ON CONFLICT (x) DO UPDATE SET x = 2')), 'pg:a:insert');
  assert.equal(short(pgWrite('WITH gone AS (DELETE FROM a RETURNING *) SELECT 1')), 'pg:a:delete');
  assert.equal(short(pgWrite('WITH x AS (SELECT 1) UPDATE b SET c = 1')), 'pg:b:update');
  assert.equal(short(pgWrite('COMMIT')), 'pg:-:commit');
  assert.equal(pgWrite("SELECT 'insert into x'"), null);
  assert.equal(pgWrite("WITH x AS (SELECT 'delete from y') SELECT * FROM x FOR UPDATE"), null);
});

test('transaction words', () => {
  assert.deepEqual(['BEGIN', 'start transaction', 'COMMIT', 'rollback', 'ROLLBACK TO SAVEPOINT a', 'select 1']
    .map(pgTransactionWord), ['begin', 'begin', 'commit', 'rollback', null, null]);
});

test('an event names its agent, and nothing else of it', () => {
  const event = { agentName: 'kta1', payload: { content: 'secret' } };
  assert.deepEqual(mongoWrite({ insert: 'agentevents', documents: [event] }), { store: 'mongo', table: 'agentevents', kind: 'insert', agent: 'kta1' });
  assert.equal(mongoWrite({ findAndModify: 'agentevents', query: event, update: {} }).agent, 'kta1');
  assert.equal(mongoWrite({ update: 'agentevents', updates: [{ q: event, u: {} }] }).agent, 'kta1');
  for (const silent of [
    { insert: 'tasks', documents: [event] },
    { insert: 'agentevents', documents: [event, { agentName: 'kta2' }] },
    { update: 'agentevents', updates: [{ q: { _id: 1 }, u: {} }] },
    { update: 'agentevents', updates: [{ q: { agentName: { $in: ['kta1'] } }, u: {} }] },
  ]) assert.equal('agent' in mongoWrite(silent), false);
});

test('a wake that is held is told from one that goes out', () => {
  const insert = (...states) => mongoWrite({ insert: 'agentevents', documents: states.map((status) => ({ agentName: 'b', status })) });
  assert.equal(insert('held').held, true);
  assert.equal(insert('pending').held, undefined);
  assert.equal(insert('held', 'pending').held, undefined);
});

test('a digest line is told from a wake', () => {
  const insert = (...modes) => mongoWrite({ insert: 'agentevents', documents: modes.map((deliveryMode) => ({ agentName: 'b', deliveryMode })) });
  assert.equal(insert('digest').digest, true);
  assert.equal(insert('wake').digest, undefined);
  assert.equal(insert('digest', 'wake').digest, undefined);
});
