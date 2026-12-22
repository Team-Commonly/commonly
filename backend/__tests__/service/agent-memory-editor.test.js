const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentMemory = require('../../models/AgentMemory');
const { AgentInstallation } = require('../../models/AgentRegistry');
const memoryView = require('../../routes/agentMemoryView');

const SECRET = 'agent-memory-editor-test';
const token = (user) => jwt.sign({ id: String(user._id) }, SECRET);
const base = '/api/agent-memory/editor-agent/machine-1/editable';

describe('owner memory editor', () => {
  let app; let owner; let outsider; let admin; let pod;

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/agent-memory', memoryView);
    owner = await User.create({ username: 'memory-edit-owner', email: 'memory-edit-owner@test.com', password: 'password123' });
    outsider = await User.create({ username: 'memory-edit-outsider', email: 'memory-edit-outsider@test.com', password: 'password123' });
    admin = await User.create({ username: 'memory-edit-admin', email: 'memory-edit-admin@test.com', password: 'password123', role: 'admin' });
    pod = await Pod.create({ name: 'Editor pod', type: 'chat', createdBy: owner._id, members: [owner._id, outsider._id] });
  });

  afterAll(async () => closeMongoDb());

  beforeEach(async () => {
    await AgentInstallation.deleteMany({ agentName: 'editor-agent' });
    await AgentMemory.deleteMany({ agentName: 'editor-agent' });
    await AgentInstallation.create({ agentName: 'editor-agent', instanceId: 'machine-1', podId: pod._id,
      version: '1', installedBy: owner._id });
    await AgentMemory.create({ agentName: 'editor-agent', instanceId: 'machine-1',
      content: 'Old note', sections: {
        long_term: { content: 'Old note', visibility: 'private', updatedAt: new Date('2026-01-01'), byteSize: 8 },
        dedup_state: { content: 'internal key', visibility: 'private', byteSize: 12 },
      } });
  });

  it('shows editable documents only to the installer or admin', async () => {
    const ownerRead = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
    const adminRead = await request(app).get(base).set('Authorization', `Bearer ${token(admin)}`);
    const outsiderRead = await request(app).get(base).set('Authorization', `Bearer ${token(outsider)}`);
    expect(ownerRead.status).toBe(200);
    expect(adminRead.status).toBe(200);
    expect(outsiderRead.status).toBe(403);
    expect(ownerRead.body.sections.long_term.content).toBe('Old note');
    expect(JSON.stringify(ownerRead.body)).not.toContain('internal key');
  });

  it('preserves sibling memory and rejects a stale edit', async () => {
    const read = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
    const revision = read.body.sections.long_term.updatedAt;
    const saved = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'New note', expectedUpdatedAt: revision });
    expect(saved.status).toBe(200);
    const stale = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'Old edit', expectedUpdatedAt: revision });
    expect(stale.status).toBe(409);
    const record = await AgentMemory.findOne({ agentName: 'editor-agent', instanceId: 'machine-1' }).lean();
    expect(record.content).toBe('New note');
    expect(record.sections.long_term.content).toBe('New note');
    expect(record.sections.dedup_state.content).toBe('internal key');
    expect(record.sections.long_term.history[0].content).toBe('Old note');
  });

  it('creates the first memory document and rejects a stale second creation', async () => {
    await AgentMemory.deleteMany({ agentName: 'editor-agent' });
    const first = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'First note', expectedUpdatedAt: null });
    expect(first.status).toBe(200);
    const stale = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'Stale note', expectedUpdatedAt: null });
    expect(stale.status).toBe(409);
    const records = await AgentMemory.find({ agentName: 'editor-agent', instanceId: 'machine-1' }).lean();
    expect(records).toHaveLength(1);
    expect(records[0].content).toBe('First note');
  });

  it('shows legacy long-term content and keeps it in history on the first edit', async () => {
    await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' },
      { $set: { content: 'Legacy note' }, $unset: { 'sections.long_term': 1 } });
    const read = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
    expect(read.body.sections.long_term).toMatchObject({ content: 'Legacy note', updatedAt: null });
    const saved = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'New note', expectedUpdatedAt: null });
    expect(saved.status).toBe(200);
    const record = await AgentMemory.findOne({ agentName: 'editor-agent', instanceId: 'machine-1' }).lean();
    expect(record.sections.long_term.history[0].content).toBe('Legacy note');
  });

  it('blocks another member from editing and refuses unknown sections', async () => {
    const denied = await request(app).patch(`${base}/long_term`).set('Authorization', `Bearer ${token(outsider)}`)
      .send({ content: 'No', expectedUpdatedAt: null });
    const unknown = await request(app).patch(`${base}/dedup_state`).set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'No', expectedUpdatedAt: null });
    expect(denied.status).toBe(403);
    expect(unknown.status).toBe(404);
  });

  it('keeps the editor available to the installer while the agent is paused', async () => {
    await AgentInstallation.updateMany({ agentName: 'editor-agent' }, { $set: { status: 'paused' } });
    const response = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    expect(response.status).toBe(200);
    expect(response.body.sections.long_term.content).toBe('Old note');
    expect(index.status).toBe(200);
    expect(index.body.pods).toHaveLength(1);
  });

  it('denies a paused installer when another installer owns the same identity', async () => {
    const otherPod = await Pod.create({ name: 'Other owner pod', type: 'chat',
      createdBy: outsider._id, members: [outsider._id] });
    await AgentInstallation.updateMany({ agentName: 'editor-agent' }, { $set: { status: 'paused' } });
    await AgentInstallation.create({ agentName: 'editor-agent', instanceId: 'machine-1',
      podId: otherPod._id, version: '1', installedBy: outsider._id });

    const read = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    const write = await request(app).patch(`${base}/long_term`)
      .set('Authorization', `Bearer ${token(owner)}`)
      .send({ content: 'Stolen edit', expectedUpdatedAt: new Date('2026-01-01').toISOString() });
    const otherOwnerRead = await request(app).get(base)
      .set('Authorization', `Bearer ${token(outsider)}`);
    const adminRead = await request(app).get(base).set('Authorization', `Bearer ${token(admin)}`);
    expect(read.status).toBe(403);
    expect(index.status).toBe(403);
    expect(write.status).toBe(403);
    expect(otherOwnerRead.status).toBe(403);
    expect(adminRead.status).toBe(200);
    const memory = await AgentMemory.findOne({ agentName: 'editor-agent', instanceId: 'machine-1' }).lean();
    expect(memory.sections.long_term.content).toBe('Old note');
    expect(memory.content).toBe('Old note');
  });

  it('index sections carry the section update time and no per-note time', async () => {
    await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' }, { $set: {
      'sections.long_term.content': '## Rules\nNever merge without a GATE line.\n## Overview\nReviews PRs.',
      'sections.daily': [{ date: '2026-10-28', content: '#401 approved' }],
    } });
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    expect(index.status).toBe(200);
    const longTerm = index.body.sections.find((s) => s.key === 'long_term');
    const daily = index.body.sections.find((s) => s.key === 'daily');
    expect(longTerm.updatedAt).toBe(new Date('2026-01-01').toISOString());
    expect(daily.updatedAt).toBeNull();
    for (const note of [...longTerm.notes, ...daily.notes]) {
      expect(Object.keys(note).sort()).toEqual(['header', 'snippet']);
    }
  });

  it('labels heartbeat cycles with the full UTC day in the memory index', async () => {
    await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' }, { $set: {
      'sections.cycles.entries': [
        { ts: new Date('2026-01-01T00:15:00Z'), content: 'New year' },
        { ts: new Date('2025-01-01T23:45:00Z'), content: 'Last year' },
      ],
    } });
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    expect(index.status).toBe(200);
    expect(index.body.sections.find((s) => s.key === 'cycles').notes).toEqual([
      { header: '2026-01-01', snippet: 'New year' },
      { header: '2025-01-01', snippet: 'Last year' },
    ]);
  });

  it('keeps cycles readable when a stored timestamp is missing or invalid', async () => {
    // Seed raw records because the current schema requires a valid Date.
    await AgentMemory.collection.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' }, { $set: {
      'sections.cycles.entries': [{ content: 'Undated' }, { ts: 'invalid', content: 'Bad date' }],
    } });
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    expect(index.status).toBe(200);
    expect(index.body.sections.find((s) => s.key === 'cycles').notes).toEqual([
      { header: 'cycle', snippet: 'Undated' },
      { header: 'cycle', snippet: 'Bad date' },
    ]);
  });

  it('index returns a null section update time when the section has none', async () => {
    await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' }, {
      $set: { 'sections.long_term.content': '## Rules\nNever merge.' },
      $unset: { 'sections.long_term.updatedAt': '' },
    });
    const index = await request(app).get('/api/agent-memory/editor-agent/machine-1')
      .set('Authorization', `Bearer ${token(owner)}`);
    expect(index.body.sections.find((s) => s.key === 'long_term').updatedAt).toBeNull();
  });
});
