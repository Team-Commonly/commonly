// This fixture stubs User and auth; real lock/authorization behavior is tested
// across Mongo in service/adminRoleConcurrency.test.js.
jest.mock('../../../repositories/recordChainRepository', () => ({ deleteOpeningsFor: jest.fn().mockResolvedValue(0) }));
jest.mock('../../../models/AccountDeletion', () => ({
  updateOne: jest.fn().mockResolvedValue({}), exists: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../../services/accountDeletionState', () => ({ dropReceiptIfNotLeaving: async () => {} }));
// F718: the pods to check go into the receipt in the same write.
jest.mock('../../../services/soloPodService', () => ({ candidatePodIdsOf: jest.fn().mockResolvedValue(['pod-a']) }));
// Likewise the connections whose pods are told they ended.
jest.mock('../../../services/departedConnections', () => ({
  connectionsToAnnounceFor: jest.fn().mockResolvedValue([{ connectionId: 'c-1', type: 'slack', podIds: ['pod-a'] }]),
}));
// And the agents whose settings go with them.
jest.mock('../../../services/departedAgentSettings', () => ({
  agentsWithUnrecordedSettings: jest.fn().mockResolvedValue([{ agentName: 'forge', instanceId: 'default' }]),
}));
jest.mock('../../../services/adminUserMutationService', () => ({
  withAdminUserMutation: (_actor, operation) => operation(() => {}),
  AdminUserMutationError: class extends Error {},
}));

jest.mock('../../../middleware/auth', () => (req, _res, next) => {
  req.user = req.user || { id: 'admin-1' };
  req.userId = req.user.id;
  next();
});
jest.mock('../../../middleware/adminAuth', () => (_req, _res, next) => next());

jest.mock('../../../models/User', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  updateOne: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../../../models/InvitationCode', () => ({
  updateMany: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../../models/WaitlistRequest', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('axios', () => ({
  post: jest.fn(),
}));
const mockCancel = jest.fn();
jest.mock('../../../services/billingService', () => {
  const { cancelSubscriptionForDeletion } = jest.requireActual('../../../services/billingService');
  const client = () => ({ subscriptions: { cancel: mockCancel } });
  return { cancelSubscriptionForDeletion: (userId, billing) => cancelSubscriptionForDeletion(userId, billing, client) };
});

// The delete route reads the person's hosted connections before it removes
// them (`routes/admin/users.ts`). This suite drives the handlers with every
// model mocked and no database, so the read has to be answered here too — and
// answering it with "no rows" is what keeps these arms about the route's own
// branches. The refusal itself is pinned service-tier, against a real mongod
// (`__tests__/service/adminPauseLeavesHostedRow.test.js`).
jest.mock('../../../models/Integration', () => ({
  find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })),
}));

const axios = require('axios');
const User = require('../../../models/User');
const AccountDeletion = require('../../../models/AccountDeletion');
const { deleteOpeningsFor } = require('../../../repositories/recordChainRepository');
const InvitationCode = require('../../../models/InvitationCode');
const WaitlistRequest = require('../../../models/WaitlistRequest');
const router = require('../../../routes/admin/users');

