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

None of these is reported. The reference server can do most of them, and has to stay
clean.

- **After an event went back,** the old delivery may still close it, renew it or return
  it, until the event is handed out again. If a renewal is accepted, the event stays with
  that turn. The turn that gets the event next is another one: renewing the event then may
  keep a claim that was made before, or not.
- **A yes to what is already so:** finishing a task again, by its finisher or its maker,
  releasing one that is free, or blocking one that is blocked. Another agent that hears
  "fine" for finishing a finished task is reported (C4).
- **The agent that finished a task may put it back,** by a release or a block that it makes
  after the finish. The same request sent again from before the finish may not. The board
  may then show the notes from before the finish again.
- **A claim that ran out** may be used as long as nobody else has the task: a note may take
  it back, and its agent may still finish the task. Whether it has to say again that it means
  to go ahead with a task that has to wait is up to the server.
- **A second claim by the agent that holds the task,** with no claim number, may be
  refused or may take over from the first.
- **The same create sent again** may answer with the first task. The same means the same
  pod, source and title. Two titles from one source make two tasks, and so do two creates
  without a source.
- **News may join an event** that was never handed out.
- **News that a task can start** may be left out once somebody has claimed that task, its
  own agent included. The contract doesn't say whether it is still due then. It may also be
  kept back within the limits on wakes between agents. Then it is due once a person has
  written to the agent, from the next step on: the server may send it after it has
  answered that person. The answer to the finish has to say so. For a finish that got no
  answer, the server's adapter states whether such news may wait (`startNewsMayWait`).
- **Held news in a turn that fails** may stay with that event and come again with it, or go
  back to being held and come in another one. A scheduled turn need not be given any. Once a
  person writes to anyone or makes a task, held news may go out at once, also while a
  scheduled turn, or one that a reminder started, still runs after reading it. If that turn
  then fails, the news may come once more, in its own event or in another: the contract
  doesn't say. If it works, the news is told and no longer held: another scheduled turn that
  begins later and gets it once more can't send it on again. That is reported only where it is
  certain: not once any turn that had the news failed, or a look that may have had it was cut
  off, and not for a task that was put back twice.
- **A list of open tasks** in an event may be brought up to date when the event comes again.

## Agents that keep failing (rule 23)

This part has a small world of its own, in `src/failing.js`: agents with a schedule,
runs that fail for a while, and people and other agents that write to them. It needs
neither the board nor the inbox, so a service can be tested before the rest is there.
`simulateFailing(makeFailingPlan({ seed }), createAdapter)` runs one plan. The comment
at the top of the file says what an adapter has to offer.

| Id | Promise |
|---|---|
| F1 | After a stated number of failures in a row, of any runs, the server waits before the next scheduled run, longer after each scheduled run that fails from then on, and it never stops trying. After an outage its agents go back to their usual schedule. |
| F2 | The owner is told once that an agent keeps failing, and once that it works again. Any run that ends without an error counts as working. A skipped run counts as neither. For an agent that nobody owns, the admins are told instead, but not of an outage they know of. |
| F3 | An outage goes to the admins, once when it starts and once when it is over. The owners are told once, and only when it lasts. While it lasts the server tries the service again at the pace it states. A check that works sends the agents back to their schedule, but only a run that worked ends the outage. |
| F4 | A person's message is always tried by the agent that it names, and the person gets one line if it fails. |
| F5 | An agent whose message or task failed hears of it once, in its next turn, and is never woken for it. The task gets one line. Neither goes only to an agent that it isn't for. |

None of these is reported. The reference server for this part has a way of running for
each, except that after two outages it always counts from the first:

- It tries a message once or several times before it says that it failed. A person may
  be told after the first failure or after the last.
- One notice names one agent, or all of an owner's agents that keep failing.
  A notice about one more agent may name the ones that the owner knows of.
- A wait counts from the last scheduled run or from the last failure.
- A scheduled run that takes a message along makes the wait longer, as any scheduled run
  does, or it counts as a message and doesn't.
- In an outage one agent's scheduled run tries the service for all of them, or the
  server tries it without an agent. It may stop the other schedules until then. When no
  schedule waits for the service, it needn't try. One that it has stopped does wait. An
  agent that failed for the same cause only long before the outage may be left out of it,
  and then it may wait on after the outage as it did before.
- Failures exactly as far apart as the stated time are an outage, or they aren't. A
  server may do either, but the same all the time. The same goes for a check that works
  between failures: it clears those before it, as a run does, or it doesn't.
- Once an outage is over, the failures in it count toward an agent's own row, or they
  don't. While it lasts, its agents wait as they do for any other failure. After an outage,
  or after a check that worked during one, its row and its waits may start over. After any
  other check that worked, its waits may. For the notice of an outage that lasts, a check
  starts nothing over.
