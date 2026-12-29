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
const AgentMessageService = require('./agentMessageService');
// eslint-disable-next-line global-require
const { EMPTY_RECAP } = require('./summaryRetention');

const SUMMARY_BOT_NAMES = ['commonly-bot', 'commonly-summarizer'];
// The covered end is a message's own timestamp (the message store's clock);
// summaries are stamped by the app's. Only a gap wider than this is treated as
// a bad value, so it can't mute a pod for good.
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const notAfter = (value: Date, limit: Date): Date => (
  value.getTime() > limit.getTime() + CLOCK_SKEW_MS ? limit : value
);

export async function summaryBotUserIds(): Promise<Set<string>> {
  const bots: Array<{ _id: unknown }> = await User.find({ 'botMetadata.agentName': { $in: SUMMARY_BOT_NAMES } })
    .select('_id')
    .lean();
  return new Set(bots.map((bot) => String(bot._id)));
}

// How far the bot has read: the pod's last summary's timeRange.end. The bot
// sends the newest message it read there, so one posted while the model was
// writing still counts. A summary stored without a timeRange (an older bot)
// ends when it was saved, and doesn't count such a message. The clean-ups keep
// that summary (summaryRetention).
async function coveredThrough(podId: unknown): Promise<Date | null> {
  const latest: { timeRange?: { end?: Date }; createdAt: Date } | null = await Summary.findOne({
    type: 'chats',
    podId,
    // The bot's own pod summaries and the on-demand fallback (no source); not
    // one another agent posted, which says nothing about what the bot read.
    'metadata.source': { $in: ['pod', null] },
    $nor: [EMPTY_RECAP],
  }).sort({ createdAt: -1 }).select('timeRange createdAt').lean();
  return latest ? notAfter(new Date(latest.timeRange?.end || latest.createdAt), new Date(latest.createdAt)) : null;
}

export async function hasUnsummarisedMessages(podId: unknown, botUserIds: Set<string>): Promise<boolean> {
  const covered = await coveredThrough(podId);
  // Postgres keeps microseconds and a Date keeps milliseconds: without the +1
  // the newest message a summary read would be "after" it every hour.
  const since = covered ? new Date(covered.getTime() + 1) : new Date(0);
  const authors: string[] = await AgentMessageService.authorIdsSince(podId, since);
  return authors.some((id) => !botUserIds.has(id));
}
