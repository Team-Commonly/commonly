import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import SchedulerHeartbeatLease from '../models/SchedulerHeartbeatLease';
import User, { IUser } from '../models/User';
import AccountDeletion from '../models/AccountDeletion';
import File from '../models/File';
import Pod, { PodType } from '../models/Pod';
import DeviceAuthorization from '../models/DeviceAuthorization';
import OAuthLoginState from '../models/OAuthLoginState';
import AgentCredential from '../models/AgentCredential';
import Machine from '../models/Machine';
import { AgentInstallation } from '../models/AgentRegistry';
import { getObjectStore } from './objectStore';
import { disconnectUserSessionSockets } from './sessionSocketService';
import { cancelSubscriptionForDeletion } from './billingService';
import { dropReceiptIfNotLeaving } from './accountDeletionState';
import { DM_POD_TYPES_GUARD } from './agentIdentityService';
import { deleteOpeningsFor } from '../repositories/recordChainRepository';
import { deleteByoEventsFor } from './byoTelemetry';
import { deleteRunReportsFor } from './agentRunReportService';
import { clearStopReportsOfOwner } from './agentStopReports';
import { deleteUiEventsFor } from './usageEvents';
import { deleteInvitationRequestsOf, deletePersonRecords, LATE_WRITE_MS } from './personRecordRetention';
import { deleteTurnUsageFor } from '../repositories/agentTurnUsageRepository';
import { deleteDigestsOf } from './digestQuotes';
import { removeRecapCopies } from './recapCopies';
import {
  candidatePodIdsOf, deleteSoloPod, soloCloseWindow, soloPodSettle, soloVerdictById,
} from './soloPodService';
import {
  deleteMemoryThatGoes, identitiesWithMemoryInstalledBy, type PodCheck,
} from './agentMemoryRetention';
import {
  connectionsToAnnounceFor, removeOwnedConnections, removeOwnedProviderKeys, removeTokensTheyMade,
} from './departedConnections';
import { agentsWithUnrecordedSettings } from './departedAgentSettings';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pool } = require('../config/db-pg');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEvent = require('../models/AgentEvent');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Message = require('../models/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Summary = require('../models/Summary');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { endOwnerGrants } = require('./roomGrantService');

export class AccountDeletionError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/**
 * F659: how long one sweep round gives the pod offers, all receipts together.
 * `runOut` is the round's only clock: `done` settles once `ms` have passed,
 * and the round makes no offer after that. Tests replace it.
 */
export const podOfferBound = {
  ms: 30_000,
  runOut: (ms: number): { done: Promise<void>; cancel: () => void } => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, ms));
      timer.unref?.();
    });
    return { done, cancel: () => clearTimeout(timer) };
  },
};

/**
 * F659: each pod they created is offered to the earliest-joined person still
 * in it, who must accept; a pod with nobody left waits for an admin. Only the
 * sweep runs this, in a pass of its own once every receipt's cleanup steps
 * have run, so an offer that stalls or fails holds back no cleanup, this
 * receipt's or a later one's, and the direct request never waits on it.
 *
 * It offers nothing while the person is still a member of a pod that isn't a
 * DM: the membership pull failed or hasn't run, and a later round offers once
 * it has. The lookup that checks this, and the offers, share the pass's
 * deadline: one that fails or runs past it is logged, never fails the
 * deletion, and leaves the receipt to a later round. Running past the
 * deadline stops the wait, and a lookup that answers after it starts no
 * offer. It doesn't stop the work: an offer already under way can be made
 * after it, and the next round leaves that pending offer as it is, since
 * a second one for the same pod is refused.
 */
const offerTheirPods = async (userId: string, spent: Promise<void>): Promise<void> => {
  let over = false;
  const outOfTime = spent.then(() => {
    over = true;
    throw new Error('pod offers ran out of time');
  });
  // Settled by the race below, or after it once the round's bound runs out.
  outOfTime.catch(() => {});
  const offer = async () => {
    if (await Pod.exists({ members: userId, type: { $nin: [...DM_POD_TYPES_GUARD] as PodType[] } })) {
      console.warn('[account-deletion] pod handover offers wait for user=%s to leave their pods', userId);
      return;
    }
    // A lookup that answered after the bound starts nothing: the round has
    // ended, and a later round offers.
    if (over) return;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    await require('./ownershipTransferService').offerOrphanedPods(userId);
  };
  try {
    await Promise.race([offer(), outOfTime]);
  } catch (error) {
    console.error('[account-deletion] pod handover offer failed for user=%s; the next round tries again:',
      userId, (error as Error)?.message);
  }
};

