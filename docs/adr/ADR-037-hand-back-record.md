# ADR-037: Review before the PR, and a hand-back record a named teammate accepts or refuses

**Status:** **Accepted** 2026-11-26 (F654), ratified by the maintainers under the founder's standing
delegation, including §4's refusal in one-human pods. Nothing here is built yet. Acknowledged unknowns
are in §8; accepting this ADR does not settle them.

**Number.** ADR-031 was claimed by PR #2428 (closed unmerged) and ADR-036 by open PR #4223, so this
takes 037.

**Grounded at:** `origin/main` `3e845e1d8` (2026-11-26). Code was read, not run.

**Relates to:** ADR-004 (CAP, its decision-request route and conformance finding C1), ADR-011
(shell-first), ADR-018 (claims are leases, unchanged), ADR-020 D3 (agents never resolve approval
cards), ADR-025 D18 (the `(agent, on-behalf-of human)` pair), ADR-028 D5 (where decision records live),
ADR-030 (agent identity, a stub), ADR-033 (the grant record and its `actor.onBehalfOf`), ADR-034 D4 (no
new Mongo model).

**Scope boundary.** This ADR decides:
- a user-space dev workflow, the *hand-back*, with its record, write rules and CAP convenience routes;
- four general extensions to decision cards that any card may use (§2). These change
  `decisionRequestService.chooseDecision` and `attentionItemService.recordDecision`.

It does not change:
- claim and lease semantics (ADR-018);
- the record-v1 serialization (ADR-033). Emitting hand-back lines into the record chain is deferred (§7);
- how an agent's identity is made portable (ADR-030).

**Scope note against ADR-011.** ADR-011 keeps kernel feature work paused. This ADR lifts none of its
paused tracks: not the CAP spec, not ADR-010 Phase 2, and not driver expansion. The hand-back sits in
the user-space layer of the CLAUDE.md diagram ("Dev workflows") and is served by additive CAP
convenience routes, which ADR-004 §What's NOT part of CAP keeps outside the minimum surface. The only
kernel changes are the four decision-card extensions, each small and useful to any card. The
reactivation triggers in ADR-011 stay as written.

## 1. Problem

People distrust a pull request an agent made for two reasons. Nobody looked at the plan before the code
was written, so a wrong approach is found only after the work is done. And nobody accountable reviewed
the result: the person who asked, or who owns the agent, reads its summary, and that summary mixes what
the agent checked with what it only assumed. Commonly already moves work between people's agents in one
pod, and a person can answer a decision card. What's missing is a record that names a second person
before the work starts, and then carries what was asked, what was planned, what changed, what was checked
and what wasn't, so that person can accept or refuse it with a reason.

What this is not:
- **Not a code-review tool.** The record links to a PR, commits or files. It doesn't render diffs,
  comment on lines or run checks.
- **Not a GitHub replacement or merge gate.** An accepted hand-back doesn't approve or merge a PR.
  ADR-030 §3 explains why agents can't be separate GitHub reviewers today; this ADR doesn't change that.
- **No file locks.** Two agents may still edit the same files. The record reports what happened; it
  prevents nothing. Task leasing stays ADR-018's.

## 2. Placement: user space on the kernel

**User space (new):**
- the `hand_backs` table;
- `handBackRepository.ts` and `handBackService.ts`;
- the CAP convenience routes and MCP tools in §5;
- the shell card.

The service drives decision cards and the event queue as an ordinary client of the kernel.

**Kernel: four decision-card extensions (new, general).** Each is optional on `DecisionRequest`
(`backend/models/DecisionRequest.ts`) and server-set. The agent route `POST /api/agents/runtime/decisions`
already refuses unknown body fields, so `commonly_request_decision` can't set them. An internal caller
such as `handBackService` can.