function getRouteHandler(path, method) {
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === path && entry.route.methods[method],
  );
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('admin users routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('searches users for the literal text, whatever it holds, up to 200 characters', async () => {
    const handler = getRouteHandler('/', 'get');
    User.find.mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [] }) }) });
    const searched = async (q) => {
      User.find.mockClear();
      await handler({ query: { q } }, createRes());
      return User.find.mock.calls[0][0].$or.map((arm) => Object.values(arm)[0].$regex);
    };

    const [username, email] = await searched('a.b+(');
    expect(email).toBe(username);
    expect(new RegExp(username, 'i').test('xA.B+(x')).toBe(true);
    expect(new RegExp(username, 'i').test('axb+(')).toBe(false);
    expect((await searched('a'.repeat(500)))[0]).toHaveLength(200);
  });

  it('lists users for admin', async () => {
    const handler = getRouteHandler('/', 'get');
    const req = { query: {} };
    const res = createRes();
    User.find.mockReturnValue({
      select: () => ({
        sort: () => ({
          lean: () => Promise.resolve([
            {
              _id: 'u1',
              username: 'alice',
              email: 'a@example.com',
              role: 'user',
              verified: true,
            },
          ]),
        }),
      }),
    });

    await handler(req, res);

    expect(User.find).toHaveBeenCalledWith({});
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        total: 1,
        users: [
          expect.objectContaining({
            id: 'u1',
            username: 'alice',
          }),
        ],
      }),
    );
  });

  it('deletes a non-bot user', async () => {
    const handler = getRouteHandler('/:userId', 'delete');
    const req = {
      params: { userId: '000000000000000000000002' },
      user: { id: 'admin-1' },
    };
    const res = createRes();
    const target = {
      _id: '000000000000000000000002',
      role: 'user',
      isBot: false,
    };
    User.findById.mockResolvedValue(target);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    User.findOneAndDelete.mockResolvedValue(target);

    await handler(req, res);

    const claim = User.updateOne.mock.calls[0];
    expect(claim[0]).toEqual({ _id: target._id, accountDeletionRequestedAt: { $exists: false } });
    expect(User.findOneAndDelete).toHaveBeenCalledWith({
      _id: target._id, accountDeletionRequestedAt: claim[1].$set.accountDeletionRequestedAt,
    });
    expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    // The receipt is durable before the row goes; the ids go once the row has.
    expect(AccountDeletion.updateOne).toHaveBeenCalledWith({ _id: target._id }, {
      $setOnInsert: {
        createdAt: expect.any(Date), soloPodsDue: true, soloPodIds: ['pod-a'], memoryDue: true, personRecordsDue: true,
        connectionsDue: true, connectionsToAnnounce: [{ connectionId: 'c-1', type: 'slack', podIds: ['pod-a'] }],
        agentsToClear: [{ agentName: 'forge', instanceId: 'default' }],
      },
    }, { upsert: true });
    expect(AccountDeletion.updateOne.mock.invocationCallOrder[0]).toBeLessThan(User.findOneAndDelete.mock.invocationCallOrder[0]);
    expect(deleteOpeningsFor).toHaveBeenCalledWith(target._id);
    expect(User.findOneAndDelete.mock.invocationCallOrder[0]).toBeLessThan(deleteOpeningsFor.mock.invocationCallOrder[0]);
  });

  it('leaves a person it refuses to delete with their ids and no receipt', async () => {
    const handler = getRouteHandler('/:userId', 'delete');
    const target = { _id: '000000000000000000000002', role: 'user', isBot: false };
    User.findById.mockResolvedValue(target);
    // A self-deletion's billing preflight holds the row.
    User.updateOne.mockResolvedValue({ matchedCount: 0 });
    const res = createRes();

    await handler({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ACCOUNT_CHANGED' }));
    expect(deleteOpeningsFor).not.toHaveBeenCalled();
    expect(AccountDeletion.updateOne).not.toHaveBeenCalled();
    expect(User.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('hands the person back if the receipt can\'t be written', async () => {
    const handler = getRouteHandler('/:userId', 'delete');
    const target = { _id: '000000000000000000000002', role: 'user', isBot: false };
    User.findById.mockResolvedValue(target);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    AccountDeletion.updateOne.mockRejectedValueOnce(new Error('store unavailable'));
    const res = createRes();

    await handler({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    const claimedAt = User.updateOne.mock.calls[0][1].$set.accountDeletionRequestedAt;
    expect(User.updateOne).toHaveBeenLastCalledWith(
      { _id: target._id, accountDeletionRequestedAt: claimedAt },
      { $unset: { accountDeletionRequestedAt: 1, accountDeletionByAdmin: 1 } },
    );
    expect(User.findOneAndDelete).not.toHaveBeenCalled();
    expect(deleteOpeningsFor).not.toHaveBeenCalled();
  });

  // F850: past the receipt the deletion is decided. Handing the person back
  // would let the sweep clear a live person's records.
  it('keeps the claim if their invitation request can\'t be cleared, so the sweep finishes', async () => {
    const handler = getRouteHandler('/:userId', 'delete');
    const target = {
      _id: '000000000000000000000002', role: 'user', isBot: false, email: 'ada@example.test',
    };
    User.findById.mockResolvedValue(target);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    InvitationCode.updateMany.mockRejectedValueOnce(new Error('store unavailable'));
    const res = createRes();

    await handler({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(AccountDeletion.updateOne.mock.invocationCallOrder[0])
      .toBeLessThan(InvitationCode.updateMany.mock.invocationCallOrder[0]);
    expect(User.updateOne).toHaveBeenCalledTimes(1);
    expect(User.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('carries on when the save reports an error but the receipt is there', async () => {
    const target = { _id: '000000000000000000000002', role: 'user', isBot: false };
    User.findById.mockResolvedValue(target);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    User.findOneAndDelete.mockResolvedValue(target);
    AccountDeletion.updateOne.mockRejectedValueOnce(new Error('reply lost'));
    AccountDeletion.exists.mockResolvedValueOnce({ _id: target._id });
    const res = createRes();

    await getRouteHandler('/:userId', 'delete')({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    // Only the claim: nothing hands the person back.
    expect(User.updateOne).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim for the sweep when the receipt can\'t be read back', async () => {
    const target = { _id: '000000000000000000000002', role: 'admin', isBot: false };
    User.findById.mockResolvedValue(target);
    User.countDocuments.mockResolvedValue(2);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    AccountDeletion.updateOne.mockRejectedValueOnce(new Error('store unavailable'));
    AccountDeletion.exists.mockRejectedValueOnce(new Error('store unavailable'));
    const res = createRes();

    await getRouteHandler('/:userId', 'delete')({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(User.updateOne).toHaveBeenCalledTimes(1);
    expect(User.updateOne.mock.calls[0][1].$set).toMatchObject({ accountDeletionByAdmin: true });
    expect(User.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('answers success when the row went but the ids didn\'t: the receipt lets the sweep finish', async () => {
    const handler = getRouteHandler('/:userId', 'delete');
    const target = { _id: '000000000000000000000002', role: 'user', isBot: false };
    User.findById.mockResolvedValue(target);
    User.updateOne.mockResolvedValue({ matchedCount: 1 });
    User.findOneAndDelete.mockResolvedValue(target);
    deleteOpeningsFor.mockRejectedValueOnce(new Error('store unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = createRes();

    await handler({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

    expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    expect(AccountDeletion.updateOne).toHaveBeenCalled();
    warn.mockRestore();
  });

  describe('a user with a subscription', () => {
    const target = {
      _id: '000000000000000000000002', role: 'user', isBot: false,
      billing: { subscriptionId: 'sub_1', subscriptionStatus: 'active' },
    };
    beforeEach(() => {
      User.findById.mockResolvedValue(target);
      User.updateOne.mockResolvedValue({ matchedCount: 1 });
      User.findOneAndDelete.mockResolvedValue(target);
    });

    it('cancels it after the claim and before the receipt', async () => {
      mockCancel.mockResolvedValueOnce({ id: 'sub_1', status: 'canceled' });
      const res = createRes();
      await getRouteHandler('/:userId', 'delete')({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

      expect(mockCancel).toHaveBeenCalledWith('sub_1', {}, expect.objectContaining({
        idempotencyKey: `account-deletion-${target._id}-sub_1`,
      }));
      expect(User.updateOne.mock.invocationCallOrder[0]).toBeLessThan(mockCancel.mock.invocationCallOrder[0]);
      expect(mockCancel.mock.invocationCallOrder[0]).toBeLessThan(AccountDeletion.updateOne.mock.invocationCallOrder[0]);
      expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    });

    it('refuses, writes no receipt and hands the person back when the cancel fails', async () => {
      mockCancel.mockRejectedValueOnce(new Error('stripe unavailable'));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const res = createRes();
      await getRouteHandler('/:userId', 'delete')({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'BILLING_CANCEL_FAILED' }));
      const claimedAt = User.updateOne.mock.calls[0][1].$set.accountDeletionRequestedAt;
      expect(User.updateOne).toHaveBeenLastCalledWith(
        { _id: target._id, accountDeletionRequestedAt: claimedAt },
        { $unset: { accountDeletionRequestedAt: 1, accountDeletionByAdmin: 1 } },
      );
      expect(AccountDeletion.updateOne).not.toHaveBeenCalled();
      expect(User.findOneAndDelete).not.toHaveBeenCalled();
      expect(deleteOpeningsFor).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('leaves a subscription that is already cancelled alone', async () => {
      User.findById.mockResolvedValue({ ...target, billing: { subscriptionId: 'sub_1', subscriptionStatus: 'canceled' } });
      const res = createRes();
      await getRouteHandler('/:userId', 'delete')({ params: { userId: target._id }, user: { id: 'admin-1' } }, res);
      expect(mockCancel).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith({ message: 'User deleted successfully' });
    });
  });

  it('updates a user role', async () => {
    const handler = getRouteHandler('/:userId/role', 'patch');
    const req = {
      params: { userId: '000000000000000000000002' },
      body: { role: 'admin' },
      user: { id: 'admin-1' },
    };
    const res = createRes();
    const target = {
      _id: '000000000000000000000002',
      username: 'bob',
      email: 'b@example.com',
      role: 'user',
      verified: true,
      save: jest.fn().mockResolvedValue(true),
    };
    User.findById.mockResolvedValue(target);
    User.findOneAndDelete.mockResolvedValue(target);
    User.findOneAndUpdate.mockResolvedValue({ ...target, role: 'admin' });

    await handler(req, res);

    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: '000000000000000000000002', accountDeletionRequestedAt: { $exists: false } },
      { $set: { role: 'admin' } }, { returnDocument: 'after' },
    );
    expect(target.save).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'User role updated successfully',
        user: expect.objectContaining({ id: '000000000000000000000002', role: 'admin' }),
      }),
    );
  });

  it('creates invitation code', async () => {
    const handler = getRouteHandler('/invitations', 'post');
    const req = {
      user: { id: 'admin-1' },
      body: {
        code: 'team-001',
        maxUses: 3,
        note: 'design partner',
      },
    };
    const res = createRes();
    InvitationCode.findOne.mockResolvedValue(null);
    InvitationCode.create.mockResolvedValue({ _id: 'inv-1' });
    InvitationCode.findById.mockReturnValue({
      populate: () => ({
        lean: () => Promise.resolve({
          _id: 'inv-1',
          code: 'TEAM-001',
          maxUses: 3,
          useCount: 0,
          isActive: true,
          note: 'design partner',
          createdBy: { _id: 'admin-1', username: 'admin', email: 'admin@test.com' },
        }),
      }),
    });

    await handler(req, res);

    expect(InvitationCode.create).toHaveBeenCalledWith(expect.objectContaining({
      code: 'TEAM-001',
      maxUses: 3,
      createdBy: 'admin-1',
    }));
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('revokes invitation code', async () => {
    const handler = getRouteHandler('/invitations/:invitationId/revoke', 'post');
    const req = { params: { invitationId: 'inv-1' } };
    const res = createRes();
    InvitationCode.findByIdAndUpdate.mockReturnValue({
      populate: () => Promise.resolve({
        _id: 'inv-1',
        code: 'TEAM-001',
        maxUses: 1,
        useCount: 0,
        isActive: false,
        createdBy: { _id: 'admin-1', username: 'admin', email: 'admin@test.com' },
      }),
    });

    await handler(req, res);

    expect(InvitationCode.findByIdAndUpdate).toHaveBeenCalledWith(
      'inv-1',
      { $set: { isActive: false } },
      { returnDocument: 'after' },
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Invitation code revoked',
      }),
    );
  });

  it('lists waitlist requests', async () => {
    const handler = getRouteHandler('/waitlist', 'get');
    const req = { query: {} };
    const res = createRes();
    WaitlistRequest.find.mockReturnValue({
      populate: () => ({
        populate: () => ({
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: () => Promise.resolve([
                  {
                    _id: 'w1',
                    email: 'wait@example.com',
                    status: 'pending',
                  },
                ]),
              }),
            }),
          }),
        }),
      }),
    });
    WaitlistRequest.countDocuments.mockResolvedValue(1);

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 1,
        limit: 20,
        totalPages: 1,
        total: 1,
        requests: [expect.objectContaining({ id: 'w1', email: 'wait@example.com' })],
      }),
    );
  });

  it('lists invitation codes with pagination metadata', async () => {
    const handler = getRouteHandler('/invitations', 'get');
    const req = { query: { page: '2', limit: '5' } };
    const res = createRes();
    InvitationCode.find.mockReturnValue({
      populate: () => ({
        sort: () => ({
          skip: () => ({
            limit: () => ({
              lean: () => Promise.resolve([
                {
                  _id: 'inv-1',
                  code: 'CM-12345678',
                  maxUses: 1,
                  useCount: 0,
                  isActive: true,
                },
              ]),
            }),
          }),
        }),
      }),
    });
    InvitationCode.countDocuments.mockResolvedValue(6);

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 2,
        limit: 5,
        total: 6,
        totalPages: 2,
        invitations: [expect.objectContaining({ id: 'inv-1', code: 'CM-12345678' })],
      }),
    );
  });

  it('sends invitation email for waitlist request', async () => {
    process.env.SMTP2GO_API_KEY = 'test-key';
    process.env.SMTP2GO_FROM_EMAIL = 'support@commonly.me';
    process.env.FRONTEND_URL = 'https://app-dev.commonly.me';

    const handler = getRouteHandler('/waitlist/:requestId/send-invitation', 'post');
    const req = {
      params: { requestId: 'w1' },
      user: { id: 'admin-1' },
      body: {},
    };
    const res = createRes();

    const waitRequest = {
      _id: 'w1',
      email: 'wait@example.com',
      name: 'Wait Lister',
      status: 'pending',
      save: jest.fn().mockResolvedValue(true),
    };
    WaitlistRequest.findById
      .mockResolvedValueOnce(waitRequest)
      .mockReturnValueOnce({
        populate: () => ({
          populate: () => ({
            lean: () => Promise.resolve({
              _id: 'w1',
              email: 'wait@example.com',
              status: 'invited',
              invitationCode: { _id: 'inv-99', code: 'CM-TEST9999' },
            }),
          }),
        }),
      });
    InvitationCode.findOne.mockResolvedValue(null);
    InvitationCode.create.mockResolvedValue({
      _id: 'inv-99',
      code: 'CM-TEST9999',
    });
    axios.post.mockResolvedValue({ data: { data: { succeeded: 1 } } });

    await handler(req, res);

    expect(InvitationCode.create).toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalled();
    expect(waitRequest.save).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Invitation email sent',
    }));

    delete process.env.SMTP2GO_API_KEY;
    delete process.env.SMTP2GO_FROM_EMAIL;
    delete process.env.FRONTEND_URL;
  });

  describe('PATCH /:userId/ban', () => {
    it('bans a non-admin user with a reason', async () => {
      const handler = getRouteHandler('/:userId/ban', 'patch');
      const save = jest.fn().mockResolvedValue(undefined);
      const target = { _id: '000000000000000000000002', username: 'mallory', role: 'user', isBot: false, save };
      User.findById.mockResolvedValue(target);
    User.findOneAndDelete.mockResolvedValue(target);
      const req = { params: { userId: '000000000000000000000002' }, body: { banned: true, reason: 'spam' }, user: { id: 'admin1' } };
      const res = createRes();

      await handler(req, res);

      expect(target.banned).toBe(true);
      expect(target.banReason).toBe('spam');
      expect(target.bannedAt).toBeInstanceOf(Date);
      expect(save).toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ ok: true, user: expect.objectContaining({ banned: true }) }),
      );
    });

    it('unbans and clears the reason', async () => {
      const handler = getRouteHandler('/:userId/ban', 'patch');
      const save = jest.fn().mockResolvedValue(undefined);
      const target = { _id: '000000000000000000000002', username: 'mallory', role: 'user', isBot: false, banned: true, banReason: 'spam', save };
      User.findById.mockResolvedValue(target);
    User.findOneAndDelete.mockResolvedValue(target);
      const req = { params: { userId: '000000000000000000000002' }, body: { banned: false }, user: { id: 'admin1' } };
      const res = createRes();

      await handler(req, res);

      expect(target.banned).toBe(false);
      expect(target.banReason).toBeUndefined();
      expect(save).toHaveBeenCalled();
    });

    it('refuses to ban an admin account', async () => {
      const handler = getRouteHandler('/:userId/ban', 'patch');
      User.findById.mockResolvedValue({ _id: '0000000000000000000000a2', role: 'admin', isBot: false, save: jest.fn() });
      const req = { params: { userId: '0000000000000000000000a2' }, body: { banned: true }, user: { id: 'admin1' } };
      const res = createRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('refuses self-ban', async () => {
      const handler = getRouteHandler('/:userId/ban', 'patch');
      const req = { params: { userId: 'admin1' }, body: { banned: true }, user: { id: 'admin1' } };
      const res = createRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(User.findById).not.toHaveBeenCalled();
    });
  });

});
