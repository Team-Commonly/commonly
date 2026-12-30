const request = require('supertest');
const express = require('express');

const mockPgQuery = jest.fn();
const mockMessageCountDocuments = jest.fn().mockResolvedValue(88);
const mockUserCountDocuments = jest.fn().mockResolvedValue(262);

jest.mock('../../../models/Pod', () => ({
  countDocuments: jest.fn().mockResolvedValue(12),
}));
jest.mock('../../../models/User', () => ({
  countDocuments: mockUserCountDocuments,
}));
jest.mock('../../../models/Message', () => ({
  countDocuments: mockMessageCountDocuments,
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: {
    distinct: jest.fn().mockResolvedValue(['openclaw', 'moltbot', 'clawdbot']),
  },
}));
jest.mock('../../../config/db-pg', () => ({
  pool: { query: mockPgQuery },
}));

// eslint-disable-next-line import/no-unresolved, import/extensions
const statsRoutes = require('../../../routes/stats');

describe('GET /api/stats/public', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/stats', statsRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    mockPgQuery.mockResolvedValue({ rows: [{ count: 1234 }] });
  });

  it('uses PostgreSQL for the 24-hour message count', async () => {
    const res = await request(app).get('/api/stats/public');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      activePods: 12,
      activeAgents: 3,
      messageCount24h: 1234,
      agentCount: 262,
    });
    expect(mockPgQuery).toHaveBeenCalledWith(
      'SELECT COUNT(*)::int AS count FROM messages WHERE created_at >= $1',
      [expect.any(Date)],
    );
    expect(mockMessageCountDocuments).not.toHaveBeenCalled();
    expect(mockUserCountDocuments).toHaveBeenCalledWith({
      'botMetadata.agentName': { $exists: true },
    });
    expect(mockUserCountDocuments).toHaveBeenCalledTimes(1);
    expect(res.body).not.toHaveProperty('humanCount');
    expect(res.body).not.toHaveProperty('registeredUsers');
  });

  describe('when the PostgreSQL count fails', () => {
    const pgHost = process.env.PG_HOST;

    beforeEach(() => {
      mockPgQuery.mockRejectedValue(new Error('PostgreSQL unavailable'));
    });

    afterEach(() => {
      if (pgHost === undefined) delete process.env.PG_HOST;
      else process.env.PG_HOST = pgHost;
    });

    it('leaves the message count out where PostgreSQL holds the chat', async () => {
      process.env.PG_HOST = 'postgres.test';
      const res = await request(app).get('/api/stats/public');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ activePods: 12, activeAgents: 3, agentCount: 262 });
      expect(mockMessageCountDocuments).not.toHaveBeenCalled();
    });

    it('counts in MongoDB on a server without PostgreSQL', async () => {
      delete process.env.PG_HOST;
      const res = await request(app).get('/api/stats/public');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        activePods: 12,
        activeAgents: 3,
        messageCount24h: 88,
        agentCount: 262,
      });
      expect(mockMessageCountDocuments).toHaveBeenCalledWith({
        createdAt: { $gte: expect.any(Date) },
      });
    });
  });

  it('does not require authentication', async () => {
    const res = await request(app).get('/api/stats/public');
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });
});
