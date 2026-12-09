import type { V2Message } from '../hooks/useV2PodDetail';
import type { V2Pod, V2PodMember } from '../hooks/useV2Pods';
import type { TeammateInviteSource } from '../components/V2BringTeammate';

export function isSoloHumanPod(pod: V2Pod, members: V2PodMember[], viewerId: string) {
  if (!viewerId || ['agent-admin', 'agent-room', 'agent-dm'].includes(pod.type || '')) return false;
  // Unknown member types count as human: incomplete metadata must not claim
  // that the viewer is alone in a pod containing another person.
  const humans = members.filter((member) => member.isBot !== true);
  return humans.length === 1 && humans[0]._id === viewerId;
}

/**
 * F781: what the person's own agent did that makes this a good time to invite
 * someone. A file or a finished task carries a ref the invite can name; the
 * person coming back and getting an answer carries none.
 */
export type TeammateWorkMomentKind = 'file-shared' | 'task-done' | 'came-back';
export interface TeammateWorkMoment {
  kind: TeammateWorkMomentKind;
  /** The file's stored name or the task's id; the server checks it again. */
  refId?: string;
  /** The file's or task's name, for the card only. */
  title?: string;
}

export type TeammateInviteMomentResult = {
  /** The card goes after this message. */
  messageId: string;
  username: string;
  source: TeammateInviteSource;
  moment: TeammateWorkMoment;
};

/** A pod task as `/api/v1/tasks/:podId?fields=taskId,title,status,assignee,completedAt` returns it. */
export interface TeammateMomentTask {
  taskId?: string;
  title?: string;
  status?: string;
  assignee?: string | null;
  completedAt?: string | null;
}

const UPLOAD = /\[\[upload:([^|\]]+)\|([^|\]]*)\|/;
const timeOf = (message: V2Message): number => {
  const raw = message.created_at || (message as V2Message & { createdAt?: string }).createdAt || '';
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : NaN;
};
const utcDay = (time: number): string => (Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : '');
const authorIdOf = (message: V2Message): string | undefined => (
  message.user_id || (typeof message.userId === 'string' ? message.userId : message.userId?._id)
);

/**
 * Where the teammate card goes, and what it names: the first work moment by
 * one of the person's own agents in this pod (F781).
 *   - file-shared: the agent posted a file.
 *   - task-done: a task assigned to the agent is done; the card follows the
 *     last message posted by the time it was finished.
 *   - came-back: the person asked on a later UTC day than an earlier message of
 *     theirs, and their agent answered. A heartbeat or an unprompted post isn't
 *     an answer: it has to follow the person's ask.
 * Agent posts before a work moment don't carry the card any more.
 */
export function teammateInviteMoment(
  messages: V2Message[], viewerId: string, ownAgentKeys: Set<string>, scoutKeys: Set<string>, workspace: boolean,
  { tasks = [], ownBoards = new Map<string, string>(), historyAbove = false }: {
    tasks?: TeammateMomentTask[];
    /** The person's own agents: board name (what a task's assignee holds) to username. */
    ownBoards?: Map<string, string>;
    /**
     * Older messages exist above `messages`. A task finished before the first
     * of them is above the window too, and counts once that history loads.
     */
    historyAbove?: boolean;
  } = {},
): TeammateInviteMomentResult | null {
  const source: TeammateInviteSource = workspace ? 'workspace-own-agent' : 'first-agent-post';
  let fromMessages: (TeammateInviteMomentResult & { at: number }) | null = null;
  let firstAskDay = '';
  // Whether the person's latest ask came on a later UTC day than their first.
  let askCameBack = false;

  for (const message of messages) {
    if (authorIdOf(message) === viewerId) {
      const day = utcDay(timeOf(message));
      if (!firstAskDay) firstAskDay = day;
      askCameBack = Boolean(day && firstAskDay && day > firstAskDay);
      continue;
    }
    if (message.author_kind === 'kernel' || message.message_type === 'system' || !message.content.trim()) continue;
    const author = message.user || (typeof message.userId === 'object' ? message.userId : undefined);
    const username = author?.username || '';
    const key = username.toLowerCase();
    const metadata = (message as V2Message & { metadata?: { runFailed?: boolean } }).metadata;
    if (author?.isBot === false || !ownAgentKeys.has(key) || metadata?.runFailed) continue;
    // In the person's own workspace Scout's work doesn't count: the card there
    // invites into a new pod with the person's own agent, never Scout.
    if (workspace && scoutKeys.has(key)) continue;
    const upload = UPLOAD.exec(message.content);
    let moment: TeammateWorkMoment | null = null;
    if (upload) moment = { kind: 'file-shared', refId: upload[1], title: upload[2] || upload[1] };
    else if (askCameBack) moment = { kind: 'came-back' };
    if (moment) {
      fromMessages = { messageId: String(message.id), username, source, moment, at: timeOf(message) };
      break;
    }
  }

  let fromTask: (TeammateInviteMomentResult & { at: number }) | null = null;
  const boardOf = (task: TeammateMomentTask) => String(task.assignee || '').replace(/^@/, '').trim().toLowerCase();
  if (messages.length) {
    const windowStart = historyAbove ? timeOf(messages[0]) : NaN;
    const done = tasks
      .filter((task) => task.status === 'done' && task.taskId && task.completedAt && ownBoards.has(boardOf(task))
        // Nor do Scout's tasks in the workspace, for the same reason.
        && !(workspace && scoutKeys.has(ownBoards.get(boardOf(task)) || '')))
      .map((task) => ({ task, at: Date.parse(String(task.completedAt)) }))
      .filter(({ at }) => Number.isFinite(at) && !(at < windowStart))
      .sort((a, b) => a.at - b.at)[0];
    if (done) {
      // The card follows the last message posted by the time the task was done.
      const before = messages.filter((message) => timeOf(message) <= done.at);
      const anchor = before[before.length - 1] || messages[0];
      fromTask = {
        messageId: String(anchor.id), username: ownBoards.get(boardOf(done.task)) || '', source, at: done.at,
        moment: { kind: 'task-done', refId: String(done.task.taskId), ...(done.task.title ? { title: done.task.title } : {}) },
      };
    }
  }

  const first = fromMessages && fromTask
    ? (fromTask.at < fromMessages.at ? fromTask : fromMessages)
    : fromMessages || fromTask;
  if (!first) return null;
  return { messageId: first.messageId, username: first.username, source: first.source, moment: first.moment };
}
