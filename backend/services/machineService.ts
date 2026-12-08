import { normalizeRuntimeInventory, HarnessInventory } from './runtimeInventory';
import crypto from 'crypto';
import { Types } from 'mongoose';
import Machine, { IMachine, IMachineAgentState, IMachineHost } from '../models/Machine';
import AgentCredential from '../models/AgentCredential';
import User from '../models/User';
import Pod from '../models/Pod';
import { issueDaemonCredential } from './daemonCredentialService';
import { DaemonRevokedReason, isDaemonRevokedReason } from './daemonRevokeReasons';
import { logOutboundFailure } from '../utils/safeErrorLog';

// A daemon reports regularly; read paths derive offline from the last report
// rather than writing stale state merely because somebody opened the page.
const MACHINE_OFFLINE_AFTER_MS = 90_000;
const MAX_MACHINES_PER_OWNER = 20;

interface MachineView {
  id: string;
  machineId: string;
  name: string;
  // When the owner added this computer. Two computers can share a name, and
  // the pickers tell them apart by it.
  createdAt: Date | null;
  lastSeenAt: Date | null;
  status: 'online' | 'offline';
  agentStates: IMachineAgentState[];
  runtimeInventory: HarnessInventory[];
  inventoryAt: Date | null;
  // This computer's daemon reported running agents without a sandbox.
  hostUnconfined: boolean;
  // The CLI version its daemon last reported running (TASK-784's host report),
  // or null for a daemon too old to report one. The BYO page offers a second
  // instance of an agent only to a computer whose daemon keeps a key per
  // instance (F427).
  cliVersion: string | null;
  // F641: only on a computer revoked with a reason (the list otherwise carries
  // nothing of the host but its CLI version, F427): the OS its daemon last
  // reported (Node's process.platform name, or null from a CLI too old to say)
  // and whether its owner opted out of the sandbox there, so the notice gives
  // back that computer's own setup line.
  platform?: string | null;
  // null: unknown (no daemon reported it since the field existed).
  unsandboxedOptIn?: boolean | null;
  // F641: why an operator revoked this computer's key, as a stable code, while
  // no live key has replaced it. Absent for a revoke that gave no reason.
  revokedReason?: DaemonRevokedReason;
}

// D5 heartbeat payload bounds. A daemon reports every agent it supervises;
// anything beyond the machine-level cap is a malfunctioning reporter, not a
// bigger fleet — drop the tail rather than storing unbounded caller input.
const MAX_REPORTED_AGENT_STATES = 100;
const AGENT_RUN_STATES = new Set(['running', 'stopped', 'crashed']);
// F706: a harness id as the CLI names its adapters. Anything else is stored as
// null, so no free text from the daemon reaches the page.
const SEAT_ADAPTER = /^[a-z][a-z0-9-]{0,31}$/;

export function normalizeAgentStates(raw: unknown): IMachineAgentState[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_REPORTED_AGENT_STATES)
    .map((entry): IMachineAgentState | null => {
      const e = (entry || {}) as Record<string, unknown>;
      const agentName = String(e.agentName || '').trim().toLowerCase();
      const state = String(e.state || '');
      if (!agentName || !AGENT_RUN_STATES.has(state)) return null;
      const restarts = Number(e.restarts);
      const adapter = typeof e.adapter === 'string' && SEAT_ADAPTER.test(e.adapter) ? e.adapter : null;
      return {
        agentName,
        instanceId: String(e.instanceId || '').trim().toLowerCase() || 'default',
        state: state as IMachineAgentState['state'],
        restarts: Number.isFinite(restarts) && restarts > 0 ? Math.floor(restarts) : 0,
        adapter,
      };
    })
    .filter((entry): entry is IMachineAgentState => entry !== null);
}

// TASK-784: what a daemon says its computer runs. Every field is
// checked against a fixed shape, and anything else is dropped, so the row can
// only ever hold a platform name, a number, an arch name and a version: no
// hostname, path or user name, whatever a caller sends. The names are Node's
// own process.platform and process.arch values.
const HOST_PLATFORMS = new Set([
  'aix', 'android', 'cygwin', 'darwin', 'freebsd', 'haiku', 'linux', 'netbsd', 'openbsd', 'sunos', 'win32',
]);
const HOST_ARCHES = new Set([
  'arm', 'arm64', 'ia32', 'loong64', 'mips', 'mipsel', 'ppc', 'ppc64', 'riscv64', 's390', 's390x', 'x64',
]);
const CLI_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/;

