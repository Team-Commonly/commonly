-- F856: a chat message and the wake it owes its pod's agents survive a crash
-- together. Read and written through repositories/messageOwedWakeRepository.ts;
-- models/pg/Message.ts writes the first row, in the message's own INSERT.
--
-- The wakes are Mongo events, so no transaction covers both. A message saves
-- what it owes beside itself, the sender wakes the agents, and then the row
-- goes. A row still here a minute later is sent again by the scheduler
-- (services/messageOwedWakes.ts). Each event carries the message's key, so an
-- agent that already has its wake isn't woken twice.
--
-- `how` is what the message itself can't say about its sending: whether an agent
-- posted it, and which wakes it must not cause. `tries` is counted, not time: a
-- server that was off for a weekend still sends what it owes. A deleted message
-- owes nothing.
--
-- system_line_keys lets the kernel write a system line once, however often the
-- write is tried ("Forge claimed TASK-12", one per claim). The line and its key
-- are one statement, and a second one for the same key saves neither.
--
-- Self-contained, and a no-op where the tables already exist.
CREATE TABLE IF NOT EXISTS message_owed_wakes (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  how JSONB NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  try_after TIMESTAMPTZ NOT NULL,
  owed_since TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- The scheduler's read each minute, earliest first.
CREATE INDEX IF NOT EXISTS message_owed_wakes_due ON message_owed_wakes (try_after);

CREATE TABLE IF NOT EXISTS system_line_keys (
  key TEXT PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE
);

-- So deleting messages doesn't read this whole table for each one.
CREATE INDEX IF NOT EXISTS system_line_keys_message ON system_line_keys (message_id);
