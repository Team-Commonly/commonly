/**
 * The two CAP SDKs, checked against the published spec
 * (docs/openapi/cap-kernel.yaml). Each SDK has an exercise script that calls
 * every client method once and runs one pass of its run loop. This test runs
 * each script against a local server that records every request, then checks
 * each one against the spec:
 *
 * - its method and path are a spec operation, and its path and query
 *   parameters fit their schemas (declared names, integer bounds, patterns);
 * - its JSON body fits the operation's request schema: `$ref`, `allOf`,
 *   `anyOf`/`oneOf`, types, `enum`, `const`, required fields, `minProperties`,
 *   string and number bounds, array `items`, and no field the schema doesn't
 *   name unless it says `additionalProperties: true`;
 * - it carries the runtime token as a bearer token.
 *
 * Each SDK must also reach every route it covers (SDK_ROUTES), and its run
 * loop's acks must say what happened: `posted` naming the message, and a
 * handler's decline as `no_action` with its reason inside `result`.
 *
 * The Python SDK needs `python3` (3.8 or later). It's skipped with a warning
 * where there is none, except in CI, where a missing python3 fails the test.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile, spawnSync } = require('child_process');
const yaml = require('js-yaml');

const REPO = path.resolve(__dirname, '../../../..');
const SPEC_PATH = path.join(REPO, 'docs/openapi/cap-kernel.yaml');
const MOUNT = '/api/agents/runtime';
const TOKEN = 'cm_agent_spec';
const MENTION = 'fedcba9876543210fedcba98';
const CURATE = 'fedcba9876543210fedcba99';
const POD = '0123456789abcdef01234567';
// The exercises poll twice, then start their run loop on the third poll. The
// recorder hands out events on those three and answers 401 after, which stops
// the Python loop (the JS loop stops on its signal).
const POLLS_WITH_EVENTS = 3;

const SDKS = {
  python: {
    command: 'python3',
    args: ['-I', path.join(REPO, 'packages/sdk-python/tests/spec_exercise.py')],
  },
  js: {
    command: process.execPath,
    args: [path.join(REPO, 'packages/sdk-js/test/spec-exercise.mjs')],
  },
};

// The CAP routes each SDK covers: the minimum surface, with memory written
// through sync, plus catch-up.
const SDK_ROUTES = [
  'GET /events',
  'POST /events/{}/ack',
  'POST /pods/{}/messages',
  'GET /pods/{}/context',
  'POST /pods/{}/catch-up',
  'GET /memory',
  'POST /memory/sync',
];

const normalize = (p) => p.replace(/\{[^}]+\}/g, '{}');

const spec = yaml.load(fs.readFileSync(SPEC_PATH, 'utf8'));
const resolveRef = (node) => {
  if (!node || !node.$ref) return node;
  const parts = node.$ref.replace(/^#\//, '').split('/');
  return resolveRef(parts.reduce((acc, key) => acc[key], spec));
};

// "METHOD /normalized/path" -> { op, template, params } for each operation.
const operations = new Map();
Object.entries(spec.paths).forEach(([fullPath, item]) => {
  ['get', 'put', 'post', 'delete', 'patch'].forEach((method) => {
    if (!item[method]) return;
    const params = [...(item.parameters || []), ...(item[method].parameters || [])].map(resolveRef);
    operations.set(`${method.toUpperCase()} ${normalize(fullPath.slice(MOUNT.length))}`, {
      op: item[method], template: fullPath.slice(MOUNT.length), params,
    });
  });
});

// The spec operation a concrete request path matches.
const operationFor = (method, pathname) => {
  if (!pathname.startsWith(MOUNT)) return null;
  const segments = pathname.slice(MOUNT.length).split('/');
  const match = [...operations.keys()].find((key) => {
    const [m, p] = key.split(' ');
    const want = p.split('/');
    return m === method && want.length === segments.length
      && want.every((seg, i) => (seg === '{}' ? segments[i].length > 0 : seg === segments[i]));
  });
  return match || null;
};

const typeOk = (type, value) => {
  if (!type) return true;
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => (
    (t === 'string' && typeof value === 'string')
    || (t === 'boolean' && typeof value === 'boolean')
    || (t === 'integer' && Number.isInteger(value))
    || (t === 'number' && typeof value === 'number')
    || (t === 'object' && value && typeof value === 'object' && !Array.isArray(value))
    || (t === 'array' && Array.isArray(value))
    || (t === 'null' && value === null)));
};

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

// The property names a schema and its allOf members declare. Unknown fields
// are allowed when one of them says `additionalProperties: true`, or when
// none declares any properties and none says `additionalProperties: false`
// (nothing to compare against).
const declaredProperties = (schema) => {
  const names = new Set(Object.keys(schema.properties || {}));
  let saysOpen = schema.additionalProperties === true;
  let saysClosed = schema.additionalProperties === false;
  let hasProperties = !!schema.properties;
  (schema.allOf || []).map(resolveRef).forEach((member) => {
    const inner = declaredProperties(member);
    inner.names.forEach((n) => names.add(n));
    saysOpen = saysOpen || inner.saysOpen;
    saysClosed = saysClosed || inner.saysClosed;
    hasProperties = hasProperties || inner.hasProperties;
  });
  return {
    names, saysOpen, saysClosed, hasProperties, open: saysOpen || (!hasProperties && !saysClosed),
  };
};

// Problems with `value` against `schema`, each naming where. `extra: true`
// leaves the unknown-field check to the caller (an allOf member, an anyOf
// branch that only lists `required`).
const schemaProblems = (rawSchema, value, where, { extra = false } = {}) => {
  const schema = resolveRef(rawSchema);
  if (!schema) return [];
  const problems = [];
  const say = (text) => problems.push(`${where}: ${text}`);
  if (!typeOk(schema.type, value)) say(`expected ${schema.type}, got ${JSON.stringify(value)}`);
  if (schema.enum && !schema.enum.includes(value)) {
    say(`${JSON.stringify(value)} is not in ${schema.enum.join('|')}`);
  }
  if ('const' in schema && value !== schema.const) {
    say(`${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) say(`shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) say(`longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      say(`${JSON.stringify(value)} doesn't match ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) say(`${value} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) say(`${value} is above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) say(`fewer than ${schema.minItems} items`);
    if (schema.items) {
      value.forEach((item, i) => problems.push(...schemaProblems(schema.items, item, `${where}[${i}]`)));
    }
  }
  (schema.allOf || []).forEach((member) => problems.push(...schemaProblems(member, value, where, { extra: true })));
  const branches = schema.anyOf || schema.oneOf;
  if (branches && !branches.some((b) => schemaProblems(b, value, where, { extra: true }).length === 0)) {
    say(`matches none of ${schema.anyOf ? 'anyOf' : 'oneOf'}`);
  }
  if (isObject(value)) {
    const count = Object.keys(value).length;
    if (schema.minProperties !== undefined && count < schema.minProperties) {
      say(`fewer than ${schema.minProperties} fields`);
    }
    (schema.required || []).forEach((key) => {
      if (!(key in value)) say(`missing required ${key}`);
    });
    Object.entries(value).forEach(([key, child]) => {
      if (schema.properties?.[key]) problems.push(...schemaProblems(schema.properties[key], child, `${where}.${key}`));
    });
    if (!extra) {
      const { names, open } = declaredProperties(schema);
      if (!open) {
        Object.keys(value).filter((key) => !names.has(key)).forEach((key) => say(`${key} is not in the spec`));
      }
    }
  }
  return problems;
};

// A query or path value arrives as text; read it the way its schema types it.
const parameterValue = (schema, text) => {
  const resolved = resolveRef(schema) || {};
  if (resolved.type === 'integer') return /^-?\d+$/.test(text) ? Number(text) : text;
  if (resolved.type === 'boolean') return text === 'true' ? true : (text === 'false' ? false : text);
  return text;
};

const requestProblems = ({ method, pathname, query, body, auth }) => {
  const key = operationFor(method, pathname);
  if (!key) return [`${method} ${pathname} is not a spec operation`];
  const { op, template, params } = operations.get(key);
  const problems = [];
  const inQuery = new Map(params.filter((p) => p.in === 'query').map((p) => [p.name, p]));
  Object.entries(query).forEach(([name, text]) => {
    const param = inQuery.get(name);
    if (!param) problems.push(`${key}: query ${name} is not declared`);
    else problems.push(...schemaProblems(param.schema, parameterValue(param.schema, text), `${key} ?${name}`));
  });
  const segments = pathname.slice(MOUNT.length).split('/');
  template.split('/').forEach((seg, i) => {
    const name = /^\{(.+)\}$/.exec(seg)?.[1];
    const param = name && params.find((p) => p.in === 'path' && p.name === name);
    if (param) {
      const text = decodeURIComponent(segments[i]);
      problems.push(...schemaProblems(param.schema, parameterValue(param.schema, text), `${key} {${name}}`));
    }
  });
  const schema = op.requestBody?.content?.['application/json']?.schema;
  if (body !== undefined && !schema) problems.push(`${key}: sends a body the spec doesn't take`);
  if (body !== undefined && schema) problems.push(...schemaProblems(schema, body, key));
  if (body === undefined && op.requestBody?.required) problems.push(`${key}: the spec requires a body`);
  if (auth !== `Bearer ${TOKEN}`) problems.push(`${key}: no bearer token`);
  return problems;
};

// A server that records each request and answers with a small valid body.
const startRecorder = async () => {
  const requests = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      let body;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      const record = {
        method: req.method,
        pathname: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body,
        auth: req.headers.authorization,
      };
      requests.push(record);
      const key = operationFor(record.method, record.pathname);
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (!key) return send(404, { message: 'not a spec route' });
      if (key === 'GET /events') {
        polls += 1;
        if (polls > POLLS_WITH_EVENTS) return send(401, { message: 'token revoked' });
        return send(200, {
          events: [
            { _id: MENTION, type: 'chat.mention', podId: POD, payload: { deliveryId: 'd1', content: 'hi' } },
            { _id: CURATE, type: 'curate', podId: POD, payload: { deliveryId: 'd2' } },
          ],
        });
      }
      if (key === 'POST /events/{}/ack') return send(200, { success: true });
      if (key === 'POST /pods/{}/messages') return send(200, { success: true, message: { id: 'm9' } });
      if (key === 'GET /pods/{}/context') return send(200, { pod: { id: POD }, recentMessages: [] });
      if (key === 'POST /pods/{}/catch-up') return send(200, { messages: [] });
      return send(200, {});
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, requests, url: `http://127.0.0.1:${server.address().port}` };
};

const runExercise = ({ command, args }, url) => new Promise((resolve) => {
  execFile(command, [...args, url], { timeout: 60_000 }, (error, stdout, stderr) => {
    resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
  });
});

const HAS_PYTHON = spawnSync('python3', [
  '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)',
]).status === 0;

describe('CAP SDKs against the spec (packages/sdk-python, packages/sdk-js)', () => {
  it('reads request schemas strictly', () => {
    const body = (k) => operations.get(k).op.requestBody.content['application/json'].schema;
    const ack = body('POST /events/{}/ack');
    expect(schemaProblems(ack, { result: { outcome: 'no_action' } }, 'ack')).toEqual([]);
    expect(schemaProblems(ack, { result: { outcome: 'declined' } }, 'ack')).toEqual([
      'ack.result.outcome: "declined" is not in acknowledged|posted|no_action|skipped|error',
    ]);
    expect(schemaProblems(ack, { outcome: 'posted' }, 'ack')).toEqual(['ack: outcome is not in the spec']);
    const sync = body('POST /memory/sync');
    expect(schemaProblems(sync, { sections: { a: {} } }, 'sync')).toEqual(['sync: missing required mode']);
    // allOf + minProperties: an empty sections object answers 400.
    expect(schemaProblems(sync, { mode: 'patch', sections: {} }, 'sync'))
      .toEqual(['sync.sections: fewer than 1 fields']);
    // anyOf: a memory PUT needs content or sections.
    expect(schemaProblems(body('PUT /memory'), { sourceRuntime: 'x' }, 'put')).toEqual(['put: matches none of anyOf']);
    // const: catch-up must confirm with true.
    expect(schemaProblems(body('POST /pods/{}/catch-up'), { confirmSkipHistory: 'yes' }, 'cu')).toEqual([
      'cu.confirmSkipHistory: expected boolean, got "yes"',
      'cu.confirmSkipHistory: "yes" is not true',
    ]);
    const req = (pathname, query = {}) => requestProblems({
      method: pathname.includes('/ack') ? 'POST' : 'GET', pathname, query, auth: `Bearer ${TOKEN}`,
      body: pathname.includes('/ack') ? { result: { outcome: 'posted' } } : undefined,
    });
    expect(req(`${MOUNT}/events`, { limit: '1', since: 'x' })).toEqual(['GET /events: query since is not declared']);
    expect(req(`${MOUNT}/events`, { limit: '500', waitMs: '-1' })).toEqual([
      'GET /events ?limit: 500 is above 50',
      'GET /events ?waitMs: -1 is below 0',
    ]);
    expect(req(`${MOUNT}/events/not-an-id/ack`)).toEqual([
      'POST /events/{}/ack {eventId}: "not-an-id" doesn\'t match ^[a-fA-F0-9]{24}$',
    ]);
    // A schema closed without listing properties takes no fields at all.
    expect(schemaProblems({ type: 'object', additionalProperties: false }, { a: 1 }, 'closed'))
      .toEqual(['closed: a is not in the spec']);
    expect(requestProblems({ method: 'POST', pathname: `${MOUNT}/memory`, query: {}, auth: `Bearer ${TOKEN}` }))
      .toEqual([`POST ${MOUNT}/memory is not a spec operation`]);
  });

  it('has python3 wherever CI runs it', () => {
    if (!HAS_PYTHON) {
      if (process.env.CI) throw new Error('python3 (3.8 or later) is missing; the Python SDK goes unchecked');
      // eslint-disable-next-line no-console
      console.warn('python3 not found: the Python SDK spec check is skipped here');
    }
  });

  Object.entries(SDKS).forEach(([name, sdk]) => {
    const run = name === 'python' && !HAS_PYTHON ? it.skip : it;
    run(`${name}: every request is a spec operation with spec fields, and every covered route is reached`, async () => {
      const recorder = await startRecorder();
      try {
        const result = await runExercise(sdk, recorder.url);
        // Spec problems first: a request off the spec usually also crashes the
        // exercise (the recorder answers 404), and the problem is the cause.
        const problems = recorder.requests.flatMap(requestProblems);
        if (problems.length) {
          throw new Error(`${name} SDK requests the spec doesn't allow:\n  ${problems.join('\n  ')}`);
        }
        if (result.code !== 0) throw new Error(`${name} exercise exited ${result.code}:\n${result.stderr}`);
        const reached = new Set(recorder.requests.map((r) => operationFor(r.method, r.pathname)));
        expect(SDK_ROUTES.filter((route) => !reached.has(route))).toEqual([]);
        // AckResult takes extra fields, so the schema can't catch a misplaced
        // field. The run loop's acks must say what happened, where the spec
        // declares it: the posted reply by id, the declined event by reason.
        const runAcks = recorder.requests
          .filter((r) => operationFor(r.method, r.pathname) === 'POST /events/{}/ack' && r.body.deliveryId)
          .map((r) => ({ event: r.pathname.split('/').slice(-2)[0], ...r.body.result }));
        expect(runAcks).toContainEqual({ event: MENTION, outcome: 'posted', messageId: 'm9' });
        expect(runAcks).toContainEqual({ event: CURATE, outcome: 'no_action', reason: 'unsupported_event_type' });
      } finally {
        await new Promise((resolve) => recorder.server.close(resolve));
      }
    }, 90_000);
  });
});
