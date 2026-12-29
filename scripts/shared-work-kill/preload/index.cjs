'use strict';
// Loaded into the backend by the kill test only: node --require <this> dist/server.js
// Settings: KILL_TEST_LOG (a file for the write log), KILL_TEST_CONTROL (a file
// that may name a kill point for work outside requests), KILL_TEST_FAULT.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createTracker } = require('./tracker.cjs');
const hooks = require('./hooks.cjs');

const logPath = process.env.KILL_TEST_LOG;
if (!logPath) throw new Error('kill test: set KILL_TEST_LOG');
const fd = fs.openSync(logPath, 'a');
// Written synchronously, so the last line survives the SIGKILL that follows it.
const log = (line) => fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, ms: Date.now(), ...line })}\n`);
const kill = () => {
  process.kill(process.pid, 'SIGKILL');
  // Nothing more may run here while the signal is on its way.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};
const armBackground = () => {
  try { return fs.readFileSync(process.env.KILL_TEST_CONTROL || '', 'utf8').trim() || null; } catch { return null; }
};

const fault = process.env.KILL_TEST_FAULT
  ? require('./faults.cjs').createFault(process.env.KILL_TEST_FAULT, log)
  : {};
const tracker = createTracker({ log, kill: fault.noKill ? () => {} : kill, armBackground });
const fromServer = createRequire(path.resolve(process.argv[1]));
const pg = fromServer('pg');
const mongoRoot = path.dirname(fromServer.resolve('mongodb/package.json'));
hooks.hookMongo(require(path.join(mongoRoot, 'lib/cmap/connection.js')).Connection, tracker, fault);
hooks.hookPgClient(pg.Client, tracker, fault);
hooks.hookPgPool(Object.getPrototypeOf(pg.Pool.prototype).connect ? Object.getPrototypeOf(pg.Pool) : pg.Pool);
hooks.hookHttp(http.Server, tracker);
log({ t: 'ready', fault: process.env.KILL_TEST_FAULT || null });
