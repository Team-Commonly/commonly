# Public Codex seats: the start check of offered tools

A public Codex seat answers strangers. Codex has no flag that limits a turn to a
list of tools: the adapter can only turn tools off by name
(`PUBLIC_BUILTIN_TOOL_FLAGS` in `cli/src/lib/adapters/codex.js`). So a tool a
later Codex release adds would reach strangers before anyone measured it, and
the version floor (`PUBLIC_CODEX_MIN_VERSION`) has no ceiling.

Before a public seat's turn, the adapter reads the tools the installed Codex
actually offers, and refuses the turn if any is outside the measured set
(`cli/src/lib/adapters/codex-tool-probe.js`).

## How it reads them

One dry turn, through the seat's own public spawn: the same permission profile,
model, effort and flags as the real turn, in a scratch folder.

- **The model is a stub on loopback.** Codex gets an API key only the stub
  accepts, and proxy variables that point at the stub. The stub refuses
  `CONNECT`, the tunnel an HTTPS request to any other host takes. A plain HTTP
  `POST` through the proxy gets the stub's own reply when its path ends in
  `/responses`, whatever host it names; any other request gets a 404. Nothing
  leaves the computer.
- **The tools are read from the request.** The stub records the first request
  Codex sends and reads its tool list. On gpt-6 models, where most tools sit
  under `exec`, the stub asks `exec` once to list them.
- **The turn has one MCP server**, a stub with one tool. Every real seat has
  Commonly's, and Codex adds built-ins when a seat has any (`tool_search`, the
  MCP resource tools). The stub's own tool is left out of the count.
- **A seat on a ChatGPT sign-in is read with its own model catalog.** Codex
  fetches a catalog from ChatGPT for a signed-in seat and caches it as
  `models_cache.json` in the seat's public Codex home. The catalog sets each
  model's tool shape (`tool_mode`, `experimental_supported_tools` and other
  fields) and can change with no Codex release. The API-key route ignores a
  catalog, whether served on `/models` or cached in either Codex home, so the
  dry turn is handed the seat's own with `-c model_catalog_json=<file>`, which
  it does apply. Measured on codex-cli 0.162.1: a catalog that turned gpt-5.5
  to code mode brought `exec` and the gpt-6 tools into the dry turn. Only the
  catalog's model list is copied, never the account it was fetched for. A seat
  on an API key (the proxy route, or an API-key `auth.json`) is read with
  Codex's own catalog, which is the one its turns use.
- **A signed-in seat that names no model is read on the one its Codex starts
  on**, named to the dry turn: the first model the catalog lists, by
  `priority`. Left to pick, the dry turn would skip a model only a ChatGPT
  sign-in can use (`supported_in_api: false`), since it runs on an API key, and
  would start on none ("No models are available") if every model were one.
  Measured on codex-cli 0.162.1: both, and a model named with `--model` runs on
  an API key either way.
- **It runs once per Codex version, model, sandbox mode, effort and catalog** in
  each running CLI, which costs one Codex start-up (several seconds) before that
  seat's first turn. Seats starting together share it. The result is kept in
  memory only. A check that could not read the tools is forgotten, so the next
  turn runs it again. A seat that stops while it waits stops waiting at once;
  the shared dry turn goes on for the others, within its 60-second limit.

**A microVM seat (native Windows) is read in the guest.** Its turns run the
Codex the CLI pins (`GUEST_CODEX_VERSION` in `cli/src/lib/sandbox/microsandbox.js`),
not the host's, so its dry turn is a microVM turn of its own, through the same
spawn. It runs with the guest's flags and permission profile and the seat's
model and effort, before the seat's VM boots or its HOME is touched.

- **Its model is the stub, through the host's proxy**, as a real turn reaches
  its model, on a key only the stub takes. The seat's own keys and
  `OPENAI_BASE_URL` are dropped from its environment. The proxy scrubs its
  key from every response, so that key appears nowhere in what the stub
  sends (`TOOL_CHECK_KEY`). It once matched the listing's call id, and on
  gpt-6 the listing came back under `[redacted]` and couldn't be read.
- **The stub MCP server runs behind the bridge.** The microVM otherwise runs
  only Commonly's server, so the stub is let through only as the very entry
  the dry turn was handed, which no declared environment can produce.
