// The activity feed reads chat from the store the server really uses. With
// Postgres set up, old chat that MongoDB still holds stays out of the feed, and
// a Postgres outage is reported instead of looking like a quiet pod.
const request = require('supertest');
const express = require('express');

const mockAna = '64f0c0ffee64f0c0ffee64a1';
const mockPod = '64f0c0ffee64f0c0ffee64b1';
const NOVA = '64f0c0ffee64f0c0ffee64c1';

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.userId = mockAna;
  req.user = { id: mockAna };
  next();
});
jest.mock('../../../config/db-pg', () => ({ pool: null }));
jest.mock('../../../models/pg/Message', () => ({ findByPodId: jest.fn() }));
jest.mock('../../../models/Message', () => ({ find: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../../../models/User', () => ({ findById: jest.fn() }));
jest.mock('../../../models/Task', () => ({ find: jest.fn() }));
jest.mock('../../../services/attentionItemService', () => ({
  getOpenQueue: jest.fn(async () => ({ items: [{ id: 'item-1', podId: mockPod, createdAt: new Date() }], count: 1 })),
  hasEverHadAttention: jest.fn(async () => true),
}));

const PGMessage = require('../../../models/pg/Message');
const MongoMessage = require('../../../models/Message');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const Task = require('../../../models/Task');
const ActivityService = require('../../../services/activityService');
const routes = require('../../../routes/activity');

const app = express();
app.use('/api/activity', routes);

const pod = { _id: mockPod, name: 'Quiet pod', type: 'team', members: [mockAna] };
const UNAVAILABLE = {
  error: 'Messages are temporarily unavailable. Please try again shortly.',
  code: 'MESSAGE_STORE_UNAVAILABLE',
};
const FEEDS = ['/api/activity/feed', `/api/activity/pods/${mockPod}`];

/** A query that can be narrowed any way the service likes, ending in `rows`. */
const query = (rows) => {
  const chain = { lean: async () => rows };
  ['select', 'sort', 'limit', 'populate'].forEach((step) => { chain[step] = () => chain; });
  return chain;
};

const said = (content) => ({
  _id: `id-${content}`,
  content,
  createdAt: new Date(),
  podId: mockPod,
  pod_id: mockPod,
  userId: { _id: NOVA, username: 'nova', isBot: true },
});

describe('the activity feed and the message store', () => {
  const pgHost = process.env.PG_HOST;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PG_HOST = 'postgres.test';
    User.findById.mockReturnValue(query({ _id: mockAna, username: 'ana' }));
    Pod.find.mockReturnValue(query([pod]));
    Pod.findById.mockReturnValue(query(pod));
    Task.find.mockReturnValue(query([]));
    MongoMessage.find.mockReturnValue(query([said('left behind in MongoDB')]));
    PGMessage.findByPodId.mockResolvedValue([]);
    jest.spyOn(ActivityService, 'getStoredActivities').mockResolvedValue([]);
    jest.spyOn(ActivityService, 'getSummaryActivities').mockResolvedValue([]);
    jest.spyOn(ActivityService, 'getQuickOverview').mockResolvedValue(null);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (pgHost === undefined) delete process.env.PG_HOST;
    else process.env.PG_HOST = pgHost;
  });

  describe('with Postgres set up', () => {
    test.each(FEEDS)('%s shows what Postgres has', async (path) => {
      PGMessage.findByPodId.mockResolvedValue([said('from Postgres')]);
      const res = await request(app).get(path).expect(200);
      expect(res.body.activities.map((item) => item.content)).toEqual(['from Postgres']);
    });

    test.each(FEEDS)('%s is empty when Postgres has nothing, whatever MongoDB still holds', async (path) => {
      const res = await request(app).get(path).query({ before: '2026-06-01T00:00:00.000Z' }).expect(200);
      expect(res.body.activities).toEqual([]);
      expect(MongoMessage.find).not.toHaveBeenCalled();
    });

    test.each([...FEEDS, '/api/activity/unread-count'])('%s says so when Postgres fails', async (path) => {
      PGMessage.findByPodId.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.9:5432'));
      const res = await request(app).get(path).expect(503);
      expect(res.body).toEqual(UNAVAILABLE);
      expect(MongoMessage.find).not.toHaveBeenCalled();
    });

    test('a view without chat still answers while Postgres fails', async () => {
      PGMessage.findByPodId.mockRejectedValue(new Error('down'));
      await request(app).get('/api/activity/feed?filter=skills').expect(200);
    });

    test('the recap keeps what does not come from chat while Postgres fails', async () => {
      PGMessage.findByPodId.mockRejectedValue(new Error('down'));
      ActivityService.getStoredActivities.mockResolvedValue([{
        id: 'stored-1',
        type: 'agent_action',
        actor: { id: NOVA, name: 'nova', type: 'agent' },
        action: 'agent_action',
        content: 'Opened a pull request',
        timestamp: new Date(),
        pod: { id: mockPod, name: 'Quiet pod' },
      }]);
      const res = await request(app).get('/api/activity/recap').expect(200);
      expect(res.body.needsYou.map((item) => item.id)).toEqual(['item-1']);
      expect(res.body.agents.map((agent) => agent.name)).toEqual(['nova']);
      expect(MongoMessage.find).not.toHaveBeenCalled();
    });
  });

  describe('without Postgres', () => {
    beforeEach(() => {
      delete process.env.PG_HOST;
    });

    test.each(FEEDS)('%s reads MongoDB, also when the Postgres read fails', async (path) => {
      PGMessage.findByPodId.mockRejectedValue(new Error('no database'));
      const res = await request(app).get(path).expect(200);
      expect(res.body.activities.map((item) => item.content)).toEqual(['left behind in MongoDB']);
    });
  });

  describe('a page the database would refuse', () => {
    test.each([
      { limit: '0' }, { limit: '-3' }, { limit: 'many' },
      { before: 'yesterday' }, { before: '+012026-01-01T00:00:00.000Z' }, { before: ['2026-01-01', '2026-01-02'] },
      { before: '2026-02-30T00:00:00Z' }, { before: '2026-06-31' }, { before: '2026-06-01T00:00:00' }, { before: 'June 1, 2026' },
    ])('%j is the caller\'s mistake, not an outage', async (page) => {
      await Promise.all(FEEDS.map((path) => request(app).get(path).query(page).expect(400)));
      expect(PGMessage.findByPodId).not.toHaveBeenCalled();
    });

    test.each([
      ['2026-06-01T01:00:00+02:00', '2026-05-31T23:00:00.000Z'],
      ['2028-02-29', '2028-02-29T00:00:00.000Z'],
    ])('%s reaches Postgres as %s', async (before, moment) => {
      await request(app).get(FEEDS[1]).query({ limit: '5', before }).expect(200);
      expect(PGMessage.findByPodId).toHaveBeenCalledWith(mockPod, 5, moment, null, { excludeSystemActions: true });
    });
  });
});
