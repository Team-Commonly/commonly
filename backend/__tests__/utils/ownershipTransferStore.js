/**
 * F659: an in-memory Postgres with the handover table (migration 0042), for
 * suites that run the transfer service without a real database. It has the
 * installer ledger too (migration 0036): every install path writes it before
 * it installs, so a handover's Talk to fails without it. A suite mocks
 * config/db-pg with `{ pool }` and sets the pool from here; the repository
 * reads it on each call. `*.realPg.test.js` suites cover the same SQL on the
 * real planner.
 *
 * pg-mem answers a lookup from the first index on its column, even a partial
 * one whose predicate the query doesn't imply: with only the partial unique
 * index on target_key, a lookup of declined records found none. The
 * migration's plain target_key index comes first, so lookups read that one.
 */
const fs = require('fs');
const path = require('path');
const { newDb, DataType } = require('pg-mem');

const MIGRATION = path.join(__dirname, '../../config/migrations/0042_ownership_transfers.sql');

// How far the database's clock runs ahead of the app's (behind when
// negative), so a suite can set up the two clocks disagreeing. Reset it after.
let databaseClockAheadMs = 0;
const setDatabaseClockAhead = (ms) => { databaseClockAheadMs = ms; };
const INSTALLER_LEDGER = path.join(__dirname, '../../config/migrations/0036_agent_installers.sql');

const startOwnershipTransferStore = async () => {
  const db = newDb();
  // The accept's claim and every expiry read the database's clock at the row
  // (Postgres's clock_timestamp()), which pg-mem doesn't have.
  db.public.registerFunction({
    name: 'clock_timestamp',
    returns: DataType.timestamptz,
    implementation: () => new Date(Date.now() + databaseClockAheadMs),
    impure: true,
  });
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();
  // The migration adds a column to the pods mirror, which an earlier migration
  // makes; only the columns the handover writes are here.
  await pool.query('CREATE TABLE pods (id TEXT PRIMARY KEY, created_by TEXT, updated_at TIMESTAMPTZ)');
  await pool.query(fs.readFileSync(INSTALLER_LEDGER, 'utf8'));
  await pool.query(fs.readFileSync(MIGRATION, 'utf8'));
  return pool;
};

module.exports = { startOwnershipTransferStore, setDatabaseClockAhead };
