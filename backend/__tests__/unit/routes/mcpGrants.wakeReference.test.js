// F756: a seat's broker call names the person it acts for only from the wake
// reference its runtime sent: the X-Commonly-Wake header on the push and gh
// routes, `params._meta['commonly/wake']` on an MCP tool call. A body or
// argument field never sets it, and a reference that doesn't verify (the
// service answers null) leaves the call as it was. A turn's spawn credential
// carries its own wake, and that one wins over anything presented.
const express = require('express');
const request = require('supertest');

const mockCallTool = jest.fn();
const mockListToolsForGrant = jest.fn();
const mockReserveBudgetLineage = jest.fn();
const mockAskerForGrantCall = jest.fn();
const AGENT_ID = '507f1f77bcf86cd799439011';
const SAM = '507f1f77bcf86cd799439022';
const WAKE = '507f1f77bcf86cd799439033:delivery-nonce';
const TURN_WAKE = '507f1f77bcf86cd799439044:turn-nonce';
let mockCredential = null;

jest.mock('../../../middleware/agentRuntimeAuth', () => (req, _res, next) => {
  req.agentUser = { _id: AGENT_ID, username: 'kai', botMetadata: { agentName: 'kai', instanceId: 'default' } };
  req.agentInstallation = { agentName: 'kai', instanceId: 'default' };
  req.agentTokenHash = 'a'.repeat(64);
  req.agentCredential = mockCredential;
  next();
});
jest.mock('../../../services/toolBrokerService', () => ({
  listToolsForGrant: mockListToolsForGrant,
  callTool: mockCallTool,
}));
jest.mock('../../../models/ToolCall', () => ({ reserveBudgetLineage: mockReserveBudgetLineage }));
jest.mock('../../../services/wakeReferenceService', () => ({
  ...jest.requireActual('../../../services/wakeReferenceService'),
  askerForGrantCall: (...args) => mockAskerForGrantCall(...args),
}));

// eslint-disable-next-line import/no-unresolved, import/extensions
const router = require('../../../routes/mcpGrants');

const app = express();
app.use('/api/mcp/grants/:grantId/push', express.json({ limit: '9mb' }));
app.use(express.json());
app.use('/api/mcp/grants', router);

const identity = { grantId: 'grant-1', agentUserId: AGENT_ID, agentName: 'kai', instanceId: 'default' };
const PUSH_TOOL = ['git', 'hub.push_branch'].join('');
const VIEW_TOOL = ['git', 'hub.get_pull_request'].join('');
const push = { ref: `refs/heads/seat/${AGENT_ID}/work`, baseOid: 'a'.repeat(40), newOid: 'b'.repeat(40), bundle: 'YQ==' };

const mcpCall = (params) => request(app)
  .post('/api/mcp/grants/grant-1')
  .set('Accept', 'application/json, text/event-stream')
  .send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params });

beforeEach(() => {
  jest.clearAllMocks();
  mockCredential = null;
  mockReserveBudgetLineage.mockResolvedValue(true);
  mockListToolsForGrant.mockResolvedValue([{ name: PUSH_TOOL }, { name: VIEW_TOOL }]);
  mockCallTool.mockResolvedValue({ callId: 'call-1', outcome: 'ok', result: {} });
  mockAskerForGrantCall.mockImplementation(async (raw) => (raw === WAKE ? SAM : null));
});

