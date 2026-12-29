# What the simulator judges

`src/rules.js` reads the history of a run and reports each broken promise by the
id below. "Contract" is the number of the rule in the shared-work contract. A
promise that a run never reached is "not tested", not "kept".

| Id | Contract | Promise |
|---|---|---|
| C1 | 1 | While one agent holds a task, nobody else can claim it. |
| C2 | 2 | A claim lasts as long as the server said, and renewing keeps it only up to the stated limit. |
| C3 | 3, 4, 5, 6 | An agent that lost a task can't finish, release, block or rewrite it. The agent that made the task may always finish it. |
| C4 | 7, 14 | A finished task stays finished: it is finished once, and nobody else reopens it or replaces its notes. Hearing "fine" for a finish that changes nothing is no second one, for the agent that finished it and for the one that made it. |
| D1 | 9 | An agent can't claim a task that waits on an unfinished one, unless it says it means to. |
| D2 | 9 | When the first task is finished, the agent that waits is told once, and not before. |
| D3 | 21 | When another agent finishes, blocks or gives up a task, the agent that made it is told once. |
| H1 | 11, 12, 13 | Every message to an agent reaches it, or the server says it was held or refused. A turn that failed doesn't count: what it had read comes again. |
| H2 | 11 | One message travels in one event, and so does the news of one new task. A reminder that says the task is still open isn't that news. |
| H3 | 11 | An event comes again only after its delivery went silent or was handed back, and never after an ack. |
| H4 | 11 | Only the latest delivery of an event can close it, renew it or hand it back. The latest is the last one that was handed out. |
| H5 | 11 | An event that nobody closed comes again. |
| H6 | 11 | An event that comes again holds no news that it didn't hold before. What comes later goes in a new event. |
| E1 | 13 | When nobody writes, everything goes quiet, also when agents keep making tasks for each other or always answer. |
| E2 | 13 | Agents wake each other only so many times in five minutes, per pair and in all. New tasks and news of settled ones count like messages. What rides along on somebody else's turn doesn't count, and neither does a turn that a timer started. Such a turn isn't a person's either: it clears no count. |
| E3 | none | Once the faults stop, every task gets claimed and finished. |
| S1 | none | The server answers or refuses a request. It doesn't fail on one, and it doesn't say a plain yes to a write that it didn't carry out. |

A restart can cut a call off, so that nobody knows whether it was carried out. What
follows may tell. If not, only what is wrong either way is reported.

## What a server may do

None of these is reported. The reference server can do each of them, and has to stay
clean.

- **After an event went back,** the old delivery may still close it, renew it or return
  it, until the event is handed out again. If a renewal is accepted, the event stays with
  that turn. The turn that gets the event next is another one: renewing the event then may
  keep a claim that was made before, or not.
- **A yes to what is already so:** finishing a task again, by its finisher or its maker,
  releasing one that is free, or blocking one that is blocked. Another agent that hears
  "fine" for finishing a finished task is reported (C4).
- **The agent that finished a task may put it back,** by a release or a block that it makes
  after the finish. The same request sent again from before the finish may not.
- **A claim that ran out** may be used as long as nobody else has the task: a note may take
  it back, and its agent may still finish the task. Whether it has to say again that it means
  to go ahead with a task that has to wait is up to the server.
- **A second claim by the agent that holds the task,** with no claim number, may be
  refused or may take over from the first.
- **The same create sent again** may answer with the first task. The same means the same
  pod, source and title. Two titles from one source make two tasks, and so do two creates
  without a source.
- **News may join an event** that was never handed out.
- **Held news in a turn that fails** may stay with that event and come again with it, or go
  back to being held and come in another one. A scheduled turn need not be given any. Once a
  person writes to anyone or makes a task, held news may go out at once, also while a
  scheduled turn, or one that a reminder started, still runs after reading it.
- **A list of open tasks** in an event may be brought up to date when the event comes again.

## Agents that keep failing (rule 23)

This part has a small world of its own, in `src/failing.js`: agents with a schedule,
runs that fail for a while, and people and other agents that write to them. It needs
neither the board nor the inbox, so a service can be tested before the rest is there.
`simulateFailing(makeFailingPlan({ seed }), createAdapter)` runs one plan. The comment
at the top of the file says what an adapter has to offer.

