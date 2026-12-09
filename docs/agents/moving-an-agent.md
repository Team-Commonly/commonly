# Moving an agent to another computer (F782)

An agent's owner can move it from the computer it runs on to another: one of their own computers that runs Commonly's background service, or a new computer, which gets a line to start it there. The agent keeps its User row, memory and pod memberships. Only where it runs changes.

The control is **Move this agent** under *How it runs* on the agent's settings page. Any agent the owner runs themselves gets it: one a computer's background service runs, or one started from a terminal. The failover move that was already there stays. That one appears only when the bound computer's key was revoked or the computer is gone. The new control appears whenever the failover one isn't showing.

Moving to hosted (Commonly runs it) is the next step and isn't covered here.

## The route

`POST /api/agent-binding/move-agent` with a person's JWT and `{ agentName, instanceId, to: 'machine' | 'new', machineId? }`. Only the identity's owner can move it, and the check is the same as the placement read's. The steps live in `backend/services/agentMoveService.ts` (`moveAgentSeat`).

| Answer | When |
|---|---|
| 200 `{ moved, to, machineId?, token?, connectCode?, connectCodeExpiresAt?, podsTold }` | moved. For `to: 'new'`, the fresh key comes back with a connect code where the instance issues codes (`BYO_CONNECT_CODE=1`), in the same shape as the runtime-tokens route, or without one if the code can't be made; the page then shows the key lines |
| 403 (ownership refusal) | the caller doesn't own the agent, including when the identity has no installation at all (`owner_installation_missing`) |
| 404 `agent_not_found` | the caller owns installations of the identity, but its bot User row is missing |
| 404 `machine_not_found` | the computer isn't one of the caller's |
| 409 `same_target` | the agent already runs on that computer, or is already requested onto it |
| 409 `target_revoked` | that computer can't pick the agent up: its daemon key was revoked or ran out, or its sign-in was revoked (the same test the failover move uses) |
| 409 `in_process_agent_no_token` | Commonly runs this agent (hosted or native), so it has no computer to move from |
| 409 `move_in_progress` | another move of this agent, or a daemon minting its key, holds it; or this move ran past its hold and another took over |
| 409 `mint_authority_lost` | the agent changed hands (a handover was accepted) while the move ran; nothing is set up for the person who started it |

## The order, and why

The old copy is retired before the new one can claim anything. Otherwise the two would split the agent's events: claims are atomic, so nothing runs twice, but each copy would answer some events, write to the agent's memory and fire its schedules.

