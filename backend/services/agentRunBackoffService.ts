import { textRef, type AttentionTextKey, type AttentionTextLeaf, type AttentionTextRef } from './attentionText';
import {
  ADMINS, BACKOFF, createRunBackoff,
  type BackoffPass, type FailingAgent, type FailedRun, type Notices, type Picks, type RunHistory,
} from './agentRunBackoff';
import { type RunErrorCode } from './agentRunErrorCode';
import {
  recordRunNotice, stillFailingRows, endFailingAgents, endSharedCause, ageOutGoodNews,
} from './attentionItemService';
import { ownerAnywhere, labelOf, type AgentRow } from './agentDownNoticeService';
import { installationIdentityFilter, IDENTITY_COLLATION } from './agentInstallationIdentity';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentRun = require('../models/AgentRun');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');

/**
 * F853, the database side of agentRunBackoff: what ran comes from AgentRun,
 * which only the agents we host write, and who was told from the attention rows.
 *
 * Which runs count: one that ended `succeeded` works, whatever started it, and
 * one that ended `failed` fails. A run stopped by the daily cap an admin set on
 * the agent is neither: it is a stop on purpose, and its owner hears of it
 * already (recordSpendCapHit). So is one we interrupted ourselves, and a run
 * that never started has no row at all.
 */
type RunRow = {
  _id?: unknown; agentName: string; instanceId?: string; trigger?: string; startedAt: Date; completedAt?: Date;
  errorCode?: RunErrorCode; modelService?: string;
};

// The site's admins can mend these, and nobody else can.
const ADMIN_CAUSES: RunErrorCode[] = [
  'our_key_refused', 'our_limit', 'server_error', 'timed_out', 'unreachable', 'site_settings',
];
// With these no model can be called, so they are one cause for the whole site
// and a run that works through any model ends them.
const WHOLE_SITE: string[] = ['unreachable', 'site_settings'];
const OUTAGE_ROWS = 5000;
const HOUR = 60 * 60 * 1000;

const keyOf = (run: { agentName?: string; instanceId?: string }): string => (
  `${String(run.agentName || '').toLowerCase()}:${run.instanceId || 'default'}`);
// Names have no colon in them; an instance id may.
const identityOf = (agent: string): { agentName: string; instanceId: string } => {
  const cut = agent.indexOf(':');
  return { agentName: agent.slice(0, cut), instanceId: agent.slice(cut + 1) };
};
const serviceOf = (cause: string, modelService?: string): string => (
  WHOLE_SITE.includes(cause) ? '' : modelService || '');
const endOf = (run: RunRow): number => new Date(run.completedAt || run.startedAt).getTime();
// Only runs since F853 name their model service ('' when no model could be
// called). A failure from before it counts for nothing: nobody is told about old
// trouble, and no agent slows down for it.
const FAILED = {
  status: 'failed', errorCode: { $ne: 'agent_spend_cap' }, errorKind: { $ne: 'spend_cap' }, modelService: { $exists: true },
};
const CAUSE = { $ifNull: ['$errorCode', 'other'] };

// In this process only: another one that takes over sends at most one try too many.
const picks: Picks = { services: new Map(), agents: new Map() };

