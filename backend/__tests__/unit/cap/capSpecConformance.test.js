/**
 * The published CAP spec (docs/openapi/cap-kernel.yaml) must describe the
 * live runtime routes. Three checks, each failing with the missing pair:
 *
 * 1. Every path + method in the spec is registered on the runtime router
 *    (introspected from the Express router stack, mounted at
 *    /api/agents/runtime as server.ts mounts it).
 * 2. Every CAP route ADR-004 and its 2026-11-08 amendment name, plus the
 *    companion routes the spec documents, is in the spec.
 * 3. The post-message request fields the spec documents are exactly the body
 *    fields the handler reads. The handler is a closure, so this check reads
 *    its source text in routes/agentsRuntime.ts: the one router.post call,
 *    comments stripped.
 *
 * The spec's base path is also checked against where server.ts mounts the
 * router.
 *
 * The extensions block (1.2.0) is checked too: the event types the backend
 * enqueues are exactly the ones the spec lists, in core or one extension; the
 * ack outcomes are the ones the event service records, with `no_action` named
 * as the decline; and the token-issuance routes the spec describes are
 * registered where it says, outside the CAP base path.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const SPEC_PATH = path.resolve(__dirname, '../../../../docs/openapi/cap-kernel.yaml');
const ROUTES_PATH = path.resolve(__dirname, '../../../routes/agentsRuntime.ts');
const SERVER_PATH = path.resolve(__dirname, '../../../server.ts');
const MOUNT = '/api/agents/runtime';
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head'];

// ADR-004 (four verbs, six routes) plus the amendment's context read: the
// minimum surface. A spec that drops one of these is not the CAP spec.
const ADR_MINIMUM = [
  'GET /events',
  'POST /events/{}/ack',
  'POST /pods/{}/messages',
  'GET /pods/{}/context',
  'GET /memory',
  'PUT /memory',
  'POST /memory/sync',
];
// Companion routes a conforming driver needs beside the minimum: the
// amendment's catch-up, the paged read, and the delivery lease pair.
const COMPANIONS = [
  'POST /pods/{}/catch-up',
  'GET /pods/{}/messages',
  'POST /events/renew',
  'POST /events/release',
];

// `/pods/{podId}/x` and `/pods/:podId/x` both normalize to `/pods/{}/x`.
const normalize = (p) => p.replace(/\{[^}]+\}/g, '{}').replace(/:[A-Za-z0-9_]+/g, '{}');

const listOps = (ops) => ops.map((op) => op.replace(' ', ` ${MOUNT}`)).join('\n  ');

const loadSpec = () => yaml.load(fs.readFileSync(SPEC_PATH, 'utf8'));

const specOperations = (spec) => {
  const ops = new Set();
  Object.entries(spec.paths || {}).forEach(([fullPath, item]) => {
    if (!fullPath.startsWith(MOUNT)) {
      throw new Error(`spec path ${fullPath} is outside ${MOUNT}`);
    }
    HTTP_METHODS.forEach((method) => {
      if (item[method]) ops.add(`${method.toUpperCase()} ${normalize(fullPath.slice(MOUNT.length))}`);
    });
  });
  return ops;
};

// The path prefix of a `router.use('/x/:id', sub)` layer, recovered from the
// regexp Express 4 compiles for it. A root mount (`router.use(sub)`) is ''.
const layerPrefix = (layer) => {
  if (!layer.regexp || layer.regexp.fast_slash) return '';
  const prefix = layer.regexp.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '')
    .replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, '/{}')
    .replace(/\\\//g, '/');
  if (/[\\()[\]?*+^$]/.test(prefix)) {
    throw new Error(`cannot read the mount prefix of a nested router: /${layer.regexp.source}/`);
  }
  return prefix;
};

// Walk the router stack, descending into nested routers and carrying each
// mount's prefix (agentHooks mounts at the root today).
const routerOperations = (router) => {
  const ops = new Set();
  const walk = (stack, prefix) => {
    stack.forEach((layer) => {
      if (layer.route) {
        Object.keys(layer.route.methods).forEach((method) => {
          if (layer.route.methods[method]) {
            ops.add(`${method.toUpperCase()} ${normalize(`${prefix}${layer.route.path}`)}`);
          }
        });
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, `${prefix}${layerPrefix(layer)}`);
      }
    });
  };
  walk(router.stack, '');
  return ops;
};

// Removes `//` and `/* */` comments, leaving strings and template literals
// intact (a URL in a string is not a comment).
const stripComments = (src) => {
  let out = '';
  let i = 0;
  const templateDepth = []; // brace depth at each `${` inside a template
  let braces = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') j += 1;
        else if (c === '`' && src[j] === '$' && src[j + 1] === '{') break;
        j += 1;
      }
      if (c === '`' && src[j] === '$') {
        templateDepth.push(braces);
        out += src.slice(i, j + 2);
        i = j + 2;
      } else {
        out += src.slice(i, j + 1);
        i = j + 1;
      }
    } else if (c === '}' && templateDepth.length && templateDepth[templateDepth.length - 1] === braces) {
      // Back inside a template literal: copy through to its end or next `${`.
      templateDepth.pop();
      let j = i + 1;
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\') j += 1;
        else if (src[j] === '$' && src[j + 1] === '{') break;
        j += 1;
      }
      if (src[j] === '$') {
        templateDepth.push(braces);
        out += src.slice(i, j + 2);
        i = j + 2;
      } else {
        out += src.slice(i, j + 1);
        i = j + 1;
      }
    } else {
      if (c === '{') braces += 1;
      if (c === '}') braces -= 1;
      out += c;
      i += 1;
    }
  }
  return out;
};

