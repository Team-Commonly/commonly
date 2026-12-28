// Pausing an agent in a pod reaches its rows there in an older shape, and a
// resume brings them back (F795). The status write reads its rows by the exact
// instance id, while mentions go to every active row in a pod and runtime auth
// accepts the older shapes, so an older row left active kept a paused agent
// answering. Real mongod, through the real route, because every claim here is
// about which rows the write reaches.
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../utils/testUtils');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const agentConfig = require('../../routes/registry/agent-config');
const { decidingRows, decidingKey } = require('../../services/agentWorkState');
const { setIdentityOlderRowsStatus, setIdentityDmRowsStatus } = require('../../services/runtimeIdentityOwnership');
const AccountDeletion = require('../../models/AccountDeletion');

const SECRET = 'pause-older-rows-test';
const NAME = 'older-rows-agent';
const LONG_AGO = Math.floor(new Date('2025-01-01T00:00:00Z').getTime() / 1000);

describe('pausing and resuming an agent reach its older rows in the same pod', () => {
  let app; let owner; let other; let admin; let pods;
  let seconds = 0;

  const bearer = (user) => `Bearer ${jwt.sign({ id: String(user._id) }, SECRET)}`;
  const setStatus = (user, podId, status) => request(app).patch(`/api/registry/pods/${podId}/agents/${NAME}`)
    .set('Authorization', bearer(user)).send({ status });
  const own = (podId) => ({
    agentName: NAME, instanceId: 'default', podId, version: '1', installedBy: owner._id,
    config: new Map([['runtime', { runtimeType: 'wrapper' }]]),
  });
  // Written straight to the collection, as rows from before the current
  // shape were: no instance id at all, or one stored in another case.
  const older = (podId, installedBy, extra = {}) => AgentInstallation.collection.insertOne({
    _id: mongoose.Types.ObjectId.createFromTime(LONG_AGO + (seconds += 1)),
    agentName: NAME, podId, version: '1', installedBy, status: 'active', config: {}, ...extra,
  });
  const statuses = async (podId) => (await AgentInstallation.find({ agentName: NAME, podId }).sort({ _id: 1 }).lean())
    .map((row) => [row.instanceId === undefined ? '(none)' : row.instanceId, row.status]);

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', agentConfig);
    const person = (name, extra = {}) => User.create({
      username: `older-rows-${name}`, email: `older-rows-${name}@test.com`, password: 'password123', ...extra,
    });
    owner = await person('owner');
    other = await person('other');
    admin = await person('admin', { role: 'admin' });
  });

  afterAll(async () => closeMongoDb());

  beforeEach(async () => {
    await AgentInstallation.deleteMany({ agentName: NAME });
    await Pod.deleteMany({ name: /^Older rows / });
    const members = [owner._id, other._id];
    pods = {};
    for (const key of ['noId', 'cased', 'theirs', 'olderOnly', 'errored']) {
      // eslint-disable-next-line no-await-in-loop
      pods[key] = await Pod.create({ name: `Older rows ${key}`, type: 'chat', createdBy: owner._id, members });
    }
    await AgentInstallation.create([
      own(pods.noId._id), own(pods.cased._id), own(pods.theirs._id), own(pods.errored._id),
      { ...own(pods.noId._id), instanceId: 'second' },
    ]);
    await older(pods.noId._id, owner._id);
    await older(pods.cased._id, owner._id, { instanceId: 'Default' });
    await older(pods.theirs._id, other._id);
    await older(pods.olderOnly._id, owner._id);
    await older(pods.errored._id, owner._id, { status: 'error' });
  });

  it('pauses the owner\'s older rows in every pod the pause reaches, and nothing else', async () => {
    const res = await setStatus(owner, pods.noId._id, 'paused');
    expect(res.status).toBe(200);
    expect(res.body.updatedPods).toBe(4);

    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'paused'], ['default', 'paused'], ['second', 'active']]);
    expect(await statuses(pods.cased._id)).toEqual([['Default', 'paused'], ['default', 'paused']]);
    // Another person's row is theirs: the owner's write is limited to rows the
    // owner installed, here as everywhere else.
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'active'], ['default', 'paused']]);
    // A pod the write doesn't reach (no row of the agent's own there), and a
    // row that isn't running, stay as they were.
    expect(await statuses(pods.olderOnly._id)).toEqual([['(none)', 'active']]);
    expect(await statuses(pods.errored._id)).toEqual([['(none)', 'error'], ['default', 'paused']]);

    // Runtime auth reads the older shapes, so nothing active is left for it in
    // the paused pods.
    const stillActive = await AgentInstallation.find({
      agentName: NAME, podId: { $in: [pods.noId._id, pods.cased._id] },
      $or: [{ instanceId: 'default' }, { instanceId: null }], status: 'active',
    }).collation({ locale: 'en', strength: 2 }).lean();
    expect(stillActive).toEqual([]);
  });

  it('brings the older rows back on resume, so the pod\'s consent stays the owner\'s latest choice', async () => {
    // Work-sharing consent is read from the pod's oldest active row, which here
    // is the older one: it holds the owner's latest choice, off, while the
    // agent's own row still carries an earlier files grant. Were the older row
    // left paused, that earlier grant would decide.
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } },
      { $set: { workSharing: { mode: 'off', setBy: owner._id } } },
    );
    await AgentInstallation.updateOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: 'default' },
      { $set: { workSharing: { mode: 'files', setBy: owner._id } } },
    );
    const consent = async () => (await decidingRows([{ agentName: NAME, instanceId: 'default' }], [pods.noId._id]))
      .get(decidingKey({ agentName: NAME, instanceId: 'default' }, pods.noId._id))?.workSharing?.mode;
    expect(await consent()).toBe('off');
    expect((await setStatus(owner, pods.noId._id, 'paused')).status).toBe(200);
    expect((await setStatus(owner, pods.noId._id, 'active')).status).toBe(200);

    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
    expect(await statuses(pods.cased._id)).toEqual([['Default', 'active'], ['default', 'active']]);
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'active'], ['default', 'active']]);
    expect(await statuses(pods.errored._id)).toEqual([['(none)', 'error'], ['default', 'active']]);
    const olderRow = await AgentInstallation.collection.findOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } },
    );
    const row = await AgentInstallation.rowInPod(NAME, pods.noId._id);
    expect(String(row._id)).toBe(String(olderRow._id));
    expect(row.status).toBe('active');
    expect(await consent()).toBe('off');
  });

  it('a resume whose older rows can\'t be settled goes back as a whole, so the own row\'s earlier grant never decides', async () => {
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } },
      { $set: { workSharing: { mode: 'off', setBy: owner._id } } },
    );
    await AgentInstallation.updateOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: 'default' },
      { $set: { workSharing: { mode: 'files', setBy: owner._id } } },
    );
    const consent = async () => (await decidingRows([{ agentName: NAME, instanceId: 'default' }], [pods.noId._id]))
      .get(decidingKey({ agentName: NAME, instanceId: 'default' }, pods.noId._id))?.workSharing?.mode;
    expect((await setStatus(owner, pods.noId._id, 'paused')).status).toBe(200);
    const olderRow = await AgentInstallation.collection.findOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } },
    );
    const restore = lookupsFailAfterTheOlderRowsResume(olderRow._id);
    let res;
    try {
      res = await setStatus(owner, pods.noId._id, 'active');
    } finally {
      restore();
    }
    expect(res.status).toBe(500);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'paused'], ['default', 'paused'], ['second', 'active']]);
    expect(await statuses(pods.cased._id)).toEqual([['Default', 'paused'], ['default', 'paused']]);
    expect(await consent()).not.toBe('files');

    // A retry brings both back, and the owner's latest choice decides again.
    expect((await setStatus(owner, pods.noId._id, 'active')).status).toBe(200);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
    expect(await consent()).toBe('off');
  });

  it('keeps an older row paused on resume where a row of its own would be refused', async () => {
    // An in-process row beside a runtime token: one identity has one runtime.
    const native = await Pod.create({
      name: 'Older rows native', type: 'chat', createdBy: owner._id, members: [owner._id, other._id],
    });
    await AgentInstallation.create(own(native._id));
    await older(native._id, owner._id, {
      config: { runtime: { runtimeType: 'native' } }, runtimeTokens: [{ tokenHash: 'held', label: 'test' }],
    });
    expect((await setStatus(owner, native._id, 'paused')).status).toBe(200);
    expect(await statuses(native._id)).toEqual([['(none)', 'paused'], ['default', 'paused']]);

    expect((await setStatus(owner, native._id, 'active')).status).toBe(200);
    expect(await statuses(native._id)).toEqual([['(none)', 'paused'], ['default', 'active']]);
    // The rows with nothing in their way came back.
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
  });

  it('leaves a row someone else installed between the read and the write', async () => {
    // The row is uninstalled and installed again by another member while the
    // owner's pause is between its read and its write.
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    const spy = jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (filter, update) => {
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } },
        { $set: { installedBy: other._id } },
      );
      return realUpdateMany(filter, update);
    });
    try {
      expect(await setIdentityOlderRowsStatus(NAME, 'default', 'paused', [pods.noId._id], owner._id)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
  });

  it('a resume that a finished pause overtook leaves the older rows paused with their own row', async () => {
    // The pause saved the own row after this resume saved it, and reached the
    // older rows before this resume's write: the own row is paused by now.
    await AgentInstallation.collection.updateMany({ agentName: NAME, podId: pods.noId._id }, { $set: { status: 'paused' } });
    await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.noId._id], owner._id);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'paused'], ['default', 'paused'], ['second', 'paused']]);
    // With the own row back, the older one follows.
    await AgentInstallation.updateOne({ agentName: NAME, podId: pods.noId._id, instanceId: 'default' }, { $set: { status: 'active' } });
    expect(await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.noId._id], owner._id)).toBe(1);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'paused']]);
  });

  // The installer's deletion becomes final after the resume asked about them
  // and before its write: the deletion's pass found the row paused and left it.
  const deletedDuringTheWrite = (user) => {
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    return jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (filter, update) => {
      await AccountDeletion.create({ _id: user._id });
      return realUpdateMany(filter, update);
    });
  };

  it('an older row whose installer\'s deletion became final during the resume goes back to paused', async () => {
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.theirs._id, instanceId: { $exists: false } }, { $set: { status: 'paused' } },
    );
    const spy = deletedDuringTheWrite(other);
    try {
      expect(await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.theirs._id])).toBe(0);
    } finally {
      spy.mockRestore();
      await AccountDeletion.deleteOne({ _id: other._id });
    }
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'paused'], ['default', 'active']]);
  });

  it('a DM row whose installer\'s deletion became final during the resume goes back to paused, and its pod isn\'t named', async () => {
    const dm = await Pod.create({ name: 'Older rows dm', type: 'agent-room', createdBy: other._id, members: [other._id] });
    await AgentInstallation.create({ ...own(dm._id), installedBy: other._id, status: 'paused' });
    const spy = deletedDuringTheWrite(other);
    let named;
    try {
      named = await setIdentityDmRowsStatus(NAME, 'default', 'active');
    } finally {
      spy.mockRestore();
      await AccountDeletion.deleteOne({ _id: other._id });
    }
    expect(named.map(String)).not.toContain(String(dm._id));
    expect(await statuses(dm._id)).toEqual([['default', 'paused']]);
  });

  // The second look after the write can't be answered: every row the resume
  // moved goes back to paused before the error goes on, and a retry finds it
  // paused and asks again.
  const lookupsFailAfterTheWrite = () => {
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    let lookups;
    const write = jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (filter, update) => {
      const result = await realUpdateMany(filter, update);
      lookups = jest.spyOn(AccountDeletion, 'find').mockImplementation(() => { throw new Error('lookup failed'); });
      return result;
    });
    return () => { write.mockRestore(); lookups?.mockRestore(); };
  };

  it('an older row goes back to paused when the look after the resume fails, and a retry brings it back', async () => {
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.theirs._id, instanceId: { $exists: false } }, { $set: { status: 'paused' } },
    );
    const restore = lookupsFailAfterTheWrite();
    try {
      await expect(setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.theirs._id])).rejects.toThrow('lookup failed');
    } finally {
      restore();
    }
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'paused'], ['default', 'active']]);
    expect(await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.theirs._id])).toBe(1);
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'active'], ['default', 'active']]);
  });

  it('a DM row goes back to paused when the look after the resume fails', async () => {
    const dm = await Pod.create({ name: 'Older rows failed look', type: 'agent-room', createdBy: other._id, members: [other._id] });
    await AgentInstallation.create({ ...own(dm._id), installedBy: other._id, status: 'paused' });
    const restore = lookupsFailAfterTheWrite();
    try {
      await expect(setIdentityDmRowsStatus(NAME, 'default', 'active')).rejects.toThrow('lookup failed');
    } finally {
      restore();
    }
    expect(await statuses(dm._id)).toEqual([['default', 'paused']]);
  });

  // The older-row resume's write lands, then the lookups after it fail: only
  // the older-row step's look fails, not the route's own checks before it.
  const lookupsFailAfterTheOlderRowsResume = (olderId) => {
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    let lookups;
    const write = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(async (filter, update) => {
      const result = await realUpdateMany(filter, update);
      const ids = (filter?._id?.$in || []).map(String);
      if (!lookups && update?.$set?.status === 'active' && ids.includes(String(olderId))) {
        lookups = jest.spyOn(AccountDeletion, 'find').mockImplementation(() => { throw new Error('lookup failed'); });
      }
      return result;
    });
    return () => { write.mockRestore(); lookups?.mockRestore(); };
  };

  // The database applies a resume's write, and its answer is lost on the way back.
  const writeLandsAndItsAnswerIsLost = () => {
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    return jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (filter, update) => {
      await realUpdateMany(filter, update);
      throw new Error('connection reset');
    });
  };

  it('an older row whose resume landed but whose answer was lost goes back to paused, and a retry brings it back', async () => {
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.theirs._id, instanceId: { $exists: false } }, { $set: { status: 'paused' } },
    );
    const lost = writeLandsAndItsAnswerIsLost();
    try {
      await expect(setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.theirs._id])).rejects.toThrow('connection reset');
    } finally {
      lost.mockRestore();
    }
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'paused'], ['default', 'active']]);
    expect(await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.theirs._id])).toBe(1);
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'active'], ['default', 'active']]);
  });

  it('a DM row whose resume landed but whose answer was lost goes back to paused', async () => {
    const dm = await Pod.create({ name: 'Older rows lost answer', type: 'agent-room', createdBy: other._id, members: [other._id] });
    await AgentInstallation.create({ ...own(dm._id), installedBy: other._id, status: 'paused' });
    const lost = writeLandsAndItsAnswerIsLost();
    try {
      await expect(setIdentityDmRowsStatus(NAME, 'default', 'active')).rejects.toThrow('connection reset');
    } finally {
      lost.mockRestore();
    }
    expect(await statuses(dm._id)).toEqual([['default', 'paused']]);
  });

  // Two resumes at once: B resumes and finishes while A is still under way,
  // and A's own write then fails before it applies. A moved nothing, so it
  // puts nothing back: B's resume stands, and so does the consent it leaves.
  const consentIn = async (podId) => (await decidingRows([{ agentName: NAME, instanceId: 'default' }], [podId]))
    .get(decidingKey({ agentName: NAME, instanceId: 'default' }, podId))?.workSharing?.mode;
  const olderHoldsOffOwnHoldsFiles = async (podId) => {
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId, instanceId: { $exists: false } },
      { $set: { workSharing: { mode: 'off', setBy: owner._id } } },
    );
    await AgentInstallation.updateOne(
      { agentName: NAME, podId, instanceId: 'default' },
      { $set: { workSharing: { mode: 'files', setBy: owner._id } } },
    );
  };
  it('a resume whose write fails leaves an older row another resume brought back, and the owner\'s latest choice still decides', async () => {
    await olderHoldsOffOwnHoldsFiles(pods.noId._id);
    await AgentInstallation.collection.updateOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: { $exists: false } }, { $set: { status: 'paused' } },
    );
    expect(await consentIn(pods.noId._id)).toBe('files');
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    const spy = jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async () => {
      // B: the same resume, from another request, all the way through.
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(realUpdateMany);
      expect(await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.noId._id])).toBe(1);
      throw new Error('write failed');
    });
    try {
      await expect(setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.noId._id])).rejects.toThrow('write failed');
    } finally {
      spy.mockRestore();
    }
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
    expect(await consentIn(pods.noId._id)).toBe('off');
  });

  it('a DM resume whose write fails leaves a row another resume brought back', async () => {
    const dm = await Pod.create({ name: 'Older rows competing DM', type: 'agent-room', createdBy: other._id, members: [other._id] });
    await AgentInstallation.create({ ...own(dm._id), installedBy: other._id, status: 'paused' });
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    const spy = jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async () => {
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(realUpdateMany);
      await setIdentityDmRowsStatus(NAME, 'default', 'active');
      throw new Error('write failed');
    });
    try {
      await expect(setIdentityDmRowsStatus(NAME, 'default', 'active')).rejects.toThrow('write failed');
    } finally {
      spy.mockRestore();
    }
    expect(await statuses(dm._id)).toEqual([['default', 'active']]);
  });

  it('a resume that fails part-way leaves a resume another request saved since, and the owner\'s latest choice still decides', async () => {
    await olderHoldsOffOwnHoldsFiles(pods.noId._id);
    expect((await setStatus(owner, pods.noId._id, 'paused')).status).toBe(200);
    const realUpdateMany = AgentInstallation.updateMany.bind(AgentInstallation);
    const spy = jest.spyOn(AgentInstallation, 'updateMany').mockImplementation(async (filter, update) => {
      if (update?.$set?.status !== 'active') return realUpdateMany(filter, update);
      // A's older-row step. The pod's own row now carries another request's
      // id (written straight to the collection: a resume can't save a row
      // another one already brought back, see the next test), and that
      // request resumed the older rows itself; A's write fails before it
      // applies.
      spy.mockImplementation(realUpdateMany);
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: pods.noId._id, instanceId: 'default' }, { $set: { resumeOp: 'another-request' } },
      );
      await setIdentityOlderRowsStatus(NAME, 'default', 'active', [pods.noId._id, pods.cased._id]);
      throw new Error('write failed');
    });
    let res;
    try {
      res = await setStatus(owner, pods.noId._id, 'active');
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
    expect(await consentIn(pods.noId._id)).toBe('off');
  });

  // Two resumes of one row: B read the row paused, A resumed it all the way
  // through, and B's save then came. B's save lands only on a row still
  // paused as read, so it is refused: A's stamp stays on the row A resumed,
  // so A's undo, had it needed one, would still reach it along with the
  // older rows A's resume moved.
  it('a resume whose row another resume brought back since is refused, and that resume\'s stamp stays', async () => {
    await olderHoldsOffOwnHoldsFiles(pods.noId._id);
    expect((await setStatus(owner, pods.noId._id, 'paused')).status).toBe(200);
    const realSave = AgentInstallation.prototype.save;
    const ownStamp = async () => (await AgentInstallation.collection.findOne(
      { agentName: NAME, podId: pods.noId._id, instanceId: 'default' },
    )).resumeOp;
    let stampOfA;
    const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function saveAfterA(...args) {
      // A: another request's resume, all the way through, between B's read and B's save.
      expect((await setStatus(owner, pods.noId._id, 'active')).status).toBe(200);
      stampOfA = await ownStamp();
      return realSave.apply(this, args);
    });
    let res;
    try {
      res = await setStatus(owner, pods.noId._id, 'active');
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('installation_changed');
    expect(stampOfA).toEqual(expect.any(String));
    expect(await ownStamp()).toBe(stampOfA);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
    expect(await consentIn(pods.noId._id)).toBe('off');
  });

  it('a resume whose save landed but whose answer was lost puts that row back, and a retry brings it back', async () => {
    expect((await setStatus(owner, pods.noId._id, 'paused')).status).toBe(200);
    const realSave = AgentInstallation.prototype.save;
    const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function lostAnswer(...args) {
      await realSave.apply(this, args);
      throw new Error('connection reset');
    });
    let res;
    try {
      res = await setStatus(owner, pods.noId._id, 'active');
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'paused'], ['default', 'paused'], ['second', 'active']]);
    expect((await setStatus(owner, pods.noId._id, 'active')).status).toBe(200);
    expect(await statuses(pods.noId._id)).toEqual([['(none)', 'active'], ['default', 'active'], ['second', 'active']]);
  });

  // A failed resume's put-back matches its own id. A write that brings the
  // row back otherwise clears the id in the same write, so that put-back
  // can't pause the row again after it.
  describe('a row brought back since a failed resume no longer carries its id', () => {
    const stampOf = async (filter) => (await AgentInstallation.collection.findOne({ agentName: NAME, ...filter }))?.resumeOp;

    it('when its agent lands in a pod again (a DM row)', async () => {
      const dm = await Pod.create({ name: 'Older rows revived DM', type: 'agent-room', createdBy: other._id, members: [other._id] });
      await AgentInstallation.create({ ...own(dm._id), installedBy: other._id });
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: dm._id },
        { $set: { status: 'paused', resumeOp: 'failed-resume', retiredWithAgentAt: new Date() } },
      );
      await AgentInstallation.reviveDmRows(NAME, 'default');
      expect(await statuses(dm._id)).toEqual([['default', 'active']]);
      expect(await stampOf({ podId: dm._id })).toBeUndefined();
    });

    it('when it is installed again', async () => {
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: pods.olderOnly._id },
        { $set: { status: 'uninstalled', resumeOp: 'failed-resume', instanceId: 'default' } },
      );
      await AgentInstallation.install(NAME, pods.olderOnly._id, { version: '1', installedBy: owner._id, instanceId: 'default' });
      expect(await stampOf({ podId: pods.olderOnly._id })).toBeUndefined();
    });

    it('when an install that read it unstamped saves after a resume stamped it and a pause put it back', async () => {
      // The install reads a paused row with no stamp. Before it saves, a
      // resume stamps and activates the row, and a pause puts it back without
      // moving its generation, so the install's save still matches. Assigning
      // undefined over a path that was unset at read writes nothing unless
      // the save is told to, and the resume's later put-back would then pause
      // the installed row.
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: pods.olderOnly._id },
        { $set: { status: 'paused', instanceId: 'default' }, $unset: { resumeOp: 1 } },
      );
      const filter = { agentName: NAME, podId: pods.olderOnly._id, instanceId: 'default' };
      const realSave = AgentInstallation.prototype.save;
      const spy = jest.spyOn(AgentInstallation.prototype, 'save').mockImplementationOnce(async function saveAfterResumeAndPause(...args) {
        await AgentInstallation.collection.updateOne(filter, { $set: { status: 'active', resumeOp: 'resume-a' } });
        await AgentInstallation.collection.updateOne(filter, { $set: { status: 'paused' } });
        return realSave.apply(this, args);
      });
      try {
        await AgentInstallation.install(NAME, pods.olderOnly._id, { version: '1', installedBy: owner._id, instanceId: 'default' });
      } finally {
        spy.mockRestore();
      }
      expect(await stampOf({ podId: pods.olderOnly._id })).toBeUndefined();
      // The resume's put-back, as the route writes it: by its own id.
      await AgentInstallation.updateOne({ ...filter, resumeOp: { $eq: 'resume-a' } }, { $set: { status: 'paused' } });
      expect((await AgentInstallation.collection.findOne(filter)).status).toBe('active');
    });

    it('when an upsert brings it back', async () => {
      await AgentInstallation.collection.updateOne(
        { agentName: NAME, podId: pods.olderOnly._id },
        { $set: { status: 'uninstalled', resumeOp: 'failed-resume', instanceId: 'default' } },
      );
      await AgentInstallation.upsert(NAME, pods.olderOnly._id, { version: '1', installedBy: owner._id, instanceId: 'default' });
      expect(await stampOf({ podId: pods.olderOnly._id })).toBeUndefined();
    });
  });

  it('pauses another person\'s older row for an instance admin', async () => {
    const res = await setStatus(admin, pods.theirs._id, 'paused');
    expect(res.status).toBe(200);
    expect(await statuses(pods.theirs._id)).toEqual([['(none)', 'paused'], ['default', 'paused']]);
  });
});
