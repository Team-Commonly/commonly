// Has anything happened in this pod since the agent's last run or check? For
// installs with `config.heartbeatOnlyWhenNew`, the scheduler asks before it
// starts a run, so a quiet pod costs no model call. New means a message from
// someone else or a change to a task. A failed read throws.

// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const Task = require('../models/Task');
// eslint-disable-next-line global-require
const AgentMessageService = require('./agentMessageService');

export async function hasNewsSince(
  { agentName, instanceId, podId }: { agentName: string; instanceId: string; podId: unknown },
  since: Date,
): Promise<boolean> {
  if (await Task.exists({ podId, updatedAt: { $gt: since } })) return true;
  const authors: string[] = await AgentMessageService.authorIdsSince(podId, since);
  if (!authors.length) return false;
  const own: Array<{ _id: unknown }> = await User.find({
    isBot: true,
    'botMetadata.agentName': String(agentName).toLowerCase(),
    'botMetadata.instanceId': instanceId,
  }).select('_id').lean();
  const ownIds = new Set(own.map((user) => String(user._id)));
  return authors.some((id) => !ownIds.has(id));
}