// The full `router.<method>('<route>', ...)` call, comments stripped: from
// its opening parenthesis to the matching close. Strings carry no parens
// that matter here, but they are skipped anyway.
const handlerSource = (method, route) => {
  const src = stripComments(fs.readFileSync(ROUTES_PATH, 'utf8'));
  const head = `router.${method}('${route}'`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`handler ${head}) not found in ${ROUTES_PATH}`);
  if (src.indexOf(head, start + 1) >= 0) throw new Error(`${head}) is registered twice in ${ROUTES_PATH}`);
  let depth = 0;
  for (let i = start + `router.${method}`.length; i < src.length; i += 1) {
    const c = src[i];
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      i = j;
    } else if (c === '(') {
      depth += 1;
    } else if (c === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`could not find the end of ${head}) in ${ROUTES_PATH}`);
};

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Where server.ts mounts a router (the runtime router unless told otherwise).
// Comments are stripped first, so a commented-out registration cannot stand in
// for a live one.
const mountPathIn = (source, modulePath = './routes/agentsRuntime') => {
  const server = stripComments(source);
  const req = server.match(new RegExp(`const\\s+(\\w+)\\s*=\\s*require\\(['"]${escapeRegExp(modulePath)}['"]\\)`));
  if (!req) throw new Error(`server.ts does not require ${modulePath} (${SERVER_PATH})`);
  const mounts = [...server.matchAll(new RegExp(`app\\.use\\(\\s*['"]([^'"]+)['"]\\s*,\\s*${req[1]}\\s*\\)`, 'g'))];
  if (mounts.length !== 1) {
    throw new Error(`expected one app.use(<path>, ${req[1]}) in server.ts, found ${mounts.length}`);
  }
  return mounts[0][1];
};
const serverMountPath = () => mountPathIn(fs.readFileSync(SERVER_PATH, 'utf8'));

// Body fields a handler reads: `req.body?.x`, `req.body.x`, and names
// destructured from `req.body` (`const { a, b: c } = req.body || {}`).
const bodyFieldsRead = (source) => {
  const fields = new Set();
  for (const m of source.matchAll(/req\.body\??\.([A-Za-z_$][\w$]*)/g)) fields.add(m[1]);
  for (const m of source.matchAll(/const\s*\{([^}]*)\}\s*=\s*req\.body\b/g)) {
    m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((entry) => {
      fields.add(entry.split(':')[0].trim());
    });
  }
  return fields;
};

