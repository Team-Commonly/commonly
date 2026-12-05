// A seat run by `agent attach` or a quick try has no machine row, so the runner
// observation route (daemon tokens only) never heard from it, and a turn that
// failed there left nothing on the server. On 2026-12-04 a Codex seat died
// seven times in nine minutes and nobody could read why. It now reports each
// turn's end on its own token: the harness, its version, the outcome and a
// fixed failure code. Never text: an error from a computer can carry a path, an
// account or a tool's output.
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

const post = (body) => request(app).post('/api/agents/runtime/turn-report').send(body);
const stored = () => mockUpdateOne.mock.calls[0][1].$set['botMetadata.lastTurn'];

describe('POST /api/agents/runtime/turn-report', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAgentUser = { _id: 'seat-1' };
    mockUpdateOne.mockResolvedValue({ acknowledged: true });
  });

  test('records a failed turn with its code, harness and version for the calling seat', async () => {
    const response = await post({ harness: 'codex', version: '0.149.1', outcome: 'failed', reason: 'codex-version' });
    expect(response.status).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: 'seat-1' },
      { $set: { 'botMetadata.lastTurn': {
        harness: 'codex', version: '0.149.1', outcome: 'failed', reason: 'codex-version', at: expect.any(Date),
      } } },
    );
  });

  test('a failure no code names is recorded with no reason', async () => {
    const response = await post({ harness: 'codex', version: '0.125.0', outcome: 'failed', reason: null });
    expect(response.status).toBe(200);
    expect(stored()).toMatchObject({ outcome: 'failed', reason: null });
  });

  test('a completed turn replaces the failure', async () => {
    const response = await post({ harness: 'claude', version: '2.1.337', outcome: 'completed', reason: null });
    expect(response.status).toBe(200);
    expect(stored()).toMatchObject({ harness: 'claude', outcome: 'completed', reason: null });
  });

  test('an unknown version is null, and an alias is stored as its catalog id', async () => {
    await post({ harness: 'claude-code', version: null, outcome: 'completed', reason: null });
    expect(stored()).toMatchObject({ harness: 'claude', version: null });
  });

  test.each(['0.159.3', '2.1.337', '1.4', '0.42.0-rc.3'])('takes the version %s', async (version) => {
    const response = await post({ harness: 'codex', version, outcome: 'completed', reason: null });
    expect(response.status).toBe(200);
    expect(stored().version).toBe(version);
  });

  // Codes and versions only.
  test.each([
    [{ harness: 'codex', version: '0.1.0', outcome: 'failed', reason: 'codex exited 101: panicked at /Users/x/.codex' }],
    [{ harness: 'codex', version: 'codex-cli 0.125.0 /Users/x', outcome: 'failed', reason: null }],
    [{ harness: 'codex', version: '0.125.0', outcome: 'failed', reason: null, detail: 'boom' }],
    [{ harness: 'codex', version: '0.125.0', outcome: 'failed' }],
    [{ harness: 'codex', version: '0.125.0', outcome: 'completed', reason: 'login' }],
    [{ harness: 'codex', version: '0.125.0', outcome: 'crashed', reason: null }],
    [{ harness: 'not-a-harness', version: '0.125.0', outcome: 'failed', reason: null }],
    [{ harness: 'codex', version: 125, outcome: 'failed', reason: null }],
    [{ harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'claude-terms-and-more' }],
    [{}],
  ])('refuses %j and writes nothing', async (body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ code: 'invalid_turn_report' });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a token with no bot identity is told so', async () => {
    mockAgentUser = null;
    const response = await post({ harness: 'codex', version: null, outcome: 'completed', reason: null });
    expect(response.status).toBe(401);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  test('a failed write is a 503, not a crash', async () => {
    mockUpdateOne.mockRejectedValue(new Error('down'));
    const response = await post({ harness: 'codex', version: null, outcome: 'completed', reason: null });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'turn_report_unavailable' });
  });
});
