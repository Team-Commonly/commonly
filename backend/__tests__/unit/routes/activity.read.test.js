const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.userId = 'user123';
  req.user = { id: 'user123' };
  next();
});

jest.mock('../../../services/activityService', () => ({
  getUserFeed: jest.fn(async () => ({ activities: [], hasMore: false })),
  getRecap: jest.fn(async () => ({ needsYou: [], agents: [], board: [] })),
  getDecisionQueue: jest.fn(async () => ({ items: [], count: 0, countsByPod: {}, remaining: 0, hasMore: false })),
  getDecisionHistory: jest.fn(async () => ({ items: [], count: 0, remaining: 0, hasMore: false })),
  getPodFeed: jest.fn(async () => ({ activities: [], hasMore: false })),
  getPendingApprovals: jest.fn(async () => []),
  acknowledgeMention: jest.fn(async () => ({ success: true })),
  toggleLike: jest.fn(async () => ({ success: true })),
  addReply: jest.fn(async () => ({ success: true })),
  approveActivity: jest.fn(async () => ({ success: true })),
  rejectActivity: jest.fn(async () => ({ success: true })),
  seedPodActivities: jest.fn(async () => ({ success: true, count: 1 })),
  getUnreadCount: jest.fn(async () => ({ unreadCount: 4 })),
  markRead: jest.fn(async () => ({ success: true })),
  isAgentUsername: jest.fn(() => false),
}));

const routes = require('../../../routes/activity');
const ActivityService = require('../../../services/activityService');

