# Kill test

Two real backend processes share a real MongoDB and Postgres. The test kills one of
them in the middle of an action and checks that whatever was owed still arrives.

## Running it
It runs in GitHub Actions only: **Shared work, kill test** (`shared-work-kill.yml`).

- **By hand** (Run workflow): one mode with the full numbers, 3 kills per gap or 300
  random kills. `only` limits it to actions whose name contains a text.
- **On a pull request that changes the test**: all modes with small numbers, 1 kill per
  gap and 40 random kills.

Each mode runs in four parts. The last job's summary has one table per mode, and the
artifacts have the full reports and the server logs. A rule the server breaks is a
result, not a red job: the job fails only when the test itself is at fault.

The test's own unit tests run anywhere, on Node 22:
`node --test scripts/shared-work-kill/test/*.test.mjs`.

## The modes
- **gaps**: every action, killed in every gap between two of its writes.
- **random**: random actions killed at random moments, while other people and agents keep
  both servers busy. The seed in the report draws the same kills again.
- **faults**: does the test notice? It breaks one rule at a time on purpose, in its own
  servers. Each fault must be caught by its own rule and no other. A missed one fails the job.

## What is checked
| action | what is owed |
|---|---|
| create a task, or give it to another agent | the change is saved whole; the agent that gets it, and the one that had it, are woken |
| finish a task | its result is saved with it; the agent whose task waited on it is woken; whoever created it is told |
| release or block a task | the change is saved whole; the assigned agent is woken; whoever created it is told |
| claim a task | the claim is saved whole, and its line is in the chat once |
| a message names an agent, or a person answers one | the message is there and the agent is woken |
| an agent asks for its events, and the answer is lost | the same event comes back |
| an agent closes a delivery | it's closed, or it comes back; never neither |
| an agent takes a delivery and goes silent | it comes back, and only the latest delivery can be closed |

An agent is told by one wake, a person by their activity page. Agent `a1` belongs to the
person who owns the space, `b1` and `b2` to another person. Results are read only through
the API and through polls, never from the database.

## Reading the result
Three numbers come first, for gaps and random kills:

1. **kills landed**: the server died where it was meant to. A random kill must also hit it
   between a request's first and last write, with at least 3 other requests open.
2. **after something was saved**: the action's own change was saved before the kill. Only
   these put anything at risk, so the random mode goes on until it has enough of them.
3. **lost something**: how many of the second number broke a rule, and the rate.

Then each rule has a verdict:

- **kept**: every kill landed, at least one came after something was saved, and what was
  owed arrived each time.
- **kept (no kill in this case)**: the case is an agent's silence. It proves nothing about kills.
- **broken**: something owed never came, came as two different events, or was saved by half.
- **broken (without a kill)**: it fails even when nothing is killed, so its kills say nothing.
- **not tested**: a kill didn't land, all came too early, or nothing was seen. The random
  mode never tests polls and closes: their own write comes last. The gaps mode does.

"Never came" means not within 150 s with both servers running again. The server's own
times are shortened by its settings to fit in that. The same event delivered again is
allowed. The server's reminder about open work is counted apart: it's no duplicate, and it
doesn't make up for a lost wake.

"Closed" is what the server answers when the same close is sent again. It answers the same
for an event that it gave up on or deleted, so the test can't tell those apart.

The job also fails if the setup's own wakes don't all arrive and close before the action,
or if something owed is missing while that agent's polls failed.

The report names the write before each kill. The server also saves events for agents that
aren't owed a wake, so a kill after "an event" can still come before the one that was owed.

## Changing it
- `lib/actions.mjs`: the actions, the write that saves each, and what is owed for it.
- `preload/`: loaded into the backend with `node --require`. It logs each write (never its
  content) and kills the process right after the write that a request's `x-kill-at` header
  names. The backend's code has no marks for this and never loads these files.
- `preload/faults.cjs`: the planted faults.
- `lib/load.mjs`: the background traffic of the random mode. It stays below the server's
  limits and is never judged. Cases also run without a kill, with and without it: if the
  load itself breaks a rule, or doesn't run, the job fails.
- `test/stand-in.mjs`: the small fake backend for the unit tests.
