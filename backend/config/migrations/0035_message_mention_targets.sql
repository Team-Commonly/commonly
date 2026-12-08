-- F740: the agent each @handle in a message reached when it was sent, as
-- [{ handle, agentName, instanceId, label }]. A handle's owner can change
-- later (a same-named agent joins, an agent leaves), and a chip that resolved
-- the handle again at render time then named an agent the message never
-- reached. The mention path writes it once, after the message is stored.
-- Nullable, NULL on every older row and on a message that reached no agent:
-- those chips still resolve the handle in the pod as it is now.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS mention_targets JSONB;
