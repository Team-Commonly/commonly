'use strict';
// Puts the tracker (and, in a fault run, one planted fault) around the database drivers.
const { AsyncResource } = require('node:async_hooks');
const { mongoWrite, pgWrite, pgTransactionWord } = require('./writes.cjs');

const plain = (reply) => {
  if (!reply || typeof reply !== 'object') return {};
  return typeof reply.toObject === 'function' ? reply.toObject() : reply;
};
const mongoOutcome = (reply) => {
  const body = plain(reply);
  const failed = Array.isArray(body.writeErrors) && body.writeErrors.length > 0;
  const n = typeof body.n === 'number' ? body.n : body.lastErrorObject && body.lastErrorObject.n;
  return { ok: !failed, changed: typeof n === 'number' ? n : null };
};

function hookMongo(Connection, tracker, fault = {}) {
  const original = Connection.prototype.command;
  if (typeof original !== 'function') throw new Error('mongodb: Connection.command is missing');
  Connection.prototype.command = async function command(ns, cmd, ...rest) {
    const write = mongoWrite(cmd);
    let sent = cmd;
    const run = (changed = cmd) => { sent = changed; return original.call(this, ns, changed, ...rest); };
    if (!write) return fault.mongoRead ? fault.mongoRead(cmd, run) : run();
    const wait = tracker.hold(write);
    if (wait) await wait;
    const finish = tracker.begin(write);
    try {
      const reply = await (fault.mongoWrite ? fault.mongoWrite(cmd, run) : run());
      // A planted fault may have changed whom an event is for. The log says what was written.
      const { agent, digest, held } = sent === cmd ? write : mongoWrite(sent);
      finish({ ...mongoOutcome(reply), agent: agent || null, digest: Boolean(digest), held: Boolean(held) });
      return reply;
    } catch (error) {
      finish({ ok: false });
      throw error;
    }
  };
}

function hookPgClient(Client, tracker, fault = {}) {
  const original = Client.prototype.query;
  if (typeof original !== 'function') throw new Error('pg: Client.query is missing');
  Client.prototype.query = function query(config, values, callback) {
    const text = typeof config === 'string' ? config : config && config.text;
    const word = pgTransactionWord(text);
    const write = pgWrite(text);
    const wait = write && !(config && typeof config.submit === 'function') && tracker.hold(write);
    if (wait) {
      const later = wait.then(() => query.call(this, config, values, callback));
      return typeof values === 'function' || callback ? undefined : later;
    }
    const inTransaction = Boolean(this.killTestTransaction);
    if (word === 'begin') this.killTestTransaction = true;
    if (word === 'commit' || word === 'rollback') this.killTestTransaction = false;
    if (!write || (config && typeof config.submit === 'function')) return original.call(this, config, values, callback);

    const finish = tracker.begin({ ...write, tx: inTransaction });
    const done = typeof values === 'function' ? values : callback;
    const args = typeof values === 'function' ? undefined : values;
    if (fault.pgWrite && fault.pgWrite(write, text, args)) {
      // The planted fault swallows this write and answers as if it had been saved.
      const empty = { rows: [], rowCount: 1, command: write.kind.toUpperCase() };
      finish({ ok: true, changed: 1 });
      if (done) { process.nextTick(done, null, empty); return undefined; }
      return Promise.resolve(empty);
    }
    const settle = (error, result) => finish(error ? { ok: false } : { ok: true, changed: result && result.rowCount });
    if (done) {
      return original.call(this, config, args, (error, result) => {
        settle(error, result);
        done(error, result);
      });
    }
    return original.call(this, config, args).then(
      (result) => { settle(null, result); return result; },
      (error) => { settle(error); throw error; },
    );
  };
}

// A query that waits for a free connection is started by whichever request
// gives one back, so without this it would be counted for that request.
function hookPgPool(Pool) {
  const original = Pool.prototype.connect;
  if (typeof original !== 'function') throw new Error('pg-pool: Pool.connect is missing');
  Pool.prototype.connect = function connect(callback) {
    return original.call(this, typeof callback === 'function' ? AsyncResource.bind(callback) : callback);
  };
}

// The background traffic calls itself this (lib/load.mjs).
const LOAD_CLIENT = 'commonly-kill-test-load/1';

function hookHttp(Server, tracker, onRequest = () => {}) {
  const original = Server.prototype.emit;
  Server.prototype.emit = function emit(event, req, ...rest) {
    if (event === 'request' && req && req.headers && req.headers['user-agent'] === LOAD_CLIENT) {
      return tracker.runLoad(rest[0], () => original.call(this, event, req, ...rest));
    }
    const id = event === 'request' && req && req.headers && req.headers['x-kill-id'];
    if (!id) return original.call(this, event, req, ...rest);
    onRequest(req);
    return tracker.runRequest(String(id), req.headers['x-kill-at'], () => original.call(this, event, req, ...rest));
  };
}

module.exports = { hookMongo, hookPgClient, hookPgPool, hookHttp };
