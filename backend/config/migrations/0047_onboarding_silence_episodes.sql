-- ADR-034 step 2: the Postgres copy of OnboardingSilenceEpisode, the record
-- behind the "signed up, typed, got no reply" alert: one episode per
-- (user, pod) silence, open until something answers
-- (repositories/onboardingSilenceEpisodeRepository.ts). Mongo stays the
-- system of record until the model's mode reaches pg; in dual and pg-read
-- every write is copied here by the dual-store helper
-- (repositories/dualStore.ts).
--
-- id is the Mongo _id (hex). user_id is a hex ObjectId, pod_id the pod id as
-- the model holds it (a string), and first_message_id and
-- last_absorbed_message_id are PG messages ids held as text. event_snapshot is
-- the AgentEvent snapshot taken when the alert fired, as JSON. The numbers are
-- DOUBLE PRECISION, as a Mongo Number is. created_at and updated_at are the
-- model's timestamps. pg_version is the helper's per-document version: a copy
-- applies only above the stored one. username and pod_name are display
-- labels; no column holds a token or a secret.
--
-- A tombstone store: the synthetic-account purge deletes episodes, and each
-- delete leaves the row at the delete's version with pg_deleted set,
-- deleted_at stamped and every payload column NULL, so a late copy of a purged
-- episode is refused by the version guard. So every payload column is
-- nullable; the first CHECK keeps a live row's required fields set, and the
-- other two mirror the schema's enums (a NULL passes them). The partial index
-- on deleted_at serves a later prune of old tombstones.
--
-- The unique index mirrors Mongo's partial { userId, podId } WHERE status is
-- open: at most one open episode per (user, pod). A tombstone's status is
-- NULL, so it never holds the key. In mongo, dual and pg-read the lock is
-- Mongo's index (the insert is decided there), so this index only refuses a
-- copy that would make Postgres disagree with Mongo.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS onboarding_silence_episodes (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  username TEXT,
  pod_id TEXT,
  pod_name TEXT,
  first_message_id TEXT,
  first_typed_at TIMESTAMPTZ,
  account_age_minutes DOUBLE PRECISION,
  message_count DOUBLE PRECISION,
  last_absorbed_at TIMESTAMPTZ,
  last_absorbed_message_id TEXT,
  status TEXT,
  outcome TEXT,
  detected_at TIMESTAMPTZ,
  alert_sent_at TIMESTAMPTZ,
  collapsed_into_rollup BOOLEAN,
  event_snapshot JSONB,
  resolved_at TIMESTAMPTZ,
  resolution_lag_seconds DOUBLE PRECISION,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  pg_version INTEGER NOT NULL,
  pg_deleted BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ,
  CONSTRAINT onboarding_silence_episodes_live_fields CHECK (
    pg_deleted OR (
      user_id IS NOT NULL AND pod_id IS NOT NULL AND first_message_id IS NOT NULL
      AND first_typed_at IS NOT NULL AND account_age_minutes IS NOT NULL
      AND detected_at IS NOT NULL AND status IS NOT NULL
    )
  ),
  CONSTRAINT onboarding_silence_episodes_status CHECK (status IN ('open', 'resolved')),
  CONSTRAINT onboarding_silence_episodes_outcome CHECK (outcome IN ('answered', 'human-rescued'))
);

CREATE UNIQUE INDEX IF NOT EXISTS onboarding_silence_episodes_open
  ON onboarding_silence_episodes (user_id, pod_id) WHERE status = 'open';

CREATE INDEX IF NOT EXISTS onboarding_silence_episodes_deleted
  ON onboarding_silence_episodes (deleted_at) WHERE pg_deleted;