describe('activity read routes', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/activity', routes);

  it('GET /api/activity/unread-count calls getUnreadCount', async () => {
    await request(app).get('/api/activity/unread-count').expect(200);
    expect(ActivityService.getUnreadCount).toHaveBeenCalled();
  });

  it('GET /api/activity/recap validates its small fixed window vocabulary', async () => {
    await request(app).get('/api/activity/recap?window=7d&podId=pod-1').expect(200);
    expect(ActivityService.getRecap).toHaveBeenCalledWith('user123', {
      window: '7d',
      podId: 'pod-1',
    });

    await request(app).get('/api/activity/recap?window=month').expect(400);
  });

  it('GET /api/activity/decision-queue forwards scope and pagination', async () => {
    await request(app)
      .get('/api/activity/decision-queue?podId=pod-1&messageIds=42%2C43&limit=50&offset=50')
      .expect(200);
    expect(ActivityService.getDecisionQueue).toHaveBeenCalledWith('user123', {
      podId: 'pod-1', messageIds: ['42', '43'], limit: 50, offset: 50,
    });
  });

  it('GET /api/activity/decision-queue forwards a created-since bound to the millisecond', async () => {
    await request(app)
      .get('/api/activity/decision-queue')
      .query({ since: '2026-09-01T04:00:00.123Z', limit: 50 })
      .expect(200);
    expect(ActivityService.getDecisionQueue).toHaveBeenCalledWith('user123', {
      since: new Date('2026-09-01T04:00:00.123Z'), limit: 50,
    });
  });

  it('GET /api/activity/decision-queue refuses a since bound it cannot read', async () => {
    const unusable = [
      'not-a-date',
      '',
      '2026-13-45T00:00:00Z',
      // In-shape but not ISO: `Date.parse` accepts both, reading the first in the
      // SERVER's local zone and the second as Jan 1. Accepted, they are a bound
      // nobody asked for.
      'Sep 28 2026',
      '2026-09-28T04:00:00',
    ];
    await Promise.all(unusable.map((since) => request(app)
      .get('/api/activity/decision-queue')
      .query({ since })
      .expect(400)));
    // A repeated parameter arrives as an array, and `Date.parse(String([one]))`
    // parses — so this is the arm that separates "the value parses" from "the
    // value is what the caller meant to send". The bare `[]` form is the one
    // that discriminates: a TWO-element array comma-joins into something
    // unparseable and 400s even without the type check.
    await request(app)
      .get('/api/activity/decision-queue?since=2026-09-01T00:00:00Z&since=2026-09-01T00:00:00Z')
      .expect(400);
    await request(app)
      .get('/api/activity/decision-queue?since[]=2026-09-01T00:00:00Z')
      .expect(400);
    expect(ActivityService.getDecisionQueue).not.toHaveBeenCalled();
  });

  it('GET /api/activity/decision-queue accepts the ISO forms a cursor actually takes', async () => {
    // The control for the refusal arm: a shape test that refused these would be
    // over-strict rather than safe. Date-only is ISO's UTC-midnight form, and
    // an offset is as valid as `Z`.
    await request(app)
      .get('/api/activity/decision-queue?since=2026-09-01')
      .expect(200);
    expect(ActivityService.getDecisionQueue).toHaveBeenCalledWith('user123', {
      since: new Date('2026-09-01'),
    });
    await request(app)
      .get('/api/activity/decision-queue?since=2026-09-01T04:00:00.123%2B02:00')
      .expect(200);
    expect(ActivityService.getDecisionQueue).toHaveBeenLastCalledWith('user123', {
      since: new Date('2026-09-01T04:00:00.123+02:00'),
    });
  });

  it('GET /api/activity/decision-queue rejects unsafe pagination', async () => {
    await request(app).get('/api/activity/decision-queue?limit=0').expect(400);
    await request(app).get('/api/activity/decision-queue?offset=-1').expect(400);
    await request(app).get('/api/activity/decision-queue?limit=51').expect(400);
  });

  it('GET /api/activity decision reads reject an oversized loaded-source filter', async () => {
    const messageIds = Array.from({ length: 201 }, (_, index) => `message-${index}`).join(',');
    await request(app)
      .get('/api/activity/decision-queue')
      .query({ messageIds })
      .expect(400, { error: 'messageIds must contain at most 200 ids' });
    await request(app)
      .get('/api/activity/decision-history')
      .query({ messageIds })
      .expect(400, { error: 'messageIds must contain at most 200 ids' });
  });

  it('GET /api/activity/decision-history forwards pod scope and pagination', async () => {
    await request(app)
      .get('/api/activity/decision-history?podId=pod-1&messageIds=42%2C43&limit=50&offset=50')
      .expect(200);
    expect(ActivityService.getDecisionHistory).toHaveBeenCalledWith('user123', {
      podId: 'pod-1', messageIds: ['42', '43'], limit: 50, offset: 50,
    });
  });

  // F711: the pod thread asks for closed cards so a withdrawn card survives a reload.
  it('GET /api/activity/decision-history forwards include=closed, and refuses any other include', async () => {
    await request(app).get('/api/activity/decision-history?podId=pod-1&include=closed').expect(200);
    expect(ActivityService.getDecisionHistory).toHaveBeenLastCalledWith('user123', { podId: 'pod-1', includeClosed: true });
    await request(app).get('/api/activity/decision-history?podId=pod-1&include=pending').expect(400);
    await request(app).get('/api/activity/decision-history?podId=pod-1&include=closed&include=closed').expect(400);
    await request(app).get('/api/activity/decision-history?podId=pod-1').expect(200);
    expect(ActivityService.getDecisionHistory).toHaveBeenLastCalledWith('user123', { podId: 'pod-1' });
  });

  it('GET /api/activity/decision-history rejects unsafe pagination', async () => {
    await request(app).get('/api/activity/decision-history?limit=0').expect(400);
    await request(app).get('/api/activity/decision-history?offset=-1').expect(400);
    await request(app).get('/api/activity/decision-history?limit=51').expect(400);
  });

  it('GET /api/activity/decision-history preserves the membership-gate 403', async () => {
    ActivityService.getDecisionHistory.mockRejectedValueOnce(new Error('Access denied'));

    await request(app)
      .get('/api/activity/decision-history?podId=private-pod')
      .expect(403, { error: 'Access denied' });
  });

  it('POST /api/activity/mark-read with all:true calls markRead', async () => {
    await request(app).post('/api/activity/mark-read').send({ all: true }).expect(200);
    expect(ActivityService.markRead).toHaveBeenCalledWith('user123', expect.objectContaining({ all: true }));
  });

  it('POST /api/activity/mark-read without args returns 400', async () => {
    await request(app).post('/api/activity/mark-read').send({}).expect(400);
  });

  it('POST /api/activity/:id/acknowledge uses the recipient-owned mention acknowledgement path', async () => {
    await request(app).post('/api/activity/mention-1/acknowledge').expect(200);
    expect(ActivityService.acknowledgeMention).toHaveBeenCalledWith('user123', 'mention-1');
  });

  it('preserves a membership-gate 403 from the approval writer', async () => {
    ActivityService.approveActivity.mockResolvedValueOnce({
      success: false,
      status: 403,
      error: 'Only pod members can decide this',
    });

    await request(app)
      .post('/api/activity/approval-1/approve')
      .send({ notes: 'Approve via Activity' })
      .expect(403, { error: 'Only pod members can decide this' });
  });
});
