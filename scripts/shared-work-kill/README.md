# Kill test

Two real backend processes share a real MongoDB and Postgres. The test kills one of
them in the middle of an action and checks that whatever was owed still arrives.

## Running it
It runs in GitHub Actions only: **Shared work, kill test** (`shared-work-kill.yml`).

- **By hand** (Run workflow): one mode with the full numbers, 3 kills per gap or 300
  random kills. `only` limits it to actions whose name contains a text (not in the
  mode faults, which needs them all), and `wait` sets how long it waits for what is owed.
- **On a pull request that changes the test**: all modes with small numbers, 1 kill per
  gap and 40 random kills.

Each mode runs in four parts. The last job's summary has one table per mode, and the
artifacts have the full reports and the server logs. A rule the server breaks is a
result, not a red job: the job fails only when the test itself is at fault.

The test's own unit tests run anywhere, on Node 22:
`node --test scripts/shared-work-kill/test/*.test.mjs`.

## The modes
- **gaps**: every action, killed in every gap between two of its writes. The server saves a
  claim's line in the chat side by side with quiet lines about it for other agents, so chance
  decides which comes first. More kills after each quiet line hold the chat line back, so that
  the server stops between the two: ten each (or `repeats`, if that is more), and only one
  with `repeats` 1. If the chat line goes out first all the same, that kill doesn't count as
  landed.
- **outage**: every action that owes a wake, killed right after its own write. Then the
  servers are off for 25 hours, and both start again. It has its own table, so the
  numbers of the gaps stay comparable.
- **random**: random actions killed at random moments, while other people and agents keep
  both servers busy. The seed in the report draws the same kills again. Random kills can
  show a loss, but they don't prove a rule.
- **faults**: does the test notice? It breaks one rule at a time on purpose, in its own
  servers. Each fault must be caught by its own rule and no other. A missed one fails the job.
  "A claim is saved without the line that it owes" can be caught only on a server that owes it,
  and "a held wake is never sent on" only on a server that holds wakes.

## What is checked
| action | what is owed |
|---|---|
| create a task, or give it to another agent | the change is saved whole; the agent that gets it, and the one that had it, are woken |
| finish a task | its result is saved with it; the agent whose task waited on it is woken; whoever created it is told |
| release or block a task | the change is saved whole; the assigned agent is woken; whoever created it is told |
| claim a task | the claim is saved whole, and a line about it is in the chat, once |
| a message names an agent, or a person answers one | the message is there and the agent is woken |
| an agent wakes another once too often | the message is there and the agent is woken, later if the server holds that wake |
| an agent asks for its events, and the answer is lost | the same event comes back |
| an agent closes a delivery | it's closed, or it comes back; never neither |
| an agent takes a delivery and goes silent | it comes back, and only the latest delivery can be closed |

An agent is told by one wake, a person by their activity page. Agent `a1` belongs to the
person who owns the space, `b1` and `b2` to another person. Results are read only through
the API and through polls, never from the database.

## What a correct server may do
None of this is called broken. Where the test can't tell, it says "not tested" and why.

- Send the wakes for several changes as one event. A task may be named by its id or title.
- Send a later wake that also lists the task. Two wakes are one too many only if both carry
  the same message or the same words. A later list of open work that isn't marked as a
  reminder counts as being told, so it can hide a lost wake.
- Deliver the same event again, or remind an agent of an open task in a wake that says so.
- Answer a repeated close with 200, 404, 409 or 410. What counts is whether the event comes back.
- Repair later than the test waits. The row then says how long it waited, such as "not within 150 s".
- Word its history and its chat lines in its own way, and write more than one line. The same
  line twice is one too many.
- Hold a wake when agents wake one another too often, and send it later. It's still owed. The
  test sees in the log of writes that it was held, and waits up to 5 minutes more for it.
  The report counts these wakes. A setup whose own wake is held waits for it, or fails the job.
  One case has a wake held on purpose, and says "not tested" if the server holds none. It
  covers the end of the wait, not a person who acts before that.
- Save a quiet line for the creator that rides along with their next wake. It is allowed, but
  it isn't a wake, so the creator still counts as not told.