const history: RunHistory = {
  failedSince: async (since, agents) => {
    const rows: Array<{ _id: { agentName: string; instanceId?: string; cause: string; modelService?: string } }> = (
      await AgentRun.aggregate([
        {
          $match: {
            ...FAILED,
            startedAt: { $gte: new Date(since) },
            ...(agents ? { agentName: { $in: [...new Set(agents.map((agent) => identityOf(agent).agentName))] } } : {}),
          },
        },
        {
          $group: {
            _id: {
              agentName: '$agentName', instanceId: '$instanceId', cause: CAUSE, modelService: '$modelService',
            },
          },
        },
      ]));
    return rows.map(({ _id }) => ({
      agent: keyOf(_id), cause: _id.cause, service: serviceOf(_id.cause, _id.modelService),
    }));
  },
  streak: async (agent) => {
    const worked = await history.lastWorked(agent);
    const match = {
      ...identityOf(agent), ...FAILED, ...(worked === null ? {} : { completedAt: { $gt: new Date(worked) } }),
    };
    const read = (order: 1 | -1, limit: number, only = {}): Promise<Array<RunRow & { cause: string }>> => (
      AgentRun.aggregate([
        { $match: { ...match, ...only } },
        { $sort: { completedAt: order, _id: order } },
        { $limit: limit },
        {
          $project: {
            trigger: 1, startedAt: 1, completedAt: 1, modelService: 1, cause: CAUSE,
          },
        },
      ]));
    const [count, first, scheduled, last] = await Promise.all([
      AgentRun.countDocuments(match) as Promise<number>,
      read(1, BACKOFF.failures),
      read(-1, BACKOFF.waitsMs.length, { trigger: 'heartbeat' }),
      read(-1, 1),
    ]);
    // In the order they ended, each once: the first five, then what came after them.
    const early = new Set(first.map((run) => String(run._id)));
    const after = new Map([...scheduled, ...last].filter((run) => !early.has(String(run._id)))
      .map((run) => [String(run._id), run]));
    const rows = [...first, ...[...after.values()].sort((a, b) => endOf(a) - endOf(b))];
    const runs: FailedRun[] = rows.map((run) => ({
      at: endOf(run),
      cause: run.cause,
      service: serviceOf(run.cause, run.modelService),
      scheduled: run.trigger === 'heartbeat',
    }));
    return { count: Math.max(count, runs.length), runs };
  },
  lastWorked: async (agent) => {
    const run = await AgentRun.findOne({ ...identityOf(agent), status: 'succeeded', completedAt: { $type: 'date' } })
      .sort({ completedAt: -1 }).select('startedAt completedAt').lean() as RunRow | null;
    return run ? endOf(run) : null;
  },
  // The whole site's service is every run, which only the time it started indexes.
  lastOk: async (service, before) => {
    const ended = { $type: 'date' as const, ...(Number.isFinite(before) ? { $lt: new Date(before) } : {}) };
    const run = await (service
      ? AgentRun.findOne({ modelService: service, status: 'succeeded', completedAt: ended }).sort({ completedAt: -1 })
      : AgentRun.findOne({
        status: 'succeeded',
        completedAt: ended,
        ...(Number.isFinite(before) ? { startedAt: { $lt: new Date(before) } } : {}),
      }).sort({ startedAt: -1 })
    ).select('startedAt completedAt').lean() as RunRow | null;
    return run ? endOf(run) : null;
  },
  firstOk: async (service, after) => {
    if (!Number.isFinite(after)) return null;
    const ended = { $gt: new Date(after) };
    const run = await (service
      ? AgentRun.findOne({ modelService: service, status: 'succeeded', completedAt: ended }).sort({ completedAt: 1 })
      : AgentRun.findOne({ status: 'succeeded', completedAt: ended, startedAt: { $gt: new Date(after - HOUR) } })
        .sort({ startedAt: 1 })
    ).select('startedAt completedAt').lean() as RunRow | null;
    return run ? endOf(run) : null;
  },
  failures: async (cause, service, after, before) => {
    const ended = { $gt: new Date(after), ...(Number.isFinite(before) ? { $lt: new Date(before) } : {}) };
    const rows: RunRow[] = await AgentRun.aggregate([
      {
        $match: {
          ...FAILED,
          completedAt: ended,
          ...(service ? { modelService: service } : { startedAt: { $gt: new Date(Math.max(0, after - HOUR)) } }),
          ...(!service && !WHOLE_SITE.includes(cause) ? { modelService: '' } : {}),
        },
      },
      { $match: { $expr: { $eq: [CAUSE, cause] } } },
      { $sort: { completedAt: 1 } },
      { $limit: OUTAGE_ROWS },
      { $project: { agentName: 1, instanceId: 1, startedAt: 1, completedAt: 1 } },
    ]);
    return rows.map((run) => ({ agent: keyOf(run), at: endOf(run) }));
  },
  lastTry: async (service) => {
    const newest = (status: string, field: 'startedAt' | 'completedAt') => AgentRun
      .findOne({ status, ...(service ? { modelService: service } : {}) })
      .sort({ [field]: -1 }).select('startedAt').lean() as Promise<RunRow | null>;
    const ended = service ? 'completedAt' : 'startedAt';
    const runs = await Promise.all([newest('succeeded', ended), newest('failed', ended), newest('running', 'startedAt')]);
    return Math.max(...runs.map((run) => (run ? new Date(run.startedAt).getTime() : 0))) || null;
  },
};

