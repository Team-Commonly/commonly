// F819: has a pod got anything its hourly summary hasn't read? The scheduler
// asks before it wakes commonly-bot, so a quiet pod costs no model call and no
// context read. Messages are read through AgentMessageService.authorIdsSince:
// one store (Postgres, or Mongo when PG_HOST is unset), system rows excluded,
// and a failed read throws.

// eslint-disable-next-line global-require
const Summary = require('../models/Summary');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const AgentMessageService = require('./agentMessageService');

const SUMMARY_BOT_NAMES = ['commonly-bot', 'commonly-summarizer'];
// The covered end is a message's own timestamp (the message store's clock);
// summaries and installs are stamped by the app's. Only a gap wider than this
// is treated as a bad value, so it can't mute a pod for good.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface SummaryInstall {
  podId: unknown;
  instanceId?: string;
  summaryCoveredThrough?: Date;
}

const notAfter = (value: Date, limit: Date): Date => (
  value.getTime() > limit.getTime() + CLOCK_SKEW_MS ? limit : value
);

export async function summaryBotUserIds(): Promise<Set<string>> {
  const bots: Array<{ _id: unknown }> = await User.find({ 'botMetadata.agentName': { $in: SUMMARY_BOT_NAMES } })
    .select('_id')
    .lean();
  return new Set(bots.map((bot) => String(bot._id)));
}

// How far the bot has read: the newest message a stored summary covered (its
// timeRange.end), not when it was saved, so a message posted while the model
// was writing still counts. The install row keeps the same mark because the
// hourly garbage collection deletes summaries after a day.
async function coveredThrough(install: SummaryInstall): Promise<Date | null> {
  const latest: { timeRange?: { end?: Date }; createdAt: Date } | null = await Summary.findOne({
    type: 'chats',
    podId: install.podId,
    // The bot's own pod summaries and the on-demand fallback (no source); not
    // one another agent posted, which says nothing about what the bot read.
    'metadata.source': { $in: ['pod', null] },
  }).sort({ createdAt: -1 }).select('timeRange createdAt').lean();
  const marks = [install.summaryCoveredThrough];
  if (latest) marks.push(notAfter(latest.timeRange?.end || latest.createdAt, latest.createdAt));
  const times = marks.filter(Boolean).map((mark) => new Date(mark as Date).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

export async function hasUnsummarisedMessages(install: SummaryInstall, botUserIds: Set<string>): Promise<boolean> {
  const covered = await coveredThrough(install);
  // Postgres keeps microseconds and a Date keeps milliseconds: without the +1
  // the newest message a summary read would be "after" it every hour.
  const since = covered ? new Date(covered.getTime() + 1) : new Date(0);
  const authors: string[] = await AgentMessageService.authorIdsSince(install.podId, since);
  return authors.some((id) => !botUserIds.has(id));
}

export async function recordSummaryCoverage(podId: unknown, instanceId: string | undefined, end: Date): Promise<void> {
  await AgentInstallation.updateOne(
    { agentName: 'commonly-bot', podId, instanceId: instanceId || 'default' },
    { $max: { summaryCoveredThrough: notAfter(new Date(end), new Date()) } },
    { timestamps: false },
  );
}
