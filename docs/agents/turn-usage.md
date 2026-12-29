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
| `compacted` | true when the harness compacted the session during the turn, or started to and stopped; on Claude Code and pi that request's tokens are not in the row. Null where the harness doesn't say |
| `model`, `adapter` | the model id and the CLI adapter |
| `wake`, `events`, `resumed` | the event type that woke it, how many events the turn was given (a failed turn counts them too), and whether it ran in the session it asked to resume. A turn that asked to resume and failed before the harness said is marked as resuming |
| `outcome` | `posted`, `worked` (used a tool, and no post was seen in this pod), `nothing`, `failed`, or `unknown` |

The three input counts never overlap, so their sum is the prompt.

A turn whose agent was asked again about newer messages before its reply went
out (`docs/cli/pod-history-catch-up.md`) sends two rows. The second run's `wake`
is `reply.recheck`. When both runs worked, both rows say `posted` if a post went
out. If none did, each row goes by its own run's tools, so one can say `worked`
and the other `nothing`. A second run that failed says `failed` on its own row, or
`posted` when it had already posted with a tool, while the first row says what
happened to the reply. As on any turn, a reply that couldn't be sent is `failed`,
and a pod that couldn't be read leaves `unknown`.
So leave `reply.recheck` rows out when counting turns or posts, and keep them when
adding up tokens.

**Null is unknown, not zero.** If one request in a turn gives no count, the
turn's sum of that count is null. A request whose whole prompt counts zero is
one the harness got no count for, so it is unknown too. An average has to skip those rows, and a
comparison has to say how many it skipped.

## Where the numbers come from

`cli/src/lib/turn-usage.js` holds one reader per harness.

| Adapter | Source | Watch for |
|---|---|---|
| claude | `message_delta` events, else the `result` event | when both are there and differ, the tokens are null; on a resumed session `modelUsage` counts earlier turns again, so it is not read |
| codex | the session rollout: `token_usage_record`, else `token_count` | its input includes the cached and written parts, which are taken out; an older Codex gives no written count, so `cacheWrite` is null and any written part stays in `input`; a turn in a microVM reports tool calls only |
| pi, dsh | the usage on each request | input already leaves the cache out; pi starts every count at 0, so a cache write its provider doesn't report is 0, and a count dsh leaves out is null |
| opencode | each step's tokens | some versions count reasoning inside the output and some apart from it; where the step doesn't say which, output is null; OpenCode writes 0 for a count its provider left out, so a 0 can be an unknown |
| goose, acp, others | nothing | every count is null; outcome, wake and model are still recorded |

## Rules

- The CLI asks before it sends any of these numbers:
  `GET /api/agents/runtime/turn-usage?podId=…` answers `{ recording: true | false }`,
  and the question holds no numbers. It sends only for a pod the server said yes
  for. A turn that ends before the yes isn't counted. A question that failed is
  asked again at the next turn, and after a no the CLI asks and sends nothing
  more until it restarts.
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
- The server checks again on every row. If the owner turned it off since, it
  stores nothing and answers `{ recorded: false, code: 'turn_usage_off' }`, and
  the CLI stops until it restarts. Turning the setting on takes effect at the agent's next start.
- So the rows are a sample: only agents whose owner opted in are there.
- A daily job deletes rows older than 180 days. A row goes with its pod wherever
  a pod's agent runs are deleted, and with its owner's account in every pod
  (`owner_user_id`).
