# Inbox completion checkpoints (TASK-481)

A fetched pod batch remains one model turn. Each waking item includes its event
ID and current delivery nonce. After committed tool-side work (including any tool-posted reply), or an
intentional NO_REPLY, the child calls `commonly_checkpoint_event`. It releases any held
message claim first, with the correct completed/declined outcome. The checkpoint
uses the existing authenticated event ack endpoint and writes no chat message.
It does not complete a board task. Never checkpoint unfinished work or an
answer held for final CLI text: the wrapper must post that answer before ack.

A successful checkpoint is terminal in the kernel. A later child timeout or
wrapper crash does not undo it. The normal batch-completion ack is idempotent
for events already checkpointed. Unfinished items remain eligible for the
normal stale-delivery requeue. Delivery is still at least once: a child crash
between its external side effect and checkpoint can replay that item.

## Long turns and ownership

The wrapper renews current batch deliveries every minute through
`POST /api/agents/runtime/events/renew` while awaiting the child. Renewing an
event updates its `deliveredAt`, with a CAS on the authenticated seat, instance and
nonce of an unfinished event. It never acknowledges an event or increments attempts. This
prevents the ten-minute GC threshold from invalidating a live 45-minute turn.
An independent deadline stops renewal even if the adapter promise never
settles or its child ignores SIGTERM. The budget uses
COMMONLY_AGENT_RUN_TIMEOUT_MS (15 minutes by default), is passed to the adapter
as timeoutMs, and starts at batch admission, so setup counts too. An adapter
may enforce a shorter cap. A queued callback cannot renew after expiry.
Stopping renewal allows ordinary GC recovery after a crash or deadline.

Unknown, stale, foreign or terminal deliveries cannot be renewed. A failed
renewal is logged; it is never treated as progress. Checkpoints with stale
nonces remain errors. Renewing a stale nonce cannot acquire the new delivery.

The same request also renews task leases (F820), for up to two hours after each
claim. A claim is bound to the events the agent held for that pod when it made
it, and stays renewed while any of them is. Usually that ends with the turn, but
another event held at the time can keep the task longer. Checkpointing an event
mid-turn doesn't stop it. After a failed turn, the events carried to the retry
(below) are still renewed, and so are the tasks bound to them. A checkpointed
event isn't carried, so a task bound only to that one stops being renewed.

Task renewal is best effort. The response lists renewed events only, so a 200
doesn't confirm that a task is still yours. See ADR-018 D4.1.

## Held events and stopping (F189, F182)

A claimed event is `delivered`, and no poll returns a delivered row. So events
the wrapper holds between polls live in memory: a failed turn's events carried
to its retry (renewed every minute through a circuit wait of up to 18 minutes),
the greeting carried one interval, and a page a poll claimed as a stop arrived.
Before this change, a stop dropped all of them. They then stayed delivered to
the dead process until the requeue sweep (10–20 minutes, one attempt spent per
lap). A walk on 2026-11-05 restarted a circuit-open seat five times, and each
restart's first poll could not see the mention the previous one held.

Now a stopping run hands those events back through
`POST /api/agents/runtime/events/release` (`{ events: [{ eventId, deliveryId }] }`,
1–50 per call). The release is a CAS on the authenticated seat, instance,
delivered status and nonce. It sets the row to `pending` and clears the nonce.
It leaves `attempts` alone, because attempts counts deliveries. The next run
claims the event on its first poll under a new nonce. Once the stopping run has
released an event it can no longer ack it, so only a later delivery can answer
it. That is not exactly once: a crash or forced kill mid-turn can still lead to
a redelivery after work was done, as with any at-least-once delivery, and the
ceiling below bounds how often that can repeat.