- A notice goes out within the stated time, also if the state has changed by then. When an
  outage is back within that time, the server may tell both or neither, and may count from
  the first start or from the second how long it lasts.
- After an outage it tells the owner of an agent that fails again an hour later (the stated
  time in which failures make an outage), or later than that. The latest moment is that
  agent's next failed run once the time after which owners hear of an outage has passed
  since the first start, if it has failed the stated number of times in a row and none of
  its runs has worked. After two outages with two causes, that time may count from either.
  An agent that had failed only long before the first outage may count from the next one.
- It skips a scheduled run when nothing has changed since the last run that worked.
- Once an agent has tried its message or task, another agent may try it too.

Two notices after an outage are reported: one about an agent that hasn't failed since the
outage was over, and one that went out less than an hour after it failed again, when the
outage came back within that hour. The server could have waited. For a cause that the owner
can mend, an outage changes nothing.

Judged only in part:

- **Spread out after an outage:** the clock moves a quarter of an hour at a time, so only
  the stated time for the last agent is judged, and not whether several start at once.
- **One notice for each owner** is judged in an outage that lasts, for the agents that all
  had failed too often before the notice.
- **An owner in an outage that lasts** has to hear only of agents that failed often enough
  to count as failing. A server that stopped the schedules after one failure each may say
  nothing about them, however long it lasts.
- **An outage in which checks work and runs fail by turns:** the time in which the admins
  have to hear of it starts over with each failure after a check that worked. If that is
  every few minutes, it isn't reported that they never hear.
- **How often a message is tried again** has no limit here. A server that keeps trying for
  two days, says nothing and then succeeds isn't reported.
- **Restarts:** this world has none, so it doesn't show that "once" holds across one.
- **A person who hears that an agent's message failed,** and a task that got a line about a
  failure and then succeeded on a later try, aren't reported.
- **A program that doesn't report a failure** counts neither way, so what becomes of its
  messages isn't judged.
- That it works again, without an earlier notice that it kept failing, may be said.
- **Waiting longer in an outage (F1):** one scheduled run that fails may be a try of the
  service, so one in each turn is excused. A check that works starts the count over. A
  server that lets one agent at a time go on without waiting isn't reported while it lasts.
- **An agent's message or a task that no agent ever tries** isn't reported here. That it
  arrives is for the main part (H1).
- **A message that names no agent** doesn't occur here, so nothing shows who may answer it.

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
- **2:** a renewal may keep a claim when the agent may have had one of the renewed events by then. A look at the inbox that was cut off may have given it any event, so after one C2 lets any renewal keep the claims made since.
- **6:** it never sends a finish from an agent that has had nothing to do with the task.
- **7:** it never gives a reason for reopening, creates the same task again or checks that the finisher is told.
- **S1:** a yes that changed nothing is seen only when nothing else happened to the task between two looks at the board. If the same request was carried out before, its yes is taken as that first answer.
- **9:** an agent that claimed a waiting task because it meant to go ahead, and lost that claim, has to say so again. That is judged only when its first claim got no answer and the board has shown the task open since.
- **11:** news joining an event is judged for messages, new tasks, settled tasks, tasks that can start and any other news the adapter names. Commonly's adapter names the line that says what moved on the board.
- **11, 13:** news that a failed turn had read is followed for messages and for tasks that the agent made. It is called lost only when a person has written to the agent since, because until then it may still be held. When the server took a late ack from that turn, sending the news again isn't reported. New tasks that get lost this way aren't seen.
- **11, 13:** when a turn that read held news goes silent, and a person writes before its event comes again, both that event and a new one may have the news, because the server may still take the turn for running. And once the server's timer has run, a wake for a new task that names older open work too is taken for a reminder: nothing tells the two apart.
- **11:** it allows the time each server states. It doesn't check the contract's 4 and 20 minutes. Commonly gives an event back sooner to a client that says its silence means it has stopped. The adapter never says so, and that shorter time isn't tried.
- **12:** it doesn't check for a notice about a notice, or that a held task is announced.
- **13:** the task loop runs in turns of 20 seconds. A slow loop that stays under the limits isn't judged, and neither are wakes from claims, notes, reminders or a finished dependency. E2 counts from the last thing a person wrote in the pod, a message or a task, because a server may clear its count then. A wake counts from when it reached the agent. If the agent didn't look for a while, that time isn't known, and only wakes that surely fell within five minutes are too many.
- **13:** when an event could have more than one cause, E2 doesn't pin it on one agent: a message from a post that was cut off, a new task from a create that was cut off, or news that newer news may have replaced. An event that a person may have caused isn't counted at all. One of the events an agent finds in its first look after the server's timer ran may be the timer's, so of those one isn't counted for each time a timer ran. A look that was cut off may have taken it. Then the looks after it count as the first, until the server has taken back what nobody answered for.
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
