# Handing an agent or a pod to another person (F659)

Status: shipped with F659. Code: `backend/services/ownershipTransferService.ts`,
`backend/routes/ownershipTransfers.ts`, `backend/repositories/ownershipTransferRepository.ts`
(the `ownership_transfers` table, migration 0042), and in the shell
`frontend/src/v2/components/V2HandOver.tsx`.

When a person leaves, or just wants someone else to look after something, the
owner offers it to another person, who becomes the owner only once they accept.
Nothing changes hands on the offer alone. Identity stays put: the agent's User
row and its memory never move or get deleted, and it stays in its pods (ADR-001
principle 8), apart from the DMs and admin channels an agent's handover takes
it out of (below), and the old owner's private memory of it, which an agent's
handover clears (below). Only who owns it changes.

## The record

One row in the Postgres table `ownership_transfers` per offer (ADR-034 D4),
with `kind` `agent` or `pod`, the person it comes from, the person it goes to,
who started it (`owner`, `admin` or `system`) and a status: `pending`,
`accepting` (the recipient said yes and it is being carried out), `accepted`,
`declined`, `cancelled` or `expired`. A partial unique index on `target_key`
(`agent:<name>:<instance>` or `pod:<id>`) allows **one open offer (pending or
accepting) per agent or pod**. An agent's key uses its canonical name, so a
legacy alias and its name can't each hold an offer. An offer lasts 7 days.
Starting an offer or reading the options ends an overdue offer for that target
first, and the list of a person's offers leaves overdue ones out.

The `ownershipTransferExpiry` job (minute 29 each hour) does four things, each
on its own, so one that fails (or one offer's write in it) holds back none of
the others:
- ends the overdue pending offers, counting only the ones that did end;
- writes the Activity row of an offer that has had none for 2 minutes, or ends
  the offer (audit reason `offer_not_shown`) if that write fails and it finds
  no row. No earlier failure is needed: an offer whose start stopped before
  its first write is ended the same way. Once the row
  is written, a failure to record that leaves the offer open: the next pass
  writes the same row again and records it. An offer whose row can't be
  written, nor its absence confirmed, stays pending; each try is recorded
  (`notice_attempted_at`), and the offers tried longest ago (or never) come
  first, so those never keep the rest from being shown. Recording the try is
  itself best effort: an offer whose record of the try fails keeps its place,
  so 100 offers whose record, row and look all keep failing can still be
  taken ahead of later ones. An offer past its date is never shown here, even
  when its expiry failed this pass: it stays pending for the next pass to end;
- carries on an accept that stopped partway (below), the ones tried longest
  ago first, so a few that keep failing never hold back the rest;
- closes the Activity row of an offer that has ended, when closing it failed
  at the time. It reads every open row, a page of 500 at a time in id order,
  so rows that stay open never hide an ended offer's row behind them. A row
  whose record can't be read stays up, since the offer may still stand.

The offer's date is checked again inside the accept's claim. The claim
locks the row first (`SELECT ... FOR UPDATE`), and only then reads the
deadline, against the database's own clock (`clock_timestamp()`), not the
time the app read. So a claim that waited, whether before its query reached
the database or behind another transaction's lock on the row, can't take an
offer that ended while it waited. That includes a lock that changed nothing,
after which Postgres re-checks nothing in a single `UPDATE`. An
Accept that read the offer as open just before it ran out answers
`transfer_closed` and moves nothing. A claim that misses an offer still
`pending` means its date has passed on the database's clock, whatever the
app's says, so that Accept expires it there, on that clock, before it answers.

The recipient sees the offer as a Needs-you row on Activity
(`AttentionItem.source.type = 'ownership_transfer'`, kind `approval`) and
answers it with Accept or Decline. The owner sees the offer waiting on the
agent's settings page or in the pod inspector, and can take it back. An offer
the owner didn't start (an admin's, for an owner who left every pod or is gone,
or the system's, for a leaving creator's pod) comes back to that owner with
`to: null`: who could receive it depends on pods they're no longer in, so the
name would say who is in them. An agent's panel then says it's waiting for
someone. A pod's panel can't: a creator who left the pod can't open it, and
its options answer `not_member`. That offer is only in the creator's own list
of handovers (`GET /api/ownership-transfers`, as `outgoing`), where Take it
back still works through the API. An
instance admin can also end any pending offer, including one an owner started,
for example one aimed at the wrong person. Every start, accept, decline, cancel
and expiry tries to write an `ownership.transfer.*` audit row. Its detail
holds the offer's `kind`, who started it (`starter`), the ids of the people,
agent and pod, and, as the step has them, a refusal `reason`, counts and
true-or-false results (for example `bindingReleased`); no names or content.
The write is best effort: one that fails is logged, and the step
it records still stands, so the audit trail can miss a row.

If the Needs-you row can't be written after the record is created, the record
ends (`cancelled`, audit reason `offer_failed`) and the start fails, so an
offer nobody can see never holds the agent or pod for a week. The cancel audit
is written only when the record did end. If ending it fails too, the job above
finds the record with no row and finishes the job.

The Needs-you row is checked against the record once written: a cancel that
lands while the row is being written finds no row to close, so the writer
reads the record back and closes the row if the offer has ended. If its
date has passed (before the write or during it), the writer expires it, only
while it is still pending, and the expiry closes the row. An Accept that
claimed it between that read and now (the read came before its date) keeps it,
and its row, for the retry, and the writer reads it again. A read that fails
leaves the row up. A row closes as acted on
(`resolvedBy: 'actioned'`) only when the recipient answered the offer,
accepting or declining it; a cancelled or expired offer's row just closes. An Accept, Decline or Cancel that finds the offer
has ended, whether on its first read or on a second look after its own write
missed, tries again to close its row as it answers `transfer_closed`, so a row
left up when closing it failed doesn't stay actionable once a close lands. If
that close fails too, the answer is still `transfer_closed` and the row stays
open: the queue lists it, and a reload shows its actions again, until a later
close lands. A second look that finds the offer still being accepted answers
`accept_in_progress` and leaves the row and its actions up.