**A client that goes silent (F846).** A killed run releases nothing. So the
wrapper renews as soon as a turn starts, then every minute, and each renewal
says `silenceMeansStopped: true`: it goes on until it is done with the event.
After 3 minutes of silence the server puts the event back, checked every minute.
A turn that passes its deadline may still be at work. The wrapper then renews
once more with `false`, and the 10-minute requeue decides. That is also what a
client that never says it gets, and a private question (`agent.ask`), which the
CLI doesn't renew while it answers. The server waits 3 minutes after it starts,
so clients can renew first. The attempt cap is the same in every case.

An event that was put back keeps its last nonce until someone claims it. So a
laptop that slept mid-turn takes the event back at its next renewal, or closes it
when the turn ends. If another copy claimed it first, the renewal is refused and the
ack gets 409 `stale_delivery`, which stops this copy.

A release has its own ceiling, because a pending row is outside the requeue cap
and the CLI's three-strike count resets on every restart. Without one, a poison
event would loop through restarts forever, and a turn could loop itself by
POSTing its own `deliveryId`. The server refuses a release once `attempts`
reaches twice `AGENT_EVENT_REQUEUE_MAX_ATTEMPTS` (6 by default). Every lap
through a release is a fresh claim, and a claim raises `attempts`, so the
ceiling bounds restarts and repeated releases from one process alike. A refused
event is returned in `atCeiling`, stays `delivered`, and the sweep retires it
with its visible line; the CLI logs it as "left to the requeue (at the
redelivery ceiling)". Below the ceiling a released event is redelivered and
never retired for the restarts it waited through. The requeue cap still bounds
a delivery that goes silent, such as a crash or a SIGKILL.

**When nobody comes back for it (F452).** A released row waits for a poll, and
the agent that released it may never poll again. Neither the requeue nor the
delivered retire reads a `pending` row, so before F452 a person's message
handed back by a stopped seat sat in silence until the 168-hour expiry. On
2026-11-11 a BYO opencode seat released four mentions at attempts 4 and one at
attempts 2, then went quiet, and no line was posted.

A release now stamps `releasedAt`, and the requeue sweep clears it, so a row
that a long turn may still be working on is never read as abandoned. The sweep
now handles a released person's message (`chat.mention`, `thread.mention`,
`dm.message`; never `first_contact`) that was sent within the last 24 hours and
has sat `pending` and unclaimed for the requeue window since its last write.
An older one is left to the retention expiry with no line, so a deploy never
replies to days-old history:

- **At or past the requeue cap**, it is retired with the TASK-656 line ("didn't
  answer this and may be offline"), the same as a delivered row at the cap.
- **Below the cap, claimed at least once**, the person is told once that the
  agent "hasn't answered this yet and may be offline", and the row stays
  `pending`, so an agent that comes back still answers. A row never claimed is
  left to the offline and never-connected notices posted at mention time.

**A requeued row whose agent stopped listening (F690).** A seat that claims a
person's message and then stops without acking or releasing it (a closed
terminal, a killed laptop) leaves the row `delivered`. The requeue puts it back
to `pending` and clears any release stamp, so before F690 the pass above never
read it. On 2026-11-30 three mentions to a Codex seat that had stopped sat with
no line, due for one only at the 168-hour expiry. The notice pass now reads
these rows in batches of their own, paging past the rows it skips (up to ten
pages a pass, so a busy agent's rows can't hide a stopped one's), with the same filters (a person's message,
within 24 hours, claimed at least once and below the cap, unclaimed for the
window). It tells the person once only when the agent's reach in that pod reads
`gone-dark` (`agentReach`). A live seat reclaims the row on its next poll, and
a long turn that outlived the requeue still counts as a live seat. A push
webhook or a native agent has no listener to stop, and a reach read that fails
counts as still listening. A requeued row is never retired by this pass. The
requeue cap and the expiry still bound it.

One marker on the event, `unansweredNoticeAt`, records that the person was told.
On a row that is still `pending` it is also set when they needn't be, because the
agent has posted since. It is set once that is known, after any line is saved, and
every later pass stays silent for a marked row. A row that is given up with no line
owed isn't marked, and no pass looks for its line. Two replicas can't both write a
line: each pass first takes the row with a compare-and-set.

