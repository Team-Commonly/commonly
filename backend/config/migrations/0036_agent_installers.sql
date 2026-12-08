-- F722: the installer ledger. One row per agent identity and person who ever
-- installed it, written by every install path before its install write, and
-- never deleted: not on uninstall, not when a pod is deleted, not when the
-- person deletes their account. Read and written only through
-- repositories/agentInstallerRepository.ts. ADR-034 D4: new state is a
-- Postgres table.
--
-- An install row can't answer "who ever installed this agent": a pod delete
-- removes the pod's install rows, and a person bringing back an uninstalled
-- row overwrites installedBy. Account deletion deletes an agent's memory only
-- when this ledger can show the leaving person was its only installer, so it
-- has to cover the identity's whole life: agent_installers_since records when
-- the ledger started on this instance, and an identity from before then is
-- never cleared by it.
--
-- agent_name is lowercased, as install rows store it; instance_id is
-- 'default' when absent. user_id is whoever the install path names as the
-- installer, a person or not: any id other than the leaving person keeps the
-- memory.
--
-- Self-contained, and a no-op where the tables already exist.
CREATE TABLE IF NOT EXISTS agent_installers (
  agent_name TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  first_installed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (agent_name, instance_id, user_id)
);

CREATE INDEX IF NOT EXISTS agent_installers_user_idx ON agent_installers (user_id);

-- One row: the key keeps a second start marker out.
CREATE TABLE IF NOT EXISTS agent_installers_since (
  id SMALLINT PRIMARY KEY DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO agent_installers_since (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
