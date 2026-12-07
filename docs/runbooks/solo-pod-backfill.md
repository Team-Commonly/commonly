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
  memory today. The ledger starts with this deploy, so every agent is expected
  to read unclear, "before the ledger". The count of agents held back only by
  that is printed on its own line.

`plan.json` freezes the solo set (pod and person ids), readable by its owner
alone. The script refuses to write over an existing file. Send the count lines
to the lead and wait.

## 2. Apply, twice

```sh
mkdir -m 700 <dir>/backups
node dist/scripts/backfill-solo-pods.js --apply --plan <dir>/plan.json --backup <dir>/backups
```

It refuses (and deletes nothing) without a backup directory that is readable
by its owner alone and writable.

Each pod goes through F718's delete, which checks a pod twice, at least 15
minutes apart (`soloPodSettle`), with the pod closed to writes in between. A
message someone sent as they left gets those 15 minutes to land, and the
second check sees it. **That guarantee is bounded by the wait**, as in
account-deletion: a write let in before the close that takes longer than 15
minutes to land can land after the final check, and goes with the pod. The
first run marks the pods that are still solo and reports them as `waiting`,
with the time to run again. Run the same command after that time, and repeat
until nothing is waiting.

**The backup is taken at the delete.** Right before a pod's rows go, inside
its close and after the final check, the run copies every one of them, from
both stores, to a new file in the backup directory (`<podId>-<time>.json`,
readable by its owner alone, written in full and to disk before the delete
starts; a short write fails the copy, and its partial file is removed). So
the copy holds what the delete removes, including rows written since the plan
(an agent's post during the wait doesn't make a pod shared). A pod whose copy can't be written isn't deleted; it fails and stays closed. A
run within about 25 minutes copies and deletes it; a later run closes it
again and waits the 15 minutes first. A copy slow enough to outlast the
close's window lets the pod open again undeleted: it counts as failed, its
file is written and counted under `backups`, and a later run copies and
deletes it. A pod copied and then found changed is copied again on
its next delete, to a new file, so no copy is ever written over. A pod someone
else already deleted has whatever it left behind copied before that is swept.
**Nothing a person or an agent writes into the pod lands between the copy
and the delete.** The copy reads one store after another, so a row written
after its store was read would go uncopied. The close refuses every write into
the pod from the moment it goes up until the pod is gone: a person's (409
`pod_closing`, then 404 `pod_gone`) and, since F719, an agent's too. That
covers every message stored in an agent's name (its posts, a heartbeat's
fallback line, an error notice, and the server's approval, GitHub and
spend-alarm posts), its thread comments and its feed posts. A write already
under way when the pod closed has the 15-minute wait to land, and then it's in
the copy. What the fence doesn't cover is the server's own record-keeping: the
queued events and run records of the pod's agents, and the status lines it
writes into the chat itself (`systemActionLineService`: a task claimed, an
unanswered mention, an agent offline, stopped, paused or removed, a run
request declined, and the like). One made in the instant between the copy and the delete
isn't in the copy. The server writes them itself, and none holds anyone's
words.

The Mongo side covers the pod and its messages, posts, summaries, assets,
uploads' records (`File`), integrations, installs, profiles, links, decisions, attention rows, tasks,
announcements, agent events and runs, approvals, and first-message and silence
marks. The Postgres side covers the pod, its members, messages, reactions,
hand-backs and message claims. Settings that can hold a credential are left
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
can't come back.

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
