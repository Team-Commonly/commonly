import mongoose from 'mongoose';
import type { Types } from 'mongoose';
import Pod from '../models/Pod';
import { disconnectRoom, fetchRoomSockets, leaveRoom } from '../config/socketRooms';

// Every browser socket joins this room after its handshake. Each operation
// below applies to this process's sockets at once and reaches the other
// backend processes through the Redis adapter (config/socketRooms).
export const sessionSocketRoom = (userId: string): string => `session_user_${userId}`;

const POD_ROOM_PREFIX = 'pod_';

const getIOOrNull = () => {
  // The HTTP service tests do not start Socket.IO; production initializes it
  // before accepting requests.
  // eslint-disable-next-line global-require
  const socketConfig = require('../config/socket');
  try {
    return socketConfig.getIO();
  } catch {
    return null;
  }
};

export const disconnectUserSessionSockets = (userId: string): void => {
  const io = getIOOrNull();
  if (!io) return;
  disconnectRoom(io, sessionSocketRoom(userId));
};

// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const dmService = () => { const service = require('./dmService'); return service.default || service; };

// Out of the room unless canViewPod says yes. A check that fails counts as no:
// the reader's next open asks again.
const leaveUnlessViewable = async (io: any, userId: string, podId: string, pod: any): Promise<void> => {
  let allowed = false;
  try {
    allowed = Boolean(pod) && await dmService().canViewPod(userId, pod);
  } catch (err) {
    console.warn('[session-socket] pod room check failed:', (err as Error).message);
  }
  if (!allowed) leaveRoom(io, sessionSocketRoom(userId), `${POD_ROOM_PREFIX}${podId}`);
};

// A browser socket is let into a pod room once, at joinPod, by canViewPod.
// Nothing re-checks it after that, so when a person leaves a pod, is removed
// from one or loses the admin role, their open sockets re-run that check for
// every pod room they are in and leave the rooms it now refuses. One change can
// end more than one room: an agent-dm can be viewable through the pod they left.
// Never throws: the change has already been saved.
export const leaveUnviewablePodRooms = async (userId: string): Promise<void> => {
  const io = getIOOrNull();
  if (!io) return;
  try {
    const sockets = await fetchRoomSockets(io, sessionSocketRoom(userId));
    const podIds = new Set<string>();
    sockets.forEach(({ rooms }) => rooms.forEach((room) => {
      if (room.startsWith(POD_ROOM_PREFIX)) podIds.add(room.slice(POD_ROOM_PREFIX.length));
    }));
    await Promise.all([...podIds].map(async (podId) => {
      // A pod that can't be read counts as a no, like a check that fails.
      const pod = mongoose.isValidObjectId(podId)
        ? await Promise.resolve(Pod.findById(podId).select('type members').lean()).catch(() => null)
        : null;
      await leaveUnlessViewable(io, userId, podId, pod);
    }));
  } catch (err) {
    console.warn('[session-socket] pod room re-check failed:', (err as Error).message);
  }
};

const SESSION_ROOM_PREFIX = sessionSocketRoom('');
// Each chat asks every backend process who is in its room, so they go a few at
// a time.
const CHATS_AT_ONCE = 10;

// The same re-check from the agents' side. Who may read an agent-dm depends on
// where its two agents are and who owns them, so when an agent leaves a pod or
// changes owner, everyone watching its direct chats is asked about again.
// `podIds` names chats the agent has already left, which its membership no
// longer finds. Never throws: when the chats can't be found, it tries again
// later, without holding up the caller.
export const directChatRetry = { delaysMs: [1_000, 5_000, 30_000, 120_000, 600_000] };

export const recheckDirectChatViewers = async (
  { agentIds = [], podIds = [] }: { agentIds?: unknown[]; podIds?: unknown[] },
  attempt = 0,
): Promise<void> => {
  const io = getIOOrNull();
  if (!io || (!agentIds.length && !podIds.length)) return;
  try {
    const chats = await Pod.find({
      type: 'agent-dm',
      $or: [
        { _id: { $in: podIds as Types.ObjectId[] } }, { members: { $in: agentIds as Types.ObjectId[] } },
      ],
    }).select('type members').lean() as Array<{ _id: unknown }>;
    const recheck = async (chat: { _id: unknown }): Promise<void> => {
      const podId = String(chat._id);
      const sockets = await fetchRoomSockets(io, `${POD_ROOM_PREFIX}${podId}`);
      const viewers = new Set<string>();
      sockets.forEach(({ rooms }) => rooms.forEach((room) => {
        if (room.startsWith(SESSION_ROOM_PREFIX)) viewers.add(room.slice(SESSION_ROOM_PREFIX.length));
      }));
      await Promise.all([...viewers].map((userId) => leaveUnlessViewable(io, userId, podId, chat)));
    };
    for (let i = 0; i < chats.length; i += CHATS_AT_ONCE) {
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(chats.slice(i, i + CHATS_AT_ONCE).map(recheck));
    }
  } catch (err) {
    console.warn('[session-socket] direct chat re-check failed:', (err as Error).message);
    const delay = directChatRetry.delaysMs[attempt];
    if (delay === undefined) return;
    setTimeout(() => { void recheckDirectChatViewers({ agentIds, podIds }, attempt + 1); }, delay).unref();
  }
};
