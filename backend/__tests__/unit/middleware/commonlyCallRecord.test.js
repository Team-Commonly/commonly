/* eslint-disable import/no-unresolved, import/extensions -- TypeScript modules expose CJS exports. */
/**
 * TASK-513 slice 3: a `commonly_*` tool call, recorded on the server
 * (middleware/commonlyCallRecord.ts).
 *
 * Two halves. The route table is checked against the routers the server
 * really mounts: every row is a registered route, under a mount with no
 * parameters, because `req.baseUrl` holds the matched text, not the pattern,
 * and the middleware compares `req.baseUrl + req.route.path` with the row.
 * Then the middleware's own decisions, with the record writer mocked: what is
 * written, on which chain, and every case that writes nothing.
 */
const fs = require('fs');
const path = require('path');

jest.mock('../../../services/recordService', () => {
  const actual = jest.requireActual('../../../services/recordService');
  return { ...actual, emitRecord: jest.fn() };
});
jest.mock('../../../models/pg/Message', () => ({ __esModule: true, default: { findAuthor: jest.fn() } }));

const { emitRecord } = require('../../../services/recordService');
const PgMessage = require('../../../models/pg/Message').default;
const {
  commonlyCallRecord, matchToolRoute, TOOL_ROUTES,
} = require('../../../middleware/commonlyCallRecord');

const format = require('../../../vendor/seats/src/record/format');

const SERVER = fs.readFileSync(path.resolve(__dirname, '../../../server.ts'), 'utf8');