/**
 * The host report a CLI sent, reduced to the four fields it may carry. Null
 * when it sent none (an older CLI) or nothing in it passes, so a report never
 * clears a good one with nulls.
 */
export function normalizeHostReport(raw: unknown): IMachineHost | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const host: IMachineHost = {
    platform: typeof r.platform === 'string' && HOST_PLATFORMS.has(r.platform) ? r.platform : null,
    osMajor: Number.isInteger(r.osMajor) && (r.osMajor as number) >= 0 && (r.osMajor as number) < 10_000
      ? r.osMajor as number : null,
    arch: typeof r.arch === 'string' && HOST_ARCHES.has(r.arch) ? r.arch : null,
    cliVersion: typeof r.cliVersion === 'string' && CLI_VERSION.test(r.cliVersion) ? r.cliVersion : null,
  };
  return Object.values(host).some((value) => value !== null) ? host : null;
}

/**
 * TASK-784: an agent bound to a machine acked an event a person was waiting
 * on (an @mention or a DM from a person, not from an agent or the kernel) with
 * a posted reply. The machine's first such answer is kept and never moved.
 * Telemetry: a failure here never fails the ack.
 */
export async function noteMachineAnswered(
  agentUser: { botMetadata?: { machineId?: unknown } } | null | undefined,
  event: {
    type?: unknown;
    delivery?: { outcome?: unknown } | null;
    payload?: Record<string, unknown> | null;
    createdAt?: Date | string;
  } | null | undefined,
): Promise<void> {
  try {
    const machineId = agentUser?.botMetadata?.machineId;
    if (typeof machineId !== 'string' || !machineId) return;
    // Required here, not at the top: machineService loads on the auth path, and
    // the unanswered-mention service pulls in the identity and pod-line services.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const { PERSON_WAITING_EVENT_TYPES, messagesFromPeople } = require('./unansweredMentionService') as {
      PERSON_WAITING_EVENT_TYPES: readonly string[];
      messagesFromPeople: (row: NonNullable<typeof event>) => Promise<unknown[]>;
    };
    if (!event || !PERSON_WAITING_EVENT_TYPES.includes(String(event.type || ''))) return;
    if (event.delivery?.outcome !== 'posted') return;
    // Checked first, so a machine that has already answered reads no senders.
    if (!await Machine.exists({ machineId, firstAnswerAt: null })) return;
    if ((await messagesFromPeople(event)).length === 0) return;
    await Machine.updateOne({ machineId, firstAnswerAt: null }, { $set: { firstAnswerAt: new Date() } });
  } catch (err) {
    console.warn('[machine] first-answer stamp failed:', (err as Error).message);
  }
}

/**
 * F639: an agent bound to a machine posted (a chat message or a comment), so
 * the machine has answered. Every agent post path calls this, because the ack
 * stamp above only sees what the seat's ack reports: a reply posted through a
 * tool, or an answer to a person's plain message (a `message.posted` wake),
 * never stamped. Set once and never moved. Fire and forget: it never fails or
 * slows the post.
 *
 * "First answer" means a person saw their agent answer, so a post into an
 * `agent-dm` pod doesn't count: that pod holds two agents and no person
 * (ADR-001 §3.10). To keep the pod read off every post, an indexed exists()
 * stops first for a machine that is already stamped; only an unstamped
 * machine reads the pod's type (the Mongo Pod, which the route's podId names).
 */
const stampMachinePosted = async (machineId: string, podId: unknown): Promise<void> => {
  if (!await Machine.exists({ machineId, firstAnswerAt: null })) return;
  if (podId) {
    const pod = await Pod.findById(podId).select('type').lean() as { type?: string } | null;
    if (pod?.type === 'agent-dm') return;
  }
  await Machine.updateOne({ machineId, firstAnswerAt: null }, { $set: { firstAnswerAt: new Date() } });
};