const revokeOwnedAccess = async (userId: string): Promise<void> => {
  disconnectUserSessionSockets(userId);
  await User.updateOne({ _id: userId }, {
    $set: { deviceTokens: [] },
    $unset: { apiToken: 1, apiTokenHash: 1, apiTokenLast4: 1, apiTokenCreatedAt: 1, apiTokenScopes: 1 },
  });

  const credentials = await AgentCredential.find({ ownerUserId: userId }).select('_id status agentUserId').lean();
  // A key is only checked when a socket opens, so the open ones close with it.
  // They go first: a key whose owner is leaving is refused already, and a round
  // that stops here finds the key still active next time. Somebody else's
  // runtime for the same agent can connect again. A key that had ended before
  // this round closes nothing.
  const ending = credentials.flatMap(({ status, agentUserId }) => (status === 'active' && agentUserId ? [agentUserId] : []));
  const agents = ending.length ? await User.find({ _id: { $in: ending } })
    .select('username botMetadata').lean() : [];
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  if (agents.length) agents.forEach((agent) => require('./agentWebSocketService').disconnectAccount(agent));
  await AgentCredential.revokeCascade(credentials.map((credential) => credential._id));
  await Machine.deleteMany({ ownerUserId: userId });
  // DM membership is historical: removing one side would break strict 1:1.
  // The deleted account cannot authenticate; its owned runtimes pause below.
  const leftPods = await Pod.find({ members: userId, type: { $nin: [...DM_POD_TYPES_GUARD] as PodType[] } }).select('_id').lean();
  await Pod.updateMany({ members: userId, type: { $nin: [...DM_POD_TYPES_GUARD] as PodType[] } },
    { $pull: { members: userId } });
  // F675: as on a leave, a pending card that waited on them now waits on
  // someone else, who gets a Needs-you row. Never throws, emails nobody.
  // Only the pods read above are re-asked: one they joined between that read
  // and the pull, or a run that stops before this loop, leaves its cards
  // until the pod's next membership change re-asks them.
  for (const pod of leftPods) {
    // eslint-disable-next-line no-await-in-loop, global-require, @typescript-eslint/no-require-imports
    await require('./attentionItemService').recomputeDecisionRowsForPod(pod._id);
  }
  // Every grant they own ends, pod grants in every pod (DM rooms included: the
  // membership kept there is history, not a live share) and seat grants (F664).
  // Never throws; every sweep round runs this again, and use refuses any grant
  // whose owner has a deletion request or is gone, DM rooms included.
  await endOwnerGrants({ userId });
  await AgentInstallation.updateMany(
    // `stale` as well: such a row wakes when its key calls (quietInstallationService).
    { installedBy: userId, status: { $in: ['active', 'stale'] } },
    { $set: { status: 'paused' } },
  );
  // The agent stays; how its last turn on their computer ended does not.
  await User.updateMany({ isBot: true, 'botMetadata.ownerUserId': userId }, { $set: { lastTurn: null } });
  await DeviceAuthorization.deleteMany({ userId });
  await OAuthLoginState.deleteMany({ userId });
  // F765 (ADR-038 §8): the hand-back snapshots of their agents' work, stored
  // under their consent, go with them; the hand-backs stay. After the
  // credentials, so a Postgres outage never holds their removal back; a
  // failure here throws, and every sweep round runs this again.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  await require('../repositories/handBackRepository').clearWorkSnapshotsByGiver(String(userId));
  // F788: their id leaves the agent review dates they set; the dates stay and
  // read as due. Same retry contract as the snapshots above.
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  await require('../repositories/agentReviewRepository').clearSetBy(String(userId));

};

/**
 * F718: the pods nobody else used go with them (soloPodService: no other
 * person is a member or ever used it; agents don't count; when in doubt the
 * pod stays). Each goes through the same cascade as a pod delete, so their
 * agents' User rows and memory stay and only the membership goes. A shared pod
 * keeps their messages under the anonymous author (anonymizeChatAuthor).
 *
 * Only a receipt written since F718 (soloPodsDue) runs it; earlier deletions
 * saw a screen that promised nothing about their pods, and their pods are a
 * separate, gated backfill. Every pod they created or are in is written into
 * the receipt in the same write that creates it (establishCleanupReceipt and
 * the admin delete), so the list exists before revokeOwnedAccess takes them
 * out of their pods. A retry, or a sweep running beside the request, works
 * from that list. deleteSoloPod deletes a pod only if nobody else used it; a
 * shared or unclear pod just comes off the list. A solo pod waits for a second
 * check on a later round (soloPodSettle) and stays on the list meanwhile. One
 * pod that fails doesn't stop the rest; it stays on the list for the next
 * round, and the pass is marked done only when the list is empty.
 */
