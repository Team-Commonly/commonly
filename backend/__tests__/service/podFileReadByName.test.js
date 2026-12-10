/**
 * An agent reads a pod file by its stored name or by the name it was uploaded
 * under, which is the one chat shows (#1403). Real Mongo and the real router.
 */
jest.mock('../../middleware/agentRuntimeAuth', () => (req, res, next) => {
  req.agentUser = { _id: 'bot-1' };
  req.agentInstallations = [{ podId: '6a0000000000000000000001', status: 'active' }];
  req.agentAuthorizedPodIds = ['6a0000000000000000000001'];
  next();
});
const mockStored = new Map();
jest.mock('../../services/objectStore', () => ({
  getObjectStore: () => ({
    capabilities: { maxObjectBytes: 25 * 1024 * 1024 },
    get: async (key) => {
      // eslint-disable-next-line global-require
      const { Readable } = require('stream');
      return mockStored.has(key) ? { stream: Readable.from([Buffer.from(mockStored.get(key))]) } : null;
    },
  }),
}));

const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { setupMongoDb, clearMongoDb, closeMongoDb } = require('../utils/testUtils');
const File = require('../../models/File');

const POD = '6a0000000000000000000001';
const OTHER_POD = '6a0000000000000000000002';

const app = express();
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));

const read = (name) => request(app).get(`/api/agents/runtime/pods/${POD}/files/${encodeURIComponent(name)}/content`);
const upload = async (fileName, originalName, day, podId = POD) => {
  mockStored.set(fileName, `content of ${fileName}`);
  await File.create({
    fileName, originalName, podId, contentType: 'text/markdown', size: 1,
    uploadedBy: new mongoose.Types.ObjectId(), createdAt: new Date(`2026-08-${day}T00:00:00Z`),
  });
};

describe('reading a pod file by name', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => { mockStored.clear(); await clearMongoDb(); });

  test('the stored name and the uploaded name read the same file', async () => {
    await upload('1788-1.md', 'spec.md', '30');
    const byKey = await read('1788-1.md');
    expect(byKey.status).toBe(200);
    expect(byKey.body).toMatchObject({ fileName: '1788-1.md', name: 'spec.md', content: 'content of 1788-1.md' });
    expect((await read('spec.md')).body).toEqual(byKey.body);
  });

  test.each(['Q3 plan (final).md', 'plan/notes.md', '計画.md'])('an uploaded name may hold any character: %s', async (name) => {
    await upload('1788-1.md', name, '30');
    const res = await read(name);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fileName: '1788-1.md', content: 'content of 1788-1.md' });
  });

  test('of several uploads under one name, the newest is read and the rest are listed', async () => {
    await upload('old.md', 'spec.md', '28');
    await upload('new.md', 'spec.md', '30');
    await upload('mid.md', 'spec.md', '29');
    const res = await read('spec.md');
    expect(res.body).toMatchObject({ fileName: 'new.md', content: 'content of new.md' });
    expect(res.body.olderFiles).toEqual([
      { fileName: 'mid.md', uploadedAt: '2026-08-29T00:00:00.000Z' },
      { fileName: 'old.md', uploadedAt: '2026-08-28T00:00:00.000Z' },
    ]);
    expect((await read('old.md')).body.olderFiles).toBeUndefined();
  });

  test('a stored name wins over another file uploaded under it', async () => {
    await upload('spec.md', 'the one stored as spec.md', '28');
    await upload('1788-1.md', 'spec.md', '30');
    expect((await read('spec.md')).body.fileName).toBe('spec.md');
  });

  test('a file in another pod is not found by either name', async () => {
    await upload('1788-1.md', 'spec.md', '30', OTHER_POD);
    for (const name of ['1788-1.md', 'spec.md']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await read(name);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: expect.stringMatching(/^File not found in this pod/), code: 'file_not_found' });
    }
  });

  test.each(['../../etc/passwd', 'nope'])('%s, which nothing here is called, answers 404', async (name) => {
    expect((await read(name)).status).toBe(404);
  });

  test('a stored name that is a path is refused before the object store', async () => {
    await upload('../secret', 'spec.md', '30');
    expect((await read('spec.md')).status).toBe(400);
  });
});
