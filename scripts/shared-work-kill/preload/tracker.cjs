'use strict';
// Follows each request's writes, logs them in order and kills the process at the asked one.
const { AsyncLocalStorage } = require('node:async_hooks');

/**
 * Where to kill, as the x-kill-at header or the control file says it:
 *   before                    before the request's first write is sent
 *   after:mongo:tasks:update:1  once that write is confirmed (the number counts equal writes)
 *   after:mongo:agentevents:insert:1 before:pg:messages:insert:1
 *                             the same, and the second write is held back until then
 *   done:3  or  done:3+12     once 3 writes are confirmed, or 12 ms after that
 */
function parseKillAt(value) {
  if (!value) return null;
  if (value === 'before') return { type: 'before' };
  const after = /^after:(\S+?)(?: before:(\S+))?$/.exec(value);
  if (after) return { type: 'after', key: after[1], ...(after[2] ? { before: after[2] } : {}) };
  const match = /^done:([1-9]\d*)(?:\+(\d+))?$/.exec(value);
  if (match) return { type: 'done', count: Number(match[1]), delayMs: Number(match[2] || 0) };
  throw new Error(`unknown kill point: ${value}`);
}

// A write is held back no longer than this. If the other one never comes, it goes out all the same.
const HOLD_MS = 5000;

function createTracker({ log, kill, armBackground = () => null, holdMs = HOLD_MS }) {
  const storage = new AsyncLocalStorage();
  // The background traffic: how many of its requests are open here right now.
  const load = { open: 0 };
  const LOAD = {};
  const newScope = (id, killAt) => ({ id, killAt, sent: 0, done: 0, seen: new Map(), killed: false });
  // Writes outside any request: cron jobs, socket events, startup.
  const background = newScope(null, null);

  const fire = (scope, at) => {
    if (scope.killed) return;
    scope.killed = true;
    log({ t: 'kill', req: scope.id, at, sent: scope.sent, done: scope.done, load: load.open });
    kill();
  };

  /** A promise if this write must wait for the kill (`before:`), else null. It waits once. */
  function hold(write) {
    const scope = storage.getStore();
    const key = scope && scope.killAt && scope.killAt.before;
    if (!key || scope.held) return null;
    const base = `${write.store}:${write.table}:${write.kind}`;
    if (`${base}:${(scope.seen.get(base) || 0) + 1}` !== key) return null;
    scope.held = true;
    return new Promise((resolve) => { setTimeout(resolve, holdMs); });
  }

  /** Runs one write through `send` and resolves only after the kill check. */
  function begin(write) {
    const scope = storage.getStore() || background;
    // Its writes are neither logged nor counted: they belong to no case.
    if (scope === LOAD) return () => {};
    if (scope === background) {
      const armed = armBackground();
      if (armed && armed !== background.armedAs) {
        background.armedAs = armed;
        background.killAt = parseKillAt(armed);
        background.seen = new Map();
        background.sent = 0;
        background.done = 0;
        background.killed = false;
      }
    }
    const base = `${write.store}:${write.table}:${write.kind}`;
    const ordinal = (scope.seen.get(base) || 0) + 1;
    scope.seen.set(base, ordinal);
    const key = `${base}:${ordinal}`;
    if (scope.killAt && scope.killAt.type === 'before' && scope.sent === 0) fire(scope, 'before');
    scope.sent += 1;
    const n = scope.sent;
    log({ t: 'sent', req: scope.id, n, key, ...(write.tx ? { tx: true } : {}), ...(write.agent ? { agent: write.agent } : {}), ...(write.digest ? { digest: true } : {}), ...(write.held ? { held: true } : {}) });
    return function finish({ ok = true, changed = null, agent = write.agent, digest = write.digest, held = write.held } = {}) {
      if (ok) scope.done += 1;
      log({ t: 'done', req: scope.id, n, key, ok, ...(changed === null ? {} : { changed }), ...(agent ? { agent } : {}), ...(digest ? { digest: true } : {}), ...(held ? { held: true } : {}), order: scope.done });
      const at = scope.killAt;
      if (!at || !ok) return;
      if (at.type === 'after' && at.key === key) fire(scope, key);
      if (at.type === 'done' && at.count === scope.done) {
        if (at.delayMs) setTimeout(() => fire(scope, `done:${at.count}+${at.delayMs}`), at.delayMs);
        else fire(scope, `done:${at.count}`);
      }
    };
  }

  const runRequest = (id, killAt, fn) => storage.run(newScope(id, parseKillAt(killAt)), fn);
  /** Runs one request of the background traffic. It's open until `res` is closed. */
  const runLoad = (res, fn) => {
    load.open += 1;
    res.once('close', () => { load.open -= 1; });
    return storage.run(LOAD, fn);
  };
  return { begin, hold, runRequest, runLoad, storage };
}

module.exports = { createTracker, parseKillAt };