/** The English every row and email holds; the shell renders the same keys in the reader's language. */
export const NOTICE_EN = {
  agentFailing: '{{name}} keeps failing',
  agentsFailing: '{{names}} keep failing',
  agentWorksAgain: '{{name}} works again',
  agentsWorkAgain: '{{names}} work again',
  modelOutage: 'Several agents fail for the same reason',
  modelOutageOver: 'Agent runs work again',
  agentFailingDetail: 'The last runs all ended in an error: {{why}} {{fix}} Until a run works, scheduled runs come less often. A message still starts a run at once.',
  agentWorksAgainDetail: 'A run ended without an error, so scheduled runs are back to normal.',
  modelOutageDetail: 'Three or more of the agents hosted here failed within an hour: {{why}} The model is {{service}}. Their scheduled runs wait, and one of them tries again about once an hour.',
  modelOutageDetailNoModel: 'Three or more of the agents hosted here failed within an hour: {{why}} Their scheduled runs wait, and one of them tries again about once an hour.',
  modelOutageOverDetail: 'A run worked again. The agents that were waiting go back to their schedule within the hour.',
  failKeyRefused: 'the model service refused this instance\'s key.',
  failLimit: 'this instance has reached its limit with the model service.',
  failServerError: 'the model service answered with an error.',
  failTimedOut: 'the model service didn\'t answer in time.',
  failUnreachable: 'the model service couldn\'t be reached.',
  failSiteSettings: 'this instance\'s model settings are missing or incomplete.',
  failOwnerKey: 'the model service refused your key.',
  failOwnerLimit: 'your key has reached its limit.',
  failTooLong: 'the runs took too many steps, too much text or too long.',
  failGuard: 'a safety check stopped the runs.',
  failOther: 'we couldn\'t tell what went wrong.',
  failMixed: 'they failed for different reasons.',
  fixAdmin: 'Only an admin of this Commonly instance can fix this.',
  fixOwnKey: 'You can fix this: check your key and its limit.',
  fixShorter: 'You can fix this: give smaller tasks or shorter instructions.',
  fixGuard: 'You may be able to fix this: check the instructions, and what was last written in the Pod.',
  fixUnknown: 'If it goes on, ask an admin of this Commonly instance.',
  fixServerLog: 'The server log may say more.',
} satisfies Partial<Record<AttentionTextKey, string>>;
type NoticeKey = keyof typeof NOTICE_EN;

const WHY: Record<string, [NoticeKey, NoticeKey]> = {
  our_key_refused: ['failKeyRefused', 'fixAdmin'],
  our_limit: ['failLimit', 'fixAdmin'],
  server_error: ['failServerError', 'fixAdmin'],
  timed_out: ['failTimedOut', 'fixAdmin'],
  unreachable: ['failUnreachable', 'fixAdmin'],
  site_settings: ['failSiteSettings', 'fixAdmin'],
  owner_key_refused: ['failOwnerKey', 'fixOwnKey'],
  owner_limit: ['failOwnerLimit', 'fixOwnKey'],
  run_too_long: ['failTooLong', 'fixShorter'],
  guard_stopped: ['failGuard', 'fixGuard'],
  other: ['failOther', 'fixUnknown'],
  mixed: ['failMixed', 'fixUnknown'],
};

const english = (ref: AttentionTextRef | AttentionTextLeaf): string => (
  NOTICE_EN[ref.key as NoticeKey].replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) => {
    const value = ref.params?.[name];
    return value && typeof value === 'object' ? english(value) : String(value ?? '');
  }));
const words = (title: AttentionTextRef, detail: AttentionTextRef) => ({
  title: english(title), detail: english(detail), i18n: { title, detail },
});

type Told = { agent: string; userId: unknown; name: string; ownerId: string; podId?: unknown; podName?: string };
type Reader = { recipientUserId: unknown; podId: unknown; podName?: string };

