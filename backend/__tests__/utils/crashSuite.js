/**
 * For suites that stop the server halfway through a request: the tier's message store,
 * and a stop at one step of the real code.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { newDb } = require('pg-mem');
const { applyTable } = require('./schemaTable');

const REAL_PG = process.env.INTEGRATION_TEST === 'true';
const MIGRATIONS = path.join(__dirname, '../../config/migrations');

const inMemoryStore = async () => {
  const db = newDb();
  const pool = new (db.adapters.createPg().Pool)();
  for (const table of ['pods', 'pod_members', 'users', 'messages', 'thread_user_state', 'tool_calls']) {
    // eslint-disable-next-line no-await-in-loop
    await applyTable(pool, table);
  }
  // 0003 makes message_claims, and adds to tool_calls.
  for (const migration of [
    '0003_self_created_tables.sql', '0036_agent_installers.sql', '0044_agent_install_pods.sql',
    '0052_agent_wake_limits.sql', '0053_message_owed_wakes.sql',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(fs.readFileSync(path.join(MIGRATIONS, migration), 'utf8'));
  }
  const empty = db.backup();
  return { pool, clear: async () => empty.restore(), close: async () => undefined };
};

const realStore = async () => {
  /* eslint-disable global-require */
  const { createRealPgSchema } = require('./realPgSchema');
  const { runPgMigrations } = require('../../config/run-pg-migrations');
  /* eslint-enable global-require */
  const { pool, close } = await createRealPgSchema();
  try {
    await runPgMigrations(pool);
  } catch (error) {
    await close();
    throw error;
  }
  return {
    pool,
    close,
    clear: () => pool.query('TRUNCATE TABLE messages, pod_members, pods, users, agent_wake_limits RESTART IDENTITY CASCADE'),
  };
};

/** pg-mem on the shipped tables at Tier 0, migrated PostgreSQL at Tier 1. */
const openMessageStore = () => (REAL_PG ? realStore() : inMemoryStore());

/**
 * The server runs `action` and stops at the first call of this step, before the step
 * does anything, or with `done` as soon as it has. A stop is a step that never
 * returns, so nothing after it runs.
 */
const stopAt = async (target, method, isTheStep, action, { done = false } = {}) => {
  let reached;
  let timer;
  const stopped = new Promise((resolve, reject) => {
    reached = resolve;
    timer = setTimeout(() => reject(new Error(`${method} was never reached`)), 15000);
  });
  const real = target[method].bind(target);
  const spy = jest.spyOn(target, method).mockImplementation(async (...args) => {
    if (!isTheStep(...args)) return real(...args);
    if (done) await real(...args);
    reached();
    return new Promise(() => {});
  });
  // A request that waits for the rest never comes back.
  Promise.resolve(action()).catch(() => {});
  try {
    await stopped;
  } finally {
    clearTimeout(timer);
    spy.mockRestore();
  }
};

/**
 * One server for the suite. supertest makes one for each request and closes it with the
 * answer, which a request that was stopped never gets.
 */
const serve = async (app) => {
  const server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return server;
};
const stopServing = (server) => {
  if (!server) return;
  server.closeAllConnections();
  server.close();
};

module.exports = {
  REAL_PG, openMessageStore, serve, stopAt, stopServing,
};
