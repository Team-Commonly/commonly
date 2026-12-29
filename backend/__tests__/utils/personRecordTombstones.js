const fs = require('fs');
const path = require('path');

const SQL = fs.readFileSync(path.join(__dirname, '../../config/migrations/0051_person_record_tombstones.sql'), 'utf8');

// 0051 changes five tables. A suite that builds one of them applies only that
// table's statements, as they ship.
const tombstoneSqlFor = (table) => {
  const mine = SQL.replace(/^\s*--.*$/gm, '').split(';')
    .filter((statement) => new RegExp(`\\b(TABLE|ON) ${table}\\b`).test(statement));
  if (!mine.length) throw new Error(`0051 has no statement for ${table}`);
  return `${mine.join(';')};`;
};

// The Postgres-only tables an account's deletion clears, for a pg-mem suite.
// The shipped 0012 to 0014 and 0052, and the two tables from 0001 reduced to what the
// deletion touches; personRecordRetention.realPg.test.js runs the real ones.
const createPersonRecordTables = async (pool) => {
  for (const file of ['0012_mention_email.sql', '0013_email_sends.sql', '0014_pod_read_point.sql', '0052_refused_access.sql']) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(fs.readFileSync(path.join(__dirname, '../../config/migrations', file), 'utf8'));
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS thread_user_state (thread_root_id INTEGER, user_id VARCHAR(255), pod_id VARCHAR(255));
    CREATE TABLE IF NOT EXISTS tool_calls (
      call_id VARCHAR(255) PRIMARY KEY, credential_owner_id VARCHAR(255), on_behalf_of_user_id VARCHAR(255),
      vendor_error VARCHAR(200), provider_repo TEXT, provider_ref TEXT,
      grant_id TEXT, agent_user_id TEXT, tool TEXT, args_digest TEXT, outcome TEXT
    )
  `);
};

module.exports = { tombstoneSqlFor, createPersonRecordTables };
