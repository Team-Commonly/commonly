// The only way out of an agent's container: a relay to the two model services.
// It runs on the runner, outside every container, and is the only thing that
// holds the real keys. Each agent gets a throwaway key that works here alone.
//
// Based on the proxy in MAC Bench (Apache-2.0, see NOTICE.md). What we changed:
//   - a missing count stays unknown and its cost becomes a range, not zero;
//   - a run is stopped by what it spent, not by what a call might cost. Once
//     the cap is reached, no call goes out any more. What was under way by then
//     can add the price of one more call at the very most (mostARunCanCost),
//     because a call that could go further waits until others are done;
//   - a reply is read to its end even after the agent hung up, so stopping an
//     agent doesn't lose its counts.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { meterFor } from './meter.mjs';
import { PRICES, costOf, priceOf, readUsage, sumUsage } from './usage.mjs';

const SERVICES = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com' };
const ROUTES = {
  '/anthropic/v1/messages': { provider: 'anthropic', path: '/v1/messages' },
  '/anthropic/v1/messages/count_tokens': { provider: 'anthropic', path: '/v1/messages/count_tokens', free: true },
  '/openai/v1/responses': { provider: 'openai', path: '/v1/responses' },
};
// How long to wait for replies still coming in when the run is over.
const LAST_REPLIES_MS = 180_000;
const NOT_PASSED_ON = ['connection', 'content-length', 'keep-alive', 'set-cookie', 'transfer-encoding'];
const NOTHING = { input: 0, fresh: 0, cached: 0, write: 0, write_long: 0, output: 0 };

// Why this call can't be priced or isn't allowed, or null.
function problemWith(provider, body, price) {
  if (!price || price.provider !== provider) return `the model ${body.model} is not in the price list`;
  if (![undefined, null, 'standard'].includes(body.speed)) return `speed ${body.speed} is not priced`;
  if (![undefined, null, 'global'].includes(body.inference_geo)) return `inference_geo ${body.inference_geo} is not priced`;
  if (![undefined, null, 'auto', 'default', 'standard_only'].includes(body.service_tier)) return `service_tier ${body.service_tier} is not priced`;
  // The conversation would then sit at the service, and its size with it.
  if (body.previous_response_id || body.conversation) return 'every call must carry its whole conversation';
  if (body.tools?.some((tool) => tool.type?.startsWith('web_'))) return 'web tools are off in this benchmark';
  return null;
}

// The most that one call can cost, with everything the model can take in and give.
const DEAREST_CALL_USD = Math.max(...Object.values(PRICES.models).map((price) => costOf(price, readUsage(price.provider, null), { input: price.context, output: price.max_output }).usd_max));
export const mostARunCanCost = (capUsd) => capUsd + DEAREST_CALL_USD;

const readAll = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
};