const deleteSoloPods = async (userId: string): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId)
    .select('soloPodsDue soloPodIds soloPodsDeletedAt soloPodsCheckAt').lean();
  if (!receipt?.soloPodsDue) return;
  if (receipt.soloPodsDeletedAt) {
    // Two passes racing past a wait can leave a schedule on a finished list;
    // left alone, it would take a due slot on every sweep.
    if (receipt.soloPodsCheckAt) await AccountDeletion.updateOne({ _id: userId }, { $unset: { soloPodsCheckAt: 1 } });
    return;
  }
  let podIds = receipt.soloPodIds;
  // Both writers put the list in the receipt; this only fills one that lacks
  // it, as a backstop.
  if (!Array.isArray(podIds)) {
    const found = await candidatePodIdsOf(userId);
    // The first list written wins, so a request and a sweep agree on it.
    await AccountDeletion.updateOne({ _id: userId, soloPodIds: { $exists: false } }, { $set: { soloPodIds: found } });
    podIds = (await AccountDeletion.findById(userId).select('soloPodIds').lean())?.soloPodIds || [];
  }
  let failed = 0;
  // The earliest a closed pod's wait ends, so the sweep comes back for it then.
  let checkAt: number | null = null;
  for (const podId of podIds) {
    try {
      // F722: written down once this pass has deleted the pod record, so the
      // memory pass can tell a pod this deletion took from one that went some
      // other way. A write that fails leaves it unrecorded, which only keeps
      // memory; the rest of the pod still goes.
      const onDeleted = () => AccountDeletion.updateOne({ _id: userId }, { $addToSet: { soloPodsDeleted: podId } })
        .catch((error: Error) => console.warn('[account-deletion] deleted pod not recorded:', error?.name || 'Error'));
      // eslint-disable-next-line no-await-in-loop
      if (await deleteSoloPod(podId, userId, { onDeleted }) === 'waiting') {
        // eslint-disable-next-line no-await-in-loop
        const closed = await Pod.findById(podId).select('soloCheck.at soloCheck.closing').lean() as
          { soloCheck?: { at?: Date; closing?: Date } } | null;
        // The wait counts from when the close took effect, the later of its two stamps.
        const at = closed?.soloCheck?.at;
        const ends = at instanceof Date ? soloCloseWindow(at, closed?.soloCheck?.closing).from.getTime()
          : Date.now() + soloPodSettle.ms;
        checkAt = Math.min(checkAt ?? Infinity, ends);
        continue; // eslint-disable-line no-continue
      }
      // eslint-disable-next-line no-await-in-loop
      await AccountDeletion.updateOne({ _id: userId }, { $pull: { soloPodIds: podId } });
    } catch {
      failed += 1;
    }
  }
  // A request and a sweep can run this beside each other. A deadline always
  // lands: one gone stale costs one early visit, which clears it. Clearing
  // lands only on the deadline this pass read, so a pass that ends with no pod
  // waiting can't clear a deadline another pass saved meanwhile, which would
  // leave that pod to the rotation. A pass where a pod threw clears nothing:
  // that pod may still be waiting, and the deadline may be its own. The sweep
  // moves an expired one on (SOLO_POD_RETRY_BACKOFF_MS) so it can't hold a
  // due slot every round.
  if (checkAt !== null) {
    await AccountDeletion.updateOne({ _id: userId }, { $set: { soloPodsCheckAt: new Date(checkAt) } });
  } else if (receipt.soloPodsCheckAt && !failed) {
    await AccountDeletion.updateOne({ _id: userId, soloPodsCheckAt: { $eq: receipt.soloPodsCheckAt } },
      { $unset: { soloPodsCheckAt: 1 } });
  }
  if (failed) throw new Error(`${failed} of their pods not deleted yet`);
  await AccountDeletion.updateOne({ _id: userId, soloPodIds: { $size: 0 } },
    { $set: { soloPodsDeletedAt: new Date() } });
};

/**
 * F722: the memory Commonly keeps for an agent goes with the person when we
 * can tell the agent only ever worked with them (agentMemoryRetention): the
 * installer ledger covers its whole life and names only them, and every pod
 * its memory is tied to was theirs alone. The agent's identity stays.
 *
 * Only in the sweep, only on receipts written since F722 (memoryDue), and only
 * once the pods are done (soloPodsDeletedAt) and no runtime they installed is
 * still active. A pod this deletion deleted counts as theirs alone, one still
 * standing is judged as it is now, and one that went any other way can't be
 * checked, so the memory stays.
 *
 * Pausing a runtime doesn't stop a memory write that was already past its
 * auth check, and that write can recreate a record after the delete. So the
 * pass is marked done (memoryCheckedAt) only by a round that finds nothing to
 * delete at least soloPodSettle after the last round that deleted something,
 * found a write, or first ran (memoryCleanAt): the same bound on how long a
 * request runs that the pod pass relies on. Until then every round judges
 * again, so a late write is caught and deleted, which starts the wait over.
 */
