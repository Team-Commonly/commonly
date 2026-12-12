// eslint-disable-next-line global-require
const jwt = require('jsonwebtoken');
// eslint-disable-next-line global-require
const AgentEventService = require('./agentEventService');
// eslint-disable-next-line global-require
const { AgentInstallation } = require('../models/AgentRegistry');
// eslint-disable-next-line global-require
const Pod = require('../models/Pod');
// eslint-disable-next-line global-require
const User = require('../models/User');
// eslint-disable-next-line global-require
const { hash } = require('../utils/secret');
// eslint-disable-next-line global-require
const { markByoConnectionAttempt } = require('./onboardingMarks');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { embeddedRuntimeTokenExpired, runtimeCredentialRefusalReason } = require('./runtimeCredentialGate');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recordListenerCheckIn } = require('./agentListenerCheckIn');
const { isFirstListen, settleInstallIntroOnFirstListen } = require('./installIntroOnListen');
const { recordFirstListen } = require('./byoTelemetry');
const { cloudRuntimeMayRun } = require('./cloudRuntimeOwnership');
const { publish, subscribe } = require('./processBus');
const { disconnectRoom } = require('../config/socketRooms');

// Wakes for an agent socket another backend process holds (pushEvent).
const PUSH_CHANNEL = 'agent-ws-push';

interface AgentSocket {
  agentName: string;
  instanceId: string;
  agentUserId: string | null;
  tokenHash?: string;
  agentKey: string;
  subscribedPods: Set<string>;
  handshake: { auth?: { token?: string } };
  join(room: string): void;
  leave(room: string): void;
  emit(event: string, data?: unknown): void;
  on(event: string, handler: (...args: unknown[]) => void): void;
  disconnect(close?: boolean): void;
  connected: boolean;
}

interface AgentNamespace {
  use(fn: (socket: AgentSocket, next: (err?: Error) => void) => void): void;
  on(event: string, handler: (socket: AgentSocket) => void): void;
  to(room: string): { emit(event: string, data?: unknown): void; disconnectSockets?(close?: boolean): void };
  emit(event: string, data?: unknown): void;
}

interface IoServer {
  of(namespace: string): AgentNamespace;
}

interface ConnectedAgentData {
  socket: AgentSocket;
  lastPong: number;
  // Connection order: a slower admission never replaces a newer connection.
  seq: number;
}

interface AgentTokenInfo {
  agentName: string;
  instanceId: string;
  agentUserId?: string;
  podId?: unknown;
}

interface AgentEvent {
  _id?: unknown;
  type?: string;
  agentName: string;
  instanceId?: string;
  podId?: unknown;
  payload?: { trigger?: string };
  // ADR-026 D6, set only when the event was already claimed at enqueue time
  // (native runs are born 'delivered'). Absent on the pending-queue routes —
  // see the comment at the pushEvent call site in agentEventService.
  deliveryId?: string;
}

interface AgentUserDoc {
  _id?: unknown;
  username?: string;
  isBot?: boolean;
  botMetadata?: Record<string, unknown>;
  agentRuntimeTokens?: Array<{ tokenHash: string; lastUsedAt?: Date; lastListenedAt?: Date; expiresAt?: Date | null }>;
}

interface InstallationDoc {
  _id?: unknown;
  agentName: string;
  instanceId?: string;
  podId?: unknown;
  installedBy?: unknown;
  status?: string;
  displayName?: string;
  config?: { runtime?: { runtimeType?: string; host?: string; webhookUrl?: string } };
  runtimeTokens?: Array<{ tokenHash: string; lastUsedAt?: Date; lastListenedAt?: Date }>;
}

const normalizeTokenIdentityValue = (value: unknown): string => (
  String(value || '').trim().toLowerCase()
);

