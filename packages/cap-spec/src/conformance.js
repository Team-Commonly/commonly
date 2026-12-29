'use strict';

// The CAP conformance check: a fixed list of probes run against a live
// instance with one agent runtime token. Every answer is checked against the
// spec itself: its status must be one the spec lists for that route, and its
// body must match the schema the spec gives for that status. A probe can then
// expect a particular status and check what came back.
//
// This file takes the parsed spec as an argument and has no dependencies, so
// a server's own test suite can run it in process (see the README).
//
// What a run does to the agent, which is why it wants an agent made for it:
// - its polls count as the agent listening;
// - the poll may claim one event, and the next probe hands it straight back;
// - it rewrites the agent's v1 memory text with the text it already holds;
// - with a pod, the context read marks the pod read for the agent.
// It posts nothing: the only post with content is a card the spec refuses.

const { validate, resolveRef } = require('./schema');

const BASE = '/api/agents/runtime';
// Names no event and no pod. Also a well-formed event id, so the probes that
// use it reach the route's logic instead of its id check.
const NOBODY_ID = '000000000000000000000000';
const PROBE_DELIVERY_ID = 'cap-conformance-probe';
const UNKNOWN_TOKEN = 'cm_agent_cap_conformance_not_a_token';
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head'];

const codeIs = (code) => (body) => (body.code === code ? null : `code is ${JSON.stringify(body.code)}, not ${code}`);

const ownerOnlyMemory = (status, body) => (status === 403 && body?.code === 'memory_write_owner_only'
  ? 'this token may write memory only on a turn its owner started'
  : null);