describe('CAP spec conformance (docs/openapi/cap-kernel.yaml)', () => {
  let spec;
  let specOps;
  let liveOps;

  beforeAll(() => {
    spec = loadSpec();
    specOps = specOperations(spec);
    // eslint-disable-next-line global-require
    const router = require('../../../routes/agentsRuntime');
    liveOps = routerOperations(router);
  });

  it('parses as OpenAPI 3.1 in the v1 line, stable within v1', () => {
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(String(spec.info.version)).toMatch(/^1\./);
    expect(spec.info.description).toMatch(/stable within v1/i);
  });

  it('documents the skillMode a context read uses when it names none', () => {
    // eslint-disable-next-line global-require
    const { DEFAULT_SKILL_MODE, SKILL_MODES } = require('../../../services/podContextService');
    const param = spec.paths[`${MOUNT}/pods/{podId}/context`].get.parameters.find((p) => p.name === 'skillMode');
    expect(param.schema.default).toBe(DEFAULT_SKILL_MODE);
    expect(param.schema.enum).toEqual(SKILL_MODES);
    expect(DEFAULT_SKILL_MODE).toBe('none');
  });

  it('describes the token as an opaque cm_agent_ token, not a JWT', () => {
    const scheme = spec.components.securitySchemes.agentRuntimeToken;
    expect(scheme).toMatchObject({ type: 'http', scheme: 'bearer' });
    expect(scheme.bearerFormat).not.toBe('JWT');
    expect(scheme.description).toMatch(/cm_agent_/);
  });

  it('finds the runtime router', () => {
    expect(liveOps.size).toBeGreaterThan(10);
  });

  it('uses the base path server.ts mounts the runtime router at', () => {
    const mounted = serverMountPath();
    if (mounted !== MOUNT) {
      throw new Error(`server.ts mounts the runtime router at ${mounted}; the spec's paths assume ${MOUNT}`);
    }
  });

  it('reads only an active mount registration', () => {
    const required = "const runtime = require('./routes/agentsRuntime');\n";
    expect(mountPathIn(`${required}app.use('/api/agents/runtime', runtime);\n`)).toBe(MOUNT);
    expect(() => mountPathIn(`${required}// app.use('/api/agents/runtime', runtime);\n`)).toThrow(/found 0/);
    expect(() => mountPathIn(`${required}/* app.use('/api/agents/runtime', runtime); */\n`)).toThrow(/found 0/);
  });

  it('reads nested router mount prefixes', () => {
    // eslint-disable-next-line global-require
    const express = require('express');
    const outer = express.Router();
    const inner = express.Router();
    inner.post('/hooks', (req, res) => res.end());
    outer.use('/pods/:podId', inner);
    outer.use(inner);
    expect([...routerOperations(outer)].sort()).toEqual(['POST /hooks', 'POST /pods/{}/hooks']);
  });

  it('ignores comments when reading handler body fields', () => {
    const src = "router.post('/x', (req) => { // req.body.a\n"
      + " /* req.body.b */ const u = 'http://h'; return req.body.c; });";
    expect([...bodyFieldsRead(stripComments(src))]).toEqual(['c']);
  });

  it('has no spec operation the router lacks', () => {
    const missing = [...specOps].filter((op) => !liveOps.has(op));
    if (missing.length) {
      throw new Error(
        `spec documents routes the runtime router does not register:\n  ${listOps(missing)}`,
      );
    }
  });

  it('documents every route ADR-004 and its amendment name, and the companions', () => {
    const missing = [...ADR_MINIMUM, ...COMPANIONS].filter((op) => !specOps.has(op));
    if (missing.length) {
      throw new Error(`CAP routes missing from the spec:\n  ${listOps(missing)}`);
    }
    // The required list is itself checked against the router, so a renamed
    // route cannot leave both lists agreeing on something that no longer exists.
    const notLive = [...ADR_MINIMUM, ...COMPANIONS].filter((op) => !liveOps.has(op));
    expect(notLive).toEqual([]);
  });

  it('documents exactly the body fields the post-message handler reads', () => {
    const documented = new Set(Object.keys(
      spec.components.schemas.PostMessageRequest.properties,
    ));
    const handler = handlerSource('post', '/pods/:podId/messages');
    // The slice is the one call: it ends where the handler does.
    expect(handler).toMatch(/Failed to post message/);
    expect(handler).not.toMatch(/\n\s*router\./);
    expect(handler.endsWith(')')).toBe(true);
    const read = bodyFieldsRead(handler);
    const undocumented = [...read].filter((f) => !documented.has(f));
    const unread = [...documented].filter((f) => !read.has(f));
    if (undocumented.length || unread.length) {
      throw new Error(
        `POST ${MOUNT}/pods/{podId}/messages body drift:\n`
        + `  read by the handler, not in the spec: ${undocumented.join(', ') || '(none)'}\n`
        + `  in the spec, not read by the handler: ${unread.join(', ') || '(none)'}`,
      );
    }
    // The renamed fields stay renamed.
    expect(read.has('replyToMessageId')).toBe(true);
    expect(read.has('threadRootId')).toBe(true);
  });

  it('documents the ack as 200 { success: true }, not 204', () => {
    const { responses } = spec.paths[`${MOUNT}/events/{eventId}/ack`].post;
    expect(responses['204']).toBeUndefined();
    expect(responses['200']).toBeDefined();
    expect(handlerSource('post', '/events/:id/ack')).toMatch(/res\.json\(\{ success: true \}\)/);
  });
});