const deleteMemoryOnlyTheyUsed = async (userId: string): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId)
    .select('memoryDue memoryCheckedAt memoryCleanAt soloPodsDeletedAt soloPodsDeleted').lean();
  if (!receipt?.memoryDue || receipt.memoryCheckedAt || !receipt.soloPodsDeletedAt) return;
  // An active runtime can still write memory. revokeOwnedAccess pauses them
  // every round; a round where it failed before the pause leaves this for later.
  if (await AgentInstallation.exists({ installedBy: userId, status: 'active' })) return;
  const deletedHere = new Set((receipt.soloPodsDeleted || []).map(String));
  const podCheck: PodCheck = async (podId) => {
    const verdict = await soloVerdictById(podId, userId);
    return verdict === 'gone' && deletedHere.has(String(podId)) ? 'solo' : verdict;
  };
  let acted = false;
  for (const identity of await identitiesWithMemoryInstalledBy(userId)) {
    // eslint-disable-next-line no-await-in-loop
    if (await deleteMemoryThatGoes(identity, userId, podCheck) !== 'kept') acted = true;
  }
  const cleanAt = receipt.memoryCleanAt instanceof Date ? receipt.memoryCleanAt : null;
  if (acted || !cleanAt) {
    await AccountDeletion.updateOne({ _id: userId }, { $set: { memoryCleanAt: new Date() } });
    return;
  }
  if (Date.now() - cleanAt.getTime() < soloPodSettle.ms) return;
  // Only on the wait this round read: a round that deleted meanwhile started it over.
  await AccountDeletion.updateOne({ _id: userId, memoryCleanAt: cleanAt }, { $set: { memoryCheckedAt: new Date() } });
};

const anonymizeChatAuthor = async (userId: string): Promise<void> => {
  // Shared messages remain. Their PG author join keeps an anonymous tombstone;
  // it must not preserve the deleted person's display name or avatar.
  if (pool) {
    const dmTypes = [...DM_POD_TYPES_GUARD];
    const dmTypeParams = dmTypes.map((_type, index) => `$${index + 2}`).join(', ');
    await pool.query(
      `DELETE FROM pod_members WHERE user_id = $1
       AND pod_id NOT IN (SELECT id FROM pods WHERE type IN (${dmTypeParams}))`,
      [userId, ...dmTypes],
    );
    await pool.query(
      'UPDATE users SET username = $2, profile_picture = NULL, updated_at = $3 WHERE _id = $1',
      [userId, 'Deleted user', new Date()],
    );
  }
};

// F819: the clean-ups keep each pod's last chat recap, so one naming this
// person would no longer age out. The recaps of the pods they wrote in go; the
// next hourly summary reads their messages under the anonymous author. Their own
// digests go too, and the lines that quote them in other people's.
// A summary run that read the old name can still save after that, so a later
// sweep takes, once, what was saved within RECAP_LATE_RUN_MS of the first pass:
// far longer than the model calls a run makes.
const RECAP_LATE_RUN_MS = 60 * 60 * 1000;
const deleteRecapsAndDigestsOf = async (userId: string, nameGone: boolean): Promise<void> => {
  const receipt = await AccountDeletion.findById(userId).select('recapsDeletedAt recapsSweptAt').lean();
  if (receipt?.recapsSweptAt) return;
  const lateUntil = receipt?.recapsDeletedAt
    ? new Date(receipt.recapsDeletedAt.getTime() + RECAP_LATE_RUN_MS) : null;
  if (lateUntil && lateUntil.getTime() > Date.now()) return;
  const wrote: unknown[] = pool
    ? (await pool.query('SELECT DISTINCT pod_id FROM messages WHERE user_id = $1', [userId]))
      .rows.map((row: { pod_id: string }) => row.pod_id)
    : await Message.distinct('podId', { userId });
  const podIds = wrote.map(String).filter((id) => Types.ObjectId.isValid(id));
  if (podIds.length) {
    const theirs = { podId: { $in: podIds }, ...(lateUntil ? { createdAt: { $lte: lateUntil } } : {}) };
    await Summary.deleteMany({ type: 'chats', ...theirs });
    await removeRecapCopies(theirs);
  }
  await deleteDigestsOf(userId);
  // A pass counts only once the name is gone: until then a run can still read it.
  if (!nameGone) return;
  await AccountDeletion.updateOne({ _id: userId },
    { $set: lateUntil ? { recapsSweptAt: new Date() } : { recapsDeletedAt: new Date() } });
};

const deleteOwnedUploads = async (userId: string): Promise<void> => {
  // New keys carry an ownership namespace. This also finds bytes whose File
  // save failed after put, or whose metadata was removed during a late put.
  await getObjectStore().deletePrefix(`user-${userId}-`);
  const files = await File.find({ uploadedBy: userId }).select('_id fileName').lean();
  for (const file of files) {
    // Legacy keys have no namespace; retain metadata until deletion succeeds.
    // eslint-disable-next-line no-await-in-loop
    await getObjectStore().delete(file.fileName);
    // eslint-disable-next-line no-await-in-loop
    await File.deleteOne({ _id: file._id, uploadedBy: userId });
  }
};

