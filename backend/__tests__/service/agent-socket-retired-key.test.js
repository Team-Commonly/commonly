/**
 * A key revoked while its socket is still being admitted. Socket auth checks
 * the key and then awaits more reads before the connection handler joins the
 * agent's room. A revoke (a move, a handover, an uninstall) that closes the
 * agent's room inside those awaits finds the room empty, so closing it can't
 * reach this socket. The handler joins first and checks the key again before
 * it replays anything: a dead key is disconnected and claims nothing, and
 * replayPendingEvents itself refuses a dead key whoever calls it.
 *
 * Real Mongo for the keys, installs and events; pg-mem for anything a replay
 * reads from Postgres.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});

const {
  setupMongoDb, closeMongoDb, clearMongoDb, waitFor,
} = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentCredential = require('../../models/AgentCredential');
const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { revokeRuntimeTokenEverywhere } = require('../../routes/registry/tokens');
const agentWebSocketService = require('../../services/agentWebSocketService');

const NAME = 'socketeer';
const TOKEN = `cm_agent_${'s'.repeat(40)}`;
// The key the agent's new seat holds after a move.
const NEW_TOKEN = `cm_agent_${'n'.repeat(40)}`;

const emittedEvents = (socket) => socket.emit.mock.calls.filter(([name]) => name === 'event');
const emitted = (socket, name) => socket.emit.mock.calls.filter(([sent]) => sent === name);

// The connection handler's admission runs after it returns: wait until it has
// either dropped the socket or replayed to it, then a moment more for anything
// that would follow.
const settle = async (socket) => {
  await waitFor(() => socket.disconnect.mock.calls.length > 0 || emittedEvents(socket).length > 0, { timeout: 5000 });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
};

// The namespace the service registers on, with its middleware and connection
// handler captured. The room close is recorded: nothing is in the room.
const namespace = () => {
  const ns = { closed: [] };
  const room = (name) => ({
    disconnectSockets: () => { ns.closed.push(name); },
    socketsLeave: () => {},
    emit: () => {},
  });
  Object.assign(ns, {
    use: (fn) => { ns.middleware = fn; },
    on: (event, handler) => { if (event === 'connection') ns.connection = handler; },
    to: room,
    in: room,
    local: { in: room },
    emit: () => {},
  });
  return ns;
};

// Its handlers are kept, and a server-side disconnect runs its own
// 'disconnect' handler, as socket.io does.
const fakeSocket = (token = TOKEN) => {
  const handlers = {};
  const socket = {
    handshake: { auth: { token } },
    connected: true,
    handlers,
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    on: jest.fn((name, fn) => { handlers[name] = fn; }),
    disconnect: jest.fn(() => {
      if (!socket.connected) return;
      socket.connected = false;
      if (handlers.disconnect) handlers.disconnect('server namespace disconnect');
    }),
  };
  return socket;
};

// Holds the next key check until `release()`; the rest run as they would.
const holdNextKeyCheck = () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const real = agentWebSocketService.keyStillLive.bind(agentWebSocketService);
  jest.spyOn(agentWebSocketService, 'keyStillLive').mockImplementationOnce(async (socket) => {
    await gate;
    return real(socket);
  });
  return () => release();
};

const admit = async (ns, socket) => {
  let error;
  await ns.middleware(socket, (err) => { error = err; });
  return error;
};

let owner;
let event;
let room;

beforeAll(async () => {
  process.env.JWT_SECRET = 'agent-socket-retired-key-secret';
  await setupMongoDb();
});
beforeEach(async () => {
  owner = await User.create({
    username: 'socket-owner', email: 'socket-owner@example.test', password: 'Password123!', verified: true,
  });
  room = await Pod.create({ name: 'Socket pod', type: 'chat', createdBy: owner._id, members: [owner._id] });
  const bot = await User.create({
    username: NAME, email: `${NAME}@agents.commonly.local`, password: 'Password123!', isBot: true,
    botMetadata: { agentName: NAME, instanceId: 'default', displayName: 'Socketeer', ownerUserId: String(owner._id) },
    // Listened before, so this connect is not a first listen.
    agentRuntimeTokens: [TOKEN, NEW_TOKEN].map((key) => ({
      tokenHash: hash(key), label: 'seat', createdAt: new Date(), lastUsedAt: new Date(), lastListenedAt: new Date(),
    })),
  });
  await AgentCredential.create([TOKEN, NEW_TOKEN].map((key) => ({
    tokenHash: hash(key), kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id,
  })));
  await AgentInstallation.create({
    agentName: NAME, instanceId: 'default', podId: room._id, version: '1.0.0', installedBy: owner._id,
    config: { runtime: { runtimeType: 'wrapper' } },
  });
  event = await AgentEvent.create({
    agentName: NAME, instanceId: 'default', podId: room._id, type: 'chat.mention', status: 'pending',
    payload: { content: '@socketeer the private part of the conversation' },
  });
});
afterEach(async () => {
  jest.restoreAllMocks();
  agentWebSocketService.stopPingInterval();
  agentWebSocketService.connectedAgents.clear();
  await clearMongoDb();
});
afterAll(async () => closeMongoDb());

describe('a socket whose key is revoked while it is being admitted', () => {
  it('is disconnected after it joins its room, and replays nothing to the dead key', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const socket = fakeSocket();
    expect(await admit(ns, socket)).toBeUndefined();

    // The revoke and its room close land after auth passed and before the
    // handler joined: the room is empty, so the close reaches no one.
    await revokeRuntimeTokenEverywhere(hash(TOKEN));
    agentWebSocketService.disconnectIdentity(NAME, 'default');
    expect(ns.closed).toContain(`agent:${NAME}:default`);

    ns.connection(socket);
    await settle(socket);

    expect(socket.join).toHaveBeenCalledWith(`agent:${NAME}:default`);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(emittedEvents(socket)).toHaveLength(0);
    const after = await AgentEvent.findById(event._id).lean();
    expect(after.status).toBe('pending');
    expect(after.deliveryNonce ?? null).toBeNull();
  });

  it('a live key is still admitted: it is told it connected, gets what is pending, acks it, and gets pushes', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const socket = fakeSocket();
    expect(await admit(ns, socket)).toBeUndefined();

    ns.connection(socket);
    await settle(socket);

    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(emitted(socket, 'connected')).toHaveLength(1);
    expect(emittedEvents(socket)).toHaveLength(1);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('delivered');

    const [[, sent]] = emittedEvents(socket);
    await socket.handlers.ack({ eventId: String(sent._id), deliveryId: sent.payload.deliveryId });
    expect(emitted(socket, 'ack:success')).toHaveLength(1);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('acked');

    const wake = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'pending', payload: {},
    });
    expect(agentWebSocketService.pushEvent({
      _id: wake._id, agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat',
    })).toBe(true);
    await waitFor(() => emittedEvents(socket).length === 2);
    expect((await AgentEvent.findById(wake._id).lean()).status).toBe('delivered');
  });

  // A move ended the old seat's key and the new seat connected. The old
  // seat's socket, authenticated before the move, reaches the handler late.
  it('a dead-key socket that arrives after the new seat\'s leaves the new seat registered, and the seat still gets pushes', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const old = fakeSocket(TOKEN);
    expect(await admit(ns, old)).toBeUndefined();
    await revokeRuntimeTokenEverywhere(hash(TOKEN));
    agentWebSocketService.disconnectIdentity(NAME, 'default');

    const seat = fakeSocket(NEW_TOKEN);
    expect(await admit(ns, seat)).toBeUndefined();
    ns.connection(seat);
    await settle(seat);
    expect(emittedEvents(seat)).toHaveLength(1);

    ns.connection(old);
    await settle(old);

    expect(old.disconnect).toHaveBeenCalledWith(true);
    expect(agentWebSocketService.connectedAgents.get(`${NAME}:default`)?.socket).toBe(seat);
    expect(emitted(old, 'connected')).toHaveLength(0);

    const wake = await AgentEvent.create({
      agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat', status: 'pending', payload: {},
    });
    expect(agentWebSocketService.pushEvent({
      _id: wake._id, agentName: NAME, instanceId: 'default', podId: room._id, type: 'heartbeat',
    })).toBe(true);
    await waitFor(() => emittedEvents(seat).length === 2);
    expect(emittedEvents(old)).toHaveLength(0);
    expect((await AgentEvent.findById(wake._id).lean()).status).toBe('delivered');
  });

  // A move handed a wake back to pending. The old seat's socket, its key
  // retired, is still being admitted: an ack from it (a nonce-less one, as a
  // pre-nonce driver sends) must not settle that wake.
  it('a socket whose key was retired can\'t ack while its admission read is pending, and the wake stays for the new seat', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const old = fakeSocket(TOKEN);
    expect(await admit(ns, old)).toBeUndefined();
    await revokeRuntimeTokenEverywhere(hash(TOKEN));
    agentWebSocketService.disconnectIdentity(NAME, 'default');
    const release = holdNextKeyCheck();

    ns.connection(old);
    // Its admission read is held: whatever ack it can send now, it sends.
    if (old.handlers.ack) {
      await old.handlers.ack({ eventId: String(event._id) });
      await old.handlers.ack({ eventId: String(event._id), deliveryId: 'guessed' });
    }
    release();
    await settle(old);

    expect(old.disconnect).toHaveBeenCalledWith(true);
    expect(emitted(old, 'ack:success')).toHaveLength(0);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');

    const seat = fakeSocket(NEW_TOKEN);
    expect(await admit(ns, seat)).toBeUndefined();
    ns.connection(seat);
    await settle(seat);
    expect(emittedEvents(seat)).toHaveLength(1);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('delivered');
  });

  // Both keys live, the older socket's admission read slower: the newer
  // connection stays the agent's.
  it('an older live socket that passes admission after a newer one doesn\'t replace it', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const older = fakeSocket(TOKEN);
    const newer = fakeSocket(NEW_TOKEN);
    expect(await admit(ns, older)).toBeUndefined();
    expect(await admit(ns, newer)).toBeUndefined();
    const release = holdNextKeyCheck();

    ns.connection(older);
    ns.connection(newer);
    await settle(newer);
    expect(agentWebSocketService.connectedAgents.get(`${NAME}:default`)?.socket).toBe(newer);

    release();
    await waitFor(() => emitted(older, 'connected').length > 0);
    await new Promise((resolve) => { setTimeout(resolve, 50); });

    expect(older.disconnect).not.toHaveBeenCalled();
    expect(agentWebSocketService.connectedAgents.get(`${NAME}:default`)?.socket).toBe(newer);
  });

  it('replayPendingEvents itself replays nothing to a dead key, whoever calls it', async () => {
    const ns = namespace();
    agentWebSocketService.init({ of: () => ns });
    const socket = fakeSocket();
    expect(await admit(ns, socket)).toBeUndefined();
    await revokeRuntimeTokenEverywhere(hash(TOKEN));

    await agentWebSocketService.replayPendingEvents(socket);

    expect(emittedEvents(socket)).toHaveLength(0);
    expect((await AgentEvent.findById(event._id).lean()).status).toBe('pending');
  });
});