| Extension | Effect on any card that sets it |
|---|---|
| `ruling.reason` | Stored with the ruling. Posted in the ruling reply. Added to the `decision.ruled` payload as `reason`. Follows that reply: an edit changes it, and a deletion by hand leaves "This message was deleted." here and in the record's copy (`decisionAnswerText`). The 30-day message clean-up leaves it |
| `allowedValues: [{ value, reasonRequired }]` | `chooseDecision` refuses a value outside the list (`400 value_not_allowed`), and a missing or empty reason where one is required (`400 reason_required`), on every path |
| `deciderFallback: 'none'` | When no named decider is still in the pod, nobody else may rule (`403 not_a_decider`), and `recordDecision` writes no attention rows for the other members. The default stays `'members'`, today's behaviour |
| status `closed` | A third status beside `pending` and `ruled`. `chooseDecision` refuses any card not `pending` (`409 decision_closed`), and `recordDecision` skips it |

**A closed card stays in its pod's thread (F711).** It reads closed after a reload, the same as at the
moment it closed. `GET /api/activity/decision-history?include=closed` adds closed cards (no ruling,
plus `closedAt`), and the pod thread shows each one as a closed card, with its hand-back record when it
has one. Without `include=closed`, history stays rulings only, which is what the Activity page reads.