// An admin gives up the role before deleting their own account. Another admin
// can delete one who still has it, and says so on the claim.
const MAY_BE_DELETED = { $or: [{ role: { $ne: 'admin' as const } }, { accountDeletionByAdmin: true }] };

// Only called after request re-authentication or for an already authorized,
// stale marker. Recovery retains a failed preflight for a later bounded retry.
const establishCleanupReceipt = async (user: IUser, releaseOnBillingFailure = true): Promise<void> => {
  const userId = String(user._id);
  await dropReceiptIfNotLeaving(userId);
  // A receipt means billing preflight already succeeded. Otherwise claim the
  // non-admin row before Stripe. A stale claim recovers a crashed preflight;
  // the provider request is bounded below this five-minute lease.
  if (!await AccountDeletion.exists({ _id: userId })) {
    // Only a claim at least that old can be taken over, so it is here to read.
    const earlier = await User.findById(userId).select('accountDeletionRequestedAt accountDeletionByAdmin').lean();
    const claimedAt = new Date();
    const claimed = await User.updateOne({
      _id: userId,
      isBot: { $ne: true },
      $and: [MAY_BE_DELETED, {
        $or: [{ accountDeletionRequestedAt: { $exists: false } },
          { accountDeletionRequestedAt: { $lt: new Date(claimedAt.getTime() - 300_000) } }],
      }],
    }, { $set: { accountDeletionRequestedAt: claimedAt } });
    if (claimed.matchedCount !== 1) {
      throw new AccountDeletionError(409, 'ACCOUNT_CHANGED',
        'Your account changed or deletion is already in progress. Try again shortly.');
    }
    try {
      await cancelSubscriptionForDeletion(userId, user.billing);
    } catch (error) {
      // Release only this attempt's claim. Credentials and uploads are intact.
      // An admin's claim it took over goes back as it was, for the recovery.
      if (releaseOnBillingFailure) {
        await User.updateOne({ _id: userId, accountDeletionRequestedAt: claimedAt },
          earlier?.accountDeletionByAdmin && earlier.accountDeletionRequestedAt
            ? { $set: { accountDeletionRequestedAt: earlier.accountDeletionRequestedAt } }
            : { $unset: { accountDeletionRequestedAt: 1, accountDeletionByAdmin: 1 } });
      }
      throw error;
    }
    // F718: the pods to check, and the connections whose pods will be told, go
    // in with the receipt, in one write, so a receipt never exists without
    // them. A failed read leaves no receipt, and nothing has been revoked yet:
    // the request fails, and the stranded recovery in the sweep tries again
    // with every membership still in place.
    const soloPodIds = await candidatePodIdsOf(userId);
    const connectionsToAnnounce = await connectionsToAnnounceFor(userId);
    const agentsToClear = await agentsWithUnrecordedSettings(userId);
    await AccountDeletion.updateOne({ _id: userId },
      { $setOnInsert: {
        createdAt: new Date(), soloPodsDue: true, memoryDue: true, personRecordsDue: true,
        connectionsDue: true, soloPodIds, connectionsToAnnounce, agentsToClear,
      } }, { upsert: true });
  }
};

const ACCOUNT_DELETION_SWEEP_BATCH = 100;
// Receipts whose wait is over take at most half a round, so the rotation
// always has the other half: receipts that keep failing can't hold every slot
// and keep the rest (their uploads, their User row) from ever being swept.
const ACCOUNT_DELETION_DUE_SLOTS = ACCOUNT_DELETION_SWEEP_BATCH / 2;
// A receipt whose solo-pod pass threw keeps its deadline, since a pod may
// still be waiting, but an expired one moves this far on. It then queues
// behind deadlines that came due since, instead of at the head every round.
export const SOLO_POD_RETRY_BACKOFF_MS = 5 * 60 * 1000;
const SWEEP_LEASE_ID = 'account-deletion-sweep';
const SWEEP_LEASE_MS = 120_000;

// A greeting still waiting for someone who has left would make an agent welcome
// a person who isn't there. It repeats until a pass has succeeded a day after
// the receipt: no request that could queue one outlives that, and the lookup
// has no index.
const dropWaitingGreetings = async (userId: string): Promise<void> => {
  const receipt = await AccountDeletion.findOne({ _id: userId, connectionsDue: true, greetingsDroppedAt: { $exists: false } })
    .select('createdAt').lean();
  if (!receipt) return;
  await AgentEvent.deleteMany({ type: 'first_contact', status: 'pending', 'payload.userId': userId });
  if (Date.now() - receipt.createdAt.getTime() > LATE_WRITE_MS) {
    await AccountDeletion.updateOne({ _id: userId }, { $set: { greetingsDroppedAt: new Date() } });
  }
};

