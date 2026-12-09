-- F722: every pod an agent identity was ever installed in. One row per
-- identity and pod, written by every install path beside its installer row
-- (agent_installers, 0036) before its install write, and never deleted: not
-- on uninstall, not when the pod is deleted, not when a person deletes their
-- account. Read and written only through
-- repositories/agentInstallerRepository.ts. ADR-034 D4: new state is a
-- Postgres table.
--
-- Account deletion deletes an agent's memory only when every pod the agent
-- ever worked in was the leaving person's alone. An install row can't say
-- where the agent has been: a pod delete removes the pod's install rows, and
-- the stale-row prune removes others. A pod on this list that's gone, and
-- that the deletion itself didn't delete, can't be checked, so the memory
-- stays. agent_install_pods_since records when this list started; an identity
-- from before then is never cleared by it.
--
-- agent_name is lowercased and instance_id is 'default' when absent, as in
-- agent_installers. pod_id is '' when an install path named no pod, which
-- reads as a pod that can't be checked.
--
-- Self-contained, and a no-op where the tables already exist.
CREATE TABLE IF NOT EXISTS agent_install_pods (
  agent_name TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  pod_id TEXT NOT NULL,
  first_installed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (agent_name, instance_id, pod_id)
);

-- One row: the key keeps a second start marker out.
CREATE TABLE IF NOT EXISTS agent_install_pods_since (
  id SMALLINT PRIMARY KEY DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO agent_install_pods_since (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
