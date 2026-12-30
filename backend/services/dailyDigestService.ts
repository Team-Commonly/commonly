import { Types } from 'mongoose';
import { TASK_PRIORITY_ORDER } from '../utils/taskPriority';
import { forgetStaleQuotes, type DigestQuote } from './digestQuotes';

// eslint-disable-next-line global-require
const Summary = require('../models/Summary');
// eslint-disable-next-line global-require
const Task = require('../models/Task');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const ActivityService = require('./activityService');
// eslint-disable-next-line global-require
const {
  findDueStalledEpisodes, findInstallerStalledEpisodes,
} = require('../repositories/stalledConnectEpisodeRepository');
// eslint-disable-next-line global-require
const PGMessage = require('../models/pg/Message');
// eslint-disable-next-line global-require
const { resolveAgentDisplayLabel } = require('./agentIdentityService');
// eslint-disable-next-line global-require
const { cleanTimeZone, localHour, localDate } = require('../utils/timeZone');

/**
 * The daily digest is "what your agents did while you were away" (stickiness
 * Phase 2, TASK-257; Growth spec 2026-10-15). It is built from the activity
 * recap, the same read the Activity page shows, never from chat summaries:
 * what is waiting on the person, what each of their agents posted, and what
 * moved on the board, in the person's own pods only.
 *
 * Every line states something that happened, so there is no LLM step: the
 * previous version asked a model to narrate chat summaries, and it could only
 * ever be as true as the narration.
 */

interface EmptyDigestResult {
  title: string;
  content: string;
  analytics: Record<string, unknown>;
}

interface DigestResult {
  userId: unknown;
  success: boolean;
  digest?: unknown;
  error?: string;
}

interface RecapLike {
  pods?: Array<{ id: string; name: string }>;
  needsYou?: Array<{ title?: string; podId?: string; podName?: string }>;
  agents?: Array<{
    id?: string;
    name?: string;
    recap?: string;
    messageCount?: number;
    updates?: Array<{ id?: string; podId?: string | null; podName?: string; content?: string }>;
  }>;
  board?: Array<{
    taskId?: string; title?: string; status?: string; podId?: string; podName?: string; lastUpdate?: unknown;
  }>;
}

/** Someone active this recently has seen it in the app; the email would repeat it. */
const DIGEST_AWAY_MS = 20 * 60 * 60 * 1000;
// Phase 2b (TASK-257): the scheduler runs every hour, and each run takes the
// people for whom it is 08:00 now. A known zone (User.timezone) means 08:00
// there; an unknown or unusable one means 06:00 UTC, the one send time before.
const DIGEST_LOCAL_HOUR = 8;
const DIGEST_DEFAULT_UTC_HOUR = 6;
// A person stays due for three hours from their digest hour, so a run the
// scheduler missed (its worker restarting across the hour) is made up on the
// next one. Kept under four, so the last catch-up and the next day's first run
// stay more than the 20-hour repeat guard apart.
const DIGEST_DUE_HOURS = 3;
// Anyone with a digest from the last 20 hours is skipped, so a zone captured
// mid-day, or a run repeated after a restart, never sends twice in a day.
const DIGEST_REPEAT_GUARD_MS = 20 * 60 * 60 * 1000;
const MAX_NEEDS_YOU = 3;
const MAX_AGENTS = 5;
const MAX_BOARD = 5;
// F502 (ruling 11-14): an agent never started gets a digest line
// from 24h after its in-pod nudge, one more from +7d, then none.
const STALL_FIRST_MS = 24 * 60 * 60 * 1000;
const STALL_AGAIN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TEAMMATES = 5;
const LINE_MAX = 200;

/** What the digest knows about an agent from its User row, keyed by user id. */
interface AgentIdentity {
  label: string;
  // Scout is the guide, not one of "your agents": its welcome would otherwise
  // make every new account's first digest say an agent did something. Known
  // by agentName, never by display name, so a person's own agent called
  // "Scout..." still counts.
  guide: boolean;
}