- **It has a HOME of its own**, keyed so that no seat can share it, with a
  lock of its own, of the kind a seat's HOME has. Dry turns for two models
  take that lock in turn, so one may find it busy. That read is retried, like
  any that couldn't finish (below).
- **Its limit is 5 minutes**, since it boots a VM.
- **It reads Codex's own catalog.** A ChatGPT sign-in has no way into the VM,
  so a microVM seat runs on an API key.
- **Its result is kept apart.** It is kept per guest version (`0.172.0
  (microVM guest)`), so a host Codex of the same number is read separately.

Measured by the Windows smoke (step 3b) with Codex 0.172.0 in the guest:
`spike-model`, gpt-5.5, gpt-6.1-sol, whose tools are nested under `exec`, and
gpt-6.2-sol, the model this Codex starts on, are all read and all pass. A seat
turn's own check costs one dry turn, about one VM boot.

## What a refusal does

The seat's turn throws `public_codex_tools` before Codex starts. Its log names
each unmeasured tool, the Codex version and the model. The pod hears a line that
names none of them, and says what whoever runs the seat can do. That depends on
the Codex installed:

- **A version that isn't in `MEASURED_CODEX_VERSIONS`.** The line and the log
  name the newest version in it, which is known to work. They also say that
  updating the Commonly CLI may not help: in the first days after a Codex
  release, the newest CLI may not have been checked with it either.
  The log also names the `codex` the seat starts, which is the first on its PATH,
  and how to replace that copy: with npm, or on a Mac with OpenAI's installer if
  the copy came from it. Any other copy, such as Homebrew's, is removed first and
  npm's installed. A copy installed another way can land behind it and change
  nothing.
- **A version that is in it.** The tool comes with the model, so another Codex
  wouldn't help: give the seat another model, or update the Commonly CLI.
- **A microVM seat.** Its Codex changes only with the Commonly CLI, and the log
  says so.

The event waits, like one refused for its Codex version.

A check that couldn't read the tools gets no line of its own. It is retried.
That includes a check that couldn't set itself up (its scratch folder, its
model stub or its files): it fails as the same refusal, naming the step and the
error's code but not the path, so a missing folder's `ENOENT` isn't read as a
missing binary and held behind the 15-minute configuration wait.
After three failures in a row, a pod where a person is waiting, or where the
agent's greeting failed, gets the line that names no cause, at most once an
hour. An agent's ask, or the kernel's own event, gets no line.

A release at or above the public seat's Codex floor (`PUBLIC_CODEX_MIN_VERSION`
in `cli/src/lib/adapters/codex.js`) that offers the same tools runs with no
change, whatever its version number. One below the floor is refused before
this check.

## The measured set

`MEASURED_PUBLIC_CODEX_TOOLS`, measured on the versions in
`MEASURED_CODEX_VERSIONS` (codex-cli 0.159.3, 0.162.1 and 0.180.0, on macOS and
Linux) through the public flags, with an MCP server, for the model each starts on
and for gpt-5.5, gpt-5.6 and gpt-6 models. To admit a new tool, turn it off in
`PUBLIC_BUILTIN_TOOL_FLAGS` if Codex has a switch for it. If it has none, measure
what the tool can reach under the public profile, and add it to the set only once
it is safe to offer. Then add the Codex version to `MEASURED_CODEX_VERSIONS`.
A switch for a feature that came in 0.175.0 or later goes in
`PUBLIC_BUILTIN_TOOL_FEATURES`, with the version it came in: from 0.175.0 on, `-c`
refuses a key it doesn't know, and `--disable` refuses an unknown name on every
version.

One of those features isn't a tool. With `statsig_gates`, Codex asks OpenAI for
feature decisions when it starts, even with `analytics.enabled=false`. It came in
0.175.0 and is on by default in 0.180.0. A public seat runs with it off, so a
decision that changes later can't change what was measured, and a turn on an API
key contacts only its model route.

`adapters.codex.public-tools.test.mjs` runs the check on the real binary for each
model, where `codex` is installed, on macOS and on Linux with bwrap.

New since 0.162.1, all of them in 0.180.0:

| Tool | What it does | Here |
|---|---|---|
| `list_agent_models` | lists models for agents the turn starts | off: `--disable model_catalog_lookup`, from Codex 0.176.0 on |
| `message_user.request_user_input` | asks the person at the computer, as `request_user_input` did under its old name | off: `tools.experimental_request_user_input.enabled=false` |
| `send_message_to_user_async` | writes a message to Codex's own output in the middle of a turn | in the set: the catalog entry of gpt-6.2 and later brings it (0.172.0 has it too), and Codex has no switch for it |

