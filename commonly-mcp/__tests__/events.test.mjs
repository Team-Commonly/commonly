/**
 * MCP Events (spike, off by default): the server offers Commonly @mentions and
 * task assignments as `io.modelcontextprotocol/events` push subscriptions.
 *
 * Driven with raw JSON-RPC over the SDK's in-memory transport, because the
 * extension is defined for protocol 2026-07-28 (`server/discover`, no
 * initialize) and the SDK's v1 client cannot speak it.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { parseRetryAfter } from '../src/client.js';
import {
  EVENTS_EXTENSION,
  MENTION_EVENT,
  TASK_EVENT,
  eventsRequested,
  occurrenceFor,
  privateCallbacksAllowed,
  stopOnSignals,
} from '../src/events.js';
import { createHmac } from 'crypto';
import { EventEmitter } from 'events';
import { jest } from '@jest/globals';

const TOKEN = 'cm_agent_secret_never_shown';
const cfg = { baseUrl: 'https://x.example', token: TOKEN };
const SUB = 'io.modelcontextprotocol/subscriptionId';
const EVENTS_PATH = '/api/agents/runtime/events';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(5);
  }
  return false;
};

const mention = (id, extra = {}) => ({
  _id: id,
  type: 'chat.mention',
  podId: 'pod1',
  createdAt: '2026-11-26T10:00:00.000Z',
  payload: {
    messageId: '41',
    deliveryId: `d-${id}`,
    userId: 'u1',
    username: 'sam',
    senderIsHuman: true,
    rawContent: '@bot can you look at the failing build?',
    content: '[framed wake text]\n\n@bot can you look at the failing build?',
    ...extra,
  },
});

const assignment = (id) => ({
  _id: id,
  type: 'message.posted',
  podId: 'pod1',
  createdAt: '2026-11-26T10:01:00.000Z',
  payload: {
    deliveryId: `d-${id}`,
    boardWake: true,
    wakeReason: 'assignee',
    taskId: 'row-7',
    taskKind: 'updated',
    content: 'Your board changed.\n- row-7: fix the build',
  },
});

/** A stub CAP backend: each GET /events answers the next scripted page. */
const scriptedApi = (pages = []) => {
  const calls = [];
  let page = 0;
  const requestImpl = async (config, { method, path, body, query }) => {
    calls.push({ method, path, body, query, token: config.token });
    if (path === EVENTS_PATH && method === 'GET') {
      const next = pages[page];
      page += 1;
      return { events: next || [] };
    }
    return { success: true };
  };
  return { calls, requestImpl, polls: () => calls.filter((c) => c.path === EVENTS_PATH).length };
};

/** A promise the test settles by hand. */
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

/** A CAP backend whose next poll returns whatever the test queued. */
const queuedApi = () => {
  const queue = [];
  const calls = [];
  const requestImpl = async (config, { method, path, body }) => {
    calls.push({ method, path, body });
    if (path === EVENTS_PATH && method === 'GET') return { events: queue.splice(0) };
    return { success: true };
  };
  return { queue, calls, requestImpl };
};

const isEvent = (message, subscription, eventId) => message?.method === 'notifications/events/event'
  && (subscription === undefined || message.params._meta[SUB] === subscription)
  && (eventId === undefined || message.params.eventId === eventId);

/** A raw JSON-RPC peer on the in-memory transport. */
const rawPeer = async (handle, { delayMs = 0, intercept = null } = {}) => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  if (delayMs) {
    // Backpressure: every server write takes this long to land.
    const send = serverSide.send.bind(serverSide);
    serverSide.send = async (message, options) => { await sleep(delayMs); return send(message, options); };
  }
  if (intercept) {
    // A test decides how each server write lands: hold it, fail it, or pass it on.
    const send = serverSide.send.bind(serverSide);
    serverSide.send = (message, options) => intercept(message, () => send(message, options));
  }
  const seen = [];
  const waiting = new Map();
  clientSide.onmessage = (message) => {
    seen.push(message);
    if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
    }
  };
  await handle.connect(serverSide);
  await clientSide.start();
  let next = 100;
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  const send = (method, params = {}, id = (next += 1)) => {
    const answered = new Promise((resolve) => { waiting.set(id, resolve); });
    clientSide.send({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } });
    return { id, answered };
  };
  const notifications = (method) => seen.filter((m) => m.method === method);
  const cancel = (requestId) => clientSide.send({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId },
  });
  return {
    send, seen, notifications, cancel, close: () => clientSide.close(), raw: (message) => clientSide.send(message),
  };
};

const quiet = { log: () => {}, intervalMs: 5, busyDelayMs: 1 };

describe('the flag', () => {
  it('is off unless COMMONLY_MCP_EVENTS is truthy or --events is passed', () => {
    expect(eventsRequested({ env: {}, argv: [] })).toBe(false);
    expect(eventsRequested({ env: { COMMONLY_MCP_EVENTS: '0' }, argv: [] })).toBe(false);
    expect(eventsRequested({ env: { COMMONLY_MCP_EVENTS: '1' }, argv: [] })).toBe(true);
    expect(eventsRequested({ env: { COMMONLY_MCP_EVENTS: 'true' }, argv: [] })).toBe(true);
    expect(eventsRequested({ env: {}, argv: ['--events'] })).toBe(true);
  });
});

describe('events off (the default)', () => {
  it('declares exactly what it did before, answers no events/* or server/discover, and never polls', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const handle = createServer(cfg, { env: {}, eventsOptions: { ...quiet, requestImpl: api.requestImpl } });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-host', version: '0.0.0' });
    await handle.connect(serverSide);
    await client.connect(clientSide);
    expect(client.getServerCapabilities()).toEqual({ tools: {} });
    expect(client.getInstructions()).toBeUndefined();
    await expect(client.request({ method: 'server/discover', params: {} }, { parse: (x) => x }))
      .rejects.toMatchObject({ code: -32601 });
    await expect(client.request({ method: 'events/list', params: {} }, { parse: (x) => x }))
      .rejects.toMatchObject({ code: -32601 });
    await sleep(30);
    expect(api.calls).toHaveLength(0);
    expect(handle.events).toBeNull();
    await client.close();
  });

  it('lists the same tools with and without the flag', async () => {
    const list = async (events) => {
      const handle = createServer(cfg, { env: {}, events, eventsOptions: quiet });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-host', version: '0.0.0' });
      await handle.connect(serverSide);
      await client.connect(clientSide);
      const { tools } = await client.listTools();
      await client.close();
      return JSON.stringify(tools);
    };
    expect(await list(true)).toBe(await list(false));
  });
});

