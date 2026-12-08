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

## 1. Dry run

```sh
node dist/scripts/backfill-solo-pods.js --out <dir>/plan.json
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
  for each: goes, stays or unclear, broken down by cause. Nothing deletes agent
  memory today. The ledger starts with this deploy, so expect every agent from
  before it to carry the "before the ledger" blocker. That alone makes a
  verdict unclear, but it isn't always the verdict: one that also finds another
  installer or a shared pod reads `stays`, which outranks it. The count of
  agents held back only by "before the ledger" is printed on its own line.

`plan.json` freezes the solo set (pod and person ids), readable by its owner
alone. The script refuses to write over an existing file. Send the count lines
to the lead and wait.

## 2. Apply, twice

**First, a backup destination that outlives the runner.** The ops runner is a
throwaway container with no persistent mount, so a directory on its own
filesystem passes the script's check and then disappears with the container,
copies and all. Before the first apply, SRE provisions a durable destination
and mounts it into the runner: a host directory or volume, owned by the user
the runner runs as, mode 700. Check it from inside the runner before applying:

- it's a mount, not the container's root filesystem
  (`[ "$(stat -c %d /)" != "$(stat -c %d <backups>)" ]`);
- **it survives the runner being replaced.** A different device and a file
  the host can read don't prove that: a scratch volume (Kubernetes
  `emptyDir`, Docker's anonymous volume under `--rm`) passes both and goes
  with the runner. Write a marker file there, replace the runner the way it is
  normally replaced (stop and remove it, start a new one with the same mount),
  and read the marker from the new runner. Apply only from a runner that read
  it. A host directory or a named volume passes; a scratch one doesn't.

```sh
node dist/scripts/backfill-solo-pods.js --apply --plan <dir>/plan.json --backup <backups>
```

The script refuses (and deletes nothing) without a backup directory that is
readable by its owner alone and writable. It can't tell whether the directory
will outlive the container; the check above can.

Each pod goes through F718's delete, which checks a pod twice, at least 15
minutes apart (`soloPodSettle`), with the pod closed to writes in between. A
message someone sent as they left gets those 15 minutes to land, and the
second check sees it. **That guarantee is bounded by the wait**, as in
account-deletion: a write let in before the close that takes longer than 15
minutes to land can land after the final check, and goes with the pod. The
first run marks the pods that are still solo and reports them as `waiting`,
with a window to run again in: after the earliest waiting pod's wait, and
before its close stops being reused (about 25 minutes after it was made). Run
the same command inside that window, and repeat until nothing is waiting. A
run after the window closes those pods again and waits again.

**The backup is taken at the delete.** Right before a pod's rows go, inside
its close and after the final check, the run copies every one of them, from
both stores, to a new file in the backup directory (`<podId>-<time>.json`,
readable by its owner alone, written in full and to disk before the delete
starts; a short write fails the copy, and its partial file is removed). So
the copy holds what the delete removes, within the bounds below, including
rows written since the plan (an agent's post during the wait doesn't make a
pod shared). A pod whose copy can't be written isn't deleted; it fails and stays closed. A
run within about 25 minutes copies and deletes it; a later run closes it
again and waits the 15 minutes first. A copy slow enough to outlast the
close's window lets the pod open again undeleted: it counts as failed, its
file is written and counted under `backups`, and a later run copies and
deletes it. A pod copied and then found changed is copied again on
its next delete, to a new file, so no copy is ever written over. A pod someone
else already deleted has whatever it left behind copied before that is swept.
**What can go uncopied.** The copy reads one collection after another, and
the delete removes whatever is there when it runs, so a row written after its
collection was read goes with the pod uncopied. The close is what keeps that
rare. While it holds, it refuses every new write into the pod: a person's
(409 `pod_closing`, then 404 `pod_gone`) and, since F719, an agent's too. It
doesn't hold forever. It lapses an hour after it went up
(`POD_CLOSING_TTL_MS`), so a waiting pod not run again within its window
takes writes again until the next run closes it anew. It also ends the moment
the pod's version moves (a join, an invite, an agent's install), and the
delete, which needs the version the close recorded, can't run. That covers every message stored in an agent's
name (its posts, a heartbeat's fallback line, an error notice, and the
server's approval, GitHub and spend-alarm posts), its thread comments and its
feed posts. Two kinds of row can still land after their collection was read:

- **A write admitted before the close.** It passed the check before the flag
  went up, so the close can't refuse it, and nothing waits for it to finish.
  The 15-minute wait gives it time to land before the final check and the copy,
  but nothing confirms it has. One still under way
  when the copy reads its collection is deleted uncopied, the same bound as the
  final check's above.
- **The server's own record-keeping**, which the fence doesn't cover: the
  queued events and run records of the pod's agents, and the status lines the
  server writes into the chat itself (`systemActionLineService`: a task
  claimed, an unanswered mention, an agent offline, stopped, paused or removed,
  a run request declined, and the like). One made between its collection's
  read and the delete isn't in the copy. These rows are the server's, but they
  aren't all free of anyone's words: a queued `chat.mention` event carries the
  message it was raised for in its payload (`rawContent`), the person's first
  message included. One that arrives after the agent events were read is
  deleted with the pod, or by the leftover sweep, uncopied. So a message in the
  copy doesn't mean every event about it is.

The copy is a safety net for rebuilding a pod deleted wrongly, not a complete
record of everything the delete removed.

The Mongo side covers the pod and its messages, posts, summaries, assets,
uploads' records (`File`), integrations, installs, profiles, links, decisions, attention rows, tasks,
announcements, agent events and runs, approvals, and first-message and silence
marks. The Postgres side covers the pod, its members, messages, reactions,
hand-backs and message claims, and the two tables a pod's delete empties by
cascade: each thread's per-person state (`thread_user_state`) and the pod's
message counter (`pod_message_revisions`). Settings that can hold a credential are left
out of the copy: an integration's config and ingest tokens, and an install's
config and runtime tokens. The rest is copied as stored. That includes message
text, agent event payloads and approval details, so treat the directory as
private pod content. Bytes kept in the object store aren't in it, only
their records: a person's uploads (which F726 deletes with the pod) and a
link's QR image. An older upload that kept its bytes in its record has them
in the copy. Keep it with the ops record until the lead says it can go,
somewhere a reboot doesn't wipe and never in a repository. There is no
restore script. Each file is JSON (ids and dates as strings), enough to
rebuild a pod's rows by hand if one was deleted wrongly; its uploads' bytes
can't come back. The copy holds rows the delete removes, not the changes it
makes elsewhere (`podDeletionService`): pods under the deleted one lose their
`parentPod`, its agents' hosted-room and DM rows in other pods are retired,
and an agent whose last install was in the pod has its runtime tokens
revoked. Rebuilding a pod means redoing those by hand too, and the copy can't
say which pods to relink: it holds the deleted pod's rows, not its children's,
whose `parentPod` the delete clears. That needs a source of its own, such as a
read of the pods whose `parentPod` is in the plan, saved with the backup
before the apply.

Each pod logs one line:

- `deleted`;
- `kept (no longer solo)`: someone else's content or membership turned up
  since the plan;
- `waiting`: checked again on a later run;
- `alreadyGone`: deleted by someone else, with its leftovers copied and swept;
- `failed`: the run exits nonzero, so run the same command again. Every step
  is idempotent.

## 3. Check

A fresh dry run should show no solo pods for these deletions. A pod can become
solo later, for example when another person's messages expire. Another round of
the same two steps handles it.

Record the instance, the deployed SHA, the dry-run counts, each apply's report
line (with its `backups` count) and its exit status in the ops record. Leave
out ids and file contents.