/** Bounded, fair retries retain intents until all late producers are fenced. */
export const sweepAccountDeletions = async (): Promise<void> => {
  const ownerId = randomUUID();
  const now = new Date();
  try {
    await SchedulerHeartbeatLease.findOneAndUpdate(
      { _id: SWEEP_LEASE_ID, expiresAt: { $lte: now } },
      { $set: { ownerId, expiresAt: new Date(now.getTime() + SWEEP_LEASE_MS) } },
      { upsert: true, returnDocument: 'after' },
    );
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return;
    throw error;
  }
  const renewLease = async (): Promise<void> => {
    const renewed = await SchedulerHeartbeatLease.updateOne(
      { _id: SWEEP_LEASE_ID, ownerId },
      { $set: { expiresAt: new Date(Date.now() + SWEEP_LEASE_MS) } },
    );
    if (renewed.matchedCount !== 1) throw new Error('Account deletion sweep lease lost');
  };
  const errors: unknown[] = [];
  const failedIds: string[] = [];
  try {
    // Recover the gap between the authorized marker and receipt creation.
    // Fresh billing preflights are excluded. Existing receipts need no recovery.
    const stranded = await User.aggregate<IUser>([
      { $match: { accountDeletionRequestedAt: { $lt: new Date(Date.now() - 300_000) },
        isBot: { $ne: true }, ...MAY_BE_DELETED } },
      { $sort: { accountDeletionRequestedAt: 1, _id: 1 } },
      { $lookup: { from: AccountDeletion.collection.name, localField: '_id',
        foreignField: '_id', as: 'cleanupReceipt' } },
      { $match: { 'cleanupReceipt.0': { $exists: false } } },
      { $limit: ACCOUNT_DELETION_SWEEP_BATCH },
      { $unset: 'cleanupReceipt' },
    ]);
    for (const user of stranded) {
      // eslint-disable-next-line no-await-in-loop
      await renewLease();
      try {
        // eslint-disable-next-line no-await-in-loop
        await establishCleanupReceipt(user, false);
      } catch (error) {
        errors.push(error);
        failedIds.push(String(user._id));
      }
    }
    // Receipts with a closed pod whose wait is over go first. The rotation
    // below reaches each receipt only every (receipts / batch) minutes, and a
    // close not finished within half its lifetime starts over, so a close left
    // to the rotation alone could start over on every visit and never finish.
    // They take at most half the round (ACCOUNT_DELETION_DUE_SLOTS).
    const due = await AccountDeletion.find({ soloPodsCheckAt: { $lte: new Date() } })
      .sort({ soloPodsCheckAt: 1, _id: 1 }).limit(ACCOUNT_DELETION_DUE_SLOTS).select('_id').lean();
    const rotation = await AccountDeletion.find({ _id: { $nin: due.map((receipt) => receipt._id) } })
      .sort({ lastSweptAt: 1, _id: 1 }).limit(ACCOUNT_DELETION_SWEEP_BATCH - due.length).select('_id').lean();
    const receipts = [...due, ...rotation];
    const leavers: typeof receipts = [];
    for (const receipt of receipts) {
      // Renew between receipts. If this worker lost its lease, stop starting
      // work; expiry recovers a crashed worker and deletes remain idempotent.
      // eslint-disable-next-line no-await-in-loop
      await renewLease();
      const userId = String(receipt._id);
      // Each step is its own attempt. The steps don't depend on each other, so
      // one that keeps failing (a store that's down, a vendor that refuses)
      // must not hold back the rest, two of which remove credentials. Any
      // failure marks the receipt failed, and every later round retries it.
      const soloPodsStep = () => deleteSoloPods(userId);
      let nameGone = false;
      const steps: Array<() => Promise<unknown>> = [
        // Before revokeOwnedAccess removes their memberships (deleteSoloPods).
        soloPodsStep,
        () => revokeOwnedAccess(userId),
        // F722. It checks for itself that the pods are done and that no
        // runtime of theirs is still active, so a round where the step above
        // failed before its pause leaves it for a later round.
        () => deleteMemoryOnlyTheyUsed(userId),
        () => anonymizeChatAuthor(userId).then(() => { nameGone = true; }),
        // After the anonymising, so a recap written next names no one.
        () => deleteRecapsAndDigestsOf(userId, nameGone),
        // Receipts stay, so this round also catches a late line: an agent that
        // outlives its owner keeps botMetadata.ownerUserId, and that must stay,
        // because without it the next caller is stamped as the agent's owner.
        () => deleteOpeningsFor(userId),
        () => deleteOwnedUploads(userId),
        // An admin delete leaves these to this round.
        () => deletePersonRecords(userId),
        () => deleteByoEventsFor(userId),
        () => deleteRunReportsFor(userId),
        () => clearStopReportsOfOwner(userId),
        () => deleteUiEventsFor(userId),
        () => deleteTurnUsageFor(userId),
        // A receipt means the deletion was decided: billing preflight passed,
        // or an admin chose it. A row still here under a claim past the
        // preflight lease is a delete that died before its last step. Finish
        // it, or the person stays half-deleted and their email stays stored.
        // An admin retry can't, because its claim needs the marker unset.
        // Their invitation request goes first: only this row has the email
        // that finds it.
        async () => {
          const left = {
            _id: userId,
            isBot: { $ne: true },
            accountDeletionRequestedAt: { $lt: new Date(Date.now() - 300_000) },
          };
          const row = await User.findOne(left).select('email').lean();
          if (!row) return;
          await deleteInvitationRequestsOf(row.email);
          await User.deleteOne(left);
        },
        // This also catches a connection created after the receipt by a
        // request that was already past auth when the account was marked.
        () => removeOwnedConnections(userId),
        () => removeOwnedProviderKeys(userId),
        () => removeTokensTheyMade(userId),
        () => dropWaitingGreetings(userId),
        // The pod offers run in their own pass, below.
      ];
      let failed = false;
      // Whoever writes a receipt has marked the account first, or removed it,
      // and a mark stays once the receipt is there. So an account that is here
      // with no mark isn't being deleted, and nothing of it is touched. The
      // receipt is read again after the mark: a new deletion drops an old
      // receipt before it marks the account, and writes its own only once
      // billing has passed. Until then it can still be called off.
      let leaving = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        leaving = !await User.exists({ _id: userId, accountDeletionRequestedAt: { $exists: false } })
          && Boolean(await AccountDeletion.exists({ _id: userId }));
      } catch (error) {
        errors.push(error);
        failed = true;
      }
      if (leaving) leavers.push(receipt);
      // A receipt passed over moves its deadline too, so it holds no due slot.
      let soloPodsFailed = !leaving;
      for (const step of leaving ? steps : []) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await step();
        } catch (error) {
          errors.push(error);
          failed = true;
          if (step === soloPodsStep) soloPodsFailed = true;
        }
      }
      if (soloPodsFailed) {
        // Only a deadline still expired moves. One a pass saved meanwhile for
        // a waiting pod is in the future, and stays as it is.
        try {
          // eslint-disable-next-line no-await-in-loop
          await AccountDeletion.updateOne({ _id: receipt._id, soloPodsCheckAt: { $lte: new Date() } },
            { $set: { soloPodsCheckAt: new Date(Date.now() + SOLO_POD_RETRY_BACKOFF_MS) } });
        } catch (error) {
          errors.push(error);
        }
      }
      if (failed) failedIds.push(userId);
      // Rotate failed receipts too: one persistent failure cannot starve the
      // remaining queue. Keep the intent, so every later round retries it.
      try {
        // eslint-disable-next-line no-await-in-loop
        await AccountDeletion.updateOne({ _id: receipt._id }, { $set: { lastSweptAt: new Date() } });
      } catch (error) {
        errors.push(error);
        failedIds.push(userId);
      }
    }
    // F659: the pod offers, once every receipt's cleanup has run, within one
    // bound for the round. They go in their own order, least recently tried
    // (or never) first, and each is stamped as it starts: the cleanup order
    // above comes back the same every round, so an offer that keeps using the
    // whole bound would otherwise hold back every receipt after it for good.
    // Receipts the bound doesn't reach are offered first on a later round. A
    // failed read of that order leaves this round in cleanup order. A failed
    // stamp is logged and the round keeps its order; that receipt keeps its
    // older stamp, so it stays early on the next round too. One bound for the
    // round (podOfferBound.runOut), and no offer starts once it is spent. The
    // loop checks the same signal that ends an offer's wait, not the wall
    // clock, so an offer the bound cut short is always the round's last.
    // The order read and each attempt stamp are bounded too: a write still
    // waiting when the bound runs out ends the round, and is left to finish
    // (or fail) on its own.
    const bound = podOfferBound.runOut(podOfferBound.ms);
    let spent = false;
    bound.done.then(() => { spent = true; });
    const beforeSpent = <T>(work: Promise<T>): Promise<{ value?: T; spent: boolean }> => {
      work.catch(() => {});
      return Promise.race([
        work.then((value) => ({ value, spent: false })),
        bound.done.then(() => ({ spent: true })),
      ]);
    };
    let offerOrder: Array<{ _id: Types.ObjectId }> = leavers;
    try {
      const read = await beforeSpent(AccountDeletion.find({ _id: { $in: leavers.map((receipt) => receipt._id) } })
        .sort({ podOffersTriedAt: 1, _id: 1 }).select('_id').lean().exec() as Promise<Array<{ _id: Types.ObjectId }>>);
      offerOrder = read.spent ? [] : read.value || leavers;
    } catch (error) {
      console.error('[account-deletion] reading the pod offer order failed; this round offers in cleanup order:',
        (error as Error)?.message);
    }
    try {
      for (const receipt of offerOrder) {
        if (spent) break;
        // Bounded like the writes below: a renewal still waiting when the
        // bound runs out ends the round, before any stamp or offer. One that
        // finds the lease lost still throws.
        // eslint-disable-next-line no-await-in-loop
        if ((await beforeSpent(renewLease())).spent || spent) break;
        try {
          // eslint-disable-next-line no-await-in-loop
          await beforeSpent(AccountDeletion.updateOne({ _id: receipt._id }, { $set: { podOffersTriedAt: new Date() } })
            .exec());
        } catch (error) {
          console.error('[account-deletion] stamping the pod offer try failed for user=%s:', String(receipt._id),
            (error as Error)?.message);
        }
        if (spent) break;
        // eslint-disable-next-line no-await-in-loop
        await offerTheirPods(String(receipt._id), bound.done);
      }
    } finally {
      bound.cancel();
    }
    if (errors.length) throw new AggregateError(errors, `Account deletion cleanup failed: ${failedIds.join(',')}`);
  } finally {
    await SchedulerHeartbeatLease.deleteOne({ _id: SWEEP_LEASE_ID, ownerId });
  }
};

