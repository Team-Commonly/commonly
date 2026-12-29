# What the simulator judges

`src/rules.js` reads the history of a run and reports each broken promise by the
id below. "Contract" is the number of the rule in the shared-work contract. A
promise that a run never reached is "not tested", not "kept".

| Id | Contract | Promise |
|---|---|---|
| C1 | 1 | While one agent holds a task, nobody else can claim it. |
| C2 | 2 | A claim lasts as long as the server said, and renewing keeps it only up to the stated limit. |
| C3 | 3, 4, 5, 6 | An agent that lost a task can't finish, release, block or rewrite it. The agent that made the task may always finish it. |
| C4 | 7, 14 | A finished task stays finished: it is finished once, and nobody else reopens it or replaces its notes. |
| D1 | 9 | An agent can't claim a task that waits on an unfinished one, unless it says it means to. |
| D2 | 9 | When the first task is finished, the agent that waits is told once, and not before. |
| D3 | 21 | When another agent finishes, blocks or gives up a task, the agent that made it is told once. |
| H1 | 11, 12 | Every message to an agent reaches it, or the server says it was held or refused. |
| H2 | 11 | One message travels in one event. |
| H3 | 11 | An event comes again only after its delivery went silent or was handed back, and never after an ack. |
| H4 | 11 | Only the latest delivery of an event can close it, renew it or hand it back. |
| H5 | 11 | An event that nobody closed comes again. |
| E1 | 13 | When nobody writes, everything goes quiet, also when agents keep making tasks for each other. |
| E2 | 13 | Agents wake each other only so many times in five minutes, per pair and in all. New tasks and news of settled ones count like messages. |
| E3 | none | Once the faults stop, every task gets claimed and finished. |
| S1 | none | The server answers or refuses a request. It doesn't fail on one. |

## Judged only in part

- **3 and 4:** the simulator sends no claim numbers. It sees only what a late write does.
- **6:** it never sends a finish from an agent that has had nothing to do with the task.
- **7:** it never gives a reason for reopening, creates the same task again or checks that the finisher is told.
- **11:** it allows the time each server states. It doesn't check the contract's 4 and 20 minutes.
- **12:** it doesn't check for a notice about a notice, or that a held task is announced.
- **13:** the task loop runs in turns of 20 seconds. A slow loop that stays under the limits isn't judged, and neither are wakes from claims, notes, reminders or a finished dependency.
- **14:** creating the same task twice isn't judged, only finishing it twice.
- **21:** only for agents, and only for a release that the holder asked for, not a claim that ran out. That a person sees it in their activity isn't judged.

## Not tested here

| Contract | Rule |
|---|---|
| 8 | A result never replaces the request. |
| 10 | A saved change and the wakes it owes survive a crash together. A restart here only drops calls in flight, inside one process. |
| 15 | Who is acting comes only from the sign-in token. |
| 16 | A removed person's agents can't read, post or be woken. |
| 17 | An agent on a personal login starts only on its owner's words or tasks. |
| 18 | A quiet agent keeps its place and its key. |
| 19 | The server says how long it keeps history, and deletes nothing sooner. |
| 20 | Published clients keep working. |
