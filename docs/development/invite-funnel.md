# The second-person invite moment

`V2BringTeammate` uses the existing pod invite model and member-authorized API.
It appears for the sole human in a group pod, after a work moment by one of
that person's own agents (below), in the owned Scout workspace, or in the
ordinary empty state. A failed history read never places it. A pod with more
than one page of history (50 messages) loads with older pages still unread, so
its first moment may be out of view. There the card follows the first moment in
view, and stays on that message for the visit even when newer posts arrive or
older pages load. Direct-message pod types are excluded. Membership changes
remove the prompt when a second human joins.

## The work moment (F781)

Until F781 the card followed the agent's first answer. It now waits for one of
the person's **own** agents (the `isOwner` rows of
`GET /api/pods/:id/agent-states`) to have done something worth showing someone,
and picks the earliest of these in view:

- **file-shared**: the agent posted a file (an `[[upload:…]]` token).
- **task-done**: a task assigned to the agent is `done`. In a pod where the
  person is the one human, the thread reads
  `GET /api/v1/tasks/:podId?status=done&fields=taskId,title,status,assignee,completedAt`
  and matches the assignee against the agent's board name (its `instanceId`,
  or its `agentName` when the instance is `default`). The card goes after the
  last message posted by the time the task was finished. The thread reads
  again when a message arrives, when the pod's `task_updated` event comes and
  when the socket reconnects, so a task finished without a post still shows.
  The card waits for the first read to answer (a failed read answers with
  none, or with what an earlier read of the pod found). In a long pod it
  settles on a message only from the read that covers the thread as shown and
  every task change heard, so a task finished before a file in view is weighed
  before the card is placed there. A task finished before the first message in
  view doesn't count while older pages are unread: it belongs to history the
  card can't place it in.
- **came-back**: the person asked on a later UTC day than their first message
  in view, and their agent's next post answered it. An unprompted post on a
  later day doesn't count, and neither does a second post after an answered ask.

Kernel lines, system messages and failed runs never count, and in the owned
workspace Scout's work doesn't either, its files or its finished tasks (that
card opens a new pod with the person's own agent). The `source` labels stay as they were, for funnel
continuity; the moment kind travels as its own telemetry prop.

### What the invite carries

A file or a task becomes the invite's `highlight`, so the person following the
link sees the agent at work before they join. The client sends only
`{ kind, refId }` on `POST /api/pods/:podId/invites`; came-back has nothing to
name and sends nothing. `services/inviteHighlight.ts` checks it on create and
again on every read, against the invite's creator: the ref is in this pod, the
work is the agent's (task assignee, file uploader), and that agent is installed
in this pod by the inviter and not uninstalled. On read, the agent must also be
the one recorded at create. A ref that stops passing (deleted, reopened,
reassigned, the agent uninstalled) drops the line, and a bad highlight never
fails the invite. The create answer says what was stored (`highlight`, or
`null` when it was dropped). On `null` the card stops saying the invite names
the work, and keeps that link (in local storage, per pod and placement) to
reuse for the same work instead of making one per press. That record ends when
a link for the same work comes back with its highlight, new or found, since
the work checks out again. The pod's invite list re-checks each highlight on
the caller's own links the same way, and returns it only while it checks out;
another member's links, and links past their date, list none. So a card never
reuses a link for work that no longer checks out: it makes a new one and gets
the `null`. One list request re-checks at most five links: the caller's newest
links that name work and that a card could still reuse. A link that is used up
doesn't count, and neither does one made for another placement when the card
names its own (`?source=<placement>`, which the card always sends; an unknown
or repeated value names none). The card also sends the highlight it reuses a
link for (`?highlight=<kind>:<refId>` for the work it names, or
`?highlight=none` for a card that names none), and then only links stored with
that same highlight are re-checked, and none for `none`. So five newer links
for other work never push the card's own work link past the cap. With no
`highlight` (an older client), every such link counts, as before. A value that
isn't `none` or a known kind with a ref of 1 to 200 characters, an array or
object included, reads as no key; it is only compared in memory, never put in
a query. The list is
newest first, with the link's id breaking a tie in time, so which five are
re-checked never depends on database order. An older link lists no highlight
and is not reused for one. Every caller's own link made naming work also lists
`highlighted: true`, whether or not its work checks out now, and a card that
names no work skips those: reused as plain, such a link would name the work
again once it checked out.

Disclosure differs by reader. The anonymous `GET /api/invites/:token/preview`
returns the kind and the agent's name only, because an invite link can be
forwarded. The signed-in resolve adds the title, capped at 80 characters. A
workspace card's invite opens a new pod, so it never carries a highlight, and
a returning card reuses a link only when it names the same work, or is the
link the server made without it for that work. When the card's moment
changes, the link it found for the old work is dropped and the press state
resets. A press still under way for the old work turns the button back on
when it ends, and records nothing about the work now shown.

An impression performs only GET. A press reuses this user's usable link for the
same placement, or creates one with a seven-day expiry. Clipboard refusal keeps
and selects that link; retry never creates another token. Returning links are
shown without claiming the new browser has copied them. Dismissal is local to
the pod and placement. The just-created-pod starter also creates only on press.

The automatic card is suppressed in the viewer-owned My Workspace for Scout's
work, to avoid prompting them to share a private Scout conversation. The
group-pod and one-person empty-state placements remain available.

Placement sources are `first-agent-post`, `scout-first-session`, and `solo-pod`;
`scout-first-session` is retained for historical attribution. Legacy/menu writes
default to `pod-menu`. Source is client-provided attribution,
not an authorization claim. Inviter identity and cohort time are server-bound.

## Measurement

Admin-only `GET /api/admin/analytics/invites?days=30` returns aggregate counts,
with a one-to-90-day window. It excludes internal and bot inviters using the
shared classification policy and never returns invite tokens or person IDs.

- `created`: successful invite rows, counted by creation time and source.
- `used`: the first **new outside human** joining with that invite. Self uses,
  already-member repeats, staff and bots do not convert a team. The existing
  raw `useCount` still counts redemptions and is unchanged.
- `inviters` / `convertedInviters`: distinct outside inviters in each cohort.
- Cohort: UTC day of the inviter's immutable `onboarding.podOpenedAt`, copied at
  mint. This is the first observed opening of a pod they created, not a claim
  about an unobserved authentication session. Missing legacy marks are an
  explicit `null` cohort.

Usage measurement starts at deployment: legacy redemption counters are not
backfilled as teammate joins. Telemetry failures do not undo a successful mint
or membership join. The endpoint reports the forward-only limitation explicitly.

The inline card's request state is owned above `V2ThreadMessages`; its view can
move between collapsed, visible and hidden-prefix reply slots without cancelling
a pending press. The owner renders no wrapper DOM, and remains inert until a
work moment qualifies. Pod, viewer and placement still key its lifetime.
Settled reply views match the original source message ID, not the ruling's ID.
