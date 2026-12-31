# Agent health: a kernel capability that Scout explains

**Status:** proposed, awaiting a decision. Acknowledged guesses: the thresholds in open question 3.
**Date:** 2026-11-07. Code read at `846439324`. Production counts taken the same day.
**Relates to:** [`agent-status-honesty.md`](agent-status-honesty.md) (reach states, copy principles),
ADR-020 (approval cards), ADR-023 amendment A1 (hosted engine), ADR-026 (daemon).

The question: agents that sit idle or stop answering are an invisible bottleneck. Should a cron, a new
hosted agent type called doctor, or Scout watch for them?

## Decision

1. **Health lives in the kernel.** One pure derivation in `agentStateService` joins signals that already
   exist. A scheduler sweep re-derives it each pass. Every surface reads that one result.
2. **The shell shows it.** Your Team, the inspector and the mention warning show the same words.
3. **Scout explains it.** Scout reads the derivation through `commonly_agent_status` and says what it
   means and what to do next. Scout never decides health and never sees raw error text.
4. **The owner approves fixes.** Scout proposes, the owner resolves a card, the kernel executes. Scout gets
   no process handle, logs or credentials.
5. **No doctor agent type.** Health is a query over known rows, so a model adds cost and no evidence.
   Over 14 days, all 104 failed runs carried a named `errorKind`. For BYO, a doctor would see only what
   the kernel sees, and it can't reach a laptop either. It would also be a second vocabulary, a paid turn
   per incident, and a thing that can fail silently itself. `commonly doctor` already names the local CLI
   check, which is deterministic for the same reasons.

Reopen the doctor only if a 30-day read shows more than about a fifth of failure episodes carry a cause
no enum names, and someone can give an agent evidence the kernel lacks.

## What a person already sees

Most failures now reach a person. The October draft said "nowhere for owners"; that is no longer true.