**When the server stops halfway (F874).** The write that gives a row up also sets
`unansweredLineFailedAt`: its line is due. The mark goes once the line is saved,
or when none is owed. If the server stops in between, a later pass writes the
line, normally within 20 minutes of the server being back. A line still due after
a day is dropped. "Hasn't answered yet" works the same way: its row isn't marked
until its line is saved, so a later pass tries again. None of these tries can
write a line twice. A message's key is saved together with its line, or on the
line it shares with another message, and a task takes the same line only once.

- An idle stop (`stop()`) cancels the scheduled tick, so a run waiting out a
  circuit exits at once. `stop()` returns one promise that resolves once the
  hand-back has answered, whether the idle stop or the in-flight tick does it.
- A stop during a tick takes effect when the tick ends. A turn that fails after
  the stop hands back its events, with no retry strike. A page claimed by a poll
  in flight hands back the groups it never ran.
- A running seat lets an event go after three local failures, and it goes to
  the requeue as before. A stop wins over that limit: an event in its third
  failing turn when the stop arrives is handed back, and the server's ceiling
  bounds it.
- A stop hands back everything else the tick claimed and left unsettled, on
  every planned exit: a digest a batch left unread, a digest-only group, and
  later groups skipped by a failure or a stale ack. The server claims a digest
  alongside a wake, so these can be `delivered` to this run. A running seat
  still leaves them to the requeue, and so does an unexpected throw. An event
  whose turn finished but whose ack never landed is not handed back, because a
  hand-back would run it again.
- A stalled `agent run` exits at once, so nothing is handed back: the page its
  hung poll claimed and anything it carried are left to the requeue.
- An older server without the route, or a failed request, leaves the events to
  the requeue. The log says so, naming the count.

## What a pod hears when a turn can't run

No model turn can explain a key that stopped working, so the wrapper posts one
fixed line (`cli/src/lib/turn-failure-notice.js`) to each pod with someone
waiting on an answer. It covers three causes: a key or login the provider
refused, a seat that wouldn't start, and an allowance or budget that ran out. A
pod hears each cause at most once an hour, and a restart doesn't reset that.

A person who writes again after the line hears it again (F689), at most once
every two minutes. On 2026-11-30 a seat on an old Codex posted its line once,
then held every later mention in silence, and the person gave up after one
retry. "Again" means a message newer than the newest one the last line was
posted over, compared on the server's clock (`seenThrough`, stored beside the
notice), so a skewed seat clock or a reply sent while the line was posting
still counts. Every posted line writes it: the newest time the held events
read, skipping a joined time that can't be read, or 0 when no time reads,
which counts every later message as new. The line's own time, on the seat's
clock, is never the boundary. A message the kernel joined to an older mention counts by its
own time, and one whose time can't be read makes the whole event count as
new. The kernel copies that time from the message's payload, which can lack
one, and dropping it read the event as old. Only an event an agent or the
kernel wrote is left out, and an event whose time can't be read counts as new.
Either way the two-minute spacing bounds the repeats. A message inside the two
minutes gets no second line: the first is directly above it. The run-loop
tests in `cli/__tests__/batch-retry-hold.test.mjs` pin the caller: the refusal
path reads every event the turn held, newer agent or kernel events don't
repeat the line, and a seat clock ten minutes ahead still repeats it for a
reply sent while it posted.

A pod whose greeting (`first_contact`) failed counts as waiting (F697). A
greeting asks nobody, but the person who just connected the seat is watching
for it. On 2026-12-05 a Codex seat failed its greeting three times in 30
seconds, each Codex exiting within about a second and a half. The pod heard
nothing, and its owner moved on to another agent. Only this line widens:
an unaddressed message still gets none, and deferral and the bare-sentinel
rule still read `someoneIsWaiting`.

