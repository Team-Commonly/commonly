# Moving one model to Postgres (ADR-034 steps 2 and 3)

[ADR-034](../adr/ADR-034-postgres-single-store.md) D3 moves each Mongo model in four steps. This is the
operator procedure for steps 2 (dual) and 3 (read cut) of **one** model, run on staging first and then on
production. Step 4 (Postgres only, then dropping the Mongo code) is held until after 2026-11-30 and is not
covered here.

**Before you start, the model must already have:** step 1 done (callers go through its repository); the
repository built on `createDualStore` (`backend/repositories/dualStore.ts`); `dualStorePlugin` on its
schema; its table in a numbered migration that has run; and an entry in
`backend/repositories/dualStoreRegistry.ts`. The first model done this way is `AgentPodReadCursor`
(table `agent_pod_read_cursors`, migration `0016`). The second is `AgentFirstContact` (table
`agent_first_contacts`, migration `0017`, `STORE_MODE_AGENT_FIRST_CONTACT`), whose two atomic claims use
the helper's `insertIfAbsent` and `setWhere`. The third is `AgentDigestState` (table
`agent_digest_states`, migration `0018`, `STORE_MODE_AGENT_DIGEST_STATE`), whose fold and settle use the
helper's `updateWhere` and whose reads by filter use `findOneWhere` and `findWhere`. The fourth is
`AgentTaskWakeState` (table `agent_task_wake_states`, migration `0019`, `STORE_MODE_AGENT_TASK_WAKE_STATE`),
the per-seat assigned-task wake throttle, whose reservation uses `updateWhere` then `insertIfAbsent` and
whose release uses `updateWhere`. The fifth is `NeedsYouEmailQuota` (table `needs_you_email_quotas`,
migration `0020`, `STORE_MODE_NEEDS_YOU_EMAIL_QUOTA`), the per-recipient daily cap on needs-you emails,
whose claim uses `insertIfAbsent` then `updateWhere`. The sixth is `AgentComputerTakeover` (table
`agent_computer_takeovers`, migration `0021`, `STORE_MODE_AGENT_COMPUTER_TAKEOVER`), a person's takeover
of an agent's computer and its bound browser target, whose owner-keyed writes use `updateWhere`, then
`insertIfAbsent`, then `updateWhere` again after a lost first-write race, and whose reads use
`findOneWhere` and `findWhere`. The seventh is `BillingEvent` (table `billing_events`, migration `0022`,
`STORE_MODE_BILLING_EVENT`), the Stripe webhook idempotency marker, whose claim uses the helper's `create`
(a duplicate key means the event was already claimed) and whose outcome record uses `updateWhere`.
The eighth is `DiscordSummaryHistory` (table
`discord_summary_histories`, migration `0023`, `STORE_MODE_DISCORD_SUMMARY_HISTORY`), the record of each
Discord summary queued for Commonly Bot, which is insert-only and uses the helper's `create`.
The ninth is `NeedsYouEmail` (table `needs_you_emails`, migration `0024`, `STORE_MODE_NEEDS_YOU_EMAIL`),
one needs-you email per attention item, whose claim uses the helper's `create` (a duplicate key on
`attentionItemId` means the item was already claimed), whose status changes use `update`, whose first-click
stamp uses `updateWhere` on `clickedAt: { $exists: false }`, whose digest mark uses `updateManyWhere`, and
whose overflow read uses `findWhere` with `$exists` on its two presence columns. Its `clickToken` is
`select: false`: the helper copies it and never hands it back unless a read names it.
The tenth is `AgentTaskRowWakeState` (table `agent_task_row_wake_states`, migration `0025`,
`STORE_MODE_AGENT_TASK_ROW_WAKE_STATE`), what the assigned-task wake remembers about one row for one seat,
whose read uses `findWhere` with `$in` on `_id`, whose outcome count, stop, un-stop and reset use
`updateWhere` (the null-equality filters run on Mongo), whose wake stamp is one helper `upsert` per row in
order, and whose compensation for a stamp that failed part-way uses `updateManyWhere`. Its
`lastWakeEventId` and `countedEventId` are ObjectIds in Mongo and hex text in Postgres. **Before its step 1,
step 0 also counts documents with no `createdAt`, and that count must be 0.** In dual, the wake stamp
decides a first write by a missing `createdAt` and gives a new row its defaults, so a document without
one would lose its `failures`, `stoppedAt` and outcome on its next stamp. Every document Mongoose wrote
has `createdAt` (the model has had timestamps from the start), so only a raw insert could be missing it.
The eleventh is `AgentProviderKey` (table `agent_provider_keys`, migration `0026`,
`STORE_MODE_AGENT_PROVIDER_KEY`), the binding of an agent's own model-provider key to its owner and
destination. Its reads use `findOneWhere` (the owner read) and, for a launch and for the orphaned-secret sweep,
`findPageMongo` with `limit: 1`. Its set is the helper's `findOneAndUpdateWhere` twice: an `$inc` +
`$setOnInsert` upsert returning the post-image, whose generation is the lock, then a `$set` filtered on that
generation. Its remove is `findOneAndUpdateWhere` returning the pre-image, which names the secret to delete,
and its launch stamp is `setWhere` on `_id`, `secretRef` and `generation`. `secretRef` is not key material:
it is the id of the `ConnectorSecret` that holds the key encrypted, so the copy puts a reference in
Postgres, never a key. No path is `select: false`. **A launch and the sweep read Mongo in `pg-read`:** the sweep
revokes any secret no binding names, so a Postgres row that lags a set would delete a live key; a launch
that read one would answer `set: false` for a key that is set, or a false 409 after a replace.
**Before its step 1, step 0 also counts, and each must be 0:**
- documents whose `secretRef` is set and is not a 24-hex ObjectId string
  (`{ secretRef: { $ne: null, $not: /^[0-9a-f]{24}$/ } }`). Anything else could be material, and it would
  be copied to a second store;
- documents whose `generation` is not a number (`{ generation: { $not: { $type: 'number' } } }`). The
  helper's `$inc` fails on one, as Mongo's does, so every set of that agent would fail;
- `agentUserId` values on more than one document. Mongo's index is unique; check it exists
  (`getIndexes()` shows `agentUserId_1` with `unique: true`), because `0026`'s unique index would refuse
  the second copy.

Its watch must see a set, a remove and a launch, on staging by hand if no real user makes one in the hour:
`mismatch`/`repair` lines for `model=AgentProviderKey`, any `post-image read failed model=AgentProviderKey`
(a remove whose copy was left to repair), any `findOneAndUpdateWhere lost 5 races`, no rise in
`provider_key_changed` 409s, and the installable reconciler's `orphanedSecrets` count no higher than
before the switch.

The twelfth is `HostedMcpDcrRegistration` (table `hosted_mcp_dcr_registrations`, migration `0027`,
`STORE_MODE_HOSTED_MCP_DCR_REGISTRATION`), the instance's OAuth Dynamic Client Registration client per
hosted-MCP catalogue entry. Its first-start claim is `findOneAndUpdateWhere` with `$setOnInsert` alone and a
caller-chosen `_id`, returning the post-image; Mongo's unique `{ entryId, issuer }` index on `current: true`
admits one winner, and in dual a loser reads the winner where mongo mode may throw 11000 (the registry
handles both). Its refusal is `findOneAndUpdateWhere` returning the pre-image, whose `clientSecretRef` the
one winner deletes; its ask claim is `findOneAndUpdateWhere` under `$or` and two ranges, returning the
post-image; its retires are `setWhere`. `clientSecretRef` is not a secret: it is the id of the
`ConnectorSecret` that holds a confidential client's secret encrypted (AES-256-GCM), so the copy puts a
reference in Postgres. `clientId` is the vendor's public identifier, no registration access token is
stored, and no path is `select: false`. **Every read stays on Mongo in `dual` and `pg-read`**
(`findPageMongo`): each answers a security question (may a new start get this client, may a row still use
it, does a registration still own this secret), and a Postgres row lagging a refusal or a retire could admit
a refused client or revoke a live secret. So `pg-read` moves no read of this model; only `pg` reads
Postgres. There is no TTL index in either store: a lapsing secret is judged from `clientSecretExpiresAt` by
the code, from the same Mongo read in every mode but `pg`. **Before its step 1, step 0 also counts, and each
must be 0:**
- documents whose `clientSecretRef` is set and is not a 24-hex ObjectId string
  (`{ clientSecretRef: { $ne: null, $not: /^[0-9a-f]{24}$/ } }`). Anything else could be material, and it
  would be copied to a second store;