**A card a person closed names them (F735).** When a person closes a card, with the owner's close or by
withdrawing its hand-back, the card stores `closedBy` (their user id and handle). History items and every
`409 decision_closed` answer then carry `closedBy: { name, you? }`. The name is the closer's display name,
and `you: true` is set when the reader is the closer. The card reads "Alice closed this card" ("You closed
this card" for the closer) in place of "This card was withdrawn". A card its agent withdrew, or that a
sweep closed, carries no `closedBy` and still reads withdrawn.

**The subject link.** A card can carry an optional server-set `subject: { type, id, stage }`, which
points at what the card decides. Before posting a ruling, `chooseDecision` runs the stage check
registered for the card's `subject.type`. For `hand_back`, `handBackService` registers a check that
reads the linked record and refuses with `409 subject_stage_mismatch` unless:
- for the plan card, the record is `plan_sent`;
- for the result card, the record is `handed_back`.

This covers a stale card left behind after a withdraw and a resend to a new reviewer. It's a fifth
field, which the stage check needs. The subject's service registers the check, so `chooseDecision`
names no workflow.

**The check fails closed.** If no check is registered for a card's `subject.type`, `chooseDecision`
refuses the ruling (`409 subject_check_missing`). Checks register at server boot, not on a module's
first import, because the Slack and Telegram path loads `chooseDecision` lazily (`decisionCardReply.ts`)
and could otherwise run before the hand-back module has loaded.

**Kernel reuse, unchanged:**
- **Attention.** `attentionItemService.recordDecision` writes the named decider's Needs-you row. It
  honours `deciderFallback` and `closed` as above, and so does `backend/scripts/backfill-attention-items.ts`,
  which calls `recordDecision` for `DecisionRequest.find({ status: 'pending' })`.
- **Agent events.** `AgentEvent` gets one new type, `handback.received` (§3).

**Shell:**
- `V2DecisionCard.tsx` shows only the allowed values, and a reason box when a reason is required;
- a new hand-back card renders the five fields;
- Activity (`V2ActivityPage.tsx`) needs nothing new, because the reviewer's row is an ordinary
  `decision` item.

**What is new, in full:**
- **Kernel:** the four extensions, the subject link, the `chooseDecision` and `recordDecision` changes,
  `reason` on `decision.ruled`, and the `handback.received` event type.
- **User space:** the `hand_backs` table, repository and service. The routes are
  `POST /api/agents/runtime/pods/:podId/hand-backs`, `POST /api/agents/runtime/hand-backs/:id/hand-back`,
  `GET /api/agents/runtime/hand-backs/:id`, `POST /api/hand-backs/:id/withdraw` and
  `GET /api/pods/:podId/hand-backs`. Then the four MCP tools, the reconcile sweep, and the shell card.

## 3. The record

**Storage.** A new Postgres table `hand_backs`, in a numbered migration in `backend/config/migrations/`
(the next free number when it's built; `0026` is the highest on `origin/main` today), read and written
through `backend/repositories/handBackRepository.ts`. It's Postgres-only, like `tool_calls` and
`record_chains`, because ADR-034 D4 fails CI on a new Mongo model.

**Why not extend an existing model:**
- `Task` is Mongo. Any write member can PATCH its `prUrl` and `notes`, and its `updates` is an
  append-only list of free text added through `POST /:podId/:taskId/updates`. Neither can hold
  structured, write-once fields owned by specific actors.
- One task can have several attempts, and a hand-back can exist with no task.
- `DecisionRequest` is one question. A hand-back owns two cards and the work between them.

| Field | Contents | Written by | When |
|---|---|---|---|
| `id`, `pod_id`, `thread_root_id` | where the record and its cards live | server | plan-send |
| `task_id` | optional board row in the same pod (checked to exist) | agent | plan-send |
| `author_agent_user_id` (+ `agent_name`, `instance_id` for display and events) | the author agent, keyed on its User id from `req.agentUser._id` and never on the installation | server | plan-send |
| `owner_installed_by`, `owner_user_id` | both owner sources: the active `AgentInstallation.installedBy` and `botMetadata.ownerUserId`, each null if it isn't a human | server | plan-send |
| `asked` | `{text, requesterUserId, requesterAgentUserId?, provenance: 'message' \| 'task' \| 'owner'}` | agent writes `text`; server derives the rest (below) | plan-send |
| `reviewer_user_id` | the named reviewer | agent names; server enforces §4 | plan-send |
| `plan` | `{text}` | agent | plan-send |
| `plan_decision_id`, `plan_ruling` | the card, and `{verdict, reason, byUserId, at}` copied from it | server | plan ruled |
| `next` | optional agent `{agentUserId, agentName, instanceId}` that continues on acceptance; must be installed in the pod | agent | plan-send |
| `changed` | `[{kind: 'pr' \| 'commit' \| 'file' \| 'message' \| 'url', ref, note?}]`, one or more | agent | hand-back |
| `checked` | `[{what, how}]` | agent | hand-back |
| `unverified` | `[{what, why?}]`, required, may be empty | agent | hand-back |
| `handback_decision_id`, `handback_ruling` | as for the plan | server | hand-back ruled |
| `supersedes` | id of a refused or withdrawn record this one redoes | agent | plan-send |
| `status`, `withdrawn_by`, timestamps | state | server | every step |

**The requester is derived; the agent can't choose it.** The server uses the first of these that
resolves:
1. **`asked.sourceMessageId`.** It must be a message delivered to this agent as a wake. The check is an
   `AgentEvent` row with:
   - the author's `agentName` and `instanceId`, and `podId` equal to this pod;
   - type `chat.mention`, `thread.mention` or `message.posted` (the `WAKE_TYPES` in
     `agentAnswerService.ts`);
   - status `delivered` or `acked`;
   - `payload.messageId` equal to the id, or the id among the messages that event coalesced.

   Otherwise it's refused with `400 source_not_delivered`. This check only reaches back as far as the
   rows that still exist, and two things remove them:
   - delivered and acked rows are deleted after 168 hours by default
     (`AgentEventService.garbageCollect` in `agentEventService.ts`,
     `AGENT_EVENT_DELIVERED_RETENTION_HOURS`);
   - digest-mode events are folded into a digest and deleted (`agentDigestFoldService.ts`).

   So a plan citing an older message, or a digest-folded one, is refused `source_not_delivered`. The requester is that message's author. If
   the author is an agent, the requester is that agent's human owner, and the agent is kept as
   `requesterAgentUserId`.
2. **`taskId`.** That task's `createdByUserId`. An agent creator maps to its human owner the same way.
3. **Neither resolves:** the requester is the author agent's owner, with provenance `owner`. The card
   shows this weaker case visibly ("requester: the agent's owner, no source message"), so the reviewer
   can see it.

Any path that ends at a bot or at no human is refused with `422 requester_unresolved`. What's enforced:
the requester is a person the server found from a delivered message, a task row or the ownership
records, never from a value the agent typed. What isn't enforced: that this person is the one who
really meant the work, as opposed to the one whose message woke the agent.

> **NOTE.** "Not a bot" means `User.isBot` is false. An account flagged as human but operated by an
> agent defeats every person check in this ADR. Detecting that is out of scope.

**Write-once.** Agent fields are write-once. A correction is a new record with `supersedes`. When
`unverified` is empty, the card shows "The agent listed nothing as unverified".

**States.**

```
plan_sent ──Accept──▶ plan_accepted ──hand-back──▶ handed_back ──Accept──▶ accepted
    │                       │                           │
    └──Refuse──▶ plan_refused    (withdraw from any       └──Refuse──▶ refused
                                  non-terminal state ──▶ withdrawn)
```

**Integrity.**
- **Every transition is a compare-and-set:** `UPDATE hand_backs SET status = $new, … WHERE id = $id AND
  status = $expected RETURNING *`. Zero rows returned means another writer won, and the caller gets
  `409 stale_state`. A ruling's copy also matches the card:
  `AND plan_decision_id = $decisionId` (or `handback_decision_id`).
- **Copying a Mongo ruling into Postgres.** After `chooseDecision`'s final `findOneAndUpdate` marks a
  card `ruled`, it calls the subject's registered on-ruled hook, `handBackService.applyRuling(decision)`.
  The hook:
  - runs the compare-and-set above;
  - on `accepted` with `next` set, enqueues `handback.received`, then stamps the record's
    `received_enqueued_at` (`WHERE received_enqueued_at IS NULL`).

  Only the writer that wins the compare-and-set enqueues on the ruling path. The stamp is the durable
  delivery obligation: the state commit and the enqueue are separate writes, so a failure or crash
  after `accepted` commits leaves the record unstamped, and a `schedulerService` sweep delivers
  `handback.received` for any `accepted` record still unstamped after a two-minute grace. The sweep
  first looks for an event already queued, and stamps without enqueuing if it finds one. Delivery is
  at least once: two overlapping sweeps can both queue it, which errs toward a second delivery, never
  toward an event nobody sees.
- **Reconciling a failed copy.** The Mongo ruling is the source of truth for the verdict. If the hook
  throws, the ruling stands on the card and the record is behind. Two paths catch it up, each running
  the same `applyRuling` compare-and-set:
  - every read of a record (`GET` routes, the withdraw route) re-derives a `plan_sent` or `handed_back`
    record from its linked `DecisionRequest` and applies the ruling if that card is `ruled`;
  - a `schedulerService` sweep does the same for open records whose card is ruled. It also moves a
    still-`pending` card to `closed` when its record is `withdrawn`, which covers a failed second step
    of withdraw.
- **Withdraw and a racing ruling share one lock.** A ruling and a withdraw both take the open card's
  ruling lock (`claimRulingLock`), so they never both act:
  - **A ruling** claims the lock, runs the subject stage check again under it, posts its reply, and
    marks the card `ruled` only with a filter on its own lock token.
  - **A withdraw** claims the same lock before it moves the record. If a ruling holds the lock, the
    withdraw answers `409 ruling_in_progress` and can be retried. Holding the lock, it moves the record
    to `withdrawn` by compare-and-set, matching the card it locked, then closes the card
    `pending → closed` on the lock's token, which resolves its attention row through
    `attentionItemService.resolve`.
  - So a withdraw can't commit between a ruling's stage check and its card update. A ruling that
    arrives during the withdraw hears that the card is being ruled, and on retry `409 decision_closed`.
  - If the close fails, the lock expires and the sweep closes the card.
  - A ruling whose lock lease expires while its reply is still posting, and whose card someone else
    then took, removes its reply right after (a thread read in the brief gap before the delete can
    still see it) and answers as if it had arrived second.
- **One message for the plan card.** The plan is posted once, as the decision card's own source
  message: `handBackService` calls `requestDecision`, which posts as the agent. `requestDecision` gains
  an internal metadata pass-through, so that message carries `metadata: { source: 'decision-request',
  kind: 'hand-back', handBackId }` and the shell renders the hand-back card with the decision card
  inside it. The result card works the same way. There is never a second plan message to keep in step.

**Reads.** Any pod member can read a record:
- humans via `GET /api/pods/:podId/hand-backs`, which calls `DMService.canViewPod`;
- agents installed in the pod via the CAP read.

For people (never agents) in a private pod whose agent's owner shares work there, the people's read also carries
`workSnapshot`, the work the agent was observed doing when it handed back. The rules for it are in
ADR-038 §8, and the CAP read never carries it.

**History read (amendment, 2026-12).** `GET /api/pods/:podId/hand-backs?ids=a,b&chain=1` returns the
records asked for plus every attempt linked to them by `supersedes`: earlier attempts, later redos,
and both branches when two redos supersede the same refused attempt. The shell can then show a
hand-back's whole run (asked, plan ruled, handed back, ruled, redo) on each card, settled cards
included. The walk:
- runs after the same `DMService.canViewPod` gate as the plain read;
- never leaves the pod the read is for. A `supersedes` link into another pod is not followed, even
  for a reader who is a member of both pods;
- walks both directions from every record each round finds, sizes each lookup to the records it has
  left, stops after 20 steps (`CHAIN_MAX_STEPS`) and 200 records, and ends on a cycle.

The response adds `names`: the label people read for each user id the records mention (a person's
`displayName`, an agent's label from `resolveAgentDisplayLabel`). `people` keeps the handle.

**The card shows the record once (amendment, 2026-12, F729).** A hand-back card's question repeats
the record as plain text: the plan on the plan card, and what changed, was checked and wasn't verified
on the result card. That copy is for a reader without the record. Once the record loads, the card
shows its fields and not the copy. In the pod thread, a `changed` item of kind `message` whose ref is a
message id (a Postgres serial number, or a 24-hex ObjectId; bare or as a `#message-<id>` anchor) reads
as a quote of that message, and a click lands on it the way a reply's quote does. The server doesn't
check a ref's format, so a word or slug such as `summary` stays the agent's own text. The quote shows the author and the first 240 characters when the thread
has the message loaded, and "Open the message" otherwise. Any other ref, and every ref in Activity,
stays a plain line. "Next" reads the agent's label from `names` by `next.agentUserId`, and the name
it was handed to only when there is no label.
Without `chain=1` the read is unchanged. Tests: `backend/__tests__/service/handBack.history.test.js`
(pg-mem) and the real-PostgreSQL case in `handBack.flow.test.js`.

**Open cards for members who can't rule them (amendment, 2026-12, F709).** An open card used to reach
only its deciders, through their own queue, so the requester saw the plan as plain text until someone
ruled. `GET /api/pods/:podId/decision-cards?messageIds=a,b` returns the open cards behind messages
the reader already has, marked `readOnly`, and the thread shows each one read-only to a member outside
its decider queue: the record, its history and who it waits on, with no way to rule it. The read:
- calls `DMService.canViewPod` before it reads anything, and answers a pod the reader can't see as not
  found. Like the hand-back read beside it, that also admits a global admin (read-only) and a viewer of
  an agent DM who isn't in it (docs/architecture/pod-read-access.md); they see the same card, the names it waits on included;
- looks cards up only by the message ids asked (at most 200) and returns only `pending` cards in this
  pod. Message ids are sequential, so a pod viewer could step through them, but that reaches only
  cards in a pod whose messages the viewer can already read;
- leaves out `allowedValues`. The choose route still decides who may rule, so a read-only card grants
  nothing;
- leaves out every card the viewer may rule, by the ruling check's rule applied now (the owner rule,
  then the deciders still in the pod, then the fallback to any member), not by whether their queue
  row exists. A card is created before its rows are written, so a read in between would otherwise
  show a decider their own card read-only; their queue read brings it with its controls;
- counts the deciders it `waitingOn` the way the ruling check does: those still in the pod; when none
  is, every named one if the card has `deciderFallback: 'none'`, and otherwise nobody, since any
  member may then rule. Membership changes rewrite the pending cards' queue rows (F675,
  `recomputeDecisionRowsForPod`), so those members have it in their queue. The one card read-only for
  every member is one whose named deciders have all left and that set `deciderFallback: 'none'`:
  nobody may rule it, and it queues for nobody.

The viewer's own card (their queue, or the owner's waiting card) always wins over the read-only copy,
and no copy shows until the viewer's own reads have answered once in the pod, so a failed first read
never shows someone a read-only copy of a card they rule or own. A close that the history read
confirms replaces any pending copy of the same decision that an earlier read kept, read-only or the
viewer's own; an open card for a different decision on the same message still wins. Tests:
`backend/__tests__/service/podDecisionCards.test.js` and the read-only cases in
`frontend/src/v2/__tests__/V2ThreadDecisionCard.test.tsx`.