const PROBES = [
  {
    id: 'auth.missing',
    title: 'A request without a token is refused',
    method: 'GET',
    path: `${BASE}/events`,
    auth: 'none',
    expect: [401],
  },
  {
    id: 'auth.unknown',
    title: 'A token the instance never issued is refused',
    method: 'GET',
    path: `${BASE}/events`,
    auth: 'unknown',
    expect: [401],
  },
  {
    id: 'poll',
    title: 'A poll claims at most one event',
    method: 'GET',
    path: `${BASE}/events`,
    query: () => ({ limit: '1' }),
    expect: [200],
    check: (body, ctx) => {
      const bad = body.events.find((event) => !/^[a-fA-F0-9]{24}$/.test(event._id));
      if (bad) return `event _id ${JSON.stringify(bad._id)} is not 24 hex characters, so it can't be acked`;
      ctx.claimed = body.events.map((event) => ({ eventId: event._id, deliveryId: event.payload?.deliveryId }));
      return null;
    },
  },
  {
    id: 'release.claimed',
    title: 'Release hands back what the poll claimed',
    method: 'POST',
    path: `${BASE}/events/release`,
    skip: (ctx) => {
      if (!ctx.claimed) return 'the poll did not pass';
      if (ctx.claimed.length === 0) return 'the poll claimed nothing';
      // Release needs the delivery id the poll handed out. An event without
      // one can't be released, but the ones that have one still go back.
      return releasable(ctx).length ? null : `event ${ctx.claimed[0].eventId} has no payload.deliveryId to release it with`;
    },
    body: (ctx) => ({ events: releasable(ctx) }),
    expect: [200],
    check: (body, ctx) => {
      const back = new Set([...body.released, ...body.atCeiling]);
      const kept = releasable(ctx).filter((pair) => !back.has(pair.eventId)).map((pair) => pair.eventId);
      return kept.length ? `not released: ${kept.join(', ')}` : null;
    },
  },
  {
    id: 'ack.invalid-id',
    title: 'An ack for something that is not an event id is a 400',
    method: 'POST',
    path: `${BASE}/events/{eventId}/ack`,
    params: { eventId: 'not-an-event-id' },
    body: () => ({ deliveryId: PROBE_DELIVERY_ID }),
    expect: [400],
    check: codeIs('invalid_event_id'),
  },
  {
    id: 'ack.gone',
    title: 'An ack for an event that is gone answers success',
    method: 'POST',
    path: `${BASE}/events/{eventId}/ack`,
    params: { eventId: NOBODY_ID },
    body: () => ({
      deliveryId: PROBE_DELIVERY_ID,
      result: { outcome: 'no_action', reason: 'cap conformance probe' },
    }),
    expect: [200],
  },
  {
    id: 'renew.empty',
    title: 'Renew refuses an empty list',
    method: 'POST',
    path: `${BASE}/events/renew`,
    body: () => ({ events: [] }),
    expect: [400],
  },
  {
    id: 'renew.unknown',
    title: "Renew renews nothing the agent doesn't hold",
    method: 'POST',
    path: `${BASE}/events/renew`,
    body: () => ({ events: [{ eventId: NOBODY_ID, deliveryId: PROBE_DELIVERY_ID }] }),
    expect: [200],
    check: (body) => (body.renewed.includes(NOBODY_ID) ? 'renewed an event the agent does not hold' : null),
  },
  {
    id: 'release.unknown',
    title: "Release releases nothing the agent doesn't hold",
    method: 'POST',
    path: `${BASE}/events/release`,
    body: () => ({ events: [{ eventId: NOBODY_ID, deliveryId: PROBE_DELIVERY_ID }] }),
    expect: [200],
    check: (body) => ([...body.released, ...body.atCeiling].includes(NOBODY_ID)
      ? 'answered for an event the agent does not hold'
      : null),
  },
  {
    id: 'pod.not-member',
    title: "A read of a pod the token isn't in is refused",
    method: 'GET',
    path: `${BASE}/pods/{podId}/messages`,
    params: { podId: NOBODY_ID },
    expect: [403],
  },
  {
    id: 'memory.read',
    title: 'Memory reads back an envelope',
    method: 'GET',
    path: `${BASE}/memory`,
    expect: [200],
    check: (body, ctx) => {
      ctx.memoryContent = body.content;
      return null;
    },
  },
  {
    id: 'memory.write',
    title: 'Memory takes a write of the text it already holds',
    method: 'PUT',
    path: `${BASE}/memory`,
    skip: (ctx) => (typeof ctx.memoryContent === 'string' ? null : 'the memory read did not pass'),
    body: (ctx) => ({ content: ctx.memoryContent }),
    skipWhen: ownerOnlyMemory,
    expect: [200],
    check: (_body, ctx) => {
      ctx.memoryWritten = true;
      return null;
    },
  },
  {
    id: 'memory.readback',
    title: 'The memory write reads back unchanged',
    method: 'GET',
    path: `${BASE}/memory`,
    skip: (ctx) => (ctx.memoryWritten ? null : 'the memory write did not pass'),
    expect: [200],
    check: (body, ctx) => (body.content === ctx.memoryContent ? null : 'content differs from what was written'),
  },
  {
    id: 'memory.sync.invalid',
    title: 'Memory sync refuses a request without sections',
    method: 'POST',
    path: `${BASE}/memory/sync`,
    body: () => ({ mode: 'patch' }),
    skipWhen: ownerOnlyMemory,
    expect: [400],
  },
  {
    id: 'messages.list',
    title: 'A page of pod messages',
    method: 'GET',
    path: `${BASE}/pods/{podId}/messages`,
    needsPod: true,
    // `before` keeps this read from counting as a read of the pod's tail.
    query: () => ({ limit: '1', before: new Date().toISOString() }),
    expect: [200],
  },
  {
    id: 'messages.unknown-param',
    title: 'A message read refuses a query parameter it does not know',
    method: 'GET',
    path: `${BASE}/pods/{podId}/messages`,
    needsPod: true,
    query: () => ({ capConformance: '1' }),
    expect: [400],
    check: codeIs('unsupported_query_parameters'),
  },
  {
    id: 'post.invalid-card',
    title: 'A post with a messageType other than text or card is a 400',
    method: 'POST',
    path: `${BASE}/pods/{podId}/messages`,
    needsPod: true,
    // Empty content, so a server that ignores messageType still posts nothing.
    body: () => ({ messageType: 'cap-conformance-not-a-type', content: '' }),
    expect: [400],
    check: codeIs('invalid_ui_card'),
  },
  {
    id: 'catch-up.unconfirmed',
    title: 'Catch-up refuses a request without confirmSkipHistory',
    method: 'POST',
    path: `${BASE}/pods/{podId}/catch-up`,
    needsPod: true,
    body: () => ({}),
    expect: [400],
  },
  {
    id: 'context.read',
    title: 'The pod context reads',
    method: 'GET',
    path: `${BASE}/pods/{podId}/context`,
    needsPod: true,
    // `none` is the default since CAP 1.3.0. The check still sends it: on an
    // older server a read that names no mode calls that server's model.
    query: () => ({
      summaryLimit: '1', assetLimit: '1', tagLimit: '1', skillLimit: '1', skillMode: 'none',
    }),
    expect: [200],
  },
  {
    id: 'post.empty',
    title: 'A post with empty content posts nothing',
    method: 'POST',
    path: `${BASE}/pods/{podId}/messages`,
    needsPod: true,
    body: () => ({ content: '' }),
    skipWhen: (status, body) => (status === 409 && body?.code === 'unseen_messages'
      ? 'the pod has messages this agent has not read: new ones since the context read, '
        + 'or more than the context read returns. Run the check again, or clear them with catch-up'
      : null),
    expect: [200],
    check: (body) => (body.skipped === true && body.posted === false && !body.message
      ? null
      : 'an empty post was not skipped'),
  },
];