/** A line of the digest, and the message it quotes if it does. */
interface DigestLine { text: string; from?: Omit<DigestQuote, 'line'> }

interface RecapContext {
  publicPodIds?: Set<string>;
  agentIdentities?: Map<string, AgentIdentity>;
  /** F503: what teammates wrote, from teammateLines(). */
  teammateLines?: DigestLine[];
  /** F502: the person's agents that never connected, from stalledLines(). */
  stalledLines?: string[];
}

interface StalledDigest {
  lines: string[];
  /**
   * Stored on the scheduled digest and written by the email, only once SMTP
   * has accepted it (digestEmailService), so a skipped or failed send leaves
   * the line for the next digest.
   */
  marks: Array<{ episodeId: string; fields: string[]; line: string }>;
}

const oneLine = (value: unknown): string => String(value || '').replace(/\s+/g, ' ').trim().slice(0, LINE_MAX);
// F522: who is waiting on a never-connected agent. Loaded lazily (it pulls in
// the email services), and a failed read just leaves the line without it.
const waitingOnSafely = async (episode: any, now: Date): Promise<{ count: number; names: string[] }> => {
  try {
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    return await require('./waitingOwnerEmailService').waitingOn(episode, now);
  } catch (error) {
    console.warn('[daily-digest] waiting read failed:', (error as Error).message);
    return { count: 0, names: [] };
  }
};
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const whoIsWaiting = (names: string[]): string => require('./waitingOwnerEmailService').whoIsWaiting(names);
const isDuplicateDigest = (error: unknown): boolean => (error as { code?: number })?.code === 11000;

export class DailyDigestService {
  /**
   * The digest's lines, most important first: what is waiting on the person,
   * then each agent's latest work, then board changes. Empty means nothing
   * happened that the person needs to hear about.
   */
  static recapLines(
    recap: RecapLike | null | undefined,
    { publicPodIds = new Set(), agentIdentities = new Map(), stalledLines = [], teammateLines = [] }: RecapContext = {},
  ): DigestLine[] {
    if (!recap) return [];
    const lines: DigestLine[] = [];
    // recap.pods is the person's pods by Pod.members alone. An ask from a pod
    // outside it (a creator who has since left, whose createdBy still names
    // them) is a title from a pod they can no longer open, so it stays out.
    const memberPodIds = new Set((recap.pods || []).map((pod) => String(pod.id)));
    // A public pod (Commonly HQ, which every signup joins) is not "your
    // agents": its agent posts and board moves are someone else's work. The
    // dry run on 2026-10-16 found every outside recipient's only line was a
    // support answer to another person in HQ. What waits on YOU stays, wherever.
    // A line with no pod (a feed lookup that missed) has unknown provenance, so
    // it stays out too: this guard withholds other people's content.
    const inPrivatePod = (podId: unknown) => Boolean(podId) && !publicPodIds.has(String(podId));
    const asks = (recap.needsYou || []).filter((item) => memberPodIds.has(String(item.podId)));
    asks.slice(0, MAX_NEEDS_YOU).forEach((item) => {
      const title = oneLine(item.title);
      if (title) lines.push({ text: `Waiting on you: ${title}${item.podName ? ` (${oneLine(item.podName)})` : ''}` });
    });
    // An agent the person added and never started waits on them too (F502).
    lines.push(...stalledLines.map((text) => ({ text })));
    // A person writing to you is the next most direct pull back (F503).
    lines.push(...teammateLines);
    (recap.agents || [])
      .map((agent) => ({ agent, identity: agentIdentities.get(String(agent.id)) }))
      .filter(({ identity }) => !identity?.guide)
      .map(({ agent, identity }) => ({
        agent,
        identity,
        updates: (agent.updates || []).filter((update) => inPrivatePod(update.podId)),
      }))
      .filter(({ updates }) => updates.length > 0)
      .slice(0, MAX_AGENTS)
      .forEach(({ agent, identity, updates }) => {
        const name = oneLine(identity?.label || agent.name) || 'An agent';
        const [latest] = updates;
        // Counted from the updates kept, so a public pod's posts never inflate it.
        const more = updates.length > 1 ? ` (+${updates.length - 1} more)` : '';
        // The feed's id for a chat message (activityService). Its other entries quote none.
        const [, messageId] = /^msg_(.+)$/.exec(String(latest.id)) || [];
        lines.push({
          text: `${name} in ${oneLine(latest.podName) || 'a pod'}: ${oneLine(latest.content)}${more}`,
          ...(messageId ? { from: { messageId, userId: String(agent.id) } } : {}),
        });
      });
    // A board line says a task moved. A row created in the window and never
    // touched (pending, no update note) has not: the dry run on 2026-10-16
    // found the only email due was a stranger's seeded onboarding checklist,
    // three "is pending" rows no agent had done anything to.
    const moved = (task: { status?: string; lastUpdate?: unknown }) => (
      String(task.status || '') !== 'pending' || Boolean(task.lastUpdate)
    );
    const boardRows = (recap.board || []).filter((task) => inPrivatePod(task.podId) && moved(task));
    boardRows.slice(0, MAX_BOARD).forEach((task) => {
      const title = oneLine(task.title);
      if (!title) return;
      const id = task.taskId ? `${task.taskId} ` : '';
      const pod = task.podName ? ` (${oneLine(task.podName)})` : '';
      lines.push({ text: `${id}${title} is ${oneLine(task.status) || 'updated'}${pod}` });
    });
    return lines;
  }

