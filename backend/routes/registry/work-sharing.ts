// ADR-038 §4 (F657): the owner's per-pod consent for a pod's members to see
// where their agent is working. Only the agent's runtime-identity owner may
// read or set it: no installer path, no admin path, no mention-installer path
// (`ownsRuntimeIdentity` refuses all three). The installer's config PATCH
// can't reach it, because the field sits outside `config`. Both routes cover
// only pods the owner is a member of: the agent may be installed in a pod the
// owner isn't in (someone else's agent-room, say), and that pod's name and
// members are not the owner's to read. Consent stands only while its giver is
// a member anyway (agentWorkState.consentStands).
import express from 'express';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import { AgentInstallation } from '../../models/AgentRegistry';
import AgentRuntimeObservation from '../../models/AgentRuntimeObservation';
import { cloudflareIpRateLimitKeyGenerator } from '../../middleware/ipRateLimit';
import { IDENTITY_COLLATION, OLDEST_FIRST, installationIdentityFilter } from '../../services/agentInstallationIdentity';
import { ownsRuntimeIdentity } from '../../services/runtimeIdentityOwnership';
import { isWorkMode, podCarriesWork, sharesWork } from '../../services/agentWorkState';
import { seatEnvironmentKey } from '../../services/seatEnvironmentProjection';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('../../services/agentIdentityService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DMService = require('../../services/dmService').default;

const router = express.Router();
const limiter = rateLimit({
  windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req) => cloudflareIpRateLimitKeyGenerator(req as never),
});

type PodRow = { _id: mongoose.Types.ObjectId; name?: string; type?: string; members?: unknown[] };

const identityOf = (req: express.Request) => {
  const agentName = String(req.params.name || '').trim().toLowerCase();
  const rawInstance = req.body?.instanceId ?? req.query?.instanceId;
  const instanceId = typeof rawInstance === 'string' && rawInstance.trim() ? rawInstance.trim() : 'default';
  return { agentName, instanceId };
};

/** 403 unless the caller owns the agent's runtime identity; null when they do. */
const ownerRefusal = async (req: express.Request, agentName: string, instanceId: string) => {
  const userId = (req as any).user?.id;
  if (!userId) return { status: 401, body: { code: 'auth_required' } };
  const ownership = await ownsRuntimeIdentity(userId, agentName, instanceId.toLowerCase());
  return ownership.owned ? null : { status: 403, body: { code: 'work_sharing_owner_only' } };
};

/**
 * Which consent a client saw: the install's generation, the consent's revision,
 * and the row they were read from. An uninstall or a return from uninstalled
 * moves the first, and every consent write moves the second, so a save sent
 * against an older version is refused instead of landing after a newer choice
 * or a reinstall. A row deleted and made again starts both at 0 like the one it
 * replaced, so the row's id is part of it too.
 * A version from before ids were part of it still parses, and never matches.
 */
type ConsentRow = {
  _id?: unknown; installGeneration?: number; workSharingRevision?: number;
  workSharing?: { mode?: string; toAgents?: boolean };
};
// ADR-038 §9: whether the pod's other agents are told too. Only under a mode
// that shares, so a flag left on a row whose mode is off never reads as on.
const toAgentsOf = (workSharing: { mode?: string; toAgents?: unknown } | undefined) => (
  sharesWork(workSharing?.mode) && workSharing?.toAgents === true
);
const VERSION = /^\d{1,15}\.\d{1,15}(\.[a-f0-9]{24})?$/;
// How much each mode shows: a save without a version may only lower it.
const WIDTH: Record<string, number> = { off: 0, branch: 1, files: 2 };
const versionOf = (row: ConsentRow) => (
  `${Number(row.installGeneration) || 0}.${Number(row.workSharingRevision) || 0}.${String(row._id)}`
);

// Both routes read in OLDEST_FIRST order (agentInstallationIdentity.ts), and
// the list keeps the first row per pod, so a save sent with the version the
// list gave lands on the row it was read from.