const POD = '64b0000000000000000000a1';
const OTHER_POD = '64b0000000000000000000a2';
const AGENT_ID = '6a920d43b08dee6c42a81c9e';
const OWNER_ID = '6a920d43b08dee6c42a81c9f';
const AGENT = { _id: AGENT_ID, isBot: true, botMetadata: { ownerUserId: OWNER_ID } };
// Only its shape is read here: auth itself runs later, in the route.
const AGENT_BEARER = 'Bearer cm_agent_test_token';
const MOUNTS = ['/api/agents/runtime', '/api/v1/tasks', '/api/messages', '/api/hand-backs', '/api/artifacts'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('the route table names routes the server really serves', () => {
  // The path prefix of a nested `router.use('/x', sub)`, as Express 4 compiles
  // it. A parameter in it comes back as `{}`.
  const layerPrefix = (layer) => {
    if (!layer.regexp || layer.regexp.fast_slash) return '';
    return layer.regexp.source
      .replace(/^\^/, '')
      .replace(/\\\/\?\(\?=\\\/\|\$\)$/i, '')
      .replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, '/{}')
      .replace(/\\\//g, '/');
  };
  const served = (mount, router) => {
    const routes = [];
    const walk = (stack, prefix) => stack.forEach((layer) => {
      if (layer.route) {
        Object.keys(layer.route.methods).filter((m) => layer.route.methods[m]).forEach((method) => {
          // A router's own root answers as `<mount>/`; the middleware drops that slash.
          const full = `${mount}${prefix}${layer.route.path}`.replace(/(.)\/$/, '$1');
          routes.push({ method: method.toUpperCase(), path: full, prefix });
        });
      } else if (layer.handle && Array.isArray(layer.handle.stack)) {
        walk(layer.handle.stack, `${prefix}${layerPrefix(layer)}`);
      }
    });
    walk(router.stack, '');
    return routes;
  };

  it('every row is a registered route, under a mount the server makes with no parameters in it', () => {
    const modules = {
      '/api/agents/runtime': '../../../routes/agentsRuntime',
      '/api/v1/tasks': '../../../routes/tasksApi',
      '/api/messages': '../../../routes/messages',
      '/api/hand-backs': '../../../routes/handBacks',
      '/api/artifacts': '../../../routes/artifacts',
    };
    const all = MOUNTS.flatMap((mount) => {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const mod = require(modules[mount]);
      return served(mount, mod.default && mod.default.stack ? mod.default : mod);
    });
    const missing = TOOL_ROUTES.filter((row) => !all.some((route) => (
      route.method === row.method && route.path === row.path && !route.prefix.includes('{}')
    )));
    expect(missing.map((row) => `${row.method} ${row.path}`)).toEqual([]);
    expect(TOOL_ROUTES.every((row) => MOUNTS.some((mount) => row.path.startsWith(`${mount}/`) || row.path === mount))).toBe(true);
  });

  it('the server mounts each of those routers at that base, and this middleware after the body parsers and before any route', () => {
    const literal = (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
    for (const mount of MOUNTS) expect(SERVER).toMatch(new RegExp(`app\\.use\\('${literal(mount)}',`));
    const mounted = SERVER.indexOf('app.use(commonlyCallRecord)');
    expect(mounted).toBeGreaterThan(SERVER.indexOf('app.use(refuseDollarKeys)'));
    expect(mounted).toBeLessThan(SERVER.indexOf("app.use('/api/auth', authRoutes)"));
    const firstRoute = MOUNTS.map((mount) => SERVER.indexOf(`app.use('${mount}',`)).sort((a, b) => a - b)[0];
    expect(mounted).toBeLessThan(firstRoute);
  });

  it('matches a request path to its row, and nothing else', () => {
    expect(matchToolRoute('GET', `/api/agents/runtime/pods/${POD}/messages`)).toMatchObject({
      route: { path: '/api/agents/runtime/pods/:podId/messages' }, params: { podId: POD },
    });
    expect(matchToolRoute('PATCH', `/api/v1/tasks/${POD}/TASK-1`).params).toEqual({ podId: POD, taskId: 'TASK-1' });
    expect(matchToolRoute('GET', `/api/agents/runtime/pods/${POD}/messages/extra`)).toBeNull();
    expect(matchToolRoute('PUT', `/api/agents/runtime/pods/${POD}/messages`)).toBeNull();
    expect(matchToolRoute('GET', '/api/agents/runtime/podsX/messages')).toBeNull();
  });
});

describe('what a call records', () => {
  const saved = process.env.RECORD_V1_PODS;
  beforeEach(() => {
    process.env.RECORD_V1_PODS = POD;
    emitRecord.mockClear();
    PgMessage.findAuthor.mockReset();
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.RECORD_V1_PODS;
    else process.env.RECORD_V1_PODS = saved;
  });

  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  const split = (pattern) => {
    const mount = MOUNTS.find((m) => pattern.startsWith(`${m}/`) || pattern === m);
    return { baseUrl: mount, routePath: pattern.slice(mount.length) || '/' };
  };

  // Runs the middleware, then "answers" as the named route would, then fires finish.
  const call = async ({
    method = 'GET', url, tool, pattern, status = 200, agentUser = AGENT, scope = [POD], body, query,
    answer, beforeFinish, authorization = AGENT_BEARER,
  }) => {
    const listeners = [];
    const req = {
      method,
      path: url,
      baseUrl: '',
      body,
      query: query || {},
      get: (name) => ({ 'x-commonly-tool': tool, authorization: authorization || undefined })[name.toLowerCase()],
      agentUser,
      agentInstallations: scope.map((podId) => ({ podId })),
      agentInstallation: { podId: scope[0] },
      agentAuthorizedPodIds: scope,
    };
    const res = { statusCode: status, on: (event, fn) => { if (event === 'finish') listeners.push(fn); } };
    await new Promise((resolve) => { commonlyCallRecord(req, res, resolve); });
    const answered = answer || split(pattern);
    req.baseUrl = answered.baseUrl;
    req.route = { path: answered.routePath };
    if (beforeFinish) beforeFinish(req);
    listeners.forEach((fn) => fn());
    await settle();
    await settle();
    return { listeners };
  };

  it('writes one tool.call line on the pod chain, the agent as actor, nothing from the request', async () => {
    await call({
      url: `/api/agents/runtime/pods/${POD}/messages`, tool: 'commonly_get_messages',
      pattern: '/api/agents/runtime/pods/:podId/messages', query: { limit: '20', podId: OTHER_POD },
    });
    expect(emitRecord).toHaveBeenCalledTimes(1);
    const [ref, key, lines] = emitRecord.mock.calls[0];
    expect(ref).toEqual({ podId: POD });
    const [, agentId, toolCallId] = key.split('/');
    expect(key.startsWith('commonly_call/')).toBe(true);
    expect(agentId).toBe(AGENT_ID);
    expect(toolCallId).toMatch(UUID);
    expect(lines).toEqual([{
      kind: 'tool.call',
      actor: { type: 'agent', id: AGENT_ID, owner: OWNER_ID },
      data: {
        toolCallId, title: 'commonly_get_messages', name: 'commonly_get_messages', surface: 'commonly', status: 'completed',
      },
    }]);
    // The vendored record-v1 format accepts the line as written.
    expect(format.normalizeData('tool.call', lines[0].data)).toEqual(lines[0].data);
    expect(format.validateActor(lines[0].actor)).toEqual(lines[0].actor);
  });

  it('a router root answers as its mount with a slash, and still matches its row', async () => {
    await call({ url: '/api/artifacts', tool: 'commonly_list_artifacts', pattern: '/api/artifacts', query: { podId: POD } });
    expect(emitRecord.mock.calls[0][0]).toEqual({ podId: POD });
    expect(emitRecord.mock.calls[0][2][0].data.title).toBe('commonly_list_artifacts');
  });

  it('a refused or failed call is recorded as failed', async () => {
    for (const status of [400, 403, 409, 500]) {
      // eslint-disable-next-line no-await-in-loop
      await call({
        method: 'POST', url: `/api/agents/runtime/pods/${POD}/messages`, tool: 'commonly_post_message',
        pattern: '/api/agents/runtime/pods/:podId/messages', status, body: { content: 'x' },
      });
    }
    expect(emitRecord.mock.calls.map((c) => c[2][0].data.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
  });

  it('a task route that succeeded goes on the task chain; one that failed stays on the pod chain', async () => {
    const task = { method: 'POST', url: `/api/v1/tasks/${POD}/TASK-7/claim`, tool: 'commonly_claim_task', pattern: '/api/v1/tasks/:podId/:taskId/claim' };
    await call(task);
    await call({ ...task, status: 404 });
    expect(emitRecord.mock.calls.map((c) => c[0])).toEqual([{ podId: POD, taskId: 'TASK-7' }, { podId: POD }]);
    // Creating a task names no task in its path, so it stays on the pod chain.
    await call({ method: 'POST', url: `/api/v1/tasks/${POD}`, tool: 'commonly_create_task', pattern: '/api/v1/tasks/:podId' });
    expect(emitRecord.mock.calls[2][0]).toEqual({ podId: POD });
  });

  it('a pod named in the body is read when the request arrives, not after the route rewrote it', async () => {
    await call({
      method: 'POST', url: '/api/agents/runtime/messages/12/claim', tool: 'commonly_claim_message',
      pattern: '/api/agents/runtime/messages/:messageId/claim', body: { podId: POD },
      beforeFinish: (req) => { req.body.podId = OTHER_POD; },
    });
    expect(emitRecord.mock.calls[0][0]).toEqual({ podId: POD });
  });

  it('a pod named by a message is looked up; a delete looks it up before the route runs', async () => {
    PgMessage.findAuthor.mockResolvedValue({ userId: AGENT_ID, podId: POD });
    await call({
      method: 'POST', url: '/api/messages/12/reactions', tool: 'commonly_react_to_message', pattern: '/api/messages/:messageId/reactions',
    });
    expect(PgMessage.findAuthor).toHaveBeenCalledWith('12');
    expect(emitRecord.mock.calls[0][0]).toEqual({ podId: POD });

    PgMessage.findAuthor.mockClear();
    let lookedUpBeforeRoute = false;
    PgMessage.findAuthor.mockImplementation(async () => { lookedUpBeforeRoute = true; return { userId: AGENT_ID, podId: POD }; });
    const listeners = [];
    const req = {
      method: 'DELETE',
      path: '/api/messages/12',
      baseUrl: '',
      query: {},
      get: (name) => ({ 'x-commonly-tool': 'commonly_delete_message', authorization: AGENT_BEARER })[name.toLowerCase()],
      agentUser: AGENT, agentInstallations: [{ podId: POD }], agentAuthorizedPodIds: [POD],
    };
    const res = { statusCode: 200, on: (event, fn) => listeners.push(fn) };
    await new Promise((resolve) => {
      commonlyCallRecord(req, res, () => { expect(lookedUpBeforeRoute).toBe(true); resolve(); });
    });
    // The route deletes the row; a lookup now would find nothing.
    PgMessage.findAuthor.mockResolvedValue(null);
    req.baseUrl = '/api/messages';
    req.route = { path: '/:id' };
    listeners.forEach((fn) => fn());
    await settle();
    expect(emitRecord.mock.calls[1][0]).toEqual({ podId: POD });
    expect(emitRecord.mock.calls[1][2][0].data.title).toBe('commonly_delete_message');
  });

  it('without an agent token, a delete runs no lookup: the header alone never reaches the database', async () => {
    for (const authorization of [null, 'Bearer not-an-agent-token']) {
      // eslint-disable-next-line no-await-in-loop
      const { listeners } = await call({
        method: 'DELETE', url: '/api/messages/12', tool: 'commonly_delete_message', pattern: '/api/messages/:id', authorization,
      });
      expect(listeners).toHaveLength(0);
    }
    expect(PgMessage.findAuthor).not.toHaveBeenCalled();
    expect(emitRecord).not.toHaveBeenCalled();
  });

  it('a failed lookup lets the request through and records nothing', async () => {
    PgMessage.findAuthor.mockRejectedValue(new Error('pg down'));
    const { listeners } = await call({
      method: 'DELETE', url: '/api/messages/12', tool: 'commonly_delete_message', pattern: '/api/messages/:id',
    });
    expect(listeners).toHaveLength(1);
    expect(emitRecord).not.toHaveBeenCalled();
  });

  describe('writes nothing', () => {
    const base = {
      url: `/api/agents/runtime/pods/${POD}/messages`, tool: 'commonly_get_messages', pattern: '/api/agents/runtime/pods/:podId/messages',
    };

    it.each([
      ['with the record off', () => { delete process.env.RECORD_V1_PODS; }, {}],
      ['without the header', null, { tool: undefined }],
      ['for a name that is not a commonly tool', null, { tool: 'Commonly_get_messages' }],
      ['for a tool the row does not list', null, { tool: 'commonly_post_message' }],
      ['for a tool on a route with no pod', null, {
        url: '/api/agents/runtime/memory', tool: 'commonly_read_agent_memory', pattern: '/api/agents/runtime/memory',
      }],
      ['for a path no row names', null, { url: `/api/agents/runtime/pods/${POD}/members`, pattern: '/api/agents/runtime/pods/:podId/members' }],
      ['without an agent token', null, { authorization: null }],
      ['for a person\'s token', null, { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' }],
    ])('%s, and adds no listener', async (_label, setup, over) => {
      if (setup) setup();
      const { listeners } = await call({ ...base, ...over });
      expect(listeners).toHaveLength(0);
      expect(emitRecord).not.toHaveBeenCalled();
    });

    it.each([
      ['when another route answered', { answer: { baseUrl: '/api/agents/runtime', routePath: '/pods/:podId/:anything' } }],
      ['when no route answered (a 404 or an error handler)', { answer: { baseUrl: '', routePath: undefined } }],
      ['for a person, not an agent', { agentUser: null }],
      ['for an agent whose token does not reach the pod', { scope: [OTHER_POD] }],
      ['for a pod the record is not on for', { url: `/api/agents/runtime/pods/${OTHER_POD}/messages`, scope: [OTHER_POD] }],
    ])('%s', async (_label, over) => {
      await call({ ...base, ...over });
      expect(emitRecord).not.toHaveBeenCalled();
    });
  });
});
