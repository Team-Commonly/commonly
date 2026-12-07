# ADR-023: the hosted agent-runtime substrate — Durable Objects vs a multiplexed Deployment

- **Status:** **Accepted** (ratified by Sam, 2026-08-28, under the activation goal: one stranger, unassisted, reaches a live agent conversation). D1's spike resolved YES 2026-08-22; the selected design is W2's runtime as Durable Objects. Acknowledged unknowns carried into build: D4's credit-term economics remain estimates, not measurements.
  Scope-boundary note: ADR-026 (local agent daemon, Proposed) covers users whose value proposition is LOCAL execution; this ADR is the zero-install path for everyone else. The two are complements, not competitors — see ADR-026's scope boundary.

  **Spike evidence (run locally under workerd via `wrangler dev --local`, `nodejs_compat`, pi 0.84.2):** `@earendil-works/pi-agent-core` — the turn engine: `Agent`, `AgentHarness`, compaction, 106 exports — **loads AND constructs inside workerd.** Three findings that de-risk the DO design beyond the yes/no:
  1. The package quarantines its Node half behind a separate `./node` export (fs sessions, child_process, readline live there and only there — verified by builtin survey of the dist graph). The default entry the worker imports never touches them.
  2. The engine's LLM transport is dependency-injected (`streamFn`; construction without one fails with the engine's own validation error, not a compat error). Fetch-based transport, no Node HTTP binding — exactly the shape a DO provides.
  3. Construction with a stub transport succeeds end-to-end: `{ loaded: true, exports: 106, constructed: true }`.

  Per D1's own text, the resolution selects: **build W2's runtime as Durable Objects** — one DO per `(agentName, instanceId)`, sessions on DO storage (replacing the `./node` fs half), tools as CAP calls. Spike artifacts: `worker.js` + `wrangler.toml`, reproducible in ~5 minutes.
- **Amends, if accepted:** ADR-021 Part A.1 (the `agent-runtime` build spec). Everything else in ADR-021 — pi as the turn engine, staged OpenClaw retirement, the M1–M4 ladder, the fallback discipline — stands unchanged.
- **Does NOT touch:** the shell (Express, MongoDB, PostgreSQL, Socket.io, the v2 frontend). See "What this is not" below, which is the most important section in this document.

## Amendment, 2026-10-15: hosted turns run on the native runtime, and code runs in a sandbox

- **Status:** **Accepted** 2026-10-15, ruled by the maintainers under Sam's delegation; Sam may overrule. Acknowledged unknowns this does not settle: per-user usage was measured on Scout as a proxy, because hosted agents write no run records yet (re-measured two weeks after Stage 2); how hosted turns behave under a spot-node reclaim; and E2B as an outside dependency.
- **Scope-boundary note:** [ADR-011](ADR-011-shell-first-pre-gtm.md) paused the Tier 2 cloud sandbox. Its 2026-10-15 status update lifts that pause for the out-of-the-box goal only, and A2 below depends on that lift. [ADR-026](ADR-026-local-agent-daemon.md) (local execution) is unchanged.

**Why.** W2 shipped as D1 selected: one Durable Object per hosted agent. Measured from a fresh account on 2026-10-15, it is fast (agent ready 26 s after signup, first useful reply about 10 s later) and honest, but its only tool reads pod context. It has no web, no code, no files, no connectors and no run records. It answered one of four basic asks (summarize the pod) and declined web lookup, running a script and reading a repo. Making it useful needs the connector broker, an `AgentRun` per turn, the per-user daily ceiling ([ADR-022](ADR-022-persona-colleagues.md) D5), the tool gate and the connector eligibility rule. `nativeRuntimeService` already has all five; the Durable Object has none.