  /**
   * F542: the people stalledLines() would give a line at `at`, so the
   * scheduled run never wakes a gone person to an empty digest. The same
   * choices in the same order: an episode open 24h; the newest per
   * installation, before the done-filter, so a replaced one never speaks; that
   * one due (no digestedAgainAt, and no digestedAt or past +7d); its install
   * still active; and its installer still in its pod. A read that fails
   * never stops the run, and fails toward reaching the person: an empty
   * digest at worst, never a missed line.
   */
  static async stalledInstallerIds(at: Date): Promise<unknown[]> {
    const warn = (what: string) => (error: Error) => {
      console.warn(`[daily-digest] stalled installers: ${what} could not be read:`, error.message);
      return null;
    };
    type Episode = {
      installationId: unknown; installedBy: unknown; podId: string;
      nudgedAt: Date; digestedAt?: Date; digestedAgainAt?: Date;
    };
    const episodes = await Promise.resolve()
      .then(() => findDueStalledEpisodes(new Date(at.getTime() - STALL_FIRST_MS)))
      .catch(warn('episodes')) as Episode[] | null;
    if (!episodes) return [];
    const newest = new Map<string, Episode>();
    for (const episode of episodes) {
      const key = String(episode.installationId);
      const held = newest.get(key);
      if (!held || new Date(episode.nudgedAt) > new Date(held.nudgedAt)) newest.set(key, episode);
    }
    const due = [...newest.values()].filter((episode) => !episode.digestedAgainAt
      && (!episode.digestedAt || at.getTime() - new Date(episode.nudgedAt).getTime() >= STALL_AGAIN_MS));
    if (due.length === 0) return [];
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { AgentInstallation } = require('../models/AgentRegistry');
    // null: the lookup failed, so every due install counts as active.
    const rows = await Promise.resolve().then(() => AgentInstallation.find({
      _id: { $in: due.map((episode) => episode.installationId) }, status: 'active',
    }).select('_id').lean()).catch(warn('installs')) as Array<{ _id: unknown }> | null;
    const active = rows && new Set(rows.map((row) => String(row._id)));
    const ids = new Map<string, unknown>();
    for (const episode of due) {
      const person = String(episode.installedBy);
      if (ids.has(person) || (active && !active.has(String(episode.installationId)))) continue;
      // Same membership shapes as the digest's memberPods.
      // eslint-disable-next-line no-await-in-loop
      // 'unread': the lookup failed, so the person counts as in the pod.
      const inPod = await Promise.resolve().then(() => Pod.exists({
        _id: episode.podId,
        $or: [{ members: episode.installedBy }, { 'members.userId': episode.installedBy }],
      })).catch((error: Error) => warn('a pod')(error) ?? 'unread');
      if (inPod) ids.set(person, episode.installedBy);
    }
    return [...ids.values()];
  }

