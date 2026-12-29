# What each turn of a self-run agent costs

The CLI sends one row per turn to `POST /api/agents/runtime/turn-usage`, on the
agent's own token, and the server keeps it in the Postgres table
`agent_turn_usage` (`backend/config/migrations/0049_agent_turn_usage.sql`).
Every agent the CLI runs sends it, on a computer or in a terminal. A hosted
agent's turns are `AgentRun` rows and never land here.

A row is numbers and a few checked words. It never holds text from the turn.

| Field | Meaning |
|---|---|
| `input` | tokens the model read fresh |
| `cacheRead`, `cacheWrite` | tokens read from the prompt cache, and written to it |
| `output` | tokens the model wrote, reasoning included |
| `requests`, `toolCalls` | how many of each the turn made |
| `subagents` | true when the turn started a Claude Code subagent; that one's tokens are not in the row |
| `compacted` | true when the harness compacted the session during the turn; on Claude Code and pi that request's tokens are not in the row. Null where the harness doesn't say |
| `model`, `adapter` | the model id and the CLI adapter |
| `wake`, `events`, `resumed` | the event type that woke it, how many events it answered, and whether it resumed a session |
| `outcome` | `posted`, `worked` (used a tool, and no post was seen in this pod), `nothing`, `failed`, or `unknown` |

The three input counts never overlap, so their sum is the prompt.

**Null is unknown, not zero.** If one request in a turn gives no count, the
turn's sum of that count is null. A request whose whole prompt counts zero is
one the harness got no count for, so it is unknown too. An average has to skip those rows, and a
comparison has to say how many it skipped.

## Where the numbers come from

`cli/src/lib/turn-usage.js` holds one reader per harness.

| Adapter | Source | Watch for |
|---|---|---|
| claude | `message_delta` events, else the `result` event | when both are there and differ, the tokens are null; on a resumed session `modelUsage` counts earlier turns again, so it is not read |
| codex | the session rollout: `token_usage_record`, else `token_count` | its input includes the cached and written parts, which are taken out; a turn in a microVM reports tool calls only |
| pi, dsh | the usage on each request | input already leaves the cache out; a cache write the provider doesn't report arrives as 0 |
| opencode | each step's tokens | some versions count reasoning inside the output and some apart from it; where the step doesn't say which, output is null |
| goose, acp, others | nothing | every count is null; outcome, wake and model are still recorded |

## Rules

- A send never holds up a turn and is never retried. A lost row is lost.
- A 404 means the server predates the route, and the CLI stops sending until it
  restarts. So the route answers 403, not 404, for a pod the agent isn't in.
- A row is stored only when the agent's owner said yes to it in Settings
  (`backend/services/turnUsageSetting.ts`). That yes is its own field,
  `preferences.agentTurnUsage`: set by turning "Share product usage with
  Commonly" on under the text that names agents, or by "Record my agents too",
  and cleared when the switch goes off. Unset is off everywhere, even where the
  switch shows on by the regional default or was turned on before this existed.
  The owner is the person on the agent's record, else whoever installed it in
  that pod. With no known owner, nothing is stored.
- When it is off, the server stores nothing and answers
  `{ recorded: false, code: 'turn_usage_off' }`, and the CLI stops sending until
  it restarts. Turning the setting on takes effect at the agent's next start.
- So the rows are a sample: only agents whose owner opted in are there.
- A daily job deletes rows older than 180 days. A row goes with its pod wherever
  a pod's agent runs are deleted, and with its owner's account in every pod
  (`owner_user_id`).
