-- Refused sign-ins and file links, one row per account, target and hour with a
-- count (services/refusedAccessService.ts). ADR-034 D4: new state is a
-- Postgres table.
--
-- account_id is the account's User id, or '' for sign-ins to an email no
-- account has, which are only counted. target is '' for a sign-in, and for a
-- file link the file's id, or '' when there is no such file. There is no
-- column for an address, a browser, an email or anything typed, on purpose.
--
-- Rows go after 90 days and with the account (services/personRecordRetention.ts).
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS refused_access (
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sign_in', 'file_link')),
  target TEXT NOT NULL DEFAULT '',
  hour TIMESTAMPTZ NOT NULL,
  refusals INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_id, kind, target, hour)
);

-- The daily sweep, and the day's count per account.
CREATE INDEX IF NOT EXISTS refused_access_hour ON refused_access (hour);
