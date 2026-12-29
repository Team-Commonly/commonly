-- A request an agent on its owner's login refused, waiting for the owner to
-- ask it themselves (services/ownerAskService.ts). Read and written only
-- through repositories/ownerAskRepository.ts. ADR-034 D4: new state is a
-- Postgres table.
--
-- id is a server-made 24-hex id, the same shape as the Mongo ids the row names.
-- source_id is a message id, an approval id, or a task's `TASK-n` in this pod.
-- The row points at the request and never copies its words: they are read when
-- the owner opens the draft, so an edit or a deletion counts.
--
-- status: open, then sent once the owner's own message asked for it. A task the
-- agent refuses again after that is open again. Nothing expires an open row and
-- nothing chases it.
--
-- created_at moves when the owner is told about the row again, so the hour below
-- counts from the last time.
--
-- notice_key is `pod:agent:asker` while this row is the one the owner was told
-- about in the last hour, else null. It is unique, so two refusals at the same
-- moment tell them once, whichever server each reached.
--
-- Self-contained, and a no-op where the table already exists.
CREATE TABLE IF NOT EXISTS owner_asks (
  id TEXT PRIMARY KEY,
  pod_id TEXT NOT NULL,
  agent_user_id TEXT NOT NULL,
  agent_key TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  asker_user_id TEXT NOT NULL,
  asker_is_agent BOOLEAN NOT NULL,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  thread_root_id TEXT,
  line_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  sent_message_id TEXT,
  sent_at TIMESTAMPTZ,
  notice_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- An owner's asks in a pod, newest first, and every row of a pod being deleted.
CREATE INDEX IF NOT EXISTS owner_asks_pod ON owner_asks (pod_id, owner_user_id, created_at);
-- Account deletion finds the rows a person is on, on either side.
CREATE INDEX IF NOT EXISTS owner_asks_owner ON owner_asks (owner_user_id);
CREATE INDEX IF NOT EXISTS owner_asks_asker ON owner_asks (asker_user_id);
-- Also finds an agent's rows, for when it leaves a pod or is deleted.
-- pod_id is in the key because a task id is unique only in its pod, and one agent can sit in several.
CREATE UNIQUE INDEX IF NOT EXISTS owner_asks_source ON owner_asks (agent_user_id, pod_id, source_type, source_id);
CREATE UNIQUE INDEX IF NOT EXISTS owner_asks_notice ON owner_asks (notice_key);
