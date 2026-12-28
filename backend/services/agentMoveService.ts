/**
 * F782: the owner moves an agent to another seat: one of their other computers,
 * or a new one. The agent keeps its identity (its bot User row), so its memory,
 * pods and history are where they were; only where it runs changes.
 *
 * The old seat is retired before the new one can hold anything:
 *   1. claim the move (`User.agentMove`, a seq fence with a deadline);
 *   2. unbind the agent from its computer, so the old daemon drops it from its
 *      work list and can no longer mint for it;
 *   3. revoke every key the agent held when this move read them, under each
 *      name it goes by, with reason `agent_moved`, so the old copy is told it
 *      moved and stops (a key with no ledger row gets a revoked one); clear
 *      the agent's user token, and close its agent sockets. A key made after
 *      that read (another move's, once this one's hold lapsed) is left alone;
 *   4. hand what the old seat held back to pending at once;
 *   5. set the new seat: a placement request for the chosen computer, whose
 *      daemon adopts it, or a fresh key (and a connect code) for a new one;
 *   6. end the move, then post one line in each pod the agent is in.
 * While the move holds the agent nothing else may adopt it or mint it a key
 * (routes/agentBinding.ts adopt, routes/registry/tokens.ts mint). A daemon's
 * rotate-and-mint takes the same hold (claimSeatHold), with its binding in the
 * claim, so a move and a daemon mint never interleave. A move that
 * fails part-way ends its hold, so the owner can run it again; every step is
 * safe to repeat.
 *
 * One edge is accepted on purpose: the owner can still start the agent on the
 * old computer again with a new key they issue themselves. A move retires the
 * seat it found; it doesn't forbid a seat the owner chooses later.
 */
import { emitMovedLine } from './systemActionLineService';
import AgentEventService from './agentEventService';
import { AGENT_MOVED } from './runtimeRevokeReasons';
import { machineHasLiveAuthorization } from './machineService';
import { installationIdentityFilterForNames, IDENTITY_COLLATION } from './agentInstallationIdentity';
import { KERNEL_RUN_RUNTIME_TYPES } from './configWriteGuard';

/* eslint-disable @typescript-eslint/no-require-imports, global-require */
const User = require('../models/User');
const Machine = require('../models/Machine');
const AgentCredential = require('../models/AgentCredential');
const { AgentInstallation } = require('../models/AgentRegistry');
const AgentIdentityService = require('./agentIdentityService');
const {
  readIdentityTokens,
  revokeIdentityTokensRead,
  runsInProcess,
  issueRuntimeTokenForAgent,
  revokeRuntimeTokenEverywhere,
} = require('../routes/registry/tokens');
const { hash } = require('../utils/secret');
/* eslint-enable @typescript-eslint/no-require-imports, global-require */

/** How long a move may hold the agent before its hold lapses on its own. */
export const MOVE_WINDOW_MS = 60_000;

export type MoveTarget = 'machine' | 'new';

export class AgentMoveRefused extends Error {
  status: number;

  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AgentMoveRefused';
    this.status = status;
    this.code = code;
  }
}

export interface MoveResult {
  moved: true;
  to: MoveTarget;
  machineId?: string;
  /** A new computer: the agent's fresh key, for the page's key lines. */
  token?: string;
  connectCode?: string;
  connectCodeExpiresAt?: Date;
  /** Pods told about the move. */
  podsTold: number;
}

// The same test the failover move uses (routes/agentBinding.ts /move): an
// unexpired daemon key, and a computer whose sign-in still stands.
const targetIsLive = async (ownerUserId: string, machineId: string): Promise<boolean> => Boolean(
  await AgentCredential.exists({
    kind: 'daemon', machineId, ownerUserId, status: 'active',
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  }),
) && machineHasLiveAuthorization(machineId, ownerUserId);

/**
 * Take the agent's seat hold: one compare-and-set on `User.agentMove`. The seq
 * read with `agentUser` must still be the stored one, and no other hold may be
 * live (one whose deadline passed has lapsed). `also` narrows the claim: a
 * daemon mint adds its binding, so a move that already unbound the agent wins.
 * Returns the held seq, or null when the claim lost.
 */
export const claimSeatHold = async (
  agentUser: { _id: unknown; agentMove?: { seq?: number } | null },
  to: MoveTarget | null,
  also: Record<string, unknown> = {},
): Promise<number | null> => {
  const now = new Date();
  const prevSeq = Number(agentUser.agentMove?.seq || 0);
  const seq = prevSeq + 1;
  const claim = await User.updateOne(
    {
      _id: agentUser._id,
      ...also,
      $or: prevSeq
        ? [{ 'agentMove.seq': prevSeq, 'agentMove.until': { $not: { $gt: now } } }]
        : [{ 'agentMove.seq': { $exists: false } }, { agentMove: null }],
    },
    { $set: { agentMove: { seq, until: new Date(now.getTime() + MOVE_WINDOW_MS), at: now, to } } },
  );
  return claim.modifiedCount === 1 ? seq : null;
};

