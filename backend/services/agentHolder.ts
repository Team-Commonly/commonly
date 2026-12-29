/**
 * Whose agent a name already is. Identity, memory and keys sit on one account
 * per (agentName, instanceId), so an agent a person runs has one holder, and
 * anyone else gets an agent of their own under another name.
 *
 * The install that makes such an agent writes its installer on the account
 * (`botMetadata.ownerUserId`), because install rows go away with their pod. An
 * account from before that is read off its rows, then off the installer ledger,
 * which outlives them. Never off whether a key exists: a key can be made a
 * moment after this asks. A row a mention wrote, a DM's row, or one the agent
 * wrote for itself holds nothing. Not covered: built-in agents, which everyone
 * shares by design, and several people's installs that all run in this process,
 * which take no key.
 */
import { Types } from 'mongoose';
import AgentCredential from '../models/AgentCredential';
import { AgentInstallation, AgentRegistry } from '../models/AgentRegistry';
import Pod from '../models/Pod';
import User from '../models/User';
import { installersOf } from '../repositories/agentInstallerRepository';
import AgentIdentityService, { DM_POD_TYPES_GUARD } from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { reservedAgentNameRefusal } from './agentNameReservation';
import { identityNames, resolveAgentType } from './agentNames';
import { configRunsInProcess } from './hostedEngine';
import { goneInstallers } from './runtimeIdentityOwnership';

type Row = {
  podId?: unknown; installedBy?: unknown; status?: string; instanceId?: unknown;
  config?: { autoJoinSource?: unknown; autonomy?: { autoJoinSource?: unknown } } | null;
};
type Account = {
  _id: Types.ObjectId; agentRuntimeTokens?: unknown[];
  botMetadata?: { ownerUserId?: unknown; instanceId?: unknown } | null;
};
type Entry = { _id?: unknown; publisher?: { userId?: unknown } | null };

const ROW_FIELDS = 'podId installedBy status instanceId config';

/** The rows that name a holder: not a mention's, not a DM's, and not one the agent wrote (`accountIds`). */
const holdingRows = async (rows: Row[], accountIds: Set<string>): Promise<Row[]> => {
  const candidates = rows.filter((row) => row.installedBy && !row.config?.autoJoinSource
    && !row.config?.autonomy?.autoJoinSource && !accountIds.has(String(row.installedBy)));
  if (!candidates.length) return [];
  const dms = await Pod.find({
    _id: { $in: candidates.map((row) => row.podId as Types.ObjectId) }, type: { $in: [...DM_POD_TYPES_GUARD] as never[] },
  }).select('_id').lean();
  const inDm = new Set(dms.map((pod: { _id: unknown }) => String(pod._id)));
  return candidates.filter((row) => !inDm.has(String(row.podId)));
};

const madeBefore = (account: Account, entry: Entry): boolean => {
  const entryId = entry._id instanceof Types.ObjectId ? entry._id : null;
  return !entryId || account._id.getTimestamp() < entryId.getTimestamp();
};

export type AgentHolding = {
  /** Someone else has it: the install is refused. */
  held: boolean;
  /** Nobody else has it and nobody is on record, so this install's person goes on the account. */
  unclaimed: boolean;
};
const HELD: AgentHolding = { held: true, unclaimed: false };
const OPEN: AgentHolding = { held: false, unclaimed: false };
const UNCLAIMED: AgentHolding = { held: false, unclaimed: true };

const readIdentity = async (agentName: string, instanceId: string) => {
  const account = await User.findOne({
    username: AgentIdentityService.buildAgentUsername(resolveAgentType(agentName), instanceId), isBot: true,
  }).select('botMetadata.ownerUserId agentRuntimeTokens').lean() as unknown as Account | null;
  const all = await AgentInstallation.find(
    installationIdentityFilterForNames(identityNames(agentName), instanceId),
  ).collation(IDENTITY_COLLATION).select(ROW_FIELDS).lean() as unknown as Row[];
  return { account, all, rows: await holdingRows(all, new Set(account ? [String(account._id)] : [])) };
};

const live = (row: Row) => row.status !== 'uninstalled';

/** Whether it ever had a key, so ran somewhere of its own. Ended keys stay on record. */
const everHadKey = async (account: Account): Promise<boolean> => Boolean(account.agentRuntimeTokens?.length)
  || Boolean(await AgentCredential.exists({ agentUserId: account._id }));

/**
 * Whose agent an install by this person would land on. `runsInProcess` is what
 * the server resolved for this install, never what the request says about
 * itself; `sharedByDesign` is an entry whose own manifest runs in process.
 * Someone who has it installed already is not refused, unless they are moving an
 * agent several people share in this process onto a runtime of their own.
 */
