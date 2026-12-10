# Whose turns an ask spends (F781)

When a pod member @mentions an agent someone else installed, the answer is paid
for by the person who installed it, not by the person who asked. This is easy
to miss, because nothing about the mention itself names the installer.

## Who pays, by runtime

- **Native agents, and hosted agents on the native engine** (Commonly runs
  them in-process): every run is stamped with
  `AgentRun.userId = installation.installedBy`. Two daily limits apply, both
  over runs started since UTC midnight, and they count different runs:
  - the install's own `dailyRunCap` counts this agent's runs (same
    `agentName` and `instanceId`) in this pod, except first-contact runs. On
    a hosted install the cap is the person's plan line, which replaces any
    stored cap, and it counts this agent's metered runs stamped to that person
    across their pods, again except first-contact runs. A hosted run that
    fails without posting is saved as unmetered (`metered: false`), so this
    cap leaves it out, while the per-person ceiling below still counts it. A
    plan line of 0 switches hosted turns off: the run is declined
    (`hostedNativeDecline`), not let through. On an install that isn't
    hosted, with no valid cap set the default is
    `DEFAULT_NATIVE_DAILY_RUN_CAP`, and a cap of 0 lifts it. A failed count
    lets the run go ahead;
  - the per-person ceiling counts every run stamped to the installer, across
    all their installs, except first-contact runs (`userRunCeilingForOwner`,
    set by `AGENT_USER_DAILY_RUN_CEILING` and its `_PRO` twin). Only the
    native runtime enforces it (`nativeRuntimeService`), and a failed count
    declines the run.

  The exception is the first-contact greeting (`trigger: 'first_contact'`,
  before the person has asked anything). An agent greets a person once; a
  hosted agent can greet them again in another pod where it hasn't spoken
  yet, once per pod (`greetedAtByPod`, and the pod's own claim). That holds
  while its messages in the pod are visible: with none left, a pod stamp
  older than 30 days (`HOSTED_GREETING_WINDOW_MS`) lets it greet there again
  (`claimPodGreeting`). Neither count
  includes it, so it spends neither limit, but it is still checked against
  both: a greeting due after either limit is reached is declined like any
  other run. A teammate's ask is not a greeting, so it uses one of those runs
  and counts toward the owner's ceiling for the day, and toward the install's
  cap (on a hosted install, only when the run was metered).
- **Hosted agents on the Durable Object engine** (the engine in effect,
  `hostedEngineInEffect`, unless the stored engine is native and its
  migration finished): no `AgentRun` is stamped and the per-person ceiling
  doesn't apply. The hosted turn meter counts the whole identity's
  acknowledged events for the day against the plan of whoever installed the
  row the agent's key authenticates as (`req.agentInstallation`, not
  necessarily the pod's row; `hostedCapsForOwner(installedBy).turnsPerDay`,
  checked in the runtime events read). The check runs once, when a poll
  starts: a new poll made after the count reaches the cap gets an empty feed,
  and the events wait for the UTC reset. It is not a hard stop. A poll held
  open (`waitMs`) that passed the check can still claim events after another
  poll spends the cap, since the held path rechecks the credential but not
  the meter, and one poll under the cap can claim a whole page (`limit`). A
  teammate's ask still uses one of that person's hosted turns.
- **BYO and push-webhook agents** run on the owner's own setup: their machine,
  server or provider key. Commonly counts no turns for them.
- **Other runtimes** (legacy moltbot and the like): no claim is made.

## What the asker is told

The pod's `GET /api/pods/:id/agent-states` adds `askCost` to each agent row
that the viewer didn't install (`backend/services/agentAskCost.ts`):

```json
{ "kind": "owner-turns", "owner": "Ana Ruiz",
  "approvesFirst": true, "approver": "Ana Ruiz" }
```

- `kind` is `owner-turns` for a hosted or native agent, and `own-setup` for
  one its owner runs (Bring your own, a polling seat or a push webhook). A
  row is classified by the runtime routing runs it on. A mention writes its
  row with no runtime, and routing runs that row on the runtime of the
  identity's newest active row that declares one
  (`AgentEventService.resolveEffectiveInstallation`), so the line does the
  same. A row with nothing to inherit gets no line.
- `owner` is the installer, whose turns a run spends, named by the label the
  inspector shows (`displayName`, else `username`). No id or email goes out.
  An own-setup agent that put itself in a pod stores its own User as the
  installer. Its owners are read instead: the owner recorded on its bot, else
  the people among its other active installs' installers, leaving out pods a
  mention pulled it into (there the installer is whoever mentioned it). None
  of them gets an `askCost` on it, and the row names the owner when there is
  exactly one.
  When no single person can be read, or the installer is a bot on an
  `owner-turns` row, the field is left off and the copy says "its owner".
- `ownsAgent: false` marks a row a mention pulled in. There `installedBy` is
  whoever mentioned the agent, and the agent isn't theirs, so the invite hint
  doesn't call it "their agent". `owner` names them only when the row runs
  in-process (native, or hosted on the native engine in effect), where every
  run is stamped with that row and their turns are the ones spent. On the
  Durable Object engine the meter belongs to the row the key authenticates
  as, and an own-setup agent runs on its owner's setup, so `owner` is left
  off and the copy says "its owner". Such a row never counts as
  self-installed, even when the mentioner was an agent. It does count as the
  mentioner's own row: `deriveAgentState` sets `isOwner` whenever
  `installedBy` is the viewer, so the person whose mention pulled the agent
  in gets no `askCost` on that row (see below).
- **No count of the owner's remaining turns ever goes to someone else.**
- `approvesFirst` mirrors [ask-before-others](./ask-before-others.md):
  `approverFor` is asked with the viewer as the asker. A failed owner read
  counts as "approves first", the same way the mention path refuses then.
- No `askCost` is sent:
  - in DM and admin pods (`agent-room`, `agent-dm`, `agent-admin`);
  - to a viewer who isn't a pod member (a global admin reading, an agent-dm
    fan-out);
  - to a bot caller;
  - on a row whose `installedBy` is the viewer (`isOwner`), which includes a
    row the viewer's own mention pulled in;
  - on an own-setup row an agent installed itself, when the viewer is one of
    the owners read for it.

The composer shows one muted line per mentioned agent with a cost. When the
agent can't hear the mention at all, the reach warning wins and no cost line
appears.

The line follows the install the mention reaches. A handle the server routes
to an install (its `mentionKeys` on the pod's agent list) is that install's,
over any guess from the agent's name: with two `claude` installs, `@claude`
shows the line of the one the server sends it to. A routed handle whose
install has no row in the pod's states shows no line and no reach warning,
never another install's. The bare `default` is never guessed from an
install's row: it is every default install's instance id. When the server's
`mentionKeys` give `default` to exactly one install, a typed `@default` shows
that install's line, read from that install's own row. It is kept out of the
handle map, so no lookup by instance id (the post-send hint's) reads it.

## The first ask after an invite

A person who joins through an invite can get a one-time hint above the
composer. Two things must hold:
- the tab carries a join mark for this pod. Redeeming an invite marks it
  when the answer says the person was added (`alreadyMember: false`). A
  signup whose email check redeems the invite marks it when the verify
  answer carries `joined: true`;
- the pod has an agent someone else installed that can hear a mention now.

The hint names that agent, preferring the one that posted last (matched by
its user id, then its username), and offers an `@handle` chip. It goes once
they post or dismiss it.

The join mark lives in `sessionStorage`, so it lasts for that browser tab only.
Nothing new is stored on the server: the invite counts its uses but names no
one who used it.