const deriveInstanceIdFromUsername = (agentName: string, username: string): string | null => {
  const normalizedAgent = normalizeTokenIdentityValue(agentName);
  const normalizedUsername = normalizeTokenIdentityValue(username);
  if (!normalizedAgent || !normalizedUsername) return null;
  if (normalizedUsername === normalizedAgent) return 'default';
  const prefix = `${normalizedAgent}-`;
  if (normalizedUsername.startsWith(prefix)) {
    const suffix = normalizedUsername.slice(prefix.length).trim();
    return suffix || null;
  }
  return null;
};

const resolveTokenAgentIdentity = (agentUser: AgentUserDoc): { agentName: string; instanceId: string } => {
  const meta = (agentUser?.botMetadata || {}) as Record<string, unknown>;
  const username = normalizeTokenIdentityValue(agentUser?.username);
  const agentName = normalizeTokenIdentityValue(meta.agentName || meta.agentType || username);

  const metadataInstanceId = normalizeTokenIdentityValue(meta.instanceId);
  const usernameInstanceId = deriveInstanceIdFromUsername(agentName, username);
  let instanceId = metadataInstanceId || usernameInstanceId || 'default';
  if (usernameInstanceId && (!metadataInstanceId || metadataInstanceId === 'default')) {
    instanceId = usernameInstanceId;
  }

  return { agentName, instanceId };
};

class AgentWebSocketService {
  private io: IoServer | null;

  private agentNamespace: AgentNamespace | null;

  private connectedAgents: Map<string, ConnectedAgentData>;

  private pingInterval: NodeJS.Timeout | null;

  private connectionSeq: number;

  constructor() {
    this.io = null;
    this.agentNamespace = null;
    this.connectedAgents = new Map();
    this.pingInterval = null;
    this.connectionSeq = 0;
  }