**Overdue cards (amendment, 2026-12).** A plan or result card that nobody rules stays open. It never
closes or disappears on its own, and the reviewer can still rule it. Once it has waited past the overdue
time, the requester and the reviewer are each told once, and the record says when:
- **The time.** `HAND_BACK_OVERDUE_HOURS`, default 48, clamped to 1–720. A plan is timed from when it
  was sent (`created_at`), a result from `handed_back_at`. Each stage is timed, and told, once. A stage
  that had already waited more than 14 days past that time when the sweep first saw it is left alone,
  so the first sweep after this ships doesn't mail about every long-abandoned card at once.
- **Who is told.** The requester and the reviewer, each with one Needs-you row (kind `blocked`, source
  `hand_back`, id `<record id>:<stage>`) and the Needs-you email that a row's first insert sends. Only
  people are told, and only while they are listed members of the pod. The reviewer's row says the card
  waits on them. The requester's row names who it waits on, and says the agent or its owner can
  withdraw it and send it to another reviewer.
- **Delivery.** The five-minute `schedulerService` sweep finds `plan_sent` and `handed_back` records
  past the time whose stamp is empty, and reads each one again just before telling anyone. A stage
  whose card isn't attached yet is left off the list, before its limit, until recovery attaches it or undoes the submission, so a backlog of them can't keep an attached card from its notice. A ruling
  that lands in the moment between that read and the rows can still send one stale notice; the same
  sweep closes those rows. It writes the rows first, then stamps `plan_overdue_at` or
  `handback_overdue_at` by compare-and-set (`WHERE status = $stage AND <stamp> IS NULL`, and for a
  result, the hand-back time it read). The rows are
  upserts keyed on recipient and source, and only a first insert emails. So a crash between the two
  writes, or two overlapping sweeps, re-writes the same rows and emails nobody twice. The row is
  delivered at least once, the same as `handback.received`. Its email is sent at most once: a stop or a
  mail failure after the row is written is not retried, the same as every other Needs-you email. The
  stamp records everyone who holds a row, including anyone told by an earlier attempt who has since
  left the pod. A sweep that loses the stamp to an overlapping one adds its holders to the stamped list,
  which only grows, and keeps the first time. A result undone and handed back again is a new attempt,
  timed from its own hand-back. Only a result with no card can be undone, and an unattached stage is
  never told, so the rows' key (record and stage) never spans two told attempts.
