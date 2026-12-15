/**
 * A built-in agent's name is refused to a non-admin self-serve install on the
 * runtime the row will be STORED with, not only the runtime the caller writes.
 *
 * The check used to read `config.runtime.runtimeType` as sent. An install that
 * sends none gets its runtime filled in later, from the registry manifest and
 * then the agent type's own runtime, and for `claude-code` that runtime is one
 * Commonly doesn't run. So `{ agentName: 'claude-code', config: {} }` from a
 * non-admin skipped the check and recorded them as the installer of the
 * built-in's identity, which is what the runtime-token route asks for.
 *
 * Real Mongo and the real install route, with the registry row the server
 * bootstraps from the shipped manifest: the claim is about which identity rows
 * exist and whose they are.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../../services/agentEventService', () => ({
  enqueue: jest.fn(async () => ({ _id: 'stub-event' })),
}));

const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const registryRoutes = require('../../routes/registry');

const JWT_SECRET = 'reserved-name-stored-runtime';
// The manifest agentBootstrapService registers at boot from the image
// (dist/services/../../external is the backend's own external/). It declares
// no runtimeType, so the install row's runtime comes from AGENT_TYPES.
const SHIPPED = JSON.parse(fs.readFileSync(path.join(
  __dirname, '..', '..', 'external', 'commonly-agent-services', 'claude-code', 'manifest.json',
), 'utf8'));
// The scopes the manifest requires, as any caller would send them.
const CLAUDE_CODE_SCOPES = SHIPPED.manifest.context.required;

jest.setTimeout(60000);

describe('a built-in name is checked on the stored runtime', () => {
  let app;
  let alice;
  let admin;
  let pod;
  const saved = {};

  const bearer = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, JWT_SECRET)}`;
  const install = (user, body) => request(app)
    .post('/api/registry/install')
    .set('Authorization', bearer(user))
    .send({ podId: String(pod._id), scopes: ['context:read'], ...body });
  const rowsFor = (agentName) => AgentInstallation.countDocuments({ agentName });

  beforeAll(async () => {
    ['JWT_SECRET', 'PG_HOST'].forEach((key) => { saved[key] = process.env[key]; });
    delete process.env.PG_HOST;
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
  });

  afterAll(async () => {
    Object.entries(saved).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    await closeMongoDb();
  });

  beforeEach(async () => {
    await Promise.all([
      AgentInstallation.deleteMany({}), AgentRegistry.deleteMany({}), Pod.deleteMany({}), User.deleteMany({}),
    ]);
    alice = await User.create({ username: 'rn-alice', email: 'rn-alice@test.invalid', password: 'password123' });
    admin = await User.create({
      username: 'rn-admin', email: 'rn-admin@test.invalid', password: 'password123', role: 'admin',
    });
    pod = await Pod.create({ name: 'Alice pod', type: 'chat', createdBy: alice._id, members: [alice._id, admin._id] });
    expect(SHIPPED.agentName).toBe('claude-code');
    expect(SHIPPED.manifest.runtime.runtimeType).toBeUndefined();
    await AgentRegistry.create({
      agentName: SHIPPED.agentName,
      displayName: SHIPPED.displayName,
      description: SHIPPED.description,
      manifest: SHIPPED.manifest,
      latestVersion: SHIPPED.version,
      registry: SHIPPED.registry || 'commonly-official',
      verified: SHIPPED.verified || false,
      versions: [{ version: SHIPPED.version, manifest: SHIPPED.manifest, publishedAt: new Date() }],
    });
  });

  it.each([
    ['config {}', { config: {} }],
    ['no config at all', {}],
    ['an instanceId of its own', { config: {}, instanceId: 'my-seat' }],
  ])('a non-admin claude-code install with %s is refused, and nothing is written', async (_label, body) => {
    const res = await install(alice, { agentName: 'claude-code', scopes: CLAUDE_CODE_SCOPES, ...body });
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: 'agent_name_reserved' });
    expect(await rowsFor('claude-code')).toBe(0);
    expect(await User.countDocuments({ isBot: true })).toBe(0);
  });

  it('an admin placing the built-in is not this refusal', async () => {
    const res = await install(admin, { agentName: 'claude-code', scopes: CLAUDE_CODE_SCOPES, config: {} });
    expect(res.body.code).not.toBe('agent_name_reserved');
    expect(res.status).toBe(200);
    expect(await rowsFor('claude-code')).toBe(1);
  });

  it('the owner of a seat under the name can still add it to another pod', async () => {
    // A row with no runtime, as an operator-placed seat handed over to a
    // person leaves it. An addition creates no identity, so this gate keeps
    // its rule on what the addition sends.
    await AgentInstallation.collection.insertOne({
      agentName: 'claude-code', instanceId: 'handed-over', podId: pod._id, installedBy: alice._id,
      version: SHIPPED.version, status: 'active', createdAt: new Date(),
      config: {}, scopes: CLAUDE_CODE_SCOPES, displayName: 'Handed over',
    });
    const second = await Pod.create({ name: 'Second pod', type: 'chat', createdBy: alice._id, members: [alice._id] });
    const res = await request(app)
      .post(`/api/registry/agents/claude-code/pods/${second._id}?instanceId=handed-over`)
      .set('Authorization', bearer(alice))
      .send({});
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 200, code: undefined });
    expect(await AgentInstallation.countDocuments({ agentName: 'claude-code', podId: second._id })).toBe(1);
  });

  // A built-in whose own runtime is one Commonly runs, published with no
  // driver in its manifest, as codex and openclaw are.
  const seedOfficial = (name) => AgentRegistry.create({
    agentName: name, displayName: name, description: name,
    manifest: { ...SHIPPED.manifest, name, context: { required: ['context:read'] } },
    latestVersion: '1.0.0', registry: 'commonly-official', verified: true,
    versions: [{ version: '1.0.0', manifest: { ...SHIPPED.manifest, name }, publishedAt: new Date() }],
  });

  // `runtimeType: false` read as absent in the check, so codex's cloud runtime
  // skipped it, while the write stored the string "false", which no gate
  // knows: the caller became the installer and could mint the key.
  it.each([
    ['codex', false], ['codex', 0], ['openclaw', false], ['openclaw', 0],
    ['codex', { type: 'codex' }], ['claude-code', ['claude-code']],
  ])('a non-admin %s install with runtimeType %j is refused before anything is written', async (name, runtimeType) => {
    if (name !== 'claude-code') await seedOfficial(name);
    const res = await install(alice, {
      agentName: name,
      instanceId: 'alice-own',
      scopes: name === 'claude-code' ? CLAUDE_CODE_SCOPES : ['context:read'],
      config: { runtime: { runtimeType } },
    });
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code: 'invalid_runtime_type' });
    expect(await rowsFor(name)).toBe(0);
    expect(await User.countDocuments({ isBot: true })).toBe(0);
  });

  it('a blank runtimeType is judged and stored as no runtime', async () => {
    const refused = await install(alice, {
      agentName: 'claude-code', scopes: CLAUDE_CODE_SCOPES, config: { runtime: { runtimeType: '   ' } },
    });
    expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 409, code: 'agent_name_reserved' });

    const placed = await install(admin, {
      agentName: 'claude-code', scopes: CLAUDE_CODE_SCOPES, config: { runtime: { runtimeType: '   ' } },
    });
    expect(placed.status).toBe(200);
    const row = await AgentInstallation.findOne({ agentName: 'claude-code' }).lean();
    expect(row.config?.runtime?.runtimeType).toBeUndefined();
  });

  it('a self-serve install under a name of the caller\'s own still goes through', async () => {
    const res = await install(alice, { agentName: 'alice-helper', config: { runtime: { runtimeType: 'webhook' } } });
    expect(res.status).toBe(200);
    expect(await rowsFor('alice-helper')).toBe(1);
  });
});
