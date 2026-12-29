import { escapeRegExp } from '../utils/escape';
import { isValidObjectId } from 'mongoose';
import type { Types } from 'mongoose';
import type { PodType } from '../models/Pod';
import { resolveAgentDisplayLabel } from '../utils/agentDisplayLabel';
import Pod from '../models/Pod';
import User from '../models/User';
import { AgentInstallation } from '../models/AgentRegistry';
import {
  AGENT_ROOM_AUTO_JOIN_SOURCE, findHeldHostedInstallation, isHostedInstallation, resolveHostedOwner, resumeCapRefusal,
} from './hostedRuntimeService';
import { isNotOpenYet } from '../config/native-agents/apps';
import { AgentNotOpenYetError, HostedRoomRefusedError } from './hostedRoomRefusal';
import { DmProvisioningIncompleteError } from './dmProvisioning';
import { newDmStartsPaused } from './quietInstallationService';
import { moltbotRuntimeRetired } from './retiredRuntime';
import { isPersonalPodType, PERSONAL_POD_TYPES } from './podTypePolicyService';

/**
 * What a new projection of an agent (agent-room, DM) inherits from the
 * agent's existing active installation: everything the native runtime reads
 * — runtime, model, systemPrompt, tools, triggers, budgets — minus the keys
 * that belong to the projection itself (heartbeat, autoJoinSource, schedule). Without
 * this a room install carried only {heartbeat, autoJoinSource}: the router
 * could not see a runtime (fixed in #1524), and once it could, the run fell
 * to the default model with no system prompt. Returns null when the agent has
 * no install with a runtime (BYO wrappers), which keeps today's behaviour.
 * A quiet agent may have no row of that status, so its `stale` one is the second
 * choice: a hosted agent's DM without a runtime would never answer.
 */
export const PROJECTION_OWN_KEYS = new Set(['heartbeat', 'autoJoinSource', 'schedule']);
export const resolveInstallInheritance = async (
  agentName: string,
  instanceId: string,
  status: 'active' | 'paused' = 'active',
): Promise<Record<string, unknown> | null> => {
  try {
    const sibling = await AgentInstallation.findOne({
      agentName, instanceId, status: { $in: [status, 'stale'] }, 'config.runtime.runtimeType': { $exists: true },
      // 'active' and 'paused' both sort before 'stale'.
    }).sort({ status: 1, createdAt: -1 }).lean() as { config?: unknown } | null;
    const raw = sibling?.config as { toObject?: () => Record<string, unknown> } | Record<string, unknown> | Map<string, unknown> | undefined;
    if (!raw) return null;
    let cfg: Record<string, unknown>;
    if (raw instanceof Map) cfg = Object.fromEntries(raw);
    else if (typeof (raw as { toObject?: unknown }).toObject === 'function') cfg = (raw as { toObject: () => Record<string, unknown> }).toObject();
    else cfg = { ...(raw as Record<string, unknown>) };
    const inherited: Record<string, unknown> = {};
    Object.entries(cfg).forEach(([k, v]) => { if (!PROJECTION_OWN_KEYS.has(k) && v !== undefined) inherited[k] = v; });
    return inherited.runtime ? inherited : null;
  } catch {
    return null;
  }
};
/** Back-compat alias for callers that only need the runtime block. */
export const resolveInstallRuntime = async (agentName: string, instanceId: string): Promise<Record<string, unknown> | null> => {
  const inherited = await resolveInstallInheritance(agentName, instanceId);
  return (inherited?.runtime as Record<string, unknown>) || null;
};

let PGPod: { addMember: (podId: string, userId: unknown) => Promise<void>; create: (name: string, description: string, type: string, creatorId: unknown, podId: string) => Promise<void> } | null;
try {
  // eslint-disable-next-line global-require
  PGPod = require('../models/pg/Pod');
} catch (error) {
  PGPod = null;
}

interface DMOptions {
  agentName?: string;
  instanceId?: string;
}

interface AgentDmUpsertResult {
  value: InstanceType<typeof Pod> | null;
  lastErrorObject?: {
    updatedExisting?: boolean;
  };
}


/** What an agent's row in its room carries, whichever way it is written. */
const roomRowFields = (
  inherited: Record<string, unknown> | null, installedBy: unknown, instanceId: string, label?: string,
) => ({
  version: '1.0.0',
  config: {
    ...(inherited || {}),
    heartbeat: { enabled: false },
    autoJoinSource: AGENT_ROOM_AUTO_JOIN_SOURCE,
  } as unknown as Map<string, unknown>,
  scopes: ['context:read', 'summaries:read', 'messages:write'],
  installedBy: installedBy as Types.ObjectId,
  instanceId,
  displayName: label,
});

/**
 * The installation that lets an agent post in its agent-room, brought back
 * from uninstalled (restoreHostedRoomRow). `stampInstaller`
 * is for a row coming back: it names whoever hosts the agent now, not whoever it
 * named when it ended.
 */
const writeRoomRow = async ({
  agentName, instanceId, podId, inherited, installedBy, label, paused, stampInstaller,
}: {
  agentName: string;
  instanceId: string;
  podId: unknown;
  inherited: Record<string, unknown> | null;
  installedBy: unknown;
  label?: string;
  paused: boolean;
  stampInstaller?: boolean;
}): Promise<void> => {
  await AgentInstallation.install(agentName.toLowerCase(), podId as Types.ObjectId, {
    ...roomRowFields(inherited, installedBy, instanceId, label),
    stampInstaller,
  });
  if (paused) {
    await AgentInstallation.updateOne(
      { agentName: agentName.toLowerCase(), podId: podId as Types.ObjectId, instanceId },
      { $set: { status: 'paused' } },
    );
  }
};

