// A seat with no machine row reports how its last turn ended (POST
// /api/agents/runtime/turn-report). The route test mocks the write; this one
// shows the User schema keeps the report, by code only, on a real MongoDB.
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');

describe('User.botMetadata.lastTurn', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });

  const bot = () => User.create({
    username: `turn-seat-${Date.now()}`,
    email: `turn-seat-${Date.now()}@agents.commonly.local`,
    password: 'not-used-for-bots',
    isBot: true,
    botMetadata: { agentName: 'otter-codex', instanceId: 'default' },
  });

  it('keeps a failed turn with its code, harness and version', async () => {
    const seat = await bot();
    const at = new Date('2026-12-04T00:22:29.000Z');
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.lastTurn': { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login', at } },
    });
    const read = await User.findById(seat._id).select('botMetadata.lastTurn').lean();
    expect(read.botMetadata.lastTurn).toEqual({ harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login', at });
  });

  it('keeps a failure no code names as a null reason, and a completed turn replaces it', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.lastTurn': { harness: 'codex', version: null, outcome: 'failed', reason: null, at: new Date() } },
    });
    expect((await User.findById(seat._id).lean()).botMetadata.lastTurn).toMatchObject({ outcome: 'failed', reason: null });
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.lastTurn': { harness: 'codex', version: '0.159.3', outcome: 'completed', reason: null, at: new Date() } },
    });
    expect((await User.findById(seat._id).lean()).botMetadata.lastTurn)
      .toMatchObject({ version: '0.159.3', outcome: 'completed', reason: null });
  });

  it('drops a field the schema does not declare', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { 'botMetadata.lastTurn': {
        harness: 'codex', version: null, outcome: 'failed', reason: null, at: new Date(), detail: '/Users/x/.codex/auth.json',
      } },
    });
    expect((await User.findById(seat._id).lean()).botMetadata.lastTurn).not.toHaveProperty('detail');
  });
});
