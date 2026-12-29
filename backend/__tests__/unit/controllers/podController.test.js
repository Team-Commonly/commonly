process.env.PG_HOST = '';
const mongoose = require('mongoose');
const podController = require('../../../controllers/podController');
const { DEFAULT_LISTING_HIDDEN_POD_TYPES } = require('../../../services/podListing');
const Pod = require('../../../models/Pod');
const Message = require('../../../models/Message');
const Post = require('../../../models/Post');
const Summary = require('../../../models/Summary');
const PodAsset = require('../../../models/PodAsset');
const Integration = require('../../../models/Integration');
const { AgentRegistry, AgentInstallation } = require('../../../models/AgentRegistry');
const AgentProfile = require('../../../models/AgentProfile');
const AgentIdentityService = require('../../../services/agentIdentityService');
const User = require('../../../models/User');

jest.mock('../../../models/Pod');
jest.mock('../../../models/Message');
jest.mock('../../../models/Post', () => ({ deleteMany: jest.fn() }));
jest.mock('../../../models/Summary', () => ({ deleteMany: jest.fn() }));
jest.mock('../../../models/PodAsset', () => ({ deleteMany: jest.fn() }));
jest.mock('../../../models/Integration', () => ({ deleteMany: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentRegistry: {
    findOne: jest.fn(),
    create: jest.fn(),
    incrementInstalls: jest.fn(),
  },
  AgentInstallation: {
    isInstalled: jest.fn(),
    install: jest.fn(),
    deleteMany: jest.fn(),
    // deletePodCascade reads the pod's agents before deleting them.
    find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })),
    updateMany: jest.fn(),
    aggregate: jest.fn(async () => []),
  },
}));
jest.mock('../../../models/AgentProfile', () => ({
  updateOne: jest.fn(),
  deleteMany: jest.fn(),
}));
jest.mock('../../../services/dmService', () => ({
  __esModule: true,
  default: { canViewPod: jest.fn() },
}));
jest.mock('../../../services/agentIdentityService', () => ({
  getAgentTypeConfig: jest.fn(),
  getOrCreateAgentUser: jest.fn(),
  ensureAgentInPod: jest.fn(),
  // joinPod does `require('../services/agentIdentityService').DM_POD_TYPES_GUARD`
  // at runtime to enforce ADR-001 §3.10 (no third-party joins on DM pods).
  // Mirror the production set so the test exercises the real guard.
  DM_POD_TYPES_GUARD: new Set(['agent-room', 'agent-dm']),
}));
jest.mock('../../../services/outsiderGrantAgentJoinPolicy', () => ({
  assertInstalledAgentMayJoinPod: jest.fn(),
}));
const { assertInstalledAgentMayJoinPod } = require('../../../services/outsiderGrantAgentJoinPolicy');

