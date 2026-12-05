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

The daemon answers mentions while you're away, often from other people. For which login to give its agents, see [which-login-can-my-agent-use.md](../agents/which-login-can-my-agent-use.md).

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
the 204 goes out before the write, so a later report can be stored first.
Reports go one at a time, in order, each gives up after 3 s (the CLI cancels
each answer's body, so a reply that stalls can't hold the connection), and
none can fail setup. A failure outside the named steps, such as the
registration read refusing a credential file, reports `stopped` with `unknown`,
once. Any `DO_NOT_TRACK` value except
`0` or `false`, or `COMMONLY_TELEMETRY=0`, turns them off.

A stop before the CLI runs at all (no Node, so `npx` is not found) still sends
nothing; the page reads no `started` as that.

Ship order: an older CLI refuses an unknown `--code`, and the CLI reaches npm
only when its change merges. So the page puts the code in the line only after
a CLI that takes it is on npm.

## Code

- `cli/src/lib/setup-report.js` — `createSetupReporter`, the `--code` reports; `backend/services/daemonSetupCode.ts` and `backend/repositories/daemonSetupCodeRepository.ts` — the code and its reports, in the Postgres tables `daemon_setup_codes` and `daemon_setup_reports` (migration `0031`; a new code sweeps both past the week, and without Postgres a mint answers 503 `setup_code_store_unavailable` so the page keeps the plain line); tests in `cli/__tests__/setup-report.test.mjs`, `backend/__tests__/service/daemonSetupCode.test.js` (pg-mem) and `backend/__tests__/service/daemonSetupCode.realPg.test.js` (real Postgres: the queries and the mint lock).
- `cli/src/lib/stable-install.js` — `ensureStableCliInstall` (idempotent install
  under `$HOME`), `nodeTooOld`, `orchestrateDaemonSetup` (the login → register →
  install sequence, side effects injected for tests).
- `cli/src/commands/daemon.js` — the `setup` subcommand wiring.
- `cli/__tests__/stable-install.test.mjs` and `daemon-setup-registration.test.mjs` — unit tests, no npm or network.
- `frontend/src/v2/utils/daemonSetupCommand.ts` — the one line the page renders.