Measured on gpt-6.2 and on 0.180.0's default model (gpt-6.3): a message sent with
`send_message_to_user_async` is written to Codex's own record of the turn and to
no other file. It opens no connection and starts no other session. Codex tells the
model it was accepted, but the seat posts only the last message of a turn. So one
sent before the answer is never seen in the pod. One with nothing after it is the
turn's answer, even if the model had already written another.

## The newest version, read daily

`.github/workflows/newest-agent-tools.yml` installs the Codex and Claude Code npm
serves that day, on macOS and Linux, and reads what a public seat is offered. On
macOS it also reads the Codex that OpenAI's installer delivers. That can be
another version, so it has a row of its own. Nothing signs in, and no model is
asked. Codex is read by the check above, for its default model and every model it
lists for people to pick. Claude Code is read on its default model, from its start
message and its first request. Besides its MCP server's tools, it should offer
only `Glob`, `Grep` and `Read`.

- **A tool outside the set** opens one issue with the label `newest-agent-tools`.
  It names the versions and the tools. A later run comments only when the version
  or the tools changed, and the first one that finds nothing new closes it. If
  somebody closes it while a tool is still unchecked, the next run opens a new one.
- **A run that broke** (npm didn't answer, or any one list couldn't be read) is
  red. It opens no issue and closes none, even if another list had a new tool:
  that list is in its job's log.
- **A late or missing run** is normal for a GitHub schedule
  ([why](../runbooks/github-actions-schedule-is-best-effort.md)), so an old last
  run doesn't mean there is nothing new. To catch up, start a new run. Repeating
  an old one can set the issue back to that day's version until the next run.

Not read: the model list a ChatGPT sign-in fetches, the models Codex hides, and
Claude Code on any other model.

## Limits

- **It reads the catalog a seat has cached, not the one its next turn fetches.**
  A seat with none cached yet (before its first signed-in turn) is checked with
  Codex's own catalog, and a catalog its Codex replaces during a turn is read
  from the next turn on. A cache is read by the rules Codex itself follows in
  0.162.1. One written by another Codex version is skipped, since Codex fetches
  again. A model runs on the entry whose name is the longest the model starts
  with, so `gpt-5.5-2026-12-01` runs on `gpt-5.5`'s; failing that, one
  `<namespace>/` is dropped from the front of it. A list that lists no model is
  read only when it has an entry that way for the seat's model. Codex merges
  such a list into its own catalog, each entry replacing its own of the same
  name, so the model runs on the cached entry or on a longer name from Codex's
  own. The check can't tell which, so it reads the seat both ways and refuses
  it if either offers a tool outside the set. That costs a second dry turn, and
  refuses a seat Codex's own catalog has no entry for if what Codex offers a
  model it doesn't know is outside the set. Of two entries with one name in
  such a list, the one read is the last, as Codex's merge keeps it. An empty
  list, which the dry turn's override refuses, is never read.
- **A seat that names no model is read on a cached list only if it lists one.**
  Otherwise the dry turn starts on what an API-key Codex picks from its own
  catalog. A signed-in Codex picks from the same order but keeps every model,
  so the two match only where the API offers the first one, as it does every
  model in 0.162.1's catalog. A cached list that lists none can still move the
  seat off that model unread: an entry there with the first model's name hides
  it, so the seat starts on the next.
- **A cache Codex would treat as stale, or as fetched for another account, is
  still read.** It parses, and is the nearest thing to what Codex fetches
  next. On a Linux seat's first turn after its home moved out of
  `~/.commonly`, the catalog is read from the old home.
- **Whatever else a ChatGPT sign-in changes isn't seen.** The dry turn can't
  sign in, since a signed-in Codex asks ChatGPT for account and workspace
  details before it starts a turn.
- **It measures one small MCP server.** A built-in Codex would add only for many
  MCP tools, or for a kind of server the stub isn't, isn't seen.
- **Native Windows without the microVM** refuses a public Codex seat at start
  and before each turn (`hostSandboxRefusal`, `cli/src/lib/sandbox/host-check.js`),
  so the dry turn's minimal environment hasn't been tried there.