describe('a seat broker call names who asked only from its wake reference (F756)', () => {
  it('the push route reads the header and hands the verified person to the broker', async () => {
    const response = await request(app).post('/api/mcp/grants/grant-1/push').set('X-Commonly-Wake', WAKE).send(push);
    expect(response.status).toBe(200);
    expect(mockAskerForGrantCall).toHaveBeenCalledWith(WAKE, identity);
    expect(mockCallTool).toHaveBeenCalledWith(expect.objectContaining({ tool: PUSH_TOOL, onBehalfOfUserId: SAM }));
  });

  it('the push body can\'t name anyone: an extra key is refused before the broker', async () => {
    const response = await request(app).post('/api/mcp/grants/grant-1/push').send({ ...push, onBehalfOfUserId: SAM });
    expect(response.status).toBe(400);
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  it('the gh route reads the header; an argument named onBehalfOfUserId stays an argument', async () => {
    await request(app).post('/api/mcp/grants/grant-1/cli').set('X-Commonly-Wake', WAKE)
      .send({ operation: 'pr.view', args: { pullNumber: 12 } });
    expect(mockCallTool).toHaveBeenLastCalledWith(expect.objectContaining({ tool: VIEW_TOOL, onBehalfOfUserId: SAM }));

    await request(app).post('/api/mcp/grants/grant-1/cli')
      .send({ operation: 'pr.view', args: { pullNumber: 12, onBehalfOfUserId: SAM } });
    expect(mockAskerForGrantCall).toHaveBeenLastCalledWith(null, identity);
    const [call] = mockCallTool.mock.calls[1];
    expect(call).not.toHaveProperty('onBehalfOfUserId');
    expect(call.args).toEqual({ pullNumber: 12, onBehalfOfUserId: SAM });
  });

  it('an MCP tool call reads _meta, never its arguments', async () => {
    const meta = await mcpCall({ name: VIEW_TOOL, arguments: { pullNumber: 12 }, _meta: { 'commonly/wake': WAKE } });
    expect(meta.status).toBe(200);
    expect(mockAskerForGrantCall).toHaveBeenLastCalledWith(WAKE, identity);
    expect(mockCallTool).toHaveBeenLastCalledWith(expect.objectContaining({
      tool: VIEW_TOOL, args: { pullNumber: 12 }, onBehalfOfUserId: SAM,
    }));

    await mcpCall({ name: VIEW_TOOL, arguments: { pullNumber: 12, 'commonly/wake': WAKE, onBehalfOfUserId: SAM } });
    expect(mockAskerForGrantCall).toHaveBeenLastCalledWith(null, identity);
    const [call] = mockCallTool.mock.calls[1];
    expect(call).not.toHaveProperty('onBehalfOfUserId');
  });

  it('a turn\'s spawn credential names its own wake on every route, with nothing presented', async () => {
    mockCredential = { scopes: ['spawn'], turnWake: TURN_WAKE };
    await request(app).post('/api/mcp/grants/grant-1/push').send(push);
    await request(app).post('/api/mcp/grants/grant-1/cli').send({ operation: 'pr.view', args: { pullNumber: 12 } });
    await mcpCall({ name: VIEW_TOOL, arguments: { pullNumber: 12 } });
    expect(mockAskerForGrantCall.mock.calls.map(([raw]) => raw)).toEqual([TURN_WAKE, TURN_WAKE, TURN_WAKE]);
  });

  it('the credential\'s wake wins over a header or _meta naming another delivery', async () => {
    mockCredential = { scopes: ['spawn'], turnWake: TURN_WAKE };
    await request(app).post('/api/mcp/grants/grant-1/push').set('X-Commonly-Wake', WAKE).send(push);
    await mcpCall({ name: VIEW_TOOL, arguments: { pullNumber: 12 }, _meta: { 'commonly/wake': WAKE } });
    expect(mockAskerForGrantCall.mock.calls.map(([raw]) => raw)).toEqual([TURN_WAKE, TURN_WAKE]);
  });

  it('a seat token (no bound wake) falls back to what was presented', async () => {
    mockCredential = { scopes: [] };
    await request(app).post('/api/mcp/grants/grant-1/push').set('X-Commonly-Wake', WAKE).send(push);
    expect(mockAskerForGrantCall).toHaveBeenCalledWith(WAKE, identity);
  });

  it('a reference that doesn\'t verify leaves the call owner-only', async () => {
    await request(app).post('/api/mcp/grants/grant-1/push').set('X-Commonly-Wake', 'stale:nonce').send(push);
    expect(mockAskerForGrantCall).toHaveBeenCalledWith('stale:nonce', identity);
    expect(mockCallTool.mock.calls[0][0]).not.toHaveProperty('onBehalfOfUserId');
  });
});
