# Solo-pod backfill for earlier account deletions (F719)

Since F718, deleting an account also deletes the pods that hold nothing from
anyone else (`soloPodService`, described in
[account-deletion](../api/account-deletion.md)). Accounts deleted before F718
left those pods behind. `scripts/backfill-solo-pods.ts` applies the same rule
and the same delete to them.

**Gated.** Nothing is deleted until the dry-run counts have gone to the lead
and the lead gives the go. Run the steps in order and stop after step 1 until
then. Step 2 also waits until F726 is deployed, so a deleted pod's uploads
(bytes and `File` rows) go with it instead of staying stored. The dry run can
run before that.

SRE runs it through the ops runner against the intended instance, from the
deployed backend directory. `MONGO_URI` and `PG_*` come from the runner's
existing environment; never paste them into a command. It needs Postgres, and
every step refuses to start without it (no `PG_HOST`): the solo test reads the
pod's members, messages, reactions and hand-backs there, the installer ledger
lives there, and the backup copies the pod's Postgres rows.

## 0. A directory that outlives the runner

The ops runner is a throwaway container with no persistent mount, so a
directory on its own filesystem passes the script's checks and then
disappears with the container: the plan, the backups, all of it. Before the
dry run, SRE provisions a durable directory `<durable>` and mounts it into
the runner: a host directory or volume, owned by the user the runner runs
as, mode 700. Check it from inside the runner before step 1:

- it's a mount, not the container's root filesystem
  (`[ "$(stat -c %d /)" != "$(stat -c %d <durable>)" ]`);
- **it survives the runner being replaced.** A different device and a file
  the host can read don't prove that: a scratch volume (Kubernetes
  `emptyDir`, Docker's anonymous volume under `--rm`) passes both and goes
  with the runner. Write a marker file there, replace the runner the way it is
  normally replaced (stop and remove it, start a new one with the same mount),
  and read the marker from the new runner. Run steps 1 and 2 only from a runner
  that read it. A host directory or a named volume passes; a scratch one doesn't.

Make the backup directory inside it, mode 700 (`mkdir -m 700 <durable>/backups`).
The plan goes there too, so the plan the lead approved is the one every
apply reads: a new dry run can freeze a different set of pods, and the go
doesn't cover that set.

## 1. Dry run

```sh
node dist/scripts/backfill-solo-pods.js --out <durable>/plan.json
```

This prints counts only, never an id or a name:

- the earlier deletions it found, and the deletions still running (a receipt
  whose account still exists, which it leaves alone);
- the pods those people created or are in, as solo (to delete), shared and
  unclear. Shared and unclear are each broken down by the kind of record that
  decided it (`because`);
- of the solo pods, how many hold an agent-made asset (pod memory, a skill)
  that changed after it was made. Edits since F724 name their writer and
  already count, but an edit from before that names nobody, so one of these
  pods may hold a former member's edit. That's the stated bound in
  account-deletion; the lead weighs this number before the go;
- the agents those people installed, and what F722's memory rule would say
  for each: goes, stays or unclear, broken down by cause. The backfill never
  deletes agent memory; only an account deletion written since F722 does (see
  account-deletion). The ledger starts with the F719 deploy and its pod list
  a day after F722's (the rule uses the later), so expect every agent from
  before it to carry the "before the ledger" blocker. That alone makes a
  verdict unclear, but it isn't always the verdict: one that also finds another
  installer or a shared pod reads `stays`, which outranks it. The count of
  agents held back only by "before the ledger" is printed on its own line.

`plan.json` freezes the solo set (pod and person ids), readable by its owner
alone. The script refuses to write over an existing file. Send the count lines
to the lead and wait.

## 2. Apply, twice

```sh
STORE_MODE_ONBOARDING_SILENCE_EPISODE=<the backend's value> \
  node dist/scripts/backfill-solo-pods.js --apply --plan <durable>/plan.json --backup <durable>/backups
```

The script refuses (and deletes nothing) without a backup directory that is
readable by its owner alone and writable. It can't tell whether the directory
will outlive the container; the check in step 0 can. Every apply uses the
plan from step 1; never a new dry run's. It also refuses when `PG_POOL_MAX`
is under 2: the lock below holds one connection for the whole run, and each
pod's delete needs another.