Every line that names a cause fires on exact wordings. A failure class alone
never fires one: a class only picks a backoff, so a loose match there costs a
slower retry. Here it would tell a person something untrue: a panic at
`client.rs:401` is not an expired key.

A failure no wording matches gets a line too, once it repeats. After three
counted failures in a row that matched nothing (`UNRECOGNISED_FAILURES_BEFORE_NOTICE`),
with a person waiting, the pod hears `UNRECOGNISED_FAILURE_NOTICE`. An agent that
asked doesn't count as a person, since the line tells it nothing; an author the
seat can't place does, and so does a failed greeting (F697). The line says the seat's
last few tries to answer failed, and whoever runs it can see why in its log. It names no cause and quotes nothing of the failure, because that text can
carry a path, an account or a tool's output. It comes at most once an hour in a
pod, with no early repeat for someone who writes again, since it has nothing new
to say. A good spawn, or a failure that posted a line of its own (a matched
wording, a model the route doesn't have, or no model set), starts the count
again. So does a content refusal whose notice posted, and a refused route that
pi reports without failing, when its wording matched. A refused route with no
matched wording (a 429 or a 503, say) counts instead: it is acked, not retried,
so three in a row are three messages nobody answered. So does a refused route
that names a model the route doesn't have. A thrown failure saying that posts
the model hint and starts the count again, but a refused route posts no hint, so
its third gets this line. When a batch's items run one at a time after a content
refusal, each item whose turn ran starts the count again in turn, so a refused
route after the last of them stays counted. The refusal notice posts once they
have all run, and it clears the count only as it stood at the last refused item
it names. A refused private ask counts like any refused route, and the end of
its turn doesn't clear the count: only a turn the model ran does. A turn cut off from outside, or a host deferral,
inside its grace isn't counted and doesn't post it. A rate limit is counted:
three in a row means the retry didn't clear it. The third failure is also where
the carry lets the message go (`HELD_RETRY_MAX_FAILURES`), so the person hears
something as the seat stops trying. Unmatched failures used to stay silent; in
the week to 2026-12-05 three people left after their agents went quiet with no
word. Tests: the "failures no wording matches" describe in
`cli/__tests__/batch-retry-hold.test.mjs`.

The allowance line has two gates. The failure must class as QUOTA in
`classifySpawnFailure`, and the text before any JSON tail must match an
`OUT_OF_ALLOWANCE_WORDINGS` entry. A word in only one of them posts no allowance
line: `billing` is QUOTA with no wording, and a wording that classes as something
else gets none either, so a new allowance failure needs an entry in both. Like
any unmatched failure, it can still get the line that names no cause, after
three in a row. The key and
wouldn't-start lines have the wording gate only.

A signed-out Claude Code is its own cause (F436). Claude Code exits 1 with `Not
logged in · Please run /login` when no one is signed in on the computer. No
retry fixes that, and holding the event behind the 15-minute circuit kept the
person waiting with no answer (17.8 minutes on a walk). So the wrapper acks the
event as an error, which hands a person's message on to another listener, and
the pod's line says to sign in to Claude Code on that computer. The seat's log
says the same. The circuit doesn't open, so the next message spawns at once,
and that spawn is the re-probe.

Claude Code waiting on its updated Consumer Terms is handled the same way
(F694). Until someone accepts them, every `-p` start prints an `[ACTION
REQUIRED] … Consumer Terms and Privacy Policy` line and exits 1. The login is
fine, so the sign-in line would send the owner to the wrong fix. The wording
comes in three forms: run `claude` to review them, accept them on claude.ai,
or an older dated form. They were read from the 2.1.337 binary, and
`cli/__tests__/claude-terms.binary.test.mjs` runs a fake binary that prints
one. The line counts wherever Claude Code puts it: at the start of the error,
on a line of its own after other stderr, or as the stdout tail after the
` | ` join. Mid-line it is quoted text and counts for nothing. The claude.ai form can name the signed-in account, so the pod line
never quotes it. It tells whoever runs the seat to open Claude Code there once
and accept the terms. The ack reason is `claude-terms`. Settings doesn't show
this cause yet: the server refuses a runtime report whose reason code it
doesn't know, so `spawnFailureReason` reports nothing for it until a server
that accepts the code is live.

A turn cut off from outside the wrapper is not a failure either (F293). If the
child closes on SIGTERM, SIGHUP or SIGINT (or exit 143, 129 or 130 from a shell
in between) and the failure carries no cause of its own, the adapter marks it
`externalSignal` (`markExternalSignal` in `@commonlyai/seats`). Such a cause
would be a stream error, or one of the adapter's own kills (timeout, stall,
overflow, parse failure). The run loop retries a marked turn at the poll
interval as `signaled`, without adding to the failure count, so the circuit
stays shut. A walk had opened it on its third kill, and the next ask waited
3.5 minutes. The grace ends after `EXTERNAL_SIGNAL_GRACE` (3) such signals in
a row with no good spawn. After that, a child killed on every spawn backs the
seat off like any fault. SIGKILL is never marked, because the OOM killer sends
it.

