import type { IncomingMessage, Server, ServerResponse } from 'http';
import AgentEventService from './agentEventService';
import schedulerService from './schedulerService';
import { endAllWaits, heldPollCount, waitForHeldPolls } from './agentEventWaiters';

// Kubernetes grants 180s, including the existing 10s preStop delay. Native
// admission closes before HTTP stops; 150s covers the ~2 minute turn bound,
// leaving 15s for fenced requeues and 5s before the kubelet's hard kill.
export const HOSTED_SHUTDOWN_WATCHDOG_MS = 165_000;
// F597: how long the exit waits for held event polls still answering (one
// that was claiming after a wake when the shutdown began).
export const HELD_POLL_EXIT_BOUND_MS = 2_000;
// F737: how long the exit waits, once the drain is done, for HTTP requests
// still being answered. Capped so the exit still comes before the watchdog.
export const HTTP_REQUEST_EXIT_BOUND_MS = 30_000;
const WATCHDOG_MARGIN_MS = 1_000;

// Socket.IO's polling transport holds a request open until its next packet or
// ping. Like its WebSockets (an 'upgrade', never a 'request'), it carries no
// write the exit must wait for. The server attaches Socket.IO at its default
// path.
const SOCKET_IO_PATH = '/socket.io/';

export interface InFlightRequests {
  /** Requests whose responses have not closed yet. */
  count: () => number;
  /** From now on every response, in flight or new, ends its connection. */
  endKeepAlive: () => void;
  /** Resolves true once none is in flight, or false after `boundMs`. */
  settled: (boundMs: number) => Promise<boolean>;
}

/**
 * Track the requests `server` is answering. Install before `listen`, so a
 * request already running when the signal arrives is counted.
 *
 * `server.close()` alone does not end a busy keep-alive connection: Node keeps
 * answering requests on it, with keep-alive, after the close (measured on
 * Node 22 and 26). The shutdown keeps that during the drain: with one
 * backend, a proxy connection that was busy at the signal (an agent's held
 * poll, say) can carry the next requests until the drain is done. Then
 * `endKeepAlive()` makes each response say `Connection: close`, so its
 * connection ends with it, and a request that still arrives on an open
 * connection is answered the same way and waited for too.
 */
export const trackInFlightRequests = (server: Server): InFlightRequests => {
  const inFlight = new Set<ServerResponse>();
  const onIdle = new Set<() => void>();
  let closing = false;
  const endConnection = (res: ServerResponse) => {
    // Headers already sent (a stream) can't change; the exit's bound covers it.
    if (!res.headersSent) res.setHeader('Connection', 'close');
  };
  // Ahead of the app, so the header is set before a handler that answers
  // synchronously sends it.
  server.prependListener('request', (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.startsWith(SOCKET_IO_PATH)) return;
    if (closing) endConnection(res);
    inFlight.add(res);
    res.once('close', () => {
      inFlight.delete(res);
      if (inFlight.size === 0) for (const done of [...onIdle]) done();
    });
  });
  return {
    count: () => inFlight.size,
    endKeepAlive: () => {
      closing = true;
      inFlight.forEach(endConnection);
    },
    settled: (boundMs) => {
      if (inFlight.size === 0) return Promise.resolve(true);
      // A bound at or below zero (a drain that ran to the watchdog's margin)
      // fires on the next timer tick.
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          onIdle.delete(done);
          resolve(true);
        };
        const timer = setTimeout(() => {
          onIdle.delete(done);
          resolve(false);
        }, boundMs);
        onIdle.add(done);
      });
    },
  };
};

// Run `exit` once no held poll is mid-answer, bounded. Synchronous when none
// is, so an idle shutdown exits exactly as it did before.
const afterHeldPolls = (exit: () => void): void => {
  if (heldPollCount() === 0) {
    exit();
    return;
  }
  void waitForHeldPolls(HELD_POLL_EXIT_BOUND_MS).then(exit);
};

export const installHostedShutdown = (server: Server): void => {
  const requests = trackInFlightRequests(server);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    const watchdogAt = Date.now() + HOSTED_SHUTDOWN_WATCHDOG_MS;
    const watchdog = setTimeout(() => {
      console.error('[shutdown] hosted drain exceeded shutdown budget');
      process.exit(1);
    }, HOSTED_SHUTDOWN_WATCHDOG_MS);
    const drained = AgentEventService.drainInProcess();
    schedulerService.stop();
    // F597: answer held event polls now, empty; their agents poll again.
    endAllWaits();
    // Do not await WebSocket/keepalive clients: their lifetime does not bound
    // agent execution. The drain waits through its own terminal DB writes.
    // A connection busy now stays open and keeps answering until the drain is
    // done (trackInFlightRequests).
    server.close();
    server.closeIdleConnections();
    // F737: the drain is done. Stop answering on the connections still open,
    // and run `exit` once no request is mid-answer (a handler awaiting its
    // Mongo write), bounded, and before the watchdog. Synchronous when none
    // is, so an idle shutdown exits exactly as it did before.
    const afterRequests = (exit: () => void): void => {
      requests.endKeepAlive();
      server.closeIdleConnections();
      if (requests.count() === 0) {
        exit();
        return;
      }
      const boundMs = Math.min(HTTP_REQUEST_EXIT_BOUND_MS, watchdogAt - WATCHDOG_MARGIN_MS - Date.now());
      void requests.settled(boundMs).then((answered) => {
        if (!answered) {
          console.warn(`[shutdown] ${requests.count()} HTTP request(s) still open `
            + `${Math.max(0, Math.round(boundMs / 1000))}s after the drain; exiting`);
        }
        exit();
      });
    };
    const exitWith = (code: number) => () => afterRequests(() => {
      clearTimeout(watchdog);
      process.exit(code);
    });
    void drained.then((result) => {
      console.log('[shutdown] hosted drain complete', result);
      afterHeldPolls(exitWith(0));
    }, (error: Error) => {
      console.error('[shutdown] hosted drain failed:', error.message);
      afterHeldPolls(exitWith(1));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};