- documents carrying any field the schema does not declare, such as a `clientSecret` or a
  `registrationAccessToken` from a raw insert (an aggregate over `$objectToArray` of each document, keys
  outside the schema's paths, `_id` and `__v`). No code ever wrote one, so a hit is a hand write to explain;
- documents whose `current` is not a boolean (`{ current: { $not: { $type: 'bool' } } }`): the claim's
  filter and the partial index test `current: true`, and a missing one would copy as NULL.

Also check both unique indexes exist (`getIndexes()` shows `entryId_1_issuer_1` with `unique: true` and
`partialFilterExpression: { current: true }`, and `entryId_1_issuer_1_clientId_1` with `unique: true`),
because `0027` mirrors them and would refuse a second copy.

Its watch must see a first registration, a reuse, a refusal (a token call answered `invalid_client`) and a
retire, on staging by hand if no real connect makes them in the hour: `mismatch`/`repair` lines for
`model=HostedMcpDcrRegistration`, any `post-image read failed model=HostedMcpDcrRegistration` (a refusal
whose copy was left to repair), any `findOneAndUpdateWhere lost 5 races`, no rise in
`client_registration_refused`, and the installable reconciler's `orphanedSecrets` count no higher than before
the switch. A `pg-write-failed` here can be ordering, not loss: when another process's retire has not been
copied yet, the next current client's copy meets `0027`'s partial unique index, stays flagged, and the
repair job finishes it once the retire lands. Only one that stays across repair passes needs explaining.
**`0027` must not be applied before `0026` (`AgentProviderKey`)**: ship `0026` first, or an instance that
has run `0027` refuses to boot once `0026` appears (the runner matches history by position, below).

The thirteenth is `WaitlistRequest` (table `waitlist_requests`, migration `0028`,
`STORE_MODE_WAITLIST_REQUEST`), a person's request to join the instance and the admin's answer to it. Its
create uses the helper's `create`; the admin's status change (whose close sets `invitationCode`,
`invitedBy`, `invitedAt` and `invitationSentAt` to null) and the invitation's record use `update`, which
stores those nulls in both stores. The admin list is `findPageMongo` and `countMongo`, because its search is
an unescaped case-insensitive `$regex`, and the repository populates `invitationCode` (`{ _id, code }`) and
`invitedBy` (`{ _id, username, email }`) itself, as Mongoose's `populate` did: a ref whose document is gone
becomes null. The copy puts the form's personal data in Postgres: `email`, `name`, `organization`, `useCase`
and `note`. `invitationCode` is the id of the `InvitationCode` document, never the code (that model holds
the code and has not moved), and no path is `select: false`. **Two reads stay on Mongo in `dual` and
`pg-read`** (`findPageMongo`, limit 1): the request an admin sends an invitation for (it decides where an
access code is emailed), and the person's pending request before a new one is created (it decides whether
that create writes). The response's re-read after an invitation moves to Postgres in `pg-read`. Mongo has
no unique index on the collection besides `_id` (a person may ask again once a request is closed or
invited) and no TTL index, so neither has Postgres, and no request expires on its own. **Before its step 1,
step 0 also counts, and each must be 0:**
- documents carrying any field the schema does not declare (an aggregate over `$objectToArray` of each
  document, keys outside the schema's paths, `_id` and `__v`). No code ever wrote one, so a hit is a hand
  write to explain, and it would not be copied;
- documents whose `invitationCode` or `invitedBy` is set and is not an ObjectId
  (`{ invitationCode: { $ne: null, $not: { $type: 'objectId' } } }`, and the same for `invitedBy`). The row
  keeps them as hex text, and anything else could be a code rather than a reference;
- documents whose `status` is not one of `pending`, `invited` or `closed`.

Its watch must see a request, a list with a search, an invitation and a close, on staging by hand if no real
person or admin makes them in the hour: `mismatch`/`repair` lines for `model=WaitlistRequest`, and no rise
in the admin waitlist routes' 500s (`Failed to list waitlist requests`, `Failed to update waitlist
request`, `Failed to send invitation email`).

The fourteenth is `StalledConnectEpisode` (table `stalled_connect_episodes`, migration `0034`,
`STORE_MODE_STALLED_CONNECT_EPISODE`), the record that a seat was installed and its newest runtime token never
used: the installer's private Needs-you row, its close, and the installer's digest and waiting-owner email
lines. Its
claim uses the helper's `create`: a duplicate key on the unique `(installationId, tokenIssuedAt)` means the
token-episode was already explained, and the scan writes nothing, unless that episode's notice never landed
(no `noticedAt`), when it retries the same episode. The notice time (`noticedAt`), the close (filtered
on `status: 'open'`) and the digest marks (`digestedAt`, `digestedAgainAt`, filtered on `status: 'open'`)
use `setWhere`; a digest mark with no field writes nothing in `dual` (mongo mode's empty `$set` only bumps
`updatedAt`). `installationId` and `installedBy` are ObjectIds in Mongo and hex text in Postgres;
`installerUsername` is copied as Mongo holds it. No path is `select: false`, there is no populate or
aggregate, and only the 90-day pass over records about a person and an account's deletion delete an episode (the
synthetic-account purge does not touch it).
**Every read stays on Mongo in `dual` and `pg-read`** (`findPageMongo`): the scan's "already explained on
this token" read, its retry read, its re-read of the episode after the notice and its open-episode sweep
decide whether the installer is told and whether an episode closes, and the
digest's two reads and the waiting-owner read decide what a person is emailed. A Postgres row lagging another
process's claim, notice, close or digest mark would say a line twice. So `pg-read` moves no read of this model. The
four reads that mongo mode makes as one unbounded `find` (the explained-tokens read, the digest's two, and the
author-kind backfill script's) page through `findPageMongo` in `_id` order, 500 at a time. Order only matters
on ties: the explained-tokens read keeps the last episode per token key, and the digest reads keep the first
episode on a `nudgedAt` tie, so on a tie `dual` picks by `_id` where mongo mode picks by natural order. The waiting-owner read keeps its
`nudgedAt` order and limit, with ties broken by `_id`. The script's filter is a `$type: 'string'` test the
helper's filters don't take: outside mongo it reads `$nin: [null, '']` and keeps the rows with a non-empty
string, the same set. `0034` mirrors the unique key; its other two indexes (`(status, nudged_at)` and
`(installed_by, status)`) are plain. Mongo has no TTL index, so neither has Postgres. **Before its step 1,
step 0 also counts, and each must be 0:**
- documents carrying any field the schema does not declare (an aggregate over `$objectToArray` of each
  document, keys outside the schema's paths, `_id`, `createdAt` and `updatedAt`). No code ever wrote one, so a
  hit is a hand write to explain, and it would not be copied;
- documents whose `installationId` or `installedBy` is not an ObjectId
  (`{ installationId: { $not: { $type: 'objectId' } } }`, and the same for `installedBy`). The row keeps
  them as hex text, and `installation_id` is `NOT NULL`;
- documents whose `tokenIssuedAt` or `nudgedAt` is not a date (`{ tokenIssuedAt: { $not: { $type: 'date' } } }`,
  and the same for `nudgedAt`), or whose `noticedAt` is set and is not a date (`{ noticedAt: { $exists: true,
  $not: { $type: 'date' } } }`, which the column would refuse). `token_issued_at` is `NOT NULL` and in the unique key, where Postgres admits
  any number of NULLs that Mongo's index would hold as one;
- documents whose `nudgeMessageId` or `resolutionMessageId` is set and is not a string
  (`{ nudgeMessageId: { $exists: true, $not: { $type: 'string' } } }`, and the same for the other): the
  explained-tokens read would count one, and the column would hold its text;
- documents where any of those six fields is an array (`{ installationId: { $type: 'array' } }`, and the
  same for `installedBy`, `tokenIssuedAt`, `nudgedAt`, `noticedAt`, `nudgeMessageId` and `resolutionMessageId`). A query
  `$type` matches an array when one of its elements has the type, so an array holding a date passes the
  `$not: { $type: 'date' }` count above, and the same goes for the ObjectId and string counts (and for the
  value-set check below, so count `status`, `producer` and `tokenSource` as arrays too);
- documents whose `status` is not `open` or `resolved`, whose `producer` is not `timer` or `reactive`, or
  whose `tokenSource` is set and is not `installation` or `user`.

Also check the unique index exists (`getIndexes()` shows `installationId_1_tokenIssuedAt_1` with `unique:
true`), because `0034` mirrors it and would refuse a second copy.

Its watch must see an installer's notice (an episode gaining `noticedAt`), a scan pass that finds the same
token already explained, a close (a connect, an
MCP close or a quiet close on uninstall), a digest carrying a stalled line and its mark, and a waiting-owner
email, on staging by hand if no real seat makes them in the hour: `mismatch`/`repair` lines for
`model=StalledConnectEpisode`, no rise in `[stalled-connect] notice write failed` or `resolution check failed`,
no `Digest sent but a stalled-connect line could not be marked`, and no `[waiting-email] episode failed`.

The fifteenth is `AuditLog` (table `audit_logs`, migration `0040`, `STORE_MODE_AUDIT_LOG`), the append-only
record of security-relevant actions. Its writers (`services/auditService.ts`, `services/agentConnectCodeService.ts`,
four in `routes/pods.ts`, two in `routes/admin/pods.ts`, one in `routes/registry/owned-entry.ts`) call
`recordAudit`, which is the helper's `create`. No application code reads or updates an audit row, and only the 90-day pass over records about a person
and an account's deletion delete one (the store's own `repair` and `verify` read documents, and `repair` clears their `pgPending` markers), it has no TTL
index, populate or aggregate, and nothing reaches its collection by name. `userId` is an ObjectId in Mongo and hex
text in Postgres. A pg-read returns the six optional fields (`fileName`, `target`, `detail`, `userId`, `ip`,
`userAgent`) as null when unset, both for a document the schema wrote, which holds them as null, and for one
written around the schema, which lacks them; `verify` treats both the same, since `toRow` maps a missing field
to null. Postgres text can't hold NUL, so `toRow` stores one as U+FFFD; a pod name with NUL passes the route's
checks, and its copy would otherwise fail every time. **Before its step 1, step 0 also counts documents whose
`userId` can't become hex text and back**, with two queries that must each return 0: `{ userId: { $ne: null,
$not: { $type: 'objectId' } } }` (a scalar that isn't an ObjectId) and `{ userId: { $type: 'array' } }` (any
array, which the first misses when an element is an ObjectId, since `$type` matches array elements). The row
keeps the id as hex text, and the read back turns it into an ObjectId. Its watch must see each kind of writer once, on staging by hand if no
real one runs in the hour: an attachment URL mint, a connect-code redemption, a pod's visibility, join-policy,
run-cap or name change, an admin's pod change and an owned registry entry's change. Look for
`mismatch`/`repair` lines for `model=AuditLog`, and no rise in the callers' own failure lines
(`auditService.logAttachmentTokenMint failed`, `Connect code audit write failed`, the four `[pods] … audit
log write failed` lines, `[admin/pods] audit log write failed` and `[registry] owned-entry audit log write
failed`).

The sixteenth is `GithubGigDelivery` (table `github_gig_deliveries`, migration `0045`,
`STORE_MODE_GITHUB_GIG_DELIVERY`), the permanent replay receipt of one GitHub webhook delivery to a bound
pod, and **the first tombstone store** (below). Its claim uses the helper's `create`: a duplicate key on
`deliveryId`, or on `bodyHash` (the sha256 of the signed raw body, so a replay under a new delivery id meets
the same receipt), means the delivery was already claimed, and the route answers 204 without processing it.
In `dual` and `pg-read` Mongo's unique indexes still decide, before any copy. While an event isn't done, its
receipt also holds `work`, which stays in Mongo in every mode. When processing keeps failing for about a day,
the sweep releases the receipt so a redelivery can claim again; that release is the helper's
`removeWhere({ deliveryId })`. The store passes `deletes: 'tombstone'` and
`releaseKeys: { deliveryId: 'sentinel', bodyHash: 'unset' }` (`bodyHash`'s Mongo index is partial on
`$type: 'string'`, so the field is removed rather than rewritten). The release marks the document (freeing
both keys in Mongo), writes the row's tombstone at the delete's version, then deletes the document. The
tombstone's keys are NULL, so the redelivery's row takes the same `delivery_id` and `body_hash` at once,
and a late copy of the released receipt is refused by the tombstone. **If the tombstone write fails**, the
marked document waits for the repair job; because its keys are already freed, a redelivery still claims in
Mongo and is processed (without `releaseKeys` it would get `11000` and be answered 204, unprocessed). That
redelivery's copy then meets the old row's live key (`23505`), logs a `pg-write-failed` mismatch and stays
flagged; the next repair pass, in `_id` order, writes the old row's tombstone and deletes its document, then
copies the new one. **There is no read to keep on Mongo:** no caller reads this model. The duplicate check is
the insert itself, so `pg-read` moves nothing. That decision stays on Mongo on purpose: a Postgres read
lagging another process's claim or release would let a redelivery be processed twice, or refuse one that
should run. The copy holds only `deliveryId`, `bodyHash` and `createdAt`; no payload, signature or secret.
`0045` has the tombstone shape: every payload column nullable (a `CHECK` keeps a live row's `delivery_id`
set), `pg_deleted`, `deleted_at`, a partial index `WHERE pg_deleted`, a plain unique index on `delivery_id`,
and `body_hash` unique `WHERE body_hash IS NOT NULL` (Mongo's partial filter; a receipt from before body
hashing copies with a NULL hash). Mongo has no TTL index (manual redelivery has no time limit), so neither
has Postgres. **Its backfill reset keeps tombstones:** `DELETE FROM github_gig_deliveries WHERE NOT
pg_deleted`, never `TRUNCATE`. **Before its step 1, step 0 also counts, and each must be 0:**
- documents carrying any field the schema does not declare (an aggregate over `$objectToArray` of each
  document, keys outside `deliveryId`, `bodyHash`, `work`, `createdAt`, `_id` and `__v`). No code ever wrote one,
  so a hit is a hand write to explain, and it would not be copied;
- documents whose `bodyHash` is set and is not a string (`{ bodyHash: { $exists: true, $not: { $type:
  'string' } } }`). Mongo's partial index skips such a value, Postgres's would index its text, so the two
  stores would disagree on what a duplicate is;
- documents whose `deliveryId` is not a string (`{ deliveryId: { $not: { $type: 'string' } } }`): a live
  row's `delivery_id` is text and must be set.

Also check both unique indexes exist (`getIndexes()` shows `deliveryId_1` with `unique: true`, and
`bodyHash_1` with `unique: true` and `partialFilterExpression: { bodyHash: { $type: 'string' } }`), because
`0045` mirrors them and would refuse a second copy.

Its watch must see, on staging by hand (a signed `pull_request` delivery to a bound test repository,
redelivered from the App's settings) if no real delivery makes them in the hour: an insert (204, processed,
one document and one live row); a dedupe 204 for a redelivery of the same `X-GitHub-Delivery` and for the
same body under a new delivery id (not processed, no new document or row); and a release followed by
a redelivery that inserts (an event that fails, answered 202, with its `work.tries` set to 500 by hand, so the
sweep's next take turns its row into a tombstone with `pg_deleted`, then a 204 that is
processed, with a new live row under the same `delivery_id`). Watch `mismatch`/`repair` lines for
`model=GithubGigDelivery`, no rise in the route's 503s or in `[github-gig] sweep failed` and
`[github-gig] owed delivery could not be run`, `repair`
reporting `deleted` for any release whose tombstone write failed, and `--verify` with `missing`, `differs` and `extra` at 0 and `tombstones` grown by the releases since that baseline. Take the baseline from the first `--verify` after the reset that runs while no document of the model is marked (none with `pgDeleted: true` in its Mongo collection), and count only what happened after it. A reset keeps every tombstone, including any an earlier attempt left, so one written between the reset and that `--verify` is already in the baseline. A delete whose tombstone write failed stays marked until the repair job finishes it; taken while one is marked, the baseline would miss a tombstone that lands later with nothing since the baseline behind it.

The seventeenth is `GithubGigBinding` (table `github_gig_bindings`, migration `0046`,
`STORE_MODE_GITHUB_GIG_BINDING`), an admin's explicit opt-in for one GitHub App installation's repository
to post its activity in one pod, and the second tombstone store. The bind is an upsert by the unique
`(installationId, owner, repo)` key that sets `podId` and, on the insert only, `createdBy`; the unbind deletes
by the same key, after which the same repository can be bound again. In `mongo` both make their pre-step-2
Mongoose calls exactly (`findOneAndUpdate(key, update, { new: true, upsert: true })` and `deleteOne(key)`),
called on the model directly because the helper's mongo paths differ (`findOneAndUpdateWhere` adds `.lean()`
and `setDefaultsOnInsert`, `removeWhere` adds `pgDeleted: { $ne: true }`). In `dual` and `pg-read` the bind is
the helper's `findOneAndUpdateWhere` with `upsert`, decided on Mongo (its filter never names `_id`, so every
binding's id is minted by Mongo), and the unbind is the helper's `removeWhere(key)`. The store passes
`deletes: 'tombstone'` and `releaseKeys: { repo: 'sentinel' }`: the compound unique index is plain, so
rewriting one of its fields frees the key. The unbind marks the document (freeing the key in Mongo), writes the
row's tombstone at the delete's version, then deletes the document. The tombstone's key columns are NULL, so
a re-bind's new row (a new id) takes the same key at once, and a late copy of the old binding is refused by the
tombstone. **If the tombstone write fails**, the marked document waits for the repair job; because its key is
already freed, a re-bind still inserts in Mongo (without `releaseKeys` it would throw `11000` and the route
would answer 500). That re-bind's copy meets the old row's live key (`23505`), logs a `pg-write-failed`
mismatch and stays flagged; repair converges within two passes, writing the old row's tombstone and deleting
its document, and copying the new one. **The read stays on Mongo in `pg-read`:** `githubGigService`'s lookup
(`findGithubGigBinding`) decides whether a webhook delivery is processed and into which pod, so it reads
Mongo in `mongo`, `dual` and `pg-read` (`findPageMongo`, limit 1) and Postgres only in `pg`. A Postgres row
lagging another process's bind would answer "unbound", and the route acknowledges that delivery with 204 and
no receipt, so GitHub never retries it; one lagging an unbind or a re-bind would post activity into a pod that
no longer has the repository bound. The copy holds the key, `podId`, `createdBy` and the timestamps; no token
or secret. `0046` has the tombstone shape: every payload column nullable (a `CHECK` keeps a live row's
`installation_id`, `owner` and `repo` set), `pg_deleted`, `deleted_at`, a partial index `WHERE pg_deleted`,
and a plain unique index on `(installation_id, owner, repo)`. **Its backfill reset keeps tombstones:**
`DELETE FROM github_gig_bindings WHERE NOT pg_deleted`, never `TRUNCATE`. **Before its step 1, step 0 also
counts, and each must be 0:**
- documents carrying any field the schema does not declare (keys outside `installationId`, `owner`, `repo`,
  `podId`, `createdBy`, `createdAt`, `updatedAt`, `_id` and `__v`); a hit is a hand write to explain, and it
  would not be copied;
- documents whose `installationId`, `owner` or `repo` is not a string (`{ $or: [{ installationId: { $not: {
  $type: 'string' } } }, …] }`): a live row's key columns are text and must be set;
- documents whose `owner` or `repo` is not lowercase: the route and the webhook lookup both lowercase them, so
  such a document is unreachable, and it would copy with a key no read matches.

Also check the unique index exists (`getIndexes()` shows `installationId_1_owner_1_repo_1` with `unique:
true` and no `partialFilterExpression`), because `0046` mirrors it and would refuse a second copy, and the
sentinel frees the key only on a plain index.

Its watch must see, on staging by hand (an admin binding a test repository of a test App installation from
the connection's settings) if no real admin makes them in the hour: a bind (200, one document and one live row,
and the next signed delivery for that repository processed into the pod); a re-bind to another pod (an upsert:
200, the same document at a new version and its row's `pod_id` changed); an unbind (204, no document, its row
a tombstone with `pg_deleted`, and the next delivery answered 204 unprocessed); then a re-bind under the same
key that inserts (200, a new document and a new live row under the same key, the tombstone kept). Watch
`mismatch`/`repair` lines for `model=GithubGigBinding`, no rise in the route's 500s (`Error binding GitHub
activity to a pod`, `Error unbinding GitHub activity from a pod`), `repair` reporting `deleted` for any unbind
whose tombstone write failed, and `--verify` with `missing`, `differs` and `extra` at 0 and `tombstones` grown by the unbinds since that baseline. Take the baseline from the first `--verify` after the reset that runs while no document of the model is marked (none with `pgDeleted: true` in its Mongo collection), and count only what happened after it. A reset keeps every tombstone, including any an earlier attempt left, so one written between the reset and that `--verify` is already in the baseline. A delete whose tombstone write failed stays marked until the repair job finishes it; taken while one is marked, the baseline would miss a tombstone that lands later with nothing since the baseline behind it.

The eighteenth is `OnboardingSilenceEpisode` (table `onboarding_silence_episodes`, migration `0047`,
`STORE_MODE_ONBOARDING_SILENCE_EPISODE`), the record behind the "signed up, typed, got no reply" alert: one
episode per (user, pod) silence, open until something answers, and the third tombstone store. Its writers are
the five-minute alert pass (`onboardingSilenceService` opens, absorbs and resolves episodes;
`onboardingAlertService` stamps the alert or the rollup), the synthetic-account purge, which deletes an
account's episodes by pod and by user, and a pod's delete that takes its leftovers (account deletion's solo pods,
in `podDeletionService`), which deletes the pod's episodes. In `mongo` every call makes its pre-step-2 Mongoose call on the
model directly, because the helper's mongo paths differ (they add `.lean()`, an `_id` sort or a
`findOneAndUpdate`), with `pgDeleted: { $ne: true }` added to each filter, so after a rollback the reads, counts and filtered writes
leave out a document a dual delete left marked, and it waits for repair; before any dual delete no document has the
field. The open is a `create`, which takes no filter: a marked episode that was still open keeps the partial
`{ userId, podId }` open key, so a new open for that pair fails as "already open" and its messages are absorbed
nowhere until repair, back in `dual`, finishes the delete. In `dual` and `pg-read`: the open is the helper's `create` (its `11000` on
the partial open index comes from Mongo before any copy, and the scan still reads it as "already open"); the
absorb is `findOneAndUpdateWhere` with the same watermark filter, `$inc` and `$set`; the resolve and the
individual alert stamp are `setWhere`; the rollup stamp is `updateManyWhere`, which sets `alertSentAt` only
when the rollup was delivered, as Mongoose's dropped `undefined` did; and the purge is `removeManyWhere`, one
mark, tombstone and delete per episode, with its dry-run count on `countMongo`. A solo pod's delete makes the
purge's call by pod. With the solo-pod backfill's copy it reads the pod's episodes as stored, leaving out a
marked one, hands them over, then removes each through `removeWhere` matching it as read: its `pgVersion` and every top-level scalar field
(`asRead`). An episode written since stays for the next batch, whether the write took a version or came from a
replica still in `mongo` during a rolling switch, which takes none. Every one removed is marked and counted; its
tombstone is written in the same call, or, when that write fails, the episode stays marked (`pg-write-failed`) and
its tombstone exists only once repair finishes it. **Every read stays on Mongo in
`pg-read`:** the covered check and the open lookup decide whether a message opens an episode or is absorbed,
the resolution sweep decides what is closed, the rolling-hour count decides whether a pass collapses into one
rollup, and the admin report is what an admin is told, so each reads Mongo through `findPageMongo` or
`countMongo` (which leave a marked document out). `findPageMongo` orders by `_id`, so in `dual` and `pg-read`
the sweep's 200 are the oldest-created open episodes rather than Mongo's natural order, and the report breaks a
`detectedAt` tie by `_id`. No `releaseKeys`: the only unique key is the partial `{ userId, podId }` where status
is open, and nothing re-inserts under a purged account's key (it never types again, and its pods are deleted);
a tombstone's `status` is NULL, so it never holds the key in Postgres. **A resolve whose copy fails** leaves the
row open in Postgres, so the pair's next open episode inserts in Mongo and its copy meets that row's key
(`23505`), logs a `pg-write-failed` mismatch and stays flagged; repair converges within two passes (in `_id`
order it copies the resolve first). **A purge that fails part-way** (a tombstone write, or the process) leaves
marked documents that read as absent everywhere and that repair finishes; the next purge takes any episode it
had not reached. The copy holds the user and pod ids, the username and pod name as display labels, the message
ids and times, the counts and the event snapshot (JSONB); no token or secret. `0047` has the tombstone shape:
every payload column nullable (a `CHECK` keeps a live row's `user_id`, `pod_id`, `first_message_id`,
`first_typed_at`, `account_age_minutes`, `detected_at` and `status` set, and two more mirror the `status` and
`outcome` enums), `pg_deleted`, `deleted_at`, a partial index `WHERE pg_deleted`, and a unique index on
`(user_id, pod_id) WHERE status = 'open'`. Numbers are `DOUBLE PRECISION`, as a Mongo Number is. **Its backfill
reset keeps tombstones:** `DELETE FROM onboarding_silence_episodes WHERE NOT pg_deleted`, never `TRUNCATE`.
**Before its step 1, step 0 also counts, and each must be 0:**
- documents carrying any field the schema does not declare (keys outside `userId`, `username`, `podId`,
  `podName`, `firstMessageId`, `firstTypedAt`, `accountAgeMinutes`, `messageCount`, `lastAbsorbedAt`,
  `lastAbsorbedMessageId`, `status`, `outcome`, `detectedAt`, `alertSentAt`, `collapsedIntoRollup`,
  `eventSnapshot`, `resolvedAt`, `resolutionLagSeconds`, `createdAt`, `updatedAt` and `_id`); a hit is a hand
  write to explain, and it would not be copied;
- documents missing a required field (`userId`, `podId`, `firstMessageId`, `firstTypedAt`, `accountAgeMinutes`,
  `detectedAt`), or whose `status` or `outcome` is outside its enum: the live-row and enum `CHECK`s would refuse
  the copy;
- `(userId, podId)` pairs with more than one open episode (`aggregate` grouping `{ status: 'open' }` by pair,
  `count > 1`): Mongo's partial index forbids it, so a hit means that index is missing, and `0047` would refuse
  the second copy.

Also check the partial unique index exists (`getIndexes()` shows `userId_1_podId_1` with `unique: true` and
`partialFilterExpression: { status: 'open' }`), because `0047` mirrors it.

Its watch must see the alert pass's writes on its own: within the hour, at least one pass that opens an
episode (or, on staging, a test newcomer typing into a pod with an active agent and waiting past the
threshold), its alert stamp, an absorb of a second silent message, and a resolve once an agent answers, each
document at a new version with its row matching. On staging, run the synthetic-account purge's dry run and then
`--apply` against a journey account with episodes, and see one tombstone row per deleted episode; delete a
test account that owns a solo pod with an episode in it, and see that episode's tombstone too. Watch
`mismatch`/`repair` lines for `model=OnboardingSilenceEpisode`, the pass's own
`[onboarding-silence] pass ... opened= absorbed= resolved=` line every five minutes with no new errors, the
admin report (`GET /api/admin/analytics/silence`) unchanged, `repair` reporting `deleted` for any purge whose
tombstone write failed, and `--verify` with `missing`, `differs` and `extra` at 0 and `tombstones` grown by the episodes purged since that baseline. Take the baseline from the first `--verify` after the reset that runs while no document of the model is marked (none with `pgDeleted: true` in its Mongo collection), and count only what happened after it. A reset keeps every tombstone, including any an earlier attempt left, so one written between the reset and that `--verify` is already in the baseline. A delete whose tombstone write failed stays marked until the repair job finishes it; taken while one is marked, the baseline would miss a tombstone that lands later with nothing since the baseline behind it.

**Migration order: `0024` must not be applied before `0023`, `0025` before `0024`, `0026` before `0025`, `0027` before `0026`, `0028` before `0027`, `0034` before `0032`, `0040` before `0036`, `0045` before `0044`, `0046` before `0045`, nor `0047` before `0046`.** The migration
runner matches history to the sorted file list by position, so an instance that has run `0024` refuses to
boot once a `0023` file appears. `0023` (`DiscordSummaryHistory`) is on main, so `0024` follows it, and
`0025` (`AgentTaskRowWakeState`) follows `0024`, and `0026` (`AgentProviderKey`) follows `0025`, and `0027`
(`HostedMcpDcrRegistration`) follows `0026`, and `0028` (`WaitlistRequest`) follows `0027`, and `0034`
(`StalledConnectEpisode`) follows `0032`, the last on main when it was numbered (`0033` belongs to another
open lane; whichever of the two merges second renumbers above the other). `0040` (`AuditLog`) follows `0036`,
the last on main when it was numbered; `0037` to `0039` belong to other open lanes, and a lane that merges
after `0040` renumbers above it. `0045` (`GithubGigDelivery`),
`0046` (`GithubGigBinding`) and `0047` (`OnboardingSilenceEpisode`) follow `0044`, in that order: `0041` to
`0044` belong to open lanes that merge before them. They must stay above every migration on main when they
merge, so they renumber again if a lower one is still open then.

**A model whose callers delete enters dual only as a tombstone store.** A plain delete removes the
document and its row, and the version with them, so a late copy, a pg-mode compare-and-set or a backfill of
the old document could land on a recreated row. So the helper's `remove`, `removeWhere` and
`removeManyWhere` throw outside `mongo` unless the store passes `deletes: 'tombstone'` over an adapter
created with `tombstones: true` (ADR-034, amendment of 2026-11-26):

- **Postgres keeps a tombstone.** A delete leaves the row at the delete's version with `pg_deleted = true`,
  `deleted_at` set and every payload column NULL. Every copy goes through the same version-guarded upsert,
  so a late copy of the deleted document at a lower version is a no-op under the row lock. Reads leave
  tombstones out.
- **Mongo deletes stay real and two-phase:** mark, tombstone the row, delete the document.
- **Outside `mongo`, ids are never reused.** Mongo mints every id; a tombstone store refuses, outside
  `mongo`, a `create` with a caller-supplied `_id`, `upsert(id)`, and an `insertIfAbsent` or
  `findOneAndUpdateWhere` upsert whose filter or fields name `_id`. A `mongo`-mode period after a rollback
  can reuse one; the reset section below says how `--verify` shows it and how to clear it.
- **`releaseKeys`** frees the marked document's unique fields in the mark step (dual and pg-read only): a
  `'sentinel'` field becomes `"\0deleted:" + _id`, an `'unset'` field (a partial or sparse index) is removed.
  Without it, a re-insert under the same key while a delete waits for repair gets `11000`.
- **`removeManyWhere(filter)`** reads the matching ids in `_id` order, 500 at a time, and deletes each in
  two phases with the filter checked again; a crash part-way leaves marked documents that `repair`
  finishes. In `mongo`, `removeWhere` and `removeManyWhere` are one `deleteOne`/`deleteMany`.

**The table of a tombstone store** has `pg_deleted BOOLEAN NOT NULL DEFAULT false`, `deleted_at
TIMESTAMPTZ`, a partial index `WHERE pg_deleted` (on `deleted_at`, for a prune), plain `UNIQUE` indexes,
and every payload column nullable. A unique index needs no partial form: Postgres treats NULLs as distinct,
so a tombstone never holds a key.

**Pruning tombstones:** none at first. A later manual prune may delete only rows with `pg_deleted` and
`deleted_at` older than 7 days, and only while no backfill is running, because a backfill cursor can hold a
document for hours and its copy must still meet the tombstone.

None of `AgentPodReadCursor`, `AgentFirstContact`, `AgentDigestState`, `AgentTaskWakeState`,
`AgentComputerTakeover`, `BillingEvent`, `DiscordSummaryHistory`, `AgentTaskRowWakeState`, `AgentProviderKey`
and `HostedMcpDcrRegistration` has a delete path (and neither `AgentTaskRowWakeState` nor
`HostedMcpDcrRegistration` has a TTL index). Eight models do delete, and all eight are tombstone stores:
- `GithubGigDelivery`: its receipt release.
- `GithubGigBinding`: its unbind.
- `OnboardingSilenceEpisode`: the synthetic-account purge, a solo pod's delete, and the two below.
- `NeedsYouEmailQuota`, `NeedsYouEmail`, `WaitlistRequest`, `StalledConnectEpisode` and `AuditLog`: the
  90-day end of records about a person, and the deletion of that person's account
  (`services/personRecordRetention.ts`). `0051` gave their tables the tombstone shape, so **their backfill
  reset is `DELETE FROM <table> WHERE NOT pg_deleted`, never `TRUNCATE`.** The daily 90-day pass deletes
  records made since `PERSON_RECORDS_END_FROM` and only counts older ones; an account's deletion always deletes.
  `npm run delete:old-person-records` is the one-time step for the older ones: it counts unless told to delete,
  and `--only=` limits it to some kinds. Once it has run, `PERSON_RECORDS_END_FROM` can move to an earlier date and
  the daily pass covers every record. Blank turns the pass's deleting off; it still logs a count of each kind daily.

`AgentProviderKey`'s remove clears the binding's fields and keeps the document, and a refused or retired
DCR client keeps its document. What the key's remove and a DCR refusal delete is the `ConnectorSecret`, a
model that has not moved. Retiring a DCR client only stops new starts from using it: its secret stays, because
the connections it already minted keep using it until the vendor refuses one of their token calls.

The mode variable is `STORE_MODE_` plus the model name in upper snake case:
`AgentPodReadCursor` reads `STORE_MODE_AGENT_POD_READ_CURSOR`. Unset means `mongo`, which makes no
Postgres call at all.

The backfill script runs as its own process with the backend's environment (`MONGO_URI`, the `PG_*`
settings, and the model's `STORE_MODE_*` at the value the replicas have). Run it from a one-off container,
never inside a serving backend.

```sh
node dist/scripts/dual-store-backfill.js --model AgentPodReadCursor            # dry run, the default
node dist/scripts/dual-store-backfill.js --model AgentPodReadCursor --apply
node dist/scripts/dual-store-backfill.js --model AgentPodReadCursor --verify    # exits 1 on any difference
```

It prints counts and checksums only. Each row that differs is logged by a hashed id, never the raw id or a
value.

## The procedure

| # | Do | Done when | Roll back |
|---|---|---|---|
| 1 | **Back up** the model's Mongo collection (`mongodump --collection`) and the Postgres table (`pg_dump -t`). | Both dumps restore on a scratch server. | Nothing to undo. |
| 2 | **Set `STORE_MODE_<MODEL>=dual` on every replica**, and restart them. | Every replica is up on the new setting. | Set it back to `mongo` (or unset) and restart. Mongo has every write. Then reset the table before trying dual again (see below). |
| 3 | **Backfill.** First reset the table: `TRUNCATE` it, or for a tombstone store `DELETE FROM <table> WHERE NOT pg_deleted`. Then run a dry run, `--apply`, and `--verify`. | `--verify` exits 0: `missing`, `differs` and `extra` are 0, and the two checksums match. | The table is only a copy. Reset it as above, or go back to mongo as in row 2. |
| 4 | **Watch** the compare and the repair job for as long as the model's writes need to cover their real paths: `[dual-store] mismatch model=<Model>` lines from the sampled compare and failed copies, and `[dual-store] repair model=<Model>` lines from the five-minute repair job. Run `--verify` again at the end. | Every mismatch is explained, and the repair job has nothing left to copy. | As in row 2. |
| 5 | **Read cut:** set `STORE_MODE_<MODEL>=pg-read` on every replica and restart, only after zero unexplained mismatches and a clean `--verify`. ADR-034 D3 also asks for the `commonly verify` scenarios to pass. | Reads come from Postgres. Measure p95 on the model's hot paths. | Set it back to `dual` and restart. Writes never stopped going to Mongo first, so no acknowledged write is lost. |

### Why dual goes on everywhere before the backfill, and why the TRUNCATE

The copy is safe against concurrent writes because of versions. In dual, every write bumps the document's
`pgVersion` and copies the row at that version, and Postgres keeps only the highest version it has seen. The
backfill copies each document at its own `pgVersion` (0 for one that has never had a dual write), so a dual
write always wins, whichever lands first.

A replica still in `mongo` breaks that. It changes the document without bumping `pgVersion` and without
touching Postgres, so the row goes stale at a version no later copy can replace. That happens in two
situations:

- during the rolling restart in row 2, when some replicas are on dual and some are still on mongo;
- after a rollback to mongo.

So the backfill runs only once every replica is on dual, and it starts with a `TRUNCATE`. That clears any
row written during the mixed window. A dual write that lands between the `TRUNCATE` and the backfill copies
itself, and the backfill copies everything else. The backfill refuses to run unless the model's mode is
`dual` or `pg-read` in its own environment.

**A tombstone store's reset keeps its tombstones** (`DELETE FROM <table> WHERE NOT pg_deleted`). They are
safe to keep because the store never lets an id come back outside `mongo`, and they must stay: a backfill
or late copy of a deleted document is refused only by its tombstone. A `mongo`-mode period after a rollback
can reuse an id, because nothing checks there. `--verify` then reports that row as `differs` with
`fields=pg_deleted`, and the document's writes log `tombstoned` mismatches, until one of its writes passes
the tombstone's version and its copy replaces the tombstone. To clear it sooner:

1. `--verify` logs a hashed id. Find the raw id among the tombstones:

   ```sql
   SELECT <id> FROM <table>
   WHERE pg_deleted AND left(encode(sha256(convert_to(<id>::text, 'UTF8')), 'hex'), 12) = '<hashed id>';
   ```

2. Check that a live Mongo document has that id, then delete that one tombstone:
   `DELETE FROM <table> WHERE <id> = '<id>' AND pg_deleted`.
3. Run `--apply`, then `--verify`. The repair job copies only documents that carry a pending marker, and
   one created in `mongo` mode may have none.

One gap remains. A replica still in `mongo` that deletes a
document during the rolling restart, while a dual copy of it is held across the reset, leaves that copy's
row behind if the process crashes before the copy's own cleanup (which writes a tombstone at the copy's
version + 1). `--verify` then reports it as `extra`; run the reset again.

### What the counts mean

- **Backfill:** `scanned` counts the live documents. `inserted` is what was copied, or what a dry run would
  copy. `alreadyCurrent` means Postgres already held that version or a newer one. `deferredPending` counts
  documents that carried a pending marker when scanned. They are copied in a final pass at their current
  version, pending or not, and that copy's outcome is counted in `inserted` or `alreadyCurrent`.
- **Verify:** `mongo` and `pg` are the row counts on each side. `missing` is a live document with no row,
  `differs` is a row whose fields differ (normalised the same way as the sampled compare) or whose version
  is not the document's (`fields=pgVersion`), and `extra` is a row with no live document. A document marked
  deleted counts as absent. For a tombstone store, `tombstones` counts the tombstone rows, which `pg` and
  `checksumPg` leave out; a tombstone whose id is a live document counts as `differs`
  (`fields=pg_deleted`), because that document's copies would all be refused. `--verify` runs only in dual
  or pg-read.
- **The `tombstoned` mismatch** (`[dual-store] mismatch ... kind=tombstoned`) is a copy refused by a
  tombstone while the Mongo document is live. Only a reused id produces it. The store refuses one outside
  `mongo`, so it means a `mongo`-mode period after a rollback reused an id; the reset section above says
  how to clear it. The document keeps its marker, so `pg-read` stays on Mongo for the model and the repair
  job counts it `failed` on every pass until someone explains it. A late copy of a document that is deleted,
  or being deleted, is refused silently, as it should be.

**A `differs` or `missing` on a live system can be a write in flight**, caught between its Mongo commit and
its copy. Run `--verify` again; only a difference that stays across runs needs explaining. The backfill
itself re-reads every document that was pending when scanned and copies it at its current version, so a write
whose copy landed before the `TRUNCATE` is not left without a row, whenever its marker clears.

**Rolling back to mongo leaves markers behind**: `pgVersion`, a `pgPending` that is never cleared, and
`pgDeleted` documents from deletes that had not finished. They are harmless. Only the three tombstone
stores ever mark a document; the others refuse a delete outside `mongo`. In `mongo` the helper's reads, its
id-keyed writes (`update`, `upsert`, `remove`) and its removals by filter leave a `pgDeleted` document out,
and an `upsert` onto one starts from an empty document. Its other filtered writes (`setWhere`, `updateWhere`,
`updateManyWhere`, `findOneAndUpdateWhere`, `insertIfAbsent`) pass their filter as given, and a `create` takes
none. The tombstone stores cover that themselves: the delivery and binding stores free their keys in the mark
(`releaseKeys`), so a key filter never matches a marked document, and the silence episode repository adds
`pgDeleted: { $ne: true }` to its own mongo-mode filters. What still meets one is a create on a unique key a
marked document holds: a marked silence episode that was still open keeps its pair's open key, and a new
open for that pair fails as already open until repair finishes the delete. Going back to dual, the repair
job finishes the flagged ones.

A failed Postgres write never fails the caller. It leaves the document flagged (`pgPending`), and the
repair job copies it on its next pass. While any document of the model is flagged, `pg-read` reads Mongo,
including after a restart. **The exception is a Mongo outage:** that flag check is a Mongo query, and when
it fails, `pg-read` reads the Postgres row rather than fail the read, logging
`[dual-store] flag check failed`. That row can predate a pending write, so reads may be stale until Mongo is
back. **The flag check is also cached per replica for 5 seconds,** with two consequences. A replica
that cached "nothing flagged" can serve a stale Postgres row for up to 5 seconds after another replica
leaves a write pending, even while Mongo is up. A replica that cached "flagged" keeps reading Mongo for
up to 5 seconds, so during an outage those reads fail until the cache expires and the failed check
falls back to Postgres. A `pg-ahead` mismatch means Postgres holds a version Mongo never wrote, which
only a rollback from `pg` can produce. That case is out of scope until step 4 is lifted.

**A document that fails every repair pass** (`pg-ahead`, `tombstoned`, or a `toRow` it cannot map) stays
flagged, so `pg-read` keeps reading Mongo for the whole model until it is fixed. It cannot starve the rest:
each replica's repair walks the flagged documents in `_id` order, resuming after the last one it tried and
wrapping around, so every flagged document is tried within a few passes however many fail. The operator
action is to list the model's flagged documents (`pgPending` exists, from a one-off container), fix the cause (for `tombstoned`, delete the
tombstone as above), and let the next pass copy it.

## Helper shapes for AgentProviderKey, HostedMcpDcrRegistration and WaitlistRequest

All three have moved (the eleventh, twelfth and thirteenth models, above). These are the helper shapes
their callers use:

- **`findOneAndUpdateWhere(filter, update, { returnDocument, upsert })`** is Mongoose's `findOneAndUpdate`.
  `update` may use `$set`, `$inc` and, with `upsert`, `$setOnInsert`, all on top-level schema paths, and never
  `$unset`. `returnDocument` is required: `'before'` returns the pre-image (null for an insert), and `'after'`
  returns the post-image. With no match and no `upsert`, it returns null.
  - In dual and pg-read, Mongo decides the write. A change is one pipeline update that also carries the
    version and the marker. `$inc` becomes `$add`, and it fails on a non-numeric value as `$inc` does. An
    insert works as `insertIfAbsent` does, at version 1. The copy is the whole document, so `$inc` reaches
    Postgres exactly as Mongo computed it.
  - It covers:
    - AgentProviderKey's `$inc` upsert, its `DELETE` (whose pre-image names the secret it removed) and its
      generation-locked `$set`;
    - the DCR registry's `$setOnInsert` claim, its refusal (a pre-image) and its ask claim (a post-image under
      `$or`).
  - The filter runs only on Mongo. It is refused unless it uses only equality, `$eq`, `$ne`, ranges, `$in`,
    `$nin` and `$exists`, combined with `$and`, `$or` and `$nor`. RegExp, `$where` and `$expr` are refused.
- **`findPageMongo(filter, { sort, skip, limit, fields })` and `countMongo(filter)`** serve WaitlistRequest's
  admin list (and the Mongo-only reads of all three). Both read Mongo in mongo, dual and pg-read. They are the only filters that may use a RegExp or
  `$regex`, because Postgres never runs them. The repository populates refs on the plain documents they
  return.
- **`update` now stores a null in dual** as mongo mode does. `castObject` used to drop it, so WaitlistRequest's
  close (`invitedAt: null`, and the like) would have been lost in dual.

**All three throw `not supported in pg mode until step 4` in `pg`.** Before a model that uses them runs in
`pg`, each needs a single-statement Postgres form, tested on real Postgres:
- AgentProviderKey's upsert: `INSERT … ON CONFLICT … DO UPDATE SET generation = generation + 1`;
- its locks: `UPDATE … WHERE … RETURNING`, with the pre-image read in the same statement through a CTE;
- the waitlist list: an `ILIKE` search, which needs its own parity check against Mongo's `$regex` with
  `$options: 'i'`.

The other calls these models make are already covered by `findById`, `findOneWhere` (with `fields`), `create`,
`update` and `setWhere`. The DCR script's sorted `find` can sort in JS or use `findPageMongo`.

## Before step 4 (held until after 2026-11-30)

- **`AgentProviderKey` cannot run in `pg` yet.** `clearProviderKey`, `bumpProviderKeyGeneration`,
  `commitProviderKey` and `markProviderKeyUsed` refuse in `pg` before any write; `findProviderKey` already
  reads Postgres in `pg-read` and `pg`. Before this model runs in `pg`, each write needs a single-statement
  Postgres form, bumping `pg_version` and tested on real Postgres with a racing set and remove:
  - the set's start: `INSERT … ON CONFLICT (agent_user_id) DO UPDATE SET generation =
    agent_provider_keys.generation + 1 WHERE agent_provider_keys.owner_user_id = $owner RETURNING *` (no row
    back means another owner's binding, which must fail as Mongo's duplicate key does);
  - the commit: `UPDATE … WHERE agent_user_id = $1 AND owner_user_id = $2 AND generation = $g RETURNING *`;
  - the remove: the pre-image and the clear in one statement, through a CTE that reads the row `FOR UPDATE`;
  - the stamp: `UPDATE … SET last_used_at = $now WHERE id = $1 AND secret_ref = $ref AND generation = $g`.

  Until then, don't set it to `pg`: every set, remove and launch would fail.

- **`HostedMcpDcrRegistration` cannot run in `pg` yet.** `claimCurrentDcrRegistration`,
  `refuseDcrRegistration` and `claimDcrAsk` refuse in `pg` before any write, the two retires go through the
  helper's `setWhere`, which refuses, and `ensureDcrClient` refuses before it asks the vendor to register or
  stores a secret. Its reads already read Postgres in `pg`. Before this model runs in `pg`, each write needs a
  single-statement Postgres form, bumping `pg_version` and tested on real Postgres with racing starts,
  refusals and asks:
  - the claim: `INSERT … ON CONFLICT (entry_id, issuer) WHERE current DO NOTHING RETURNING *`, and on no row
    the current client read back (a loser gets the winner, as it does in dual);
  - the retires: `UPDATE … SET current = false, retired_at = $now WHERE id = $1 AND current` and `WHERE
    entry_id = $1 AND issuer = $2 AND current [AND client_id = $3] RETURNING id`;
  - the refusal: the pre-image and the change in one statement, through a CTE that reads the row with
    `refused_at IS NULL` `FOR UPDATE`, so exactly one caller gets the `client_secret_ref` to delete;
  - the ask: `UPDATE … SET asked_at = $now WHERE entry_id = $1 AND issuer = $2 AND current AND client_id = $3
    AND refused_at IS NULL AND created_at <= $since AND (asked_at IS NULL OR asked_at <= $since) RETURNING *`.

  Until then, don't set it to `pg`: no hosted-MCP DCR connect could start. The switch is stop-the-world for
  the same reason as `BillingEvent`'s: Mongo's and Postgres's partial unique indexes don't coordinate, so a
  `dual` replica and a `pg` replica could each make a different client current for one entry, and each
  refuse the same client.

- **`WaitlistRequest` cannot run in `pg` yet.** `createWaitlistRequest`, `setWaitlistRequestStatus` and
  `markWaitlistRequestInvited` refuse in `pg` before any write, and the send-invitation route refuses before it
  creates an invitation code or sends an email. The admin list refuses too (`findPageMongo` and `countMongo`
  do). The pending lookup and the invitation's read already read Postgres in `pg`. Before this model runs in
  `pg`:
  - the list needs an `ILIKE` form of the search, with its own parity check against Mongo's `$regex` with
    `$options: 'i'` (the pattern is the admin's text unescaped, so a regex metacharacter must behave the
    same, or the search escapes it in both stores first), `ORDER BY created_at DESC, id`, and `count(*)`
    over the same filter;
  - the create: the helper's pg-only `create`, after `validate()` on the new document, as
    `DiscordSummaryHistory` needs;
  - the status change and the invitation: `UPDATE … SET … WHERE id = $1 RETURNING *`, bumping `pg_version`,
    with the close's NULLs.

  Until then, don't set it to `pg`: no one could join the waitlist and no admin could list, close or invite.

- **`StalledConnectEpisode` cannot run in `pg` yet.** `claimStalledConnectEpisode` refuses in `pg` before any
  write, the notice record (`noticedAt`), the close and the digest marks go through the helper's `setWhere`,
  which refuses,
  and every read goes through `findPageMongo`, which refuses too. In `mongo`, `dual` and `pg-read` the claim's
  lock is Mongo's unique `(installationId, tokenIssuedAt)`. Before this model runs in `pg`:
  - the claim: `INSERT … ON CONFLICT (installation_id, token_issued_at) DO NOTHING RETURNING *` (claimed when a
    row comes back), tested on real Postgres with racing scans of one token. The helper's pg-only `create`
    conflicts on `id`, so a second claim would hit the unique key with 23505, not 11000, and the scan would
    throw instead of reading it as already explained;
  - the notice record, the close and the marks: `UPDATE … SET … WHERE id = $1 [AND status = 'open']`, bumping
    `pg_version`;
  - the reads: the explained-tokens read (`agent_name = ANY($1) AND (noticed_at IS NOT NULL OR
    (nudge_message_id IS NOT NULL AND nudge_message_id <> ''))`: a notice explains a token, as a pre-F666
    post does, and a read without it tells every still-stalled installer again on each pass), the claim's
    retry (`installation_id = $1 AND token_issued_at = $2 AND status = 'open' AND noticed_at IS NULL AND
    (nudge_message_id IS NULL OR nudge_message_id = '') LIMIT 1`), the re-read after the notice (`SELECT
    status … WHERE id = $1`), the open sweep (`status = 'open' AND id > $after ORDER BY id`, which needs the
    ids compared in ObjectId order, as hex text in `COLLATE "C"` is), the two digest reads, the waiting-owner
    read (`ORDER BY nudged_at DESC LIMIT $n`) and the script's, each with a parity test against Mongo.

  Until then, don't set it to `pg`: no notice, close, digest line or waiting-owner email would go out. The
  switch is stop-the-world for the same reason as `BillingEvent`'s: a `dual` replica and a `pg` replica could
  each claim one token-episode and both tell the installer.
- **`GithubGigDelivery` cannot run in `pg` yet.** `claimGithubGigDelivery` and `releaseGithubGigDelivery`
  refuse in `pg` before any write, and the route answers 503 before processing. An event's `work` needs a
  place in Postgres first. In `mongo`, `dual` and
  `pg-read` the lock is Mongo's two unique indexes. Before this model runs in `pg`, the claim needs `INSERT …
  ON CONFLICT DO NOTHING RETURNING id` with no conflict target, so a conflict on either `delivery_id` or the
  partial `body_hash` index reads as a duplicate (claimed when a row comes back), and the release a
  compare-and-set of the live row to a tombstone by `delivery_id`, both tested on real Postgres with racing
  deliveries of one id and one body. The helper's pg-only `create` is not enough: it conflicts on `id`, so a
  duplicate would hit `delivery_id` or `body_hash` with 23505, not 11000, and answer 503 instead of 204.
  Until then, don't set it to `pg`: every bound delivery would answer 503. The switch is stop-the-world for
  the same reason as `BillingEvent`'s: a `dual` replica and a `pg` replica could each claim one delivery and
  both process it.
- **`GithubGigBinding` cannot run in `pg` yet.** `upsertGithubGigBinding` and `removeGithubGigBinding`
  refuse in `pg` before any write (the helper's `findOneAndUpdateWhere` and `removeWhere` do), and the route
  answers 500; the webhook's lookup already reads Postgres there. Before this model runs in `pg`, the bind
  needs `INSERT … ON CONFLICT (installation_id, owner, repo) DO UPDATE SET pod_id, updated_at, pg_version`
  (a tombstone's NULL key never conflicts, so a re-bind inserts a new row), and the unbind a compare-and-set
  of the live row to a tombstone by the key, both tested on real Postgres with racing binds of one key. Until
  then, don't set it to `pg`: no admin could bind or unbind a repository.
- **`OnboardingSilenceEpisode` cannot run in `pg` yet.** Every repository call refuses in `pg` before any
  write or read, so the alert pass, the admin report and the purge's episode step would all fail. Before this
  model runs in `pg`, the absorb needs a single `UPDATE … SET message_count = message_count + 1 WHERE` the
  watermark holds, the rollup stamp and the purge each a single statement over the matching live rows (the
  purge's as tombstones), the open an `INSERT` whose `23505` on the open index reads as "already open", and
  the reads a sorted, limited `SELECT` (the report's newest 500, the sweep's 200) and a `count(*)`, all tested
  on real Postgres. Until then, don't set it to `pg`.
- **`AgentPodReadCursor` needs a single-statement upsert in pg mode.** The helper's pg-mode `upsert` is
  optimistic: it reads, merges, and writes at the version it read, retrying 5 times. More than 5 writers
  racing on one id can exhaust the retries and fail the write (the unit suite shows 20 do). Before this model
  runs in `pg`, its write becomes one `INSERT … ON CONFLICT (id) DO UPDATE SET read_at = GREATEST(…),
  read_revision = GREATEST(…)`, tested on real Postgres with the same race.
- **`AgentFirstContact` cannot run in `pg` yet.** Its two claims go through the helper's `insertIfAbsent`
  (a `$setOnInsert` upsert on the unique `(userId, agentName, instanceId)`) and `setWhere` (a conditional
  `$set` of `greetedAtByPod.<podId>`), and both throw `not supported in pg mode until step 4` in `pg`.
  Before this model runs in `pg`, each needs a single-statement Postgres form with the same won/lost answer:
  `INSERT … ON CONFLICT (user_id, agent_name, instance_id) DO NOTHING RETURNING id` for the first, and
  `UPDATE … SET greeted_at_by_pod = jsonb_set(…) WHERE … AND (greeted_at_by_pod->>$pod IS NULL OR
  (greeted_at_by_pod->>$pod)::timestamptz < $expiredBefore) RETURNING id` for the second, both bumping
  `pg_version`, and both tested on real Postgres with concurrent claims.
- **`AgentDigestState` cannot run in `pg` yet.** Its first fold (`startFoldState`, a create that loses on the
  unique `(agentName, instanceId, podId)`) refuses in `pg`, and its fold step and settle go through the
  helper's `updateWhere`, which throws `not supported in pg mode until step 4`. Before this model runs in `pg`,
  each needs a single-statement Postgres form with the same answer, all bumping `pg_version` and tested on
  real Postgres with concurrent folds:
  - the first fold: `INSERT … ON CONFLICT (agent_name, instance_id, pod_id) DO NOTHING RETURNING id`;
  - a fold step: `UPDATE … WHERE <scope> AND folded_through_id IS NOT DISTINCT FROM $cursor AND unread_count =
    $expected RETURNING id`, incrementing `unread_count` and `revision` and appending to `last_event_ids`
    under its cap;
  - the settle: `UPDATE … WHERE <scope> AND revision = $revision RETURNING id`, clearing `unread_count`,
    `last_event_ids`, `conversations`, `other_count` and `unread_since`, and incrementing `revision`.

  Its reads by filter already run on Postgres in `pg-read`.
- **`AgentTaskWakeState` cannot run in `pg` yet.** `reserveWake` and `releaseWake` go through the helper's
  `updateWhere` (and `insertIfAbsent` for a seat's first wake), which throw `not supported in pg mode until
  step 4`. Before this model runs in `pg`, each needs a single-statement Postgres form with the same answer,
  bumping `pg_version` and tested on real Postgres with racing workers on an absent, a stale and a fresh key:
  - the reserve: `INSERT … ON CONFLICT (id) DO UPDATE SET last_wake_at = $now WHERE
    agent_task_wake_states.last_wake_at IS NULL OR agent_task_wake_states.last_wake_at <= $now - interval
    RETURNING id` (reserved when a row comes back);
  - the release: `UPDATE … SET last_wake_at = NULL WHERE id = $key AND last_wake_at = $now RETURNING id`.
- **`NeedsYouEmailQuota` cannot run in `pg` yet.** `claimEmailSlot` goes through the helper's
  `insertIfAbsent` and `updateWhere`, which throw `not supported in pg mode until step 4`. Before this model
  runs in `pg`, the claim needs a single-statement Postgres form with the same answer, bumping `pg_version`
  and tested on real Postgres with racing claims on a fresh and a partly used day: `INSERT … (count = 1)
  ON CONFLICT (recipient_user_id, day) DO UPDATE SET count = needs_you_email_quotas.count + 1 WHERE
  needs_you_email_quotas.count < $limit RETURNING id` (a slot taken when a row comes back). Until then,
  don't set it to `pg`. The refusal comes after `sendNeedsYouEmail` has saved its claim, so each email
  would be marked failed and silently dropped.
- **`AgentComputerTakeover` cannot run in `pg` yet.** `setTakeover` and `bindTarget` go through the
  helper's `updateWhere` and `insertIfAbsent`, which throw `not supported in pg mode until step 4`; `listBindings`
  already reads Postgres in `pg-read` and `pg`; the guard `isTakeoverActive` reads Mongo until `pg`. Before this model runs
  in `pg`, each write needs a single-statement Postgres form keyed by the owner, bumping `pg_version` and
  tested on real Postgres with racing first writes and with another owner's installation id: `INSERT …
  ON CONFLICT (id) DO UPDATE SET active = $active WHERE agent_computer_takeovers.owner_id = $owner
  RETURNING id` (and the same for `target_id`, inserting `active = false`). No row back means another owner
  holds the id, and it must fail as Mongo's duplicate key does, never write. Until then, don't set it to
  `pg`: every takeover request and target bind would fail.

  **The takeover guard stays on Mongo in `pg-read`.** pg-read's flag check is a per-process cache, so
  another process's failed copy of `setTakeover(true)` can go unseen for up to 5 seconds, and a Postgres
  read would show the takeover as inactive and let the agent act during the person's takeover. Checking
  `repair` before the flip doesn't cover a copy that fails after it. In `pg` the guard reads Postgres,
  which is then the only store.
- **`BillingEvent` cannot run in `pg` yet.** `claimBillingEvent` refuses in `pg` before any write, and
  `recordBillingOutcome` goes through the helper's `updateWhere`, which throws `not supported in pg mode
  until step 4`. In `mongo`, `dual` and `pg-read` the lock is Mongo's unique index on `eventId`. In `pg` it
  must be Postgres's unique `event_id`: before this model runs in `pg`, the claim needs `INSERT … ON
  CONFLICT (event_id) DO NOTHING RETURNING id` (claimed when a row comes back, a duplicate otherwise), and
  the record an `UPDATE … WHERE event_id = $1` that bumps `pg_version` and leaves an absent `customer_id` as
  it is. Both need tests on real Postgres with racing deliveries of one event. The helper's pg-only
  `create` is not enough: it conflicts on `id`, so a second delivery would hit the `event_id` index with
  23505, not 11000, and fail instead of reading as a duplicate. Until then, don't set it to `pg`. Every
  webhook would answer 500, and an event Stripe stops retrying after three days would never be applied.

  **The switch to `pg` for this model is stop-the-world, never rolling.** Mongo's unique `eventId` and
  Postgres's unique `event_id` don't coordinate. If a replica still in `dual` makes a Mongo claim and a
  replica already in `pg` claims the same event before that claim's copy lands, both process it. A single
  `repair` check beforehand doesn't close that window, because a claim can land after the check. So:
  1. Stop every replica that still claims in Mongo: every backend replica, including the one that runs
     the scheduler (so its five-minute `repair` job stops too). While none is up, webhooks get no 2xx
     and Stripe retries them.
  2. From a one-off container that serves no traffic, with `STORE_MODE_BILLING_EVENT=dual`, run
     `node dist/scripts/dual-store-backfill.js --model BillingEvent --apply`, then `--verify`. `--apply`
     copies every live document at its current version, including any still marked pending, and the
     copy is version-guarded. `--verify` must report missing 0, differs 0 and equal checksums; if not,
     run `--apply` again. Don't rely on the scheduler's `repair` here: it was stopped in step 1, and it
     does nothing in `pg`. Now no Mongo-only claim is left uncopied.
  3. Only then start replicas in `pg`. Never run a `dual` or `pg-read` replica alongside a `pg` one for
     this model.
- **`DiscordSummaryHistory` cannot run in `pg` yet.** `recordDiscordSummary` refuses in `pg` before any
  write. The helper's pg-only `create` would insert the row (the model is insert-only, keyed by a fresh
  ObjectId, with no unique index besides `_id`), but it builds the row from `new Model(doc)` without
  `save()`, so it runs no schema validation and sets no `updatedAt`. Before this model runs in `pg`, its
  insert needs to validate the document first (`validate()` on the new document) and set `updatedAt` (the
  schema default already sets `createdAt`),
  tested on real Postgres. Until then, don't set it to `pg`: both writers would fail after they have
  queued the summary for Commonly Bot, the Discord sync would report a failure, and the scheduler would
  leave the buffer uncleared, so the same messages would be summarized again on the next run.
- **`NeedsYouEmail` cannot run in `pg` yet.** `claimNeedsYouEmail` and `setNeedsYouEmailStatus` refuse in
  `pg` before any write, and `markNeedsYouClicked` and `markIncludedInDigest` go through the helper's
  `updateWhere` and `updateManyWhere`, which throw `not supported in pg mode until step 4`. In `mongo`, `dual`
  and `pg-read` the claim's lock is Mongo's unique index on `attentionItemId`. Before this model runs in
  `pg`, each write needs a single-statement Postgres form, bumping `pg_version` and tested on real Postgres:
  - the claim: `INSERT … ON CONFLICT (attention_item_id) DO NOTHING RETURNING id` (claimed when a row comes
    back), tested with racing sends of one item. The helper's pg-only `create` conflicts on `id`, so a second
    send would hit the `attention_item_id` index with 23505, not 11000, and fail instead of reading as
    already claimed;
  - a status change: `UPDATE … SET status = $s, sent_at = COALESCE($sentAt, sent_at) WHERE id = $id`;
  - the first click: `UPDATE … SET clicked_at = $now WHERE id = $id AND clicked_at IS NULL`;
  - the digest mark: `UPDATE … SET included_in_digest_at = $at WHERE id = ANY($ids) AND
    included_in_digest_at IS NULL`, returning the count.

  Until then, don't set it to `pg`: `sendNeedsYouEmail` would log each refusal and send nothing. The switch
  is stop-the-world for the same reason as `BillingEvent`'s: Mongo's and Postgres's unique indexes don't
  coordinate, so a `dual` replica and a `pg` replica could each claim one item and both send it.

  **The click lookup stays on Mongo in `pg-read`.** A claim committed by another process whose copy failed
  can go unseen by this process's 5-second flag cache, and a Postgres read would answer unknown token: the
  link in an email the person has just received would go nowhere. The overflow read moves to Postgres in
  `pg-read`: a stale answer only delays a held ask to the next digest or shows it in one more, and the
  digest re-reads each ask from Mongo before showing it. A failed Postgres read there falls back to Mongo, so
  a Postgres outage never stops a digest.
- **`AgentTaskRowWakeState` cannot run in `pg` yet.** `recordRowWakes` refuses in `pg` before any write, and
  `countRowOutcome`, `stopRowWake`, `unstopRowWake`, `resetRowWake` and `clearRowWakeStamps` go through the
  helper's `updateWhere` and `updateManyWhere`, which throw `not supported in pg mode until step 4`.
  `findRowWakeStates` already reads Postgres in `pg-read` and `pg`. Before this model runs in `pg`, each write
  needs a single-statement Postgres form, bumping `pg_version` and tested on real Postgres with two
  schedulers racing on one row:
  - the stamp: one `INSERT … ON CONFLICT (id) DO UPDATE SET <stamp>` for all the shown rows (defaults on
    insert), so a partial failure leaves nothing to compensate;
  - the outcome count: `UPDATE … WHERE id = $1 AND counted_event_id IS NOT DISTINCT FROM $prior RETURNING id`;
  - the stop and un-stop: `UPDATE … WHERE id = $1 AND stopped_at IS NOT DISTINCT FROM $from RETURNING id`;
  - the reset: `UPDATE … SET failures = 0, stopped_at = NULL WHERE id = $1`;
  - the compensation: `UPDATE … SET last_wake_at = NULL WHERE id = ANY($ids) AND last_wake_at = $now`.

  Until then, don't set it to `pg`: the outcome count and the stamp would refuse (the stamp after the seat's
  slot is reserved, which the wake then returns), so no assigned row would wake its seat.