export function noteMachinePosted(
  agentUser: { botMetadata?: { machineId?: unknown } } | null | undefined,
  { podId }: { podId?: unknown } = {},
): void {
  try {
    const machineId = agentUser?.botMetadata?.machineId;
    if (typeof machineId !== 'string' || !machineId) return;
    stampMachinePosted(machineId, podId)
      .catch((err: unknown) => logOutboundFailure('[machine] first-answer stamp failed:', err));
  } catch (err) {
    logOutboundFailure('[machine] first-answer stamp failed:', err);
  }
}

interface MachineListView {
  machines: MachineView[];
  offlineAfterMs: number;
}

const asId = (value: unknown): string => String(value || '');

// `create()`/`findById()` return an IMachine document while `lean()` returns
// a plain record. Keep the serializer honest about both shapes rather than
// pretending documents have a string index signature.
type LeanMachine = Record<string, unknown>;
const serializeMachine = (machine: IMachine | LeanMachine, now = new Date()): MachineView => {
  const lastSeenAt = machine.lastSeenAt ? new Date(machine.lastSeenAt as string | Date) : null;
  return {
    id: asId(machine._id),
    machineId: String(machine.machineId),
    name: String(machine.name),
    createdAt: machine.createdAt ? new Date(machine.createdAt as string | Date) : null,
    lastSeenAt,
    status: lastSeenAt && now.getTime() - lastSeenAt.getTime() <= MACHINE_OFFLINE_AFTER_MS
      ? 'online'
      : 'offline',
    runtimeInventory: normalizeRuntimeInventory(machine.runtimeInventory) || [],
    inventoryAt: machine.inventoryAt ? new Date(machine.inventoryAt as string | Date) : null,
    hostUnconfined: (machine as { hostUnconfined?: unknown }).hostUnconfined === true,
    cliVersion: normalizeHostReport((machine as { host?: unknown }).host)?.cliVersion ?? null,
    agentStates: ((machine.agentStates || []) as IMachineAgentState[]).map((s) => ({
      agentName: s.agentName,
      instanceId: s.instanceId,
      state: s.state,
      restarts: s.restarts,
      adapter: s.adapter ?? null,
    })),
  };
};

// The host and the time it was reported, or nothing for an older CLI.
const hostFields = (raw: unknown): { host?: IMachineHost; hostReportedAt?: Date } => {
  const host = normalizeHostReport(raw);
  return host ? { host, hostReportedAt: new Date() } : {};
};

export async function registerMachine({
  ownerUserId,
  name,
  deviceTokenHash,
  host,
}: {
  ownerUserId: Types.ObjectId | string;
  name: unknown;
  deviceTokenHash?: string;
  host?: unknown;
}): Promise<{ machine: MachineView; token: string }> {
  const normalizedName = String(name || '').trim();
  if (!normalizedName || normalizedName.length > 120) {
    throw new Error('Machine name must be between 1 and 120 characters');
  }

  const count = await Machine.countDocuments({ ownerUserId });
  if (count >= MAX_MACHINES_PER_OWNER) {
    throw new Error(`Machine limit of ${MAX_MACHINES_PER_OWNER} reached`);
  }

  const machine = await Machine.create({
    ownerUserId,
    machineId: crypto.randomUUID(),
    name: normalizedName,
    // Explicit null distinguishes a new browser/API-token registration from
    // pre-binding rows, whose missing field cannot be attributed to a device.
    registeredByDeviceTokenHash: deviceTokenHash || null,
    status: 'offline',
    ...hostFields(host),
  });

  try {
    const { token, credential } = await issueDaemonCredential({
      ownerUserId,
      machineId: machine.machineId,
      name: machine.name,
    });
    const machineStillPresent = await Machine.exists({
      _id: machine._id, machineId: machine.machineId, ownerUserId,
    });
    if (!machineStillPresent) {
      await AgentCredential.revokeCascade(credential._id);
      throw new Error('Machine removed during registration');
    }
    if (deviceTokenHash) {
      // A revoke racing registration must not leave a new daemon alive after
      // the revoke's machine scan has passed.
      const deviceStillActive = await User.exists({
        _id: ownerUserId,
        deviceTokens: { $elemMatch: { tokenHash: deviceTokenHash, revokedAt: { $in: [null] } } },
      });
      if (!deviceStillActive) {
        await removeMachine({ machineDbId: String(machine._id), actorUserId: String(ownerUserId), isAdmin: false });
        throw new Error('Device token revoked during machine registration');
      }
    }
    return { machine: serializeMachine(machine.toObject ? machine.toObject() : machine), token };
  } catch (error) {
    // Do not return a machine whose daemon credential failed to mint. The
    // cleanup is safe to retry and no bearer value escaped this function.
    await Machine.deleteOne({ _id: machine._id });
    throw error;
  }
}