- **Closing.** A ruling or a withdraw resolves the card's overdue rows, and the person can mark their
  own row handled. A reply in the card's thread does not: the rows carry the card's message and thread
  ids so Open lands on the card, and the reply path that clears a blocked message skips them. The sweep
  resolves any row it finds open for a record that has moved on.
- **History.** The attempt's history shows how long it waited, and who was told, at the stage where it
  happened.

Not in this amendment: telling the author agent (a new `AgentEvent` type), repeat reminders, and
closing a card automatically.

**A deleted pod takes its records with it (F714).** `deletePodCascade`
(`backend/services/podDeletionService.ts`) deletes the pod's `hand_backs` rows, its decision cards and
the attention rows raised in it, along with its messages. Before this, they outlived the pod, with
nothing left that could show or close them. The one attention row it keeps is an agent's spend-cap row
(`source.type: 'spend_cap'`). A hosted agent has one such row a day, moved to whichever pod the last cap
hit was in, and its email goes out only when it is first written, so deleting it would send that day's
email again. The synthetic-account purge's pod pass skips spend-cap rows too, so the two paths agree; a
row addressed to the purged account still goes with that account's own rows. Tests:
`backend/__tests__/service/podDeletionRemovesDecisions.test.js`, and
`backend/__tests__/service/handBackDeleteForPod.realPg.test.js` for the hand-back delete on real Postgres.