Every expiry is written against the database's clock, the clock an Accept's
claim reads: the hourly job, Activity's read-back, a new offer's cleanup of an
old one, and a Decline, Cancel or Accept that reads the offer as past its date.
Each ends the offer only while it is pending and only once that clock has
passed its date, so an app clock running ahead never ends an offer an Accept
could still claim. When the database's clock still holds the offer open, a
Decline or Cancel goes ahead as for an open offer and an Accept goes on to its
claim; the hourly job leaves the offer for a later pass. A Decline, Cancel or
Accept whose expiry lost to an Accept's claim answers `accept_in_progress`; the
hourly job leaves that offer to the Accept carrying it out. The row stays on Activity while the offer stands, even
if the recipient has since left the pod it was shown in; Accept says why if
that now refuses it. It also stays when that pod is deleted: a pod's delete
leaves every handover row (an agent's offer is shown in one of its pods but
doesn't need it), and tries to end that pod's own pending offer (audit reason
`pod_deleted`) and close its row. Both are best effort: a failure is logged and
the delete still succeeds. An offer that stays open is refused at Accept (the
pod is gone) and ends at its date; a row whose close failed is closed by the
hourly job once the offer has ended. An offer of a pod deleted before the
offer was recorded (its delete found no offer to end) is refused before its
row is written, with 404 `pod_not_found`, and ends as an offer that failed to
show.

On the row, a refusal that ended the offer turns Accept and Decline off and
keeps its line until the next read drops the row. A handover still being
finished, a busy agent or pod, a rate limit, a server error (an accept that
stopped partway answers 500 and stays `accepting`) or a failure with no
answer leaves both on, so the next Accept carries it on. A row whose pod this
person can no longer open (`podUnavailable` on the queue item) has no Open
pod.

Only a person's own session can use these routes. `auth` lets an agent through
when it holds a user token (`req.botCaller`), and agents create pods and
install other agents, so they can own both; the routes refuse them with
`agent_caller_refused`. The routes share a per-session rate limit (30 a
minute).

## Who can start one

| | Agent | Pod |
|---|---|---|
| Owner | `botMetadata.ownerUserId`, else the one person who installed it in a pod | `Pod.createdBy` |
| Owner may start | while they're in every pod the agent is installed in, DMs aside (`owner_not_in_every_pod`) | always, except a DM pod or an agent's admin channel (`pod_not_transferable`) |
| Admin may start | only when the owner is gone (deleted, or their deletion is final) or in none of the agent's pods | only when the creator is gone or no longer a member |
| Recipient must be | a live person in **every** non-DM pod the agent is installed in | a live member of the pod |

A live person is one who isn't deleted, hasn't asked for deletion and isn't
suspended. A suspended person is never a candidate, can't be offered
anything, and is passed over when a deleted person's pods are offered.
Every accept run asks again before anything moves: a run the next Accept or
the hourly job carries on has no fresh request from the recipient behind it,
so a recipient suspended or set to be deleted since ends the handover
(`recipient_not_eligible`). A run that finds the agent or pod already moved
finishes the steps after the move.

Gone means the account is deleted, or its deletion is final: the request's
own marker (`accountDeletionRequestedAt`) and the cleanup receipt
(`AccountDeletion`) both (`personGone`). The key routes below read a close
rule (`goneInstallers`): no User row, or a receipt, without reading the
marker, since a receipt is written only once a deletion can't be called off.
The marker alone isn't enough, because a deletion whose billing step fails takes it back
with the account intact; while only the marker is set, an admin can start an
offer only for an owner in none of the agent's pods (or a creator no longer in
the pod). While the marker is set, `auth` refuses the owner's own requests
with `ACCOUNT_DELETING`, these routes included, so the owner can't see or take
back an admin's offer until the marker is released. The recipient can accept
before then.

The agent rules refuse with `another_installer` when someone other than the
owner installed it in a pod (multi-installer agents are out of scope for v1;
at accept, a pod row the recipient added after the offer counts too),
`agent_in_no_pod`, `owner_not_in_every_pod`, `recipient_not_in_every_pod` (with
a `pods` count), `recipient_not_eligible`, `transfer_pending` and `not_owner`.

Why every pod: the new owner's runtime reads every pod the agent is in, so the
recipient must be in each of them when they take it. It is a check at the
moment of the handover, not a rule kept afterwards. Leaving a pod doesn't take
the leaver's agents out of it, so any owner, the new one included, can later
leave a pod their agent stays in. A recipient who leaves a pod while their
accept is running ends up where leaving a moment after it would put them.

The candidate list is the people in every one of those pods, so the owner
must be able to see each of them (`DMService.canViewPod`). An owner who has
left one, of an agent nobody else installed, gets no candidates
(`blocked: 'owner_not_in_every_pod'`), and an offer from them is refused with
the same code: the list, and the answer to an offer, would otherwise say who
is in a pod they left. When someone else installed it too, `another_installer`
comes first, for the list and for an offer, even if the owner has also left a
pod. The candidate list is empty either way. The agent's runtime may still
read that pod, but a person's view shouldn't widen through it. Such an agent
changes hands once the owner is back in that pod or the agent is out of it, or
through an admin when the owner is in none of its pods. A pod's candidate list
is its members, so only someone who can see the pod gets it: a creator who has
left the pod is refused with `not_member`.

These refusals are for owners who aren't instance admins. `DMService.canViewPod`
lets an instance admin see a pod they've left, so an admin who owns the agent
or the pod still gets its candidates after leaving, and can start the agent's
offer.

An instance admin who isn't the owner reads an agent's options under the same
rule that lets them start it (`ownerAwayFrom`: the owner is gone, or the agent
is in at least one pod and the owner is in none of them); anyone else, an admin
while the owner is still in one, and an admin for an agent in no pod whose owner
is still here, gets `not_owner`. The owner's every-pod check always passes for an
admin, who can view every pod, at their start and here, and the answer carries
`asAdmin: true`, which the settings page shows as Reassign its owner, in wording
about the owner rather than "you" (F788).

## What accepting does

