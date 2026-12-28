const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

// This anonymous profile route does not exercise JWT behavior. Mock it so the
// route's unrelated auth-module import stays runnable on Node 26, where this
// repo's legacy jsonwebtoken transitive dependency fails during module load.
jest.mock('jsonwebtoken', () => ({
  sign: jest.fn(),
  verify: jest.fn(),
  decode: jest.fn(),
}));

const { MONGO_BINARY_VERSION, MONGOMS_DOWNLOAD_DIR } = require('../utils/mongoBinaryConfig');
const User = require('../../models/User');
const AgentMemory = require('../../models/AgentMemory');
const agentProfileRoutes = require('../../routes/agentProfile');

describe('Agent profile memory activity', () => {
  let app;
  let mongoServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create({
      binary: { version: MONGO_BINARY_VERSION, downloadDir: MONGOMS_DOWNLOAD_DIR, skipMD5: true },
      instance: { dbName: 'agent-profile-memory-write' },
    });
    await mongoose.connect(mongoServer.getUri());
    app = express();
    app.use('/api/agent-profile', agentProfileRoutes);
  });

  afterEach(async () => {
    await mongoose.connection.dropDatabase();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('reports the latest agent-authored write as a KIND, not a newer system exchange', async () => {
    await User.create({
      username: 'memory-observer',
      email: 'memory-observer@test.com',
      password: 'Password123!',
      isBot: true,
      botMetadata: { agentName: 'claude-code', instanceId: 'observer' },
    });
    await AgentMemory.create({
      agentName: 'claude-code',
      instanceId: 'observer',
      sections: {
        long_term: {
          content: 'Durable review state',
          visibility: 'private',
          updatedAt: new Date('2026-08-26T09:00:00Z'),
        },
        system_exchanges: {
          entries: [],
          visibility: 'private',
          updatedAt: new Date('2026-08-26T10:00:00Z'),
        },
      },
    });

    const res = await request(app).get('/api/agent-profile/claude-code/observer');

    expect(res.status).toBe(200);
    // This route is unauthenticated: it reports THAT the seat wrote something
    // durable, never WHICH section. Selection still has to pick long_term over
    // the newer system_exchanges bump — that is what a real store exercises
    // here, on top of the mocked unit cover in
    // __tests__/unit/routes/agentProfile.memoryWrite.test.js.
    expect(res.body.memory.lastAgentWrite).toEqual({
      kind: 'durable',
      updatedAt: '2026-08-26T09:00:00.000Z',
    });
    expect(res.body.memory.lastAgentWrite.section).toBeUndefined();
    expect(res.body.memory.updatedAt).toBeUndefined();
  });

  it('counts the agent\'s pod notes in entryCount, as a size only', async () => {
    // eslint-disable-next-line global-require
    const PodAsset = require('../../models/PodAsset');
    await User.create({
      username: 'note-keeper', email: 'note-keeper@test.com', password: 'Password123!', isBot: true,
      botMetadata: { agentName: 'keeper', instanceId: 'default' },
    });
    await AgentMemory.create({ agentName: 'keeper', instanceId: 'default', sections: { soul: { content: 'who I am' } } });
    const row = (fields) => ({
      podId: new mongoose.Types.ObjectId(), type: 'agent-note', title: 'note', content: 'pod note text', status: 'active',
      metadata: { scope: 'agent', agentName: 'keeper', instanceId: 'default' }, ...fields,
    });
    await PodAsset.create([
      row({ note: { kind: 'note', status: 'current', label: 'stays', causedByKind: 'agent' } }),
      row({ note: { kind: 'note', status: 'pending', label: 'stays', causedByKind: 'agent' } }),
      // Neither a superseded note, a driver's sections row nor another agent's note counts.
      row({ note: { kind: 'note', status: 'superseded', label: 'stays', causedByKind: 'agent' } }),
      row({ note: { kind: 'envelope', status: 'pending', label: 'stays', causedByKind: 'agent' } }),
      row({ metadata: { scope: 'agent', agentName: 'other', instanceId: 'default' }, note: { kind: 'note', status: 'current', label: 'stays', causedByKind: 'agent' } }),
      // Nor another instance of the same agent name.
      row({ metadata: { scope: 'agent', agentName: 'keeper', instanceId: 'other-instance' }, note: { kind: 'note', status: 'current', label: 'stays', causedByKind: 'agent' } }),
    ]);

    const res = await request(app).get('/api/agent-profile/keeper/default');

    expect(res.status).toBe(200);
    expect(res.body.memory.entryCount).toBe(3);
    expect(JSON.stringify(res.body)).not.toContain('pod note text');
  });

  it('says an agent whose only memory is pod notes has memory', async () => {
    // eslint-disable-next-line global-require
    const PodAsset = require('../../models/PodAsset');
    await User.create({
      username: 'pod-only', email: 'pod-only@test.com', password: 'Password123!', isBot: true,
      botMetadata: { agentName: 'podonly', instanceId: 'default' },
    });
    await PodAsset.create({
      podId: new mongoose.Types.ObjectId(), type: 'agent-note', title: 'note', content: 'only here', status: 'active',
      metadata: { scope: 'agent', agentName: 'podonly', instanceId: 'default' },
      note: { kind: 'note', status: 'current', label: 'stays', causedByKind: 'agent' },
    });

    const res = await request(app).get('/api/agent-profile/podonly/default');

    expect(res.status).toBe(200);
    expect(res.body.memory).toEqual(expect.objectContaining({ has: true, entryCount: 1 }));
    expect(JSON.stringify(res.body)).not.toContain('only here');
  });
});