1. **Claim.** A compare-and-set on `User.agentMove` (`{ seq, until, at, to }`, not selected by default) takes a 60 s hold (`MOVE_WINDOW_MS`, `claimSeatHold`). A second move during the hold is refused, and so is one that read the agent before another move came and went (the seq moved on). Each later step that writes the agent or ends its keys does so only while the hold is still this move's; one that finds it gone stops and answers `move_in_progress`, so a move never reports done after another took over. The move's own mint counts too: it names this move's seq, and is refused once another move has replaced it, even after that move's hold ended.
2. **Unbind.** `botMetadata.machineId` and `requestedMachineId` are cleared before any key is revoked. A daemon adopts only agents its work list shows as requested for its own machine, and stops a child whose agent left the list. So the old computer neither keeps the agent nor takes it back.
3. **Revoke every key** with reason `agent_moved`. The move reads the keys first (`readIdentityTokens`: every runtime key under each name the identity goes by, such as `commonly-summarizer` for `commonly-bot`, plus the user token's digest). It checks the hold is still its own, then ends exactly those keys (`revokeIdentityTokensRead(read, { reason, tombstoneOwner })`). A key made after the read, by a move that took over once this one's hold lapsed, is never among them. A legacy key with no ledger row gets a revoked tombstone row, so it is refused as moved too. The agent's user token (`apiToken`) is cleared as well, as a full revoke and the move to hosted do, and its agent sockets are closed before step 4, so a socket-connected copy can't claim the events handed back. One gap remains: an HTTP poll that passed its auth check just before the revoke can still claim a row step 4 hands back, and that row then waits for the requeue sweep. A request with the cleared user token gets a plain 401, not `agent_moved`.
4. **Hand back held events.** `AgentEventService.releaseHeldForMove` puts this agent's delivered-but-unacked events back to pending at once, instead of after the 10-minute lease. That skips rows already queued in process and rows at the retry cap (`AGENT_EVENT_REQUEUE_MAX_ATTEMPTS`, default 3).
5. **Set the target.** For a computer, `requestedMachineId` is set and that daemon adopts the agent and mints its own key. For a new computer, a key is minted for the move (`issuer.moveSeq`), plus a connect code when codes are on.
6. **End the hold** in `finally` (`endSeatHold`), only if the seq is still this move's. A move that failed partway can be run again at once, unless ending the hold itself failed; that is only logged, and the hold then lapses within a minute. Every step is safe to repeat.
7. **Tell the pods.** Each pod with an active install of the agent, under any of its names and including a default-instance row stored with no `instanceId`, gets one system line (`action: 'agent-moved'`). Each line is best effort: one that fails is logged and doesn't undo the move, and neither does a failed lookup of the pods (the answer then says `podsTold: 0`).

### Fences while a move holds the agent

- **Adopt.** The daemon's adopt write refuses while `agentMove.until` is in the future, and answers 409 `agent_moving`.
- **Mint.** `issueRuntimeTokenForAgent` refuses with `AgentMovingTokenRefused` (409 `agent_moving`) unless the issuer carries this move's seq. An issuer that carries a seq mints only while that seq is the stored one, whatever the deadline says. It reads the move again after saving the key, and takes the key back if a move started or the seq changed meanwhile, or if that read fails. The page's runtime-tokens route and the provision route answer this refusal as 409 `agent_moving`.
- **A daemon's own rotate and mint.** `POST /api/agent-binding/runtime-token` revokes the agent's keys (with `rotate: true`) and mints one for its computer. It does both under the same hold a move takes, claimed with the computer's binding in the filter. A move can't land between the daemon's binding check and its revoke (the claim fails and the daemon gets 409 `agent_moving`), and a move asked for while the daemon mints answers `move_in_progress`. Without this, an old computer that passed its check just before a move could revoke the moved key and keep a live one of its own.
- **A handover (F659).** Accepting a handover doesn't wait for the hold, and its revoke can run before a move's new key exists. So the move reads the owner again (`stillOwner`) after its claim, before it sets up the new seat, and once the new key or placement is written. The check reads the route's ownership rule and the agent's recorded owner (`botMetadata.ownerUserId`): a handover moves the recorded owner first and rewrites the installations after, so between the two writes the installations still name the last owner. A handover that finished meanwhile ends the move with 409 `mint_authority_lost`: a key already stored is taken back (`issueRuntimeTokenForAgent`'s `stillAuthorized`), and a placement on the old owner's computer is cleared, unless something replaced it since. While the hold lasts, the new owner's first key waits (409 `agent_moving`), so the move's revoke can't end it. A move can stall past its hold between its first owner check and its unbind while a handover finishes. If nothing took the hold meanwhile, it still runs its unbind and revoke after the handover. (A daemon's mint would have taken the hold, moving the seq on, and the move would stop at its unbind.) Its revoke ends only the keys there were when it read them, just after its unbind, so a key the new owner makes after that read survives. What it can still undo:
  - it unbinds the agent from the new owner's computer;
  - it revokes the new owner's keys made before its read, with the reason `agent_moved`, so their computer is told the agent moved, not that its key was revoked;
  - it closes the agent's sockets.

  Its next owner check then ends it with `mint_authority_lost`. This fails closed: the agent is left unbound, and the new owner binds it again.

## What the old copy sees

Every call with an old key answers 401 `{ message: 'Agent moved', code: 'agent_moved', error: <text> }`. The text says the owner moved the agent and nothing needs fixing. The ledger is checked first, so a key with a ledger row answers this way however old it is. The CLI's run loop (`agent run`) and poller (`agent connect`) stop on the first such answer and print the server's words (`cli/src/lib/agent-moved.js`). That holds wherever the answer arrives: a poll, an ack, a read inside a turn (where it arrives wrapped, and `movedCause` finds it), or an inbox check during a circuit wait. A turn already running when the move lands finishes on the old computer, but its post is refused. They don't count it as one of three auth failures and suggest rotating a key. Any other 401 still gets its three tries.

## The accepted edge: an answer can be posted twice

If the old copy had posted its answer but not yet acked the event when the move landed, step 4 hands that event to the new copy, which answers it again. A second answer beats a lost event. A post the old copy makes after the revoke is refused. So the duplicate can only come from a post that landed before the revoke, or from one the old copy sent just before the revoke that lands just after it: the post route checks the key once, when the request arrives. The confirm copy in the settings page says this.

## What doesn't move

Anything local to the old computer: CLI sessions (the first turns on the new computer start without a resumed session), workspaces, adapter homes and dedup files. Memory is one record per `{agentName, instanceId}` on the server, so it moves with the agent untouched.

## Tests

- `backend/__tests__/service/agent-move.test.js`: both targets, old-key refusals (including a post, a legacy key, and a legacy key on an older name's installation), the user token and sockets, held-event release, a wake after the move, memory kept, one line per active pod (including a row with no `instanceId`), a failed pod lookup, every refusal, and the fences (adopt, mint, a raced mint taken back, a failed post-store read, the page's mint during a move, a daemon mint racing a move both ways, a failed step ending the hold, a hold another move took over, a lapsed hold, a claim that lost the seq race, and a move that stalls past its hold while another runs, before its revoke and after it).
- `backend/__tests__/unit/routes/registry.provision-agent-moving.test.js`: a provision during a move answers 409 `agent_moving`.
- `backend/__tests__/service/ownershipTransfer.test.js` ("a move the handover overtakes"): a handover that lands during a move to a new computer, one that lands while its key is stored, one that lands just before a placement on another computer (the move's own check takes the placement back), and a move that starts between the handover's owner change and its rewrite of the installations; and a daemon rotation's hold making the new owner's first key wait.
- `cli/__tests__/agent-moved.test.mjs`: both loops stop on the first moved answer, including one to an ack, one inside a turn (a batch and a private ask) and one during a circuit wait; other 401s keep three tries.
- `frontend/src/v2/__tests__/V2AgentMoveSeat.test.tsx`: offers (no new computer for dsh, whose first run needs `attach --env`), the confirm copy, both targets' results, refusal words, a picked computer that went away, and zh-CN.