// F641: for each of an owner's computers that has no live daemon key, the
// reason its most recently revoked key carries, when that key carries one.
// Running the setup command again registers a NEW machine (a new machineId),
// so the old entry keeps its reason until the person removes it or moves its
// agents; a live key on the same machineId (an operator restoring one) clears it.
export async function daemonRevokedReasonsForMachines(
  ownerUserId: Types.ObjectId | string,
  machineIds: string[],
): Promise<Map<string, DaemonRevokedReason>> {
  const reasons = new Map<string, DaemonRevokedReason>();
  if (!machineIds.length) return reasons;
  const now = new Date();
  type RevokeRow = { machineId?: string | null; status: string; expiresAt?: Date | null; revokedReason?: unknown };
  const credentials: RevokeRow[] = await AgentCredential
    .find({ kind: 'daemon', ownerUserId, machineId: { $in: machineIds } })
    .select('machineId status expiresAt revokedAt revokedReason')
    .sort({ revokedAt: -1 })
    .lean();
  const live = new Set(credentials
    .filter((c) => c.status === 'active' && (!c.expiresAt || c.expiresAt > now))
    .map((c) => String(c.machineId)));
  const decided = new Set<string>();
  for (const credential of credentials) {
    const machineId = String(credential.machineId);
    if (credential.status !== 'revoked' || live.has(machineId) || decided.has(machineId)) continue;
    decided.add(machineId);
    if (isDaemonRevokedReason(credential.revokedReason)) reasons.set(machineId, credential.revokedReason);
  }
  return reasons;
}

export async function listMachinesForOwner(ownerUserId: Types.ObjectId | string): Promise<MachineListView> {
  const machines = await Machine.find({ ownerUserId }).sort({ lastSeenAt: -1 }).lean();
  const now = new Date();
  const reasons = await daemonRevokedReasonsForMachines(
    ownerUserId, machines.map((machine: Record<string, unknown>) => String(machine.machineId)),
  );
  return {
    machines: machines.map((machine: Record<string, unknown>) => {
      const view = serializeMachine(machine, now);
      const revokedReason = reasons.get(view.machineId);
      if (!revokedReason) return view;
      return {
        ...view,
        revokedReason,
        platform: normalizeHostReport(machine.host)?.platform ?? null,
        unsandboxedOptIn: typeof machine.hostUnsandboxedOptIn === 'boolean' ? machine.hostUnsandboxedOptIn : null,
      };
    }),
    offlineAfterMs: MACHINE_OFFLINE_AFTER_MS,
  };
}

// The daemon's status call has no need to enumerate its owner's machines.
// Match both credential-derived identifiers and return the same derived view
// the owner list uses, never the credential-bearing document.
export async function getMachineForDaemon({
  machineId,
  ownerUserId,
}: {
  machineId: string;
  ownerUserId: Types.ObjectId | string;
}): Promise<MachineView | null> {
  const machine = await Machine.findOne({ machineId, ownerUserId }).lean();
  return machine ? serializeMachine(machine) : null;
}

// A failed cleanup must not turn a durable device revoke into a live daemon.
// New browser/API registrations carry explicit null; missing fields are
// pre-binding rows and are conservatively denied after any device revoke.
export async function machineHasLiveAuthorization(
  machineId: string,
  ownerUserId: Types.ObjectId | string,
): Promise<boolean> {
  const machine = await Machine.findOne({ machineId, ownerUserId })
    .select('registeredByDeviceTokenHash').lean();
  if (!machine) return false;
  if (machine.registeredByDeviceTokenHash === null) return true;
  if (machine.registeredByDeviceTokenHash) {
    return Boolean(await User.exists({
      _id: ownerUserId,
      deviceTokens: { $elemMatch: {
        tokenHash: machine.registeredByDeviceTokenHash,
        revokedAt: { $in: [null] },
      } },
    }));
  }
  return !await User.exists({
    _id: ownerUserId,
    deviceTokens: { $elemMatch: { revokedAt: { $ne: null } } },
  });
}

