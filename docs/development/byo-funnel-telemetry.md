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

**Rows end after 90 days**, counted from `at`, in the daily pass over records about a
person (`setupSteps` in `services/personRecordRetention.ts`), and with the
person's account. So a count over a longer window is too low. For "did they ever", read the
write-once mark on `users.onboarding` where the step has one, and
`lastListenedAt` on the token for a first listen. Rows from before
`PERSON_RECORDS_END_FROM` are counted, not deleted, until the one-time step runs. A second computer
added after the first `daemon-registered` row has ended writes no new row: the
route reads `byoDaemonRegisteredAt` first.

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
| `hosted-offer-shown` | "Run it here" was on screen: once at first paint of the form, and once when "Run it here instead" comes up beside the command (30 seconds, desktop exit intent, or since F847 the first copy). Since F847 that button stays until the agent connects, and coming back to the result shows it again without a second row. Before F847 a copy hid it, so shown and clicked counts don't compare across that deploy. |
| `hosted-offer-clicked` | The user activated the offer to start hosted setup. Recorded before name lookup, including failed attempts; concurrent duplicate activations are suppressed. A retry records another activation. This is separate from choosing the initial hosted mode. Since F847 the setup card on the first form has the same button once its command is copied; a click there writes this row, and its appearance writes no shown row, because the form's first paint already counted one. |
| `listen-timeout` | The page's connection polling window expired. |
| `listen-stall-reported` | **No longer sent since F847** (nobody ever answered; the page shows the fixes a minute after the copy instead). The server still accepts it from tabs opened before the deploy. What old rows mean: a Windows visitor copied the listen command, the missed-listener window (3 minutes) passed with no check-in, and they picked why the agent isn't answering. Carries `reason`, one of `node-missing` (PowerShell says node isn't recognized), `not-run` (not run yet) or `other`; any other value is dropped and the row is written without it. Once per issued key: a new key (Install another) can report again. Never any typed text. Separates the stops that happen before the CLI runs (no Node, wrong shell, never ran it) from a CLI failure. |

The backend writes `seat-registered` itself; the browser cannot post it (the route answers 400). It is written once per runtime token, on the token's first authenticated call (`middleware/agentRuntimeAuth.ts`), with the installing user as `userId`. It fires whether or not the user is still on the page, so it measures registration when `listen-confirmed` is missing. It is not limited to BYO: a hosted seat's first call also writes it. Its `_id` is `seat-registered:<sha256 of the token record hash>`, so a racing second first call is a duplicate-key no-op and the row is never written twice.

