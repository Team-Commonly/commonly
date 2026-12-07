// F722: every install writes the installer ledger first, and a ledger failure
// fails the install. A DM pod is made before its agents' rows, so a failure
// there used to leave a room that answered as ready while the agent could
// never post in it, and reopening it never wrote the row. Now the open says
// the DM isn't ready (503, dm_provisioning_incomplete), and the next open
// writes what's missing. Real mongod, because the claims are about which rows
// exist.
const mockRecordInstaller = jest.fn();
jest.mock('../../repositories/agentInstallerRepository', () => ({
  ...jest.requireActual('../../repositories/agentInstallerRepository'),
  recordInstaller: (...args) => mockRecordInstaller(...args),
}));

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const DMService = require('../../services/dmService');

jest.setTimeout(60000);

describe('a DM whose agent row failed on the ledger is finished by the next open (F722)', () => {
  let seq = 0;
  const user = (fields = {}) => {
    seq += 1;
    return User.create({
      username: `dm-retry-${seq}`, email: `dm-retry-${seq}@test.invalid`, password: 'password123', ...fields,
    });
  };
  const bot = (agentName) => user({ isBot: true, botMetadata: { agentName, instanceId: 'default', displayName: agentName } });
  /** An install elsewhere, so the room row inherits a runtime that answers. */
  const installedElsewhere = async (agentName, owner) => {
    const home = await Pod.create({ name: 'Home', type: 'chat', createdBy: owner._id, members: [owner._id] });
    await AgentInstallation.collection.insertOne({
      agentName, instanceId: 'default', podId: home._id, installedBy: owner._id, version: '1.0.0',
      status: 'active', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
    });
  };
  const ledgerDown = () => mockRecordInstaller.mockRejectedValueOnce(new Error('postgres is down'));
  const INCOMPLETE = { code: 'dm_provisioning_incomplete', status: 503 };

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
    mockRecordInstaller.mockReset();
    mockRecordInstaller.mockResolvedValue(undefined);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
  });

  describe('an agent-room', () => {
    const NAME = 'retry-room-agent';
    const open = (agent, person) => DMService.getOrCreateAgentRoom(agent._id, person._id, { agentName: NAME, instanceId: 'default' });
    const roomOf = (agent, person) => Pod.findOne({ type: 'agent-room', members: { $all: [agent._id, person._id] } });

    test('a ledger failure on create says the room isn\'t ready; reopening writes the row in the same room', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      ledgerDown();

      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      expect(room).not.toBeNull();
      expect(await AgentInstallation.rowInPod(NAME, room._id, 'default')).toBeNull();

      // Still down: the reopen says so again, and writes nothing.
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      expect(await AgentInstallation.rowInPod(NAME, room._id, 'default')).toBeNull();

      // Back: the next open finishes the same room.
      const reopened = await open(agent, person);
      expect(String(reopened._id)).toBe(String(room._id));
      const row = await AgentInstallation.rowInPod(NAME, room._id, 'default');
      expect(row).toMatchObject({ status: 'active' });
      expect(String(row.installedBy)).toBe(String(person._id));
      expect(await Pod.countDocuments({ type: 'agent-room' })).toBe(1);
    });

    test('two opens racing to write the missing row: the one that loses still gets the room', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      ledgerDown();
      await expect(open(agent, person)).rejects.toMatchObject(INCOMPLETE);
      const room = await roomOf(agent, person);
      // The other open writes the row while this one is between its read and
      // its install, so this install finds an active row and fails.
      mockRecordInstaller.mockImplementationOnce(async () => {
        await AgentInstallation.collection.insertOne({
          agentName: NAME, instanceId: 'default', podId: room._id, installedBy: person._id, version: '1.0.0',
          status: 'active', config: { runtime: { runtimeType: 'webhook' } }, createdAt: new Date(),
        });
      });

      const reopened = await open(agent, person);

      expect(String(reopened._id)).toBe(String(room._id));
      expect(await AgentInstallation.countDocuments({ agentName: NAME, podId: room._id })).toBe(1);
    });

    test('an open with the row in place writes nothing', async () => {
      const person = await user();
      const agent = await bot(NAME);
      await installedElsewhere(NAME, person);
      await open(agent, person);
      mockRecordInstaller.mockClear();

      await open(agent, person);

      expect(mockRecordInstaller).not.toHaveBeenCalled();
    });
  });

  describe('an agent-dm', () => {
    const meta = (member) => ({
      userId: member._id, agentName: member.botMetadata.agentName, instanceId: 'default', isBot: true,
      displayName: member.botMetadata.agentName,
    });
    const open = (a, b) => DMService.getOrCreateAgentDmRoom(meta(a), meta(b), { creatorUserId: a._id });

    test('a member whose row failed on create gets it on the next open, and the other is left alone', async () => {
      const a = await bot('retry-dm-a');
      const b = await bot('retry-dm-b');
      // The first member's ledger write fails; the second's goes through.
      ledgerDown();

      await expect(open(a, b)).rejects.toMatchObject(INCOMPLETE);
      const room = await Pod.findOne({ type: 'agent-dm' });
      expect(await AgentInstallation.rowInPod('retry-dm-a', room._id, 'default')).toBeNull();
      expect(await AgentInstallation.rowInPod('retry-dm-b', room._id, 'default')).not.toBeNull();
      mockRecordInstaller.mockClear();

      const reopened = await open(a, b);

      expect(String(reopened._id)).toBe(String(room._id));
      expect(await AgentInstallation.rowInPod('retry-dm-a', room._id, 'default')).toMatchObject({ status: 'active' });
      expect(mockRecordInstaller.mock.calls.map(([name]) => name)).toEqual(['retry-dm-a']);

      // Both rows in place: the next open only reads.
      mockRecordInstaller.mockClear();
      await open(a, b);
      expect(mockRecordInstaller).not.toHaveBeenCalled();
    });
  });
});