/** Human deletion pauses owned runtimes, preserving independent agent User/memory rows. */
export const deleteOwnAccount = async (
  userId: string,
  bearer: string,
  password: unknown,
): Promise<void> => {
  const user = await User.findById(userId);
  if (!user || user.isBot) {
    throw new AccountDeletionError(403, 'HUMAN_ACCOUNT_REQUIRED', 'Only human accounts can use account deletion.');
  }
  if (user.password) {
    if (typeof password !== 'string' || !password || password.length > 1024) {
      throw new AccountDeletionError(401, 'PASSWORD_REQUIRED', 'Enter your password to delete your account.');
    }
    if (!await user.comparePassword(password)) {
      throw new AccountDeletionError(401, 'PASSWORD_REQUIRED', 'Incorrect password.');
    }
  } else {
    const claims = jwt.verify(bearer, process.env.JWT_SECRET!) as jwt.JwtPayload;
    const age = Math.floor(Date.now() / 1000) - claims.oauthAuthenticatedAt;
    if (String(claims.id) !== userId || !Number.isSafeInteger(claims.oauthAuthenticatedAt)
      || age < 0 || age > 300) {
      throw new AccountDeletionError(401, 'REAUTH_REQUIRED',
        'Sign in again with your OAuth provider, then confirm deletion within five minutes.');
    }
  }
  // Admins hand off their role before deleting. A separate count followed by
  // deletion lets two admins both pass and remove the final administrators.
  if (user.role === 'admin') {
    throw new AccountDeletionError(409, 'ADMIN_HANDOFF_REQUIRED',
      'Transfer administration and ask another admin to make this a member account before deleting it.');
  }

  await establishCleanupReceipt(user);
  // Before revokeOwnedAccess removes their memberships. A failure here doesn't
  // hold back the revocation; the sweep's next round tries again.
  try {
    await deleteSoloPods(userId);
  } catch (error) {
    console.warn('[account-deletion] solo pods not deleted yet:', (error as Error)?.name || 'Error');
  }
  await revokeOwnedAccess(userId);
  // Agent memory is left to the sweep (deleteMemoryOnlyTheyUsed): it waits
  // for the pods, which are usually still waiting here.

  await deleteOwnedUploads(userId);

  await anonymizeChatAuthor(userId);
  // A failure here leaves the recaps to the sweep.
  try {
    await deleteRecapsAndDigestsOf(userId, true);
  } catch (error) {
    console.warn('[account-deletion] pod recaps not deleted yet:', (error as Error)?.name || 'Error');
  }
  // Their ids on record lines go; the lines stay, so every chain still verifies.
  await deleteOpeningsFor(userId);
  // The privacy policy says deleting the account deletes these.
  await deleteByoEventsFor(userId);
  await deleteRunReportsFor(userId);
  await clearStopReportsOfOwner(userId);
  await deleteUiEventsFor(userId);
  // F850. A failure here leaves these to the sweep.
  try {
    await deletePersonRecords(userId);
  } catch (error) {
    console.warn('[account-deletion] records about them not deleted yet:', (error as Error)?.name || 'Error');
  }
  await deleteInvitationRequestsOf(user.email);
  await deleteTurnUsageFor(userId);
  await User.deleteOne({ _id: userId, isBot: { $ne: true }, role: { $ne: 'admin' } });
  disconnectUserSessionSockets(userId);
};