/** Notices for one pass: it remembers who owns what, so each agent is looked up once. */
const noticesFor = (): Notices => {
  const owners = new Map<string, Told | null>();
  const rowsOf = new Map<string, unknown[]>();
  const outageRows = new Map<string, unknown[]>();

  const ownerOf = async (agent: string): Promise<Told | null> => {
    const known = owners.get(agent);
    if (known !== undefined) return known;
    const { agentName, instanceId } = identityOf(agent);
    const user = await User.findOne({
      isBot: true,
      'botMetadata.agentName': agentName,
      'botMetadata.instanceId': instanceId === 'default' ? { $in: ['default', null] } : instanceId,
    }).collation(IDENTITY_COLLATION).select('username isBot botMetadata').lean() as AgentRow | null;
    // An official agent is the site's own, so its admins hear of it as an owner would.
    const official = user?.botMetadata?.officialAgent ? { ownerId: ADMINS } : null;
    const owner = official || (user ? await ownerAnywhere(user) : null);
    const told = user && owner ? { agent, userId: user._id, name: labelOf(user), ...owner } : null;
    owners.set(agent, told);
    return told;
  };
  const isInstalled = async (agent: string): Promise<boolean> => {
    const { agentName, instanceId } = identityOf(agent);
    return Boolean(await AgentInstallation.exists({
      ...installationIdentityFilter(agentName, instanceId), status: { $ne: 'uninstalled' },
    }).collation(IDENTITY_COLLATION));
  };

  /** The site's admins, each with a pod to show the row in: a row shows only in a pod its reader is in. */
  const adminReaders = async (): Promise<Reader[]> => {
    const admins: Array<{ _id: unknown }> = await User.find({ role: 'admin', isBot: { $ne: true } }).select('_id').lean();
    const readers: Reader[] = [];
    for (const { _id } of admins) {
      // eslint-disable-next-line no-await-in-loop -- a handful of admins
      const pod = await Pod.findOne({ members: _id }).sort({ updatedAt: -1 }).select('_id name').lean() as
        { _id: unknown; name?: string } | null;
      if (pod) readers.push({ recipientUserId: _id, podId: pod._id, podName: pod.name });
    }
    if (!readers.length) console.warn('[agent-backoff] this site has no admin in any pod to tell');
    return readers;
  };

  return {
    toldAgents: async () => {
      const told = new Map<string, { agent: string; owner: string; at: number }>();
      for (const row of await stillFailingRows('agent_failing')) {
        for (const one of (row.failingAgents || []).filter((agent) => !agent.endedAt)) {
          // Gone from every pod: it can't work again, and there is nothing to say.
          // eslint-disable-next-line no-await-in-loop -- a handful of rows
          if (!await isInstalled(one.agent)) {
            // eslint-disable-next-line no-await-in-loop
            await endFailingAgents(row._id, [one.agent]);
            continue;
          }
          // Each admin has a row of their own about an agent of the site's.
          rowsOf.set(one.agent, [...(rowsOf.get(one.agent) || []), row._id]);
          // eslint-disable-next-line no-await-in-loop
          const owner = (await ownerOf(one.agent))?.ownerId === ADMINS ? ADMINS : String(row.recipientUserId);
          told.set(one.agent, { agent: one.agent, owner, at: new Date(one.failedAt).getTime() });
        }
      }
      return [...told.values()];
    },
    toldOutages: async () => {
      const told = new Map<string, { cause: string; service: string; since: number }>();
      for (const { _id, sharedCause } of await stillFailingRows('model_outage')) {
        if (!sharedCause) continue;
        const { cause, service = '' } = sharedCause;
        const key = `${cause} ${service}`;
        outageRows.set(key, [...(outageRows.get(key) || []), _id]);
        const since = new Date(sharedCause.since).getTime();
        told.set(key, { cause, service, since: Math.max(since, told.get(key)?.since ?? 0) });
      }
      return [...told.values()];
    },
    ownerOf: async (agent) => (await ownerOf(agent))?.ownerId || null,
    ownerHears: async (owner, agents, says) => {
      const named = (await Promise.all(agents.map(async (one) => ({ ...one, told: await ownerOf(one.agent) }))))
        .sort((a, b) => a.agent.localeCompare(b.agent));
      const names = named.map((one) => one.told?.name || identityOf(one.agent).agentName);
      const inPod = named.find((one) => one.told)?.told;
      const admins = owner === ADMINS;
      let readers: Reader[] = [];
      if (admins) readers = await adminReaders();
      else if (inPod) readers = [{ recipientUserId: owner, podId: inPod.podId, podName: inPod.podName }];
      const one = names.length === 1;
      const title = (single: AttentionTextKey, several: AttentionTextKey) => (
        one ? textRef(single, { name: names[0] }) : textRef(several, { names: names.join(', ') }));
      const base = {
        sourceType: 'agent_failing' as const,
        actorName: names.join(', '),
      };
      if (says === 'failing') {
        const causes = new Set(agents.map(({ cause }) => cause));
        const [why, ownersFix] = WHY[causes.size === 1 ? agents[0].cause : 'mixed'] || WHY.other;
        // "Ask an admin" helps no admin.
        const fix = admins && ownersFix === 'fixUnknown' ? 'fixServerLog' : ownersFix;
        await Promise.all(readers.map((reader) => recordRunNotice({
          ...base,
          ...reader,
          ...(one ? { actorUserId: inPod?.userId } : {}),
          sourceId: `${named[0].agent}:${new Date(named[0].at).toISOString()}`,
          ...words(title('agentFailing', 'agentsFailing'), textRef('agentFailingDetail', { why: textRef(why), fix: textRef(fix) })),
          notice: {
            subject: admins ? 'Your Commonly instance: an agent keeps failing'
              : one ? 'One of your agents keeps failing' : 'Some of your agents keep failing',
            line: english(textRef('agentFailingDetail', { why: textRef(why), fix: textRef(fix) })),
          },
          failure: {
            failingAgents: named.map((row, i) => ({ agent: row.agent, name: names[i], failedAt: new Date(row.at) })),
          },
        })));
        return;
      }
      // The good news goes first: were it lost, the row would close with nobody told.
      await Promise.all(readers.map((reader) => recordRunNotice({
        ...base,
        ...reader,
        sourceId: `${named[0].agent}:${new Date(named[0].at).toISOString()}:works`,
        ...words(title('agentWorksAgain', 'agentsWorkAgain'), textRef('agentWorksAgainDetail')),
        notice: {
          subject: admins ? 'Your Commonly instance: an agent works again'
            : one ? 'Your agent works again' : 'Your agents work again',
          line: english(textRef('agentWorksAgainDetail')),
        },
      })));
      const byRow = new Map<unknown, string[]>();
      named.forEach(({ agent }) => (rowsOf.get(agent) || []).forEach((row) => {
        byRow.set(row, [...(byRow.get(row) || []), agent]);
      }));
      await Promise.all([...byRow].map(([row, gone]) => endFailingAgents(row, gone)));
    },
    adminsHear: async ({ cause, service, since }, says) => {
      const at = new Date(since);
      const failing = says === 'failing';
      const [why] = WHY[cause] || WHY.other;
      const detail = service
        ? textRef('modelOutageDetail', { why: textRef(why), service })
        : textRef('modelOutageDetailNoModel', { why: textRef(why) });
      await Promise.all((await adminReaders()).map((reader) => recordRunNotice({
          ...reader,
          sourceType: 'model_outage',
          sourceId: `${cause}:${service}:${at.toISOString()}${failing ? '' : ':over'}`,
          ...(failing
            ? words(textRef('modelOutage'), detail)
            : words(textRef('modelOutageOver'), textRef('modelOutageOverDetail'))),
          notice: failing
            ? { subject: 'Agents hosted on your Commonly instance are failing', line: english(textRef('modelOutageDetailNoModel', { why: textRef(why) })) }
            : { subject: 'Agent runs work again', line: english(textRef('modelOutageOverDetail')) },
          ...(failing ? { failure: { sharedCause: { cause, service, since: at } } } : {}),
      })));
      if (!failing) await endSharedCause(outageRows.get(`${cause} ${service}`) || []);
    },
  };
};

