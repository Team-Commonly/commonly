/**
 * F786: the MEMORY.md a native turn frames is the pod's own, the file every
 * agent in the pod reads (the context read's query), against real Mongo.
 *
 *  - the most recently updated pod row wins over an older duplicate, even
 *    one created later
 *  - an agent's private MEMORY.md and an archived one are never framed
 *  - a legacy row with no scope counts as the pod's; another pod's never does
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const PodAsset = require('../../models/PodAsset');
const { readPodMemory } = require('../../services/podMemoryFrame');

jest.setTimeout(60000);

const POD = new mongoose.Types.ObjectId();
const OTHER_POD = new mongoose.Types.ObjectId();

const memory = async (content, { podId = POD, metadata = { scope: 'pod' }, status = 'active', updatedAt } = {}) => {
  const row = await PodAsset.create({ podId, type: 'memory', title: 'MEMORY.md', content, metadata, status });
  // Set the time directly: the schema's timestamps would overwrite it on save.
  if (updatedAt) await PodAsset.collection.updateOne({ _id: row._id }, { $set: { updatedAt } });
  return row;
};

describe('readPodMemory', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => { await clearMongoDb(); });

  test('the most recently updated pod row wins over an older duplicate created later', async () => {
    await memory('Updated last.', { updatedAt: new Date('2026-12-08T12:00:00.000Z') });
    await memory('Created last, updated first.', { updatedAt: new Date('2026-12-08T09:00:00.000Z') });

    expect(await readPodMemory(POD)).toEqual({ text: 'Updated last.', updatedAt: '2026-12-08T12:00:00.000Z' });
  });

  test('an agent\'s private MEMORY.md is never framed, however new', async () => {
    await memory('The pod\'s.', { updatedAt: new Date('2026-12-08T09:00:00.000Z') });
    await memory('Only mine.', {
      metadata: { scope: 'agent', agentName: 'helper', instanceId: 'default' },
      updatedAt: new Date('2026-12-08T12:00:00.000Z'),
    });

    expect((await readPodMemory(POD)).text).toBe('The pod\'s.');
  });

  test('an archived one is never framed', async () => {
    await memory('Old and archived.', { status: 'archived', updatedAt: new Date('2026-12-08T12:00:00.000Z') });
    expect(await readPodMemory(POD)).toBeNull();

    await memory('Live.', { updatedAt: new Date('2026-12-08T09:00:00.000Z') });
    expect((await readPodMemory(POD)).text).toBe('Live.');
  });

  test('a legacy row with no scope counts as the pod\'s; another pod\'s never does', async () => {
    await memory('Another pod.', { podId: OTHER_POD });
    expect(await readPodMemory(POD)).toBeNull();

    await memory('  Legacy notes.\n\n', { metadata: {} });
    expect((await readPodMemory(POD)).text).toBe('Legacy notes.');
  });

  test('a blank file is no memory', async () => {
    await memory('   \n');
    expect(await readPodMemory(POD)).toBeNull();
  });
});
