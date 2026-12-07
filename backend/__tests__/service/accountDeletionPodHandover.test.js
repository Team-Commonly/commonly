// F659: deleting an account offers each pod the person created to the
// earliest-joined person still in it. The sweep pulls the person from the
// pods' members first, so the offer never goes back to them, and an offer
// that throws never fails the deletion: the steps after it still run.
//
// Pod, User, AttentionItem, AgentInstallation and AccountDeletion run on
// memory Mongo; the handover records on an in-memory Postgres holding only
// their table (migration 0036).
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const { startOwnershipTransferStore } = require('../utils/ownershipTransferStore');

const mockDbPg = { pool: null };
jest.mock('../../config/db-pg', () => mockDbPg);
jest.mock('../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: jest.fn().mockResolvedValue(0) }));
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
const { AgentInstallation } = require('../../models/AgentRegistry');
const ownershipTransferService = require('../../services/ownershipTransferService');
const { sweepAccountDeletions } = require('../../services/accountDeletionService');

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

  const transferRecords = async () => {
    const { rows } = await mockDbPg.pool.query('SELECT id FROM ownership_transfers');
    return Promise.all(rows.map((row) => transferRepo.findById(row.id)));
  };

  it('pulls the person from the pod, then offers it to the earliest-joined person still in it', async () => {
    const gone = new mongoose.Types.ObjectId();
    const cy = await person('cy');
    const dan = await person('dan');
    const pod = await Pod.create({ name: 'Team', type: 'chat', createdBy: gone, members: [gone, cy._id, dan._id] });
    await AccountDeletion.create({ _id: gone });

    await sweepAccountDeletions();

    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id), String(dan._id)]);
    const offers = await transferRecords();
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ kind: 'pod', starter: 'system', status: 'pending' });
    expect(String(offers[0].fromUserId)).toBe(String(gone));
    expect(String(offers[0].toUserId)).toBe(String(cy._id));
    expect(await AttentionItem.countDocuments({ recipientUserId: cy._id, 'source.type': 'ownership_transfer' })).toBe(1);
  });

  it('an offer that throws doesn\'t fail the deletion, and the steps after it still run', async () => {
    const gone = new mongoose.Types.ObjectId();
    const cy = await person('cy');
    const pod = await Pod.create({ name: 'Team', type: 'chat', createdBy: gone, members: [gone, cy._id] });
    const install = await AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: gone, status: 'active', version: '1.0.0',
    });
    await AccountDeletion.create({ _id: gone });
    const offer = jest.spyOn(ownershipTransferService, 'offerOrphanedPods').mockRejectedValueOnce(new Error('store down'));

    await expect(sweepAccountDeletions()).resolves.toBeUndefined();

    expect(offer).toHaveBeenCalledWith(String(gone));
    expect((await Pod.findById(pod._id).lean()).members.map(String)).toEqual([String(cy._id)]);
    // The installs they made are paused, a step that runs after the offer.
    expect((await AgentInstallation.findById(install._id).lean()).status).toBe('paused');
    expect(await transferRecords()).toHaveLength(0);
  });
});