/** What an agent's room row would carry, read the same way on create and reopen. */
type RoomRowPlan = {
  paused: boolean;
  inherited: Record<string, unknown> | null;
  hosted: boolean;
  hostedOwner: Awaited<ReturnType<typeof resolveHostedOwner>>;
  pastCap: boolean;
};

/**
 * Whether an active room row would be one hosted agent more than its owner may
 * run. Only when they run none of this agent: a quiet one holds no place under
 * the cap, so the row takes one, as resuming the agent would.
 */
const wouldPassCap = async (
  agentName: string, instanceId: string, hostedOwner: RoomRowPlan['hostedOwner'],
): Promise<boolean> => {
  if (!hostedOwner?.live || !hostedOwner.ownerId || hostedOwner.paused) return false;
  if (await findHeldHostedInstallation(hostedOwner.ownerId, agentName, instanceId)) return false;
  return Boolean(await resumeCapRefusal(hostedOwner.ownerId, agentName, instanceId));
};

const planRoomRow = async (agentName: string, instanceId: string, requestingUserId: unknown): Promise<RoomRowPlan> => {
  const paused = await newDmStartsPaused(agentName.toLowerCase(), instanceId);
  const inherited = await resolveInstallInheritance(agentName.toLowerCase(), instanceId, paused ? 'paused' : 'active');
  const hosted = isHostedInstallation({ config: inherited });
  const hostedOwner = hosted ? await resolveHostedOwner(agentName, instanceId, requestingUserId) : null;
  const pastCap = !paused && await wouldPassCap(agentName, instanceId, hostedOwner);
  return {
    paused, inherited, hosted, hostedOwner, pastCap,
  };
};

/**
 * Writes the agent's row in its room, unless nothing could answer there: a
 * hosted agent with no owner to name or past its owner's cap, or a retired
 * moltbot runtime. True when written. A failed write throws.
 */
const writeRoomRowFor = async ({
  podId, agentName, instanceId, requestingUserId, label, plan,
}: {
  podId: unknown; agentName: string; instanceId: string; requestingUserId: unknown; label?: string; plan: RoomRowPlan;
}): Promise<boolean> => {
  // With no owner to name there is no row: the agent can't answer here.
  if (plan.hosted && (!plan.hostedOwner?.live || !plan.hostedOwner.ownerId)) {
    console.warn(`[dm-service] no owner for the hosted agent in agent-room pod=${podId}; no installation written`);
    return false;
  }
  // Not a paused row instead: a pause by its owner would keep the quiet agent
  // asleep. The next open writes it once there is room (ensureRoomRow).
  if (plan.pastCap) {
    console.warn(`[dm-service] the hosted agent's owner is at their cap for agent-room pod=${podId}; no installation written`);
    return false;
  }
  // A retired moltbot runtime (ADR-021 Part B) gets no new row: nothing
  // would ever answer from it. The stored rows stay. The runtime is
  // resolved the way install resolves it: the stored one, else the
  // agent type's (AGENT_TYPES), so a type that defaults to moltbot is
  // caught even when no stored row names a runtime.
  const storedRuntimeType = (plan.inherited?.runtime as { runtimeType?: unknown } | undefined)?.runtimeType;
  // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
  const effectiveRuntimeType = storedRuntimeType || require('./agentIdentityService')
    .getAgentTypeConfig(agentName.toLowerCase())?.runtime;
  if (moltbotRuntimeRetired(effectiveRuntimeType)) {
    console.warn(`[dm-service] retired moltbot runtime for agent-room pod=${podId}; no installation written`);
    return false;
  }
  // Insert only, paused in the same write when it should be: a row another
  // open wrote since this one read none, and its owner may have paused, stays
  // as it is, and no row is ever left active between a write and its pause.
  await AgentInstallation.insertIfMissing(agentName.toLowerCase(), podId as Types.ObjectId, {
    ...roomRowFields(plan.inherited, plan.hostedOwner?.ownerId || requestingUserId, instanceId, label),
    status: plan.paused || plan.hostedOwner?.paused ? 'paused' : 'active',
  });
  return true;
};

const memberIdsOf = (pod: { members?: unknown[] }): string[] => (pod.members || []).map((m) => {
  if (!m) return '';
  if (typeof m === 'object') return String((m as { _id?: unknown })._id || m);
  return String(m);
});

/** The accounts in `ids` that are agents, each with the owner on its record ('' for none). */
const agentsById = async (ids: string[]): Promise<Map<string, string>> => {
  const wanted = [...new Set(ids)].filter((id) => isValidObjectId(id));
  const rows = await User.find({ _id: { $in: wanted }, isBot: true })
    .select('botMetadata.ownerUserId').lean() as Array<{ _id: unknown; botMetadata?: { ownerUserId?: unknown } }>;
  return new Map(rows.map((row) => [String(row._id), String(row.botMetadata?.ownerUserId || '')]));
};

/**
 * The two agents of a direct chat, or null when it isn't exactly two agents
 * with an account each. Only the owner on the agent's record counts: a guess
 * from who installed it would make anyone who installs an unowned agent a
 * reader of its chats.
 */
const pairFrom = (ids: string[], agents: Map<string, string>): { owners: string[] } | null => {
  if (ids.length !== 2 || ids[0] === ids[1] || !ids.every((id) => agents.has(id))) return null;
  return { owners: ids.map((id) => agents.get(id) || '').filter(Boolean) };
};

const agentPairOf = async (ids: string[]) => (
  ids.length === 2 ? pairFrom(ids, await agentsById(ids)) : null
);

class DMService {
  static agentDmPairKey(a: unknown, b: unknown): string {
    return [String(a), String(b)].sort().join(':');
  }

  static escapeRegex(value = ''): string {
    return escapeRegExp(value);
  }

