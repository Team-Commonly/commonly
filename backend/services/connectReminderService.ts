import { isReservedEmailDomain } from '../utils/reservedEmailDomain';
import { findNewestOpenEpisodes, markStalledEpisodeDigested } from '../repositories/stalledConnectEpisodeRepository';
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { digestSendingState } = require('./digestEmailService');
// eslint-disable-next-line global-require
const { agentLabel, sendFinishConnecting } = require('./waitingOwnerEmailService');
// eslint-disable-next-line global-require
const { readOwnKeys } = require('./stalledConnectService');
// eslint-disable-next-line global-require
const { isListedPodMember } = require('../utils/isPodMember');

/**
 * One email, about two hours after a person made a key for an agent that never
 * connected, with the button back to the setup page. It takes the place of the
 * digest's first line about that agent (F502, from +24h), so nobody is told
 * the same thing by both.
 *
 * - One per person, ever: claimed on their account before the send. A send
 *   that fails keeps the claim, and the digest's line then says it as before.
 * - Never to someone who has connected an agent: by their keys' own check-ins,
 *   or by the account's mark, which outlives a revoked key. The mark is the
 *   first request made with a key, so someone whose run stopped after
 *   reporting why is left out too.
 * - Only about the agent's newest key: a new one starts its own two hours.
 * - Not when a teammate waiting on the agent already brought them an email (F522).
 * - The digest's opt-out and sending switch apply.
 *
 * Off unless CONNECT_REMINDER_EMAIL is 'on'. Only keys between 2 and 24 hours
 * old count, so switching it on writes to nobody about an older one.
 */

const HOUR = 60 * 60 * 1000;
const AFTER_MS = 2 * HOUR;
const UNTIL_MS = 24 * HOUR;
const EPISODE_LIMIT = 500;
const REMINDED = 'onboarding.connectReminderAt';
const CONNECTED = 'onboarding.byoFirstConnectionAttemptAt';

type Outcome = 'sent' | 'skipped' | 'failed';

const remind = async (episode: any, now: Date): Promise<Outcome> => {
  const install = await AgentInstallation.findOne({ _id: episode.installationId, status: 'active' })
    .select('_id waitingEmailAt').lean();
  if (!install || install.waitingEmailAt) return 'skipped';
  const user = await User.findById(episode.installedBy)
    .select(`+digestUnsubscribeToken email verified isBot emailPreferences ${REMINDED} ${CONNECTED}`);
  if (!user?.email || user.verified !== true || user.isBot === true
    || user.emailPreferences?.dailyDigest === false || isReservedEmailDomain(user.email)
    || user.onboarding?.connectReminderAt || user.onboarding?.byoFirstConnectionAttemptAt) return 'skipped';
  const pod = await Pod.findById(episode.podId).select('_id name members').lean();
  if (!pod || !isListedPodMember(pod, user._id)) return 'skipped';

  // An episode opens 15 minutes after its key, so a newer key can have none yet.
  const keys = await readOwnKeys(user._id, install._id);
  if (keys.connected || keys.issuedAt?.getTime() !== new Date(episode.tokenIssuedAt).getTime()) return 'skipped';

  // Asked again in the write, so two passes can't both send and a person whose
  // agent connected since the read isn't written to.
  const claimed = await User.updateOne(
    { _id: user._id, [REMINDED]: { $exists: false }, [CONNECTED]: { $exists: false } },
    { $set: { [REMINDED]: now } },
  );
  if (!claimed.modifiedCount) return 'skipped';
  const agent = agentLabel(episode);
  try {
    await sendFinishConnecting(user, episode, {
      kind: 'connect',
      subject: `${agent} isn't connected yet`,
      detail: `You set up ${agent} in ${String(pod.name || 'a pod')}, but it hasn't connected. The last step is a command you run in a terminal on your computer. If you're on your phone, open this again when you're at your computer.`,
    });
  } catch (error) {
    console.warn('[connect-reminder] send failed:', (error as Error).message);
    return 'failed';
  }
  // The digest's first line is said. A mark that fails only means they hear it there too.
  await markStalledEpisodeDigested(episode._id, { digestedAt: now }).catch((error: Error) => {
    console.warn('[connect-reminder] sent, but the digest line was not marked:', error.message);
  });
  return 'sent';
};

export const sweepConnectReminders = async (
  { now = new Date() }: { now?: Date } = {},
): Promise<{ scanned: number; sent: number; skipped: number; failed: number; disabled?: boolean }> => {
  const result = { scanned: 0, sent: 0, skipped: 0, failed: 0 };
  if (process.env.CONNECT_REMINDER_EMAIL !== 'on') return { ...result, disabled: true };
  if (!process.env.SMTP2GO_API_KEY || !process.env.SMTP2GO_FROM_EMAIL) return { ...result, disabled: true };
  if (await digestSendingState() !== 'on') return { ...result, disabled: true };
  const seen = new Set<string>();
  for (const episode of await findNewestOpenEpisodes(EPISODE_LIMIT) as any[]) {
    // A new key opens a new episode while the old one stays open: the newest
    // speaks, and its own two hours start over.
    const key = String(episode.installationId);
    const age = now.getTime() - new Date(episode.tokenIssuedAt).getTime();
    const newest = !seen.has(key);
    seen.add(key);
    if (!newest || !(age >= AFTER_MS && age < UNTIL_MS)) continue;
    result.scanned += 1;
    try {
      // eslint-disable-next-line no-await-in-loop
      result[await remind(episode, now)] += 1;
    } catch (error) {
      result.failed += 1;
      console.warn('[connect-reminder] episode failed; the next pass retries:', (error as Error).message);
    }
  }
  return result;
};
