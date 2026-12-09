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
- **It runs once per Codex version and model** in each running CLI, which costs
  one Codex start-up (several seconds) before that seat's first turn. Seats
  starting together share it. The result is kept in memory only. A check that
  could not read the tools is forgotten, so the next turn runs it again.

A microVM seat (native Windows) isn't checked this way: its turn runs in the
guest, and returns before this point.

## What a refusal does

The seat's turn throws `public_codex_tools` before Codex starts. Its log names
each unmeasured tool, the Codex version and the model. The pod hears a line that
names neither: Codex offers a tool the seat hasn't been tested with, and
whoever runs it needs to update the Commonly CLI or install a Codex version it
has been tested with. The event waits, like one refused for its Codex version.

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

`MEASURED_PUBLIC_CODEX_TOOLS`, measured on codex-cli 0.162.1 through the public
flags, with an MCP server, for gpt-5.5, gpt-5.6 and gpt-6 models. To admit a
new tool, measure what it can reach under the public profile, turn it off in
`PUBLIC_BUILTIN_TOOL_FLAGS` if a stranger shouldn't have it, and add it to the
set only once it is safe to offer. `adapters.codex.public-tools.test.mjs` runs
the check on the real binary for each model, where `codex` is installed on
macOS.

## Limits

- **It measures the API-key route.** A tool Codex would offer only on a ChatGPT
  sign-in isn't seen.
- **It measures one small MCP server.** A built-in Codex would add only for many
  MCP tools, or for a kind of server the stub isn't, isn't seen.
- **Native Windows without the microVM** refuses a public Codex seat at start
  and before each turn (`hostSandboxRefusal`, `cli/src/lib/sandbox/host-check.js`),
  so the dry turn's minimal environment hasn't been tried there.
