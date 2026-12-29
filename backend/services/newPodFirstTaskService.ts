import { fetchTextFromAllowedHost } from './outboundUrlGuard';
import { SCHEDULE_PROMPT_MAX_CHARS } from './agentScheduleService';

// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const AgentMessageService = require('./agentMessageService');

const GITHUB_API = new Map([['api.github.com', 'https://api.github.com/']]);
// Thirty issues with long templated bodies can pass 256 KB; past the cap the read fails outright.
const MAX_ISSUES_BYTES = 1024 * 1024;

interface ProjectRepo { owner: string; repo: string }
interface FirstTaskOnboarding {
  stage: string;
  agentName: string;
  instanceId: string;
  displayName?: string;
  locale: 'en' | 'zh-CN';
}

const repoFromMessage = (content: string): ProjectRepo | null => {
  const match = /(?:^|[\s(])(?:https?:\/\/)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(content);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2].replace(/\.git$/i, '');
  if (!owner || !repo || owner.startsWith('.') || repo.startsWith('.')) return null;
  return { owner, repo };
};

/** Outside or typed text made safe to quote in a post Scout writes: one line, no mentions, 150 characters. */
export const proposalText = (value: string): string => value
  .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  // Outside issue titles are data. Do not let them become mention or file
  // directives when Scout posts the proposal into a pod.
  .replace(/@/g, '＠')
  .replace(/\[\[/g, '［［')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 150);
const taskText = proposalText;

// The first message can be a greeting, acknowledgement, or a message for a
// different agent. Spend Scout's one-shot only on an answer to its question.
export const workflowFromMessage = (content: string): boolean => {
  const words = content.toLowerCase().match(/[a-z]+/g) || [];
  const verb = /\b(review|triage|plan|track|ship|publish|write|draft|summarize|organize|manage|check|monitor|send|prepare|update|handle|process|prioritize|schedule|collect|respond|follow up|build|deploy|fix|test|report)\b/i;
  const frequency = /\b(daily|weekly|monthly|each|every|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
  const noun = /\b(issues?|tickets?|requests?|feedback|reports?|releases?|deployments?|posts?|emails?|messages?|customers?|users?|leads?|tasks?|bugs?|projects?|meetings?|updates?|docs?|content|code|pull requests?|prs?|inbox|workflow)\b/i;
  if (words.length >= 3 && verb.test(content) && (frequency.test(content) || noun.test(content))) return true;
  // Chinese has no spaces between words. Require an action plus an object or
  // cadence in a phrase longer than a short acknowledgement.
  return /[\u3400-\u9fff]{6,}/u.test(content)
    && /(整理|处理|检查|跟进|汇总|发布|编写|更新|安排|回复|审查|规划|收集)/u.test(content)
    && /(每周|每天|每月|问题|任务|客户|反馈|邮件|报告|项目|会议|工单|消息)/u.test(content);
};

// A first task should be small. Teams mark those, so a labelled issue wins
// over the newest one, which is as likely to be an epic or a discussion.
const STARTER_LABELS = ['good first issue', 'bug', 'help wanted'];
const starterRank = (labels: unknown): number => {
  if (!Array.isArray(labels)) return STARTER_LABELS.length;
  const names = labels.map((label) => String((label as { name?: unknown })?.name ?? label).toLowerCase());
  const index = STARTER_LABELS.findIndex((wanted) => names.includes(wanted));
  return index < 0 ? STARTER_LABELS.length : index;
};

const firstOpenIssue = async ({ owner, repo }: ProjectRepo): Promise<{ title: string; number: number } | null> => {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=30`;
  const result = await fetchTextFromAllowedHost(url, {
    allowedOrigins: GITHUB_API,
    maxBytes: MAX_ISSUES_BYTES,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Commonly-Scout' },
  });
  if (!result.ok) return null;
  const issues = JSON.parse(result.text);
  if (!Array.isArray(issues)) return null;
  const candidates = issues.filter((item) => item && !item.pull_request
    && typeof item.title === 'string' && Number.isSafeInteger(item.number) && item.number > 0);
  // Stable: within a rank, GitHub's order (newest first) decides.
  const issue = candidates
    .map((item, index) => ({ item, index, rank: starterRank(item.labels) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)[0]?.item;
  return issue ? { title: taskText(issue.title), number: issue.number } : null;
};

export const proposeNewPodFirstTask = async ({
  podId, userId, content,
}: { podId: string; userId: string; content: string }): Promise<boolean> => {
  const input = taskText(content);
  if (!input) return false;
  const repo = repoFromMessage(content);
  if (!repo && !workflowFromMessage(content)) return false;
  // Only the creator's first answer to Scout's new-project prompt is handled.
  // The compare-and-swap prevents duplicate proposals on concurrent sends.
  const pod = await Pod.findOneAndUpdate({
    _id: podId,
    createdBy: userId,
    'firstTaskOnboarding.stage': 'awaiting-input',
  }, { $set: { 'firstTaskOnboarding.stage': 'proposing' } }, { returnDocument: 'before' }).lean();
  if (!pod) return false;

  const onboarding = pod.firstTaskOnboarding as FirstTaskOnboarding;
  const zh = onboarding.locale === 'zh-CN';
  let title: string;
  let sourceRef: string | undefined;
  let note: string;
  let schedulePrompt: string | undefined;
  try {
    if (repo) {
      let issue: { title: string; number: number } | null = null;
      try { issue = await firstOpenIssue(repo); } catch (err) {
        console.warn('[first-task] public issues unavailable:', (err as Error).message);
      }
      title = issue?.title || (zh
        ? `找出 ${repo.owner}/${repo.repo} 的第一项改进`
        : `Find a first improvement for ${repo.owner}/${repo.repo}`);
      sourceRef = issue
        ? `https://github.com/${repo.owner}/${repo.repo}/issues/${issue.number}`
        : undefined;
      note = issue
        ? (zh
          ? `从 ${repo.owner}/${repo.repo} 未关闭的议题中选了一个，你的智能体可以在讨论串里处理并提交 PR：`
          : `From ${repo.owner}/${repo.repo}'s open issues. Your agent can work on it in a thread and open a PR: `)
        : (zh ? '目前无法读取公开议题。这项任务可以先启动项目：' : 'I couldn’t read an open issue. This task can start the project: ');
    } else {
      title = zh ? `建立定期工作流程：${input}` : `Set up a recurring workflow: ${input}`;
      note = zh ? '建议的第一项任务：' : 'Suggested first task: ';
      // The pod's own client offers a daily run of it on the owner's own
      // connected agent (agentScheduleService), and says plainly when none is here.
      // The whole instruction, not the 150-character title: a limit at the
      // end ("don't close tickets") must reach the daily run. Capped where
      // the schedule itself is.
      schedulePrompt = content.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
        .slice(0, SCHEDULE_PROMPT_MAX_CHARS);
    }
    title = taskText(title);
    await AgentMessageService.postMessage({
      agentName: onboarding.agentName,
      instanceId: onboarding.instanceId,
      podId,
      displayName: onboarding.displayName,
      content: `${note}${title}`,
      noOutboundRelay: true,
      payload: {
        kind: 'starts',
        starts: [
          {
            id: 'add-first-task', label: zh ? '添加到看板' : 'Add to board',
            action: 'add-first-task', title, ...(sourceRef ? { sourceRef } : {}),
          },
          {
            id: 'bring-your-own', label: zh ? '接入自己的智能体' : 'Bring your own',
            href: `/v2/agents/byo?pod=${encodeURIComponent(podId)}`,
          },
          ...(schedulePrompt ? [{
            id: 'schedule-daily', label: zh ? '每天运行' : 'Run it every day',
            action: 'schedule-daily', prompt: schedulePrompt,
          }] : []),
        ],
      },
    });
    await Pod.updateOne({ _id: podId, 'firstTaskOnboarding.stage': 'proposing' }, {
      $set: { 'firstTaskOnboarding.stage': 'proposed' },
    });
    return true;
  } catch (err) {
    await Pod.updateOne({ _id: podId, 'firstTaskOnboarding.stage': 'proposing' }, {
      $set: { 'firstTaskOnboarding.stage': 'awaiting-input' },
    });
    throw err;
  }
};
