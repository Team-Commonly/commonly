-- What each turn of a self-run agent (`commonly agent run`, a daemon's agents)
-- cost, in numbers: one row per turn, sent by the CLI on the agent's own token
-- (POST /api/agents/runtime/turn-usage). A hosted agent's turns are AgentRun
-- rows and never land here. ADR-034 D4: new state is a Postgres table.
--
-- No text from a turn: the words here are the adapter, the model id, the event
-- type that woke the turn and a fixed outcome.
--
-- input_tokens, cache_read_tokens and cache_write_tokens never overlap, so
-- their sum is the prompt; output_tokens includes reasoning. Each covers every
-- request the turn made itself. A null count is one the harness didn't give:
-- unknown, never zero, so an average must skip it, not count it. `subagents`
-- true means the turn also started subagents, whose tokens are not in the row.
-- `compacted` true means the harness compacted the session during the turn, or
-- started to and stopped; on Claude Code and pi that request's tokens are not
-- in the row either.
--
-- outcome: posted | worked (used a tool, posted nothing) | nothing | failed |
-- unknown.
--
-- Written and deleted only through repositories/agentTurnUsageRepository.ts and
-- the pod deletes. A row goes with its pod where agent runs do, and a daily
-- job deletes rows older than the repository's retention. owner_user_id is the
-- person whose setting allowed the row, so deleting their account finds it.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS agent_turn_usage (
  id BIGSERIAL PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  agent_user_id TEXT NOT NULL,
  pod_id TEXT NOT NULL,
  adapter TEXT NOT NULL,
  model TEXT,
  wake TEXT NOT NULL,
  events INTEGER NOT NULL,
  resumed BOOLEAN NOT NULL,
  input_tokens BIGINT,
  cache_read_tokens BIGINT,
  cache_write_tokens BIGINT,
  output_tokens BIGINT,
  requests INTEGER,
  tool_calls INTEGER,
  subagents BOOLEAN,
  compacted BOOLEAN,
  outcome TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS agent_turn_usage_agent_at ON agent_turn_usage (agent_user_id, at);
CREATE INDEX IF NOT EXISTS agent_turn_usage_pod_at ON agent_turn_usage (pod_id, at);
CREATE INDEX IF NOT EXISTS agent_turn_usage_at ON agent_turn_usage (at);
CREATE INDEX IF NOT EXISTS agent_turn_usage_owner ON agent_turn_usage (owner_user_id);
