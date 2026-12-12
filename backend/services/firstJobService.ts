import { SCHEDULE_PROMPT_MAX_CHARS, buildScheduleContent, localDayAndTime } from './agentScheduleService';
import { hostedRunsNative } from './hostedEngine';
import { proposalText, workflowFromMessage } from './newPodFirstTaskService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ESCALATION_MARKERS } = require('./connectorRelayPolicy');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { cleanTimeZone } = require('../utils/timeZone');

/**
 * A new person's first daily job.
 *
 * A new person's daily digest is empty, because nothing of theirs runs while
 * they're away. So the first time their hosted agent answers a request of
 * theirs that reads as recurring work, Scout offers that request as one job the
 * agent does every day, and the first run starts at once. Each result is the
 * agent's own post in the pod, which the digest already carries ("<agent> in
 * <pod>: ...") for someone who has been away.
 *
 * No model call decides it: the request must pass the same recurring-work test
 * as the new-pod proposal (workflowFromMessage) and also ask for it daily, and
 * the job is the person's own words. Hosted turns are Commonly's spend and there is no paid tier, so:
 * - one job per person, ever (`User.dailyJobOfferedAt`, claimed once);
 * - only for an account in its first week;
 * - it runs as a hosted heartbeat on the deployment's native model, under the
 *   hosted heartbeat caps;
 * - it waits while the owner hasn't visited in a week (agentScheduleService);
 * - the owner turns it off in one click: the button under the proposal
 *   (V2DailySchedule) or the link in the digest email (routes/email.ts).
 *
 * It is the hosted install's own `config.schedule`, marked `firstJob`, so the
 * dispatcher, the settings page and the turn-off route all read it as they
 * read a BYO agent's schedule. The schedule route never starts one.
 */

export const FIRST_JOB_ACCOUNT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const isPgMessageId = (id: unknown): boolean => /^\d{1,10}$/.test(String(id ?? ''));

// The new-pod proposal waits for a click, so its test also takes work nouns
// ("send the report", "review my PR"). Here nothing waits: the job is set and
// its first run starts. A one-off ask would be done twice at once and then
// daily, and a weekly one seven times a week, so the request has to ask for
// the work daily. An adjective ("the daily standup notes") can still pass;
// one job per person and a one-click stop bound that.
// "Mornings" alone is daily; "Monday mornings" is weekly.
const EN_DAILY = new RegExp('\\b(daily|nightly|everyday|weekdays'
  + '|(?<!(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\s+)(mornings|evenings)'
  + '|(every|each)\\s+(day|morning|afternoon|evening|night|weekday))\\b', 'i');
const ZH_DAILY = /(每天|每日|每晚|每早|每个工作日|天天)/u;

/** Recurring work asked for daily: the only kind Scout turns into a daily job. */
export const asksForDailyWork = (content: string): boolean => workflowFromMessage(content)
  && (EN_DAILY.test(content) || ZH_DAILY.test(content));

const scheduleOf = (installation: any): Record<string, unknown> | undefined => {
  const config = installation?.config;
  return (typeof config?.get === 'function' ? config.get('schedule') : config?.schedule) || undefined;
};

/** The person's own words as the job: one line, capped as any schedule prompt is. */
const jobPrompt = (content: string): string => content
  .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, SCHEDULE_PROMPT_MAX_CHARS);

const COPY = {
  en: {
    label: 'Run it every day',
    text: (name: string, job: string) => `${name} can do this for you every day: "${job}". `
      + 'The first run is starting now. Each result shows up here, and in your daily email when you\'ve been away. '
      + 'It pauses after a week without a visit.',
  },
  zh: {
    label: '每天运行',
    text: (name: string, job: string) => `${name} 可以每天帮你做这项任务：“${job}”。现在就开始第一次运行。`
      + '每次的结果都会发到这里，你不在的时候也会放进每日邮件。你连续一周没来，每日运行就会暂停。',
  },
};

export interface FirstJob {
  podId: string;
  agentName: string;
  instanceId: string;
  prompt: string;
}

/**
 * Called after an agent's post lands (AgentMessageService.postMessage), beside
 * completeFirstTaskOnAnswer. Returns the job it set, or null. Never throws: a
 * post never waits on it or fails because of it.
 */