It also refuses until `STORE_MODE_ONBOARDING_SILENCE_EPISODE` is set to the
backend's own value: read it from the backend's deployment, and set `mongo`
where the backend leaves it unset (`dual` or `pg-read` once that model has
moved; `pg` is refused). A pod's silence episodes are deleted through their
store, which takes an unset mode as `mongo`. A runner without the backend's
`dual` would delete each episode from Mongo alone and leave its live Postgres
row, which no repair finds.

**One apply at a time.** Each `--apply` holds a Postgres advisory lock for the
whole run, and a second one, from this runner or any other, refuses before it
copies or deletes anything ("another --apply is running"). Wait for the first
to end. The lock goes with the run's database session: a runner that exits
lets go of it when its connection closes, but one that froze or lost its
network holds it until Postgres notices the connection is gone. To see who
holds it:

```sql
SELECT l.pid, a.client_addr, a.backend_start, a.state_change
FROM pg_locks l JOIN pg_stat_activity a USING (pid)
WHERE l.locktype = 'advisory' AND l.classid = 313 AND l.objid = 719 AND l.objsubid = 2
  AND l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database());
```

No row means no session holds it, but check that no runner is still going
before you start another apply: a runner whose connection was cut without it
noticing can carry on after Postgres let go of its lock. If the row's session
belongs to a runner you know is gone, `SELECT pg_terminate_backend(<pid>)`
ends it.

**The database clock only goes forward between runs.** With the lock held, a
run reads the database's time and compares it with every time an earlier run
wrote into the backup directory. If it isn't later, the clock went back, and
the run refuses before it copies or deletes anything ("the database clock
reads …"), naming the file that holds the later time. Wait until the clock
is past that time, then run again. A `.jsonl` file in the directory whose
first line it can't read, whose first line is whole but doesn't parse, or
whose header names a run time that isn't one also stops the run before
anything is copied or deleted, since it can't tell what time that file's run
took the lock. Make it readable, or have someone look at it. Three kinds of
file don't stop a run: one that ends partway through its first line (a first
write that failed, so no row went on its account), one whose first line
parses to something other than a backup header, and an older script's file,
which names no time. Every apply uses the same backup
directory, in later rounds (step 3) too, so this check sees every earlier
run. A new directory would get past the check, but the restore reads every
file of a pod together, so it would bring back the misordering the check
prevents.

Each pod goes through F718's delete, which checks a pod twice, at least 15
minutes apart (`soloPodSettle`), with the pod closed to writes in between. A
message someone sent as they left gets those 15 minutes to land, and the
second check sees it. **That guarantee is bounded by the wait**, as in
account-deletion: a write let in before the close that takes longer than 15
minutes to land can land after the final check, and goes with the pod. The
first run marks the pods that are still solo and reports them as `waiting`,
with a window to run again in: after the earliest waiting pod's wait, and
before its close stops being reused (about 25 minutes after it was made). A
close whose window ended before the run did is passed over for the next one
still open; if none is, the run says so, and the next run closes those pods
again and waits again. Run the same command inside the window, and repeat
until nothing is waiting. The wait counts from when the close took effect:
the later of the run's own clock and the database's stamp on the close.

