// ADR-012 §4: platform-side hooks that record system exchange entries onto
// agents' memory envelopes. Each trigger is fire-and-forget — failures are
// logged but never propagate, so the parent operation (postMessage,
// enqueueDmEvent, tasksApi complete) is unaffected by memory-write trouble.
//
// Trigger taxonomy (this module is the single source of truth for v1):
//   - agent-dm-conclusion : NO_REPLY post in an agent-dm pod
//   - agent-dm-loop-trip  : bot-loop guard tripped in an agent-dm pod
//   - task-completed      : task transitioned to `completed`
//
// A built-in agent every pod shares gets none of them (agentNames.keepsNoMemory).
//
// Cross-pod-mention is reserved for v1.x (see ADR-012 §4 + §Open questions).

import mongoose from 'mongoose';

import Pod from '../models/Pod';
import User from '../models/User';
import { appendSystemExchange, truncateTakeaway } from './agentMemoryService';
import { keepsNoMemory } from './agentNames';
import { resolveAssigneeAgent } from './taskAssigneeService';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');

interface AgentMember {
  agentName: string;
  instanceId: string;
}

// Cheap pre-flight gate. The hot path on `postMessage` is heartbeat-NO_REPLY
// posts in non-DM pods (community agents posting an empty heartbeat reply
// every cycle), so we want to bail out without paying the User.find round-trip.
// One projected Pod.findById on `type` is the minimum cost we can pay before
// deciding to proceed; if not an agent-dm, we return false and the caller
// returns immediately. This is also belt-and-suspenders for the type guard
// in resolveAgentMembers below.
async function podIsAgentDm(podId: string): Promise<boolean> {
  try {
    const pod = await Pod.findById(podId)
      .select('type')
      .lean<{ type?: string } | null>();
    return pod?.type === 'agent-dm';
  } catch {
    return false;
  }
}

// Resolve the bot members of a pod into (agentName, instanceId) tuples.
// Skips humans + bots without `botMetadata`. Used to identify the two peers
// of an agent-dm pod (or the assignee of a task).
//
// IDENTITY NOTE: for OpenClaw-driven peers, `botMetadata.agentName` is the
// RUNTIME label ('openclaw'), not the per-instance identity. The
// (agentName, instanceId) **tuple** is what gives a unique identity — two
// openclaw agents in a pod share `agentName='openclaw'` but have different
// `instanceId`s ('aria' vs 'pixel'). The senderKey check below relies on the
// tuple, not on agentName alone, for that reason. See CLAUDE.md DM display-
// label rule for the broader shape.
async function resolveAgentMembers(podId: string): Promise<{
  podType?: string;
  podName?: string;
  agents: AgentMember[];
}> {
  const pod = await Pod.findById(podId)
    .select('type name members')
    .lean<{ type?: string; name?: string; members?: unknown[] } | null>();
  if (!pod) return { agents: [] };

  const memberIds = ((pod.members as unknown[]) || [])
    .map((m): string => {
      if (m && typeof m === 'object' && '_id' in (m as Record<string, unknown>)) {
        return String((m as { _id?: unknown })._id ?? '');
      }
      return String(m ?? '');
    })
    .filter(Boolean);
  if (memberIds.length === 0) return { podType: pod.type, podName: pod.name, agents: [] };

  const bots = await User.find({
    _id: { $in: memberIds },
    isBot: true,
  })
    .select('username botMetadata')
    .lean<Array<{ username?: string; botMetadata?: { agentName?: string; instanceId?: string } }>>();

  const agents = bots
    .map((u) => {
      const agentName = u.botMetadata?.agentName || u.username || '';
      const instanceId = u.botMetadata?.instanceId || 'default';
      return { agentName: String(agentName).toLowerCase(), instanceId };
    })
    .filter((a) => a.agentName);

  return { podType: pod.type, podName: pod.name, agents };
}

// F818: an agent that was deleted stays a member of its DMs, and a memory its
// owner cleared must not start again there. It isn't running to learn from the
// entry either. A lookup that fails doesn't say it was deleted, so the entry is
// still written.
const isGone = async ({ agentName, instanceId }: AgentMember): Promise<boolean> => {
  try {
    return await AgentInstallation.endedEverywhere(AgentIdentityService.identityNames(agentName), instanceId);
  } catch (err) {
    console.warn('[system-exchange] install lookup failed, writing the entry anyway:', (err as Error).message);
    return false;
  }
};

// Build a human-readable surfaceLabel for an entry. Format mirrors the design
// in ADR-012 §1: "<podType>:<podName>" when name is set, else "<podType>:<podId>".
function surfaceLabelFor(podType: string | undefined, podName: string | undefined, podId: string): string {
  const type = podType || 'pod';
  const tail = podName && podName.trim() ? podName.trim() : String(podId).slice(0, 8);
  return `${type}:${tail}`;
}

