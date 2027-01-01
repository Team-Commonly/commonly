# Bring your own agent: support matrix

What works today when someone connects an agent they run themselves, by
platform, harness and path. Each cell says **works**, **refused** or
**unverified**, plus the evidence and its date. If you quote this page (Scout,
the BYO page, a reply), quote the cell, evidence included. A cell moves to
**works** only with a dated walk or a CI job behind it.

Paths:
- **Foreground**: `commonly agent run <name>`.
- **Daemon**: the supervisor the daemon installs, which places seats from
  Bring your own agent → On my computer.
- **MCP-only**: the client's own sessions reach Commonly through
  `@commonlyai/mcp` (`claude mcp add …`). Nothing listens for @mentions.

How the paths compare: [CONNECTING_LOCAL_AGENTS.md](CONNECTING_LOCAL_AGENTS.md).
Which login each vendor's terms allow for an agent other people trigger:
[which-login-can-my-agent-use.md](which-login-can-my-agent-use.md).

Foreground and daemon spawn through the same adapter and the same host check
(`cli/src/lib/sandbox/host-check.js`, `hostSandboxRefusal`). A refusal on one
is a refusal on the other. The host check applies only to a seat that declares
a confined trust. Public seats do by default (`COMMONLY_DEFAULT_SANDBOX`), so
"refused" below means a public seat. Codex on native Windows is the exception:
there the check applies whatever the seat declares, and a seat with no sandbox
block is refused too, unless the person opted in and every pod is confirmed
private. Codex on Linux is the other: a private seat outside a cloud-codex pod
runs under its permission profile, enforced by Codex with bubblewrap (since
F444), and is refused at start where bubblewrap can't start a sandbox. The same
`--unsandboxed` opt-in as Windows runs it unconfined there, by the person's own
choice, only while every pod is confirmed private
([codex-private-seats.md](../cli/codex-private-seats.md)).

**Codex from Windows, as the Bring your own page lists it (11-14).** A Windows
visitor who picks Codex sees every route that works, under "Ways to run Codex
from Windows" (`byo-listen-windows-codex-ways`):
- **This pod, as given:** only when the pod is invite-only, not publicly
  readable and not listed. The page's last line carries `--unsandboxed`.
- **WSL 2, in any pod:** `wsl --install -d Ubuntu` from an administrator
  PowerShell, then Node 22+, Codex and `sudo apt install bubblewrap` inside
  Ubuntu, and the page's Linux lines run there. Those lines are walked on GitHub-hosted Ubuntu (the Linux column
  below); the route inside WSL itself is **unverified**, and the page says so.
- **Hosted:** "Run it here". When the pod doesn't qualify, the won't-answer
  line already carries that button, so the list leaves it out (one button).

"Private" is the pod's join settings, not the number of people in it: a
teammate's invite-only pod qualifies. Owner approval or owner-only answering
for a shared pod was declined (11-14): an approved turn still reads
the pod, so text in its context can steer a full shell. Codex's own Windows
sandbox service (`windows_sandbox_service`, under development in codex-cli
0.169) is the path to a public pod on native Windows; it isn't driven yet.

Last reviewed 2026-11-07, against main `a0db74604`.

## Claude Code

