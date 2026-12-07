-- ADR-037 §3, overdue cards: when a plan or result card has waited past the
-- overdue time with no ruling, the sweep tells the requester and the reviewer
-- once and stamps the stage here: when (by compare-and-set on the empty stamp,
-- so it is told once) and who was told (person ids, for the history view).
-- Nullable, NULL on every older row and on a stage that was ruled in time.
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS plan_overdue_at TIMESTAMPTZ;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS plan_overdue_told JSONB;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS handback_overdue_at TIMESTAMPTZ;
ALTER TABLE hand_backs ADD COLUMN IF NOT EXISTS handback_overdue_told JSONB;
