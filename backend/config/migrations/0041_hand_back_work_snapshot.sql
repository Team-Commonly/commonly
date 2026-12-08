-- F765, ADR-038 §8: the work a hand-back's agent was observed doing when it
-- handed back. When the result is filed and the agent's owner shares work
-- with the pod, the record is marked due (work_snapshot_due_by, 20 minutes
-- out, and the grant it was filed under). The agent's next work report under
-- that same grant fills work_snapshot and clears the mark; a report that
-- finds no repo only clears it. Nothing else writes it.
--
-- work_snapshot is {branch, headSha, mode, observedAt}, plus paths,
-- pathsTruncated and untrackedCount under `files`: never file contents, the
-- repo or anything else from the report. The source columns say which
-- installation row, at which install generation, and whose consent it was
-- taken under: the pod read shows it only while that row is still at that
-- generation (an uninstall moves it), the owner's Off deletes it, and so does
-- the consent giver's account deletion. work_snapshot_revision is that row's
-- consent revision when the wait was set (or the change that moved the
-- snapshot), so a consent change's cleanup touches only what came before it:
-- a delayed one never removes a wait or snapshot taken under a later consent.
-- Read only through repositories/handBackRepository.ts; only
-- GET /api/pods/:podId/hand-backs returns work_snapshot, and never the source
-- columns.
--
-- Self-contained, and a no-op where the columns already exist.
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot JSONB;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_due_by TIMESTAMPTZ;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_grant TEXT;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_installation TEXT;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_generation INTEGER;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_giver TEXT;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS work_snapshot_revision INTEGER;

-- A work report finds the records waiting on it by agent and pod.
CREATE INDEX IF NOT EXISTS hand_backs_work_snapshot_due
  ON hand_backs (author_agent_user_id, pod_id) WHERE work_snapshot_due_by IS NOT NULL;
-- Account deletion finds the snapshots taken under the person's consent.
CREATE INDEX IF NOT EXISTS hand_backs_work_snapshot_giver
  ON hand_backs (work_snapshot_giver) WHERE work_snapshot_giver IS NOT NULL;