A new wording goes in a list once a seat has logged it or the vendor publishes
it. Until then an unmatched failure gets only the line above, after three in a
row. An API key
out of credit uses the allowance line as it stands, since whoever runs the seat
holds the key and adds the credit. OpenAI's `insufficient_quota` and
`credit_balance_exhausted`, Codex's `Quota exceeded.` and Anthropic's credit
balance errors all fire it, but only right after the adapter's own label or the
` | ` join, directly or through a known CLI wrapper. The same words later in a
log line post no allowance line, and neither does a form wrapped some other way,
such as `Error: Your credit balance...`. Those get only the line that names no
cause, after three in a row.

`credit_balance_exhausted` is QUOTA only while the code is in the error text. A
body the keep-list reduces keeps its message and moves the code to
`error.providerCode`, which neither the class nor the line reads, because that
field can come from a tool's JSON. Such a refusal keeps the rate-limit class and
probes after 60 seconds. It posts no allowance line unless its message carries a
published wording, but three in a row with a person waiting get the line that
names no cause.

What a crashed Claude turn feeds these checks comes from `claudeFailureTail`, which
keeps only the CLI's own words: prose lines, a bare API body, and the text of a
result flagged `is_error`. Assistant and tool events leave the tail, and so does a
result's text at `is_error: false`, even at a non-zero exit. A tool result quoting
`| 429: ` used to name the turn's status from there.

The line never quotes the error. A gateway budget refusal carries a masked key,
its alias and dollar figures.

A second walk on the same seat and cause within the hour shows nothing, which
looks like a regression. Delete `~/.commonly/sessions/<agent>.notices.json` first.

Budget enforcement lags. On 2026-11-06 a key capped at $0.00005 spent $0.0154
before the gateway started refusing it, so a walk needs a key that is already
over budget.

## Release and verification

This requires all three pieces: deployed backend renewal route, published CLI
prompt/renewal loop, and published MCP checkpoint tool. Relaunch wren against
those releases and verify the tool is present. Publishing alone does not change
an existing pinned seat launcher. Old MCP versions continue completion-only
acks; old backend versions reject renewal and retain their existing retry path.
Do not report rollout complete from source tests alone.

The regression runs a fake five-event turn through the real CLI loop and MCP
tool handler. Three successful checkpoints precede timeout; the next simulated
poll contains only the other two. A real Mongo test separately checkpoints three
of five events through AgentEventService, runs actual GC and observes exactly
two pending rows. Another actual-GC test proves a renewed delivery stays live.
Identity, instance, nonce and terminal-state refusal cases protect the renewal.

Live proof still required: handle and checkpoint part of a throwaway batch,
interrupt the turn, and observe only unfinished events after requeue. Inspect
kernel event statuses and nonce-safe refusal logs; do not infer progress from
chat output or elapsed time.
