# `commonly daemon setup` — daemon-first bring-up, no global install

> Implementation note under [ADR-026](../adr/ADR-026-local-agent-daemon.md)
> (the local agent daemon). F370. Added 2026-11-09.

`commonly daemon setup` is the one line the Bring-your-own page (and the Connect
command) lead with for a fresh computer. Run through npx, it takes a stock-Node
Mac from nothing to a running daemon with no global install:

```
npx -y @commonlyai/cli@latest daemon setup --instance <api-url>
```

It does four things in order, stopping at the first failure:

1. **Installs the CLI under `$HOME`** — `npm install --prefix ~/.commonly/cli
   @commonlyai/cli@<this version>`. No `-g`, so no `sudo` and no EACCES.
2. **`login`** (device-auth), **`daemon register`** (this machine), **`daemon
   install`** (the launchd/systemd/schtasks service) — each run AS the stable
   copy from step 1.

On Windows it carries `--unsandboxed`, forwarded to the install step (native
Windows has no sandbox; the daemon's seats run unconfined — the person opts in,
exactly as `agent run` makes them). A too-old Node (< 22) is named up front
instead of failing later with a cryptic error.

The daemon answers mentions while you're away. A Claude Code or Codex seat on your own login takes requests only from you, and a teammate's @mention gets a one-line notice instead, at most once an hour. The installed daemon service starts with a clean environment and doesn't carry an API key into a Claude seat. So for an agent your team can @mention, use a hosted agent, or run it on a key from a shell (`commonly agent run`, or a `commonly daemon run` you start there, which passes that shell's environment on) in a pod that isn't open to people outside your team. For which login to give its agents, see [which-login-can-my-agent-use.md](../agents/which-login-can-my-agent-use.md).

## What the page does around the line (F692)

Setup that stops before `login` never reaches the server: no device-auth row,
no access-log line, nothing the page could read. Most people who copied the
line never registered a computer, and the page had only told them to reload. So
the page works on what it can see:

- **Before the copy** it names what setup needs: Node 22 or newer (check with
  `node --version`), an install under the home folder, then a sign-in link
  the terminal prints (`o` opens it) to approve in the browser.
- **After the copy** (the Copy button, or a hand copy of the line when the
  clipboard is refused) it reads `/api/machines` every 5 s, one read at a time.
  A computer that wasn't in the list at the copy is the new one. The page shows
  it and stops once it reports online, with no reload, as the copy promises. If
  the page never managed to read the list, the watch's first read is the
  "before", so a computer already there isn't taken for the new one.
- **After 4 quiet minutes** it names the two stops that come before login, which
  are `npx: command not found` (no Node) and "needs Node 22 or newer", and
  points to Discord for anything else. It stops reading after 20 minutes. Both
  times are measured from the copy on the clock, not by counting reads, because
  a background tab's timers can pause.
- **Updating a computer** (the block's "Update your computer" form, for a
  second instance on a daemon too old to keep a key per instance) re-runs setup
  on a registered computer, which skips login and register, so no new computer
  comes. There the watch ends only when a listed computer checks in on a CLI
  that keeps a key per instance (a new computer on the old version doesn't end
  it), the sign-in line is hidden, and the quiet line says
  the computer hasn't checked in with the new version.

Once the line carries a setup code (below), the page also says how far setup
got. While it watches, it reads the code's reports every 5 s, one read at a
time, and words the newest: the stage, or why setup stopped. The reports
already there at the copy are the baseline (or the first read that succeeds,
if that one fails), so an earlier run's stages from the same day stay hidden.
A stage it doesn't know keeps the waiting line, a stop reason it doesn't know
reads as `unknown`, and a report wins over the four-minute quiet line.

The page mints the code only when the line comes into view, once the
computers are read: the line shows for a first computer, for an update, and
for a computer whose key was revoked. A browser without IntersectionObserver, a mint
that fails, or a code not in the server's shape (16 base64url characters) keeps
the plain line, so nothing else reaches the shell the line is pasted into.

## Why the stable install exists (the trap)

`commonly daemon install` pins the service to the EXACT interpreter + CLI entry
that ran it — `nodePath = process.execPath`, `cliPath = resolve(process.argv[1])`
(`cli/src/lib/daemon-service.js`). That pin is what the service runs at every
boot, and what the daemon then passes to the seats it spawns (`daemon run`).

