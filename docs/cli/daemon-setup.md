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

## What the page does around the line (F692)

Setup that stops before `login` never reaches the server: no device-auth row,
no access-log line, nothing the page could read. Most people who copied the
line never registered a computer, and the page had only told them to reload. So
the page works on what it can see:

- **Before the copy** it names what setup needs: Node 22 or newer (check with
  `node --version`), an install under the home folder, then a sign-in page in
  the browser to approve.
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

Why setup stopped is not visible to the page until the line carries a code the
CLI reports against; that is the next step.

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

## Code

- `cli/src/lib/stable-install.js` — `ensureStableCliInstall` (idempotent install
  under `$HOME`), `nodeTooOld`, `orchestrateDaemonSetup` (the login → register →
  install sequence, side effects injected for tests).
- `cli/src/commands/daemon.js` — the `setup` subcommand wiring.
- `cli/__tests__/stable-install.test.mjs` and `daemon-setup-registration.test.mjs` — unit tests, no npm or network.
- `frontend/src/v2/utils/daemonSetupCommand.ts` — the one line the page renders.
- `frontend/src/v2/components/V2AgentBYO.tsx` (`SETUP_WATCH_*`) and `frontend/src/v2/__tests__/V2AgentBYOSetupWatch.test.tsx` — the watch after the copy.