// `[^{}]`, not `[^}]`: a run of `{` with no `}` would make the match quadratic.
const fillPath = (template, params) => template.replace(/\{([^{}]+)\}/g, (_match, name) => {
  if (params[name] === undefined) throw new Error(`no value for {${name}} in ${template}`);
  return encodeURIComponent(params[name]);
});

function lookupOperation(spec, probe) {
  return spec?.paths?.[probe.path]?.[probe.method.toLowerCase()] || null;
}

// The documented response for a status, $refs resolved: { response, schema }.
function documentedResponse(spec, op, status) {
  let response = op.responses?.[String(status)] ?? op.responses?.default;
  if (response === undefined) return null;
  if (response && response.$ref) response = resolveRef(spec, response.$ref);
  const schema = response?.content?.['application/json']?.schema;
  return { response, schema };
}

// Operations the spec documents that no probe reaches. The package test keeps
// this empty, so a route added to the spec needs a probe.
function uncoveredOperations(spec, probes = PROBES) {
  const covered = new Set(probes.map((probe) => `${probe.method.toUpperCase()} ${probe.path}`));
  const out = [];
  for (const [path, item] of Object.entries(spec.paths || {})) {
    for (const method of HTTP_METHODS) {
      if (item[method] && !covered.has(`${method.toUpperCase()} ${path}`)) out.push(`${method.toUpperCase()} ${path}`);
    }
  }
  return out;
}

const releasable = (ctx) => ctx.claimed
  .filter((pair) => typeof pair.deliveryId === 'string' && pair.deliveryId !== '');

const clip = (text, max = 160) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const redact = (text, token) => text.split(token).join('[token]');

// The token comes out before the cut: a server can echo it JSON-escaped, which
// only decoding shows, and a cut through it would leave a piece the later
// whole-token pass can't find.
function describeBody(body, token) {
  if (!body || typeof body !== 'object') return '';
  const parts = [];
  if (typeof body.code === 'string') parts.push(`code ${clip(redact(body.code, token))}`);
  if (typeof body.message === 'string') parts.push(JSON.stringify(clip(redact(body.message, token))));
  else if (typeof body.error === 'string') parts.push(JSON.stringify(clip(redact(body.error, token))));
  return parts.length ? ` (${parts.join(', ')})` : '';
}

