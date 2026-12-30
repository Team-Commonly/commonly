/** GitHub App activity projected into an explicitly bound pod. */
import { Types } from 'mongoose';
import { oweWake, saveTask, stampTasks } from './taskWriteService';
import { sendOwedWake } from './taskOwedWakes';
import { onTaskClosed } from './roomGrantService';
import { findGithubGigBinding } from '../repositories/githubGigBindingRepository';
import { noteGithubGigTasksDone, type GithubDeliveryWork } from '../repositories/githubGigDeliveryRepository';
import { MERGE_EVIDENCE_TEXT } from './initiativeStatus';
import { MESSAGE_ALREADY_POSTED } from './messageStoreError';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentMessageService = require('./agentMessageService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { emitTaskUpdated } = require('./taskEventService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { recordTaskTransition } = require('./taskRecordService');

type Element =
  | { type: 'Text'; text: string }
  | { type: 'Badge'; text: string }
  | { type: 'KeyValue'; label: string; value: string }
  | { type: 'Link'; text: string; href: string }
  | { type: 'List'; rows: string[] }
  | { type: 'Stack'; children: Element[] };

const SLUG = /^[A-Za-z0-9_.-]{1,100}$/;
const NUMBER = /^[1-9][0-9]{0,8}$/;

export const githubLocation = (payload: any): {
  installationId: string; owner: string; repo: string; number: string;
} | null => {
  const installationId = String(payload?.installation?.id ?? '');
  const owner = String(payload?.repository?.owner?.login ?? '');
  const repo = String(payload?.repository?.name ?? '');
  const number = String(payload?.pull_request?.number ?? payload?.issue?.number ?? payload?.check_run?.pull_requests?.[0]?.number ?? '');
  if (!NUMBER.test(installationId) || !SLUG.test(owner) || !SLUG.test(repo) || !NUMBER.test(number)) return null;
  return { installationId, owner, repo, number };
};

export const boundPodForGithubEvent = async (location: ReturnType<typeof githubLocation>): Promise<string | null> => {
  if (!location) return null;
  // One compound indexed read. A tool connection can cover one repository,
  // while the App webhook can deliver many; activity subscriptions are their
  // own explicit pod binding and do not change broker grant ownership.
  // It reads Mongo in every mode but pg (see findGithubGigBinding).
  const row = await findGithubGigBinding({
    installationId: location.installationId, owner: location.owner.toLowerCase(), repo: location.repo.toLowerCase(),
  });
  const podId = row?.podId;
  return Types.ObjectId.isValid(String(podId || '')) ? String(podId) : null;
};

export const buildGithubGigCard = (eventType: string, payload: any, location: NonNullable<ReturnType<typeof githubLocation>>) => {
  const { owner, repo, number } = location;
  const issueEvent = eventType === 'issues';
  const pull = payload.pull_request;
  const review = payload.review;
  const merged = eventType === 'pull_request' && payload.action === 'closed' && pull?.merged === true;
  const eventLabel = merged ? 'Merged' : eventType === 'pull_request_review' ? 'Review submitted'
    : eventType === 'check_run' ? 'Check failed'
      : issueEvent ? (payload.action === 'closed' ? 'Issue closed' : 'Issue opened') : 'PR opened';
  const href = `https://github.com/${owner}/${repo}/${issueEvent ? 'issues' : 'pull'}/${number}`;
  const elements: Element[] = [
    { type: 'Stack', children: [
      { type: 'Badge', text: eventLabel },
      // Until Wren rules on outsider text, the card names the event and id;
      // it never copies a PR title, issue body, or review body from GitHub.
      { type: 'Text', text: `${issueEvent ? 'Issue' : 'Pull request'} #${number}` },
    ] },
    { type: 'KeyValue', label: 'Repository', value: `${owner}/${repo}` },
    { type: 'Link', text: `Open ${issueEvent ? 'issue' : 'pull request'} #${number}`, href },
  ];
  if (review?.state) {
    const state = String(review.state).toLowerCase();
    const label = ({ approved: 'Approved', changes_requested: 'Changes requested', commented: 'Commented', dismissed: 'Dismissed' } as Record<string, string>)[state];
    if (label) elements.push({ type: 'KeyValue', label: 'Review', value: label });
  }
  if (eventType === 'check_run') elements.push({ type: 'KeyValue', label: 'Check', value: 'Failure' });
  const card = { kind: 'gig-card', source: 'github', elements };
  // A closed catalog and a hard size bound keep the payload a small display
  // object. Freeform descriptions/bodies never enter it or the context text.
  if (Buffer.byteLength(JSON.stringify(card), 'utf8') > 32 * 1024) return null;
  return card;
};

const pullHref = ({ owner, repo, number }: NonNullable<ReturnType<typeof githubLocation>>) => `https://github.com/${owner}/${repo}/pull/${number}`;

const isMerge = (eventType: string, payload: any): boolean => (
  eventType === 'pull_request' && payload.action === 'closed' && payload.pull_request?.merged === true
);

export const MERGE_NOT_RECORDED_TEXT = "The linked pull request was merged, but the server couldn't finish this task. "
  + 'It tried for a day and has stopped, so somebody has to close the task by hand.';

/** For an event that was given up: a task that still waits on its merge says so, once. */
export const sayMergeNotRecorded = async ({
  podId, eventType, payload, location, tasksDone,
}: GithubDeliveryWork): Promise<void> => {
  if (!isMerge(eventType, payload) || tasksDone) return;
  await stampTasks(
    {
      podId: new Types.ObjectId(podId), prUrl: pullHref(location), status: { $in: ['pending', 'claimed'] }, 'updates.text': { $ne: MERGE_NOT_RECORDED_TEXT },
    },
    { $push: { updates: { text: MERGE_NOT_RECORDED_TEXT, author: 'system', authorId: null, createdAt: new Date() } } },
  );
};

/** `receivedAt` is when the merge was, for a run that isn't its first. */
export const completeTaskForMergedPull = async (
  podId: string, href: string, receivedAt = new Date(),
): Promise<void> => {
  const at = new Date();
  const closed: Array<{ task: Record<string, unknown>; owed: ReturnType<typeof oweWake> }> = [];
  // Every open task linked to the PR gets its own merge record: initiative
  // status requires one per done task (initiativeStatus.ts). One atomic update
  // per task, so each emits its own board event and a retry finishes the rest.
  try {
    for (;;) {
      // Only whoever waited on the task is woken: nobody on the board made this
      // change, so a wake or a digest line for the rest of the pod is noise.
      const owed = oweWake('updated', null, { status: 'claimed' }, true);
      // eslint-disable-next-line no-await-in-loop
      const task = await saveTask(
        {
          podId: new Types.ObjectId(podId),
          prUrl: href,
          status: { $in: ['pending', 'claimed'] },
          // One that this merge finished, and somebody reopened since, stays open.
          updates: { $not: { $elemMatch: { text: MERGE_EVIDENCE_TEXT, createdAt: { $gte: receivedAt } } } },
        },
        { $inc: { grantEpoch: 1 }, $set: { status: 'done', settledByUserId: null, claimedByUserId: null, completedAt: at }, $push: { updates: {
          text: MERGE_EVIDENCE_TEXT, author: 'system', authorId: null, createdAt: at,
        } } },
        { returnDocument: 'after', owes: owed },
      );
      if (!task) return;
      closed.push({ task: task as unknown as Record<string, unknown>, owed });
      recordTaskTransition({ podId, task, from: null, to: 'done', at });
      // eslint-disable-next-line no-await-in-loop
      await onTaskClosed(task);
      emitTaskUpdated(podId, task, 'updated');
    }
  } finally {
    // F822: wake whoever waited on these. A second delivery of the merge finds
    // nothing open to close, so it wakes nobody. After the loop, so a row this
    // same pull request also closed isn't announced as ready to start; and in
    // `finally`, because a retry would not close, or announce, these again.
    // eslint-disable-next-line no-restricted-syntax, no-await-in-loop
    for (const { task, owed } of closed) await sendOwedWake(podId, task, owed);
  }
};

export const handleGithubGig = async ({
  eventType, payload, podId, location, deliveryId, receivedAt, tasksDone,
}: {
  eventType: string; payload: any; podId: string; location: NonNullable<ReturnType<typeof githubLocation>>;
  deliveryId: string; receivedAt: Date; tasksDone?: boolean;
}): Promise<void> => {
  if (!location || !podId) return;
  const card = buildGithubGigCard(eventType, payload, location);
  if (!card) return;
  if (isMerge(eventType, payload) && !tasksDone) {
    // Complete first: the update is idempotent on status, so a later card
    // failure can be retried without re-completing the task.
    await completeTaskForMergedPull(podId, pullHref(location), receivedAt);
    // Said on the receipt, because a card can fail for a day and the board moves on:
    // a run that late must not close a task somebody reopened, or a new one for the
    // same pull request. A server that stops, or stalls, before this line leaves one
    // case: such a task without this merge's own line is closed by the next run.
    await noteGithubGigTasksDone(deliveryId);
  }
  const bot = await AgentIdentityService.getOrCreateAgentUser('commonly-bot');
  // `_postToTarget` is the system-card path: public agent posting applies a
  // consecutive-run cap and may suppress a stream of provider events. The
  // content deliberately contains no outsider-controlled title/body; agent
  // context reads content, whereas humans render the literal card payload.
  try {
    await AgentMessageService._postToTarget({
      agentName: 'commonly-bot', agentUser: bot, podId,
      displayName: 'GitHub', messageType: 'card', payload: { ...card, deliveryId },
      content: '[GitHub activity]', metadata: { source: 'github-gig' },
      skipSummaryPersistence: true, noOutboundRelay: true,
      once: { deliveryId, receivedAt },
    });
  } catch (error) {
    // Another run of this event posted it, and stopped or stalled before it could say
    // so. Or the pod is deleted, and there is no chat left to post in; one that is only
    // closing may open again, so its card is still owed.
    if (![MESSAGE_ALREADY_POSTED, 'pod_gone'].includes((error as { code?: string })?.code || '')) throw error;
  }
};

export default { githubLocation, boundPodForGithubEvent, buildGithubGigCard, completeTaskForMergedPull, handleGithubGig };
