-- F658: each brokered call records the person the agent acted for, when a
-- person started the run: the author of the message a Commonly-hosted run
-- claimed and is answering. The server derives it from the run; no request
-- field can set it. Null on rows written before this column, on runs no
-- person started (a heartbeat, a schedule, another agent), and on calls from
-- agents running outside Commonly, whose waking event the server can't yet
-- tie to a call.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS on_behalf_of_user_id VARCHAR(255);
