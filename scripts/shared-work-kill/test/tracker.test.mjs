import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import trackerModule from '../preload/tracker.cjs';
import hooks from '../preload/hooks.cjs';
import { Server, startStack } from '../lib/stack.mjs';

const { createTracker, parseKillAt } = trackerModule;
const TASK = { store: 'mongo', table: 'tasks', kind: 'update' };
const EVENT = { store: 'mongo', table: 'agentevents', kind: 'insert' };

function setup(extra = {}) {
  const lines = [];
  const state = { kills: 0 };
  const tracker = createTracker({ log: (l) => lines.push(l), kill: () => { state.kills += 1; }, ...extra });
  return { lines, state, tracker, killsAt: () => lines.filter((l) => l.t === 'kill').map((l) => `${l.req}@${l.at}`) };
}
const write = async (tracker, what, outcome) => { const finish = tracker.begin(what); await sleep(1); finish(outcome); };

test('kill points are read strictly', () => {
  assert.deepEqual(parseKillAt('done:3+12'), { type: 'done', count: 3, delayMs: 12 });
  assert.equal(parseKillAt(undefined), null);
  assert.deepEqual(parseKillAt('after:mongo:a:insert:1'), { type: 'after', key: 'mongo:a:insert:1' });
  assert.deepEqual(parseKillAt('after:mongo:a:insert:1 before:pg:b:insert:1'), { type: 'after', key: 'mongo:a:insert:1', before: 'pg:b:insert:1' });
  assert.throws(() => parseKillAt('after:'));
  assert.throws(() => parseKillAt('done:0'));
  assert.throws(() => parseKillAt('soon'));
});

test('kills right after the named write, once it is confirmed', async () => {
  const { tracker, lines, killsAt } = setup();
  await tracker.runRequest('r1', 'after:mongo:tasks:update:2', async () => {
    await write(tracker, TASK);
    await write(tracker, EVENT);
    await write(tracker, TASK);
  });
  assert.deepEqual(killsAt(), ['r1@mongo:tasks:update:2']);
  assert.equal(lines[lines.length - 2].t, 'done');
});

test('kills before the first write is sent', async () => {
  const { tracker, lines } = setup();
  await tracker.runRequest('r1', 'before', () => write(tracker, TASK));
  assert.equal(lines[0].t, 'kill');
  assert.equal(lines[0].sent, 0);
});

test('a write that was refused does not count as confirmed', async () => {
  const { tracker, state } = setup();
  await tracker.runRequest('r1', 'after:mongo:tasks:update:1', () => write(tracker, TASK, { ok: false }));
  await tracker.runRequest('r2', 'done:1', () => write(tracker, TASK, { ok: false }));
  assert.equal(state.kills, 0);
});

test('work that goes on after the answer still belongs to its request', async () => {
  const { tracker, killsAt } = setup();
  let later;
  tracker.runRequest('r1', 'after:mongo:agentevents:insert:1', () => { later = sleep(5).then(() => write(tracker, EVENT)); });
  await write(tracker, EVENT);
  assert.deepEqual(killsAt(), []);
  await later;
  assert.deepEqual(killsAt(), ['r1@mongo:agentevents:insert:1']);
});

test('a delayed kill comes after its count, and only once', async () => {
  const { tracker, state } = setup();
  await tracker.runRequest('r1', 'done:1+20', async () => { await write(tracker, TASK); await write(tracker, TASK); });
  assert.equal(state.kills, 0);
  await sleep(40);
  assert.equal(state.kills, 1);
});

test('the write named by "before" waits for the kill, in either database', async () => {
  class Client { query(text, values, cb) { if (cb) { setImmediate(cb, null, { rowCount: 1 }); return undefined; } return Promise.resolve({ rowCount: 1 }); } }
  class Connection { async command() { return { ok: 1, n: 1 }; } }
  const { tracker, lines } = setup({ holdMs: 60 });
  hooks.hookPgClient(Client, tracker);
  hooks.hookMongo(Connection, tracker);
  const [pg, mongo] = [new Client(), new Connection()];
  const line = 'INSERT INTO messages VALUES (1)';
  const wake = { insert: 'agentevents', documents: [{ agentName: 'b' }] };
  const order = (req) => lines.filter((l) => l.req === req).map((l) => (l.t === 'kill' ? 'kill' : `${l.t} ${l.key}`));
  const [first, second] = ['pg:messages:insert:1', 'mongo:agentevents:insert:1'];
  const expected = ['sent ' + second, 'done ' + second, 'kill', 'sent ' + first, 'done ' + first];
  await tracker.runRequest('promise', `after:${second} before:${first}`, () => Promise.all([pg.query(line), mongo.command('db', wake)]));
  assert.deepEqual(order('promise'), expected);
  await tracker.runRequest('callback', `after:${second} before:${first}`, () => Promise.all([
    new Promise((resolve) => { assert.equal(pg.query(line, [], resolve), undefined); }), mongo.command('db', wake)]));
  assert.deepEqual(order('callback'), expected);
  await tracker.runRequest('mongo', `after:${first} before:${second}`, () => Promise.all([mongo.command('db', wake), pg.query(line)]));
  assert.deepEqual(order('mongo'), ['sent ' + first, 'done ' + first, 'kill', 'sent ' + second, 'done ' + second]);
  // Without the other write it goes out after its time, and only the first of its kind waits.
  let waited = 0;
  const { hold } = tracker;
  tracker.hold = (one) => { const wait = hold(one); if (wait) waited += 1; return wait; };
  await tracker.runRequest('alone', `after:mongo:tasks:update:1 before:${first}`, async () => { await pg.query(line); await pg.query(line); });
  assert.equal(waited, 1);
  assert.deepEqual(order('alone'), ['sent ' + first, 'done ' + first, 'sent pg:messages:insert:2', 'done pg:messages:insert:2']);
});

