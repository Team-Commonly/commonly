/**
 * F781: whose turns a person's ask spends, for a pod member who didn't install
 * the agent. A teammate can @ someone else's agent on their first message, and
 * "who eats the usage?" is the question they can't answer on their own.
 *
 * - `owner-turns`: a hosted or native agent. A guest's ask spends the
 *   installer's daily turns. On the native engine its runs are stamped with the
 *   installer (`AgentRun.userId = installedBy`), and both the install's daily
 *   cap and the per-person ceiling count them there (nativeRuntimeService). A
 *   hosted agent on the Durable Object engine counts against the hosted turn
 *   meter, at the installer's plan (agentsRuntime's events read).
 * - `own-setup`: an agent its owner runs (Bring your own, a polling seat or a
 *   push webhook). We don't know whether that's a computer, a server or an API
 *   key, so the line names only the owner's own setup.
 * - Anything else gets no line.
 *
 * The owner is named with the label the inspector shows (`displayName`, else
 * `username`), and nothing else about them goes out: no id, no email. No
 * count of the owner's remaining turns ever goes to someone else.
 *
 * Each row is classified by the runtime routing runs it on: a row a mention
 * pulled in is written with no runtime and routes like the identity's newest
 * row that has one (AgentEventService.resolveEffectiveInstallation).
 *
 * An own-setup agent that put itself in a pod stores its own User as the
 * installer (the runtime self-install). Its owner is then the person recorded
 * on its bot row, else the people who installed it elsewhere; that person
 * gets no line on their own agent. `owner-turns` keeps the installer, who is
 * the one its runs are stamped with.
 *
 * `approvesFirst` mirrors F371's own rule (runRequestService.approverFor), with
 * the viewer as the asker: when it holds, the ask becomes a card for the
 * owner rather than a turn. A failed owner read reads as "approves first"
 * whenever the setting is on, the way the mention path refuses then.
 */
import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import { classifyRuntime } from './agentStateService';
import { approverFor, joinedByMention, UNOWNED } from './runRequestService';
import AgentEventService from './agentEventService';

export type AskCostKind = 'owner-turns' | 'own-setup';

export interface AskCost {
  kind: AskCostKind;
  /**
   * The installer, whose turns a run spends, as the inspector labels them.
   * Absent when unreadable or not a person.
   */
  owner?: string;
  /**
   * false when the installer isn't the agent's owner: a mention pulled the
   * agent in, so `installedBy` names whoever mentioned it. On an in-process
   * run their turns are the ones spent, and `owner` names them; anywhere else
   * `owner` is left off, since neither their turns nor their setup is used.
   */
  ownsAgent?: false;
  /** The viewer's ask waits for the owner's approval (F371). */
  approvesFirst?: true;
  /** Who approves, as the inspector labels them; absent when unreadable. */
  approver?: string;
}

type InstallationLike = {
  installedBy?: unknown;
  config?: { runtime?: Record<string, unknown> } & Record<string, unknown>;
} & Record<string, unknown>;

/** Pod types where a viewer never asks someone else's agent (ADR-001 §3.10). */
const NO_GUEST_POD_TYPES = new Set(['agent-room', 'agent-dm', 'agent-admin']);

export const askCostKind = (installation: InstallationLike): AskCostKind | null => {
  const runtimeType = String(installation.config?.runtime?.runtimeType || '').toLowerCase();
  const { isNative, isPushWebhook, isByo } = classifyRuntime(installation as never);
  if (runtimeType === 'hosted' || isNative) return 'owner-turns';
  if (isPushWebhook || isByo) return 'own-setup';
  return null;
};

const isId = (id: string): boolean => /^[a-f\d]{24}$/i.test(id);

const declaresRuntime = (installation: InstallationLike): boolean => (
  Boolean(String(installation.config?.runtime?.runtimeType || '').trim())
);

/**
 * Each row with the config routing runs it on. A row with no runtime of its
 * own takes the one routing resolves for it; a failed or empty read leaves
 * the row as stored, so it gets no line rather than a guessed one.
 */
const asRouted = async (
  installations: InstallationLike[],
  podId: string,
  needed: boolean[],
): Promise<InstallationLike[]> => (
  Promise.all(installations.map(async (installation, index) => {
    if (!needed[index] || declaresRuntime(installation)) return installation;
    try {
      const routed = await AgentEventService.resolveEffectiveInstallation(
        String(installation.agentName || ''),
        String(installation.instanceId || 'default'),
        podId,
      ) as InstallationLike | null;
      return routed?.config ? { ...installation, config: routed.config } : installation;
    } catch (error) {
      console.warn('[ask-cost] reading the runtime a row routes to failed; no line for it:', (error as Error).message);
      return installation;
    }
  }))
);

/**
 * For each own-setup row whose installer is a bot (the agent installed itself),
 * the people who own the agent, by index: the owner recorded on the bot, else
 * the people who installed it elsewhere, leaving out rows a mention pulled in.
 * A failed read names no one.
 */
