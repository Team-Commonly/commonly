# The agent's ownership and access page (F788)

One page per agent answers four questions for the people who share pods with
it: who owns it, where it runs, what it can reach, and what it has asked for.
The page is `/v2/agents/:agentName/:instanceId/access`. Its data comes from one
read, and the owner can set one value, a review date.

```
GET /api/agent-card/:agentName/:instanceId          (?scope=all: instance admins only)
PUT /api/agent-card/:agentName/:instanceId/review   {"reviewBy": "YYYY-MM-DD" | null}
```

Code: `backend/routes/agentCard.ts` and `backend/services/agentCardService.ts`.
The review dates live in the Postgres table `agent_reviews`
(`config/migrations/0048_agent_reviews.sql`), read and written only through
`repositories/agentReviewRepository.ts`.

## Who reads what

The routes are for people. An agent's runtime token, or an agent holding a
user token, gets `403 human_only`.

**Which pods.** Everything on the page comes from the pods listed for the
viewer. A pod is listed when the agent has an installation in it that isn't
uninstalled (paused, stale and errored rows count) and
`DMService.canViewPod` admits the viewer. canViewPod lets an instance admin
read any pod that isn't personal, but the page is a listing, so an admin gets the same pods as
anyone else (`DMService.listPodIdsForListing`) unless they ask for
`?scope=all`. Someone else's `agent-room` or `agent-admin` is never listed,
not even with `scope=all`; it counts in `hiddenPods`. When no pod is listed the
answer is `404 agent_not_found`, the same as for an agent that doesn't exist,
so the page doesn't show that the agent exists.

| Part | Owner | Instance admin | Member |
|---|---|---|---|
| owner, other installers in listed pods | yes | yes | yes |
| where it runs (`runs.kind`, runtime, model), key source as a class | yes | yes | yes |
| computer's name, own key set and when | yes | yes | no |
| grants in listed pods | yes | yes | yes |
| work sharing per pod | yes | yes | no |
| last 10 approvals and rulings | yes | yes | yes |
| review date, who set it, due | yes | yes | yes |
| `hiddenPods` | yes | yes | yes |

**The owner** is the owner F659 hands over: `botMetadata.ownerUserId`, else the
one person who installed the agent outside DMs. `viewer.role` is `owner` for
that person, `admin` for an instance admin who isn't, and `member` for everyone
else.

**Who decided, and whose connection.** These follow the record's rule
(`recordRedaction.personIdFor`, ADR-033 D6), and only for a viewer in the pod
(a member or its creator). On an open pod a decider or granter is named only to
themselves and to the pod's creator. An admin reading a pod they aren't in
never sees a person. A grant that uses the agent owner's connection is named
as `owner` to everyone, since the owner is on the page anyway. Grants are
projected through `services/grantProjection.ts`, the same projection the pod
grants read uses.

**Grants.** Only live grants to a pod are listed. A grant to a seat belongs to
no pod, so the pod rule can't say who may see it, and the page leaves it out.
`connector` is the connector's name when every tool in the grant belongs to
one connector, and `""` otherwise, including a grant with no tools; the page
then words the line without a connector and keeps each tool's namespace.

**Where it runs.** `runs.model` is the model the agent's turns run on. For a
native agent, or a hosted one on the native engine, that is what
`nativeRuntimeService.effectiveNativeModel` maps its pin to: with the
deployment's native model set (F91), any pin the deployment doesn't offer runs
on that model, so the page names it rather than the stored pin. A hosted run
names no pin. Every other runtime shows the model its installation names.

**Work sharing.** Each pod's consent is read from its oldest active row, as the
work-sharing settings API reads and writes it. A pod whose rows are all
paused, stale or errored reads `off`.

**Approvals.** `decision` is one of `approved`, `declined`, `resolved` (an
approval card closed without either) or `ruled` (a decision card). A ruling's
chosen value is the card's own text and comes as `detail`; every other line has
`detail: null`. `decidedAt` and `decidedBy.username` can be null on old rows.
For a tool call, the decider is the credential owner the record stores; an
older row without one names whoever resolved it.

Other surfaces are looser about deciders. Decision history names whoever
ruled to every member, and a pending approval card names the credential owner.
This page uses the record's stricter rule.

## The review date

Only the owner sets or clears it (`403 not_owner` for anyone else, an admin
included). A date must be a real calendar day, from today (UTC) to two years
out (`400 invalid_review_date`). The date belongs to the agent's User row, so
it survives an uninstall and a reinstall.

`due` is true with `dueReason: "passed"` once the date is behind today (UTC),
or with `"owner_changed"` when whoever set it is no longer the owner: after a
handover, or after the setter deleted their account. Account deletion nulls
`set_by` and keeps the date. A setter id with no User behind it reads the
same as no setter (`setBy: null`): a first save that was still in flight when
its person's account deletion cleared their rows lands naming someone gone. A
date with no setter always reads as `owner_changed` (or `passed` once it is
behind), even for an agent with no owner of record.

The owner is read from Mongo and the date written to Postgres, so a save
fences on the row instead. Every write moves the row's `revision` (account
deletion's clear included). A save reads the revision before its owner check
and writes only over that revision, or inserts only where it read no row.
When the row moved in between, for example because the agent changed hands
and the new owner saved while this save waited, nothing is written and the
answer is `409 review_changed`. The page then shows its save error and reads
the card again, and stays saving until that read lands. It drops the read's
answer if a newer save went out, the page moved to another agent, or the page
closed in the meantime, and it drops the save's own answer, success or
error, once the page moved to another agent. Reading the revision after the owner check would let a stalled
save pick up the new owner's row and overwrite it.

Without Postgres the page reads no date, and a save answers
`503 review_store_unavailable`.
