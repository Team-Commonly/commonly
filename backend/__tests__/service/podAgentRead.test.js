process.env.PG_HOST = '';
process.env.JWT_SECRET = 'pod-agent-read-test-secret';

const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

// One agent's page follows the same rule as the list of a pod's agents
// (docs/architecture/pod-read-access.md).
describe('GET /api/registry/pods/:podId/agents/:name', () => {
  let app;
  let seq = 0;

  const makeUser = (extra = {}) => {
    seq += 1;
    return User.create({
      username: `u${seq}-${new mongoose.Types.ObjectId()}`,
      email: `u${seq}-${new mongoose.Types.ObjectId()}@test.invalid`,
      password: 'Password123!',
      verified: true,
      ...extra,
    });
  };
  const read = (pod, user) => request(app).get(`/api/registry/pods/${pod._id}/agents/nova`)
    .set('Authorization', `Bearer ${jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET)}`);

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
  });
  beforeEach(async () => { await clearMongoDb(); });
  afterAll(closeMongoDb);

  it('opens a direct chat between two agents for an agent\'s owner, not for an admin', async () => {
    const [owner, admin] = [await makeUser(), await makeUser({ role: 'admin' })];
    const nova = await makeUser({ isBot: true, botMetadata: { agentName: 'nova', ownerUserId: owner._id } });
    const other = await makeUser({ isBot: true, botMetadata: { agentName: 'other' } });
    const chat = await Pod.create({
      name: 'a direct chat', type: 'agent-dm', createdBy: nova._id, members: [nova._id, other._id],
    });
    await AgentInstallation.create({
      agentName: 'nova', instanceId: 'default', podId: chat._id, installedBy: owner._id, version: '1.0.0', status: 'active',
    });

    await read(chat, admin).expect(403);
    await read(chat, owner).expect(200);
  });
});