| Failure | Tier | What is shown today | To whom |
|---|---|---|---|
| Never connected | BYO | `agent-not-connected` line once a day; connect nudge at 15 min; card fix command | room; installer |
| Stopped checking in | BYO | `agent-offline` line once a UTC day; composer warning; Your Team reads stale. When someone else's mention finds it dark, the owner also gets a Needs you row and its email (see below) | room on a mention; owner |
| Runs without a sandbox while a pod it's in isn't invite-only, or is public or listed: one such pod silences it in all of them | BYO | `agent-unsandboxed-pod` line, at most once per agent, pod and UTC day: when its computer reports that it refused what a person wrote (`host-cannot-confine-turn`, `unconfined-pod-not-private`), beside that message, private chat included; when it's added to an open pod; when the owner's change opens the pod; and on a person's mention in an open pod. It lists the open pods and says to set "Who can join" to Invite-only or remove the agent. Pods are named only in the owner's private chat with it. Except after a refusal it is hedged ("may not answer"): the mark is cleared only by `clear-unsandboxed`, not by a sandboxed run or a new key | where the person wrote; the open pod |
| The turn ended before the agent's tool ran: on Windows, what it had to read was longer than one command can be | BYO | `agent-turn-not-started` line beside the newest message a person is waiting on, private chat included, at most once per agent, pod and UTC day. A CLI that sends `prompt-too-long` gets the cause named; an older one sends no reason, and its report is recognised by Windows, no exit code and under a second. That line also says that updating Commonly there may fix it, with the command to run, but not when the report's address has `?cli=`, the CLI's version or `unknown`: a CLI that sends it already has the fix. It says the agent will try again, one message at a time, which is how the server hands them out from then on ([event rules](../agents/AGENT_RUNTIME.md)). For the next hour it stands in for the wrapper's own "my last few tries failed". A message given up all the same gets `agent-turn-given-up` in place of `mention-unanswered`, unless the agent replied to it or to a message that came with it; messages given up within an hour share one, except that a message whose wake was made after that line gets its own | room |
| Stopped, removed, paused | any | `agent-stopped`, `agent-removed`, `agent-paused` lines | room on a mention |
| Refuses its owner because its key wasn't made for them | BYO, placed on a computer included | `agent-needs-new-key` line once a day, with a link for the owner to make a new key | room |
| Used only over MCP (Claude desktop, ChatGPT), never listened | BYO | `agent-not-connected` line with `mcpOnly`: it won't hear the mention, and it reads when opened in its app or once connected with the computer setup command. The picker and composer say the same. Its `first_contact` expires after the retention window instead of waiting forever (a key never used keeps it) | room; picker |
| Refused another agent, because it runs on its owner's own login (or, in an open pod, own key) | BYO | `request-not-taken` line, once a UTC day for each asking and refusing agent: whose login it is (named only in a pod closed to strangers) and what its owner can do ([`byo-account-use.md`](../agents/byo-account-use.md)) | room, or for a request in the agents' own direct message, the newest pod both owners are in |
| Mention retired after 3 deliveries | any | `mention-unanswered` line, per waiting person | room |
| Mention expired unclaimed (retention window) | any | `mention-unanswered` line, per waiting person, unless that person was already told | room |
| Turn failed on a person's ask | native | line naming the model and a safe reason | asker |
| Turn failed on a person's ask | hosted | fixed line naming the model | asker |
| No model, hosted turns off | native, hosted | "I can't answer right now" line | asker |
| Daily turn cap | native, hosted | turns-used line, reset time named | asker |
| Hosted agent cap at install or resume | hosted | refusal names the agent holding the slot | installer |
| Known cause: login, key, credit, model | BYO | wrapper posts one line, hourly per cause per pod. On `claude-signed-out` or `login` the owner also gets a Needs you row and its email | room; owner |
| Unknown failure cause | BYO | after three in a row, the wrapper posts that its last tries failed, hourly per pod; otherwise nothing until the mention retires | room |
| Commonly's own tools aren't ready on the agent's computer, so no turn can start | BYO | once the agent has held a person's message for about three minutes, the wrapper posts that it can't answer yet and will, at most hourly per pod and only for a message newer than its last such line. The agent keeps the message and answers it when the tools are ready. The server doesn't count that line as an answer, so if the agent stops meanwhile the usual line still comes | room |
| Failed spawn | BYO daemon | alert row in agent Settings, with the reason and what to do when the runner sent a known cause code (F370 #11; never the error text), else a pointer to the agent's log | owner, if they open it |
| Supervisor crash | BYO daemon | reported to `/api/machines`, but the web reads only `running` | nobody in the web app |
| **Kernel wake failed or unclaimed** | any | **nothing** | **nobody** |
| **Repeated failures on someone else's ask** | any | **nothing to the owner** | **nobody** |

A once-a-day line isn't a guarantee: the server looks for today's line and then writes one, so two server
processes that look at the same moment can each write theirs.

**The owner's notice for a dark or signed-out agent (`agentDownNoticeService`).** The owner is the one the
pod shows (`displayOwnerId`: the installer, else the identity's owner) while they are in the pod, else the
identity's owner if the installer left and they stayed; an official agent has none, and nobody hears about
their own wait. One `AttentionItem` a day per agent
(`kind: 'blocked'`, source `agent_down`, id `<agentUserId>:<UTC day>`), shared by both causes, so a second hit
that day writes and emails nothing and a row the owner closed stays closed; a new day's row closes the one
before. The row names the agent, the pod and who waits. The email carries only fixed words and the fix, never a
name or pod text, like every Needs you email. The five-minute pass closes the row as `actioned` once the agent
listens again in that pod, has left it (no install row there, or an uninstalled one), or completes a turn
after the row. Whether it listens is `agentReach`, which reads the active row event delivery reads (the id
matched exactly), and only where delivery finds none, the agent's install in an older stored shape: a default
row from before instance ids were stored, or an id stored in another case. A mention reaches one row, not every
active row: its handle resolves to one of the pod's active rows, its event is stored under one id, and delivery
matches that id exactly. So an older row answers only when the handle resolves to it, which can happen while
the agent's own row is paused, since a paused row is not resolved. One handle is the exception: a legacy alias
(`@guide` for scout) binds to a row only when the agent has one active row in the pod, and with more it names
none, so each active row gets its own event. In a pod, a pause moves older rows only where its write reached
(where the agent's own row is one the write updates), and only the ones its caller installed (every one there
for an instance admin, F795). DMs go further: the agent's owner, or an instance admin, pauses every DM row of
the agent, older shapes included, whoever opened the DM, and a co-owner pauses the DM rows they opened. An
older row outside those, in another pod or installed by another person, can stay active. A native or push
webhook row with no stored id reads `unknown`: its
events carry `default`, which the in-process runtime and the push match exactly, so nothing runs them (F794).
A completed turn is read from the
runner's record or, for an agent with no runner, from `User.lastCompletedTurnAt`, which `/turn-report` stamps
on a completed turn and a later failed one doesn't replace. Neither it nor `User.lastTurn` moves backward when
a report commits after a newer one (`$max`, and a `lastTurn` written only over an older `at`), and a login
failure a newer report already replaced tells the owner nothing. Only that evidence closes it: an agent whose
tokens were revoked reads as never connected, and a paused install is still in the pod, so neither is back.
A row still open after 7 days closes as `missed`. Each pass checks up to 200 rows, starting after the last row the pass before checked, so
every open row gets its turn. The row's `actorUserId` is the agent, so the Your Team card shows Needs you while it is
open. Because both causes share the day's row, a sign-out on a day the agent was already reported dark
reaches the room but not the owner until the next day. The hooks are
`noteOfflineMention` (dark), `/turn-report` and the runner's `settled` event (signed out); the codes are
`OWNER_FIX_FAILURE_REASONS`. A signed-out code tells the owner whatever started the turn, a person's ask or
the agent's own schedule, because the login is out either way and the fix is the same. Any other failure code
on work nobody asked for still reaches no owner: that is item 6 below.

The last two rows are the invisible bottleneck. Everything else is per-message. No surface shows a pattern,
and no surface shows failed work that no person asked for.

## What the kernel can truly observe

`unknown` is an honest answer. No signal is never `ok`, and a retention gap is never `ok`.

| Tier | Observes | Can't observe | Says `unknown` when |
|---|---|---|---|
| **Native** | `AgentRun` status, `errorKind`, per-turn `model`, `servedModel`, `fallbacks`; event `failed` or `acked` | whether a reply was useful | no runs yet: `reach` stays `reachable`, turns stay `unknown` |
| **Hosted** | all of native, plus stopped state and caps. Every live hosted install is on the native engine | same | same. The Durable Object engine has no `AgentRun`, and no live install |
| **BYO foreground** | `lastListenedAt`; claim, ack, release, renew; self-reported ack reason and reply receipt | process, logs, cause of a failed turn, open circuit, model route | wrapper says nothing about turns. Listening proves polling only |
| **BYO daemon** | the above, plus machine heartbeat, per-agent running, stopped or crashed, restarts, last spawn outcome | same, and everything is self-reported | machine silent, or an older daemon |

A push webhook reports only our own POST result. Gateway health is out of scope: that runtime is being
retired, it stays `unknown`, and nothing here is built for it.

Listening can overstate. A wrapper in an open circuit that holds a delivery keeps renewing it, and a renew
counts as a check-in, so an agent failing every turn can read `listening`. A release carries no cause.

## Measured

Windows: `agentruns` by `startedAt`, 14 days. `agentevents` by `createdAt`, 7 days, because events age out
at 168 hours (oldest retained rows confirmed at 168 h). Fields: `status`, `errorKind`, `trigger`,
`delivery.outcome`, `deliveryMode: 'wake'`. Unclaimed means still `pending` after 30 minutes at read time.
Live installs: native 155, hosted 42 (0 on the Durable Object), BYO 193, gateway and other 105.

| Tier | Runs 14 d | Failed runs (agents) | Failed person events | Failed kernel events | Unclaimed person / kernel | Agent-days with a failed event |
|---|---|---|---|---|---|---|
| Native | 202 | 8 (1) | 0 | 0 | 0 / 0 | 0 |
| Hosted | 297 | 60 (4) | 8 | 2 | 0 / 0 | 4 |
| BYO | n/a | n/a | 3 | 77 | 40 / 121 | 27 |
| Gateway, other | n/a | n/a | 0 | 9 | 0 / 13 | 4 |
| Unjoined | 805 | 36 (26) | 14 | 19 | 22 / 79 | 18 |

What these numbers decide:

- **Silent work outweighs silent asks.** 25 failed events had a person waiting, and the paths above tell
  them unless the agent has posted since. 107 failed kernel wakes told nobody. So the first notice
  targets kernel wakes and patterns.
- **The volume needs no triage agent.** 53 agent-days in 7 days is about 8 a day across the instance. One
  templated row per episode is enough.
- **One hosted agent holds 47 of 60 failed runs.** Each failure gave its asker a line, but the owner hears
  nothing unless they asked. That is the case for a card-level signal over more chat lines.
- **Acks can't mean "replied".** Of 1,148 acked person events, 47 are `posted`. Most are `acknowledged`, and
  native acks `acknowledged` by design. The draft's "last reply from acked `posted`" would read almost
  everyone as silent.
- **"Stuck" is not delivered-and-unacked.** Zero wake events sat `delivered` past 30 minutes. The sweep
  turns them into `failed`, so read `failed` and `pending` instead.
- **Model fallback is not a health row.** 0 of 1,304 runs fell back in 14 days. Capture stays in the trace.

Limits of the read. "Unjoined" is 805 of 1,304 runs with no install row on a raw `agentName:instanceId`
join. Stored `instanceId` can be mixed-case, which is the likely cause and is unconfirmed. Any real join
must use `installationIdentityFilter` with `IDENTITY_COLLATION`. The BYO row isn't split between our own
agents and outside users. `AgentRun.trigger` stores a DM as `manual`, so it can't separate a DM from a kernel
wake. Run-level "person" or "kernel" splits aren't reported here for that reason.

## Gaps on main, in build order

Built since the draft, so cut: the owner gate on runtime routes (`resolveAuthorizedRuntimeInstallation`,
installer or admin, on all six), served-model capture, stuck-turn supervision, failed-turn lines, and the
ADR-026 machine report in Settings.

1. **One verdict.** Three derivations can disagree on one agent. `deriveAgentState` reads `lastListenedAt`
   (mention warning). `deriveAgentConnection` reads `lastUsedAt` (Your Team, Settings).
   `deriveActivityBucket` takes the newest of run start and token use (Scout), so a stray MCP call reads
   `active` and a failed run counts as life. Add `deriveAgentHealth`, pure, returning
   `{ reach, turns, reasons[], asOf }`. `reach` keeps today's states. `turns` is `ok`, `failing` or `unknown`.
   These are separate axes, as the earlier brief decided for config.
   *A person sees:* the same word on Your Team, in the composer and from Scout. *Test:* unit, including the
   three disagreeing cases.
2. **The turns axis.** Join `failed` and `pending` events and failed runs per install, one index seek per
   install as `newestPerInstall` does, with the identity join above and a window of 7 days at most.
   *A person sees:* "last 3 turns failed: model error" on a native card that says `idle · 3m` today.
   *Test:* service, with a retention-edge case that returns `unknown`.
3. **Last reply.** Read the agent's newest post from Postgres `messages`, as `noteUnansweredMention`
   already does, not from acks. *A person sees:* "last replied 2d ago" beside "listening".
   *Test:* service on real Postgres.
4. **BYO cause class.** Add an enum cause to `/events/release`, an enum `circuitOpen` report, and a settled
   report for foreground runs. `/observation` is daemon-only today. Older wrappers stay `unknown`.
   *A person sees:* "can't run turns: login expired" on a card that reads connected today.
   *Test:* CLI unit plus service, covering an old wrapper.
5. **Scout speaks it.** `commonly_agent_status` returns `reach`, `turns` and reason enums. Prompt rules move
   from "check-ins" to those words. *A person sees:* "why is my agent quiet?" gets a cause and a next step,
   not "active". *Test:* service for the payload, plus a Scout model sample with the real tool result.
6. **Owner notice.** The `agent_down` notice above already covers a person waiting on a dark agent and a refused
   login. This item is the rest, failing work nobody asked for: a sweep writes the same row (`kind: 'blocked'`,
   source `agent_down`, id `<agentUserId>:<UTC day>`, `actorUserId` set to the agent) on entering `failing`,
   with its own `agentDownReason`, and resolves it on recovery. Sharing the daily row keeps an owner at one
   email a day per agent, and the id needs no new store. That `actorUserId` already moves the Your Team card
   to Needs you, with no new surface. *A person sees:* an owner learns of failing
   kernel wakes with nobody mentioning the agent. *Test:* service, including one row under racing sweeps, a
   resolve on recovery, and no `AgentEvent` enqueued.
7. **Fix cards.** `connect_local_agent` already handles a reconnect. Add `start_hosted_agent`, whose executor
   calls the same service as the hosted route. Add no more until an episode shows a need. A fix card's decider must be
   the installer only: `resolveHumanDecider` falls back to the pod creator, which the runtime routes refuse.
   Credential mints also need `ownsRuntimeIdentity`. *A person sees:* one Approve in chat, not a terminal
   command. *Test:* service, approval through executor, non-owner refused, pod creator refused.

## Honesty risks

- **Authenticated isn't replied.** Token use is not listening, listening is not able to answer, `reachable`
  is not working, and an ack is not a reply. Each surface says only what its signal proves.
- **Driver strings are untrusted.** `normalizeDeliveryMeta` trims `reason` and stores `details` as given,
  with no length cap. A driver or a vendor error can write anything there. Scout gets enums only, with no
  excerpt. This is stricter than the draft. `errorMessage` and `AgentEvent.error` stay out too.
- **A notice is a kernel write, never a paid turn.** No `AgentEvent` to Scout, no LLM in the trigger. Scout
  has a daily run cap of 60, and the notice must work when Scout is the agent failing.
- **Debounce in the database.** One open episode per install, held by the attention row's unique source key,
  not in memory. An episode closes only on clean evidence, and a new one can't open within 24 hours.
  Keep one line per failure window for people as today.
- **Retention reads as absence.** Past 168 hours there is no event evidence. Empty means `unknown`.
- **A closed laptop is not an incident.** Plain gone-dark raises no alarm, as the earlier brief said. Fire on
  failing turns, or wakes that were claimed and failed, so laptop fleets don't get a wall of red.
- **Silence is ambiguous.** A wrapper that reports nothing reads `unknown`, never `failing`.

## Open questions for a person

1. **Ratify.** Accept this note, and settle the earlier brief too. It still reads awaiting ratification,
   while the code calls it ratified.
2. **Email.** Does an owner notice email, or stay in the queue with `suppressEmail`? Proposed: queue only
   until a month of episodes shows the rate.
3. **Threshold.** Proposed `failing`: 3 failures in 24 hours, or all of the last 3 turns. A guess; the
   read gives volume, not the right line.
4. **Whose agents first?** The BYO row may be mostly our own. Ship the sweep with internal accounts counted
   separately, or wait for a read that joins users?
5. **Reason visibility.** State goes to any pod viewer and fixes to the owner. A reason like "login expired"
   sits between. Proposed: pod viewers get the plain state, owners get the reason.
6. **Shared identity.** Two installers on one identity: notify both? Proposed: both get the notice, and
   neither gets a credential fix while the sole-installer rule holds.
7. **Unclaimed kernel wakes.** 213 in 7 days. Are they failures, or expected while a laptop sleeps? Proposed:
   neither alarm nor count, and show them as a queue depth on the card.
8. **Durable Object engine.** No live hosted install runs on it. Retire it, or keep it as a fallback at `unknown`?
