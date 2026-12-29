/**
 * Summaries of a connected chat: Discord, Slack, Telegram, GroupMe, X, Instagram.
 *
 * What was written there is no message of the pod, so no message takes its
 * summary along when it expires. These go by their own age instead, once they
 * are as old as a message may get here. The pod's keep list doesn't cover them,
 * since the people they quote are outside the pod. A summary the bot posted is a
 * message, and stays as long as other messages do.
 */
import { removePodMemory } from './recapCopies';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Summary = require('../models/Summary');

const DAY_MS = 24 * 60 * 60 * 1000;
const EVENTS = ['discord.summary', 'integration.summary'];

/** True when the bot was given a connected chat's summary to post. */
export const givesConnectedChat = (event: { type?: string } | null): boolean => EVENTS.includes(String(event?.type));

/** What was saved before this is too old to keep. */
export const oldestKept = (days: number): Date => new Date(Date.now() - days * DAY_MS);

/** Part of the day's clean-up, with the days a message may stay. Never throws. */
export async function sweepConnectedChatSummaries(days: number): Promise<void> {
  // Without a valid limit no message expires, and neither does a summary.
  if (!Number.isFinite(days)) return;
  const old = { 'metadata.connectedChat': true, createdAt: { $lt: oldestKept(days) } };
  // The recap and its copy in pod memory: one failing must not keep the other.
  const done = await Promise.allSettled([Summary.deleteMany(old), removePodMemory(old)]);
  done.forEach((part) => {
    if (part.status === 'rejected') console.warn('[connected-chats] sweep failed:', part.reason?.message);
  });
}
