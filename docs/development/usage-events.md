# First-party usage events

Commonly records which screens signed-in people open and which buttons they press, by fixed name. Logged-out visitors are counted per page per day. It uses no third-party SDK, pixel or vendor, and never records typed text. This page covers how it works and the rules the server enforces. The setup-step records it builds on are in [byo-funnel-telemetry.md](byo-funnel-telemetry.md).

## Where things are

| Piece | File |
|---|---|
| Allowlists, consent, pod rules, caps, TTLs, purge | `backend/services/usageEvents.ts` |
| `POST /api/stats/ui-event` (signed in), `POST /api/stats/public-hit` (logged out) | `backend/routes/stats.ts` |
| Settings switch: `GET`/`PUT /api/users/me/usage-events` | `backend/routes/users.ts` |
| Published page paths the server counts against | `backend/config/publicPages.json` |
| App client: `trackUsage`, `trackUsageOnce`, `trackPublic` | `frontend/src/v2/utils/usageEvents.ts` |
| `app-open` and `screen-view` on every route | `frontend/src/v2/hooks/useUsageEvents.ts` |
| Logged-out counter on prerendered pages | `publicHitScript` in `frontend/scripts/generate-seo-pages.mjs` |

## Rules the server enforces

- **Names, screens, pages and ref codes come from server allowlists.** Unknown props are dropped, and props are enum-only with at most 4 keys. An unknown event name gets a 400 that never echoes what was sent. An unknown screen is stored as `other`. An unknown page or slug counts as `other`, and an unknown ref code as `other`.
- **The server sets `userId`, `at`, `isInternal` and `podKind`.** Copies in the request body are ignored.
- **Pods:** the server loads the pod and derives `podKind` from `Pod.type`. It keeps `podId` only for `chat` and `team` pods that pass `DMService.canViewPod`. Inside `agent-room`, `agent-dm` and `agent-admin` it stores only `{ name, screen, podKind }`. For a pod the person can't see, it stores nothing about the pod.
- **Consent:**
  - `DNT: 1` or `Sec-GPC: 1` drops every event on both endpoints, whatever the switch says.
  - `User.preferences.usageEvents` set to `true` records and `false` doesn't. A person's own agents' turns need a separate yes, `preferences.agentTurnUsage` ([turn usage](../agents/turn-usage.md)).
  - When it's unset, the region decides. Accounts carry no country, so the request's `CF-IPCountry` is used. The EU, EEA and UK are off until the person turns it on. So are Cloudflare's `XX` and `T1`, and a request with no country at all. Everywhere else is on.
- **Limits:**
  - `ui-event`: 120/min per real IP before auth and 60/min per person after.
  - `public-hit`: 60/min per IP.
  - At most 20 events per batch and 2,000 rows per person per UTC day.
  - The limiters skip under `NODE_ENV=test` unless `USAGE_LIMITS_IN_TEST` is set; `usageEvents.limits.test.js` sets it.
- **Storage:**
  - `ui_events` expires 90 days after the server-set `at`.
  - `ui_daily_counts` is keyed `{day, name, page, refTag, value}` with a count `n`. It holds nothing per visitor and expires after 13 months on `dayStart`.
  - Account deletion removes a person's `ui_events` on the self-serve path and in the deletion sweep.
- **A failed Settings read is counted per day, in aggregate (F399).** When the app can't read the person's choice (`useUsageEvents`), it records nothing for that load and posts `POST /api/stats/usage-state` with `{ "reason": "settings-get-failed" }`, the only body it accepts (anything else gets a 400). It's rate-limited like `/ui-event`: per IP, then per account after auth. The server adds one to a `ui_daily_counts` row named `usage-drop`.
  - Only our own failure is counted. A person's opt-out, the EU/UK default and DNT/GPC are never counted, not even as a number, because the privacy page promises nothing is recorded in each case. The off share by cause stays unmeasured; measuring it would need a privacy-text decision, not a code change.
  - A row holds the day, the reason and a count: no user, country, IP, pod, screen or event name.
  - Internal accounts aren't counted, and a DNT/GPC browser sends nothing.
  - The daily report prints any cell under 5 as `<5`; a direct read of the collection has to apply the same rule.
  - The privacy page says this count exists.
- **Internal accounts are recorded and flagged with `isInternal`**, so reads can leave them out. These are admins plus the `USAGE_INTERNAL_USERNAMES` deploy setting, a comma list. The chart sets it from `backend.env.usageInternalUsernames`, on web and worker. In prod that value comes from its own GitHub Actions secret, `DEV_HELM_USAGE_INTERNAL`, a values file that Deploy Dev layers on; it isn't kept in `DEV_HELM_VALUES_PRIVATE`, because that whole-file secret can't be read back to edit one line. Set it as YAML, not `--set`, which splits on commas. `USAGE_INTERNAL_PREFIXES` (`backend.env.usageInternalPrefixes`, F401) is a second comma list, of username prefixes, for accounts made on the fly such as walk and seat accounts. It matches the start of a username, case-insensitively, and goes in the same secret. A prefix shorter than 4 characters is ignored, so a slip like `a` can't flag real people; the backend logs how many it ignored at boot, as a count. Both lists reach web, worker and ops-runner, where the aggregate reads run. Usernames and prefixes never go in this repo. Until they're set, only admins are flagged, and our other accounts count as users.
- **Reads are aggregate-only, through ops-runner or admin.** No endpoint returns rows.

