import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mostARunCanCost, openProxy } from '../lib/proxy.mjs';

const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const START = event({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } });
const TEXT = event({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'say "usage" — 你好' } });
const END = event({ type: 'message_delta', usage: { output_tokens: 50 } }) + event({ type: 'message_stop' });
const ASK = { model: 'claude-opus-5-6', max_tokens: 1000, stream: true, messages: [] };

// A model service that answers from a list and keeps what it was sent.
async function open(t, answers, { capUsd = 5, ...options } = {}) {
  const seen = [];
  const service = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({ url: request.url, headers: request.headers, body });
    await answers.shift()(response);
  });
  await new Promise((ready) => { service.listen(0, '127.0.0.1', ready); });
  const at = `http://127.0.0.1:${service.address().port}`;
  const logFile = join(mkdtempSync(join(tmpdir(), 'bench-proxy-')), 'calls.jsonl');
  const proxy = await openProxy({
    host: '127.0.0.1', agents: ['owner-1', 'owner-2'], keys: { anthropic: 'real-a', openai: 'real-o' }, capUsd, logFile, services: { anthropic: at, openai: at }, ...options,
  });
  t.after(async () => { await proxy.close(); service.closeAllConnections(); service.close(); });
  const post = (path, body, { agent = 'owner-1', key = proxy.keyFor(agent), signal } = {}) => fetch(proxy.url + path, { method: 'POST', signal, headers: { 'x-api-key': key }, body: JSON.stringify(body) });
  return { proxy, post, seen, log: () => readFileSync(logFile, 'utf8') };
}
const stream = (...parts) => (response) => {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const part of parts) response.write(part);
  response.end();
};
const json = (status, body) => (response) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };

test('a streamed reply arrives unchanged, is counted, and the real key stays outside', async (t) => {
  const reply = START + TEXT + END;
  // Cut in the middle of a character, as a network may.
  const bytes = Buffer.from(reply);
  const cut = bytes.indexOf(Buffer.from('你')) + 1;
  const { proxy, post, seen, log } = await open(t, [stream(bytes.subarray(0, cut), bytes.subarray(cut))]);
  const response = await post('/anthropic/v1/messages?beta=true', ASK);
  assert.equal(await response.text(), reply);
  assert.equal(seen[0].url, '/v1/messages?beta=true');
  assert.equal(seen[0].headers['x-api-key'], 'real-a');
  const used = proxy.usageOf('owner-1');
  assert.equal(used.tokens.output.total, 50);
  assert.equal(used.usd, (100 * 4 + 50 * 20) / 1e6);
  assert.equal(used.usd_max, used.usd);
  assert.equal(proxy.usageOf('owner-2').calls, 0);
  assert.doesNotMatch(log(), /real-/);
});

test('OpenAI gets its own key and its counts come from the last event', async (t) => {
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 }, output_tokens: 2 };
  const { proxy, post, seen } = await open(t, [stream(event({ type: 'response.completed', response: { usage } }))]);
  await (await post('/openai/v1/responses', { model: 'gpt-6.2-sol', input: [] })).text();
  assert.equal(seen[0].headers.authorization, 'Bearer real-o');
  assert.equal(seen[0].headers['x-api-key'], undefined);
  const { tokens } = proxy.usageOf('owner-1');
  assert.deepEqual([tokens.fresh.total, tokens.cached.total, tokens.output.total], [6, 4, 2]);
});

test('a reply that breaks off keeps its input count, and its output is unknown', async (t) => {
  const { proxy, post } = await open(t, [stream(START, TEXT)]);
  await (await post('/anthropic/v1/messages', ASK)).text();
  const used = proxy.usageOf('owner-1');
  assert.deepEqual(used.tokens.output, { total: null, at_least: 0, unknown_in: 1 });
  assert.equal(used.usd, 0.0004);
  assert.equal(used.usd_max, (100 * 4 + 1000 * 20) / 1e6);
  assert.ok(proxy.calls()[0].broke_off);
});