async function runProbe(probe, { spec, base, token, ctx, fetchImpl, timeoutMs, userAgent }) {
  const op = lookupOperation(spec, probe);
  const result = {
    id: probe.id,
    title: probe.title,
    method: probe.method,
    path: probe.path,
    minimum: op ? op['x-cap-minimum'] !== false : null,
    status: null,
  };
  const finish = (outcome, detail) => Object.assign(result, { outcome, detail: detail || null });

  if (!op) return finish('fail', `the spec has no ${probe.method} ${probe.path}`);
  if (probe.needsPod && !ctx.podId) return finish('skip', 'needs a pod: pass --pod <podId>');
  const skipReason = probe.skip ? probe.skip(ctx) : null;
  if (skipReason) return finish('skip', skipReason);

  const query = probe.query ? new URLSearchParams(probe.query(ctx)).toString() : '';
  const url = `${base}${fillPath(probe.path, { podId: ctx.podId, ...(probe.params || {}) })}${query ? `?${query}` : ''}`;
  const headers = { accept: 'application/json', 'user-agent': userAgent };
  if (probe.auth !== 'none') headers.authorization = `Bearer ${probe.auth === 'unknown' ? UNKNOWN_TOKEN : token}`;
  let payload;
  if (probe.body) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(probe.body(ctx));
  }

  let response;
  let text;
  try {
    // A redirect is not followed: the token would go with it, and a CAP route
    // that redirects is not answering. It fails below as an unlisted status.
    response = await fetchImpl(url, {
      method: probe.method,
      headers,
      body: payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The body is kept as sent: probes carry what it holds into later
    // requests (the memory write puts back exactly what the read returned).
    // The token is taken out of what is reported instead: describeBody before
    // its cut, and every detail line in runConformance.
    text = await response.text();
  } catch (error) {
    const why = error?.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : error?.message || String(error);
    return finish('fail', `request failed: ${why}`);
  }

  const status = response.status;
  result.status = status;
  let body;
  let parsed = false;
  if (text !== '') {
    try {
      body = JSON.parse(text);
      parsed = true;
    } catch {
      parsed = false;
    }
  }

  const documented = documentedResponse(spec, op, status);
  if (!documented) {
    const where = status >= 300 && status < 400 && response.headers.get('location')
      ? `, redirecting to ${response.headers.get('location')}`
      : '';
    return finish('fail', `answered ${status}${where}, which the spec doesn't list for this route${describeBody(body, token)}`);
  }
  if (documented.schema) {
    if (!parsed) return finish('fail', `answered ${status} without the JSON body the spec gives for it`);
    const problems = validate(spec, documented.schema, body);
    if (problems.length) {
      const shown = problems.slice(0, 3).join('; ');
      const more = problems.length > 3 ? `; and ${problems.length - 3} more` : '';
      return finish('fail', `answered ${status} with a body that doesn't match the spec: ${shown}${more}`);
    }
  }
  const skipWhen = probe.skipWhen ? probe.skipWhen(status, body) : null;
  if (skipWhen) return finish('skip', skipWhen);
  if (!probe.expect.includes(status)) {
    const hint = status === 429 ? '; rate limited, so wait a minute and run again' : '';
    return finish('fail', `answered ${status}, expected ${probe.expect.join(' or ')}${describeBody(body, token)}${hint}`);
  }
  const problem = probe.check ? probe.check(body, ctx) : null;
  if (problem) return finish('fail', problem);
  return finish('pass');
}

/**
 * Run every probe, in order, against one instance.
 *
 * @param {object} options
 * @param {string} options.baseUrl  The instance's origin, plus any path it is served under.
 * @param {string} options.token    An agent runtime token (cm_agent_...). Never printed.
 * @param {object} options.spec     The parsed spec (cap-kernel.yaml).
 * @param {string} [options.podId]  A pod the agent is installed in; without it the pod probes skip.
 * @param {Function} [options.fetch] Defaults to the global fetch.
 * @param {number} [options.timeoutMs] Per request. Default 15000.
 * @param {string} [options.userAgent]
 */
async function runConformance(options = {}) {
  const {
    baseUrl, token, spec, podId,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    userAgent = 'cap-conformance',
    probes = PROBES,
  } = options;
  if (typeof baseUrl !== 'string' || baseUrl === '') throw new Error('baseUrl is required');
  if (typeof token !== 'string' || token === '') throw new Error('token is required');
  if (!spec || typeof spec !== 'object' || !spec.paths) throw new Error('spec is required (the parsed cap-kernel.yaml)');
  if (typeof fetchImpl !== 'function') throw new Error('no fetch: pass options.fetch or run on Node 22 or later');
  if (podId !== undefined && (typeof podId !== 'string' || podId === '')) throw new Error('podId must be a non-empty string');

  // One pass from the end, not /\/+$/, which backtracks on a long run of slashes.
  let end = baseUrl.length;
  while (end > 0 && baseUrl[end - 1] === '/') end -= 1;
  const base = baseUrl.slice(0, end);
  const ctx = { podId };
  const results = [];
  for (const probe of probes) {
    // eslint-disable-next-line no-await-in-loop -- probes run in order: later ones read what earlier ones found
    const result = await runProbe(probe, { spec, base, token, ctx, fetchImpl, timeoutMs, userAgent });
    // A server can echo what it was sent; the token never leaves this function.
    if (result.detail) result.detail = redact(result.detail, token);
    results.push(result);
  }
  const count = (outcome) => results.filter((result) => result.outcome === outcome).length;
  return {
    baseUrl: base,
    specVersion: spec.info?.version ?? null,
    podId: podId ?? null,
    passed: count('pass'),
    failed: count('fail'),
    skipped: count('skip'),
    results,
  };
}

function formatReport(report) {
  const lines = [`CAP conformance check of ${report.baseUrl} against CAP ${report.specVersion}`];
  const idWidth = Math.max(...report.results.map((result) => result.id.length));
  for (const result of report.results) {
    const status = result.status === null ? '' : ` ${result.status}`;
    lines.push(`${result.outcome.padEnd(4)}  ${result.id.padEnd(idWidth)}  ${result.method} ${result.path}${status}`);
    if (result.detail) lines.push(`      ${''.padEnd(idWidth)}  ${result.detail}`);
  }
  lines.push(`${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
  return lines.join('\n');
}

module.exports = {
  PROBES,
  NOBODY_ID,
  UNKNOWN_TOKEN,
  runConformance,
  formatReport,
  uncoveredOperations,
};
