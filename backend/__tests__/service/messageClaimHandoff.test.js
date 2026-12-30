/**
 * Claim-decline recovery crosses two persistence layers: PostgreSQL owns the
 * message lease; Mongo owns the original wake cohort. This Tier 1 test uses
 * both real services. pg-mem cannot parse the PostgreSQL array/CAS expression
 * that appends a decliner, so a unit mock would be actively misleading here.
 */

/* eslint-disable import/extensions, import/no-unresolved -- backend TypeScript
 * modules expose CJS compatibility exports. */

const mongoose = require('mongoose');

const AgentEvent = require('../../models/AgentEvent');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { pool } = require('../../config/db-pg');
const MessageClaimService = require('../../services/messageClaimService');
const MessageClaimHandoffService = require('../../services/messageClaimHandoffService');
const { runPgMigrations } = require('../../config/run-pg-migrations');

const describeTier1 = process.env.INTEGRATION_TEST === 'true' ? describe : describe.skip;

describeTier1('message claim decline handoff — real Mongo + PostgreSQL', () => {
  const podId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const messageId = 'human-message-claim-handoff';

  // A thread, where every listener that follows it woke. In the channel one agent
  // has the message, and how its event is settled decides (F842).
  const inThread = { threadRootId: '88' };
  const sourcePayload = (agentName, place) => ({
    messageId,
    content: `Human message, addressed to ${agentName}.`,
    wakeOnMessage: true,
    senderIsHuman: true,
    ...place,
  });

  const seedCohort = async (names, place = inThread) => {
    await Promise.all(names.map((agentName) => AgentInstallation.create({
      agentName,
      instanceId: 'default',
      podId,
      version: '1.0.0',
      installedBy: ownerId,
      config: { wakeOnMessage: { enabled: true } },
    })));
    await AgentEvent.insertMany(names.map((agentName) => ({
      agentName,
      instanceId: 'default',
      podId,
      type: 'message.posted',
      payload: sourcePayload(agentName, place),
    })));
  };

  beforeAll(async () => {
    // This suite is Tier 1 by construction. Keep its bootstrap local rather
    // than importing testUtils: that helper also initialises pg-mem for Tier
    // 0 and cannot exercise PostgreSQL's array/CAS expression.
    await mongoose.connect(process.env.MONGO_URI);
    // The claim table is migration 0003's, as at boot.
    await runPgMigrations(pool);
  });

  beforeEach(async () => {
    await mongoose.connection.dropDatabase();
    await pool.query('DELETE FROM message_claims');
  });

  afterAll(async () => {
    await pool.query('DELETE FROM message_claims').catch(() => undefined);
    await mongoose.disconnect();
    // config/db-pg owns its own pg.Pool (separate from the test helper's
    // pg-mem pool), so close it explicitly or this Tier 1 suite leaks a
    // socket and Jest correctly reports an open handle.
    await pool.end();
  });

  test('a decline reaches one other active installation, which can claim it', async () => {
    await seedCohort(['seat-a', 'seat-b']);
    expect(await MessageClaimService.claim({
      messageId, podId: String(podId), agentName: 'seat-a',
    })).toMatchObject({ claimed: true });

    const release = await MessageClaimHandoffService.release({
      messageId, agentName: 'seat-a', outcome: 'declined',
    });

    expect(release).toMatchObject({ handoff: { queued: true, agentName: 'seat-b' } });
    const reoffers = await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } }).lean();
    expect(reoffers).toHaveLength(1);
    expect(reoffers[0]).toMatchObject({
      agentName: 'seat-b',
      payload: expect.objectContaining({ claimHandoff: { attempt: 1 }, senderIsHuman: true }),
    });

    expect(await MessageClaimService.claim({
      messageId, podId: String(podId), agentName: 'seat-b',
    })).toMatchObject({ claimed: true, declinedBy: ['seat-a:default'] });
  });

  test('in the channel a decline waits for the event\'s own ending, and a refusal reaches the next one', async () => {
    await seedCohort(['seat-a', 'seat-b'], {});
    const readsItLater = () => AgentEvent.updateOne(
      { agentName: 'seat-b' }, { $set: { deliveryMode: 'digest', status: 'pending' } },
    );
    await readsItLater();
    const claim = () => MessageClaimService.claim({ messageId, podId: String(podId), agentName: 'seat-a' });
    await claim();
    expect(await MessageClaimHandoffService.release({
      messageId, agentName: 'seat-a', outcome: 'declined',
    })).toMatchObject({ handoff: { queued: false, reason: 'left_to_ending' } });
    expect(await AgentEvent.countDocuments({ 'payload.claimHandoff': { $exists: true } })).toBe(0);
    const settled = await AgentEvent.findOne({ agentName: 'seat-a' }).lean();
    const empty = { outcome: 'no_action', reason: 'empty-output' };
    // While another agent that woke on it has it still, it is with that one.
    const rex = { ...sourcePayload('rex', {}), wakeOnMessage: false };
    await AgentEvent.create({ agentName: 'rex', instanceId: 'default', podId, type: 'chat.mention', payload: rex });
    expect(await MessageClaimHandoffService.passFailedOn(settled, 'failed', empty)).toBe(false);
    await AgentEvent.deleteMany({ agentName: 'rex' });
    expect(await MessageClaimHandoffService.passFailedOn(settled, 'failed', empty)).toBe(true);
    expect(await MessageClaimHandoffService.passFailedOn(settled, 'failed', empty)).toBe(true);
    const next = await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } }).lean();
    expect(next.map((event) => event.agentName)).toEqual(['seat-b']);
    await AgentEvent.deleteMany({ 'payload.claimHandoff': { $exists: true } });
    await readsItLater();

    await pool.query('DELETE FROM message_claims');
    await claim();
    expect(await MessageClaimHandoffService.release({
      messageId, agentName: 'seat-a', outcome: 'refused', reason: 'upstream-refused', status: 429,
    })).toMatchObject({ handoff: { queued: true, agentName: 'seat-b' } });
    const [reoffer] = await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } }).lean();
    expect(reoffer.payload).toMatchObject({
      unnamed: 'listener', claimHandoff: { attempt: 1, from: 'seat-a:default', asked: ['seat-a:default'] },
    });
  });

  // The CLI closes a mention's claim as completed even when its turn printed nothing.
  test('an agent that was named and printed nothing: the next one is asked, and can claim it', async () => {
    await seedCohort(['seat-b'], {});
    await AgentEvent.updateOne({ agentName: 'seat-b' }, { $set: { deliveryMode: 'digest' } });
    const named = await AgentEvent.create({
      agentName: 'seat-a', instanceId: 'default', podId, type: 'chat.mention', payload: { ...sourcePayload('seat-a', {}), wakeOnMessage: false },
    });
    const as = (agentName) => ({ messageId, podId: String(podId), agentName });
    await MessageClaimService.claim(as('seat-a'));
    await MessageClaimHandoffService.release({ messageId, agentName: 'seat-a', outcome: 'completed' });

    expect(await MessageClaimHandoffService.passFailedOn(
      named.toObject(), 'failed', { outcome: 'no_action', reason: 'empty-output' },
    )).toBe(true);
    const next = await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } }).lean();
    expect(next.map((event) => event.agentName)).toEqual(['seat-b']);
    expect(await MessageClaimService.claim(as('seat-b'))).toMatchObject({ claimed: true });
  });

  describe('two agents that were named', () => {
    const as = (agentName) => ({ messageId, podId: String(podId), agentName });
    const empty = { outcome: 'no_action', reason: 'empty-output' };
    const signedOut = { outcome: 'error', reason: 'claude-signed-out' };
    const handedOn = async () => (await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } }).lean())
      .map((event) => event.agentName);
    const settle = async (event, delivery) => {
      await AgentEvent.updateOne({ _id: event._id }, { $set: { status: 'acked', delivery } });
      return MessageClaimHandoffService.passFailedOn(event.toObject(), 'failed', delivery);
    };
    let ana;
    let rex;
    beforeEach(async () => {
      await seedCohort(['seat-b', 'seat-c'], {});
      await AgentEvent.updateMany({}, { $set: { deliveryMode: 'digest' } });
      [ana, rex] = await Promise.all(['ana', 'rex'].map((agentName) => AgentEvent.create({
        agentName, instanceId: 'default', podId, type: 'chat.mention', payload: { ...sourcePayload(agentName, {}), wakeOnMessage: false },
      })));
    });

    // The first refusal keeps the claim's row, so the second agent's finished claim
    // stays on it, and would turn away whoever is asked next.
    test('one can\'t run, then the other prints nothing: the next one is asked, and can claim it', async () => {
      await MessageClaimService.claim(as('ana'));
      await MessageClaimHandoffService.release({
        messageId, agentName: 'ana', outcome: 'refused', reason: 'delivery-refused',
      });
      expect(await settle(ana, signedOut)).toBe(false);
      await MessageClaimService.claim(as('rex'));
      expect(await MessageClaimHandoffService.release({ messageId, agentName: 'rex', outcome: 'completed' }))
        .toMatchObject({ released: true, state: 'completed' });
      expect(await settle(rex, empty)).toBe(true);

      expect(await handedOn()).toEqual(['seat-b']);
      expect(await MessageClaimService.claim(as('seat-b')))
        .toMatchObject({ claimed: true, declinedBy: ['ana:default', 'rex:default'] });
    });

    test('one prints nothing, then the other fails without a claim: the next one is asked', async () => {
      await MessageClaimService.claim(as('ana'));
      await MessageClaimHandoffService.release({ messageId, agentName: 'ana', outcome: 'completed' });
      expect(await settle(ana, empty)).toBe(false);
      expect(await handedOn()).toEqual([]);
      expect(await settle(rex, { outcome: 'error', reason: 'crashed' })).toBe(true);
      expect(await handedOn()).toEqual(['seat-b']);
    });

    test('one\'s model refused it and the next has it: the other\'s empty turn asks nobody more', async () => {
      await MessageClaimService.claim(as('ana'));
      await MessageClaimHandoffService.release({
        messageId, agentName: 'ana', outcome: 'refused', reason: 'upstream-refused', status: 429,
      });
      expect(await handedOn()).toEqual(['seat-b']);
      await settle(ana, { outcome: 'no_action', reason: 'upstream-refused-429' });
      expect(await settle(rex, empty)).toBe(false);
      expect(await handedOn()).toEqual(['seat-b']);
    });

    // "@rex can you look at TASK-12?", where ana owns the task: her claim says only
    // that she let go, and her event that she chose to.
    test.each([
      ['no reason', { outcome: 'no_action' }],
      ['a bare NO_REPLY', { outcome: 'no_action', reason: 'silent_or_empty' }],
    ])('one chose to say nothing (%s): that ends it, also when the other then fails', async (_how, silence) => {
      await MessageClaimService.claim(as('ana'));
      await MessageClaimHandoffService.release({ messageId, agentName: 'ana', outcome: 'declined' });
      expect(await MessageClaimService.letGoBy(messageId)).toEqual(['ana:default']);
      await AgentEvent.updateOne({ _id: ana._id }, { $set: { status: 'acked', delivery: silence } });
      expect(await settle(rex, { outcome: 'no_action', reason: 'upstream-refused-429' })).toBe(false);
      expect(await handedOn()).toEqual([]);
    });

    test('one answered: the other\'s empty turn asks nobody, and takes nothing back', async () => {
      await MessageClaimService.recordPassedOn(as('seat-c'));
      await MessageClaimService.claim(as('ana'));
      await MessageClaimService.release({ messageId, agentName: 'ana', outcome: 'completed' });
      await AgentEvent.updateOne({ _id: ana._id }, { $set: { status: 'acked', delivery: { outcome: 'posted' } } });
      expect(await settle(rex, empty)).toBe(false);
      expect(await handedOn()).toEqual([]);
      expect(await MessageClaimService.claim(as('seat-b'))).toMatchObject({ claimed: false, claimedBy: 'ana', state: 'completed' });
    });
  });

  // F842: seat-a took the message, its computer slept, and seat-b was asked.
  describe('an agent that comes back after its message was passed on', () => {
    const as = (agentName) => ({ messageId, podId: String(podId), agentName });
    const finish = (agentName) => MessageClaimService.release({ messageId, agentName, outcome: 'completed' });
    const lapse = () => pool.query("UPDATE message_claims SET expires_at = NOW() - interval '1 minute'");

    test.each([
      ['it had never claimed the message', async () => {}],
      ['its claim ran out', async () => { await MessageClaimService.claim(as('seat-a')); await lapse(); }],
    ])('%s: it stands down once the next one has answered', async (_when, before) => {
      await before();
      await MessageClaimService.recordPassedOn(as('seat-a'));
      expect(await MessageClaimService.claim(as('seat-b'))).toMatchObject({ claimed: true, declinedBy: ['seat-a:default'] });
      expect(await MessageClaimService.claim(as('seat-a'))).toMatchObject({ claimed: false, claimedBy: 'seat-b' });
      expect(await finish('seat-b')).toMatchObject({ released: true, state: 'completed' });
      expect(await MessageClaimService.claim(as('seat-a'))).toMatchObject({ claimed: false, claimedBy: 'seat-b', state: 'completed' });
    });

    test('it is back before the next one starts: it answers, and the next one stands down', async () => {
      await MessageClaimService.recordPassedOn(as('seat-a'));
      expect(await MessageClaimService.claim(as('seat-a'))).toMatchObject({ claimed: true });
      expect(await MessageClaimService.claim(as('seat-b'))).toMatchObject({ claimed: false, claimedBy: 'seat-a' });
      await finish('seat-a');
      expect(await MessageClaimService.claim(as('seat-b'))).toMatchObject({ claimed: false, state: 'completed' });
    });

    test('a claim somebody holds, and a finished one, are left as they are', async () => {
      await MessageClaimService.claim(as('seat-b'));
      await MessageClaimService.recordPassedOn(as('seat-a'));
      expect(await MessageClaimService.holder(messageId)).toMatchObject({ claimed: true, claimedBy: 'seat-b' });

      await pool.query('DELETE FROM message_claims');
      await MessageClaimService.recordPassedOn(as('seat-a'));
      await MessageClaimService.claim(as('seat-b'));
      await finish('seat-b');
      await MessageClaimService.recordPassedOn(as('seat-a'));
      expect(await MessageClaimService.claim(as('seat-a'))).toMatchObject({ claimed: false, state: 'completed' });
    });

    test('its own finished claim is taken back only once its turn has ended', async () => {
      await MessageClaimService.recordPassedOn(as('seat-b'));
      await MessageClaimService.claim(as('seat-a'));
      await finish('seat-a');
      expect(await MessageClaimService.recordPassedOn(as('seat-a'))).toEqual([]);
      expect(await MessageClaimService.claim(as('seat-c'))).toMatchObject({ claimed: false, state: 'completed' });
      expect(await MessageClaimService.recordPassedOn({ ...as('seat-a'), turnEnded: true }))
        .toEqual(['seat-b:default', 'seat-a:default']);
      expect(await MessageClaimService.claim(as('seat-c'))).toMatchObject({ claimed: true });
    });

    test('recorded twice, it is listed once', async () => {
      await MessageClaimService.recordPassedOn(as('Seat-A'));
      await MessageClaimService.recordPassedOn(as('seat-a'));
      expect((await pool.query('SELECT declined_by FROM message_claims')).rows).toEqual([{ declined_by: ['seat-a:default'] }]);
    });
  });

  test('five declines consume the original five-seat cohort and stop', async () => {
    const names = ['seat-a', 'seat-b', 'seat-c', 'seat-d', 'seat-e'];
    await seedCohort(names);

    await names.reduce(async (previous, agentName, index) => {
      await previous;
      expect(await MessageClaimService.claim({
        messageId, podId: String(podId), agentName,
      })).toMatchObject({ claimed: true });
      // Every decline is sequential because only the one re-offered seat is
      // allowed to attempt the next claim — this is the no-stampede contract.
      const release = await MessageClaimHandoffService.release({
        messageId, agentName, outcome: 'declined',
      });
      if (index < names.length - 1) {
        expect(release).toMatchObject({ handoff: { queued: true, agentName: names[index + 1] } });
      } else {
        expect(release).toMatchObject({ handoff: { queued: false, reason: 'no_remaining_wake_target' } });
      }
    }, Promise.resolve());

    const reoffers = await AgentEvent.find({ 'payload.claimHandoff': { $exists: true } })
      .sort({ createdAt: 1 }).lean();
    expect(reoffers.map((event) => event.agentName)).toEqual(names.slice(1));
    expect(reoffers).toHaveLength(4);
  });
});