## Reading it: the daily usage report (F403)

`backend/scripts/usage-report.js` is the read Growth runs every day, on ops-runner through the prod-read wrapper:

```
growth-prod-read.sh backend/scripts/usage-report.js DAYS=14
```

- **Window:** `DAYS` is 1–90 UTC days ending today (default 7). `FORMAT=json` prints JSON instead of the tables.
- **What it prints:**
  - people active per day;
  - signed-in events per day by event, screen and step (`start=byo`), each with event and people counts;
  - logged-out hits per day by page, ref and value from `ui_daily_counts`.
- **Our own accounts are left out at read time:** the stored `isInternal` stamp, admins, `USAGE_INTERNAL_USERNAMES` and `USAGE_INTERNAL_PREFIXES`, read from ops-runner's env. A row recorded before a name was listed still drops. The header says how many events were left out.
- **A prefix shorter than 4 characters is ignored**, and the header says so, because a slip like `a` would drop real people from every read.
- **Counts only:** nothing it returns or prints carries an id, a username, an email or typed text. A test checks this.
- **It finds our own accounts in `users` directly**: admins, plus the listed names and prefixes, matched case-insensitively. The read is bounded by how many accounts are ours, not by how many people used the product. Their ids are left out in both forms, ObjectId and string.
- **Its header says how many internal names and prefixes it used**, as counts. If both are 0, it prints a warning: the run's environment lacked the lists, so only stamped events and admins were left out.

## The client

- **Events wait in memory** until `GET /api/users/me/usage-events` answers. If the switch is off, or the browser sends DNT or GPC, they're dropped.
- **Batches go by `fetch` with `keepalive`** and the usual Bearer header. They never use `sendBeacon` and never put a token in the body.
- **Screens are V2App route templates without `/v2`**, mapped by `screenTemplate`. A pod's id travels only as `podId`, for the server to check.
- **`trackPublic` is for the logged-out app pages** (`/register`, `/login`, `/invite/:token`). It sends nothing when a session token is present.
- **Prerendered pages** (`/`, guides, compare, use cases, legal) carry `publicHitScript`. It counts one `page-view` per load, plus a `cta-click` for links to register or pricing. It skips signed-in visitors and DNT/GPC, and sends no credentials. The app shell (`app.html`) doesn't carry it.

## Adding an event

1. Add the name, and an enum for each prop, to `UI_EVENTS` in `backend/services/usageEvents.ts`, and the name to `UsageEventName` in the client.
2. Call `trackUsage` or `trackUsageOnce` with fixed values only. Never pass something a person typed, a message, a file name or a URL with a query string.
3. Add a test that the value outside the enum is dropped.

When a published page is added or removed, regenerate `backend/config/publicPages.json` from `buildPageDefinitions`. The test `the backend knows every published page path` fails until you do.

## Sent by the first-run bar

`get-started-click` carries `step: connect | first-task`, one per click on the Get started bar's current step. Read it beside the starter tasks' done times to see whether the bar moved anyone.

## Sent by the teammate card

`teammate-card-shown` (once per pod and placement per page load), `teammate-card-click` and `teammate-card-dismiss`, each with `where: workspace | pod`. Since F781, shown and click also carry `moment: file-shared | task-done | came-back`, the work moment the card named. `workspace` is the card in the person's own workspace, whose press makes a new pod with their agent in it; `pod` is every other placement.

## Discord link clicks

Every Discord link in the product is counted, for Growth's weekly read.

- Signed in: `discord-click` with `where: card | byo | connect | feedback-menu`. `card` is the shell's one-time Discord card; `byo` the help line under the computer setup command on Bring your own (`/agents/byo`), where setup drop-off happens; `connect` the same line on `/connect`; and `feedback-menu` the Feedback menu's Discord item.
- Logged out: the published pages' script counts any `discord.gg/` link as `cta-click` with value `discord`, in `ui_daily_counts` (the landing footer, the community section and every page that carries the footer).
- Weekly total: `ui_events` rows named `discord-click` in the last 7 days, split by `props.where`, plus the `cta-click`/`discord` counts in `ui_daily_counts` for the same days.
- Both read low by design: a person who switched usage events off, an EU/EEA/UK account that never turned them on, and any DNT/GPC browser send nothing. Read the count as a floor and a trend, not a total.

The card itself also writes two write-once account marks through `POST /api/stats/byo-step`: `onboarding.discordCardShownAt` (`discord-card-shown`) and `onboarding.discordCardDismissedAt` (`discord-card-dismissed`, sent on dismiss and on join). The dismissal mark is what keeps the card from showing again on any device. Shown-versus-dismissed counts come from the marks, and work regardless of the usage-events switch.

## Allowlisted, not yet sent

`welcome-dismiss`, `hosted-install-click`, `hosted-install-result`, `agent-settings-open`, `runtime-model-save`, `agent-reply-seen`, `reaction-add`, `retry-click`, `board-open`, `task-open`, `decision-answer`, `empty-state-shown` and `stuck-help-click` are accepted but no surface sends them yet. `error-shown` isn't accepted, because the spec requires its code to be checked against the real error-code enum, which doesn't exist yet.
