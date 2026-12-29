/**
 * Whose agent a name already is. Identity, memory and keys sit on one account
 * per (agentName, instanceId), so an agent a person runs has one holder, and
 * anyone else gets an agent of their own under another name.
 *
 * The install that makes such an agent writes its installer on the account
 * (`botMetadata.ownerUserId`), because install rows go away with their pod. An
 * account from before that is read off its rows, then off the installer ledger,
 * which outlives them. A key never makes someone its holder, but while one a
 * person made still works, nobody else goes on record (othersKeyWorks). A row a
 * mention wrote, a DM's row, or one the agent wrote for itself holds nothing.
 * Not covered: the platform's own agents and first-party apps, which everyone
 * shares by design, and several people's installs that all run in this process,
 * which take no key.
 *
 * A built-in name a person runs (agentNames, isPersonRunBuiltIn) is covered, and
 * goes one step further: once two people have had a copy, whoever is left is not
 * its owner, since it may keep what the other told it.
 */
import { Types } from 'mongoose';
import AgentCredential from '../models/AgentCredential';
import { AgentInstallation, AgentRegistry } from '../models/AgentRegistry';
import Pod from '../models/Pod';
import User from '../models/User';
import { installersOf } from '../repositories/agentInstallerRepository';
import AgentIdentityService, { buildAgentEmail, DM_POD_TYPES_GUARD, isAgentOwnedRow } from './agentIdentityService';
import { IDENTITY_COLLATION, installationIdentityFilterForNames } from './agentInstallationIdentity';
import { reservedAgentNameRefusal } from './agentNameReservation';
import { identityNames, isPersonRunBuiltIn, resolveAgentType } from './agentNames';
import { configRunsInProcess } from './hostedEngine';
import { goneInstallers } from './runtimeIdentityOwnership';

type Row = {
  podId?: unknown; installedBy?: unknown; status?: string; instanceId?: unknown;
  runtimeTokens?: unknown[];
  config?: { autoJoinSource?: unknown; autonomy?: { autoJoinSource?: unknown } } | null;
};
type Account = {
  _id: Types.ObjectId; agentRuntimeTokens?: unknown[]; isBot?: boolean; email?: string | null; botType?: string | null;
  botMetadata?: { ownerUserId?: unknown; instanceId?: unknown; agentName?: string | null } | null;
};
type HeldKey = { tokenHash?: string; expiresAt?: Date | null };
type Entry = { _id?: unknown; publisher?: { userId?: unknown } | null };

const ROW_FIELDS = 'podId installedBy status instanceId config runtimeTokens';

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
  /** This install's person is on record as its owner already. */
  onRecord?: boolean;
};
const HELD: AgentHolding = { held: true, unclaimed: false };
const OPEN: AgentHolding = { held: false, unclaimed: false };
const UNCLAIMED: AgentHolding = { held: false, unclaimed: true };
const ON_RECORD: AgentHolding = { ...OPEN, onRecord: true };

const ACCOUNT_FIELDS = 'isBot email botType botMetadata.agentName botMetadata.instanceId botMetadata.ownerUserId';

/** Also an account from before agents were marked `isBot`, which the next install takes up. Never a person's. */
const isAgents = (account: Account, type: string, instanceId: string): boolean => Boolean(account.isBot)
  || isAgentOwnedRow(account, buildAgentEmail(type, instanceId));

