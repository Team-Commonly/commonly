# Daily digest: stopping a bad run

The daily digest ("What your agents did while you were away") is generated and
emailed by the backend scheduler **every hour, at minute 1** (`schedulerService`,
`dailyDigestService` → `digestEmailService`). Each run takes the people for
whom it is **08:00 in their own time zone**. The zone is set once from the
browser (`POST /api/users/me/timezone`, `User.timezone`); with no zone on file,
it's **06:00 UTC**. Nobody gets a second digest within 20 hours.

A person stays due for **three hours** from that hour, so a run the scheduler
missed (the worker restarting across minute 1) is made up on the next run. Each
scheduled digest carries `metadata.digestKey`, which is the person plus their
local date, under a unique index. Two runs of the same hour (a roll, or a
partitioned worker still running beside its replacement) therefore write one
digest, and only the run that wrote it emails it. An on-demand digest has no
key.

Content comes from the activity recap and is limited to the recipient's own
private pods. Only digests with at least one line are emailed, and only to
verified users who haven't turned the digest off.

## A line goes when the message it quotes does

"Ben in Launch: can you try it?" quotes a chat message. The digest keeps which
message each such line is from and who wrote it (`metadata.quotes`,
`services/digestQuotes.ts`).

- **Deleted, edited or aged out:** the line goes from every digest that has it.
  `metadata.totalItems` counts what's left. A digest with no line left stays,
  saying "The messages in this digest were deleted or changed.", so nobody gets
  a second one that day. It's emailed only when something else is waiting on the
  person.
- **While the digest is being made:** once it's saved, the server checks that
  each quoted message is still there and unchanged. If one isn't, or it can't
  tell, the line goes. If the line can't be taken out, the digest is removed
  unsent, and the next hourly run makes it again if the person is still due.
  If it can't be removed either, the log says
  `unchecked digest <id> could not be removed`. It then stays in the app with
  its lines, unsent, and the person gets no other digest that day.
- **An account is deleted:** the person's own digests go, and the lines quoting
  them in other people's.
- **Emails already sent** can't be taken back.
- **Digests from before this** have no `metadata.quotes` and keep their lines
  until they're removed.

Digests are removed after 29 days, a day sooner than other summaries, because a
digest can quote a message a day older than itself. If a change fails, the log
says `a deleted or edited message keeps its digest line`.

## Stop all digest email, in seconds

Sending is controlled by one `system_settings` row. A missing row means
sending is **on**. Flipping it needs no deploy and no restart, and survives
later deploys. Generation still runs; only the send stops. The row is read
before the run and again before each recipient, so flipping it also stops a
run that is already sending: whoever was already emailed stays emailed, and
nobody after the flip is.

```bash
# OFF
kubectl exec -i -n commonly-dev deploy/backend -c backend -- env NODE_PATH=/app/node_modules node -e '
const m = require("mongoose");
m.connect(process.env.MONGO_URI).then(async () => {
  await m.connection.db.collection("system_settings").updateOne(
    { key: "digest.sending" },
    { $set: { key: "digest.sending", value: { enabled: false }, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true });
  console.log("digest sending OFF"); process.exit(0);
});'
```

To turn it back on, run the same command with `enabled: true`, or delete the
row. If the row can't be read when a run starts, nothing is sent: the switch
fails closed. A read error partway through a run that started switched on is
treated as a blip, not a flip, so it doesn't stop the run; only a definite
`enabled: false` does. A run
logs `Digest email delivery skipped: switched off (digest.sending).` when it
starts switched off, and `Digest email delivery stopped mid-run: ...` when the
switch is flipped while it's sending.

## Before a change to digest content ships

Dry-run the content against live data, read-only (no Summary writes, no
sends). Read every recipient's lines, and split them into outside and internal
before trusting the change. Both content bugs found so far passed every unit
test and showed up only on live data:

- a support answer to another person in a public pod (#2267);
- a stranger's seeded onboarding checklist, "is pending" ×3 (2026-10-16).