  /**
   * F502: a line for each agent this person installed whose stalled-connect
   * episode is still open: from 24h after the in-pod nudge, and once more from
   * +7d, then never. An episode first seen past +7d gets one line and both
   * marks. Only the installer hears it, and only about a pod they are still in.
   */
  static async stalledLines(
    userId: unknown,
    memberPods: Array<{ _id: unknown; name?: string }>,
    now: Date,
  ): Promise<StalledDigest> {
    const episodes = await findInstallerStalledEpisodes(
      userId, new Date(now.getTime() - STALL_FIRST_MS),
    ) as Array<{
      _id: unknown; installationId: unknown; podId: string; installedBy: unknown; agentName: string; instanceId?: string;
      displayName?: string; tokenIssuedAt?: Date; nudgedAt: Date; digestedAt?: Date; digestedAgainAt?: Date;
    }>;
    if (episodes.length === 0) return { lines: [], marks: [] };
    // The sweep that closes an episode on uninstall reads a bounded batch, so
    // an open episode is not proof the agent is still installed: read it here,
    // or the email could name an agent the person already removed.
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const { AgentInstallation } = require('../models/AgentRegistry');
    const active = new Set((await AgentInstallation.find({
      _id: { $in: episodes.map((episode) => episode.installationId) }, status: 'active',
    }).select('_id').lean() as Array<{ _id: unknown }>).map((row) => String(row._id)));
    // A reissued token opens a new episode while the old one stays open; one
    // line per installation, the newest episode's, never the same line twice.
    // Chosen before the done-filter below, so a replaced episode never speaks
    // late once the newest has had its two lines.
    const newest = new Map<string, typeof episodes[number]>();
    for (const episode of episodes) {
      const key = String(episode.installationId);
      const held = newest.get(key);
      if (!held || new Date(episode.nudgedAt) > new Date(held.nudgedAt)) newest.set(key, episode);
    }
    const result: StalledDigest = { lines: [], marks: [] };
    for (const episode of newest.values()) {
      if (episode.digestedAgainAt || !active.has(String(episode.installationId))) continue;
      const pod = memberPods.find((p) => String(p._id) === String(episode.podId));
      if (!pod) continue;
      const pastAgain = now.getTime() - new Date(episode.nudgedAt).getTime() >= STALL_AGAIN_MS;
      let fields: string[];
      if (!episode.digestedAt) fields = pastAgain ? ['digestedAt', 'digestedAgainAt'] : ['digestedAt'];
      else if (pastAgain) fields = ['digestedAgainAt'];
      else continue;
      const name = oneLine(episode.displayName || episode.agentName) || 'Your agent';
      // F522: who is waiting on it, and how many messages, from its own queue.
      // eslint-disable-next-line no-await-in-loop
      const waiting = await waitingOnSafely(episode, now);
      const messages = waiting.count === 1 ? '1 message' : `${waiting.count} messages`;
      const who = waiting.count
        ? `. ${oneLine(whoIsWaiting(waiting.names))} left it ${messages}`
        : '';
      const line = `${name} isn't connected yet (${oneLine(pod.name) || 'a pod'})${who}`;
      result.lines.push(line);
      result.marks.push({ episodeId: String(episode._id), fields, line });
    }
    return result;
  }