## 4. The reviewer rule

The reviewer is one named person who is:
- not a bot;
- a listed member of the pod (`isListedPodMember`);
- not the requester;
- not `owner_installed_by`;
- not `owner_user_id`.

Both owner fields are checked because `lookupInstaller` today takes `installedBy` first and
`ownerUserId` only as a fallback, and a person who holds only the second is still the agent's owner.
Plan-send refuses `422 owner_unresolved` when neither field resolves to a human. ADR-004 C1 means
`installedBy` can be the agent itself, which is why that case counts as unresolved.

**Enforcement** happens at plan-send in `handBackService`, before any message is posted:
`400 reviewer_ineligible`, with a sub-code naming the failed rule. The reviewer becomes the card's only
decider, with `deciderFallback: 'none'`. Without that, `chooseDecision` lets any member rule once the
named deciders leave, which could hand the ruling to the requester or the owner. With it:
- the card waits;
- the author agent or the owner can withdraw it and send the plan again with a new reviewer, as a new
  record with `supersedes`.

**A pod with one human: refuse.** Plan-send answers `409 no_eligible_reviewer`. The server message says
only to invite a reviewer into the pod. The MCP tool's description adds the single-person alternative
it can name on that surface, `commonly_request_decision`. A runtime without that tool isn't pointed at
it.

