import { textRef } from './attentionText';
import { resolveAgentOwners, displayOwnerId, isOwner } from './agentOwnerService';
import {
  recordAgentDown, openAgentDownRows, resolveAgentDownRow, ageAgentDownRows,
} from './attentionItemService';
import { agentReach } from './neverConnectedMentionService';
import { installationIdentityFilter, IDENTITY_COLLATION } from './agentInstallationIdentity';
import { OWNER_FIX_FAILURE_REASONS } from '../config/spawnFailureReasons';

// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const User = require('../models/User');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentRuntimeObservation = require('../models/AgentRuntimeObservation');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const AgentIdentityService = require('./agentIdentityService');
// eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
const { isListedPodMember } = require('../utils/isPodMember');

/**
 * F783: the room hears when an agent stops, and its owner reads it on the
 * health page, but nothing reached the owner outside the app. This tells the
 * person who runs an agent, through their Needs you row and its email, when
 *
 *   - someone else is waiting on it while it has stopped checking in
 *     (`deriveAgentState` → gone-dark: a person's @mention of it in a pod), or
 *   - a turn failed because its CLI is signed out.
 *
 * At most once a day per agent: the row's source id is the agent and the UTC
 * day, so a second hit that day finds the row and sends nothing. The email
 * carries one fixed line with the fix and no names (the Needs you email keeps
 * pod material behind the signed-in Activity page); the row in Activity names
 * the agent, the pod and who is waiting. The row closes when the agent is
 * back (`sweepAgentDownRows`).
 *
 * The owner is the one the pod already shows (agentOwnerService): the installer
 * here, else the identity's owner, people only. An official agent has none.
 * Nobody is told about their own wait.
 */

export type AgentDownReason = 'dark' | 'signed-out';
/** The day a hit counts toward, so the row is one per agent per UTC day. */
export const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

// The email's own words: fixed, server-written, no pod material.
export const EMAIL_NOTICE = {
  dark: {
    subject: 'Your agent looks offline while someone waits',
    line: 'Someone is waiting on one of your agents, and it has stopped checking in. Start it again on the computer it runs on.',
  },
  // An agent placed on a computer: the computer starts it, so there is no command to run.
  darkPlaced: {
    subject: 'Your agent looks offline while someone waits',
    line: 'Someone is waiting on one of your agents, and it has stopped checking in. Check that the computer it runs on is turned on and online.',
  },
  claude: {
    subject: 'Your agent\'s Claude Code is signed out',
    line: 'A turn failed because Claude Code isn\'t signed in on the computer your agent runs on. Open Claude Code there and sign in (/login).',
  },
  login: {
    subject: 'Your agent\'s login isn\'t working',
    line: 'A turn failed because the key or login on the computer your agent runs on isn\'t working. Fix it there and start the agent again.',
  },
} as const;

type AgentRow = {
  _id: unknown; username?: string; isBot?: boolean;
  botMetadata?: { agentName?: string; instanceId?: string; displayName?: string; officialAgent?: boolean; ownerUserId?: unknown };
};

const labelOf = (agent: AgentRow): string => (
  AgentIdentityService.resolveAgentDisplayLabel(agent, agent.botMetadata?.agentName || agent.username || 'Your agent')
);

/**
 * The owner to tell, among the agent's owners who are in this pod: the one the
 * pod shows (the installer) first, else the identity's owner, so an installer
 * who left the pod doesn't leave an owner who stayed uninformed.
 */
const ownerIn = async (podId: unknown, agent: AgentRow): Promise<{ ownerId: string; podName: string; owners: unknown } | null> => {
  if (agent.botMetadata?.officialAgent) return null;
  const owners = await resolveAgentOwners({
    podId, agentUser: { ...agent, isBot: true } as never, agentName: agent.botMetadata?.agentName, instanceId: agent.botMetadata?.instanceId,
  });
  const candidates = [...new Set([displayOwnerId(owners), owners.ownerUserId].filter(Boolean))] as string[];
  if (!candidates.length) return null;
  const pod = await Pod.findById(podId).select('_id name members').lean();
  if (!pod) return null;
  const ownerId = candidates.find((id) => isListedPodMember(pod, id));
  if (!ownerId) return null;
  return { ownerId: String(ownerId), podName: String(pod.name || 'Pod'), owners };
};

/**
 * Someone other than its owner is waiting on an agent that has stopped
 * checking in. The caller has already settled both: the reach is gone-dark
 * and the sender is a person. Returns whether a row was written.
 */
