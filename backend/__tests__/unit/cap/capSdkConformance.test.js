/**
 * The two CAP SDKs, checked against the published spec
 * (docs/openapi/cap-kernel.yaml). Each SDK has an exercise script that calls
 * every client method once. This test runs each script against a local server
 * that records every request, then checks each one against the spec:
 *
 * - its method and path are a spec operation;
 * - its query parameters are ones that operation declares;
 * - its JSON body fits the operation's request schema: no field the schema
 *   doesn't name (unless the schema says `additionalProperties: true`), every
 *   required field, enum values in the enum, and primitive types right;
 * - it carries the runtime token as a bearer token.
 *
 * Each SDK must also reach every route it claims to cover (SDK_ROUTES).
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
const EVENT = 'fedcba9876543210fedcba98';
const POD = '0123456789abcdef01234567';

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

// "METHOD /normalized/path" -> the spec operation.
const operations = new Map();
Object.entries(spec.paths).forEach(([fullPath, item]) => {
  ['get', 'put', 'post', 'delete', 'patch'].forEach((method) => {
    if (!item[method]) return;
    operations.set(`${method.toUpperCase()} ${normalize(fullPath.slice(MOUNT.length))}`, item[method]);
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

// Problems with `value` against `schema`, each naming where.
const schemaProblems = (rawSchema, value, where) => {
  const schema = resolveRef(rawSchema);
  if (!schema) return [];
  const problems = [];
  if (!typeOk(schema.type, value)) problems.push(`${where}: expected ${schema.type}, got ${JSON.stringify(value)}`);
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push(`${where}: ${JSON.stringify(value)} is not in ${schema.enum.join('|')}`);
  }
  if (schema.properties && value && typeof value === 'object' && !Array.isArray(value)) {
    (schema.required || []).forEach((key) => {
      if (!(key in value)) problems.push(`${where}: missing required ${key}`);
    });
    Object.entries(value).forEach(([key, child]) => {
      if (schema.properties[key]) problems.push(...schemaProblems(schema.properties[key], child, `${where}.${key}`));
      else if (schema.additionalProperties !== true) problems.push(`${where}: ${key} is not in the spec`);
    });
  }
  return problems;
};

const requestProblems = ({ method, pathname, query, body, auth }) => {
  const key = operationFor(method, pathname);
  if (!key) return [`${method} ${pathname} is not a spec operation`];
  const op = operations.get(key);
  const problems = [];
  const declared = new Set((op.parameters || []).map(resolveRef).filter((p) => p.in === 'query').map((p) => p.name));
  Object.keys(query).forEach((name) => {
    if (!declared.has(name)) problems.push(`${key}: query ${name} is not declared`);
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
        return send(200, {
          events: [{ _id: EVENT, type: 'chat.mention', podId: POD, payload: { deliveryId: 'd1', content: 'hi' } }],
        });
      }
      if (key === 'POST /events/{}/ack') return send(200, { success: true });
      if (key === 'POST /pods/{}/messages') return send(200, { success: true, posted: true, message: { id: 'm9' } });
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
    const ack = operations.get('POST /events/{}/ack').requestBody.content['application/json'].schema;
    expect(schemaProblems(ack, { result: { outcome: 'no_action' } }, 'ack')).toEqual([]);
    expect(schemaProblems(ack, { result: { outcome: 'declined' } }, 'ack')).toEqual([
      'ack.result.outcome: "declined" is not in acknowledged|posted|no_action|skipped|error',
    ]);
    expect(schemaProblems(ack, { outcome: 'posted' }, 'ack')).toEqual(['ack: outcome is not in the spec']);
    const sync = operations.get('POST /memory/sync').requestBody.content['application/json'].schema;
    expect(schemaProblems(sync, { sections: {} }, 'sync')).toEqual(['sync: missing required mode']);
    expect(requestProblems({
      method: 'GET', pathname: `${MOUNT}/events`, query: { limit: '1', since: 'x' }, auth: `Bearer ${TOKEN}`,
    })).toEqual(['GET /events: query since is not declared']);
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
        // decline reason. It must sit where the spec declares it.
        const declines = recorder.requests
          .filter((r) => operationFor(r.method, r.pathname) === 'POST /events/{}/ack')
          .map((r) => r.body.result)
          .filter((res) => res?.outcome === 'no_action');
        expect(declines).toContainEqual(expect.objectContaining({ reason: 'unsupported_event_type' }));
      } finally {
        await new Promise((resolve) => recorder.server.close(resolve));
      }
    }, 90_000);
  });
});