/** What the owner is shown when choosing: the pod's name and how many members will see it. */
const describePod = (pod: PodRow) => ({
  podId: String(pod._id),
  podName: pod.name || 'Pod',
  memberCount: (pod.members || []).length,
  eligible: podCarriesWork(pod),
});

router.get('/agents/:name/work-sharing', limiter, auth, async (req: express.Request, res: express.Response) => {
  try {
    const { agentName, instanceId } = identityOf(req);
    if (!agentName) return res.status(400).json({ code: 'agent_name_required' });
    const refusal = await ownerRefusal(req, agentName, instanceId);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    const installations = await AgentInstallation.find({
      ...installationIdentityFilter(agentName, instanceId), status: 'active',
    }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST)
      .select('podId workSharing installGeneration workSharingRevision')
      .lean() as Array<{
        podId: unknown; workSharing?: { mode?: string; toAgents?: boolean };
        installGeneration?: number; workSharingRevision?: number;
      }>;
    const listed: PodRow[] = await Pod.find({
      _id: { $in: installations.map(({ podId }) => podId) }, members: (req as any).user.id,
    }).select('name type members publicRead communityListed joinPolicy').lean();
    // The membership filter decides what is listed; canViewPod, the read gate
    // every pod-scoped read goes through, has to agree as well.
    const viewable = await Promise.all(listed.map((pod) => DMService.canViewPod((req as any).user.id, pod)));
    const pods = listed.filter((_pod, index) => viewable[index] === true);
    // Reversed, so the first row per pod (the oldest) is the one kept.
    const byPod = new Map(installations
      .map((installation) => [String(installation.podId), installation] as const).reverse());
    // For the confirm that turns `toAgents` on (ADR-038 §9 D1): how many other
    // agents in each pod would be told. Distinct identities, so two rows of
    // one agent count once, and never this agent itself.
    const self = seatEnvironmentKey(agentName, instanceId);
    const othersByPod = new Map<string, Set<string>>();
    if (pods.length) {
      (await AgentInstallation.find({ podId: { $in: pods.map((pod) => pod._id) }, status: 'active' })
        .select('agentName instanceId podId')
        .lean() as Array<{ agentName?: string; instanceId?: string; podId: unknown }>)
        .forEach((row) => {
          const key = seatEnvironmentKey(row.agentName, row.instanceId);
          if (key === self) return;
          const podKey = String(row.podId);
          if (!othersByPod.has(podKey)) othersByPod.set(podKey, new Set());
          othersByPod.get(podKey)!.add(key);
        });
    }
    return res.json({
      pods: pods.map((pod) => {
        const installation = byPod.get(String(pod._id));
        return {
          ...describePod(pod),
          mode: installation?.workSharing?.mode || 'off',
          toAgents: toAgentsOf(installation?.workSharing),
          otherAgents: othersByPod.get(String(pod._id))?.size || 0,
          version: installation ? versionOf(installation) : null,
        };
      }),
    });
  } catch (error) {
    console.error('work-sharing read failed:', (error as Error).message);
    return res.status(500).json({ code: 'work_sharing_unavailable' });
  }
});

