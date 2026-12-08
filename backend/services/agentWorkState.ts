// ADR-038 phase 1 (F657): where each agent is working, with no locks.
//
// An agent's wrapper reports the repo, branch and changed paths of its
// workspace as a `work` runner observation. Nothing here can refuse an edit,
// a commit or a push: the record is a heads-up for the pod's members, and the
// collision hint is computed on read, stored nowhere and wakes nobody.
//
// One agent on one computer has one workspace across every pod it serves, so
// consent is per (agent, pod): the owner's `workSharing` on that pod's
// installation. This module holds the rules the write route, the report, the
// pod read and the wrapper's projection all share, so none restates them.
import mongoose from 'mongoose';
import { AgentInstallation } from '../models/AgentRegistry';
import AgentRuntimeObservation from '../models/AgentRuntimeObservation';
import { IDENTITY_COLLATION, OLDEST_FIRST } from './agentInstallationIdentity';
import { ownsRuntimeIdentity } from './runtimeIdentityOwnership';
import { seatEnvironmentKey } from './seatEnvironmentProjection';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require('../models/User');

export const WORK_MODES = ['off', 'branch', 'files'] as const;
export type WorkMode = typeof WORK_MODES[number];
export const isWorkMode = (value: unknown): value is WorkMode => (WORK_MODES as readonly unknown[]).includes(value);
const SHARING_MODES = ['branch', 'files'];
export const sharesWork = (mode: unknown): boolean => SHARING_MODES.includes(mode as string);

/** A record whose last report is older than this is hidden (ADR-038 §3). */
export const WORK_RECORD_TTL_MS = 20 * 60 * 1000;
export const MAX_WORK_PATHS = 100;
// The observation route's own per-field limit (`scalar`), reused for a path.
const MAX_PATH_CHARS = 256;

const DM_POD_TYPES = new Set(['agent-room', 'agent-dm', 'agent-admin']);

type PodPrivacy = { type?: string; publicRead?: unknown; communityListed?: unknown; joinPolicy?: unknown };

/**
 * A pod may carry work records only when it is not a DM and is confirmed
 * private: the same three-field test as the wrapper's `podIsConfirmedPrivate`
 * (cli/src/lib/workspace-trust.js). A field that is missing reads as not
 * private, so a legacy pod fails closed.
 */
export const podCarriesWork = (pod: PodPrivacy | null | undefined): boolean => Boolean(pod)
  && !DM_POD_TYPES.has(String(pod!.type || ''))
  && pod!.publicRead === false
  && pod!.communityListed === false
  && pod!.joinPolicy === 'invite-only';

const memberIdOf = (member: unknown): string => String(
  member && typeof member === 'object' ? ((member as { _id?: unknown })._id ?? member) : member ?? '',
);

/**
 * Whether an installation's consent shares work with this pod now (ADR-038
 * §4): the mode is on, the pod carries work, and the person who turned it on
 * is still one of its members. Consent stands only while its giver is in the
 * pod, so an owner who leaves can't leave a grant running there that they no
 * longer see or can withdraw. It stands again if they come back.
 */
export const consentStands = (
  workSharing: { mode?: string; setBy?: unknown } | null | undefined,
  pod: (PodPrivacy & { members?: unknown[] }) | null | undefined,
): boolean => {
  if (!sharesWork(workSharing?.mode) || !podCarriesWork(pod)) return false;
  const giver = workSharing?.setBy ? String(workSharing.setBy) : '';
  return Boolean(giver) && (pod!.members || []).some((member) => memberIdOf(member) === giver);
};

/**
 * The second half of the same rule: the giver still owns the agent's runtime
 * identity. While someone else holds an installation of it, the owner routes
 * refuse its first installer too (work-sharing.ts), so the giver couldn't see
 * or withdraw the grant. It stands again once ownership is whole. A failed
 * read pauses it. `memo` lets one request ask once per agent and giver.
 */
export const giverOwnsAgent = (
  agentName: unknown,
  instanceId: unknown,
  workSharing: { setBy?: unknown } | null | undefined,
  memo: Map<string, Promise<boolean>> = new Map(),
): Promise<boolean> => {
  const giver = workSharing?.setBy ? String(workSharing.setBy) : '';
  if (!giver || typeof agentName !== 'string' || !agentName) return Promise.resolve(false);
  const name = agentName.toLowerCase();
  const instance = typeof instanceId === 'string' && instanceId ? instanceId.toLowerCase() : 'default';
  const key = `${name}\u0000${instance}\u0000${giver}`;
  if (!memo.has(key)) {
    memo.set(key, ownsRuntimeIdentity(giver, name, instance)
      .then((ownership) => ownership.owned === true, () => false));
  }
  return memo.get(key)!;
};