  /**
   * F503: one line per person per pod for what other people wrote in the
   * recipient's private pods since `since`, newest pod first. The recap is
   * agent work only, so without this a teammate's message never reached the
   * digest. Agents stay out (their work is the recap's), and so do public
   * pods: HQ chatter is not the recipient's team. A failed read gives no
   * lines, never a false one, and says it failed: an empty digest saved on a
   * failed read would block the hour's retry (see generateUserDailyDigest).
   */
  static async teammateLines(
    userId: unknown,
    pods: Array<{ _id: unknown; name?: string }>,
    since: Date,
  ): Promise<{ lines: DigestLine[]; failed: boolean }> {
    const none = { lines: [], failed: false };
    if (pods.length === 0) return none;
    let rows: Array<{
      podId: string; userId: string; messageId: string; content: string; count: number; lastAt: unknown;
    }>;
    try {
      rows = await PGMessage.findByOthersSince(pods.map((pod) => String(pod._id)), String(userId), since);
    } catch (error) {
      console.warn('[daily-digest] teammate read failed:', (error as Error).message);
      return { lines: [], failed: true };
    }
    // The read already filters both; held here too, so a change to the query
    // can't put the reader's own words or another pod into their email.
    const podIds = new Set(pods.map((pod) => String(pod._id)));
    rows = rows.filter((row) => row.userId !== String(userId) && podIds.has(row.podId));
    const authorIds = [...new Set(rows.map((row) => row.userId))].filter((id) => /^[a-f0-9]{24}$/i.test(id));
    if (authorIds.length === 0) return none;
    let people: Array<{ _id: unknown; username?: string; displayName?: string }>;
    try {
      people = await User.find({ _id: { $in: authorIds }, isBot: { $ne: true } })
        .select('username displayName').lean();
    } catch (error) {
      console.warn('[daily-digest] teammate names read failed:', (error as Error).message);
      return { lines: [], failed: true };
    }
    const names = new Map(people.map((p) => [String(p._id), oneLine(p.displayName || p.username)]));
    // One row per pod and author; the most recent writer leads.
    const at = (value: unknown) => (value ? new Date(value as string).getTime() : 0);
    const lines = rows
      // The count and the words are two reads; a message deleted between them
      // can leave a pair with no words, and a line with none says nothing.
      .filter((row) => names.has(row.userId) && oneLine(row.content))
      .sort((a, b) => at(b.lastAt) - at(a.lastAt))
      .slice(0, MAX_TEAMMATES)
      .map((row) => {
        const podName = oneLine(pods.find((pod) => String(pod._id) === row.podId)?.name) || 'a pod';
        const more = row.count > 1 ? ` (+${row.count - 1} more)` : '';
        return {
          text: `${names.get(row.userId)} in ${podName}: ${oneLine(row.content)}${more}`,
          from: { messageId: row.messageId, userId: row.userId },
        };
      });
    return { lines, failed: false };
  }

  /** Each recap agent's display label and whether it is the guide, from its User row. */
  static async agentIdentities(recap: RecapLike | null): Promise<Map<string, AgentIdentity>> {
    const ids = (recap?.agents || []).map((agent) => String(agent.id || '')).filter((id) => /^[a-f0-9]{24}$/i.test(id));
    if (ids.length === 0) return new Map();
    const users = await User.find({ _id: { $in: ids } }).select('username botMetadata').lean() as Array<{
      _id: unknown; username?: string; botMetadata?: { displayName?: string; instanceId?: string; agentName?: string };
    }>;
    return new Map(users.map((user) => [String(user._id), {
      label: resolveAgentDisplayLabel(user, user.username),
      guide: String(user.botMetadata?.agentName || '').toLowerCase() === 'scout',
    }]));
  }

