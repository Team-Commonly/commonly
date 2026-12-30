const express = require('express');
const request = require('supertest');

jest.mock('../../../middleware/auth', () => (req, _res, next) => {
  req.user = { id: req.headers['x-test-user-id'] };
  req.userId = req.headers['x-test-user-id'];
  next();
});

const mockUserFindById = jest.fn();
const mockUserFindOne = jest.fn();
jest.mock('../../../models/User', () => ({
  findById: (...args) => mockUserFindById(...args),
  findOne: (...args) => mockUserFindOne(...args),
}));

const mockAgentMemoryFindOne = jest.fn();
jest.mock('../../../models/AgentMemory', () => ({
  findOne: (...args) => mockAgentMemoryFindOne(...args),
}));

const mockInstallFind = jest.fn();
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: (...args) => mockInstallFind(...args) },
}));

const mockPodFind = jest.fn();
jest.mock('../../../models/Pod', () => ({
  find: (...args) => mockPodFind(...args),
}));

const mockFindMostRecentPodActivity = jest.fn();
const mockFindLastMessageByUserPerPod = jest.fn();
jest.mock('../../../models/pg/Message', () => ({
  findMostRecentPodActivity: (...args) => mockFindMostRecentPodActivity(...args),
  findLastMessageByUserPerPod: (...args) => mockFindLastMessageByUserPerPod(...args),
}));

const mockOwnsIdentity = jest.fn();
jest.mock('../../../services/runtimeIdentityOwnership', () => ({
  ownsIdentityCountingPaused: (...args) => mockOwnsIdentity(...args),
}));

jest.mock('../../../services/dmService', () => ({
  canViewPod: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../../services/agentIdentityService', () => ({
  DM_POD_TYPES_GUARD: new Set(['agent-room', 'agent-dm']),
  resolveAgentDisplayLabel: (_user, fallback) => fallback || 'Scout',
}));

jest.mock('../../../services/agentMemoryService', () => ({
  getLastAgentMemoryWrite: () => null,
  BOOKKEEPING_SECTIONS: new Set(['dedup_state', 'runtime_meta']),
  stampSectionsForWrite: (s) => s,
  decorateSectionsWithProvenance: (_p, s) => s,
}));

const { Types } = require('mongoose');
const DMService = require('../../../services/dmService');
const agentMemoryViewRouter = require('../../../routes/agentMemoryView');

const leanOf = (val) => ({
  select: () => ({ lean: () => Promise.resolve(val) }),
  lean: () => Promise.resolve(val),
});

// Ids with the stored shape (24 hex). Pod members are ObjectIds, as a lean
// read returns them; the viewer arrives as the hex string auth puts on req.
const BOT_ID = new Types.ObjectId('64b7f0c2a1d3e4f5a6b7c801');
const ADMIN_ID = '64b7f0c2a1d3e4f5a6b7c802';
const OWNER_ID = '64b7f0c2a1d3e4f5a6b7c803';
const MEMBER_ID = '64b7f0c2a1d3e4f5a6b7c804';
const ALICE_ID = '64b7f0c2a1d3e4f5a6b7c805';
const OTHER_BOT_ID = '64b7f0c2a1d3e4f5a6b7c806';
const PRIVATE_POD = '65a1b2c3d4e5f60718293a01';
const SHARED_POD = '65a1b2c3d4e5f60718293a02';
const ROOM_POD = '65a1b2c3d4e5f60718293a03';
const ADMIN_POD = '65a1b2c3d4e5f60718293a04';
const DM_POD = '65a1b2c3d4e5f60718293a05';
const oid = (id) => new Types.ObjectId(id);