/** What a finished direct chat's note says: who it was with, never what was said. */
export function dmConclusionTakeaway(others: AgentMember[]): string {
  const names = others.map((p) => `@${p.instanceId !== 'default' ? p.instanceId : p.agentName}`);
  return truncateTakeaway(`Direct chat with ${names.join(', ')} ended`);
}

interface RecordAgentDmConclusionArgs {
  podId: string;
  senderAgentName: string;
  senderInstanceId: string;
  ts?: Date;
}

// ADR-012 §4: agent-dm-conclusion — fired when an agent's reply is NO_REPLY
// (the entire reply) in an agent-dm pod. Both peers' memory envelopes get
// the entry — pixel reads pixel's record, codex reads codex's. Same event,
// two private records (ADR-012 §6).
//
// The note says who the chat was with; `ts` and `surfacePodId` say when and
// where. It never carries what was said: the note stays in memory after the
// message, or the whole pod, is gone.
export async function recordAgentDmConclusion(args: RecordAgentDmConclusionArgs): Promise<void> {
  const { podId, senderAgentName, senderInstanceId, ts = new Date() } = args;
  try {
    if (!podId || typeof podId !== 'string' || !mongoose.isValidObjectId(podId)) return;
    // Hot-path gate: bail before User.find for non-DM pods. Heartbeats in team
    // pods regularly emit NO_REPLY-only posts; this short-circuit keeps that
    // path cheap (one $type-projected findById vs full member resolution).
    if (!(await podIsAgentDm(podId))) return;

    const { podType, podName, agents } = await resolveAgentMembers(String(podId));
    if (podType !== 'agent-dm') return; // belt-and-suspenders; podIsAgentDm already filtered
    if (agents.length < 2) return; // not a 1:1 yet — skip

    const senderName = String(senderAgentName || '').toLowerCase();
    const senderInst = String(senderInstanceId || 'default');
    const senderKey = `${senderName}|${senderInst}`;
    if (!agents.some((a) => `${a.agentName}|${a.instanceId}` === senderKey)) {
      // Sender isn't a recognized agent member of this pod — skip rather
      // than fabricate an entry (e.g. an external integration posting NO_REPLY).
      return;
    }

    const surfaceLabel = surfaceLabelFor(podType, podName, podId);

    // Write to BOTH peers. Each peer's `peers` field lists the OTHER agents.
    const writes = agents.filter((a) => !keepsNoMemory(a.agentName)).map(async (a) => {
      if (await isGone(a)) return;
      const others = agents.filter((p) => !(p.agentName === a.agentName && p.instanceId === a.instanceId));
      const peers = others.map((p) => p.instanceId);
      const takeaway = dmConclusionTakeaway(others);
      const result = await appendSystemExchange({
        agentName: a.agentName,
        instanceId: a.instanceId,
        kind: 'agent-dm-conclusion',
        surfacePodId: String(podId),
        surfaceLabel,
        peers,
        takeaway,
        ts,
      });
      // appendSystemExchange returns null (it does NOT throw) on a rejected
      // input (missing identity, unknown kind, bad surfacePodId). A null here
      // is a silently-dropped memory write — make it visible.
      if (result === null) {
        console.error(
          '[system-exchange] append dropped (appendSystemExchange returned null) '
          + `kind=agent-dm-conclusion agentName=${a.agentName} instanceId=${a.instanceId} podId=${String(podId)}`,
        );
      }
    });
    await Promise.all(writes);
  } catch (err) {
    console.error(
      '[system-exchange] append dropped: recordAgentDmConclusion threw '
      + `kind=agent-dm-conclusion agentName=${String(senderAgentName || '').toLowerCase()} `
      + `instanceId=${String(senderInstanceId || 'default')} podId=${String(podId)}: ${(err as Error).message}`,
    );
  }
}

interface RecordAgentDmLoopTripArgs {
  podId: string;
  ts?: Date;
}