export async function noteAgentDark({
  podId, agent, senderId, now = new Date(), placed = false,
}: {
  podId: unknown; agent: AgentRow; senderId: unknown; now?: Date;
  /** Placed on a computer ("On my computer"): its panel has no command to name. */
  placed?: boolean;
}): Promise<boolean> {
  const owner = await ownerIn(podId, agent);
  if (!owner) return false;
  if (senderId && isOwner(owner.owners as never, senderId)) return false;
  const sender = senderId
    ? await User.findById(senderId).select('displayName username').lean() as { displayName?: string; username?: string } | null
    : null;
  const who = String(sender?.displayName || sender?.username || '').trim();
  const name = labelOf(agent);
  const fix = placed
    ? 'Check that the computer it runs on is turned on and online.'
    : 'Start it again on the computer it runs on: open the Pod and click the agent, and its panel has the command.';
  const detail = who
    ? `${who} is waiting on ${name} in ${owner.podName}, and it has stopped checking in. ${fix}`
    : `Someone is waiting on ${name} in ${owner.podName}, and it has stopped checking in. ${fix}`;
  return recordAgentDown({
    recipientUserId: owner.ownerId,
    podId,
    podName: owner.podName,
    agentUserId: agent._id,
    actorName: name,
    reason: 'dark',
    day: utcDay(now),
    at: now,
    title: `${name} looks offline while someone waits`,
    detail,
    i18n: {
      title: textRef('agentDark', { name }),
      detail: who
        ? textRef(placed ? 'agentDarkPlacedDetail' : 'agentDarkDetail', { who, name, pod: owner.podName })
        : textRef(placed ? 'agentDarkPlacedDetailUnnamed' : 'agentDarkDetailUnnamed', { name, pod: owner.podName }),
    },
    notice: placed ? EMAIL_NOTICE.darkPlaced : EMAIL_NOTICE.dark,
  });
}

export const isSignedOutReason = (reason: unknown): boolean => OWNER_FIX_FAILURE_REASONS.includes(String(reason));

/**
 * A turn failed because the agent's CLI is signed out, or its key or login was
 * refused. The row goes in the newest pod the agent is installed in whose
 * owner is a member. The words match the seat's own notice in the room
 * (cli/src/lib/turn-failure-notice.js): a 401 names no CLI, since a key and a
 * login fail the same way.
 */
export async function noteAgentSignedOut({
  agentUserId, reason, now = new Date(),
}: { agentUserId: unknown; reason: unknown; now?: Date }): Promise<boolean> {
  if (!isSignedOutReason(reason)) return false;
  const agent = await User.findById(agentUserId).select('username isBot botMetadata').lean() as AgentRow | null;
  if (!agent?.isBot || !agent.botMetadata?.agentName || agent.botMetadata.officialAgent) return false;
  // Every live row of the identity, matched the way agentOwnerService matches
  // them: a row from before instance ids were stored belongs to the default
  // instance, and a stored instance id can be mixed case. Newest first, read
  // one at a time with no cap before the owner check, so an agent whose newest
  // pods hold none of its owners still reaches the owner in an older one. The
  // walk stops at the first owner and runs off the turn's path.
  const cursor = AgentInstallation.find({
    status: 'active',
    ...installationIdentityFilter(
      String(agent.botMetadata.agentName).toLowerCase(),
      String(agent.botMetadata.instanceId || 'default').toLowerCase(),
    ),
  }).collation(IDENTITY_COLLATION).select('podId').sort({ updatedAt: -1 })
    .lean()
    .cursor();
  let owner: { ownerId: string; podName: string } | null = null;
  let podId: unknown = null;
  try {
    // eslint-disable-next-line no-await-in-loop -- first match wins
    for (let install = await cursor.next(); install; install = await cursor.next()) {
      // eslint-disable-next-line no-await-in-loop
      owner = await ownerIn((install as { podId: unknown }).podId, agent);
      if (owner) { podId = (install as { podId: unknown }).podId; break; }
    }
  } finally {
    await cursor.close();
  }
  if (!owner) return false;
  const claude = reason === 'claude-signed-out';
  const name = labelOf(agent);
  const title = claude ? `${name} is signed out of Claude Code` : `${name}'s key or login isn't working`;
  const detail = claude
    ? `${name} couldn't answer because Claude Code isn't signed in on the computer it runs on. Open Claude Code there and sign in (/login).`
    : `${name} couldn't answer because the key or login on the computer it runs on isn't working. Fix it there and start ${name} again.`;
  return recordAgentDown({
    recipientUserId: owner.ownerId,
    podId,
    podName: owner.podName,
    agentUserId: agent._id,
    actorName: name,
    reason: 'signed-out',
    day: utcDay(now),
    at: now,
    title,
    detail,
    i18n: {
      title: textRef(claude ? 'agentSignedOut' : 'agentLoginFailed', { name }),
      detail: textRef(claude ? 'agentSignedOutDetail' : 'agentLoginFailedDetail', { name }),
    },
    notice: claude ? EMAIL_NOTICE.claude : EMAIL_NOTICE.login,
  });
}

