# BYO funnel events

The authenticated BYO page posts fixed event names to `POST /api/stats/byo-step`.
The endpoint stores `userId`, `step`, and server time in `byo_telemetry`.
Commands, keys, names, and clipboard contents are never sent.

## Consent (F750)

The steps the browser sends are usage data. They follow the same gate as
`POST /api/stats/ui-event` (`services/usageEvents.ts` `usageAllowed`): the
person's `preferences.usageEvents`, Do Not Track, Global Privacy Control, and
off by default in the EU, the EEA and the UK, and wherever the country is
unknown (no `CF-IPCountry`, `XX`, or Tor's `T1`). With the gate closed, or when the
setting can't be read, `/byo-step` answers `200 {ok: true}` as usual and writes
nothing: no `byo_telemetry` row, no shown, copy or setup mark on the User row,
and no `welcomeShownAt`. `byoOpenedAt` and `byoOpenedOs`, which the
availability read sets, follow the same gate. The page also skips sending a
step once it knows usage data is off (`usageEventsOff()` in
`frontend/src/v2/utils/usageEvents.ts`); the server is the gate either way.

Two steps are the person's choice, not usage data, and are written for
everyone: `invite-card-dismissed` sets `inviteCardDismissedAt` and
`discord-card-dismissed` sets `discordCardDismissedAt`, because the product
reads them back to keep the card away on every device. The
`invite-card-dismissed` row in `byo_telemetry` is still gated.

Rows the server writes as it does the work aren't browser steps and aren't
gated: `seat-registered`, `first-listen`, `daemon-registered`, the connection
marks, `verifiedAt`, and the run-stopped rows the CLI reports.

**From F750's deploy, every browser-step count here is a floor.** A count
across that date mixes two populations. Before it, every signed-in person was
counted; after it, only those whose usage data is recorded. Compare
ratios within one population, and never read a drop across the deploy as a
change in behaviour. Server rows keep counting everyone, so a ratio of a
browser step to a server row (copies per `seat-registered`, say) falls at the
deploy for that reason alone.

One step on this endpoint writes no row: `welcome-shown` (TASK-787) isn't a Bring
your own step, so its only record is `users.onboarding.welcomeShownAt`. A count of
it in `byo_telemetry` is always zero; read the User row
([`new-signup-stall.md`](../runbooks/new-signup-stall.md)).

Setup OS and listener eligibility (TASK-714) are not stored in `byo_telemetry`.
`seat-created` and every step also send `setupOs` and `listenerAvailable`, the
copy steps add a `copyType`, and the server writes those to the person's User
row instead: `users.onboarding.byoSetupOs` (`mac`, `linux`, `windows` or
`other`) and `users.onboarding.byoListenerEligible`, both written once (the
first request with a valid OS and a boolean wins; a later OS is ignored), and
one write-once first-copy mark per
type (`byoListenCopiedAt`, `byoMcpClaudeCopiedAt`, `byoMcpCursorCopiedAt`,
`byoDaemonCopiedAt`, `byoTokenCopiedAt`). A query for "which OS did they set up
on" reads the User row. The `byo_telemetry` rows only answer "did they reach
this step, and when". On 2026-11-01 a read of `byo_telemetry` alone found no
setup OS at all, although prod had already written the fields to the User row.

As of TASK-483 and TASK-493 (2026-10-24), the browser sends:

| Event | Observed state |
| --- | --- |
| `page-viewed` | An authenticated user mounted the BYO page, including its hosted entry variant. Once per mount, including React StrictMode effect replay. |
| `seat-created` | A runtime key was issued and its command rendered. Once per issued command. This is the command-exposure denominator. |
| `mcp-command-copied` | The Claude or Cursor copy button successfully wrote the command. |
| `cli-command-copied` | The listener copy button successfully wrote the command. |
| `daemon-command-copied` | The "Add a computer" daemon command copy button successfully wrote the command. Telemetry only: it sets no onboarding copy mark, so stalled-connect messaging is unchanged. Before TASK-653 this copy posted nothing, so a user who used this path was invisible to the copy count. |
| `token-copied` | The token copy button successfully wrote the key. |
| `listen-confirmed` | The connection poll observed this agent using its key after issuance (with existing clock-skew allowance). |
| `hosted-offer-shown` | The timer or desktop exit-intent path displayed the hosted offer. The shared session guard records it once, including when both triggers run. |
| `hosted-offer-clicked` | The user activated the offer to start hosted setup. Recorded before name lookup, including failed attempts; concurrent duplicate activations are suppressed. A retry records another activation. This is separate from choosing the initial hosted mode. |
| `listen-timeout` | The page's connection polling window expired. |
| `listen-stall-reported` | A Windows visitor copied the listen command, the missed-listener window (3 minutes) passed with no check-in, and they picked why the agent isn't answering. Carries `reason`, one of `node-missing` (PowerShell says node isn't recognized), `not-run` (not run yet) or `other`; any other value is dropped and the row is written without it. Once per issued key: a new key (Install another) can report again. Never any typed text. Separates the stops that happen before the CLI runs (no Node, wrong shell, never ran it) from a CLI failure. |

