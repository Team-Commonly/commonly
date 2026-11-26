-- ADR-034 step 2: the Postgres copy of GithubGigDelivery, the permanent replay
-- receipt of one GitHub webhook delivery to a bound pod
-- (repositories/githubGigDeliveryRepository.ts). Mongo stays the system of
-- record until the model's mode reaches pg; in dual and pg-read every write is
-- copied here by the dual-store helper (repositories/dualStore.ts).
--
-- id is the Mongo _id (hex). delivery_id is GitHub's X-GitHub-Delivery header.
-- body_hash is the sha256 hex of the signed raw body; it is NULL for a receipt
-- written before body hashing. created_at is the model's createdAt (it has no
-- updatedAt). pg_version is the helper's per-document version: a copy applies
-- only above the stored one. No column holds the payload or a secret.
--
-- A tombstone store: when processing fails the route releases the receipt,
-- and the release leaves the row at the delete's version with pg_deleted set,
-- deleted_at stamped and every payload column NULL, so a late copy of the
-- released receipt is refused by the version guard. So every payload column is
-- nullable, and the CHECK keeps a live row's delivery_id set. The partial
-- index on deleted_at serves a later prune of old tombstones.
--
-- The two unique indexes mirror Mongo's: deliveryId is unique, and bodyHash is
-- unique among receipts that have one (Mongo's partialFilterExpression
-- { bodyHash: { $type: 'string' } } becomes WHERE body_hash IS NOT NULL). A
-- tombstone's keys are NULL, which Postgres never counts as a duplicate, so a
-- redelivery's new row takes the same keys at once. In mongo, dual and pg-read
-- the lock is Mongo's index: a duplicate is refused there before any copy, so
-- these indexes only refuse a copy that would make Postgres disagree with
-- Mongo. Mongo has no TTL index: a receipt never expires (manual redelivery has
-- no time limit), so neither does a row.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS github_gig_deliveries (
  id TEXT PRIMARY KEY,
  delivery_id TEXT,
  body_hash TEXT,
  created_at TIMESTAMPTZ,
  pg_version INTEGER NOT NULL,
  pg_deleted BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ,
  CONSTRAINT github_gig_deliveries_live_delivery_id CHECK (pg_deleted OR delivery_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS github_gig_deliveries_delivery_id
  ON github_gig_deliveries (delivery_id);

CREATE UNIQUE INDEX IF NOT EXISTS github_gig_deliveries_body_hash
  ON github_gig_deliveries (body_hash) WHERE body_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS github_gig_deliveries_deleted
  ON github_gig_deliveries (deleted_at) WHERE pg_deleted;
