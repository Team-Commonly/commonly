-- F840: what the connect page's one pasted line reports (`agent run --connect
-- <code>`): that it started, and why it stopped before first contact. Read and
-- written only through repositories/agentRunReportRepository.ts. ADR-034 D4:
-- new state is a Postgres table.
--
-- agent_connect_codes drops a code once it expires, is spent or is replaced,
-- so a report about a refused code had no agent to go with. agent_run_codes
-- remembers whose each code was: the code's sha256 (never the code), the
-- agent's User id and the person who minted it. It holds no key and trades
-- for nothing.
--
-- A report is one of the service's fixed stages and reasons, the platform and
-- Node's major version, with the time it arrived. A code keeps its newest 20.
-- Both tables are swept daily of rows older than 90 days, and account deletion
-- removes the person's rows. No foreign key: each table is swept by its own age.
--
-- Self-contained, and a no-op where the tables already exist.
CREATE TABLE IF NOT EXISTS agent_run_codes (
  code_hash TEXT PRIMARY KEY,
  agent_user_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- The daily sweep, and account deletion.
CREATE INDEX IF NOT EXISTS agent_run_codes_created ON agent_run_codes (created_at);
CREATE INDEX IF NOT EXISTS agent_run_codes_owner ON agent_run_codes (owner_user_id);

CREATE TABLE IF NOT EXISTS agent_run_reports (
  id BIGSERIAL PRIMARY KEY,
  code_hash TEXT NOT NULL,
  agent_user_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  reason TEXT,
  platform TEXT,
  node_major INTEGER,
  at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A code's reports by arrival, the page's read, and the daily sweep.
CREATE INDEX IF NOT EXISTS agent_run_reports_code ON agent_run_reports (code_hash, at, id);
CREATE INDEX IF NOT EXISTS agent_run_reports_owner ON agent_run_reports (owner_user_id, at DESC);
CREATE INDEX IF NOT EXISTS agent_run_reports_at ON agent_run_reports (at);
