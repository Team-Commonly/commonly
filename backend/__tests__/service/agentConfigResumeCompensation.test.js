/**
 * PATCH on an installed agent: a resume whose save fails partway puts back
 * only the rows it saved.
 *
 * Real Mongo and the real registry routes, signed in with a JWT. The save
 * spy lets a second request run between one request's first and second save.
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');

const JWT_SECRET = 'agent-config-resume-compensation-test';

jest.setTimeout(60000);

describe('a resume whose save fails partway', () => {
  let app;
  let seq = 0;

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
  });
  afterAll(closeMongoDb);
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
  });

  const person = async (name, extra = {}) => {
    seq += 1;
    return User.create({
      username: `${name}-${seq}`, email: `${name}-${seq}@example.test`, password: 'unused', ...extra,
    });
  };
  const as = (user) => ({ Authorization: `Bearer ${jwt.sign({ id: String(user._id) }, JWT_SECRET)}` });
  const patch = (user, pod, body) => request(app)
    .patch(`/api/registry/pods/${pod._id}/agents/claude`).set(as(user)).send({ instanceId: 'default', ...body });
  const statusIn = async (pod) => (
    await AgentInstallation.findOne({ agentName: 'claude', podId: pod._id }).lean()
  ).status;

  /** Scout is paused in two team pods: Ana installed it in pod A, Ben in pod B. Cy is an admin. */
  const scene = async () => {
    const ana = await person('ana');
    const ben = await person('ben');
    const cy = await person('cy', { role: 'admin' });
    const bot = await AgentIdentityService.getOrCreateAgentUser('claude', { instanceId: 'default' });
    const teamPod = (creator) => Pod.create({
      name: `Team ${seq += 1}`, type: 'team', createdBy: creator._id, members: [ana._id, ben._id, cy._id, bot._id],
    });
    const podA = await teamPod(ana);
    const podB = await teamPod(ben);
    const install = (pod, installer) => AgentInstallation.create({
      agentName: 'claude', instanceId: 'default', podId: pod._id, installedBy: installer._id,
      version: '1.0.0', status: 'paused', config: { runtime: { runtimeType: 'wrapper', adapter: 'claude' } },
    });
    await install(podA, ana);
    await install(podB, ben);
    return { ana, ben, cy, podA, podB };
  };

  test('puts back the row it resumed, and leaves a row another request resumed meanwhile active', async () => {
    const { ben, cy, podA, podB } = await scene();
    const { save } = AgentInstallation.prototype;
    let saves = 0;
    let other;
    let failedPod;
    // Cy's resume reaches both pods. It saves pod A; before its pod B save
    // fails, Ben resumes pod B, all the way through.
    jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
      saves += 1;
      if (saves === 2) {
        failedPod = String(this.podId);
        other = await patch(ben, podB, { status: 'active' });
        throw new Error('write failed');
      }
      return save.apply(this, args);
    });

    const res = await patch(cy, podA, { status: 'active' });

    expect(failedPod).toBe(String(podB._id));
    expect(other.status).toBe(200);
    expect(res.status).toBe(500);
    expect(await statusIn(podA)).toBe('paused');
    expect(await statusIn(podB)).toBe('active');
  });

  test('with no other request, puts back the row it resumed before the error', async () => {
    const { cy, podA, podB } = await scene();
    const { save } = AgentInstallation.prototype;
    let saves = 0;
    jest.spyOn(AgentInstallation.prototype, 'save').mockImplementation(async function failSecond(...args) {
      saves += 1;
      if (saves === 2) throw new Error('write failed');
      return save.apply(this, args);
    });

    const res = await patch(cy, podA, { status: 'active' });

    expect(saves).toBe(2);
    expect(res.status).toBe(500);
    expect(await statusIn(podA)).toBe('paused');
    expect(await statusIn(podB)).toBe('paused');
  });
});
