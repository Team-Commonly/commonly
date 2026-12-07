const request = require('supertest');
const express = require('express');

const mockMarkByoCommandCopied = jest.fn();
const mockMarkByoCopyType = jest.fn();
const mockMarkByoSetup = jest.fn();
const mockMarkSurface = jest.fn();
const mockInsertOne = jest.fn().mockResolvedValue({ acknowledged: true });
const mockUserFindById = jest.fn();
const userRead = (user) => ({ select: () => ({ lean: () => Promise.resolve(user) }) });
const mockPassThrough = () => (_req, _res, next) => next();

jest.mock('../../../models/Pod', () => ({ countDocuments: jest.fn() }));
jest.mock('../../../models/User', () => ({
  countDocuments: jest.fn(),
  findById: (...args) => mockUserFindById(...args),
}));
jest.mock('../../../models/Message', () => ({ countDocuments: jest.fn() }));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { distinct: jest.fn() },
}));
jest.mock('../../../config/db-pg', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../middleware/auth', () => (req, _res, next) => {
  req.userId = 'human-1';
  next();
});
jest.mock('../../../services/onboardingMarks', () => ({
  markByoCommandCopied: (...args) => mockMarkByoCommandCopied(...args),
  markByoCopyType: (...args) => mockMarkByoCopyType(...args),
  markByoSetup: (...args) => mockMarkByoSetup(...args),
  markSurface: (...args) => mockMarkSurface(...args),
}));
jest.mock('express-rate-limit', () => ({
  __esModule: true,
  default: mockPassThrough,
  rateLimit: mockPassThrough,
}));
jest.mock('../../../middleware/ipRateLimit', () => ({
  cloudflareIpRateLimitKeyGenerator: jest.fn(),
}));
jest.mock('mongoose', () => ({
  connection: { db: { collection: () => ({ insertOne: (...args) => mockInsertOne(...args) }) } },
}));

const statsRoutes = require('../../../routes/stats');