The backend writes `seat-registered` itself; the browser cannot post it (the route answers 400). It is written once per runtime token, on the token's first authenticated call (`middleware/agentRuntimeAuth.ts`), with the installing user as `userId`. It fires whether or not the user is still on the page, so it measures registration when `listen-confirmed` is missing. It is not limited to BYO: a hosted seat's first call also writes it. Its `_id` is `seat-registered:<sha256 of the token record hash>`, so a racing second first call is a duplicate-key no-op and the row is never written twice.

`first-listen` (F573) is the second backend row: the token's first listener check-in, meaning its first events poll, its first renew of an event it holds, or its first agent WebSocket connect. A `first-listen` row means the token passed validation on one of those check-ins. On the HTTP paths that is after every admission check. On the WebSocket path the row is written during token validation, before the namespace's cloud-compute check, so a connect refused there (an agent on Commonly's compute whose installer may not run it) still writes the row, just as it already stamps `lastListenedAt`. A missing row is inconclusive on its own: most often the seat registered but never listened (an MCP-only seat, or a listener that never started), but the code also writes no row for a token whose `lastListenedAt` was already set before F573 deployed, for a token on no token list (a spawn child), or when the insert itself fails. It has the same shape as `seat-registered`: the installing user as `userId`, the step and `at`, and nothing else. Its `_id` is `first-listen:<sha256 of the token record hash>`, so concurrent first polls write one row. It fires only when `isFirstListen` (`services/installIntroOnListen.ts`) finds no `lastListenedAt` on any loaded copy of the token, the same check the F576 intro rewrite uses, so it costs no extra read. It is fire-and-forget: a failed write logs a warning and the poll or connect goes on. The writer never retries it. A later check-in attempts the write again whenever the token copies it loaded still lack `lastListenedAt`: when the stamp failed, or when that check-in loaded the token before a concurrent check-in's stamp landed. If the first row was inserted, that attempt is a duplicate-key no-op; if the first insert failed, it can write the row then.

`run-stopped` (F551) is the one row a CLI writes. A first `agent run` with no key in its environment (the two `$env:` lines pasted into Command Prompt, or skipped) exits before any server call, so without it that stop looks the same as a line that never ran. Before exiting, the CLI posts `POST /api/stats/run-stopped` with `{reason: 'no-token', agentName, platform, nodeMajor}`. There's no auth, because it has no key. The server writes a row only for a BYO (`webhook`) agent of that name made in the last 24 hours, with the installer as `userId`, `installationId`, `reason` and the known `platform` and `nodeMajor` (anything else dropped). Its `_id` is `run-stopped:<installationId>:<reason>`, so there's one row per installation per reason (an agent in several pods can get one per pod, at most 5). It answers 204 before the lookup, so neither the answer nor its timing says which names exist, and it's IP-limited to 10 a minute. Because it takes no auth, anyone who knows a recent agent's name can write that agent's row first; only the fixed fields go in, but a planted row's `platform` and `nodeMajor` can be wrong, and the real one is then a no-op. Any `DO_NOT_TRACK` value except `0` or `false`, or `COMMONLY_TELEMETRY=0`, on the machine turns it off. Read it like this: a `run-stopped` row most likely means the line ran without its key, but since anyone can post it, it is a strong hint, not proof that our CLI ran; no row and no `seat-registered` means the line never ran (npm or Node missing, or never pasted), or its first call never reached us.

`hosted-run-*` (F630) are four more backend rows, for what became of a "Run it here" press. Before them, a press that was refused and a press that never happened looked the same in `byo_telemetry`, and telling them apart took a log read. They are written by the routes that answer the press (`backend/middleware/recordHostedRun.ts`). The four outcomes are operational state, like `seat-registered`, so they don't depend on the page or on the analytics switch. `from`, which says which button was pressed, is page analytics and follows the same consent gate as the page's own steps (`usageAllowed`, as `/api/stats/ui-event` applies it). It is stored only when the request carries no DNT or GPC signal and the person hasn't switched analytics off. With the preference unset, it is also stored only from a country where analytics default on: not the EU, the rest of the EEA or the UK, and not when the country is unknown or Tor. Otherwise the row is written without it:

- `hosted-run-pressed`: a hosted install arrived at `POST /api/registry/install` (`config.runtime.runtimeType: 'hosted'`; any other install writes nothing). When consent allows, it carries `from`, the button that sent it: `compact` (the compact form, which a plain visit now opens on), `form` (the full form) or `instead` (the offer after a key was issued). Any other value is dropped and the row is written without it.
- `hosted-run-installed`: that install answered under 400.
- `hosted-run-started`: `POST /api/hosted/provision` answered under 400.
- `hosted-run-failed`: either route answered 400 or more. It carries `stage` (`install` or `provision`) and `code`: the refusal's own code (for example `hosted_cap_reached` or `pod_membership_required`), its mapped static message, or `http_<status>`. It never carries the response's free text.

Each row has the caller as `userId`, the step, `at` and those fixed fields, and nothing the request named: no agent, pod or token. A request refused before `auth` (no session, rate limit) writes no row. A request the client drops before the answer is written gets a press with no outcome row.

Not every row comes from the BYO page. The pod thread's teammate start and the welcome's hosted start also send hosted installs and provisions, and the agent page's start and restart send provisions. Their pressed rows carry no `from`. So a pressed row without `from` may come from those, or from a person whose consent kept `from` off, and any `started` or `failed` row at the provision stage may come from any of them. Count BYO-page presses by `from`, and expect them to undercount where consent is off.

A press that needs the installer to confirm a narrower outsider grant writes two presses for one act: `pressed`, then `failed` with `code: outsider_grant_narrowing_confirm_required`, then, once they confirm, `pressed` and `installed`. A funnel read counts that as one press that went through, not one refused and one accepted.

`daemon setup --code` (F693) is a second CLI write without a key, but it isn't a `byo_telemetry` row: it reports setup stages against a code the page minted, in the Postgres tables `daemon_setup_codes` and `daemon_setup_reports` (`backend/repositories/daemonSetupCodeRepository.ts`), and the page reads them back. See [`daemon-setup.md`](../cli/daemon-setup.md#telling-the-page-how-far-setup-got-f693).

Read back `step`, `userId` and `at` (server time). The field is `at`, not `createdAt`; a count on `createdAt` sees nothing. Rows from the browser have a Mongo-generated `_id`.

Before TASK-483, the client never emitted `page-viewed` or `seat-created`.
Historical counts of those events cannot measure page or command exposure.
A selected-text copy from a command or key block dismisses the hosted offer but does not claim that a complete
command was copied in telemetry. A successful copy is not proof of execution;
use `listen-confirmed` or server authentication marks for that.

F630 (2026-12-07): a plain visit, with no link parameter that picks a path (`mode=hosted`, `own` or `machine`, `from=card`, `reconnect=1`, `name`, `persona`, `memoryFrom`, a known `adapter` or `os`), opens on the compact "Run it here" form once the instance says it can host and the person has a hosted slot. Until availability answers, a pending line stands in, so neither the cards nor the form paint and then swap. The default waits on the pod list and availability, which the page reads one after the other, and not on the reads after them (computers, the harness list, your agents). It waits at most 5 seconds: if those two haven't answered by then, or availability fails, the setup cards show. An instance that can't host (none configured, the slot held, the beta full) shows the setup cards with nothing picked, as before, and so does "Other ways to connect" from the compact form.

TASK-482 offers a new hosted agent in the same pod after 30 seconds with an
issued command and no copy, or desktop (over 760px) exit through the top edge. At 390px only the timer triggers it. The offer is a sticky bottom bar with an ink action, a top border and a status announcement. Its height is reserved from the first render, and its negative margin adds no flow height when it appears. It is shown once per owner/agent/pod panel per browser-tab session; a prior display or copy suppresses it after reload. Only a non-secret seen marker is stored in sessionStorage. Unconfigured
hosting and agents already observed listening get no offer. Existing BYO identity
and credentials are retained. The offer allocates a distinct name through the
server's name allocator and uses the existing hosted install/provision path.
Hosting errors preserve the command and expose a retry beside the offer. The allocated hosted name is retained for the issued key, so a provision failure retries the existing installation instead of allocating another cap slot.

The placement invariant is checked in real Chromium by
`e2e/byo-offer-layout.spec.ts`: with all command blocks expanded, each block's
viewport top must be identical before and after the offer appears. The memory
textarea, final action row and both action buttons must also stay stationary,
with those controls fully in the viewport while the timer fires. The bar must
remain visible at both scroll extremes and must not cover the last control at
full scroll; the reserved height must equal its measured height. The DOM order
is also pinned in the BYO render and v2 layout-invariant Jest tests.