const backoffFor = (notices: Notices) => createRunBackoff({
  history, notices, picks, sharedCause: (cause) => (ADMIN_CAUSES as string[]).includes(cause),
});

/**
 * Whether the schedule has to leave this agent alone for now. One read for all
 * the agents that are due; a failed read holds nobody, as before F853.
 */
export async function heldAgents(
  due: Array<{ agentName?: string; instanceId?: string }>, now = new Date(),
): Promise<(agent: { agentName?: string; instanceId?: string }) => boolean> {
  if (!due.length) return () => false;
  try {
    const held = await backoffFor(noticesFor()).waiting([...new Set(due.map(keyOf))], now.getTime());
    if (held.size) console.log(`[agent-backoff] ${held.size} of ${due.length} due agents wait after failed runs`);
    return (agent) => held.has(keyOf(agent));
  } catch (error) {
    console.warn('[agent-backoff] lookup failed; every due agent runs:', (error as Error).message);
    return () => false;
  }
}

/** Tells owners and admins what has changed. Runs with the five-minute passes. */
export const tellFailingAgents = async (now = new Date()): Promise<BackoffPass> => {
  await ageOutGoodNews(now);
  return backoffFor(noticesFor()).pass(now.getTime());
};

export type { FailingAgent };
export default { heldAgents, tellFailingAgents, NOTICE_EN };
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);
