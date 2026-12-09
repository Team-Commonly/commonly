// F792: a turn report can commit after a newer one. The server stalled on it
// past the CLI's timeout, and the CLI had sent the next report by then. Neither
// field a report writes moves backward: lastTurn keeps the newer report, and
// lastCompletedTurnAt keeps the newer completion (F783's signed-out row closes
// on it). The real route on a real mongod; only auth and the owner notice are
// stubbed.
const express = require('express');
const request = require('supertest');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');

let mockSeatId = null;
jest.mock('../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  req.agentUser = { _id: mockSeatId };
  next();
});
const mockNoteSignedOut = jest.fn(async () => true);
jest.mock('../../services/agentDownNoticeService', () => ({
  noteAgentSignedOut: (...args) => mockNoteSignedOut(...args),
}));

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));

jest.setTimeout(60_000);

const HOUR = 60 * 60 * 1000;
const report = (outcome, reason = null) => request(app).post('/api/agents/runtime/turn-report')
  .send({ harness: 'claude', version: null, outcome, reason });
const read = () => User.findById(mockSeatId).select('+lastTurn +lastCompletedTurnAt').lean();

describe('turn reports that commit out of order', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });

  let count = 0;
  beforeEach(async () => {
    mockNoteSignedOut.mockClear();
    count += 1;
    const seat = await User.create({
      username: `order-seat-${count}`,
      email: `order-seat-${count}@agents.commonly.local`,
      password: 'not-used-for-bots',
      isBot: true,
      botMetadata: { agentName: 'order-seat', instanceId: `i${count}` },
    });
    mockSeatId = seat._id;
  });

  // A newer report is stored, with a time after this one's.
  const storeNewer = (lastTurn, lastCompletedTurnAt) => User.updateOne({ _id: mockSeatId }, {
    $set: {
      lastTurn: { harness: 'claude', version: null, reason: null, at: new Date(Date.now() + HOUR), ...lastTurn },
      ...(lastCompletedTurnAt ? { lastCompletedTurnAt } : {}),
    },
  });

  it('in order, each report lands and a completed one stamps its time', async () => {
    expect((await report('failed', 'login')).status).toBe(200);
    expect((await read()).lastTurn).toMatchObject({ outcome: 'failed', reason: 'login' });
    expect((await read()).lastCompletedTurnAt).toBeUndefined();

    expect((await report('completed')).status).toBe(200);
    const after = await read();
    expect(after.lastTurn).toMatchObject({ outcome: 'completed' });
    expect(after.lastCompletedTurnAt).toEqual(after.lastTurn.at);
  });

  it('a failed report that lands late leaves the newer completed turn, and tells the owner nothing', async () => {
    const newer = new Date(Date.now() + HOUR);
    await storeNewer({ outcome: 'completed', at: newer }, newer);
    expect((await report('failed', 'login')).status).toBe(200);
    const after = await read();
    expect(after.lastTurn).toMatchObject({ outcome: 'completed', at: newer });
    expect(after.lastCompletedTurnAt).toEqual(newer);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(mockNoteSignedOut).not.toHaveBeenCalled();
  });

  it('a login failure in order tells the owner', async () => {
    expect((await report('failed', 'login')).status).toBe(200);
    for (let i = 0; i < 50 && !mockNoteSignedOut.mock.calls.length; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    expect(mockNoteSignedOut).toHaveBeenCalledWith({ agentUserId: mockSeatId, reason: 'login' });
  });

  it('a completed report that lands late leaves both newer times', async () => {
    const newer = new Date(Date.now() + HOUR);
    await storeNewer({ outcome: 'completed', at: newer }, newer);
    expect((await report('completed')).status).toBe(200);
    const after = await read();
    expect(after.lastTurn.at).toEqual(newer);
    expect(after.lastCompletedTurnAt).toEqual(newer);
  });

  // The newer report failed, and the stored completion is older than this
  // one: the late completion still moves it forward, so the owner's
  // signed-out row can close on it.
  it('a completed report that lands late still moves an older completion forward', async () => {
    const before = Date.now();
    const newer = new Date(before + HOUR);
    await storeNewer({ outcome: 'failed', reason: 'login', at: newer }, new Date(before - HOUR));
    expect((await report('completed')).status).toBe(200);
    const after = await read();
    expect(after.lastTurn).toMatchObject({ outcome: 'failed', reason: 'login', at: newer });
    expect(after.lastCompletedTurnAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(after.lastCompletedTurnAt.getTime()).toBeLessThan(newer.getTime());
  });

  it('a report replaces an older one, and a stored null', async () => {
    await storeNewer({ outcome: 'failed', at: new Date(Date.now() - HOUR) });
    expect((await report('completed')).status).toBe(200);
    expect((await read()).lastTurn).toMatchObject({ outcome: 'completed' });

    await User.updateOne({ _id: mockSeatId }, { $set: { lastTurn: null } });
    expect((await report('failed', 'login')).status).toBe(200);
    expect((await read()).lastTurn).toMatchObject({ outcome: 'failed', reason: 'login' });
  });
});
