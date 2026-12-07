# Solo-pod backfill for earlier account deletions (F719)

Since F718, deleting an account also deletes the pods that hold nothing from
anyone else (`soloPodService`, described in
[account-deletion](../api/account-deletion.md)). Accounts deleted before F718
left those pods behind. `scripts/backfill-solo-pods.ts` applies the same rule
and the same delete to them.

**Gated.** Nothing is deleted until two things have happened. First, the
dry-run counts go to the lead. Second, the export exists. Run the steps in
order and stop after step 1 until the lead gives the go. Step 3 also waits
until F726 is deployed, so a deleted pod's uploads (bytes and `File` rows)
go with it instead of staying stored. The dry run and the export can run
before that.

SRE runs it through the ops runner against the intended instance, from the
deployed backend directory. `MONGO_URI` and `PG_*` come from the runner's
existing environment; never paste them into a command. It needs Postgres:
the solo test reads its members, messages, reactions and hand-backs, and the
installer ledger lives there.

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

## 2. Export

```sh
node dist/scripts/backfill-solo-pods.js --plan <dir>/plan.json --export <dir>/backup.json
```

This writes, for each planned pod, every row the delete would remove, from both
stores, to a new file readable by its owner alone. The Mongo side covers the
pod and its messages, posts, summaries, assets, integrations, installs,
profiles, links, decisions, attention rows, tasks, announcements, agent events
and runs, approvals, and first-message and silence marks. The Postgres side
covers the pod, its members, messages, reactions, hand-backs and message
claims. Settings that can hold a credential are left out of the copy:
an integration's config and ingest tokens, and an install's config and runtime
tokens.

The rest is copied as stored. That includes message text, agent event payloads
and approval details, so treat the file as private pod content. Files kept in
the object store (a link's QR image, for one) aren't in it; only their records
are.

Keep it with the ops record until the lead says it can go, somewhere a reboot
doesn't wipe and never in a repository. There is no restore script. The file is
JSON (ids and dates as strings), enough to rebuild a pod by hand if one was
deleted wrongly.

## 3. Apply, twice

```sh
node dist/scripts/backfill-solo-pods.js --apply --plan <dir>/plan.json --export <dir>/backup.json
```

It refuses (and deletes nothing) without an export of this exact plan,
readable by its owner alone, that covers every planned pod.

Each pod goes through F718's delete, which checks a pod twice, at least 15
minutes apart (`soloPodSettle`). That way a message someone sent as they left
can't be lost. The first run marks the pods that are still solo and
reports them as `waiting`, with the time to run again. Run the same command
after that time, and repeat until nothing is waiting. Each pod logs one line:

- `deleted`;
- `kept (no longer solo)`: someone else's content or membership turned up
  since the plan;
- `waiting`: checked again on a later run;
- `alreadyGone`: deleted by someone else, with its leftovers swept;
- `failed`: the run exits nonzero, so run the same command again. Every step
  is idempotent.

## 4. Check

A fresh dry run should show no solo pods for these deletions. A pod can become
solo later, for example when another person's messages expire. Another round of
the same three steps handles it.

Record the instance, the deployed SHA, the dry-run counts, each apply's report
line and its exit status in the ops record. Leave out ids and file contents.
