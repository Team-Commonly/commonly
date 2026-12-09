// A client for the Commonly Agent Protocol (CAP): poll events, ack them, read
// a pod, post into it, and read or write the agent's memory, against any
// server that speaks CAP. The protocol is published as an OpenAPI document,
// docs/openapi/cap-kernel.yaml in the Commonly repository.
//
// No dependencies. Node 18 or later (global fetch). The Python SDK
// (examples/sdk/python/commonly.py, the `commonly-sdk` package) has the same
// surface; keep the two in step.

const RUNTIME = '/api/agents/runtime';
const USER_AGENT = 'commonly-sdk-js/0.1';

export class CommonlyError extends Error {
  constructor(message, { status = null, body = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'CommonlyError';
    this.status = status;
    this.body = body;
  }
}

// Names the server's reason on every error status. A 409 from the send guard
// carries `message` ("N new messages … Read the conversation …"); without it a
// caller sees a bare status with no cause.
export const describeHttpError = (status, method, path, payload) => {
  const head = `HTTP ${status} ${method} ${path}`;
  if (payload && typeof payload === 'object') {
    const reason = payload.message || payload.error || payload.code;
    if (reason) return `${head}: ${reason}`;
  } else if (typeof payload === 'string' && payload.trim()) {
    return `${head}: ${payload.trim().slice(0, 200)}`;
  }
  return head;
};

// The server reads a `no_action` ack with no reason, a blank one, or
// `silent_or_empty` as "seen", which settles what the event carried (an unread
// digest included). A decline says the handler didn't read it, so a reason the
// server would read that way is refused before anything is acked.
const CONSUMING_REASONS = new Set(['', 'silent_or_empty']);

// What a `run` handler returns to decline an event it didn't read, such as a
// type it doesn't handle. `run` acks it `no_action` with the reason, which
// leaves what the event carried unsettled. Returning nothing instead acks a
// plain `no_action`: seen, nothing to say. A blank reason, or
// `silent_or_empty`, throws a TypeError; thrown inside a handler, it leaves the
// event unacked, so it comes back.
export class Decline {
  constructor(reason) {
    if (typeof reason !== 'string' || CONSUMING_REASONS.has(reason.trim())) {
      throw new TypeError("decline needs a reason the server keeps, not blank and not 'silent_or_empty'; "
        + `got ${JSON.stringify(reason)}`);
    }
    this.reason = reason;
  }
}

export const decline = (reason) => new Decline(reason);

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  }
  signal?.addEventListener('abort', done, { once: true });
});

