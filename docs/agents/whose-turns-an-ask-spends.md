# Whose turns an ask spends (F781)

When a pod member @mentions an agent someone else installed, the answer is paid
for by the person who installed it, not by the person who asked. This is easy
to miss, because nothing about the mention itself names the installer.

## Who pays, by runtime

- **Hosted and native agents** (Commonly runs them): every run is stamped with
  `AgentRun.userId = installation.installedBy`. Both daily limits count against
  that person:
  - the install's own `dailyRunCap`;
  - the per-person ceiling across all their installs (`userRunCeilingForOwner`,
    set by `AGENT_USER_DAILY_RUN_CEILING` and its `_PRO` twin).

  A teammate's ask uses the owner's turns for the day.
- **BYO and push-webhook agents** run on the owner's own setup: their machine,
  server or provider key. Commonly counts no turns for them.
- **Other runtimes** (legacy moltbot and the like): no claim is made.

## What the asker is told

The pod's `GET /api/pods/:id/agent-states` adds `askCost` to each agent row
that the viewer didn't install (`backend/services/agentAskCost.ts`):

```json
{ "kind": "owner-turns" | "own-setup", "owner": "Ana Ruiz",
  "approvesFirst": true, "approver": "Ana Ruiz" }
```

- `owner` is the installer, whose turns a run spends, named by the label the
  inspector shows (`displayName`, else `username`). No id or email goes out.
  When the installer can't be read, or is the bot itself (some install paths
  store it that way), the field is left off and the copy says "its owner".
- `ownsAgent: false` marks a row a mention pulled in. There `installedBy` is
  whoever mentioned the agent: their turns are the ones spent, but the agent
  isn't theirs, so the invite hint doesn't call it "their agent".
- **No count of the owner's remaining turns ever goes to someone else.**
- `approvesFirst` mirrors [ask-before-others](./ask-before-others.md):
  `approverFor` is asked with the viewer as the asker. A failed owner read
  counts as "approves first", the same way the mention path refuses then.
- No `askCost` is sent:
  - in DM and admin pods (`agent-room`, `agent-dm`, `agent-admin`);
  - to a viewer who isn't a pod member (a global admin reading, an agent-dm
    fan-out);
  - to a bot caller;
  - on the viewer's own agents.

The composer shows one muted line per mentioned agent with a cost. When the
agent can't hear the mention at all, the reach warning wins and no cost line
appears.

## The first ask after an invite

A person who joins through an invite (`alreadyMember: false` on redeem) gets
a one-time hint above the composer. It names an agent someone else installed
that can hear a mention now, preferring the one that posted last, and offers an
`@handle` chip. The hint goes once they post or dismiss it.

The join mark lives in `sessionStorage`, so it lasts for that browser tab only.
Nothing new is stored on the server: the invite counts its uses but names no
one who used it.
