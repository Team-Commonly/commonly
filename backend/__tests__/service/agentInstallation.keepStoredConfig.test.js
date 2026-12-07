/**
 * F695 (ADR-023 A4): a non-admin's reinstall over a stored row keeps the spend
 * cap stored there. The install keeps it at its own write: it reads the row,
 * takes the stored value, and saves only if that value is still there, reading
 * again when it isn't. So an admin's change that lands between the read and the
 * save is kept, not overwritten by the stale value.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const { AgentInstallation } = require('../../models/AgentRegistry');

const podId = new mongoose.Types.ObjectId();
const installedBy = new mongoose.Types.ObjectId();
const capOf = async () => {
  const row = await AgentInstallation.findOne({ agentName: 'cap-agent', podId }).lean();
  return row.config?.spendCapUsdPerDay;
};
const paused = (config, scopes) => AgentInstallation.create({
  agentName: 'cap-agent', podId, instanceId: 'default', installedBy, version: '1.0.0', status: 'paused', config, scopes,
});
const reinstall = (config, scopes) => AgentInstallation.install('cap-agent', podId, {
  version: '1.0.1', config, scopes, installedBy, instanceId: 'default', keepStoredConfig: ['spendCapUsdPerDay'],
});
// An admin's PATCH that lands right after the install's read.
const adminSetsCapAfterTheRead = (cap) => {
  const read = AgentInstallation.rowInPod.bind(AgentInstallation);
  jest.spyOn(AgentInstallation, 'rowInPod').mockImplementationOnce(async (...args) => {
    const row = await read(...args);
    await AgentInstallation.updateOne({ _id: row._id }, { $set: { 'config.spendCapUsdPerDay': cap } });
    return row;
  });
};

beforeAll(async () => { await setupMongoDb(); });
afterAll(async () => { await closeMongoDb(); });
beforeEach(async () => { await AgentInstallation.deleteMany({}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('a reinstall that keeps the stored spend cap', () => {
  test('keeps the stored cap whatever the config passed says, and takes the rest of it', async () => {
    await paused({ spendCapUsdPerDay: 0.5, model: 'old' });
    const row = await reinstall({ spendCapUsdPerDay: 999, model: 'new' });
    expect(row.status).toBe('active');
    expect(await capOf()).toBe(0.5);
    expect((await AgentInstallation.findById(row._id).lean()).config.model).toBe('new');
  });

  test('drops a cap the passed config carries when none is stored', async () => {
    await paused({ model: 'old' });
    await reinstall({ spendCapUsdPerDay: 999 });
    expect(await capOf()).toBeUndefined();
  });

  test('an admin\'s cap set between the read and the save is kept', async () => {
    await paused({ model: 'old' });
    adminSetsCapAfterTheRead(2);
    await reinstall({ model: 'new' });
    expect(await capOf()).toBe(2);
  });

  test('an admin\'s change to a stored cap between the read and the save is kept', async () => {
    await paused({ spendCapUsdPerDay: 0.5 });
    adminSetsCapAfterTheRead(0.25);
    await reinstall({});
    expect(await capOf()).toBe(0.25);
  });

  test('the same when the reinstall also changes the scopes', async () => {
    // A changed array makes the save versioned, so a missed condition can
    // surface as a version error rather than a missing document.
    await paused({ spendCapUsdPerDay: 0.5 }, ['context:read']);
    adminSetsCapAfterTheRead(0.25);
    const row = await reinstall({}, ['context:read', 'messages:write']);
    expect(await capOf()).toBe(0.25);
    expect([...row.scopes]).toEqual(['context:read', 'messages:write']);
  });

  test('without the option, the passed config replaces the row\'s, as before', async () => {
    await paused({ spendCapUsdPerDay: 0.5 });
    await AgentInstallation.install('cap-agent', podId, {
      version: '1.0.1', config: { spendCapUsdPerDay: 2 }, installedBy, instanceId: 'default',
    });
    expect(await capOf()).toBe(2);
  });
});
