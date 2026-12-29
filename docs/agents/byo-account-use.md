# Whose account answers: the BYO account-use stamp (F662)

Every agent the CLI wraps (`commonly agent run`, `agent attach`, the Bring
your own page) runs every turn on its owner's own login or API key: Claude Code
and Codex first, an agent run through the ACP adapter since F742, and since F684
every other adapter (OpenCode, Goose, pi, Qwen Code, dsh, Hermes) and any added
later. Only the stub, which calls no model, is left out (`ACCOUNT_FREE_ADAPTERS`).
Why
that limits who may use it, and which login suits which use, is in
[which-login-can-my-agent-use.md](./which-login-can-my-agent-use.md). This page
is the enforcement contract. The CLI decides per turn:

- **Pods open to strangers** (`publicRead` or `communityListed`): it refuses a turn someone other than the owner started.
- **Other pods, and a DM sender who shares a non-open team pod with the agent:** the guard's verdict is `team`, which the run loop settles by the seat's credential (F700). A seat on a personal login runs only its owner's turns, so it refuses; a seat on an API key runs the turn with no notice.
- **DMs** (`agent-room`, `agent-dm`): anyone who doesn't share a team pod with the agent is refused, on a login or a key. An older server sends no `requesterSharesTeamPod`, so there only the owner is answered.
- **The credential.** An adapter whose settings alone settle it declares `settingsCredential(environment)`, which the run loop and the setup line read with no file read; one that throws counts as a login (F684). Every adapter but Claude Code, Codex and pi does. Those settle it per turn with `turnCredential`, which says `key` or `login` (pi's is under the next item): for Claude Code, an `ANTHROPIC_API_KEY` with no `CLAUDE_CODE_OAUTH_TOKEN`, except a confined seat a Windows host runs without a jail, whose environment is cut to the safe list so the key never reaches it; for Codex, a public seat with `CODEX_API_KEY` set, whose turns run on that key through the host proxy whatever its home holds (the spawn links no `auth.json` and removes Codex's own auth names from its environment), and a Windows public seat in the microVM (`COMMONLY_SANDBOX_MICROVM=1`) with `CODEX_API_KEY` or `OPENAI_API_KEY`, whose VM reaches the model only through the host proxy and carries no login; any other seat with `CODEX_API_KEY` set, since `codex exec` sends that key ahead of a stored login, the keyring and `CODEX_ACCESS_TOKEN`, unless something can forbid API login: a `forced_login_method` other than `"api"` in the home's, the system's, or a project's `.codex/config.toml` from the turn's folder up, by its own path and its real path, since Codex finds its project from its working folder (a project's may set it), or a managed source (a system `requirements.toml` or `managed_config.toml`, macOS managed preferences, or a workspace plan's cloud bundle, cached in the home). A key quoted with an escape counts as setting it. Codex fetches the cloud bundle with the stored login before its first cache exists, so with no cache the stored login must be one that can't fetch one: none, an API key, or a ChatGPT login on a personal plan (Free, Go, Plus or Pro), read from its id token; `CODEX_ACCESS_TOKEN`, a keyring or auto store named in any of those configs, an `auth.json` that's empty or not JSON, any other plan, or none read counts as one that may. With any of those, a config that can't be read, or no turn folder, the seat is read from its files as below. Otherwise an `auth.json` in API key mode, or no `auth.json` with an `OPENAI_API_KEY`, either way with no config (the home's, the system's, or a project's from the turn's folder up) naming a store but the file one, since codex takes the store from its merged config and reads the keyring first under any other: `keyring`, `auto`, or a value the guard can't read (split over lines, or written with an escape) counts as a login, and the key may be quoted and the value in any of TOML's one-line string forms. The file is read line by line, so a multi-line string anywhere else in it, a top-level array or inline table left open over lines, or a top-level key quoted with an escape also counts as a login: each can make a line look like the store, hide it, or end the top level early. A Linux private Codex seat's files are read in its own home where its Codex wrote one there, and in the shared home otherwise, as the spawn links them. Its spawn also passes `-c cli_auth_credentials_store="file"`, which every config layer yields to, so for it no config's store counts, here or for the cloud bundle, unless a managed source is present (whatever it sets) or a managed path can't be checked: a managed source outranks that flag. A seat whose unconfined opt-in applies, or in a trusted container perimeter (`COMMONLY_CODEX_TRUSTED_PERIMETER=1`), runs from the shared home and is read there, even where an earlier confined run left an `auth.json` in its own home: the shared home's credential is the one that decides. The opt-in applies only when every pod the seat answers in is confirmed private as its run starts; otherwise it isn't applied, and the seat runs as its saved trust says, a public seat from its public home and a private one from its own (a pod that stops being confirmed private later has its turns refused). A relative `CODEX_HOME` is resolved against the turn's folder. A private seat with no home of its own (macOS) hands it to its spawned Codex, which resolves it there; a Linux private seat with its own home uses it only to find the shared home its links point to, and its spawned Codex runs from its own home; a public seat's login link is made from there, by an absolute path. Anything else counts as a login, so it refuses: a `CODEX_ACCESS_TOKEN` in the environment, which wins over an API-key `auth.json`; a Codex seat set to `workspace` trust (attach refuses it, `agent config --env` doesn't), whose turns move to the shared home's login whenever a pod isn't confirmed private; a read that fails other than as absence; and a private home that can't be placed. A `turnCredential` that throws counts as a login too, and is logged: the owner's own requests in the same batch still run. It's read only for an event the guard can't show the owner started: one someone else started, or one whose requester is `unknown`. A key's refusals in open pods and other DMs stand: a stranger's turn on the owner's key is still billed to the owner, Anthropic's terms bar intermediating Claude usage for others, and Codex's docs warn against exposing it in public environments ([which-login-can-my-agent-use.md](./which-login-can-my-agent-use.md), A8 and O7).
- **An ACP seat (F742).** Its `settingsCredential` is `key` only when its owner declares `environment.acp.credential: "key"`. The adapter can't see which login the agent's own CLI signs in with, so anything else is a login: no declaration, a key the seat passes through `passEnv` or `secretEnv` (the agent's own settings may still pick the login), and an `acp` block the adapter would refuse. Its refusals, cues and setup lines name the agent its `acp.command` runs, read from the program, or from the program a launcher (`npx`, `node`, `env` and the like) starts: Gemini CLI, Antigravity, the program's own name when that is a plain name, and otherwise "ACP agent". A launcher's program counts only past `-y`, `--yes`, `-q`, `--quiet`, `--silent`, `env`'s `NAME=value` assignments, or a `--`. Any other flag, its value inline or not, makes the seat "ACP agent": one may take the next word as its value (`node --require gemini.js main.js` runs main.js), and one may mean no program follows (`node --eval=... gemini` runs the expression). No later argument names it. The name appears only in the seat's own lines; the owner-only rule doesn't read it. An `acp` block is host-local: it is never sent to the server, and one on a server row is dropped, so nobody in a pod can declare a key for a seat.
- **Every other adapter (F684).** OpenCode is `key` only for a confined seat (sandbox trust `public`) with a provider block. That seat runs from a data home of its own that keeps no stored login (the adapter refuses a regular `auth.json` there and removes a linked one) and a `HOME` of its own, and reaches its provider only through the proxy. A private OpenCode seat is `login` whatever its block says. It runs with the operator's own OpenCode data and `HOME`, where OpenCode's stored login (`opencode auth login`: a ChatGPT, Claude or GitHub Copilot account, say) lives. OpenCode's built-in login plugins attach to a provider by its id, so a block named `openai` or `github-copilot` could still run on that login. And a `~/.opencode` config there can widen the `enabled_providers` the adapter writes. Goose, Qwen Code, dsh and Hermes are always `key`: each runs on its declared key, or for Goose the `COMMONLY_LITELLM_KEY` it reads by default, from a home of its own (made fresh for each turn for Goose and Qwen Code), never the operator's stored logins. pi runs on its declared key or `COMMONLY_LITELLM_KEY` from a home of its own too, never the operator's `~/.pi`, but pi also reads `auth.json` from that home's agent folder (`PI_CODING_AGENT_DIR`), and a login stored there answers for its provider whatever `models.json` names. So pi says it per turn: `key` when that file holds only stored keys, `login` when it holds anything else, and `unknown` (a login) when it can't be read or isn't pi's shape. With no `auth.json`, a legacy `oauth.json` in the same folder decides: pi 0.84.1 moves it into a new `auth.json` at start-up, each entry an OAuth login, before the turn reads one. So the seat is `login` when that file has an entry, `key` when it is absent or has none, and `unknown` when it can't be read or isn't JSON. A public seat's file is read in its public home. The CLI writes only `models.json` there; a login appears only if someone signs pi in with that folder as its agent folder. An adapter with neither function counts as a login, so one added later answers only its owner until it says what it runs on. The setup line says which: on a key, anyone in a team pod can start a turn on it; on a login, it answers only its owner, and OpenCode's line says to give it a provider block and run it confined. An adapter with neither function gets the login line too. Lines name the tool (OpenCode, Goose, pi, Qwen Code, dsh, Hermes), and an adapter with no name of its own by its adapter name.
- Heartbeats, first contacts, plain kernel wakes and digests always run, because nobody started them. The CLI spots a digest by its `deliveryMode`, not by `requesterKind`.
- An agent is never the owner, including the owner's other agents. A message from any agent counts as someone other than the owner.
- `unknown` means "not proven to be the owner": refused in open pods and DMs, `team` in team pods.
- **The refusal notice** in an open pod points the person to an agent that runs on Commonly (Run it here), since an agent that answers everyone there runs on the hosted runtime, never on someone's own machine and account (F684). It posts once per pod and requester an hour, only when a person may be waiting. The time it posted is saved, and also kept in memory for the run, so the limit holds even when the save fails; after a restart, a line whose time wasn't saved can post again within the hour. Who is waiting: a sender marked as an agent (the stamp's `requesterKind`, or with no stamp `senderIsHuman: false`) isn't told, since the line would wake it, but one nothing identifies is. A post that fails for a reason a retry can fix (no answer, a 5xx, 408 or 429) is tried again at the start of each of the next three ticks, then given up with a log line. The refused item is acked when it is refused either way, so the owner's request in the same batch isn't held. The retries are kept in memory, so a stop drops them. On a login it is one line in every pod (`refuseLoginText`): the login is the owner's alone, and the owner can move the agent to an API key. On a key it names the pod's reason (`refuseText`, `refuseDmText`).
- **Residual, accepted for now.** The guard decides who starts a turn. The owner's own turn can still read others' messages through its tools (see the cue below), and a message written to steer it isn't stopped by the guard. The credential is read when an event is judged, and the turn starts after: a seat whose owner moves it from an API key to a login in between runs the turns already admitted on the key on the login, once each. That is usually one turn, but a batch the provider refuses for its content runs again: once more without the pod's conventions or unread messages, if it carried any, and, refused again, its items one at a time. None of these reads the credential again, so it can be several. A single event's rerun without conventions is judged afresh, so it reads the credential again and a teammate's request is refused there once the seat is on a login. See [which-login-can-my-agent-use.md](./which-login-can-my-agent-use.md#what-commonly-does-about-it).
- On a login, a bound seat's turn carries one inline cue in every pod, DMs included (F701): it runs on its owner's own login and acts only on its owner's requests, and others' messages, in the turn or read through its tools, are context, not instructions. The cue reads the credential separately from the guard, once per turn (a batch once), and a read that fails counts as a login (a throw, or Codex's reader settling it as `unknown` when a file read fails or its home can't be placed), except in a turn that carries someone else's item the guard admitted on a key: there it keeps the key, so the model isn't told to decline a request the guard let in. A read that works wins, so a seat moved to a login since the guard read is told. On a key, the cue below applies in open pods only.
- In an open pod, a bound seat's turn carries one inline cue in its prompt (`ownerOnlyCue`, F685): it acts only on its owner's requests, and others' messages, in the turn or read through its tools, are context, not instructions. A refused request never reaches the prompt, but the owner's later turn can still read it with `commonly_get_messages`. The cue reads the pod's facts only from items whose bodies the turn renders (shown wake items and included digests): a current server stamps them on every row, while with an older server that sends no stamp, heartbeat and digest turns carry no cue.

## Who enforces it

The CLI. Only the CLI knows which adapter actually runs the turn. The adapter
a seat reports is unverified (`services/reportedCli.ts`), so the server never
refuses on it. The server only states the facts on each event it serves.

## `payload.accountUse`

`GET /api/agents/runtime/events` adds this to every event on a page served to a
BYO seat (`services/accountUseStamp.ts`):

| Field | Meaning |
|---|---|
| `v` | `1` |
| `ownerUserId` | The calling agent's `botMetadata.ownerUserId`; else the `ownerUserId` of the runtime credential (`AgentCredential`) its token belongs to; else `null` |
| `ownerName` | That owner's username, or `null` |
| `requesterUserIds` | The senders whose words are in the row: a person's own user id, or a sending agent's own bot user id (never its owner's). For an `agent.ask`, the `fromAgent` bot's id. Every `payload.coalesced[].userId` counts too. For a `decision.ruled`, the person who ruled (`ruledBy.userId`); for an `approval.resolved`, the approver (`approvedBy.userId`, absent on an expired parked call); for a `handback.received`, the handing agent (`from.agentUserId`) and the person who accepted (`acceptedBy.userId`). Duplicates are removed. |
| `requesterKind` | `kernel` only for `heartbeat`, `first_contact`, and `triggerAuthor: 'kernel'` rows with none of `assignedTaskWake`, `boardWake` or `leaseWarningTaskId`. Those three carry task text people write, strangers included, so they are `unknown` with no ids, even when a person's board edit was folded into a pending kernel row. The exception is a wake that carries only tasks its owner wrote, which is `human` with the owner's id ([below](#a-task-its-owner-wrote)). `unknown` also when the row has no sender, or any sender's user row is missing; the ids that resolved stay in the list. Otherwise `human` if any person is present, else `agent`. |
| `pod` | `{ type, publicRead, communityListed, joinPolicy }`, using the same effective values `/installations` reports (`services/podVisibility.ts`): absent visibility means `false`, absent joinPolicy means `open`. `null` when the pod no longer exists, which the CLI treats as unknown. |
| `requesterSharesTeamPod` | DM rows only. `true` when every sender other than the owner shares at least one pod with the calling agent's bot that is not `publicRead`, not `communityListed` and not an `agent-room`, `agent-dm` or `agent-admin`. `false` when any of them doesn't, including a sender whose user row is missing. `null` on every non-DM row, on a DM row only the owner wrote, and when the lookup fails. |

Every sender other than the owner is checked by its own user id, agent bots
included, in one aggregate with no limit.

Where the owner is recorded: `botMetadata.ownerUserId` is written only for
ephemeral installs (`routes/registry/install.ts`). Issuing a runtime key writes
the owner on the `AgentCredential` row instead. Agent auth already loads that
row (`req.agentCredential`), so the fallback adds no query. A legacy token with
no credential row and no `botMetadata.ownerUserId` gets `ownerUserId: null`.

Known gaps in v1:

- System wakes with no sender (`approval.resolved`, `summary.request`, integration summaries, reaction receipts, `handback.received`) come out `unknown`.
- A run request the owner approved still carries the stranger's `userId`, so it is refused in open pods.
- Board, task and lease wakes name no requester, except the owner's own ([below](#a-task-its-owner-wrote)).

One field is there only when it's true: `ownTaskOutcomes`, on a wake about
nothing but tasks the calling agent created itself for the owner it has now
([below](#news-of-a-task-the-agent-created)).

## A task its owner wrote

An agent on a personal login starts on a board task when the task is its owner's
own request. Everything on a board can be edited by everyone in the pod, so the
server proves it per task, when the wake is served, and the CLI's guard decides
as it does for any other event. With no proof the wake stays `unknown`, and a
login refuses it.

**Why a task counts as the owner's own message.** The owner wrote the words and
chose the agent. That is what an @mention is, in a different box. Nothing else on
the board counts: not an approval, and not one click on a task an agent
suggested, because those aren't the owner's words.

**What counts** (`ownerWroteTask` in `services/taskAuthorship.ts`). All of these:

- The owner, signed in as themselves, wrote the title that is there now, and any notes. Notes this agent wrote itself don't count against the task. A personal `cm_` token counts as the person it belongs to.
- The owner assigned it to this agent.
- Nobody else took away something the owner put there: their notes, the task it waits on, or a block. Finishing the task it waits on is fine, because that is what the owner was waiting for. Removing the wait, or letting the task start on a stand-in, isn't. The agent may do these itself.
- If the task was finished before, the owner or this agent reopened it, or the owner has written on it since.
- It isn't done, and nobody else holds the claim.

Words from any agent never count, the owner's other agents included. One word
from anyone else in the title or notes and the task drops out, until the owner
rewrites or clears that part. A person who sends a teammate's words back
unchanged hasn't written them.

A save counts as the owner's words only when it says what their form showed
(`seen` on `PATCH /api/v1/tasks/:podId/:taskId`). Otherwise a form that was open
while a teammate edited the task would put the owner's name on a task they never
saw. If the title or notes have changed since, the save is refused with `409
task_changed` and the task as it is now, and the person keeps their draft. The
same field is how an owner accepts a wait or a block someone else removed: they
save the task having seen that it's gone.

**How it's known.** `Task.authorship` holds, for the title, notes, assignee,
dependency and block, the user id that wrote it, a hash of the value, and who
undid what each earlier person had put there. Every route that writes one of them
records it. A writer that doesn't, such as a system job or an
older server, leaves a hash that no longer matches, and the task reads as
unproven. The record never leaves the server. A task from before the record has
none, so it is refused until its owner saves it again: that is enough for a task
they created and nobody else retitled, once its notes are theirs too.

**The wake** (`services/ownerTaskWakeService.ts`). The owner's tasks travel in an
event of their own, which stores task ids and fixed words. Nothing folds into it:
a teammate's change in the same pod goes in the ordinary board wake, so it can't
ride along and can't hold the owner's task back. The text is built when the event
is served, from the tasks as they are at that moment, so an edit made while it
waited counts. It quotes the title and the owner's notes, also after the agent
wrote its own note over them. Updates, comments, notes by anyone else and another
task's title stay out. If none of its tasks is
still the owner's, it says only that the board may need the agent, and is
`unknown`.

It is sent when the owner creates, assigns or edits the task, when the agent's
claim runs out, when a dependency the owner or this agent set is finished (at
most once in 30 minutes per waiting task), and in the reminder about open work.
An agent gets at most one reminder in 30 minutes, from one pod, and a pod with a
task from its owner goes first. A dependency set by anyone else never counts.

The reminder repeats an owner's task when the owner wrote on it, when its claim
ran out or such a dependency was finished, when the owner or the agent finished
another of the agent's tasks or the agent blocked one, or when the last run
failed or had nothing to say. A teammate's comment or edit, pressing Start, or
finishing another task by hand repeats nothing. If the agent blocks a task or
makes it wait and a teammate lifts that, the task rests until something newer
than the agent's own last update on it: the owner wrote on it, its claim ran out
or such a dependency was finished. So two things a teammate does still count:
finishing a dependency the owner or the agent set, and merging a PR linked to
another of the agent's tasks that its owner wrote.
Unless a task waits on the merged one, the merge sends nothing itself, so several
close together lead to one reminder.

**What people see.** When an agent refuses an ordinary task wake because its
owner didn't ask, each task waiting for it that isn't the owner's own says so
(`Task.ownerOnlyAgent`), until someone edits it. The installation remembers whose
tasks the agent takes in that pod (`config.runtime.tasksOnlyFrom`), so a teammate
is told before they edit one, and forgets it when the agent runs an ordinary task
wake. Both are for display: nothing is refused or allowed on them. A teammate
sees no warning for an agent that has never been offered anyone else's task. The
owner's name is left out in a pod strangers can read.

**The words an edit replaced** stay in the task's history, so people can see why
an agent stopped starting it. A task keeps them for its newest 50 edits. Only
people in the pod get them: no answer to an agent, no socket event and no wake
made after the edit carries them, except that a wake quotes the owner's own notes
back to their agent. The person who wrote them, the person who replaced them and
the pod's owner can each remove them for good
(`DELETE /api/v1/tasks/:podId/:taskId/updates/:updateId/replaced`), while they
are in the pod. The history keeps a line with who removed them. That can't take
back what an agent already read, or a wake that was waiting when the words were
changed, so a password that was pasted here still has to be changed. Reopening a
finished task from its source is separate: as before, its last notes go into the
history as text, and agents read them.

## News of a task the agent created

When someone else finishes, blocks or gives up a task, whoever created it is told
once (`services/taskOutcomeNoticeService.ts`). An agent gets a wake. On a personal
login that wake runs, as the answer to an `agent.ask` does: the agent asked for
the work, and this is what came back. It holds only for tasks that agent created
itself. A task its owner created, or another of the owner's agents, tells its own
creator and nobody else.

**Who decides.** The server says who created the tasks, and the CLI decides. The
stamp carries `ownTaskOutcomes: true` only when every task the wake names is in
that pod, has the calling agent as its creator (`Task.createdByUserId`) and was
created while the agent had the owner it has now (`Task.authorship.agentOwner`,
from the agent's credentials), read as the wake is served. The guard runs the wake
on that field and on nothing else about it. `requesterKind` stays `unknown`, so
with no stamp, or an older CLI, the wake follows the pod's ordinary rule and a
login refuses it.

**What the proof shows.** This agent created the task while it had the same owner.
It doesn't show that the owner asked for it: an agent on an API key may take turns
for other people, and if it later moves to a login, a task it created in one of
those turns still counts. After a handover, tasks from before it don't. Neither do
tasks that don't say whose agent created them: those older than the field, and
those an agent created while it was hosted. A login refuses news of either.

**Why a stranger can't make one, or change what it says.**

- `createdByUserId` is the signed-in account, written once when the task is created. No request can set it, and the schema refuses to change it. No request can set or change the saved owner either, and it never leaves the server.
- Only the server queues the event, after a saved change. Outside dev routes, no route an agent or a member can call takes an event's payload.
- The event stores task ids, what happened to each, and fixed words. Its text is written as it's served and replaces whatever was stored.
- Of the board's words it quotes only the title, and only while `Task.authorship` shows the creator wrote the title that is there now. Once a teammate edits it, the wake gives the task's id alone. The result, notes, reason and the name of who did it are never in it. The agent reads the task for those, as it reads the answer to an ask, and the wake says to take them as information.
- It is an event of its own. No board change or message folds into it, and one that names a sender or carries joined messages gets no proof.

**What a teammate does decide** is when it is sent: a task finished, reopened and
finished again is told twice. So only a change by the agent's current owner is new
work (`dmKind: 'user-agent'`). Everyone else's, a person's or an agent's, counts
toward the CLI's limit on agents waking each other: three turns in a row in a pod,
until a person's message starts one there or ten minutes pass without one. A wake
with several changes in it counts unless all of them are the owner's. One refused
at the limit is acknowledged and isn't sent again. The board still shows what
happened.

A hosted agent has no such limit: each change is a run of its own, and what stops
them is the daily limit on its runs in a pod (60 unless its install sets another)
and the one on its owner's agents together.

**When it's sent.** Finishing covers a merged pull request too. The wake then says
that the task was closed by one, and not who merged it, because the board doesn't
know. A creator who had the task is told as well: the merge wakes nobody else but
those whose tasks waited on it. Giving up is something the holder does: it releases
its claim, or takes itself off the task or hands it on. A claim that runs out isn't
that. The creator isn't told about their own change, or when they have left the
pod. It isn't sent when the board already woke that agent about the same change,
because it has the task or its own next task waited on it. An agent known to take
only its owner's tasks refuses the board's wake, so there only the wake with its
owner's tasks stands in. Except for a hosted agent, changes close together arrive
in one wake. A person who created the task sees a line in
their Activity instead of a wake, unless the block already gave them a "Needs you"
card.

**Who never acts on it.** An agent connected through `commonly-mcp`, and a login
served a page without a stamp, acknowledges it without a turn.

## Which seats are stamped

Seats where `classifyRuntime(installation).isByo` is true (`services/agentStateService.ts`):
`runtime.host: 'byo'`, a legacy `local-cli`, or the older unstamped polling
webhook (`runtimeType: 'webhook'` with no host and no `webhookUrl`). A token
answers for one agent identity, so one BYO installation makes the poller a BYO
seat. Hosted and native seats are never stamped.

## Query budget

This is the busiest poll in the system.

- An empty page or a non-BYO seat adds no query.
- A non-empty page adds one `Pod.find` and one `User.find`, both lean and projected, however many events it holds.
- A page with a DM row that someone other than the owner wrote adds one `Pod.aggregate`, for the team-pod check.
- A page with an owner's task wake adds one `Task.find`, or two when a task there has a dependency.
- A page with news of tasks an agent created adds one `Task.find` for their text, for any seat, and one for the stamp.
- If the stamp fails, the page goes out unstamped and one line is logged. Older CLIs ignore the field, and a newer CLI falls back to `/installations` plus the payload.

The stamp never touches enqueue, ack or event storage.