**An agent.** In this order:
1. The offer is claimed (`pending` to `accepting`), so a second Accept is
   refused (`accept_in_progress` while a run holds it). An accepting record
   still holds the agent, so no second handover of it starts until this one is
   done. Each claim names the run that holds it (`accept_lease`); only that run
   finishes, cancels or lets go of the record. Each claim, and each takeover
   of a stalled one, also takes a generation from one Postgres sequence
   (`accept_generation`). Before its checks the run stamps that generation on
   the agent (`User.ownershipFence`, hidden), only ever raising it. The move
   itself and the binding release are compare-and-sets on that stamp, and
   every other step checks it before it writes. So a run that stalls before
   the move is stopped by the next one's stamp, even when it stalls between
   its last check and the write; for the other steps the check narrows the
   race (see "Not covered in v1"). The run reads the agent's owner, rows
   and pods only after its stamp lands: a run it took over has then either
   moved the agent already, and this one finishes the handover, or moves
   nothing. (A run that read first could refuse on the old owner, and cancel,
   after the earlier run had moved the agent.) If it has also lost the record, it
   answers with what the record says now, as in step 7; otherwise it lets go
   and answers `409 agent_busy`, and the next Accept or the hourly job carries
   the handover on.
2. The checks run again: the owner is still the one who offered it, nobody
   else installed it (the recipient included: their own row would lose its
   keys below), and the recipient is in every pod it's in. A refusal here
   cancels the offer, and nothing has moved.
3. The old owner's access ends, before the owner moves. Before each of these
   steps the run checks that it still holds the record and that the agent is
   still the old owner's. A run that outlived its lease stops
   (`accept_in_progress`) instead of undoing what the recipient set up after
   another run moved the agent; one that finds the agent already the
   recipient's skips to step 5.
   - The computer binding is cleared first (`machineId`, `requestedMachineId`,
     `removedMachine`, `lastTurn`), on the old owner only. The daemon's token
     mint refuses an agent that isn't bound to the asking computer, so the old
     owner's daemon can't mint a new token after the revoke. The browser's key
     routes check who installed the agent instead, which still says the old
     owner until step 5; step 6 covers those. An agent that ran on the old
     owner's computer is offline until the new owner connects it from theirs.
     A native or hosted agent keeps running in-process.
   - The identity's keys are read (every runtime credential and the agent's
     user token), the run checks again that it holds the record and the agent
     is still the old owner's, and exactly the keys it read are revoked. A key
     made after the read is never among them, however long the revoke waits
     after the check. Its live connections drop only while the agent is still
     the old owner's and this run's.
   - The old owner's connector grants to it end (`RoomGrant` reason
     `ownership_transferred`).
   - The runtime endpoint and keys on every non-DM row are cleared:
     `config.runtime.webhookUrl`, `webhookSecret`, `authProfiles` and
     `skillEnv`. Webhook delivery only checks for an active row with a
     `webhookUrl`, so without this the old owner's endpoint would keep
     receiving pod events, and the new owner, as installer, would be shown its
     URL. The same write moves each row's ownership fence
     (`AgentInstallation.ownershipFence`), and a settings save (the
     agent-config route) lands only on a row with the installer and fence it
     read. So a save that read a row before this write can't put the old
     endpoint back: it answers 409 `installation_changed`, and the new
     installer's edits, which read the row after, go through. A save by the
     old owner that reads the row after this write, while they are still its
     installer, lands; step 5 clears the same settings again. That route's
     undo writes (the take-back after a refused key check, and putting a
     resumed row back) land only on a row still as that request left it
     (installer, fence and install generation), so a handover or a reinstall
     since stands. The save itself matches the install generation it read
     too, so an uninstall and reinstall since, even by the same installer,
     answers 409 `installation_changed` rather than landing on the new row.
     The agent's profiles (instructions, persona, policies) are another
     collection, which the save's filter doesn't reach. The route reads each
     profile's write time (`updatedAt`) before its installer check, and
     writes a profile only while that time is unchanged, matching the exact
     value read (or the one its own earlier write left), so replicas' clocks
     don't matter, and only while no handover has the profile marked. Step 5
     marks every profile before it rewrites who installed the rows and clears
     the mark after, and each of those writes moves the profile's time. So a
     request by the old owner that passed the installer check before that
     rewrite writes no profile after it, whenever it read: one that read
     before the mark misses on the time, one that read while it was marked
     misses on the mark and then on the time the clear moved, and one that
     reads after the clear fails the installer check. This holds whether or
     not the new owner has saved since. The mark keys cover every name the
     agent has had (`identityNames`), so a profile kept under an older name
     is marked too.
     Before it writes anything (the rename, the rows, any profile), a
     request that writes profiles also checks that every profile it can
     write (its writable pods', and the identity's DMs' when it renames,
     pauses or resumes the agent) still has the time it read and isn't
     marked, and answers 409 `installation_changed` if not. Another
     installer's pod never holds it up, and neither does a pod whose row
     stays paused because its installer is gone when the request only
     resumes the agent: that pod's profile is written only when the request
     writes more than the status. A profile still born-locked because
     its install couldn't take the agent's marks takes them at the start of
     the request, with the same settle; if that settle fails, the lock stays
     and the check refuses.
     The rename writes only the label on the agent's User row, and only
     while its owner and ownership fence are the ones the request read with
     the profiles' times, before its installer check. So a rename by the
     last owner can't land after a handover finished, whether that was
     before or after the rename's own read, and can't put back the last
     owner or their computer's binding (409 `installation_changed`). The
     card's sentence, which is also on the agent's User row, is fenced the
     same way, read as its write finds the agent, so a handover that
     finished in between keeps the new owner's sentence. That write comes
     after the rows and the DM profiles, so its 409 leaves those saved and
     the pods' profiles as they were, as a profile found changed does
     (below). The
     same goes for a pod: a creator's change of its parent lands only while
     they still created it (409 `pod_changed`). So the new owner, who passes the
     installer check once the rewrite has landed, is refused while the mark
     is still on, with nothing saved, and the same save goes through once
     the handover clears it. A request that still finds a profile changed at
     its profile writes (a handover or another save landed after that check)
     stops there and answers 409 `installation_changed`, with its rows
     already saved; the profiles it wrote before that stay, having been
     written while their time still held. Two saves by the same owner at
     once can meet this: the later one, if its check ran before the other's
     profile write, has already saved its rows when it finds that profile
     changed, and until saved again the rows hold its values and that
     profile the other's. Saving again finishes it, since a new request
     reads the profiles' current times. Before its main profile writes
     (after the DM relabel and DM status writes, which come first), the
     route also checks that every row it saved still has the installer,
     fence and generation it saved.
     A save that fails partway, or that finds once saved that the agent has
     a key, puts back the rows it moved into running in process
     (`takeBackInstallation`). Each field, and each config key, goes back
     only while it still holds what this save wrote, so another save's
     edits since then stand. The undo writes only the fields it changes, each
     only while it still holds the value it just read, so an edit landing
     between that read and the write stands too, whatever its timestamp. The exception is what decides whether the row
     runs in process (its runtime, its hosted engine and its status): if
     what's left would still run in process when the row didn't before,
     those go back regardless. A row runs in process here as the key routes
     count it, at any status but uninstalled, so a paused row goes back too.
   - The agent's DMs. Every DM row loses the old owner's endpoint and keys too.
     The rooms the recipient is in carry on: they hold the recipient's own
     conversation. Every other DM ends: the old owner's room, anyone else's,
     and the agent's `agent-dm` pairs. Those conversations were had with the
     old owner's agent. The row is uninstalled, not paused, because resuming
     the agent resumes its paused DM rows (`setIdentityDmRowsStatus`). A left
     room is closed, so it drops out of its person's lists, and a left pair
     loses its key. Then the agent leaves each of those pods. A room is found
     by its members (`getOrCreateAgentRoom`) and a pair by its key
     (`getOrCreateAgentDmRoom`), so a room still holding the agent would be
     handed back by Talk to or `commonly_open_dm` and never answer; a hosted
     one would reopen with its old history. Without the agent, the next Talk
     to opens a fresh room, and a mention can't join it back (the auto-join
     refuses a personal pod the agent isn't in). Nothing is deleted. The pods
     come from membership, not rows, so a DM whose row was already uninstalled
     is left too. Each one is closed or loses its key as or before the agent
     leaves it, so a run that fails partway finds what is left by membership.
     The Postgres mirror drops the agent first (`PGPod.removeMember`), and a
     delete there that fails fails the step before Mongo drops it, so the
     retry finds the same pods and deletes again. The admin channels below
     leave the same way.
   - The agent leaves every `agent-admin` channel it's in. Runtime auth lets it
     read any such pod it's a member of, and the "Admin: <agent>" channel is
     found by name and the agent's membership, so it would otherwise merge the
     new owner into the old owner's channel. The old channel stays with its
     people as history, and the next one is made fresh.
   The DMs and admin channels end here, not after the move, so at no point is
   the agent already the recipient's while it can still read the old owner's
   conversations.