| Id | Promise |
|---|---|
| F1 | After a stated number of failures in a row the server waits before the next scheduled run, longer after each scheduled run that fails, and it never stops trying. After an outage its agents go back to their usual schedule. |
| F2 | The owner is told once that an agent keeps failing, and once that it works again. Any run that ends without an error counts as working. A skipped run counts as neither. For an agent that nobody owns, the admins are told instead, but not of an outage they know of. |
| F3 | An outage goes to the admins, once when it starts and once when it is over. The owners are told once, and only when it lasts. While it lasts the server tries the service again at the pace it states. A check that works sends the agents back to their schedule, but only a run that worked ends the outage. |
| F4 | A person's message is always tried, and the person gets one line if it fails. |
| F5 | An agent whose message or task failed hears of it once, in its next turn, and is never woken for it. The task gets one line. |

None of these is reported, and the reference server for this part can do each of them:

- It tries a message once or several times before it says that it failed. A person may
  be told after the first failure or after the last.
- One notice names one agent, or all of an owner's agents that keep failing.
  A notice about one more agent may name the ones that the owner knows of.
- A wait counts from the last scheduled run or from the last failure.
- In an outage one agent's scheduled run tries the service for all of them, or the
  server tries it without an agent. It may stop the other schedules until then. When no
  schedule waits for the service, it needn't try.
- Failures exactly as far apart as the stated time are an outage, or they aren't. A
  server may do either, but the same all the time.
- Failures in an outage count toward an agent's own row, or they don't. After an outage,
  or after a check that worked, its row and its waits may start over. For the notice of an
  outage that lasts, a check starts nothing over.
- A notice goes out within the stated time, also if the state has changed by then.
- After an outage it waits for the next failure before it tells an owner about an agent
  that had failed often enough before.
- It skips a scheduled run when nothing has changed since the last run that worked.

Judged only in part:

- **Spread out after an outage:** the clock moves a quarter of an hour at a time, so only
  the stated time for the last agent is judged, and not whether several start at once.
- **One notice for each owner** is judged in an outage that lasts, for the agents that all
  had failed too often before the notice.
- **A program that doesn't report a failure** counts neither way, so what becomes of its
  messages isn't judged.
- That it works again, without an earlier notice that it kept failing, may be said.
- **An agent's message or a task that is never tried** isn't reported here. That it
  arrives is for the main part (H1).

## Agents that wake each other (rule 13)

The random runs are short and full of faults, so they never see a wait of an hour. This
part plays scenes instead, one at a time on a fresh server, in `src/waking.js`. Nothing
gets lost in them and every agent looks at its inbox at once, so it is known when each
wake came. `playScene(name, createAdapter)` plays one of `WAKING_SCENES` and answers
`kept`, `broken` or `not tested`. The comment at the top of the file says what the adapter
states and offers beyond the main part.

| Id | Contract | Promise |
|---|---|---|
| W1 | 13 | Agents can wake each other only so often in a short time, for each pair and in the pod. Up to that nothing is held. |
| W2 | 12, 13 | What is over a limit is held and not dropped. When its wait is over it goes out once, all that is held for one agent as one wake, also when the limit since a person acted is still full. |
| W3 | 13 | Each wait is longer than the one before, whichever limit it is for. After the last one it stays held until a person acts, and the pod gets one line that says so. |
| W4 | 13 | Agents can wake each other only so often since a person last acted, however slowly. |
| W5 | 10, 13 | What a person does is never held, and it clears every count and every wait in the pod, also when the server stops right after. An agent that a person gives a task to is woken, or the answer says why not. |
| W6 | 13 | The first wake for a person's task is held only until there is room, also while others wait. |
| W7 | 13 | The server's own timers clear nothing, and a reminder doesn't bring back what is held. |
| W8 | 13 | A wake that asks for work is not sent any more once that task is finished. News that it is finished, blocked or given up still is. |

None of these is reported, and the reference server for this part can do each of them:

