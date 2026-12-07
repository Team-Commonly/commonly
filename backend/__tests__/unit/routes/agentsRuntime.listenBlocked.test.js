// F515: a first `agent run` that finds Node too old, or its harness signed
// out, stops before it starts waiting. It reports why on its own token first,
// by reason code only, so the connect page and the pod can say it.
const express = require('express');
const request = require('supertest');

const mockUpdateOne = jest.fn();
let mockAgentUser = { _id: 'seat-1' };

jest.mock('../../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  if (mockAgentUser) req.agentUser = mockAgentUser;
  next();
});
jest.mock('../../../models/User', () => ({ updateOne: (...args) => mockUpdateOne(...args) }));

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../../routes/agentsRuntime'));

const post = (body) => request(app).post('/api/agents/runtime/listen-blocked').send(body);

describe('POST /api/agents/runtime/listen-blocked', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAgentUser = { _id: 'seat-1' };
    mockUpdateOne.mockResolvedValue({ acknowledged: true });
  });

  test('records the reason and the harness for the calling seat, with the time', async () => {
    const response = await post({ reason: 'harness-signed-out', harness: 'claude' });
    expect(response.status).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: 'seat-1' },
      { $set: { 'botMetadata.listenBlocked': { reason: 'harness-signed-out', harness: 'claude', at: expect.any(Date) } } },
    );
  });

  test('Node too old names no harness', async () => {
    const response = await post({ reason: 'node-too-old', harness: null });
    expect(response.status).toBe(200);
    expect(mockUpdateOne.mock.calls[0][1].$set['botMetadata.listenBlocked']).toMatchObject({ reason: 'node-too-old', harness: null });
  });

  // F571: the two sandbox stops `agent run` makes once it has read its record.
  test.each(['sandbox-unavailable', 'unsandboxed-refused'])('%s names no harness and is recorded', async (reason) => {
    const response = await post({ reason, harness: null });
    expect(response.status).toBe(200);
    expect(mockUpdateOne.mock.calls[0][1].$set['botMetadata.listenBlocked']).toMatchObject({ reason, harness: null });
  });

  // F689: a first run with a harness below the version its turns need.
  test('a harness below its floor names that harness, and no version', async () => {
    const response = await post({ reason: 'harness-too-old', harness: 'codex' });
    expect(response.status).toBe(200);
    expect(mockUpdateOne.mock.calls[0][1].$set['botMetadata.listenBlocked'])
      .toEqual({ reason: 'harness-too-old', harness: 'codex', at: expect.any(Date) });
  });

  test('an alias is stored as its catalog id', async () => {
    await post({ reason: 'harness-signed-out', harness: 'claude-code' });
    expect(mockUpdateOne.mock.calls[0][1].$set['botMetadata.listenBlocked'].harness).toBe('claude');
  });

  // Only codes: free text from a computer could carry a path or a secret.
  test.each([
    [{ reason: 'signed out, see /Users/x/.claude', harness: 'claude' }],
    [{ reason: 'harness-signed-out', harness: 'claude', detail: 'x' }],
    [{ reason: 'harness-signed-out' }],
    [{ reason: 'harness-signed-out', harness: 'not-a-harness' }],
    [{ reason: 'harness-signed-out', harness: null }],
    [{ reason: 'harness-missing', harness: 'claude' }],
    [{ reason: 'sandbox-unavailable', harness: 'claude' }],
    [{ reason: 'sandbox-broken', harness: null }],
    [{ reason: 'harness-too-old', harness: null }],
    [{ reason: 'harness-too-old', harness: 'codex', version: '0.149.1' }],
    [{}],
  ])('refuses %j and writes nothing', async (body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a legacy token whose bot user was not found says so and writes nothing', async () => {
    mockAgentUser = null;
    const response = await post({ reason: 'node-too-old', harness: null });
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: 'agent_identity_required' });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a failed write answers 503', async () => {
    mockUpdateOne.mockRejectedValue(new Error('down'));
    const response = await post({ reason: 'node-too-old', harness: null });
    expect(response.status).toBe(503);
  });
});