router.put('/agents/:name/work-sharing/pods/:podId', limiter, auth, async (
  req: express.Request, res: express.Response,
) => {
  try {
    const { agentName, instanceId } = identityOf(req);
    const { podId } = req.params;
    const mode = req.body?.mode;
    // Optional, as the list gave it: a save sent against an older version is refused.
    const expectedVersion = req.body?.expectedVersion;
    if (!agentName) return res.status(400).json({ code: 'agent_name_required' });
    if (!mongoose.isValidObjectId(podId)) return res.status(400).json({ code: 'invalid_pod_id' });
    if (!isWorkMode(mode)) return res.status(400).json({ code: 'invalid_work_sharing_mode' });
    // ADR-038 §9: omitted means off, and only a mode that shares can tell other agents.
    const rawToAgents = req.body?.toAgents;
    if (rawToAgents !== undefined && typeof rawToAgents !== 'boolean') {
      return res.status(400).json({ code: 'invalid_to_agents' });
    }
    if (rawToAgents === true && mode === 'off') return res.status(400).json({ code: 'invalid_to_agents' });
    const toAgents = rawToAgents === true;
    if (expectedVersion !== undefined && (typeof expectedVersion !== 'string' || !VERSION.test(expectedVersion))) {
      return res.status(400).json({ code: 'invalid_expected_version' });
    }
    const refusal = await ownerRefusal(req, agentName, instanceId);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const installation = await AgentInstallation.findOne({
      ...installationIdentityFilter(agentName, instanceId), podId, status: 'active',
    }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST)
      .select('_id installGeneration workSharing workSharingRevision')
      .lean() as {
        _id: mongoose.Types.ObjectId; installGeneration?: number; workSharingRevision?: number;
        workSharing?: { mode?: string; grantId?: unknown; toAgents?: boolean };
      } | null;
    const pod: (PodRow & Record<string, unknown>) | null = await Pod.findById(podId)
      .select('name type members publicRead communityListed joinPolicy').lean();
    const userId = String((req as any).user.id);
    // A pod the owner isn't in answers the same as one the agent isn't in.
    if (!installation || !pod || !(pod.members || []).some((member) => String(member) === userId)) {
      return res.status(404).json({ code: 'agent_not_in_pod' });
    }
    // The consent changed since the client read it: another save landed, or the
    // agent was reinstalled (which turns sharing off). This save may have been
    // sent before a newer one, and is late, so nothing is stored and the client
    // is told what is stored now.
    const changed = (row: ConsentRow) => res.status(409).json({
      code: 'work_sharing_changed', mode: row.workSharing?.mode || 'off', toAgents: toAgentsOf(row.workSharing),
      version: versionOf(row),
    });
    if (expectedVersion !== undefined && versionOf(installation) !== expectedVersion) return changed(installation);
    // Withdrawing consent always works, so it can be taken back from a pod
    // that has since gone public: Off, and any save that only narrows what is
    // stored (a narrower mode, or `toAgents` turned off) and widens nothing.
    // Anything else needs a pod that carries work. Checked against the consent
    // the write is fenced on, and again on each retry with the pod read again
    // as well: the pod can be made public while this request waits, and a
    // narrowing that another request already stored is an unchanged choice by
    // the time this one retries.
    const narrowsOnly = (stored: { mode?: string; toAgents?: boolean } | undefined) => {
      const was = WIDTH[stored?.mode || 'off'] ?? 0;
      const told = toAgentsOf(stored);
      if (WIDTH[mode] > was || (toAgents && !told)) return false;
      return WIDTH[mode] < was || (told && !toAgents);
    };
    const notPrivate = (
      stored: { mode?: string; toAgents?: boolean } | undefined,
      podNow: Parameters<typeof podCarriesWork>[0] = pod,
    ) => mode !== 'off' && !podCarriesWork(podNow) && !narrowsOnly(stored);
    const refusedNotPrivate = () => res.status(409).json({ code: 'work_sharing_pod_not_private' });
    if (notPrivate(installation.workSharing)) return refusedNotPrivate();
    // A save with no version can't be told apart from one sent before the
    // newest choice and delayed on the way, so it may narrow sharing or turn
    // it off, never widen it: a late one can't undo a newer Off. Widening
    // sends the version the list gave, as every list from this server does.
    // Checked against the consent the write is fenced on (its grant), and
    // again on each retry, since every change of mode is a new grant.
    // Turning `toAgents` on widens too (ADR-038 §9): it tells more than people.
    const widens = (stored: { mode?: string; toAgents?: boolean } | undefined) => (
      expectedVersion === undefined && (WIDTH[mode] > (WIDTH[stored?.mode || 'off'] ?? 0)
        || (toAgents && !toAgentsOf(stored)))
    );
    if (widens(installation.workSharing)) return changed(installation);

    // Only onto the install this request checked: an uninstall moves the
    // generation, and so does a return from uninstalled, which keeps the _id
    // and the 'active' status. A write that lost that race stores nothing.
    // A row from before the generation has none, and any later save can store
    // the default 0 without an uninstall (which always takes it to 1 or more),
    // so missing and 0 match each other.
    //
    // Every change of mode is a new grant (a new grantId), and a work record
    // shows only under the grant it was written under. The same mode again
    // keeps its grant. Either write is conditional on the grant it read, so
    // it can't keep one that a change in between replaced, and two of the
    // same request at once don't each rotate: the one that misses reads the
    // consent again and decides again, so it keeps the grant the other just
    // wrote. The write hands back the row as it was, so the grant it replaced
    // is known exactly.
    //
    // Every consent write also takes the row's next revision, by $inc in the
    // write itself, so revisions follow the order the writes landed in and no
    // clock decides anything. Records from withdrawn grants go after the
    // write, in one step that can't reach a grant written after it: the grant
    // this write replaced (from the row as it was), and this row's records
    // under a lower revision. A grant written after this one has a higher
    // revision, so its records stay, and its own write clears this one's.
    // Another row's record is never this write's to remove, even one from a
    // row since deleted: a row created after this write may already have
    // written it. The pod read hides such a record, and the next report
    // replaces it (recordWorkReport). A report that read the replaced grant and lands
    // after this removes its own record (recordWorkReport). The pod read checks
    // the grant as well, so a failure here never shows a withdrawn record.
    const generation = installation.installGeneration;
    const atGeneration = {
      _id: installation._id, status: 'active' as const, installGeneration: generation ? generation : { $in: [null, 0] },
    };
    const current = installation.workSharing;
    // After the consent write, so nothing that can fail runs before it: a
    // withdrawal takes effect even if this lookup then throws, and the read
    // hides the withdrawn grant's records either way.
    const clearWork = async (grantFilter: Record<string, unknown>): Promise<unknown[]> => {
      const bots = (await User.find({
        isBot: true,
        'botMetadata.agentName': { $in: AgentIdentityService.identityNames(agentName) },
        'botMetadata.instanceId': instanceId,
      }).collation(IDENTITY_COLLATION).select('_id').lean()).map((bot: { _id: unknown }) => bot._id);
      if (!bots.length) return bots;
      await AgentRuntimeObservation.updateMany({
        agentUserId: { $in: bots }, 'work.podId': { $eq: podId }, ...grantFilter,
      }, { $unset: { work: 1 } });
      return bots;
    };
    type Before = { workSharing?: { grantId?: unknown }; workSharingRevision?: number } | null;
    // With a version, the write is also fenced on the revision this request
    // checked, so a save that lands between the check and the write is caught.
    const revisionRead = Number(installation.workSharingRevision) || 0;
    const atRevision = expectedVersion === undefined ? {}
      : { workSharingRevision: revisionRead ? revisionRead : { $in: [null, 0] } };
    const writeConsent = (grantId: unknown, fence: Record<string, unknown>) => AgentInstallation.findOneAndUpdate({
      ...atGeneration,
      ...atRevision,
      ...fence,
    }, {
      $set: { workSharing: { mode, setBy: (req as any).user.id, setAt: new Date(), grantId, toAgents } },
      $inc: { workSharingRevision: 1 },
    }, { returnDocument: 'before', projection: { workSharing: 1, workSharingRevision: 1 } }).lean() as Promise<Before>;
    let read: { mode?: string; grantId?: unknown; toAgents?: boolean } | undefined = current;
    let grant: unknown = null;
    let before: Before = null;
    let movedTo: ConsentRow | null = null;
    let stoppedNotPrivate = false;
    for (let attempt = 0; attempt < 3 && !before; attempt += 1) {
      if (attempt) {
        const [again, podAgain] = await Promise.all([
          AgentInstallation.findOne(atGeneration)
            .select('workSharing installGeneration workSharingRevision')
            .lean() as Promise<(ConsentRow & {
              workSharing?: { mode?: string; grantId?: unknown; toAgents?: boolean };
            }) | null>,
          Pod.findById(podId).select('type publicRead communityListed joinPolicy').lean() as
            Promise<Parameters<typeof podCarriesWork>[0]>,
        ]);
        if (!again) break;
        if (expectedVersion !== undefined && versionOf(again) !== expectedVersion) { movedTo = again; break; }
        if (widens(again.workSharing)) { movedTo = again; break; }
        // A pod that is gone reads as not private, so only a narrowing goes on.
        if (notPrivate(again.workSharing, podAgain)) { stoppedNotPrivate = true; break; }
        read = again.workSharing;
      }
      const standing = read?.grantId || null;
      // The grant is kept only when the mode and `toAgents` are both unchanged:
      // telling other agents, or no longer telling them, is a new consent too.
      grant = read?.mode === mode && toAgentsOf(read) === toAgents && standing
        ? standing : new mongoose.Types.ObjectId();
      // { field: null } also matches a row with no consent at all.
      before = await writeConsent(grant, { 'workSharing.grantId': standing ? { $eq: standing } : null });
    }
    if (movedTo) return changed(movedTo);
    if (stoppedNotPrivate) return refusedNotPrivate();
    if (!before) return res.status(409).json({ code: 'work_sharing_install_changed' });
    // The pod's open views read the agents' states again, so a narrowed or
    // withdrawn record goes at once rather than at their next poll. The event
    // carries no work: each view reads through the members-only route.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { getIO } = require('../../config/socket') as {
        getIO: () => { to: (room: string) => { emit: (event: string, data: unknown) => void } } | null;
      };
      getIO()?.to(`pod_${String(pod._id)}`).emit('agentWorkChanged', { podId: String(pod._id) });
    } catch (emitError) {
      console.warn('work-sharing change not announced:', (emitError as Error).message);
    }
    const replaced = before.workSharing?.grantId;
    const revision = (Number(before.workSharingRevision) || 0) + 1;
    const withdrawn: Record<string, unknown>[] = [{
      'work.grantId': { $ne: grant },
      $or: [
        { 'work.installationId': { $eq: installation._id }, 'work.revision': { $lt: revision } },
        // From before records named their row.
        { 'work.installationId': null },
      ],
    }];
    if (replaced && String(replaced) !== String(grant)) withdrawn.push({ 'work.grantId': { $eq: replaced } });
    const bots = await clearWork({ $or: withdrawn });
    // F765 (ADR-038 §8): Off deletes the hand-back snapshots stored for this
    // agent in this pod, on every save of Off, so a failure answers 500 and
    // saving Off again finishes it. A change of grant ends their waits and
    // moves the snapshots taken under the grant it replaced onto this one,
    // without paths under branch. The read shows a snapshot only under the
    // grant standing, so one this misses stays hidden and the sweep deletes it.
    if (mode === 'off' || String(replaced ?? '') !== String(grant ?? '')) {
      // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
      const handBacks = require('../../repositories/handBackRepository');
      await handBacks.rewriteWorkSnapshots({
        podId,
        agentUserIds: bots.map(String),
        mode,
        replaced: replaced == null ? null : String(replaced),
        grant: grant == null ? null : String(grant),
        // This write's own row and revision: the cleanup leaves what a later
        // consent on this row stored, should it run after one.
        installationId: String(installation._id),
        revision,
      });
    }
    const { eligible, ...shown } = describePod(pod);
    const version = versionOf({ _id: installation._id, installGeneration: generation, workSharingRevision: revision });
    return res.json({ ...shown, mode, toAgents, eligible, version });
  } catch (error) {
    console.error('work-sharing write failed:', (error as Error).message);
    return res.status(500).json({ code: 'work_sharing_unavailable' });
  }
});

module.exports = router;
