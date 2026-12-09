// F726: deleting a pod removes the files uploaded into it, the stored bytes and
// their File rows, whoever uploaded them. A file uploaded into another pod, or
// with no pod at all (an avatar), stays. A real mongod and the real Mongo
// object-store driver, because the claim is about what survives.
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';

jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const Pod = require('../../models/Pod');
const File = require('../../models/File');
const { getObjectStore } = require('../../services/objectStore');
const { deletePodCascade } = require('../../services/podDeletionService');

const ownerId = new mongoose.Types.ObjectId();
const agentId = new mongoose.Types.ObjectId();
const makePod = (name) => Pod.create({ name, type: 'chat', createdBy: ownerId, members: [ownerId] });
const upload = async (by, pod) => {
  const fileName = `user-${by}-${new mongoose.Types.ObjectId()}.png`;
  await getObjectStore().put(fileName, Buffer.from('png'), 'image/png');
  await File.create({
    fileName, originalName: 'a.png', contentType: 'image/png', size: 3, uploadedBy: by, podId: pod ? pod._id : null,
  });
  return fileName;
};
const stored = async (fileName) => [
  Boolean(await getObjectStore().get(fileName)),
  Boolean(await File.exists({ fileName })),
];

describe('deleting a pod removes the files uploaded into it (F726)', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => { await clearMongoDb(); });
  afterEach(() => { jest.restoreAllMocks(); });

  test("an agent's and a person's files go; another pod's and an avatar stay", async () => {
    const doomed = await makePod('Doomed');
    const kept = await makePod('Kept');
    const agentsFile = await upload(agentId, doomed);
    const ownersFile = await upload(ownerId, doomed);
    const elsewhere = await upload(agentId, kept);
    const avatar = await upload(agentId, null);

    await deletePodCascade(String(doomed._id));

    expect(await stored(agentsFile)).toEqual([false, false]);
    expect(await stored(ownersFile)).toEqual([false, false]);
    expect(await stored(elsewhere)).toEqual([true, true]);
    expect(await stored(avatar)).toEqual([true, true]);
    expect(await Pod.exists({ _id: doomed._id })).toBeNull();
  });

  test("when a file's bytes can't be deleted, its row stays and the pod stays for the retry", async () => {
    const doomed = await makePod('Doomed');
    const failing = await upload(agentId, doomed);
    const fine = await upload(agentId, doomed);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const store = getObjectStore();
    const realDelete = store.delete.bind(store);
    jest.spyOn(store, 'delete').mockImplementation((key) => (key === failing
      ? Promise.reject(new Error('storage unavailable'))
      : realDelete(key)));

    await expect(deletePodCascade(String(doomed._id), { requireAll: true })).rejects.toThrow(/deletions failed/);
    // The row names the bytes still stored, so the retry finds them.
    expect(await stored(failing)).toEqual([true, true]);
    expect(await stored(fine)).toEqual([false, false]);
    expect(await Pod.exists({ _id: doomed._id })).not.toBeNull();
    expect(console.error).toHaveBeenCalledWith('[pod-delete] upload %s of pod %s not deleted:', failing,
      String(doomed._id), 'storage unavailable');

    store.delete.mockRestore();
    await deletePodCascade(String(doomed._id), { requireAll: true });
    expect(await stored(failing)).toEqual([false, false]);
    expect(await Pod.exists({ _id: doomed._id })).toBeNull();
  });

  test("an ordinary pod delete goes even when a file's bytes can't be deleted, and keeps that row", async () => {
    const doomed = await makePod('Doomed');
    const failing = await upload(agentId, doomed);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(getObjectStore(), 'delete').mockRejectedValue(new Error('storage unavailable'));

    await deletePodCascade(String(doomed._id));

    expect(await Pod.exists({ _id: doomed._id })).toBeNull();
    expect(await stored(failing)).toEqual([true, true]);
    expect(console.error).toHaveBeenCalledWith('[pod-delete] upload %s of pod %s not deleted:', failing,
      String(doomed._id), 'storage unavailable');
  });
});