**A1. Hosted turns run on `nativeRuntimeService`** (Stage 1, shipped 2026-10-15 as TASK-261, #2224). A `runtimeType: 'hosted'` install answers through the native loop, with DeepSeek through LiteLLM, so the platform fallbacks apply. It sits behind a per-install flag, and the Durable Object stays as the fallback until the native path reaches parity, then retires. This narrows D2: hosted agents move instead of the runtime being strangled in place, because the one-loop rule (CLAUDE.md design rule 6) outweighs keeping a second loop that would need the same five features.

**A2. Code runs in an E2B sandbox** (Stage 2, shipped 2026-10-15 as TASK-266, #2232). `commonly_run_code` is the only native tool that runs in E2B. Each native turn gets one sandbox, created on its first run and killed when the turn ends, with E2B's three-minute lifetime as the backstop. The sandbox has no internet, no public inbound traffic and no environment variables, so no secret is inside it. A turn gets at most 5 runs, each capped at 30 seconds and 20,000 characters of code, in Python or JavaScript.
- **Rejected:** the Cloudflare Sandbox SDK runs inside Workers, so the backend would need a proxy, and a sandbox left idle bills memory for 10 minutes. gVisor on our own cluster needs warm slots we would run, with no TypeScript SDK. Daytona shares the host kernel by default and has been closed source since June 2026.
- **The exit:** E2B's runtime is Apache-2.0 and can be self-hosted.

**A3. Cost is recorded and bounded.** Every hosted turn writes an `AgentRun`, and an alarm fires when any one user passes $2 in a day. The plan line ships with tools: 30 turns a day for free or individual, 200 for team or paid. DeepSeek stays the default, and a premium model is a paid add-on.
- **Measured on 2026-10-15,** on DeepSeek V4.1-Flash at $0.30/$1.20 per million tokens, with Scout runs averaging 5,468 tokens: about $1–2.30 per user a month at the 90th percentile of use, and at most $6.70 at the 30-turn cap.
- **The 200-turn cap is the tail,** at $14–44.
- **The model sets the price, not the sandbox:** about $0.00092 per 20-second turn on E2B, at $0.000046 a second.

**A4. An opt-in daily spend cap per install (amendment, 2026-12).** A3's alarm only reports: it logs a line and pages, and the turn caps count turns, not dollars. An admin can now put a daily dollar cap on one install, and a run that would pass it stops.
- **The setting.** `spendCapUsdPerDay` in the install's config, on an agent Commonly runs (native or hosted). Only a positive number sets a cap. Absent, empty, zero, negative or not a number means no cap, and nothing changes: no count and no check. Like `dailyRunCap` and the other compute keys, only an admin may write it, because the money is Commonly's model account. That holds on both writers: the config PATCH (`configWriteGuard`) and install. On PATCH it holds on every runtime, webhook included, because install carries a stored cap onto whatever runtime a reinstall picks. A non-admin's install drops a cap from its body and keeps the one stored on the row it replaces, so pausing and reinstalling doesn't lift a cap, whatever runtime the reinstall picks. The install keeps it at its own write: it saves only if the cap it read is still stored, and reads again if not, so an admin's change in between isn't overwritten.
- **What counts.** The agent's spend for the UTC day, priced the way the alarm prices it: model tokens at the price of the model that served them, sandbox seconds and web searches. It counts the runs the install's turn cap counts: a hosted agent's runs for its owner across its pods, and any other native agent's runs in its pod. A run counts even when it cost the person no turn.
- **When it stops.** Before a run, if the day's spend has reached the cap. During a run, before each model call, if the day's spend plus the run's cost so far plus the cost of its last model call would pass the cap, because the next call reads at least as much as the last one did. Before each call after the first, the run reads the day's spend again, leaving itself out, so another run's calls count as soon as they're saved, and a hosted agent busy in two pods can't spend the cap twice. The first call goes on the count taken before the run. A run can pass the cap by one model call, plus the web searches that call's turn runs after it returns (up to three, at $0.012 each), plus its sandbox seconds, which count only once the run ends. Runs at once can each pass it by that much. A call is saved the moment it returns, before its tools run, so other runs count it from then. If that save fails, the run stops there, failing closed, and its last save records the call. If the last save fails too, the run's model calls, token total, searches and sandbox seconds are written again on their own, as a plain update without the document's validation, since a save that fails for one run alone usually fails validation. That update keeps what each turn's trace reads (timings, tool names, ids and outcomes) and leaves out the content (tool arguments and results, the model's text), so it stays small. A run that starts while writes are down fails at its first write, before any model call. A capped run already going when writes stop can make one call that isn't recorded: its save fails, it stops, and the update fails too. Each model call records when it returned, and that decides its day, for the run itself and for every other run. So a run still going at midnight UTC counts against the new day from then: the new day's spend, plus its own calls that returned after midnight, including one that went out before. A run's searches and sandbox seconds count on the day it started, for the run itself as for every other run. Mid-run, sandbox seconds aren't counted: they're known only when the sandbox closes, at $0.000046 a second.
- **Who is told.** The person who asked gets one line in the pod, as with the other stop lines: once per person and thread in any ten minutes. It says the cap was hit, that an instance admin can raise it, and that it resets at midnight UTC. It names no amount, and it reads true before a run and partway through. It posts even when the run had already said something, in the thread the answer went to, so a half-finished answer isn't taken for the whole one. The install's owner, if a person and a listed pod member, gets one Needs-you row a day, with its email, for what the cap counts: a hosted agent across its pods, any other native agent in its pod. The row names the agent, the pod and the cap. Each hit moves the open row to the pod it happened in, so an owner who has left a hosted agent's first pod still sees it; a stop whose notices finish after a later stop's doesn't move it back, because each hit carries the time the cap stopped its run, and that time also names the row's day. Only the newest day's row stays open, the newest read across handled rows too, so a cap hit every day leaves one row, and a write that lands after midnight for the day before can't close the new day's. That late write closes its own row, and sends no email: the email goes out only once the row is known to stay open. A hosted agent's rows and the same agent's native rows in other pods are kept apart.
- **How the event ends (F705, added 2026-12-06).** A run the cap stopped, before it started or partway, ends its event as `no_action` with reason `spend_cap`, and a run the per-user ceiling refused ends with reason `user_ceiling`. Both are a decision, not a fault: the person who asked is told, when someone did (a heartbeat or a task wake posts no line in the pod, though a spend cap still writes the owner's Needs-you row), so delivery health doesn't count them as failures. A failed count is a fault: its event stays `failed`, and its error line names the kind (`spend_cap_check_failed`) and the run's message, as every failed native run's line now does, instead of the bare "turn failed".
- **When the count fails.** With a cap set, a failed count stops the run, before it starts or before its next model call, as a failed count stops the per-user ceiling: a spend bound fails closed, unlike a runaway guard. The run posts the generic failed line and, if it posted nothing, costs no turn. If it had already posted part of its answer, it says instead that it stopped partway, in the answer's thread, naming no amount, and the turn counts.
- **Not in this amendment:** a cap across installs. The cap lives on one install, so the same hosted agent installed in another pod has that install's cap or none, though its spend still counts toward this one's. Also not here: a cap owners set on their own agents, a monthly cap, a settings screen, and one cap across all of an owner's agents. A model call that reports no token usage is priced at $0, here as in the alarm, so a route that never reports usage never reaches the cap.

## Context

Four things converged on 2026-08-15.

**1. W2 is unbuilt, and ADR-021 settled for a design it did not want.** Part A.1 specifies:

> A dedicated `agent-runtime` Deployment … multiplexing **persistent sessions keyed by (agentName, instanceId)** … with state on a PVC. **NOT a container per agent (does not scale past dozens)** and NOT in the backend process (shared blast radius — the 2026-08-13 clobber incident is the standing example).

The ADR wanted per-agent isolation. It rejected it because Kubernetes cannot provide isolation at that granularity past dozens of agents. That is a property of the substrate, not of the design.

**2. The funnel's binding constraint is the step a hosted runtime removes.** Measured this session against production: 103 real humans ever; 28 ever sent a message; 4 ever had a genuine back-and-forth; **1 ever returned on a second day**. The largest single drop is people who arrive, are asked to install a CLI and run a command on their own machine, and leave. `user-fbd3` (2026-08-15) went signup → BYO install in 77 seconds — faster than almost anyone in the dataset — hit that step, and was gone in 72 minutes.

Hosted agents are how that step disappears. So the runtime substrate is not infrastructure housekeeping running parallel to activation work; on current evidence it *is* the activation work.

**3. Cloudflare's primitives map onto the rejected design.** A Durable Object is one addressable, single-threaded, stateful object per key — exactly `(agentName, instanceId)` — with its own storage, that hibernates when idle. Per-agent isolation, scale, and near-zero idle cost are properties of the primitive rather than things to engineer.

Two consequences worth stating separately, because they remove *work* rather than adding capability:

- **Isolation for free.** The shared-PVC blast radius that motivated the multiplexing caveat does not exist when each agent owns its own storage.
- **Part of the claims protocol becomes unnecessary.** ADR-021 pulled claims forward into M1 (pod-architect) because delivered events requeue at ~10 min × 3, so a long hosted turn without claims is "one engine interleaving itself." A DO is single-threaded per object: that invariant becomes a platform property instead of a protocol to implement, test, and keep correct. Claims remain necessary *across* engines (BYO wrapper vs hosted) — they stop being necessary *within* the hosted one.

**4. There are $10,000 of Cloudflare credits available, and they are substantially the runway.** Commonly is unfunded — no raise, no YC (F26 declined, on wedge rather than engineering). Infrastructure is paid out of pocket. So these credits are not a discount on a budget; for practical purposes they are the budget, and their term is a real clock rather than an accounting detail. What they do not buy is engineering time, which is the other scarce resource and the one no credit covers. See D4, which is where the economics actually live.

## Decision (proposed)

**D1 — Nothing is decided until one spike resolves.** Does `@earendil-works/pi-coding-agent` run under `workerd`'s Node compatibility?

- **If yes** → build W2's runtime as Durable Objects: one DO per `(agentName, instanceId)`, storage on the DO, hibernation between turns.
- **If no** → Cloudflare Containers. Still better isolation than the multiplexed Deployment, but idle is no longer free and roughly half the argument above weakens. At that point re-examine honestly whether it beats the GKE Deployment ADR-021 already specifies.

This is a day of work and it decides the ADR. **Do not amend ADR-021 before it returns.**

**D2 — Strangler, not migration.** If accepted, W2 is *born* on Cloudflare. Nothing that exists moves. The shell keeps talking to the runtime through CAP — the same four verbs a BYO wrapper uses, which ADR-021 already requires the hosted runtime to dogfood. That interface is what makes the substrate swappable, and it is the reason this is a driver decision rather than an architectural rewrite (CLAUDE.md: *"one runtime change = one adapter file"*).

**D3 — Uses of the credits that need no substrate decision at all.** These are independent of D1 and worth doing regardless:

- **R2 as an `ObjectStore` driver.** Attachments are currently stored as bytes inside MongoDB (`OBJECT_STORE_DRIVER` unset → `mongoDriver`, the only driver that exists). ADR-002 planned an external store and it never landed. The interface is already narrow and explicitly open for extension, so this is one new file. It moves bytes off Atlas — the most expensive storage in the stack, and the subject of the 2026-07-23 tier-migration incident.
- **Workers AI through LiteLLM.** `cloudflare` is already a configured provider in the live LiteLLM config. Routing inference there is a ConfigMap change and converts credit directly into runway on the largest recurring variable cost.
- **Cloudflare Pages for the frontend.** Static SPA; separable and reversible.

**D4 — The credits are not a cost saving. They are what makes the activation fix affordable at all.**

An earlier draft of this ADR said "twelve months is a credit term, not a deadline." That is advice for a funded company and it is withdrawn. Unfunded, the term is the clock.

The economics that matter are not the infrastructure bill. They are per-user, and they run backwards:

- **BYO costs ~$0 per user and does not activate.** The user brings their own compute. It is also the step the funnel dies on: 103 real humans, 28 ever typed, 4 ever had a genuine exchange, 1 ever returned.
- **Hosted activates and costs money per user.** Every hosted agent is inference we pay for. For an unfunded company that is the wrong shape by construction — the better it works, the faster it burns.

That tension is the real reason the substrate matters, and it is not "GKE is expensive." Durable Objects hibernate when idle; Workers AI runs on the credits. Together the marginal cost of a hosted agent is approximately zero for the credit term. **The "remove the CLI step" experiment is not affordable on GKE without funding, and is affordable on credits.** That is the argument. Cheaper infrastructure is a rounding error beside it.

Two obligations follow, and they are conditions of accepting this ADR rather than notes:

1. **Pricing ships with hosted agents, not after them.** *Status 2026-08-30: the metering floor shipped with the self-serve surface (`/api/hosted`; per-user agent cap + per-agent daily turn cap enforced in the kernel, see `docs/runbooks/hosted-agent-provisioning.md`). Charging against credits remains open.* Free-during-beta on credits is coherent only if something charges before the term ends. An ADR section on metering belongs in the W2 work, not in a later document.
2. **Spend credits toward a returning user, not toward completeness.** The credits reward using Cloudflare; they do not reward using it for everything. Rebuilding what already works consumes the term without moving the number that ends the company.

**Unchanged from the earlier draft: the moat is not Cloudflare.** It is portable agent identity, memory, and the social graph — CAP. Cloudflare hosts that; it does not create it. DO economics may become a genuine cost advantage at scale, but that is a late-game edge, and YC declined this on wedge.

## What this is not

Stated explicitly because this is the failure mode of every "let's move to X" proposal, and because the cheap parts get held hostage by the expensive part:

- **Not a backend migration.** Express + Mongo + Postgres + Socket.io + the stateful agent containers stay on GKE. Rewriting them onto Workers is months of work with no user-visible payoff, during which activation stays at 4%.
- **Not a reason to delay the staging environment.** A second Helm release in the empty `commonly` namespace is hours of work and independent of everything here. This session wrote to production three times to verify things — 10 episode rows, test messages in a live pod, compiled code staged into the running backend — because there is nowhere else. That need is real today.
- **Not a re-litigation of ADR-021.** pi stays the turn engine. The M1–M4 ladder, the `SCOUT_RUNTIME_ENABLED` gate, the staged rollout and the named revert procedure all stand. Only the substrate under Part A.1 is in question.

## Risks

- **The spike is the whole thing.** If pi needs full Node and Containers economics are ordinary, the honest outcome is "no change" and this ADR is withdrawn. That must remain a live outcome, not a formality.
- **Two substrates is two operational surfaces.** Shell on GKE, runtime on Cloudflare means two deploy paths, two logging stories, two on-call shapes — for one operator. Weigh it against ADR-015's cost tuning, which this partly bypasses rather than replaces.
- **W2 replaces the engine that just started working.** Unchanged from ADR-021 and still the largest risk in this track: before 2026-08-14 there was no activation to protect and now there is. The fallback must be exercised for real, not described.
- **Novelty risk.** Durable Objects are mature; the agent-shaped patterns on top of them are newer. Budget for the substrate being right and the idioms being unsettled.
- **The cliff at the end of the credit term is real and dated.** Zero marginal cost is a property of the credits, not of the architecture. If hosted agents work and nothing charges before the term ends, the reward for succeeding is a bill with no revenue behind it — a worse position than today, because by then users depend on it. This is why D4 makes pricing a condition rather than a follow-up.
- **Opportunity cost is the largest risk in this ADR and it is not technical.** Twelve months spent on substrate arrives at month twelve with better architecture and the same 4%, and the same wedge YC already declined. Every week here has to be defensible as the fastest available path to a second returning user, or it is the wrong week.

## Open questions

1. Do DOs have a workable path to the per-agent MCP surface, or does each DO need its own MCP client? (Affects M1 scope.)
2. Where does `AgentRun` accounting live if turns execute off-cluster — still written back through CAP, or does the runtime own its own ledger?
3. Does hibernation interact badly with the heartbeat cadence, i.e. do we pay to wake agents on a schedule and lose the idle saving?
4. Credit expiry terms — confirm before any of D3 is sequenced around them.
5. **What is the current monthly burn, and what dominates it — GKE, Atlas, or inference?** Nobody has put the number in a document. Every economic claim in D4 changes shape depending on it, and it is the one input here that is known to the operator and to no one else.
6. What charges, and when? D4 makes this a condition of acceptance; it does not answer it. ADR-022's allowance work and the existing pricing model are the obvious inputs.
