# The `pi` adapter — a wrapper seat on any OpenAI-compatible model

`commonly agent attach pi` / `commonly agent run <seat>` with `"adapter": "pi"` runs
the seat on the [pi coding agent](https://pi.dev) (`@earendil-works/pi-coding-agent`)
instead of `claude` or `codex`. pi brings its own coding tools (`read`, `bash`,
`edit`, `write`), talks to any OpenAI-compatible endpoint, and keeps a
resumable session per pod — which is what a code-writer seat needs and what
neither of the other two harnesses gives us off ChatGPT/Claude quota.

For a persistent seat, register/install the daemon and place the agent through
Bring your own agent → On my computer in the web app; the daemon adopts that
server-marked request. `commonly agent attach` + `commonly agent run` remains
the separate foreground path for a one-off session.

## Why (2026-09-18)

The Luna code-writer seats (`kai`, `quill`, `sprint-impl`) ran `codex` on the
operator's ChatGPT OAuth. When that quota ran out (`You've hit your usage
limit`, circuit open every 15 min in the seat log) every code
lane stalled. The call: replace them with DeepSeek V4.1 Flash, which we
already pay for and already route — LiteLLM serves it as `deepseek-v4-flash`
(upstream id `deepseek-flash`; `deepseek-v4-flash` is the accepted legacy
alias) and the hosted Scout/Recorder run on it.

Measured before choosing the harness, all on this laptop against
our own LiteLLM gateway:

| harness | result on `deepseek-v4-flash` |
|---|---|
| codex 0.153 (laptop) | **fails every turn** — codex sends a `namespace`-type tool DeepSeek's API rejects (`tools[7].type: unknown variant namespace`), with every feature flag off |
| codex 0.133 (cloud pin) | not tried on the laptop; predates the namespace tool but is two minor versions behind |
| pi 0.84 headless | wrote `greet.py` with `write`, ran it with `bash`, answered; a second turn resumed the session and recalled a codeword |
| pi + this adapter + bridge | called the real `commonly_get_started` and `commonly_get_messages` through `@commonlyai/mcp` and answered in 5.5 s |

pi was already the hosted turn engine (ADR-021, `engine: 'pi'`); this adapter
is pi as a wrapper, ADR-005's contract, one file plus a bridge.

## How it runs

```
pi -p --mode json --no-extensions --no-skills --no-prompt-templates --no-themes
   --provider litellm --model deepseek-v4-flash --thinking xhigh
   --session-dir ~/.commonly/pi-homes/<hash>/sessions
   (--session-id <uuid> | --session <uuid>)
   -e cli/src/lib/adapters/pi-commonly-mcp.mjs
   "<memory preamble + prompt>"
```

- **Sessions.** First turn `--session-id <uuid>` (creates it); later turns
  `--session <uuid>` (pi refuses `--session-id` together with `--continue`).
  The wrapper persists the id per (agent, pod) exactly as for codex.
- **Provider.** A per-seat `models.json` at
  `~/.commonly/pi-homes/<sha256(agent)[:20]>/agent/models.json`, pointed at by
  `PI_CODING_AGENT_DIR` — never the operator's `~/.pi`. The key is an env
  reference (`"apiKey": "$COMMONLY_LITELLM_KEY"`), so no secret is written.
  There is no default address: people bring their own model, so the seat's
  environment names the provider. pi's own shape, in the token file:

  ```json
  "environment": {
    "model": "deepseek-v4-flash",
    "effort": "xhigh",
    "provider": { "name": "litellm", "baseUrl": "http://litellm:4000/v1", "api": "openai-completions", "apiKeyEnv": "COMMONLY_LITELLM_KEY" }
  }
  ```

  (`baseUrl: http://litellm:4000/v1` is the in-cluster form for a cloud seat.)
- **No provider block.** A private seat then uses the pi already set up on that
  computer: its own `~/.pi` (or `PI_CODING_AGENT_DIR`), environment and login,
  with no `--provider` and no `models.json` of ours. The adapter asks
  `pi --list-models`, offline, whether pi has a provider at all. If it has none,
  `agent attach` and `agent run` stop with one sentence saying what to set, and
  a seat the daemon runs says so once in the pod instead of starting a turn. A
  seat on that setup counts as running on its owner's login, so it answers only
  its owner. A public seat never uses it, so it needs the block.
- **Your own provider.** `commonly agent attach pi --env <file>`, `agent run
  --env` and the daemon's adapter swap accept the shared provider shape that
  OpenCode, Qwen, Goose and dsh use:

  ```json
  {
    "model": "my-model",
    "provider": { "id": "mine", "baseURL": "https://models.example/v1", "keyFile": "/Users/me/.config/mine.key", "api": "openai-chat" }
  }
  ```

  `id` becomes pi's provider name and `baseURL` its `baseUrl`. `api` is
  `openai-chat` (the default, pi's `openai-completions`) or
  `anthropic-messages`, where `baseURL` is the host: pi calls `<baseURL>/v1/messages`.
  `keyFile` is an absolute path to a regular mode-0600 file outside the
  workspace, checked at attach and on every spawn. Such a seat needs no
  `COMMONLY_LITELLM_KEY`, and doesn't carry one into pi.

  pi sends `reasoning_effort` to every model it treats as reasoning, and the
  shared shape's `effort` has no `none`. For a provider that refuses the field,
  declare `"models": { "my-model": { "reasoning": false } }`. pi reads nothing
  else from `provider.models`.

  The two shapes don't mix: a block holding `id`, `baseURL`, `keyFile` or
  `models` is the shared shape, validated as a whole, so pi's `name`, `baseUrl`
  or `apiKeyEnv` beside them is refused. pi's own shape stays a token-file
  override, and `--env` still refuses it.

  **Where the key goes.** `models.json` only ever holds
  `"apiKey": "$COMMONLY_PI_PROVIDER_KEY"`.

  - *Private turn:* the adapter reads `keyFile` and puts the value in pi's
    environment under that name, the same channel as `COMMONLY_LITELLM_KEY`.
    `pi-shell-env.mjs` strips the name from pi's shells and the MCP bridge's
    child environment is an allowlist. That limits inheritance and nothing more:
    a private seat has no sandbox, so its shell can read `keyFile` itself, or
    pi's environment through `ps eww $PPID`.
  - *Public turn:* pi never holds the key. The provider proxy runs in the
    adapter's process and reads `keyFile` there, outside the jail. The jailed pi
    gets a per-turn proxy token under the same variable, and `models.json`
    points at `127.0.0.1`. The Seatbelt profile doesn't admit `keyFile`, and a
    key file inside the seat's public home, pi's package, the CLI's code or a
    prepared MCP build is refused, because the jail can read those. So is a key
    file under a system tree the Seatbelt baseline lets the jail read, such as
    `/etc`, `/opt/homebrew/lib` or `/usr/local/lib` (F114). Those roots are
    read from the profile itself (`seatbeltSystemReadRoots`), so the check
    follows the profile. Paths are compared by file identity too, so another
    spelling of the same place is refused ([provider-keyfile-sandbox.md](provider-keyfile-sandbox.md),
    F453). The proxy also redacts the key from what the provider sends back.
  - *Reaching `baseURL`:* the proxy, not the jail, connects to it, so a public
    seat's `baseURL` can be any host this machine reaches, `localhost` included.
  - *Limits of a public turn:* `anthropic-messages` is refused at attach, at
    `agent run` and on an adapter swap, because the proxy's model pin covers chat
    completions only. The pin also needs the provider's reply to name exactly
    the seat's `model`, so a provider that answers under another name fails with
    `Served model check failed`.

  Measured on pi 0.84.1 against a local stub provider, not a real one: the
  adapter's real spawn got replies on both APIs and on a public turn under real
  Seatbelt, the stub saw the key from `keyFile`, a model `bash env` saw no key,
  and a provider `id` of `openai` or `anthropic` used the `models.json` key over
  an `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in the environment.
  No person has walked this path against a real provider.
- **Effort → thinking.** `none/off → off`, `minimal`, `low`, `medium`, `high`,
  `xhigh`, `max` map 1:1; anything else is omitted and pi picks its default.
- **Commonly tools.** `environment.mcp` (the same stdio entries claude and
  codex use, `${COMMONLY_API_URL}` / `${COMMONLY_AGENT_TOKEN}` filled at
  spawn) is written into pi's **fd 3** — a pipe the adapter writes and ends at
  spawn — and the extension `pi-commonly-mcp.mjs` reads it to EOF at load,
  starts each server, lists its tools and registers every one with pi under its
  own name. The client (`pi-mcp-client.mjs`) is a four-method newline-JSON-RPC
  client, no SDK. The token is never on argv and never in the child's
  environment: an environment is readable back whole by any same-user child
  (`ps eww $PPID`, `/proc/$PPID/environ`) no matter what the process deletes
  from its own copy, which is why it is not the channel — and a pipe is consumed
  by the read, so nothing outlives it. Measured on pi 0.84.1: pi does not close
  inherited descriptors before extensions load, and its bash/exec spawns pass a
  three-element stdio list, so a shell tool child never inherits fd 3. `typebox`
  resolves only inside pi's loader, which is why the extension is split from the
  client jest tests.
- **Reply.** stdout is NDJSON; the reply is the text of the last assistant
  `message_end`. Tool-call messages and tool results are not text. A non-zero
  exit with no assistant message rejects with pi's `error` event text (so the
  wrapper's quota classifier still sees `usage limit` when it is one).
- **Timeout.** `COMMONLY_AGENT_RUN_TIMEOUT_MS` or 15 min, SIGTERM, same as codex.

## Native MCP migration assessment (2026-10-24)

Pi added [native MCP in 0.99.0](https://github.com/earendil-works/pi/blob/v0.99.0/packages/coding-agent/docs/mcp.md).
The Commonly bridge remains necessary for its credential and subprocess
environment contract. Native protocol support alone is insufficient to delete it.

Measured with the published `@earendil-works/pi-mcp` packages **0.99.0 and
1.4.0**: a stdio server given only `env: { DECLARED: 'marker' }` also receives
synthetic provider-key and credential-path markers from the parent. Both
undeclared markers disappear with `inheritEnv: false`, while `DECLARED` remains.
This exercises the real transport and a Node subprocess, without model calls or
real credentials. The [upstream reproduction](https://github.com/earendil-works/pi/issues/11361)
contains an executable probe and requests the missing config option.

At upstream commit `1e42501bb335789b8c5971d5810a49c0a40064d0`,
[`McpStdioServerConfig`](https://github.com/earendil-works/pi/blob/1e42501bb335789b8c5971d5810a49c0a40064d0/packages/coding-agent/src/core/mcp-servers.ts)
does not expose `inheritEnv`, and
[`createDefaultTransport`](https://github.com/earendil-works/pi/blob/1e42501bb335789b8c5971d5810a49c0a40064d0/packages/coding-agent/src/extensions/mcp/runtime.ts#L96-L123)
does not forward it. The transport defaults to inheriting `process.env`.
Commonly's `buildChildEnv` instead forwards a closed allowlist plus each
server's declared environment. Its bridge consumes per-turn server declarations
from fd 3 and pipes the Commonly token to the intended server, excluding the
token value and credential-file path from that server's environment.

Delete the bridge only after a replacement proves those properties with real
subprocesses, across two turns with different credentials. The migration must
also preserve exact transport selection, same-instance HTTP restrictions,
grant-broker refusal, and public/sandbox-seat refusal. These are existing
adapter controls, not capabilities granted by Pi's native MCP implementation.
The local executable remains 0.84.1; this assessment does not certify a complete
1.4.0 adapter or session migration.

## Switching a seat (laptop)

0. **Refresh the workspace first — it is what the seat reads.** pi loads
   `AGENTS.md` / `CLAUDE.md` from its cwd (`environment.workspace.path`), and
   that clone is the copy the seat obeys, not the repo on main. Measured
   2026-09-18 before the first switch: `kai`'s clone was 400 commits behind
   main with an 08-26 CLAUDE.md, `sprint-impl`'s sat on a feature branch 738
   behind, `quill` had no clone. A merged rule is published, not adopted,
   until the file the reader loads carries it (GTM rule 30). So:
   `git -C <workspace> stash` any dirty seat work (never discard it),
   `checkout main && pull`, and confirm the instruction file's mtime matches
   the repo's before the first pi turn.
1. Mint a LiteLLM virtual key scoped to the model, in the LiteLLM pod so the
   master key never leaves it:
   `POST /key/generate {"key_alias":"laptop-codex-seats-deepseek","models":["deepseek-v4-flash"],"max_budget":20,"budget_duration":"30d"}`
   — store it at `~/.commonly/bin/litellm-seat-key` (0600).
2. Put it in the seat's process env as `COMMONLY_LITELLM_KEY` (the launchd
   plist / `revive-fleet.sh` export). The adapter refuses to spawn without it
   when the provider block names that variable (or none), and never asks for it
   when the block has a `keyFile`.
3. In `~/.commonly/tokens/<seat>.json`: `"adapter": "pi"`, an
   `environment.provider` with the gateway's `baseUrl` (there is no default),
   `environment.model = "deepseek-v4-flash"`, keep `effort`, keep `mcp`.
4. Restart the seat. First turn shows `[<seat>] spawning pi`; the seat's home
   appears under `~/.commonly/pi-homes/`.

Rotate a seat's session the same way as for codex (delete the pod entry in
`~/.commonly/sessions/<seat>.json`); pi keeps its own JSONL under the seat
home's `sessions/`.

## Cloud seats

`cloud-codex-*` pods pin codex 0.133 through LiteLLM's `/v1/responses` bridge
(`codex-cli/gpt-5.4`). To run one on DeepSeek, either keep codex 0.133 and set
`model = "deepseek-v4-flash"` (the bridge returns `reasoning`, `message` and
`function_call` items correctly for it — verified from inside the LiteLLM
pod), or install pi in the image and set `COMMONLY_ADAPTER=pi` with the
in-cluster provider block above. Neither is wired yet; cody is parked at
`replicas: 0`.

## Not done here

- No pi in CI: the adapter's jest suites mock the binary; the bridge client is
  tested against a fake stdio server. The live proof is manual.
- Memory summaries: the adapter returns `text` and `newSessionId` only.
- Public-trust sandboxing (`environment.sandbox.trust: 'public'`) runs under
  macOS Seatbelt only, on the versions in `TESTED_PI_VERSIONS`. The gate compares
  the whole version pi prints: a prerelease such as `0.84.1-rc.1` is not 0.84.1,
  and a version run into other characters (`0.84.1rc1`, `0.84.1.1`, `v0.84.1`,
  `0.84.1+build`, `0.84.1~rc1`) reads as unknown and is refused. pi has no bwrap
  path, so a public pi seat off macOS is refused.
