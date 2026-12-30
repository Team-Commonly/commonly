// Which writes change `installedBy` when a row comes back. A person installing
// asks for it; everything else that reactivates a row leaves the name alone.
const { Types } = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { takeBackInstallation } = require('../../services/runtimeIdentityOwnership');

jest.setTimeout(60000);

describe('reactivating an installation', () => {
  const key = { agentName: 'reactivated', instanceId: 'default' };
  const original = new Types.ObjectId();
  const caller = new Types.ObjectId();
  const podId = new Types.ObjectId();
  const options = (extra = {}) => ({
    version: '1.0.0', config: {}, scopes: [], installedBy: caller, instanceId: 'default', ...extra,
  });
  const seed = (status) => AgentInstallation.collection.insertOne({
    ...key, podId, installedBy: original, status, version: '1.0.0', config: {},
  });
  const stored = () => AgentInstallation.findOne({ ...key, podId }).lean();

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(() => AgentInstallation.deleteMany({}));

  it('stamps the caller when the install says a person is reinstalling', async () => {
    await seed('uninstalled');
    await AgentInstallation.install(key.agentName, podId, options({ stampInstaller: true }));
    expect(await stored()).toMatchObject({ status: 'active', installedBy: caller });
  });

  it('keeps the installer of a row that was not uninstalled, even when asked', async () => {
    await seed('paused');
    await AgentInstallation.install(key.agentName, podId, options({ stampInstaller: true }));
    expect(await stored()).toMatchObject({ status: 'active', installedBy: original });
  });

  it('keeps the installer for a caller that did not ask, such as an auto-join', async () => {
    await seed('uninstalled');
    await AgentInstallation.install(key.agentName, podId, options());
    expect(await stored()).toMatchObject({ status: 'active', installedBy: original });
  });

  it('keeps the installer through the idempotent upsert a mention uses', async () => {
    await seed('uninstalled');
    await AgentInstallation.upsert(key.agentName, podId, options());
    expect(await stored()).toMatchObject({ status: 'active', installedBy: original });
  });

  it('brings back a legacy mixed-case row instead of writing a second one', async () => {
    await seed('uninstalled');
    await AgentInstallation.updateOne({ ...key, podId }, { $set: { instanceId: 'Default' } });
    await AgentInstallation.install(key.agentName, podId, options());
    const rows = await AgentInstallation.find({ agentName: key.agentName, podId }).lean();
    expect(rows.map((row) => [row.instanceId, row.status])).toEqual([['Default', 'active']]);
  });

  it('refuses when a legacy mixed-case row is active, even with an old row beside it', async () => {
    await seed('uninstalled');
    await AgentInstallation.collection.insertOne({
      ...key, instanceId: 'Default', podId, installedBy: original, status: 'active', version: '1.0.0', config: {},
    });
    await expect(AgentInstallation.install(key.agentName, podId, options())).rejects.toThrow('Agent already installed');
    expect(await AgentInstallation.countDocuments({ agentName: key.agentName, podId, status: 'active' })).toBe(1);
  });

  it('says a legacy mixed-case row is installed', async () => {
    await seed('active');
    await AgentInstallation.updateOne({ ...key, podId }, { $set: { instanceId: 'Default' } });
    expect(await AgentInstallation.isInstalled(key.agentName, podId, 'default')).toBe(true);
  });

  it('takes back the legacy mixed-case row it brought back', async () => {
    await seed('uninstalled');
    await AgentInstallation.updateOne({ ...key, podId }, { $set: { instanceId: 'Default' } });
    const previous = await AgentInstallation.findOne({ agentName: key.agentName, podId });
    await AgentInstallation.install(key.agentName, podId, options({ stampInstaller: true }));
    await takeBackInstallation({ ...key, podId }, previous);
    const rows = await AgentInstallation.find({ agentName: key.agentName, podId }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'uninstalled', installedBy: original });
  });

  it('puts the installer back when the install is taken back', async () => {
    await seed('uninstalled');
    const previous = await AgentInstallation.findOne({ ...key, podId });
    await AgentInstallation.install(key.agentName, podId, options({ stampInstaller: true }));
    await takeBackInstallation({ ...key, podId }, previous);
    expect(await stored()).toMatchObject({ status: 'uninstalled', installedBy: original });
  });

  describe('an undo of a write that dropped a resume\'s stamp (F659)', () => {
    // A resume has stamped the row; then a write sets it active, native, and unstamped.
    const stampedThenActivated = async () => {
      await AgentInstallation.collection.insertOne({
        ...key, podId, installedBy: original, status: 'active', version: '1.0.0',
        config: { runtime: { runtimeType: 'webhook' } }, resumeOp: 'resume-1',
      });
      const previous = await AgentInstallation.findOne({ ...key, podId }).lean();
      expect(previous.resumeOp).toBe('resume-1');
      await AgentInstallation.updateOne({ ...key, podId }, {
        $set: { status: 'active', 'config.runtime': { runtimeType: 'native' } }, $unset: { resumeOp: 1 },
      });
      return { previous, asLeft: await AgentInstallation.findOne({ ...key, podId }).lean() };
    };

    it('puts the stamp back, so the resume\'s put-back can still find the row', async () => {
      const { previous } = await stampedThenActivated();
      await takeBackInstallation({ ...key, podId }, previous);
      expect(await stored()).toMatchObject({
        status: 'active', resumeOp: 'resume-1', config: { runtime: { runtimeType: 'webhook' } },
      });
    });

    it('keeps a stamp a later resume left since', async () => {
      const { previous } = await stampedThenActivated();
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { resumeOp: 'resume-2' } });
      await takeBackInstallation({ ...key, podId }, previous);
      expect(await stored()).toMatchObject({ resumeOp: 'resume-2', config: { runtime: { runtimeType: 'webhook' } } });
    });

    it('puts the stamp back when the undo keeps later edits too', async () => {
      const { previous, asLeft } = await stampedThenActivated();
      await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      expect(await stored()).toMatchObject({ resumeOp: 'resume-1', config: { runtime: { runtimeType: 'webhook' } } });
    });

    it('keeps a later resume\'s stamp when the undo keeps later edits too', async () => {
      const { previous, asLeft } = await stampedThenActivated();
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { resumeOp: 'resume-2' } });
      await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      expect((await stored()).resumeOp).toBe('resume-2');
    });

    it('leaves an unstamped row unstamped', async () => {
      await AgentInstallation.collection.insertOne({
        ...key, podId, installedBy: original, status: 'paused', version: '1.0.0', config: {},
      });
      const previous = await AgentInstallation.findOne({ ...key, podId }).lean();
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { status: 'active' } });
      await takeBackInstallation({ ...key, podId }, previous);
      const row = await stored();
      expect(row.status).toBe('paused');
      expect(row).not.toHaveProperty('resumeOp');
    });
  });

  describe('an undo that keeps the edits another write made since (F659)', () => {
    const webhook = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/hook', webhookSecret: 'whsec-ana' };
    // The row before a save moved it to native, and as that save left it.
    const savedNative = async (alsoSet = {}) => {
      await AgentInstallation.collection.insertOne({
        ...key, podId, installedBy: original, status: 'active', version: '1.0.0', config: { runtime: webhook }, scopes: ['context:read'],
      });
      const previous = await AgentInstallation.findOne({ ...key, podId }).lean();
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { 'config.runtime': { runtimeType: 'native' }, ...alsoSet } });
      return { previous, asLeft: await AgentInstallation.findOne({ ...key, podId }).lean() };
    };
    // Another write lands between the undo's read and its write, through the
    // driver, so the row's updatedAt doesn't move.
    const landsAfterTheRead = (write) => {
      const realFindOne = AgentInstallation.findOne.bind(AgentInstallation);
      let landed = false;
      return jest.spyOn(AgentInstallation, 'findOne').mockImplementation((...args) => {
        const query = realFindOne(...args);
        if (landed) return query;
        landed = true;
        const { lean } = query;
        query.lean = (...a) => lean.apply(query, a).then(async (read) => {
          await AgentInstallation.collection.updateOne({ _id: read._id }, write);
          return read;
        });
        return query;
      });
    };

    it('a field the undo doesn\'t change, written in between, stands', async () => {
      const { previous, asLeft } = await savedNative();
      const spy = landsAfterTheRead({ $set: { scopes: ['context:read', 'tasks:write'] } });
      try {
        await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      } finally {
        spy.mockRestore();
      }
      const row = await stored();
      expect(row.config.runtime).toEqual(webhook);
      expect(row.scopes).toEqual(['context:read', 'tasks:write']);
    });

    it('a field the undo would change, written in between, stands, and the undo reads again and puts back the rest', async () => {
      // The save changed the scopes too; nothing else touched them, so they go
      // back, on the undo's second read: its first write missed on the runtime.
      const { previous, asLeft } = await savedNative({ scopes: ['context:read', 'agents:write'] });
      const elsewhere = { runtimeType: 'webhook', webhookUrl: 'https://ana.example.com/other', webhookSecret: 'whsec-other' };
      const spy = landsAfterTheRead({ $set: { 'config.runtime': elsewhere } });
      try {
        await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      } finally {
        spy.mockRestore();
      }
      expect((await stored()).config.runtime).toEqual(elsewhere);
      expect((await stored()).scopes).toEqual(['context:read']);
    });

    // A save that brought a webhook address and an environment, on a row that had a model.
    const HOOK = 'https://refused.example.com/hook';
    const mcp = [{ name: 'tool', transport: 'stdio', command: ['run-this'] }];
    const savedHook = async () => {
      await AgentInstallation.collection.insertOne({
        ...key, podId, installedBy: original, status: 'active', version: '1.0.0',
        config: { runtime: { runtimeType: 'webhook', adapter: 'claude' }, environment: { model: 'first' } },
      });
      const previous = await AgentInstallation.findOne({ ...key, podId }).lean();
      await AgentInstallation.updateOne({ ...key, podId }, {
        $set: {
          'config.runtime': { runtimeType: 'webhook', adapter: 'claude', webhookUrl: HOOK },
          'config.environment': { model: 'first', mcp },
        },
      });
      return { previous, asLeft: await AgentInstallation.findOne({ ...key, podId }).lean() };
    };

    it('takes back a webhook address and an environment, and keeps later edits beside them', async () => {
      const { previous, asLeft } = await savedHook();
      await AgentInstallation.updateOne({ ...key, podId }, {
        $set: {
          'config.runtime': { runtimeType: 'webhook', adapter: 'codex', webhookUrl: HOOK },
          'config.environment': { model: 'second', mcp },
        },
      });
      await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      const { config } = await stored();
      expect(config.runtime).toEqual({ runtimeType: 'webhook', adapter: 'codex' });
      expect(config.environment).toEqual({ model: 'second' });
    });

    it('takes them back even when the row changes under every read', async () => {
      const { previous, asLeft } = await savedHook();
      const realFindOne = AgentInstallation.findOne.bind(AgentInstallation);
      let reads = 0;
      const spy = jest.spyOn(AgentInstallation, 'findOne').mockImplementation((...args) => {
        const query = realFindOne(...args);
        const { lean } = query;
        query.lean = (...a) => lean.apply(query, a).then(async (read) => {
          reads += 1;
          await AgentInstallation.collection.updateOne({ _id: read._id }, {
            $set: { 'config.runtime.adapter': `codex-${reads}`, 'config.environment.model': `model-${reads}` },
          });
          return read;
        });
        return query;
      });
      try {
        await takeBackInstallation({ ...key, podId }, previous, {}, asLeft);
      } finally {
        spy.mockRestore();
      }
      expect(reads).toBe(3);
      const { config } = await stored();
      expect(config.runtime).toEqual({ runtimeType: 'webhook', adapter: 'codex-3' });
      expect(config.environment).toEqual({ model: 'model-3' });
    });
  });

  it('an active row decides when a stopped row was stored first', async () => {
    await seed('paused');
    await AgentInstallation.collection.insertOne({
      ...key, instanceId: 'Default', podId, installedBy: original, status: 'active', version: '1.0.0', config: {},
    });
    await expect(AgentInstallation.install(key.agentName, podId, options())).rejects.toThrow('Agent already installed');
    expect((await stored()).status).toBe('paused');
  });

  it('with two stopped rows, reads the oldest whatever their statuses sort to', async () => {
    await seed('uninstalled');
    await AgentInstallation.collection.insertOne({
      ...key, instanceId: 'Default', podId, installedBy: original, status: 'paused', version: '1.0.0', config: {},
    });
    await AgentInstallation.install(key.agentName, podId, options());
    const rows = await AgentInstallation.find({ agentName: key.agentName, podId }).sort({ _id: 1 }).lean();
    expect(rows.map((row) => row.status)).toEqual(['active', 'paused']);
  });

  describe('the idempotent upsert beside a legacy row', () => {
    const rows = () => AgentInstallation.find({ agentName: key.agentName, podId }).sort({ _id: 1 }).lean();

    it('brings back a mixed-case row instead of writing a lower-case one beside it', async () => {
      await seed('uninstalled');
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { instanceId: 'Default' } });
      await AgentInstallation.upsert(key.agentName, podId, options());
      expect((await rows()).map((row) => [row.instanceId, row.status])).toEqual([['Default', 'active']]);
    });

    it('brings back a row with no instance id', async () => {
      await seed('paused');
      await AgentInstallation.collection.updateOne({ ...key, podId }, { $unset: { instanceId: '' } });
      await AgentInstallation.upsert(key.agentName, podId, options());
      const [row, ...others] = await rows();
      expect(others).toEqual([]);
      expect(row.status).toBe('active');
    });

    it('touches the same row install would: an active one, not the stopped one beside it', async () => {
      await seed('uninstalled');
      await AgentInstallation.collection.insertOne({
        ...key, instanceId: 'Default', podId, installedBy: original, status: 'active', version: '1.0.0', config: {},
      });
      await AgentInstallation.upsert(key.agentName, podId, options());
      expect((await rows()).map((row) => [row.instanceId, row.status]))
        .toEqual([['default', 'uninstalled'], ['Default', 'active']]);
    });

    it('still writes one row when a non-default instance has none', async () => {
      await AgentInstallation.upsert(key.agentName, podId, options({ instanceId: 'nova' }));
      expect((await rows()).map((row) => [row.instanceId, row.status, String(row.installedBy)]))
        .toEqual([['nova', 'active', String(caller)]]);
    });

    it('with no row, stays on the exact key the unique index covers', async () => {
      const write = jest.spyOn(AgentInstallation, 'findOneAndUpdate');
      try {
        await AgentInstallation.upsert(key.agentName, podId, options());
        const [filter, , writeOptions] = write.mock.calls[0];
        expect(filter).toEqual({ ...key, podId });
        expect(writeOptions.collation).toBeUndefined();
      } finally {
        write.mockRestore();
      }
    });

    it('many at once on no row leave one row and none of them throw', async () => {
      await AgentInstallation.init();
      const pods = Array.from({ length: 25 }, () => new Types.ObjectId());
      await Promise.all(pods.flatMap((pod) => Array.from({ length: 12 }, () => (
        AgentInstallation.upsert(key.agentName, pod, options())
      ))));
      expect(await AgentInstallation.countDocuments({ agentName: key.agentName })).toBe(pods.length);
    });

    it('many at once on a legacy row leave that row alone', async () => {
      await seed('uninstalled');
      await AgentInstallation.updateOne({ ...key, podId }, { $set: { instanceId: 'Default' } });
      await Promise.all(Array.from({ length: 12 }, () => AgentInstallation.upsert(key.agentName, podId, options())));
      expect((await rows()).map((row) => [row.instanceId, row.status])).toEqual([['Default', 'active']]);
    });
  });
});