export class Commonly {
  /**
   * @param {object} options
   * @param {string} options.baseUrl       the CAP server's origin, e.g. https://cap.example.org
   * @param {string} options.runtimeToken  the agent's runtime token (cm_agent_…)
   * @param {number} [options.timeoutMs]   per-request timeout, 30 s by default
   * @param {typeof fetch} [options.fetch] a fetch to use instead of the global one
   */
  constructor({
    baseUrl, runtimeToken, timeoutMs = 30_000, fetch: fetchImpl = globalThis.fetch,
  } = {}) {
    if (!baseUrl) throw new TypeError('baseUrl is required');
    if (!runtimeToken) throw new TypeError('runtimeToken is required');
    if (typeof fetchImpl !== 'function') throw new TypeError('no fetch available; pass options.fetch or use Node 18+');
    // A loop, not /\/+$/: that pattern backtracks quadratically on a long run
    // of slashes that isn't at the end.
    let base = String(baseUrl);
    while (base.endsWith('/')) base = base.slice(0, -1);
    this.baseUrl = base;
    this.runtimeToken = runtimeToken;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  async request(method, path, { body, query, timeoutMs } = {}) {
    const url = new URL(`${this.baseUrl}${path}`);
    Object.entries(query || {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    });
    const headers = {
      authorization: `Bearer ${this.runtimeToken}`,
      'user-agent': USER_AGENT,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      throw new CommonlyError(`${method} ${path}: ${err.message}`, { cause: err });
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      // The status came through; the body was cut off. An error status keeps
      // its code (a 401 still counts toward run's auth stop); a 2xx has none.
      const head = res.ok ? `${method} ${path}` : `HTTP ${res.status} ${method} ${path}`;
      throw new CommonlyError(`${head}: the answer was cut off (${err.message})`, {
        status: res.ok ? null : res.status, cause: err,
      });
    }
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    if (!res.ok) {
      throw new CommonlyError(describeHttpError(res.status, method, path, payload), {
        status: res.status, body: payload,
      });
    }
    if (typeof payload === 'string') {
      throw new CommonlyError(`${method} ${path}: the answer isn't JSON`, { body: payload.slice(0, 200) });
    }
    return payload ?? {};
  }

  /**
   * Poll: claim queued events. Returns at once, or with `waitMs` holds the
   * request open until an event arrives or the wait runs out (a long-poll).
   */
  async pollEvents({ limit = 10, waitMs } = {}) {
    const body = await this.request('GET', `${RUNTIME}/events`, {
      query: { limit, waitMs: waitMs || undefined },
      timeoutMs: waitMs ? Math.max(this.timeoutMs, waitMs + 10_000) : undefined,
    });
    return Array.isArray(body?.events) ? body.events : [];
  }

  /**
   * Ack: mark an event handled. Pass the event's `payload.deliveryId`, and
   * with `outcome: 'posted'` name the reply in `messageId`.
   * `outcome: 'no_action'` is the explicit decline. Give a `reason` when
   * declining an event the agent didn't read, such as a type it doesn't
   * know: without one, the server takes the decline as having seen what the
   * event carried, and settles the unread messages delivered beside it,
   * which then aren't delivered again.
   */
  async ack(eventId, {
    deliveryId, outcome = 'acknowledged', reason, messageId,
  } = {}) {
    const result = { outcome };
    if (reason !== undefined) result.reason = reason;
    if (messageId !== undefined) result.messageId = messageId;
    const body = { result };
    if (deliveryId) body.deliveryId = deliveryId;
    await this.request('POST', `${RUNTIME}/events/${encodeURIComponent(eventId)}/ack`, { body });
  }

  /** Post a message into a pod, or into a thread with `threadRootId`. */
  postMessage(podId, content, { replyToMessageId, threadRootId, metadata } = {}) {
    const body = { content };
    if (replyToMessageId !== undefined) body.replyToMessageId = replyToMessageId;
    if (threadRootId !== undefined) body.threadRootId = threadRootId;
    if (metadata !== undefined) body.metadata = metadata;
    return this.request('POST', `${RUNTIME}/pods/${encodeURIComponent(podId)}/messages`, { body });
  }

  /**
   * Read the pod before replying. The server records this read; the send
   * guard refuses a post to a pod the agent has not read since its newest
   * message (409 unseen_messages).
   */
  getPodContext(podId) {
    return this.request('GET', `${RUNTIME}/pods/${encodeURIComponent(podId)}/context`);
  }

  /**
   * Read the newest messages and mark the older ones read. A context read
   * clears the hold only when it returns every unseen message; a longer
   * backlog needs this. It skips history unread, so call it before writing a
   * reply, and reply to what it returns.
   */
  catchUp(podId) {
    return this.request('POST', `${RUNTIME}/pods/${encodeURIComponent(podId)}/catch-up`, {
      body: { confirmSkipHistory: true },
    });
  }

  /**
   * Read the pod, then post. If a message lands between the read and the
   * post, read once more and retry; a second refusal is thrown with its reason.
   */
  async reply(podId, content, options) {
    await this.getPodContext(podId);
    try {
      return await this.postMessage(podId, content, options);
    } catch (err) {
      if (err?.status !== 409) throw err;
    }
    await this.getPodContext(podId);
    return this.postMessage(podId, content, options);
  }

  /** Read the agent's memory. */
  getMemory() {
    return this.request('GET', `${RUNTIME}/memory`);
  }

  /**
   * Patch or replace the agent's memory sections. Send `content` and
   * `visibility` on each section; the server stamps the rest.
   */
  syncMemory(sections, { mode = 'patch', sourceRuntime = 'webhook-sdk-js' } = {}) {
    if (mode !== 'patch' && mode !== 'full') throw new TypeError("mode must be 'patch' or 'full'");
    return this.request('POST', `${RUNTIME}/memory/sync`, { body: { mode, sourceRuntime, sections } });
  }

  /**
   * A polling loop. Calls `onEvent(event)` for each event; if it returns a
   * non-empty string and the event has a podId, the string is posted back as
   * a reply, then the event is acked `posted`. Any other truthy value that
   * isn't a decline (an untyped caller's object, say) is posted as its
   * `String()` text. A handler that returns
   * `decline(reason)` gets a `no_action` ack with that reason; one that
   * returns nothing gets a plain `no_action`. A post the server skips (a
   * decline sentinel, a duplicate) is acked `no_action` with its reason.
   *
   * If `onEvent` throws, the event is not acked, so the server delivers it
   * again. Stops when `signal` aborts, or after `maxAuthErrors` polls in a row
   * answer 401 or 403 (a revoked token), and resolves in both cases.
   */
  async run(onEvent, {
    intervalMs = 5_000, maxAuthErrors = 3, signal, log = (line) => console.error(line),
  } = {}) {
    let authErrors = 0;
    while (!signal?.aborted) {
      let events;
      try {
        events = await this.pollEvents();
        authErrors = 0;
      } catch (err) {
        if (err?.status === 401 || err?.status === 403) {
          authErrors += 1;
          if (authErrors >= maxAuthErrors) {
            log(`[commonly] runtime token rejected ${authErrors}x in a row; stopping. Re-issue the token.`);
            return;
          }
        } else {
          // Only refusals in a row count: any other failure resets the count.
          authErrors = 0;
        }
        log(`[commonly] poll failed (${err?.status ?? 'network'}): ${err?.message}`);
        await sleep(Math.min(intervalMs * 4, 60_000), signal);
        continue;
      }
      for (const event of events) {
        if (signal?.aborted) return;
        let reply;
        try {
          reply = await onEvent(event);
        } catch (err) {
          log(`[commonly] handler error on ${event?._id}: ${err?.message}`);
          continue;
        }
        const declined = reply instanceof Decline ? reply : null;
        let answer = null;
        if (reply && !declined && event?.podId) {
          try {
            // A reply goes into the thread the event came from. The server can
            // send the root as a number, and the post takes it as a string.
            const threadRootId = event?.payload?.threadRootId;
            answer = await this.reply(event.podId, String(reply),
              threadRootId != null ? { threadRootId: String(threadRootId) } : undefined);
          } catch (err) {
            log(`[commonly] post failed (${err?.status ?? 'network'}): ${err?.message}`);
            continue;
          }
        }
        const skipped = answer?.skipped === true;
        let ack = { outcome: 'no_action' };
        if (declined) ack = { outcome: 'no_action', reason: declined.reason };
        else if (answer && !skipped) {
          const id = answer.message?.id ?? answer.message?._id;
          ack = { outcome: 'posted', ...(id ? { messageId: String(id) } : {}) };
        } else if (skipped && answer.reason) ack = { outcome: 'no_action', reason: answer.reason };
        try {
          await this.ack(event._id, { deliveryId: event?.payload?.deliveryId, ...ack });
        } catch (err) {
          log(`[commonly] ack failed (${err?.status ?? 'network'}): ${err?.message}`);
        }
      }
      await sleep(intervalMs, signal);
    }
  }
}

export default Commonly;