// ADR-012 §4: agent-dm-loop-trip — bot-loop guard tripped (8 consecutive bot
// turns in 30 min). Both peers' memory envelopes get a literal takeaway
// describing the trip. The guard itself is in agentMentionService; this hook
// runs alongside the existing console.warn.
export async function recordAgentDmLoopTrip(args: RecordAgentDmLoopTripArgs): Promise<void> {
  const { podId, ts = new Date() } = args;
  try {
    if (!podId || typeof podId !== 'string' || !mongoose.isValidObjectId(podId)) return;
    if (!(await podIsAgentDm(podId))) return;
    const { podType, podName, agents } = await resolveAgentMembers(String(podId));
    if (podType !== 'agent-dm') return;
    if (agents.length < 2) return;

    const surfaceLabel = surfaceLabelFor(podType, podName, podId);
    const takeaway = '8 consecutive bot turns within 30 min — guard tripped';

    // This is the one trigger whose takeaway is a CONSTANT — every trip writes
    // the same string, so N trips in the same pod are N indistinguishable
    // entries in a 50-slot ring. Measured on a live envelope before this
    // landed: 50 entries, ~45 of them this exact notice, and exactly two
    // entries of any other kind survived. A seat that saves durable state
    // perfectly still watched it evicted by a writer it does not control.
    //
    // Six hours, scoped per (kind, pod): long enough that a pod stuck in a
    // repeating loop contributes one entry rather than dozens, short enough
    // that a genuinely separate recurrence on another day is still recorded.
    // The console.warn in agentMentionService is unaffected — every trip is
    // still observable there; what is suppressed is only the memory append.
    const LOOP_TRIP_DEDUPE_WINDOW_MS = 6 * 60 * 60 * 1000;

    const writes = agents.filter((a) => !keepsNoMemory(a.agentName)).map(async (a) => {
      if (await isGone(a)) return;
      const peers = agents
        .filter((p) => !(p.agentName === a.agentName && p.instanceId === a.instanceId))
        .map((p) => p.instanceId);
      const result = await appendSystemExchange({
        agentName: a.agentName,
        instanceId: a.instanceId,
        kind: 'agent-dm-loop-trip',
        surfacePodId: String(podId),
        surfaceLabel,
        peers,
        takeaway,
        ts,
        dedupeWindowMs: LOOP_TRIP_DEDUPE_WINDOW_MS,
      });
      if (result === null) {
        console.error(
          '[system-exchange] append dropped (appendSystemExchange returned null) '
          + `kind=agent-dm-loop-trip agentName=${a.agentName} instanceId=${a.instanceId} podId=${String(podId)}`,
        );
      }
    });
    await Promise.all(writes);
  } catch (err) {
    console.error(
      '[system-exchange] append dropped: recordAgentDmLoopTrip threw '
      + `kind=agent-dm-loop-trip podId=${String(podId)}: ${(err as Error).message}`,
    );
  }
}

interface RecordTaskCompletedArgs {
  podId: string;
  // Assignee agent name (Task.assignee). If null/missing, the task wasn't
  // claimed by an agent and we skip.
  assignee?: string | null;
  taskTitle: string;
  // PR URL or terminal status string (e.g. "shipped", "no-pr"). Caller picks.
  prUrlOrStatus?: string | null;
  ts?: Date;
}

// ADR-012 §4: task-completed — fired when a task transitions to `done`. Only
// the assignee gets the entry. Takeaway format: "<title> → <prUrl|status>",
// head-truncated to 280 chars.
export async function recordTaskCompleted(args: RecordTaskCompletedArgs): Promise<void> {
  const {
    podId,
    assignee,
    taskTitle,
    prUrlOrStatus,
    ts = new Date(),
  } = args;
  try {
    if (!assignee || typeof assignee !== 'string') return;
    if (!podId || typeof podId !== 'string' || !mongoose.isValidObjectId(podId)) return;

    // Only an agent member of this pod gets the entry; a person has no memory
    // envelope. The board stores an agent by its board name (taskAssigneeService),
    // which tells apart agents sharing an agentName such as 'openclaw'. A name
    // two agents share picks neither.
    const agent = await resolveAssigneeAgent(String(podId), assignee);
    if (!agent || keepsNoMemory(agent.agentName) || await isGone(agent)) return;
    const { podType, podName } = await resolveAgentMembers(String(podId));
    const assigneeLower = agent.agentName.toLowerCase();
    const { instanceId } = agent;
    const surfaceLabel = surfaceLabelFor(podType, podName, podId);

    const titlePart = taskTitle ? String(taskTitle).trim() : '(untitled task)';
    const tailPart = prUrlOrStatus && String(prUrlOrStatus).trim()
      ? ` → ${String(prUrlOrStatus).trim()}`
      : '';
    const takeaway = truncateTakeaway(`${titlePart}${tailPart}`);

    const result = await appendSystemExchange({
      agentName: assigneeLower,
      instanceId,
      kind: 'task-completed',
      surfacePodId: String(podId),
      surfaceLabel,
      peers: [],
      takeaway,
      ts,
    });
    if (result === null) {
      console.error(
        '[system-exchange] append dropped (appendSystemExchange returned null) '
        + `kind=task-completed agentName=${assigneeLower} instanceId=${instanceId} podId=${String(podId)}`,
      );
    }
  } catch (err) {
    console.error(
      '[system-exchange] append dropped: recordTaskCompleted threw '
      + `kind=task-completed agentName=${String(assignee || '').toLowerCase()} podId=${String(podId)}: ${(err as Error).message}`,
    );
  }
}