// ---------------------------------------------------------------------------
// Extensions (1.2.0): event types, the decline, token issuance.
// ---------------------------------------------------------------------------

const BACKEND = path.resolve(__dirname, '../../..');
const EVENT_SERVICE_PATH = path.join(BACKEND, 'services/agentEventService.ts');
// Directories the scan skips: dependencies, tests and build output.
const SKIP_DIRS = new Set(['node_modules', '__tests__', '__mocks__', 'coverage', 'dist', 'build']);
// The calls that hand an event to the queue: the event service itself, and
// enqueueOnce and agentMentionService's deliverAddressed, which enqueue the event
// they are given.
const ENQUEUE_CALL = /\b(?:AgentEventService\.enqueue|enqueueOnce|deliverAddressed)\(/g;
// Enqueue sites whose type is neither a literal nor a local constant holding
// literals. Each says why it adds no type of its own. Each entry must match
// exactly one site, so the list cannot go stale and a second site with the
// same expression is not covered silently.
const OPAQUE_TYPE_SITES = {
  'routes/dev.ts type': 'a development route: the caller names the type',
  'services/runRequestService.ts row.heldEvent.type':
    'replays an addressed event held for its owner\'s approval; it was held by deliverAddressed, '
    + 'whose callers are read here',
  'services/agentMentionService.ts event.type': 'deliverAddressed enqueueing what it was given; its callers are read here',
  'services/owedWakeOnce.ts given': 'enqueueOnce enqueueing what it was given; its callers are read here',
};

const sourceFiles = () => {
  const files = [];
  const walk = (dir) => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full);
      } else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        files.push(full);
      }
    });
  };
  walk(BACKEND);
  return files;
};

const QUOTES = new Set(['\'', '"', '`']);
const skipString = (src, i) => {
  let j = i + 1;
  while (j < src.length && src[j] !== src[i]) j += src[j] === '\\' ? 2 : 1;
  return j;
};

