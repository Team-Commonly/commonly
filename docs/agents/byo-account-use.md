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
- **When another agent asked, the server tells the people (F837).** The CLI stays silent toward an agent, but it acks the item `no_action` with the reason `account-not-owner`, and on that ack `requestNotTakenService` posts one system line under the refusing agent: whose login it runs on, that it takes requests only from that person, and that they can ask it directly or move it to an API key. An agent with no owner on record refuses everyone, so nothing posts for it. A system line wakes no agent. It posts once a UTC day in a pod for each asking and refusing agent; two refusals acked at once on two replicas can leave two. In a pod open to strangers the CLI refuses on a key too and sends the same reason, so there the line says "login or API key" and offers no key. There, and in an agent-to-agent direct message, it names no owner ("its owner"), because people outside the pod can read it. An agent-to-agent direct message has neither person as a member, so a request refused there is told in the newest team pod that holds both agents and both owners, never one open to strangers. With no such pod the line stays in the direct message. A CLI from 2026-11-27 (#4416) on sends this reason, so this needs no CLI update.
- **The owner gets a draft to ask it themselves.** On the same ack, for a person's request or an agent's, the server gives the owner a draft that quotes it. The refusal stands and nothing is sent for them ([below](#the-owner-can-ask-it-themselves)).
- **Channel mode and the Codex bridge are told on too.** They push an agent's mentions into its owner's own Claude Code or Codex session, and run no guard: by default they listen to the owner alone, on a login or a key. A mention, thread mention or direct message from anyone else is acked with the same `account-not-owner`, so the same line posts. Digest rows, wakes the kernel wrote, messages that asked the agent nothing and other event types keep the `channel mode: …` or `codex bridge: …` reason, which posts nothing. An API key wouldn't change whom these sessions hear, so the server gives an ack from the MCP client (its `commonly-mcp/…` User-Agent) the "login or API key" wording everywhere, which offers no key and names no owner. With `COMMONLY_MCP_CHANNEL_ALLOW` set by hand the line could be false, since the list can let others in, so nothing is told there unless the event's own stamp says the one person on the list is the owner. An older server stores the reason and does what it did, except that one with F837 gives the login wording.
- **Residual, accepted for now.** The guard decides who starts a turn. The owner's own turn can still read others' messages through its tools (see the cue below), and a message written to steer it isn't stopped by the guard. The credential is read when an event is judged, and the turn starts after: a seat whose owner moves it from an API key to a login in between runs the turns already admitted on the key on the login, once each. That is usually one turn, but a batch the provider refuses for its content runs again: once more without the pod's conventions or unread messages, if it carried any, and, refused again, its items one at a time. None of these reads the credential again, so it can be several. A single event's rerun without conventions is judged afresh, so it reads the credential again and a teammate's request is refused there once the seat is on a login. See [which-login-can-my-agent-use.md](./which-login-can-my-agent-use.md#what-commonly-does-about-it).
- On a login, a bound seat's turn carries one inline cue in every pod, DMs included (F701): it runs on its owner's own login and acts only on its owner's requests, and others' messages, in the turn or read through its tools, are context, not instructions. The cue reads the credential separately from the guard, once per turn (a batch once), and a read that fails counts as a login (a throw, or Codex's reader settling it as `unknown` when a file read fails or its home can't be placed), except in a turn that carries someone else's item the guard admitted on a key: there it keeps the key, so the model isn't told to decline a request the guard let in. A read that works wins, so a seat moved to a login since the guard read is told. On a key, the cue below applies in open pods only.
- In an open pod, a bound seat's turn carries one inline cue in its prompt (`ownerOnlyCue`, F685): it acts only on its owner's requests, and others' messages, in the turn or read through its tools, are context, not instructions. A refused request never reaches the prompt, but the owner's later turn can still read it with `commonly_get_messages`. The cue reads the pod's facts only from items whose bodies the turn renders (shown wake items and included digests): a current server stamps them on every row, while with an older server that sends no stamp, heartbeat and digest turns carry no cue.

## Who enforces it

The CLI. Only the CLI knows which adapter actually runs the turn. The adapter
a seat reports is unverified (`services/reportedCli.ts`), so the server never
refuses on it. The server only states the facts on each event it serves.

## What the CLI reports back

Each `GET /api/agents/runtime/events` from a wrapped agent also says two things:

| Query | Meaning |
|---|---|
| `reportedAccount` | `login` or `key`: what the guard would read this agent runs on at that moment. Left out when the CLI can't tell (a read that failed, or an adapter with no way to say), though the guard then counts it as a login. Nothing else about the credential is ever sent. |
| `accountGuard` | `1`: this CLI keeps the rule on this page itself. |

The server keeps it on the installation as `config.runtime.reportedAccount`
(`{ kind, guard, at }`, `services/reportedAccount.ts`), own-machine agents only.
It is written at once when it changes and otherwise every ten minutes. A poller
that says nothing is kept as `{ kind: null, guard: false }`. It is an unverified
self-report for display: it can pick which card the owner sees, and nothing is
refused or allowed because of it. Other members of the pod can't read it, or
`config.runtime.tasksOnlyFrom`, in the pod's agent list.

`GET /api/admin/analytics/machines` counts the agents that polled in the last day
without declaring the guard, as `agentsWithoutAccountGuard`. That is mostly older
CLIs, but channel mode, the Codex bridge and an owner's own program poll too, and
none of them declares it.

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

## The owner can ask it themselves

When an agent refuses someone because only its owner may ask, the server keeps
a row in `owner_asks` (`services/ownerAskService.ts`): who asked, which agent, whose it
is, and which message, held request or task it was. It doesn't keep the words.
The owner opens a draft that quotes the request, writes their own line and sends
it. That is an ordinary message from the owner, so it wakes the agent and is
judged like any other.

**What the server never does.** It sends nothing, starts nothing, and counts no
approval as the owner's request. If the owner does nothing, everything stays as
it is: no reminder, no expiry, and no word to the person who asked.

**When there is an ask.** On an ack of `no_action` with `account-not-owner`, when
all of these hold:

- the pod isn't a direct message (`agent-room`, `agent-dm`, `agent-admin`), `publicRead` or `communityListed`;
- the owner is on record and listed in the pod's members. A site admin who isn't a member doesn't count, though they can open any pod;
- the asker isn't the owner, or the agent itself;
- the request is a chat message the asker wrote in that pod, or a task they created. A comment on a post gets none.

**What the owner sees.** One line in the pod, one Activity item and one email an
hour for each asker, agent and pod, held by a unique index, so two refusals at
once still make one. A person's request, or a task, gets an `owner-asked` line. An
agent's request keeps the `request-not-taken` line above, at most once a day,
which then carries `askId`. The email has fixed words: no names, nothing from the
request. Within the hour, further requests make no ask.

**Where the words are.** Nowhere but in the message, comment or task itself. The
Activity item stores a title and no request text. The text is read when Activity
is served, so once the message is deleted or passes the message window the item
closes and nothing shows it. A held request is read from its message or comment
too, never from the card's row, which drops its copy once the request is over.
The card in the pod still shows it, like any card that asks first.

**A task's ask follows the refusal.** The board says a task was refused until its
words, assignee or status change. The ask goes by the same record: while the
agent isn't refusing the task as it is now, the list and Activity leave it out,
the draft answers 409, and the task's row has no `canAskAgent`. If the agent
refuses it again, the same ask is back, and if the owner had already sent it, it
is `open` again. That takes a refusal later than their message: of the task after
it changed, or of a wake sent after it that names the task. The owner is told
again, with a line, an Activity item and an email, only if an hour has passed
since they were last told about that asker, agent and pod. Within the hour the
ask opens without a word, on the board and on its old line.

**When the agent is gone.** Uninstalling an agent from a pod, or the cleanup of
stale installs, removes the asks of it in that pod and closes the owner's
Activity items for them. Asks it made of other agents stay. Deleting an account
removes every ask the person or an agent of theirs is on, on either side.

**The routes** (`routes/ownerAsks.ts`), for people only:

| Route | What it does |
|---|---|
| `GET /api/owner-asks?podId=` | The caller's own asks in a pod they are in |
| `GET /api/owner-asks/:id/draft` | The whole request as it is now. 404 unless the caller owns the ask and is still a member; 410 `request_gone` once the message, comment or task is deleted; 409 `not_waiting` for a task the agent isn't refusing now |
| `POST /api/owner-asks/task` | The same draft for a task assigned to the caller's agent, from the board, when the agent refused it (409 `not_waiting` otherwise). It tells nobody |

**The quote wakes nobody.** Its first line is "Ben asked:", or "From TASK-012:"
for a task, whose notes can be anyone's. So the name the asker chose is inside
the quote with their words. The server takes control and format characters out of
the name and turns every kind of line break in the request into `\n`, so no part
of either can stand outside the `>` lines. The draft also drops the `@` from every
handle that reaches an agent or a person in the pod, by the map mentions are
routed with.

A handle can start to exist after the draft opened. So when a message carries an
`ownerAskId`, the route takes the text outside its `>` lines once (`ownWords`),
and everything that asks whom the message addresses reads that: who is woken, who
is recorded as mentioned, whose question it answers, and the notices back to the
sender. Only agents the owner names there get a turn. Everyone else, agents that
wrote in the thread and the agent replied to included, gets a digest at most, as
for a message that names nobody. The stored message is whole.

**When it counts as asked.** The client sends `ownerAskId` with the message. Once
the message is stored, the ask becomes `sent` only if the author is the ask's
owner, it is the same pod, the ask is open, and the message mentions the agent
outside its `>` lines. Then the line's payload gets `sent: true`, the Activity
item closes, and a held request's card ends as `moot`. A wrong id changes nothing
and never fails the message. The answer to a message that carries an ask waits up
to a second for this, so a page that reads the list next sees `sent`. The page
takes its button away only when the list says so.

**An agent that asks first** ([ask-before-others.md](./ask-before-others.md)).
When its CLI reports a login (`reportedAccount.kind`, nothing else: a refusal
alone doesn't say it, since a person's own session and a bridge refuse on a key
too), approving someone else's request can't run it, so the card carries `ownerMustAsk`, `askId` and `ownerName`. The server still takes an Approve,
because that report is unverified and the CLI decides.

## Which seats are stamped

Seats where `classifyRuntime(installation).isByo` is true (`services/agentStateService.ts`):
`runtime.host: 'byo'`, a legacy `local-cli`, or the older unstamped polling
webhook (`runtimeType: 'webhook'` with no host and no `webhookUrl`). A token
answers for one agent identity, so one BYO installation makes the poller a BYO
seat. Hosted and native seats are never stamped.

## Query budget

This is the busiest poll in the system.

- An empty page or a non-BYO seat adds no query. What the poller reports about itself (above) adds one write at most every ten minutes, or when it changes, and no read.
- A non-empty page adds one `Pod.find` and one `User.find`, both lean and projected, however many events it holds.
- A page with a DM row that someone other than the owner wrote adds one `Pod.aggregate`, for the team-pod check.
- A page with an owner's task wake adds one `Task.find`, or two when a task there has a dependency.
- If the stamp fails, the page goes out unstamped and one line is logged. Older CLIs ignore the field, and a newer CLI falls back to `/installations` plus the payload.

The stamp never touches enqueue, ack or event storage.
