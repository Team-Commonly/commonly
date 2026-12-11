// AgentInstallation.insertIfMissing answers "did this call insert the row?".
// It reads that from the upsert's result metadata, which mongoose returns only
// when asked with includeResultMetadata: the old rawResult option is silently
// ignored since mongoose 8, and the answer would then be true on every call.
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MONGO_BINARY_VERSION, MONGOMS_DOWNLOAD_DIR } = require('../../utils/mongoBinaryConfig');

const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const { AgentInstallation } = require('../../../models/AgentRegistry');

describe('AgentInstallation.insertIfMissing', () => {
  let mongoServer;
  let owner;
  let pod;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create({
      binary: { version: MONGO_BINARY_VERSION, downloadDir: MONGOMS_DOWNLOAD_DIR, skipMD5: true },
      instance: { dbName: 'agent-installation-insert-if-missing-test' },
    });
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  beforeEach(async () => {
    await Promise.all([Pod.deleteMany({}), User.deleteMany({}), AgentInstallation.deleteMany({})]);
    owner = await User.create({ username: 'owner', email: 'owner@example.com', password: 'placeholder' });
    pod = await Pod.create({ name: 'Room', type: 'chat', createdBy: owner._id });
  });

  const insert = (displayName) => AgentInstallation.insertIfMissing('codex', pod._id, {
    version: '1.0.0',
    installedBy: owner._id,
    displayName,
  });

  it('is true when it inserts the row and false when the row is already there', async () => {
    await expect(insert('First')).resolves.toBe(true);
    await expect(insert('Second')).resolves.toBe(false);
    const rows = await AgentInstallation.find({ agentName: 'codex', podId: pod._id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].displayName).toBe('First');
  });
});
