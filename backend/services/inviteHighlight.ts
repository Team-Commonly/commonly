/**
 * F781 PR B: an invite can name one thing the inviter's agent already did in
 * the pod (a task it finished, a file it shared), so the person following the
 * link sees the agent at work before they join.
 *
 * The client sends only `{ kind, refId }`. Everything shown is read again on
 * the server, on create and on every read, against the invite's creator:
 *   - the ref is in this pod;
 *   - the work is the agent's (task assignee, file uploader);
 *   - that agent is installed in this pod by the inviter.
 * A ref that stops passing (deleted, moved, reassigned, the agent uninstalled)
 * just drops the line. A bad highlight never fails the invite.
 *
 * Disclosure: an anonymous preview gets the agent's name and the kind only. A
 * signed-in read also gets the title, capped, because a title can be
 * sensitive and an invite link can be forwarded.
 */
import mongoose from 'mongoose';
import Task from '../models/Task';
import File from '../models/File';
import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import { resolveAssigneeAgent } from './taskAssigneeService';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';

export const HIGHLIGHT_KINDS = ['task-done', 'file-shared'] as const;
export type HighlightKind = typeof HIGHLIGHT_KINDS[number];

export interface StoredHighlight {
  kind: HighlightKind;
  refId: string;
  agentUserId: string;
}

export interface ShownHighlight {
  kind: HighlightKind;
  agentName: string;
  title?: string;
}

const TITLE_MAX = 80;
const REF_MAX = 200;

type BotRow = {
  _id: unknown;
  username?: string;
  isBot?: boolean;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string };
};

const installedByInviter = async (
  podId: string, inviterId: string, agentName: string, instanceId: string,
): Promise<boolean> => {
  const install = await AgentInstallation.findOne({
    podId,
    agentName: agentName.toLowerCase(),
    instanceId: instanceId || 'default',
    installedBy: inviterId,
    status: { $ne: 'uninstalled' },
  }).select('_id').lean();
  return Boolean(install);
};

const capTitle = (title: unknown): string => {
  const text = String(title || '').replace(/\s+/g, ' ').trim();
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1).trimEnd()}…` : text;
};

/**
 * The agent and title a highlight points at, when every check passes against
 * the current data; otherwise null.
 */
const readHighlight = async (
  podId: string, inviterId: string, kind: unknown, refId: unknown,
): Promise<{ kind: HighlightKind; refId: string; agent: BotRow; title: string } | null> => {
  if (!mongoose.isValidObjectId(podId) || !mongoose.isValidObjectId(inviterId)) return null;
  if (!HIGHLIGHT_KINDS.includes(kind as HighlightKind)) return null;
  if (typeof refId !== 'string' || !refId.trim() || refId.length > REF_MAX) return null;
  const ref = refId.trim();

  if (kind === 'task-done') {
    const task = await Task.findOne({ podId, taskId: ref }).select('title status assignee').lean() as
      { title?: string; status?: string; assignee?: string | null } | null;
    if (!task || task.status !== 'done' || !task.assignee) return null;
    const seat = await resolveAssigneeAgent(podId, task.assignee);
    if (!seat || !await installedByInviter(podId, inviterId, seat.agentName, seat.instanceId)) return null;
    const agent = await User.findOne({ username: seat.username, isBot: true })
      .select('username isBot botMetadata').lean() as BotRow | null;
    if (!agent) return null;
    return { kind, refId: ref, agent, title: capTitle(task.title) };
  }

  const file = await File.findOne({ fileName: ref, podId }).select('originalName uploadedBy').lean() as
    { originalName?: string; uploadedBy?: unknown } | null;
  if (!file?.uploadedBy) return null;
  const agent = await User.findById(file.uploadedBy).select('username isBot botMetadata').lean() as BotRow | null;
  const agentName = agent?.botMetadata?.agentName;
  if (!agent || agent.isBot !== true || !agentName) return null;
  if (!await installedByInviter(podId, inviterId, agentName, String(agent.botMetadata?.instanceId || 'default'))) {
    return null;
  }
  return { kind: 'file-shared', refId: ref, agent, title: capTitle(file.originalName) };
};

/** On create: what to store, or null to store nothing. Never throws. */
export const verifyHighlight = async (
  podId: string, inviterId: string, input: unknown,
): Promise<StoredHighlight | null> => {
  try {
    const { kind, refId } = (input && typeof input === 'object' ? input : {}) as { kind?: unknown; refId?: unknown };
    const found = await readHighlight(podId, inviterId, kind, refId);
    return found ? { kind: found.kind, refId: found.refId, agentUserId: String(found.agent._id) } : null;
  } catch (error) {
    console.warn('[invite-highlight] could not check the highlight; the invite goes without it:', (error as Error).message);
    return null;
  }
};

/**
 * On every read: what the invite page may show, or null. It re-checks the
 * stored ref, and the agent must still be the one recorded at create.
 */
export const showHighlight = async (
  invite: { podId?: unknown; createdBy?: unknown; highlight?: Partial<StoredHighlight> | null },
  { withTitle }: { withTitle: boolean },
): Promise<ShownHighlight | null> => {
  const stored = invite.highlight;
  if (!stored?.kind || !stored.refId || !stored.agentUserId) return null;
  try {
    const found = await readHighlight(String(invite.podId || ''), String(invite.createdBy || ''), stored.kind, stored.refId);
    if (!found || String(found.agent._id) !== String(stored.agentUserId)) return null;
    const agentName = resolveAgentDisplayLabel(found.agent as never);
    return {
      kind: found.kind,
      agentName,
      ...(withTitle && found.title ? { title: found.title } : {}),
    };
  } catch (error) {
    console.warn('[invite-highlight] could not re-check the highlight; the page shows none:', (error as Error).message);
    return null;
  }
};