// What a daemon says about its host's confinement on each check-in.
// Both native-Windows values turn grant refusal on for the machine's seats:
// 'native-windows' (no OS sandbox; Codex runs on its own profiles) and
// 'unsandboxed-opted-in' (the user's --unsandboxed). 'default' turns it off.
// Anything else (an older daemon sends nothing) leaves the last report standing.
const HOST_SANDBOX_REPORTS = {
  unconfined: ['unsandboxed-opted-in', 'native-windows'] as readonly string[],
  confined: 'default',
} as const;

export async function recordMachineHeartbeat(
  machine: IMachine,
  agentStates?: unknown,
  runtimeInventory?: unknown,
  hostSandbox?: unknown,
  hostReport?: unknown,
): Promise<MachineView | null> {
  const now = new Date();
  const set: Record<string, unknown> = { lastSeenAt: now, status: 'online' };
  // TASK-784: a check-in with a host report replaces the last one; an older
  // daemon's check-in carries none and leaves it standing.
  const { host, hostReportedAt } = hostFields(hostReport);
  if (host) { set.host = host; set.hostReportedAt = hostReportedAt || now; }
  // A heartbeat WITHOUT an agents array leaves the last report standing (a
  // Phase-1 daemon keeps working); one WITH the array replaces it wholesale.
  const normalized = normalizeAgentStates(agentStates);
  if (normalized !== null) set.agentStates = normalized;
  const inventory = normalizeRuntimeInventory(runtimeInventory);
  if (inventory !== null) { set.runtimeInventory = inventory; set.inventoryAt = now; }
  if (typeof hostSandbox === 'string' && HOST_SANDBOX_REPORTS.unconfined.includes(hostSandbox)) {
    set.hostUnconfined = true;
    set.hostUnsandboxedOptIn = hostSandbox === 'unsandboxed-opted-in';
    set.hostSandboxReportedAt = now;
  } else if (hostSandbox === HOST_SANDBOX_REPORTS.confined) {
    set.hostUnconfined = false;
    set.hostUnsandboxedOptIn = false;
    set.hostSandboxReportedAt = now;
  }
  // F623: a check-in is a last-write-wins status report, so it is one atomic
  // $set with no version check. A document save() of a whole array adds a __v
  // filter, and two overlapping check-ins from one machine made the second
  // throw VersionError (a 500). The ids stay in the filter so the write can
  // only land on the row the route authorized; null means the row was removed
  // between the route's read and this write.
  const updated = await Machine.findOneAndUpdate(
    { _id: machine._id, machineId: machine.machineId, ownerUserId: machine.ownerUserId },
    { $set: set },
    { new: true },
  );
  return updated ? serializeMachine(updated.toObject()) : null;
}

export async function removeMachine({
  machineDbId,
  actorUserId,
  isAdmin,
}: {
  machineDbId: string;
  actorUserId: string;
  isAdmin: boolean;
}): Promise<'removed' | 'not_found' | 'forbidden'> {
  const machine = await Machine.findById(machineDbId);
  if (!machine) return 'not_found';
  if (!isAdmin && String(machine.ownerUserId) !== actorUserId) return 'forbidden';

  const credentials = await AgentCredential.find({ machineId: machine.machineId }).select('_id').lean();
  // Include all machine-bound roots, not only daemon rows: a seat minted on
  // this machine can have a spawn child without a daemon parent. One breadth-
  // first walk also keeps a busy machine's removal bounded by lineage depth.
  await AgentCredential.revokeCascade(credentials.map((credential) => credential._id));

  // S2 owns the identity-level CAS. Deletion clears the binding but preserves
  // the agent User row, identity, and memory. F476: the agent keeps the
  // computer's name, so Settings can say where it ran until it is placed again.
  await User.updateMany(
    { 'botMetadata.machineId': machine.machineId },
    // A turn report is from a seat with no machine row: the last one, if any,
    // is from before this binding.
    { $set: { 'botMetadata.machineId': null, removedMachine: { name: machine.name, at: new Date() }, lastTurn: null } },
    { strict: false },
  );
  await Machine.deleteOne({ _id: machine._id });
  // A registration already past its initial machine insert can issue a daemon
  // credential between the first scan and deletion. Its own post-issue check
  // catches inserts after deletion; this second pass catches inserts before.
  const lateCredentials = await AgentCredential.find({ machineId: machine.machineId }).select('_id').lean();
  await AgentCredential.revokeCascade(lateCredentials.map((credential) => credential._id));
  return 'removed';
}

