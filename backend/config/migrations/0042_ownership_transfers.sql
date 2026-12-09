-- F659: a handover of an agent or a pod from one person to another. Read and
-- written only through repositories/ownershipTransferRepository.ts. ADR-034
-- D4: new state is a Postgres table.
--
-- id is a server-made 24-hex id, the same shape as the Mongo ids the rest of
-- the record names, so the Activity row and the routes keep one id format.
-- target_key is `agent:<name>:<instance>` or `pod:<id>`.
--
-- status: pending (waiting on the recipient), accepting (the recipient said
-- yes and the handover is being carried out), then accepted, declined,
-- cancelled or expired. An accepting record holds the target like a pending
-- one, so no second handover of that agent or pod starts until this one has
-- finished; if a step fails, the record stays accepting and the sweep finishes
-- it. updated_at is the accepting run's lease: a run takes an accepting record
-- only when no run holds it, that is accept_lease is empty or updated_at is
-- older than the lease. accept_lease names the run that
-- holds it, new on every claim: a run finishes, cancels or lets go of the
-- record only while it still names that run, so a run that outlived its lease
-- can't end or release the record for the run that took it over.
--
-- A run that fails lets go of its accepting record by clearing accept_lease,
-- so the next run takes it at once. accept_attempted_at is when a run last
-- took the record; the sweep takes the records attempted longest ago first, so
-- accepts that keep failing never crowd out one that would succeed.
--
-- accept_generation is new on every claim, from one sequence shared by every
-- record, so a later run always holds a higher one. The run stamps it on the
-- agent or pod it moves, raising only, and the move matches only its own: a
-- run that a later one took over can't move anything once that one stamped.
-- The Postgres mirror of a pod's creator keeps the generation of the write
-- that set it (pods.owner_generation), and an older one never overwrites it.
--
-- notice_shown_at is set once the recipient's Activity row is written. A
-- pending record without it after a few minutes is an offer nobody can see,
-- and the sweep ends it. notice_attempted_at is when the sweep last tried to
-- show it; the sweep takes the ones tried longest ago (or never) first, so
-- offers whose row can't be written or checked never keep the rest out.
--
-- Every state change is a compare-and-set on status, so a lost race returns
-- no row.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS ownership_transfers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  agent_name TEXT,
  instance_id TEXT,
  agent_user_id TEXT,
  pod_id TEXT,
  from_user_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  started_by TEXT,
  starter TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  notice_pod_id TEXT,
  notice_shown_at TIMESTAMPTZ,
  notice_attempted_at TIMESTAMPTZ,
  accept_lease TEXT,
  accept_generation BIGINT,
  accept_attempted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Every lookup by target (open, due, declined) reads this one; the partial
-- unique index below only enforces one open record per target.
CREATE INDEX IF NOT EXISTS ownership_transfers_target ON ownership_transfers (target_key);
CREATE UNIQUE INDEX IF NOT EXISTS ownership_transfers_open_target
  ON ownership_transfers (target_key) WHERE status IN ('pending', 'accepting');
CREATE INDEX IF NOT EXISTS ownership_transfers_to_status ON ownership_transfers (to_user_id, status);
CREATE INDEX IF NOT EXISTS ownership_transfers_from_status ON ownership_transfers (from_user_id, status);
CREATE INDEX IF NOT EXISTS ownership_transfers_started_by_status ON ownership_transfers (started_by, status);
CREATE INDEX IF NOT EXISTS ownership_transfers_status_expires ON ownership_transfers (status, expires_at);

CREATE SEQUENCE IF NOT EXISTS ownership_accept_generations;
ALTER TABLE pods ADD COLUMN IF NOT EXISTS owner_generation BIGINT;
