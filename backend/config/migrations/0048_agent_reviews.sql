-- F788: an agent's review date, as its owner set it on the agent's page
-- (GET/PUT /api/agent-card/:agentName/:instanceId). One row per agent
-- identity, keyed by the agent's User id, so the date survives an uninstall
-- and a reinstall: the User row stays (ADR-001 principle 8). ADR-034 D4: new
-- state is a Postgres table.
--
-- review_by is the date the owner means to look at the agent's access again,
-- or null once they clear it. set_by is the person who set it; set_at when.
-- The page reads it as due when the date has passed, or when set_by is no
-- longer the agent's owner (a handover, or a deleted account). Only the owner
-- writes it; every viewer who can see the agent's page reads it.
--
-- Read and written only through repositories/agentReviewRepository.ts.
-- Account deletion nulls set_by on every row the person set (clearSetBy); the
-- date stays, and reads as due because nobody owns the setting any more.
--
-- revision moves on every write. The owner check reads Mongo and the write
-- lands here, so a save writes only over the revision it read before that
-- check (or inserts only where no row was): a save that stalled while the
-- agent changed hands can't overwrite what the next owner saved.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS agent_reviews (
  agent_user_id TEXT PRIMARY KEY,
  review_by DATE,
  set_by TEXT,
  set_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revision INTEGER NOT NULL DEFAULT 0
);

-- Account deletion finds the rows the person set.
CREATE INDEX IF NOT EXISTS agent_reviews_set_by ON agent_reviews (set_by) WHERE set_by IS NOT NULL;