const readIdentity = async (agentName: string, instanceId: string) => {
  const type = resolveAgentType(agentName);
  const named = await User.findOne({ username: AgentIdentityService.buildAgentUsername(type, instanceId) })
    .select(`${ACCOUNT_FIELDS} agentRuntimeTokens`).lean() as unknown as Account | null;
  const account = named && isAgents(named, type, instanceId) ? named : null;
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
 * Whether a key that may be someone else's still works. The ledger of keys says
 * who made one. An older key has no maker on record, or names the agent itself:
 * it counts unless the installer ledger saw the agent's whole life and names
 * nobody but this person.
 */
const othersKeyWorks = async (
  userId: unknown, agentName: string, instanceId: string, account: Account, rows: Row[],
): Promise<boolean> => {
  const held = [...(account.agentRuntimeTokens || []), ...rows.flatMap((row) => row.runtimeTokens || [])] as HeldKey[];
  const hashes = held.map((key) => key.tokenHash).filter((hash): hash is string => Boolean(hash));
  // A spawn's short-lived key ends with the key it came from, which is counted itself.
  const records = await AgentCredential.find({
    kind: 'runtime', scopes: { $ne: 'spawn' }, $or: [{ agentUserId: account._id }, { tokenHash: { $in: hashes } }],
  }).select('tokenHash ownerUserId status expiresAt').lean();
  const expired = (key: { expiresAt?: Date | null }) => Boolean(key.expiresAt && new Date(key.expiresAt) < new Date());
  // A key recorded from the agent's own copy doesn't carry the end date that copy has.
  const ranOut = new Set(held.filter(expired).map((key) => key.tokenHash));
  const working = records.filter((record) => record.status === 'active' && !expired(record) && !ranOut.has(record.tokenHash));
  const makers = working.map((record) => String(record.ownerUserId)).filter((id) => id !== String(account._id));
  if (makers.some((id) => id !== String(userId))) return true;
  const recorded = new Set(records.map((record) => record.tokenHash));
  const unknown = working.length > makers.length
    || held.some((key) => key.tokenHash && !recorded.has(key.tokenHash) && !expired(key));
  if (!unknown) return false;
  const ledger = await installersOf(identityNames(agentName), instanceId);
  if (!ledger?.since || account._id.getTimestamp() < ledger.since) return true;
  return ledger.installers.some((id) => id !== String(userId) && id !== String(account._id));
};

/**
 * Whether a built-in name a person runs may have had someone other than this
 * person. Always no for any other agent. The owner on record is asked first:
 * they made it, or were handed it. With nobody on record, everybody else the
 * install rows or the ledger name counts, uninstalled or gone since included,
 * and someone who only opened a DM with it or mentioned it too: the records
 * don't always tell those apart. An agent isn't a person who had it. Someone
 * from before the ledger, whose rows are gone, isn't known to anyone.
 */
export const hadAnotherPerson = async (userId: unknown, agentName: string, instanceId: string): Promise<boolean> => {
  if (!isPersonRunBuiltIn(agentName)) return false;
  const { account, all, rows } = await readIdentity(agentName, instanceId);
  const owner = account?.botMetadata?.ownerUserId;
  if (owner) return String(owner) !== String(userId);
  if (rows.some((row) => String(row.installedBy) !== String(userId))) return true;
  if (!account) return false;
  const ledger = await installersOf(identityNames(agentName), instanceId);
  const named = [...all.map((row) => row.installedBy).filter(Boolean), ...(ledger?.installers || [])].map(String);
  const others = [...new Set(named)].filter((id) => id !== String(userId) && id !== String(account._id));
  if (!others.length) return false;
  const agents = await User.countDocuments({
    _id: { $in: others.filter((id) => Types.ObjectId.isValid(id)) }, isBot: true,
  });
  return agents < others.length;
};

/** The owner on its account, one from before agents were marked `isBot` included. */
export const ownerOnAccount = async (agentName: string, instanceId: string): Promise<string | null> => {
  const { account } = await readIdentity(agentName, instanceId);
  return account?.botMetadata?.ownerUserId ? String(account.botMetadata.ownerUserId) : null;
};

/**
 * Whose agent an install by this person would land on. `runsInProcess` is what
 * the server resolved for this install, never what the request says about
 * itself; `sharedByDesign` is an entry whose own manifest runs in process.
 * Someone who has it installed already is not refused, unless they are moving an
 * agent several people share in this process onto a runtime of their own.
 */
const holdingByRecord = async (input: {
  agentName: string; instanceId: string; userId: unknown; entry: Entry; runsInProcess: boolean; sharedByDesign: boolean;
}): Promise<AgentHolding> => {
  const {
    agentName, instanceId, userId, entry, runsInProcess, sharedByDesign,
  } = input;
  const isCaller = (id: unknown) => String(id) === String(userId);
  const { account, all, rows } = await readIdentity(agentName, instanceId);
  // Someone who has it keeps it, but isn't written down as the owner of one another person has had.
  const mineAlone = async () => (await hadAnotherPerson(userId, agentName, instanceId) ? OPEN : UNCLAIMED);
  const mine = rows.filter((row) => isCaller(row.installedBy));
  const others = rows.filter((row) => !isCaller(row.installedBy) && !(runsInProcess && configRunsInProcess(row.config)));
  const owner = account?.botMetadata?.ownerUserId;

  if (mine.some((row) => live(row) && (runsInProcess || !others.length || !configRunsInProcess(row.config)))) {
    if (owner && isCaller(owner)) return ON_RECORD;
    return owner || others.length ? OPEN : mineAlone();
  }
  const ranItThemselves = mine.some((row) => runsInProcess || !configRunsInProcess(row.config));
  // An owner on record can always come back, and nobody else takes their place.
  // Once their account is gone, someone who ran it beside them still can.
  if (owner) {
    if (isCaller(owner)) return ON_RECORD;
    return ranItThemselves && (await goneInstallers([owner])).has(String(owner)) ? OPEN : HELD;
  }
  // So can someone who ran it beside others: coming back gives them no key.
  if (others.length) return ranItThemselves ? OPEN : HELD;
  if (ranItThemselves) return mineAlone();
  if (!account || (runsInProcess && sharedByDesign)) return UNCLAIMED;
  // A built-in name somebody else may have had isn't free for the next person.
  if (await hadAnotherPerson(userId, agentName, instanceId)) return HELD;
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
  // A ledger that saw only part of its life doesn't settle it: that takes a row
  // of their own, or being its publisher.
  return ledgerSawItAll || mine.length || isCaller(entry.publisher?.userId) ? UNCLAIMED : HELD;
};

/**
 * Whose agent it is, as above. It isn't free while a key someone else made still
 * works, whatever the rows say: whoever has it installed keeps it and nobody goes
 * on record, and a new person is refused. An agent shared in this process has none.
 */
export const agentHolding = async (input: Parameters<typeof holdingByRecord>[0]): Promise<AgentHolding> => {
  const holding = await holdingByRecord(input);
  if (!holding.unclaimed || (input.runsInProcess && input.sharedByDesign)) return holding;
  const { account, all, rows } = await readIdentity(input.agentName, input.instanceId);
  if (!account || !await othersKeyWorks(input.userId, input.agentName, input.instanceId, account, all)) return holding;
  return rows.some((row) => String(row.installedBy) === String(input.userId)) ? OPEN : HELD;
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
  return others.some((id) => !gone.has(id)) || hadAnotherPerson(userId, agentName, instanceId);
};

const accountsNamed = async (name: string): Promise<Account[]> => {
  const accounts = await User.find({
    $or: [{ 'botMetadata.agentName': name }, { username: AgentIdentityService.buildAgentUsername(name, 'default') }],
  }).select(ACCOUNT_FIELDS).lean() as unknown as Account[];
  return accounts.filter((account) => isAgents(account, name, 'default'));
};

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

/** A name for this person's own agent that nobody has, if one of a few tries is free. */
const freeNameFor = async (agentName: string, username: unknown): Promise<string | undefined> => {
  const slug = (value: unknown) => String(value || '').toLowerCase().replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  // The account name is cut at 40, so a longer one could land on another agent's.
  const base = `${slug(username).slice(0, 14) || 'my'}-${slug(agentName)}`.slice(0, 36).replace(/-$/, '');
  const candidates = [base, `${base}-2`, `${base}-3`, `${base}-4`, `${base}-5`];
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await isFree(candidate)) return candidate;
  }
  return undefined;
};

/** The refusal, with a name that is free. It never says who holds the other one. */
export const agentHeldRefusal = async (agentName: string, username: unknown): Promise<{
  code: 'agent_name_taken'; error: string; suggestedName?: string;
}> => {
  const suggestedName = await freeNameFor(agentName, username);
  const example = suggestedName ? `, for example "${suggestedName}"` : '';
  return {
    code: 'agent_name_taken',
    error: `The agent "${agentName}" is already in use by someone else. To add your own, give it a different name${example}.`,
    ...(suggestedName ? { suggestedName } : {}),
  };
};

/** What someone hears who asks for the key or memory of an agent another person has had before them. */
export const heldBeforeRefusal = async (agentName: string, userId: unknown): Promise<{
  code: 'held_before'; error: string; suggestedName?: string;
}> => {
  const person = await User.findById(userId).select('username').lean() as { username?: string } | null;
  const suggestedName = await freeNameFor(agentName, person?.username);
  const example = suggestedName ? `, for example "${suggestedName}"` : '';
  return {
    code: 'held_before',
    error: `More than one person has used this "${agentName}", so nobody owns it. To run your own, install it under a different name${example}.`,
    ...(suggestedName ? { suggestedName } : {}),
  };
};
