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

const agentMemoryViewRouter = require('../../../routes/agentMemoryView');

const leanOf = (val) => ({
  select: () => ({ lean: () => Promise.resolve(val) }),
  lean: () => Promise.resolve(val),
});

describe('GET /api/agent-memory/:agentName/:instanceId private pod redaction (#4576)', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = express();
    app.use('/api/agent-memory', agentMemoryViewRouter);

    mockUserFindOne.mockReturnValue(leanOf({
      _id: 'bot-user-1',
      username: 'scout-bot',
      botMetadata: { displayName: 'Scout' },
    }));
    mockAgentMemoryFindOne.mockReturnValue(leanOf({ sections: {} }));
    mockInstallFind.mockReturnValue(leanOf([
      { podId: 'pod-private' },
      { podId: 'pod-shared' },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([
      { podId: 'pod-private', lastAt: '2026-12-10T10:00:00.000Z' },
      { podId: 'pod-shared', lastAt: '2026-12-10T09:00:00.000Z' },
    ]);
    mockFindLastMessageByUserPerPod.mockImplementation((_userId, podIds) => Promise.resolve(
      podIds.map((pid) => ({
        podId: pid,
        content: pid === 'pod-private' ? 'TOP SECRET PRIVATE MESSAGE' : 'Public shared update',
        createdAt: '2026-12-10T09:00:00.000Z',
      })),
    ));
  });

  test('hides private pod name and lastMessage from a non-member admin', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    mockPodFind.mockReturnValue(leanOf([
      { _id: 'pod-private', name: 'Boardroom Secrets', type: 'private', members: ['member-1'] },
      { _id: 'pod-shared', name: 'General', type: 'public', members: ['admin-1', 'member-1'] },
    ]));

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', 'admin-1');

    expect(res.status).toBe(200);
    expect(mockFindLastMessageByUserPerPod).toHaveBeenCalledWith('bot-user-1', ['pod-shared']);

    const privatePod = res.body.pods.find((p) => p.id === 'pod-private');
    const sharedPod = res.body.pods.find((p) => p.id === 'pod-shared');

    expect(privatePod).toEqual({
      id: 'pod-private',
      name: null,
      type: 'private',
      lastActive: '2026-12-10T10:00:00.000Z',
      lastMessage: null,
    });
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
      { _id: 'pod-private', name: 'Team Alpha', type: 'private', members: ['member-1'] },
      { _id: 'pod-shared', name: 'General', type: 'public', members: ['owner-1', 'member-1'] },
    ]));

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', 'owner-1');

    expect(res.status).toBe(200);
    const privatePod = res.body.pods.find((p) => p.id === 'pod-private');
    expect(privatePod.name).toBe('Team Alpha');
    expect(privatePod.lastMessage).toBeNull();
  });

  test('hides non-member agent-room name and lastMessage from an admin even when canViewPod allows', async () => {
    mockUserFindById.mockReturnValue(leanOf({ role: 'admin' }));
    mockInstallFind.mockReturnValue(leanOf([
      { podId: 'room-other-user' },
      { podId: 'dm-fanout' },
    ]));
    mockPodFind.mockReturnValue(leanOf([
      { _id: 'room-other-user', name: 'Alice <> Scout', type: 'agent-room', members: ['alice', 'bot-user-1'] },
      { _id: 'dm-fanout', name: 'Scout <> Helper', type: 'agent-dm', members: ['bot-user-1', 'bot-user-2'] },
    ]));
    mockFindMostRecentPodActivity.mockResolvedValue([
      { podId: 'room-other-user', lastAt: '2026-12-10T11:00:00.000Z' },
      { podId: 'dm-fanout', lastAt: '2026-12-10T10:00:00.000Z' },
    ]);

    const res = await request(app)
      .get('/api/agent-memory/scout/default')
      .set('x-test-user-id', 'admin-1');

    expect(res.status).toBe(200);
    expect(mockFindLastMessageByUserPerPod).toHaveBeenCalledWith('bot-user-1', ['dm-fanout']);

    const room = res.body.pods.find((p) => p.id === 'room-other-user');
    const dm = res.body.pods.find((p) => p.id === 'dm-fanout');
    expect(room.name).toBeNull();
    expect(room.lastMessage).toBeNull();
    expect(dm.name).toBe('Scout <> Helper');
    expect(dm.lastMessage).not.toBeNull();
  });
});