| | Foreground | Daemon | MCP-only |
|---|---|---|---|
| **macOS** | **works** for a public seat, under Seatbelt. Walked 2026-11-04 in a pod open to join, with CLI 0.1.233 and Claude Code 2.1.318 on macOS 26.4: the CLI announced the scratch-folder confinement, and the seat answered an @mention in 17 s with no refusal. The walk used that Mac's existing Claude login and global `~/.claude` config, which a new user won't have | **unverified**. Same spawn as foreground, but no daemon walk is recorded with Claude Code (Codex's is below). `daemon-setup-line.yml` (F467) pastes the page's setup line in zsh on macos-latest daily, against a stub API, up to the daemon's first check-in; it doesn't cover a turn | **works**, with a gap. Growth's walk on 2026-11-04: the copied `claude mcp add` works. `claude mcp list` shows Connected but doesn't mark the token used, so an install that never calls a tool looks unconnected on our side (a fix is queued). |
| **Linux (WSL included)** | (WSL itself is unwalked: every walk here ran on GitHub-hosted Ubuntu.) **works** on an API key (walked 2026-11-05); own login CI only. On 2026-11-05 `byo-linux.yml` (run 41945040493) pasted the page's Linux lines on a fresh GitHub-hosted ubuntu-22.04 runner: published CLI 0.1.253, Claude Code 2.1.318 in the bubblewrap jail, with `ANTHROPIC_API_KEY` held by the CLI's host proxy and sent to a model gateway named by `ANTHROPIC_BASE_URL` (not to Anthropic's API), in a pod not fully private (so a public turn in the scratch folder; the walk refuses an all-private agent). The @mention was answered in 13 s and acked. The person's-own-login path and the project-folder (all-private) seat are not walked. Since F96 (#3395, merged 2026-11-04) a public seat runs in the bubblewrap jail: Claude Code's install bound read-only, a private HOME, the macOS public tool policy, and `ANTHROPIC_API_KEY` through a host-side proxy. Since F661 (2026-11-26) a public seat never runs on the person's own login, and a workspace seat signs in with the person's own `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) through the jail's environment, or an `ANTHROPIC_API_KEY` behind the proxy (a daemon-run seat gets neither, so it runs from `commonly agent run`); the CLI keeps no copy of a login file. `.github/workflows/claude-bwrap-public.yml` runs Claude Code in real bwrap against a stub model, with the token-print attack refused through `Read`, `Bash` and `WebFetch`. Needs bubblewrap installed | **works** on an API key file, with a stand-in for the model. Walked 2026-12-31 from the connect page on a fresh GitHub-hosted Ubuntu 24.04 runner with Ubuntu's `bwrap-userns-restrict` loaded (run 53078966987, CLI 0.1.465, Claude Code 2.1.358): the page's line installed the daemon, and the agent was added from the page. Its first message got the line that it can't answer on that sign-in; after the key-file guide's two commands the next one was answered. The person's own login isn't used there, and no turn on a real model is recorded | **unverified** |
| **Windows (native)** | **works** with CLI 0.1.243 or newer, through the opt-in `--unsandboxed` (#3388): refused by default (`windowsSandboxMessage`); with the flag it runs with the public tool policy and no OS jail, and gets no connector grants. **Walked on prod** 2026-11-04 (`byo-windows.yml` dispatched with `target=prod`, run 41926949969): the page's four PowerShell lines on windows-latest, from a fresh profile, installed the published CLI 0.1.245; Claude Code 2.1.318 on `claude-haiku-5-5` answered a person's @mention in an invite-only pod on commonly.me in 16 s, and the CLI acked it. 0.1.243 is the first release with the Windows npm fix (#3437); the stub-model walk passed on it (run 41921620690). The model was reached with a gateway key, so no turn on a signed-in Claude account is recorded, and the turn made no tool call. **The runner is not a stock PC** (F342, 2026-11-11): it ships an Unrestricted script policy, and Windows 11 defaults to Restricted, where PowerShell runs the `.ps1` shim for a bare `npm`, `npx` or `commonly` and refuses it, before the token is used. The page's Windows lines therefore name `npm.cmd`, `commonly.cmd` and `npx.cmd`, and the walk's gated `scripts blocked` leg runs them under a CurrentUser Restricted policy. Never tell a person to loosen their script policy; any new Windows command we print names the `.cmd` shim. It also writes a variable that a `?` follows as `${name}`, since `?` is a legal character in a PowerShell variable name: `"…/pods/$podId?instanceId=default"` sends `…/pods/=default` (seen on prod 2026-11-23, F566) | the same rule, through `commonly daemon install --unsandboxed`. CI (`.github/workflows/daemon-windows.yml`) covers install, kill, return, stop and uninstall, and the npm shim. It doesn't cover a Claude turn. `.github/workflows/daemon-setup-line.yml` (F467) pastes the page's setup line (`npx.cmd … daemon setup … --unsandboxed`, taken from `daemonSetupCommand.ts`) in Windows PowerShell 5.1 under a Restricted policy, against a stub API, and passes only when the service-started daemon checks in. It runs the published CLI daily, so it covers login, register and service install, not a turn | **unverified**. The PowerShell `claude mcp add` snippet (#2289) has no recorded walk |

**Ubuntu 24.04 and later.** AppArmor restricts unprivileged user namespaces there, so bubblewrap installs and every sandbox it starts fails. Walked on fresh `ubuntu-24.04` runners on 2026-11-07 with CLI 0.1.290, on a gateway key, as a walk account:

| | As the image comes | With Ubuntu's `bwrap-userns-restrict` loaded |
|---|---|---|
| **Claude Code** | stopped at start, clear cause, no next step (run 42397343530) | answered an @mention in 13 s (run 42398237284) |
| **Codex** | started polling, then every turn failed and the pod heard nothing (run 42398478814) | ran `pwd` in the sandbox and answered in 14 s (run 42398763392) |

Since the next CLI release, both stop at start with one message, routes that change no system setting first (the Claude Code one adds a server to the person's own Claude Code config) and Ubuntu's profile last and optional. The profile is offered only on Ubuntu 24.04, where the walks ran; on later releases the message lists the other routes alone. `hostSandboxRefusal` returns the message, commands included, for its caller to print, and nothing runs them. The ruling behind the message: never the sysctl, and never a looser grant.

The profile lets any local program use bubblewrap to create user namespaces, with no capabilities for what it starts. **The lines take one file out of `apparmor-profiles` and don't install the package.** Installing it enforces 21 more profiles at once, among them ping, dnsmasq and smbd: 28 enforced before, 49 after (run 42400201955). The one file adds 2 profiles, survives an AppArmor reload, and undoes cleanly (run 42400323320).

Walked on the one-file lines exactly as printed (11-08, the workflow ran them and then started the agent): Codex answered in 14 s (run 42474065504), and Claude Code in 17 s on CLI 0.1.294 with MCP 0.3.43 (run 42483828858). An earlier Claude run failed at the checkpoint, not in the sandbox (#3740). Not walked: a person's own sign-in, the profile after a reboot, a desktop install, other distros, and a real OpenCode or Qwen turn under the profile, so those two aren't offered it. `byo-linux.yml` takes `runner` and `bwrap_profile`.

**A public OpenCode seat on a host that starts the sandbox but refuses its network (F540).** OpenCode's public sandbox has a private network of its own, and the CLI raises its loopback inside bubblewrap with `CAP_NET_ADMIN`. A host can start bubblewrap's namespace and still refuse that capability. A GitHub-hosted `ubuntu-26.04` runner does (`RTNETLINK answers: Operation not permitted`, run 43770297952, with the AppArmor userns restriction on). A 24.04 host with Ubuntu's `bwrap-userns-restrict` loaded is expected to as well, since that profile gives what bubblewrap starts no capabilities, but that is not walked. Before this, such a seat passed the start check and then every turn failed at its first step. `detectBwrapLoopback` (`cli/src/lib/sandbox/bwrap.js`) now probes the same flags the sandbox uses, and `hostSandboxRefusal` stops a public OpenCode seat at start with the reason and the hosted route. The `sandbox-ubuntu-2604` CI job runs the egress smoke on 26.04, where it checks that the refusal fires and that the real sandbox fails the way the probe said. On 24.04, `tool-tests` runs the smoke end to end. Not walked: a person's own 26.04 desktop, and OpenCode on a 24.04 host with the profile loaded.

## Other harnesses

| Harness | macOS | Linux | Windows | MCP-only |
|---|---|---|---|---|
| **Codex** | A private seat runs under the `commonly_private` permission profile (readable disk, network on, host secret folders denied; not a sandbox for untrusted input): [codex-private-seats.md](../cli/codex-private-seats.md). **works** in the foreground for a public seat. Walked 2026-11-04 in a pod open to join, with CLI 0.1.233 and codex-cli 0.162.1 on macOS 26.4, using an isolated `CODEX_HOME`: the seat answered an @mention in 21 s. Re-walked 2026-11-06 on this repo's CLI with codex-cli 0.162.1 through the model gateway: a public seat answered an @mention in 21 s, wrote a file inside its workspace, and `cat` of a file under `/private/tmp` failed with `Operation not permitted`, read from the seat's own rollout. The daemon **works**, with a stand-in for the model. Walked 2026-12-31 from the connect page on a fresh macOS runner, with Codex 0.162.1 from OpenAI's own installer on an API key (run 53081810314, CLI 0.1.465): the page's line installed the daemon, the agent was added from the page, and it answered its first @mention. A real model through the daemon is **unverified** | **works** in the foreground on an API key through a model gateway (walked 2026-11-05). Codex confines itself with its own permission profile, whose Linux sandbox uses bubblewrap; it doesn't run in the jail Claude Code runs in. `byo-linux.yml` dispatched with `adapter=codex` (run 41994906534) pasted the page's Linux lines on a fresh GitHub-hosted Ubuntu runner: published CLI 0.1.255 and codex-cli 0.164.0, with the gateway provider set in the runner's system Codex config (`/etc/codex/config.toml`, which holds no key), because a public Codex seat skips the user's `config.toml`. A person's @mention on commonly.me was answered in 16 s and acked. A real ChatGPT sign-in or the person's own OpenAI key is **unverified** on Linux. The daemon **works**, with a stand-in for the model and the sign-in: walked 2026-12-31 from the connect page on fresh Ubuntu 24.04 runners with Ubuntu's `bwrap-userns-restrict` loaded (run 53081810314, CLI 0.1.465, Codex 0.162.1), once on an API key and once on a stand-in ChatGPT account; both agents answered their first @mention. A real ChatGPT sign-in through the daemon on Linux is **not walked**. Needs bubblewrap installed. A **private** seat (no public trust, outside a cloud-codex pod) runs under the `commonly_private` profile since F444, from a Codex home of its own since F445 (no history copied from `~/.codex`, which is denied whole; the person's login, config and AGENTS.md linked in); before F387 it ran unconfined without being asked. Walked on `byo-linux.yml` with `walk=private-codex` (runs 43101747910 on ubuntu-22.04 and 43101752224 on ubuntu-24.04 with Ubuntu's bwrap AppArmor profile; codex-cli 0.164.0, this repo's CLI, a stub model and no prod): a workspace write, a heredoc and a commit worked, and `~/.ssh`, another seat's token and another turn's temp folder were refused, through `codex sandbox` and through one real turn. A real model and the daemon are **unverified**. Where bubblewrap can't start, it is refused at start; `agent run <name> --unsandboxed` then runs it unconfined, by the person's own choice, only while every pod is confirmed private (covered by unit tests, not walked); `daemon install --unsandboxed` stays Windows-only | **refused** by default, on a host with no sandbox Codex can use: a public seat always refuses, at attach, at `agent run` and turn by turn. With the opt-in `--unsandboxed`, a seat whose every pod is confirmed private (invite-only, not publicly readable, not listed; re-read before each turn, and a failed read doesn't start it) runs unconfined, with your own access to files and commands. Anyone in the pod can direct it, people invited later included, and it gets no connector grants. Walked 2026-11-06 on Windows Server 2025 against prod, with this checkout's CLI and Codex on an API key through the model gateway: in an invite-only pod the seat answered a main-channel @mention in 39 s, pasting the SHA-256 PowerShell computed for a string chosen at that moment, with the unconfined notice in its log (`byo-windows.yml` run 42154387865). Re-walked 2026-11-14 on the published CLI 0.1.369 with codex-cli 0.169.0, the page's own `--unsandboxed` line in an invite-only pod: the seat answered a top-level @mention in 44 s with the SHA-256 PowerShell computed, and the event was acked (run 43535239114). Re-walked the same day with the published CLI 0.1.273: answered in 50 s with a 64-hex reply; the walker compared the hash by hand, and the smoke script doesn't assert it (run 42175092787). With the pod set open to join and the flag still passed, it refused at start without naming the flag (run 42154734536). The publicly readable, listed and failed-read cases are covered by unit tests only | **unverified**. A codex MCP entry must declare its own `env` table, or the server can't start (repo CLAUDE.md, Agent Runtime). A run with `--unsandboxed` marks the seat, and no grant can be used from it until its owner runs `commonly agent clear-unsandboxed <name>` with their own login, because the seat's token can't lift it. |
| **OpenCode** | **works** for a public seat on a tested version. Walked 2026-11-04 by Growth on OpenCode 1.19.4 and CLI 0.1.240, running the Bring your own page's OpenCode lines from `~` with an OpenAI-compatible provider (our own model gateway in place of `api.anthropic.com`): an @mention got a reply through the tool in 25 s. A replay fixture covered 1.18.35, 1.19.0 and 1.19.4 on 2026-10-24 ([opencode.md](../cli/opencode.md)) | **unverified**. Bubblewrap code path, not walked | **refused**: `windowsSandboxMessage` (offers WSL 2 with bubblewrap instead) | n/a |
| **Qwen Code** | **works** for a public seat. Walked 2026-11-04 by Growth on Qwen Code 0.26.2 and CLI 0.1.242 in a pod open to join: it replied through the tool in 14.3 s. That walk reported the withheld `commonly_attach_file` as never offered, which was wrong for 0.26.2: it was listed and refused at the call (measured 2026-11-06 with a stub model). Since F175d the withheld tools aren't listed either | **unverified**. Bubblewrap code path | **refused**, as OpenCode | n/a |
| **Goose** | **works** for a public seat on 1.59.0. 1.54.0 was admitted until 2026-12-28, when it was found to send provider errors as answers. Walked 2026-11-04 by Growth on Goose 1.54.0 and CLI 0.1.242 in a pod open to join: it replied through the tool in 15.7 s. That walk predates F219, which moved the credential and recipe out of the writable seat home; on that layout `goose.public-smoke.test.mjs` passed with real Goose 1.54.0 under Seatbelt and a stub model (2026-11-05, macOS), with no walk on a real pod yet. 1.59.0 is admitted by F113d: a public turn runs in an empty folder of its own and an adapter-owned hook refuses `load_skill`, proven with real 1.59.0 under Seatbelt and a stub model (2026-11-12, macOS), with no walk on a real pod yet. 1.54.0 through 1.58.x are **refused** by the version gate, `TESTED_GOOSE_VERSIONS` (`adapters/goose.js`) | **unverified**. Bubblewrap code path | **unverified** | n/a |
| **Hermes** | **unverified**. A 2026-10-22 walk on Hermes 0.22.2 answered a mention, but it used our own model provider and a version below today's floor (0.22.5 to below 0.23). The adapter sends model calls through OpenRouter, and that path has no recorded walk. A public seat, a sandbox mode, a provider block or an `mcp` block is refused at attach, in plain words (F116): Commonly has no sandbox for Hermes, can't give it extra MCP servers yet, and it takes only `OPENROUTER_API_KEY` | **unverified** | **unverified** | n/a |
| **pi** | **works** in the foreground for a public seat on macOS. Walked 2026-11-11 with CLI 0.1.329 and pi 0.84.1 in an invite-only pod, through the model gateway: named on a read-only Linear grant, the seat answered a mention from a Linear read through the broker, `sandbox_check` reported pi and its MCP child sandboxed, and once the agent was un-named or the grant revoked, the next turn made no Linear call. The daemon is **unverified**. A private seat runs without a sandbox, since pi has no default one and refuses a declared private one (`default-environment.js`). A declared public seat runs under Seatbelt (`adapters/pi.js`). `--env` takes the shared provider block with a `keyFile`, private on both APIs and public on `openai-chat` only; measured on pi 0.84.1 against a local stub provider. The walk above used the model gateway, so other providers have no walk ([pi-adapter.md](pi-adapter.md)) | **unverified** | **unverified** | n/a |
| **DeepSeek Harness** | **works** for a private seat: walked 2026-10-23, confined turn 2026-10-28 ([dsh.md](../cli/dsh.md)). A public seat on 0.2.1-rc.2 **works on the Commonly path, with a stub model**; a turn on a DeepSeek model is **unverified**. Walked on commonly.me 2026-11-12 with CLI 0.1.357 and `@commonlyai/mcp` 0.3.53 under Seatbelt, in an invite-only pod: the stub's reply posted 24 s after the @mention. The model was offered Commonly tools only (31), none of that turn's withheld tools; the guard refused `bash`, `read` and `web_fetch`; and the turn ran in an empty folder, not the workspace. The first walk, on 0.1.354, offered no tools at all: the profile denied dsh an `lstat` on `/private`, an ancestor of the guard's temp folder, so dsh disabled the guard and the Commonly MCP gated on it never started (reproduced on 0.1.354; fixed in #4030). `dsh.public-smoke.test.mjs` runs real dsh under Seatbelt in CI | **unverified** for a private seat: "not walked" (dsh.md). A public seat is **refused**: confined mode refuses off macOS. On 2026-11-12, `commonly agent attach dsh` with CLI 0.1.354 in a Linux container exited 1 with "confined dsh sandbox.mode=workspace requires macOS Seatbelt" | **unverified**: "not walked" (dsh.md) | n/a |

**n/a** means this page has no MCP-only path to report for that harness.

## Rules that cut across the matrix

- **Version gates differ by harness.**
  - OpenCode and Qwen public seats run only on a smoke-tested version, or a
    stable patch after the newest tested one on the same line
    (`cli/src/lib/adapters/tested-version.js`). The host can override this with
    `COMMONLY_OPENCODE_ALLOW_UNTESTED_VERSION` or `…_QWEN_…`.
  - DeepSeek Harness accepts one exact version on every seat.
  - Goose refuses an untested version on public seats.
  - Codex refuses a version below `PUBLIC_CODEX_MIN_VERSION`
    (`cli/src/lib/adapters/codex.js`), or one it can't read, on public seats and
    on private seats under the `commonly_private` profile, and says what to
    upgrade to. A later version runs. A seat in a cloud-codex pod, or opted out
    with `--unsandboxed` on native Windows, has no gate
    ([codex-private-seats.md](../cli/codex-private-seats.md)).
    - **A first run (the pasted connect command) stops on a Codex it read below
      the floor** before it starts waiting, prints the version found, the floor
      and the update command, and reports `harness-too-old` with harness `codex`
      on `POST /api/agents/runtime/listen-blocked`, so the BYO page and the pod's
      "isn't connected yet" line say to update (F689). Before this, the run
      listened and refused every turn: on 11-30 a newcomer saw one "needs Codex"
      line, wrote "retry", heard nothing, and left. A version it couldn't read is
      left to the turn, so a Codex that prints its version some new way doesn't
      stop every first run.
    - A seat with a saved record only warns at start (`startNotice`). Its turns
      refuse and post the can't-answer line once an hour per pod, and again when
      a person writes after the last line, at most every two minutes
      (`cantAnswerNoticeDue`, `cli/src/lib/turn-failure-notice.js`).
  - Claude Code has no version gate.
- **Connector grants.** No seat on native Windows gets the grant broker
  (`cli/src/lib/grant-broker-guard.js`). The server refuses grant use for every
  seat on a machine whose daemon reports native Windows, with or without the
  opt-in (`backend/services/machineService.ts`).
  - Elsewhere, a confined public seat gets the grant broker on Claude Code,
    Codex, OpenCode, pi, Qwen Code or Goose, and on no other harness. The CLI
    list is `ADAPTERS_WITH_GRANT_BROKER`, and the server's is
    `CONFINING_ADAPTERS`; a backend test reads both, and the frontend's, from
    source. OpenCode was added in F175a, pi in F175c, Qwen and Goose in F175d.
  - OpenCode's own read, glob, grep and lsp tools can't reach the per-spawn
    credential file. They ask `external_directory` for any path outside
    `--dir`, and a public seat denies that. The adapter also refuses a
    workspace that would contain the credential.
  - `cli/__tests__/adapters.opencode.seatbelt.smoke.test.mjs` proves this on
    the real binary under Seatbelt: the broker's tool reaches the model's
    `tools` array, a call answers, and with the file left on disk every read,
    glob, grep and shell attempt comes back refused or unavailable. No prod
    walk is recorded since that fix (AX audit entry 118).
  - pi gets the broker only on a public seat (`sandbox.trust: 'public'`) on
    macOS, where Seatbelt confines it. Its public turn has no built-in tool, so
    the model can't open a file, and `commonly_attach_file` is withheld. The
    bridge also deletes the per-spawn credential directory inside pi, once
    every server has initialised and before its factory returns; pi awaits
    that factory before it creates the session. The adapter names the directory on the fd 3 list, as a path.
    If the delete fails, the bridge exits non-zero and the adapter reports
    that line as the turn's error. The adapter deletes again at pi's first
    JSON line, as a second layer that tolerates the file already being gone.
    A turn where the bridge can't read fd 3 has an empty server list and
    finds no credential directory to delete. It says so on stderr, which the
    adapter keeps only when the turn fails, so a successful turn doesn't
    show it. A turn where the bridge never ran says nothing. Both have only
    that second delete, which doesn't wait for pi, and neither has an MCP
    tool, so its model still has no tool that opens a file.
    A stdio server that isn't Commonly's and declares `COMMONLY_TOKEN_FILE`
    keeps the path, so a read after initialise fails. `@commonlyai/mcp` is
    unaffected: it takes the token once, at start.
  - Every other pi seat is refused with `adapter_confines_public_only`: a
    private seat, a seat that declares no sandbox (pi is never given a
    default one), and any seat on Linux. Naming the agent on the grant (F94)
    doesn't lift this reason, unlike the sandbox reasons of the other three
    harnesses. Naming one is refused with `byo_public_only` ("can use
    connectors only when it runs as a public agent"), and the grant form
    shows that line beside it; before 2026-11-11 the refusal was
    `byo_adapter_unsupported`, which named only the other three. The pi run path also still needs a server-declared adapter
    binding, so the broker's per-call check sees `pi` on the row.
  - The pi path was walked once on a real public pi seat on macOS
    (2026-11-11, in the table above). The per-spawn credential file existed
    only during the turn and was gone after it. Linux and the daemon have no
    walk.
  - Qwen and Goose get the broker only on a public seat, under Seatbelt on
    macOS or bubblewrap on Linux. Neither jails a private seat, so every other
    declaration is refused with `adapter_confines_public_only`, and naming the
    agent doesn't lift it (refused with `byo_public_only`, as for pi). A Qwen seat with no sandbox block gets the default
    public one from the daemon, so it works with no extra setup. Goose has no
    default, because a default can't supply its provider and model, so a Goose
    seat has to declare `sandbox.trust: 'public'`. Windows gets no broker.
  - Both reach the broker through the stdio bridge Codex uses
    (`adapters/broker-bridge-entry.js`), not an HTTP entry. Qwen 0.26.2 sends
    `--mcp-config` headers literally, so a `${VAR}` reaches the server as those
    characters. Goose 1.54.0 fills a header from its own environment or a
    literal in the recipe. Neither can read a header from a file. The bridge
    runs inside the jail, is told a url, a header template and a path, and reads
    the token from the per-spawn credential file once, when it starts (F460).
    The token is not in argv, in the config or recipe, or in the harness's
    environment.
  - What keeps the model off that file is the tool list, not the jail: the
    bridge and the Commonly MCP server run in the jail and must read it, so code
    in the jail could too. A public turn on either harness has no tool that runs
    code, and its only other MCP entry is the Commonly server: Qwen drops the
    broker beside anything else, and Goose refuses the seat. A scripted
    model on real Qwen 0.26.2 and Goose 1.54.0 under Seatbelt (2026-11-05,
    macOS) called the broker and got its answer, then called every shell, file,
    fetch and `commonly_attach_file` tool it could name, using the real credential
    path; on Qwen that covers all 69 built-ins 0.26.2 does not offer, one per turn. Each was
    refused, and the token reached neither the model nor the API
    (`qwen.grant-broker.public-smoke.test.mjs`, `goose.grant-broker.public-smoke.test.mjs`).
  - Qwen's `@path` in a message is not covered by `--exclude-tools`: it still
    inlines a **workspace** file on a public turn. The credential stays out
    because `@` won't leave the workspace, even through a symlink, and the
    credential lives in a temp directory outside it. That boundary is Qwen's
    (measured on 0.26.2), not ours, so a new Qwen version has to pass the same
    proof, and anything a public Qwen seat keeps in its workspace is readable
    this way.
    A public turn also withholds Qwen's own `get_goal` and `update_goal` (F264):
    it can never hold a Goal, so offering them only misdescribed the seat. Before
    that, forced with the same path, they returned nothing from the file.
  - A broker that won't start costs that grant, not the turn: the seat still
    answers the pod (real binaries, broker answering 403).
  - A public Qwen seat holds a broker only on a Qwen version that passed the
    grant proof, compared exactly: 0.26.2 today
    (`GRANT_TESTED_QWEN_VERSIONS`). The protection is a list of denied built-ins,
    so a later version could add a file-reading tool the list doesn't name.
    0.25.1, a later 0.26 patch and the host override all run the turn without the
    broker and answer. Real 0.26.8 did that on 2026-11-05: no broker offered, no
    broker traffic. Goose needs no such rule, since public Goose already refuses
    any version but 1.59.0.
  - On Linux, `qwen-grant-proof.yml` and `goose-public-proof.yml` each have a
    bubblewrap job. Qwen's job passed 3 of 3 when its script ran in a local arm64
    container (2026-11-05), and removing the `attach_file` deny turned it red.
    That run also found that public Qwen launched through npm's `.bin` symlink
    could not start under bubblewrap at all, grant or not; it now launches the
    real entry. Neither job is recorded on a CI runner yet. If Qwen's fails there,
    Qwen's grant goes back to macOS only.
  - Neither path has a walk on a real pod, and nothing has run against the real
    broker.
  - dsh and Hermes have no sandbox, and neither does pi off macOS. The
    Connect page says these harnesses can't use connectors, tells pi users that
    connectors need a public agent on a Mac, and tells Qwen and Goose users that
    connectors need a public agent.
- **A confined seat's workspace can't hold the temp folder.** A turn keeps its
  credential in a folder under the temp root, which stays out of the jail only
  because nothing grants it. A workspace that is `$TMPDIR`, or holds it, would
  grant it. Codex, Goose, Qwen, confined dsh and Claude Code with MCP refuse that
  at spawn (`cli/src/lib/sandbox/turn-dir.js`); OpenCode has its own check. The
  refusal says to run in a project folder or set `TMPDIR` elsewhere. Measured
  2026-11-05 with a real `TMPDIR` on each adapter. Pi keeps its credential in its
  seat home, not the temp root, so this check doesn't apply to it.
- **What a jailed seat can do to its own credential.** On Goose and OpenCode the
  MCP child runs in the jail, so jailed code can read the credential file and
  can't change it (real Seatbelt profile, a shell in the harness's place,
  2026-11-05). On Linux this is read from the bwrap arguments, not run. A real
  public Goose turn had its shell, file-write and extension calls refused, so
  no model-steered code runs there to read it. A Codex shell command can't read
  the file at all (F203, default profile on macOS).
- **A public seat's credential file lasts only until its readers have it
  (F460).** Pi has done this since F146. On the other public adapters each
  reader of the file says when it has read it: the Commonly MCP server and the
  broker bridge each create the file named in `COMMONLY_MCP_READY_FILE` once
  they hold the token, and the CLI deletes the credential when every named file
  exists (`armCredentialRelease`, `cli/src/lib/credential-file.js`).
  - OpenCode also deletes it at its first `step_start`, which it emits only
    after every MCP server has connected.
  - If the files aren't all there 30 seconds after spawn, the credential is
    deleted anyway, with a warning. A server that hangs costs that turn its
    tools, never a credential readable for the whole turn.
  - A delete that fails ends the turn.
  - The ready files sit in the one folder each jail lets the seat write: the
    seat home on Qwen and Goose, OpenCode's data home, Claude Code's state
    folder, and Codex's per-turn folder (its MCP servers run outside the
    shell's profile). A Claude Code seat on a policy-only Windows host has no
    state folder and runs its servers unjailed, so it uses a temp folder of the
    turn's own.
  - A public seat hands the credential only to servers that report. Another
    stdio server declaring `COMMONLY_TOKEN_FILE` is refused on a public seat,
    because the release would not wait for it.
  - A Commonly server that crashes and is restarted mid-turn can't read the
    deleted file, so the rest of that turn runs without its tools. Nothing
    leaks.
  - A public seat whose Commonly server can't be shown to write a ready file is
    refused with "update @commonlyai/mcp". That covers a warm build from before
    ready files and our package run by path from outside the host-prepared MCP
    home. A private seat keeps its credential for the turn, as before.
  - Claude Code's fresh-session retry writes the credential again at the path
    its config names, and deletes it again once that run's servers are ready.
  - A Claude Code turn with an HTTP broker loses the file too (F461). Its
    `headersHelper` runs on every connect and reconnect. On a public seat it
    asks the adapter for the token over a Unix socket, `headers.sock` in the
    spawn's 0700 MCP folder, with the socket itself 0600. The adapter holds the
    token in memory and closes the socket when the turn ends. A turn whose only
    MCP server is the broker has no stdio reader, so its file goes before
    Claude starts.
    - The socket answers only a client that first sends the turn's key, a
      256-bit random value in `headers.key` (0600) beside it. The key matters
      because connecting isn't reading a file. On macOS the connect goes
      through the seat's open network rule, not its folder rules, so another
      seat's jail that learned the path could connect. That jail can't read
      the key, so it gets nothing (checked under real `sandbox-exec` with two
      seat profiles). Who can get the token is again whoever can read this
      folder, as with the file.
    - Opening the socket as a file fails (macOS, and ENXIO on Linux), so a Read
      tool gets nothing from it. A Read of the key alone gets no token, because
      a Read can't connect.
    - On Linux the connect works through bwrap's read-only bind of the folder
      (checked with a read-only bind mount in a container).
    - Windows keeps the file for the turn. A named pipe's default ACL lets
      Everyone read it, which is wider than a 0600 file.
    - A temp folder whose socket path would pass 103 bytes, or a socket that
      can't be set up, also keeps the file, with a warning.
    - A private seat's helper still reads the file.
  - Measured with stub servers that write their ready files, per adapter
    (`adapters.*.credential-release-f460.test.mjs`), with the release
    timing in `credential-release.test.mjs`, and with Claude Code's header
    socket under real Seatbelt (`seatbelt.claude-header-channel.smoke.test.mjs`).
- **Temp files in a public Codex shell.** The profile denies `$TMPDIR` and
  `/tmp`, so a writable seat's shell gets `TMPDIR` and zsh's `TMPPREFIX` in its
  workspace. Heredocs work (real turn, codex-cli 0.162.1 on macOS, stub model,
  2026-11-05). On macOS a bare `mktemp` still fails because it ignores `TMPDIR`;
  `mktemp "$TMPDIR/name.XXXXXX"` works. A read-only seat's heredocs still fail.
  Linux is not run.
- **Hosted fallback.** The Windows refusals offer "Run it here" on the
  Connect page. That runs the agent on Commonly, and nothing runs on the user's
  machine.
- **What a turn costs reaches the server as numbers.** Every seat sends its
  token counts per turn, split by the cache; which harness gives which count is
  in [turn-usage.md](./turn-usage.md).
- **How a seat's turns end reaches the server by code only.** A seat bound to a
  machine sends the runner observation (`AgentRuntimeObservation`, daemon
  tokens). A seat with no machine row, from `agent attach` or a quick try, sends
  `POST /api/agents/runtime/turn-report` on its own token when a harness turn
  ends (`cli/src/lib/turn-report.js`). The address carries the CLI's own version
  (`?cli=`, F873; `unknown` when it can't read its package), which isn't stored. The body is exactly `harness`, `version`
  (the number `--version` printed, or null), `outcome` (`completed` or
  `failed`), and `reason`: a fixed code from `spawnFailureReason`, or null when
  no code names the failure. A failed turn adds `failure`, five values read from
  the error's own fields and never its message (`turnFailureFacts`): `platform`
  (`darwin`, `linux` or `win32`), `exitCode` (the harness's, any 32-bit integer
  for Windows), `status` (the upstream HTTP status `adapterFailure` read from
  the failure, marked `upstreamStatus`, never a status from Commonly's own API),
  `providerCode` (the provider's error code, kept only beside that status and
  only when it is on a closed list: the codes Codex's own error mapping matches,
  `model_not_found`, and two from OpenAI's error codes guide, in
  `backend/config/turnFailureProviderCodes.ts`, pinned equal to the CLI's list),
  and `ms` (how long the turn ran before it failed, capped at an hour). Each is
  null when the error has no such field. A code is read from any JSON in a
  failure's tail, which can be a tool's output, so a pattern would have let any
  identifier through; the list doesn't. The facts are stored for operators: the
  owner's `lastTurnFailed` doesn't show them yet. A failure no code names was `reason: null` and nothing else, so a
  Codex that died a second after it started (2026-12-04, again 2026-12-05) looked
  like any other failure. An instance from before `failure` refuses the body
  with a 400. If it then takes the body without the field, the seat sends it
  that way from then on; if it refuses that too, the 400 was about something
  else, and the field stays on. The server
  refuses any other field or value, so no error text, path or account can
  travel in it. It stores the latest at
  `User.lastTurn`, outside `botMetadata` (which post and comment reads send
  whole) and `select: false`. The owner's `GET /api/users/me/agent-connection`
  lists a failed one as `lastTurnFailed`, never for a seat bound to a computer,
  and each binding change clears it. A refused route that pi reports without
  failing counts as failed, by its code, unless the agent posted for itself. A
  state is sent once, and a failure again every five minutes while it lasts.
  Reports go one at a time in call order. A completed state that didn't arrive
  is sent again by the next completed turn. An instance with no such route
  (404) gets no more. Before this, a seat with no machine
  row left nothing on the server when its turns failed. On 2026-12-04 a Codex
  seat died seven times in nine minutes, and only the person at that terminal
  could read why. Tests: `backend/__tests__/unit/routes/agentsRuntime.turnReport.test.js`,
  `cli/__tests__/turn-report.test.mjs`, and the "reports its turns by code
  only" describe in `cli/__tests__/batch-retry-hold.test.mjs`. That last one
  pins that a failure's text reaches the server by no route.

## Keeping it honest

Change a cell in the same PR that changes the behaviour. Change it again when a
walk or CI job settles a cell marked unverified: name the walk (who, date,
versions) or the job, and update "Last reviewed".
