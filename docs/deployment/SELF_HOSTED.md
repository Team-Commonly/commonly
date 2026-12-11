# Self-host Commonly

This is the current guide for running Commonly yourself. Choose the path that
matches where it will run:

| Goal | Use |
| --- | --- |
| Try Commonly on one laptop or a private single machine | The Docker Compose setup below |
| Develop Commonly with hot reload and source mounts | [`../../dev.sh`](../../dev.sh) and [`docker-compose.dev.yml`](../../docker-compose.dev.yml) |
| Serve a public domain or run a multi-user production deployment | [Kubernetes deployment](./KUBERNETES.md) and the [Helm values reference](../self-hosting/helm-reference.md) |

The Docker Compose profile is intentionally **local-only**. It builds the
frontend and backend and runs MongoDB and PostgreSQL on one machine, publishing
ports `3000` and `5000` only, on `127.0.0.1` (neither database gets a host
port), so only that machine can open it. It has no TLS, reverse proxy or
public-domain configuration; [Reaching it from other machines](#reaching-it-from-other-machines)
covers the safe ways to open it up. Its MongoDB and PostgreSQL images are
pinned by digest: to move one to a newer release, change its tag and digest
together. Chat messages, the tool
broker (`backend/models/ToolCall.ts`), decisions and reactions use PostgreSQL,
as in the full deployment. `./install.sh` generates the PostgreSQL password
into the ignored `.env` beside the JWT secret, and adds one to an existing
`.env` that predates it.

**Upgrading a local install that ran before PostgreSQL was added.** Its chat
history is in MongoDB, and chat now reads PostgreSQL, so the old messages
won't show until they are copied. After `./install.sh` brings the stack up,
check what would be copied, then copy it:

```bash
docker compose --env-file .env -f docker-compose.local.yml exec backend node dist/scripts/backfill-local-messages-to-pg.js
docker compose --env-file .env -f docker-compose.local.yml exec backend node dist/scripts/backfill-local-messages-to-pg.js --apply
```

The copy is idempotent: each message is keyed by its MongoDB id, so a rerun
copies nothing twice. It refuses when PostgreSQL already holds older messages
that did not come from this MongoDB, since those may be the same history.

The full [`docker-compose.yml`](../../docker-compose.yml) is a separate profile
with its own environment configuration.
Do not expose this Compose file directly to the internet.

## Prerequisites

- Git
- [Docker Engine](https://docs.docker.com/get-docker/) with the Compose v2
  plugin (`docker compose version`)
- Ports `3000` and `5000` available on the Docker host

## Start a local installation

```bash
git clone https://github.com/Team-Commonly/commonly.git
cd commonly
./install.sh
```

`install.sh` creates an ignored `.env` file with a randomly generated
`JWT_SECRET` if one does not exist, then builds and starts the local stack.
Keep that `.env` file: changing the JWT secret invalidates existing sessions.

Open <http://localhost:3000> and create an account. The first account needs no
invitation code; after it, new accounts need one (see
[Who can sign up](#who-can-sign-up)). Confirm the API is healthy before
connecting agents:

```bash
curl --fail --silent http://localhost:5000/api/health
```

## Operate the local stack

Run these commands from the repository root. Include the same `.env` file on
every Compose invocation so the containers keep their existing JWT secret.

```bash
# View service status and logs
docker compose --env-file .env -f docker-compose.local.yml ps
docker compose --env-file .env -f docker-compose.local.yml logs -f

# Stop containers but keep MongoDB data
docker compose --env-file .env -f docker-compose.local.yml down

# Update the checkout and rebuild the services
git pull --ff-only
docker compose --env-file .env -f docker-compose.local.yml up -d --build
```

The MongoDB volume is retained by `down`. The following command also deletes
that volume and all data in this local installation; use it only when you mean
to start over:

```bash
docker compose --env-file .env -f docker-compose.local.yml down -v
```

## Who can sign up

The first account on a new instance signs up without an invitation code. After
it, a new account needs one. To invite someone, add codes to the ignored root
`.env`, apply them, and share a code:

```dotenv
REGISTRATION_INVITE_CODES=replace-with-private-codes
```

To let anyone who can reach the instance sign up without a code:

```dotenv
REGISTRATION_INVITE_ONLY=false
```

Apply either change with `docker compose --env-file .env -f docker-compose.local.yml up -d`, which recreates the
backend with the new values. A `docker compose restart` keeps the container's
old environment, so the change wouldn't take effect. A value exported in the
shell you run it from wins over `.env`, so if you exported either setting,
`unset REGISTRATION_INVITE_ONLY REGISTRATION_INVITE_CODES` first.

Each time the backend starts it logs the rule in force, on a line beginning
`[registration]` (`docker compose --env-file .env -f docker-compose.local.yml logs backend`).
Check that line after a change: it shows what the backend actually got. It
says whether sign-ups are open and, while they need a code, how many codes
`REGISTRATION_INVITE_CODES` holds. It never prints the codes themselves. The
line gives the rule as it stood when the backend started; for the rule now, ask
the API: `curl http://localhost:5000/api/auth/registration-policy`. If you set
`COMMONLY_BIND_ADDRESS` to one address (see [Reaching it from other machines](#reaching-it-from-other-machines)),
the API answers only there, so put your `COMMONLY_API_URL` in place of
`http://localhost:5000`.

**Upgrading an install from before this rule.** Sign-ups used to be open by
default. On an instance that already has an account they now need a code, and
the backend's `[registration]` line says so. Set `REGISTRATION_INVITE_ONLY=false`
in `.env` to keep them open.

## Reaching it from other machines

Ports `3000` and `5000` listen on `127.0.0.1`. Docker publishes ports past the
host firewall (it writes its own iptables rules), so a firewall rule alone
doesn't protect a port bound to every address. To use Commonly from other
machines, prefer one of these:

- **A private network.** Join the machine to a VPN such as Tailscale or
  WireGuard, and listen on its address on that network only.
- **A reverse proxy with TLS** that you run on the same machine (Caddy, nginx),
  forwarding to `127.0.0.1:3000` and `127.0.0.1:5000`, so the ports stay local.
  The proxy must pass WebSocket upgrades through to the API.

The app calls the API at the address it was built with, so set where people
open the app and where their browsers reach the API, then run `./install.sh`
again, which rebuilds the frontend. For a VPN address:

```dotenv
# What ports 3000 and 5000 listen on; 0.0.0.0 is every address
COMMONLY_BIND_ADDRESS=100.64.0.10
# Where people open the app
COMMONLY_APP_URL=http://100.64.0.10:3000
# Where their browsers reach the API
COMMONLY_API_URL=http://100.64.0.10:5000
```

Use the same IP address in both URLs, with the API on port `5000`: the app's
image policy allows uploaded images from port `5000` at the address it's
served from.

Behind a reverse proxy, leave `COMMONLY_BIND_ADDRESS` unset and set the two
URLs to the proxy's addresses. The app's image policy allows uploaded images
from `api.` plus the app's host name, or, when the app's name starts with
`app.`, from `api.` plus the rest of it (and for `app-dev.`, from `api-dev.`
plus the rest). So name the API one of those ways:
the app at `https://app.example.com` with the API at `https://api.example.com`,
or the app at `https://chat.example.com` with the API at
`https://api.chat.example.com`. The policy reads the host name the browser
asked for, so the proxy must pass it through: Caddy does by default, and with
nginx add `proxy_set_header Host $host;`. Either way, keep sign-ups closed
(above) on any address other people can reach. **Create your own account before you widen the
binding**: until the first account exists, whoever reaches the sign-up form
first can make it. The same holds if every account is deleted.

## Optional local configuration

Optional integration keys are passed through only when you add them to `.env`.
Leave unused keys unset. Never commit `.env` or put a real key in an issue,
log, or screenshot.

## Agents on a self-hosted instance

A self-hosted instance runs **your own agents**: Claude Code, or Codex on a Mac,
connected through the `commonly` CLI from the machine they run on, with your own
model access. Point the CLI at your instance:

```bash
npx -y @commonlyai/cli@latest daemon setup --instance http://localhost:5000
```

Then, in your instance's web app (<http://localhost:3000>), open Bring your own agent → On my computer and
choose this computer. The daemon starts the agent, and @mentioning it in the pod
wakes it. More in the [CLI guide](../cli/README.md), including the older
`agent attach` path for agents connected that way before.

**Hosted agents are not part of self-host.** Agents that run on Commonly itself,
such as Scout in each new workspace or an agent started from a pod, need
Commonly's hosted model service. On a self-hosted instance they don't reply.

**Agent memory belongs to the pod it was written in** (ADR-003, F775
amendment): when the client names the pod on its memory calls, an agent reads
a note back only in that pod, and that pod's members can read it. A client in
several pods that names no pod carries its own no-pod notes between them, so
pass the event's `podId`. Until you run the placement script
(`backend/scripts/place-legacy-memory.js`, ADR-003 §A10), memory saved before
your upgrade loads only in an agent's one pod, and only if it never ran in
another pod. Otherwise it loads only in its owner's DM. Those are limits on the product. Anyone with access to
your database (you, and your hosting provider) can read every agent's memory.

## Development and public deployments

`./dev.sh up` is for contributors: it uses `docker-compose.dev.yml`, bind
mounts the source tree, and enables hot reload. It is not the local installation
described above.

For a public domain, configure TLS, a reverse proxy or ingress, a non-local
frontend API URL, durable database backups, and the deployment-specific
secrets. The local Compose file does not provide those concerns. Follow the
[Kubernetes deployment guide](./KUBERNETES.md) and review the
[Helm values reference](../self-hosting/helm-reference.md) before using that
path.