  /**
   * One person's digest for the last 24 hours. The scheduled run passes
   * requireAway, so someone active in the last DIGEST_AWAY_MS gets an empty
   * digest (they have seen it in the app); an on-demand generation does not.
   */
  async generateUserDailyDigest(
    userId: unknown,
    { requireAway = false, digestKey }: { requireAway?: boolean; digestKey?: string } = {},
  ): Promise<unknown> {
    try {
      const user = await User.findById(userId).lean() as Record<string, unknown> | null;
      if (!user) {
        throw new Error(`User ${userId} not found`);
      }

      const endTime = new Date();
      const startTime = new Date(endTime.getTime() - 24 * 60 * 60 * 1000);
      const lastActive = user.lastActive ? new Date(user.lastActive as string).getTime() : 0;
      const away = !lastActive || endTime.getTime() - lastActive >= DIGEST_AWAY_MS;

      // The recap reads current pod membership itself (Pod.members).
      const recap: RecapLike | null = (requireAway && !away)
        ? null
        : await ActivityService.getRecap(userId, { window: 'today' });
      const publicPods = recap
        // Same membership shapes as memberPods below, or a public pod stored the
        // old way would count as private and its chatter would reach the email.
        ? await Pod.find({ $or: [{ members: userId }, { 'members.userId': userId }], publicRead: true }).select('_id').lean() as Array<{ _id: unknown }>
        : [];
      const memberPods = recap
        ? await Pod.find({ $or: [{ members: userId }, { 'members.userId': userId }] }).select('_id name').lean() as Array<{ _id: unknown; name?: string }>
        : [];
      const followed = recap ? await Task.aggregate([
        { $match: {
          podId: { $in: memberPods.map((pod) => pod._id) },
          watchers: new Types.ObjectId(String(userId)),
          updatedAt: { $gte: startTime, $lte: endTime },
        } },
        ...TASK_PRIORITY_ORDER,
        { $limit: MAX_BOARD },
        { $project: { taskId: 1, title: 1, status: 1, podId: 1 } },
      ]) as Array<Record<string, unknown>> : [];
      const publicPodIds = new Set(publicPods.map((pod) => String(pod._id)));
      // Words written while the reader was last here, they have seen.
      const teammatesSince = new Date(Math.max(startTime.getTime(), lastActive));
      const teammates = recap
        ? await DailyDigestService.teammateLines(userId, memberPods.filter((pod) => !publicPodIds.has(String(pod._id))), teammatesSince)
        : { lines: [], failed: false };
      const teammateLines = teammates.lines;
      const stalled: StalledDigest = recap
        ? await DailyDigestService.stalledLines(userId, memberPods, endTime)
        : { lines: [], marks: [] };
      const lines = DailyDigestService.recapLines(recap && {
        ...recap,
        board: (recap.board || []).filter((row) => !followed.some((task) => (
          task.taskId === row.taskId && String(task.podId) === String(row.podId)
        ))),
      }, {
        publicPodIds,
        agentIdentities: await DailyDigestService.agentIdentities(recap),
        stalledLines: stalled.lines,
        teammateLines,
      });
      for (const task of followed) {
        const podName = memberPods.find((pod) => String(pod._id) === String(task.podId))?.name;
        // One current row per followed task coalesces edits in this window.
        lines.push({ text: `Following ${oneLine(task.taskId)}: ${oneLine(task.title)} (${oneLine(task.status)}) in ${oneLine(podName)}` });
      }
      const podCount = recap?.pods?.length || 0;

      // A saved digest, even an empty one, ends the day's tries: the run skips
      // anyone with a digest in DIGEST_REPEAT_GUARD_MS, and digestKey is unique.
      // So an empty digest only after a failed teammate read is not saved; the
      // throw leaves the next hour of the DIGEST_DUE_HOURS window to retry.
      // With other lines it still sends, short the teammate lines.
      if (lines.length === 0 && teammates.failed) {
        throw new Error('teammate read failed; leaving the digest for the next run');
      }
      if (lines.length === 0) {
        const emptyData = DailyDigestService.createEmptyDigest(
          user as { username: string },
          startTime,
          endTime,
        );
        return Summary.create({
          type: 'daily-digest',
          title: emptyData.title,
          content: emptyData.content,
          timeRange: { start: startTime, end: endTime },
          metadata: {
            totalItems: 0,
            topTags: [],
            topUsers: [],
            subscribedPods: podCount,
            userId: String(userId),
            ...(digestKey ? { digestKey } : {}),
          },
          analytics: emptyData.analytics,
        });
      }

      const quotes: DigestQuote[] = lines.flatMap(({ text, from }) => (from ? [{ line: text, ...from }] : []));
      const digest = await Summary.create({
        type: 'daily-digest',
        // A teammate is in it, so "your agents" would be untrue (F503).
        title: teammateLines.length
          ? (requireAway ? 'What your team did while you were away' : 'What your team did today')
          : (requireAway ? 'What your agents did while you were away' : 'What your agents did today'),
        content: lines.map(({ text }) => `- ${text}`).join('\n'),
        timeRange: { start: startTime, end: endTime },
        metadata: {
          totalItems: lines.length,
          topTags: [],
          topUsers: [],
          subscribedPods: podCount,
          userId: String(userId),
          ...(digestKey ? { digestKey } : {}),
          // Only the scheduled digest carries them: an on-demand look in the
          // app must not use up the email's line (F502).
          ...(requireAway && stalled.marks.length ? { stalledMarks: stalled.marks } : {}),
          ...(quotes.length ? { quotes } : {}),
        },
        analytics: DailyDigestService.createEmptyDigest(user as { username: string }, startTime, endTime).analytics,
      });
      try {
        return await forgetStaleQuotes(digest, endTime);
      } catch (error) {
        // It may still quote a deleted message, so it isn't sent. Left here, it
        // would also end the day's tries, so it goes and the next run makes another.
        await Summary.deleteOne({ _id: digest._id }).catch((failed: Error) => (
          console.error(`[daily-digest] unchecked digest ${digest._id} could not be removed:`, failed.message)));
        throw error;
      }
    } catch (error) {
      if (!isDuplicateDigest(error)) console.error(`Error generating daily digest for user ${userId}:`, error);
      throw error;
    }
  }

