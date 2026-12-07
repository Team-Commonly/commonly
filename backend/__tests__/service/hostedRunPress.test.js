// F630: what became of a "Run it here" press is recorded by the routes that
// answer it, so "never pressed" and "pressed and refused" read apart without a
// log read. Real Mongo and the real install and hosted routers: the claim is
// about which rows the requests leave behind.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

jest.mock('../../services/agentMessageService', () => ({ postMessage: jest.fn().mockResolvedValue(true) }));
jest.mock('../../services/firstContactService', () => ({ maybeFireFirstContact: jest.fn().mockResolvedValue(false) }));
jest.mock('../../services/starterTaskService', () => ({
  ...jest.requireActual('../../services/starterTaskService'),
  completeConnectAgentStarterTask: jest.fn().mockResolvedValue(undefined),
}));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const installRouter = require('../../routes/registry/install');
const hostedRouter = require('../../routes/hosted');

const SECRET = 'hosted-run-press-test';
const bearer = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, SECRET)}`;
const telemetry = () => mongoose.connection.db.collection('byo_telemetry');

// The rows are written as the response finishes, never awaited by the route.
const rowsFor = async (user, count) => {
  const deadline = Date.now() + 2000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await telemetry().find({ userId: String(user._id) }).sort({ at: 1, _id: 1 }).toArray();
    if (rows.length >= count || Date.now() > deadline) return rows;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
};
const settle = () => new Promise((resolve) => { setTimeout(resolve, 100); });
const shape = (rows) => rows.map(({ _id, at, userId, ...rest }) => rest);

describe('a "Run it here" press leaves its outcome on the server', () => {
  let app; let owner; let pod;
  const saved = {};

  // From a region where analytics is on until a person turns it off, unless a
  // test names another.
  const install = (user, body, headers = {}) => request(app).post('/api/registry/install')
    .set('Authorization', bearer(user))
    .set({ 'CF-IPCountry': 'US', ...headers })
    .send({ scopes: [], config: { runtime: { runtimeType: 'hosted' } }, podId: String(pod._id), ...body });
  const provision = (user, body) => request(app).post('/api/hosted/provision')
    .set('Authorization', bearer(user))
    .send(body);

  beforeAll(async () => {
    ['JWT_SECRET', 'HOSTED_ENGINE', 'HOSTED_AGENTS_PER_USER', 'LITELLM_BASE_URL', 'LITELLM_MASTER_KEY']
      .forEach((key) => { saved[key] = process.env[key]; });
    process.env.JWT_SECRET = SECRET;
    process.env.LITELLM_BASE_URL = 'http://litellm.test';
    process.env.LITELLM_MASTER_KEY = 'test-key';
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', installRouter);
    app.use('/api/hosted', hostedRouter);
    owner = await User.create({ username: 'run-owner', email: 'run-owner@test.com', password: 'password123' });
    pod = await Pod.create({ name: 'Run pod', type: 'chat', createdBy: owner._id, members: [owner._id] });
  });

  afterAll(async () => {
    Object.entries(saved).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await closeMongoDb();
  });

  beforeEach(async () => {
    process.env.HOSTED_ENGINE = 'native';
    process.env.HOSTED_AGENTS_PER_USER = '1';
    await AgentInstallation.deleteMany({});
    await AgentRegistry.deleteMany({});
    await User.deleteMany({ isBot: true });
    await User.updateOne({ _id: owner._id }, { $unset: { 'preferences.usageEvents': 1 } });
    await telemetry().deleteMany({});
  });

  it('a press that installs and starts leaves pressed, installed and started, with the form it came from', async () => {
    const installed = await install(owner, { agentName: 'run-one', displayName: 'run-one', hostedRunFrom: 'compact' });
    expect(installed.status).toBe(200);
    const started = await provision(owner, { agentName: 'run-one' });
    expect(started.status).toBe(200);

    const rows = await rowsFor(owner, 3);
    expect(shape(rows)).toEqual([
      { step: 'hosted-run-pressed', from: 'compact' },
      { step: 'hosted-run-installed' },
      { step: 'hosted-run-started' },
    ]);
    // Nothing the request named is kept: no agent, pod, name or token.
    expect(JSON.stringify(rows)).not.toMatch(/run-one|Run pod|cm_/);
    expect(rows.every((row) => row.at instanceof Date)).toBe(true);
  });

  it('a press the cap refuses leaves the press and the refusal code', async () => {
    process.env.HOSTED_AGENTS_PER_USER = '0';
    const res = await install(owner, { agentName: 'run-capped', displayName: 'run-capped', hostedRunFrom: 'form' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('hosted_cap_reached');

    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed', from: 'form' },
      { step: 'hosted-run-failed', stage: 'install', code: 'hosted_cap_reached' },
    ]);
  });

  it('a name another agent holds in the pod: the press, then already_installed (the F749 dead end, now readable)', async () => {
    await AgentInstallation.collection.insertOne({
      agentName: 'run-held',
      instanceId: 'default',
      podId: pod._id,
      installedBy: owner._id,
      version: '1.0.0',
      status: 'active',
      displayName: 'run-held',
      config: { runtime: { runtimeType: 'webhook' } },
    });
    const res = await install(owner, { agentName: 'run-held', displayName: 'run-held', hostedRunFrom: 'instead' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('already_installed');

    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed', from: 'instead' },
      { step: 'hosted-run-failed', stage: 'install', code: 'already_installed' },
    ]);
  });

  it('a provision the route refuses leaves failed at the provision stage, with its code', async () => {
    await AgentInstallation.collection.insertOne({
      agentName: 'run-byo',
      instanceId: 'default',
      podId: pod._id,
      installedBy: owner._id,
      version: '1.0.0',
      status: 'active',
      displayName: 'run-byo',
      config: { runtime: { runtimeType: 'webhook' } },
    });
    const res = await provision(owner, { agentName: 'run-byo' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('not_hosted');

    expect(shape(await rowsFor(owner, 1))).toEqual([
      { step: 'hosted-run-failed', stage: 'provision', code: 'not_hosted' },
    ]);
  });

  it('keeps no label outside the fixed set, and an install that is not hosted is no press', async () => {
    const res = await install(owner, { agentName: 'run-label', displayName: 'run-label', hostedRunFrom: 'run-label' });
    expect(res.status).toBe(200);
    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed' },
      { step: 'hosted-run-installed' },
    ]);

    await telemetry().deleteMany({});
    await install(owner, {
      agentName: 'run-webhook', displayName: 'run-webhook', config: { runtime: { runtimeType: 'webhook' } },
    });
    await settle();
    expect(await telemetry().countDocuments({})).toBe(0);
  });

  // The outcome is operational state, kept whatever the analytics setting
  // says. Which button sent the press is page analytics, so `from` follows the
  // same gate as the page's usage events.
  it.each([
    ['DNT', { DNT: '1', 'CF-IPCountry': 'US' }, undefined],
    ['GPC', { 'Sec-GPC': '1', 'CF-IPCountry': 'US' }, undefined],
    ['the person switched analytics off', { 'CF-IPCountry': 'US' }, false],
    ['an unset switch in a region where it starts off', { 'CF-IPCountry': 'DE' }, undefined],
  ])('with %s, the outcome is kept and the button is not', async (_why, headers, preference) => {
    if (preference !== undefined) await User.updateOne({ _id: owner._id }, { $set: { 'preferences.usageEvents': preference } });
    const res = await install(owner, { agentName: 'run-private', displayName: 'run-private', hostedRunFrom: 'compact' }, headers);
    expect(res.status).toBe(200);
    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed' },
      { step: 'hosted-run-installed' },
    ]);
  });

  it('keeps the button for a person who turned analytics on, in a region where it starts off', async () => {
    await User.updateOne({ _id: owner._id }, { $set: { 'preferences.usageEvents': true } });
    const res = await install(owner, { agentName: 'run-opted', displayName: 'run-opted', hostedRunFrom: 'form' }, { 'CF-IPCountry': 'GB' });
    expect(res.status).toBe(200);
    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed', from: 'form' },
      { step: 'hosted-run-installed' },
    ]);
  });

  it('a preference read that fails keeps the press and drops the button', async () => {
    // Opted in, where the button would be kept; only the press's own read of
    // the preference fails, so the install itself is unaffected.
    await User.updateOne({ _id: owner._id }, { $set: { 'preferences.usageEvents': true } });
    const realFindById = User.findById.bind(User);
    const spy = jest.spyOn(User, 'findById').mockImplementation((...args) => {
      const query = realFindById(...args);
      const realSelect = query.select.bind(query);
      query.select = (fields, ...rest) => (fields === 'preferences'
        ? { lean: () => Promise.reject(new Error('mongo is down')) }
        : realSelect(fields, ...rest));
      return query;
    });
    let res;
    try {
      res = await install(owner, { agentName: 'run-unread', displayName: 'run-unread', hostedRunFrom: 'form' }, { 'CF-IPCountry': 'US' });
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(shape(await rowsFor(owner, 2))).toEqual([
      { step: 'hosted-run-pressed' },
      { step: 'hosted-run-installed' },
    ]);
  });

  it('a request without a session leaves no row', async () => {
    const res = await request(app).post('/api/registry/install')
      .send({ agentName: 'run-anon', podId: String(pod._id), config: { runtime: { runtimeType: 'hosted' } } });
    expect(res.status).toBe(401);
    await settle();
    expect(await telemetry().countDocuments({})).toBe(0);
  });
});
