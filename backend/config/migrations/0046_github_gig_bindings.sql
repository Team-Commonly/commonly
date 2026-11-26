-- ADR-034 step 2: the Postgres copy of GithubGigBinding, an admin's explicit
-- opt-in for one GitHub App installation's repository to post its activity in
-- one pod (repositories/githubGigBindingRepository.ts). Mongo stays the system
-- of record until the model's mode reaches pg; in dual and pg-read every write
-- is copied here by the dual-store helper (repositories/dualStore.ts).
--
-- id is the Mongo _id (hex). installation_id is the App installation id, and
-- owner and repo the lowercased repository coordinates. pod_id and created_by
-- are hex ObjectIds (the bound pod, and the admin who first bound it).
-- created_at and updated_at are the model's timestamps. pg_version is the
-- helper's per-document version: a copy applies only above the stored one. No
-- column holds a token or a secret.
--
-- A tombstone store: an unbind leaves the row at the delete's version with
-- pg_deleted set, deleted_at stamped and every payload column NULL, so a late
-- copy of the old binding is refused by the version guard. So every payload
-- column is nullable, and the CHECK keeps a live row's key columns set. The
-- partial index on deleted_at serves a later prune of old tombstones.
--
-- The unique index mirrors Mongo's compound { installationId, owner, repo }.
-- It is plain: a tombstone's key columns are NULL, which Postgres never counts
-- as a duplicate, so a re-bind's new row (a new id) takes the same key at
-- once. In mongo, dual and pg-read the lock is Mongo's index (the upsert is
-- decided there), so this index only refuses a copy that would make Postgres
-- disagree with Mongo.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS github_gig_bindings (
  id TEXT PRIMARY KEY,
  installation_id TEXT,
  owner TEXT,
  repo TEXT,
  pod_id TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  pg_version INTEGER NOT NULL,
  pg_deleted BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ,
  CONSTRAINT github_gig_bindings_live_key CHECK (
    pg_deleted OR (installation_id IS NOT NULL AND owner IS NOT NULL AND repo IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS github_gig_bindings_key
  ON github_gig_bindings (installation_id, owner, repo);

CREATE INDEX IF NOT EXISTS github_gig_bindings_deleted
  ON github_gig_bindings (deleted_at) WHERE pg_deleted;