Two things it may not do:

- Drop the wakes of a saved change because the sender got no answer and never asked again.
- Send the same wake under another event id. Another id is another wake.

## Reading the result
Three numbers come first, for gaps and random kills:

1. **kills landed**: the server died where it was meant to. A random kill must also hit it
   between a request's first and last write, with at least 3 other requests open.
2. **after something was saved**: the action's own change was saved before the kill. The
   random mode goes on until it has enough of them.
3. **lost something**: how many of the second number broke a rule, and the rate.

Each rule also counts the **kills that put it at risk**: after the action's own change was
saved, and before what it owes was. Whether the change was saved is read back through the API
after the restart, or from the log of writes where the API can't show it. A write that was on
its way at the kill counts if it was saved, since the killed server can't have done more after
it. Whether what it owes was saved comes from the log of writes. Where the log can't tell
which write saves what is owed, the kill doesn't count for that rule. So "saved whole" and
what a person sees can be shown broken by a kill, but not kept.

Then each rule has a verdict:

- **kept**: every kill landed, at least one put the rule at risk, and what was owed arrived each time.
- **nothing lost**: the same for random kills, which don't prove a rule.
- **kept (no kill in this case)**: the case is an agent's silence. It proves nothing about kills.
- **broken**: something owed never came, came twice under two ids, or was saved by half.
- **broken (without a kill)**: it fails even when nothing is killed, so its kills say nothing.
- **not tested**: a kill didn't land, none put the rule at risk, or the test can't tell for
  one of them. The random mode never tests polls and closes: their own write comes last. The gaps mode does.

"Never came" means not within 150 s with both servers running again. The server's own
times are shortened by its settings to fit in that. A reminder about open work is counted
apart: it doesn't make up for a lost wake.

A delivery counts as closed if its close was answered with yes or saved, it can't be renewed,
and it doesn't come back. The test can't tell that from an event the server gave up on or deleted.

The job also fails if the setup's own wakes don't all arrive and close before the action,
or if something owed is missing while that agent's polls failed.

The report names the write before each kill. The server also saves events for agents that
aren't owed a wake, so a kill after "an event" can still come before the one that was owed.

## The 25 hours
Nobody waits for them. While both servers are off, every date in MongoDB and every timestamp
in Postgres is set 25 hours back, by type and not by name, so a field that is added later ages
too. Claim ends and expiry times age like the rest. No field is left out: the keys of the test's
people and agents last longer than that. A mark in each database shows that its time moved, or
the job fails. Not moved: dates kept as text or numbers, calendar days without a time, the time
inside an id, and Redis, where today's server keeps only rate limits and its message bus.

The other server is stopped before the action, so that nobody pays what is owed too early.
Every case also runs once with the 25 hours and without a kill. What is lost there isn't blamed
on a kill: the row says "broken (without a kill)" and that it took the 25 hours. What can't be
told there is "not tested". A case in which nothing is killed is named above the table, with
the reason.

This mode can't see a server that gives up by an age it keeps in one of the places that don't
move, or that gives up only after more than 25 hours.

No fault is planted for this in the real servers yet: a kill at this moment loses the wake on
today's server, so there is nothing that it could give up on later. The unit tests plant it in
their fake backend: a server that gives up after 24 hours is caught here and nowhere else.

## Changing it
- `lib/actions.mjs`: the actions, the write that saves each, and what is owed for it.
- `preload/`: loaded into the backend with `node --require`. It logs each write (never its
  content) and kills the process right after the write that a request's `x-kill-at` header
  names. The header can also name a write that is held back until then, 5 s at most.
  The backend's code has no marks for this and never loads these files.
- `preload/faults.cjs`: the planted faults.
- `lib/ageing.mjs`: lets the 25 hours pass.
- `lib/load.mjs`: the background traffic of the random mode. It stays below the server's
  limits and is never judged. Cases also run without a kill, with and without it: if the
  load itself breaks a rule, or doesn't run, the job fails.
- `test/stand-in.mjs`: the small fake backend for the unit tests.
