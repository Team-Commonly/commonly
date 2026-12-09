// A seat with no machine row reports how its last turn ended (POST
// /api/agents/runtime/turn-report). The route test mocks the write; this one
// shows the User schema keeps the report, by code only, on a real MongoDB, and
// out of every read that doesn't ask for it.
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');

describe('User.lastTurn', () => {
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
      $set: { lastTurn: { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login', at } },
    });
    const read = await User.findById(seat._id).select('+lastTurn').lean();
    expect(read.lastTurn).toEqual({ harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login', at });
  });

  it('keeps a failure no code names as a null reason, and a completed turn replaces it', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: { harness: 'codex', version: null, outcome: 'failed', reason: null, at: new Date() } },
    });
    expect((await User.findById(seat._id).select('+lastTurn').lean()).lastTurn).toMatchObject({ outcome: 'failed', reason: null });
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: { harness: 'codex', version: '0.159.3', outcome: 'completed', reason: null, at: new Date() } },
    });
    expect((await User.findById(seat._id).select('+lastTurn').lean()).lastTurn)
      .toMatchObject({ version: '0.159.3', outcome: 'completed', reason: null });
  });

  // F748: a failed turn's fixed facts.
  it('keeps a failure\'s facts, and drops any field they do not declare', async () => {
    const seat = await bot();
    const failure = {
      platform: 'darwin', exitCode: 1, status: 403, providerCode: 'unsupported_country_region_territory', ms: 1180,
    };
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: {
        harness: 'codex', version: '0.174.0', outcome: 'failed', reason: null, at: new Date(),
        failure: { ...failure, stderr: 'panicked at /Users/x/.codex' },
      } },
    });
    const read = (await User.findById(seat._id).select('+lastTurn').lean()).lastTurn;
    expect(read.failure).toEqual(failure);
  });

  it('a report without facts stores none', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: { harness: 'codex', version: '0.174.0', outcome: 'failed', reason: null, at: new Date() } },
    });
    expect((await User.findById(seat._id).select('+lastTurn').lean()).lastTurn).not.toHaveProperty('failure');
  });

  it('drops a field the schema does not declare', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: {
        harness: 'codex', version: null, outcome: 'failed', reason: null, at: new Date(), detail: '/Users/x/.codex/auth.json',
      } },
    });
    expect((await User.findById(seat._id).select('+lastTurn').lean()).lastTurn).not.toHaveProperty('detail');
  });

  // Post and comment reads send an author's botMetadata whole
  // (postController's populate), so the report lives outside it, and no read
  // returns it unless it asks for it by name.
  it('a read that does not ask for it, a post author\'s included, never returns it', async () => {
    const seat = await bot();
    await User.updateOne({ _id: seat._id }, {
      $set: { lastTurn: { harness: 'codex', version: '0.125.0', outcome: 'failed', reason: 'login', at: new Date() } },
    });
    const author = await User.findById(seat._id).select('username profilePicture isBot botMetadata').lean();
    expect(author.botMetadata).not.toHaveProperty('lastTurn');
    expect(author).not.toHaveProperty('lastTurn');
    expect(await User.findById(seat._id).lean()).not.toHaveProperty('lastTurn');
  });

  // F783: the time a report last said completed, which a failed report doesn't
  // replace. Read only by the sweep that closes the owner's signed-out row.
  it('keeps when a turn last completed, out of every read that does not ask for it', async () => {
    const seat = await bot();
    const at = new Date('2026-12-08T15:00:01.000Z');
    await User.updateOne({ _id: seat._id }, { $set: { lastCompletedTurnAt: at } });
    expect((await User.findById(seat._id).select('+lastCompletedTurnAt').lean()).lastCompletedTurnAt).toEqual(at);
    expect(await User.findById(seat._id).lean()).not.toHaveProperty('lastCompletedTurnAt');
    expect(await User.findById(seat._id).select('username isBot botMetadata').lean()).not.toHaveProperty('lastCompletedTurnAt');
  });
});
