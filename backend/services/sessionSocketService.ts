import mongoose from 'mongoose';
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

const ATTENTION_WINDOW_MS = 1000;
const attentionChangedFor = new Set<string>();
let attentionTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Tells each person's own open tabs that their "needs you" list changed, so
 * they read it again. It carries nothing: the read is what decides what they
 * may see. Changes within a second go out as one event per person, because
 * several writers close rows one at a time in a loop.
 *
 * Takes a lookup as well as ids, for a writer that must ask the store whom it
 * touched; it's skipped where nobody can be listening (a script, an HTTP test).
 * Returns at once and never throws: the change has already been saved.
 */
export const announceAttentionChanged = (people: unknown[] | (() => Promise<unknown[]>)): void => {
  const io = getIOOrNull();
  if (!io) return;
  const add = (userIds: unknown[]): void => {
    userIds.forEach((userId) => attentionChangedFor.add(String(userId)));
    if (attentionTimer || !attentionChangedFor.size) return;
    attentionTimer = setTimeout(() => {
      attentionTimer = undefined;
      const rooms = [...attentionChangedFor].map(sessionSocketRoom);
      attentionChangedFor.clear();
      try {
        io.to(rooms).emit('attentionChanged');
      } catch (err) {
        console.warn('[session-socket] attention event not sent:', (err as Error).message);
      }
    }, ATTENTION_WINDOW_MS);
    // A pending event must not hold a stopping process open.
    attentionTimer.unref();
  };
  if (Array.isArray(people)) {
    add(people);
    return;
  }
  // `then` first, so a lookup that throws before it returns is caught too.
  void Promise.resolve().then(people).then(add).catch((err) => {
    console.warn('[session-socket] attention event lookup failed:', (err as Error).message);
  });
};

export const disconnectUserSessionSockets = (userId: string): void => {
  const io = getIOOrNull();
  if (!io) return;
  disconnectRoom(io, sessionSocketRoom(userId));
};

// A browser socket is let into a pod room once, at joinPod, by canViewPod.
// Nothing re-checks it after that, so when a user leaves a pod or is removed
// from one, their open sockets re-run that check for every pod room they are
// in and leave the rooms it now refuses. One membership change can end more
// than one room: an agent-dm is viewable through any pod shared with either
// agent (§3.7), so leaving that pod can end the DM's room too. Rooms the user
// may still view (a global admin, another shared pod) stay joined.
// Never throws: the membership change has already been saved.
export const leaveUnviewablePodRooms = async (userId: string): Promise<void> => {
  const io = getIOOrNull();
  if (!io) return;
  try {
    const room = sessionSocketRoom(userId);
    const sockets = await fetchRoomSockets(io, room);
    const podIds = new Set<string>();
    sockets.forEach(({ rooms }) => rooms.forEach((room) => {
      if (room.startsWith(POD_ROOM_PREFIX)) podIds.add(room.slice(POD_ROOM_PREFIX.length));
    }));
    if (!podIds.size) return;
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const DMService = require('./dmService').default || require('./dmService');
    await Promise.all([...podIds].map(async (podId) => {
      const pod = mongoose.isValidObjectId(podId)
        ? await Pod.findById(podId).select('type members').lean()
        : null;
      if (pod && await DMService.canViewPod(userId, pod)) return;
      leaveRoom(io, room, `${POD_ROOM_PREFIX}${podId}`);
    }));
  } catch (err) {
    console.warn('[session-socket] pod room re-check failed:', (err as Error).message);
  }
};
