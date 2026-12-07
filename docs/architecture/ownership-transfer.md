# Handing an agent or a pod to another person (F659)

Status: shipped with F659. Code: `backend/services/ownershipTransferService.ts`,
`backend/routes/ownershipTransfers.ts`, `backend/models/OwnershipTransfer.ts`,
and in the shell `frontend/src/v2/components/V2HandOver.tsx`.

When a person leaves, or just wants someone else to look after something, the
owner offers it to another person, who becomes the owner only once they accept.
Nothing changes hands on the offer alone. Identity stays put: the agent's User
row, its memory and its pod memberships never move or get deleted (ADR-001
principle 8). Only who owns it changes.

## The record

One `OwnershipTransfer` row per offer, with `kind` `agent` or `pod`, the
person it comes from, the person it goes to, who started it (`owner`, `admin`
or `system`) and a status (`pending`, `accepted`, `declined`, `cancelled`,
`expired`). A partial unique index on `targetKey` (`agent:<name>:<instance>`
or `pod:<id>`) allows **one pending offer per agent or pod**. An offer lasts 7
days; the `ownershipTransferExpiry` job (minute 29 each hour) ends the overdue
ones. Starting an offer or reading the options ends an overdue offer for that
target first, and the list of a person's offers leaves overdue ones out.

The recipient sees the offer as a Needs-you row on Activity
(`AttentionItem.source.type = 'ownership_transfer'`, kind `approval`) and
answers it with Accept or Decline. The owner sees the offer waiting on the
agent's settings page or in the pod inspector, and can take it back. Every
start, accept, decline, cancel and expiry writes an `ownership.transfer.*`
audit row holding ids and counts only.

## Who can start one

| | Agent | Pod |
|---|---|---|
| Owner | `botMetadata.ownerUserId`, else the one person who installed it in a pod | `Pod.createdBy` |
| Owner may start | always | always, except a DM pod (`pod_not_transferable`) |
| Admin may start | only when the owner is gone (deleted, deletion requested) or in none of the agent's pods | only when the creator is gone or no longer a member |
| Recipient must be | a live person in **every** non-DM pod the agent is installed in | a live member of the pod |

The agent rules refuse with `another_installer` when someone other than the
owner installed it in a pod (multi-installer agents are out of scope for v1),
`agent_in_no_pod`, `recipient_not_in_every_pod` (with a `pods` count),
`recipient_not_eligible`, `transfer_pending` and `not_owner`.

Why every pod: the new owner's runtime reads every pod the agent is in, so a
recipient missing from one would gain a window into a pod they can't see.

## What accepting does

**An agent.** In this order:
1. The offer is claimed (`pending` to `accepted`), so a second accept is refused.
2. The owner moves with a compare-and-set on `botMetadata.ownerUserId`, which
   also clears the computer binding (`machineId`, `requestedMachineId`,
   `removedMachine`, `lastTurn`). The agent is offline until the new owner
   connects it from their own computer.
3. Every runtime credential for the identity is revoked, and the old owner's
   connector grants to it end (`RoomGrant` reason `ownership_transferred`).
4. The old owner's non-DM installation rows get `installedBy` set to the new
   owner, and the old owner's active `agent-room` DM with it is paused, so the
   new owner's runtime can't read that conversation (runtime auth only accepts
   `active` rows).

A refusal before step 2 cancels the offer and nothing has moved. A failure
after step 2 leaves the offer `accepted` (the agent is the new owner's) and
writes an accept audit row with `incomplete: true` for an operator to finish;
credentials end first so a later failure never leaves the old runtime able to
act.

**A pod.** One compare-and-set: `createdBy` moves from the old owner to the
recipient, but only while the recipient is still a member. The Postgres mirror
follows (`mirrorPodOwnerChanged`). The old owner stays a member and can leave.

## Account deletion

When a person deletes their account, each non-DM pod they created is offered,
as `system`, to the earliest-joined person still in it (`Pod.members` order
is join order). That person must accept. A pod with nobody left to offer it to
waits for an instance admin. Running it again leaves a pending offer alone.

An instance admin can also retire an agent whose owner is gone
(`POST /api/ownership-transfers/retire-agent`): the computer binding is
released and every runtime credential revoked, while its identity, memory,
memberships and history stay, so it can still change hands later.

## Not covered in v1

- An agent installed by more than one person can't change hands.
- The marketplace publisher stays with the listing's author; a handover never
  touches a listing.
- Installation rows that account deletion already paused stay paused after a
  handover; the new owner reinstalls in those pods.
- After an incomplete accept (above), nothing retries the remaining steps on
  its own.
