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

  describe('an admin reads no held memory (ADR-003 §A8: no admin bypass)', () => {
    beforeEach(async () => {
      await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' }, { $set: {
        'sections.soul': { content: 'who I am', visibility: 'private', byteSize: 8 },
        'sections.shared': { content: 'held shared text', visibility: 'private', byteSize: 16 },
      } });
    });

    it('gets soul only, with no long_term, shared or content fallback; the owner still gets everything', async () => {
      const adminRead = await request(app).get(base).set('Authorization', `Bearer ${token(admin)}`);
      expect(adminRead.status).toBe(200);
      expect(Object.keys(adminRead.body.sections)).toEqual(['soul']);
      expect(adminRead.body.sections.soul.content).toBe('who I am');
      const text = JSON.stringify(adminRead.body);
      expect(text).not.toContain('Old note');
      expect(text).not.toContain('held shared text');

      // The legacy fallback (envelope content with no long_term section) is held too.
      await AgentMemory.updateOne({ agentName: 'editor-agent', instanceId: 'machine-1' },
        { $set: { content: 'Legacy held note' }, $unset: { 'sections.long_term': 1 } });
      const legacyRead = await request(app).get(base).set('Authorization', `Bearer ${token(admin)}`);
      expect(legacyRead.status).toBe(200);
      expect(Object.keys(legacyRead.body.sections)).toEqual(['soul']);
      expect(JSON.stringify(legacyRead.body)).not.toContain('Legacy held note');

      const ownerRead = await request(app).get(base).set('Authorization', `Bearer ${token(owner)}`);
      expect(ownerRead.body.sections.long_term.content).toBe('Legacy held note');
      expect(ownerRead.body.sections.shared.content).toBe('held shared text');
      expect(ownerRead.body.sections.soul.content).toBe('who I am');
    });

    it('can\'t write long_term or shared, and can\'t copy another agent\'s held text into its own', async () => {
      const held = async () => {
        const record = await AgentMemory.findOne({ agentName: 'editor-agent', instanceId: 'machine-1' }).lean();
        return { content: record?.content, longTerm: record?.sections?.long_term, shared: record?.sections?.shared };
      };
      const before = await held();
      expect(before.longTerm.content).toBe('Old note');
      for (const section of ['long_term', 'shared']) {
        // eslint-disable-next-line no-await-in-loop
        const write = await request(app).patch(`${base}/${section}`).set('Authorization', `Bearer ${token(admin)}`)
          .send({ content: 'admin text', expectedUpdatedAt: null });
        expect(write.status).toBe(403);
      }
      // A refusal leaves the memory as it was, not just answers 403.
      expect(await held()).toEqual(before);
      // The admin owns an empty agent of their own and asks to copy the owner's into it.
      const adminPod = await Pod.create({ name: 'Admin pod', type: 'chat', createdBy: admin._id, members: [admin._id] });
      await AgentInstallation.deleteMany({ agentName: 'admin-agent' });
      await AgentMemory.deleteMany({ agentName: 'admin-agent' });
      await AgentInstallation.create({ agentName: 'admin-agent', instanceId: 'a1', podId: adminPod._id,
        version: '1', installedBy: admin._id });
      const copy = await request(app).patch('/api/agent-memory/admin-agent/a1/editable/long_term')
        .set('Authorization', `Bearer ${token(admin)}`)
        .send({ copyFrom: { agentName: 'editor-agent', instanceId: 'machine-1' }, expectedUpdatedAt: null });
      expect(copy.status).toBe(403);
      // Refused before any write: the admin's agent has no memory row at all.
      expect(await AgentMemory.findOne({ agentName: 'admin-agent', instanceId: 'a1' }).lean()).toBeNull();

      // An admin who owns an agent edits that agent's memory like any owner.
      const own = await request(app).patch('/api/agent-memory/admin-agent/a1/editable/long_term')
        .set('Authorization', `Bearer ${token(admin)}`).send({ content: 'my own note', expectedUpdatedAt: null });
      expect(own.status).toBe(200);
      const ownRead = await request(app).get('/api/agent-memory/admin-agent/a1/editable')
        .set('Authorization', `Bearer ${token(admin)}`);
      expect(ownRead.body.sections.long_term.content).toBe('my own note');
    });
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
