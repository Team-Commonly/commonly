-- F849, ADR-018 D6.6: how often agents have woken one another in a pod since a
-- person last acted there, and how long the next ones wait. One row per pod,
-- made by its first such wake. ADR-034 D4: new state is a Postgres table.
--
-- pod is the whole pod's count and wait, pairs the same for each pair of
-- agents, and releases the held wakes a server is sending on right now. They
-- hold agents' names, event ids and times, no message text.
-- services/agentWakeLimit.ts has their shapes and decides on them;
-- services/agentWakeLimitStore.ts saves each decision. Read and written only
-- through repositories/agentWakeLimitRepository.ts.
--
-- rev moves on every write, and a decision is saved only over the row it was
-- made from. So two servers can't both let the last wake through.
--
-- since is when the counting began, null while nothing is counted. release_at
-- is when the oldest of releases began, null without one, so that another
-- server finds what a stopped one left halfway. line_due, line_at and told
-- belong to the one line a pod gets when its agents wait for a person: owed,
-- being posted since, posted.
--
-- The two agents are named only on a private chat between them. Nobody writes
-- there, so an owner's message to one of them elsewhere looks the chat up.
--
-- The minute's pass reads release_at and line_due without an index: there is
-- one row for each pod whose agents woke one another, and no more.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS agent_wake_limits (
  pod_id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL DEFAULT 1,
  since TIMESTAMPTZ,
  pod JSONB NOT NULL,
  pairs JSONB NOT NULL,
  releases JSONB NOT NULL,
  release_at TIMESTAMPTZ,
  line_due BOOLEAN NOT NULL DEFAULT false,
  line_at TIMESTAMPTZ,
  told BOOLEAN NOT NULL DEFAULT false,
  private_agent_1 TEXT,
  private_agent_2 TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS agent_wake_limits_private_1
  ON agent_wake_limits (private_agent_1) WHERE private_agent_1 IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_wake_limits_private_2
  ON agent_wake_limits (private_agent_2) WHERE private_agent_2 IS NOT NULL;
