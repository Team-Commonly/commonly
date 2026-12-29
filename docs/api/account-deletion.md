# Self-serve account deletion

`DELETE /api/users/me` accepts a browser JWT and a JSON body:

```json
{ "confirmation": "DELETE", "password": "the current password" }
```

A successful request returns `204`. A password account must supply its current
password, including accounts that also have a linked OAuth provider. An OAuth-only
account must complete a new provider sign-in and confirm within five minutes.
Only the one-time OAuth exchange stamps `oauthAuthenticatedAt` on its signed JWT;
ordinary JWT issuance and session refresh do not supply that proof. API tokens,
device tokens and agent runtime credentials cannot call this route.

The human upload endpoint is also limited to sixty requests per fifteen minutes
per client address, ahead of authentication and multipart parsing.

The endpoint is limited to ten attempts per fifteen minutes per client address.
Administrators must hand off their role before deletion: another administrator
must first make the deleting account a member. Concurrent admin deletion
requests are refused without changing either account. The deletion marker is
conditional on the account still being a non-admin, and role updates refuse a
marked account, so a concurrent promotion and deletion cannot cross that boundary.

## Data and identity rules

- The human's MongoDB `User` row is deleted. Its embedded API/device tokens no
  longer authenticate, and browser JWT verification refuses the missing account.
  Existing browser sockets are disconnected.
- Every `File` owned by that human is removed, including legacy inline payloads.
  Its object-store bytes are deleted first, using `fileName` as the storage key.
  New uploads use the ownership namespace `user-<userId>-`, which lets deletion
  find bytes even if their metadata save failed.
  Ownership comes from `File.uploadedBy`; `MediaObject` has no ownership column.
  This includes avatars and uploads shared into pods. Other users' and agents'
  uploads remain, except those in a pod the deletion removes, which go with the
  pod (below).
- Authorized device-login and OAuth-login state rows for the human are removed.
  Owned `AgentCredential` records and their descendants are revoked, and open
  sockets of the agents they were for are closed; machine
  registrations are removed. Agent credentials owned by other humans remain.
- What the person's connect lines reported (F840: `agent_run_codes` and
  `agent_run_reports`) is deleted.
- Active runtime installations made by the human are paused. Their records,
  independent agent `User` identities and pod memberships survive (ADR-001).
  So does each agent's memory, unless we can tell the agent only ever worked
  with them (F722, below). Installations made by other humans remain active. Legacy agent
  tokens that carry no human ownership are not reclassified as the human's token.
  So a runtime key with no person on record as its maker isn't ended.