describe('events on', () => {
  const on = (api, extra = {}) => createServer(cfg, {
    env: {}, events: true, eventsOptions: { ...quiet, requestImpl: api.requestImpl, epoch: 'ep1', ...extra },
  });

  it('advertises the extension through server/discover (2026-07-28) and at initialize', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const discovered = await peer.send('server/discover').answered;
    expect(discovered.result.supportedVersions).toEqual(['2026-07-28']);
    // The Final spec's `extensions` key, and the pre-Final draft's top-level
    // `events` that Eve and OpenClaw read.
    expect(discovered.result.capabilities).toEqual({ tools: {}, events: {}, extensions: { [EVENTS_EXTENSION]: {} } });
    expect(discovered.result.resultType).toBe('complete');
    expect(discovered.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
    expect(discovered.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('@commonlyai/mcp');

    const legacy = await peer.send('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '0' },
    }).answered;
    expect(legacy.result.capabilities.extensions).toEqual({ [EVENTS_EXTENSION]: {} });
    expect(legacy.result.capabilities.events).toEqual({});
    await peer.close();
  });

  it('adds resultType to every 2026-07-28 result, and leaves legacy results as they were', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const modern = await peer.send('tools/list').answered;
    expect(modern.result.resultType).toBe('complete');
    expect(modern.result.ttlMs).toBe(0);
    expect(modern.result.cacheScope).toBe('private');
    expect(modern.result.tools.length).toBeGreaterThan(0);
    const id = 9001;
    try {
      // No 2026-07-28 envelope in _meta: a legacy request.
      await peer.raw({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
      expect(await waitFor(() => peer.seen.some((m) => m.id === id))).toBe(true);
      const legacy = peer.seen.find((m) => m.id === id);
      expect(legacy.result.resultType).toBeUndefined();
      expect(legacy.result.ttlMs).toBeUndefined();
    } finally {
      await peer.close();
    }
  });

  it('marks a 2026-07-28 request the transport delivers while it starts', async () => {
    const handle = on(scriptedApi());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const seen = [];
    clientSide.onmessage = (message) => { seen.push(message); };
    // Sent before connect: the in-memory transport queues it and hands it
    // over from start(), as a transport with buffered input would.
    await clientSide.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    });
    try {
      await handle.connect(serverSide);
      expect(await waitFor(() => seen.some((m) => m.id === 5))).toBe(true);
      const reply = seen.find((m) => m.id === 5);
      expect(reply.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
    } finally {
      await clientSide.close();
    }
  });

  it('lists exactly the mention and task-assignment event types, by every mode, and polls nothing yet', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const peer = await rawPeer(on(api));
    const { result } = await peer.send('events/list').answered;
    expect(result.resultType).toBe('complete');
    expect(result.events.map((e) => e.name)).toEqual([MENTION_EVENT, TASK_EVENT]);
    for (const type of result.events) {
      expect(type.delivery).toEqual(['poll', 'push', 'webhook']);
      expect(type.inputSchema.type).toBe('object');
      expect(type.payloadSchema.type).toBe('object');
      expect(type.description).toMatch(/untrusted/i);
    }
    await sleep(30);
    expect(api.polls()).toBe(0);
    await peer.close();
  });

  it('refuses an event type it does not offer, by any mode', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const unknown = await peer.send('events/stream', { name: 'message.posted' }).answered;
    expect(unknown.error.code).toBe(-32023);
    const badArgs = await peer.send('events/stream', { name: MENTION_EVENT, arguments: { pod: 1 } }).answered;
    expect(badArgs.error.code).toBe(-32602);
    const poll = await peer.send('events/poll', { name: 'message.posted', cursor: null }).answered;
    expect(poll.error.code).toBe(-32023);
    const hook = await peer.send('events/subscribe', { name: 'message.posted', delivery: {} }).answered;
    expect(hook.error.code).toBe(-32023);
    expect(api.polls()).toBe(0);
    await peer.close();
  });

  it('subscribes with events/stream and pushes a mention with the payload an agent acts on, then acks it', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const peer = await rawPeer(on(api));
    const stream = peer.send('events/stream', { name: MENTION_EVENT, cursor: null, heartbeatMs: 15000 });

    await waitFor(() => peer.notifications('notifications/events/event').length === 1);
    const [active] = peer.notifications('notifications/events/active');
    expect(active.params).toEqual({
      cursor: 'ep1:0', truncated: false, heartbeatMs: 15000, _meta: { [SUB]: stream.id },
    });
    const [event] = peer.notifications('notifications/events/event');
    expect(event.params).toEqual({
      eventId: 'e1',
      name: MENTION_EVENT,
      timestamp: '2026-11-26T10:00:00.000Z',
      data: {
        podId: 'pod1',
        messageId: '41',
        threadRootId: '',
        senderId: 'u1',
        senderName: 'sam',
        eventType: 'chat.mention',
        excerpt: '@bot can you look at the failing build?',
      },
      cursor: 'ep1:1',
      _meta: { [SUB]: stream.id },
    });
    await waitFor(() => api.calls.some((c) => c.path.endsWith('/ack')));
    const ack = api.calls.find((c) => c.path.endsWith('/ack'));
    expect(ack.path).toBe(`${EVENTS_PATH}/e1/ack`);
    expect(ack.body).toEqual({
      result: { outcome: 'acknowledged', reason: 'delivered as an MCP event' }, deliveryId: 'd-e1',
    });
    await peer.close();
  });

  it('pushes a task assignment on its own stream', async () => {
    const api = scriptedApi([[assignment('t1')]]);
    const peer = await rawPeer(on(api));
    peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => peer.notifications('notifications/events/event').length === 1);
    const [event] = peer.notifications('notifications/events/event');
    expect(event.params.name).toBe(TASK_EVENT);
    expect(event.params.data).toEqual({
      podId: 'pod1', taskId: 'row-7', taskKind: 'updated', excerpt: 'Your board changed. - row-7: fix the build',
    });
    await peer.close();
  });

  it('acks other claimed events without a push, and offers no other event types', async () => {
    const api = scriptedApi([[
      { _id: 'h1', type: 'heartbeat', podId: 'pod1', payload: { deliveryId: 'd-h1' } },
      { _id: 'm1', type: 'message.posted', podId: 'pod1', payload: { deliveryId: 'd-m1', content: 'hi' } },
      { _id: 'g1', ...mention('g1'), deliveryMode: 'digest' },
      mention('k1', { triggerAuthor: 'kernel', assignedTaskWake: true }),
      mention('k2', { createdTaskOutcomes: [{ id: 'w', taskId: 't', state: 'done' }] }),
      mention('e1'),
    ]]);
    const peer = await rawPeer(on(api));
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => api.calls.filter((c) => c.path.endsWith('/ack')).length === 6);
    const events = peer.notifications('notifications/events/event');
    expect(events.map((e) => e.params.eventId)).toEqual(['e1']);
    const acks = api.calls.filter((c) => c.path.endsWith('/ack'));
    for (const id of ['h1', 'm1', 'g1', 'k1', 'k2']) {
      const one = acks.find((c) => c.path === `${EVENTS_PATH}/${id}/ack`);
      expect(one.body.result.outcome).toBe('no_action');
      expect(one.body.result.reason).toMatch(/^events mode: /);
    }
    await peer.close();
  });

  it('resumes from a cursor without duplicates, and replays only what came after it', async () => {
    const api = scriptedApi([[mention('e1')], [mention('e2')]]);
    const handle = on(api);
    const peer = await rawPeer(handle);
    const first = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => peer.notifications('notifications/events/event').length === 2);
    const cursorAfterE1 = peer.notifications('notifications/events/event')[0].params.cursor;
    peer.cancel(first.id);
    await waitFor(() => handle.events.streamCount === 0);
    await handle.events.done();
    const pollsAfterCancel = api.polls();
    await sleep(30);
    // No open stream: nothing more is claimed.
    expect(api.polls()).toBe(pollsAfterCancel);

    const second = peer.send('events/stream', { name: MENTION_EVENT, cursor: cursorAfterE1 });
    await waitFor(() => peer.notifications('notifications/events/event')
      .filter((n) => n.params._meta[SUB] === second.id).length === 1);
    await sleep(30);
    const replayed = peer.notifications('notifications/events/event')
      .filter((n) => n.params._meta[SUB] === second.id);
    expect(replayed.map((n) => n.params.eventId)).toEqual(['e2']);
    const active = peer.notifications('notifications/events/active')
      .find((n) => n.params._meta[SUB] === second.id);
    expect(active.params.truncated).toBe(false);
    await peer.close();
  });

  it('marks a cursor from another server run as truncated and starts from now', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const stream = peer.send('events/stream', { name: MENTION_EVENT, cursor: 'old-run:5' });
    await waitFor(() => peer.notifications('notifications/events/active').length === 1);
    const [active] = peer.notifications('notifications/events/active');
    expect(active.params).toMatchObject({ cursor: 'ep1:0', truncated: true, _meta: { [SUB]: stream.id } });
    await peer.close();
  });

  it('takes no subscription arguments: the poll cannot filter, so a filter would only discard', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const filtered = await peer.send('events/stream', { name: MENTION_EVENT, arguments: { podId: 'pod2' } }).answered;
    expect(filtered.error.code).toBe(-32602);
    const { result } = await peer.send('events/list').answered;
    for (const type of result.events) expect(type.inputSchema.properties).toEqual({});
    await peer.close();
  });

  it('holds a mention, unacked, while only a task stream is open, and delivers it when a mention stream opens', async () => {
    const api = scriptedApi([[mention('e1'), assignment('t1')]]);
    const handle = on(api);
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/t1/ack`));
    await waitFor(() => api.polls() >= 3);
    // The assignment went out; the mention is held, neither acked nor released.
    expect(peer.notifications('notifications/events/event').map((n) => n.params.eventId)).toEqual(['t1']);
    expect(api.calls.some((c) => c.path === `${EVENTS_PATH}/e1/ack`)).toBe(false);
    expect(api.calls.some((c) => c.path === `${EVENTS_PATH}/release`)).toBe(false);
    expect(handle.events.heldCount).toBe(1);

    const mentions = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/e1/ack`));
    const written = peer.notifications('notifications/events/event')
      .filter((n) => n.params._meta[SUB] === mentions.id);
    expect(written.map((n) => n.params.eventId)).toEqual(['e1']);
    expect(api.calls.find((c) => c.path === `${EVENTS_PATH}/e1/ack`).body.result.outcome).toBe('acknowledged');
    expect(handle.events.heldCount).toBe(0);
    await peer.close();
  });

  it('hands a held mention back when the server stops, instead of acking it', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const handle = on(api);
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => handle.events.heldCount === 1);
    await peer.close();
    await handle.events.done();
    const released = api.calls.find((c) => c.path === `${EVENTS_PATH}/release`);
    expect(released.body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
  });

  it('at a full hold, releases the oldest held events and keeps polling with backoff', async () => {
    // A fake kernel: claims oldest-first, a release puts a row back to pending,
    // and a claim spends an attempt; at the ceiling a release is refused and the
    // row stays claimed (the kernel's sweep retires it), as the backend does.
    const CEILING = 6;
    const rows = Array.from({ length: 60 }, (_, i) => ({ event: mention(`m${String(i).padStart(2, '0')}`), status: 'pending', attempts: 0 }));
    rows.push({ event: assignment('t1'), status: 'pending', attempts: 0 });
    const calls = [];
    // Taken when t1 is acked: the fake clock runs on after it.
    let atT1 = null;
    const requestImpl = async (config, { method, path, body }) => {
      calls.push({ method, path, body });
      if (path.endsWith('/t1/ack') && !atT1) {
        atT1 = { polls: calls.filter((c) => c.path === EVENTS_PATH).length, clock, waits: [...waits] };
      }
      if (path === EVENTS_PATH && method === 'GET') {
        const page = rows.filter((r) => r.status === 'pending').slice(0, 10);
        for (const r of page) { r.status = 'delivered'; r.attempts += 1; }
        return { events: page.map((r) => r.event) };
      }
      if (path === `${EVENTS_PATH}/release`) {
        for (const { eventId } of body.events) {
          const row = rows.find((r) => String(r.event._id) === eventId);
          if (row && row.status === 'delivered' && row.attempts < CEILING) row.status = 'pending';
        }
      }
      if (path.endsWith('/ack')) {
        const row = rows.find((r) => path.includes(`/${r.event._id}/ack`));
        if (row) row.status = 'acked';
      }
      return { success: true };
    };
    // A fake clock: every wait the hub asks for adds to it and returns at once.
    let clock = 0;
    const waits = [];
    let maxHeld = 0;
    let handle;
    const setTimer = (fn, ms) => {
      clock += ms;
      waits.push(ms);
      maxHeld = Math.max(maxHeld, handle?.events?.heldCount || 0);
      const id = setImmediate(fn);
      return { unref: () => {}, id };
    };
    const clearTimer = (t) => { if (t) clearImmediate(t.id); };
    handle = on({ requestImpl }, {
      intervalMs: 1000, busyDelayMs: 250, maxBackoffMs: 8000, setTimer, clearTimer,
    });
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: TASK_EVENT });
    const got = await waitFor(() => peer.notifications('notifications/events/event')
      .some((n) => n.params.eventId === 't1') && atT1, 5000);
    expect(got).toBeTruthy();
    const { polls } = atT1;
    const releases = calls.filter((c) => c.path === `${EVENTS_PATH}/release`);
    // The hold stays bounded: at most one page over the cap.
    expect(maxHeld).toBeLessThanOrEqual(60);
    // Everything not written went back through /events/release; no mention was acked.
    expect(releases.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.path.endsWith('/ack') && !c.path.includes('/t1/'))).toBe(false);
    // No tight loop: the waits after a full hold back off, doubling to the cap.
    expect(atT1.waits).toContain(2000);
    expect(atT1.waits).toContain(8000);
    expect(Math.max(...atT1.waits)).toBe(8000);
    expect(polls).toBeLessThan(80);
    expect(atT1.clock / polls).toBeGreaterThan(1000);
    await peer.close();
  });

  it('writes an event once when a held copy and a redelivery race under backpressure', async () => {
    const queue = [];
    const requestImpl = async (config, { method, path }) => {
      if (path === EVENTS_PATH && method === 'GET') return { events: queue.splice(0) };
      return { success: true };
    };
    const handle = on({ requestImpl });
    const peer = await rawPeer(handle, { delayMs: 40 });
    peer.send('events/stream', { name: TASK_EVENT });
    queue.push(mention('e1'));
    await waitFor(() => handle.events.heldCount === 1);
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => peer.notifications('notifications/events/active').length === 2);
    // While the held copy's write is in flight, the kernel's lease requeued
    // it, so the next poll hands it over again.
    queue.push(mention('e1', { deliveryId: 'd-e1-again' }));
    await waitFor(() => handle.events.heldCount === 0);
    await sleep(200);
    const writes = peer.notifications('notifications/events/event').filter((n) => n.params.eventId === 'e1');
    expect(writes).toHaveLength(1);
    await peer.close();
  });

  it('never acks an offered event without a successful stream write', async () => {
    const offered = [mention('e1'), assignment('t1'), mention('e2'), assignment('t2')];
    const api = scriptedApi([offered.slice(0, 2), [{ _id: 'h1', type: 'heartbeat' }], offered.slice(2)]);
    const handle = on(api);
    const peer = await rawPeer(handle);
    const tasks = peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => api.polls() >= 4);
    peer.cancel(tasks.id);
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => api.calls.filter((c) => c.path.endsWith('/ack')).length >= 5);
    await sleep(20);
    const written = new Set(peer.notifications('notifications/events/event').map((n) => n.params.eventId));
    for (const event of offered) {
      const ack = api.calls.find((c) => c.path === `${EVENTS_PATH}/${event._id}/ack`);
      if (ack) {
        expect(written.has(event._id)).toBe(true);
        expect(ack.body.result.outcome).toBe('acknowledged');
      }
    }
    expect(['e1', 'e2', 't1', 't2'].every((id) => written.has(id))).toBe(true);
    await peer.close();
  });

  it('releases an event, never acks it, when every write to its stream fails', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const handle = on(api);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const send = serverSide.send.bind(serverSide);
    serverSide.send = (message, options) => (message?.method === 'notifications/events/event'
      ? Promise.reject(new Error('EPIPE: broken pipe'))
      : send(message, options));
    await handle.connect(serverSide);
    await clientSide.start();
    clientSide.send({
      jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: MENTION_EVENT },
    });
    await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/release`));
    const released = api.calls.find((c) => c.path === `${EVENTS_PATH}/release`);
    expect(released.body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    // The broken stream is closed, so nothing is claimed again for it.
    expect(handle.events.streamCount).toBe(0);
    await clientSide.close();
  });

  it('ends open streams with notifications/events/terminated on a 401, and refuses new ones', async () => {
    const requestImpl = async () => {
      const error = new Error('Unauthorized');
      error.status = 401;
      throw error;
    };
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl, epoch: 'ep1' },
    });
    const peer = await rawPeer(handle);
    const stream = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => peer.notifications('notifications/events/terminated').length === 1);
    const [terminated] = peer.notifications('notifications/events/terminated');
    expect(terminated.params).toMatchObject({ error: { code: -32024, message: 'Forbidden' }, _meta: { [SUB]: stream.id } });
    const final = await stream.answered;
    expect(final.result).toMatchObject({ resultType: 'complete' });
    const again = await peer.send('events/stream', { name: MENTION_EVENT }).answered;
    expect(again.error.code).toBe(-32024);
    const beats = peer.notifications('notifications/events/heartbeat').length;
    await sleep(30);
    expect(peer.notifications('notifications/events/heartbeat').length).toBe(beats);
    await peer.close();
  });

  it('gives every written event its own cursor when a held write and a live write overlap', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl });
    const peer = await rawPeer(handle, { delayMs: 40 });
    peer.send('events/stream', { name: TASK_EVENT });
    api.queue.push(mention('e1'));
    await waitFor(() => handle.events.heldCount === 1);
    const mentions = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => peer.notifications('notifications/events/active').length === 2);
    // The held e1 is being written to the new stream; a fresh e2 arrives now.
    api.queue.push(mention('e2'));
    await waitFor(() => peer.seen.filter((m) => isEvent(m, mentions.id)).length === 2);
    const cursors = peer.seen.filter((m) => isEvent(m, mentions.id)).map((m) => m.params.cursor);
    expect(new Set(cursors).size).toBe(2);
    // Delivery order matches cursor order.
    const positions = cursors.map((c) => Number(c.split(':')[1]));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    await peer.close();
  });

  it('does not count a write to a stream the client cancelled as delivered', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl });
    const gate = deferred();
    let pending = false;
    let first;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (first && isEvent(message, first.id, 'e1')) {
          pending = true;
          return gate.promise.then(() => { throw new Error('EPIPE: broken pipe'); });
        }
        return pass();
      },
    });
    first = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => handle.events.streamCount === 1);
    const second = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => handle.events.streamCount === 2);
    api.queue.push(mention('e1'));
    await waitFor(() => pending);
    // The client cancels the second stream while the first stream's write hangs.
    peer.cancel(second.id);
    await waitFor(() => handle.events.streamCount === 1);
    gate.resolve();
    expect(await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/release`))).toBe(true);
    expect(api.calls.find((c) => c.path === `${EVENTS_PATH}/release`).body)
      .toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    await peer.close();
  });

  it('a resuming stream receives an event committed during its replay', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl });
    const gate = deferred();
    let replaying = false;
    let resumed;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (resumed && isEvent(message, resumed.id, 'e1') && !replaying) {
          replaying = true;
          return gate.promise.then(pass);
        }
        return pass();
      },
    });
    const live = peer.send('events/stream', { name: MENTION_EVENT });
    api.queue.push(mention('e1'));
    await waitFor(() => peer.seen.some((m) => isEvent(m, live.id, 'e1')));
    resumed = peer.send('events/stream', { name: MENTION_EVENT, cursor: 'ep1:0' });
    await waitFor(() => replaying);
    // e2 is committed while the replay of e1 to the resuming stream is held open.
    api.queue.push(mention('e2'));
    await sleep(40);
    gate.resolve();
    await waitFor(() => peer.seen.some((m) => isEvent(m, resumed.id, 'e2')), 1000);
    const got = peer.seen.filter((m) => isEvent(m, resumed.id)).map((m) => m.params.eventId);
    expect(got).toEqual(['e1', 'e2']);
    expect(peer.seen.some((m) => isEvent(m, live.id, 'e2'))).toBe(true);
    await peer.close();
  });

  it('never sends a cursor past an event the stream has not received, even while its replay stalls', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl }, { minHeartbeatMs: 10 });
    const gate = deferred();
    let stalled = false;
    let resumed;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (resumed && isEvent(message, resumed.id, 'e2') && !stalled) {
          stalled = true;
          return gate.promise.then(pass);
        }
        return pass();
      },
    });
    const live = peer.send('events/stream', { name: MENTION_EVENT });
    api.queue.push(mention('e1'), mention('e2'));
    await waitFor(() => peer.seen.filter((m) => isEvent(m, live.id)).length === 2);
    resumed = peer.send('events/stream', { name: MENTION_EVENT, cursor: 'ep1:0', heartbeatMs: 10 });
    await waitFor(() => stalled);
    // The replay of e2 stalls across several heartbeat intervals.
    await waitFor(() => peer.notifications('notifications/events/heartbeat')
      .filter((n) => n.params._meta[SUB] === resumed.id).length >= 2, 500);
    gate.resolve();
    await waitFor(() => peer.seen.some((m) => isEvent(m, resumed.id, 'e2')));
    const position = (cursor) => Number(cursor.split(':')[1]);
    let received = 0;
    const mine = peer.seen.filter((m) => m.method?.startsWith('notifications/events/')
      && m.params?._meta?.[SUB] === resumed.id);
    expect(mine.some((m) => m.method === 'notifications/events/heartbeat')).toBe(true);
    for (const m of mine) {
      if (m.method === 'notifications/events/event') {
        received = Math.max(received, position(m.params.cursor));
      } else if (m.params.cursor) {
        // active and heartbeat: never ahead of what this stream received.
        expect(position(m.params.cursor)).toBeLessThanOrEqual(received);
      }
    }
    await peer.close();
  });

  it('writes an event once when a drain of the hold and a redelivery start together', async () => {
    // The drain (a mention stream opening) and the redelivery (a poll
    // answering) start a few microtasks apart; sweep the gap so one lands
    // inside the other's check-then-write window.
    for (let gap = 0; gap <= 16; gap += 1) {
      const answer = deferred();
      let gated = false;
      let queue = [mention('e1')];
      const calls = [];
      const requestImpl = async (config, { method, path }) => {
        calls.push({ method, path });
        if (path === EVENTS_PATH && method === 'GET') {
          if (gated) {
            gated = false;
            await answer.promise;
            return { events: [mention('e1', { deliveryId: 'd-e1-again' })] };
          }
          return { events: queue.splice(0) };
        }
        return { success: true };
      };
      const handle = on({ requestImpl });
      const opening = deferred();
      let m;
      // eslint-disable-next-line no-await-in-loop
      const peer = await rawPeer(handle, {
        intercept: (message, pass) => (m && message?.method === 'notifications/events/active'
          && message.params._meta[SUB] === m.id ? opening.promise.then(pass) : pass()),
      });
      peer.send('events/stream', { name: TASK_EVENT });
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => handle.events.heldCount === 1);
      gated = true;
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => !gated);
      m = peer.send('events/stream', { name: MENTION_EVENT });
      // eslint-disable-next-line no-await-in-loop
      await sleep(5);
      opening.resolve();
      // eslint-disable-next-line no-await-in-loop
      for (let i = 0; i < gap; i += 1) await Promise.resolve();
      answer.resolve();
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => calls.filter((c) => c.path.endsWith('/e1/ack')).length >= 1);
      // eslint-disable-next-line no-await-in-loop
      await sleep(20);
      expect(peer.seen.filter((msg) => isEvent(msg, m.id, 'e1')).length).toBe(1);
      queue = [];
      // eslint-disable-next-line no-await-in-loop
      await peer.close();
    }
  });

  it('hands a held event back at once when every write to the stream that opens for it fails', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl });
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => (isEvent(message, undefined, 'e1')
        ? Promise.reject(new Error('EPIPE: broken pipe'))
        : pass()),
    });
    peer.send('events/stream', { name: TASK_EVENT });
    api.queue.push(mention('e1'));
    await waitFor(() => handle.events.heldCount === 1);
    peer.send('events/stream', { name: MENTION_EVENT });
    // Still running: the hand-back comes from the failed fan-out, not from stop().
    expect(await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/release`), 1000)).toBe(true);
    expect(api.calls.find((c) => c.path === `${EVENTS_PATH}/release`).body)
      .toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(handle.events.heldCount).toBe(0);
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    await peer.close();
  });

  it('a held claim goes to a poll or a drain, never both: a drain leaves one a poll took while it waited', async () => {
    // A mention stream opens while a poll is sent a few microtask ticks later.
    // Depending on the gap, the poll takes e1 before the drain looks, while the
    // drain waits on its settle check, or after the drain has it. Every write
    // of e1 to the stream fails, so a drain that writes it hands it back. Each
    // gap must end one way: taken by the poll and acked once, or handed back
    // once. The sweep covers both sides of the drain's wait.
    const outcomes = [];
    for (let ticks = 0; ticks <= 20; ticks += 1) {
      const api = queuedApi();
      const handle = on({ requestImpl: api.requestImpl });
      // eslint-disable-next-line no-await-in-loop
      const peer = await rawPeer(handle, {
        intercept: (message, pass) => (isEvent(message, undefined, 'e1')
          ? Promise.reject(new Error('EPIPE: broken pipe'))
          : pass()),
      });
      try {
        // eslint-disable-next-line no-await-in-loop
        const begin = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: null }).answered).result;
        api.queue.push(mention('e1'));
        // eslint-disable-next-line no-await-in-loop
        expect(await waitFor(() => handle.events.heldCount === 1)).toBe(true);
        peer.send('events/stream', { name: MENTION_EVENT });
        // eslint-disable-next-line no-await-in-loop
        for (let i = 0; i < ticks; i += 1) await null;
        const taken = peer.send('events/poll', { name: MENTION_EVENT, cursor: begin.cursor });
        // eslint-disable-next-line no-await-in-loop
        const got = (await taken.answered).result.events.map((e) => e.eventId);
        const settled = () => api.calls.some((c) => c.path.endsWith('/ack') || c.path === `${EVENTS_PATH}/release`);
        // eslint-disable-next-line no-await-in-loop
        expect(await waitFor(settled)).toBe(true);
        // eslint-disable-next-line no-await-in-loop
        await sleep(30);
        const acked = api.calls.filter((c) => c.path.endsWith('/ack')).length;
        const released = api.calls.filter((c) => c.path === `${EVENTS_PATH}/release`).length;
        outcomes.push({
          ticks, got, acked, released,
        });
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await peer.close();
      }
    }
    for (const outcome of outcomes) {
      const expected = outcome.got.length
        ? { got: ['e1'], acked: 1, released: 0 }
        : { got: [], acked: 0, released: 1 };
      expect(outcome).toEqual({ ticks: outcome.ticks, ...expected });
    }
    // Both endings occur, so the sweep spans the drain's wait.
    expect(outcomes.some((o) => o.got.length)).toBe(true);
    expect(outcomes.some((o) => !o.got.length)).toBe(true);
  });

  it('a held claim enters the replay buffer once when a stream opens and a poll is sent together', async () => {
    // As above, with stream writes that land. Whichever takes e1, the poll or
    // the drain, e1 takes one cursor position: a drain that wrote a claim the
    // poll already took would add it again, and a replay would carry it twice.
    const outcomes = [];
    for (let ticks = 0; ticks <= 20; ticks += 1) {
      const api = queuedApi();
      const handle = on({ requestImpl: api.requestImpl });
      // eslint-disable-next-line no-await-in-loop
      const peer = await rawPeer(handle);
      try {
        // eslint-disable-next-line no-await-in-loop
        const begin = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: null }).answered).result;
        api.queue.push(mention('e1'));
        // eslint-disable-next-line no-await-in-loop
        expect(await waitFor(() => handle.events.heldCount === 1)).toBe(true);
        peer.send('events/stream', { name: MENTION_EVENT });
        // eslint-disable-next-line no-await-in-loop
        for (let i = 0; i < ticks; i += 1) await null;
        const taken = peer.send('events/poll', { name: MENTION_EVENT, cursor: begin.cursor });
        // eslint-disable-next-line no-await-in-loop
        const polled = (await taken.answered).result.events.filter((e) => e.eventId === 'e1').length;
        // eslint-disable-next-line no-await-in-loop
        expect(await waitFor(() => api.calls.some((c) => c.path.endsWith('/ack')))).toBe(true);
        // eslint-disable-next-line no-await-in-loop
        await sleep(30);
        const acked = api.calls.filter((c) => c.path.endsWith('/ack')).length;
        const released = api.calls.filter((c) => c.path === `${EVENTS_PATH}/release`).length;
        // eslint-disable-next-line no-await-in-loop
        const replay = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: begin.cursor }).answered).result;
        outcomes.push({
          ticks, replayed: replay.events.map((e) => e.eventId), acked, released, polled,
        });
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await peer.close();
      }
    }
    for (const { polled, ...outcome } of outcomes) {
      expect(outcome).toEqual({
        ticks: outcome.ticks, replayed: ['e1'], acked: 1, released: 0,
      });
    }
    // Both endings occur, so the sweep spans the drain's wait.
    expect(outcomes.some((o) => o.polled)).toBe(true);
    expect(outcomes.some((o) => !o.polled)).toBe(true);
  });

  it('acks a held event only after its write to the new stream completes', async () => {
    const api = queuedApi();
    const handle = on({ requestImpl: api.requestImpl });
    const gate = deferred();
    let pending = false;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (isEvent(message, undefined, 'e1')) {
          pending = true;
          return gate.promise.then(pass);
        }
        return pass();
      },
    });
    peer.send('events/stream', { name: TASK_EVENT });
    api.queue.push(mention('e1'));
    await waitFor(() => handle.events.heldCount === 1);
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => pending);
    await sleep(30);
    expect(api.calls.some((c) => c.path === `${EVENTS_PATH}/e1/ack`)).toBe(false);
    gate.resolve();
    expect(await waitFor(() => api.calls.some((c) => c.path === `${EVENTS_PATH}/e1/ack`))).toBe(true);
    await peer.close();
  });

  it('sends a 401 termination to a stream that was still opening when the token was refused', async () => {
    const gate = deferred();
    let polled = false;
    const requestImpl = async (_config, { method, path }) => {
      if (path === EVENTS_PATH && method === 'GET') {
        polled = true;
        await gate.promise;
        const error = new Error('Unauthorized');
        error.status = 401;
        throw error;
      }
      return { success: true };
    };
    const handle = on({ requestImpl });
    const opening = deferred();
    const terminating = deferred();
    let second;
    let holdTermination = true;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (second && message?.method === 'notifications/events/active'
          && message.params._meta[SUB] === second.id) {
          return opening.promise.then(pass);
        }
        if (holdTermination && message?.method === 'notifications/events/terminated') {
          // terminateAll is still sending to the first stream when the second registers.
          holdTermination = false;
          return terminating.promise.then(pass);
        }
        return pass();
      },
    });
    const first = peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => polled);
    second = peer.send('events/stream', { name: MENTION_EVENT });
    await sleep(10);
    gate.resolve();
    await sleep(10);
    opening.resolve();
    await sleep(20);
    terminating.resolve();
    expect(await waitFor(() => peer.notifications('notifications/events/terminated').length === 2, 1000)).toBe(true);
    const ids = peer.notifications('notifications/events/terminated').map((n) => n.params._meta[SUB]);
    expect(ids.sort()).toEqual([first.id, second.id].sort());
    expect(handle.events.streamCount).toBe(0);
    await peer.close();
  });

  it('does not rearm the heartbeat after the stream closes', async () => {
    const handle = on(scriptedApi(), { minHeartbeatMs: 10 });
    const beat = deferred();
    let pending = false;
    const peer = await rawPeer(handle, {
      intercept: (message, pass) => {
        if (message?.method === 'notifications/events/heartbeat' && !pending) {
          pending = true;
          return beat.promise.then(pass);
        }
        return pass();
      },
    });
    const HEARTBEAT = 37;
    const stream = peer.send('events/stream', { name: MENTION_EVENT, heartbeatMs: HEARTBEAT });
    await waitFor(() => pending);
    peer.cancel(stream.id);
    await waitFor(() => handle.events.streamCount === 0);
    const spy = jest.spyOn(global, 'setTimeout');
    try {
      beat.resolve();
      await sleep(20);
      expect(spy.mock.calls.filter(([, ms]) => ms === HEARTBEAT)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await peer.close();
    }
  });

  it('waits out Retry-After on a 429 before polling again', async () => {
    const at = [];
    let first = true;
    const requestImpl = async (_config, { path, method }) => {
      if (path === EVENTS_PATH && method === 'GET') {
        at.push(Date.now());
        if (first) {
          first = false;
          const error = new Error('Too Many Requests');
          error.status = 429;
          error.retryAfterMs = 120;
          throw error;
        }
      }
      return { events: [] };
    };
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl, epoch: 'ep1' },
    });
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => at.length >= 2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(110);
    await peer.close();
  });

  it('forgets a cancelled 2026-07-28 request, so a reused id is answered as legacy', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api));
    const stream = peer.send('events/stream', { name: MENTION_EVENT }, 77);
    await waitFor(() => peer.notifications('notifications/events/active').length === 1);
    peer.cancel(stream.id);
    await sleep(10);
    await peer.raw({ jsonrpc: '2.0', id: 77, method: 'tools/list', params: {} });
    await waitFor(() => peer.seen.some((m) => m.id === 77 && m.result));
    const reply = peer.seen.find((m) => m.id === 77 && m.result);
    expect(reply.result.resultType).toBeUndefined();
    await peer.close();
  });

  it('sends heartbeats carrying the cursor while nothing happens', async () => {
    const api = scriptedApi();
    const peer = await rawPeer(on(api, { minHeartbeatMs: 10 }));
    peer.send('events/stream', { name: MENTION_EVENT, heartbeatMs: 10 });
    await waitFor(() => peer.notifications('notifications/events/heartbeat').length >= 2);
    const [beat] = peer.notifications('notifications/events/heartbeat');
    expect(beat.params.cursor).toBe('ep1:0');
    await peer.close();
  });

  it('stops polling when the transport closes and hands back what it could not deliver', async () => {
    let release;
    const api = scriptedApi();
    const requestImpl = async (config, opts) => {
      if (opts.path === EVENTS_PATH && opts.method === 'GET' && api.polls() === 0) {
        api.calls.push({ ...opts, token: config.token });
        await new Promise((r) => { release = r; });
        return { events: [mention('e1')] };
      }
      return api.requestImpl(config, opts);
    };
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl, epoch: 'ep1' },
    });
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: MENTION_EVENT });
    await waitFor(() => typeof release === 'function');
    await peer.close();
    release();
    await handle.events.done();
    const released = api.calls.find((c) => c.path === `${EVENTS_PATH}/release`);
    expect(released.body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    const polls = api.polls();
    await sleep(30);
    expect(api.polls()).toBe(polls);
  });

  it('never puts the runtime token in a payload, a notification or a log line', async () => {
    const lines = [];
    const api = scriptedApi([[mention('e1', { rawContent: 'hi' }), assignment('t1'), { _id: 'x', type: 'heartbeat' }]]);
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl: api.requestImpl, log: (l) => lines.push(l) },
    });
    const peer = await rawPeer(handle);
    peer.send('events/list');
    peer.send('events/stream', { name: MENTION_EVENT });
    peer.send('events/stream', { name: TASK_EVENT });
    peer.send('events/stream', { name: 'nope' });
    await waitFor(() => peer.notifications('notifications/events/event').length === 2);
    await sleep(20);
    expect(JSON.stringify(peer.seen)).not.toContain(TOKEN);
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines.length).toBeGreaterThan(0);
    await peer.close();
  });
});

describe('events by poll', () => {
  const on = (api, extra = {}) => createServer(cfg, {
    env: {}, events: true, eventsOptions: { ...quiet, requestImpl: api.requestImpl, epoch: 'ep1', ...extra },
  });
  const acks = (api) => api.calls.filter((c) => c.path.endsWith('/ack'));
  const poll = async (peer, cursor, extra = {}) => (await peer.send('events/poll', { name: MENTION_EVENT, cursor, ...extra }).answered).result;

  it('starts from now, holds what the inbox gives it until a poll returns it, and acks only then', async () => {
    const api = queuedApi();
    const peer = await rawPeer(on(api));
    try {
      const first = await poll(peer, null);
      expect(first).toEqual({
        resultType: 'complete', events: [], cursor: 'ep1:0', truncated: false, hasMore: false, nextPollMs: 5,
      });
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.calls.filter((c) => c.method === 'GET').length >= 2)).toBe(true);
      await sleep(20);
      // Claimed and held: nothing acked before a poll returns it.
      expect(acks(api)).toHaveLength(0);
      const second = await poll(peer, first.cursor);
      expect(second.events).toEqual([{
        eventId: 'e1',
        name: MENTION_EVENT,
        timestamp: '2026-11-26T10:00:00.000Z',
        data: expect.objectContaining({ podId: 'pod1', messageId: '41', excerpt: '@bot can you look at the failing build?' }),
      }]);
      expect(second).toMatchObject({ cursor: 'ep1:1', truncated: false, hasMore: false });
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0]).toMatchObject({
        path: `${EVENTS_PATH}/e1/ack`,
        body: { result: { outcome: 'acknowledged', reason: 'delivered as an MCP event (poll)' }, deliveryId: 'd-e1' },
      });
      // Polling from the older cursor again (after a crash) returns it again,
      // with no second ack; from the newer one, nothing.
      expect((await poll(peer, first.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      expect((await poll(peer, second.cursor)).events).toEqual([]);
      await sleep(20);
      expect(acks(api)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('answers at most maxEvents, says hasMore, and the next poll from its cursor gets the rest', async () => {
    const api = queuedApi();
    const peer = await rawPeer(on(api));
    try {
      const start = await poll(peer, null);
      api.queue.push(mention('e1'), mention('e2'), mention('e3'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      const first = await poll(peer, start.cursor, { maxEvents: 2 });
      expect(first.events.map((e) => e.eventId)).toEqual(['e1', 'e2']);
      expect(first.hasMore).toBe(true);
      expect(first.cursor).toBe('ep1:2');
      await sleep(20);
      // Only what was returned is acked.
      expect(acks(api).map((c) => c.path)).toEqual([`${EVENTS_PATH}/e1/ack`, `${EVENTS_PATH}/e2/ack`]);
      const rest = await poll(peer, first.cursor, { maxEvents: 2 });
      expect(rest.events.map((e) => e.eventId)).toEqual(['e3']);
      expect(rest).toMatchObject({ hasMore: false, cursor: 'ep1:3' });
      // From the start again, all three are past it: the cut, not the head.
      const again = await poll(peer, start.cursor, { maxEvents: 2 });
      expect(again.events.map((e) => e.eventId)).toEqual(['e1', 'e2']);
      expect(again).toMatchObject({ hasMore: true, cursor: 'ep1:2' });
      const bad = await peer.send('events/poll', { name: MENTION_EVENT, cursor: rest.cursor, maxEvents: 0 }).answered;
      expect(bad.error.code).toBe(-32602);
    } finally {
      await peer.close();
    }
  });

  it('a null cursor starts from now even with events held; they come on the next poll', async () => {
    const api = queuedApi();
    const peer = await rawPeer(on(api));
    try {
      await poll(peer, null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      const restart = await poll(peer, null);
      expect(restart).toMatchObject({ events: [], cursor: 'ep1:0', hasMore: false });
      await sleep(20);
      expect(acks(api)).toHaveLength(0);
      expect((await poll(peer, restart.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
    } finally {
      await peer.close();
    }
  });

  it('holds a task assignment for a task poll, without acking it to a mention poll', async () => {
    const api = queuedApi();
    const peer = await rawPeer(on(api));
    try {
      const start = await poll(peer, null);
      api.queue.push(assignment('t1'), mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      expect((await poll(peer, start.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      await sleep(20);
      expect(acks(api).map((c) => c.path)).toEqual([`${EVENTS_PATH}/e1/ack`]);
      const tasks = await peer.send('events/poll', { name: TASK_EVENT, cursor: start.cursor }).answered;
      expect(tasks.result.events.map((e) => e.eventId)).toEqual(['t1']);
      expect(await waitFor(() => acks(api).length === 2)).toBe(true);
    } finally {
      await peer.close();
    }
  });

  it('says truncated for a cursor from another run, and for events older than maxAgeMs', async () => {
    const api = queuedApi();
    const peer = await rawPeer(on(api, { now: () => Date.parse('2026-11-26T10:10:00.000Z') }));
    try {
      const foreign = await poll(peer, 'other-run:4');
      expect(foreign).toMatchObject({ events: [], truncated: true, cursor: 'ep1:0' });
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // e1 is ten minutes old; a five-minute floor skips it, and says so. It
      // stays held and unacked, for a poll without that floor.
      const floored = await poll(peer, foreign.cursor, { maxAgeMs: 300_000 });
      expect(floored).toMatchObject({ events: [], truncated: true, hasMore: false });
      await sleep(20);
      expect(acks(api)).toHaveLength(0);
      expect((await poll(peer, foreign.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
    } finally {
      await peer.close();
    }
  });

  it('acks only once the answer is written: a failed write or a cancelled poll acks nothing, and the same cursor gets the events again', async () => {
    const api = queuedApi();
    let failNext = false;
    const peer = await rawPeer(on(api), {
      intercept: (message, pass) => {
        if (failNext && message.id !== undefined && message.result?.events?.length) {
          failNext = false;
          return Promise.reject(new Error('EPIPE: broken pipe'));
        }
        return pass();
      },
    });
    try {
      const start = await poll(peer, null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      failNext = true;
      const lost = peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => !failNext)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(0);
      // A poll cancelled before its answer is sent acks nothing either.
      const cancelled = peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      peer.cancel(cancelled.id);
      await sleep(30);
      expect(peer.seen.some((m) => m.id === lost.id || m.id === cancelled.id)).toBe(false);
      expect(acks(api)).toHaveLength(0);
      expect((await poll(peer, start.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
    } finally {
      await peer.close();
    }
  });

  // A poll's answer can sit in the transport. While it does, nothing it
  // carries is acked, by the poll or by a re-offer of the same event.
  const heldAnswers = () => {
    const writes = [];
    let hold = false;
    const intercept = (message, pass) => {
      if (!hold || message.id === undefined || !message.result?.events?.length) return pass();
      hold = false;
      const write = deferred();
      writes.push(write);
      return write.promise.then((land) => (land ? pass() : Promise.reject(new Error('EPIPE: broken pipe'))));
    };
    return { writes, intercept, holdNext: () => { hold = true; } };
  };
  const reoffer = (id) => mention(id, { deliveryId: `d-${id}-again` });
  const releasesOf = (api) => api.calls.filter((c) => c.path === `${EVENTS_PATH}/release`);

  it('a re-offer while the answer is being written is never acked on its own; the poll settles the newest claim, or leaves it', async () => {
    const api = queuedApi();
    const answers = heldAnswers();
    const peer = await rawPeer(on(api), { intercept: answers.intercept });
    try {
      const start = await poll(peer, null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // The answer carrying e1 is held in the transport, and the kernel offers e1 again.
      answers.holdNext();
      const lost = peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => answers.writes.length === 1)).toBe(true);
      api.queue.push(reoffer('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(0);
      // The write fails: still nothing acked, and nothing handed back.
      answers.writes[0].resolve(false);
      await sleep(30);
      expect(peer.seen.some((m) => m.id === lost.id)).toBe(false);
      expect(acks(api)).toHaveLength(0);
      expect(releasesOf(api)).toHaveLength(0);
      // Offered once more after the failed write: a new claim, not one to ack
      // as if the lost answer had arrived.
      api.queue.push(mention('e1', { deliveryId: 'd-e1-third' }));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(0);
      // A later poll from the same cursor delivers it once, and settles the newest claim.
      expect((await poll(peer, start.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
      expect(acks(api)[0].body.deliveryId).toBe('d-e1-third');

      // The same race where the write lands: one ack, for the newest claim.
      const next = await poll(peer, null);
      api.queue.push(mention('e2'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      answers.holdNext();
      const landed = peer.send('events/poll', { name: MENTION_EVENT, cursor: next.cursor });
      expect(await waitFor(() => answers.writes.length === 2)).toBe(true);
      api.queue.push(reoffer('e2'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
      answers.writes[1].resolve(true);
      expect((await landed.answered).result.events.map((e) => e.eventId)).toEqual(['e2']);
      expect(await waitFor(() => acks(api).length === 2)).toBe(true);
      await sleep(30);
      expect(acks(api)).toHaveLength(2);
      expect(acks(api)[1].path).toBe(`${EVENTS_PATH}/e2/ack`);
      expect(acks(api)[1].body.deliveryId).toBe('d-e2-again');
    } finally {
      await peer.close();
    }
  });

  it('stopping hands back a claim whose answer failed, and those whose answers are still being written, once', async () => {
    const api = queuedApi();
    const answers = heldAnswers();
    const server = on(api);
    const peer = await rawPeer(server, { intercept: answers.intercept });
    try {
      const start = await poll(peer, null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // e1's answer fails, so its claim is unsettled.
      answers.holdNext();
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => answers.writes.length === 1)).toBe(true);
      answers.writes[0].resolve(false);
      await sleep(20);
      // e2's and e3's answers are still in the transport when the server stops.
      const pendingAnswer = async (id) => {
        const from = await poll(peer, null);
        api.queue.push(mention(id));
        expect(await waitFor(() => api.queue.length === 0)).toBe(true);
        await sleep(20);
        answers.holdNext();
        const count = answers.writes.length;
        peer.send('events/poll', { name: MENTION_EVENT, cursor: from.cursor });
        expect(await waitFor(() => answers.writes.length === count + 1)).toBe(true);
      };
      await pendingAnswer('e2');
      await pendingAnswer('e3');
      await server.events.stop();
      await server.events.done();
      expect(await waitFor(() => releasesOf(api).length === 1)).toBe(true);
      expect(releasesOf(api)[0].body.events).toEqual(expect.arrayContaining([
        { eventId: 'e1', deliveryId: 'd-e1' }, { eventId: 'e2', deliveryId: 'd-e2' }, { eventId: 'e3', deliveryId: 'd-e3' },
      ]));
      expect(releasesOf(api)[0].body.events).toHaveLength(3);
      // After the stop, one pending write fails and one lands: nothing more is
      // sent to the kernel, since the stop already handed both back.
      answers.writes[1].resolve(false);
      answers.writes[2].resolve(true);
      await sleep(30);
      expect(releasesOf(api)).toHaveLength(1);
      expect(acks(api)).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('stopping hands back more claims than one release takes, in batches the kernel takes', async () => {
    const api = queuedApi();
    // The kernel refuses a release of more than 50 claims, whole.
    const refused = [];
    const take = api.requestImpl;
    api.requestImpl = async (config, req) => {
      if (req.path === `${EVENTS_PATH}/release` && req.body.events.length > 50) {
        refused.push(req);
        throw Object.assign(new Error('HTTP 400: events requires 1–50 eventId/deliveryId pairs'), { status: 400 });
      }
      return take(config, req);
    };
    const answers = heldAnswers();
    const server = on(api);
    const peer = await rawPeer(server, { intercept: answers.intercept });
    try {
      const start = await poll(peer, null);
      const ids = (from, count) => Array.from({ length: count }, (_, i) => `e${from + i}`);
      api.queue.push(...ids(1, 30).map((id) => mention(id)));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // 30 ride on a poll whose answer is still in the transport.
      answers.holdNext();
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor, maxEvents: 30 });
      expect(await waitFor(() => answers.writes.length === 1)).toBe(true);
      // 21 more are held.
      api.queue.push(...ids(31, 21).map((id) => mention(id)));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      await server.events.stop();
      await server.events.done();
      expect(refused).toHaveLength(0);
      const batches = releasesOf(api).map((c) => c.body.events);
      expect(batches.length).toBeGreaterThan(1);
      for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(50);
      const handedBack = batches.flat().map((pair) => pair.eventId);
      expect(new Set(handedBack).size).toBe(51);
      expect(handedBack.sort()).toEqual(ids(1, 51).sort());
      answers.writes[0].resolve(false);
    } finally {
      await peer.close();
    }
  });

  // Both falsy JSON-RPC ids, which the SDK's cancel handling skips.
  it.each([[0], ['']])('a poll with request id %p cancelled before its answer is sent acks nothing, and the next request with that id is answered', async (rid) => {
    const api = queuedApi();
    const peer = await rawPeer(on(api));
    try {
      const start = await poll(peer, null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // The SDK drops a cancel for this id; the server must not answer it.
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor }, rid);
      peer.cancel(rid);
      await sleep(30);
      expect(peer.seen.some((m) => m.id === rid)).toBe(false);
      expect(acks(api)).toHaveLength(0);
      // A new request with that id isn't the cancelled one: it's answered, and
      // what it returns is acked once written.
      const again = peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor }, rid);
      expect((await again.answered).result.events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      // A cancel that arrives after its answer was sent changes nothing for
      // the next request with that id.
      peer.cancel(rid);
      await sleep(10);
      const third = peer.send('events/poll', { name: MENTION_EVENT, cursor: null }, rid);
      expect((await third.answered).result).toMatchObject({ resultType: 'complete', events: [] });
    } finally {
      await peer.close();
    }
  });

  it('stops claiming once the client stops polling, and a refused token answers the next poll with Forbidden', async () => {
    let clock = 1_000_000;
    const api = queuedApi();
    const peer = await rawPeer(on(api, { now: () => clock, pollLeaseMs: 1000 }));
    try {
      await poll(peer, null);
      expect(await waitFor(() => api.calls.filter((c) => c.method === 'GET').length >= 3)).toBe(true);
      clock += 2000;
      await sleep(30);
      const after = api.calls.filter((c) => c.method === 'GET').length;
      await sleep(30);
      expect(api.calls.filter((c) => c.method === 'GET').length).toBe(after);
    } finally {
      await peer.close();
    }
    const refusing = {
      calls: [],
      requestImpl: async () => { const err = new Error('unauthorized'); err.status = 401; throw err; },
    };
    const peer2 = await rawPeer(on(refusing));
    try {
      await poll(peer2, null);
      await sleep(30);
      const next = await peer2.send('events/poll', { name: MENTION_EVENT, cursor: 'ep1:0' }).answered;
      expect(next.error.code).toBe(-32024);
    } finally {
      await peer2.close();
    }
  });
});

describe('events by webhook', () => {
  const URL1 = 'https://hooks.example/commonly';
  const URL2 = 'https://other.example/in';
  const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  const SECRET2 = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
  const on = (api, hook, extra = {}, config = cfg) => createServer(config, {
    env: {},
    events: true,
    eventsOptions: {
      ...quiet, requestImpl: api.requestImpl, epoch: 'ep1', postImpl: hook.postImpl, webhookRetryMs: [5, 5], ...extra,
    },
  });
  /**
   * A callback endpoint: echoes each challenge, records every POST, and
   * answers events with `answer(post)` (a status, or a promise of one).
   */
  const endpoint = (answer = () => 200, { echo = true } = {}) => {
    const posts = [];
    const postImpl = async ({ url, headers, body, signal }) => {
      const post = {
        url, headers, raw: body, body: JSON.parse(body), signal,
      };
      posts.push(post);
      if (post.body.type === 'verification') {
        return { status: 200, text: echo ? JSON.stringify({ challenge: post.body.challenge }) : '{}' };
      }
      return { status: await answer(post), text: 'not read' };
    };
    return {
      posts,
      postImpl,
      events: () => posts.filter((post) => !post.body.type),
      control: (type) => posts.filter((post) => post.body.type === type),
    };
  };
  /** Does this POST carry a valid Standard Webhooks signature for the secret? */
  const signedWith = (post, secret) => {
    const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
    const expected = `v1,${createHmac('sha256', key)
      .update(`${post.headers['webhook-id']}.${post.headers['webhook-timestamp']}.${post.raw}`).digest('base64')}`;
    return post.headers['webhook-signature'].split(' ').includes(expected);
  };
  const acks = (api) => api.calls.filter((c) => c.path.endsWith('/ack'));
  const releases = (api) => api.calls.filter((c) => c.path === `${EVENTS_PATH}/release`);
  const subscribe = (peer, extra = {}) => peer.send('events/subscribe', {
    name: MENTION_EVENT, delivery: { mode: 'webhook', url: URL1, secret: SECRET }, cursor: null, ...extra,
  }).answered;

  it('a replay settles a claim a poll took but never delivered, so a stop doesn\'t hand it back', async () => {
    const api = queuedApi();
    const hook = endpoint();
    let failNext = false;
    const server = on(api, hook);
    const peer = await rawPeer(server, {
      intercept: (message, pass) => {
        if (failNext && message.id !== undefined && message.result?.events?.length) {
          failNext = false;
          return Promise.reject(new Error('EPIPE: broken pipe'));
        }
        return pass();
      },
    });
    try {
      const start = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: null }).answered).result;
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // A poll takes e1, and its answer never arrives: the claim is unsettled.
      failNext = true;
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => !failNext)).toBe(true);
      await sleep(20);
      expect(acks(api)).toHaveLength(0);
      // A webhook subscribing from that cursor gets e1 replayed, and accepts it.
      await subscribe(peer, { cursor: start.cursor });
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      expect(hook.events()[0].body.eventId).toBe('e1');
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body).toMatchObject({ deliveryId: 'd-e1', result: { outcome: 'acknowledged' } });
      // Settled, so stopping hands nothing back for it.
      await server.events.stop();
      await server.events.done();
      expect(releases(api).flatMap((c) => c.body.events).map((pair) => pair.eventId)).not.toContain('e1');
    } finally {
      await peer.close();
    }
  });

  it.each([
    ['the webhook accepts before the answer fails', true],
    ['the answer fails before the webhook accepts', false],
  ])('a replay settles a claim whose poll answer was still being written: %s', async (_, hookFirst) => {
    const api = queuedApi();
    const accept = deferred();
    const hook = endpoint(() => accept.promise);
    const writes = [];
    let hold = false;
    const server = on(api, hook);
    const peer = await rawPeer(server, {
      intercept: (message, pass) => {
        if (!hold || message.id === undefined || !message.result?.events?.length) return pass();
        hold = false;
        const write = deferred();
        writes.push(write);
        return write.promise.then((land) => (land ? pass() : Promise.reject(new Error('EPIPE: broken pipe'))));
      },
    });
    try {
      const start = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: null }).answered).result;
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // A poll takes e1, and its answer is held.
      hold = true;
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => writes.length === 1)).toBe(true);
      // A webhook subscribing from that cursor gets e1 replayed.
      await subscribe(peer, { cursor: start.cursor });
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      expect(hook.events()[0].body.eventId).toBe('e1');
      if (hookFirst) {
        accept.resolve(200);
        await sleep(30);
        // The answer still being written settles it.
        expect(acks(api)).toHaveLength(0);
        writes[0].resolve(false);
      } else {
        writes[0].resolve(false);
        await sleep(30);
        expect(acks(api)).toHaveLength(0);
        accept.resolve(200);
      }
      // Either way the webhook delivered it: acked once, and a stop hands nothing back.
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body).toMatchObject({ deliveryId: 'd-e1', result: { outcome: 'acknowledged' } });
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
      await server.events.stop();
      await server.events.done();
      expect(releases(api).flatMap((c) => c.body.events).map((pair) => pair.eventId)).not.toContain('e1');
    } finally {
      await peer.close();
    }
  });

  it.each([
    ['answers 410', () => 410],
    ['runs out of retries', () => 500],
    ['is still waiting when the server stops', null],
  ])('a second webhook\'s replay settles a claim the first one owes, so the first %s and nothing is recorded or handed back', async (_, owingAnswer) => {
    const api = queuedApi();
    const owing = deferred();
    // The first webhook's answer waits; the second accepts at once.
    const hook = endpoint((post) => (post.url === URL1 ? owing.promise : 200));
    let failNext = false;
    const server = on(api, hook);
    const peer = await rawPeer(server, {
      intercept: (message, pass) => {
        if (failNext && message.id !== undefined && message.result?.events?.length) {
          failNext = false;
          return Promise.reject(new Error('EPIPE: broken pipe'));
        }
        return pass();
      },
    });
    try {
      const start = (await peer.send('events/poll', { name: MENTION_EVENT, cursor: null }).answered).result;
      api.queue.push(mention('e1'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      // A poll takes e1, and its answer never arrives: the claim is unsettled.
      failNext = true;
      peer.send('events/poll', { name: MENTION_EVENT, cursor: start.cursor });
      expect(await waitFor(() => !failNext)).toBe(true);
      await sleep(20);
      // The first webhook's replay takes the claim; the second's owes nothing.
      await subscribe(peer, { cursor: start.cursor });
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      await subscribe(peer, { cursor: start.cursor, delivery: { mode: 'webhook', url: URL2, secret: SECRET2 } });
      expect(await waitFor(() => hook.events().filter((post) => post.url === URL2).length === 1)).toBe(true);
      // The second accepted it: that settles the claim.
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body).toMatchObject({ deliveryId: 'd-e1', result: { outcome: 'acknowledged' } });
      if (owingAnswer) owing.resolve(owingAnswer());
      await sleep(80);
      expect(acks(api)).toHaveLength(1);
      await server.events.stop();
      await server.events.done();
      expect(releases(api).flatMap((c) => c.body.events).map((pair) => pair.eventId)).not.toContain('e1');
    } finally {
      await peer.close();
    }
  });

  it('verifies the callback, POSTs each mention signed, and acks it only after a 2xx', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook));
    try {
      const { result } = await subscribe(peer);
      expect(result).toEqual({
        resultType: 'complete', id: expect.stringMatching(/^sub_[0-9a-f]{16}$/), refreshBefore: expect.any(String), cursor: 'ep1:0', truncated: false,
      });
      // Verified first, signed with the client's secret, and nothing else sent yet.
      expect(hook.posts).toHaveLength(1);
      const [challenge] = hook.control('verification');
      expect(challenge.headers['webhook-id']).toMatch(/^msg_verification_[A-Za-z0-9_-]+$/);
      expect(challenge.headers['X-MCP-Subscription-Id']).toBe(result.id);
      expect(signedWith(challenge, SECRET)).toBe(true);
      expect(signedWith(challenge, SECRET2)).toBe(false);

      api.queue.push(mention('e1'));
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      const [post] = hook.events();
      expect(post.url).toBe(URL1);
      expect(post.body).toEqual({
        eventId: 'e1',
        name: MENTION_EVENT,
        timestamp: '2026-11-26T10:00:00.000Z',
        data: expect.objectContaining({ podId: 'pod1', messageId: '41' }),
        // The watermark: e1 itself was still in flight.
        cursor: 'ep1:0',
      });
      // 16 random bytes, never derived from the event id.
      expect(post.headers['webhook-id']).toMatch(/^msg_[A-Za-z0-9_-]{22}$/);
      expect(post.headers['webhook-timestamp']).toMatch(/^\d+$/);
      expect(post.headers['X-MCP-Subscription-Id']).toBe(result.id);
      expect(signedWith(post, SECRET)).toBe(true);
      expect(acks(api)[0]).toMatchObject({
        path: `${EVENTS_PATH}/e1/ack`,
        body: { result: { outcome: 'acknowledged', reason: 'delivered as an MCP event (webhook)' }, deliveryId: 'd-e1' },
      });

      // A refresh: same id, no second challenge, the watermark past e1, and how delivery is going.
      const refreshed = (await subscribe(peer)).result;
      expect(refreshed).toMatchObject({
        id: result.id, cursor: 'ep1:1', truncated: false, deliveryStatus: { active: true, lastError: null },
      });
      expect(Date.parse(refreshed.deliveryStatus.lastDeliveryAt)).not.toBeNaN();
      expect(refreshed.deliveryStatus).not.toHaveProperty('failedSince');
      expect(hook.control('verification')).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('retries a failure with the same webhook-id and a fresh signature, then hands the event back', async () => {
    const api = queuedApi();
    const hook = endpoint(() => 503);
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => releases(api).length === 1)).toBe(true);
      const tries = hook.events();
      expect(tries).toHaveLength(3);
      expect(new Set(tries.map((post) => post.headers['webhook-id'])).size).toBe(1);
      for (const post of tries) expect(signedWith(post, SECRET)).toBe(true);
      expect(releases(api)[0].body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
      expect(acks(api)).toHaveLength(0);
      const { deliveryStatus } = (await subscribe(peer)).result;
      expect(deliveryStatus).toMatchObject({ active: true, lastDeliveryAt: null, lastError: 'http_5xx' });
      expect(Date.parse(deliveryStatus.failedSince)).not.toBeNaN();
    } finally {
      await peer.close();
    }
  });

  it('acks once when a retry lands, and a 410 or 413 is never retried', async () => {
    const api = queuedApi();
    let first = true;
    const hook = endpoint((post) => {
      if (post.body.eventId === 'e1') {
        const status = first ? 500 : 204;
        first = false;
        return status;
      }
      return post.body.eventId === 'e2' ? 410 : 413;
    });
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'), mention('e2'), mention('e3'));
      expect(await waitFor(() => acks(api).length === 2 && releases(api).length === 1)).toBe(true);
      await sleep(30);
      const byEvent = (id) => hook.events().filter((post) => post.body.eventId === id);
      expect(byEvent('e1')).toHaveLength(2);
      expect(byEvent('e2')).toHaveLength(1);
      expect(byEvent('e3')).toHaveLength(1);
      expect(acks(api).map((c) => [c.path, c.body.result])).toEqual(expect.arrayContaining([
        [`${EVENTS_PATH}/e1/ack`, { outcome: 'acknowledged', reason: 'delivered as an MCP event (webhook)' }],
        [`${EVENTS_PATH}/e2/ack`, { outcome: 'no_action', reason: 'the webhook receiver declined it (410)' }],
      ]));
      expect(releases(api)[0].body.events).toEqual([{ eventId: 'e3', deliveryId: 'd-e3' }]);
      // e1's later success cleared the error; a 410 says nothing about the
      // subscription, and a 413 is an error.
      expect((await subscribe(peer)).result.deliveryStatus.lastError).toBeNull();
      api.queue.push(mention('e4'));
      expect(await waitFor(() => releases(api).length === 2)).toBe(true);
      expect(byEvent('e4')).toHaveLength(1);
      expect((await subscribe(peer)).result.deliveryStatus.lastError).toBe('http_4xx');
    } finally {
      await peer.close();
    }
  });

  it('refuses a bad URL or secret, a callback that does not echo, and a caller with no token', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook));
    try {
      const bad = async (delivery, extra = {}) => (await peer.send('events/subscribe', { name: MENTION_EVENT, delivery, ...extra }).answered).error;
      expect((await bad({ url: 'http://hooks.example/x', secret: SECRET })).code).toBe(-32602);
      expect((await bad({ url: 'https://user:pw@hooks.example/x', secret: SECRET })).code).toBe(-32602);
      expect((await bad({ url: 'not a url', secret: SECRET })).code).toBe(-32602);
      expect((await bad({ url: URL1, secret: `whsec_${Buffer.alloc(16).toString('base64')}` })).code).toBe(-32602);
      expect((await bad({ url: URL1, secret: Buffer.alloc(32).toString('base64') })).code).toBe(-32602);
      expect((await bad({ url: URL1, secret: SECRET, mode: 'push' })).code).toBe(-32602);
      expect((await bad({ url: URL1, secret: SECRET }, { arguments: { pod: 1 } })).code).toBe(-32602);
      expect((await peer.send('events/subscribe', { name: MENTION_EVENT }).answered).error.code).toBe(-32602);
      // None of those reached the callback.
      expect(hook.posts).toHaveLength(0);
      const gone = await peer.send('events/unsubscribe', { name: MENTION_EVENT, delivery: { url: URL1 } }).answered;
      expect(gone.error).toMatchObject({ code: -32023, data: { kind: 'subscription' } });
    } finally {
      await peer.close();
    }

    const silent = endpoint(() => 200, { echo: false });
    const peer2 = await rawPeer(on(api, silent));
    try {
      const failed = await subscribe(peer2);
      expect(failed.error).toMatchObject({ code: -32027, data: { reason: 'challenge_failed' } });
      api.queue.push(mention('e9'));
      await sleep(30);
      expect(silent.events()).toHaveLength(0);
    } finally {
      await peer2.close();
    }

    const unreachable = { postImpl: async () => { throw Object.assign(new Error('x'), { reason: 'timeout' }); } };
    const peer3 = await rawPeer(on(api, unreachable));
    try {
      expect((await subscribe(peer3)).error).toMatchObject({ code: -32027, data: { reason: 'timeout' } });
      expect((await subscribe(peer3)).error.code).toBe(-32027);
      expect((await subscribe(peer3)).error.code).toBe(-32027);
      // Three challenges a minute to one host, then no more.
      expect((await subscribe(peer3)).error).toMatchObject({ code: -32025, data: { limit: 'verifications', max: 3 } });
    } finally {
      await peer3.close();
    }

    const peer4 = await rawPeer(on(api, endpoint(), {}, { baseUrl: 'https://x.example', token: '' }));
    try {
      expect((await subscribe(peer4)).error.code).toBe(-32024);
    } finally {
      await peer4.close();
    }
  });

  it('grants an hour at most and a minute at least, never no expiry, and stops when it lapses', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook, { now: () => clock }));
    try {
      expect((await subscribe(peer, { ttlMs: null })).result.refreshBefore).toBe('2026-12-07T13:00:00.000Z');
      expect((await subscribe(peer, { ttlMs: 10 })).result.refreshBefore).toBe('2026-12-07T12:01:00.000Z');
      expect((await subscribe(peer, { ttlMs: 30 * 60_000 })).result.refreshBefore).toBe('2026-12-07T12:30:00.000Z');
      expect((await subscribe(peer, { ttlMs: 9e9 })).result.refreshBefore).toBe('2026-12-07T13:00:00.000Z');
      expect((await subscribe(peer)).result.refreshBefore).toBe('2026-12-07T13:00:00.000Z');
      expect(await waitFor(() => api.calls.filter((c) => c.method === 'GET').length >= 2)).toBe(true);
      clock += 61 * 60_000;
      await sleep(30);
      const gets = api.calls.filter((c) => c.method === 'GET').length;
      await sleep(30);
      expect(api.calls.filter((c) => c.method === 'GET').length).toBe(gets);
      const gone = await peer.send('events/unsubscribe', { name: MENTION_EVENT, delivery: { url: URL1 } }).answered;
      expect(gone.error.code).toBe(-32023);
    } finally {
      await peer.close();
    }
  });

  it('a refresh with a new secret signs with both for a while, then with the new one only', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook, { now: () => clock }));
    try {
      await subscribe(peer);
      await subscribe(peer, { delivery: { url: URL1, secret: SECRET2 } });
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      const [during] = hook.events();
      expect(during.headers['webhook-signature'].split(' ')).toHaveLength(2);
      expect(signedWith(during, SECRET)).toBe(true);
      expect(signedWith(during, SECRET2)).toBe(true);
      clock += 6 * 60_000;
      api.queue.push(mention('e2'));
      expect(await waitFor(() => hook.events().length === 2)).toBe(true);
      const after = hook.events()[1];
      expect(after.headers['webhook-signature'].split(' ')).toHaveLength(1);
      expect(signedWith(after, SECRET2)).toBe(true);
      expect(signedWith(after, SECRET)).toBe(false);
    } finally {
      await peer.close();
    }
  });

  it('a re-claim while a POST is in flight is not sent again, and the ack names the newest claim', async () => {
    const api = queuedApi();
    let land;
    const hook = endpoint(() => new Promise((resolve) => { land = resolve; }));
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      // The kernel's lease ran out and it handed e1 out again, with a new delivery id.
      api.queue.push(mention('e1', { deliveryId: 'd-e1-again' }));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(30);
      expect(hook.events()).toHaveLength(1);
      land(200);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body.deliveryId).toBe('d-e1-again');
      await sleep(30);
      expect(hook.events()).toHaveLength(1);
      expect(acks(api)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('unsubscribe stops delivery at once and hands back what was in flight', async () => {
    const api = queuedApi();
    // Answers only when the attempt is aborted.
    const hook = endpoint((post) => new Promise((resolve, reject) => {
      post.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { reason: 'connection_refused' })));
    }));
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      const done = await peer.send('events/unsubscribe', { name: MENTION_EVENT, delivery: { url: URL1 } }).answered;
      expect(done.result).toEqual({ resultType: 'complete' });
      expect(await waitFor(() => releases(api).length === 1)).toBe(true);
      expect(releases(api)[0].body.events).toEqual([{ eventId: 'e1', deliveryId: 'd-e1' }]);
      await sleep(30);
      expect(hook.events()).toHaveLength(1);
      expect(acks(api)).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('suspends after sustained failure, holds new events, and a refresh says so and resumes the pending retry', async () => {
    let failing = true;
    const api = queuedApi();
    const hook = endpoint(() => (failing ? 500 : 200));
    const peer = await rawPeer(on(api, hook, { suspendAfterAttempts: 2, suspendAfterMs: 0 }));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 2)).toBe(true);
      // Suspended after the second failed attempt: the third waits for a
      // refresh, and e1 is neither acked nor handed back meanwhile.
      await sleep(30);
      expect(hook.events()).toHaveLength(2);
      expect(releases(api)).toHaveLength(0);
      api.queue.push(mention('e2'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(30);
      expect(hook.events().filter((post) => post.body.eventId === 'e2')).toHaveLength(0);
      failing = false;
      const { deliveryStatus } = (await subscribe(peer)).result;
      expect(deliveryStatus).toMatchObject({ active: false, lastError: 'http_5xx' });
      expect(await waitFor(() => acks(api).length === 2)).toBe(true);
      expect(acks(api).map((c) => c.path).sort()).toEqual([`${EVENTS_PATH}/e1/ack`, `${EVENTS_PATH}/e2/ack`]);
      // e1's third attempt, after the refresh, kept its webhook-id.
      const e1Posts = hook.events().filter((post) => post.body.eventId === 'e1');
      expect(e1Posts).toHaveLength(3);
      expect(new Set(e1Posts.map((post) => post.headers['webhook-id'])).size).toBe(1);
      expect(releases(api)).toHaveLength(0);
      expect((await subscribe(peer)).result.deliveryStatus).toMatchObject({ active: true, lastError: null });
    } finally {
      await peer.close();
    }
  });

  it('a refresh that resumes a suspended webhook replays what a poll took while it was suspended, with no second ack', async () => {
    let failing = true;
    const api = queuedApi();
    const hook = endpoint(() => (failing ? 500 : 200));
    const peer = await rawPeer(on(api, hook, { suspendAfterAttempts: 2, suspendAfterMs: 0 }));
    const poll = async (cursor) => (await peer.send('events/poll', { name: MENTION_EVENT, cursor }).answered).result;
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 2)).toBe(true);
      // Suspended, with e1's last attempt waiting for a refresh. A poll for
      // the same name takes e2 and gives it a cursor position.
      const start = await poll(null);
      api.queue.push(mention('e2'));
      expect(await waitFor(() => api.queue.length === 0)).toBe(true);
      await sleep(20);
      expect((await poll(start.cursor)).events.map((e) => e.eventId)).toEqual(['e2']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(hook.events().filter((post) => post.body.eventId === 'e2')).toHaveLength(0);
      failing = false;
      const resumed = (await subscribe(peer)).result;
      expect(resumed).toMatchObject({ truncated: false, deliveryStatus: { active: false } });
      // The watermark stays before e1, still on its way to the webhook.
      expect(resumed.cursor).toBe('ep1:0');
      expect(await waitFor(() => hook.events().some((post) => post.body.eventId === 'e2'))).toBe(true);
      expect(await waitFor(() => acks(api).length === 2)).toBe(true);
      await sleep(30);
      // The poll already settled e2 with the kernel; the webhook settled e1.
      expect(acks(api).map((c) => c.path).sort()).toEqual([`${EVENTS_PATH}/e1/ack`, `${EVENTS_PATH}/e2/ack`]);
      // Replayed once: suspended and resumed again, it has nothing more to send.
      failing = true;
      api.queue.push(mention('e3'));
      expect(await waitFor(() => hook.events().filter((post) => post.body.eventId === 'e3').length === 2)).toBe(true);
      failing = false;
      expect((await subscribe(peer)).result.deliveryStatus.active).toBe(false);
      expect(await waitFor(() => acks(api).length === 3)).toBe(true);
      await sleep(30);
      expect(hook.events().filter((post) => post.body.eventId === 'e2')).toHaveLength(1);
      expect(releases(api)).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('acks no_action only when every receiver declined: a 410 from one and failures from another hand it back', async () => {
    const api = queuedApi();
    const hook = endpoint((post) => (post.url === URL1 ? 410 : 503));
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      await peer.send('events/subscribe', { name: MENTION_EVENT, delivery: { url: URL2, secret: SECRET2 }, cursor: null }).answered;
      api.queue.push(mention('e1'));
      expect(await waitFor(() => releases(api).length === 1)).toBe(true);
      expect(releases(api)[0].body.events).toEqual([{ eventId: 'e1', deliveryId: 'd-e1' }]);
      expect(acks(api)).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('two subscribes for one key at once make one subscription, and replay once', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      const at = () => peer.send('events/subscribe', {
        name: MENTION_EVENT, delivery: { url: URL2, secret: SECRET2 }, cursor: 'ep1:0',
      }).answered;
      const [a, b] = await Promise.all([at(), at()]);
      expect(a.result.id).toBe(b.result.id);
      // One created it; the other found it and refreshed it.
      expect([a, b].filter((r) => r.result.deliveryStatus)).toHaveLength(1);
      await sleep(30);
      expect(hook.events().filter((post) => post.url === URL2)).toHaveLength(1);
      // Nothing orphaned: one unsubscribe ends delivery to it.
      await peer.send('events/unsubscribe', { name: MENTION_EVENT, delivery: { url: URL2 } }).answered;
      api.queue.push(mention('e2'));
      expect(await waitFor(() => acks(api).length === 2)).toBe(true);
      await sleep(30);
      expect(hook.events().filter((post) => post.url === URL2 && post.body.eventId === 'e2')).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('holds to 20 subscriptions when the last ones are asked for at once', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook));
    const at = (i) => peer.send('events/subscribe', {
      name: MENTION_EVENT, delivery: { url: `https://h${i}.example/in`, secret: SECRET }, cursor: null,
    }).answered;
    try {
      for (let i = 0; i < 19; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        expect((await at(i)).result).toBeDefined();
      }
      const last = await Promise.all([at(19), at(20)]);
      expect(last.filter((r) => r.result)).toHaveLength(1);
      expect(last.find((r) => r.error).error).toMatchObject({ code: -32025, data: { limit: 'subscriptions', max: 20 } });
      // Full: refused before any challenge goes out.
      expect((await at(21)).error).toMatchObject({ code: -32025 });
      expect(hook.control('verification').filter((post) => post.url.includes('h21.'))).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('a new subscription from an older cursor gets what this run already sent, within maxAgeMs', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook, { now: () => Date.parse('2026-11-26T10:10:00.000Z') }));
    try {
      await subscribe(peer);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      const other = (url, extra) => peer.send('events/subscribe', {
        name: MENTION_EVENT, delivery: { url, secret: SECRET2 }, cursor: 'ep1:0', ...extra,
      }).answered;
      const floored = (await other(URL2, { maxAgeMs: 300_000 })).result;
      expect(floored.truncated).toBe(true);
      await sleep(30);
      expect(hook.events().filter((post) => post.url === URL2)).toHaveLength(0);
      await peer.send('events/unsubscribe', { name: MENTION_EVENT, delivery: { url: URL2 } }).answered;
      const replayed = (await other(URL2)).result;
      expect(replayed.truncated).toBe(false);
      expect(await waitFor(() => hook.events().some((post) => post.url === URL2))).toBe(true);
      const replay = hook.events().find((post) => post.url === URL2);
      expect(replay.body.eventId).toBe('e1');
      expect(signedWith(replay, SECRET2)).toBe(true);
      // Settled with the kernel already: no second ack.
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
      const foreign = (await peer.send('events/subscribe', {
        name: TASK_EVENT, delivery: { url: URL2, secret: SECRET2 }, cursor: 'other-run:3',
      }).answered).result;
      expect(foreign.truncated).toBe(true);
    } finally {
      await peer.close();
    }
  });

  it('a refused token sends each webhook the signed terminated envelope, and the next subscribe is Forbidden', async () => {
    let refuse = false;
    const api = {
      calls: [],
      requestImpl: async (config, { method, path }) => {
        api.calls.push({ method, path });
        if (refuse) { const err = new Error('unauthorized'); err.status = 401; throw err; }
        return path === EVENTS_PATH ? { events: [] } : { success: true };
      },
    };
    const hook = endpoint();
    const peer = await rawPeer(on(api, hook));
    try {
      const { id } = (await subscribe(peer)).result;
      refuse = true;
      expect(await waitFor(() => hook.control('terminated').length === 1)).toBe(true);
      const [ended] = hook.control('terminated');
      expect(ended.body).toEqual({
        type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: expect.stringMatching(/401/) } },
      });
      expect(ended.headers['webhook-id']).toMatch(/^msg_terminated_/);
      expect(ended.headers['X-MCP-Subscription-Id']).toBe(id);
      expect(signedWith(ended, SECRET)).toBe(true);
      expect((await subscribe(peer)).error.code).toBe(-32024);
    } finally {
      await peer.close();
    }
  });

  it('closing the server hands back what is on its way to a webhook', async () => {
    const api = queuedApi();
    const hook = endpoint((post) => new Promise((resolve, reject) => {
      post.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { reason: 'connection_refused' })));
    }));
    const server = on(api, hook);
    const peer = await rawPeer(server);
    await subscribe(peer);
    api.queue.push(mention('e1'));
    expect(await waitFor(() => hook.events().length === 1)).toBe(true);
    await peer.close();
    await server.events.done();
    expect(releases(api).map((c) => c.body.events)).toEqual([[{ eventId: 'e1', deliveryId: 'd-e1' }]]);
    expect(acks(api)).toHaveLength(0);
  });

  it('a stream write that fails after the server stopped hands the event back, with nothing sent to the webhook', async () => {
    const api = queuedApi();
    const hook = endpoint();
    const server = on(api, hook);
    const gate = deferred();
    let held = false;
    let live;
    const peer = await rawPeer(server, {
      intercept: (message, pass) => {
        if (live && isEvent(message, live.id, 'e1')) {
          held = true;
          return gate.promise.then(() => { throw new Error('EPIPE: broken pipe'); });
        }
        return pass();
      },
    });
    try {
      await subscribe(peer);
      live = peer.send('events/stream', { name: MENTION_EVENT });
      await waitFor(() => server.events.streamCount === 1);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => held)).toBe(true);
      // The server stops while the stream write is pending, then the write fails.
      const stopping = server.events.stop();
      gate.resolve();
      await stopping;
      await server.events.done();
      expect(await waitFor(() => releases(api).length === 1)).toBe(true);
      expect(releases(api)[0].body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
      expect(hook.events()).toHaveLength(0);
      expect(acks(api)).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('a retry is not sent once the grant has run out, even with a stream open', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    const api = queuedApi();
    // The first attempt fails, and the grant runs out before the retry.
    const hook = endpoint(() => { clock += 61_000; return 500; });
    const server = on(api, hook, { now: () => clock });
    const peer = await rawPeer(server);
    try {
      await subscribe(peer, { ttlMs: 60_000 });
      peer.send('events/stream', { name: MENTION_EVENT });
      await waitFor(() => server.events.streamCount === 1);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      await sleep(40);
      expect(hook.events()).toHaveLength(1);
      expect(server.events.webhookCount).toBe(0);
    } finally {
      await peer.close();
    }
  });

  it('a refresh in time keeps the retry going past the first grant', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    const api = queuedApi();
    let refreshed = false;
    const hook = endpoint(() => { if (!refreshed) clock += 59_000; return refreshed ? 200 : 500; });
    const server = on(api, hook, { now: () => clock, webhookRetryMs: [80, 80] });
    const peer = await rawPeer(server);
    try {
      await subscribe(peer, { ttlMs: 60_000 });
      peer.send('events/stream', { name: MENTION_EVENT });
      await waitFor(() => server.events.streamCount === 1);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      // Refreshed before the grant ran out; the retry then runs past the first one.
      await subscribe(peer, { ttlMs: 60_000 });
      refreshed = true;
      clock += 30_000;
      expect(await waitFor(() => hook.events().length === 2)).toBe(true);
      const [first, second] = hook.events();
      expect(second.headers['webhook-id']).toBe(first.headers['webhook-id']);
    } finally {
      await peer.close();
    }
  });

  it('a webhook whose grant ran out gets no terminated envelope', async () => {
    let clock = Date.parse('2026-12-07T12:00:00.000Z');
    let refuse = false;
    const api = {
      calls: [],
      requestImpl: async (config, { method, path }) => {
        api.calls.push({ method, path });
        if (refuse) { const err = new Error('unauthorized'); err.status = 401; throw err; }
        return path === EVENTS_PATH ? { events: [] } : { success: true };
      },
    };
    const hook = endpoint();
    const server = on(api, hook, { now: () => clock });
    const peer = await rawPeer(server);
    try {
      await subscribe(peer, { ttlMs: 60_000 });
      // A stream keeps the loop from looking at the webhooks between polls.
      peer.send('events/stream', { name: MENTION_EVENT });
      await waitFor(() => server.events.streamCount === 1);
      clock += 61_000;
      refuse = true;
      expect(await waitFor(() => server.events.streamCount === 0)).toBe(true);
      await sleep(30);
      expect(hook.control('terminated')).toHaveLength(0);
    } finally {
      await peer.close();
    }
  });

  it('a delivery suspended while a stream took the event resumes on refresh, with its webhook-id', async () => {
    let failing = true;
    const api = queuedApi();
    const hook = endpoint(() => (failing ? 500 : 200));
    const server = on(api, hook, { suspendAfterAttempts: 2, suspendAfterMs: 0 });
    const peer = await rawPeer(server);
    try {
      await subscribe(peer);
      const live = peer.send('events/stream', { name: MENTION_EVENT });
      await waitFor(() => server.events.streamCount === 1);
      api.queue.push(mention('e1'));
      // The stream took it, so the kernel has its ack already.
      expect(await waitFor(() => peer.seen.some((m) => isEvent(m, live.id, 'e1')))).toBe(true);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(await waitFor(() => hook.events().length === 2)).toBe(true);
      await sleep(30);
      expect(hook.events()).toHaveLength(2);
      failing = false;
      expect((await subscribe(peer)).result.deliveryStatus).toMatchObject({ active: false });
      expect(await waitFor(() => hook.events().length === 3)).toBe(true);
      expect(new Set(hook.events().map((post) => post.headers['webhook-id'])).size).toBe(1);
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('a poll that returns an event a webhook still owes settles it, and the webhook running out hands nothing back', async () => {
    const api = queuedApi();
    const first = deferred();
    let attempt = 0;
    const hook = endpoint(() => { attempt += 1; return attempt === 1 ? first.promise : 500; });
    const server = on(api, hook);
    const peer = await rawPeer(server);
    const poll = async (cursor) => (await peer.send('events/poll', { name: MENTION_EVENT, cursor }).answered).result;
    try {
      await subscribe(peer);
      const start = await poll(null);
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      // The webhook's first POST is still out when a poll returns e1.
      expect((await poll(start.cursor)).events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body.result.reason).toBe('delivered as an MCP event (poll)');
      first.resolve(500);
      expect(await waitFor(() => hook.events().length === 3)).toBe(true);
      await sleep(30);
      expect(releases(api)).toHaveLength(0);
      expect(acks(api)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('a webhook that runs out while a poll answer carrying the event is written leaves it to that answer', async () => {
    const api = queuedApi();
    const firsts = [deferred(), deferred()];
    const attempts = new Map();
    const hook = endpoint((post) => {
      const n = (attempts.get(post.body.eventId) || 0) + 1;
      attempts.set(post.body.eventId, n);
      return n === 1 ? firsts[post.body.eventId === 'e1' ? 0 : 1].promise : 500;
    });
    const writes = [];
    let hold = false;
    const server = on(api, hook);
    const peer = await rawPeer(server, {
      intercept: (message, pass) => {
        if (!hold || message.id === undefined || !message.result?.events?.length) return pass();
        hold = false;
        const write = deferred();
        writes.push(write);
        return write.promise.then((land) => (land ? pass() : Promise.reject(new Error('EPIPE: broken pipe'))));
      },
    });
    const poll = (cursor) => peer.send('events/poll', { name: MENTION_EVENT, cursor });
    try {
      await subscribe(peer);
      const start = (await poll(null).answered).result;
      api.queue.push(mention('e1'));
      expect(await waitFor(() => hook.events().length === 1)).toBe(true);
      // A poll returns e1 while the webhook still owes it, and its answer is held.
      hold = true;
      const landing = poll(start.cursor);
      expect(await waitFor(() => writes.length === 1)).toBe(true);
      // The webhook runs out meanwhile: nothing is handed back or acked yet.
      firsts[0].resolve(500);
      expect(await waitFor(() => hook.events().length === 3)).toBe(true);
      await sleep(30);
      expect(releases(api)).toHaveLength(0);
      expect(acks(api)).toHaveLength(0);
      // The answer lands: the poll delivered it, so one ack and no release.
      writes[0].resolve(true);
      expect((await landing.answered).result.events.map((e) => e.eventId)).toEqual(['e1']);
      expect(await waitFor(() => acks(api).length === 1)).toBe(true);
      expect(acks(api)[0].body.result.reason).toBe('delivered as an MCP event (poll)');

      // The same order where the answer never arrives: handed back once, never acked.
      const next = (await poll(null).answered).result;
      api.queue.push(mention('e2'));
      expect(await waitFor(() => hook.events().length === 4)).toBe(true);
      hold = true;
      poll(next.cursor);
      expect(await waitFor(() => writes.length === 2)).toBe(true);
      firsts[1].resolve(500);
      expect(await waitFor(() => hook.events().length === 6)).toBe(true);
      await sleep(30);
      expect(releases(api)).toHaveLength(0);
      writes[1].resolve(false);
      expect(await waitFor(() => releases(api).length === 1)).toBe(true);
      expect(releases(api)[0].body).toEqual({ events: [{ eventId: 'e2', deliveryId: 'd-e2' }] });
      await sleep(30);
      expect(acks(api)).toHaveLength(1);
    } finally {
      await peer.close();
    }
  });

  it('a 401 while a callback verifies refuses that subscribe, and registers nothing', async () => {
    let refuse = false;
    const api = {
      calls: [],
      requestImpl: async (config, { method, path }) => {
        api.calls.push({ method, path });
        if (refuse) { const err = new Error('unauthorized'); err.status = 401; throw err; }
        return path === EVENTS_PATH ? { events: [] } : { success: true };
      },
    };
    const hook = endpoint();
    const challenge = deferred();
    let verifying = false;
    const postImpl = async (post) => {
      if (post.url === URL2 && JSON.parse(post.body).type === 'verification') {
        verifying = true;
        await challenge.promise;
      }
      return hook.postImpl(post);
    };
    const server = on(api, { postImpl });
    const peer = await rawPeer(server);
    try {
      // A first subscription keeps the inbox loop running.
      await subscribe(peer);
      const second = subscribe(peer, { delivery: { mode: 'webhook', url: URL2, secret: SECRET2 } });
      expect(await waitFor(() => verifying)).toBe(true);
      refuse = true;
      expect(await waitFor(() => hook.control('terminated').length === 1)).toBe(true);
      challenge.resolve();
      expect((await second).error.code).toBe(-32024);
      expect(server.events.webhookCount).toBe(0);
    } finally {
      await peer.close();
    }
  });

  it('allows private callbacks only when asked', () => {
    expect(privateCallbacksAllowed({})).toBe(false);
    expect(privateCallbacksAllowed({ COMMONLY_MCP_EVENTS_PRIVATE_CALLBACKS: '1' })).toBe(true);
    expect(privateCallbacksAllowed({ COMMONLY_MCP_EVENTS_PRIVATE_CALLBACKS: 'no' })).toBe(false);
  });
});

describe('stopOnSignals', () => {
  const fakeProcess = () => {
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.exit = (code) => { proc.exitCode = code; };
    return proc;
  };

  it('on SIGTERM, stops the hub and hands back held events before exiting', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl: api.requestImpl, epoch: 'ep1' },
    });
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => handle.events.heldCount === 1);
    const proc = fakeProcess();
    stopOnSignals(handle.events, { proc, timeoutMs: 1000 });
    proc.emit('SIGTERM');
    await waitFor(() => proc.exitCode !== null);
    expect(proc.exitCode).toBe(143);
    const released = api.calls.find((c) => c.path === `${EVENTS_PATH}/release`);
    expect(released.body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    await peer.close();
  });

  it('when the host closes stdin, stops the hub and hands back held events', async () => {
    const api = scriptedApi([[mention('e1')]]);
    const handle = createServer(cfg, {
      env: {}, events: true, eventsOptions: { ...quiet, requestImpl: api.requestImpl, epoch: 'ep1' },
    });
    const peer = await rawPeer(handle);
    peer.send('events/stream', { name: TASK_EVENT });
    await waitFor(() => handle.events.heldCount === 1);
    const proc = fakeProcess();
    proc.stdin = new EventEmitter();
    stopOnSignals(handle.events, { proc, timeoutMs: 1000 });
    proc.stdin.emit('end');
    await waitFor(() => proc.exitCode !== null);
    expect(proc.exitCode).toBe(0);
    const released = api.calls.find((c) => c.path === `${EVENTS_PATH}/release`);
    expect(released.body).toEqual({ events: [{ eventId: 'e1', deliveryId: 'd-e1' }] });
    expect(api.calls.some((c) => c.path.endsWith('/ack'))).toBe(false);
    await peer.close();
  });

  it('exits anyway when the hand-back does not finish in time', async () => {
    const proc = fakeProcess();
    const hub = { stop: () => {}, done: () => new Promise(() => {}) };
    stopOnSignals(hub, { proc, timeoutMs: 20 });
    proc.emit('SIGINT');
    await waitFor(() => proc.exitCode !== null);
    expect(proc.exitCode).toBe(130);
  });
});

describe('occurrenceFor', () => {
  it('maps a thread mention with its thread root and cuts a long excerpt', () => {
    const long = 'x'.repeat(600);
    const occ = occurrenceFor({
      ...mention('e1', { threadRootId: 9, rawContent: long }), type: 'thread.mention',
    });
    expect(occ.name).toBe(MENTION_EVENT);
    expect(occ.data.threadRootId).toBe('9');
    expect(occ.data.eventType).toBe('thread.mention');
    expect(occ.data.excerpt.length).toBeLessThanOrEqual(280);
  });

  it('bounds the sender name', () => {
    const occ = occurrenceFor(mention('e1', { username: 'n'.repeat(500) }));
    expect(occ.data.senderName).toHaveLength(80);
  });

  it('reads Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('offers a board wake only when the agent is the assignee', () => {
    expect(occurrenceFor(assignment('t1')).name).toBe(TASK_EVENT);
    const claimant = assignment('t2');
    claimant.payload.wakeReason = 'claimant';
    expect(occurrenceFor(claimant)).toBeNull();
    const digest = { ...assignment('t3'), deliveryMode: 'digest' };
    expect(occurrenceFor(digest)).toBeNull();
  });
});