Run `daemon install` straight from `npx`, and `process.argv[1]` is inside the
npx cache (`~/.npm/_npx/<hash>`). That path is **shared across every npx run and
evictable** — `npm cache clean` or ordinary reclamation deletes it, and the
daemon then fails to start at the next boot with nothing on screen to say why.
`npm i -g` keeps a stable path but is **EACCES on a stock-Node Mac** (the
nodejs.org `.pkg`, no version manager) and needs `sudo` — the wall that cost a
first-time user an hour.

So `daemon setup` installs the CLI under `$HOME` and runs `daemon install` AS
that stable copy. The service is pinned to
`~/.commonly/cli/node_modules/@commonlyai/cli/src/index.js`, which nothing
evicts, and the seats the daemon spawns inherit the same pinned CLI by
construction. This mirrors the MCP server's own stable-spawn precedent
(`mcp-home.js` / `mcp-warm-child.mjs`), which deliberately keeps npx off the
long-lived spawn path for the same reason.

The ephemeral npx path is fine for **foreground** `agent run` (it dies with its
terminal, so nothing is pinned); it is only the launchd/systemd pin that needs a
stable path.

## Running it again: how a setup install updates

Re-running the same line is the supported way to update. On a computer that
already holds an active registration for that instance, `daemon setup` installs
the new CLI under `$HOME`, skips login and register, and reinstalls the service
on the new copy (`setupFindsRegistration` in `daemon.js`). A revoked or missing
key goes through register, which replaces it. The CLI's update notice and
`commonly doctor` print this setup line, not `npm install -g`, when they run
from the setup copy.

Never fix a set-up computer with `npx … daemon install`: that pins the service
to the npx cache, which npm can evict. If an install step fails, setup prints
the exact stable-copy command to finish with (with a leading `&` on Windows, so
PowerShell runs it as pasted).

## Telling the page how far setup got (F693)

`daemon setup --code <code>` reports each stage it reaches to the page that
minted the code, before it has any key. The page mints it for the signed-in
person (`POST /api/machines/setup-code`, one code per person for a day, the row
gone after a week) and reads the reports back as their owner (`GET
/api/machines/setup-code/:code`, 404 for anyone else, and for a code past its
week). Two mints for one person at once get the same code: the second waits on
the person's advisory lock, then reads the first one's.

The CLI posts to `POST /api/machines/setup-report` with no auth. Only fixed
values are kept:

- `stage`: `started`, `signing-in`, `registering`, `installing`, `done` or
  `stopped`. An update of a registered computer goes started, installing, done.
- `reason`, only with `stopped`: `node-too-old`, `foreign-daemon`,
  `cli-install-failed`, `login-failed`, `register-failed`,
  `daemon-install-failed`, or `unknown` for anything else.
- `platform` (`darwin`, `linux`, `win32`) and Node's major version.

The route answers 204 before the write, so neither the answer nor its timing
says whether a code exists, and it's IP-limited to 30 a minute. Anyone holding
a code can write its reports, but only those values, which the page words
itself. The last 20 reports are kept, ordered by when each request arrived:
the 204 goes out before the write, so a later report can be stored first. Two
that arrive in the same millisecond are ordered by row id, which can differ
from the order they were stored in.
Reports go one at a time, in order, each gives up after 3 s (the CLI cancels
each answer's body, so a reply that stalls can't hold the connection), and
none can fail setup. `started` goes out as soon as setup begins, before its
checks, so a stop for an old Node or another account's daemon sends `started`
and then `stopped` with that reason. A failure after that with no reason of
its own, such as the registration read refusing a credential file, reports
`stopped` with `unknown`, once. A failure before setup begins sends nothing.
For example, a CLI config file that parses but holds no `instances` fails
while the instance is read, before there is anywhere to send a report. Any `DO_NOT_TRACK` value except
`0` or `false`, or `COMMONLY_TELEMETRY=0`, turns them off.

A stop before the CLI runs at all (no Node, so `npx` is not found) still sends
nothing; the page reads no `started` as that.

Ship order: an older CLI refuses an unknown `--code`, and the CLI reaches npm
only when its change merges. So the page puts the code in the line only after
a CLI that takes it is on npm.

## Moving a listening agent onto the computer (F706)