test('work outside requests is armed by the control file', async () => {
  let armed = null;
  const { tracker, killsAt } = setup({ armBackground: () => armed });
  await write(tracker, EVENT);
  armed = 'after:mongo:agentevents:insert:1';
  await write(tracker, EVENT);
  assert.deepEqual(killsAt(), ['null@mongo:agentevents:insert:1']);
});

test('MongoDB hook: confirms before the caller sees the answer, and passes reads through', async () => {
  const { tracker, lines } = setup();
  class Connection { async command(ns, cmd) { return cmd.find ? { cursor: {} } : { n: 1, ok: 1 }; } }
  hooks.hookMongo(Connection, tracker);
  const connection = new Connection();
  await tracker.runRequest('r1', undefined, async () => {
    await connection.command('db.$cmd', { find: 'tasks' });
    await connection.command('db.$cmd', { update: 'tasks' });
    lines.push({ t: 'caller' });
  });
  assert.deepEqual(lines.map((l) => l.t), ['sent', 'done', 'caller']);
  assert.equal(lines[1].changed, 1);
});

test('MongoDB hook: under a planted fault the log says whom an event was really saved for', async () => {
  const { tracker, lines } = setup();
  class Connection { async command() { return { n: 1, ok: 1 }; } }
  const event = (agentName, deliveryMode) => ({ insert: 'agentevents', documents: [{ agentName, deliveryMode }] });
  hooks.hookMongo(Connection, tracker, { mongoWrite: (cmd, run) => run(cmd.documents[0].agentName === 'b' ? event('nobody', 'wake') : cmd) });
  const connection = new Connection();
  await connection.command('db.$cmd', event('b', 'digest'));
  await connection.command('db.$cmd', event('c', 'digest'));
  assert.deepEqual(lines.filter((l) => l.t === 'done').map((l) => [l.agent, l.digest]), [['nobody', undefined], ['c', true]]);
});

test('the wakes a setup saved: confirmed, for an agent, and no digest line', async () => {
  const server = new Server({ dir: '/nowhere' });
  const line = (extra) => ({ t: 'done', req: 's', ok: true, key: 'mongo:agentevents:insert:1', agent: 'b', ...extra });
  server.quiet = async () => [line(), line({ agent: 'c' }), line({ digest: true }), line({ ok: false }), line({ t: 'sent' }), line({ key: 'mongo:agentevents:update:1' })];
  assert.deepEqual(await server.wakesSaved('s'), ['b', 'c']);
});

test('MongoDB hook: a duplicate-key answer is not a confirmed write', async () => {
  const { tracker, lines } = setup();
  class Connection { async command() { return { n: 0, ok: 1, writeErrors: [{ code: 11000 }] }; } }
  hooks.hookMongo(Connection, tracker);
  await new Connection().command('db.$cmd', { insert: 'tasks' });
  assert.equal(lines[1].ok, false);
});

test('MongoDB hook: a command that fails is passed on as it is, and is no confirmed write', async () => {
  const { tracker, lines, state } = setup();
  const error = new Error('connection lost');
  class Connection { async command() { throw error; } }
  hooks.hookMongo(Connection, tracker);
  const call = tracker.runRequest('r1', 'after:mongo:tasks:update:1', () => new Connection().command('db.$cmd', { update: 'tasks' }));
  await assert.rejects(call, (thrown) => thrown === error);
  assert.deepEqual(lines.map((l) => [l.t, l.ok]), [['sent', undefined], ['done', false]]);
  assert.equal(state.kills, 0);
});