describe('POST /api/stats/byo-step', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/stats', statsRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    // A person who turned usage data on; the F750 cases below change this.
    mockUserFindById.mockImplementation(() => userRead({ preferences: { usageEvents: true } }));
  });

  // F750: a step is usage data and follows the same gate as /ui-event. A
  // dismissal is the person's choice, read back so the card stays away, and is
  // always kept. The answer is the same either way.
  describe('the usage gate (F750)', () => {
    const nothingKept = () => {
      expect(mockMarkByoCommandCopied).not.toHaveBeenCalled();
      expect(mockMarkByoCopyType).not.toHaveBeenCalled();
      expect(mockMarkByoSetup).not.toHaveBeenCalled();
      expect(mockMarkSurface).not.toHaveBeenCalled();
      expect(mockInsertOne).not.toHaveBeenCalled();
    };
    const off = [
      ['Do Not Track', { DNT: '1', 'CF-IPCountry': 'US' }, true],
      ['Global Privacy Control', { 'Sec-GPC': '1', 'CF-IPCountry': 'US' }, true],
      ['the person switched usage data off', { 'CF-IPCountry': 'US' }, false],
      ['an unset switch where it starts off', { 'CF-IPCountry': 'GB' }, undefined],
    ];

    it.each(off)('with %s, a copy step keeps nothing and answers the same', async (_why, headers, preference) => {
      mockUserFindById.mockImplementation(() => userRead({ preferences: { usageEvents: preference } }));
      const res = await request(app).post('/api/stats/byo-step').set(headers).send({
        step: 'mcp-command-copied', copyType: 'mcp-claude', setupOs: 'mac', listenerAvailable: true,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      nothingKept();
    });

    it.each(['welcome-shown', 'invite-card-shown', 'byo-offer-shown', 'discord-card-shown', 'page-viewed'])(
      'with usage data off, %s keeps nothing',
      async (step) => {
        mockUserFindById.mockImplementation(() => userRead({ preferences: { usageEvents: false } }));
        const res = await request(app).post('/api/stats/byo-step').send({ step });
        expect(res.body).toEqual({ ok: true });
        nothingKept();
      },
    );

    it.each([
      ['invite-card-dismissed', 'inviteCardDismissedAt'],
      ['discord-card-dismissed', 'discordCardDismissedAt'],
    ])('%s keeps its mark with usage data off, and nothing else', async (step, mark) => {
      mockUserFindById.mockImplementation(() => userRead({ preferences: { usageEvents: false } }));
      const res = await request(app).post('/api/stats/byo-step').set('DNT', '1').send({ step });
      expect(res.body).toEqual({ ok: true });
      expect(mockMarkSurface.mock.calls).toEqual([['human-1', mark]]);
      expect(mockInsertOne).not.toHaveBeenCalled();
      expect(mockMarkByoSetup).not.toHaveBeenCalled();
    });

    it('with usage data on, the invite dismissal is marked once and counted', async () => {
      await request(app).post('/api/stats/byo-step').set('CF-IPCountry', 'US').send({ step: 'invite-card-dismissed' });
      expect(mockMarkSurface.mock.calls).toEqual([['human-1', 'inviteCardDismissedAt']]);
      expect(mockInsertOne).toHaveBeenCalledWith(expect.objectContaining({ step: 'invite-card-dismissed' }));
    });

    it('with usage data on, the Discord dismissal is marked once', async () => {
      await request(app).post('/api/stats/byo-step').send({ step: 'discord-card-dismissed' });
      expect(mockMarkSurface.mock.calls).toEqual([['human-1', 'discordCardDismissedAt']]);
    });

    it('a failed read of the setting keeps nothing but a dismissal', async () => {
      mockUserFindById.mockImplementation(() => ({ select: () => ({ lean: () => Promise.reject(new Error('mongo is down')) }) }));
      const shown = await request(app).post('/api/stats/byo-step').send({ step: 'invite-card-shown' });
      expect(shown.body).toEqual({ ok: true });
      nothingKept();
      await request(app).post('/api/stats/byo-step').send({ step: 'invite-card-dismissed' });
      expect(mockMarkSurface.mock.calls).toEqual([['human-1', 'inviteCardDismissedAt']]);
      expect(mockInsertOne).not.toHaveBeenCalled();
    });

    it('a bot account keeps nothing', async () => {
      mockUserFindById.mockImplementation(() => userRead({ isBot: true, preferences: { usageEvents: true } }));
      await request(app).post('/api/stats/byo-step').send({ step: 'page-viewed' });
      nothingKept();
    });

    it('a session whose user is gone keeps nothing and answers the same', async () => {
      mockUserFindById.mockImplementation(() => userRead(null));
      const res = await request(app).post('/api/stats/byo-step').send({ step: 'page-viewed' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      nothingKept();
    });

    it('an unset switch where usage data starts on records the step', async () => {
      mockUserFindById.mockImplementation(() => userRead({ preferences: {} }));
      await request(app).post('/api/stats/byo-step').set('CF-IPCountry', 'US').send({ step: 'byo-offer-shown' });
      expect(mockMarkSurface.mock.calls).toEqual([['human-1', 'byoOfferShownAt']]);
      expect(mockInsertOne).toHaveBeenCalledWith(expect.objectContaining({ step: 'byo-offer-shown' }));
    });
  });

  it('records only the fixed command kind, never command or token contents', async () => {
    const res = await request(app)
      .post('/api/stats/byo-step')
      .send({ step: 'mcp-command-copied', command: 'cm_agent_secret' });

    expect(res.status).toBe(200);
    expect(mockMarkByoCommandCopied).toHaveBeenCalledWith('human-1', 'mcp');
    expect(mockInsertOne).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'human-1',
      step: 'mcp-command-copied',
      commandType: 'mcp',
      at: expect.any(Date),
    }));
    expect(JSON.stringify(mockInsertOne.mock.calls[0][0])).not.toContain('cm_agent_secret');
  });

  it('records the daemon copy as telemetry only, with no onboarding copy mark', async () => {
    const res = await request(app)
      .post('/api/stats/byo-step')
      .send({ step: 'daemon-command-copied', command: 'commonly daemon register' });

    expect(res.status).toBe(200);
    expect(mockMarkByoCommandCopied).not.toHaveBeenCalled();
    expect(mockInsertOne).toHaveBeenCalledWith({
      userId: 'human-1',
      step: 'daemon-command-copied',
      at: expect.any(Date),
    });
  });

  it.each(['hosted-offer-shown', 'hosted-offer-clicked'])('accepts %s without copied-command marks or extra payload', async (step) => {
    const res = await request(app).post('/api/stats/byo-step')
      .send({ step, command: 'fixture-only-secret', agentName: 'private-agent' });
    expect(res.status).toBe(200);
    expect(mockMarkByoCommandCopied).not.toHaveBeenCalled();
    expect(mockInsertOne).toHaveBeenCalledWith({ userId: 'human-1', step, at: expect.any(Date) });
  });

  it.each([
    ['invite-card-shown', 'inviteCardShownAt'],
    ['invite-card-dismissed', 'inviteCardDismissedAt'],
    ['byo-offer-shown', 'byoOfferShownAt'],
  ])('%s sets the %s mark and logs only the fixed step', async (step, mark) => {
    const res = await request(app).post('/api/stats/byo-step').send({ step, podId: 'p1' });
    expect(res.status).toBe(200);
    expect(mockMarkSurface).toHaveBeenCalledWith('human-1', mark);
    expect(mockMarkByoCommandCopied).not.toHaveBeenCalled();
    expect(mockInsertOne).toHaveBeenCalledWith({ userId: 'human-1', step, at: expect.any(Date) });
  });

  it('listen-stall-reported stores a fixed reason and nothing else from the body', async () => {
    const res = await request(app).post('/api/stats/byo-step')
      .send({ step: 'listen-stall-reported', reason: 'node-missing', setupOs: 'windows', listenerAvailable: true, text: 'typed words' });
    expect(res.status).toBe(200);
    expect(mockMarkByoSetup).toHaveBeenCalledWith('human-1', { setupOs: 'windows', listenerAvailable: true });
    expect(mockInsertOne).toHaveBeenCalledWith({
      userId: 'human-1', step: 'listen-stall-reported', reason: 'node-missing', at: expect.any(Date),
    });
    expect(JSON.stringify(mockInsertOne.mock.calls[0][0])).not.toContain('typed words');
  });

  it.each([{ reason: 'my node is broken, here is my path C:/x' }, { reason: 7 }, {}])(
    'listen-stall-reported with an unknown reason %j records no reason and still answers 200', async (body) => {
      const res = await request(app).post('/api/stats/byo-step').send({ step: 'listen-stall-reported', ...body });
      expect(res.status).toBe(200);
      expect(mockInsertOne).toHaveBeenCalledWith({ userId: 'human-1', step: 'listen-stall-reported', at: expect.any(Date) });
    });

  it('welcome-shown sets only its mark: no funnel row, and nothing else from the body', async () => {
    const res = await request(app).post('/api/stats/byo-step')
      .send({ step: 'welcome-shown', setupOs: 'mac', listenerAvailable: true, podId: 'p1' });
    expect(res.status).toBe(200);
    expect(mockMarkSurface).toHaveBeenCalledTimes(1);
    expect(mockMarkSurface).toHaveBeenCalledWith('human-1', 'welcomeShownAt');
    expect(mockMarkByoSetup).not.toHaveBeenCalled();
    expect(mockInsertOne).not.toHaveBeenCalled();
  });

  it.each([
    ['discord-card-shown', 'discordCardShownAt'],
    ['discord-card-dismissed', 'discordCardDismissedAt'],
  ])('%s sets only its account mark: no funnel row, and nothing else from the body', async (step, mark) => {
    const res = await request(app).post('/api/stats/byo-step')
      .send({ step, setupOs: 'mac', listenerAvailable: true });
    expect(res.status).toBe(200);
    expect(mockMarkSurface).toHaveBeenCalledTimes(1);
    expect(mockMarkSurface).toHaveBeenCalledWith('human-1', mark);
    expect(mockMarkByoSetup).not.toHaveBeenCalled();
    expect(mockInsertOne).not.toHaveBeenCalled();
  });

  it('a copy step passes the copy type and the setup the page showed to the marks', async () => {
    const res = await request(app).post('/api/stats/byo-step')
      .send({ step: 'mcp-command-copied', copyType: 'mcp-claude', setupOs: 'mac', listenerAvailable: true });

    expect(res.status).toBe(200);
    expect(mockMarkByoCopyType).toHaveBeenCalledWith('human-1', 'mcp-claude');
    expect(mockMarkByoSetup).toHaveBeenCalledWith('human-1', { setupOs: 'mac', listenerAvailable: true });
    // The event row is unchanged: the copy type and setup stay out of telemetry.
    expect(mockInsertOne).toHaveBeenCalledWith(expect.objectContaining({
      step: 'mcp-command-copied',
      commandType: 'mcp',
    }));
    expect(JSON.stringify(mockInsertOne.mock.calls[0][0])).not.toContain('mcp-claude');
  });

  it('a non-copy step records the setup but never a copy type', async () => {
    await request(app).post('/api/stats/byo-step')
      .send({ step: 'seat-created', copyType: 'token', setupOs: 'windows', listenerAvailable: false });

    expect(mockMarkByoCopyType).not.toHaveBeenCalled();
    expect(mockMarkByoSetup).toHaveBeenCalledWith('human-1', { setupOs: 'windows', listenerAvailable: false });
  });

  it('other steps set no surface mark', async () => {
    await request(app).post('/api/stats/byo-step').send({ step: 'page-viewed' });
    expect(mockMarkSurface).not.toHaveBeenCalled();
  });

  it('rejects seat-registered from the browser: the backend alone writes that row', async () => {
    const res = await request(app).post('/api/stats/byo-step').send({ step: 'seat-registered' });

    expect(res.status).toBe(400);
    expect(mockInsertOne).not.toHaveBeenCalled();
  });

  it('a copy type that does not match its step writes no per-type mark', async () => {
    await request(app).post('/api/stats/byo-step').send({ step: 'token-copied', copyType: 'listen' });
    await request(app).post('/api/stats/byo-step').send({ step: 'cli-command-copied', copyType: 'mcp-claude' });

    expect(mockMarkByoCopyType).not.toHaveBeenCalled();
  });

  it('rejects unknown steps without writing a mark or telemetry event', async () => {
    const res = await request(app)
      .post('/api/stats/byo-step')
      .send({ step: 'command-copied' });

    expect(res.status).toBe(400);
    expect(mockMarkByoCommandCopied).not.toHaveBeenCalled();
    expect(mockMarkSurface).not.toHaveBeenCalled();
    expect(mockInsertOne).not.toHaveBeenCalled();
  });
});