export const agentHolding = async (input: {
  agentName: string; instanceId: string; userId: unknown; entry: Entry; runsInProcess: boolean; sharedByDesign: boolean;
}): Promise<AgentHolding> => {
  const {
    agentName, instanceId, userId, entry, runsInProcess, sharedByDesign,
  } = input;
  const isCaller = (id: unknown) => String(id) === String(userId);
  const { account, all, rows } = await readIdentity(agentName, instanceId);
  const mine = rows.filter((row) => isCaller(row.installedBy));
  const others = rows.filter((row) => !isCaller(row.installedBy) && !(runsInProcess && configRunsInProcess(row.config)));
  const owner = account?.botMetadata?.ownerUserId;

  if (mine.some((row) => live(row) && (runsInProcess || !others.length || !configRunsInProcess(row.config)))) {
    return owner || others.length ? OPEN : UNCLAIMED;
  }
  const ranItThemselves = mine.some((row) => runsInProcess || !configRunsInProcess(row.config));
  // An owner on record can always come back, and nobody else takes their place.
  // Once their account is gone, someone who ran it beside them still can.
  if (owner) {
    if (isCaller(owner)) return OPEN;
    return ranItThemselves && (await goneInstallers([owner])).has(String(owner)) ? OPEN : HELD;
  }
  // So can someone who ran it beside others: coming back gives them no key.
  if (others.length) return ranItThemselves ? OPEN : HELD;
  if (ranItThemselves || !account || (runsInProcess && sharedByDesign)) return UNCLAIMED;
  // One that only ever ran in this process is shared, so it has nobody to ask.
  if (runsInProcess && (rows.length || (!madeBefore(account, entry) && !await everHadKey(account)))) return UNCLAIMED;

  // No row is left to say. The ledger still names whoever installed it. A name
  // that is there only for a row that holds nothing doesn't count, as long as
  // the rows account for every pod the ledger saw it in, and it saw them all.
  const ledger = await installersOf(identityNames(agentName), instanceId);
  const rowPods = new Set(all.map((row) => String(row.podId)));
  // An account older than the ledger may have had an installer, or a pod, it never saw.
  const ledgerSawItAll = !ledger || Boolean(ledger.since && account._id.getTimestamp() >= ledger.since);
  const nonHolders = new Set(ledgerSawItAll && (ledger?.pods || []).every((pod) => rowPods.has(pod))
    ? all.filter((row) => !mine.includes(row)).map((row) => String(row.installedBy)) : []);
  const installers = (ledger?.installers || []).filter((id) => id !== String(account._id) && !nonHolders.has(id));
  if (installers.some((id) => !isCaller(id))) return HELD;
  if (installers.length && ledgerSawItAll) return UNCLAIMED;
  // One that was here before the name was published belongs to whoever ran it
  // then, not to the publisher.
  if (madeBefore(account, entry)) return HELD;
  if (installers.length || mine.length || isCaller(entry.publisher?.userId)) return UNCLAIMED;
  return ledgerSawItAll ? UNCLAIMED : HELD;
};

/**
 * Whether someone other than this person has the agent now: its owner on
 * record, or anyone with an install that holds it. Someone whose account is
 * gone has nothing.
 */
export const agentIsSomeoneElses = async (agentName: string, instanceId: string, userId: unknown): Promise<boolean> => {
  const { account, rows } = await readIdentity(agentName, instanceId);
  const others = [account?.botMetadata?.ownerUserId, ...rows.filter(live).map((row) => row.installedBy)]
    .filter((id) => id && String(id) !== String(userId)).map(String);
  const gone = await goneInstallers(others);
  return others.some((id) => !gone.has(id));
};

const accountsNamed = (name: string): Promise<Account[]> => User.find({
  isBot: true,
  $or: [{ 'botMetadata.agentName': name }, { username: AgentIdentityService.buildAgentUsername(name, 'default') }],
}).select('botMetadata.ownerUserId botMetadata.instanceId').lean() as unknown as Promise<Account[]>;

/** Whether an agent under this name is on record as somebody else's. */
export const agentNameOwnedByAnother = async (agentName: string, userId: unknown): Promise<boolean> => (
  (await accountsNamed(resolveAgentType(agentName))).some((account) => account.botMetadata?.ownerUserId
    && String(account.botMetadata.ownerUserId) !== String(userId))
);

/**
 * Whether publishing this name would claim somebody else's agent. A publisher
 * is on record as the owner of every instance under the name, so all count,
 * and an account with no owner is theirs only if they installed that instance.
 */
export const agentNameHeldByAnother = async (agentName: string, userId: unknown): Promise<boolean> => {
  const isCaller = (id: unknown) => String(id) === String(userId);
  const instanceOf = (id: unknown) => String(id || 'default').toLowerCase();
  const accounts = await accountsNamed(resolveAgentType(agentName));
  const rows = await holdingRows(await AgentInstallation.find({ agentName: { $in: identityNames(agentName) } })
    .select(ROW_FIELDS).lean() as unknown as Row[], new Set(accounts.map((account) => String(account._id))));
  if (rows.some((row) => !isCaller(row.installedBy))) return true;
  const installed = new Set(rows.map((row) => instanceOf(row.instanceId)));
  return accounts.some((account) => (account.botMetadata?.ownerUserId
    ? !isCaller(account.botMetadata.ownerUserId) : !installed.has(instanceOf(account.botMetadata?.instanceId))));
};

const isFree = async (name: string): Promise<boolean> => !(await reservedAgentNameRefusal(name))
  && !(await AgentRegistry.exists({ agentName: name }))
  && !(await AgentInstallation.exists({ agentName: name }))
  && !(await User.exists({ username: AgentIdentityService.buildAgentUsername(name, 'default') }));

/** The refusal, with a name that is free. It never says who holds the other one. */
export const agentHeldRefusal = async (agentName: string, username: unknown): Promise<{
  code: 'agent_name_taken'; error: string; suggestedName?: string;
}> => {
  const slug = (value: unknown) => String(value || '').toLowerCase().replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  // The account name is cut at 40, so a longer one could land on another agent's.
  const base = `${slug(username).slice(0, 14) || 'my'}-${slug(agentName)}`.slice(0, 36).replace(/-$/, '');
  const candidates = [base, `${base}-2`, `${base}-3`, `${base}-4`, `${base}-5`];
  let suggestedName: string | undefined;
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await isFree(candidate)) { suggestedName = candidate; break; }
  }
  const example = suggestedName ? `, for example "${suggestedName}"` : '';
  return {
    code: 'agent_name_taken',
    error: `The agent "${agentName}" is already in use by someone else. To add your own, give it a different name${example}.`,
    ...(suggestedName ? { suggestedName } : {}),
  };
};