  static createEmptyDigest(user: { username: string }, startTime: Date, endTime: Date): EmptyDigestResult {
    return {
      title: `Daily Digest for ${user.username} - ${endTime.toDateString()}`,
      content: `# Daily Digest - ${endTime.toDateString()}

Good ${DailyDigestService.getTimeOfDayGreeting()}, ${user.username}!

It looks like it was a quiet day in your communities. Sometimes the best conversations happen during the calm moments.

## Community Pulse
- **Activity Level**: Low
- **Atmosphere**: Peaceful
- **Engagement**: Steady

## Looking Ahead
This might be a great time to start a new conversation or share something interesting with your communities!

---
*Your personalized daily digest • Generated with love by Commonly AI*`,
      analytics: {
        timeline: [],
        quotes: [],
        insights: [],
        atmosphere: {
          overall_sentiment: 'neutral',
          energy_level: 'low',
          engagement_quality: 'superficial',
          community_cohesion: 0.5,
          topics_diversity: 0.2,
          dominant_emotions: ['calm'],
        },
      },
    };
  }

  /** Whether `at` falls in this person's digest hour or the DIGEST_DUE_HOURS after it starts. */
  static dueAt(user: { timezone?: unknown }, at: Date): boolean {
    const zone = cleanTimeZone(user.timezone);
    const hour = zone ? localHour(zone, at) : at.getUTCHours();
    const first = zone ? DIGEST_LOCAL_HOUR : DIGEST_DEFAULT_UTC_HOUR;
    return hour >= first && hour < first + DIGEST_DUE_HOURS;
  }

  /** The person and their local day: two scheduled runs for one day race on it, and one wins. */
  static digestKey(user: { _id: unknown; timezone?: unknown }, at: Date): string {
    return `${String(user._id)}:${localDate(cleanTimeZone(user.timezone) || 'UTC', at)}`;
  }