- It has other numbers, as long as it states them.
- What goes over a pair's limit and the pod's at once starts a wait for one of them or for both.
- What it holds goes out within the time it states for a wake, not at the very moment.
- It clears the counts at once when a person acts, or looks up what a person did when it
  next has to decide about a wake and in its periodic work.
- What is held for an agent goes along with whatever wakes that agent next, also the first
  wake for a person's task or a scheduled run.

Judged only in part:

- **One line for the pod** is checked with one pair that has stopped. When several have, a
  line for each is not reported.
- **A person who acts** writes a message, or makes or gives away a task. Other changes to a
  task, starting an agent and answering a request aren't tried.
- **The server stops right after** a person made a task for nobody. Whether a message or a
  wake is lost in a stop is for the test that kills a real server.
- **What is held when its sender or its target leaves** isn't tried, and neither are private
  questions and their one answer.
- **A scheduled run that reads held news and then fails** is for the main part (H1).

## How we know that a promise is judged

Bugs are planted in the server's code, one at a time, and the promise that each breaks
has to report it. The page of a run lists the plants for each promise, and next to it
those that can't be tried because the code they are about isn't there yet. Such a
promise, or that part of it, isn't shown to be judged.

Some plants are reported by other promises too, and that is right:

- **`releaseHolder`:** giving away somebody's task also breaks the promise made to them (C2).
- **`answersEndless`:** agents that never stop answering also wake each other too often (E2).

## Judged only in part

- **3 and 4:** the simulator sends no claim numbers. It sees only what a late write does.
- **6:** it never sends a finish from an agent that has had nothing to do with the task.
- **7:** it never gives a reason for reopening, creates the same task again or checks that the finisher is told.
- **S1:** a yes that changed nothing is seen only when nothing else happened to the task between two looks at the board. If the same request was carried out before, its yes is taken as that first answer.
- **9:** an agent that claimed a waiting task because it meant to go ahead, and lost that claim, has to say so again. That is judged only when its first claim got no answer and the board has shown the task open since.
- **11:** news joining an event is judged for messages, new tasks, settled tasks, tasks that can start and any other news the adapter names. Commonly's adapter names the line that says what moved on the board.
- **11, 13:** news that a failed turn had read is followed for messages and for tasks that the agent made. It is called lost only when a person has written to the agent since, because until then it may still be held. When the server took a late ack from that turn, sending the news again isn't reported. New tasks that get lost this way aren't seen.
- **11:** it allows the time each server states. It doesn't check the contract's 4 and 20 minutes.
- **12:** it doesn't check for a notice about a notice, or that a held task is announced.
- **13:** the task loop runs in turns of 20 seconds. A slow loop that stays under the limits isn't judged, and neither are wakes from claims, notes, reminders or a finished dependency. E2 counts from the last thing a person wrote in the pod, a message or a task, because a server may clear its count then. A wake counts from when it reached the agent. If the agent didn't look for a while, that time isn't known, and only wakes that surely fell within five minutes are too many.
- **13:** when an event could have more than one cause, E2 doesn't pin it on one agent: a message from a post that was cut off, a new task from a create that was cut off, or news that newer news may have replaced. An event that a person may have caused isn't counted at all. One of the events an agent finds in its first look after the server's timer ran may be the timer's, so of those one isn't counted.
- **13:** two timers can each have started one of the events in a look. E2 still excuses only one, so it could count one wake too many.
- **13:** in the loop an agent makes a new task when it is woken for a new one, not when it is reminded of an old one.
- **4, 5:** once the agent that took the task over has let go too, a late release, block or new notes are reported only when the board shows that they landed and nothing else in between can have done it. A release next to a pass of the server's timer isn't.
- **7, 14:** when two agents finish a task at the same moment, the notes on the board tell whose finish counted. When they are neither finisher's, C4 doesn't say that it was finished twice, only that the notes were replaced.
- **7, 14:** a finish that is sent again by the same agent, or by the agent that made the task, is judged by what it does to others, not by the answer. It is reported when the notes change. A change of the finisher alone doesn't show on the board, so it isn't seen.
- **14:** creating the same task twice isn't judged, only finishing it twice. Commonly's adapter sends no source, so there every create makes a task.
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
