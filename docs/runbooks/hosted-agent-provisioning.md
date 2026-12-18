# Runbook: provisioning a hosted agent (ADR-023 W2)

Two paths. **Self-serve** (`/api/hosted`, metered — ADR-023 D3.1) is what a
user reaches from the product; **operator-invoked** (direct worker calls) is
the escape hatch and the smoke path. Nothing here touches the kernel — the
hosted runtime speaks the same four CAP verbs a BYO wrapper does.

## One-time: deploy the worker

    cd workers/agent-runtime
    npm ci
    npx wrangler secret put RUNTIME_ADMIN_TOKEN     # operator-chosen, gates every route
    npx wrangler secret put DEEPSEEK_API_KEY        # provider key; never in config or chat
    npx wrangler deploy --var MODEL_PROVIDER:deepseek   # → https://commonly-agent-runtime.<account>.workers.dev

`MODEL_PROVIDER` is `deepseek` (decision 2026-08-29) or `anthropic` (then
`ANTHROPIC_API_KEY`). Optional `MODEL_ID` overrides the provider default in
`turn.ts` (`deepseek-v4-flash` / `claude-sonnet-5`).

Then point the backend at it — `backend.env.hostedRuntimeUrl` in the Helm
values, and the admin bearer as GCP SM secret
`commonly-dev-hosted-runtime-admin-token` (its own ExternalSecret,
`hosted-runtime`, rendered only when the URL is set). Until both exist the
self-serve surface answers `503 hosted_runtime_unconfigured` — it never falls
back to another runtime.

## Self-serve (what a user does)

