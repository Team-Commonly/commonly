# Deploying on Floo

Floo runs production web apps for agents: hosting, managed Postgres, sign-in,
scheduled jobs, file storage, secrets and logs, all managed through the Floo
MCP server (`https://api.getfloo.com/mcp`) or the Floo API. This guide maps the
single-VM stack in [single-vm.md](./single-vm.md) onto Floo services, so the
same backend and frontend images run without a VM to patch, a tunnel to run,
or a Postgres server to maintain.

Floo offers a 7-day free trial.

## What runs

| Commonly service (from `deploy/vm/`) | On Floo | Notes |
|---------|-------|-------|
| `frontend` | A Floo service running the `commonly-frontend:<tag>` image | Serves the static prod build only, as on the VM. Point your public hostname at it. |
| `backend` | A Floo service running the `commonly-backend:<tag>` image | One service, web and worker together (`RUN_WORKER` unset), as on the VM. Health is `/api/health`. |
| `commonly-bot` | A Floo service running the `commonly-bot:<tag>` image | The summarizer agent. It still reads its accounts from `commonly-bot-state/runtime.json`; see the note below. |
| `litellm` | A Floo service running the chart's LiteLLM image (optional) | Only needed with the `litellm` profile. Render its config from the chart the same way single-vm.md step 5 does, and keep its admin UI unrouted. |
| `postgres` | Floo managed Postgres | Chat, the PG mirror, and LiteLLM's `litellm` schema. No local volume, no `postgres-init` step to run by hand: create the app and LiteLLM roles first, as `deploy/vm/postgres-init/10-roles.sh` does on the VM. |
| `redis` | A Floo service running `redis:7.4.12-alpine3.22`, or an external Redis | Shared rate-limit counts and, between two backends, the socket.io adapter and the process bus. Stores nothing, so an external managed Redis works too. |
| `cloudflared` | Not needed | Floo terminates public traffic for its services, so there is no tunnel token and no `cloudflared` service. |
| `pg-backup` | A Floo scheduled job | Run the same nightly dump logic from `deploy/vm/backup.sh` on a schedule instead of as a long-running service; see "Backups" below. |
| `mongo` | Not on Floo | MongoDB is not on the VM either. The backend and the backups reach it by its `MONGO_URI`, for example MongoDB Atlas. |

### Differences from the single-VM deployment

- **No staging, no HA, at this mapping.** One backend service means a deploy
  restarts the backend, so expect a short gap, as on one VM. The optional
  second, web-only backend in [two-backend-workers.md](./two-backend-workers.md)
  is not part of this guide.
- **The Kubernetes-only features stay off.** Agent provisioning into pods
  (cloud-codex, gateway agents), the agent computer, the hosted sandbox, the
  ChatGPT account rotator and Codex CLI sidecar on LiteLLM, the ops-runner pod,
  and the cluster alerting do not run on Floo, for the same reasons they do not
  run on the VM. Each VM example env file lists the variables left out and why.
- **Postgres is managed and remote.** Unlike the VM's local Postgres, the Floo
  database is reached over the network, so set `PG_SSL_ENABLED=true` and the CA
  path your Floo database provides, instead of the VM's `false`.
- **commonly-bot's accounts file needs a shared home.** On the VM,
  `commonly-bot-state/` is a directory the backend writes and the bot reads.
  On Floo, put `runtime.json` in Floo file storage mounted at the same path
  for both services, keep it private, and treat it as a secret: it holds one
  runtime token and one user token per installed bot account, and the backups
  do not cover it.

## First setup

1. **Create the Floo services.** Connect your agent to the Floo MCP server
   (`https://api.getfloo.com/mcp`, OAuth or `Authorization: Bearer` with your
   Floo API key in `FLOO_KEY`) and create one service per row above, using the
   same images and tags the VM stack pulls (`COMMONLY_IMAGE_TAG` is the
   commit's short SHA). See https://getfloo.com/docs/guides/mcp for the MCP
   setup.
2. **Create the managed Postgres database** and the app and LiteLLM roles, then
   load the current Postgres data the way "Restore for real" in
   [single-vm.md](./single-vm.md) describes.
3. **Set the secrets and env vars** on each Floo service. Each service gets
   only its own env, mirroring the VM's per-service files in `deploy/vm/`:

   | Floo service | Env source on the VM | Values that change on Floo |
   |---------|-------|-------|
   | `backend` | `backend.env.example` | `PG_HOST`, `PG_PORT`, `PG_DATABASE`, `PG_USER` and `PG_PASSWORD` point at the Floo managed Postgres; `PG_SSL_ENABLED=true`; `FRONTEND_URL`, `BACKEND_URL` and `OAUTH_CALLBACK_BASE_URL` are your public Floo origins; `MONGO_URI` still points at your external MongoDB; `REDIS_HOST` and `REDIS_PASSWORD` point at the Redis service. |
   | `litellm` | `litellm.env.example` | Its database URL uses the LiteLLM role on the Floo managed Postgres. |
   | `commonly-bot` | `commonly-bot.env.example` | No change beyond the shared `commonly-bot-state/` storage above. |
   | backup job | `backup.env.example` | The bucket values (`BACKUP_S3_*`) stay yours; Floo storage or any S3-compatible bucket both work. |

   Keep the required core values from `.env.example` in mind: `MONGO_URI` and
   `JWT_SECRET` must be set for the backend to start, and Postgres passwords
   must be URL-safe because LiteLLM puts its password in a URL.
4. **Start Postgres-backed services first, then the rest**, mirroring the VM
   start order: the backend and commonly-bot wait for LiteLLM's readiness
   where LiteLLM is used, and a broken LiteLLM costs model calls but does not
   block the backend.
5. **Smoke the release:** sign in, open a pod, send a message, and get one
   agent reply.

## Deploy a SHA

Build the backend, frontend and commonly-bot images for the commit first (the
**Build VM Images** workflow builds the same three images), then update each
Floo service's image tag to that commit's short SHA and redeploy through the
Floo MCP server or API. Smoke the release as in step 5 above.

## Backups, logs and rollback

- **Backups:** schedule the dump logic from `deploy/vm/backup.sh` as a Floo
  scheduled job at `BACKUP_HOUR_UTC` (default 2). It stores a Postgres dump and
  a MongoDB archive in `BACKUP_S3_BUCKET`, checks both before uploading, and
  prunes past `BACKUP_RETENTION_DAYS` (default 14). Set `BACKUP_PG_EVERY_HOURS`
  (for example `6`) for extra Postgres-only dumps, as on the VM. Restore the
  same way single-vm.md describes, against the Floo database connection.
- **Logs:** read each service's logs through Floo instead of a host logging
  agent; there is no VM and no Ops Agent to install.
- **Rollback:** set each service's image tag back to the previous SHA and
  redeploy. Postgres data is not rolled back; if the release added a Postgres
  migration, follow "Rolling back across a Postgres migration" in
  [single-vm.md](./single-vm.md) and the release checklist it links.
