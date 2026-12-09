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
const mockNoteSignedOut = jest.fn(async () => true);
jest.mock('../../../services/agentDownNoticeService', () => ({ noteAgentSignedOut: (...args) => mockNoteSignedOut(...args) }));

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../../routes/agentsRuntime'));

const post = (body) => request(app).post('/api/agents/runtime/turn-report').send(body);
const lastTurnWrites = () => mockUpdateOne.mock.calls.filter(([, update]) => update.$set);
const stored = () => lastTurnWrites()[0][1].$set.lastTurn;
// F792: lastTurn lands only over an older report, or none.
const OLDER_ONLY = (at) => ({ _id: 'seat-1', $or: [{ 'lastTurn.at': { $lt: at } }, { 'lastTurn.at': { $exists: false } }] });

describe('POST /api/agents/runtime/turn-report', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAgentUser = { _id: 'seat-1' };
    mockUpdateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1 });
  });

  test('records a failed turn with its code, harness and version for the calling seat', async () => {
    const response = await post({ harness: 'codex', version: '0.149.1', outcome: 'failed', reason: 'codex-version' });
    expect(response.status).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    const [[filter, update]] = mockUpdateOne.mock.calls;
    expect(update).toEqual({ $set: { lastTurn: {
      harness: 'codex', version: '0.149.1', outcome: 'failed', reason: 'codex-version', at: expect.any(Date),
    } } });
    expect(filter).toEqual(OLDER_ONLY(update.$set.lastTurn.at));
  });

  // F783: the owner hears of a failure only a fix on their computer settles.
  test.each(['claude-signed-out', 'login'])('a %s failure tells the seat\'s owner', async (reason) => {
    const response = await post({ harness: 'claude', version: null, outcome: 'failed', reason });
    expect(response.status).toBe(200);
    expect(mockNoteSignedOut).toHaveBeenCalledWith({ agentUserId: 'seat-1', reason });
  });

  test.each([
    ['failed', 'codex-version'], ['failed', 'wont-start'], ['failed', null], ['completed', null],
  ])('a %s turn with reason %s tells nobody', async (outcome, reason) => {
    await post({ harness: 'codex', version: null, outcome, reason });
    expect(mockNoteSignedOut).not.toHaveBeenCalled();
  });

  // F792: the lastTurn write matched nothing, as a newer report is stored.
  test('a login failure that lands after a newer report tells nobody', async () => {
    mockUpdateOne.mockResolvedValue({ acknowledged: true, matchedCount: 0 });
    const response = await post({ harness: 'claude', version: null, outcome: 'failed', reason: 'login' });
    expect(response.status).toBe(200);
    expect(mockNoteSignedOut).not.toHaveBeenCalled();
  });

  test('a failed owner notice never fails the report', async () => {
    mockNoteSignedOut.mockRejectedValueOnce(new Error('mongo down'));
    const response = await post({ harness: 'claude', version: null, outcome: 'failed', reason: 'login' });
    expect(response.status).toBe(200);
  });

  test('a notice that throws at once, as a module that fails to load would, never fails the report', async () => {
    mockNoteSignedOut.mockImplementationOnce(() => { throw new Error('cannot load'); });
    const response = await post({ harness: 'claude', version: null, outcome: 'failed', reason: 'claude-signed-out' });
    expect(response.status).toBe(200);
    expect(mockNoteSignedOut).toHaveBeenCalledTimes(1);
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

  // F783: the owner's signed-out row closes on a completed turn, so its time is
  // kept apart from lastTurn, which the next failed report replaces.
  // F792: by $max, so a report that commits late never moves it back.
  test('a completed turn also stamps when it completed, at the report\'s own time; a failed one leaves it', async () => {
    await post({ harness: 'claude', version: null, outcome: 'completed', reason: null });
    expect(mockUpdateOne).toHaveBeenCalledTimes(2);
    const [[stampFilter, stamp], [, { $set }]] = mockUpdateOne.mock.calls;
    expect(stampFilter).toEqual({ _id: 'seat-1' });
    expect(stamp).toEqual({ $max: { lastCompletedTurnAt: expect.any(Date) } });
    expect(stamp.$max.lastCompletedTurnAt).toBe($set.lastTurn.at);
    expect($set).not.toHaveProperty('lastCompletedTurnAt');
    mockUpdateOne.mockClear();
    await post({ harness: 'claude', version: null, outcome: 'failed', reason: 'wont-start' });
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne.mock.calls[0][1]).not.toHaveProperty('$max');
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

  // F748: a failure no code names gains five fixed values, so a Codex that dies
  // a second after it starts can be told from any other failure.
  describe('failure facts', () => {
    const facts = (over = {}) => ({
      platform: 'darwin', exitCode: 1, status: 403, providerCode: 'unsupported_country_region_territory', ms: 1180, ...over,
    });
    const failed = (failure, over = {}) => ({
      harness: 'codex', version: '0.174.0', outcome: 'failed', reason: null, failure, ...over,
    });

    test('records them on the failed turn', async () => {
      const response = await post(failed(facts()));
      expect(response.status).toBe(200);
      expect(stored()).toEqual({
        harness: 'codex', version: '0.174.0', outcome: 'failed', reason: null, failure: facts(), at: expect.any(Date),
      });
    });

    test.each([
      ['every value null', facts({ platform: null, exitCode: null, status: null, providerCode: null, ms: null }), null],
      ['a Windows exit code', facts({ platform: 'win32', exitCode: 3221225477, status: null, providerCode: null }), null],
      ['a named code beside them', facts({ status: 401, providerCode: null }), 'login'],
    ])('takes %s', async (_label, failure, reason) => {
      const response = await post(failed(failure, { reason }));
      expect(response.status).toBe(200);
      expect(stored().failure).toEqual(failure);
    });

    // Values only, and only on a failure.
    test.each([
      ['on a completed turn', failed(facts(), { outcome: 'completed' })],
      ['with a field it does not know', failed({ ...facts(), stderr: 'panicked at /Users/x' })],
      ['with a field missing', failed({ platform: 'darwin', exitCode: 1, status: null, providerCode: null })],
      ['as text', failed('codex exited with code 1')],
      ['as a list', failed([1, 403])],
      ['with an unknown platform', failed(facts({ platform: 'freebsd' }))],
      ['with a fractional exit code', failed(facts({ exitCode: 1.5 }))],
      ['with a string status', failed(facts({ status: '403' }))],
      ['with a status outside HTTP', failed(facts({ status: 1000 }))],
      ['with a provider code and no status', failed(facts({ status: null }))],
      ['with a provider code that is not lower-case words', failed(facts({ providerCode: 'Some.User-Name' }))],
      ['with a provider code that is a path', failed(facts({ providerCode: '/users/x' }))],
      // Shaped like a code, but no provider's: a tool's JSON can carry one.
      ['with a provider code not on the list', failed(facts({ providerCode: 'someone_private_repo' }))],
      ['with a negative time', failed(facts({ ms: -1 }))],
      ['with a time over an hour', failed(facts({ ms: 3600001 }))],
    ])('refuses them %s', async (_label, body) => {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'invalid_turn_report' });
      expect(mockUpdateOne).not.toHaveBeenCalled();
    });

    // A code one side lacks is refused or dropped quietly, so the lists are pinned equal.
    test('takes the same provider codes as the CLI sends', () => {
      const fs = require('fs');
      const path = require('path');
      const { TURN_FAILURE_PROVIDER_CODES } = require('../../../config/turnFailureProviderCodes');
      const source = fs.readFileSync(path.join(__dirname, '../../../../cli/src/lib/turn-report.js'), 'utf8');
      const list = source.match(/export const REPORTED_PROVIDER_CODES = (\[[^\]]*\])/);
      const cli = [...list[1].matchAll(/'([^']+)'/g)].map((found) => found[1]);
      expect(cli.length).toBeGreaterThan(20);
      expect([...cli].sort()).toEqual([...TURN_FAILURE_PROVIDER_CODES].sort());
    });

    test('a report without them is stored as before, with no failure field', async () => {
      await post({ harness: 'codex', version: '0.174.0', outcome: 'failed', reason: null });
      expect(stored()).not.toHaveProperty('failure');
    });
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