// host is the address the agents' network reaches the runner on. keys holds the
// real keys, by service. capUsd stops everything that goes through here.
export async function openProxy({ host, agents, keys, capUsd, logFile, services = SERVICES, waitMs = LAST_REPLIES_MS }) {
  if (!(capUsd > 0)) throw new Error('a run needs a dollar cap above 0');
  // An empty log says that no call was made. A missing one would say nothing.
  appendFileSync(logFile, '');
  const names = new Map(agents.map((name) => [`bench-${randomBytes(24).toString('hex')}`, name]));
  const calls = [];
  const pending = new Set();
  let spentMax = 0;
  let setAside = 0;
  const waiting = [];
  const capReached = () => spentMax >= capUsd;

  const record = (call) => {
    calls.push(call);
    spentMax += call.usd_max;
    appendFileSync(logFile, `${JSON.stringify(call)}\n`);
  };

  function refuse(response, call, status, message) {
    record({ ...call, status, refused: message, counts: NOTHING, usd: 0, usd_max: 0 });
    response.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: 'refused_by_benchmark', message } }));
  }

  // Sends the call on and relays the reply. Resolves once the reply is over.
  function relay({ provider, path, search, request, response, raw }) {
    const url = new URL(services[provider] + path + search);
    const headers = { 'content-type': 'application/json', 'accept-encoding': 'identity', 'content-length': raw.length };
    for (const name of ['accept', 'anthropic-version', 'anthropic-beta', 'openai-beta']) if (request.headers[name]) headers[name] = request.headers[name];
    if (provider === 'anthropic') headers['x-api-key'] = keys.anthropic;
    else headers.authorization = `Bearer ${keys.openai}`;
    const meter = meterFor(provider);
    return new Promise((done) => {
      let status = null;
      let over = false;
      const finish = (lost) => {
        if (over) return;
        over = true;
        response.end();
        done({ status, lost, ...meter.result() });
      };
      const out = (url.protocol === 'http:' ? http : https).request(url, { method: 'POST', headers }, async (reply) => {
        status = reply.statusCode;
        const pass = Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !NOT_PASSED_ON.includes(name)));
        response.writeHead(status, pass);
        const streamed = reply.headers['content-type']?.startsWith('text/event-stream');
        const whole = [];
        try {
          for await (const chunk of reply) {
            if (streamed) meter.feed(chunk);
            else whole.push(chunk);
            // An agent that is gone gets nothing more, but the counts still do.
            if (!response.destroyed) response.write(chunk);
          }
          if (!streamed) meter.body(Buffer.concat(whole).toString());
          finish(null);
        } catch (error) {
          finish(error.message);
        }
      });
      out.on('error', (error) => {
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'application/json' });
          response.write(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'the model service could not be reached' } }));
        }
        finish(error.message);
      });
      pending.add(out);
      out.on('close', () => pending.delete(out));
      out.end(raw);
    });
  }

  async function handle(request, response) {
    const started = Date.now();
    const { pathname, search } = new URL(request.url, 'http://proxy');
    const key = request.headers['x-api-key'] ?? request.headers.authorization?.replace(/^Bearer /i, '');
    const call = { at: new Date(started).toISOString(), agent: names.get(key) ?? null, path: pathname };
    const raw = await readAll(request);
    if (!call.agent) return refuse(response, call, 401, 'unknown key');
    const route = request.method === 'POST' && Object.hasOwn(ROUTES, pathname) ? ROUTES[pathname] : null;
    if (!route) return refuse(response, call, 404, `${request.method} ${pathname} is not relayed`);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return refuse(response, call, 400, 'the body is not JSON');
    }
    call.model = body.model;
    const price = priceOf(body.model);
    const problem = problemWith(route.provider, body, price);
    if (problem) return refuse(response, call, 400, problem);

    // A token is at least one byte, so the body can't hold more tokens than bytes.
    const most = { input: Math.min(raw.length, price.context), output: Math.min(body.max_tokens ?? body.max_output_tokens ?? Infinity, price.max_output) };
    const worst = route.free ? 0 : costOf(price, readUsage(route.provider, null), most).usd_max;
    while (!capReached() && spentMax + setAside + worst > mostARunCanCost(capUsd)) await new Promise((goOn) => { waiting.push(goOn); });
    if (capReached()) return refuse(response, call, 400, `the run has reached its cap of $${capUsd}`);
    setAside += worst;
    const reply = await relay({ ...route, search, request, response, raw });
    setAside -= worst;
    // A call the service turned down costs nothing. One that broke off has
    // whatever counts came through, and a range for the rest.
    const free = route.free || reply.status >= 400;
    const cost = free ? { usd: 0, usd_max: 0 } : costOf(price, reply.counts, most);
    record({ ...call, status: reply.status, ms: Date.now() - started, counts: free ? NOTHING : reply.counts, ...cost, ...(!reply.finished && { broke_off: reply.lost ?? 'the reply stopped before its end' }), ...(reply.error && { error: reply.error }) });
    for (const goOn of waiting.splice(0)) goOn();
    return undefined;
  }

  const working = new Set();
  const server = http.createServer((request, response) => {
    const job = handle(request, response).catch((error) => {
      appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), proxy_error: error.message })}\n`);
      response.destroy();
    }).finally(() => working.delete(job));
    working.add(job);
  });
  // Agents think for minutes at a time, and Node would hang up on them.
  server.requestTimeout = 0;
  await new Promise((ready, failed) => { server.once('error', failed); server.listen(0, host, ready); });

  return {
    url: `http://${host}:${server.address().port}`,
    keyFor: (name) => [...names].find(([, agent]) => agent === name)[0],
    capReached,
    // What one agent used: its counts, its cost as a range, and its failed calls.
    usageOf(name) {
      const mine = calls.filter((call) => call.agent === name && !call.refused);
      return {
        prices_as_of: PRICES.as_of,
        calls: mine.length,
        tokens: sumUsage(mine.map((call) => call.counts)),
        usd: mine.reduce((sum, call) => sum + call.usd, 0),
        usd_max: mine.reduce((sum, call) => sum + call.usd_max, 0),
      };
    },
    calls: () => calls,
    async close() {
      server.close();
      const patience = setTimeout(() => { for (const out of pending) out.destroy(new Error('the run was over')); }, waitMs);
      await Promise.all(working);
      clearTimeout(patience);
      server.closeAllConnections();
    },
  };
}