  static async syncPgDmMembers(dmPodId: string, ownerId: unknown, agentId: unknown): Promise<void> {
    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.addMember(dmPodId, ownerId);
        await PGPod.addMember(dmPodId, agentId);
      }
    } catch (pgError) {
      console.error('Failed to sync DM pod members to PostgreSQL:', (pgError as Error).message);
    }
  }

  static async ensureDmMembers(dmPod: InstanceType<typeof Pod>, ownerId: unknown, agentId: unknown): Promise<InstanceType<typeof Pod>> {
    const existingMembers = new Set(
      (dmPod.members || []).map((member: unknown) => String((member as unknown as Record<string, unknown>)?._id || member)),
    );
    const missingOwner = !existingMembers.has(String(ownerId));
    const missingAgent = !existingMembers.has(String(agentId));
    if (!missingOwner && !missingAgent) {
      return dmPod;
    }

    (dmPod as unknown as Record<string, unknown>).members = Array.from(new Set([
      ...Array.from(existingMembers),
      String(ownerId),
      String(agentId),
    ]));
    await dmPod.save();
    await DMService.syncPgDmMembers(dmPod._id.toString(), ownerId, agentId);
    return dmPod;
  }

  /**
   * Find or create a private agent-admin pod between an agent user and its
   * installer (the owner who installed the agent into a pod). Agent-admin is
   * N:1, unlike the strict 1:1 agent-room and agent-dm shapes.
   */
  static async getOrCreateAgentDM(agentUserId: unknown, ownerUserId: unknown, { agentName, instanceId }: DMOptions = {}): Promise<InstanceType<typeof Pod>> {
    const agentId = String(agentUserId);
    const ownerId = String(ownerUserId);

    const agentUser = await User.findById(agentId)
      .select('username botMetadata')
      .lean<{ username?: string; botMetadata?: { displayName?: string; instanceId?: string } } | null>();
    const labelFallback = (agentName && agentName !== 'agent') ? agentName : 'agent';
    const label = resolveAgentDisplayLabel(agentUser, labelFallback);
    // Include the stored label to find rooms created before runtime-label cleanup.
    const searchLabels = [...new Set(
      [agentName, label, agentUser?.botMetadata?.displayName?.trim()]
        .filter((value): value is string => Boolean(value)),
    )];
    const searchPattern = searchLabels.map((value) => DMService.escapeRegex(value)).join('|');
    const descriptionPattern = `^Debug channel for (?:${searchPattern})$`;
    const namePattern = `^DM:\\s*(?:${searchPattern})$`;

    // Look for an existing agent-admin pod where both users are members and
    // the complete stored identity matches (prevents cross-agent DM collisions).
    const existing = await Pod.findOne({
      type: 'agent-admin',
      members: { $all: [agentId, ownerId] },
      description: { $regex: descriptionPattern, $options: 'i' },
    });
    if (existing) return DMService.ensureDmMembers(existing, ownerId, agentId);

    // Fallback: exact DM name match without description in case the
    // description was edited or stored differently.
    const fallback = await Pod.findOne({
      type: 'agent-admin',
      members: { $all: [agentId, ownerId] },
      name: { $regex: namePattern, $options: 'i' },
    });
    if (fallback) return DMService.ensureDmMembers(fallback, ownerId, agentId);

    // Display names, including an exact legacy label, are not stable identity.
    // An owner-only pod may belong to another agent with the same name. Leave
    // ambiguous private pods untouched and create a new room for this pair.

    // Create a new DM pod. Use the agent's curated displayName (from
    // botMetadata) instead of the runtime-leaning agentName, so the pod
    // name reads "DM: Aria" not "DM: openclaw (aria)" — the latter
    // surfaces back into agent chat via heartbeat pod-list rendering.
    const dmPod = new Pod({
      name: `DM: ${label}`,
      description: `Debug channel for ${label}`,
      type: 'agent-admin',
      joinPolicy: 'invite-only',
      createdBy: ownerId,
      members: [agentId, ownerId],
    });
    await dmPod.save();

    // Sync to PostgreSQL
    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.create(
          dmPod.name,
          dmPod.description || '',
          'agent-admin',
          ownerId,
          dmPod._id.toString(),
        );
        // Ensure both members exist in PG.
        await DMService.syncPgDmMembers(dmPod._id.toString(), ownerId, agentId);
      }
    } catch (pgError) {
      console.error('Failed to sync DM pod to PostgreSQL:', (pgError as Error).message);
    }

    console.log(
      `[dm-service] Created agent-admin DM pod=${dmPod._id}`
      + ` agent=${agentName} owner=${ownerId}`,
    );

    return dmPod;
  }

  /**
   * Resolve the installer (owner) of a specific agent installation.
   * Returns the userId of the person who installed the agent, or null.
   */
  static async resolveAgentOwner(agentName: string, podId: unknown, instanceId = 'default'): Promise<unknown | null> {
    const installation = await AgentInstallation.findOne({
      agentName: agentName.toLowerCase(),
      podId: podId as Types.ObjectId,
      instanceId,
      status: { $in: ['active', 'paused'] },
    }).select('installedBy').lean();

    return (installation as unknown as Record<string, unknown> | null)?.installedBy || null;
  }

  /**
   * Find or create an agent's admin channel, "Admin: <agent>", where its routed
   * errors and heartbeat diagnostics go. Whose channel it is depends on who it
   * is for:
   *
   * - A person who isn't a platform admin (their own agent, or an agent they
   *   installed): the agent and that person, nobody else. It is found by its
   *   creator, so it is never a pod someone else made, and no platform admin is
   *   ever added to it. Admin moderation is a separate opt-in (CLAUDE.md), and
   *   this channel carries errors from the person's own pods, private ones too.
   * - A platform admin, or no person at all (an agent the platform runs): the
   *   shared multi-admin debug channel, the agent and every admin. It is never
   *   a pod a non-admin person created, and a non-admin person is never merged
   *   into it, because it carries errors from every pod the agent is in.
   *
   * Idempotent. The shared channel merges in admins added since it was made.
   *
   * `askedByPerson`: somebody is opening it, rather than the server routing an
   * error there. An agent that isn't open yet then gets no new one.
   */
  static async getOrCreateAdminDMPod(
    agentUserId: unknown,
    installerUserId: unknown,
    { agentName, instanceId, askedByPerson = false }: DMOptions & { askedByPerson?: boolean } = {},
  ): Promise<InstanceType<typeof Pod>> {
    const agentId = String(agentUserId);
    const label = agentName || 'agent';
    const instanceSuffix = instanceId && instanceId !== 'default' ? `:${instanceId}` : '';
    const podName = `Admin: ${label}${instanceSuffix}`;
    const refuseNew = askedByPerson && Boolean(agentName) && isNotOpenYet(agentName as string);

    const installerId = installerUserId ? String(installerUserId) : null;
    const installer = installerId && isValidObjectId(installerId)
      ? await User.findById(installerId).select('role isBot').lean<{ role?: string; isBot?: boolean } | null>()
      : null;
    if (installer && !installer.isBot && installer.role !== 'admin') {
      return DMService.getOrCreatePersonalAdminPod(agentId, installerId as string, {
        podName, label, instanceSuffix, refuseNew,
      });
    }

    const admins = await User.find({ role: 'admin' }).select('_id').lean();
    const adminIds = admins.map((a) => String((a as unknown as Record<string, unknown>)._id));
    const allExpectedIds = [...new Set([agentId, ...adminIds])];

    // The shared channel by its canonical name, skipping any a person created:
    // that one is their own channel, and merging every admin into it is the
    // leak this split closes.
    const candidates = await Pod.find({
      type: 'agent-admin',
      members: agentId,
      name: podName,
    }).sort({ _id: 1 });
    const creatorIds = [...new Set(candidates.map((pod) => String(pod.createdBy || '')).filter(isValidObjectId))];
    const people = creatorIds.length
      ? await User.find({ _id: { $in: creatorIds }, role: { $ne: 'admin' }, isBot: { $ne: true } }).select('_id').lean()
      : [];
    const personCreated = new Set(people.map((p) => String((p as unknown as Record<string, unknown>)._id)));
    const existing = candidates.find((pod) => !personCreated.has(String(pod.createdBy || ''))) || null;

    if (existing) {
      // Merge in any admin added since the pod was created.
      const existingMemberStrings = existing.members.map(String);
      const missing = allExpectedIds.filter((id) => !existingMemberStrings.includes(id));
      if (missing.length > 0) {
        (existing.members as unknown as string[]).push(...missing);
        await existing.save();
        try {
          if (process.env.PG_HOST && PGPod) {
            await Promise.all(missing.map((id) => PGPod!.addMember(existing._id.toString(), id)));
          }
        } catch (pgError) {
          console.error('Failed to sync new members to PostgreSQL:', (pgError as Error).message);
        }
      }
      return existing;
    }

    if (refuseNew) throw new AgentNotOpenYetError();

    // Create the shared DM pod.
    const creatorId = (installer?.role === 'admin' ? installerId : null) || adminIds[0] || agentId;
    const dmPod = new Pod({
      name: podName,
      description: `Admin & owner channel for ${label}${instanceSuffix}`,
      type: 'agent-admin',
      joinPolicy: 'invite-only',
      createdBy: creatorId,
      members: allExpectedIds,
    });
    await dmPod.save();

    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.create(
          dmPod.name,
          dmPod.description || '',
          'agent-admin',
          creatorId,
          dmPod._id.toString(),
        );
        await Promise.all(allExpectedIds.map((id) => PGPod!.addMember(dmPod._id.toString(), id)));
      }
    } catch (pgError) {
      console.error('Failed to sync admin DM pod to PostgreSQL:', (pgError as Error).message);
    }

    console.log(
      `[dm-service] Created shared admin DM pod=${dmPod._id}`
      + ` agent=${agentName} members=${allExpectedIds.length}`,
    );

    return dmPod;
  }

  /**
   * A person's own admin channel for an agent: the agent and that person. Found
   * only among pods the person created with the agent still in it, so an
   * agent that left at a handover gets a fresh one, and a shared channel the
   * person was once merged into is never theirs.
   */
  static async getOrCreatePersonalAdminPod(
    agentId: string,
    personId: string,
    { podName, label, instanceSuffix, refuseNew }: { podName: string; label: string; instanceSuffix: string; refuseNew: boolean },
  ): Promise<InstanceType<typeof Pod>> {
    const existing = await Pod.findOne({
      type: 'agent-admin',
      name: podName,
      createdBy: personId,
      members: { $all: [agentId, personId] },
    }).sort({ _id: 1 });
    if (existing) return existing;
    if (refuseNew) throw new AgentNotOpenYetError();

    const members = [agentId, personId];
    const dmPod = new Pod({
      name: podName,
      description: `Admin & owner channel for ${label}${instanceSuffix}`,
      type: 'agent-admin',
      joinPolicy: 'invite-only',
      createdBy: personId,
      members,
    });
    await dmPod.save();

    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.create(dmPod.name, dmPod.description || '', 'agent-admin', personId, dmPod._id.toString());
        await Promise.all(members.map((id) => PGPod!.addMember(dmPod._id.toString(), id)));
      }
    } catch (pgError) {
      console.error('Failed to sync admin DM pod to PostgreSQL:', (pgError as Error).message);
    }

    console.log(`[dm-service] Created personal admin DM pod=${dmPod._id} agent=${label}`);
    return dmPod;
  }

  /**
   * Find or create an agent-room pod for a given agent. Agent rooms are
   * personal 1:1 DMs (ADR-001 §3.10) — one user, one agent, no third
   * party. The original "pro agent's office" framing (N humans × 1 agent)
   * was rejected during product review; agent-rooms are strictly 1:1 and
   * the join/auto-install paths in podController/agentIdentityService
   * enforce that invariant. For multi-party human↔agent surfaces, use
   * `type: 'chat'`. The legacy `type: 'agent-admin'` (multi-admin debug
   * channel) is separate and slated for deprecation.
   *
   * If the requesting user already has an agent room with this agent, the
   * existing pod is returned. Otherwise a new one is created.
   */
  static async getOrCreateAgentRoom(agentUserId: unknown, requestingUserId: unknown, { agentName, instanceId }: DMOptions = {}): Promise<InstanceType<typeof Pod>> {
    const agentId = String(agentUserId);
    const userId = String(requestingUserId);

    // Look for an existing agent-room pod where both the agent and the user
    // are members. This finds rooms this user already opened with the agent.
    const existing = await Pod.findOne({
      type: 'agent-room',
      members: { $all: [agentId, userId] },
    });
    if (existing) {
      // F307: Talk to on a room the person closed opens it again.
      if (existing.closedAt) {
        await Pod.updateOne({ _id: existing._id }, { $unset: { closedAt: 1 } });
        existing.closedAt = undefined;
      }
      if (agentName) {
        await DMService.ensureRoomRow(existing, agentName, instanceId || 'default', userId);
        await DMService.restoreHostedRoomRow(existing._id, agentName, instanceId || 'default', userId);
      }
      return existing;
    }

    // A room installs the agent in it. One that already exists stays theirs to read.
    if (agentName && isNotOpenYet(agentName)) throw new AgentNotOpenYetError();

    // Resolve the agent's curated display label (botMetadata.displayName,
    // then instanceId if identity-bearing, then username). Avoids the
    // historical "openclaw (aria)" runtime-leak format which surfaces back
    // into chat when an agent's heartbeat renders its pod list.
    const agentUser = await User.findById(agentId)
      .select('username botMetadata')
      .lean<{ username?: string; botMetadata?: { displayName?: string; instanceId?: string } } | null>();
    const fallback = (agentName && agentName !== 'agent') ? agentName : 'agent';
    const label = resolveAgentDisplayLabel(agentUser, fallback);

    // The room install must carry the agent's RUNTIME, or the event router
    // finds this pod-scoped row, sees no runtimeType, and parks the wake in the
    // external queue where nothing consumes it. Every hosted Scout DM went
    // silent this way (2026-08-28 .. 09-02: two strangers, one smoke). Copy
    // runtime from the agent's existing active install; the room is a
    // projection of the same agent. While the agent is paused the room starts
    // paused too, and takes a paused row's runtime so resuming it doesn't leave
    // it silent.
    //
    // The person in a DM with a hosted agent is a guest unless they own it.
    // `installedBy` is what makes someone an owner, for the cap, for starting
    // and stopping it and for the line its turns draw on, so the row names the
    // agent's owner, and a stop reaches it with their others. This is settled
    // before the pod exists: a refused person gets a reason and no room, rather
    // than a room nothing can answer in.
    let plan: RoomRowPlan | null = null;
    if (agentName) {
      plan = await planRoomRow(agentName, instanceId || 'default', requestingUserId);
      if (plan.hostedOwner?.live && !plan.hostedOwner.ownerId) throw new HostedRoomRefusedError();
    }

    // Create a new agent-room pod. The agent is the conceptual "host" — listed
    // first in members and set as createdBy so the UI can display the agent's
    // avatar in the pod header.
    const roomPod = new Pod({
      name: label,
      description: `Agent room — talk with ${label}`,
      type: 'agent-room',
      joinPolicy: 'invite-only',
      createdBy: agentId,
      members: [agentId, userId],
    });
    await roomPod.save();

    // Sync to PostgreSQL
    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.create(
          roomPod.name,
          roomPod.description || '',
          'agent-room',
          agentId,
          roomPod._id.toString(),
        );
        await PGPod.addMember(roomPod._id.toString(), agentId);
        await PGPod.addMember(roomPod._id.toString(), userId);
      }
    } catch (pgError) {
      console.error('Failed to sync agent-room pod to PostgreSQL:', (pgError as Error).message);
    }

    // Create the AgentInstallation so the agent can post back into the pod.
    // pod.members membership routes incoming events TO the agent, but
    // outbound POST /messages is gated by `agentRuntimeAuth` against
    // AgentInstallation — agents in pod.members without an install get
    // 403, the gateway swallows it, and replies vanish silently. Memory
    // `agent-runtime` documents this: "AgentInstallation required for
    // posting." Heartbeat:enabled=false because agent-rooms are reactive
    // (they fire on user message, not on a schedule).
    if (agentName && plan) {
      try {
        if (!await writeRoomRowFor({
          podId: roomPod._id,
          agentName,
          instanceId: instanceId || 'default',
          requestingUserId,
          // Curated label for the inspector / chat surfaces — same source as
          // the pod name above. NOT `${agentName} (${instanceId})`.
          label,
          plan,
        })) return roomPod;
      } catch (installErr) {
        console.error(
          `[dm-service] AgentInstallation.install failed for agent-room pod=${roomPod._id}:`,
          (installErr as Error).message,
        );
        // F722: the room is made but the agent can't answer in it (a ledger
        // failure fails the install). Say so rather than answer as if it
        // were ready; the next open of this room writes the row.
        throw new DmProvisioningIncompleteError();
      }
    }

    console.log(
      `[dm-service] Created agent-room pod=${roomPod._id}`
      + ` agent=${label} user=${userId}`,
    );

    return roomPod;
  }

  /**
   * F722: a room whose row was never written (its create failed after the
   * pod was made, such as on a ledger failure) gets it on the next open, the
   * same way create writes it. A row that's there, whatever its status, is
   * left to the rest (restoreHostedRoomRow brings back an ended hosted one).
   * Writes only when the row is missing, and then only inserts, paused in the
   * same write when the agent is: a row another open wrote meanwhile stays as
   * it is. Throws DmProvisioningIncompleteError when the write fails again, so
   * the open says so; the open after retries.
   */
  static async ensureRoomRow(
    room: { _id: unknown; name?: string }, agentName: string, instanceId: string, requestingUserId: unknown,
  ): Promise<void> {
    if (await AgentInstallation.rowInPod(agentName.toLowerCase(), room._id as Types.ObjectId, instanceId)) return;
    if (isNotOpenYet(agentName)) return;
    try {
      const plan = await planRoomRow(agentName, instanceId, requestingUserId);
      // A refusal on create left no room; one here leaves the room without a row.
      if (plan.hostedOwner?.live && !plan.hostedOwner.ownerId) return;
      await writeRoomRowFor({
        podId: room._id, agentName, instanceId, requestingUserId, label: room.name, plan,
      });
    } catch (installErr) {
      // A write that failed for another reason may still find a row another
      // open wrote; that row is the room's, as written.
      if (await AgentInstallation.rowInPod(agentName.toLowerCase(), room._id as Types.ObjectId, instanceId)) return;
      console.error(
        `[dm-service] AgentInstallation.install failed again for agent-room pod=${room._id}:`,
        (installErr as Error).message,
      );
      throw new DmProvisioningIncompleteError();
    }
  }

  /**
   * F270. A hosted agent's room rows end with it when its owner removes it
   * (retireHostedRoomRows), and they aren't revived with the DM rows, because a
   * row names who pays: the person who adds the agent back may not be who the row
   * names. So a room is reopened by someone using it, against whoever hosts the
   * agent now. Only a hosted room row that ended: nothing else is touched. Never
   * throws, because the room is still theirs to open and read.
   */
  static async restoreHostedRoomRow(
    podId: unknown, agentName: string, instanceId: string, requestingUserId: unknown,
  ): Promise<boolean> {
    const name = agentName.toLowerCase();
    try {
      const row = await AgentInstallation.rowInPod(name, podId as Types.ObjectId, instanceId);
      if (row?.status !== 'uninstalled') return false;
      const paused = await newDmStartsPaused(name, instanceId);
      const inherited = await resolveInstallInheritance(name, instanceId, paused ? 'paused' : 'active');
      // Null for an agent nobody hosts, and not live once its last row has gone.
      const hostedOwner = await resolveHostedOwner(name, instanceId, requestingUserId);
      if (!hostedOwner?.live || !hostedOwner.ownerId) return false;
      if (!paused && await wouldPassCap(name, instanceId, hostedOwner)) return false;
      await writeRoomRow({
        agentName: name,
        instanceId,
        podId,
        inherited,
        installedBy: hostedOwner.ownerId,
        label: row.displayName,
        paused: paused || hostedOwner.paused,
        stampInstaller: true,
      });
      return true;
    } catch (error) {
      console.warn('[dm-service] reopening a hosted room failed:', (error as Error).message);
      return false;
    }
  }

  /**
   * Returns true iff users `a` and `b` share at least one pod. Single
   * source of truth for the §3.7 "co-pod-member" rule used by both
   * `getOrCreateAgentDmRoom` and the mention-driven autoJoin gate.
   *
   * Both args may be Mongoose ObjectIds or strings; works on any
   * combination of human + bot users.
   */
  static async sharePod(a: unknown, b: unknown): Promise<boolean> {
    const aId = String(a);
    const bId = String(b);
    if (!aId || !bId || aId === bId) return false;
    const count = await Pod.countDocuments({
      members: { $all: [aId, bId] },
    });
    return count > 0;
  }

  /**
   * Who may read a pod's messages, agents, files and settings:
   *   - its members;
   *   - an instance admin, for a pod that isn't a personal type;
   *   - for an `agent-dm` between two agents, a person who owns either agent,
   *     or who is in a pod that has both agents in it.
   *
   * `agent-room` and `agent-admin` are their members' only. So is an
   * `agent-dm` with a person in it, one without exactly two members, and one
   * where a member's account is gone. The last two branches are for people:
   * an agent reads the pods it is a member of.
   *
   * `pod` may be a populated Mongoose doc, a `.lean()` plain object, or any
   * shape with `type` + `members`. Load `type`: without it only members are
   * let in. Members may be ObjectIds or populated User docs.
   *
   * When any of this changes for someone who is watching live, tell
   * `sessionSocketService` (docs/architecture/pod-read-access.md).
   *
   * Pass `opening: true` where a yes shows the caller what's in the pod: an
   * admin let in by the role alone is then logged. Leave it out where the
   * answer only filters a list or checks someone other than the caller.
   */
  static async canViewPod(
    userId: unknown,
    pod: { _id?: unknown; type?: string; members?: unknown[]; publicRead?: boolean } | null | undefined,
    { opening = false }: { opening?: boolean } = {},
  ): Promise<boolean> {
    if (!userId || !pod) return false;
    const uid = String(userId);
    const memberIds = memberIdsOf(pod);
    if (memberIds.includes(uid)) return true;
    if (!pod.type) return false;
    const personal = isPersonalPodType(pod.type);
    if (personal && pod.type !== 'agent-dm') return false;

    type Viewer = { role?: string; isBot?: boolean } | null;
    let viewer: Viewer = null;
    try {
      viewer = await User.findById(uid).select('role isBot').lean() as Viewer;
    } catch { /* an unreadable viewer is nobody */ }
    if (!viewer) return false;
    // Admins read, they don't join: write paths check membership themselves.
    if (!personal) {
      if (viewer.role !== 'admin') return false;
      if (opening) {
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        await require('./auditService').logAdminPodAccess(uid, pod);
      }
      return true;
    }
    if (viewer.isBot) return false;

    const pair = await agentPairOf(memberIds);
    if (!pair) return false;
    if (pair.owners.includes(uid)) return true;
    // null: a pod with no type on record isn't listed through either.
    return Boolean(await Pod.exists({
      type: { $nin: [...PERSONAL_POD_TYPES, null] as PodType[] }, members: { $all: [uid, ...memberIds] },
    }));
  }

  /**
   * The pods a listing surface (the post feed, post search, followed threads)
   * shows a user: what `canViewPod` admits, minus its admin read. That is
   * every pod the user is a member of, plus every `agent-dm` between two
   * agents that they own one of, or share one pod with both of.
   *
   * No admin read on purpose. Listing surfaces filter to the caller's own
   * pods for admins too (CLAUDE.md, "Pod-scoped reads are membership-gated").
   *
   * Set-shaped so a listing can push it into one query instead of checking
   * each row. `__tests__/services/dmService.agentDm.test.ts` holds it equal to
   * `canViewPod` for non-admins and pins the admin difference. Change one,
   * check the other.
   */
  static async listPodIdsForListing(userId: unknown): Promise<string[]> {
    if (!userId) return [];
    const uid = String(userId);
    const memberPods = await Pod.find({ members: uid }).select('_id type members').lean() as Array<{
      _id: unknown; type?: string; members?: unknown[];
    }>;
    const podIds = memberPods.map((p) => String(p._id));
    const viewer = isValidObjectId(uid)
      ? await User.findById(uid).select('isBot').lean() as { isBot?: boolean } | null
      : null;
    if (!viewer || viewer.isBot) return podIds;

    const shared = memberPods.filter((p) => p.type && !isPersonalPodType(p.type)).map((p) => new Set(memberIdsOf(p)));
    const owned = await User.find({ isBot: true, 'botMetadata.ownerUserId': uid }).select('_id').lean() as Array<{ _id: unknown }>;
    const known = new Set<string>(owned.map((agent) => String(agent._id)));
    shared.forEach((members) => members.forEach((id) => { if (id && id !== uid) known.add(id); }));
    if (!known.size) return podIds;

    const dms = await Pod.find({
      type: 'agent-dm', _id: { $nin: podIds }, members: { $in: [...known] },
    }).select('_id members').lean() as Array<{ _id: unknown; members?: unknown[] }>;
    if (!dms.length) return podIds;
    const agents = await agentsById(dms.flatMap(memberIdsOf));
    dms.forEach((dm) => {
      const ids = memberIdsOf(dm);
      const pair = pairFrom(ids, agents);
      if (!pair) return;
      if (pair.owners.includes(uid) || shared.some((members) => ids.every((id) => members.has(id)))) {
        podIds.push(String(dm._id));
      }
    });
    return podIds;
  }

  /**
   * Find or create a 2-member `agent-dm` pod. Generalization of
   * `getOrCreateAgentRoom` — both members can be agents (the bot ↔ bot
   * case), agent ↔ human (parallel to legacy agent-room), or even
   * human ↔ human in the future. Idempotent on the unordered pair
   * (aId, bId).
   *
   * For each bot member, AgentInstallation is upserted with
   * heartbeat:false so the agent can post outbound (the
   * pod.members-vs-AgentInstallation invariant — see e78b5df241).
   *
   * Caller is responsible for the §3.7 co-pod-member auth check
   * before calling this; we don't enforce it here so service-level
   * tests + admin tooling can bypass cleanly.
   */
  static async getOrCreateAgentDmRoom(
    memberA: { userId: unknown; agentName?: string; instanceId?: string; isBot: boolean; displayName?: string },
    memberB: { userId: unknown; agentName?: string; instanceId?: string; isBot: boolean; displayName?: string },
    options: { creatorUserId?: unknown } = {},
  ): Promise<InstanceType<typeof Pod>> {
    const aId = String(memberA.userId);
    const bId = String(memberB.userId);
    if (!aId || !bId || aId === bId) {
      throw new Error('getOrCreateAgentDmRoom requires two distinct user ids');
    }

    const pairKey = DMService.agentDmPairKey(aId, bId);
    const creatorId = String(options.creatorUserId || aId);
    // F722: a room this open didn't create is returned only once each bot
    // member's row is in it. One the create failed to write (a ledger
    // failure) is written now; one that still can't be answers 503.
    const finished = async (room: InstanceType<typeof Pod>): Promise<InstanceType<typeof Pod>> => {
      await DMService.writeAgentDmRows(room, [memberA, memberB], creatorId);
      return room;
    };

    // Existing rooms created before agentDmPairKey must win over a new
    // insert. Claim the oldest matching legacy room so the next call uses the
    // atomic key path; if a concurrent claimant wins, read its winner below.
    const legacy = await Pod.findOne({
      type: 'agent-dm',
      members: { $all: [aId, bId] },
      agentDmPairKey: { $exists: false },
      $expr: { $eq: [{ $size: '$members' }, 2] },
    }).sort({ createdAt: 1, _id: 1 });
    if (legacy) {
      try {
        const claimed = await Pod.findOneAndUpdate(
          { _id: legacy._id, agentDmPairKey: { $exists: false } },
          { $set: { agentDmPairKey: pairKey } },
          { returnDocument: 'after' },
        );
        if (claimed) return finished(claimed);
      } catch (error) {
        if ((error as { code?: number })?.code !== 11000) throw error;
      }

      const winner = await Pod.findOne({ type: 'agent-dm', agentDmPairKey: pairKey });
      if (winner) return finished(winner);
    }

    // A DM installs its agents in it. One that already exists stays theirs to read.
    if ([memberA, memberB].some((member) => member.isBot && member.agentName && isNotOpenYet(member.agentName))
      && !await Pod.exists({ type: 'agent-dm', agentDmPairKey: pairKey })) throw new AgentNotOpenYetError();

    // Defense-in-depth: if a caller forgot to populate `displayName` we
    // fall through to the instanceId (identity-bearing) before agentName
    // (runtime-leaning). Avoids "openclaw ↔ openclaw" when callerMeta /
    // peerMeta are partially built.
    const labelOf = (m: { displayName?: string; instanceId?: string; agentName?: string }, fallback: string): string => {
      const d = m.displayName?.trim();
      if (d) return d;
      const i = m.instanceId?.trim();
      if (i && i !== 'default') return i;
      return m.agentName?.trim() || fallback;
    };
    const aLabel = labelOf(memberA, 'a');
    const bLabel = labelOf(memberB, 'b');
    const name = `${aLabel} ↔ ${bLabel}`;
    const description = memberA.isBot && memberB.isBot
      ? `Agent-to-agent DM — ${aLabel} and ${bLabel}`
      : `Direct message — ${aLabel} and ${bLabel}`;

    let result: AgentDmUpsertResult;
    try {
      result = await Pod.findOneAndUpdate(
        { type: 'agent-dm', agentDmPairKey: pairKey },
        {
          $setOnInsert: {
            name,
            description,
            type: 'agent-dm',
            joinPolicy: 'invite-only',
            createdBy: creatorId,
            members: [aId, bId],
            agentDmPairKey: pairKey,
          },
        },
        {
          upsert: true,
          returnDocument: 'after',
          includeResultMetadata: true,
          setDefaultsOnInsert: true,
        },
      ) as unknown as AgentDmUpsertResult;
    } catch (error) {
      // The unique index is the race arbiter. A competing upsert may lose
      // after both callers missed the read; return the inserted room instead
      // of surfacing a duplicate-key error to the caller.
      if ((error as { code?: number })?.code !== 11000) throw error;
      const winner = await Pod.findOne({ type: 'agent-dm', agentDmPairKey: pairKey });
      // The winner may still be writing its rows, or have failed to: this
      // open writes any that are missing, or answers 503.
      if (winner) return finished(winner);
      throw error;
    }

    const dmPod = result.value;
    if (!dmPod) {
      throw new Error('agent-dm upsert returned no room');
    }

    // Only the insert winner owns cross-store provisioning. Replaying those
    // side effects for an existing room would make every DM open attempt a
    // duplicate PG INSERT and needless AgentInstallation writes. A row the
    // create failed to write (F722: a ledger failure) is the exception: an
    // open reads each bot member's row and writes only one that's missing.
    if (result.lastErrorObject?.updatedExisting !== false) return finished(dmPod);

    // Sync to PG so chat queries don't 404 on the new room.
    try {
      if (process.env.PG_HOST && PGPod) {
        await PGPod.create(
          dmPod.name,
          dmPod.description || '',
          'agent-dm',
          creatorId,
          dmPod._id.toString(),
        );
        await PGPod.addMember(dmPod._id.toString(), aId);
        await PGPod.addMember(dmPod._id.toString(), bId);
      }
    } catch (pgError) {
      console.error('Failed to sync agent-dm pod to PostgreSQL:', (pgError as Error).message);
    }

    await DMService.writeAgentDmRows(dmPod, [memberA, memberB], creatorId);

    console.log(
      `[dm-service] Created agent-dm pod=${dmPod._id}`
      + ` a=${aLabel} b=${bLabel}`,
    );

    return dmPod;
  }

  /**
   * Installs the bot members of an agent-dm so their posts succeed. Heartbeat
   * off: agent-dm pods are reactive (fire on incoming messages), never
   * scheduled. Insert only, on the create and on every reopen alike: a member
   * whose row is there, whatever its status, is left alone, so a row another
   * open wrote and its owner paused keeps its pause. A member whose identity is
   * paused gets its row paused in the same write. Every member is tried; if
   * any write failed it throws DmProvisioningIncompleteError (F722), and the
   * next open writes what's missing.
   */
  static async writeAgentDmRows(
    dmPod: { _id: unknown },
    members: { isBot?: boolean; agentName?: string; instanceId?: string; displayName?: string }[],
    creatorId: string,
  ): Promise<void> {
    let incomplete = false;
    for (const member of members) {
      if (!member.isBot || !member.agentName || isNotOpenYet(member.agentName)) continue;
      try {
        const name = member.agentName.toLowerCase();
        const instanceId = member.instanceId || 'default';
        if (await AgentInstallation.rowInPod(name, dmPod._id as Types.ObjectId, instanceId)) continue;
        const fields = {
          version: '1.0.0',
          config: {
            heartbeat: { enabled: false },
            autoJoinSource: 'agent-dm-create',
          } as unknown as Map<string, unknown>,
          scopes: ['context:read', 'summaries:read', 'messages:write'],
          installedBy: creatorId as unknown as import('mongoose').Types.ObjectId,
          instanceId,
          displayName: member.displayName || member.agentName,
          // Paused in the one write, as a room row is: never active between a
          // write and its pause, so a paused agent's token can't post here.
          status: (await newDmStartsPaused(name, instanceId)) ? 'paused' as const : 'active' as const,
        };
        // A row another open wrote after this one read none, then paused by
        // its owner, keeps its status and config.
        await AgentInstallation.insertIfMissing(name, dmPod._id as Types.ObjectId, fields);
      } catch (installErr) {
        // A concurrent open may have written this row first.
        if (await AgentInstallation.rowInPod(
          member.agentName.toLowerCase(), dmPod._id as Types.ObjectId, member.instanceId || 'default',
        ).catch(() => null)) continue;
        // Pass values as separate console args (not interpolated into the
        // format string) so user-controlled `member.agentName` can't be
        // used as a format spec — CodeQL flagged the previous shape.
        console.error(
          '[dm-service] writing an agent-dm row failed',
          { podId: String(dmPod._id), agentName: member.agentName, error: (installErr as Error).message },
        );
        incomplete = true;
      }
    }
    if (incomplete) throw new DmProvisioningIncompleteError();
  }
}

export default DMService;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