4. The owner moves with a compare-and-set on `botMetadata.ownerUserId`, which
   clears the binding again in case the old owner bound a computer meanwhile.
   If the owner changed since the offer, it is cancelled, unless another run
   of this accept already moved it to the recipient; then this run carries on.
5. The old owner's rows that are still installed get `installedBy` set to the
   new owner: the pod rows, and the DMs that carry on (a hosted room names the
   agent's owner). A hosted agent's turns and caps then count against the new
   owner. The rewrite matches a row only while it still names the old owner as
   its installer, isn't uninstalled, and carries no later run's fence, so a
   late run never hands back a row that another owner or handover has taken
   since. It checks those fields, not the whole row. The same write clears the runtime endpoint and keys again (step 3's list): until it
   lands, the old owner is still the installer and can save settings, so
   anything there can only be theirs. That also covers a rerun, which skips
   step 3. A row the new owner has edited since no longer names the old owner,
   so it's left as it is. Around the rewrite, on every run, every profile of
   the agent is marked and then cleared (step 3's profile note). Before the
   rewrite each gets `handoverMarkedThrough` set to the run's generation,
   and after it `handoverClearedThrough`; neither is ever lowered, and both
   writes give the profile a new write time (the database's clock, never
   below the stored time). A profile counts as marked while it is marked
   through a later run than it is cleared through. Two numbers rather than
   one flag: a run that marks after a later run already cleared (it stalled
   past its last check) leaves nothing marked. The run checks that it still
   holds the agent after marking, so such a run stops there.
   This fails closed. A run that stops between the mark and the clear
   leaves every profile refused, the new owner's edits included (409
   `installation_changed`), until a rerun of the accept (a second Accept, or
   the hourly pass) marks and clears through its own generation. Retiring
   the agent also clears through the retirement's generation, so a handover
   that a retirement stopped doesn't leave the profiles refused for good. A
   retirement runs only once the owner on record is gone. Only the settings
   route checks the mark; the other profile writes (install's upsert, the
   heartbeat template, the stats counters) are not owner edits, ignore it,
   and are never refused by it.
   A profile install makes after a run marked the others would miss that
   mark, and if it were the agent's only profile, the old owner's save could
   still write it after the rewrite. So the agent's own record carries the
   two numbers too: it is marked before its profiles and cleared after them.
   A profile install creates is born locked (`handoverBirthLock`), and the
   settings route writes no locked profile. Right after its upsert, install
   settles it (`settleNewAgentProfiles`): it takes the agent's two numbers as
   they stand then, never lowering its own, and drops the lock. So a profile
   made after a run's mark settles marked through that run, and the run's
   clear unmarks it. Each clear (a handover's or a retirement's) settles any
   profile still locked as well, so an install that stopped before settling
   leaves its profile refused only until the next clear.
   A settle takes only the profiles it found locked before it read the
   agent's numbers. A stale run's clear can otherwise read numbers from
   before a newer run's mark and settle a profile made after that read.
   Every profile a settle takes existed when it read the agent, so a run
   whose agent mark came later marks that profile itself. The Commonly Bot
   a pod gets (at pod creation, or in a curated pod) is locked and settled
   the same way: the pod's creator installs it, so a person can own it and
   hand it over.
6. The keys the old owner made during the handover end, on every run that
   still holds the record. Until step 5, the old owner still passes the key
   routes' installer check, so they can make a key after the revoke in step 3.
   Every runtime credential the old owner holds for the agent is revoked; a
   credential names who made it, so the new owner's stay. The agent's user
   token records who it was made for (`apiTokenIssuedBy`, written with the
   token). The step reads the old owner's runtime credentials, the token's
   digest and that field first, then checks that the run still holds the
   record, and revokes only what it read: the digest only when the token
   isn't the new owner's. A run that stalls after its check can't end a key
   the old owner made later, once the agent was theirs again. A token from before that field ends
   whoever made it. A run that outlived its lease stops with
   `accept_in_progress` at the check. One that read the digest before another
   run finished, and stalls after its check, can end only the token stored
   then, never one the new owner made after the handover ended.
   A key whose check ran before step 5 and whose write lands
   after this step is taken back by its issuer: `issueRuntimeTokenForAgent`
   and `issueUserTokenForInstallation` read the caller's rule again once the
   key is stored (`stillAuthorized`) and refuse with `mint_authority_lost`,
   taking back only the token that request stored. A rotation or scope
   rewrite reads the rule once more before it writes anything (the daemon's
   rotation just before it revokes), and a scope rewrite names the token it
   read and puts the scopes back if the caller is refused once it has
   written. A forced user-token rotation reads the stored digest before that
   look and replaces only that token, so a token stored since (the new
   owner's) stays and the request answers `409 token_changed`. A rotation
   ends the token it read in the same write that stores the new one, so a
   rotation whose look after that write can't be answered ends both: the
   caller asked for the old token to end, and keeping it alive on a check that
   didn't answer would keep a key they meant to retire. The request fails, and
   a retry mints a fresh token. One exception: when the first of those looks
   (whether the agent now runs in process) itself fails, the request fails
   before that clean-up and the new token stays stored. Its plaintext was
   never returned, so nobody holds it, but a retry without `force` finds a
   token stored and mints none; a forced rotation replaces it. A scope rewrite whose token is revoked before
   it reads the row answers `409 token_changed` too, and a retry mints. Scope rewrites
   run one at a time per token: each leaves a marker
   (`User.apiTokenScopesPending`, hidden) naming its revision, its token and
   the scopes it replaced, with a hold of 30 seconds (its `until`). Another
   rewrite while the hold lasts answers `409 token_changed` and writes
   nothing. Once the hold has passed, the marker may still be stored, and the
   next rewrite takes it over. A rewrite that settles removes its marker and
   moves the token's scope revision on, so a rewrite that read the token
   before that settle can't write after it. A put-back
   restores the scopes from before its own rewrite, never ones another
   request wrote. A rewrite isn't in force until it settles: while its
   marker stands for the stored token, `auth` gives the token the scopes from
   before the rewrite (`effectiveApiTokenScopes`). So a widening rewrite
   refused after its write, or whose request stopped, never lets the token do
   more, even for a moment. A rewrite whose request stopped before it settled
   frees the token for the next rewrite once its marker runs out (30
   seconds). The token keeps its earlier scopes past that, until the next
   rewrite settles or the token rotates, and the next rewrite's put-back
   restores what that stopped one replaced. A stopped rewrite that resumes
   after that takeover finds its marker gone, and answers `409
   token_changed` instead of reporting scopes that aren't the token's. A
   rotation drops the marker with the old token, so a rewrite under way
   across a rotation answers the same. The token's metadata (the user-token GET) reports the same
   scopes `auth` enforces, so an edit that never settled doesn't show as in
   force. That narrows the race; it doesn't close it (see "Not covered in v1"). The
   daemon, browser key, user-token, provision and hosted routes pass their
   rule. A global admin's provision passes none, so it skips the second look,
   as reprovision-all does.
7. The record moves to `accepted`, and the Activity row closes. Only the run
   that holds the record writes this. A run that lost its lease answers with
   what the record says now: `accepted` (another run finished it, and wrote
   the one audit row) as a success, `accept_in_progress` while another run is
   still on it, and `transfer_closed` if it ended.

Any other failure leaves the record `accepting`. If this run still holds the
record, it lets go of it and writes an `ownership.transfer.accept_incomplete`
audit row; a run that outlived its lease does neither, leaves both to the
run that took over, and answers with what the record says now, as in step 7.
The recipient's Activity row stays, so their next
Accept carries it on, and so does the hourly job otherwise. A run holds the
record for at most 2 minutes before another may take it over. While a record is
accepting, Decline and Take it back answer `accept_in_progress`: the recipient
has said yes. That includes one that read the offer as pending just before an
Accept claimed it: it answers `accept_in_progress`, not `transfer_closed`, so
the row keeps its actions while that Accept can still fail partway. If that
second look fails, it answers a server error, which the row can try again. Every step can run again. Once the owner has moved, steps 2 to 4
are skipped, so a rerun never cuts off a computer the new owner has connected
since, or ends a DM or admin channel they've opened. Step 6 runs again; it leaves
a user token the new owner made between runs, since that token names them. A failure before step 4 leaves the agent with its old owner, with part
of their access already ended (their DMs with it included): if the handover is
then cancelled, they reconnect it. Because the accepting record holds the
agent, a second handover can't start in between and end a room the first
recipient keeps.

**A pod.** The same claim, then one compare-and-set: `createdBy` moves from the
old owner to the recipient, but only while the recipient is still a member,
and only while the pod carries this run's generation (`Pod.ownershipFence`,
stamped first, as for an agent). The Postgres mirror follows
(`mirrorPodOwnerChanged`) in the same order: it writes `pods.owner_generation`
with the creator and never overwrites a later one, so a slow write from an
earlier handover can't put back a creator a later handover wrote. The mirror
repair job writes a creator it repairs with the pod's Mongo fence as its
generation (never lowering the row's), so a slow write from an earlier
handover can't replace a repaired creator either; and before it puts back a
member row the mirror lacks, it reads Mongo's members again and skips anyone
gone, so a member who left since its snapshot (the agents a handover takes out
of DMs included) is put back only if they leave between that re-read and the
add. The re-read narrows that window; it doesn't close it. The old owner stays a member and can leave. A pod already the
recipient's (a rerun) only mirrors. A mirror write that fails where Postgres
is configured leaves the record accepting, so the next Accept or the hourly
job, finding the pod already the recipient's, writes it again; only a written
mirror, or one that already holds a later generation, lets the record close. When the move misses and the read after it
finds the reason gone (a delete's stamp that went as that delete let go, with
the pod still the old owner's and the recipient still in it), the move is
tried again, up to 3 times; past that the run lets go and answers `409
pod_busy` (a pod's run answers this wherever an agent's answers
`agent_busy`), and the record stays accepting for the next Accept or the
hourly job.

Three pod writes that depend on who the creator is meet a handover this way:

- **Leaving and removing a member.** Each saves only while the creator is still
  the one it checked, so an accept that lands between the check and the save
  makes it answer 409 (`creator_cannot_leave` or `pod_changed`), and the new
  creator stays in their pod. A leave that saves first makes the accept refuse
  with `recipient_not_eligible`.
- **Deleting the pod.** The delete claims the pod (`Pod.deletingAt`) before
  anything goes, with a compare-and-set on the creator it checked (an admin's
  delete skips that part, here and at the end), and only when no other claim
  is live. A handover that landed first makes the claim
  fail with 409 `pod_changed`, or `pod_being_deleted` if the new creator's own
  delete has claimed the pod by the time the miss is read back; either way
  nothing is deleted; a second delete while
  a claim is live answers 409 `pod_being_deleted` and leaves that claim as it
  is. A claim that missed on another delete's claim that let go before the
  read after the miss (the creator unchanged) is tried again, up to 3 times,
  and answers `pod_being_deleted` past that, never `pod_changed`. The delete renews its claim every 75 seconds while its cascade runs, so
  a slow cascade keeps it. A claim not renewed for 10 minutes is from a delete
  that stopped or stalled, and another delete can take it over.
  - **The pod can't move while any delete's stamp is on it.** The accept
    refuses with `pod_being_deleted` while `Pod.deletingAt` is set, in force
    or not, and that refusal ends the handover as any refusal does. A stamp
    goes in only two ways: with the pod, or when the delete that wrote it lets
    go, which it does only once its cascade has stopped. A delete that takes
    over a stalled one's stamp puts that stamp back when it lets go, since the
    stalled one may still be writing. A delete that stopped without letting go
    (its process ended) keeps the pod from being handed over until a delete
    of it finishes, and so does a stamp a failed takeover put back after its
    writer had stopped: offers of that pod can still be made, and each is
    refused at Accept. So no write of a pod delete (`DELETE /api/pods/:id`)
    ever lands on a pod after it changed hands. The cascades that account
    deletion and the synthetic-account purge run don't stamp: the first
    removes only pods no other person is in, and the second only synthetic
    accounts' pods.
  - **Before its first write, before each pass and on its last write, the
    cascade checks two things:** the pod's creator is still the one the delete
    checked (an admin's delete skips this), and its own claim is still in
    force with at least half its hold left. A renewal renews only a claim
    still in force, so one that ran out stays out. If a check fails, the
    delete stops before its next write, lets go, and answers with what the
    pod is now: 409 `pod_changed` when it has a new creator, 200 when another
    delete has since removed it, and otherwise 409 `pod_delete_interrupted`
    (its renewals kept failing), which a second delete finishes.
  - **The pod's Postgres row goes in a transaction** that commits only once
    Mongo no longer has the pod, and rolls back when the guarded delete is
    refused and the pod is still there. So a delete stopped at its last write
    keeps the mirror row and its members with the pod that stays, and a
    caller that removed the Mongo pod itself first (closing a solo pod during
    account deletion) still has its mirror row removed. A Mongo delete that
    errors may still have landed (its answer lost on the way back), so Mongo
    is asked: a pod it no longer has loses its mirror row on its own, and one
    still there, or one it can't answer for, keeps it and the error goes on.
    When the commit fails, or Mongo's answer was lost, the row is deleted on its own.
    If that fails too, account deletion's solo-pod sweep is told, so it keeps the
    pod for its next run; any other delete logs it.
  - **What a stopped delete had already done stays done:** the pod's agent
    installs uninstalled and their tokens revoked, the agents' hosted-pod and
    DM rows retired, its child pods unlinked, and the rows its passes so far
    removed. The pod was still the deleter's when each of those landed.
  - **Each claim has its own id** (`Pod.deleteClaimId`), written with its
    stamp. A delete finds its claim by that id, never by the stamp's time,
    which two deletes can share to the millisecond. So a delete never renews,
    checks or lets go of a claim another delete took over, and a renewal whose
    answer was lost doesn't matter: whatever time it wrote, the claim is still
    the delete's own.
  - **A takeover lists the claim it displaced** (`Pod.displacedDeleteClaims`,
    hidden, oldest first) in the same write that stamps its own. A delete
    that lets go after another took the pod over from it records that it
    has (`Pod.releasedDeleteClaimIds`, hidden). The delete holding the pod
    when it lets go puts back the newest listed claim whose delete hasn't
    let go, stamp and id, and keeps the older ones still waiting listed
    under it. So the pod stays stamped while any delete that held it may
    still be writing, however many takeovers came between: with A, then B
    taking over, then C, and B letting go while C holds the pod, C's release
    puts A's stamp back. A stamp put back carries its own id again, so the
    delete that wrote it can still let go of it. The release that leaves
    no listed claim waiting clears the stamp and both lists. A claim with
    no id (written before claims had one) can't let go itself, so it always
    goes back on.
  - **The transaction's client goes back to the pool** before the Postgres
    row is deleted again after a failed commit, so that retry can run with
    one client in the pool.
  - **An accept whose move had already landed** (a rerun after a run stopped
    partway) finishes, even with a delete stamp on the pod, rather than
    cancelling: the pod was already the recipient's.

  The delete route takes the same rate limits as the pod's other lifecycle
  writes.

## Account deletion

When a person deletes their account, each pod they created (not a DM or an
admin channel) is offered,
as `system`, to the earliest-joined person still in it (`Pod.members` order
is join order). That person must accept. Someone who declined that pod's offer
is passed over, so the next round offers it to the next person; a failed offer
(`offer_failed`) is not a decline, and that person is offered it again. A pod
with nobody left to offer it to waits for an instance admin. Running it again
leaves an open offer alone. A pod whose offer state can't be read gets no
offer that round, and the person's other pods still get theirs.
The account-deletion sweep makes the offers in a pass of its own, once every
receipt in the round has had its cleanup steps, so a slow or failing offer
holds back no cleanup, this person's or anyone else's, and the deletion
request itself never waits on it. It offers nothing while the person is still
a member of a pod that isn't a DM (the membership pull failed or hasn't run);
a later round offers once it has. The pass gets 30 seconds a round, for all
the round's receipts together, and the receipts it doesn't reach are offered
on a later round. The membership check and the offers share that deadline,
and no offer starts once it has passed: the round stops on the same timer
that ends the wait for a stalled offer, not on a second reading of the clock.
The offers go in their own order, least recently tried first, and each
receipt is stamped as its offers start (`AccountDeletion.podOffersTriedAt`),
so an offer that keeps using the whole 30 seconds never holds back the
receipts after it for more than a round. If reading that order fails, the
round offers in cleanup order. If one receipt's stamp fails, that is logged
and the round keeps its order; the receipt keeps its older stamp. So the
guarantee holds only while stamps can be written: a receipt whose stamp
keeps failing and whose offer keeps using the whole bound stays first, and
the receipts after it wait for as long as that lasts. The order read,
the sweep's lease renewal before each receipt, and each stamp are bounded by
the round's 30 seconds too, and no stamp or offer starts once they have run
out. A membership check that answers after the deadline starts no offer.
Running out stops the round's wait, not the work: an offer still under way can
be made after the round moved on, and the next round leaves that open offer
alone. A failure (the membership check, or one pod's offer) is logged and
never fails the deletion. One partway through a person's pods can leave their
later pods without an offer that round; a later round offers them.

An instance admin can also retire an agent whose owner is gone
(`POST /api/ownership-transfers/retire-agent`): the computer binding is
released and every runtime credential revoked, while its identity, memory,
memberships and history stay, so it can still change hands later. With no
owner on record, every person who installed it must be gone; otherwise it is
refused with `owner_unknown`, so a shared identity's other copies keep their
credentials.

While a retirement's hold stands, no accept of the same agent runs beside it.
The hold doesn't stop the two from interleaving once it runs out: a retirement
that stalls past it can be overtaken by an accept that finishes first, and
then revokes only the keys it read, so the new owner's keys stay. The retirement
takes a generation from the accepts' sequence and, in one compare-and-set on
the owner it read, stamps it on the agent with a hold (`User.retiringUntil`,
hidden) of the accept lease's 2 minutes. Its generation is above every accept
run already under way, so it usually wins: such a run finds the stamp at its
next look, lets go of the record and answers `409 agent_busy`. Only an accept
run that took its generation after the retirement did refuses it, with
`accept_in_progress` while the owner is unchanged and `owner_changed` once it
has moved. An accept that starts while the hold stands doesn't stamp the
agent either: it lets go and answers `agent_busy`, and carries on once the
retirement is done. The retirement checks
that its hold still stands after it reads the agent's keys and before it
revokes them (`retire_interrupted` otherwise), then revokes exactly the keys it
read: a retirement that stalls past its hold never ends a key a new owner made
after the read. It drops the agent's live connections only while the agent is
still its own, and lifts the hold when it ends.

## Not covered in v1

- An agent installed by more than one person can't change hands.
- The marketplace publisher stays with the listing's author; a handover never
  touches a listing. A self-serve agent's private registry entry keeps the
  person who made it as publisher too, so install accepts that agent's new
  owner on its own User row instead: the owner of that exact name and
  instance, not of another instance under the name. To that owner, a row
  the last owner uninstalled before the handover (it still names them) is
  history and doesn't refuse the install; a live row someone else installed
  still does.
- Installation rows that account deletion already paused stay paused after a
  handover; the new owner reinstalls in those pods.
- The old owner's private memory is cleared before the owner moves, so a
  native turn already in flight in the old owner's DM can still write an owner
  note between the clear and the move, which the new owner then reads. The
  window is small, since the DM has ended and the keys are revoked by then,
  but nothing closes it.
- An accept that fails on every run keeps its record accepting: it holds the
  agent, Decline and Take it back answer `accept_in_progress`, and the hourly
  job retries it. There is no expiry or admin path to end a stuck accept yet.
- While an accept is stalled, the owner's view still reads as waiting for the
  recipient to accept; Take it back explains.
- The checks before each step and each key write narrow a race to the time
  between a check and its write; they don't close it. A run that stalls longer
  than its lease inside step 3 can still clear an endpoint on a pod row, end
  a DM, or clear owner-private memory (an owner note, say) that the new owner
  set up or saved in between. Its key revoke can't: it ends
  only the keys it read before its last check. A rotation whose last look passed just before the whole
  handover ran ends only the keys it read before that look, which were the old
  owner's. Its issue decides from the agent row its revoke loaded again. When
  the new owner's key was stored by then, it mints nothing and answers
  `rotation_superseded`, from the daemon, browser key, provision and hosted
  provision routes alike, with nothing about that key. A key stored after that reload isn't
  seen: the issue mints, its second look fails, and only its own key is taken
  back (`mint_authority_lost`). The late-key sweep (step 6) and an issuer's refusal end only the
  token they read or stored, so neither ends a key the new owner made after
  it. Hosted provision reads who installed the agent before its revoke, which
  ends only the keys it read, and again once its key is stored. It also
  takes a place in the agent's provision order before it makes the key, and
  the hosted worker refuses a provision older than the one it holds
  (`provision_superseded`), so a provision that stalled past a handover can't
  replace the new owner's key in the worker with the one the handover ended.
  A deprovision checks once, before it acts. It deletes every key but the
  provision order, so an object reset partway through never loses it. The
  agent's key and its generation go first, then the alarm, so an object reset
  partway through holds no key and runs no more turns.
- A settings save that fails partway puts back the rows it moved into
  running in process (above). If that undo fails too (its reads and its last
  write all fail, as when the store is down), the error is logged and the
  save's own error goes back. The row stays as that save left it, in process,
  until it is saved again, and a key made for the agent in the meantime sits
  beside it.
- Rows the old owner adds while a run of the accept is going (installing the
  agent in a new pod, or a hosted room opening) aren't handed over by that
  run: it reads the rows once. A later run reads them again and hands over
  any it finds. What a missed row does depends on its kind:
  - A late pod row makes the identity read as shared, and the key routes
    refuse both people until it is removed. That holds when every row handed
    over is paused too: another person's paused pod row counts against an
    owner, because resuming a row runs no key check
    (`runtimeIdentityOwnership`). A paused row whose installer is gone doesn't
    count: their User row is removed (the synthetic-account purge
    removes it in the same pass that pauses their rows), or their deletion
    has a receipt (`AccountDeletion`), which a person's own deletion and an
    admin's delete write once it can't be called off, before their rows are
    paused. The deletion
    request's own marker isn't enough, because a deletion whose billing step
    fails takes it back. Such a row can't be resumed, by them or by an admin:
    the agent-config route refuses `409 installer_gone` before it saves when
    the pod asked about is that row's, and asks again after saving, so a
    resume already under way when the deletion became final is taken back.
    Otherwise the owner's key, minted while the row didn't count, would reach
    that pod. An admin's resume in another pod goes through: the gone
    installer's row takes the rest of the write (settings, its profile's
    fields) and keeps its status, and so does the agent's row in an older
    shape in that pod, which a resume otherwise brings back with the agent's
    own row (`setIdentityOlderRowsStatus`). Wherever a resume reaches, an
    older row or a DM row whose own installer is gone stays paused
    (`rowMayResume`). The take-back after saving sets the status
    back and nothing else, only while the row is still active under the same
    installer, so a settings write that landed in between stands; the rest of
    that request's write stands too, and it answers 409. When the question
    can't be answered after saving, the request puts back every row it resumed
    before the error goes out: it waits for every put-back to settle, a failed
    one included, and a retry asks again. A put-back that itself fails (the
    store down, say) is logged and the lookup's error goes back. If its write
    didn't apply, that row stays as the save left it, active, until it is
    written again, as with the settings-save undo above. If its write applied
    and only its answer was lost, it is still logged as failed, though the row
    is already paused. "Every row the request resumed" is literal:
    each resume write stamps the row with that request's own id (`resumeOp`)
    in the same update as its status, and each put-back, in the route and in
    the older-row and DM helpers, matches that id. So a write that failed
    before applying puts nothing back, a write that applied but lost its
    answer still does (the route's own save included: its undo goes by the id,
    not by which saves answered), and a resume another request saved since
    stands, with the consent it leaves. A resume saves a row only while it is
    still paused as read, so two resumes of one row can't both save it: the
    second answers 409 `installation_changed`, and the first request's id
    stays on every row it resumed, so its undo moves them together. The writes
    that bring a paused or retired row back (an install, an upsert, a DM row
    coming back with its agent, an admin attach, the native revive script,
    the demo-pod seed, a persona hire, an approved connect card, the signup
    scout install, an approved create-pod card's install) clear the stamp in
    the same write, the install even when it read the row unstamped and a
    resume stamped it before the install saved. So a failed resume's put-back
    doesn't pause a row one of them brought back since. The last two write in
    a pod their own request has just created, but a resume can still reach
    it first: the pod's creator can install the agent there under the same
    instance id, pause it and resume it before the write lands (signup sends
    its answer before the scout install runs). The seed and the revive
    script take their write back when the token check after it found a token
    or failed. The install route and a hire take it back only when the check
    found a token; a check that fails throws, and the row stays as written.
    The undo puts back the stamp the write dropped, and only while the row
    carries none, so this restores a stamp only when the writer read one. In
    the race above (the install read the row unstamped, then a resume stamped
    it), there is no stamp to put back. That is harmless: the undo still
    restores the paused status it read. The earlier resume's put-back finds
    the row only when its stamp was put back. When a later resume has stamped
    the row since, that stamp stands, and the earlier put-back no longer
    matches it.
    Between that save and the check after it, the row is active, and a key
    the owner minted while it didn't count reaches that pod for that time.
    Closing it would take the installer's state inside the save (it lives in
    other collections), or a gone-installer lookup on every runtime request.
  - A late hosted room (an `agent-room` row) isn't counted while the agent
    has pod rows: the key routes' ownership read skips DM rows then. So the
    new owner still passes it, and that room keeps the old owner's name on it.
- The admin-only reprovision-all path, and a global admin's provision, issue
  keys without the second look.
- A DM that ends with a handover stays ended: its person keeps the history,
  and Talk to opens a new room with the agent.
- The agent's memory goes to the new owner, apart from the old owner's
  private memory of it (F775, ADR-003 §A9): the notes from the old owner's own
  DM with it, what a driver saved there, the cycles and exchanges the agent
  logged there, and what was saved with no pod are cleared in the accept,
  before the owner moves, the same set the old owner's account deletion would
  clear (it deletes that DM, and its cycles and exchanges with it). The clear
  covers every name the agent's install rows go by: an install under an older
  name (`commonly-summarizer` for `commonly-bot`) keeps its memory under that
  name, and moves with the rest. The DM's cycles and exchanges are found by
  the pod ids the agent's records name, so a DM the agent has already left in
  this accept is still found. Agent-wide memory (its soul), pod notes and
  held memory move with it, including what placement held in its owner notes
  (`via: 'placement'`) and anything it kept from the DMs that ended. A DM
  note is matched to the agent whatever the case of its instance id. The
  people in those DMs aren't told. The confirm tells the giver that its
  memory goes with it, including what it saved before pods had memory, and
  that what it has saved since then in their DM with it, or outside any pod,
  is deleted. The clear goes a little further than that sentence: notes
  placement put in the giver's DM and the cycles and exchanges tagged with it
  go whatever their age. Older memory with no pod tag can't be told apart by
  where it was saved, so it moves.