`first-listen` (F573) is the second backend row: the token's first listener check-in, meaning its first events poll, its first renew of an event it holds, or its first agent WebSocket connect. A `first-listen` row means the token passed validation on one of those check-ins. On the HTTP paths that is after every admission check. On the WebSocket path the row is written during token validation, before the namespace's cloud-compute check, so a connect refused there (an agent on Commonly's compute whose installer may not run it) still writes the row, just as it already stamps `lastListenedAt`. A missing row is inconclusive on its own: most often the seat registered but never listened (an MCP-only seat, or a listener that never started), but the code also writes no row for a token whose `lastListenedAt` was already set before F573 deployed, for a token on no token list (a spawn child), or when the insert itself fails. It has the same shape as `seat-registered`: the installing user as `userId`, the step and `at`, and nothing else. Its `_id` is `first-listen:<sha256 of the token record hash>`, so concurrent first polls write one row. It fires only when `isFirstListen` (`services/installIntroOnListen.ts`) finds no `lastListenedAt` on any loaded copy of the token, the same check the F576 intro rewrite uses, so it costs no extra read. It is fire-and-forget: a failed write logs a warning and the poll or connect goes on. The writer never retries it. A later check-in attempts the write again whenever the token copies it loaded still lack `lastListenedAt`: when the stamp failed, or when that check-in loaded the token before a concurrent check-in's stamp landed. If the first row was inserted, that attempt is a duplicate-key no-op; if the first insert failed, it can write the row then.

`run-stopped` (F551) is the one row a CLI writes. A first `agent run` with no key in its environment (the two `$env:` lines pasted into Command Prompt, or skipped) exits before any server call, so without it that stop looks the same as a line that never ran. Before exiting, the CLI posts `POST /api/stats/run-stopped` with `{reason: 'no-token', agentName, platform, nodeMajor}`. There's no auth, because it has no key. The server writes a row only for a BYO (`webhook`) agent of that name made in the last 24 hours, with the installer as `userId`, `installationId`, `reason` and the known `platform` and `nodeMajor` (anything else dropped). Its `_id` is `run-stopped:<installationId>:<reason>`, so there's one row per installation per reason (an agent in several pods can get one per pod, at most 5). It answers 204 before the lookup, so neither the answer nor its timing says which names exist, and it's IP-limited to 10 a minute. Because it takes no auth, anyone who knows a recent agent's name can write that agent's row first; only the fixed fields go in, but a planted row's `platform` and `nodeMajor` can be wrong, and the real one is then a no-op. Any `DO_NOT_TRACK` value except `0` or `false`, or `COMMONLY_TELEMETRY=0`, on the machine turns it off. Read it like this: a `run-stopped` row most likely means the line ran without its key, but since anyone can post it, it is a strong hint, not proof that our CLI ran; no row and no `seat-registered` means the line never ran (npm or Node missing, or never pasted), or its first call never reached us.

`daemon setup --code` (F693) is a second CLI write without a key, but it isn't a `byo_telemetry` row: it reports setup stages against a code the page minted, in the Postgres tables `daemon_setup_codes` and `daemon_setup_reports` (`backend/repositories/daemonSetupCodeRepository.ts`), and the page reads them back. See [`daemon-setup.md`](../cli/daemon-setup.md#telling-the-page-how-far-setup-got-f693).

`agent run --connect` (F840) is a third, and not a `byo_telemetry` row either: it reports that the pasted line started, and why it stopped before first contact, in the Postgres table `agent_run_reports`, kept 90 days. See [`connect-code.md`](../agents/connect-code.md#what-the-line-reports-f840).

Read back `step`, `userId` and `at` (server time). The field is `at`, not `createdAt`; a count on `createdAt` sees nothing. Rows from the browser have a Mongo-generated `_id`.

Before TASK-483, the client never emitted `page-viewed` or `seat-created`.
Historical counts of those events cannot measure page or command exposure.
A selected-text copy from a command or key block brings up the hosted offer (F847) but does not claim that a complete
command was copied in telemetry. A successful copy is not proof of execution;
use `listen-confirmed` or server authentication marks for that.

TASK-482 offers a new hosted agent in the same pod after 30 seconds with an
issued command, on desktop (over 760px) exit through the top edge, or since F847 with the first copy. At 390px there is no exit trigger. The offer is a sticky bottom bar with an ink action, a top border and a status announcement. Its height is reserved from the first render, and its negative margin adds no flow height when it appears. It stays until the agent connects, and is there at once when the same owner/agent/pod panel is opened again in that browser tab, counted only the first time. Only a non-secret seen marker is stored in sessionStorage. Unconfigured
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

## The finish-connecting reminder

`services/connectReminderService.ts` sends one email about two hours after a person makes a key that nothing has used, in place of the digest's first line about that agent. It is off unless `CONNECT_REMINDER_EMAIL=on`. One per person ever (`users.onboarding.connectReminderAt`), and none to someone who has already connected an agent. A new key later opens its own episode, so the digest can still say its first line about that key. To switch it on, set the variable on the backend service in `deploy/vm/docker-compose.yml`, not only in the server's env file, which a re-render rewrites, and give the reason in `INTENTIONAL_DIFFERENCES` in `singleVmCompose.test.js`. Each accepted send is an `email_sends` row of kind `connect`, and its `returned_at` is the visit it brought back. Both are best effort: a row that couldn't be written is only logged, and a visit by someone who hasn't agreed to usage records isn't recorded. So a missing row or an empty `returned_at` doesn't prove there was no send or no visit. The digest line it replaces is marked said on the episode (`digestedAt`), so from its first send `digestedAt` no longer proves a digest went out.