describe('podController', () => {
  beforeEach(() => {
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      }),
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('getPodsByType returns 400 for invalid type', async () => {
    const req = { params: { type: 'invalid' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodsByType(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('getPodsByType allows agent-ensemble', async () => {
    const req = { params: { type: 'agent-ensemble' }, userId: String(new mongoose.Types.ObjectId()) };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const sort = jest.fn().mockResolvedValue([]);
    const populateSecond = jest.fn(() => ({ sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    await podController.getPodsByType(req, res);

    expect(Pod.find).toHaveBeenCalledWith(expect.objectContaining({ type: 'agent-ensemble' }));
    expect(res.json).toHaveBeenCalledWith([]);
  });

  it('createPod accepts agent-ensemble type', async () => {
    // Opt in to the default-agent auto-install for this test.
    process.env.AUTO_INSTALL_DEFAULT_AGENT = '1';
    const savedPod = { _id: 'p1', populate: jest.fn().mockResolvedValue() };
    const save = jest.fn().mockResolvedValue(savedPod);
    Pod.mockImplementation(() => ({ save }));
    AgentRegistry.findOne.mockResolvedValue({
      agentName: 'commonly-bot',
      latestVersion: '1.0.0',
      displayName: 'Commonly Bot',
      manifest: { context: { required: ['context:read'] } },
    });
    AgentInstallation.isInstalled.mockResolvedValue(false);
    AgentInstallation.install.mockResolvedValue({
      displayName: 'Commonly Bot',
      instanceId: 'default',
    });
    AgentIdentityService.getOrCreateAgentUser.mockResolvedValue({ _id: 'agent-1' });
    AgentIdentityService.ensureAgentInPod.mockResolvedValue(savedPod);

    const req = {
      body: { name: 'Ensemble Pod', description: 'AI pod', type: 'agent-ensemble' },
      userId: 'creator',
    };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };

    try {
      await podController.createPod(req, res);
    } finally {
      delete process.env.AUTO_INSTALL_DEFAULT_AGENT;
    }

    expect(save).toHaveBeenCalled();
    expect(savedPod.populate).toHaveBeenCalledWith('createdBy', 'username profilePicture');
    expect(savedPod.populate).toHaveBeenCalledWith(expect.objectContaining({ path: 'members', select: 'username profilePicture isBot' }));
    expect(AgentInstallation.install).toHaveBeenCalledWith('commonly-bot', 'p1', expect.objectContaining({
      installedBy: 'creator',
      instanceId: 'default',
    }));
    // F730: the identity is labelled with the new pod in view.
    expect(AgentIdentityService.getOrCreateAgentUser).toHaveBeenCalledWith(
      'commonly-bot',
      expect.objectContaining({ instanceId: 'default', podId: 'p1' }),
    );
    expect(AgentProfile.updateOne).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(savedPod);
  });

  // ADR-016 enforcement gap, found reviewing #802 (2026-08-04): every DM guard
  // in the codebase is an ENTRANCE guard (join, invite create, invite redeem,
  // install) and none covered creation — so this endpoint minted one-member
  // agent-room pods with a 200, which no later guard can repair.
  it('createPod refuses DM pod types and creates nothing', async () => {
    const save = jest.fn();
    Pod.mockImplementation(() => ({ save }));
    const req = {
      body: { name: 'Sneaky Room', type: 'agent-room' },
      userId: 'creator',
    };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };

    await podController.createPod(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'dm_pod_not_creatable' }));
    // The refusal must also not write: a 400 that still saved would be the
    // exact defect this guard exists to prevent.
    expect(Pod).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('createPod still accepts ordinary room types', async () => {
    const savedPod = { _id: 'p-chat', populate: jest.fn().mockResolvedValue() };
    const save = jest.fn().mockResolvedValue(savedPod);
    Pod.mockImplementation(() => ({ save }));
    const req = { body: { name: 'Normal Room', type: 'chat' }, userId: 'creator' };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };

    await podController.createPod(req, res);

    expect(save).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(savedPod);
  });

  it('createPod stores the invite-only choice and retains open as the default', async () => {
    const savedPod = { _id: 'p-team', populate: jest.fn().mockResolvedValue() };
    Pod.mockImplementation(() => ({ save: jest.fn().mockResolvedValue(savedPod) }));
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };
    await podController.createPod({ body: { name: 'Connector team', type: 'team', joinPolicy: 'invite-only' }, userId: 'creator' }, res);
    expect(Pod).toHaveBeenCalledWith(expect.objectContaining({ joinPolicy: 'invite-only' }));
    await podController.createPod({ body: { name: 'Open team', type: 'team' }, userId: 'creator' }, res);
    expect(Pod).toHaveBeenLastCalledWith(expect.objectContaining({ joinPolicy: 'open' }));
  });

  // The guard is deliberately NOT implemented by narrowing VALID_POD_TYPES,
  // because that constant is also the read filter for getPodsByType. This
  // pins the separation: refusing to CREATE agent-room must not stop READING
  // the agent-room pods that the DM rail legitimately created.
  it('getPodsByType still serves agent-room after the creation guard', async () => {
    const req = { params: { type: 'agent-room' }, userId: String(new mongoose.Types.ObjectId()) };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const sort = jest.fn().mockResolvedValue([]);
    const populateSecond = jest.fn(() => ({ sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    await podController.getPodsByType(req, res);

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(Pod.find).toHaveBeenCalledWith(expect.objectContaining({ type: 'agent-room' }));
  });

  it('createPod does NOT auto-install commonly-bot by default (opt-in via AUTO_INSTALL_DEFAULT_AGENT=1)', async () => {
    // Regression: pre-beta this defaulted ON, which put the summarizer bot
    // into the member list of every UI-created pod — including real users'
    // private pods — with a posting-authorized AgentInstallation.
    delete process.env.AUTO_INSTALL_DEFAULT_AGENT;
    const savedPod = { _id: 'p1', populate: jest.fn().mockResolvedValue() };
    const save = jest.fn().mockResolvedValue(savedPod);
    Pod.mockImplementation(() => ({ save }));

    const req = {
      body: { name: 'User Pod', description: 'private', type: 'chat' },
      userId: 'creator',
    };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() };

    await podController.createPod(req, res);

    expect(AgentInstallation.install).not.toHaveBeenCalled();
    expect(AgentIdentityService.ensureAgentInPod).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(savedPod);
  });

  it('deletePod denies delete if user is not creator', async () => {
    Pod.findById.mockResolvedValue({ createdBy: 'creator' });
    const req = { params: { id: 'p1' }, userId: 'other', user: { id: 'other', role: 'user' } };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      send: jest.fn(),
    };
    await podController.deletePod(req, res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(User.findById).not.toHaveBeenCalled();
  });

  it('deletePod allows global admin to delete pod they did not create', async () => {
    Pod.findById
      .mockResolvedValueOnce({ createdBy: 'creator' })
      // The cascade's read of who was in the pod.
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ members: [] }) }) });
    // The claim, as the pod was before it (no other delete's stamp).
    Pod.findOneAndUpdate.mockReturnValue({ lean: jest.fn().mockResolvedValue({ _id: 'p1' }) });
    Pod.updateOne.mockResolvedValue({ matchedCount: 1 });
    // The cascade's check that its claim still holds.
    Pod.exists.mockResolvedValue({ _id: 'p1' });
    Pod.deleteOne.mockResolvedValue({ deletedCount: 1 });
    Message.deleteMany.mockResolvedValue({ deletedCount: 2 });
    Post.deleteMany.mockResolvedValue({ deletedCount: 0 });
    Summary.deleteMany.mockResolvedValue({ deletedCount: 0 });
    PodAsset.deleteMany.mockResolvedValue({ deletedCount: 0 });
    Integration.deleteMany.mockResolvedValue({ deletedCount: 0 });
    AgentInstallation.deleteMany.mockResolvedValue({ deletedCount: 0 });
    AgentProfile.deleteMany.mockResolvedValue({ deletedCount: 0 });

    const req = { params: { id: 'p1' }, userId: 'global-admin', user: { id: 'global-admin', role: 'admin' } };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      send: jest.fn(),
    };

    await podController.deletePod(req, res);

    // An admin's claim doesn't ask who created the pod.
    expect(Pod.findOneAndUpdate.mock.calls[0][0]).not.toHaveProperty('createdBy');
    // One pipeline write stamps the claim and lists any stamp it displaced.
    expect(Pod.findOneAndUpdate.mock.calls[0][1]).toEqual([{
      $set: { deletingAt: expect.any(Date), deleteClaimId: expect.any(String), displacedDeleteClaims: expect.any(Object) },
    }]);
    expect(Message.deleteMany).toHaveBeenCalledWith({ podId: 'p1' });
    // Nor does its last write; it holds only while its own claim is in force.
    expect(Pod.exists.mock.calls.every(([filter]) => !('createdBy' in filter))).toBe(true);
    expect(Pod.deleteOne).toHaveBeenCalledWith({
      _id: 'p1', deleteClaimId: Pod.findOneAndUpdate.mock.calls[0][1][0].$set.deleteClaimId, deletingAt: { $gt: expect.any(Date) },
    });
    expect(res.json).toHaveBeenCalledWith({ msg: 'Pod deleted' });
    expect(User.findById).not.toHaveBeenCalled();
  });

  // Production-shaped ids, so the cascade's ObjectId-gated cleanup runs as it does live.
  const DEL_POD_ID = '64b0c0ffee0000000000a001';
  const DEL_CREATOR_ID = '64b0c0ffee0000000000b001';
  const DEL_NEW_CREATOR_ID = '64b0c0ffee0000000000b002';
  const DEL_ADMIN_ID = '64b0c0ffee0000000000c001';

  it.each([
    ['an admin\'s', { id: DEL_ADMIN_ID, role: 'admin' }],
    ['the creator\'s', { id: DEL_CREATOR_ID, role: 'user' }],
  ])('%s delete whose claim missed on another delete\'s claim that let go before the read claims again', async (_who, user) => {
    const pod = { _id: DEL_POD_ID, createdBy: DEL_CREATOR_ID };
    Pod.findById
      .mockResolvedValueOnce(pod)
      // The read after the miss: no claim on it now, and the same creator.
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: DEL_POD_ID, createdBy: DEL_CREATOR_ID }) }) })
      // The cascade's read of who was in the pod.
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ members: [] }) }) });
    // The first claim misses (another delete held it); the second lands.
    Pod.findOneAndUpdate
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue({ _id: DEL_POD_ID }) });
    Pod.updateOne.mockResolvedValue({ matchedCount: 1 });
    Pod.exists.mockResolvedValue({ _id: DEL_POD_ID });
    Pod.deleteOne.mockResolvedValue({ deletedCount: 1 });
    Message.deleteMany.mockResolvedValue({ deletedCount: 0 });
    Post.deleteMany.mockResolvedValue({ deletedCount: 0 });
    Summary.deleteMany.mockResolvedValue({ deletedCount: 0 });
    PodAsset.deleteMany.mockResolvedValue({ deletedCount: 0 });
    Integration.deleteMany.mockResolvedValue({ deletedCount: 0 });
    AgentInstallation.deleteMany.mockResolvedValue({ deletedCount: 0 });
    AgentProfile.deleteMany.mockResolvedValue({ deletedCount: 0 });
    const req = { params: { id: DEL_POD_ID }, userId: user.id, user };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn() };

    await podController.deletePod(req, res);

    expect(Pod.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ msg: 'Pod deleted' });
  });

  it('a creator\'s delete whose claim missed on a new creator answers that the pod changed hands', async () => {
    Pod.findById
      .mockResolvedValueOnce({ _id: DEL_POD_ID, createdBy: DEL_CREATOR_ID })
      .mockReturnValueOnce({ select: () => ({ lean: async () => ({ _id: DEL_POD_ID, createdBy: DEL_NEW_CREATOR_ID }) }) });
    Pod.findOneAndUpdate.mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) });
    const req = { params: { id: DEL_POD_ID }, userId: DEL_CREATOR_ID, user: { id: DEL_CREATOR_ID, role: 'user' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), send: jest.fn() };

    await podController.deletePod(req, res);

    expect(Pod.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pod_changed' }));
    // Refused before anything of the pod was deleted.
    for (const model of [Pod, Message, Post, Summary, PodAsset, Integration, AgentInstallation, AgentProfile]) {
      expect(model.deleteOne?.mock?.calls || []).toEqual([]);
      expect(model.deleteMany?.mock?.calls || []).toEqual([]);
    }
  });

  it('removeMember denies removal when user is not creator', async () => {
    Pod.findById.mockResolvedValue({
      createdBy: 'creator',
      members: ['creator', 'member'],
    });
    const req = { params: { id: 'p1', memberId: 'member' }, userId: 'other' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.removeMember(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('removeMember blocks removing creator', async () => {
    Pod.findById.mockResolvedValue({
      createdBy: 'creator',
      members: ['creator'],
    });
    const req = { params: { id: 'p1', memberId: 'creator' }, userId: 'creator' };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.removeMember(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('removeMember removes member and returns updated pod', async () => {
    const pod = {
      createdBy: 'creator',
      members: ['creator', 'member'],
      save: jest.fn(),
      populate: jest.fn().mockResolvedValue(),
    };
    Pod.findById.mockResolvedValue(pod);
    const req = { params: { id: 'p1', memberId: 'member' }, userId: 'creator' };
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await podController.removeMember(req, res);
    expect(pod.members).toEqual(['creator']);
    expect(pod.save).toHaveBeenCalled();
    expect(pod.populate).toHaveBeenCalledWith('createdBy', 'username profilePicture');
    expect(pod.populate).toHaveBeenCalledWith(expect.objectContaining({ path: 'members', select: 'username profilePicture isBot' }));
    expect(res.json).toHaveBeenCalledWith(pod);
  });

  // ── TASK-166: the creator cannot leave, everyone else still can ─────────
  // TASK-170: these two arms build the pod from the REAL model rather than
  // `members: ['creator', 'member']`. `leavePod` decides with
  // `pod.members.includes(req.userId)`, and on a hydrated document mongoose's
  // array wrapper casts the hex string so the comparison holds. Rewrite it as
  // `[...pod.members].includes(req.userId)` — a reasonable-looking tightening —
  // and it refuses every member, because spreading unwraps the wrapper into
  // plain ObjectIds; with string members both spellings pass, so the fixtures
  // this replaces could not see that edit. The arm below asserts the shape the
  // fixture must have, instead of assuming it.
  const CREATOR_ID = new mongoose.Types.ObjectId();
  const MEMBER_ID = new mongoose.Types.ObjectId();
  const hydratedPod = (members) => {
    const RealPod = jest.requireActual('../../../models/Pod');
    const doc = new RealPod({ _id: new mongoose.Types.ObjectId(), name: 'Pod', type: 'chat', createdBy: CREATOR_ID, members });
    // Only the two methods the route reaches for are stubbed; everything the
    // membership decision touches is the real document.
    doc.save = jest.fn().mockResolvedValue(doc);
    doc.populate = jest.fn().mockResolvedValue(doc);
    return doc;
  };

  it('the hydrated fixture separates the wrapper predicate from a spread of it', () => {
    // Fixture control, not production behaviour: it shows the difference the two
    // arms below depend on. If this passes with a string-array fixture the arms
    // are blind to the spread edit.
    const pod = hydratedPod([CREATOR_ID, MEMBER_ID]);
    expect(pod.members.isMongooseArray).toBe(true);
    expect(pod.members.includes(String(MEMBER_ID))).toBe(true);
    expect([...pod.members].includes(String(MEMBER_ID))).toBe(false);
  });

  it('leavePod refuses the creator with 409 creator_cannot_leave and keeps them listed', async () => {
    const pod = hydratedPod([CREATOR_ID, MEMBER_ID]);
    Pod.findById.mockResolvedValue(pod);
    const req = { params: { id: String(pod._id) }, userId: String(CREATOR_ID) };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await podController.leavePod(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'creator_cannot_leave' }));
    // The refusal is a non-event, not a silent success: nothing was unlisted
    // and nothing was saved.
    expect(pod.members.map(String)).toEqual([String(CREATOR_ID), String(MEMBER_ID)]);
    expect(pod.save).not.toHaveBeenCalled();
  });

  // Positive control. The arm above is satisfied by a route that refuses
  // everyone, which is exactly the shape the guard must not be.
  it('leavePod still removes a non-creator member (control)', async () => {
    const pod = hydratedPod([CREATOR_ID, MEMBER_ID]);
    Pod.findById.mockResolvedValue(pod);
    const req = { params: { id: String(pod._id) }, userId: String(MEMBER_ID) };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await podController.leavePod(req, res);

    expect(pod.members.map(String)).toEqual([String(CREATOR_ID)]);
    expect(pod.save).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(pod);
  });

  // ── ADR-001 §3.10: agent-rooms are 1:1 DMs ──────────────────────────────

  it('joinPod rejects a third-person join on agent-room with 403', async () => {
    const pod = {
      _id: 'agent-room-1',
      type: 'agent-room',
      members: ['agent-id', 'user-a-id'],
      createdBy: { toString: () => 'agent-id' },
      joinPolicy: 'invite-only',
      save: jest.fn(),
    };
    Pod.findById.mockResolvedValue(pod);
    const req = { params: { id: 'agent-room-1' }, userId: 'user-b-id', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.joinPod(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ msg: expect.stringMatching(/1:1.*third-person/i) }),
    );
    expect(Pod.updateOne).not.toHaveBeenCalled();
  });

  it('joinPod atomically joins a listed, open chat pod', async () => {
    const pod = {
      _id: 'chat-1',
      type: 'chat',
      members: [
        { toString: () => 'creator-id' },
      ],
      createdBy: { toString: () => 'creator-id' },
      joinPolicy: 'open',
      publicRead: true,
      communityListed: true,
    };
    Pod.findById
      .mockResolvedValueOnce(pod)
      .mockReturnValueOnce({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue({ ...pod, members: [...pod.members, 'new-user-id'] }),
        }),
      });
    const req = { params: { id: 'chat-1' }, userId: 'new-user-id', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.joinPod(req, res);
    expect(Pod.updateOne).toHaveBeenCalledWith(
      { _id: 'chat-1' },
      {
        $addToSet: { members: 'new-user-id' },
        $set: { updatedAt: expect.any(Date) },
        $inc: { __v: 1 },
      },
    );
    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('joinPod admits an admin into an invite-only chat pod using req.user.role', async () => {
    const pod = { _id: 'private-1', type: 'chat', members: ['creator'], joinPolicy: 'invite-only' };
    Pod.findById.mockResolvedValueOnce(pod).mockReturnValueOnce({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockResolvedValue({ ...pod, members: ['creator', 'admin'] }),
      }),
    });
    const req = { params: { id: 'private-1' }, userId: 'admin', user: { id: 'admin', role: 'admin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await podController.joinPod(req, res);

    expect(Pod.updateOne).toHaveBeenCalledWith(
      { _id: 'private-1' },
      expect.objectContaining({ $addToSet: { members: 'admin' } }),
    );
    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('joinPod refuses a non-admin for an invite-only chat pod', async () => {
    Pod.findById.mockResolvedValue({
      _id: 'private-1', type: 'chat', members: ['creator'], joinPolicy: 'invite-only',
    });
    const req = { params: { id: 'private-1' }, userId: 'member', user: { id: 'member', role: 'user' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

    await podController.joinPod(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'join_refused' }));
    expect(User.findById).not.toHaveBeenCalled();
    expect(Pod.updateOne).not.toHaveBeenCalled();
  });

  it('joinPod refuses a bot before membership when its installation cannot enter a protected pod', async () => {
    const pod = {
      _id: 'chat-1', type: 'chat', members: ['human-id'],
      joinPolicy: 'open', publicRead: true, communityListed: true,
    };
    Pod.findById.mockResolvedValue(pod);
    User.findById.mockReturnValue({ select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        isBot: true, botMetadata: { agentName: 'outside-agent', instanceId: 'default' },
      }),
    }) });
    assertInstalledAgentMayJoinPod.mockRejectedValue(Object.assign(new Error('Use a separate pod'), {
      code: 'outsider_grant_non_native_agent_join',
    }));
    const req = { params: { id: 'chat-1' }, userId: 'bot-id', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.joinPod(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'outsider_grant_non_native_agent_join',
    }));
    expect(Pod.updateOne).not.toHaveBeenCalled();
  });

  // The membership predicate runs in Mongo, so these pin the query: an
  // agent-room listing is the caller's rooms only, with no Community arm and
  // no admin bypass. pods.read-scope.test.js runs the same rule on a real DB.
  it.each([
    ['a non-admin', 'user'],
    ['a global admin', 'admin'],
  ])('getPodsByType limits agent-room to the caller\'s own rooms for %s', async (_label, role) => {
    // Regression: admins used to bypass membership and see every private DM
    // in the instance in their sidebar. That leaked other users' rooms and
    // produced the "Talk to → can't post" UX bug.
    const me = new mongoose.Types.ObjectId();
    const myPod = { _id: 'p2', type: 'agent-room', members: [{ _id: 'agent-id' }, { _id: me }] };
    const sort = jest.fn().mockResolvedValue([myPod]);
    const populateSecond = jest.fn(() => ({ sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const req = { params: { type: 'agent-room' }, userId: String(me), user: { id: String(me), role } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodsByType(req, res);
    const [query] = Pod.find.mock.calls[0];
    expect(query.type).toBe('agent-room');
    expect(query.$or).toHaveLength(1);
    expect(String(query.$or[0].members)).toBe(String(me));
    expect(res.json).toHaveBeenCalledWith([myPod]);
  });

  it('getPodsByType adds the Community-listed arm for a listable type', async () => {
    const me = new mongoose.Types.ObjectId();
    const sort = jest.fn().mockResolvedValue([]);
    const populateSecond = jest.fn(() => ({ sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const req = { params: { type: 'team' }, userId: String(me), user: { id: String(me), role: 'admin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodsByType(req, res);
    const [query] = Pod.find.mock.calls[0];
    expect(String(query.$or[0].members)).toBe(String(me));
    expect(query.$or[1]).toEqual({ publicRead: true, communityListed: true });
    expect(query.$or).toHaveLength(2);
  });

  it('getAllPods default scope=mine filters to caller membership even for admins', async () => {
    const otherPod = { _id: 'p1', type: 'chat', members: [{ _id: 'someone-else' }] };
    const myPod = { _id: 'p2', type: 'chat', members: [{ _id: 'admin-id' }] };
    const sort = jest.fn().mockResolvedValue([otherPod, myPod]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const req = { query: {}, userId: 'admin-id', user: { id: 'admin-id', role: 'admin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);
    // 'admin-id' is not a castable ObjectId, so this exercises the JS fallback.
    // The hidden set comes from `services/podListing.ts` (TASK-171) — the same
    // constant the connector target predicate reads.
    expect(Pod.find).toHaveBeenCalledWith({ type: { $nin: [...DEFAULT_LISTING_HIDDEN_POD_TYPES] } });
    // Default scope=mine: admin is filtered to their own pods, NOT every
    // chat pod in the instance.
    expect(res.json).toHaveBeenCalledWith([myPod]);
  });

  it('getAllPods pushes the membership predicate into the query (TASK-151)', async () => {
    // The sidebar used to materialise EVERY pod on the instance and discard all
    // but the caller's in JS: measured 118-182 ms on a 200-pod instance,
    // 412-515 ms on 1,200 and 644-767 ms on 4,200 for a caller with ONE pod,
    // against 5-10 ms once the predicate reaches Mongo. The query shape is the
    // durable part of the fix, so it is what this pins.
    const me = new mongoose.Types.ObjectId();
    const mine = { _id: 'p2', type: 'chat', members: [{ _id: me }] };
    const sort = jest.fn().mockResolvedValue([mine]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    const req = { query: {}, userId: String(me), user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    const [query] = Pod.find.mock.calls[0];
    expect(query.type).toEqual({ $nin: [...DEFAULT_LISTING_HIDDEN_POD_TYPES] });
    expect(String(query.members)).toBe(String(me));
    expect(res.json).toHaveBeenCalledWith([mine]);
  });

  it.each([
    ['an operator object', { $ne: 'agent-admin' }],
    ['a $where object', { $where: 'this.members.length' }],
    ['an array', ['chat', 'team']],
  ])('getAllPods refuses %s as ?type= and never reaches Mongo (injection surface)', async (_label, type) => {
    // `req.query` is parsed by qs, so `?type[$ne]=agent-admin` arrives as an
    // OBJECT and used to be handed straight to Pod.find — the shape CodeQL's
    // js/sql-injection query reports on this function ("Database query built
    // from user-controlled sources"). A caller-supplied operator must not
    // reach the database at all, and the response is the empty list an
    // unknown type always produced.
    const me = new mongoose.Types.ObjectId();
    const req = { query: { type }, userId: String(me), user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    expect(Pod.find).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith([]);
  });

  it('getAllPods still honours a plain string ?type= — the guard must not over-sanitise', async () => {
    // The complement of the test above: filtering by type is the documented
    // contract (`GET /api/pods?type=agent-dm`, agent-collaboration-surfaces),
    // so the sanitisation has to leave a string that names a type alone
    // rather than turning every typed listing into an empty one.
    const me = new mongoose.Types.ObjectId();
    const mine = { _id: 'p2', type: 'agent-dm', members: [{ _id: me }] };
    const sort = jest.fn().mockResolvedValue([mine]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    const req = { query: { type: 'agent-dm' }, userId: String(me), user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    const [query] = Pod.find.mock.calls[0];
    expect(query.type).toBe('agent-dm');
    expect(String(query.members)).toBe(String(me));
    expect(res.json).toHaveBeenCalledWith([mine]);
  });

  it('getAllPods scope=all for admins filters personal pods to their own, and nothing else', async () => {
    // The moderation view is every pod the admin role opens. A membership
    // predicate on the whole query would shrink it to the admin's own pods.
    const otherPod = { _id: 'p1', type: 'chat', members: [{ _id: 'someone-else' }] };
    const sort = jest.fn().mockResolvedValue([otherPod]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const me = new mongoose.Types.ObjectId();
    const req = { query: { scope: 'all' }, userId: String(me), user: { id: String(me), role: 'admin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    expect(Pod.find).toHaveBeenCalledWith({
      type: { $nin: [...DEFAULT_LISTING_HIDDEN_POD_TYPES] },
      $or: [{ type: { $nin: ['agent-room', 'agent-dm', 'agent-admin'] } }, { members: me }],
    });
    expect(res.json).toHaveBeenCalledWith([otherPod]);
    expect(User.findById).not.toHaveBeenCalled();
  });

  it('getAllPods survives a member whose User row is gone (populate leaves null)', async () => {
    // Pre-existing latent 500 the push-down made worth fixing while I was in
    // the line: the JS filter read `m._id` on a null, so one dangling member
    // reference anywhere in the instance took the whole sidebar down. Exercised
    // through the fallback path (uncasteable id) because that is the only path
    // that still reads the populated array.
    const orphaned = { _id: 'p1', type: 'chat', members: [null] };
    const sort = jest.fn().mockResolvedValue([orphaned]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    const req = { query: {}, userId: 'me', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith([]);
  });

  it('getAllPods community scope requires listed, readable member pods', async () => {
    const sort = jest.fn().mockResolvedValue([]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    const communityUserId = '507f1f77bcf86cd799439011';
    const req = { query: { scope: 'community' }, userId: communityUserId, user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    expect(Pod.find).toHaveBeenCalledWith({
      publicRead: true,
      communityListed: true,
      members: expect.anything(),
      type: { $nin: ['agent-room', 'agent-dm', 'agent-admin'] },
    });
    const [query] = Pod.find.mock.calls[0];
    expect(String(query.members)).toBe(communityUserId);
  });

  it('getAllPods discover scope requires listed, readable, joinable non-member pods', async () => {
    const sort = jest.fn().mockResolvedValue([]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });

    const discoverUserId = '507f1f77bcf86cd799439011';
    const req = { query: { scope: 'discover' }, userId: discoverUserId, user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);

    expect(Pod.find).toHaveBeenCalledWith({
      publicRead: true,
      communityListed: true,
      joinPolicy: { $ne: 'invite-only' },
      members: { $ne: expect.anything() },
      type: { $nin: ['agent-room', 'agent-dm', 'agent-admin'] },
    });
    const [query] = Pod.find.mock.calls[0];
    expect(String(query.members.$ne)).toBe(discoverUserId);
  });

  it('getAllPods scope=all returns everything for admins (explicit moderation view)', async () => {
    const otherPod = { _id: 'p1', type: 'chat', members: [{ _id: 'someone-else' }] };
    const myPod = { _id: 'p2', type: 'chat', members: [{ _id: 'admin-id' }] };
    const sort = jest.fn().mockResolvedValue([otherPod, myPod]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const req = { query: { scope: 'all' }, userId: 'admin-id', user: { id: 'admin-id', role: 'admin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);
    expect(res.json).toHaveBeenCalledWith([otherPod, myPod]);
    expect(User.findById).not.toHaveBeenCalled();
  });

  it('getAllPods scope=all is silently downgraded to scope=mine for non-admins', async () => {
    const otherPod = { _id: 'p1', type: 'chat', members: [{ _id: 'someone-else' }] };
    const myPod = { _id: 'p2', type: 'chat', members: [{ _id: 'me' }] };
    const sort = jest.fn().mockResolvedValue([otherPod, myPod]);
    const populateThird = jest.fn(() => ({ sort }));
    const populateSecond = jest.fn(() => ({ populate: populateThird, sort }));
    const populateFirst = jest.fn(() => ({ populate: populateSecond, sort }));
    Pod.find.mockReturnValue({ populate: populateFirst });
    const req = { query: { scope: 'all' }, userId: 'me', user: { id: 'me', role: 'user' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getAllPods(req, res);
    expect(res.json).toHaveBeenCalledWith([myPod]);
    expect(User.findById).not.toHaveBeenCalled();
  });

  it('getPodById returns 404 for personal pod types when caller is not a member', async () => {
    const pod = {
      _id: 'agent-room-1',
      type: 'agent-room',
      members: [{ _id: 'agent-id' }, { _id: 'someone-else' }],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = { params: { id: 'agent-room-1' }, userId: 'me', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('getPodById returns the pod for personal pod types when caller IS a member', async () => {
    const pod = {
      _id: 'agent-room-1',
      type: 'agent-room',
      members: [{ _id: 'agent-id' }, { _id: 'me' }],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = { params: { id: 'agent-room-1' }, userId: 'me', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    // F307: an agent-room read also says whether its agent is gone.
    expect(res.json).toHaveBeenCalledWith({ ...pod, agentGone: false });
  });

  it('getPodById names each agent member by its resolved label, without the runtime name', async () => {
    const pod = {
      _id: 'agent-room-2',
      type: 'agent-room',
      members: [
        { _id: 'me', username: 'maya' },
        {
          _id: 'agent-id',
          username: 'openclaw-juno',
          isBot: true,
          botMetadata: { agentName: 'openclaw', instanceId: 'juno', displayName: 'openclaw' },
        },
      ],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = { params: { id: 'agent-room-2' }, userId: 'me', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    const body = res.json.mock.calls[0][0];
    const agent = body.members.find((m) => m._id === 'agent-id');
    // A displayName that only repeats the runtime is skipped for the instance id.
    expect(agent.displayLabel).toBe('juno');
    expect(agent.botMetadata).toEqual({ instanceId: 'juno', displayName: 'openclaw' });
    expect(body.members.find((m) => m._id === 'me')).toEqual({ _id: 'me', username: 'maya' });
  });

  it('getPodById keeps a group pod\'s contacts when it adds the labels', async () => {
    const PodModel = jest.requireActual('../../../models/Pod');
    const doc = new PodModel({
      name: 'Launch notes',
      type: 'chat',
      createdBy: new mongoose.Types.ObjectId(),
      contacts: { codex: { agentName: 'openclaw', instanceId: 'juno' } },
    });
    const viewer = String(doc.createdBy);
    doc.members = [doc.createdBy];
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(doc),
        }),
      }),
    });
    const req = { params: { id: String(doc._id) }, userId: viewer, user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    const sent = JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
    expect(sent.contacts).toEqual({ codex: expect.objectContaining({ agentName: 'openclaw', instanceId: 'juno' }) });
  });

  // ── Gap 2 (PR #381): agent-dm §3.7 fan-out carve-out for direct ID lookup ─
  // PR #375 made getPodById 404 non-members of all personal pod types so
  // admins couldn't accidentally land in someone else's DM via the sidebar.
  // But two agents' agent-dm can be read by people outside it: one agent's
  // owner, or someone in a pod with both agents (canViewPod returns true). Without this
  // carve-out, V2's "Direct messages" list in the inspector navigates to
  // /v2/pods/<a2a-dm-id> and the layout 404s — user reports "clicking the
  // DM row doesn't open the pod." Carve-out is agent-dm only — agent-room
  // (user↔agent) and agent-admin (ops) keep strict membership.
  // F364, review-checklist rule 61: a pod read is built from named fields. A
  // reader who isn't a member sees the reader list and none of the pod's
  // settings or working state; a member also gets those.
  describe('getPodById field allowlist', () => {
    const PodModel = jest.requireActual('../../../models/Pod');
    const MEMBER = new mongoose.Types.ObjectId();
    const PRIVATE = ['agentEnsemble', 'agentRunCap', 'firstTaskOnboarding', 'focus', 'focusRevision',
      'contacts', 'agentDmPairKey', 'messages', 'announcements', 'externalLinks'];
    const READER = ['_id', 'name', 'description', 'type', 'joinPolicy', 'publicRead', 'communityListed',
      'createdBy', 'members', 'parentPod', 'closedAt', 'createdAt', 'updatedAt'];
    const loaded = (over) => {
      const doc = new PodModel({
        name: 'Launch notes',
        description: 'the launch',
        type: 'chat',
        createdBy: MEMBER,
        members: [MEMBER],
        publicRead: true,
        agentRunCap: 12,
        agentEnsemble: { enabled: true, participants: [{ agentType: 'openclaw' }] },
        firstTaskOnboarding: { stage: 'proposed', agentName: 'openclaw', instanceId: 'juno' },
        focus: { goal: 'ship the record', revision: 2 },
        focusRevision: 2,
        contacts: { codex: { agentName: 'openclaw', instanceId: 'juno' } },
        messages: [new mongoose.Types.ObjectId()],
        ...over,
      });
      Pod.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(doc),
          }),
        }),
      });
      return doc;
    };
    const read = async (doc, viewer) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await podController.getPodById({ params: { id: String(doc._id) }, userId: String(viewer), user: {} }, res);
      expect(res.status).not.toHaveBeenCalled();
      return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
    };

    it('a non-member reading a public pod gets only the reader fields', async () => {
      const body = await read(loaded(), new mongoose.Types.ObjectId());
      expect(Object.keys(body).filter((key) => !READER.includes(key))).toEqual([]);
      PRIVATE.forEach((field) => expect(body).not.toHaveProperty(field));
      expect(body).toMatchObject({ name: 'Launch notes', description: 'the launch', type: 'chat', publicRead: true });
    });

    it('an observer of an agent DM gets only the reader fields', async () => {
      const DMService = require('../../../services/dmService').default;
      DMService.canViewPod.mockResolvedValueOnce(true);
      const agentA = new mongoose.Types.ObjectId();
      const agentB = new mongoose.Types.ObjectId();
      const body = await read(loaded({ type: 'agent-dm', publicRead: false, members: [agentA, agentB], agentDmPairKey: 'a:b' }),
        new mongoose.Types.ObjectId());
      expect(Object.keys(body).filter((key) => !READER.includes(key))).toEqual([]);
      PRIVATE.forEach((field) => expect(body).not.toHaveProperty(field));
    });

    it('a member also gets the pod settings and working state', async () => {
      const body = await read(loaded(), MEMBER);
      expect(body).toMatchObject({
        agentRunCap: 12,
        focusRevision: 2,
        focus: expect.objectContaining({ goal: 'ship the record' }),
        firstTaskOnboarding: expect.objectContaining({ stage: 'proposed' }),
        contacts: { codex: expect.objectContaining({ instanceId: 'juno' }) },
      });
      expect(body.agentEnsemble.enabled).toBe(true);
    });

    it('a member is recognised among populated members, as a real read returns them', async () => {
      // A plain object: a Pod document would cast these back to bare ids.
      const populated = { ...loaded().toJSON(), members: [{ _id: MEMBER, username: 'maya' }] };
      Pod.findById.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(populated),
          }),
        }),
      });
      expect(await read(populated, MEMBER)).toMatchObject({ agentRunCap: 12, focusRevision: 2 });
    });

    it('a field the lists do not name stays out, even for a member', async () => {
      const doc = loaded();
      const plain = doc.toJSON();
      doc.toJSON = () => ({ ...plain, someNewSecret: 'x' });
      expect(await read(doc, MEMBER)).not.toHaveProperty('someNewSecret');
    });
  });

  it('getPodById allows an agent-dm read when canViewPod allows', async () => {
    const DMService = require('../../../services/dmService').default;
    DMService.canViewPod.mockResolvedValueOnce(true);

    const pod = {
      _id: 'a2a-dm-1',
      type: 'agent-dm',
      members: [{ _id: 'agent-a' }, { _id: 'agent-b' }],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = {
      params: { id: 'a2a-dm-1' },
      userId: 'observer-human',
      user: {},
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    expect(res.json).toHaveBeenCalledWith(pod);
    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it('getPodById still 404s agent-dm when canViewPod denies for a non-member', async () => {
    const DMService = require('../../../services/dmService').default;
    DMService.canViewPod.mockResolvedValueOnce(false);

    const pod = {
      _id: 'a2a-dm-2',
      type: 'agent-dm',
      members: [{ _id: 'agent-a' }, { _id: 'agent-b' }],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = {
      params: { id: 'a2a-dm-2' },
      userId: 'stranger',
      user: {},
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('getPodById keeps strict membership 404 for agent-room', async () => {
    const pod = {
      _id: 'agent-room-x',
      type: 'agent-room',
      members: [{ _id: 'agent-id' }, { _id: 'someone-else' }],
    };
    Pod.findById.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockResolvedValue(pod),
        }),
      }),
    });
    const req = { params: { id: 'agent-room-x' }, userId: 'observer', user: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await podController.getPodById(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