test('a start that fails leaves no server behind', async (t) => {
  const error = new Error('web was never ready');
  const stopped = [];
  t.mock.method(Server.prototype, 'start', async function start() { if (this.name === 'web') throw error; });
  t.mock.method(Server.prototype, 'stop', async function stop() { stopped.push(this.name); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-test-'));
  t.after(() => fs.rmdirSync(dir));
  await assert.rejects(startStack({ dir, env: {} }), (thrown) => thrown === error);
  assert.deepEqual(stopped, ['jobs', 'web']);
});

test('the log says which event is held', async () => {
  const { tracker, lines } = setup();
  class Connection { async command() { return { ok: 1, n: 1 }; } }
  hooks.hookMongo(Connection, tracker);
  const insert = (status) => new Connection().command('db', { insert: 'agentevents', documents: [{ agentName: 'b', status }] });
  await tracker.runRequest('r', undefined, async () => { await insert('held'); await insert('pending'); });
  assert.deepEqual(lines.map((l) => [l.t, l.held]), [['sent', true], ['done', true], ['sent', undefined], ['done', undefined]]);
});

test('Postgres hook: callback and promise forms, transactions, errors', async () => {
  const { tracker, lines } = setup();
  class Client {
    query(text, values, cb) {
      const callback = typeof values === 'function' ? values : cb;
      const bad = text.includes('bad');
      if (callback) { setImmediate(callback, bad ? new Error('x') : null, { rowCount: 2 }); return undefined; }
      return bad ? Promise.reject(new Error('x')) : Promise.resolve({ rowCount: 2 });
    }
  }
  hooks.hookPgClient(Client, tracker);
  const client = new Client();
  assert.equal((await client.query('UPDATE pods SET a = 1')).rowCount, 2);
  await new Promise((resolve) => { client.query('UPDATE pods SET a = $1', [1], resolve); });
  await new Promise((resolve) => { client.query('UPDATE pods SET a = 1', resolve); });
  await assert.rejects(client.query('UPDATE bad SET a = 1'));
  await client.query('BEGIN');
  await client.query('INSERT INTO t VALUES (1)');
  await client.query('COMMIT');
  await client.query('SELECT 1');
  const done = lines.filter((l) => l.t === 'done');
  assert.deepEqual(done.map((l) => `${l.key} ${l.ok}`), ['pg:pods:update:1 true', 'pg:pods:update:2 true',
    'pg:pods:update:3 true', 'pg:bad:update:1 false', 'pg:t:insert:1 true', 'pg:-:commit:1 true']);
  assert.deepEqual(lines.filter((l) => l.t === 'sent' && l.tx).map((l) => l.key), ['pg:t:insert:1', 'pg:-:commit:1']);
});

test('pool hook: a query that waited in the queue is counted for its own request', async () => {
  const { tracker, lines } = setup();
  // One connection, handed on by whoever releases it, as pg-pool does.
  class Pool {
    constructor() { this.waiting = []; this.busy = false; }
    connect(cb) { if (this.busy) this.waiting.push(cb); else { this.busy = true; setImmediate(cb); } }
    release() { const next = this.waiting.shift(); if (next) next(); else this.busy = false; }
  }
  hooks.hookPgPool(Pool);
  const pool = new Pool();
  const query = () => new Promise((resolve) => {
    pool.connect(async () => { await write(tracker, EVENT); pool.release(); resolve(); });
  });
  await Promise.all(['a', 'b', 'c'].map((id) => tracker.runRequest(id, undefined, query)));
  assert.deepEqual(lines.filter((l) => l.t === 'done').map((l) => l.req), ['a', 'b', 'c']);
});

test('HTTP hook: takes the request id and the kill point from the headers', async () => {
  const { tracker, killsAt, lines } = setup();
  class Server extends EventEmitter {}
  hooks.hookHttp(Server, tracker);
  const server = new Server();
  server.on('request', () => tracker.begin(TASK)());
  server.emit('request', { headers: { 'x-kill-id': 'r9', 'x-kill-at': 'done:1' } });
  server.emit('request', { headers: {} });
  assert.deepEqual(killsAt(), ['r9@done:1']);
  assert.equal(lines[lines.length - 1].req, null);
});

test('HTTP hook: the load is counted while open, and its writes belong to no case', async () => {
  const { tracker, lines } = setup();
  class Server extends EventEmitter {}
  hooks.hookHttp(Server, tracker);
  const server = new Server();
  server.on('request', () => tracker.begin(TASK)());
  const open = [1, 2, 3].map(() => new EventEmitter());
  for (const res of open) server.emit('request', { headers: { 'user-agent': 'commonly-kill-test-load/1' } }, res);
  assert.equal(lines.length, 0);
  open[0].emit('close');
  server.emit('request', { headers: { 'x-kill-id': 'r1', 'x-kill-at': 'done:1' } }, new EventEmitter());
  assert.equal(lines.find((l) => l.t === 'kill').load, 2);
});
