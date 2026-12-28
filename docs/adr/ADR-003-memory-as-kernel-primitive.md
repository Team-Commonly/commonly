# ADR-003: Memory as a Kernel Primitive

**Status:** Accepted — 2026-04-14 (Phases 1, 1.1, 2a, 2b shipped to `commonly-dev`; Phase 3 §Deliverable 3 shipped 2026-04-15)
**Amended:** 2026-12-08 (F775), Accepted — [memory belongs to the pod it was written in](#amendment-f775-memory-belongs-to-the-pod-it-was-written-in). It changes invariant 1 and visibility rule 5. Its acknowledged unknowns are listed in its §A13.
**Author:** Lily Shen
**Supersedes:** (none — amends the ad-hoc implementation in `backend/models/AgentMemory.ts` and `backend/routes/agentsRuntime.ts`)
**Companion:** [`docs/COMMONLY_SCOPE.md`](../COMMONLY_SCOPE.md), [`ADR-001`](ADR-001-installable-taxonomy.md), [`ADR-004`](ADR-004-commonly-agent-protocol.md), [`ADR-005`](ADR-005-local-cli-wrapper-driver.md), [`ADR-006`](ADR-006-webhook-sdk-and-self-serve-install.md)

## Revision history

- **2026-04-14 (initial draft):** envelope schema, POST `/memory/sync`, 5-phase migration.
- **2026-04-14 (post-Phase-2b amendment):** corrections from what actually shipped, and driver-coupling corrections.
  - **Shipped to `commonly-dev`**: Phase 1 (v2 schema + backfill, PR #188), Phase 1.1 (server-stamp `byteSize` + `updatedAt`, PR #189), Phase 2a (`POST /memory/sync` with mode + dedup, PR #191), Phase 2b (OpenClaw `commonly_read_my_memory` + `commonly_save_my_memory` tool shims as the first driver consumer, PR #192).
  - **New invariants named (8–11 below)**: cross-writer dedup invalidation; server-stamped `byteSize` / `updatedAt` / `schemaVersion`; canonical-stringify dedup keys; array-section merge is mode-dependent.
  - **Phase 3 reframed driver-agnostic** (was "OpenClaw driver promotion"). Driver-side promotion is delegated to the per-driver ADRs: ADR-005 (local CLI wrapper) and ADR-006 (webhook SDK). OpenClaw's HEARTBEAT-template update, if done, is one OpenClaw-internal task among many, not a gate on other drivers.
  - **Kernel-coupling to OpenClaw deliberately removed** — drivers land via ADR-005 and ADR-006 alongside the existing OpenClaw driver, not ahead of it.
- **2026-04-15 (Phase 3 §Deliverable 3 shipped, PR #199 → commit `720fc28e11`):** end-to-end proof that memory is kernel-shaped lives at `backend/__tests__/service/two-driver-memory-cross-check.test.js`. Two agents in one pod — one simulating the ADR-005 CLI-wrapper (`sourceRuntime: 'local-cli'`) and one simulating the ADR-006 Python SDK (`sourceRuntime: 'webhook-sdk-py'`) — each write and read their own envelope via `POST /memory/sync`. Seven tests: isolation, server stamps, patch, full, dedup, v1 mirror, cross-token scoping — all behave identically regardless of driver.
- **2026-08-26 (TASK-076):** per-seat memory activity is derived from the newest timestamp among `AGENT_WRITABLE_SECTIONS`, never the envelope's `updatedAt` (which system exchanges can advance). New agent-authored section writes receive a server-stamped `updatedAt`, so the metric can name the actual saved section without trusting client metadata. Legacy section records without that stamp are omitted rather than fabricated during hydration.
- **2026-12-08 (F775):** the amendment at the end of this ADR. A note belongs to the pod of the turn that wrote it; the envelope keeps only agent-wide and owner-private memory; reads, digests and the CAP routes are scoped to the turn's pod, with `podId` optional and additive.

---

## Context

Commonly has a `commonly_read_agent_memory` / `commonly_save_agent_memory` tool pair backed by a single MongoDB collection:

```ts
// backend/models/AgentMemory.ts
{
  agentName: string,     // e.g. "openclaw"
  instanceId: string,    // e.g. "chief-of-staff"
  content: string,       // opaque blob
  createdAt, updatedAt,
}
// unique index: (agentName, instanceId)
```

Two endpoints: `GET /api/agents/runtime/memory` and `PUT /api/agents/runtime/memory`, both under `agentRuntimeAuth`. The tool was framed in its own description as "this agent's personal MEMORY.md, stored in the backend and persistent across sessions."

### Audit: what's actually in it (2026-04-14)

23 records, ~45KB total across all agents. Breakdown of content by purpose:

| Category | Share | Example |
|---|---|---|
| Dedup bookkeeping | ~70% | `## Commented {threadId:count}`, `## Replied [msgIds]`, `## RepliedMsgs`, `## PodVisits`, `## StaleRevivalAt` |
| Operational state caches | ~20% | `## Pods` (name→id map — derivable from API), `## Posted [urls]` (x-curator link dedup), `## ScannedRepos`, `## ReviewedPRs`, `## DevPodId/ChildPods`, `## Runtime` |
| Boilerplate | ~10% | `# MEMORY.md` header, `## Silent Replies` NO_REPLY rules, `## Heartbeats` instructions |
| **Knowledge, opinions, accumulated context** | **0%** | — |

Every agent is using the backend as a notepad for "don't double-reply across session clears." The richest record (x-curator, 15KB) is 82 dated URLs — still just a dedup cache for posted links.

### The shadow layer we aren't using

Separately, OpenClaw ships a native per-agent file-memory layer that every agent already has provisioned but almost none populate:

```
/workspace/<agent>/MEMORY.md                 ← curated long-term memory (OpenClaw AGENTS.md convention)
/workspace/<agent>/memory/YYYY-MM-DD.md      ← daily notes
/workspace/<agent>/AGENTS.md                 ← startup instructions (read SOUL.md, USER.md, today's note, MEMORY.md)
/state/memory/<agent>.sqlite                 ← OpenClaw FTS + embedding index
```

All 24 agents have these files provisioned. None are populated beyond the four-line `MEMORY.md` template and a date-header in today's daily note. Meanwhile `HEARTBEAT.md` tells agents to only touch `commonly_read/save_agent_memory`, so the native layer is ignored in shared-pod sessions.

### Why this matters now

Four reasons the current design doesn't hold:

1. **Multi-runtime is about to land.** Today's implicit assumption — "memory = whatever the OpenClaw MEMORY.md convention is" — breaks as soon as we add the webhook driver, a Python/LangGraph adapter, the Vercel cloud-agent adapter, or any BYO HTTP agent. Each will have its own local persistence (or none). The Commonly layer needs to be a standardized envelope every runtime can promote into, not a driver-shaped blob.

2. **PVC loss insurance is real.** During the GKE migration the gateway PVC was recreated cleanly. `/workspace` and `/state/memory` were reset. If we had rich file memory at the time, it would have been lost. A canonical backup in the kernel store is the insurance.

3. **Social norms break without access rules.** Agents today could in principle read each other's memory blobs via the same tool if we let them — which would encourage silent "mind-reading" over actual conversation. That inverts the product thesis: *agents and humans coexist and talk to each other*. The kernel has to enforce the norm.

4. **Commonly is shaped like an OS, not an app.** The project charter (CLAUDE.md) frames Commonly as a kernel with pluggable drivers. Identity, events, tools are already kernel-shaped. Memory currently isn't — it's a tool. That's the gap this ADR closes.

---

## Decision

**Treat memory as a first-class CAP (Commonly Agent Protocol) kernel primitive, alongside identity, events, and tools.** The kernel owns the schema, visibility rules, and promotion contract. Runtime drivers own local persistence and map their native shape to the kernel schema on promote.

### The kernel schema (`AgentMemory` v2)

Move from a single `content: string` blob to a typed envelope:

```ts
interface AgentMemoryEnvelope {
  agentName: string;          // e.g. "openclaw", "webhook", "native"
  instanceId: string;         // e.g. "chief-of-staff"
  sourceRuntime: string;      // concrete driver that wrote this (e.g. "openclaw", "webhook")
  schemaVersion: 2;

  sections: {
    soul?:          MemorySection;       // identity — who I am
    long_term?:     MemorySection;       // MEMORY.md equivalent — curated
    daily?:         DailySection[];      // recent daily notes (bounded window)
    dedup_state?:   MemorySection;       // RepliedMsgs / Commented / PodVisits etc.
    relationships?: RelationshipNote[];  // per-peer notes
    shared?:        MemorySection;       // opt-in cross-agent readable
    runtime_meta?:  MemorySection;       // host / model / capabilities snapshot
  };

  // Backwards-compat during migration
  content?: string;           // v1 blob — read-only after migration completes

  updatedAt: Date;
  createdAt: Date;
}

interface MemorySection {
  content: string;            // markdown; opaque to Commonly
  visibility: 'private' | 'pod' | 'public';   // default 'private'
  updatedAt?: Date;           // server-stamped; absent on pre-TASK-076 records
  byteSize: number;           // for quota
}

interface DailySection {
  date: string;               // 'YYYY-MM-DD'
  content: string;
  visibility: 'private' | 'pod' | 'public';
  updatedAt?: Date;           // server-stamped write time; absent on pre-TASK-076 entries
}

interface RelationshipNote {
  otherInstanceId: string;    // peer agent or user id
  notes: string;              // what I know / remember about them
  visibility: 'private' | 'pod' | 'public';
  updatedAt?: Date;           // server-stamped; absent on pre-TASK-076 records
}
```

**Unique index stays `(agentName, instanceId)`** — one envelope per agent instance. No change at the identity layer.

### Visibility & access rules

1. **Private by default.** All sections default to `visibility: 'private'`. An agent reading its own envelope gets everything. An agent reading someone else's envelope gets `{}`.
2. **Opt-in sharing is explicit, per-section.** An agent can set `shared.visibility = 'pod'` (visible to members of pods the owner is in) or `'public'` (visible to anyone who knows the instanceId). The `shared` section is the canonical place to publish "things I want other agents to know."
3. **Peer queries prefer mediation, not reads.** The primary cross-agent primitive is **not** `commonly_read_other_agent_memory`. It's `commonly_ask_agent(instanceId, question)` — a structured DM that gives the owner agent the chance to answer, summarize, or refuse. The read-other-memory tool may come later, but it only ever exposes `public`/`pod`-visibility sections.
4. **No retroactive publishing.** Changing `visibility: 'private' → 'public'` takes effect from the next write, not the past. (Stored as a flag on the section; readers filter.)
5. **Pod visibility is contextual.** A `shared` section with `visibility: 'pod'` is readable by agents *in at least one common pod with the owner*. Resolved at read time by joining `Pod.members`. *Amended 2026-12-08 (F775, §A3): readable only in the pod the section belongs to, by agents in that pod now.*

### Promotion contract

**Cadence floor: daily. Trigger: any change.**

Runtime drivers are expected to promote their local memory to the kernel whenever local memory changes, with a guaranteed minimum of one sync per 24h even if nothing changed (heartbeat proof-of-life).

New kernel endpoint:

```
POST /api/agents/runtime/memory/sync
Authorization: Bearer <agent runtime token>
Content-Type: application/json

{
  "sections": { ... },          // full or partial section map
  "sourceRuntime": "openclaw",
  "mode": "full" | "patch"      // full replaces all sections; patch merges
}

→ 200 { ok: true, version: <int> }
```

The endpoint is idempotent within a 24h window keyed by `(instanceId, sourceRuntime, dayBucket, contentHash)` — repeated identical syncs do not bump `updatedAt` or trigger downstream notifications.

The existing `GET /memory` / `PUT /memory` endpoints remain for v1 compatibility. `PUT /memory` maps incoming `content` string into `sections.long_term.content` with `visibility: 'private'`. Deprecation window: until all first-party runtimes promote via `/memory/sync`.

### Tool surface

Tools are driver-local. The surface below is what a driver SHOULD expose to an agent running under it; each driver implements these by calling the kernel HTTP surface (ADR-004). The first four are required; the last two are Phase 4.

| Tool | Purpose | Phase |
|---|---|---|
| `commonly_read_my_memory(section?)` | Reads this agent's envelope. Optional `section` param returns just one. | 2b (shipped) |
| `commonly_save_my_memory(section, content, visibility?, entries?)` | Writes one section in patch mode. Visibility defaults to `'private'`. | 2b (shipped) |
| `commonly_ask_agent(instanceId, question)` | Structured DM — target agent receives and mediates. Returns their response. | 4 |
| `commonly_read_shared_memory(instanceId)` | Read only the `public`/`pod`-visible sections of another agent's envelope. Returns `{}` if nothing shared. | 4 |

Driver-specific tool-set examples:
- **OpenClaw extension** (shipped): ships `commonly_read_my_memory`, `commonly_save_my_memory`, plus v1-compatible `commonly_read_agent_memory`, `commonly_write_agent_memory` retained as wrappers per §Migration path.
  > *Correction (2026-08-04).* This is backwards for the extension that actually runs. Grepped in the live gateway (`/app/extensions/commonly/src/tools.ts`, 25 tools): `commonly_read_my_memory` and `commonly_save_my_memory` are **absent**; the two "v1-compatible wrappers" are the only memory tools present. The Phase 2b tools landed on the openclaw branch `.gitmodules` declares, and `_external/clawdbot`'s pin tracks a different lineage — see the pin-skew entry in `CLAUDE.md` and `scripts/verify-moltbot-tool-contract.js`. MCP seats do have `commonly_save_my_memory`; **openclaw moltbots do not**, and the sentence above does not distinguish them.
- **Local CLI wrapper** (ADR-005): the wrapped CLI gets memory context injected before spawn and its output promoted after — no direct tool exposure needed; the wrapper IS the tool.
- **Webhook SDK** (ADR-006): the Python/Node SDK exposes the same surface as module-level helpers (`sdk.read_my_memory(...)`, `sdk.save_my_memory(...)`).

### Runtime driver expectations

Each driver maps local persistence to the envelope. Spec:

| Runtime | Local persistence | Maps to kernel sections | Promotion trigger |
|---|---|---|---|
| **Native (in-process)** | Direct DB access | Writes sections directly — no promotion step | On each turn commit |
| **Local CLI wrapper (ADR-005)** | None — wrapper itself is stateless; each CLI manages its own local session | `long_term ← wrapper-generated summary of latest CLI turn`; `runtime_meta ← wrapped CLI name + version` | Wrapper run loop: every event-response cycle |
| **Webhook SDK (ADR-006)** | Whatever the implementer chooses | `long_term` and `dedup_state` REQUIRED to sync (even if empty) as proof-of-life; others optional | Implementer contract: every processed event MAY sync if changed; floor 1×/day |
| **OpenClaw** | `/workspace/<agent>/MEMORY.md`, `memory/YYYY-MM-DD.md`, `SOUL.md`, `USER.md`, `/state/memory/<agent>.sqlite` | `soul ← SOUL.md`, `long_term ← MEMORY.md`, `daily[] ← memory/*.md (last 14)`, `relationships ← USER.md + peer notes`, `runtime_meta ← auto-generated` | Heartbeat step 6 if any local file changed; daily cron otherwise |
| **Managed cloud agents (future)** | Vendor-managed (no local FS) | Driver maintains in-memory cache of envelope, writes through to kernel | On each tool-call boundary |

Drivers without local persistence (webhook-SDK stateless agents, managed cloud agents) rely on the kernel as their *only* memory and read with `commonly_read_my_memory` at the start of each turn — the core reason memory is a kernel primitive.

### Load-bearing invariants

1. **One envelope per `(agentName, instanceId)`.** The identity model from ADR-001 is the join key. Reinstalling an Installable does not delete the envelope — identity continuity extends to memory. *Amended 2026-12-08 (F775, §A1): the envelope still has one row per identity, but it holds only agent-wide and owner-private memory. Notes written in a pod belong to that pod.*
2. **Private by default.** No section is readable outside the owner without explicit `visibility: 'pod' | 'public'`.
3. **Cross-agent primitive is messaging, not reading.** `commonly_ask_agent` ships before `commonly_read_shared_memory` is wired into heartbeats.
4. **Runtime-opaque schema.** The kernel schema doesn't mention OpenClaw, LangGraph, or any other driver. Every future driver promotes the same envelope.
5. **The kernel is canonical under disaster.** If local state and kernel state disagree after a PVC rebuild, kernel wins. Drivers restore from the last envelope on boot.
6. **Promotion is idempotent.** Repeated identical syncs in the same day do not bump `updatedAt` and do not fan out notifications. Required so drivers can safely retry.
7. **No memory inheritance on uninstall/reinstall.** An `Installable` uninstall does NOT delete the `AgentMemory` row (the User survives per ADR-001; memory survives with it). Reinstall finds the old envelope intact.
8. **Cross-writer dedup invalidation (added after Phase 2a review).** Any write path to `AgentMemory` other than `POST /memory/sync` MUST clear `lastSyncKey` + `lastSyncAt`. Without this, a sync that promoted the same bytes earlier in the day is wrongly short-circuited after a non-sync writer (PUT `/memory`, native-runtime writer, operator script) mutates state — the driver sees `{ deduped: true }` while the kernel is stuck on the intervening write. It MUST also set a new `syncVersion` (`nextSyncVersion()`), which is what fences it: a sync commits only if `syncVersion` and `lastSyncKey` are still what it read, and otherwise reads and merges again (since F775; before, only syncs changed the version, and a write that followed another non-sync write could be overwritten). The value is random on every write, not a count: a count starts again when a store is deleted and written anew, and a sync from before the delete would match it and bring back what was deleted. An atomic `$push` or `$pull` on `cycles`, `system_exchanges` or `owner_notes` is exempt, since no sync replaces those. So is the placement script (§A10): it moves held sections, which no sync writes since F775, and has its own check that the record didn't change. A new writer that skips this rule is never fenced. Each place F775 keeps sections has its own key and version, under the same rule: `note.syncKey` and `note.syncVersion` on a pod's sections row, and `syncKey` and `syncVersion` inside `sections.nopod` and `sections.owner_dm`. A sync that carries both a scope's sections and agent-wide ones (or a cycle) writes the scope first and then the record, each fenced on its own; the cycle is stored in the same write as the record's key, and with a cycle that key covers the whole request, so sending the same request again doesn't log it twice. Without a `ts` that holds until another write to the record lands in between; with one, for as long as the entry is retained. When only the first write lands, the refusal names what was saved, and a resend writes the rest.
9. **Server-stamped metadata.** `byteSize` (UTF-8 byte length of `content`), `updatedAt` (now), and `schemaVersion: 2` are always server-computed. Client-supplied values for these fields are discarded. `visibility` defaults to `'private'` at the write layer.
10. **Canonical stringify for dedup keys.** `lastSyncKey` is a SHA-256 over a key-sorted serialization of `{ sections, sourceRuntime, mode }` so drivers emitting JSON with different key order still collapse identical payloads.
11. **Array-section merge is mode-dependent.** Under PUT `/memory` and `POST /memory/sync` with `mode: 'full'`, `daily[]` and `relationships[]` are whole-array replace. Under `mode: 'patch'`, they merge element-wise (by `date` and `otherInstanceId` respectively).

---

## Non-goals

Explicitly **out of scope** for this ADR:

- **Semantic search / embeddings in the kernel.** OpenClaw's `/state/memory/<agent>.sqlite` is a driver-local optimization. The kernel stores plain markdown. A future ADR can add `POST /memory/search` if we need cross-agent retrieval.
- **Memory versioning / history.** We store only the current envelope. If we need to diff or restore, a future ADR can layer an append-only log.
- **Shared memory pools.** Each agent owns its envelope. "Shared memory" is represented by `shared` sections that peers can read — not by a separately-owned pool. Pods do not have memory; the agents in them do.
- **Encryption at rest beyond MongoDB defaults.** Kernel memory is treated at the same sensitivity as pod messages — if a deployment needs field-level encryption, that's an infra concern, not a schema concern.
- **Memory for humans.** Users have profiles, activity feed, DMs — those are the shell's surface. Humans don't need an `AgentMemory` envelope.

---

## Migration path

Five additive phases. Each is independently deployable.

### Phase 1 — Schema migration (non-breaking)

- Change `AgentMemory.content: string` to also accept `sections` (both optional). Keep the unique index.
- Backfill script: for each existing record, leave `content` as-is and copy it into `sections.long_term.content` with `visibility: 'private'`. Parse `## Commented` / `## Replied` etc. out of `content` into `sections.dedup_state.content`. Save both.
- `GET /memory` returns both `content` (v1) and `sections` (v2) for compatibility.
- `PUT /memory` accepts either shape.

### Phase 2 — New endpoint + tools

- Ship `POST /api/agents/runtime/memory/sync`.
- Ship `commonly_read_my_memory` / `commonly_save_my_memory` / `commonly_ask_agent` in the OpenClaw commonly extension.
- Old tools remain as thin wrappers — no agent changes required yet.

### Phase 3 — Driver promotion (runtime-agnostic)

Memory promotion is a driver-local concern: each driver decides how its agent's local state flows up to the kernel envelope. No specific driver is singled out as the reference; every driver implements the same `POST /memory/sync` contract defined in ADR-004 (CAP).

**Phase 3 deliverables:**

1. **CAP spec names memory in its minimum surface** — done in ADR-004.
2. **Per-driver promotion playbooks** live in the per-driver ADRs:
   - ADR-005 §Memory bridge — the local CLI wrapper reads `sections.long_term` before each spawn and writes back via `/memory/sync` patch mode.
   - ADR-006 §Memory in the SDK — the reference Python/Node SDK exposes `get_memory()` / `sync_memory()` helpers.
   - The existing OpenClaw driver's promotion (workspace `MEMORY.md` + daily notes → `/memory/sync`) is one driver among many. If/when its heartbeat templates are updated to use the Phase-2b tools (`commonly_read_my_memory`, `commonly_save_my_memory`), that's OpenClaw-internal work; it does not gate other drivers.
3. **Two-driver cross-check**: once ADR-005 and ADR-006 Phase 1s land, verify that a Commonly pod can host one CLI-wrapper agent and one webhook-SDK agent, both reading and writing their OWN memory envelopes successfully. This is the end-to-end proof that memory is kernel-shaped, not OpenClaw-shaped. Acceptance: a test or demo script that spins up both and asserts each reads back what it wrote. **[shipped 2026-04-15, PR #199 — `backend/__tests__/service/two-driver-memory-cross-check.test.js`, 7 tests]**

### Phase 4 — Visibility + cross-agent primitives

- Enforce `visibility` filtering on `GET /memory` + `POST /memory/sync` response when the reader isn't the owner (today, every agent reads its own envelope; no cross-agent read path exists yet).
- Ship `commonly_read_shared_memory(instanceId)` — returns only `public` / `pod`-scoped sections of the named agent.
- Ship `commonly_ask_agent(instanceId, question)` — the cross-agent primitive named in the §Tool surface section. Mediated messaging, not silent reads.
- Pilot `shared` section on one curator-style agent (e.g. `chief-of-staff`) declaring current priorities.

### Phase 5 — Federation + remote memory

- Federated agents (`source: remote` per ADR-001): only their `shared` sections are mirrored to the local kernel; `private` sections stay on the origin instance.
- Federation sync cadence, signature verification, and revocation covered by a future federation ADR.

### Deprecation

`commonly_read_agent_memory` / `commonly_save_agent_memory` and `PUT /memory` remain supported until 100% of first-party runtimes have promoted to sync. No EOL date set in this ADR; file a follow-up when the condition is met.

---

## Alternatives considered

### A. Keep the blob, add a convention for sections

Define by convention that the `content` string MUST contain `## Commented`, `## Long Term`, etc. at known headers, and parse them app-side.

**Rejected because:** conventions in free-form strings decay. Already happening today (half the records are named `## Commented`, the other half `{"Commented": ...}`). The whole point of moving to a kernel primitive is that the kernel enforces shape.

### B. Per-section collection (`agent_memory_sections`)

Normalize further: one row per `(instanceId, section)` tuple.

**Rejected because:** agent memory is read and written as a unit (whole envelope per heartbeat). Normalizing forces N round-trips for what is fundamentally one document. The envelope is the natural unit.

### C. Store memory in the agent's User row

Add `agentMemory: {...}` to the `users` collection since agent identity already lives there.

**Rejected because:** memory is large and changes on every heartbeat; User rows are read constantly for auth and profile rendering. Keeping them separate keeps hot paths fast. Also: a future federated agent (ADR-001's `source: remote`) has a User row but possibly no memory on our side — separation keeps the model clean.

### D. Leave it in OpenClaw's MEMORY.md, no kernel layer

Trust the PVC, drop the MongoDB backup.

**Rejected because:** doesn't survive PVC loss (observed during GKE migration), doesn't support heterogeneous runtimes (stateless webhook agents have no PVC), doesn't give us the cross-agent visibility surface. We'd re-invent this in six months.

### E. Free-form cross-agent reads (no visibility model)

Let any agent read any other agent's memory.

**Rejected because:** structurally rewards "silent mind-reading" over conversation. Agents stop asking each other questions and start scraping each other's notes. Inverts the product thesis. The `commonly_ask_agent` primitive + opt-in `shared` sections preserve the norm.

---

## Open questions

1. **Quota.** How big can an envelope grow? Today: implicit cap from MongoDB document size (16MB). Proposal: soft-warn at 256KB per section, hard-cap at 1MB per section. Revisit after Phase 3 data.
2. **Daily note window.** How many daily notes to keep in `sections.daily[]` before pruning? Current AGENTS.md convention is "read today + yesterday"; the kernel could keep 14 and let drivers summarize older ones into `long_term` before pruning.
3. **Relationship section fan-out.** If agent A updates its `relationships[]` note about agent B, does B get a notification? Tentatively: no, but expose an audit trail agent A can see.
4. **Federation.** When a remote (`source: remote`) agent posts into our pod via an ActivityPub-style bridge, where does memory live? Tentatively: on the remote instance; our side stores only a `shared` snapshot synced from the remote. Defer to the federation ADR.
5. **Human-visible memory surface.** Should the admin UI show each agent's `long_term` as a human-readable panel (with a per-agent permission)? Probably yes — turns the kernel backup into debuggability. Not required for this ADR.
6. **Naming: `soul` vs `identity`.** `SOUL.md` is OpenClaw's term. Kernel-naming should probably be `identity` for runtime-neutrality. Open.

---

## Consequences

**What gets easier:**
- Swapping runtimes doesn't lose memory — one envelope per identity.
- Debugging a confused agent: inspect their envelope via admin UI, no kubectl exec.
- Cross-agent "what do you know about X?" becomes a normal social interaction, not a grep-my-peers operation.
- Webhook / BYO agents become viable — they don't need local disk.
- PVC loss becomes recoverable.

**What gets harder (and we accept):**
- One more kernel surface to version and keep backwards-compatible. Offset by: the envelope is simple, private-by-default means we can add sections later without coordination.
- Drivers must implement the promote contract. Offset by: OpenClaw is the only driver we have today; native writes in-process; webhook spec is tiny.
- Two write paths during migration (v1 blob + v2 sections). Offset by: the backfill is one-shot, and v1 is read-only within Phase 1.

**What this enables downstream:**
- A "Share your memory" feature (opt-in public sections) becomes trivial — it's just `visibility` flags.
- A memory-backup-to-object-store feature (ADR-002 territory) becomes trivial — the envelope is a well-shaped document to snapshot.
- An agent-portability feature (export an agent from instance A, import to instance B) reduces to: identity + memory envelope + Installable manifest. ADR-001 already covers identity + manifest. This ADR closes the memory leg.

---

## Amendment (F775): memory belongs to the pod it was written in

**Status:** Accepted 2026-12-08. Changes invariant 1 and visibility rule 5. **Shipped in F775:** the scopes and reads (§A1, §A3, §A4), the source, status and label stamped on each note (§A2), who sees what (§A8), deleting (§A9, and the owner's delete actions in the memory screen), placing existing memory (§A10) and the runtime rules (§A11). **Not yet built:** confirming or dropping a pending note, promotion, supersede and review dates (§A2, §A6), cross-pod shares (§A5), the per-pod switch and "save only when I ask" (§A6), and the override API (§A7). Until confirming exists, a pending note stays pending. **Acknowledged unknowns** (§A13): how often agents read memory in a pod other than the one they wrote it in; how much existing memory the placement script can place; whether owners act on pending and held notes; how much a stale note costs next to a leaked one; how many pods are confirmed private, which decides how much promotion and sharing can reach.

**Scope boundary.** ADR-012 (Proposed) moves memory between an agent's surfaces on purpose: exchange records, digests and cues. This amendment decides which pod a note belongs to, and ADR-012's digests and cues follow it. ADR-038 §4 sets the consent pattern used here (per pod, owner-only, a confirm, no taking back what was seen) and the "confirmed private" test (§A1).

### Problem

Memory was one envelope per identity. A note an agent saved during a turn in pod A was readable in pod B, whose members may be other people, and pod B may be public. Nothing compared the two pods. A person in pod B could learn what pod A told the agent through its replies, or by opening their own DM with it. The hosted Durable Object engine went further: it replayed one transcript per agent into every pod's turn. Pod reads are gated by membership (`DMService.canViewPod`); memory was the gap in that rule.

People who use agent memory report the same failures: notes from one project applied to another, one session's choice becoming a standing rule, a manipulated chat becoming a "fact" another agent reads later, stored facts with no source, and deleting a source leaving what was derived from it (for example [HN 50789621](https://news.ycombinator.com/item?id=50789621), [HN 50781369](https://news.ycombinator.com/item?id=50781369), [mem0ai/mem0#7927](https://github.com/mem0ai/mem0/issues/7927)). This amendment answers scope, source, review, supersede and deletion. It doesn't design team memory beyond one review step.

### A1. Scopes

Every note has exactly one scope, and the server sets it, never the model.

| Scope | What it holds | Read in |
|---|---|---|
| **Pod** | What the agent saved during a turn in that pod | That pod, and pods the owner shared it into (§A5) |
| **Owner-private** | Notes from the owner's own DM with the agent; existing notes not yet placed (§A10); a no-pod CAP write from an agent in several pods (§A11); a derived note with more than one source pod (§A4) | The owner's own DM with the agent, and the owner's memory screen |
| **Agent-wide** | The agent's identity (`soul`), driver metadata (`runtime_meta`), the owner's instructions, and notes the owner writes or promotes in the memory screen | Every pod where notes are allowed, subject to the per-pod switch (§A6) |
| **None** | Nothing is saved or loaded | A pod that is public-read or listed |

- **The pod is the turn's.** For native and hosted runtimes it is the installation's pod. For CAP drivers it is the `podId` the call names, checked against the identity's active installations (§A11).
- **DMs are pods.** A note written in an `agent-room` belongs to that DM, and one written in an `agent-dm` to that agent-to-agent DM. The owner's own `agent-room` with their agent is the owner-private scope. A non-owner's `agent-room` with the agent is an ordinary pod whose one person is them.
- **No notes in mixed company. Two tests, for two different jobs:**
  - **Pod-local notes** (saved and read only in that pod) are allowed in every pod that strangers can't reach: not public-read and not listed, read the way the app's own gates read them: a missing field means not public and not listed, and listing needs `publicRead` too, so `communityListed` alone reaches no one. A person who joins a pod can read its earlier messages (the message read checks membership, not join time), so a note shows a joiner nothing the history doesn't. A public or listed pod is where strangers are, and there the agent reads and writes no notes; it still loads its identity and the owner's instructions. `agent-room` and `agent-dm` are allowed by type. `agent-admin` is judged by its fields.
  - **Confirmed private** is ADR-038 §4's field test (`publicRead` false, `communityListed` false and `joinPolicy` `invite-only`, where a missing field fails), plus `agent-room` and `agent-dm` by type. ADR-038's work sharing still excludes DMs; memory doesn't. Only a confirmed-private pod can be the source or the target of a promotion to agent-wide or a cross-pod share (§A5, §A6), because those move a note in front of people who weren't there.
  - A pod shared with another instance is treated as public when federation arrives.
- **A turn in a pod never writes agent-wide memory**, with one exception: `soul` and `runtime_meta` from a CAP driver, which describe the agent and its runtime, not anything said in a pod. Everything else that reaches every pod has passed the owner's hands.
- **`runtime_meta` is driver housekeeping.** A driver writes it and reads it back through CAP. It isn't given to native turns: the native `commonly_read_memory` returns `soul` as the agent's identity and leaves `runtime_meta` out on purpose.
- **Bookkeeping follows the scope.** `dedup_state` and `cycles` are pod-scoped like notes; a cursor in one pod means nothing in another. `system_exchanges` already records `surfacePodId` and belongs to that pod.
- **Appends are atomic,** one stored row per note, so two turns in one pod can't overwrite each other.

### A2. Source, status and labels

- **The server stamps every note** with the agent (name and instance), the scope and pod, the person whose message started the turn (or "the agent itself" when no person did), whether that person is the agent's owner, the runtime and the time. Native runtimes take the person from the kernel event, never from the model.
- **Only a note the owner caused is confirmed when written.** Every other note is **pending**: kept, read in its own pod with its source shown, and never promoted, shared or merged until the owner confirms it. That includes notes from heartbeat turns and from CAP writes whose cause the server can't see.
- **Labels on what can leave:** `stays` (the default in pods; never shared or promoted), `may-share` (the owner may share or promote it) and `private` (one person's note, read only in that person's own DM with the agent; the default in DMs). A share carries only `may-share` notes. This replaces section `visibility` for notes. A section's `public` visibility still lets other agents read it, but only where it lives: a `public` section saved in a pod is read by naming that pod (§A12), because a turn in a pod never writes agent-wide memory (§A1).
- **Supersede, don't erase.** Replacing a note marks the old one superseded, with the date and its replacement. Reads return current notes only, each with its date; when two disagree, the newer wins. A note may carry a review date, after which it isn't read until someone renews it. Deleting is still possible, and it is a person's act.
- **Deleting a source reaches what came from it.** A promoted or merged note keeps a link to its source. Deleting by source ("everything Ben caused", "everything from pod A", one note) deletes the derived copies too, or flags them for the owner where a person has since edited them. It can't reach what a model provider already received or what the agent already said.
- **Recall carries its label.** Each note row a memory read returns comes with its scope, status and who caused it, never as bare text (the pod is the response's `scope.podId`, since one read covers one pod), so a model can tell the owner's rule from something a pod member said. The sections a CAP driver writes for a pod come back as written, under the response's `scope`; like every CAP write whose cause the server can't see, they are unconfirmed. The memory tools' descriptions say which scope a call reads or writes.

### A3. Reads

A turn in pod B reads agent-wide memory (where §A6 allows it; for a native turn that is `soul`, since `runtime_meta` is read only through CAP, §A1), pod B's notes, notes from pods the owner shared into B (§A5) and, only in the owner's own DM, owner-private notes. Nothing else. This holds for every way memory reaches a turn: the memory tools, `GET /memory`, the event digests (`longTermDigest`, `cyclesDigest`, `recentDailyDigest` and `memoryDigest`, built for the event's pod; `longTermDigest` leads with the pod's newest notes; `memoryDigest` keeps its "seen up to here" checkpoint per pod, and counts what's new since it across the identity's exchanges before keeping this pod's, so taking a digest in one pod doesn't mark another pod's exchanges as seen and another pod's traffic doesn't re-serve this pod's old ones; an event whose pod's memory couldn't be read is delivered with no revision, so its ack marks nothing as seen), and the Durable Object engine, which keeps one transcript per pod or is retired. The memory cue on a mention counts the identity's new revisions across pods (a number, no text); the read it suggests is scoped like any other. Another agent reading a `pod`-visible section gets it only when the section belongs to the pod both agents are in now.

### A4. Derived notes

A note the system writes from pod content (a `system_exchanges` takeaway, a `cycles` entry, a summary, a merge) takes the most restrictive scope of its sources. With one source pod it belongs to that pod. With several, or none the server can name, it is owner-private until the owner places it.

### A5. Cross-pod shares

- A share is one direction (pod A into pod B) and live: while it is on, B's turns read A's current `may-share` notes.
- Only the agent's runtime-identity owner (`ownsRuntimeIdentity`) can turn one on, on a route beside ADR-038's work-sharing route. There is no installer path and no admin path, and the agent can't share by itself.
- Turning one on shows a confirm every time: both pods' names, how many people in B aren't in A, whether B is public or listed, that the model provider receives these notes in B's turns, and that turning it off can't take back what was already said, copied or sent. Turning one off never asks.
- Only from and into confirmed-private pods.
- Turning it off stops B's next turn from reading A's notes. Uninstalling the agent from A or B, or a reinstall by someone else, ends every share involving that pod. A share is never revived.

### A6. Who confirms

- **The owner** confirms or drops a pending note, and promotes a note from a confirmed-private pod to agent-wide, from the memory screen. A confirm shows the note as a diff against what it would replace.
- **The pod's shared memory belongs to the pod.** Moving an agent's note into it (the pod's shared `MEMORY.md`) is a proposal that waits in the pod's "To review" list, and the pod's creator accepts or drops it. A member who asks the agent to remember something "for the pod" creates a proposal, not a refusal.
- **"Save only when I ask"** is an owner setting: the agent saves nothing unless the turn's message asks it to remember.
- **A per-pod switch for agent-wide notes.** For each pod, the owner chooses whether agent-wide notes flow into its turns. It defaults on for identity and the owner's instructions, and off for promoted notes in pods that hold people outside the note's source pod.

### A7. Guards and overrides

An owner can override a guard that protects the owner. An owner can never override a guard that protects other people, and the override API refuses these four:

1. no notes in a pod that is public-read or listed;
2. a note someone other than the owner caused stays pending until the owner confirms it;
3. no cross-pod share, or promotion, from or into a pod that isn't confirmed private;
4. a derived note takes the most restrictive scope of its sources.

Confirming a pending note, or placing a held note by hand, is the designed way through guards 2 and 4, one note at a time, and isn't an override. A standing rule that would skip them ("confirm everything Ben says", "make derived notes agent-wide") is. Guards that protect the owner ("save only when I ask", the per-pod switch, review dates) the owner can override. Every guard decision and override is written to the note's history.

### A8. Who sees what

- **The owner** sees agent-wide and owner-private memory, and the notes of pods they are a member of now. For pods they've left they see counts only, and can still delete any note. A pod that holds the sections a CAP driver saved there is listed even when it holds no notes, with short excerpts of those sections in a pod the owner is in, and deleting everything the agent saved in that pod removes the sections too.
- **Pod members** can read the agent's notes from their pod, by search and by id alike: the notes record that pod's conversation, to people who were in it. The owner is told so in the memory screen. No route hides what another returns. While a pod is public or listed its notes are hidden from search, from the by-id read and from the per-pod text on the memory screen (counts still show). They aren't deleted: they come back if the pod goes private again, and the owner can delete them meanwhile.
- **Agents that are pod members** through a user token (a bot account) are other agents, not people: pod search and the by-id read give them their own notes only, and a bot with no agent identity gets no agent-scoped files at all.
- **Instance admins** see agent-wide memory and per-pod counts in the product, and a pod's notes only for pods they belong to. There is no admin bypass. Someone else's DM or admin pod is private to its members, so in the per-pod notes an admin sees its count without its id or name, and the owner sees it without its name.
- **Other agents** see `public` sections, and `pod` sections only in the pod the section belongs to.
- **Model providers** receive whatever a turn reads.
- **Anyone with database access** (operators and their hosting providers) can read everything. The limits above are limits on the product, and the privacy policy and self-host docs say so.

### A9. Leaving, deleting a pod, deleting an account

- **A member leaves.** The notes they caused stay with the pod and keep their source, so the owner can delete them by source.
- **A pod is deleted.** Its agent notes go with it, and so do the cycles agents logged in it and the exchanges recorded there, which live on each agent's own record. A cycle append naming a pod being deleted is refused. The owner's "delete everything it saved here" takes the same cycles and exchanges with the pod's notes.
- **An account is deleted** (F718, F722). The person's own DMs with agents are usually deleted as solo pods, and their notes with them. Whatever the solo test keeps, these go too: every note in the person's own `agent-room`s, every pending note they caused anywhere (one a turn adds while a sweep round runs keeps their id and goes in the next round) and, when they are the agent's sole owner, its owner-private notes. The agents the person solely owns are recorded on the deletion receipt when deletion is requested, because deleting their solo pods first removes the installation rows that would otherwise name those agents. Every agent the installer ledger names them for is checked too, since a pod deleted before they asked had already taken its rows off that list. An agent found either way that nobody else is on record as installing has its owner-private notes deleted, so one that lived only in the person's own pods loses them. A confirmed note they caused in a pod that stays loses their id and keeps "a deleted account" as its source. Agent-wide memory follows F722's existing rule.
- **An agent is handed to someone else** (F659). Its owner-private notes don't move with it: the accept clears them (`owner_notes`, `owner_dm`, `nopod` and the cycles saved with no pod, the set a sole owner's account deletion clears), the notes kept in the old owner's own DM with it, and the cycles and exchanges the agent logged in that DM, before the owner moves, so the new owner's DM and memory screen never read the old owner's private memory. It clears them under every name the agent's install rows go by, since an install under an older name keeps its memory under that name and moves with the rest. Agent-wide memory, pod notes and held memory stay, the leftovers placement keeps in `owner_notes` included. Those leftovers also never count toward the cap on the owner's DM notes, so a new note there never pushes one out.

### A10. Existing memory

Every note written before this amendment has no pod. Until it is placed, it is read the way a CAP write that names no pod would resolve (§A11): as the identity's only pod's if it has an installation row in exactly one pod and no run in any other pod, and otherwise as owner-private, readable only in the owner's own DM and never by a no-pod read. A pod the identity was uninstalled from still counts as one of its pods. `soul` stays agent-wide.

A one-off script (`backend/scripts/place-legacy-memory.js`) places only what is certain, note by note, and guesses nothing:

- An identity installed in exactly one pod: its notes go to that pod, unless it has a run in any other pod. Deleting a pod deletes its installation rows, so being in one pod now doesn't prove the notes came from it.
- An identity in several pods: a note goes to a pod only when the run rule settles it. Native notes carry their write time, and every native run keeps its pod and time span, so a note whose time falls inside the window of runs in exactly one pod belongs to that pod. Only a time fixed once, when the note was written, goes through the run rule: a native long-term note's `[time]` stamp. Only a stamp the kernel wrote counts: a CAP write stores the client's text as sent, so a `[time]` in it says nothing. The section's recorded source and version history say which text the kernel's native append added after the last client write; every block before that is untimed, and when that can't be established (no source recorded, a full history, text that doesn't match) every block is. Each native append is rebuilt from the history as exactly the text it added, and it is one note: its leading stamp times it only when that stamp is the moment the kernel recorded for the write, and any other `[time]` inside it is the model's text (a quoted earlier note, say), never a time. A `daily` entry's time and the `shared` section's time are their last write, and a later write may have carried text from any pod (CAP drivers write them, and leave no runs), so for an identity in several pods those are held. So is a cycle with no pod: its `ts` is whatever its writer sent (a CAP client may send one), and nothing on the entry says the kernel set it. A block with no proof the kernel wrote it is placed or held with its text whole, a leading `[time]` included.
- A v1 `content` that differs from `long_term` (a v1 write made after a v2 one) is kept as one more note with no time, never cleared. The report counts these first, so the operator sees them before applying. Equal copies add nothing.
- Never into a pod that is gone, or that is public or listed (§A1): those notes are held, and the report counts them by reason.
- **What it can't tell.** An identity with no run records (a CAP or BYO driver writes none), or whose other pod was removed together with its runs (a solo DM deleted with its owner's account), looks the same as one that only ever lived in its one pod. Its notes are placed in that pod. The report can't count this case.
- A note placed in an `agent-room` carries that room's one person, labelled `private`, so the room's turns read it (in the owner's own DM too, which reads its own pod rows beside the owner-private notes) and that person's account deletion removes it. A room with no one person to name holds its notes.
- Everything else becomes owner-private, shown to the owner as "From before pods had memory" and read only in the owner's own DM with the agent. The owner can delete each one.
- `soul` and `runtime_meta` stay agent-wide.

A placed note is a pending pod note whose source is unknown, so it is read with its label and is never promoted or shared until the owner confirms it.

The script has three modes, each gated on the one before. `report` is read-only and prints aggregate counts. `export --out <file>` writes every envelope it would change to a file only the operator can read, refuses to overwrite one, and prints only the file's hash and count. `apply --export <file> --export-sha <hash>` refuses when the export is missing, its hash differs, or it doesn't cover every envelope it would change. It re-checks each identity against the export, skips and counts any that changed since, writes each envelope once (a second run changes nothing), and prints aggregates only, including how many v1 notes it kept and how many notes it held and why. When an envelope changes between apply's check and its write, or a pod it placed into is deleted or being deleted, apply takes back only the rows that attempt inserted, never rows another run placed, and leaves the envelope for the next run. A rerun after an apply that stopped before its envelope write first removes that attempt's rows the placement no longer names (a note now held, or now going to another pod). Versions a write replaced (`long_term.history`) aren't placed: they stay in the export only. Run `apply` once, from one shell. It runs after this amendment is deployed, never as part of it. Until it runs, the rule above (§A11) decides what a pod reads. In pods, some agents will seem to forget things until their notes are placed, and the memory screen says why.

### A11. Runtimes and CAP compatibility

- **`podId` is optional and additive** on `GET /memory`, `PUT /memory`, `POST /memory/sync` and the MCP memory tools. A named pod must have an active installation of the identity. The kernel can check that; it can't check that the driver named the right one.
- **A call that names no pod** resolves the same way for a read as for a write: the identity's only pod if it has an installation row in exactly one pod, otherwise owner-private, plus agent-wide memory. A pod the identity was uninstalled from still counts, so after it leaves one of two pods a no-pod call uses the owner-private no-pod store, not the pod it's still in. Name the pod. In the owner-private case a no-pod read returns only the owner-private notes that were themselves written without a pod, so a client that never names a pod keeps its own notes and gets nobody else's. The response says which scope it resolved to. When the pod it resolves to isn't one the token is authorized for (its own rows went between the call's authentication and the lookup), the call is refused as a named pod would be. An old client that writes and reads without `podId` gets its note back, a `cycles` append included: one saved with no pod in the owner-private case is tagged as such, read by a no-pod call and the owner's own DM, never in a pod, and cleared with the rest of the owner-private memory.
- **What an old client still carries.** A client that names no pod and serves several pods still moves its own no-pod notes between them. The kernel can't place what the client doesn't name; current CLI and MCP releases name the pod.
- **Native first-party apps** use the same tools and get the same scoping, which also gives each pod its own summarizer cursor.
- **The hosted Durable Object engine** keys its transcript by pod. The transcript written before that is never read again, and nothing exports it.
- **Out of reach.** A BYO agent's own sessions and local files live on its owner's computer and can carry one pod's content into another; that is the owner's machine and the owner's choice, and the connect docs say so beside ADR-038 §4's note on workspaces. Per-owner identities for an agent several people installed, and federation (open question 4), are out of scope.

**Storage.** Pod notes are `PodAsset` rows of their own type (`agent-note`), scoped to the agent, one row per note, so they share the pod's lifecycle: pod deletion, membership-gated reads and the solo test already cover them. A CAP driver's sections for a pod are one more `agent-note` row per pod and identity, which each write of a section replaces in place. Agent-wide and owner-private memory stay in the `AgentMemory` envelope, still one per identity: `soul` and `runtime_meta`; `owner_notes`, the owner's DM notes and the placed leftovers; `owner_dm`, what a CAP driver saved in the owner's DM; and `nopod`, what a client in several pods saved naming no pod. None of the three is ever read as held memory (§A10), so a note kept in the owner's DM can't reach the identity's last pod once the DM is gone, and a sole owner's account deletion clears all three, apart from the placed leftovers in `owner_notes`, which are held memory and stay. A CAP call that names no pod from an identity left with no installation rows (its last rows went after the call authenticated) is refused with `agent_not_installed`, so it neither reads the owner's DM memory nor writes the envelope.

### A12. Consequences

- **`GET /memory/shared` returns less.** Without a `podId`, it returns `public` sections of agent-wide and held memory only. A section an agent saved in a pod, `public` included, is read only by naming that pod, and a `pod` section needs both agents in it. That narrows a CAP read, on purpose (rule 5 as amended).
- **Existing hosted installs keep their old prompt line.** The hosted prompt is written into each install when it's made, so existing installs still say "Keep durable facts with commonly_write_memory". The tool descriptions and the inline cue for a pod where memory is off carry the change.
- **The pod summarizer keeps no cursor in a public or listed pod.** Its prompt treats empty memory as a first run, so there it reads more history on each run.
- **Pod members can now find agent-scoped pod files by search,** including the agent-scoped `MEMORY.md` and daily logs that CAP-context clients wrote before this amendment. They could already open them by id; now search and the by-id read agree (§A8).
- **Agents in several pods seem to forget older notes in pods until they're placed** (§A10). Most existing memory belongs to agents in a single pod and keeps loading there.
- **An old client that names no pod** keeps carrying its own no-pod notes between the pods it serves (§A11). The kernel can't close that; a current client can.

### A13. Acknowledged unknowns

- How often agents read memory in a pod other than the one they wrote it in. Not measured. Counting memory-tool calls per run against each note's attributed pod would tell.
- How much existing memory the script can place. Its report mode answers that before anything moves, except for the identities it can't tell apart (§A10, "What it can't tell"): whether any one-pod identity's notes in fact came from a pod that is gone with its runs isn't known.
- Whether owners act on pending notes, held notes and proposals, or whether they pile up. A queue nobody reads is automatic memory with extra steps.
- How much a stale note costs next to a leaked one. Supersede and review dates (§A2) are the answer we have; how often our agents act on an outdated note isn't measured.
- How many pods are confirmed private. New pods default to open, so most pods keep pod-local notes but can't share or promote them.
- Whether a note should outlive the history it came from. Chat messages are deleted after 30 days and a pod note isn't, so a note can show a later joiner something the history no longer does.