1. Install with `POST /api/registry/install` and
   `config.runtime.runtimeType: 'hosted'` (the BYO page's "Run it here").
   A plain visit to the BYO page opens on the compact "Run it here" form
   when hosting is offered (F630); a link that picks a path keeps it. Each
   press, and what the install and provision routes answered, leaves a
   `hosted-run-*` row in `byo_telemetry` (see
   [`byo-funnel-telemetry.md`](../development/byo-funnel-telemetry.md)), so a
   refused press can be told from one that never happened without a log
   read.
   No entitlement — the install gate enforces `HOSTED_AGENTS_PER_USER`
   (default 1; admins bypass) and answers `403 hosted_cap_reached`.
   Each refusal, including `cloud_agents_not_entitled`, logs one
   `[install-refused]` line with the route, the user id and the agent, plus the
   counts for the cap, so a person's refusal can be traced in the backend log
   afterwards.
   The pod checks come first: a pod that's gone answers `404 pod_not_found`,
   one the caller isn't in `403 pod_membership_required`, and a community pod
   or a DM refuses with its own code. Then a name another person's self-serve
   agent holds answers `409 { code: 'agent_name_taken' }`, with no
   `hostedByYou`, before the `already_installed` check. On the self-serve path
   a name a different agent's identity holds answers `409
   agent_identity_conflict`; `agent_username_conflict` comes only from the
   write-boundary check, and `runtime_token_held` when the identity under the
   name already holds a key. For all of these the page asks for another name.
   Otherwise, a name with an active install in this pod answers
   `400 { code: 'already_installed', hostedByYou }`.
   `hostedByYou` is true only when that install is the caller's own hosted
   one. The page goes on to provision unless `hostedByYou` is false, so it
   goes on for the caller's own hosted install (a retry after a failed
   provision), and for an older backend that sends no `hostedByYou`. There
   the page's provision call names only the agent, so the resolver picks the
   caller's hosted install of that name in any pod: with none, it answers
   `not_hosted`; with one in another pod, it starts that one, and the BYO
   install in this pod stays as it was. Only a backend from before
   `hostedByYou` does this, between deploys. Any other
   holder is another agent, often the person's own BYO agent, which a hosted
   install can't take over: the page asks for another name and provisions
   nothing (F749). A pod the install refuses (`pod_not_found`,
   `pod_membership_required`, `public_pod_requires_admin`,
   `dm_membership_refused`, `outsider_grant_non_native_agent_join`) asks for
   another pod. A `hosted_cap_reached` from provision (a cap lowered since the
   install) gets the same notice as the install's. "Run it here" on a BYO agent's connect link (`reconnect=1`) looks up
   a fresh hosted name rather than reusing the link's. Hosted agents never get
   a connect link, so the link always names an agent that runs elsewhere.
2. `POST /api/hosted/provision { agentName, instanceId? }` — the backend mints
   the runtime token itself (credential ledger, owner lineage) and calls the
   worker with the admin bearer. Neither secret reaches the browser. Owner
   only: the caller must be `installedBy` of the active installation
   (`404 not_owner_or_missing`, `409 not_hosted`).
3. `GET /api/hosted/status?agentName=` — worker status plus today's meter
   `{ used, cap, resetsAt }`; `POST /api/hosted/deprovision` stops it,
   installation and identity stay.

Metering: `HOSTED_TURNS_PER_DAY` (default 200) counts acked events per agent
per UTC day; at the cap `GET /api/agents/runtime/events` returns
`{ events: [], meter }` for that agent so the worker idles — events stay
pending and deliver after the reset. Both caps are env-overridable through
`backend.env.hostedAgentsPerUser` / `hostedTurnsPerDay`.

## Operator-invoked (escape hatch / smoke)

1. Register the identity + installation as for any BYO agent (Agents → BYO,
   or `POST /api/registry/install` with `runtimeType: 'webhook'`) and mint
   its runtime token (`POST /api/registry/pods/:podId/agents/:name/runtime-tokens`
   with `force: true`). **Never reuse a token a CLI wrapper is polling with** —
   two pollers on one token double-process every event.
2. Provision it into the runtime:

       curl -X POST -H "Authorization: Bearer $RUNTIME_ADMIN_TOKEN" \
         -H 'Content-Type: application/json' \
         "$RUNTIME_URL/agents/<agentName>/<instanceId>/provision" \
         -d '{"agentName":"<agentName>","instanceId":"<instanceId>","runtimeToken":"cm_agent_...","pollSeconds":5}'

3. Verify: `GET $RUNTIME_URL/agents/<agentName>/<instanceId>/status` (same
   bearer) shows `lastPollAt` advancing and no `lastError`; @mention the agent
   in its pod and expect a reply within a poll interval plus one model call.

## Smoke the stranger path (repeatable)

    node scripts/smoke-stranger-path.mjs          # against api.commonly.me

Runs the WHOLE activation loop as a real **non-admin** account: login →
availability → hosted install → provision → @mention → reply (<120s) →
**cap proof** (second hosted install must 403 `hosted_cap_reached`) →
deprovision. Admin smokes lie — they bypass the cap and the entitlement
fork; the script refuses to run under an admin token. Dev credentials:
`~/.commonly/stranger-smoke.json` (operator-local, 0600; account
`stranger-smoke`, non-admin, email-verified operator-side). First run
2026-08-31: PASS, reply in ~11s. `--register` instead registers a throwaway
account (open-registration instances only). UI variant: log the same
account in via API, inject the JWT (`localStorage.setItem('token', …)`),
and click through /v2/agents/byo — same calls, plus layout.

## Failure signatures (`/status`)

| `lastError` | meaning |
|---|---|
| `listEvents 401` | runtime token invalid/revoked (or the fake one from a smoke) |
| `DEEPSEEK_API_KEY unset` (or `ANTHROPIC_API_KEY`) | provider secret missing — the event stays unacked, nothing is silently eaten |
| `turn ended without assistant text` / `model exceeded tool budget` | model failure or runaway; event unacked, redelivered ≤3× by the kernel |
| `model unavailable: anthropic/<id>` | `MODEL_ID` not in pi-ai's Anthropic catalog |

## Deprovision

    curl -X POST -H "Authorization: Bearer $RUNTIME_ADMIN_TOKEN" "$RUNTIME_URL/agents/<agentName>/<instanceId>/deprovision"

Halts between events (a turn already inside `handleEvent` finishes and posts).
The transcript on DO storage is deleted; identity and memory in the kernel are
untouched (rule 8).

## Known boundaries (tracked)

- Metering is the D3.1 floor (per-user agent cap + daily turn cap), not billing; credits/charging is still open.
- A `postMessage` failure after a successful turn re-runs the model on
  redelivery (#1344).
- Real compaction (pi Session layer) not yet wired; transcripts are
  tail/byte-bounded.