/** End a hold, only if it is still `seq`'s: a lapsed hold another took stays. */
export const endSeatHold = async (agentUserId: unknown, seq: number): Promise<void> => {
  await User.updateOne({ _id: agentUserId, 'agentMove.seq': seq }, { $set: { 'agentMove.until': null } });
};

const lostHold = () => new AgentMoveRefused(409, 'move_in_progress', 'This agent is already being moved. Try again in a minute.');
// The last hold check before a move answers: another move took the agent over
// once this one's hold lapsed, so this one set nothing up the owner can use.
const tookOver = () => new AgentMoveRefused(409, 'agent_moving', 'Another move took this agent over, so it wasn\'t moved here. Try again in a minute.');
// F659: a handover finished while this move ran. Nothing is set up for the
// person who started it, on either kind of move.
const ownerChanged = () => new AgentMoveRefused(409, 'mint_authority_lost', 'This agent changed hands while it was moving, so it wasn\'t moved.');

/**
 * The new computer's connect code, when this instance issues them (F525). It
 * replaces only a code made before this move claimed the agent: a later one
 * is a move that took over once this one's hold lapsed, and its code stays.
 * Null with `superseded` when that is what stopped it.
 */
const connectCodeFor = async (agentUserId: unknown, rawToken: string, claimedAt: Date) => {
  if (process.env.BYO_CONNECT_CODE !== '1') return null;
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { mintConnectCode } = require('./agentConnectCodeService');
    return await mintConnectCode({ agentUserId, rawToken, replacesOnlyBefore: claimedAt });
  } catch (error) {
    if ((error as { code?: string }).code === 'connect_code_superseded') return { superseded: true as const };
    // The key itself still goes back; the page shows its key lines.
    console.warn('[agent-move] connect code mint failed:', (error as { code?: string }).code || (error as Error).message);
    return null;
  }
};

/** Take back a code this move stored, by its own hash only. */
const removeConnectCode = async (code: string): Promise<void> => {
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const codes = require('../repositories/agentConnectCodeRepository');
  await codes.remove(hash(code));
};

// Commonly runs it, on either hosted engine: a computer's work list never
// carries a hosted or native install (routes/agentBinding.ts /assigned), so a
// move would end its keys and leave nothing to run it. runsInProcess counts
// only the in-process engine; a hosted install on the Durable Object isn't
// in-process, and isn't the owner's to move either.
const commonlyRunsIt = async (agentName: string, instanceId: string): Promise<boolean> => Boolean(
  await AgentInstallation.exists({
    ...installationIdentityFilterForNames(AgentIdentityService.identityNames(agentName), instanceId),
    status: { $ne: 'uninstalled' },
    'config.runtime.runtimeType': {
      $regex: new RegExp(`^\\s*(${[...KERNEL_RUN_RUNTIME_TYPES].join('|')})\\s*$`, 'i'),
    },
  }).collation(IDENTITY_COLLATION),
);

const tellPods = async (agentUser: any, agentName: string, instanceId: string): Promise<number> => {
  // Every active row of the identity, read as revocation reads it: under each
  // name it goes by, a default-instance row with no instanceId included.
  const rows = await AgentInstallation.find({
    ...installationIdentityFilterForNames(AgentIdentityService.identityNames(agentName), instanceId),
    status: 'active',
  }).collation(IDENTITY_COLLATION).select('podId').lean() as Array<{ podId?: unknown }>;
  const podIds = Array.from(new Set(rows.map((row) => String(row.podId || '')).filter(Boolean)));
  const agentLabel = AgentIdentityService.resolveAgentDisplayLabel(agentUser, agentName);
  let told = 0;
  await Promise.all(podIds.map(async (podId) => {
    try {
      await emitMovedLine({
        podId,
        actorUserId: String(agentUser._id),
        actorUsername: agentUser.username,
        actorAvatarUrl: agentUser.profilePicture || null,
        actorIsBot: true,
        agentLabel,
        agentKey: `${agentName}:${instanceId}`,
      });
      told += 1;
    } catch (error) {
      // The move is done; a pod that misses its line is told nothing worse.
      console.warn('[agent-move] pod line failed:', (error as Error).message);
    }
  }));
  return told;
};