- **Every connection and key on record as theirs ends, in pods that stay too**
  (`departedConnections.ts`): each connection they made, and the GitHub
  activity it posted into a pod; a GroupMe, X or Instagram token or a GroupMe
  bot id they saved, and every ingest token they made, on someone else's
  connector (the connector stays its maker's); the provider keys they saved;
  the user tokens they made for agents; the apps they installed; the
  webhook address of an app they own (the app and others' installs of it stay);
  their pod invite links; and the webhook address, keys and tools they put in
  any agent's settings (`departedAgentSettings.ts`). GitHub activity they bound
  stays when another person's live connection carries it, and activity somebody
  else bound stays while any other person's connection is on that installation. Site invitation codes
  an admin made stay.
- **Whose a key is has to be on record.** A token on someone else's connector
  counts from when its supplier started being recorded
  (`ConnectorSecret.suppliedBy`, `config.botIdSuppliedBy`). The admin forms record
  it with the token, before the feed itself is saved. A key in an
  agent's settings counts from when `config.suppliedBy` did
  (`runtimeSettingSuppliers.ts`; only the server writes it, and a copied row
  carries it). A setting is on record to everyone who put a secret in it, until
  every secret that was there is replaced; moving one to another name or a
  renamed entry changes nothing. Two kinds count for less: a short word or number
  under a name like `DB_PASSWORD` only counts under that name. A value with no
  name, or whose name doesn't say what it is, only counts within its own setting,
  unless it's a named one that looks like a key. An account's id, an email and a
  package with its version aren't keys. A key inside JSON or an address is
  followed on its own, so editing the rest changes nothing. One in a
  comma-separated list is only followed while the list stays the same. A setting
  with no secret goes by its address.
  A tool holding two people's keys goes whole when either leaves. In a tool's
  variables and headers and in a skill's settings, a value counts as a secret
  unless it plainly isn't one: a number, an on/off value, a short word, a host,
  an address with no sign-in or key in it, a path, a reference to a variable, or a
  value whose name ends in `_REGION`, `_ORG`, `_NAME` and the like. An address
  made to post to counts as a key, and so does a short word or number under a
  password's name. When somebody adds a
  key to a setting with nobody on record, it keeps an empty record beside
  theirs. A setting saved before that stays, unless the person
  leaving is the agent's only installer: then it counts as theirs. A user
  token with no maker on record (`apiTokenIssuedBy`) ends with the agent's owner
  when no install row names anybody else, uninstalled rows included. A deleted
  pod takes its rows with it, so an install only there isn't counted. The agents
  with a setting that counts as the person's this way are saved in the receipt
  (`agentsToClear`, names only) before any pod goes, so a later round still finds
  their copies. They come off after the first full pass a day later. Saving an X access token on its own replaces the whole
  sign-in: the earlier refresh token and expiry go with it. A refresh that comes
  back later only replaces tokens that still hold what it was made from; it
  creates none, and it keeps neither token when only one still matches.
- Which connections were on, and the pods each reached, is saved in the receipt
  (`connectionsToAnnounce`, ids and types only) before any membership or grant
  ends; a pod whose invite links stop, and an agent of someone else's whose
  settings lose a key, are added to it just before that happens. Each of those
  pods then gets one line for each thing that stopped, never saying who left:
  a connection, a GroupMe or feed access token, a bot id, ingest tokens, an
  installed app, invite links, or an agent's webhook or keys. The admins get
  one email for a site-wide feed. Someone whose own key was in a tool that went
  gets an email saying so (`agent-tool`), one for each pod the agent has it in. The owner of someone else's connector gets
  one email about everything of the person's that stopped on it, even when the
  connector is off or in no pod, and not the admins' one as well. A connection
  of their own that was already off ends with no line. The owner's email is
  marked before it's sent: a failed send is tried again for three days, and a
  worker that dies between the mark and the send leaves it unsent rather than
  sent twice. The admins' email is marked the same way. A line that can't be
  posted is tried again on a later round and holds up no email; a pod PostgreSQL
  doesn't have yet is copied there first. Greetings still waiting for the person
  are dropped on every round until a pass a day later has worked
  (`greetingsDroppedAt`). Only receipts with
  `connectionsDue` do any of this, so earlier deletions stay as they are.
- **Pods with nothing from anyone else are deleted (F718)**, usually their
  private workspace and their DMs with agents. What's protected is another
  person's content that still exists, not the fact that they once used the
  pod. A pod is solo (`soloPodService.soloVerdict`) when its current human
  members (`Pod.members` and the PG `pod_members` mirror) are only the deleting
  person, nobody else created it, and nothing still stored in it was made by
  another person: a chat message other than a system line (PG, or the Mongo
  fallback), a reaction, a post or a comment, a file, a pod asset (memory,
  notes) or an edit of one, a task or a task note, an announcement, a link, a
  decision ruling, or a hand-back's request or ruling. Each is checked by its
  author id; a pod asset also by everyone who wrote to it (`PodAsset.writers`). A former
  member whose messages expired (PG chat is deleted after 30 days) leaves
  nothing behind, so marks such as first-message records and read points don't
  count, and there is no date cutoff.
  - **Who counts.** Only an id that resolves to an agent `User` (`isBot`) is
    set aside. An unknown, deleted or non-ObjectId id counts as a person, and
    the pod is `shared`.
  - **Can't tell.** A person-made record that names no maker is the one case
    where we can't tell: a pod asset marked user-made with no `createdBy`, a
    human-source task with no `createdByUserId` (from before tasks stamped
    one), a task note with no `authorId`, or a hand-back with no requester. The
    pod is `unclear` and stays, and the verdict names the kind of record
    (`because`), which the backfill's dry-run counts by.
  - **Not content.** Settings (integrations, agent installs and profiles,
    invites, pod links), agent plumbing (events, runs, claims, marks, read
    points, attention rows) and the summarizer's summaries don't count.
  - **Agent rooms.** An `agent-room` is 1:1 by the DM guard, which covered every
    join path from #277 (merged 2026-05-03). One created on or after
    `AGENT_ROOM_ONE_TO_ONE_SINCE` (2026-05-10) is solo by type once its members
    are the person and agents; an older one takes the content check.
  - **What goes.** Each pod also loses the rows keyed to it that a plain pod
    delete leaves: tasks, announcements, agent events (a mention's payload holds
    message text), agent runs, approvals, first-message and silence marks, and PG
    message claims. Since F755 these are parts of the cascade itself
    (`withLeftovers`), so they go in its passes (see *Passes and copies*). The
    synthetic-account purge removes the same list beside the cascade, less
    announcements.
    `deletePodCascade` removes the pod, its messages in both stores, its
    installations, posts, assets and summaries, and the files uploaded into it
    by anyone, an agent included (F726). A file's bytes go before its `File`
    row, so a file whose byte delete failed keeps its row, and in this sweep
    the part fails for the retry. A failed delete may still have removed the
    bytes (one that went through but whose answer was lost), so a kept row can
    name bytes that are already gone. `DELETE /api/pods/:id` and the
    synthetic-account purge run the same cascade, so deleting any pod removes
    its uploads too, a file a member shared elsewhere by its link included. The
    retry is this sweep's alone: those two callers don't pass `requireAll`, so
    there a file whose byte delete failed is logged and its row kept, with
    nothing scheduled to try it again. The other parts deleted alongside the
    uploads (posts, summaries, assets, links, cards and the rest) fail the same
    way there, dropped, though only the uploads log which file failed. The
    steps before them (uninstalling and revoking tokens, deleting the messages)
    throw for every caller, and the call fails. A plain `DELETE /api/pods/:id`
    and the synthetic-account purge keep the pod, since its row goes last,
    though what those steps already did stays done. The solo-pod sweep has
    already deleted the pod record, so its retry runs the rest. Its decision
    cards, attention rows
    and hand-back records go with the cascade since F714. Agent `User` rows and
    memory stay; only their membership goes with the pod. An installation in a
    deleted pod is removed, not paused, and an agent's runtime token is revoked
    when that was its last active installation.
  - **Which deletions.** Only a receipt written since this change carries
    `soloPodsDue` (both receipt writers set it on insert: the delete request and
    the admin delete). A receipt from an earlier deletion never runs the pass.
    Those accounts saw a screen that promised nothing about their pods, and their
    pods are a separate, gated backfill (below).
  - **Listed with the receipt.** `soloPodService.candidatePodIdsOf` lists every
    pod they created or are in, from Mongo, and both receipt writers put that
    list (`soloPodIds`) into the receipt in the same write that creates it. So
    no receipt exists without its list, and no membership is removed before the
    list is saved. A failed read leaves no receipt and revokes nothing: the
    request fails, and the sweep's stranded recovery tries again with every
    membership still in place.
  - **Closed at the first check.** `deleteSoloPod` checks each listed pod
    when it's about to be deleted, not when it was listed. The first check
    that finds the pod solo marks it (`Pod.soloCheck`: the person, the time,
    the version and a token for this run) and closes it to writes in the same
    update (`soloCheck.closing`, by the database's clock). Neither its version
    nor `updatedAt` moves, and the pod stays on the list. From then on every
    path that writes a person's content into the pod refuses the write before
    storing anything (`podWriteFence.refuseIfPodClosed`) and answers 409
    `pod_closing`, or 404 `pod_gone` once the pod is gone. That covers both
    message routes, the Mongo-only fallback, chat bridges, decision-ruling
    replies and reactions, and the paths listed under *Remaining bounds*. A
    decision ruling whose reply is refused answers 503 `ruling_not_posted`,
    as for any reply that couldn't be posted, and its card stays open. The
    composer keeps the draft and shows the error. A bridge fails the line as
    it would a failed write. The Slack bridge has acknowledged the event by
    then, so it tries to say in the chat that the message wasn't posted. That
    reply is best effort: if Slack refuses it, or the chat is no longer bound,
    the failure is logged and the sender gets no notice. Nothing was stored,
    so nothing is taken back.
    The check is new work on every send and reaction: one indexed read of the
    pod from the primary.
  - **A wait, then one last look.** A write is let in when its request starts
    and stored when it finishes, and its author can leave the pod in between,
    so the first check can miss a message already on its way. The pod stays
    closed for `soloPodSettle` (15 minutes), which gives such a write time to
    land. The wait counts from when the close took effect: the later of the
    app's clock when it marked the pod and the database's stamp on the close,
    so neither clock alone shortens it. The pass that makes a close always
    stops there, waiting, since only a later pass reads the database's stamp,
    so a slow close write can't cut the wait short. A check on a pass after the
    wait is the final scan: if it still
    finds the pod solo at the marked version, the pod is deleted. Another
    person's content that landed before the scan is in it and keeps the pod,
    by the rules above (the deleting person's own writes and any agent's
    don't), and a pod that stays drops its mark, which opens it again. **The guarantee is bounded by the
    wait.** A write let in before the close that takes longer than 15 minutes
    to land can land after the final scan: it goes with the pod, or, if it
    lands after the delete, is left behind in a pod that no longer exists.
    A solo pod goes 15 minutes or more after the request. A receipt with a
    closed pod records when its wait ends (`soloPodsCheckAt`), and each
    minute's sweep takes the receipts that are due before its rotation, up to
    50 of them, so the pod usually goes on the first sweep after the wait. The
    rotation always has the other 50 slots, so receipts that keep failing
    can't keep the rest from being swept. A receipt whose pass threw keeps its
    deadline, moved 5 minutes on if it had expired, so it queues behind the
    ones that came due since. When one pod failed and another is still
    waiting, the pass writes the waiting pod's deadline before it throws, so
    the receipt comes back at that deadline rather than 5 minutes on. If that
    deadline has already passed when the sweep handles the failure (the wait
    ended while the pass worked on the other pods), it moves 5 minutes on like
    any expired one. With more than 50 due at once the rest wait for
    later sweeps, and a close not finished within half its lifetime (less 5
    minutes) starts over and waits again.
  - **Opening again.** A close ends when this person's pass keeps the pod, or
    when the pod's version moves past the marked one. Every member add the app
    makes bumps the version, so a join opens the pod to writes in the same
    write that adds the member, and no route has to clear the flag. (A one-off
    script that adds members without the bump leaves the person refused until
    the next pass, a minute later, finds them and keeps the pod.) Other array
    changes saved on the pod bump it too, and reopen it; the next pass closes
    it again and waits again, so a pod whose version moved every few minutes
    would never finish a close. A flag left by a sweep that
    stopped running stops counting after `POD_CLOSING_TTL_MS` (60 minutes) by
    the database's clock. The delete runs only while its own flag, by its
    token, is under half that age, and a pass whose close is older than that
    (less 5 minutes for the app's clock) closes the pod afresh and waits
    again. So the fence and the delete never disagree about whether the flag
    holds, as long as the database nodes' clocks (a failover moves `$$NOW` to
    another node) stay within 30 minutes of each other and none jumps
    backwards. A delete that finds the pod changed opens it at once, and the
    next pass starts over.
  - **The delete.** The pod record goes only if its members, its version
    (`__v`) and its close are still the ones checked. So a join and the delete
    can't both succeed, even when the person joins, writes and leaves in
    between. A join before the mark leaves the pod shared. One during the wait
    opens the pod, and the next check starts over and its scans see what they
    wrote. One between the final scan and the delete stops the delete and
    opens the pod. One after the delete finds no pod, and `joinPod` answers
    404 without writing the PG mirror.
  - **Every part, or it stays listed.** The rest is keyed to the pod's id and
    runs after the record goes, with `deletePodCascade(podId, { requireAll:
    true, withLeftovers: true })`: a part that fails throws once every part has
    been tried. The pod stays on the list, and the retry finds the record gone
    and runs the rest again. So does a pod someone else deleted; every step is
    idempotent. The record goes first here, unlike a plain pod delete, because
    its guarded delete is what keeps a join from racing the rest.
  - **Passes and copies (F755).** The cascade removes rows in passes, each
    taking whatever is keyed to the pod, until a pass finds nothing. So a write
    admitted before the delete that lands while it runs goes in the next pass
    instead of outliving the pod. A plain pod delete removes the pod's own rows
    last (Postgres, then Mongo).
    With `copy` (a callback, for a caller that keeps a backup), every row is
    handed to the caller before it's removed, and a row goes only while it is
    still exactly as it was read. A row changed in between is read and handed
    over again. The rows a call gets are its own: the delete matches against
    its own copy, so a callback may redact fields in place. A copy that throws
    keeps the rows it carried and fails the delete, so the pod stays. What
    earlier calls carried depends on where it was. In the same Postgres pass,
    it stays too: the failed pass rolls back every delete in it, so those rows
    are back in Postgres as well as in the backup. Mongo rows, and the rows of
    a Postgres pass that committed, are already gone, and the backup holds
    them. `deleteSoloPod` takes the same `copy`: it hands
    over the pod record before its guarded delete, which then also requires the
    record to be unchanged. If that read or copy fails, the pod's close is
    lifted before the error goes up, so writes are let in again at once rather
    than when the close lapses.
    The Postgres rows go in a transaction per pass that commits only after
    every row it deleted was handed over. It deletes explicitly what would
    otherwise go by `ON DELETE CASCADE`: a message's reactions and thread read
    state, and the pod's members and revision counter. Row locks keep a write
    from slipping in uncopied. The pod's messages are locked first, so a
    reaction or a thread state written to one of them waits and then fails.
    The last pass also locks the pod's revision counter and then its row (the
    order a message insert takes them), so a new message or member waits and
    then fails the same way. The copy runs while those locks are held, so it
    should be quick and must not use the database itself. Dates and timestamps
    reach it as the text Postgres wrote, so their microseconds survive.
    Mongo rows are handed over in batches of up to 500 rows or 4 MB, because
    each batch's delete repeats its rows whole and a command can't pass 16 MB.
    A row that would take a batch past 4 MB starts the next one, and a row
    bigger than that is a batch on its own. Mongo rows come as the driver read
    them: ids, dates, decimals and binary data keep their types, while a
    whole-number double or a 64-bit integer in the safe range is a plain
    number, as in any read.
    A single row within about 16 KB of Mongo's 16 MB document limit can't be
    matched whole: its delete fails, and the pod stays.
    Not rows, so never copied: the object-store bytes of uploads and QR
    images (a legacy upload's inline `data` is part of its row, so it is), and what
    the delete changes outside the pod's rows (installs marked uninstalled,
    child pods unlinked, an agent's hosted-room and DM rows retired, runtime
    tokens revoked). Rows come whole, credentials and inline bytes included (an
    integration's config and ingest tokens, an install's config and runtime
    tokens, a legacy upload's `data`), so a copy that keeps them drops those
    fields first.
  - **One pod at a time.** A pod comes off the list once it's deleted, shared or
    unclear. A pod that fails stays on the list for the next round without
    stopping the others, and a failure in the request doesn't hold back revoking
    access. A pod still on the list after a failure is checked again on the
    retry, so if the other person left it in between with nothing of theirs
    still in it, the retry deletes it. Once the list is empty the receipt is stamped
    `soloPodsDeletedAt` and the pass never runs again, so a pod that becomes solo
    after that is never deleted by it.
- The deleted human is removed from ordinary pods' `Pod.members` and PG
  `pod_members` mirror. A strict 1:1 `agent-room` or `agent-dm` pod whose other
  member is an agent is deleted with the account (above). One whose other member
  is a person retains both historical member IDs in both stores; removing one
  would corrupt its shape.
  The deleted account cannot authenticate, its PG author is anonymized, and its
  owned runtime installations are paused. This preserves conversation history,
  not an active human account. Pods have no separate archive lifecycle field.
  Pod reads and runtime context render a missing member as `Deleted user`;
  membership still uses the historical IDs. A direct chat with a deleted account
  in it is readable by its remaining member only.
  Pods they created retain only the opaque historical `createdBy` reference; no
  ownership transfer occurs. Other humans' and agents' memberships remain.
- Shared messages and posts remain. PostgreSQL's author row becomes a `Deleted
  user` tombstone with no avatar so historical chat joins retain an author without
  preserving its display name. Account deletion does not scrub personal details
  a person wrote into shared message text. Attachments they uploaded are removed
  even when shared in someone else's message; retained text may have a missing attachment.
- The chat recaps of pods they wrote in are deleted, with the copies pod memory
  keeps of them (F819), since both can name the person. The next hourly run
  writes a new recap under `Deleted user`.
  Copies without a `metadata.read`, from before copies had one, stay until
  `scripts/clear-old-pod-memory.ts` takes them.
- Their own daily digests are deleted, and so are the lines that quote them in
  other people's (`services/digestQuotes.ts`). Digest emails already sent can't
  be taken back.
- Any linked Stripe subscription is canceled before the account's billing
  linkage is removed. Cancellation failure refuses deletion rather than leaving
  an unreachable recurring charge. Stripe is an external billing boundary;
  cancellation is mocked in the service tests.

## Earlier deletions and the installer ledger

- **The backfill (F719).** `scripts/backfill-solo-pods.ts` runs the same rule
  and the same delete over the pods of accounts deleted before F718. For each
  such receipt, the person is the receipt's id, its User row is gone, and its
  shared memberships were already removed. A dry run counts solo, shared and
  unclear (each with its `because`), counts the solo pods holding an
  agent-made asset that changed after it was made (see the old-edit bound
  below), and freezes the solo set. An apply deletes the set and backs up
  each pod's rows, without credentials, to an owner-only directory as they go:
  it passes `deleteSoloPod` a `copy` (above) that puts each batch on disk
  before the delete removes it. So the backup holds every row the delete
  removes, rows written since the plan included. It has each upload's `File`
  record but not the bytes in the object store, which the pod's delete removes
  (F726). Every step needs Postgres. The full scope, steps and gates are in the
  [runbook](../runbooks/solo-pod-backfill.md).
- **The installer ledger (F722).** Agent memory (ADR-003) is one record per
  identity, so it can't go with a person unless we can tell that the agent only
  ever worked with them. An install row can't tell: a pod delete removes its
  install rows, and bringing an uninstalled row back can overwrite
  `installedBy`. So `agent_installers` (migration 0036, ADR-034's store for new
  state, read and written only through `repositories/agentInstallerRepository`)
  keeps one row per identity and per person an install path names as its
  installer, never deleted. `agent_installers_since` records when it started.
  Its pod list, `agent_install_pods` (migration 0044), keeps one row per
  identity and pod it was installed in, also never deleted, so a pod deleted
  long ago still counts; `agent_install_pods_since` records when that list
  started. An install path that names no pod records `''`, which reads as a
  pod that can't be checked.
  Every install path writes it before its install write: `install()` and
  `upsert()`, the Claude Code session attach, signup's guide, persona hire,
  both approval installs and both seeds. A ledger write that fails fails the
  install, and every call names the pod it installs in (`agentInstallerLedger.test.js`
  fails on one that doesn't). A DM pod is made before its agents' rows, so there the open answers
  `503 dm_provisioning_incomplete` instead of returning a DM the agent can't
  post in, and the next open of that agent-room or agent-dm writes any row
  that's missing (`DMService.ensureRoomRow`, `writeAgentDmRows`). That write
  only inserts (`AgentInstallation.insertIfMissing`), paused in the same write
  when the agent is, so a row another open wrote in the meantime, and its owner
  may have paused, stays as it is. When every row is in place the check skips
  this provisioning, though the open itself can still write: it clears a
  closed room's `closedAt` on reopen, and brings back a hosted room row that
  ended when its owner is live (`restoreHostedRoomRow`). `agentInstallerLedger.test.js` fails on a new production write that
  creates or brings back an install row without a ledger call before it. Names
  and instances are stored lowercased. An install made by a replica still on
  the old image during the deploy that adds the ledger has no ledger row; its
  install row still names its installer.
- **The memory rule.** `agentMemoryRetention.memoryVerdict` says `goes` only
  when all three hold. The ledger covers the identity's whole life (its memory,
  install rows and bot users all postdate the later of the two start markers,
  the pod list's counted from a day after it is stamped; see *Its bounds*).
  The ledger and every install row name only the leaving person. And every pod
  its memory is tied to passes the solo test: the pods its memory entries name
  (in every envelope under any of the identity's names, since an alias and its
  canonical name can each hold one), every pod an install row names, and every
  pod on the ledger's pod list, deleted ones included. Someone else involved means `stays`, and anything
  it can't check means `unclear`. Both keep the memory. The backfill only
  counts it, so earlier deletions keep every agent's memory.
- **Deleting the memory (F722).** Account deletion acts on the rule, never on
  the agent's identity, which always stays. Receipts written since F722 carry
  `memoryDue`, from the person's own request and from an admin's. Their
  solo-pod pass writes each pod down in `soloPodsDeleted` once its guarded
  delete has removed the record (`deleteSoloPod`'s `onDeleted`): a delete that
  was refused, and a pod some later pass finds already gone, never get there.
  A write that fails is logged, the rest of the pod still goes, and the pod
  only stays unrecorded, which keeps the memory. Once the pods are done
  (`soloPodsDeletedAt`) and none of the person's runtimes is still active (the
  pass checks this itself, so a round where the pause failed leaves it for a
  later one), the memory pass judges every identity with memory that an
  install row or the ledger names them for. For the pod test, a pod on
  `soloPodsDeleted` that's gone counts as solo, a pod still standing is judged as it is now, and a pod that went any
  other way is `gone`, which keeps the memory. A `goes` verdict deletes the
  identity's memory records under every name, as they were read
  (`deleteMemoryThatGoes`, matching each record's `updatedAt`; a record with
  none stored keeps the memory). The verdict reads the memory before the
  ledger and the install rows: someone else who installs the agent records it
  in the ledger first, so a write for them that the ledger read missed lands
  after the memory read and the delete can't match it. The install rows and
  the pods are read after the memory too, so someone who reaches the agent
  without a ledger row of their own (a guest in a DM pod with a hosted agent,
  whose install row names the agent's owner, or a handover, which rewrites
  `installedBy`) is seen there the same way. A record written since the read
  stays, and the next sweep judges again. Pausing a runtime doesn't stop a
  write already past its auth check, so the pass marks itself done
  (`memoryCheckedAt`) only on a round that finds nothing to delete at least
  the solo-pod settle time (`soloPodSettle`) after the last round that deleted
  something, found such a write, or first ran (`memoryCleanAt`). A late write
  is judged again and deleted, which starts that wait over. The person's own
  delete request doesn't run the pass: it waits for the pods, which are
  usually still waiting then. The deletion screen says so: "If we can tell an
  agent only ever worked with you, it loses the memory Commonly keeps for it."
  Runtime-side files, such as a runtime's own `MEMORY.md` or files on
  someone's computer, are out of reach.
- **Its bounds.** The rule asks who was in the pods, not what the memory
  says: memory can hold what someone said in a pod whose content has since
  expired, and the solo test can't see expired content. An install made by an
  image from before the ledger (a replica during the deploy, or a rollback past
  it) writes no ledger row; if that pod is later deleted, nothing records it.
  For the deploy, the pod list's coverage starts a day after its marker
  (`POD_LIST_ROLLOUT_MARGIN_MS`), so an identity created while older replicas
  were still serving reads as from before the ledger and keeps its memory. A
  deploy left half done for more than a day, with older replicas still taking
  installs, isn't covered: finish a stuck deploy before then. A rollback past
  the ledger isn't covered either: roll back past it only with the memory
  pass in mind.

## Failures and retries

Cleanup spans MongoDB, the object store, PostgreSQL and Stripe, so it is not a
single transaction. After re-authentication, an atomic non-admin claim sets
`accountDeletionRequestedAt` before calling Stripe. The marker blocks promotion,
new uploads and owned runtime authentication during preflight. Stripe cancellation
has a 30-second timeout and no automatic network retry. Failure releases only
that attempt's marker and preserves credentials, uploads and the human row.
A crashed preflight can be reclaimed after five minutes. A timeout can have an
unknown provider outcome; retry uses the same account-and-subscription idempotency
key. After successful preflight, the durable cleanup receipt is created. Retries
with a receipt skip billing cancellation. Upload requests already
in flight recheck the marker after saving metadata and discard their upload if
deletion has begun or the account is gone.

An `AccountDeletion` receipt retains the opaque user id, creation time and last
attempt time.
A scheduler tick runs every minute under a renewable two-minute cluster lease.
Before receipt cleanup, it recovers at most 100 stale authorized user markers
whose receipt write failed. It repeats billing preflight with the same idempotency
key before creating a receipt; it never cleans uploads before billing succeeds.
Fresh claims are excluded. Failed recovered preflights retain their marker and
rotate by claim time for another attempt. A retained human can finish deletion
through a re-authenticated browser retry after cleanup succeeds.

An admin's delete marks the account the same way, with `accountDeletionByAdmin`
beside the claim. A failure before the receipt hands the person back. If saving
the receipt reports an error, the receipt is read back: a deletion whose receipt
was saved carries on, one without it hands the person back, and when it can't be
read the claim stays for the recovery above. The recovery takes administrators
only when that mark says another admin asked.

The sweep works only for an account that is gone or marked. A receipt whose
account is present and unmarked is passed over, and only its place in the queue
moves. When that account is deleted, the receipt doesn't stand for a passed
billing step: it is dropped, and the deletion claims the account, cancels billing
and writes its own, with its own lists and due flags.

A self-deletion can take over an admin's claim older than five minutes. If its
billing step then fails, the admin's claim goes back as it was and the recovery
finishes it.

Each tick processes at most 100 receipts, ordered by the oldest attempt. Failed
receipts also rotate to the back of the queue. One cleanup failure does not stop
other receipts: the sweep reports their failures as an aggregate after the batch,
with opaque receipt ids in the scheduler log. Lease expiry recovers a crashed
worker; operations are idempotent if an expired worker finishes a late operation.

Each attempt retries access revocation, chat-author redaction and upload cleanup,
including bytes in its namespace that have no `File` record. The receipt survives User
deletion: a late upload that fails its own cleanup is removed on a subsequent
sweep when storage recovers. These receipts deliberately have no TTL so a delayed
write cannot outlive its cleanup intent. They contain no profile, email or token.
Processing progress stores only `lastSweptAt`. A busy queue can take multiple ticks to revisit a receipt.

Runtime-token issuance checks both the live deletion marker and the durable
receipt before mint/backfill and after its writes. A late write owned by the
deleting account is revoked from all token stores before issuance refuses. An
existing token owned by someone else is preserved. Runtime authentication also
refuses credentials whose owner has a deletion marker or receipt, covering the
interval before the issuer completes its post-write check.

Bytes are removed before their `File` metadata. A failure in the deletion
request's own storage or PG cleanup returns
`503` and retains the human row so a re-authenticated retry can finish. Already
removed objects are safe to delete again. Owned API/device credentials are
revoked during cleanup; the browser JWT is refused for ordinary HTTP, socket handshakes/packets,
attachment access and hosted connector use while the deletion marker remains.
Existing browser sockets are disconnected during access cleanup. Two canonical
HTTP routes remain: re-authenticated `DELETE /api/users/me`, and read-only
`GET /api/auth/user`, which returns only id, username, email, role and
`accountDeletionPending: true` so AuthContext can reopen Settings after reload or
fresh OAuth. This bootstrap grants no pod/profile/refresh access. Password or
fresh OAuth proof is still required on every deletion retry. A retry after the OAuth freshness window requires another
provider sign-in. Subscription cancellation uses an account-and-subscription-specific idempotency
key. This does not replace provider retention policies or remove billing audit
records and backups.

Relevant errors: `CONFIRMATION_REQUIRED` (400), `PASSWORD_REQUIRED` or
`REAUTH_REQUIRED` (401), `BROWSER_SESSION_REQUIRED` (403), `ADMIN_HANDOFF_REQUIRED` or `ACCOUNT_CHANGED` (409).

## Verification

`backend/__tests__/service/accountDeletion.test.js` exercises real MongoDB and
PostgreSQL when run with `INTEGRATION_TEST=true`, including upload bytes and
metadata removal, retained messages and anonymized author joins, agent
identity/memory continuity, token revocation, failed-cleanup retries and an
upload that crosses deletion, including storage cleanup failure and a failed
metadata save after the human row is gone. The positive OAuth case consumes a real one-time
exchange code rather than constructing the accepted JWT claim in the fixture.
`backend/__tests__/service/accountDeletionSoloPods.test.js` covers the pods
with nothing from anyone else: what is deleted and what stays, each content
type and who counts as another person, each record that leaves a pod unclear,
an old pod, agent rooms either side of the guard, the list written with the
receipt, a join during the check and a join, write and leave during it, a
cascade part that fails, the sweep's pass for an admin delete, and a failed pass
that the sweep finishes. `podController.pgMirror.test.js` covers the 404 for a
join whose pod went first.

## Request quotas

Deletion permits ten attempts per user per fifteen minutes; human uploads permit
sixty. These quotas run after authentication and use the durable user id, so
rotating sessions or forged forwarding headers cannot reset them. Before auth, a coarse quota keys on a SHA-256 digest of the presented bearer
(120 deletion / 6,000 upload attempts per fifteen minutes), never its plaintext.
Requests without credentials share a separate anonymous bucket. Exhausting that
bucket cannot block an authenticated account. Rotating invalid credentials can
evade this coarse bound; it does not replace ingress abuse protection. The
post-auth quota remains keyed by stable user id across valid session rotation.
No quota keys on the shared proxy socket or untrusted forwarding headers.

Lily ruled on 2026-10-25 to preserve agent identities and leave them detached.
Original ownership remains, owned runtimes pause and owned credentials are revoked.
Self-serve re-attachment requires the original owner, so it is unavailable after
that owner is deleted. No ownership transfer or administrator recovery is introduced.

## Remaining bounds

The write fence covers every path that writes a person's content into a pod:
chat messages (Postgres and the Mongo fallback, the older route and chat
bridges), reactions, decision replies, posts and comments, posts mirrored from
an external feed (they carry the integration owner's id), uploads, skill
imports and pod memory writes, announcements, links, and task writes (a new
row, a note, a claim, a change, a completion, an outside assignee), an
agent's hand-back plan and hand-back, and, since F719, every message stored
in an agent's name (its posts, a heartbeat's fallback line, an error notice,
and the server's approval, GitHub and spend-alarm posts), its thread comments
and its feed posts. While the pod closes, the CAP routes answer all three with
409 `pod_closing`, except for a repeat of something already stored: a feed
post whose source link the pod already has, and a comment the agent already
posted, answer 200 with the stored one before the close is checked, and write
nothing. Once the pod is gone, the token is checked before any route runs.
If the agent's only active install was in the pod and the delete has removed
it, or the token is a legacy one stored only on that install, the token no
longer authenticates, and `agentRuntimeAuth` answers 401 to all three.
Otherwise the answer depends on what each route checks first. A feed post
answers 404 `pod_gone`. A message answers 404 `pod_gone` while the agent's
install row in the pod remains, and 403 (not installed in this pod) once the
delete has removed it. A comment answers 404 `Thread not found` with no code,
since its thread went with the pod. Each one refuses before it writes, so a
refused write leaves nothing to undo. A change of outside assignee and the
release of the claim that it ends are one write, so a pod that closes meanwhile
gets both or neither. While a pod is closed, its agents' writes
through these paths are refused too; the pod is about to go. A hand-back
names whoever asked, from a message or task in the pod, or the agent's owner
when it names neither. Outside an agent-room that is solo by type (one created
since `AGENT_ROOM_ONE_TO_ONE_SINCE`, see *Agent rooms*), the scan counts that
person. An older agent-room gets the content check like any other pod, its
hand-back requesters included. The final scan
reads every Mongo collection from the primary. The one write the delete can
miss is one let in before the close that takes longer than the wait to land
(see *A wait, then one last look*). If it lands while the cascade runs, a
later pass removes it (F755). Only one that lands after the last pass is left,
keyed to a pod that's gone.

A pod asset records everyone who wrote to it through a person's route
(`PodAsset.writers`, since F724): pod memory, daily and skill writes, skill
imports and skill archives. So a person's edit of an asset an agent created
(pod memory, say) counts as theirs. Edits made before the list existed aren't
in it, and that is a stated bound: such an edit goes unseen only if its writer
is a former member, because a current member already makes the pod not solo
and the memory and skill routes are open only to members. A former member
can't read the pod. While the pod is closing it makes no new invites. The
invite route checks once, before it creates the link, so a request that passed
that check just before the close can still create a link just after it.
Redeeming any link reaches the fence: a redemption that reaches the closed-pod
check after the close is refused, new and old links alike (409 `pod_closing`),
so what goes is content its writer already can't reach. A redemption that passed the check just before the close can
still finish its claim and join. A join opens a closing pod again, and four
edges remain where a former member could rejoin:

- an open-join pod;
- a former member with the global admin role, since joining skips an
  invite-only pod's policy for them;
- an invite link that is still usable (not revoked, expired or used up),
  redeemed while the pod isn't closed. That is before its first check closes
  it, which happens during the request for a person deleting their own account
  but waits for the sweep after an admin delete, or after a close lapsed
  because the delete pass stopped for longer than a close lasts
  (`POD_CLOSING_TTL_MS`). The sweep ends the links the person made, and an agent left in the pod is still a member who can make one
  while the pod isn't closed;
- an invite link redeemed after something other than a join moved the pod's
  version, such as an agent attached to it. That opens the pod (see Opening
  again) until the next pass closes it again, and a redemption in between goes
  through.

The backfill for earlier deletions (F719) counts the solo pods holding an
agent-made asset that changed after it was created in its dry run, before it
deletes anything.

Receipts deliberately retain the opaque id after cleanup because not every late
producer is fenced. With N retained receipts, a healthy 100-per-minute sweep can
take roughly ceil(N/100) ticks per full revisit; work grows with lifetime
deletions. Retiring receipts requires a proven producer horizon, not an arbitrary
TTL. TASK-004 tracks that capacity/retirement work.

Administrator role, ban and admin-delete mutations now share the non-expiring,
majority-acknowledged lock introduced by #2742 (TASK-003). Actor authorization and
administrator recount happen inside it. Role updates also retain the atomic
`accountDeletionRequestedAt`-absent predicate: self-serve deletion claims do not
take the global lock, so the lock alone cannot prevent a late promotion of a
marked account. Tests exercise both orders through the actual handlers:
promotion wins before the deletion claim and prevents billing cancellation, or
deletion marks after the role handler reads its target and promotion returns 409.
See [the lock runbook](../runbooks/admin-user-mutation-lock.md) for uncertain-write
recovery and the mixed-version rollout constraint. Synthetic purge DM cleanup
remains a separate TASK-005 follow-up.

Administrative hard delete remains a separate lifecycle: it does not become the
self-serve cleanup flow. It marks the account only while
`accountDeletionRequestedAt` is absent, and its final `findOneAndDelete` (TASK-006)
only matches while that marker is still the one it set. The admin lock still serializes
administrator writers, rechecks the actor and counts administrators; the target
predicate additionally coordinates with self-deletion, which does not take that
lock. If a claim wins before the hard delete, the admin returns 409 `ACCOUNT_CHANGED`
and retains the owner through billing preflight or retryable cleanup. This also
covers a marker written after the admin read its target. A stale marker still
refuses until the self-deletion recovery path resolves it.

If admin hard delete wins first, the self-deletion claim matches no user and
returns 409 before Stripe or receipt creation. The admin
delete removes the human row after its receipt is saved, and the sweep does the
rest of the cleanup from that receipt. A
billing-preflight failure after a refused admin delete leaves the human and their
uploads/credentials intact, releases only its own claim and allows a fresh
reauthenticated retry. Hosted-connection refusal and unknown-write lock retention
remain. The real-handler service cases exercise these orders and retry recovery.
This is distinct from TASK-005's synthetic-purge DM cleanup.