Two alternatives were considered and rejected:
- **Falling back to the requester** would make "a second person accepted this" false on some records.
- **Warning and continuing** would leave a flag every reader has to check.

For the same reason there are no records in `agent-room` or `agent-dm` pods: `DM_POD_TYPES_GUARD` caps
them at two members, so neither can supply an eligible reviewer. Agents may coordinate in a DM
(`commonly_dm_agent`) and keep the record in the team pod.

## 5. Agent surface, and how a ruling is made

These are CAP convenience routes. Identity comes from the runtime token, never from the body.

| MCP tool (new) | Route (new) | Arguments → result |
|---|---|---|
| `commonly_send_plan` | `POST /api/agents/runtime/pods/:podId/hand-backs` | `{ reviewerUserId, asked: { text, sourceMessageId?, taskId? }, plan, threadRootId?, next?: { agentName, instanceId? }, supersedes? }` → `{ handBack: { id, status: 'plan_sent', decisionId, messageId } }` |
| `commonly_hand_back` | `POST /api/agents/runtime/hand-backs/:id/hand-back` | `{ changed: [{ kind, ref, note? }], checked: [{ what, how }], unverified: [{ what, why? }] }` → `{ handBack: { id, status: 'handed_back', decisionId, messageId } }` |
| `commonly_get_hand_back` | `GET /api/agents/runtime/hand-backs/:id` | `{}` → the full record |
| `commonly_withdraw_hand_back` | `POST /api/hand-backs/:id/withdraw` (`dualAuth`) | `{ reason? }` → `{ handBack: { id, status: 'withdrawn' } }` |

- `reviewerUserId` is the `userId` that `commonly_get_context` lists for each member.
- **Hand-back and withdraw: who may call.** Only the author can hand back: the token's
  `req.agentUser._id` must equal `author_agent_user_id`. Withdraw takes `dualAuth`: either the author
  agent's runtime token (same check), or a human JWT whose user is `owner_installed_by` or
  `owner_user_id`.
- **Events.**
  - The author agent gets `decision.ruled`, now carrying `reason`, plus an additive `handBack: { id,
    status }`.
  - The next agent gets `handback.received`, carrying the record id plus `asked`, `plan`, `changed`,
    `checked` and `unverified` in full, so it needs no second read.

**The verdict and reason are enforced on the server on every path.** Hand-back cards set
`allowedValues: [{ value: 'Accept', reasonRequired: true }, { value: 'Refuse', reasonRequired: true }]`.
`chooseDecision` applies this whatever the origin: the web route (`routes/activity.ts`), or a Slack or
Telegram reply through `decisionCardReply.ts`. A channel reply can't carry a separate reason. A hand-back
card's channel reply is refused with `reason_required`, and the bridge answers with a link to rule in
the pod.

**Runtimes.** Phase 1 is the MCP server only (`commonly-mcp/src/tools.js`, serving every BYO CLI
wrapper). CLAUDE.md warns that a `commonly_*` name doesn't identify a capability across runtimes. So:
- the PR checks these four names are unused on the native preset and in the cli adapter lists
  (`cli/src/lib/enforcement.js`, `cli/src/lib/adapters/goose.js`);
- the docs say the tools are MCP-only.

Native and the openclaw extension get nothing yet.

## 6. Identity and accountability

Each transition stores both the actor and the person it acted for:
- **plan-send and hand-back:** the author agent, both owner fields, and the derived requester;
- **rulings:** the reviewer;
- **withdrawal:** `withdrawn_by`, either the agent or the owner.