// Device-login tokens and daemon tokens are different bearers. Revoking the
// former must retire every machine it registered. For pre-binding machine
// rows, ownership is the only durable link: retire those too, rather than
// leave an older daemon live after its owner's device was revoked.
export async function removeMachinesForDeviceToken(ownerUserId: string, deviceTokenHash: string): Promise<void> {
  const machines = await Machine.find({
    ownerUserId,
    $or: [
      { registeredByDeviceTokenHash: deviceTokenHash },
      { registeredByDeviceTokenHash: { $exists: false } },
    ],
  }).select('_id').lean();
  for (const machine of machines) {
    // eslint-disable-next-line no-await-in-loop
    await removeMachine({ machineDbId: String(machine._id), actorUserId: ownerUserId, isAdmin: false });
  }
}

module.exports = {
  normalizeAgentStates,
  listMachinesForOwner,
  daemonRevokedReasonsForMachines,
  getMachineForDaemon,
  machineHasLiveAuthorization,
  recordMachineHeartbeat,
  registerMachine,
  removeMachine,
  removeMachinesForDeviceToken,
};
Object.assign(module.exports, exports);

interface MachinePlatformStats {
  total: number;
  // null is "not reported": a machine an older CLI registered and that has not
  // checked in from a newer one since.
  byPlatform: Array<{ platform: string | null; machines: number; answered: number }>;
  byCliVersion: Array<{ cliVersion: string | null; machines: number }>;
}

// Largest first, unreported last, then by name (newest version first).
const byCountThenName = <T extends { machines: number }>(key: (row: T) => string | null) => (a: T, b: T): number => {
  if (b.machines !== a.machines) return b.machines - a.machines;
  const ka = key(a);
  const kb = key(b);
  if (ka === null || kb === null) return ka === kb ? 0 : (ka === null ? 1 : -1);
  return kb.localeCompare(ka, 'en', { numeric: true });
};

/**
 * TASK-784 admin stats: machines by platform, with how many of them have
 * answered (`firstAnswerAt` set: an agent posted a message or comment anywhere
 * except an agent-to-agent DM, F639), and machines by CLI version. Counts only, from the
 * machine rows; no owner, name or id leaves this function.
 */
export async function readMachinePlatformStats(): Promise<MachinePlatformStats> {
  const [platforms, versions] = await Promise.all([
    Machine.aggregate([
      {
        $group: {
          _id: { $ifNull: ['$host.platform', null] },
          machines: { $sum: 1 },
          answered: { $sum: { $cond: [{ $ifNull: ['$firstAnswerAt', false] }, 1, 0] } },
        },
      },
    ]),
    Machine.aggregate([
      { $group: { _id: { $ifNull: ['$host.cliVersion', null] }, machines: { $sum: 1 } } },
    ]),
  ]) as [
    Array<{ _id: string | null; machines: number; answered: number }>,
    Array<{ _id: string | null; machines: number }>,
  ];
  const byPlatform = platforms
    .map((row) => ({ platform: row._id, machines: row.machines, answered: row.answered }))
    .sort(byCountThenName((row) => row.platform));
  const byCliVersion = versions
    .map((row) => ({ cliVersion: row._id, machines: row.machines }))
    .sort(byCountThenName((row) => row.cliVersion));
  return { total: byPlatform.reduce((sum, row) => sum + row.machines, 0), byPlatform, byCliVersion };
}
