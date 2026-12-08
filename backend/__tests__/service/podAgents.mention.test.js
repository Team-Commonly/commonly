// F44 (A): an agent has three names, and the pod roster showed two of them
// (agentName and instanceId) but not the one a person types to reach it. The
// roster now carries the handle mention routing resolves for each agent.
process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockOwner = { id: new mongoose.Types.ObjectId().toString() };
jest.mock('../../middleware/auth', () => {
  const auth = (req, _res, next) => {
    req.userId = mockOwner.id;
    req.user = { id: mockOwner.id };
    next();
  };
  auth.touchLastActive = () => {};
  return auth;
});

const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');

const app = express();
app.use(express.json());
app.use('/api/registry', require('../../routes/registry/pod-agents'));

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(clearMongoDb);

test('each agent row carries the handle its @mentions route to', async () => {
  const agents = [['cto-walk-1016', 'cto-walk'], ['rivet', 'default']];
  const users = await Promise.all(agents.map(([agentName, instanceId]) => (
    AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId })
  )));
  const pod = await Pod.create({
    name: 'Roster pod', type: 'chat', createdBy: mockOwner.id, members: [mockOwner.id, ...users.map((u) => u._id)],
  });
  await Promise.all(agents.map(([agentName, instanceId]) => AgentInstallation.create({
    agentName, instanceId, podId: pod._id, installedBy: mockOwner.id, status: 'active', version: '1.0.0',
  })));

  const res = await request(app).get(`/api/registry/pods/${pod._id}/agents`).expect(200);

  const byInstance = Object.fromEntries(res.body.agents.map((a) => [a.instanceId, a.mention]));
  expect(byInstance).toEqual({ 'cto-walk': 'cto-walk-1016-cto-walk', default: 'rivet' });
});

test('a mention map that fails to load leaves every row in place, with no handle', async () => {
  const agents = [['cto-walk-1016', 'cto-walk'], ['rivet', 'default']];
  const users = await Promise.all(agents.map(([agentName, instanceId]) => (
    AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId })
  )));
  const pod = await Pod.create({
    name: 'Roster pod', type: 'chat', createdBy: mockOwner.id, members: [mockOwner.id, ...users.map((u) => u._id)],
  });
  await Promise.all(agents.map(([agentName, instanceId]) => AgentInstallation.create({
    agentName, instanceId, podId: pod._id, installedBy: mockOwner.id, status: 'active', version: '1.0.0',
  })));
  const mentions = require('../../services/agentMentionService');
  const load = jest.spyOn(mentions, 'loadPodMentionMap').mockRejectedValueOnce(new Error('mongo blip'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

  try {
    const res = await request(app).get(`/api/registry/pods/${pod._id}/agents`).expect(200);

    expect(load).toHaveBeenCalled();
    const byInstance = Object.fromEntries(res.body.agents.map((a) => [a.instanceId, a.mention]));
    expect(byInstance).toEqual({ 'cto-walk': '', default: '' });
    // No map, no routed keys: the composer falls back to its own reading.
    expect(res.body.agents.map((a) => a.mentionKeys)).toEqual([[], []]);
  } finally {
    load.mockRestore();
    warn.mockRestore();
  }
});

test('an active install whose bot row is missing still carries its routed handle', async () => {
  const pod = await Pod.create({
    name: 'Roster pod', type: 'chat', createdBy: mockOwner.id, members: [mockOwner.id],
  });
  await AgentInstallation.create({
    agentName: 'cto-walk-1016', instanceId: 'cto-walk', podId: pod._id, installedBy: mockOwner.id, status: 'active', version: '1.0.0',
  });

  const res = await request(app).get(`/api/registry/pods/${pod._id}/agents`).expect(200);

  // Mention routing reads the install, so the roster names the same handle.
  expect(res.body.agents.map((a) => [a.instanceId, a.mention])).toEqual([['cto-walk', 'cto-walk-1016-cto-walk']]);
});

// F730: two agents each labelled "Claude Code" where they were installed. The
// identity row of the second carries the suffix, but both installs keep the
// label, and the mention map slugs the install's. So the slug a person sees on
// the first ("claude-code") routes to the second, and only the roster's
// routed keys can tell the composer that.
test('each row lists only the keys that reach its own install', async () => {
  const User = require('../../models/User');
  const agents = [['alpha-claude', 'Claude Code'], ['zz-claude', 'Claude Code (Default)']];
  const users = await Promise.all(agents.map(([agentName]) => (
    AgentIdentityService.getOrCreateAgentUser(agentName, { instanceId: 'default' })
  )));
  await Promise.all(agents.map(([, label], index) => User.updateOne(
    { _id: users[index]._id }, { $set: { 'botMetadata.displayName': label } },
  )));
  const pod = await Pod.create({
    name: 'Two Claude Codes',
    type: 'chat',
    createdBy: mockOwner.id,
    members: [mockOwner.id, ...users.map((u) => u._id)],
  });
  for (const [agentName] of agents) {
    // eslint-disable-next-line no-await-in-loop
    await AgentInstallation.create({
      agentName, instanceId: 'default', displayName: 'Claude Code', podId: pod._id,
      installedBy: mockOwner.id, status: 'active', version: '1.0.0',
    });
  }

  const res = await request(app).get(`/api/registry/pods/${pod._id}/agents`).expect(200);

  const { loadPodMentionMap } = require('../../services/agentMentionService');
  const map = await loadPodMentionMap(pod._id);
  const rows = Object.fromEntries(res.body.agents.map((a) => [a.agentName || a.name, a]));
  expect(rows['alpha-claude'].displayName).toBe('Claude Code');
  expect(rows['zz-claude'].displayName).toBe('Claude Code (Default)');
  Object.entries(rows).forEach(([agentName, row]) => {
    expect(row.mentionKeys.length).toBeGreaterThan(0);
    row.mentionKeys.forEach((key) => expect(map.get(key)?.agentName).toBe(agentName));
  });
  const claimants = Object.keys(rows).filter((agentName) => rows[agentName].mentionKeys.includes('claude-code'));
  expect(claimants).toEqual([map.get('claude-code').agentName]);
  expect(rows['alpha-claude'].mentionKeys).toContain('alpha-claude');
});