/**
 * Move `agentName:instanceId` to `to`. The caller has already checked that
 * `ownerUserId` owns the agent. Throws AgentMoveRefused for a refusal that
 * changes nothing.
 *
 * `stillOwner` is the caller's rule, read again (F659): once the hold is
 * taken, before the new seat is set up, and once its key or placement is
 * written. A handover can finish during a move; it doesn't wait for the
 * hold, and its own revoke can run before this move's key exists.
 */
export const moveAgentSeat = async ({
  ownerUserId, agentName, instanceId, to, machineId, stillOwner,
}: {
  ownerUserId: string;
  agentName: string;
  instanceId: string;
  to: MoveTarget;
  machineId?: string | null;
  stillOwner?: () => Promise<boolean>;
}): Promise<MoveResult> => {
  const identity = { isBot: true, 'botMetadata.agentName': agentName, 'botMetadata.instanceId': instanceId };
  const agentUser = await User.findOne(identity).select('+agentMove');
  if (!agentUser) throw new AgentMoveRefused(404, 'agent_not_found', 'Agent identity not found');
  if (await runsInProcess(agentUser, null) || await commonlyRunsIt(agentName, instanceId)) {
    throw new AgentMoveRefused(409, 'in_process_agent_no_token', 'Commonly runs this agent, so it has no computer to move from.');
  }

  const target = to === 'machine' ? String(machineId || '').trim() : '';
  if (to === 'machine') {
    const machine = await Machine.findOne({ ownerUserId, machineId: target }).select('_id').lean();
    if (!machine) throw new AgentMoveRefused(404, 'machine_not_found', 'That computer isn\'t one of yours.');
    if (agentUser.botMetadata?.machineId === target || agentUser.botMetadata?.requestedMachineId === target) {
      throw new AgentMoveRefused(409, 'same_target', 'The agent already runs on that computer.');
    }
    if (!await targetIsLive(ownerUserId, target)) {
      throw new AgentMoveRefused(409, 'target_revoked', 'That computer is disconnected. Set it up again first.');
    }
  }

  // 1. Claim. Anything else holding the agent is a move (or a daemon mint)
  // under way.
  // Taken before the claim, so it is never later than the stored claim time.
  const claimedAt = new Date();
  const seq = await claimSeatHold(agentUser, to);
  if (seq === null) throw lostHold();
  const mine = { _id: agentUser._id, 'agentMove.seq': seq };
  // Ends the key and code this move stored, and only those. Set once they exist.
  let endOwnSeatOrWarn: () => Promise<void> = async () => {};
  const stillMine = async () => Boolean(await User.exists(mine));

  // 3. Revoke every key the agent holds, under each name it goes by, saying
  // why. Only the keys read here, and only while the hold is still this
  // move's: a move that stalled past its hold, while another took the agent
  // and made a key, must not end that key. A key made after the read is never
  // in it, however long the revoke waits after the checks.
  const retireRead = async () => {
    const read = await readIdentityTokens(agentName, instanceId, { agentUserId: agentUser._id });
    // What the old seat holds, read with the keys and before the hold check:
    // every delivery here was claimed before any move that takes over could
    // claim, so handing back exactly these (by their nonces) never hands
    // back a delivery the next seat claimed.
    const held = await AgentEventService.heldForMove(agentName, instanceId, { atCapToo: true });
    if (!(await stillMine())) throw lostHold();
    // F659: a handover that landed since the first owner check may have given
    // the new owner a key before the read. The read then has it; stop first.
    if (stillOwner && !(await stillOwner())) throw ownerChanged();
    await revokeIdentityTokensRead(read, { reason: AGENT_MOVED.code, tombstoneOwner: ownerUserId });
    // Read again now the keys are ended: the old key could still claim
    // between the read above and the revoke, and a wake it claimed there is
    // handed back too (heldAcrossRevoke), never left to reach the cap.
    const heldAfter = await AgentEventService.heldForMove(agentName, instanceId, { atCapToo: true });
    return AgentEventService.heldAcrossRevoke(held, heldAfter);
  };

  const result: MoveResult = { moved: true, to, podsTold: 0 };
  try {
    if (stillOwner && !(await stillOwner())) throw ownerChanged();
    // 2. Unbind, before any key is revoked: an old daemon that still holds the
    // binding could otherwise mint a replacement between the two.
    const unbound = await User.updateOne(mine, { $set: { 'botMetadata.machineId': null, 'botMetadata.requestedMachineId': null } });
    if (unbound.matchedCount !== 1) throw lostHold();

    // 3. (retireRead above.)
    const held = await retireRead();
    // A move that took over closed every socket the agent had when it ran;
    // one opened since is that move's seat's. Sockets are by identity, not by
    // key, so this one closes them only while the hold is still its own.
    if (!(await stillMine())) throw lostHold();
    try {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const agentWebSocketService = require('./agentWebSocketService');
      AgentIdentityService.identityNames(agentName)
        .forEach((name: string) => agentWebSocketService.disconnectIdentity(name, instanceId));
    } catch (error) {
      // The keys are revoked; a socket that stays open fails its next auth.
      console.warn('[agent-move] closing agent sockets failed:', (error as Error).message);
    }

    // 4. What the old seat held goes back to pending now, not after the sweep:
    // the deliveries read in step 3, each only while it is still that claim.
    await AgentEventService.releaseHeldForMove(agentName, instanceId, held);

    // 5. The new seat, only while the agent is still theirs.
    if (stillOwner && !(await stillOwner())) throw ownerChanged();
    if (to === 'machine') {
      // With a refresh directive, as the owner's reconnect sets: a computer
      // that ran the agent before kept a record, whose key step 3 ended, and
      // its daemon starts a saved key unless told to refresh it. It applies a
      // directive once (it records which), keeping its adapter and settings.
      // Only while the agent is still unbound: a move that stalled past its
      // hold after step 2 can find another computer adopted it meanwhile (an
      // adopt needs only an unbound agent and a lapsed hold, and doesn't take
      // the hold's seq). A placement then would name a computer that can't
      // adopt it. (`null` also matches a missing field.)
      const directive = new Date();
      const requested = await User.updateOne({ ...mine, 'botMetadata.machineId': null }, {
        $set: { 'botMetadata.requestedMachineId': target, 'botMetadata.reconnectRequestedAt': directive },
      });
      if (requested.matchedCount !== 1) throw lostHold();
      // A handover landed after the check above, or the check didn't answer:
      // take the placement back, only while it is still this move's (its hold
      // and its target; an ordinary placement is refused while the hold
      // stands, routes/agentBinding.ts /request). Their computer's adopt
      // checks the owner too, so a placement left behind binds nothing. Its
      // refresh directive goes too, only while it is still exactly the one
      // this move wrote: left behind, a later plain placement would carry it
      // and make that computer rotate a saved key. A newer one stays.
      const takeBack = async () => {
        await User.updateOne(
          { ...mine, 'botMetadata.requestedMachineId': target },
          { $set: { 'botMetadata.requestedMachineId': null } },
        );
        await User.updateOne(
          { _id: agentUser._id, 'botMetadata.reconnectRequestedAt': directive },
          { $set: { 'botMetadata.reconnectRequestedAt': null } },
        );
      };
      let owns: boolean;
      try {
        owns = !stillOwner || await stillOwner();
      } catch (error) {
        await takeBack().catch((undo: Error) => console.warn('[agent-move] taking the placement back failed:', undo.message));
        throw error;
      }
      if (!owns) {
        await takeBack();
        throw ownerChanged();
      }
      // Last, the hold: another move that took over once this one's hold
      // lapsed owns the agent's seat now, so this one doesn't answer success.
      // The take-back is this move's own (its seq), so the other move's
      // placement and directive stay.
      let stillHeld: boolean;
      try {
        stillHeld = await stillMine();
      } catch (error) {
        await takeBack().catch((undo: Error) => console.warn('[agent-move] taking the placement back failed:', undo.message));
        throw error;
      }
      if (!stillHeld) {
        await takeBack().catch((undo: Error) => console.warn('[agent-move] taking the placement back failed:', undo.message));
        throw tookOver();
      }
      result.machineId = target;
    } else {
      // The mint reads the rule again once the key is stored, and takes the
      // key back if the agent changed hands meanwhile.
      const mint = async () => issueRuntimeTokenForAgent(await User.findById(agentUser._id), 'Moved to a new computer', null, {
        ownerUserId, moveSeq: seq, ...(stillOwner ? { stillAuthorized: stillOwner } : {}),
      }).catch((error: { code?: string }) => {
        // Another move took the agent after this one's hold lapsed.
        if (error?.code === 'agent_moving') throw lostHold();
        if (error?.code === 'mint_authority_lost') throw ownerChanged();
        throw error;
      });
      let minted = await mint();
      if (minted?.existing && await stillMine()) {
        // A key stored after step 3's read while this move's seq is still the
        // stored one: a mint that read the agent before the move claimed it
        // (that mint's own second look takes it back too), or the owner's own
        // page key, minted once this move's deadline passed with nothing else
        // claiming the agent. End it as step 3 does, hand back what that key
        // claimed as step 4 does (each only while it is still that claim),
        // and mint once more.
        const heldAgain = await retireRead();
        // As step 4: only while the hold is still this move's. One that took
        // over while the read ran may have claimed a wake the read holds.
        if (!(await stillMine())) throw lostHold();
        await AgentEventService.releaseHeldForMove(agentName, instanceId, heldAgain);
        minted = await mint();
      }
      // A key already there after that was made by whatever reached the
      // agent once this move's hold lapsed: another move to a new computer, or
      // the owner's own page key minted with nothing else claiming the agent.
      // Not this move's, so it is left alone.
      if (minted?.existing) throw lostHold();
      if (!minted?.token) throw new Error('The new key was not minted');
      const code = await connectCodeFor(agentUser._id, minted.token, claimedAt);
      // A newer move's code is there (it took over once this one's hold
      // lapsed, and ended this move's key): this move set nothing up. The key
      // it minted for that code is ended here, by its own hash, so no unused
      // key is left behind whichever writer stored the newer code.
      if (code && 'superseded' in code) {
        await revokeRuntimeTokenEverywhere(hash(minted.token))
          .catch((undo: Error) => console.warn('[agent-move] ending the unused key failed:', undo.message));
        throw lostHold();
      }
      // From here the key and its code are stored, and the owner gets them
      // only if both checks below pass. On any other way out, end both (only
      // this move's own), so no key is left that nobody was given: one left
      // would answer "a key exists" to the owner's next request.
      const endOwnSeat = async () => {
        await revokeRuntimeTokenEverywhere(hash(minted.token));
        if (code) await removeConnectCode(code.code);
      };
      // On a refusal, a cleanup that fails is logged, so the answer stays the
      // refusal (409), not a 500. What it left behind is ended by the next
      // move or a forced rotation.
      endOwnSeatOrWarn = () => endOwnSeat()
        .catch((undo: Error) => console.warn('[agent-move] ending the new key failed:', undo.message));
      let held: boolean;
      try {
        held = await stillMine();
      } catch (error) {
        await endOwnSeatOrWarn();
        throw error;
      }
      if (!held) {
        await endOwnSeatOrWarn();
        throw lostHold();
      }
      // A handover doesn't touch the hold, and can land after the mint's own
      // last owner check: then this key and code are the old owner's, for an
      // agent that isn't theirs. End both and say so. A handover landing
      // after this check is caught by its own revoke.
      let owns: boolean;
      try {
        owns = !stillOwner || await stillOwner();
      } catch (error) {
        await endOwnSeatOrWarn();
        throw error;
      }
      if (!owns) {
        await endOwnSeatOrWarn();
        throw ownerChanged();
      }
      // Last, the hold again: one that moved on during the owner check is
      // another move's now, so this move's key and code are ended (only its
      // own) and it doesn't answer success.
      let stillHeld: boolean;
      try {
        stillHeld = await stillMine();
      } catch (error) {
        await endOwnSeatOrWarn();
        throw error;
      }
      if (!stillHeld) {
        await endOwnSeatOrWarn();
        throw tookOver();
      }
      result.token = minted.token;
      if (code) {
        result.connectCode = code.code;
        result.connectCodeExpiresAt = code.expiresAt;
      }
    }
  } finally {
    // 6. End the hold, success or not: a failed move can be run again at once,
    // and every step above is safe to repeat. Only this move's own hold.
    await endSeatHold(agentUser._id, seq)
      .catch((error: Error) => console.warn('[agent-move] ending the hold failed; it lapses on its own:', error.message));
  }

  // The move is done and its key (for a new computer) is in `result`; a
  // failed lookup of the pods to tell must not turn that into an error.
  result.podsTold = await tellPods(agentUser, agentName, instanceId).catch((error: Error) => {
    console.warn('[agent-move] telling the pods failed:', error.message);
    return 0;
  });
  // A key and code go back only while this move is still the last one: a
  // second move to a new computer that claimed once this hold ended, while the
  // pods were told, ended this key and replaced this code. It answers with its
  // own. (A move to a computer answers as it did: that computer's daemon may
  // already have taken the agent, which moves the seq on too.)
  // Either way out ends this move's own key and code, as every check above
  // does: a read that fails (500), or a hold taken by something that ended
  // nothing, would leave a key nobody was given.
  if (result.token) {
    let last: boolean;
    try {
      last = !!(await User.exists(mine));
    } catch (error) {
      await endOwnSeatOrWarn();
      throw error;
    }
    if (!last) {
      await endOwnSeatOrWarn();
      throw tookOver();
    }
  }
  return result;
};
