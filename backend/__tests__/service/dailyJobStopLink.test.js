// The digest email's "Stop it" link for a hosted agent's daily job (F779),
// against real models: the token finds the person, and only their own job on.
const express = require('express');
const request = require('supertest');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const emailRoutes = require('../../routes/email');

const TOKEN = 'c'.repeat(48);

describe('GET /api/email/daily-job/stop/:token', () => {
  let app; let owner; let other;
  const job = (installedBy, agentName, schedule = {}) => AgentInstallation.create({
    agentName, instanceId: 'default', podId: installedBy, version: '1', installedBy, status: 'active',
    config: new Map([
      ['runtime', { runtimeType: 'hosted' }],
      ['hosted', { engine: 'native', provisionedAt: new Date() }],
      ['schedule', { enabled: true, time: '07:47', timezone: 'UTC', prompt: 'x', firstJob: true, ...schedule }],
    ]),
  });
  const scheduleOf = async (agentName) => (await AgentInstallation.findOne({ agentName }).lean()).config.schedule;

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
    app.use('/api/email', emailRoutes);
  });
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({
      username: 'job-owner', email: 'j@test.com', password: 'password123', digestUnsubscribeToken: TOKEN,
    });
    other = await User.create({
      username: 'job-other', email: 'k@test.com', password: 'password123', digestUnsubscribeToken: 'd'.repeat(48),
    });
  });

  it('turns off the person\'s daily job and nothing else, and a second click is harmless', async () => {
    await job(owner._id, 'mine');
    await job(owner._id, 'set-by-them', { firstJob: false });
    await job(other._id, 'theirs');
    const res = await request(app).get(`/api/email/daily-job/stop/${TOKEN}`).set('CF-Connecting-IP', '203.0.113.20');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('daily job is off');
    expect((await scheduleOf('mine')).enabled).toBe(false);
    expect((await scheduleOf('set-by-them')).enabled).toBe(true);
    expect((await scheduleOf('theirs')).enabled).toBe(true);
    // The digests themselves stay on.
    expect((await User.findById(owner._id).lean()).emailPreferences.dailyDigest).toBe(true);

    const again = await request(app).get(`/api/email/daily-job/stop/${TOKEN}`).set('CF-Connecting-IP', '203.0.113.20');
    expect(again.status).toBe(200);
  });

  it('answers 404 to a token no one holds or one of the wrong shape', async () => {
    await job(owner._id, 'mine');
    for (const token of ['e'.repeat(48), 'not-a-token', `${TOKEN}0`]) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(`/api/email/daily-job/stop/${token}`).set('CF-Connecting-IP', '203.0.113.21');
      expect(res.status).toBe(404);
    }
    expect((await scheduleOf('mine')).enabled).toBe(true);
  });
});
