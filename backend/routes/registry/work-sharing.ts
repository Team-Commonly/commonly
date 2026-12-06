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
import { IDENTITY_COLLATION, installationIdentityFilter } from '../../services/agentInstallationIdentity';
import { ownsRuntimeIdentity } from '../../services/runtimeIdentityOwnership';
import { isWorkMode, podCarriesWork } from '../../services/agentWorkState';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auth = require('../../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('../../services/agentIdentityService');

const router = express.Router();
const limiter = rateLimit({
  windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: (req) => cloudflareIpRateLimitKeyGenerator(req as never),
});

type PodRow = { _id: unknown; name?: string; type?: string; members?: unknown[] };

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
    }).collation(IDENTITY_COLLATION).select('podId workSharing')
      .lean() as Array<{ podId: unknown; workSharing?: { mode?: string } }>;
    const pods: PodRow[] = await Pod.find({
      _id: { $in: installations.map(({ podId }) => podId) }, members: (req as any).user.id,
    }).select('name type members publicRead communityListed joinPolicy').lean();
    const modeByPod = new Map(installations.map(({ podId, workSharing }) => (
      [String(podId), workSharing?.mode || 'off']
    )));
    return res.json({
      pods: pods.map((pod) => ({ ...describePod(pod), mode: modeByPod.get(String(pod._id)) || 'off' })),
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
    if (!agentName) return res.status(400).json({ code: 'agent_name_required' });
    if (!mongoose.isValidObjectId(podId)) return res.status(400).json({ code: 'invalid_pod_id' });
    if (!isWorkMode(mode)) return res.status(400).json({ code: 'invalid_work_sharing_mode' });
    const refusal = await ownerRefusal(req, agentName, instanceId);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const installation = await AgentInstallation.findOne({
      ...installationIdentityFilter(agentName, instanceId), podId, status: 'active',
    }).collation(IDENTITY_COLLATION).select('_id installGeneration')
      .lean() as { _id: unknown; installGeneration?: number } | null;
    const pod: (PodRow & Record<string, unknown>) | null = await Pod.findById(podId)
      .select('name type members publicRead communityListed joinPolicy').lean();
    const userId = String((req as any).user.id);
    // A pod the owner isn't in answers the same as one the agent isn't in.
    if (!installation || !pod || !(pod.members || []).some((member) => String(member) === userId)) {
      return res.status(404).json({ code: 'agent_not_in_pod' });
    }
    // Off is always allowed, so consent can be withdrawn from a pod that has
    // since gone public; turning it on needs a pod that carries work.
    if (mode !== 'off' && !podCarriesWork(pod)) return res.status(409).json({ code: 'work_sharing_pod_not_private' });

    // Only onto the install this request checked: an uninstall moves the
    // generation, and so does a return from uninstalled, which keeps the _id
    // and the 'active' status. A write that lost that race stores nothing.
    // A row from before the generation has none, and any later save can store
    // the default 0 without an uninstall (which always takes it to 1 or more),
    // so missing and 0 match each other.
    const generation = installation.installGeneration;
    const written = await AgentInstallation.updateOne({
      _id: installation._id,
      status: 'active',
      installGeneration: generation ? generation : { $in: [null, 0] },
    }, {
      $set: { workSharing: { mode, setBy: (req as any).user.id, setAt: new Date() } },
    });
    if (!written.matchedCount) return res.status(409).json({ code: 'work_sharing_install_changed' });
    // Off hides at once, and so does narrowing: no report has to arrive first.
    // The pod read also checks the mode, so a failure here still never shows
    // what the owner just withdrew.
    if (mode !== 'files') {
      const bots = await User.find({
        isBot: true,
        'botMetadata.agentName': { $in: AgentIdentityService.identityNames(agentName) },
        'botMetadata.instanceId': instanceId,
      }).collation(IDENTITY_COLLATION).select('_id').lean();
      if (bots.length) {
        await AgentRuntimeObservation.updateMany(
          { agentUserId: { $in: bots.map((bot: { _id: unknown }) => bot._id) }, 'work.podId': podId },
          mode === 'off' ? { $unset: { work: 1 } } : { $unset: { 'work.paths': 1, 'work.pathsTruncated': 1 } },
        );
      }
    }
    const { eligible, ...shown } = describePod(pod);
    return res.json({ ...shown, mode, eligible });
  } catch (error) {
    console.error('work-sharing write failed:', (error as Error).message);
    return res.status(500).json({ code: 'work_sharing_unavailable' });
  }
});

module.exports = router;
