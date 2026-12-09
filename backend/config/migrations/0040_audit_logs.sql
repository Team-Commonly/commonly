-- ADR-034 step 2: the Postgres copy of AuditLog, the append-only record of
-- security-relevant actions (repositories/auditLogRepository.ts): an attachment
-- token mint, a connect-code redemption, a pod's visibility, join policy, run
-- cap or name changing, an admin's pod change, an owned registry entry's
-- change. Mongo stays the system of record until the model's mode reaches pg;
-- in dual and pg-read every write is copied here by the dual-store helper
-- (repositories/dualStore.ts). The model is insert-only: each action is one
-- row, written once, and nothing in the backend reads, updates or deletes one.
--
-- id is the Mongo _id (an ObjectId's hex string). action is the free-form
-- action name, the one field the schema requires. file_name, target and detail
-- are free-form text; user_id is the acting User's id (hex); ip and user_agent
-- are what the request carried. Each of those is null when the action has
-- none, as in Mongo, where the schema defaults them to null. created_at is the
-- write time; the model has no updatedAt. The row holds what the Mongo document
-- holds, ip and user agent included, and is kept as long as it is.
-- pg_version is the helper's per-document version: a copy applies only above
-- the stored one.
--
-- The two indexes mirror Mongo's on action and on createdAt.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  file_name TEXT,
  target TEXT,
  detail TEXT,
  user_id TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ,
  pg_version INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_logs_action ON audit_logs (action);

CREATE INDEX IF NOT EXISTS audit_logs_created_at ON audit_logs (created_at);
