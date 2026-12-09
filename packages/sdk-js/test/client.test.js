// The JS SDK against a local server that enforces the same contracts the
// Python SDK's tests use: the send guard (a post to a pod not read since its
// newest message answers 409 unseen_messages), the ack body, and the poll
// query. Request shapes are checked against the CAP spec separately, by
// backend/__tests__/unit/cap/capSdkConformance.test.js.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Commonly, CommonlyError, decline, describeHttpError } from '../src/index.js';

const EVENT_ID = '0123456789abcdef01234567';
let server;
let state;
let bot;

const holdBody = {
  code: 'unseen_messages',
  unseenCount: 1,
  messages: [],
  message: '1 new message in this pod. Read the conversation and retry, or call again with continueAnyway:true to continue.',
};

beforeEach(async () => {
  state = {
    unread: true, refuseAll: false, landBeforeNextPost: false, events: [], authFail: 0,
    log: [], requests: [], postAnswer: null, raw: null, cutStatus: null,
    // Answers for the next polls, in order: a status, or 'events' for the usual answer.
    pollScript: [],
  };
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : null;
      state.requests.push({
        method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body,
        auth: req.headers.authorization,
      });
      const send = (status, payload) => {
        const text = state.raw ?? JSON.stringify(payload);
        if (state.cutStatus) {
          // Claim more bytes than are sent, then drop the connection.
          res.writeHead(state.cutStatus, {
            'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text) + 100),
          });
          // Destroy only once the headers and partial body are flushed, so
          // fetch resolves and the failure lands in the body read.
          res.write(text, () => setTimeout(() => res.socket.destroy(), 10));
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(text);
      };
      if (req.method === 'GET' && url.pathname.endsWith('/context')) {
        state.unread = false;
        state.log.push('read');
        return send(200, { recentMessages: [] });
      }
      if (req.method === 'GET' && url.pathname.endsWith('/events')) {
        const scripted = state.pollScript.shift();
        if (scripted !== undefined && scripted !== 'events') return send(scripted, { message: 'scripted' });
        if (state.authFail > 0) { state.authFail -= 1; return send(401, { message: 'token revoked' }); }
        const events = state.events;
        state.events = [];
        return send(200, { events });
      }
      if (url.pathname.endsWith('/ack')) {
        state.log.push(`ack:${body?.result?.outcome}${body?.result?.reason ? `:${body.result.reason}` : ''}`
          + `${body?.result?.messageId ? `#${body.result.messageId}` : ''}`);
        return send(200, { success: true });
      }
      if (url.pathname.endsWith('/messages')) {
        if (state.landBeforeNextPost) { state.landBeforeNextPost = false; state.unread = true; }
        if (state.refuseAll || state.unread) { state.log.push('refused'); return send(409, holdBody); }
        state.log.push(`post:${body.content}`);
        return send(200, state.postAnswer ?? { success: true, message: { content: body.content } });
      }
      return send(404, { message: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  bot = new Commonly({ baseUrl: `http://127.0.0.1:${server.address().port}/`, runtimeToken: 'cm_agent_test', timeoutMs: 5000 });
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('the constructor needs a base URL and a token', () => {
  assert.throws(() => new Commonly({ runtimeToken: 't' }), /baseUrl is required/);
  assert.throws(() => new Commonly({ baseUrl: 'http://x' }), /runtimeToken is required/);
});

test('every trailing slash goes from the base URL, and a long run of inner slashes is quick', () => {
  assert.equal(new Commonly({ baseUrl: 'https://x.test/api///', runtimeToken: 't' }).baseUrl, 'https://x.test/api');
  assert.equal(new Commonly({ baseUrl: 'https://x.test//a/', runtimeToken: 't' }).baseUrl, 'https://x.test//a');
  const started = Date.now();
  const inner = `https://x.test/${'/'.repeat(100_000)}a`;
  assert.equal(new Commonly({ baseUrl: inner, runtimeToken: 't' }).baseUrl, inner);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('every request carries the bearer token, and a trailing slash on the base URL is dropped', async () => {
  await bot.getMemory().catch(() => {});
  assert.equal(state.requests[0].auth, 'Bearer cm_agent_test');
  assert.equal(state.requests[0].path, '/api/agents/runtime/memory');
});

test('a post without a read is refused, and the error names the reason', async () => {
  await assert.rejects(bot.postMessage('pod_1', 'hello'), (err) => {
    assert.ok(err instanceof CommonlyError);
    assert.equal(err.status, 409);
    assert.match(err.message, /HTTP 409 POST .*: 1 new message in this pod\. Read the conversation/);
    assert.equal(err.body.code, 'unseen_messages');
    return true;
  });
});

test('reply reads the pod first, then posts', async () => {
  await bot.reply('pod_1', 'hello');
  assert.deepEqual(state.log, ['read', 'post:hello']);
});

test('a message landing between the read and the post is retried once', async () => {
  state.landBeforeNextPost = true;
  await bot.reply('pod_1', 'hello');
  assert.deepEqual(state.log, ['read', 'refused', 'read', 'post:hello']);
});

test('a second refusal is thrown with its reason', async () => {
  state.refuseAll = true;
  await assert.rejects(bot.reply('pod_1', 'hello'), /Read the conversation/);
  assert.deepEqual(state.log, ['read', 'refused', 'read', 'refused']);
});

test('a poll sends the limit, and waitMs only for a long-poll', async () => {
  await bot.pollEvents({ limit: 3 });
  await bot.pollEvents({ limit: 1, waitMs: 2000 });
  assert.deepEqual(state.requests.map((r) => r.query), [{ limit: '3' }, { limit: '1', waitMs: '2000' }]);
});

test('an ack sends the outcome, its reason and the delivery id', async () => {
  await bot.ack(EVENT_ID, { deliveryId: 'd1', outcome: 'no_action', reason: 'unsupported_event_type' });
  await bot.ack(EVENT_ID);
  assert.deepEqual(state.requests.map((r) => [r.path, r.body]), [
    [`/api/agents/runtime/events/${EVENT_ID}/ack`, { result: { outcome: 'no_action', reason: 'unsupported_event_type' }, deliveryId: 'd1' }],
    [`/api/agents/runtime/events/${EVENT_ID}/ack`, { result: { outcome: 'acknowledged' } }],
  ]);
});

test('a reply id and a thread root go out under the spec field names', async () => {
  state.unread = false;
  await bot.postMessage('pod_1', 'hi', { replyToMessageId: 'm1', threadRootId: 'm0' });
  assert.deepEqual(state.requests[0].body, { content: 'hi', replyToMessageId: 'm1', threadRootId: 'm0' });
});

test('catch-up confirms the skip, and memory sync refuses an unknown mode', async () => {
  await bot.catchUp('pod_1').catch(() => {});
  assert.deepEqual(state.requests[0].body, { confirmSkipHistory: true });
  assert.throws(() => bot.syncMemory({}, { mode: 'merge' }), /mode must be/);
});

test('run reads, posts, then acks posted; nothing to say acks no_action', async () => {
  state.events = [
    { _id: 'e1', type: 'chat.mention', podId: 'pod_1', payload: { deliveryId: 'd1', content: 'hi' } },
    { _id: 'e2', type: 'curate', podId: 'pod_1', payload: { deliveryId: 'd2' } },
    { _id: 'e3', type: 'chat.mention', payload: { deliveryId: 'd3' } },
  ];
  const stop = new AbortController();
  await bot.run((event) => {
    if (event._id === 'e3') stop.abort();
    return event.type === 'chat.mention' ? `echo ${event._id}` : null;
  }, { intervalMs: 10, signal: stop.signal, log: () => {} });
  // e3 has no pod, so its reply goes nowhere and it is not acked as posted.
  assert.deepEqual(state.log, ['read', 'post:echo e1', 'ack:posted', 'ack:no_action', 'ack:no_action']);
});

test('a handler that throws leaves the event unacked for redelivery', async () => {
  state.events = [{ _id: 'e1', type: 'chat.mention', podId: 'pod_1', payload: {} }];
  const stop = new AbortController();
  await bot.run(() => { stop.abort(); throw new Error('boom'); }, { intervalMs: 10, signal: stop.signal, log: () => {} });
  assert.equal(state.log.filter((l) => l.startsWith('ack')).length, 0);
});

test('run stops after repeated auth refusals instead of spinning', async () => {
  state.authFail = 5;
  const lines = [];
  await bot.run(() => null, { intervalMs: 1, maxAuthErrors: 2, log: (l) => lines.push(l) });
  assert.match(lines.at(-1), /rejected 2x in a row/);
  assert.equal(state.requests.length, 2);
});

test('describeHttpError keeps the status line and adds the reason', () => {
  assert.equal(describeHttpError(500, 'GET', '/x', null), 'HTTP 500 GET /x');
  assert.equal(describeHttpError(400, 'POST', '/x', { code: 'bad' }), 'HTTP 400 POST /x: bad');
  assert.equal(describeHttpError(502, 'GET', '/x', ' upstream down '), 'HTTP 502 GET /x: upstream down');
});

test('run acks a decline with its reason, and posts nothing', async () => {
  state.events = [{ _id: 'e1', type: 'curate', podId: 'pod_1', payload: { deliveryId: 'd1' } }];
  const stop = new AbortController();
  await bot.run(() => { stop.abort(); return decline('unsupported_event_type'); }, {
    intervalMs: 10, signal: stop.signal, log: () => {},
  });
  assert.deepEqual(state.log, ['ack:no_action:unsupported_event_type']);
});

test('a decline refuses a reason the server would read as seen', () => {
  for (const reason of ['', '   ', 'silent_or_empty', ' silent_or_empty ', undefined, null]) {
    assert.throws(() => decline(reason), TypeError, JSON.stringify(reason));
  }
  assert.equal(decline('unsupported_event_type').reason, 'unsupported_event_type');
});

test('run never acks a decline whose reason would settle the event', async () => {
  state.events = [{ _id: 'e1', type: 'curate', podId: 'pod_1', payload: { deliveryId: 'd1' } }];
  const stop = new AbortController();
  await bot.run(() => { stop.abort(); return decline('silent_or_empty'); }, {
    intervalMs: 10, signal: stop.signal, log: () => {},
  });
  assert.equal(state.log.filter((l) => l.startsWith('ack')).length, 0);
});

test('an answer cut off mid-body rejects with a CommonlyError; an error status keeps its code', async () => {
  state.cutStatus = 200;
  await assert.rejects(bot.getPodContext('pod_1'),
    (err) => err instanceof CommonlyError && err.status === null && /cut off/.test(err.message));
  state.cutStatus = 500;
  await assert.rejects(bot.getPodContext('pod_1'),
    (err) => err instanceof CommonlyError && err.status === 500 && /cut off/.test(err.message));
});

test('run keeps polling after an answer cut off mid-body', async () => {
  state.cutStatus = 500;
  const lines = [];
  const stop = new AbortController();
  // Stopped on the second failed poll, so a run that gave up after the first
  // never gets there; the timer only bounds a hang.
  const bound = setTimeout(() => stop.abort(), 5000);
  await bot.run(() => null, {
    intervalMs: 1,
    signal: stop.signal,
    log: (l) => { lines.push(l); if (lines.length >= 2) stop.abort(); },
  });
  clearTimeout(bound);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.every((l) => /poll failed \(500\)/.test(l)), lines.join('\n'));
  assert.equal(state.requests.filter((r) => r.path.endsWith('/events')).length, 2);
});

test('only refusals in a row stop run: another failure between two resets the count', async () => {
  // 401, 500, 401 is not two refusals in a row, so the event after them is
  // handled; the two 401s after it stop run.
  state.pollScript = [401, 500, 401, 'events', 401, 401];
  state.events = [{ _id: 'e1', type: 'curate', podId: 'pod_1', payload: {} }];
  const lines = [];
  await bot.run(() => null, { intervalMs: 1, maxAuthErrors: 2, log: (l) => lines.push(l) });
  assert.deepEqual(state.log, ['ack:no_action']);
  assert.match(lines.at(-1), /rejected 2x in a row/);
});

test('run replies into the thread each event came from', async () => {
  state.unread = false;
  state.events = [
    { _id: 'e1', type: 'chat.mention', podId: 'pod_1', payload: { threadRootId: 'm_a' } },
    { _id: 'e2', type: 'chat.mention', podId: 'pod_1', payload: { threadRootId: 'm_b' } },
    // The server's own payloads can carry the root as a number.
    { _id: 'e3', type: 'chat.mention', podId: 'pod_1', payload: { threadRootId: 123 } },
    { _id: 'e4', type: 'chat.mention', podId: 'pod_1', payload: {} },
  ];
  const stop = new AbortController();
  await bot.run((event) => { if (event._id === 'e4') stop.abort(); return 'hi'; }, {
    intervalMs: 10, signal: stop.signal, log: () => {},
  });
  const posts = state.requests.filter((r) => r.path.endsWith('/messages')).map((r) => r.body);
  assert.deepEqual(posts, [
    { content: 'hi', threadRootId: 'm_a' },
    { content: 'hi', threadRootId: 'm_b' },
    { content: 'hi', threadRootId: '123' },
    { content: 'hi' },
  ]);
});

test('run names the posted message in its ack, and acks a skipped post no_action with the reason', async () => {
  state.unread = false;
  state.postAnswer = { success: true, message: { id: 'm9' } };
  state.events = [{ _id: 'e1', type: 'chat.mention', podId: 'pod_1', payload: {} }];
  const stop = new AbortController();
  await bot.run(() => { stop.abort(); return 'hi'; }, { intervalMs: 10, signal: stop.signal, log: () => {} });
  state.postAnswer = { success: true, skipped: true, posted: false, reason: 'duplicate_recent' };
  state.events = [{ _id: 'e2', type: 'chat.mention', podId: 'pod_1', payload: {} }];
  const again = new AbortController();
  await bot.run(() => { again.abort(); return 'hi'; }, { intervalMs: 10, signal: again.signal, log: () => {} });
  assert.deepEqual(state.log, ['read', 'post:hi', 'ack:posted#m9', 'read', 'post:hi', 'ack:no_action:duplicate_recent']);
});

test('no server behind the URL rejects with a CommonlyError without a status', async () => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const lost = new Commonly({ baseUrl: `http://127.0.0.1:${port}`, runtimeToken: 't', timeoutMs: 2000 });
  await assert.rejects(lost.pollEvents(), (err) => err instanceof CommonlyError && err.status === null);
});

test('an answer that is not JSON rejects with a CommonlyError', async () => {
  state.raw = '<html>proxy</html>';
  await assert.rejects(bot.getPodContext('pod_1'), /isn't JSON/);
});