**The backup is written by the delete.** The delete hands every row it
removes to the run first (F755's copy, in account-deletion), a batch at a
time. It removes a batch only once the run has it on disk, and a row only
while the row is still exactly as copied. The run writes each pod's batches to
a new file in the backup directory (`<podId>-<time>-<random>.jsonl`, readable
by its owner alone). So the files hold every row the delete removed, from both
stores, rows written since the plan included (an agent's post during the wait
doesn't make a pod shared). A row written while the delete runs is copied by
its next pass. One that lands after the last pass isn't deleted at all: it
stays behind, keyed to a pod that's gone, as after any pod delete.

The close keeps the pod still while it goes. While it holds, it refuses every
new write into the pod: a person's (409 `pod_closing`, then 404 `pod_gone`)
and, since F719, an agent's too. That covers every message stored in an
agent's name (its posts, a heartbeat's fallback line, an error notice, and the
server's approval, GitHub and spend-alarm posts), its thread comments and its
feed posts. It doesn't cover the server's own record-keeping: an agent's
queued events and runs, and the status lines the server writes into the chat
(`systemActionLineService`). Two times bound a close, and they differ. A run
can finish it only within its window, which ends 25 minutes after the close
took effect; a run after that closes the pod anew and starts a fresh 15-minute
wait. The close itself refuses writes for an hour (`POD_CLOSING_TTL_MS`), so
between the two, writes still get 409 `pod_closing` while no run can finish
it. After the hour the pod takes writes again until the next run closes it
anew. It also ends the moment the
pod's version moves (a join, an invite, an agent's install), and then the
delete, which needs the version the close recorded, can't run.

**When a copy fails.** A batch whose write fails fails its pod's delete. The
batch is cut from the file again, its rows stay, and the pod is reported
`failed`; run the same command again. What happened before it depends on
where it was:

- **The first batch** is the pod record. Nothing went and no file is left. The
  delete tries to open the pod to writes again at once, and the next run
  closes it and waits again before deleting. If that reopen is refused too,
  the run logs `not opened again after a failed copy`, and the pod stays
  closed: writes still get 409 `pod_closing` until the hour runs out. Check
  the pod's `soloCheck.closing` rather than assuming it's open. The next run
  reuses the close while its window lasts, so it may not start a fresh wait.
- **A later Mongo batch.** The pod record is gone. The delete goes on to the
  pod's other parts after one of them fails (a failed message batch stops it
  there), so every batch that was copied, before the failed one or after it,
  is gone and in the file. If the failed batch
  can't be cut from the file either, the run writes nothing more to it, and
  the parts after it keep their rows. The retry finds the record gone, counts
  the pod `alreadyGone`, and copies what's left to a new file before sweeping
  it.
- **A Postgres batch.** A Postgres pass is one transaction, so the failed batch
  rolls the whole pass back. The pass's earlier batches are in the file and
  back in Postgres too.

A pod copied and then found changed (its record no longer as copied) isn't
deleted, and is copied again on its next delete. Every delete writes a new
file, so no file is ever written over. A copy slow enough to outlast the
close's window lets the pod open again undeleted: it counts as failed, its
file is kept and counted under `backups`, and a later run copies and deletes
it. So a pod can have several files, and a file can hold rows the database
still has. The same row can be in more than one file, in different states: a
file from a run whose delete didn't go through holds the row as it was then,
and a later run copies it again as it is when it's deleted. Rebuilding means:

1. Read every file for the pod, oldest first: by `runStartedAt` in its first
   line, then by `takenAt`, and within a file in line order. `runStartedAt` is
   when the run took the apply lock, on the database's clock. Runs never
   overlap, and a run whose clock reads earlier than a time already in the
   directory refuses to start, so a later run's time is after everything an
   earlier run copied, whatever the clock of the runner. `takenAt` orders a
   run's own files, on that runner's clock.
2. Keep the last copy of each row (by part and id). A delete removes only rows
   it has just copied, so a row that's gone was removed as its last copy shows
   it; an earlier copy is an older state.
3. Insert only the rows from step 2 that are missing.

Inserting in file order instead would restore the older state first, then
skip the deleted one because its id is already there.

**A silence episode restored while its store is in `dual` or `pg-read`**
needs one more step (ADR-034, `docs/runbooks/adr-034-model-move.md`). Its
delete left a Postgres tombstone at a newer version than the copy holds, and
that tombstone refuses the restored document's copy: the model's backfill
counts it as already current, and its Postgres row stays missing. For each
`OnboardingSilenceEpisode` id you restored, after inserting the document:

1. Delete that id's tombstone and nothing else:
   `DELETE FROM onboarding_silence_episodes WHERE id = '<id>' AND pg_deleted`.
   Every other tombstone stays; each one refuses a late copy of its episode.
2. Copy it: `node dist/scripts/dual-store-backfill.js --model OnboardingSilenceEpisode --apply`.
   The repair job copies only documents with a pending marker, and a
   restored one has none.
3. Check both stores agree: `--verify` for the model reports `missing`,
   `differs` and `extra` at 0, and
   `SELECT pg_deleted, pg_version FROM onboarding_silence_episodes WHERE id = '<id>'`
   reads `false` and the document's `pgVersion`, or `0` when the document
   has none (one written before the store took over; the backfill copies it
   at version 0).