export type WorkReport = {
  repo: string | null;
  branch: string | null;
  headSha: string | null;
  paths: string[];
  pathsTruncated: boolean;
  untrackedCount: number;
};

const REPORT_FIELDS = ['repo', 'branch', 'headSha', 'paths', 'pathsTruncated', 'untrackedCount'];
const REPO = /^[a-z0-9.-]+(\/[A-Za-z0-9._-]+){2,}$/;
const DOTS_ONLY = /^\.+$/;
// SHA-1, or SHA-256 for a repo created with --object-format=sha256.
const HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// What `git check-ref-format` refuses in a branch name, so `branch` can only
// be a branch: never a sentence shown to the pod (§3, "free text of any kind").
// That includes, in any `/` component, a leading `.` or a `.lock` ending, and
// a branch named `@` alone (a hand-written HEAD can name it). The wrapper's
// copy (cli work-state.js) must refuse no less than this, or its reports drop.
const NOT_IN_A_REF = /[\s~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$|\/\.|\.lock\/|^@$/;
// The names git-readonly.js keeps out of reach at any depth. A path naming
// one is never stored, whatever the wrapper sent.
const ENV_FILE_SEGMENT = /^\.env(\..*)?$/i;
const OTHER_PROTECTED_SEGMENT = /^(?:\.npmrc|\.yarnrc.*|\.commonly|\.codex)$/i;
// runReadonlyGit's trailer when it cuts output; never a path.
const TRUNCATION_TRAILER = /^\[output truncated/;

const plainText = (value: unknown, max: number): value is string => typeof value === 'string'
  && value.length > 0 && value.length <= max
  && !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/**
 * A repo-relative path that names nothing outside the repo and nothing kept
 * out of reach. A backslash, a leading `~` or a drive letter could be a
 * Windows or home path, so those are refused too.
 */
const storablePath = (path: string): boolean => {
  if (TRUNCATION_TRAILER.test(path) || path.startsWith('/') || path.startsWith('..')) return false;
  if (path.includes('\\') || path.startsWith('~') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'
    && !ENV_FILE_SEGMENT.test(segment) && !OTHER_PROTECTED_SEGMENT.test(segment));
};

/**
 * The server's own pass over a wrapper's report (ADR-038 §3), in the style of
 * normalizeAgentStates: the wrapper applies the same rules, and this applies
 * them again because a seat running as its owner can post anything. A report
 * that is malformed anywhere, or whose `repo` isn't a bare `host/owner/name`,
 * is dropped whole (null). A path that is unsafe or names an excluded file is
 * dropped alone; a path over the length cap, or past the 100th, sets
 * `pathsTruncated`.
 */
export const normalizeWorkReport = (raw: unknown): WorkReport | null => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const report = raw as Record<string, unknown>;
  if (Object.keys(report).some((key) => !REPORT_FIELDS.includes(key))) return null;
  const { repo, branch, headSha, paths, pathsTruncated, untrackedCount } = report;
  if (repo !== null && !(typeof repo === 'string' && repo.length <= MAX_PATH_CHARS && REPO.test(repo)
    && !repo.split('/').some((segment) => DOTS_ONLY.test(segment)))) return null;
  if (branch !== null && !(plainText(branch, MAX_PATH_CHARS) && !NOT_IN_A_REF.test(branch))) return null;
  if (headSha !== null && !(typeof headSha === 'string' && HEAD_SHA.test(headSha))) return null;
  if (!Array.isArray(paths) || typeof pathsTruncated !== 'boolean') return null;
  if (typeof untrackedCount !== 'number' || !Number.isSafeInteger(untrackedCount) || untrackedCount < 0) return null;
  let truncated = pathsTruncated;
  const kept = new Set<string>();
  paths.forEach((path) => {
    if (typeof path !== 'string' || !plainText(path, Number.MAX_SAFE_INTEGER) || !storablePath(path)) return;
    if (path.length > MAX_PATH_CHARS) truncated = true;
    else kept.add(path);
  });
  const sorted = Array.from(kept).sort();
  if (sorted.length > MAX_WORK_PATHS) truncated = true;
  return {
    repo: repo as string | null,
    branch: branch as string | null,
    headSha: headSha as string | null,
    paths: sorted.slice(0, MAX_WORK_PATHS),
    pathsTruncated: truncated,
    untrackedCount,
  };
};

type ConsentRow = { mode?: string; setBy?: unknown; grantId?: unknown; setAt?: unknown };

/**
 * The consent this agent's owner set for this pod, when a report for it may
 * land: the agent is installed (active) there, the mode is on, and the pod
 * carries work. Null means refuse (ADR-038 §4). `grantId` names this consent:
 * it changes with every change of mode, so a report compares it before and
 * after its write.
 */
export const workSharingForReport = async (
  agentName: unknown, instanceId: unknown, podId: unknown,
): Promise<{ mode: 'branch' | 'files'; grantId: string | null; revision: number; installationId: string } | null> => {
  // Only plain strings reach the queries. The route checks these as well, but
  // an operator object here would turn a lookup into a match-anything query.
  if (typeof agentName !== 'string' || !agentName || typeof instanceId !== 'string' || !instanceId
    || typeof podId !== 'string' || !mongoose.isValidObjectId(podId)) return null;
  const name = String(agentName).toLowerCase();
  const instance = String(instanceId);
  const podKey = String(podId);
  const [installation, pod] = await Promise.all([
    AgentInstallation.findOne({
      agentName: name, podId: podKey, status: 'active',
      ...(instance === 'default' ? { instanceId: { $in: ['default', null] } } : { instanceId: instance }),
    }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST).select('workSharing workSharingRevision')
      .lean() as Promise<{ _id: unknown; workSharing?: ConsentRow; workSharingRevision?: number } | null>,
    Pod.findById(podKey).select('type publicRead communityListed joinPolicy members').lean(),
  ]);
  if (!installation || !consentStands(installation.workSharing, pod as never)) return null;
  if (!(await giverOwnsAgent(name, instance, installation.workSharing))) return null;
  const { grantId } = installation.workSharing!;
  return {
    mode: installation.workSharing!.mode as 'branch' | 'files',
    grantId: grantId ? String(grantId) : null,
    // Read in the same document as the consent, so it is that consent's.
    revision: Number(installation.workSharingRevision) || 0,
    installationId: String(installation._id),
  };
};

type IdentityRow = { _id?: unknown; agentName?: unknown; instanceId?: unknown; podId?: unknown };
type DecidingRow = { _id: unknown; agentName: string; instanceId?: string; podId: unknown; workSharing?: ConsentRow };

// One agent in one pod: its name, its instance (a missing one is `default`),
// and the pod.
const decidingKey = (row: IdentityRow, podId: unknown = row.podId): string => (
  `${seatEnvironmentKey(row.agentName, row.instanceId)}\0${String(podId)}`
);

/**
 * The oldest active row for each of these agents in each of these pods, by
 * decidingKey. Its consent is the agent's in that pod (OLDEST_FIRST): the
 * owner's list and save, the report gate, the mode list the daemon reads and
 * the pod's read of work records all follow it, so a mode left on a newer
 * duplicate never counts.
 */
const decidingRows = async (rows: IdentityRow[], podIds: unknown[]): Promise<Map<string, DecidingRow>> => {
  const decides = new Map<string, DecidingRow>();
  if (!rows.length || !podIds.length) return decides;
  (await AgentInstallation.find({
    agentName: { $in: [...new Set(rows.map(({ agentName }) => String(agentName || '')))] },
    podId: { $in: podIds },
    status: 'active',
  }).collation(IDENTITY_COLLATION).sort(OLDEST_FIRST).select('agentName instanceId podId workSharing')
    .lean() as DecidingRow[])
    .forEach((row) => { if (!decides.has(decidingKey(row))) decides.set(decidingKey(row), row); });
  return decides;
};

type ShownRecord = Record<string, unknown> & { repo: string | null; paths?: string[] };
type WorkCandidate = {
  installation: {
    _id?: unknown; agentName?: string; instanceId?: string; installedBy?: unknown;
    workSharing?: { mode?: string; setBy?: unknown; grantId?: unknown };
  };
  row: Record<string, unknown>;
  bot: { _id?: unknown; botMetadata?: { machineId?: string } } | null | undefined;
};

/**
 * Adds `work` to each `agent-states` row that may show it (ADR-038 §4 read),
 * and the collision hint (§5) between the rows that do. A record shows only
 * when the caller is a listed member who is a person (no admin path, no
 * agent-DM fan-out, and no agent: agent reads are deferred to ADR-028 D12, and
 * an agent row can hold a user token), the pod carries work, the mode is on
 * now, the record is for this pod, written under the consent that stands now
 * (its grant), under 20 minutes old, and from the computer the agent is bound
 * to. A record from an earlier grant never shows, whatever the mode change's
 * own cleanup did: a mode that went off and came back, or an uninstall and a
 * reinstall, starts with nothing. Under `branch` now, paths are dropped before
 * overlap is computed as well.
 *
 * The consent is read again after the records: a change that lands between
 * the caller's installation read and the record read may not have cleaned up
 * yet, so a record shows only when the consent it was written under is still
 * the one standing at the second read.
 *
 * The second read takes the consent of the row that decides the agent's
 * consent in the pod: its oldest active row (decidingRows), not the row the
 * caller listed. A newer duplicate's grant shows nothing, as the owner's list
 * shows that duplicate's mode as not in force.
 */
export const attachWorkRecords = async ({ pod, podId, callerId, candidates }: {
  pod: PodPrivacy & { members?: unknown[] };
  podId: unknown;
  callerId: string;
  candidates: WorkCandidate[];
}): Promise<void> => {
  if (!podCarriesWork(pod) || !(pod.members || []).some((member) => String(member) === callerId)) return;
  if (!mongoose.Types.ObjectId.isValid(String(podId))) return;
  const consenting = candidates.filter(({ installation, bot }) => (
    consentStands(installation.workSharing, pod) && bot?._id
  ));
  if (!consenting.length) return;
  const caller = await User.findById(callerId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!caller || caller.isBot) return;
  const memo = new Map<string, Promise<boolean>>();
  const owned = await Promise.all(consenting.map(({ installation }) => (
    giverOwnsAgent(installation.agentName, installation.instanceId, installation.workSharing, memo)
  )));
  const sharing = consenting.filter((_candidate, index) => owned[index]);
  if (!sharing.length) return;
  const observations = await AgentRuntimeObservation.find({ agentUserId: { $in: sharing.map(({ bot }) => bot!._id) } })
    .select('agentUserId machineId work').lean() as Array<{ agentUserId: unknown; machineId?: string; work?: any }>;
  const byAgent = new Map(observations.map((observation) => [String(observation.agentUserId), observation]));
  const decidesNow = await decidingRows(sharing.map(({ installation }) => installation), [String(podId)]);
  // Read again after the reads above, since any of these can change while
  // they run: the viewer or the giver can leave, the pod can open up, and
  // someone else can install the agent (which pauses its consent).
  const finalMemo = new Map<string, Promise<boolean>>();
  const [podNow, ownedNow] = await Promise.all([
    Pod.findById(new mongoose.Types.ObjectId(String(podId)))
      .select('type publicRead communityListed joinPolicy members')
      .lean() as Promise<(PodPrivacy & { members?: unknown[] }) | null>,
    Promise.all(sharing.map(({ installation }) => (
      giverOwnsAgent(installation.agentName, installation.instanceId, installation.workSharing, finalMemo)
    ))),
  ]);
  if (!podNow || !podCarriesWork(podNow) || !(podNow.members || []).some((member) => memberIdOf(member) === callerId)) {
    return;
  }
  const now = Date.now();
  const shown: Array<WorkCandidate & { record: ShownRecord }> = [];
  sharing.forEach((candidate, index) => {
    if (!ownedNow[index]) return;
    const observation = byAgent.get(String(candidate.bot!._id));
    const work = observation?.work;
    if (!work || String(work.podId) !== String(podId)) return;
    // The grant names the mode and its giver, so the same grant at both reads
    // means the ownership check above still holds. The second read is the
    // consent of the row that decides now, so a grant on a newer duplicate,
    // or on a row an older one has overtaken since the first read, never
    // matches it.
    const standing = decidesNow.get(decidingKey(candidate.installation, podId))?.workSharing;
    const grantNow = standing?.grantId;
    if (!consentStands(standing, podNow) || !grantNow
      || String(grantNow) !== String(candidate.installation.workSharing?.grantId)) return;
    if (!work.grantId || String(work.grantId) !== String(grantNow)) return;
    const receivedAt = work.receivedAt ? new Date(work.receivedAt).getTime() : NaN;
    if (!Number.isFinite(receivedAt) || now - receivedAt > WORK_RECORD_TTL_MS) return;
    // The computer that sent this report, not the one that last reported
    // anything: after a move, the new computer's spawn or settled event
    // mustn't make the old computer's record show.
    if (!work.machineId || work.machineId !== candidate.bot!.botMetadata?.machineId) return;
    const files = standing!.mode === 'files' && Array.isArray(work.paths);
    shown.push({
      ...candidate,
      record: {
        repo: work.repo ?? null,
        branch: work.branch ?? null,
        headSha: work.headSha ?? null,
        ...(files ? { paths: [...work.paths], pathsTruncated: Boolean(work.pathsTruncated) } : {}),
        untrackedCount: Number(work.untrackedCount) || 0,
        receivedAt: work.receivedAt,
      },
    });
  });
  if (!shown.length) return;

  const ownerIds = shown.map(({ installation }) => (
    String(installation.workSharing?.setBy || installation.installedBy || '')
  ));
  const owners: Array<{ _id: unknown; username: string; displayName?: string }> = await User
    .find({ _id: { $in: ownerIds.filter(Boolean) } }).select('username displayName').lean();
  const ownerNames = new Map<string, string>(owners.map((owner) => (
    [String(owner._id), owner.displayName || owner.username]
  )));
  const identityOf = ({ installation }: WorkCandidate) => ({
    agentName: String(installation.agentName || '').toLowerCase(),
    instanceId: String(installation.instanceId || 'default'),
  });

  await Promise.all(shown.map(async (entry, index) => {
    const { agentName, instanceId } = identityOf(entry);
    // The sentence goes to whoever owns either agent (ADR-038 §5). A failed
    // read gives the quiet mark: no one is told something is theirs that isn't.
    const ownership = await ownsRuntimeIdentity(callerId, agentName, instanceId.toLowerCase())
      .catch(() => ({ owned: false }));
    const ownerName = ownerNames.get(ownerIds[index]) || null;
    const shared = new Set<string>();
    // Each peer carries the paths it shares with this agent (F712), so with
    // two or more peers the shell can say which one changed which path.
    // `overlap.paths` stays their union.
    const others: Array<{ agentName: string; instanceId: string; ownerName: string | null; paths: string[] }> = [];
    shown.forEach((other, otherIndex) => {
      if (otherIndex === index || !entry.record.repo || other.record.repo !== entry.record.repo) return;
      const theirs = new Set(other.record.paths || []);
      const common = (entry.record.paths || []).filter((path) => theirs.has(path));
      if (!common.length) return;
      common.forEach((path) => shared.add(path));
      // `common` keeps this record's order, which the normalizer sorted.
      others.push({ ...identityOf(other), ownerName: ownerNames.get(ownerIds[otherIndex]) || null, paths: common });
    });
    entry.row.work = {
      ...entry.record,
      ownerName,
      viewerOwns: ownership.owned === true,
      ...(others.length ? { overlap: { paths: Array.from(shared).sort(), with: others } } : {}),
    };
  }));
};

/**
 * What a daemon seat is told (via `/api/agent-binding/assigned`): for each of
 * the owner's agents, the pods it may report work for and at which mode.
 * Only on modes, in pods that carry work. An agent absent from the map runs
 * no git at all.
 */
export const projectWorkSharing = async (
  ownerUserId: unknown,
): Promise<Map<string, Record<string, 'branch' | 'files'>>> => {
  const installations = await AgentInstallation.find({
    installedBy: ownerUserId, status: 'active', 'workSharing.mode': { $in: SHARING_MODES },
  }).select('agentName instanceId podId workSharing').lean() as Array<{
    _id: unknown; agentName: string; instanceId?: string; podId: unknown;
    workSharing?: { mode?: string; setBy?: unknown };
  }>;
  const projected = new Map<string, Record<string, 'branch' | 'files'>>();
  if (!installations.length) return projected;
  // A report is held to the oldest active row for the agent in the pod
  // (workSharingForReport), so a mode left on a newer duplicate is not passed
  // on: the daemon would run git for a pod whose owner sees it off.
  const decides = await decidingRows(installations, installations.map(({ podId }) => podId));
  const deciding = installations.filter((row) => String(decides.get(decidingKey(row))?._id) === String(row._id));
  if (!deciding.length) return projected;
  const pods = await Pod.find({ _id: { $in: deciding.map(({ podId }) => podId) } })
    .select('type publicRead communityListed joinPolicy members').lean();
  const podById = new Map(pods.map((pod: { _id: unknown }) => [String(pod._id), pod]));
  const standing = deciding.filter(({ podId, workSharing }) => (
    consentStands(workSharing, podById.get(String(podId)) as never)
  ));
  const memo = new Map<string, Promise<boolean>>();
  const owned = await Promise.all(standing.map(({ agentName, instanceId, workSharing }) => (
    giverOwnsAgent(agentName, instanceId, workSharing, memo)
  )));
  standing.forEach(({ agentName, instanceId, podId, workSharing }, index) => {
    if (!owned[index]) return;
    const key = seatEnvironmentKey(agentName, instanceId);
    projected.set(key, { ...(projected.get(key) || {}), [String(podId)]: workSharing!.mode as 'branch' | 'files' });
  });
  return projected;
};