const selfInstalledOwners = async (
  installations: InstallationLike[],
  kinds: Array<AskCostKind | null>,
): Promise<Map<number, string[]>> => {
  const owners = new Map<number, string[]>();
  // A row a mention pulled in stores whoever mentioned the agent (an agent
  // can mention one) as its installer, so it never reads as self-installed.
  const candidates = installations
    .map((installation, index) => ({ installation, index }))
    .filter(({ installation, index }) => kinds[index] === 'own-setup' && !joinedByMention(installation as never));
  const installerIds = Array.from(new Set(candidates
    .map(({ installation }) => String(installation.installedBy || '')).filter(isId)));
  if (!installerIds.length) return owners;
  const bots = await User.find({ _id: { $in: installerIds }, isBot: true })
    .select('botMetadata.ownerUserId').lean() as unknown as Array<{ _id: unknown; botMetadata?: { ownerUserId?: unknown } }>;
  const recordedOwner = new Map(bots.map((bot) => [String(bot._id), String(bot.botMetadata?.ownerUserId || '')]));
  await Promise.all(candidates.map(async ({ installation, index }) => {
    const installer = String(installation.installedBy || '');
    if (!recordedOwner.has(installer)) return;
    const recorded = recordedOwner.get(installer) || '';
    if (isId(recorded)) {
      owners.set(index, [recorded]);
      return;
    }
    const rows = await AgentInstallation.find({
      agentName: installation.agentName as string,
      instanceId: installation.instanceId || 'default',
      status: 'active',
    }).select('installedBy config').lean() as unknown as Array<{ installedBy?: unknown; config?: unknown }>;
    // A row a mention pulled in names whoever mentioned the agent, not its
    // owner (ownerOfInstall skips those rows too).
    const ids = Array.from(new Set(rows.filter((row) => !joinedByMention(row as never))
      .map((row) => String(row.installedBy || ''))
      .filter((id) => isId(id) && id !== installer)));
    const people = ids.length
      ? await User.find({ _id: { $in: ids }, isBot: { $ne: true } }).select('_id').lean() as unknown as Array<{ _id: unknown }>
      : [];
    owners.set(index, people.map((person) => String(person._id)));
  }));
  return owners;
};

const labelsFor = async (ids: string[]): Promise<Map<string, string>> => {
  const valid = Array.from(new Set(ids.filter(isId)));
  if (!valid.length) return new Map();
  const people = await User.find({ _id: { $in: valid } }).select('username displayName isBot').lean() as unknown as
    Array<{ _id: unknown; username?: string; displayName?: string; isBot?: boolean }>;
  // Some install paths store the bot itself as the installer: never name an
  // agent as the person whose turns it spends.
  return new Map(people.filter((person) => person.isBot !== true).map((person) => [
    String(person._id), (person.displayName || '').trim() || person.username || '',
  ]));
};

/**
 * Adds `askCost` to each `agent-states` row the caller didn't install, for a
 * person listed in a shared pod. Rows are changed in place; a failure leaves
 * them without it.
 */
export const attachAskCost = async ({ pod, callerId, installations, rows }: {
  pod: { _id?: unknown; type?: string; members?: unknown[] };
  callerId: string;
  installations: InstallationLike[];
  rows: Array<Record<string, unknown> & { isOwner?: boolean }>;
}): Promise<void> => {
  if (!callerId || NO_GUEST_POD_TYPES.has(String(pod.type || ''))) return;
  if (!(pod.members || []).some((member) => String((member as { _id?: unknown })?._id || member) === callerId)) return;
  const needed = installations.map((_inst, index) => !rows[index]?.isOwner);
  if (!needed.some(Boolean)) return;
  const routed = await asRouted(installations, String(pod._id || ''), needed);
  const kinds = routed.map((inst, index) => (needed[index] ? askCostKind(inst) : null));
  if (!kinds.some(Boolean)) return;
  const caller = await User.findById(callerId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!caller || caller.isBot) return;

  const selfOwners = await selfInstalledOwners(installations, kinds).catch((error: Error) => {
    console.warn('[ask-cost] reading a self-installed agent\'s owner failed; naming no one:', error.message);
    return new Map<number, string[]>();
  });
  // The person whose own agent this is gets no line on it.
  selfOwners.forEach((ids, index) => { if (ids.includes(callerId)) kinds[index] = null; });
  if (!kinds.some(Boolean)) return;
  // A row a mention pulled in names whoever mentioned the agent. Their turns
  // are the ones spent only where a run is stamped with this row: in-process
  // (native, or hosted on the native engine in effect). On the Durable Object
  // engine the meter belongs to the install the agent's key authenticates as
  // (agentsRuntime's events read), and an own-setup agent runs on its owner's
  // setup, so neither names the mentioner.
  const namesInstaller = (index: number): boolean => !joinedByMention(installations[index] as never)
    || (kinds[index] === 'owner-turns' && AgentEventService.runsInProcess(routed[index] as never));
  const ownerIdOf = (installation: InstallationLike, index: number): string => {
    if (!namesInstaller(index)) return '';
    const owners = selfOwners.get(index);
    if (owners) return owners.length === 1 ? owners[0] : '';
    return String(installation.installedBy || '');
  };

  const approvers = await Promise.all(installations.map(async (inst, index) => {
    // approverFor answers null when the owner doesn't ask first.
    if (!kinds[index]) return null;
    try {
      return await approverFor(inst as never, { isBot: false } as never, callerId);
    } catch (error) {
      console.warn('[ask-cost] owner read failed; telling the asker it waits for the owner:', (error as Error).message);
      return UNOWNED;
    }
  }));
  const labels = await labelsFor([
    ...installations.map((inst, index) => ownerIdOf(inst, index)),
    ...approvers.filter((id): id is string => Boolean(id) && id !== UNOWNED),
  ]);

  installations.forEach((inst, index) => {
    const kind = kinds[index];
    if (!kind) return;
    const cost: AskCost = { kind };
    const owner = labels.get(ownerIdOf(inst, index));
    if (owner) cost.owner = owner;
    if (joinedByMention(inst as never)) cost.ownsAgent = false;
    const approver = approvers[index];
    if (approver) {
      cost.approvesFirst = true;
      const approverLabel = approver !== UNOWNED ? labels.get(approver) : undefined;
      if (approverLabel) cost.approver = approverLabel;
    }
    rows[index].askCost = cost;
  });
};