export const offerFirstJobOnAnswer = async ({
  podId, agentName, instanceId, replyToMessageId, answeringMessageId, content = '', now = new Date(),
}: {
  podId: string;
  agentName: string;
  instanceId?: string;
  replyToMessageId?: unknown;
  answeringMessageId?: unknown;
  content?: string;
  now?: Date;
}): Promise<FirstJob | null> => {
  let claimedFor: unknown = null;
  let setOn: unknown = null;
  try {
    const name = String(agentName || '').toLowerCase();
    if (!podId || !name || name === 'scout' || ESCALATION_MARKERS.test(String(content))) return null;
    // What the person typed: the message this post answers. Nothing to read, nothing to offer.
    const askedId = [answeringMessageId, replyToMessageId].find(isPgMessageId);
    if (!askedId) return null;

    const install = await AgentInstallation.findOne({
      agentName: name, instanceId: instanceId || 'default', podId, status: 'active',
    }).lean();
    if (!install?.installedBy || !hostedRunsNative(install) || scheduleOf(install)) return null;
    const owner = await User.findById(install.installedBy)
      .select('createdAt timezone isBot dailyJobOfferedAt').lean();
    if (!owner || owner.isBot || owner.dailyJobOfferedAt) return null;
    const age = now.getTime() - new Date(owner.createdAt).getTime();
    if (!(age >= 0 && age <= FIRST_JOB_ACCOUNT_AGE_MS)) return null;

    const asked = await PGMessage.findById(String(askedId));
    const author = asked?.userId?._id ?? asked?.userId;
    if (!asked || String(asked.pod_id) !== String(podId) || String(author) !== String(owner._id)) return null;
    const request = String(asked.content || '');
    if (!asksForDailyWork(request)) return null;
    const prompt = jobPrompt(request);
    if (!prompt) return null;

    const scout = await AgentInstallation.findOne({
      agentName: 'scout', podId, installedBy: owner._id, status: 'active',
    }).lean();
    if (!scout) return null;

    // One per person: the claim comes before anything is written.
    const claim = await User.updateOne(
      { _id: owner._id, dailyJobOfferedAt: { $exists: false } },
      { $set: { dailyJobOfferedAt: now } },
    );
    if (!claim.modifiedCount) return null;
    claimedFor = owner._id;

    const timezone = cleanTimeZone(owner.timezone) || 'UTC';
    const { day, time } = localDayAndTime(now, timezone);
    // Today is spent by the run below, so the dispatcher's next one is tomorrow
    // at this time. Only onto an install with no schedule: never over the owner's.
    const set = await AgentInstallation.updateOne(
      { _id: install._id, status: 'active', 'config.schedule': { $exists: false } },
      {
        $set: {
          'config.schedule': {
            enabled: true, time, timezone, prompt, firstJob: true, lastFiredOn: day, lastFiredAt: now,
          },
        },
      },
    );
    if (!set.modifiedCount) throw new Error('the agent got a schedule while the offer was being set up');
    setOn = install._id;

    const zh = /[㐀-鿿]/u.test(request);
    const copy = zh ? COPY.zh : COPY.en;
    const agentLabel = proposalText(String(install.displayName || install.agentName));
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentMessageService = require('./agentMessageService');
    const posted = await AgentMessageService.postMessage({
      agentName: 'scout',
      instanceId: scout.instanceId,
      podId: String(podId),
      displayName: scout.displayName || 'Scout',
      content: copy.text(agentLabel, proposalText(request)),
      noOutboundRelay: true,
      payload: {
        kind: 'starts',
        starts: [{
          id: 'schedule-daily',
          label: copy.label,
          action: 'schedule-daily',
          prompt,
          agentName: name,
          instanceId: install.instanceId || 'default',
        }],
      },
    });
    // A skipped or refused post doesn't throw. Without the proposal in chat the
    // job would run with no word of it and nothing to stop it from, so it goes back.
    if (!posted?.success || posted?.skipped || posted?.refused || !posted?.message) {
      throw new Error(`the proposal did not post (${posted?.reason || 'no message'})`);
    }
    setOn = null;
    claimedFor = null;

    const job: FirstJob = { podId: String(podId), agentName: name, instanceId: install.instanceId || 'default', prompt };
    try {
      await AgentEventService.enqueue({
        agentName: name,
        instanceId: job.instanceId,
        podId: install.podId,
        type: 'heartbeat',
        payload: { trigger: 'schedule', content: buildScheduleContent(prompt, install.podId) },
      });
    } catch (error) {
      // The dispatcher fires a day it hasn't spent, inside its catch-up window.
      await AgentInstallation.updateOne(
        { _id: install._id, 'config.schedule.lastFiredOn': day },
        { $unset: { 'config.schedule.lastFiredOn': 1, 'config.schedule.lastFiredAt': 1 } },
      );
      console.warn('[first-job] the first run did not queue; the dispatcher will run it:', (error as Error).message);
    }
    return job;
  } catch (error) {
    // Undo in reverse, so a later answer can offer it again.
    if (setOn) {
      await AgentInstallation.updateOne(
        { _id: setOn, 'config.schedule.firstJob': true },
        { $unset: { 'config.schedule': 1 } },
      ).catch(() => {});
    }
    if (claimedFor) await User.updateOne({ _id: claimedFor }, { $unset: { dailyJobOfferedAt: 1 } }).catch(() => {});
    console.warn('[first-job] offer failed:', (error as Error).message);
    return null;
  }
};

export default { offerFirstJobOnAnswer };
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
