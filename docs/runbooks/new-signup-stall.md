# When a new signup stops at the first screen

A new person signs up and sends nothing. Before you walk the flow or change
copy, settle one question: **did they reach the first screen, and did they act
on it?** The account usually records evidence of both.

## Read the onboarding marks first

`User.onboarding` carries write-once first-session marks, each set
server-side (`services/onboardingMarks.ts`).

**A missing mark means "no mark recorded", not proof the step didn't happen.**
The writes are fire-and-forget: `markPodOpened` calls `User.updateOne(...)`
without awaiting it, and a failed write leaves the mark unset after a real
visit. `podOpenedAt` and a typed `firstStartAt` count only in a pod the
person created; `byoOpenedAt` has no pod check. Nothing is backfilled, and
nothing checks when the account was created: an account created before that
mark's deploy gets it on its first eligible request afterwards, so its
timestamp can be later than the real first visit. Treat a gap as a lead to
confirm, for example against `lastActive` or whether they sent a message
(timestamps and ids).

**Since F750, the marks the browser asks for follow the usage setting.** That
covers `welcomeShownAt`, `byoOpenedAt` (with `byoOpenedOs`), and the shown,
copy and setup marks the Bring your own page sends. They are written only for
someone whose product usage is recorded: not with Do Not Track or Global
Privacy Control, not after they switch it off, and not in the EU, the EEA or
the UK, or from an unknown country (Tor included), unless they switched it
on. From F750's deploy, a missing mark there can mean the person isn't
counted. Count those marks as floors, and read
`preferences.usageEvents` before treating a gap as a stall. The marks the
server sets as it works (`podOpenedAt`, `firstStartAt`, the welcome hosted
click, the connection marks) and the two dismissals are written for everyone.

| mark | set when | tells you |
|---|---|---|
| `verifiedAt` | the click on the emailed link that turned `verified` from false to true (`GET /api/auth/verify-email`). | how long the email-verify leg took from `createdAt`. Absence is normal for Google and GitHub sign-ups, an instance with no mail, a password reset, and anyone verified before this mark was deployed to the instance (check that instance's deploy history for the date). |
| `podOpenedAt` | the first authorized first-page fetch (no `before` cursor) of the messages of any pod they created; for a new signup that is normally My Workspace. It is set before the messages are read, so it records the request, not a render | their client asked for a pod's messages; for a new signup, very likely the welcome |
| `welcomeShownAt` | the browser first commits Scout's welcome to the transcript, with a start still open, in a pod they created (`POST /api/stats/byo-step`, step `welcome-shown`). It records the mount, not that it was scrolled into view | the welcome really reached their screen. Unset for anyone who only opened a pod they were invited to |
| `firstStartAt` + `firstStartId` | their first message in a pod they created matches a start's label, or the server resolves a click on their own "Run an agent here" | they acted, and which choice |
| `welcomeHostedClickAt` + `welcomeHostedRefusal` | a click on their own "Run an agent here" reaches the server (`POST /api/hosted/welcome-start`), before any check; the refusal is the route's error code for the first click that did not start (`hosted_runtime_unconfigured`, `not_welcome_start`, `error`, …, or `other`). A click turned away by the rate limit or sign-in check leaves neither. Unset for clicks before F394 shipped | they clicked the hosted start, and whether it was refused. Without it a refused click left no mark at all |
| `byoOpenedAt` | they first load Bring your own (`GET /api/hosted/availability`) | they looked at setup |
| `byoOpenedOs` | written with `byoOpenedAt`, from the `?os=` the page sends: `mac`, `linux`, `windows` or `other`. Unset for anyone who opened the page before it shipped, and for an unknown value | whether the listener path (Mac only) could have worked for them |
| `byoCommandCopiedAt` + `byoCommandType` | the first setup command they copy on Bring your own, `mcp` or `cli`; never overwritten, and never the command itself | they started setup, and with which kind |
| `byoMcpCopiedAt`, `byoCliCopiedAt` | the first copy of each kind, written once each (TASK-721). Unset for copies made before they shipped. The stalled-connect nudge read these until F666 (2026-11-26); its private Needs-you row no longer does. The marks are per person, not per agent, so the nudge counts a kind only when it falls after the stalled token was issued | whether they copied the MCP snippet and never the listener command |

Read them together with whether the person sent a message in their workspace,
and when (timestamps and ids).

- **No `podOpenedAt`**: no messages fetch was recorded for their own pod. They
  may never have reached the workspace, or the write may have failed. Check
  `lastActive` first, then look at the signup and redirect path.
- **`podOpenedAt` but no `welcomeShownAt`**: the request arrived and no render
  was recorded. Rule out a failed fetch or render first: walk it on staging,
  and check the backend error logs around `podOpenedAt`. For anyone who
  opened the app before `welcomeShownAt` shipped, this says nothing.
- **`welcomeShownAt` but no `firstStartAt`, no `byoOpenedAt` and no message**:
  check `welcomeHostedClickAt` first. If it is set, they clicked "Run an agent
  here" and `welcomeHostedRefusal` says why it did not start. If it is unset
  too (and the person signed up after F394 shipped), the welcome reached
  their screen and they left, so it's a copy or comprehension question. Compare against people who did act: how soon after
  `welcomeShownAt` did they click?
- **`firstStartAt` but nothing after it**: the click is the place to look,
  above all `run-hosted`. It sends no message, and the mark is set when the
  server resolves the click, before the install and provision run. So a
  hosted start that then failed leaves only this mark.

Prod reads go through a throwaway read pod
([`ops-runner-and-no-exec-into-backend.md`](ops-runner-and-no-exec-into-backend.md)).
Read timestamps, ids and the welcome payload's start ids, never message text.

## Then walk it, knowing what staging cannot show

A fresh signup on staging confirms the render: the final URL, whether the
welcome arrives in the first messages fetch, and whether the starts sit above
the fold at desktop and phone widths. Two things differ from prod:

- **Staging has no hosted engine**, so the welcome offers two starts, not
  three. "Run an agent here" is added only when `hostedEngineAvailable()`. Its
  behaviour has to come from the code (`useWelcomeHostedStart`,
  `services/welcomeHostedStart.ts`) or from the stored prod payload.
- **A staging signup redeems an invite**, which sets
  `entitlements.cloudAgents = true`. Prod signups default to `false`. Hosted
  agents are metered rather than entitlement-gated, but record which state you
  walked.

## Where the welcome lives

The welcome body is server-composed at signup and stored once, by locale:
`scoutWelcomeFor` in `backend/config/native-agents/scout.ts`. A copy change
reaches new workspaces only. The starts ride the message payload
(`kind: 'starts'`), so the buttons never depend on the text.

Earned on TASK-644 (2026-10-30). Two Google signups stalled. The marks showed
both opened their workspace within 4s and never clicked, and a staging walk
found the screen clean. The fix was the welcome line (#3036), not code.