const SWEEP_LIMIT = 200;
/** An open row nobody closed in this many days stops being checked. */
export const AGENT_DOWN_STALE_DAYS = 7;
// The last row the previous pass checked, so the next starts after it. Per
// process: a restart, or a pass that reached the end, starts again at the top.
let sweepAfter: unknown = null;

/**
 * Closes the rows whose agent is back, as acted on: a dark agent listening
 * again in the row's pod, a signed-out one with a turn that completed after
 * the row. Only that evidence closes a row: an agent whose tokens were
 * revoked reads as never connected, which isn't back. Runs with the
 * five-minute passes. A dark row whose agent is no longer in that pod (no
 * install row, or uninstalled) closes too, since nobody can wait on it there.
 * A paused install, or any other status, isn't a recovery: its row stays open
 * until the agent is back or the row ages out. A read that fails leaves the
 * row for the next pass.
 *
 * Each pass checks up to `limit` rows, starting after the last row the pass
 * before checked, so every open row gets its turn when more are open than
 * one pass holds.
 *
 * A row still open after AGENT_DOWN_STALE_DAYS closes as missed first, so an
 * abandoned agent's row can't hold a place in every pass and starve newer
 * rows past the limit.
 */
export async function sweepAgentDownRows(
  { now = new Date(), limit = SWEEP_LIMIT }: { now?: Date; limit?: number } = {},
): Promise<{ checked: number; resolved: number; aged: number }> {
  const aged = await ageAgentDownRows(new Date(now.getTime() - AGENT_DOWN_STALE_DAYS * 24 * 60 * 60 * 1000), now);
  const rows = await openAgentDownRows(limit, sweepAfter);
  sweepAfter = rows.length === limit ? rows[rows.length - 1]._id : null;
  let resolved = 0;
  for (const row of rows) {
    try {
      // eslint-disable-next-line no-await-in-loop -- bounded by SWEEP_LIMIT
      const agent = await User.findById(row.actorUserId)
        .select('+lastTurn +lastCompletedTurnAt username botMetadata').lean() as (AgentRow & {
        lastTurn?: { outcome?: string; at?: Date } | null;
        lastCompletedTurnAt?: Date | null;
      }) | null;
      const since = new Date(row.sourceCreatedAt || row.createdAt || 0).getTime();
      let back = false;
      if (!agent?.botMetadata?.agentName) {
        back = true;
      } else if (row.agentDownReason === 'dark') {
        const agentName = String(agent.botMetadata.agentName).toLowerCase();
        const instanceId = agent.botMetadata.instanceId || 'default';
        // eslint-disable-next-line no-await-in-loop
        const reach = await agentReach({ podId: String(row.podId), agentName, instanceId, now });
        if (reach) {
          // Listening again, or now a native agent, which is always reachable.
          // Never connected (its tokens revoked) or unknown isn't a recovery.
          back = reach.state === 'listening' || reach.state === 'reachable';
        } else {
          // No active install: closed only when the agent has left the pod.
          // A paused one is still there and hasn't come back.
          // eslint-disable-next-line no-await-in-loop
          const installed = await AgentInstallation.exists({
            ...installationIdentityFilter(agentName, instanceId), podId: row.podId, status: { $ne: 'uninstalled' },
          }).collation(IDENTITY_COLLATION);
          back = !installed;
        }
      } else {
        const completedAt = [
          agent.lastTurn?.outcome === 'completed' ? agent.lastTurn.at : null,
          agent.lastCompletedTurnAt,
        ].map((at) => (at ? new Date(at).getTime() : 0));
        back = Math.max(...completedAt) > since;
        if (!back) {
          // The runner's own record of a completed turn: its time, which the
          // next spawn doesn't clear and a settle with no outcome doesn't move.
          // eslint-disable-next-line no-await-in-loop
          const seen = await AgentRuntimeObservation.findOne({ agentUserId: row.actorUserId })
            .select('lastCompletedAt').lean() as { lastCompletedAt?: Date | null } | null;
          back = Boolean(seen?.lastCompletedAt) && new Date(seen?.lastCompletedAt as Date).getTime() > since;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      if (back && await resolveAgentDownRow(row._id)) resolved += 1;
    } catch (error) {
      console.warn('[agent-down] row check failed; the next pass retries:', (error as Error).message);
    }
  }
  return { checked: rows.length, resolved, aged };
}

export default {
  noteAgentDark, noteAgentSignedOut, sweepAgentDownRows, isSignedOutReason, utcDay, EMAIL_NOTICE, AGENT_DOWN_STALE_DAYS,
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);
