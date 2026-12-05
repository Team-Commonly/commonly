-- F693: the code the "Add a computer" line carries (`daemon setup --code`), so
-- setup can say how far it got before it has signed in. Read and written only
-- through repositories/daemonSetupCodeRepository.ts. ADR-034 D4: new state is
-- a Postgres table.
--
-- The page mints a code for the signed-in person (user_id is their Mongo id),
-- and reuses it for a day. The CLI reports against it with no sign-in, fixed
-- stages and reasons only, one row each in daemon_setup_reports. The service
-- keeps a code's newest 20 reports and ignores a code more than a week old.
-- A mint sweeps codes and reports past the week; there is no TTL in Postgres.
--
-- No foreign key from reports to codes: a report is written only after its
-- code is read as live, and the sweep removes both tables by age.
--
-- Self-contained, and a no-op where the tables already exist.
CREATE TABLE IF NOT EXISTS daemon_setup_codes (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A person's newest code (the reuse read), and the week sweep.
CREATE INDEX IF NOT EXISTS daemon_setup_codes_user_created ON daemon_setup_codes (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS daemon_setup_codes_created ON daemon_setup_codes (created_at);

CREATE TABLE IF NOT EXISTS daemon_setup_reports (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  stage TEXT NOT NULL,
  reason TEXT,
  platform TEXT,
  node_major INTEGER,
  at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A code's reports in the order they arrived, and the week sweep.
CREATE INDEX IF NOT EXISTS daemon_setup_reports_code ON daemon_setup_reports (code, id);
CREATE INDEX IF NOT EXISTS daemon_setup_reports_at ON daemon_setup_reports (at);
