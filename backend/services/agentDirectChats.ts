/**
 * Ending an agent's direct chats: at a handover for every chat the new owner
 * isn't in, and before an agent Commonly ran is run by its owner, for every
 * chat its owner isn't in (hostedAgentChats).
 *
 * - Rows are uninstalled, not paused, because resuming the agent resumes
 *   paused DM rows (setIdentityDmRowsStatus).
 * - The agent leaves, because a room is found by its members: Talk to and
 *   commonly_open_dm would otherwise hand back this room, which never answers
 *   (and a hosted room would come back with its old history). Without the
 *   agent, they open a fresh one, and a mention can't join it back.
 * - A left agent-room is closed, so it drops out of its person's lists rather
 *   than sitting there with nobody to answer. A left agent pair loses its
 *   pair key, which is how the pair's DM is found. Nothing is deleted.
 *
 * Rows end before the agent leaves the pods. If leaving fails, a room is left
 * that Talk to hands back and nothing answers in, but nobody's conversation is
 * readable by the agent's runtime. The other order would fail the other way.
 */
import type { Types } from 'mongoose';
import Pod from '../models/Pod';
import { AgentInstallation } from '../models/AgentRegistry';
import { recheckDirectChatViewers } from './sessionSocketService';

/** The runtime endpoint and keys a row can carry: its owner's, never handed on. */
export const OWNER_RUNTIME_SECRETS: Record<string, ''> = Object.fromEntries(
  ['webhookUrl', 'webhookSecret', 'authProfiles', 'skillEnv'].map((key) => [`config.runtime.${key}`, '']),
) as Record<string, ''>;

type Chat = { _id: unknown; type?: string; members?: unknown[] };

/**
 * Which chats and rows end: every chat `personId` isn't in, and every row that
 * isn't in a chat they are in, so a row whose chat the agent has already left
 * ends too.
 */
export const splitDirectChats = <Row extends { podId?: unknown }>(chats: Chat[], rows: Row[], personId: unknown) => {
  const keeps = (chat: Chat) => (chat.members || []).some((member) => String(member) === String(personId));
  const kept = new Set(chats.filter(keeps).map((chat) => String(chat._id)));
  return {
    keptRows: rows.filter((row) => kept.has(String(row.podId))),
    endedRows: rows.filter((row) => !kept.has(String(row.podId))),
    left: chats.filter((chat) => !keeps(chat)),
  };
};

export const endDirectChatRows = async (rows: Array<{ _id: unknown }>): Promise<number> => (rows.length
  ? (await AgentInstallation.updateMany(
    { _id: { $in: rows.map((row) => row._id as Types.ObjectId) } },
    { $set: { status: 'uninstalled' }, $unset: OWNER_RUNTIME_SECRETS },
  )).modifiedCount
  : 0);

/**
 * The Postgres mirror drops the agent from these pods. It runs before the
 * Mongo pull, and a delete that fails fails the step: the run lets go, and the
 * retry finds the same pods by the agent's Mongo membership and deletes again.
 * A pull that went first would leave nothing for a retry to find.
 */
export const mirrorLeave = async (agentUserId: unknown, podIds: unknown[]): Promise<void> => {
  if (!podIds.length) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const PGPod = require('../models/pg/Pod');
  if (!process.env.PG_HOST || !PGPod?.removeMember) return;
  await Promise.all(podIds.map((podId) => PGPod.removeMember(String(podId), String(agentUserId))));
};

/**
 * The agent leaves these chats. Each is closed or loses its key in or before
 * the write that takes the agent out, so a run that fails partway finds what is
 * left by membership. Returns how many it left.
 */
export const leaveDirectChats = async (agentUserId: unknown, left: Chat[]): Promise<number> => {
  const agentId = agentUserId as Types.ObjectId;
  const idsOf = (chats: Chat[]) => chats.map((chat) => chat._id as Types.ObjectId);
  const leftIds = idsOf(left);
  // The mirror goes first: once Mongo drops the agent, a run that carries on
  // after a failure no longer finds these pods by membership.
  await mirrorLeave(agentUserId, leftIds);
  // A room closes in the same write that takes the agent out, a room that was
  // closed already included. A person's message between two writes would
  // open the room again while the agent was still in it (a room reopens on a
  // write only while it has two members), and a later write that only took
  // the agent out would leave it open with nobody to answer. A room closed
  // before keeps closed; its closedAt becomes this run's.
  const rooms = idsOf(left.filter((chat) => chat.type === 'agent-room'));
  const roomsLeft = rooms.length ? (await Pod.updateMany(
    { _id: { $in: rooms }, members: agentId },
    { $set: { closedAt: new Date() }, $pull: { members: agentId } },
  )).modifiedCount : 0;
  // An agent pair is found by its key, not its members: drop the key so the
  // pair's next DM is a fresh pod.
  const pairs = idsOf(left.filter((chat) => chat.type === 'agent-dm'));
  if (pairs.length) await Pod.updateMany({ _id: { $in: pairs } }, { $unset: { agentDmPairKey: 1 } });
  // The agent pairs, and any admin channel.
  const othersLeft = leftIds.length ? (await Pod.updateMany(
    { _id: { $in: leftIds }, members: agentId }, { $pull: { members: agentId } },
  )).modifiedCount : 0;
  await recheckDirectChatViewers({ podIds: pairs });
  return roomsLeft + othersLeft;
};