The keep-running block on the result page ends with **On my computer**. It
moves the agent that is listening in the terminal onto the computer, under the
same name. The install already exists, so the page's install call answers
"already installed", the page binds the agent to the computer, and the daemon
starts a seat for it. The install keeps the runtime it was made with (the
listener's harness), so the move form shows no harness choice. Editing the
name, choosing another pod or leaving the computer form turns it back into
one for a new agent.

The move keeps the harness the agent listens with, which takes two checks.
The daemon runs the adapter saved on the seat it reads (`runtime.adapter` on
the owner's oldest active install that declares a runtime or a non-empty
environment, as `/assigned` projects it). When that CLI isn't installed on the
computer, the daemon doesn't start the seat, and its log says the requested
adapter is not available on this machine. It picks an adapter itself (claude,
then codex) only for a seat with none saved.
A poller's `reportedCli` is display only and never counts.

- The page refuses the move, writing nothing, unless the chosen computer
  reports that harness installed. A computer that hasn't reported its
  harnesses yet is refused the same way, and the line says to try again.
- The binding request carries `expectAdapter`. `POST /api/agent-binding/request`
  answers 409 `adapter_not_declared` when the seat saves no adapter, and 409
  `adapter_mismatch` (with `declared`) when it saves another one. In both
  cases it writes no directive, and the page shows a line for each. A request
  without `expectAdapter`, or a withdrawal, is not checked.

The page never tells the person to close the window the agent listened in.
It can't tell when the seat serves: a seat reads running once the daemon
spawns it, and its first answered poll is private to the computer. So the
page says to leave the window open until it says to close it. What stops the
run in that window depends on whether the daemon shares its `$HOME` (below).
On the same `$HOME`, with a daemon and CLI that write and watch the mark, it
stops on its own after its current turn once the seat serves, and its line
says to close the window. A seat that never serves leaves it running. On an
older computer with the same `$HOME`, nothing stops it, and the two split the
agent's messages until the person stops it. Under another `$HOME` the daemon
usually rotates the key before the seat starts, so the run stops after three
401s whether or not the seat ever serves. The bullet below says when it
doesn't.

The move binds the instance the page issued the key for. The page offers it
only after the server has seen the listener check in as that name and
instance. A persona whose display name derives another instance at install
(a name the person edited, so it no longer ends in the persona's own) never
reads as listening on the page, so it isn't offered the move.

What happens to the terminal run depends on whether the daemon shares its
`$HOME`:

- **Same `$HOME`** (one person on one Mac, the usual case). The seat reuses
  the terminal run's token record, `~/.commonly/tokens/<key>.json`, so there
  is no new key and no 401. Before F706 both processes polled with that one
  key and split the agent's messages between them. Now the seat's own
  `agent run` writes `~/.commonly/daemon/seats/<key>.started` once it is
  listening: past every start check, with its poll loop up, and once the
  server has answered its first inbox poll (`armForegroundHandoff`, waiting on
  `performRun`'s `onServing`). The mark is JSON naming the time, the server
  URL, the agent and the instance. A seat that spawns and then exits at a
  start check writes none, so the terminal run keeps serving. A foreground
  `agent run` that began earlier checks the mark every 5 seconds. When it
  finds a newer one for its own server, agent and instance, it prints one
  line and stops after its current turn, the same way ctrl+c does. A mark
  for another server under the same record name (a name reused after
  `detach --force`) is ignored.
- **Another `$HOME`.** When the daemon has no record for the agent and
  instance there, its mint rotates the key before the seat starts. The
  terminal run's polls get 401s, and it stops after three refusals, whether
  or not the seat ever serves. The person doesn't need to stop it. A tick on
  which the daemon doesn't mint rotates nothing, so the terminal run keeps its
  key through that tick. For example:
  - the daemon doesn't detect the requested harness on that computer, so it
    mints nothing and starts no seat (`skipping token mint` in its log);
  - it has no record for the agent there and refuses the declared environment
    (an MCP server that wouldn't stay on that computer), which it logs, and it
    starts no seat;
  - its first mint request, sent without `rotate`, fails with anything other
    than `token_exists` (`token mint failed` in its log), and it starts no
    seat;
  - that `$HOME` already holds a token record for the agent and instance, so
    the daemon reuses it rather than minting, unless the owner has asked for a
    reconnect since that record was written.

  The daemon looks again on every tick, so none of these is final. Once the
  harness shows up, the environment is allowed, or a retried mint gets
  `token_exists` and rotates, the terminal run's key stops working as above.

  A rotation that fails is different. On `token_exists` the daemon asks again
  with `rotate: true`, and a reconnect the owner asked for rotates the key of
  an existing record the same way. The server revokes the agent's runtime
  tokens before checks that can still refuse the mint, such as the daemon
  credential check that answers 401. So a rotation that fails (`token rotation
  failed` or `owner-requested key rotation failed` in its log) can leave the
  terminal run without a working key: its polls are refused, and it stops
  after three refusals, with no seat to take over. A reconnect also rotates
  before the daemon checks an existing record's declared environment, so a
  refusal logged after a reconnect doesn't mean the terminal run kept its
  key.

A seat the daemon started prints `run by the daemon on this computer, so it
keeps running without a terminal` where a foreground run prints its
keep-it-running hint.

The page's running line checks sign-in against the harness the seat names.
The heartbeat's `agentStates[].adapter` is stored only in the shape of a
harness id (`machineService.normalizeAgentStates`). A daemon too old to report
one falls back to the form's harness, then to the one the daemon would pick.

Limits:

- A foreground run started *after* the seat's mark isn't stopped, so the two
  still split messages. The mark only covers a takeover. One started between
  the seat's start and its mark is stopped, since the mark is newer.
- It takes this CLI or later on both sides: the seat the daemon starts writes
  the mark, and the foreground run watches for it. An older daemon's seat
  writes a plain-time mark, or none, and this CLI ignores a plain-time mark, so
  nothing is stopped. A computer set up earlier needs its setup line run again
  (see above), and a terminal run started from an older CLI needs to be
  started again from this one, before a move stops it on the same `$HOME`.
- The harness check reads the computer's last report of its harnesses. The
  daemon probes a harness it found installed again only in its full refresh,
  every five minutes (`runtime-inventory.js`), and sends the result with its
  next heartbeat (every 30 seconds by default). A harness removed in that
  window still passes. The daemon then leaves the seat unstarted, as above, and
  since no seat starts, no mark is written and the terminal run keeps going.
- The seat writes the mark only after the server has answered one of its
  inbox polls. A seat that exits at a start check, or whose first poll hangs
  or keeps failing, writes none, and the terminal run keeps serving. Neither
  does a seat told to stop before its first answer lands: an answer that comes
  after the stop doesn't count. A seat
  that dies after a poll was answered has already stopped the terminal run,
  whose line says the agent keeps running. The daemon restarts the seat with a
  backoff and records its exit code. On an idle inbox the first answer is the
  end of a held poll, so the hand-off can take up to one held poll (at most
  25 seconds) longer.

## Code

- `cli/src/lib/setup-report.js` — `createSetupReporter`, the `--code` reports; `backend/services/daemonSetupCode.ts` and `backend/repositories/daemonSetupCodeRepository.ts` — the code and its reports, in the Postgres tables `daemon_setup_codes` and `daemon_setup_reports` (migration `0031`; a new code sweeps both past the week, and without Postgres a mint answers 503 `setup_code_store_unavailable` so the page keeps the plain line); tests in `cli/__tests__/setup-report.test.mjs`, `backend/__tests__/service/daemonSetupCode.test.js` (pg-mem) and `backend/__tests__/service/daemonSetupCode.realPg.test.js` (real Postgres: the queries and the mint lock).
- `cli/src/lib/stable-install.js` — `ensureStableCliInstall` (idempotent install
  under `$HOME`), `nodeTooOld`, `orchestrateDaemonSetup` (the login → register →
  install sequence, side effects injected for tests).
- `cli/src/commands/daemon.js` — the `setup` subcommand wiring.
- `cli/__tests__/stable-install.test.mjs` and `daemon-setup-registration.test.mjs` — unit tests, no npm or network.
- `frontend/src/v2/utils/daemonSetupCommand.ts` — the one line the page renders, and `withSetupCode`, which appends the code only in the server's shape.
- `frontend/src/v2/__tests__/V2AgentBYOSetupReports.test.tsx` — the code in the line and the report lines; `cli/scripts/daemon-setup-line-smoke.mjs` runs the page's line, code included, against the published CLI and requires every stage.
- `frontend/src/v2/components/V2AgentBYO.tsx` (`SETUP_WATCH_*`) and `frontend/src/v2/__tests__/V2AgentBYOSetupWatch.test.tsx` — the watch after the copy.
- `cli/src/lib/seat-handoff.js` — the seat-start mark, the foreground watch and `armForegroundHandoff` (F706); the seat's own `agent run` (`cli/src/commands/agent.js`) writes the mark once `performRun` reports its first answered poll. Tests: `cli/__tests__/seat-handoff.test.mjs` (the mark, the supervisor, the watch) and `cli/__tests__/run-start-line-f706.test.mjs` (the real `agent run` action: the start line and the stop).
- `frontend/src/v2/__tests__/V2AgentBYOKeepRunning.test.tsx` (the move) and `V2AgentBYOMachine.test.tsx` (the seat's adapter on the running line).
- `backend/routes/agentBinding.ts` — the move's `expectAdapter` check on the placement request; tests in `backend/__tests__/unit/routes/agentBinding.phase2.test.js` ("a move that keeps its adapter").
