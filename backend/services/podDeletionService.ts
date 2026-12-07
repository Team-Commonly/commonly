// What deleting a pod removes, in one place. `DELETE /api/pods/:id`
// (podController.deletePod) and the synthetic-account purge
// (syntheticAccountPurgeService) both call this, so the two cannot drift apart
// about what a pod's deletion takes with it. Authorization is the caller's.
const Pod = require('../models/Pod');
const Message = require('../models/Message');
const Post = require('../models/Post');
const Summary = require('../models/Summary');
const PodAsset = require('../models/PodAsset');
const Integration = require('../models/Integration');
const ExternalLink = require('../models/ExternalLink');
const File = require('../models/File');
import mongoose from 'mongoose';
import { getObjectStore } from './objectStore';
const { AgentInstallation } = require('../models/AgentRegistry');
const AgentProfile = require('../models/AgentProfile');
const DecisionRequest = require('../models/DecisionRequest');
const AttentionItem = require('../models/AttentionItem');
const handBackRepository = require('../repositories/handBackRepository');
const { retireHostedRoomRows } = require('./hostedRuntimeService');
const { retireDmRowsWithAgent } = require('./agentDmRowService');

// Same gate as podController: the PG mirror exists only when PG is configured.
let PGPod: any;
let PGMessage: any;
if (process.env.PG_HOST) {
  // eslint-disable-next-line global-require
  PGPod = require('../models/pg/Pod');
  // eslint-disable-next-line global-require
  PGMessage = require('../models/pg/Message');
}

/**
 * F726: the files uploaded into a pod go with it, whoever uploaded them (an
 * agent's upload included), on every pod delete. The bytes go first and then
 * the File row, so a file whose bytes couldn't be deleted keeps the row that
 * names them. Each failure is logged, and the part fails after trying every
 * file. Under `requireAll` the solo-pod sweep retries and finds the row; a
 * plain pod delete drops the part, as it does any other, and the row stays.
 */
const deletePodUploads = async (podId: string): Promise<void> => {
  if (!/^[0-9a-f]{24}$/i.test(String(podId))) return;
  const id = new mongoose.Types.ObjectId(String(podId));
  const store = getObjectStore();
  const files = await File.find({ podId: id }).select('_id fileName').lean() as { _id: unknown; fileName: string }[];
  let failed = 0;
  for (const file of files) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await store.delete(file.fileName);
      // eslint-disable-next-line no-await-in-loop
      await File.deleteOne({ _id: file._id, podId: id });
    } catch (err) {
      failed += 1;
      console.error(`[pod-delete] upload ${file.fileName} of pod ${id} not deleted:`, (err as Error).message);
    }
  }
  if (failed) throw new Error(`${failed} of the pod's uploads weren't deleted`);
};

/**
 * `requireAll` (account deletion's solo pods): when any of the parts deleted
 * together fails, throw after trying them all, before the pod's own rows go,
 * so the caller can retry the whole cascade. Without it a failed part is
 * dropped, as a pod delete always has.
 */
export const deletePodCascade = async (
  podId: string,
  { requireAll = false }: { requireAll?: boolean } = {},
): Promise<void> => {
  // An agent whose last install was in this pod loses its runtime token, as
  // on uninstall. Uninstall the rows and revoke before deleting anything:
  // if a revoke throws, the rows are still here and a retried delete finds
  // them again. The helper counts active installs, so an agent installed in
  // another pod keeps its token.
  const installedAgents = await AgentInstallation.find({ podId })
    .select('agentName instanceId installedBy').lean();
  await AgentInstallation.updateMany({ podId }, { $set: { status: 'uninstalled' } });
  const identities = new Map<string, { agentName: string; instanceId: string }>();
  for (const row of installedAgents || []) {
    const instanceId = row.instanceId || 'default';
    identities.set(`${row.agentName}:${instanceId}`, { agentName: row.agentName, instanceId });
    await retireHostedRoomRows(row.agentName, instanceId, row.installedBy);
    await retireDmRowsWithAgent(row.agentName, instanceId, podId);
  }
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const { revokeRuntimeTokensAfterLastUninstall } = require('../routes/registry/tokens');
  for (const { agentName, instanceId } of identities.values()) {
    await revokeRuntimeTokensAfterLastUninstall(agentName, instanceId);
  }

  // Nothing irreversible runs before the revoke above, so a failure there
  // leaves the pod and its content for the retry.
  // A hierarchy link is not ownership. Keep children and their contents.
  await Pod.updateMany({ parentPod: podId }, { $unset: { parentPod: 1 } });
  await Message.deleteMany({ podId });
  if (PGMessage) {
    await PGMessage.deleteByPodId(podId);
  }

  const settled = await Promise.allSettled([
    Post.deleteMany({ podId }),
    Summary.deleteMany({ podId }),
    PodAsset.deleteMany({ podId }),
    Integration.deleteMany({ podId }),
    AgentInstallation.deleteMany({ podId }),
    AgentProfile.deleteMany({ podId }),
    // F406: a pod's links go with it, and so do the QR images they stored.
    ExternalLink.deleteMany({ podId }),
    // F714: its decision cards, the attention rows they and its messages
    // raised, and its hand-back records. Left behind, they outlived the pod
    // with nothing that could show or close them. A spend-cap row stays: a
    // hosted agent has one a day, moved to whichever pod the last cap hit was
    // in, and its email goes out only when it is first written, so deleting it
    // would send that day's cap email again.
    DecisionRequest.deleteMany({ podId }),
    AttentionItem.deleteMany({ podId, 'source.type': { $ne: 'spend_cap' } }),
    handBackRepository.deleteForPod(String(podId)),
    ...(/^[0-9a-f]{24}$/i.test(String(podId)) ? [getObjectStore().deletePrefix(`qr/${podId}/`)] : []),
    deletePodUploads(podId),
  ]);
  const failed = settled.filter((result) => result.status === 'rejected').length;
  if (requireAll && failed) throw new Error(`${failed} of the pod's deletions failed`);

  if (PGPod) {
    await PGPod.delete(podId);
  }

  await Pod.deleteOne({ _id: podId });
};

// CJS compat, same shape as sibling services.
module.exports = { deletePodCascade };