test('an agent that hangs up is still counted to the end', async (t) => {
  let hungUp;
  const gone = new Promise((done) => { hungUp = done; });
  const { proxy, post } = await open(t, [async (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(START);
    await gone;
    response.end(END);
  }]);
  const stop = new AbortController();
  const response = await post('/anthropic/v1/messages', ASK, { signal: stop.signal });
  await response.body.getReader().read();
  stop.abort();
  hungUp();
  await proxy.close();
  assert.equal(proxy.usageOf('owner-1').tokens.output.total, 50);
});

test('once a run has spent its cap, no call goes out for any agent', async (t) => {
  const { proxy, post, seen } = await open(t, [stream(START, END), stream(START, END)], { capUsd: 0.002 });
  // Each costs $0.0014, and the second one may go out because the cap isn't reached.
  for (const agent of ['owner-1', 'owner-2']) assert.equal((await (await post('/anthropic/v1/messages', ASK, { agent })).text()).length, START.length + END.length);
  assert.equal(proxy.capReached(), true);
  const refused = await post('/anthropic/v1/messages', ASK);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error.message, /cap of \$0\.002/);
  assert.equal(seen.length, 2);
  assert.ok(proxy.usageOf('owner-1').usd_max <= mostARunCanCost(0.002));
});

test('calls that together could cost far more than the cap wait for each other', async (t) => {
  let release;
  const held = new Promise((done) => { release = done; });
  const answer = async (response) => { await held; stream(START, END)(response); };
  const { post, seen } = await open(t, Array(8).fill(answer), { capUsd: 1 });
  // One of these can cost $2.56, and all that are out at once at most $1 plus the dearest call.
  const calls = Array.from({ length: 8 }, () => post('/anthropic/v1/messages', { ...ASK, max_tokens: 128_000 }));
  while (seen.length < 5) await new Promise((done) => { setTimeout(done, 5); });
  await new Promise((done) => { setTimeout(done, 50); });
  assert.equal(seen.length, Math.floor(mostARunCanCost(1) / 2.57));
  release();
  for (const call of calls) assert.equal((await call).status, 200);
});

test('what the service turns down costs nothing, and its answer is passed on', async (t) => {
  const { proxy, post } = await open(t, [json(529, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } })]);
  const response = await post('/anthropic/v1/messages', ASK);
  assert.equal(response.status, 529);
  assert.equal((await response.json()).error.message, 'busy');
  assert.equal(proxy.usageOf('owner-1').usd_max, 0);
  assert.equal(proxy.calls()[0].error, 'busy');
});

test('a service that cannot be reached gives the agent an error, and the cost is a range', async (t) => {
  const { proxy, post } = await open(t, [(response) => response.destroy()]);
  assert.equal((await post('/anthropic/v1/messages', ASK)).status, 502);
  const used = proxy.usageOf('owner-1');
  assert.equal(used.usd, 0);
  assert.ok(used.usd_max > 0.02);
});

test('what is not on the list is refused and never sent', async (t) => {
  const { post, seen, proxy } = await open(t, []);
  const status = async (...args) => (await post(...args)).status;
  assert.equal(await status('/anthropic/v1/messages', ASK, { key: 'guess' }), 401);
  assert.equal(await status('/anthropic/v1/files', ASK), 404);
  assert.equal(await status('/toString', ASK), 404);
  for (const change of [{ model: 'claude-opus-4' }, { model: 'gpt-6.2-sol' }, { speed: 'fast' }, { service_tier: 'priority' }, { previous_response_id: 'r' }, { tools: [{ type: 'web_search_20260101' }] }]) {
    assert.equal(await status('/anthropic/v1/messages', { ...ASK, ...change }), 400, JSON.stringify(change));
  }
  assert.equal(seen.length, 0);
  assert.equal(proxy.capReached(), false);
  await assert.rejects(openProxy({ agents: [], capUsd: 0 }), /dollar cap/);
});

test('counting tokens is free', async (t) => {
  const { post, proxy } = await open(t, [json(200, { input_tokens: 9 })]);
  assert.equal((await post('/anthropic/v1/messages/count_tokens', { model: 'claude-opus-5-6', messages: [] })).status, 200);
  assert.equal(proxy.usageOf('owner-1').usd_max, 0);
});