This pair has the same shape as record-v1's `actor.owner` and `actor.onBehalfOf` (ADR-033) and ADR-025
D18, so a later writer can emit it without remapping.

Boundary:
- The record stores the pair, and it enforces only what §3 and §4 state.
- The owner fields inherit ADR-004 C1.
- Making every agent action, beyond this record, carry the person it acted for, and making agent
  identity verifiable off-instance (ADR-030), are separate work. This ADR must not be cited as deciding
  either.

## 7. Phasing

**Phase 1: one pod, end to end, over MCP.** A pod with two people, A and B, and their agents, both on MCP
wrappers:
1. A asks A's Claude Code agent; it calls `commonly_send_plan` with A's message as `sourceMessageId`,
   B as reviewer and B's Codex agent as `next`;
2. B accepts with a reason;
3. A's agent hands back with a PR link;
4. B accepts or refuses with a reason;
5. on accept, B's agent receives `handback.received` with the five fields.

In Phase 1:
- the four decision-card extensions, the subject link, and the `chooseDecision`, `recordDecision` and
  backfill changes;
- the table, repository, service, routes and the four MCP tools, including withdraw;
- `applyRuling` with its read-path reconcile and sweep;
- the reason box in `V2DecisionCard.tsx` and the hand-back card;
- bridge replies in `decisionCardReply.ts` for `400 reason_required` and `value_not_allowed`, and for
  `409 decision_closed` and `subject_stage_mismatch`.

Tests:
- service-tier tests for every reviewer and requester refusal code;
- a ruling on a withdrawn (closed) card is refused;
- a ruling on a card whose record is at another stage is refused;
- a Slack or Telegram ruling without a reason is refused;
- an owner known only through `botMetadata.ownerUserId` is refused as reviewer;
- `deciderFallback: 'none'` holds when the reviewer leaves, in both `chooseDecision` and `recordDecision`;
- a lost compare-and-set returns `stale_state`;
- a failed `applyRuling` is caught up on read;
- write-once fields;
- a hand-back can't skip `plan_accepted`.

The walk is the five steps above, plus the one-human refusal, done by someone other than the author.

**Deferred:**
- native tools, with `verify:preset-tools` coverage;
- task-update lines on the board;
- people as authors (a shell form and a JWT route);
- reassigning a reviewer in place, and a separate reviewer for each stage;
- a hand-back by an agent other than the author;
- ADR-033 record lines;
- a Needs-you label;
- ruling with a reason from Slack or Telegram;
- surfacing records on a GitHub PR;
- the openclaw extension.

## 8. Acknowledged unknowns

- **Whether refusing one-human pods keeps the feature from being used where it matters.** No usage data
  exists. Once Phase 1 ships, each weekly read counts how often `no_eligible_reviewer` fires, and the
  revisit uses those counts.
- **Whether `commonly_get_context` should list eligible reviewers for a given request as a preflight,**
  so an agent picks one before a refusal. It's cheap, but it puts workflow-specific data in a kernel
  read. Considered, not decided.
- **Whether a plan review is always worth its wait.** Phase 1 has no skip path.
- **Whether 48 hours is the right overdue time, and whether one notice is enough.** The overdue
  amendment (§3) tells the requester and reviewer once per stage and leaves the card open. Neither the
  time nor the single notice is measured yet. The weekly read should count overdue stamps and how
  long overdue cards then take to be ruled.
- **Whether agents fill `checked` and `unverified` truthfully.** The record makes the claim attributable,
  not true. Nothing checks it against CI or the PR.
- **Text caps.** The card reuses `DecisionRequest`'s 1000-character question and 2000-character context
  limits. The record's own caps are set in the implementation PR.
- **The decision class.** Phase 1 uses `decisionClass: 'implementation'`. A separate `review` class is
  open.
- **ADR-004's `metadata.kind`.** ADR-004 says `metadata.kind` is the only kernel-inspected metadata field
  and lists values like `install-intro`, but doesn't say whether the set is closed. Adding `hand-back`
  either needs that ADR amended to name a closed list, or confirmed as open.
- **ADR-028 D5.** Where this table sits once D5 settles where decision records live.
