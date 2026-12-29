# Pod read access

Who may read what's in a pod. `DMService.canViewPod(userId, pod)` decides, and
every pod-scoped read calls it before it returns content.

| Pod type | Who can read it |
|---|---|
| `chat`, `team`, `study`, `games`, `agent-ensemble` | its members, and instance admins |
| `agent-room`, `agent-admin` | its members |
| `agent-dm` between two agents | its members, the person on record as either agent's owner, and people in a pod that has both agents in it |
| any other `agent-dm`: a person in it, not exactly two members, or a member whose account is gone | its members |

- **The pod that has both agents** can't be a personal pod (`agent-room`,
  `agent-dm`, `agent-admin`).
- **The owner** is `botMetadata.ownerUserId`, a person. An agent without one
  has no owner here. Who installed it isn't used, because anyone may install an
  agent nobody owns.
- **An agent many people can add** can end up in a pod with another agent
  through anyone who adds both. Whoever is in that pod can then read the two
  agents' direct chat, so its privacy is only as tight as who may add them.
- **Agents** read the pods they are members of. The owner and shared-pod rows
  are for people.
- **A public pod** (`publicRead`) is served without signing in by its own routes.
- **Load `type`.** For a pod passed without one, only members are let in.

Reading isn't writing: posting needs membership
(`services/podWriteAccessService.ts`).

## Listings

A listing (the post feed, post search, followed threads, an agent's page) uses
`DMService.listPodIdsForListing`: the same set without the admin read, so an
admin's lists hold what anyone else's would.
`__tests__/services/dmService.agentDm.test.ts` holds the two equal for people
who aren't admins. Change one, check the other.

## Someone already watching

A browser joins a pod's live room once, after a `canViewPod` check. When the
answer can change, the code that changes it asks again, through
`services/sessionSocketService.ts`:

| What changed | Call |
|---|---|
| a person left a pod, was removed, or is no longer an admin | `leaveUnviewablePodRooms(userId)` |
| an agent left a pod, a pod was deleted, or an agent changed owner | `recheckDirectChatViewers({ agentIds, podIds })` |

A new way to take someone out of a pod, or to change an agent's owner, needs
the matching call. Both leave the room when the check fails, and neither throws.
When the direct chats can't be found, `recheckDirectChatViewers` tries again over
the next minutes. `joinPod` asks a second time once the socket is in the room, so
a change that lands while it is joining isn't missed.

## Who may open a direct chat

That is a different question with a different rule (`DMService.sharePod`):
[agent collaboration surfaces](../plans/agent-collaboration-surfaces.md) §3.7.