In `mongo` there is no tombstone, and the inserted document is all there is.

A file with no `runStartedAt` comes from a version of this script without
the lock, when two applies could overlap, so its order against other files is
ambiguous. When such files hold different states of one row, keep every state
aside and settle that row by hand instead of picking one.

**The file.** Its first line names the pod, the person, the plan, when its
run took the apply lock (`runStartedAt`) and when the copy began (`takenAt`). Each line after it is one batch, `{"part": ..., "rows": [...]}`.
`part` is the Mongo model (`Pod`, `Message`, `Post`, …) or the Postgres table
(`pods`, `messages`, `message_reactions`, …) the rows came from. Lines are
MongoDB extended JSON (relaxed), so ids, dates and binary data keep their
types: read them with `EJSON.parse`, or with the script's `readBackup`.
Postgres dates and timestamps are the text Postgres wrote. Every line ends in
a newline. A last line without one is a batch whose write failed, and its
rows weren't removed. A failed batch can also be whole on disk, when its write
landed, the sync after it failed and so did the cut; it reads like any batch,
and its rows may still be stored.

**What's in it** is what the delete removes (`podDeletionService`). From Mongo:
the pod and its messages, posts, summaries, assets, uploads' records (`File`),
integrations, installs, profiles, links, decisions, attention rows, tasks,
announcements, agent events and runs, approvals, and first-message and silence
marks. From Postgres: the pod, its members, messages, reactions, hand-backs and
message claims, each thread's per-person state (`thread_user_state`) and the
pod's message counter (`pod_message_revisions`). Settings that can hold a
credential are dropped before a batch is written: an integration's config and
ingest tokens, and an install's config and runtime tokens. An integration's
message buffer is the exception in its config: the lines its connector took
in and hasn't summarized, which with live relay off are in no pod message.
Each line keeps its message fields (id, author, text, time, attachments,
reactions) and nothing else. An install is
copied as the delete left it: the delete marks the pod's installs uninstalled
first, so the copy doesn't hold an install's earlier status. The rest is copied
as stored. That includes message text, agent event payloads and approval
details, so treat the directory as private pod content. Bytes kept in the
object store aren't in it, only their records: a person's uploads (which F726
deletes with the pod) and a link's QR image. An older upload that kept its
bytes in its record has them in the copy. Two Postgres tables go with their
messages and aren't in it: the wakes a message still owes
(`message_owed_wakes`) and the keys that keep a system line from being written
twice (`system_line_keys`). A message put back by hand wakes nobody. Keep the
directory with the ops record until the lead says it can go, somewhere a reboot
doesn't wipe and never in a repository.

There is no restore script. The files are enough to rebuild a pod's rows by
hand if one was deleted wrongly; its uploads' bytes can't come back. They hold
the rows the delete removes, not the changes it makes elsewhere: pods under
the deleted one lose their `parentPod`, its agents' hosted-room and DM rows in
other pods are retired, and an agent whose last install was in the pod has its
runtime tokens revoked. Rebuilding a pod means redoing those by hand too, and
the copy can't say which pods to relink: it holds the deleted pod's rows, not
its children's, whose `parentPod` the delete clears. That needs a source of
its own, such as a read of the pods whose `parentPod` is in the plan, saved
with the backup before the apply.

Each pod logs one line:

- `deleted`;
- `kept (no longer solo)`: someone else's content or membership turned up
  since the plan;
- `waiting`: checked again on a later run;
- `alreadyGone`: deleted already (by someone else, or by an earlier run that
  failed part-way), with its leftovers copied and swept;
- `failed`: the run exits nonzero, so run the same command again. Every step
  is idempotent.

## 3. Check

A fresh dry run should show no solo pods for these deletions. A pod can become
solo later, for example when another person's messages expire. Another round of
the same two steps handles it, with a new plan (under a new name: `--out`
won't write over `plan.json`) and the same backup directory.

Record the instance, the deployed SHA, the dry-run counts, each apply's report
line (with its `backups` count) and its exit status in the ops record. Leave
out ids and file contents.