describe('GET /api/agent-memory/:agentName/:instanceId private pod redaction (#4576)', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = express();
    app.use('/api/agent-memory', agentMemoryViewRouter);

    mockUserFindOne.mockReturnValue(leanOf({
      _id: BOT_ID,
      username: 'scout-bot',
      botMetadata: { displayName: 'Scout' },
    }));
    mockAgentMemoryFindOne.mockReturnValue(leanOf({ sections: {} }));
    mockInstallFind.mockReturnValue(leanOf([
      { podId: oid(PRIVATE_POD) },
      { podId: oid(SHARED_POD) },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([
      { podId: PRIVATE_POD, lastAt: '2026-12-10T10:00:00.000Z' },
      { podId: SHARED_POD, lastAt: '2026-12-10T09:00:00.000Z' },
    ]);
    mockFindLastMessageByUserPerPod.mockImplementation((_userId, podIds) => Promise.resolve(
      podIds.map((pid) => ({
        podId: pid,
        content: pid === PRIVATE_POD ? 'TOP SECRET PRIVATE MESSAGE' : 'Public shared update',
        createdAt: '2026-12-10T09:00:00.000Z',
      })),
    ));
  });

  test('keeps a non-member chat pod\'s name for an admin but not its lastMessage', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    mockPodFind.mockReturnValue(leanOf([
      { _id: oid(PRIVATE_POD), name: 'Boardroom', type: 'chat', members: [oid(MEMBER_ID)] },
      { _id: oid(SHARED_POD), name: 'General', type: 'chat', members: [oid(ADMIN_ID), oid(MEMBER_ID)] },
    ]));

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', ADMIN_ID);

    expect(res.status).toBe(200);
    expect(mockFindLastMessageByUserPerPod).toHaveBeenCalledWith(BOT_ID, [SHARED_POD]);

    const privatePod = res.body.pods.find((p) => p.id === PRIVATE_POD);
    const sharedPod = res.body.pods.find((p) => p.id === SHARED_POD);

    expect(privatePod).toEqual({
      id: PRIVATE_POD,
      name: 'Boardroom',
      type: 'chat',
      lastActive: '2026-12-10T10:00:00.000Z',
      lastMessage: null,
    });
    expect(JSON.stringify(res.body)).not.toContain('TOP SECRET');
    expect(sharedPod.name).toBe('General');
    expect(sharedPod.lastMessage).toEqual({
      snippet: 'Public shared update',
      at: '2026-12-10T09:00:00.000Z',
    });
  });

  test('omits lastMessage for a non-member owner while keeping pod name', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'user' }));
    mockOwnsIdentity.mockResolvedValue({ owned: true });
    mockPodFind.mockReturnValue(leanOf([
      { _id: oid(PRIVATE_POD), name: 'Team Alpha', type: 'team', members: [oid(MEMBER_ID)] },
      { _id: oid(SHARED_POD), name: 'General', type: 'chat', members: [oid(OWNER_ID), oid(MEMBER_ID)] },
    ]));

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', OWNER_ID);

    expect(res.status).toBe(200);
    expect(mockFindLastMessageByUserPerPod).toHaveBeenCalledWith(BOT_ID, [SHARED_POD]);
    const privatePod = res.body.pods.find((p) => p.id === PRIVATE_POD);
    expect(privatePod.name).toBe('Team Alpha');
    expect(privatePod.lastMessage).toBeNull();
    expect(res.body.pods.find((p) => p.id === SHARED_POD).lastMessage).not.toBeNull();
  });

  test('leaves a non-member\'s personal pods out of an admin\'s list', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    // The two direct chats it is asked about, neither of them the admin's.
    DMService.canViewPod.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    mockInstallFind.mockReturnValue(leanOf([
      { podId: oid(ROOM_POD) },
      { podId: oid(ADMIN_POD) },
      { podId: oid(DM_POD) },
      { podId: oid(SHARED_POD) },
    ]));
    mockPodFind.mockReturnValue(leanOf([
      { _id: oid(ROOM_POD), name: 'Alice <> Scout', type: 'agent-room', members: [oid(ALICE_ID), BOT_ID] },
      { _id: oid(ADMIN_POD), name: 'Admin: Scout', type: 'agent-admin', members: [oid(ALICE_ID), BOT_ID] },
      { _id: oid(DM_POD), name: 'Scout <> Helper', type: 'agent-dm', members: [BOT_ID, oid(OTHER_BOT_ID)] },
      { _id: oid(SHARED_POD), name: 'Team Beta', type: 'team', members: [oid(ALICE_ID), BOT_ID] },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([
      { podId: ROOM_POD, lastAt: '2026-12-10T11:00:00.000Z' },
      { podId: ADMIN_POD, lastAt: '2026-12-10T10:30:00.000Z' },
      { podId: DM_POD, lastAt: '2026-12-10T10:00:00.000Z' },
      { podId: SHARED_POD, lastAt: '2026-12-10T09:00:00.000Z' },
    ]);

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', ADMIN_ID);

    expect(res.status).toBe(200);
    expect(mockFindMostRecentPodActivity).toHaveBeenCalledWith([SHARED_POD], expect.any(Date));
    // Listed by name, but the admin isn't in it: its last message isn't looked up.
    expect(mockFindLastMessageByUserPerPod).not.toHaveBeenCalled();
    expect(res.body.pods.map((p) => p.id)).toEqual([SHARED_POD]);
    expect(JSON.stringify(res.body)).not.toContain(ROOM_POD);
    expect(JSON.stringify(res.body)).not.toContain('Alice <> Scout');
    expect(JSON.stringify(res.body)).not.toContain(ADMIN_POD);
    expect(JSON.stringify(res.body)).not.toContain('Scout <> Helper');
    expect(res.body.pods[0].name).toBe('Team Beta');
    expect(res.body.pods[0].lastMessage).toBeNull();
    expect(DMService.canViewPod.mock.calls.map(([, pod]) => pod.type)).toEqual(['agent-room', 'agent-dm']);
  });

  test('an owner keeps an agent-admin row they installed after leaving it, without its lastMessage', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'user' }));
    mockOwnsIdentity.mockResolvedValue({ owned: true });
    mockInstallFind.mockReturnValue(leanOf([
      { podId: oid(ADMIN_POD), installedBy: oid(OWNER_ID) },
      { podId: oid(ROOM_POD), installedBy: oid(OWNER_ID) },
      { podId: oid(PRIVATE_POD), installedBy: oid(ALICE_ID) },
    ]));
    mockPodFind.mockReturnValue(leanOf([
      { _id: oid(ADMIN_POD), name: 'Admin: Scout', type: 'agent-admin', members: [oid(MEMBER_ID), BOT_ID] },
      { _id: oid(ROOM_POD), name: 'Alice <> Scout', type: 'agent-room', members: [oid(ALICE_ID), BOT_ID] },
      { _id: oid(PRIVATE_POD), name: 'Admin: Alice', type: 'agent-admin', members: [oid(ALICE_ID), BOT_ID] },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([{ podId: ADMIN_POD, lastAt: '2026-12-10T11:00:00.000Z' }]);

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', OWNER_ID);

    expect(res.status).toBe(200);
    // Their own agent-admin row stays, named; someone else's agent-admin and
    // any agent-room they aren't in stay out, even one they installed.
    expect(res.body.pods.map((p) => p.id)).toEqual([ADMIN_POD]);
    expect(res.body.pods[0].name).toBe('Admin: Scout');
    expect(res.body.pods[0].lastMessage).toBeNull();
    expect(mockFindLastMessageByUserPerPod).not.toHaveBeenCalled();
  });

  test('lists an agent-room the admin is a member of', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    mockInstallFind.mockReturnValue(leanOf([{ podId: oid(ROOM_POD) }]));
    mockPodFind.mockReturnValue(leanOf([
      { _id: oid(ROOM_POD), name: 'Admin <> Scout', type: 'agent-room', members: [oid(ADMIN_ID), BOT_ID] },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([{ podId: ROOM_POD, lastAt: '2026-12-10T11:00:00.000Z' }]);

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', ADMIN_ID);

    expect(res.status).toBe(200);
    expect(res.body.pods).toHaveLength(1);
    expect(res.body.pods[0].name).toBe('Admin <> Scout');
    expect(res.body.pods[0].lastMessage).not.toBeNull();
  });
});

describe('an administrator opening an agent\'s memory to edit it', () => {
  const auditService = require('../../../services/auditService');
  let logged;
  const open = async (owned) => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    mockAgentMemoryFindOne.mockReturnValue(leanOf({ sections: {} }));
    mockOwnsIdentity.mockResolvedValue({ owned });
    const app = express();
    app.use('/api/agent-memory', agentMemoryViewRouter);
    return request(app).get('/api/agent-memory/scout/default/editable').set('x-test-user-id', ADMIN_ID);
  };
  beforeEach(() => {
    jest.clearAllMocks();
    logged = jest.spyOn(auditService, 'logAdminMemoryAccess').mockResolvedValue(undefined);
  });
  afterEach(() => logged.mockRestore());

  test('is logged when the agent is somebody else\'s', async () => {
    expect((await open(false)).status).toBe(200);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(ADMIN_ID, 'scout', 'default');
  });

  test('is not logged when it is their own', async () => {
    expect((await open(true)).status).toBe(200);
    expect(logged).not.toHaveBeenCalled();
  });
});