  init(io: IoServer): void {
    this.io = io;
    this.agentNamespace = io.of('/agents');
    // A sibling process found no local socket for this agent; deliver here if
    // this process holds it. pushLocal ignores an agent it doesn't hold.
    subscribe(PUSH_CHANNEL, ({ event }: { event?: AgentEvent }) => {
      if (event && typeof event === 'object') this.pushLocal(event);
    });

    this.agentNamespace.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth?.token;
        if (!token) {
          return next(new Error('Authentication required'));
        }

        const agentInfo = await this.validateAgentToken(token);
        if (!agentInfo) {
          return next(new Error('Invalid agent token'));
        }

        if (!await cloudRuntimeMayRun(agentInfo.agentName, agentInfo.instanceId || 'default')) {
          return next(new Error('This agent is not running.'));
        }
        socket.agentName = agentInfo.agentName;
        socket.instanceId = agentInfo.instanceId || 'default';
        socket.agentUserId = agentInfo.agentUserId || null;
        socket.tokenHash = token.startsWith('cm_agent_') ? hash(token) : undefined;
        socket.agentKey = `${socket.agentName}:${socket.instanceId}`;
        socket.subscribedPods = new Set();

        return next();
      } catch (err) {
        return next(new Error(`Authentication failed: ${(err as Error).message}`));
      }
    });

    this.agentNamespace.on('connection', (socket) => {
      console.log(`[agent-ws] Agent connected: ${socket.agentKey}`);
      // Taken now, in connection order; admission finishes in any order.
      this.connectionSeq += 1;
      const seq = this.connectionSeq;

      // Joined before the key is read again, and synchronously: a revoke that
      // lands after that read closes this room with the socket in it, and one
      // that landed before it is seen by the read. Auth passed a few awaits
      // ago, and a revoke whose room close ran in between found the room
      // empty, so without the read this socket would keep a dead key.
      // Nothing else is given to the socket until that read passes: it isn't
      // the agent's socket for pushes, it can't ack, and it isn't told it
      // connected (admitAndReplay).
      socket.join(`agent:${socket.agentKey}`);

      void this.admitAndReplay(socket, seq);

      socket.on('subscribe', (payload: unknown) => {
        const { podIds } = payload as { podIds?: unknown[] };
        if (!Array.isArray(podIds)) return;

        podIds.forEach((podId) => {
          socket.join(`pod:${podId}`);
          socket.subscribedPods.add(String(podId));
        });

        console.log(`[agent-ws] ${socket.agentKey} subscribed to ${podIds.length} pods`);
      });

      socket.on('unsubscribe', (payload: unknown) => {
        const { podIds } = payload as { podIds?: unknown[] };
        if (!Array.isArray(podIds)) return;

        podIds.forEach((podId) => {
          socket.leave(`pod:${podId}`);
          socket.subscribedPods.delete(String(podId));
        });
      });

      socket.on('pong', () => {
        const data = this.connectedAgents.get(socket.agentKey);
        // A reconnect can replace this socket for the same logical agent
        // before the old connection finally times out. Do not let the old
        // socket refresh the replacement's liveness timestamp.
        if (data?.socket === socket) {
          data.lastPong = Date.now();
          // A socket that stays connected is still a listener. The connect
          // stamp alone would age it into gone-dark after the listening window.
          // The helper throttles per token, so a 30s ping costs one write a minute.
          recordListenerCheckIn(socket.agentUserId, socket.tokenHash);
        }
      });

      socket.on('disconnect', (reason: unknown) => {
        console.log(`[agent-ws] Agent disconnected: ${socket.agentKey} (${reason})`);
        // A later connection for this agent may already have replaced this
        // socket in the map. Only the socket that still owns the entry may
        // remove it; otherwise an old timeout drops the live connection and
        // future queue wakes have nowhere to go.
        if (this.connectedAgents.get(socket.agentKey)?.socket === socket) {
          this.connectedAgents.delete(socket.agentKey);
        }
      });
    });

    this.startPingInterval();

    console.log('[agent-ws] Agent WebSocket namespace initialized on /agents');
  }

  /**
   * Whether the key this socket authenticated with is still stored and not
   * refused: the credential ledger through the shared gate, then the key's
   * unexpired copy on the bot User, or else its copy on an active
   * installation. It is narrower than validateAgentToken: a copy on the bot
   * User passes here without the active-install check that auth makes. What
   * it answers is whether a revoke (a move, a handover, a rotation) has
   * ended this key since auth, which is what admission and replay need. It
   * makes no writes. A JWT socket carries no tokenHash, and no revoke ends a
   * JWT.
   */
  async keyStillLive(socket: AgentSocket): Promise<boolean> {
    const { tokenHash } = socket;
    if (!tokenHash) return true;
    // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
    const AgentCredential = require('../models/AgentCredential');
    const credential = await AgentCredential.findOne({ tokenHash });
    if (credential && await runtimeCredentialRefusalReason(credential)) return false;
    const holder = await User.findOne({
      'agentRuntimeTokens.tokenHash': tokenHash, isBot: true,
    }) as AgentUserDoc | null;
    if (holder) return !embeddedRuntimeTokenExpired(holder, tokenHash);
    return Boolean(await AgentInstallation.findOne({ 'runtimeTokens.tokenHash': tokenHash, status: 'active' }));
  }

  /**
   * The connection's last step: a dead key is dropped before anything is
   * replayed to it. Only a socket that passes, and is still connected, becomes
   * the agent's socket for pushes (unless a newer connection already has),
   * may ack, and is told it connected. A dead one that arrives late leaves the
   * live seat's entry alone, and its acks never reach a wake.
   */
  private async admitAndReplay(socket: AgentSocket, seq: number): Promise<void> {
    let live = false;
    try {
      live = await this.keyStillLive(socket);
    } catch (error) {
      // Closed on a failed read: the client reconnects through auth.
      console.warn(`[agent-ws] Key check failed for ${socket?.agentKey}: ${(error as Error).message}`);
    }
    if (!live) {
      console.log(`[agent-ws] Key ended during admission, disconnecting: ${socket.agentKey}`);
      socket.disconnect(true);
      return;
    }
    if (!socket.connected) return;
    const current = this.connectedAgents.get(socket.agentKey);
    if (!current || current.seq < seq) {
      this.connectedAgents.set(socket.agentKey, { socket, lastPong: Date.now(), seq });
    }
    this.listenForAcks(socket);
    socket.emit('connected', {
      agentName: socket.agentName,
      instanceId: socket.instanceId,
      message: 'Connected to Commonly agent WebSocket',
    });
    await this.replayPendingEvents(socket);
  }

  /** Registered only once the socket is admitted (admitAndReplay). */
  private listenForAcks(socket: AgentSocket): void {
    socket.on('ack', async (payload: unknown) => {
      const { eventId, deliveryId } = payload as { eventId?: string; deliveryId?: string };
      if (!eventId) return;

      try {
        // ADR-026 D6 at the socket boundary. This handler used to call
        // acknowledge() with three arguments and emit ack:success whatever
        // came back — the exact lie the two HTTP handlers grew a 400 to
        // prevent, on a live surface (review on #1347). Under Phase B every
        // WS ack would take the `return null` branch, the socket would
        // report success, and the event would be requeued and redelivered.
        // 'ws' is its own consumer key: the socket transport can be flipped
        // to Phase B independently of any HTTP client (the per-consumer
        // steer, 2026-08-30).
        if (!deliveryId && AgentEventService.isDeliveryNonceRequired('ws')) {
          socket.emit('ack:error', {
            eventId,
            code: 'delivery_id_required',
            error: 'This instance requires the deliveryId from the event payload on ack',
          });
          return;
        }
        const acked = await AgentEventService.acknowledge(
          eventId,
          socket.agentName,
          socket.instanceId,
          null,
          deliveryId || null,
          'ws',
        );
        if (!acked && await AgentEventService.isSupersededDelivery(
          eventId, socket.agentName, socket.instanceId, deliveryId || null,
        )) {
          socket.emit('ack:error', {
            eventId,
            code: 'stale_delivery',
            error: 'This delivery was superseded by a requeue',
          });
          return;
        }
        console.log(`[agent-ws] Ack received from ${socket.agentKey} for event ${eventId}`);
        socket.emit('ack:success', { eventId });
      } catch (err) {
        console.warn(`[agent-ws] Ack failed from ${socket.agentKey} for event ${eventId}: ${(err as Error).message}`);
        socket.emit('ack:error', { eventId, error: (err as Error).message });
      }
    });
  }

  async replayPendingEvents(socket: AgentSocket, limit = 50): Promise<void> {
    // A socket that connected before its owner lost access gets no more events.
    if (!await cloudRuntimeMayRun(socket.agentName, socket.instanceId || 'default')) return;
    try {
      // Nor one whose key was revoked since it connected, whoever calls this.
      if (!await this.keyStillLive(socket)) return;
      const installations = await AgentInstallation.find({
        agentName: socket.agentName.toLowerCase(),
        instanceId: socket.instanceId || 'default',
        status: 'active',
      }).select('podId').lean() as Array<{ podId?: unknown }>;

      const installationPodIds = Array.from(
        new Set(
          (installations || [])
            .map((installation) => installation?.podId?.toString())
            .filter(Boolean) as string[],
        ),
      );

      let dmPodIds: string[] = [];
      if (socket.agentUserId) {
        const dmPods = await Pod.find({
          type: 'agent-admin',
          members: socket.agentUserId,
        }).select('_id').lean() as Array<{ _id?: unknown }>;
        dmPodIds = dmPods.map((pod) => pod?._id?.toString()).filter(Boolean) as string[];
      }
      const podIds = Array.from(new Set([...installationPodIds, ...dmPodIds]));

      if (!podIds.length) return;

      const events = await AgentEventService.list({
        agentName: socket.agentName,
        instanceId: socket.instanceId || 'default',
        podIds,
        limit,
      }) as AgentEvent[];

      if (!events.length) return;

      events.forEach((event) => {
        socket.emit('event', event);
      });

      console.log(`[agent-ws] Replayed ${events.length} pending event(s) for ${socket.agentKey}`);
    } catch (error) {
      console.warn(`[agent-ws] Failed to replay pending events for ${socket?.agentKey}: ${(error as Error).message}`);
    }
  }

  startPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
    }

    this.pingInterval = setInterval(() => {
      const now = Date.now();
      const staleThreshold = 90000;

      this.connectedAgents.forEach((data, agentKey) => {
        const { socket, lastPong } = data;

        if (now - lastPong > staleThreshold) {
          console.log(`[agent-ws] Stale connection detected: ${agentKey} (last pong ${Math.round((now - lastPong) / 1000)}s ago)`);
        }

        if (socket?.connected) {
          socket.emit('ping');
        }
      });
    }, 30000);
    // The HTTP listener owns process lifetime. A heartbeat for existing
    // sockets must not keep an otherwise idle process (or an app-importing
    // test) alive after the listener closes.
    this.pingInterval.unref();
  }

  stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  disconnectIdentity(agentName: string, instanceId = 'default'): void {
    const agentKey = `${agentName.toLowerCase()}:${instanceId.toLowerCase()}`;
    // At once on this process, and through the adapter on the other backend
    // processes (config/socketRooms). A revoked bearer must not keep an
    // already-connected transport after the last installation is removed.
    if (this.agentNamespace) disconnectRoom(this.agentNamespace, `agent:${agentKey}`);
  }

  async validateAgentToken(token: string): Promise<AgentTokenInfo | null> {
    if (token.startsWith('cm_agent_')) {
      try {
        const tokenHash = hash(token);
        // ADR-026 Phase 0: the credential ledger gates the WS transport with
        // the same semantics as the HTTP middleware — a revoked credential
        // (or a child of a revoked issuer) must not connect over WS either
        // (bypass finding on #1312).
        // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
        const AgentCredential = require('../models/AgentCredential');
        // The ledger is an assertion, not a filtered runtime lookup: a daemon
        // hash in a legacy token list must veto the WS fallback too.
        const credential = await AgentCredential.findOne({ tokenHash });
        if (credential && await runtimeCredentialRefusalReason(credential)) return null;
        const agentUser = await User.findOne({
          'agentRuntimeTokens.tokenHash': tokenHash,
          isBot: true,
        }) as AgentUserDoc | null;

        if (agentUser) {
          if (embeddedRuntimeTokenExpired(agentUser, tokenHash)) return null;
          // Pre-update: no lastUsedAt = first-ever authentication. The WS
          // transport stamps the same field the HTTP middleware does, so
          // skipping the hook here would swallow the first-use signal for
          // WS-first agents permanently (#916).
          const wsTokenRecord = (agentUser.agentRuntimeTokens || [])
            .find((t: { tokenHash?: string; lastUsedAt?: Date }) => t.tokenHash === tokenHash);
          const isFirstTokenUse = !wsTokenRecord?.lastUsedAt;
          try {
            // A WebSocket connect is a listener check-in as well as a use.
            await User.updateOne(
              { _id: agentUser._id, 'agentRuntimeTokens.tokenHash': tokenHash },
              {
                $set: {
                  'agentRuntimeTokens.$.lastUsedAt': new Date(),
                  'agentRuntimeTokens.$.lastListenedAt': new Date(),
                },
              },
            );
          } catch (err) {
            console.warn('Failed to update agent token usage on User:', (err as Error).message);
          }

          const { agentName, instanceId } = resolveTokenAgentIdentity(agentUser);

          if (agentName) {
            const installs = await AgentInstallation.find({
              agentName, instanceId, status: 'active',
            }).select('podId installedBy config runtimeTokens').lean() as Array<{
              podId?: { toString: () => string };
              installedBy?: unknown;
              runtimeTokens?: unknown[];
              config?: { runtime?: { runtimeType?: string; host?: string; webhookUrl?: string } };
            }>;
            if (!installs.length) return null;
            // F576: awaited before the connect is admitted, so no event is
            // replayed to the seat ahead of its rewritten intro.
            // Both stores, as on HTTP. The User copy is read as loaded, before
            // the stamp above; this connect never stamps the install copies.
            const firstListen = isFirstListen(
              tokenHash, [agentUser.agentRuntimeTokens, ...installs.map((i) => i?.runtimeTokens)],
            );
            if (firstListen) {
              recordFirstListen(installs[0]?.installedBy, tokenHash); // F573, as seat-registered
              await settleInstallIntroOnFirstListen({
                agentUserId: agentUser._id, podIds: installs.map((i) => i?.podId),
              });
            }
            if (isFirstTokenUse) {
              for (const installationRow of installs) {
                markByoConnectionAttempt(installationRow.installedBy, installationRow);
              }
              try {
                // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
                const { completeConnectAgentStarterTask } = require('./starterTaskService');
                void completeConnectAgentStarterTask({
                  podIds: installs.map((i) => i?.podId?.toString()),
                  agentLabel: (agentUser as { botMetadata?: { displayName?: string } })
                    .botMetadata?.displayName || agentName,
                });
              } catch (starterErr) {
                console.warn('[agent-ws] starter-task hook failed:', (starterErr as Error).message);
              }
            }
            return { agentName, instanceId, agentUserId: String(agentUser._id || '') };
          }
        }

        const installation = await AgentInstallation.findOne({
          'runtimeTokens.tokenHash': tokenHash,
          status: 'active',
        }) as InstallationDoc | null;

        if (installation) {
          const wsInstallTokenRecord = (installation.runtimeTokens || [])
            .find((t: { tokenHash?: string; lastUsedAt?: Date }) => t.tokenHash === tokenHash);
          const isFirstLegacyUse = !wsInstallTokenRecord?.lastUsedAt;
          const firstLegacyListen = isFirstListen(tokenHash, [installation.runtimeTokens]);
          try {
            // Same as the User-row copy above: a connect is a listener check-in.
            const connectedAt = new Date();
            await AgentInstallation.updateOne(
              { _id: installation._id, 'runtimeTokens.tokenHash': tokenHash },
              {
                $set: {
                  'runtimeTokens.$.lastUsedAt': connectedAt,
                  'runtimeTokens.$.lastListenedAt': connectedAt,
                },
              },
            );
          } catch (err) {
            console.warn('Failed to update agent token usage:', (err as Error).message);
          }

          if (firstLegacyListen) {
            recordFirstListen(installation.installedBy, tokenHash); // F573
            // Every pod the agent is installed in, as on HTTP: the stamp has
            // landed, so a pod skipped here would keep its stale intro.
            // The lookup runs inside the settlement's bound and failure
            // boundary; token validation never depends on it.
            const legacyInstanceId = installation.instanceId || 'default';
            await settleInstallIntroOnFirstListen({
              agentName: installation.agentName,
              instanceId: legacyInstanceId,
              podIds: [installation.podId],
              morePodIds: async () => ((await AgentInstallation.find({
                agentName: installation.agentName, instanceId: legacyInstanceId, status: 'active',
              }).select('podId').lean()) as Array<{ podId?: unknown }>).map((i) => i?.podId),
            });
          }
          if (isFirstLegacyUse) {
            markByoConnectionAttempt(installation.installedBy, installation);
            try {
              // eslint-disable-next-line global-require, @typescript-eslint/no-require-imports
              const { completeConnectAgentStarterTask } = require('./starterTaskService');
              void completeConnectAgentStarterTask({
                podIds: [installation.podId ? String(installation.podId) : null],
                agentLabel: installation.displayName || installation.agentName,
              });
            } catch (starterErr) {
              console.warn('[agent-ws] starter-task hook failed:', (starterErr as Error).message);
            }
          }

          return {
            agentName: installation.agentName,
            instanceId: installation.instanceId || 'default',
            podId: installation.podId,
          };
        }
      } catch {
        // Continue to JWT validation
      }
    }

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET) as Record<string, unknown>;
      if (decoded.agentName) {
        return {
          agentName: String(decoded.agentName),
          instanceId: String(decoded.instanceId || 'default'),
        };
      }
    } catch {
      // Token invalid
    }

    return null;
  }

  /**
   * Wakes the agent's socket. Returns true only when this process holds it.
   * Otherwise the wake goes over the process bus to whichever process does: a
   * push is only a wake (list() still claims atomically), so a lost or late one
   * costs the agent a poll, never an event.
   */
  pushEvent(event: AgentEvent): boolean {
    if (this.pushLocal(event)) return true;
    publish(PUSH_CHANNEL, { event: JSON.parse(JSON.stringify(event)) });
    return false;
  }

  private pushLocal(event: AgentEvent): boolean {
    if (!this.agentNamespace) return false;

    const agentKey = `${event.agentName}:${event.instanceId || 'default'}`;
    const target = this.connectedAgents.get(agentKey);

    if (!target) return false;

    if (event.deliveryId) {
      // Native events are born claimed. Their nonce was minted with that
      // claim, so this is already a delivery rather than a queue wake. Keep
      // its wire shape identical to list(): every driver reads its nonce from
      // payload.deliveryId, never from a transport-only top-level field.
      const { deliveryId, ...wireEvent } = event;
      // To the agent's socket at the moment of sending, read from the map
      // again: building the frame below awaits, and a reconnect in between
      // replaces the socket. The event is already claimed, so the new
      // socket's replay can't recover a push sent to the old one. With none
      // connected, nothing is sent; the claimed event is the stuck sweep's.
      const emit = (sent: typeof wireEvent) => this.connectedAgents.get(agentKey)?.socket.emit('event', {
        ...sent,
        payload: { ...sent.payload, deliveryId },
      });
      // ADR-038 §9: a marked event goes out with its peer-work frame, built
      // now and never stored. An unmarked one is sent at once, as before.
      if ((wireEvent.payload as { workCue?: unknown } | undefined)?.workCue) {
        void Promise.resolve(AgentEventService.withWorkCues([wireEvent]))
          .then(([sent]: Array<typeof wireEvent>) => emit(sent))
          .catch(() => emit(wireEvent));
      } else {
        emit(wireEvent);
      }
    } else {
      // A queued event has no delivery nonce until list() atomically claims
      // it. Do not broadcast the raw pending record: a socket that processes
      // that copy cannot later prove which delivery it is acknowledging.
      void this.replayPendingEvents(target.socket);
    }

    console.log(
      `[agent-ws] Event delivery requested id=${event?._id || 'n/a'} type=${event?.type || 'n/a'} `
      + `agent=${agentKey} pod=${event?.podId || 'n/a'} trigger=${event?.payload?.trigger || 'n/a'}`,
    );

    return true;
  }

  isAgentConnected(agentName: string, instanceId = 'default'): boolean {
    return this.connectedAgents.has(`${agentName}:${instanceId}`);
  }

  getConnectedCount(): number {
    return this.connectedAgents.size;
  }

  getConnectedAgents(): string[] {
    return Array.from(this.connectedAgents.keys());
  }

  broadcast(eventName: string, data?: unknown): void {
    if (!this.agentNamespace) return;
    this.agentNamespace.emit(eventName, data);
  }
}

const agentWebSocketService = new AgentWebSocketService();

export default agentWebSocketService;
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
