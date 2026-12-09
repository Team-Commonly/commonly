/**
 * F781: whose turns a person's ask spends, for a pod member who didn't install
 * the agent. A teammate can @ someone else's agent on their first message, and
 * "who eats the usage?" is the question they can't answer on their own.
 *
 * - `owner-turns`: a hosted or native agent. Its runs are stamped with the
 *   installer (`AgentRun.userId = installedBy`), and both the install's daily
 *   cap and the per-person ceiling count them there, so a guest's ask spends
 *   the installer's daily turns (nativeRuntimeService).
 * - `own-setup`: an agent its owner runs (Bring your own, a polling seat or a
 *   push webhook). We don't know whether that's a computer, a server or an API
 *   key, so the line names only the owner's own setup.
 * - Anything else gets no line.
 *
 * The owner is named with the label the inspector shows (`displayName`, else
 * `username`), and nothing else about them goes out: no id, no email. No
 * count of the owner's remaining turns ever goes to someone else.
 *
 * `approvesFirst` mirrors F371's own rule (runRequestService.approverFor), with
 * the viewer as the asker: when it holds, the ask becomes a card for the
 * owner rather than a turn. A failed owner read reads as "approves first"
 * whenever the setting is on, the way the mention path refuses then.
 */
import User from '../models/User';
import { classifyRuntime } from './agentStateService';
import { approverFor, joinedByMention, UNOWNED } from './runRequestService';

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
   * agent in, so `installedBy` names whoever mentioned it. Their turns are
   * still the ones spent, but the agent isn't theirs.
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

const labelsFor = async (ids: string[]): Promise<Map<string, string>> => {
  const valid = Array.from(new Set(ids.filter((id) => /^[a-f\d]{24}$/i.test(id))));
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
  pod: { type?: string; members?: unknown[] };
  callerId: string;
  installations: InstallationLike[];
  rows: Array<Record<string, unknown> & { isOwner?: boolean }>;
}): Promise<void> => {
  if (!callerId || NO_GUEST_POD_TYPES.has(String(pod.type || ''))) return;
  if (!(pod.members || []).some((member) => String((member as { _id?: unknown })?._id || member) === callerId)) return;
  const kinds = installations.map((inst, index) => (rows[index]?.isOwner ? null : askCostKind(inst)));
  if (!kinds.some(Boolean)) return;
  const caller = await User.findById(callerId).select('isBot').lean() as { isBot?: boolean } | null;
  if (!caller || caller.isBot) return;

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
    ...installations.map((inst) => String(inst.installedBy || '')),
    ...approvers.filter((id): id is string => Boolean(id) && id !== UNOWNED),
  ]);

  installations.forEach((inst, index) => {
    const kind = kinds[index];
    if (!kind) return;
    const cost: AskCost = { kind };
    const owner = labels.get(String(inst.installedBy || ''));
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
