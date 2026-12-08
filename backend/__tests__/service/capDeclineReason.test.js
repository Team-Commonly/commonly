/**
 * CAP's decline, through the real routes: a client that acks `no_action` with
 * a `reason` (an event it didn't read, such as a type it doesn't know) leaves
 * the unread pod messages delivered beside the event unsettled; a bare
 * `no_action` settles them. docs/openapi/cap-kernel.yaml (AckResult.outcome)
 * states this rule, and capSpecConformance.test.js checks the text; this
 * checks the route carries `reason` through to the decision.
 *
 * Real Mongo, the real claim (GET /events) and the real ack route.
 */
process.env.PG_HOST = '';

// The runtime limiter would refuse this many calls a minute.
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentEvent = require('../../models/AgentEvent');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');

const JWT_SECRET = 'cap-decline-reason-test-only';
const BACKLOG = 5;
jest.setTimeout(60000);

let app;
let personToken;
let person;
let pod;
let token;

beforeAll(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  person = await User.create({ username: 'decline-person', email: 'decline-person@test.com', password: 'password123' });
  personToken = jwt.sign({ id: person._id.toString() }, JWT_SECRET);
  await AgentRegistry.create({
    agentName: 'alice',
    displayName: 'alice',
    description: 'decline reason agent',
    registry: 'commonly-official',
    verified: true,
    manifest: {
      name: 'alice',
      version: '1.0.0',
      capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] },
      runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });
});

afterAll(closeMongoDb);

beforeEach(async () => {
  await Promise.all([AgentInstallation.deleteMany({}), AgentEvent.deleteMany({})]);
  await User.updateMany({ isBot: true }, { $set: { agentRuntimeTokens: [] } });
  pod = await Pod.create({ name: 'Decline', type: 'chat', createdBy: person._id, members: [person._id] });
  const installed = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${personToken}`)
    .send({ agentName: 'alice', podId: pod._id.toString(), scopes: ['context:read'] });
  expect(installed.status === 200 ? 200 : installed.body).toBe(200);
  const minted = await request(app).post(`/api/registry/pods/${pod._id}/agents/alice/runtime-tokens`)
    .set('Authorization', `Bearer ${personToken}`).send({ label: 'alice token' });
  expect(minted.status).toBe(200);
  token = minted.body.token;
  // The install can queue its own wake (a first greeting); only this test's
  // wake may carry the backlog.
  await AgentEvent.deleteMany({});

  // Unread pod messages, older than the wake, then a wake of a product type.
  const now = Date.now();
  await AgentEvent.collection.insertMany(Array.from({ length: BACKLOG }, (_, index) => ({
    agentName: 'alice',
    instanceId: 'default',
    podId: pod._id,
    type: 'message.posted',
    deliveryMode: 'digest',
    status: 'pending',
    attempts: 0,
    payload: { messageId: `m${index + 1}`, content: 'ambient body' },
    createdAt: new Date(now - (BACKLOG - index + 1) * 60000),
    updatedAt: new Date(now - (BACKLOG - index + 1) * 60000),
  })));
  await AgentEvent.create({
    agentName: 'alice', instanceId: 'default', podId: pod._id, type: 'curate', payload: { content: 'curate the feeds' },
  });
});

const unread = () => AgentEvent.countDocuments({ deliveryMode: 'digest', status: { $in: ['pending', 'delivered'] } });

// Claim the wake the way a CAP client does, then ack it with `result`.
const claimAndAck = async (result) => {
  const claimed = await request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${token}`);
  expect(claimed.status).toBe(200);
  const wake = claimed.body.events.find((event) => event.type === 'curate');
  expect(wake).toBeDefined();
  // The wake carries the backlog: that's what the ack settles, or not.
  expect((await AgentEvent.findById(wake._id).lean()).digestSnapshotAt).toEqual(expect.any(Date));
  const acked = await request(app).post(`/api/agents/runtime/events/${wake._id}/ack`)
    .set('Authorization', `Bearer ${token}`)
    .send({ deliveryId: wake.deliveryId, result });
  expect(acked.status).toBe(200);
  return AgentEvent.findById(wake._id).lean();
};

describe('a CAP decline through the ack route', () => {
  test('no_action with a reason keeps the reason and leaves the carried messages unread', async () => {
    const row = await claimAndAck({ outcome: 'no_action', reason: 'unknown_event_type' });
    expect(row.status).toBe('acked');
    expect(row.delivery).toMatchObject({ outcome: 'no_action', reason: 'unknown_event_type' });
    expect(await unread()).toBe(BACKLOG);
  });

  test('a bare no_action settles the carried messages', async () => {
    const row = await claimAndAck({ outcome: 'no_action' });
    expect(row.delivery).toMatchObject({ outcome: 'no_action' });
    expect(await unread()).toBe(0);
  });
});