  async generateAllDailyDigests({ at = new Date() }: { at?: Date } = {}): Promise<DigestResult[]> {
    try {
      console.log('Starting daily digest generation for all users...');
      // The digestKey index must exist before any keyed write, or two
      // overlapping runs could both write, and the duplicate pair would then
      // fail the index build. This builds that one index (a no-op once it
      // exists); each run tries again. Not init(), which caches a rejected
      // promise until restart, and not ensureIndexes(), which would let any
      // other Summary index failing to build stop every digest. If the build
      // fails, the run still sends, unkeyed: a missed digest is worse than a
      // rare duplicate (review-checklist rule 19), and an unkeyed row can never
      // block the index's next build.
      let keyed = true;
      try {
        await Summary.ensureDigestKeyIndex();
      } catch (error) {
        keyed = false;
        console.error('[daily-digest] digestKey index unavailable, sending unkeyed this run:', (error as Error).message);
      }

      const startTime = new Date(at.getTime() - 24 * 60 * 60 * 1000);
      const [recentPodIds, recentWatcherIds, stalledInstallerIds] = await Promise.all([
        Summary.distinct('podId', {
          type: { $in: ['posts', 'chats'] },
          podId: { $exists: true },
          createdAt: { $gte: startTime },
        }),
        Task.distinct('watchers', { updatedAt: { $gte: startTime } }),
        // F502: someone whose agent never connected is often someone who never
        // came back, so neither rule above picks them up when their +7d line
        // falls due. Only an episode with a line due today counts, and only
        // for an agent still installed: stalledLines() drops the rest, so a
        // removed agent's episode would wake a gone person with nothing to say
        // (F542).
        DailyDigestService.stalledInstallerIds(at),
      ]);
      // Public-read pods include every signup; their activity is not a reason
      // to wake every stale account.
      const recentMemberIds = await Pod.distinct('members', {
        _id: { $in: recentPodIds },
        publicRead: { $ne: true },
      });

      const candidates = await User.find({
        isBot: { $ne: true },
        $or: [
          { lastActive: { $gte: new Date(at.getTime() - 7 * 24 * 60 * 60 * 1000) } },
          { _id: { $in: [...recentMemberIds.map((member: any) => member?.userId || member?._id || member), ...recentWatcherIds, ...stalledInstallerIds] } },
        ],
      }).lean() as Array<{ _id: unknown; username?: string; timezone?: string }>;
      const alreadyHave = new Set((await Summary.distinct('metadata.userId', {
        type: 'daily-digest',
        createdAt: { $gte: new Date(at.getTime() - DIGEST_REPEAT_GUARD_MS) },
      })).map(String));
      const activeUsers = candidates.filter((user) => DailyDigestService.dueAt(user, at)
        && !alreadyHave.has(String(user._id)));

      console.log(`Found ${activeUsers.length} of ${candidates.length} active users due for a digest this hour`);

      const results = await Promise.allSettled(
        activeUsers.map(async (user) => {
          try {
            const digest = await this.generateUserDailyDigest(user._id, {
              requireAway: true, digestKey: keyed ? DailyDigestService.digestKey(user, at) : undefined,
            });
            return { userId: user._id, success: true, digest };
          } catch (error) {
            // Another run of this hour wrote it first, and that run sends the email.
            if (isDuplicateDigest(error)) return { userId: user._id, success: false, error: 'already-sent' };
            console.error(`Failed to generate digest for user ${user._id}:`, error);
            return { userId: user._id, success: false, error: (error as Error).message };
          }
        }),
      ).then((settled) => settled.map((result) => (result.status === 'fulfilled' ? result.value : result.reason as DigestResult)));

      const successful = results.filter((r) => (r as DigestResult).success).length;
      console.log(`Generated daily digests: ${successful}/${activeUsers.length} successful`);

      return results;
    } catch (error) {
      console.error('Error generating daily digests:', error);
      throw error;
    }
  }

  static getTimeOfDayGreeting(): string {
    const hour = new Date().getHours();
    if (hour < 12) return 'morning';
    if (hour < 17) return 'afternoon';
    return 'evening';
  }
}

export default new DailyDigestService();
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
