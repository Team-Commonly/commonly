// F659: deleting an account offers each pod the person created to the
// earliest-joined person still in it. The sweep makes the offers as its last
// step for the receipt, after the membership pull and every required cleanup
// step, so an offer that throws or stalls holds none of them back and never
// fails the deletion; a stalled one is given up at its bound, and the next
// round offers the pod.
//
// Pod, User, AttentionItem, AgentInstallation and AccountDeletion run on
// memory Mongo; the handover records on an in-memory Postgres holding only
// their table (migration 0042).
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { startOwnershipTransferStore } = require('../utils/ownershipTransferStore');

const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: jest.fn().mockResolvedValue(0) }));
// F765's hand-back snapshot cleanup reads hand_backs, which this suite's
// Postgres (the handover table only) doesn't have; like the steps above,
// it isn't what these tests are about.
jest.mock('../../repositories/handBackRepository', () => ({
  ...jest.requireActual('../../repositories/handBackRepository'),
  clearWorkSnapshotsByGiver: jest.fn().mockResolvedValue(0),
}));
// F788's review-date cleanup reads agent_reviews, which this suite's Postgres
// doesn't have either.
jest.mock('../../repositories/agentReviewRepository', () => ({
  ...jest.requireActual('../../repositories/agentReviewRepository'),
  clearSetBy: jest.fn().mockResolvedValue(0),
}));
// F850's records about a person live in tables this suite doesn't have either.
jest.mock('../../repositories/personRecordRepository', () => ({
  ...jest.requireActual('../../repositories/personRecordRepository'),
  clearPersonRows: jest.fn().mockResolvedValue(undefined),
}));
// Nor F840's two connect-line tables.
jest.mock('../../repositories/agentRunReportRepository', () => ({
  ...jest.requireActual('../../repositories/agentRunReportRepository'),
  removeForOwner: jest.fn().mockResolvedValue(undefined),
}));
// The turn usage delete needs agent_turn_usage, which isn't there either.
jest.mock('../../repositories/agentTurnUsageRepository', () => ({
  ...jest.requireActual('../../repositories/agentTurnUsageRepository'),
  deleteTurnUsageFor: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../services/objectStore', () => ({ getObjectStore: () => ({ deletePrefix: jest.fn().mockResolvedValue(0) }) }));
jest.mock('../../services/brokerRecordService', () => ({
  recordBrokerCall: jest.fn(), recordApprovalOutcome: jest.fn(),
  recordGrantExpired: jest.fn(), recordGrantsRevoked: jest.fn(), recordGrantIssued: jest.fn(),
}));

const mongoose = require('mongoose');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AccountDeletion = require('../../models/AccountDeletion');
const transferRepo = require('../../repositories/ownershipTransferRepository');
const AttentionItem = require('../../models/AttentionItem');
const Integration = require('../../models/Integration');
const { AgentInstallation } = require('../../models/AgentRegistry');
const ownershipTransferService = require('../../services/ownershipTransferService');
const accountDeletionService = require('../../services/accountDeletionService');

const { sweepAccountDeletions } = accountDeletionService;

describe('account deletion hands on the pods the person created (F659)', () => {
  let seq = 0;
  const person = async (name) => {
    seq += 1;
    return User.create({ username: `${name}-${seq}`, email: `${name}-${seq}@example.test`, password: 'Unused-pass-123!' });
  };

  beforeAll(async () => {
    await setupMongoDb();
    mockDbPg.pool = await startOwnershipTransferStore();
  });
  afterAll(closeMongoDb);
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
    await mockDbPg.pool.query('DELETE FROM ownership_transfers');
  });

  // Each round's bound runs out when the test says so, never by the wall
  // clock: the sweep asks podOfferBound.runOut for the round's bound, and
  // spendRound() spends the current one.
  const controlRounds = () => {
    let spend = () => {};
    jest.spyOn(accountDeletionService.podOfferBound, 'runOut').mockImplementation(() => {
      const done = new Promise((resolve) => { spend = resolve; });
      return { done, cancel: () => {} };
    });
    return () => spend();
  };

  // No round's bound runs out unless a test spends it, so no test here
  // depends on podOfferBound.ms or on how fast the runner is.
  beforeEach(() => { controlRounds(); });

  const transferRecords = async () => {
    const { rows } = await mockDbPg.pool.query('SELECT id FROM ownership_transfers');
    return Promise.all(rows.map((row) => transferRepo.findById(row.id)));
  };

  it('a round\'s bound runs out once its time has passed, and a cancelled one never does', async () => {
    accountDeletionService.podOfferBound.runOut.mockRestore();
    const { runOut } = accountDeletionService.podOfferBound;
    const settled = (bound) => Promise.race([bound.done.then(() => 'spent'), new Promise((resolve) => {
      setTimeout(() => resolve('open'), 200);
    })]);
    expect(await settled(runOut(10))).toBe('spent');
    const cancelled = runOut(10);
    cancelled.cancel();
    expect(await settled(cancelled)).toBe('open');
  });

  it('pulls the person from the pod, then offers it to the earliest-joined person still in it', async () => {
    const gone = new mongoose.Types.ObjectId();
    // Dan's account is older, but Cy joined the pod first: join order decides.
    const dan = await person('dan');
    const cy = await person('cy');
    const pod = await Pod.create({ name: 'Team', type: 'chat', createdBy: gone, members: [gone, cy._id, dan._id] });
    // A 1:1 room with an agent: the person stays in it, and it holds nothing back.
    const agent = await User.create({
      username: `scout-${seq += 1}`, email: `scout-${seq}@agents.example.test`, password: 'unused', isBot: true,
    });
    const room = await Pod.create({ name: 'Scout', type: 'agent-room', createdBy: gone, members: [gone, agent._id] });
    await AccountDeletion.create({ _id: gone });
    const membersWhenOffered = [];
    const realOffer = ownershipTransferService.offerOrphanedPods;
    jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockImplementation(async (userId) => {
      membersWhenOffered.push((await Pod.findById(pod._id).lean()).members.map(String));
      return realOffer(userId);
    });

    await sweepAccountDeletions();

    // The person was already out of the pod when the offer was made.
    expect(membersWhenOffered).toEqual([[String(cy._id), String(dan._id)]]);

    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id), String(dan._id)]);
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ kind: 'pod', starter: 'system', status: 'pending' });
    expect(String(offers[0].fromUserId)).toBe(String(gone));
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
    expect(await AttentionItem.countDocuments({ recipientUserId: cy._id, 'source.type': 'ownership_transfer' })).toBe(1);
    expect((await Pod.findById(room._id).lean()).members.map(String)).toEqual([String(gone), String(agent._id)]);
  });

  const deletionWithAnInstall = async () => {
    const gone = new mongoose.Types.ObjectId();
    const cy = await person('cy');
    const pod = await Pod.create({ name: 'Team', type: 'chat', createdBy: gone, members: [gone, cy._id] });
    const install = await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: gone, status: 'active', version: '1.0.0',
    });
    await AccountDeletion.create({ _id: gone });
    return { gone, cy, pod, install };
  };

  it('a round whose membership pull fails offers nothing, still runs the other steps, and a later round offers', async () => {
    const { gone, cy, pod } = await deletionWithAnInstall();
    const realUpdateMany = Pod.updateMany.bind(Pod);
    let pullFailed = false;
    // Only the pull of the person from their pods fails, once.
    jest.spyOn(Pod, 'updateMany').mockImplementation((filter, update, ...rest) => {
      if (!pullFailed && update?.$pull?.members && String(update.$pull.members) === String(gone)) {
        pullFailed = true;
        return Promise.reject(new Error('store down'));
      }
      return realUpdateMany(filter, update, ...rest);
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    const connections = jest.spyOn(Integration, 'find');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(sweepAccountDeletions()).rejects.toThrow();

    expect(pullFailed).toBe(true);
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(gone), String(cy._id)]);
    expect(offer).not.toHaveBeenCalled();
    expect(await transferRecords()).toHaveLength(0);
    // The step just before the offers (their connections) still ran this round.
    expect(connections).toHaveBeenCalledWith(expect.objectContaining({ createdBy: String(gone) }));

    await sweepAccountDeletions();

    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id)]);
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it('an offer that throws holds back no cleanup, and the next round offers the pod', async () => {
    const { gone, cy, pod, install } = await deletionWithAnInstall();
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockRejectedValueOnce(new Error('store down'));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    // Logged, and the deletion doesn't fail.
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('pod handover offer failed'), String(gone), 'store down');

    expect(offer).toHaveBeenCalledWith(String(gone));
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id)]);
    expect((await AgentInstallation.findById(install._id).lean()).status).toBe('paused');
    expect(await transferRecords()).toHaveLength(0);

    await sweepAccountDeletions();
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it('an offer that stalls holds back no other account\'s cleanup; the next round offers both', async () => {
    const first = await deletionWithAnInstall();
    const second = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realOffer = ownershipTransferService.offerOrphanedPods;
    let secondWhenFirstOffered;
    // The first account's offer never settles, as a write stuck behind a lock,
    // and the round's bound runs out while it waits.
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockImplementation(async (userId) => {
      if (String(userId) !== String(first.gone)) return realOffer(userId);
      secondWhenFirstOffered = {
        install: (await AgentInstallation.findById(second.install._id).lean()).status,
        members: (await Pod.findById(second.pod._id).lean()).members.map(String),
      };
      spendRound();
      return new Promise(() => {});
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();

    // The second account's cleanup was done before the first offer started.
    expect(secondWhenFirstOffered).toEqual({ install: 'paused', members: [String(second.cy._id)] });
    // The stalled offer used up the round's bound, so the second waits a round.
    expect(offer.mock.calls.map(([userId]) => String(userId))).toEqual([String(first.gone)]);
    offer.mockRestore();

    await sweepAccountDeletions();

    const offered = (await transferRecords()).map((record) => String(record.fromUserId)).sort();
    expect(offered).toEqual([String(first.gone), String(second.gone)].sort());
  });

  it('an offer that stalls on every round never keeps a later account\'s offer waiting past the next round', async () => {
    const first = await deletionWithAnInstall();
    const second = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realOffer = ownershipTransferService.offerOrphanedPods;
    // The first account's offer never settles, round after round, and each
    // round's bound runs out while it waits.
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockImplementation(async (userId) => {
      if (String(userId) !== String(first.gone)) return realOffer(userId);
      spendRound();
      return new Promise(() => {});
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await sweepAccountDeletions();
    // The first round's bound went to the first account.
    expect(offer.mock.calls.map(([userId]) => String(userId))).toEqual([String(first.gone)]);
    await sweepAccountDeletions();
    // The second round tried the second account first, and offered its pod.
    expect(String(offer.mock.calls[1][0])).toBe(String(second.gone));
    const offered = (await transferRecords()).map((record) => String(record.fromUserId));
    expect(offered).toEqual([String(second.gone)]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('store down'))],
    // The round's bound runs out while it waits.
    ['stalls', (spendRound) => { spendRound(); return new Promise(() => {}); }],
  ])('a membership lookup that %s offers nothing and fails no cleanup; the next round offers', async (_how, lookup) => {
    const { gone, cy, install } = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realExists = Pod.exists.bind(Pod);
    let looked = false;
    // Only the offer pass's check that the person has left their pods.
    jest.spyOn(Pod, 'exists').mockImplementation((filter, ...rest) => {
      if (!looked && filter?.type?.$nin && String(filter.members) === String(gone)) {
        looked = true;
        return lookup(spendRound);
      }
      return realExists(filter, ...rest);
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();

    expect(looked).toBe(true);
    expect(offer).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('pod handover offer failed'), String(gone), expect.any(String));
    expect((await AgentInstallation.findById(install._id).lean()).status).toBe('paused');
    expect(await transferRecords()).toHaveLength(0);

    await sweepAccountDeletions();

    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it('a read of the offer order that stalls past the round\'s bound ends the round with no offer; the next round offers', async () => {
    const { gone, cy } = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realFind = AccountDeletion.find.bind(AccountDeletion);
    let stalled = false;
    // Only the read of the offer order, once: the round's bound runs out while it waits.
    jest.spyOn(AccountDeletion, 'find').mockImplementation((filter, ...rest) => {
      if (stalled || !filter?._id?.$in) return realFind(filter, ...rest);
      stalled = true;
      spendRound();
      const never = new Promise(() => {});
      const chain = {
        sort: () => chain, select: () => chain, lean: () => chain, exec: () => never, then: (...args) => never.then(...args),
      };
      return chain;
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(stalled).toBe(true);
    expect(offer).not.toHaveBeenCalled();

    await sweepAccountDeletions();
    expect(offer).toHaveBeenCalledWith(String(gone));
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it('an attempt stamp that stalls past the round\'s bound starts no offer; the next round offers', async () => {
    const { gone, cy } = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realUpdateOne = AccountDeletion.updateOne.bind(AccountDeletion);
    let stalled = false;
    // Only the stamp of the attempt, once: the round's bound runs out while it waits.
    jest.spyOn(AccountDeletion, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (stalled || !update?.$set?.podOffersTriedAt) return realUpdateOne(filter, update, ...rest);
      stalled = true;
      spendRound();
      const never = new Promise(() => {});
      return { exec: () => never, then: (...args) => never.then(...args) };
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(stalled).toBe(true);
    expect(offer).not.toHaveBeenCalled();

    await sweepAccountDeletions();
    expect(offer).toHaveBeenCalledWith(String(gone));
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it('a lease renewal that stalls past the round\'s bound stamps nothing and starts no offer; the next round offers', async () => {
    const { gone, cy } = await deletionWithAnInstall();
    let spendRound = () => {};
    let roundStarted = false;
    accountDeletionService.podOfferBound.runOut.mockImplementation(() => {
      roundStarted = true;
      const done = new Promise((resolve) => { spendRound = resolve; });
      return { done, cancel: () => {} };
    });
    // eslint-disable-next-line global-require
    const SchedulerHeartbeatLease = require('../../models/SchedulerHeartbeatLease');
    const realUpdateOne = SchedulerHeartbeatLease.updateOne.bind(SchedulerHeartbeatLease);
    let stalled = false;
    // Only the renewal inside the offer round, once: the bound runs out while it waits.
    jest.spyOn(SchedulerHeartbeatLease, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (stalled || !roundStarted || !update?.$set?.expiresAt) return realUpdateOne(filter, update, ...rest);
      stalled = true;
      spendRound();
      const never = new Promise(() => {});
      return { exec: () => never, then: (...args) => never.then(...args) };
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(stalled).toBe(true);
    expect(offer).not.toHaveBeenCalled();
    expect((await AccountDeletion.findById(gone).lean()).podOffersTriedAt).toBeUndefined();

    SchedulerHeartbeatLease.updateOne.mockRestore();
    await sweepAccountDeletions();
    expect(offer).toHaveBeenCalledWith(String(gone));
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });

  it.each([
    ['after', true],
    ['before', false],
  ])('a membership lookup that answers "none left" %s the round\'s bound offers only if it beat it', async (_when, late) => {
    const { gone, cy } = await deletionWithAnInstall();
    const spendRound = controlRounds();
    const realExists = Pod.exists.bind(Pod);
    let answer;
    let looked = false;
    // The offer pass's check that the person has left their pods answers
    // "none left", after the bound has run out or before it does.
    jest.spyOn(Pod, 'exists').mockImplementation((filter, ...rest) => {
      if (!looked && filter?.type?.$nin && String(filter.members) === String(gone)) {
        looked = true;
        if (!late) return Promise.resolve(null);
        spendRound();
        return new Promise((resolve) => { answer = () => resolve(null); });
      }
      return realExists(filter, ...rest);
    });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(looked).toBe(true);
    if (late) {
      // The round has moved on; the lookup answers now.
      answer();
      await new Promise((resolve) => { setImmediate(resolve); });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(offer).not.toHaveBeenCalled();
      expect(await transferRecords()).toHaveLength(0);
    } else {
      expect(offer).toHaveBeenCalledWith(String(gone));
      const offers = await transferRecords();
      expect(offers).toHaveLength(1);
      expect(String(offers[0].toUserId)).toBe(String(cy._id));
    }
  });

  it('an offer that stalls holds back no cleanup: the round gives up at its bound and the next round offers the pod', async () => {
    const { gone, cy, pod, install } = await deletionWithAnInstall();
    const spendRound = controlRounds();
    // Never settles, as a write stuck behind a lock, and the round's bound
    // runs out while it waits.
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockImplementationOnce(() => {
      spendRound();
      return new Promise(() => {});
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(sweepAccountDeletions()).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('pod handover offer failed'), String(gone), 'pod offers ran out of time');

    expect(offer).toHaveBeenCalledWith(String(gone));
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id)]);
    expect((await AgentInstallation.findById(install._id).lean()).status).toBe('paused');
    expect(await transferRecords()).toHaveLength(0);

    await sweepAccountDeletions();
    expect(await transferRecords()).toHaveLength(1);
  });

  it('a pod whose offer state can\'t be read gets no offer this round, and the next pod still gets its own', async () => {
    const gone = await person('gone');
    const cy = await person('cy');
    const first = await Pod.create({ name: 'First', type: 'chat', createdBy: gone._id, members: [cy._id] });
    const second = await Pod.create({ name: 'Second', type: 'chat', createdBy: gone._id, members: [cy._id] });
    const realFindOpen = transferRepo.findOpen;
    let failedFor;
    // The first pod read fails, whichever the loop takes first.
    jest.spyOn(transferRepo, 'findOpen').mockImplementation(async (targetKey) => {
      if (!failedFor) {
        failedFor = targetKey;
        throw new Error('store down');
      }
      return realFindOpen(targetKey);
    });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ownershipTransferService.offerOrphanedPods(String(gone._id))).resolves.toBe(1);
    expect(logged).toHaveBeenCalled();
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    const offeredPod = String(offers[0].podId);
    expect([String(first._id), String(second._id)]).toContain(offeredPod);
    expect(failedFor).not.toContain(offeredPod);
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
  });
});
