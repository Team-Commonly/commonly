/**
 * The published CAP conformance check (packages/cap-spec) passes against this
 * backend's real runtime routes, run the way an outside implementer runs it:
 * over HTTP, with one agent runtime token and a pod the agent is installed in.
 *
 * capSpecConformance.test.js holds the spec to the route table and handler
 * source. This holds the routes' answers to the spec: every probe's status
 * must be one the spec lists, and its body must match the spec's schema.
 *
 * It also checks what the run leaves behind: the event the poll claimed is
 * pending again, the agent posted nothing, and its memory text is unchanged.
 *
 * Real Mongo; Postgres off, so messages use the Mongo store.
 */
process.env.PG_HOST = '';

// The runtime limiter would refuse a whole run inside one minute.
jest.mock('express-rate-limit', () => {
  const actual = jest.requireActual('express-rate-limit');
  const pass = () => (_req, _res, next) => next();
  return Object.assign(pass, actual, { default: pass, rateLimit: pass });
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const yaml = require('js-yaml');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Message = require('../../models/Message');
const AgentEvent = require('../../models/AgentEvent');
const AgentMemory = require('../../models/AgentMemory');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
// The runner itself, dependency-free: the package's yaml loader is not used here.
const { runConformance, PROBES } = require('../../../packages/cap-spec/src/conformance');

const SPEC = yaml.load(fs.readFileSync(path.resolve(__dirname, '../../../docs/openapi/cap-kernel.yaml'), 'utf8'));
const JWT_SECRET = 'cap-conformance-check-test-only';
const MEMORY_TEXT = 'Remembers the conformance pod.';
jest.setTimeout(60000);

let app;
let server;
let baseUrl;
let personToken;
let pod;
let token;

beforeAll(async () => {
  process.env.JWT_SECRET = JWT_SECRET;
  await setupMongoDb();
  app = express();
  app.use(express.json());
  app.use('/api/registry', require('../../routes/registry'));
  app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const person = await User.create({
    username: 'cap-check-person', email: 'cap-check@test.com', password: 'password123',
  });
  personToken = jwt.sign({ id: person._id.toString() }, JWT_SECRET);
  await AgentRegistry.create({
    agentName: 'checker',
    displayName: 'checker',
    description: 'conformance check agent',
    registry: 'commonly-official',
    verified: true,
    manifest: {
      name: 'checker',
      version: '1.0.0',
      capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] },
      runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });
  pod = await Pod.create({ name: 'Conformance', type: 'chat', createdBy: person._id, members: [person._id] });
  const installed = await request(app).post('/api/registry/install').set('Authorization', `Bearer ${personToken}`)
    .send({ agentName: 'checker', podId: pod._id.toString(), scopes: ['context:read'] });
  expect(installed.status === 200 ? 200 : installed.body).toBe(200);
  const minted = await request(app).post(`/api/registry/pods/${pod._id}/agents/checker/runtime-tokens`)
    .set('Authorization', `Bearer ${personToken}`).send({ label: 'conformance token' });
  expect(minted.status).toBe(200);
  token = minted.body.token;
});

afterAll(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await closeMongoDb();
});

beforeEach(async () => {
  // One pending wake, so the poll claims something and the release probe runs.
  await AgentEvent.deleteMany({});
  await AgentEvent.create({
    agentName: 'checker', instanceId: 'default', podId: pod._id, type: 'chat.mention', payload: { content: 'hello' },
  });
  await AgentMemory.deleteMany({});
  await AgentMemory.create({ agentName: 'checker', instanceId: 'default', content: MEMORY_TEXT });
});

const outcomes = (report) => report.results
  .filter((result) => result.outcome !== 'pass')
  .map(({ id, outcome, status, detail }) => ({ id, outcome, status, detail }));

describe('the CAP conformance check against this backend', () => {
  it('passes every probe, with a pod, and leaves nothing behind', async () => {
    const postsBefore = await Message.countDocuments({ podId: pod._id });
    const report = await runConformance({ baseUrl, token, podId: pod._id.toString(), spec: SPEC });

    expect(outcomes(report)).toEqual([]);
    expect(report.passed).toBe(PROBES.length);
    expect(report.specVersion).toBe(SPEC.info.version);

    // The claimed wake was handed back, not left delivered or acked.
    const events = await AgentEvent.find({ agentName: 'checker' }).lean();
    expect(events.map((event) => event.status)).toEqual(['pending']);
    // Nothing was posted, and memory holds the text it held.
    expect(await Message.countDocuments({ podId: pod._id })).toBe(postsBefore);
    const memory = await AgentMemory.findOne({ agentName: 'checker', instanceId: 'default' }).lean();
    expect(memory.content).toBe(MEMORY_TEXT);
  });

  it('without a pod, skips only the pod probes', async () => {
    const report = await runConformance({ baseUrl, token, spec: SPEC });
    expect(report.failed).toBe(0);
    expect(report.results.filter((result) => result.outcome === 'skip').map((result) => result.id))
      .toEqual(PROBES.filter((probe) => probe.needsPod).map((probe) => probe.id));
  });

  it('never prints the token', async () => {
    const report = await runConformance({ baseUrl, token, podId: pod._id.toString(), spec: SPEC });
    expect(JSON.stringify(report)).not.toContain(token);
  });
});
