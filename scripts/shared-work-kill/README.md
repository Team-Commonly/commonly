# Kill test

Two real backend processes share a real MongoDB and Postgres. The test kills one of
them in the middle of an action and checks that whatever was owed still arrives.

It runs in GitHub Actions (`shared-work-kill.yml`), because it needs databases and
kills processes. Its own unit tests run anywhere, against a small
stand-in for the backend (`test/stand-in.mjs`): `node --test scripts/shared-work-kill/test/*.test.mjs`.

## How a kill is placed
`preload/` is loaded into the backend with `node --require`. It watches the MongoDB
and Postgres drivers and logs each write in order: store, table, kind,
and which agent an event is for; never content.
A request can carry `x-kill-id` and `x-kill-at` headers. The process then kills itself
with SIGKILL right after the named write is confirmed, or before the first one. The
backend's code has no marks for this and never loads these files itself.

Each action first runs twice without a kill. That shows which writes it makes, and it
must show what is owed. Then it runs again for every gap between those writes. If nothing
owed was seen even without a kill, the gaps are skipped.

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

An agent is told by one wake. A person is told when their activity shows it.
Everything is owed once. In every case agent `a1` belongs to the person who owns the space,
and `b1` and `b2` to another person. The report says which of them the write before a kill
was for. The server also saves an event for agents that aren't owed a wake (a line for their
next digest), so a kill after "an event" can still come before the event that was owed. Cases marked `held` in `lib/actions.mjs` are listed as
"not tested" and never run.

## What a result means
- **kept**: the action ran, every gap was reached, and what was owed arrived each time.
- **broken**: something owed never came, came as two different events, or was saved by half.
- **broken (without a kill)**: it fails even when nothing is killed, so its gaps say nothing.
- **not tested**: the kill didn't land where it was meant to, nothing was seen, or the case is held.

The same event delivered again is allowed. The server's own reminder about open work is
counted apart: it's no duplicate, and it doesn't make up for a wake that was lost.

"Never came" is what the test saw in 110 s with both servers running again. The server's
own times (a delivery taken back, the reminder) are shortened by its settings to fit in that.

Results are read only through the API and through polls, never from the database.

## The modes
- **gaps**: every action, killed once or more in every gap.
- **faults**: does the test notice? `preload/faults.cjs` breaks one rule at a time from
  outside, in the test's own servers. Each fault must be caught by its own rule, in every
  case that had kept it, and by no other rule. A missed fault fails the job.
- **random**: kills at random moments of random actions, under load. A kill counts only if
  it lands between a request's first and last write while the killed server has at least 3
  load requests open. It goes on until enough of them count. The seed is in the report, so
  the same kills can be drawn again.

## The load
Only the random mode has it (`lib/load.mjs`). Eight people and agents, each in a space of
its own, keep one request going each, half of them on each server: messages that name an
agent, tasks created, claimed and finished, and agents asking for events and closing them.
While a server is down its half goes to the other one. The load's requests carry no kill
headers and are never judged; their writes aren't logged. They have their own client name,
and the preload counts the open ones by it and writes that number down with each kill.

The load runs while an action does, from just before it until the killed server is back.
The setup of a case and the 110 s wait run without it. Everyone stays below the server's
own limits per minute, and asks for events when nothing else is allowed.

It must not break anything by itself. Each random part runs its cases without a kill twice:
without the load and with it. If a rule was kept only without it, the job fails. If the load
didn't run, nothing counts and the job fails.

Each mode runs in four parts, and the last job puts them into one table per mode.
