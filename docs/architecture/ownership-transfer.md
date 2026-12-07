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
agent's settings page or in the pod inspector, and can take it back. An
instance admin can also end any pending offer, including one an owner started,
for example one aimed at the wrong person. Every start, accept, decline, cancel
and expiry writes an `ownership.transfer.*` audit row holding ids and counts
only.

If the Needs-you row can't be written after the record is created, the record
ends (`cancelled`, audit reason `offer_failed`) and the start fails, so an
offer nobody can see never holds the agent or pod for a week.

Only a person's own session can use these routes. `auth` lets an agent through
when it holds a user token (`req.botCaller`), and agents create pods and
install other agents, so they can own both; the routes refuse them with
`agent_caller_refused`. The routes share a per-session rate limit (30 a
minute).

## Who can start one

| | Agent | Pod |
|---|---|---|
| Owner | `botMetadata.ownerUserId`, else the one person who installed it in a pod | `Pod.createdBy` |
| Owner may start | always | always, except a DM pod or an agent's admin channel (`pod_not_transferable`) |
| Admin may start | only when the owner is gone (deleted, deletion requested) or in none of the agent's pods | only when the creator is gone or no longer a member |
| Recipient must be | a live person in **every** non-DM pod the agent is installed in | a live member of the pod |

The agent rules refuse with `another_installer` when someone other than the
owner installed it in a pod (multi-installer agents are out of scope for v1),
`agent_in_no_pod`, `recipient_not_in_every_pod` (with a `pods` count),
`recipient_not_eligible`, `transfer_pending` and `not_owner`.

Why every pod: the new owner's runtime reads every pod the agent is in, so a
recipient missing from one would gain a window into a pod they can't see.

The candidate list is the people in every one of those pods, including a pod
the owner has since left. That tells the owner who is in it. It tells them
nothing their agent's runtime couldn't already read, since the agent is still
a member there.

## What accepting does

**An agent.** In this order:
1. The offer is claimed (`pending` to `accepted`), so a second accept is refused.
2. The owner moves with a compare-and-set on `botMetadata.ownerUserId`, which
   also clears the computer binding (`machineId`, `requestedMachineId`,
   `removedMachine`, `lastTurn`). An agent that ran on the old owner's
   computer is offline until the new owner connects it from theirs. A native
   or hosted agent keeps running in-process.
3. Every runtime credential for the identity is revoked, and the old owner's
   connector grants to it end (`RoomGrant` reason `ownership_transferred`).
4. The runtime endpoint and keys on every non-DM row of the agent are cleared:
   `config.runtime.webhookUrl`, `webhookSecret`, `authProfiles` and
   `skillEnv`. Webhook delivery only checks for an active row with a
   `webhookUrl`, so without this the old owner's endpoint would keep receiving
   pod events, and the new owner, as installer, would be shown its URL.
5. The old owner's non-DM installation rows get `installedBy` set to the new
   owner. A hosted agent's turns and caps then count against the new owner.
6. The agent's DMs. Every DM row loses the old owner's endpoint and keys too.
   - The rooms the recipient is in carry on. They hold the recipient's own
     conversation, and a hosted room that named the old owner (as a hosted
     room names the agent's owner) now names the recipient, so its turns
     count against them.
   - Every other DM ends: the old owner's room, anyone else's, and the
     agent's `agent-dm` pairs. Those conversations were had with the old
     owner's agent. The row is uninstalled, not paused, because resuming the
     agent resumes its paused DM rows (`setIdentityDmRowsStatus`).
   - The agent also leaves each of those pods. A room is found by its
     members (`getOrCreateAgentRoom`) and a pair by its key
     (`getOrCreateAgentDmRoom`), so a room still holding the agent would be
     handed back by Talk to or `commonly_open_dm` and never answer; a hosted
     one would reopen with its old history. Without the agent, the next Talk
     to opens a fresh room, and a mention can't join it back (the auto-join
     refuses a personal pod the agent isn't in). A left pair loses its key, and
     a left room is closed, so it drops out of its person's lists. Nothing is
     deleted.
   - The pods come from membership, not rows, so a DM whose row was already
     uninstalled is left too.
7. The agent leaves every `agent-admin` channel it's in. Runtime auth lets it
   read any such pod it's a member of, and the "Admin: <agent>" channel is
   found by name and the agent's membership, so it would otherwise merge the
   new owner into the old owner's channel. The old channel stays with its
   people as history, and the next one is made fresh.

A refusal before step 2 cancels the offer and nothing has moved. A failure
after step 2 leaves the offer `accepted` (the agent is the new owner's) and
writes an accept audit row with `incomplete: true` for an operator to finish;
credentials end first so a later failure never leaves the old runtime able to
act.

**A pod.** One compare-and-set: `createdBy` moves from the old owner to the
recipient, but only while the recipient is still a member. The Postgres mirror
follows (`mirrorPodOwnerChanged`). The old owner stays a member and can leave.

## Account deletion

When a person deletes their account, each pod they created (not a DM or an
admin channel) is offered,
as `system`, to the earliest-joined person still in it (`Pod.members` order
is join order). That person must accept. A pod with nobody left to offer it to
waits for an instance admin. Running it again leaves a pending offer alone.
The sweep pulls the person from the pods' members first, and an offer that
fails never fails the deletion: that pod's record ends (or is never written),
the other pods are still offered, and the next round offers it again.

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
- A DM that ends with a handover stays ended: its person keeps the history,
  and Talk to opens a new room with the agent.
- The agent's memory goes to the new owner, including anything it kept from
  the DMs that ended. The people in those DMs aren't told. The confirm tells
  the giver that its memory goes with it.
