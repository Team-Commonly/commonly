-- F850: records about a person end after 90 days and go with the account
-- (services/personRecordRetention.ts). Five Postgres copies had no delete
-- path, so their stores refused one outside mongo mode. This gives each the
-- tombstone shape the dual-store helper needs (repositories/dualStore.ts):
-- a delete leaves the row at its version with pg_deleted set and every payload
-- column NULL, so a late copy of a deleted record is refused.
--
-- So every payload column becomes nullable, and a CHECK keeps the required
-- fields of a live row set. Existing rows are live and already satisfy it.
-- Rerunning changes nothing.
ALTER TABLE audit_logs
  ALTER COLUMN action DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS pg_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_live_fields;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_live_fields
  CHECK (pg_deleted OR action IS NOT NULL);
CREATE INDEX IF NOT EXISTS audit_logs_deleted ON audit_logs (deleted_at) WHERE pg_deleted;

ALTER TABLE needs_you_emails
  ALTER COLUMN attention_item_id DROP NOT NULL,
  ALTER COLUMN recipient_user_id DROP NOT NULL,
  ALTER COLUMN click_token DROP NOT NULL,
  ALTER COLUMN status DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS pg_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE needs_you_emails DROP CONSTRAINT IF EXISTS needs_you_emails_live_fields;
ALTER TABLE needs_you_emails ADD CONSTRAINT needs_you_emails_live_fields
  CHECK (pg_deleted OR (attention_item_id IS NOT NULL AND recipient_user_id IS NOT NULL
    AND click_token IS NOT NULL AND status IS NOT NULL));
CREATE INDEX IF NOT EXISTS needs_you_emails_deleted ON needs_you_emails (deleted_at) WHERE pg_deleted;

ALTER TABLE needs_you_email_quotas
  ALTER COLUMN recipient_user_id DROP NOT NULL,
  ALTER COLUMN day DROP NOT NULL,
  ALTER COLUMN count DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS pg_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE needs_you_email_quotas DROP CONSTRAINT IF EXISTS needs_you_email_quotas_live_fields;
ALTER TABLE needs_you_email_quotas ADD CONSTRAINT needs_you_email_quotas_live_fields
  CHECK (pg_deleted OR (recipient_user_id IS NOT NULL AND day IS NOT NULL AND count IS NOT NULL));
CREATE INDEX IF NOT EXISTS needs_you_email_quotas_deleted
  ON needs_you_email_quotas (deleted_at) WHERE pg_deleted;

-- Its payload columns are already nullable.
ALTER TABLE waitlist_requests
  ADD COLUMN IF NOT EXISTS pg_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS waitlist_requests_deleted ON waitlist_requests (deleted_at) WHERE pg_deleted;

ALTER TABLE stalled_connect_episodes
  ALTER COLUMN installation_id DROP NOT NULL,
  ALTER COLUMN token_issued_at DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS pg_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE stalled_connect_episodes DROP CONSTRAINT IF EXISTS stalled_connect_episodes_live_fields;
ALTER TABLE stalled_connect_episodes ADD CONSTRAINT stalled_connect_episodes_live_fields
  CHECK (pg_deleted OR (installation_id IS NOT NULL AND token_issued_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS stalled_connect_episodes_deleted
  ON stalled_connect_episodes (deleted_at) WHERE pg_deleted;