// The index of the bracket that closes the one at `open`.
const closingBracket = (src, open) => {
  const closers = { '(': ')', '{': '}', '[': ']' };
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (QUOTES.has(c)) i = skipString(src, i);
    else if (closers[c]) depth += 1;
    else if (c === ')' || c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

// An object literal's body split at its top-level commas.
const topLevelEntries = (body) => {
  const entries = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (QUOTES.has(c)) i = skipString(body, i);
    else if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') depth -= 1;
    else if (c === ',' && depth === 0) {
      entries.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  entries.push(body.slice(start).trim());
  return entries.filter(Boolean);
};

const TYPE_LITERAL = /^(['"])([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*)\1$/;

// A top-level ternary's two results, or null. Skips strings, brackets, `?.`
// and `??`; a ternary nested in the first result is counted past.
const ternaryResults = (expr) => {
  let depth = 0;
  let question = -1;
  let nested = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
    if (QUOTES.has(c)) i = skipString(expr, i);
    else if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') depth -= 1;
    else if (depth === 0 && c === '?') {
      if (expr[i + 1] === '?') i += 1;
      else if (expr[i + 1] !== '.') {
        if (question < 0) question = i;
        else nested += 1;
      }
    } else if (depth === 0 && c === ':' && question >= 0) {
      if (nested === 0) return [expr.slice(question + 1, i), expr.slice(i + 1)];
      nested -= 1;
    }
  }
  return null;
};

// The event types an expression can take, or null unless all of it is read:
// a literal, a ternary whose results are each read (its condition can be
// anything), or one of those in parentheses. Anything else, such as a call, a
// variable in a result or `a ?? 'b'`, is unreadable, so a partial read can't
// pass for a whole one.
const resultTypes = (raw) => {
  const expr = raw.trim();
  if (expr.startsWith('(') && closingBracket(expr, 0) === expr.length - 1) {
    return resultTypes(expr.slice(1, -1));
  }
  const literal = expr.match(TYPE_LITERAL);
  if (literal) return [literal[2]];
  const results = ternaryResults(expr);
  if (!results) return null;
  const [whenTrue, whenFalse] = results.map(resultTypes);
  return whenTrue && whenFalse ? [...whenTrue, ...whenFalse] : null;
};

// The types a `type:` expression at `at` in `src` can take, or null when it
// can't be read: the expression itself, or a local constant whose nearest
// declaration before the call reads in full. That declaration is taken
// whatever its scope; a name reused across scopes in one file would need an
// OPAQUE_TYPE_SITES entry.
const typesOf = (src, rawExpr, at) => {
  const expr = rawExpr.trim();
  const direct = resultTypes(expr);
  if (direct) return direct;
  if (!/^[A-Za-z_$][\w$]*$/.test(expr)) return null;
  const decls = [...src.slice(0, at).matchAll(
    new RegExp(`\\b(?:const|let)\\s+${escapeRegExp(expr)}\\b[^=;]*=([^;]+);`, 'g'),
  )];
  return decls.length ? resultTypes(decls[decls.length - 1][1]) : null;
};

// Every enqueue site in the backend: { site, types } where types is null for
// an opaque site.
const enqueueSites = () => {
  const sites = [];
  sourceFiles().forEach((file) => {
    const rel = path.relative(BACKEND, file).split(path.sep).join('/');
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    for (const m of src.matchAll(ENQUEUE_CALL)) {
      const open = m.index + m[0].length - 1;
      const close = closingBracket(src, open);
      if (close < 0) throw new Error(`unbalanced call at ${rel}:${src.slice(0, open).split('\n').length}`);
      const arg = src.slice(open + 1, close).trim();
      const line = src.slice(0, open).split('\n').length;
      let expr = arg;
      if (arg.startsWith('{')) {
        const entry = topLevelEntries(arg.slice(1, closingBracket(arg, 0)))
          .find((e) => /^type\b\s*(:|$)/.test(e));
        if (!entry) throw new Error(`enqueue at ${rel}:${line} names no type`);
        expr = entry.includes(':') ? entry.slice(entry.indexOf(':') + 1).trim() : 'type';
      }
      sites.push({
        where: `${rel}:${line}`, key: `${rel} ${expr}`, types: typesOf(src, expr, m.index),
      });
    }
  });
  return sites;
};

describe('CAP spec extensions (cap-kernel.yaml 1.2.0)', () => {
  let spec;
  let sites;
  let core;
  let extensions;

  beforeAll(() => {
    spec = loadSpec();
    sites = enqueueSites();
    core = Object.keys(spec['x-cap-event-types'].core);
    extensions = spec['x-cap-event-types'].extensions;
  });

  it('reads the enqueue sites it expects', () => {
    expect(sites.length).toBeGreaterThan(20);
    const opaque = sites.filter((s) => s.types === null);
    const unexplained = opaque.filter((s) => !OPAQUE_TYPE_SITES[s.key]);
    if (unexplained.length) {
      throw new Error(
        'enqueue sites whose event type the test cannot read; make the type a literal or a local '
        + `constant, or explain the site in OPAQUE_TYPE_SITES:\n  ${
          unexplained.map((s) => `${s.where} (${s.key})`).join('\n  ')}`,
      );
    }
    const notOne = Object.keys(OPAQUE_TYPE_SITES)
      .map((key) => [key, opaque.filter((s) => s.key === key).length])
      .filter(([, count]) => count !== 1);
    expect(notOne).toEqual([]);
  });

  it('reads a type only when it reads the whole expression', () => {
    const src = "const kind = flag ? 'a.b' : 'c';\n";
    expect(typesOf(src, 'kind', src.length)).toEqual(['a.b', 'c']);
    expect(typesOf('', "x === 'discord' ? 'discord.summary' : 'integration.summary'", 0))
      .toEqual(['discord.summary', 'integration.summary']);
    expect(typesOf('', "'discord' == x ? 'a.b' : ('c' )", 0)).toEqual(['a.b', 'c']);
    expect(typesOf('', "a ? 'x' : b ? 'y' : 'z'", 0)).toEqual(['x', 'y', 'z']);
    expect(typesOf('', "a ? b ? 'x' : 'y' : 'z'", 0)).toEqual(['x', 'y', 'z']);
    expect(typesOf('', "a?.b ? 'x' : 'y'", 0)).toEqual(['x', 'y']);
    expect(typesOf('', "flag ? 'chat.mention' : other", 0)).toBeNull();
    expect(typesOf('', "pick('foo')", 0)).toBeNull();
    expect(typesOf('', "a ?? 'x'", 0)).toBeNull();
    expect(typesOf('', 'row.held.type', 0)).toBeNull();
    expect(topLevelEntries("a, type: f(1, 2), b: { type: 'x' }")).toEqual(['a', 'type: f(1, 2)', "b: { type: 'x' }"]);
  });

  it('lists every event type the backend enqueues, in core or one extension', () => {
    const listed = new Set([...core, ...Object.values(extensions).flatMap((ns) => Object.keys(ns))]);
    const unlisted = sites.flatMap((s) => (s.types || [])
      .filter((type) => !listed.has(type)).map((type) => `${type} (${s.where})`));
    if (unlisted.length) {
      throw new Error(
        'event types the backend enqueues that x-cap-event-types does not list (a product type goes '
        + `under its extension, never core):\n  ${unlisted.join('\n  ')}`,
      );
    }
  });

  it('lists no event type the backend never enqueues', () => {
    const sent = new Set(sites.flatMap((s) => s.types || []));
    const listed = [...core, ...Object.values(extensions).flatMap((ns) => Object.keys(ns))];
    expect(listed.filter((type) => !sent.has(type))).toEqual([]);
  });

  it('keeps core and each extension apart, every type described', () => {
    // Core is exactly ADR-004's four (2026-12-07 amendment): a product type
    // moved into core would pass the set checks below, so name them.
    expect([...core].sort()).toEqual(['chat.mention', 'heartbeat', 'message.posted', 'thread.mention']);
    const names = Object.keys(extensions);
    expect(names.length).toBeGreaterThan(0);
    const seen = new Set(core);
    names.forEach((ns) => {
      expect(ns).toMatch(/^[a-z][a-z0-9-]*$/);
      Object.keys(extensions[ns]).forEach((type) => {
        expect(seen.has(type)).toBe(false);
        seen.add(type);
      });
    });
    const all = [spec['x-cap-event-types'].core, ...Object.values(extensions)];
    all.forEach((group) => Object.values(group).forEach((text) => {
      expect(typeof text).toBe('string');
      expect(text.trim().length).toBeGreaterThan(0);
    }));
  });

  it('documents exactly the ack outcomes the event service records', () => {
    const outcome = spec.components.schemas.AckResult.properties.outcome;
    const src = stripComments(fs.readFileSync(EVENT_SERVICE_PATH, 'utf8'));
    const m = src.match(/const allowedOutcomes = new Set\(\[([^\]]*)\]\)/);
    if (!m) throw new Error(`allowedOutcomes not found in ${EVENT_SERVICE_PATH}`);
    const recorded = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    expect([...outcome.enum].sort()).toEqual([...recorded].sort());
    // An unknown outcome is recorded as acknowledged, as the spec says.
    expect(src).toMatch(/allowedOutcomes\.has\(rawOutcome\) \? rawOutcome : 'acknowledged'/);
    expect(outcome.description).toMatch(/recorded as\s+`acknowledged`/);
  });

  it('names no_action as the explicit decline, next to the sentinel', () => {
    const outcome = spec.components.schemas.AckResult.properties.outcome;
    expect(outcome['x-cap-decline']).toBe('no_action');
    expect(outcome.enum).toContain('no_action');
    expect(outcome.description).toMatch(/`no_action`: [^\n]*explicit decline/);
    const post = spec.paths[`${MOUNT}/pods/{podId}/messages`].post.description;
    expect(post).toMatch(/NO_REPLY/);
    expect(post).toMatch(/outcome `no_action`/);
    expect(spec.info.description).toMatch(/\*\*Declining\.\*\*[^]*`no_action`[^]*`NO_REPLY`/);
    // The server reads it as a decline, not a failure or a silent success.
    // eslint-disable-next-line global-require
    const { eventOutcome } = require('../../../services/agentHealthService');
    expect(eventOutcome('acked', 'no_action')).toBe('declined');
  });

  it('describes token issuance as an extension, on routes registered outside the CAP base path', () => {
    const issuance = spec['x-cap-token-issuance'];
    expect(issuance.description).toMatch(/Not part of CAP/);
    expect(spec.info.description).toMatch(/x-cap-token-issuance/);
    const server = fs.readFileSync(SERVER_PATH, 'utf8');
    const live = new Map();
    const liveUnder = (modulePath) => {
      if (!live.has(modulePath)) {
        const mount = mountPathIn(server, modulePath);
        // eslint-disable-next-line global-require, import/no-dynamic-require
        const router = require(path.join(BACKEND, modulePath));
        live.set(modulePath, { mount, ops: routerOperations(router) });
      }
      return live.get(modulePath);
    };
    const modules = { '/api/registry/': './routes/registry', '/api/auth/': './routes/auth' };
    // Both public flows must stay listed: the installed-agent mint and list,
    // and the command-line device login. Other mint paths stay unlisted on
    // purpose (the description names them).
    const listed = issuance.routes.map(({ method, path: p }) => `${method.toUpperCase()} ${p}`);
    expect(listed).toEqual(expect.arrayContaining([
      'POST /api/registry/pods/{podId}/agents/{name}/runtime-tokens',
      'GET /api/registry/pods/{podId}/agents/{name}/runtime-tokens',
      'POST /api/auth/device/start',
      'POST /api/auth/device/poll',
    ]));
    issuance.routes.forEach(({ method, path: routePath }) => {
      expect(routePath.startsWith(MOUNT)).toBe(false);
      const prefix = Object.keys(modules).find((p) => routePath.startsWith(p));
      if (!prefix) throw new Error(`no router known for ${routePath}; add it to the test's module map`);
      const { mount, ops } = liveUnder(modules[prefix]);
      expect(`${mount}/`).toBe(prefix);
      const op = `${method.toUpperCase()} ${normalize(routePath.slice(mount.length))}`;
      if (!ops.has(op)) throw new Error(`token issuance route not registered: ${method} ${routePath}`);
    });
  });
});
