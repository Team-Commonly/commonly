/**
 * An agent a person runs has one owner: its account, its memory and its key are
 * that person's. Someone else gets an agent of their own, under its own name.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Types } = require('mongoose');

const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

// Installs write the installer ledger here as they do in production.
let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (sql, params) => mockPg.query(sql, params) } }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentCredential = require('../../models/AgentCredential');
const AgentMemory = require('../../models/AgentMemory');
const ledger = require('../../repositories/agentInstallerRepository');
const AgentIdentityService = require('../../services/agentIdentityService');
const { agentNameHeldByAnother } = require('../../services/agentHolder');

const JWT_SECRET = 'test-jwt-secret-one-owner-per-agent';
jest.setTimeout(60000);

describe('an agent a person runs has one owner', () => {
  let app;
  let maya;
  let devon;
  let mayaPod;
  let devonPod;
  let previousSecret;
  const LEDGER_STARTS = ['agent_installers_since', 'agent_install_pods_since'];
  const startedAt = {};

  const person = (username, extra = {}) => User.create({
    username, email: `${username}@test.com`, password: 'password123', ...extra,
  });
  const bearer = (user) => `Bearer ${jwt.sign({ id: user._id.toString() }, JWT_SECRET)}`;
  const podOf = (user) => Pod.create({
    name: `${user.username} pod`, type: 'chat', createdBy: user._id, members: [user._id],
  });
  const publish = (user, name) => request(app).post('/api/registry/publish').set('Authorization', bearer(user))
    .send({ manifest: { name, version: '1.0.0', description: 'Reads things' }, displayName: 'Reader' });
  const install = (user, pod, body = {}) => request(app).post('/api/registry/install').set('Authorization', bearer(user))
    .send({ agentName: 'quire', podId: String(pod._id), scopes: [], config: { runtime: { runtimeType: 'webhook' } }, ...body });
  const mint = (user, pod, body = {}, name = 'quire') => request(app)
    .post(`/api/registry/pods/${pod._id}/agents/${name}/runtime-tokens`).set('Authorization', bearer(user)).send(body);
  const entry = (publisher, extra = {}) => AgentRegistry.create({
    agentName: 'quire', displayName: 'Reader', description: 'Reads things', registry: 'commonly-community',
    manifest: { name: 'quire', version: '1.0.0' }, latestVersion: '1.0.0', publisher: { userId: publisher._id, name: 'x' }, ...extra,
  });
  /** Holds every write of an owner until `count` of them are waiting, so each has asked whose the agent is first. */
  const ownerWritesMeet = (count) => {
    const real = User.updateOne.bind(User);
    const waiting = [];
    jest.spyOn(User, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (!update?.$set?.['botMetadata.ownerUserId']) return real(filter, update, ...rest);
      return new Promise((resolve) => { waiting.push(resolve); if (waiting.length === count) waiting.forEach((go) => go()); })
        .then(() => real(filter, update, ...rest));
    });
    return waiting;
  };
  const agentSavesFail = () => {
    const { save } = User.prototype;
    return jest.spyOn(User.prototype, 'save').mockImplementation(function saveUnlessAgent(...args) {
      return this.username === 'quire' ? Promise.reject(new Error('the database is away')) : save.apply(this, args);
    });
  };
  const row = (pod, installedBy, overrides = {}) => AgentInstallation.create({
    agentName: 'quire', podId: pod._id, instanceId: 'default', version: '1.0.0', status: 'active', installedBy: installedBy._id, ...overrides,
  });

  beforeAll(async () => {
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    mockPg = await setupPgDb();
    // Its start, moved back so it covers every agent made here.
    for (const table of LEDGER_STARTS) {
      // eslint-disable-next-line no-await-in-loop
      startedAt[table] = (await mockPg.query(`SELECT started_at FROM ${table}`)).rows[0].started_at;
      // eslint-disable-next-line no-await-in-loop
      await mockPg.query(`UPDATE ${table} SET started_at = $1`, [new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)]);
    }
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
    app.use('/api/hosted', require('../../routes/hosted'));
  });
  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
    await Promise.all(LEDGER_STARTS.map((table) => (
      mockPg.query(`UPDATE ${table} SET started_at = $1`, [startedAt[table]]))));
    await clearPgDb();
    await closePgDb();
    await closeMongoDb();
  });
  beforeEach(async () => {
    await clearMongoDb();
    await clearPgDb();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    maya = await person('maya');
    devon = await person('devon');
    mayaPod = await podOf(maya);
    devonPod = await podOf(devon);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('an account from before the name was published', () => {
    const older = (botMetadata) => User.create({
      username: 'quire', email: 'quire@test.com', password: 'password123', isBot: true,
      ...(botMetadata ? { botMetadata } : {}),
      agentRuntimeTokens: [{ tokenHash: 'older-key', label: 'held', createdAt: new Date() }],
    });

    const labels = [
      ['no stored identity', () => undefined],
      ['a stored name and no owner', () => ({ agentName: 'quire', instanceId: 'default' })],
      ['another person as its owner', () => ({ agentName: 'quire', instanceId: 'default', ownerUserId: String(maya._id) })],
    ];

    it.each(labels)('is not claimed by publishing its name: %s', async (_label, stored) => {
      await older(stored());
      const res = await publish(devon, 'quire');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('agent_name_taken');
      expect(await AgentRegistry.countDocuments({})).toBe(0);
    });

    it.each(labels)('is not taken over through an entry already published: %s', async (_label, stored) => {
      const bot = await older(stored());
      await entry(devon, { _id: Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) + 5) });

      const installed = await install(devon, devonPod);
      const minted = await mint(devon, devonPod, { force: true });

      expect(installed.status).toBe(409);
      expect(minted.status).not.toBe(200);
      const after = await User.findById(bot._id).lean();
      expect(after.agentRuntimeTokens.map((token) => token.tokenHash)).toEqual(['older-key']);
      expect(after.botMetadata?.ownerUserId).toBe(bot.botMetadata?.ownerUserId);
      expect(await AgentInstallation.countDocuments({})).toBe(0);
    });

    it('counts another instance of the name when it is published', async () => {
      await User.create({
        username: 'quire-notes', email: 'quire-notes@test.com', password: 'password123', isBot: true,
        botMetadata: { agentName: 'quire', instanceId: 'notes' },
      });
      expect((await publish(devon, 'quire')).status).toBe(409);
    });
  });

  describe('a published agent somebody already runs', () => {
    beforeEach(async () => {
      expect((await publish(maya, 'quire')).status).toBe(200);
      expect((await install(maya, mayaPod)).status).toBe(200);
    });

    it.each([
      ['with no key yet', {}],
      ['asked for with no runtime', { config: {} }],
      ['asked for as one Commonly runs', { config: { runtime: { runtimeType: 'internal' } } }],
    ])('is refused to someone else %s, with a free name and nobody named', async (_label, body) => {
      const res = await install(devon, devonPod, body);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'agent_name_taken', suggestedName: 'devon-quire', error: expect.stringContaining('"devon-quire"'),
      });
      expect(JSON.stringify(res.body)).not.toContain('maya');
      expect(await AgentInstallation.countDocuments({ installedBy: devon._id })).toBe(0);
      expect((await Pod.findById(devonPod._id).lean()).members).toHaveLength(1);
    });

    it('stores an install as a person\'s, whatever source the request names', async () => {
      const config = {
        runtime: { runtimeType: 'webhook' }, autoJoinSource: 'mention-resolution', autonomy: { autoJoinSource: 'pod-create', kept: 'yes' },
      };
      expect((await install(maya, await podOf(maya), { config })).status).toBe(200);
      const [stored] = await AgentInstallation.find({ installedBy: maya._id }).sort({ _id: -1 }).lean();
      expect(stored.config.autoJoinSource).toBeUndefined();
      expect(stored.config.autonomy).toEqual({ kept: 'yes' });
    });

    it('gives a suggestion that installs', async () => {
      const { body } = await install(devon, devonPod);
      expect((await install(devon, devonPod, { agentName: body.suggestedName })).status).toBe(200);
      expect((await mint(devon, devonPod, {}, body.suggestedName)).body.token).toEqual(expect.any(String));
    });

    it('skips a suggestion that is taken', async () => {
      await User.create({ username: 'devon-quire', email: 'dq@test.com', password: 'password123' });
      expect((await install(devon, devonPod)).body.suggestedName).toBe('devon-quire-2');
    });

    it('installs into another pod for the same person, and again after an uninstall', async () => {
      const second = await podOf(maya);
      expect((await install(maya, second)).status).toBe(200);
      await AgentInstallation.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await install(maya, await podOf(maya))).status).toBe(200);
    });

    it('stays held after its owner uninstalled it', async () => {
      await AgentInstallation.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await install(devon, devonPod)).status).toBe(409);
    });

    it('takes its owner back after they uninstalled it', async () => {
      const again = await podOf(maya);
      expect((await request(app).delete(`/api/registry/agents/quire/pods/${mayaPod._id}`)
        .set('Authorization', bearer(maya))).status).toBe(200);
      expect((await install(maya, again)).status).toBe(200);
      expect((await mint(maya, again, { force: true })).body.token).toEqual(expect.any(String));
    });

    it('takes its owner back while someone they shared it with still has it', async () => {
      await row(devonPod, devon);
      await AgentInstallation.updateMany({ installedBy: maya._id }, { $set: { status: 'uninstalled' } });
      expect((await install(maya, await podOf(maya))).status).toBe(200);
    });

    it('is not re-keyed or renamed by someone who shared it once its owner has no row left', async () => {
      await row(devonPod, devon);
      expect((await mint(maya, mayaPod, { force: true })).status).toBe(403);
      await AgentInstallation.deleteMany({ installedBy: maya._id });
      expect((await mint(devon, devonPod, { force: true })).status).toBe(403);
      const renamed = await request(app).patch(`/api/registry/pods/${devonPod._id}/agents/quire`)
        .set('Authorization', bearer(devon)).send({ displayName: 'Mine' });
      expect(renamed.status).toBe(403);
    });

    it('takes back someone who shared it and uninstalled it, once its owner\'s account is gone', async () => {
      await row(devonPod, devon, { status: 'uninstalled' });
      expect((await install(devon, await podOf(devon))).status).toBe(409);
      await AgentInstallation.deleteMany({ installedBy: maya._id });
      await User.deleteOne({ _id: maya._id });
      expect((await install(devon, await podOf(devon))).status).toBe(200);
      const stranger = await person('noor');
      expect((await install(stranger, await podOf(stranger))).status).toBe(409);
    });

    it('is its publisher\'s when only their own chat with it is left and its owner\'s account is gone', async () => {
      const { ownsRuntimeIdentity } = require('../../services/runtimeIdentityOwnership');
      await User.updateOne({ username: 'quire' }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
      await Pod.updateOne({ _id: mayaPod._id }, { $set: { type: 'agent-room' } });
      expect((await ownsRuntimeIdentity(maya._id, 'quire', 'default')).owned).toBe(false);
      await User.deleteOne({ _id: devon._id });
      expect((await ownsRuntimeIdentity(maya._id, 'quire', 'default')).owned).toBe(true);
    });

    it('goes to the one who shared it once its owner\'s account is gone', async () => {
      await row(devonPod, devon);
      await AgentInstallation.deleteMany({ installedBy: maya._id });
      await User.deleteOne({ _id: maya._id });
      expect((await mint(devon, devonPod)).body.token).toEqual(expect.any(String));
    });

    it.each([
      ['autoJoinSource', { autoJoinSource: 'mention-resolution' }, { autoJoinSource: null }],
      ['autonomy.autoJoinSource', { autonomy: { autoJoinSource: 'pod-create' } }, { autonomy: { autoJoinSource: '' } }],
    ])('keeps how a row came to be when its settings are saved: %s', async (_label, stored, sent) => {
      await row(devonPod, devon, { config: stored });
      const patch = (config) => request(app).patch(`/api/registry/pods/${devonPod._id}/agents/quire`)
        .set('Authorization', bearer(devon)).send({ config });
      const refused = await patch(sent);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('kernel_owned_field');
      expect((await patch({ ...stored, note: 'x', autonomy: { note: 'y' } })).status).toBe(200);
      const saved = await AgentInstallation.findOne({ installedBy: devon._id }).lean();
      expect(saved.config).toMatchObject(stored);
    });

    it('installs for the person it was handed to, and no longer for the one who gave it', async () => {
      await User.updateOne({ username: 'quire' }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
      await AgentInstallation.updateMany({}, { $set: { status: 'uninstalled' } });
      expect((await install(devon, devonPod)).status).toBe(200);
      expect((await install(maya, await podOf(maya))).status).toBe(409);
    });

    it('keeps the working key when a second person asks to replace it', async () => {
      expect((await mint(maya, mayaPod, { force: true })).body.token).toEqual(expect.any(String));
      const keys = async () => (await User.findOne({ username: 'quire' }).lean()).agentRuntimeTokens.map((t) => t.tokenHash);
      const before = await keys();
      expect(before).toHaveLength(1);
      await row(devonPod, devon);
      const res = await mint(devon, devonPod, { force: true });
      expect(res.status).toBe(403);
      expect(res.body.token).toBeUndefined();
      expect(await keys()).toEqual(before);
    });

    it('leaves two people who share one already as they are', async () => {
      await row(devonPod, devon);
      expect((await install(devon, await podOf(devon))).status).toBe(200);
      expect((await install(maya, await podOf(maya))).status).toBe(200);
    });

    it('records its owner on the account', async () => {
      expect((await User.findOne({ username: 'quire' }).lean()).botMetadata.ownerUserId).toBe(String(maya._id));
    });

    it('stays held once every install row is gone, and its owner gets it back', async () => {
      await AgentInstallation.deleteMany({});
      expect((await install(devon, devonPod)).status).toBe(409);
      expect((await install(maya, await podOf(maya))).status).toBe(200);
    });

    it.each([
      ['claims an engine of its own', { config: { runtime: { runtimeType: 'webhook' }, hosted: { engine: 'native' } } }],
      ['asks to run in process', { config: { runtime: { runtimeType: 'native' } } }],
    ])('is refused to someone else whose request %s', async (_label, body) => {
      expect((await install(devon, devonPod, body)).body.code).toBe('agent_name_taken');
    });

    it('is not started with a new key by a second person who has it already', async () => {
      jest.spyOn(require('../../services/hostedRuntimeService'), 'isConfigured').mockReturnValue(true);
      const hosted = { config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'durable-object' } } };
      await AgentInstallation.updateMany({}, { $set: hosted });
      await row(devonPod, devon, hosted);
      const provision = jest.spyOn(require('../../services/hostedRuntimeService'), 'provisionAgent').mockResolvedValue({});
      await User.updateOne({ username: 'quire' }, {
        $set: { agentRuntimeTokens: [{ tokenHash: 'working', label: 'held', createdAt: new Date() }] },
      });
      const res = await request(app).post('/api/hosted/provision').set('Authorization', bearer(devon)).send({ agentName: 'quire' });
      expect(res.body.code).toBe('another_installer');
      expect(res.status).toBe(403);
      expect((await User.findOne({ username: 'quire' }).lean()).agentRuntimeTokens.map((t) => t.tokenHash)).toEqual(['working']);
      expect(provision).not.toHaveBeenCalled();
    });

    it('is started by its owner when others have only mentioned it or it joined a pod itself', async () => {
      const service = require('../../services/hostedRuntimeService');
      jest.spyOn(service, 'isConfigured').mockReturnValue(true);
      const provision = jest.spyOn(service, 'provisionAgent').mockResolvedValue({});
      const hosted = { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'durable-object' } };
      await AgentInstallation.updateMany({}, { $set: { config: hosted } });
      await row(devonPod, devon, { config: { autoJoinSource: 'mention-resolution' } });
      const bot = await User.findOne({ username: 'quire' });
      await row(await podOf(devon), bot, { config: { ...hosted, autonomy: { autoJoinSource: 'pod-create' } } });
      const res = await request(app).post('/api/hosted/provision').set('Authorization', bearer(maya)).send({ agentName: 'quire' });
      expect(res.body.code).toBeUndefined();
      expect(res.status).toBe(200);
      expect(provision).toHaveBeenCalled();
    });
  });

  describe('an agent from before owners were recorded', () => {
    const recorded = (...people) => jest.spyOn(ledger, 'installersOf').mockResolvedValue({
      since: new Date(0), installers: people.map((user) => String(user._id)), pods: [],
    });
    const owner = async () => (await User.findOne({ username: 'quire' }).lean()).botMetadata.ownerUserId;
    let bot;

    beforeEach(async () => {
      await entry(maya);
      bot = await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default' });
    });

    it('is its installer\'s, and an install by them records it', async () => {
      await row(mayaPod, maya, { status: 'uninstalled' });
      expect((await install(devon, devonPod)).status).toBe(409);
      expect((await install(maya, await podOf(maya))).status).toBe(200);
      expect(await owner()).toBe(String(maya._id));
    });

    it('takes back someone who shared it and uninstalled it', async () => {
      await row(mayaPod, maya);
      await row(devonPod, devon, { status: 'uninstalled' });
      expect((await install(devon, await podOf(devon))).status).toBe(200);
      expect(await owner()).toBeUndefined();
    });

    it('stays with someone whose install went with its pod, whatever they mentioned since', async () => {
      await row(mayaPod, maya, { config: { autoJoinSource: 'mention-resolution' } });
      jest.spyOn(ledger, 'installersOf').mockResolvedValue({
        since: new Date(0), installers: [String(maya._id)], pods: [String(mayaPod._id), String(new Types.ObjectId())],
      });
      expect((await install(devon, devonPod)).status).toBe(409);
    });

    it('goes to one of two people who install it at once', async () => {
      const writes = ownerWritesMeet(2);
      const answers = await Promise.all([install(maya, mayaPod), install(devon, devonPod)]);
      expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
      const winner = answers[0].status === 200 ? maya : devon;
      expect(await owner()).toBe(String(winner._id));
      expect((await AgentInstallation.find({}).lean()).map((one) => String(one.installedBy))).toEqual([String(winner._id)]);
      expect(writes).toHaveLength(2);
    });

    it('goes to one of two people when its account was never marked as an agent\'s', async () => {
      await User.updateOne({ _id: bot._id }, { $set: { isBot: false } });
      const writes = ownerWritesMeet(2);
      const answers = await Promise.all([install(maya, mayaPod), install(devon, devonPod)]);
      expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
      expect(writes).toHaveLength(2);
      const after = await User.findById(bot._id).lean();
      expect(after.isBot).toBe(true);
      expect(after.botMetadata.ownerUserId).toBe(String((answers[0].status === 200 ? maya : devon)._id));
    });

    it('is still read off the ledger when its account was never marked as an agent\'s', async () => {
      await User.updateOne({ _id: bot._id }, { $set: { isBot: false } });
      recorded(devon);
      expect((await install(maya, mayaPod)).status).toBe(409);
      expect(await owner()).toBeUndefined();
      expect((await install(devon, devonPod)).status).toBe(200);
      expect(await owner()).toBe(String(devon._id));
    });

    it('never takes a person\'s account for an agent\'s', async () => {
      await User.deleteOne({ _id: bot._id });
      const quire = await person('quire');
      expect(await agentNameHeldByAnother('quire', maya._id)).toBe(false);
      expect((await install(maya, mayaPod)).status).toBe(409);
      const after = await User.findById(quire._id).lean();
      expect(after.isBot).not.toBe(true);
      expect(after.botMetadata?.ownerUserId).toBeUndefined();
    });

    it('gets its description on its owner\'s second try, after the first named them and failed', async () => {
      const again = () => install(maya, mayaPod, { description: 'Reads for Maya' });
      const saves = agentSavesFail();
      expect((await again()).status).toBe(503);
      expect(await owner()).toBe(String(maya._id));
      // Once they're on record, only the agent's own details wait for the next try.
      expect((await again()).status).toBe(200);
      saves.mockRestore();
      expect((await install(maya, await podOf(maya), { description: 'Reads for Maya' })).status).toBe(200);
      expect((await User.findById(bot._id).lean()).botMetadata.description).toBe('Reads for Maya');
    });

    it('keeps the owner it was handed to while an install was writing its own', async () => {
      const real = User.updateOne.bind(User);
      jest.spyOn(User, 'updateOne').mockImplementation(async (...args) => {
        const claimed = await real(...args);
        if (args[1]?.$set?.['botMetadata.ownerUserId']) await real({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
        return claimed;
      });
      expect((await install(maya, mayaPod)).status).toBe(409);
      expect(await owner()).toBe(String(devon._id));
    });

    it.each([
      ['is refreshed', { $unset: { 'botMetadata.displayName': '' } }],
      ['is marked as an agent\'s', { $set: { isBot: false } }],
    ])('keeps the owner it was handed to while its account %s', async (_label, change) => {
      await User.updateOne({ _id: bot._id }, change);
      const save = User.prototype.save;
      const saved = jest.spyOn(User.prototype, 'save').mockImplementationOnce(async function saveAfterHandover(...args) {
        await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
        return save.apply(this, args);
      });
      await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default', ownerUserId: String(maya._id) });
      expect(saved).toHaveBeenCalledTimes(1);
      const after = await User.findById(bot._id).lean();
      expect(after.botMetadata).toMatchObject({ ownerUserId: String(devon._id), displayName: expect.any(String) });
      expect(after.isBot).toBe(true);
    });

    it('is not installed when its owner can\'t be written', async () => {
      const real = User.updateOne.bind(User);
      const writes = jest.spyOn(User, 'updateOne').mockImplementation((filter, update, ...rest) => (
        update?.$set?.['botMetadata.ownerUserId'] ? Promise.reject(new Error('the database is away')) : real(filter, update, ...rest)));
      expect((await install(maya, mayaPod)).status).toBe(503);
      expect(await AgentInstallation.countDocuments({})).toBe(0);
      writes.mockRestore();
      expect((await install(maya, mayaPod)).status).toBe(200);
      expect(await owner()).toBe(String(maya._id));
    });

    it('goes to one of two people when neither finds an account yet', async () => {
      await User.deleteOne({ _id: bot._id });
      const answers = await Promise.all([install(maya, mayaPod), install(devon, devonPod)]);
      expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
    });

    describe('when somebody else\'s install lands during this one', () => {
      // After this install asked whose the agent is, and before it writes its owner.
      const landsBeforeTheClaim = (options) => {
        const real = AgentIdentityService.getOrCreateAgentUser.bind(AgentIdentityService);
        jest.spyOn(AgentIdentityService, 'getOrCreateAgentUser').mockImplementationOnce(async (...args) => {
          await real('quire', { instanceId: 'default', ownerUserId: String(devon._id), ...options });
          await row(devonPod, devon);
          return real(...args);
        });
      };
      const notes = { agentName: 'maya-notes', instanceId: 'default' };
      const withMemory = {
        config: { runtime: { runtimeType: 'claude', host: 'byo', adapter: 'claude' } }, memoryFrom: notes,
      };
      beforeEach(async () => {
        await AgentIdentityService.getOrCreateAgentUser('maya-notes', { instanceId: 'default', ownerUserId: String(maya._id) });
        await row(mayaPod, maya, { agentName: 'maya-notes' });
        await AgentMemory.create({ ...notes, content: 'maya keeps this', sections: { long_term: { content: 'maya keeps this', visibility: 'private' } } });
      });
      const memoryOfQuire = () => AgentMemory.findOne({ agentName: 'quire' }).lean();

      it('is told the agent is taken, with a free name', async () => {
        landsBeforeTheClaim();
        const res = await install(maya, mayaPod);
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'agent_name_taken', suggestedName: 'maya-quire' });
        expect(JSON.stringify(res.body)).not.toMatch(/devon/i);
      });

      it('leaves none of this person\'s memory in it', async () => {
        await User.deleteOne({ _id: bot._id });
        landsBeforeTheClaim();
        const res = await install(maya, mayaPod, withMemory);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('agent_name_taken');
        expect(await memoryOfQuire()).toBeNull();
        expect(await owner()).toBe(String(devon._id));
      });

      it('copies the memory for the person who gets it, onto an account with their name for it and its picture', async () => {
        await User.deleteOne({ _id: bot._id });
        await AgentRegistry.updateOne({ agentName: 'quire' }, { $set: { iconUrl: 'https://example.com/quire.png' } });
        const res = await install(maya, mayaPod, { ...withMemory, displayName: 'Maya Quire', description: 'Reads for Maya' });
        expect(res.status).toBe(200);
        expect(res.body.memoryCopy).toEqual({ copied: true });
        expect((await memoryOfQuire()).content).toBe('maya keeps this');
        expect(await User.findOne({ 'botMetadata.agentName': 'quire' }).lean()).toMatchObject({
          profilePicture: 'https://example.com/quire.png',
          botMetadata: { ownerUserId: String(maya._id), displayName: 'Maya Quire', description: 'Reads for Maya' },
        });
      });

      it('answers the same when the account can\'t be set up, with or without memory', async () => {
        await User.deleteOne({ _id: bot._id });
        const saves = agentSavesFail();
        const plain = await install(maya, mayaPod);
        const withNotes = await install(maya, mayaPod, withMemory);
        expect([plain.status, withNotes.status]).toEqual([503, 503]);
        expect(withNotes.body).toEqual(plain.body);
        expect(await AgentInstallation.countDocuments({ agentName: 'quire' })).toBe(0);
        expect(await memoryOfQuire()).toBeNull();
        saves.mockRestore();
        expect((await install(maya, mayaPod, withMemory)).status).toBe(200);
      });

      it.each([
        ['is copied already', () => {}],
        ['has nothing in it', () => AgentMemory.updateOne(notes, { $set: { content: '', 'sections.long_term.content': '' } })],
      ])('answers its owner the same when the memory they ask for %s', async (_label, change) => {
        await User.deleteOne({ _id: bot._id });
        expect((await install(maya, mayaPod, withMemory)).status).toBe(200);
        await change();
        const other = await podOf(maya);
        const setUp = jest.spyOn(AgentIdentityService, 'getOrCreateAgentUser').mockRejectedValue(new Error('the database is away'));
        expect((await install(maya, other, withMemory)).status).toBe(503);
        expect(await AgentInstallation.countDocuments({ podId: other._id })).toBe(0);
        setUp.mockRestore();
        expect((await install(maya, other, withMemory)).status).toBe(200);
      });

      it.each([
        ['nothing', null], ['no name', {}], ['an agent that is not theirs', { agentName: 'nobodys', instanceId: 'default' }],
      ])('puts nobody on record when the memory is refused: %s', async (_label, memoryFrom) => {
        const res = await install(devon, await podOf(devon), { ...withMemory, memoryFrom });
        expect([400, 403]).toContain(res.status);
        expect(await owner()).toBeUndefined();
        expect(await memoryOfQuire()).toBeNull();
        expect((await install(maya, mayaPod)).status).toBe(200);
      });
    });

    it('leaves the owner unrecorded while two people share it', async () => {
      await row(mayaPod, maya);
      await row(devonPod, devon);
      expect((await install(maya, await podOf(maya))).status).toBe(200);
      expect(await owner()).toBeUndefined();
    });

    describe('with a key that still works', () => {
      const key = (madeBy, extra = {}) => AgentCredential.create({
        kind: 'runtime', tokenHash: 'held-key', ownerUserId: madeBy._id, agentUserId: bot._id, label: 'held', status: 'active', ...extra,
      });

      it.each([
        ['is not recorded as theirs while it is someone else\'s', () => key(maya), undefined],
        ['is recorded as theirs once that key has ended', () => key(maya, { status: 'revoked' }), 'devon'],
        ['is recorded as theirs once that key has run out', () => key(maya, { expiresAt: new Date(Date.now() - 1000) }), 'devon'],
        ['is recorded as theirs once the agent\'s own copy of that key has run out', async () => {
          await key(maya);
          await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [
            { tokenHash: 'held-key', label: 'held', expiresAt: new Date(Date.now() - 1000) },
          ] } });
        }, 'devon'],
        ['is not recorded as theirs while the agent\'s own copy of that key has time left', async () => {
          await key(maya);
          await User.updateOne({ _id: bot._id }, { $set: { agentRuntimeTokens: [
            { tokenHash: 'held-key', label: 'held', expiresAt: new Date(Date.now() + 60000) },
          ] } });
        }, undefined],
        ['is recorded as theirs when only a short-lived key made from that one is left', () => key(maya, { scopes: ['spawn'] }), 'devon'],
        ['is recorded as theirs when the key is theirs', () => key(devon), 'devon'],
        ['is recorded as theirs when nothing says who made it and nobody else had it', () => key(bot), 'devon'],
        ['is not recorded as theirs when nothing says who made it and someone else had it', async () => {
          await key(bot);
          await recorded(maya);
        }, undefined],
      ])('%s, and whoever has it installed can add it again', async (_label, arrange, expected) => {
        await arrange();
        await row(devonPod, devon);
        expect((await install(devon, await podOf(devon))).status).toBe(200);
        expect(await owner()).toBe(expected && String(devon._id));
      });

      it('is refused to a new person, its publisher included', async () => {
        await key(devon);
        expect((await install(maya, mayaPod)).status).toBe(409);
        expect(await owner()).toBeUndefined();
      });
    });

    it('is read off the installer ledger once its rows are gone', async () => {
      recorded(devon);
      expect((await install(maya, mayaPod)).status).toBe(409);
      expect((await install(devon, devonPod)).status).toBe(200);
    });

    it('is refused to someone the ledger names beside another person', async () => {
      recorded(maya, devon);
      expect((await install(devon, devonPod)).status).toBe(409);
    });

    it('is refused when it is older than the ledger and nobody is on record, except to its publisher', async () => {
      jest.spyOn(ledger, 'installersOf').mockResolvedValue({ since: new Date(Date.now() + 60000), installers: [], pods: [] });
      expect((await install(devon, devonPod)).status).toBe(409);
      expect((await install(maya, mayaPod)).status).toBe(200);
    });

    it.each([
      ['has no row of their own, on a ledger that saw part of its life', () => devon, 60000, false, 409],
      ['published it, on a ledger that saw part of its life', () => maya, 60000, false, 200],
      ['has only a row that ran in this process, on a ledger that saw part of its life', () => devon, 60000, true, 200],
      ['has no row of their own, on a ledger that saw all of it', () => devon, -60000, false, 200],
    ])('answers the one person the ledger names, who %s', async (_label, who, sinceOffset, ownRow, status) => {
      const person = who();
      if (ownRow) await row(devonPod, person, { status: 'uninstalled', config: { runtime: { runtimeType: 'native' } } });
      jest.spyOn(ledger, 'installersOf').mockResolvedValue({
        since: new Date(Date.now() + sinceOffset), installers: [String(person._id)], pods: [],
      });
      expect((await install(person, await podOf(person))).status).toBe(status);
      expect(await owner()).toBe(status === 200 ? String(person._id) : undefined);
    });

    it('stays with a person the ledger names, when it is older than the ledger and their pod is not on it', async () => {
      await row(mayaPod, devon, { config: { autoJoinSource: 'mention-resolution' } });
      jest.spyOn(ledger, 'installersOf').mockResolvedValue({
        since: new Date(Date.now() + 60000), installers: [String(devon._id)], pods: [String(mayaPod._id)],
      });
      expect((await install(maya, await podOf(maya))).status).toBe(409);
    });

    it('does not count a person whose account is gone when it answers a second install', async () => {
      const { agentIsSomeoneElses } = require('../../services/agentHolder');
      await User.updateOne({ _id: bot._id }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
      await row(devonPod, devon);
      expect(await agentIsSomeoneElses('quire', 'default', maya._id)).toBe(true);
      await User.deleteOne({ _id: devon._id });
      expect(await agentIsSomeoneElses('quire', 'default', maya._id)).toBe(false);
    });

    it('does not count a row the agent wrote for itself', async () => {
      await row(mayaPod, maya, { status: 'uninstalled' });
      await row(devonPod, bot, { config: { autonomy: { autoJoinSource: 'pod-create' } } });
      expect((await install(maya, await podOf(maya))).status).toBe(200);
    });

    it('does not count a DM as holding it', async () => {
      await Pod.updateOne({ _id: mayaPod._id }, { $set: { type: 'agent-room' } });
      await row(mayaPod, maya);
      recorded(maya);
      expect((await install(devon, devonPod)).status).toBe(200);
    });

    it('does not count a mention as holding it', async () => {
      await row(mayaPod, maya, { config: { autoJoinSource: 'mention-resolution' } });
      recorded(maya);
      expect((await install(devon, devonPod)).status).toBe(200);
    });
  });

  describe('publishing a name', () => {
    it('is refused when another instance of it is nobody\'s on record', async () => {
      await row(devonPod, devon);
      await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default' });
      expect((await publish(devon, 'quire')).status).toBe(200);
      await AgentRegistry.deleteMany({});
      await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'notes' });
      expect((await publish(devon, 'quire')).status).toBe(409);
    });

    it('is refused to the person who made a self-serve agent and handed it over', async () => {
      await entry(maya, { ephemeral: true });
      await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default', ownerUserId: String(devon._id) });
      expect((await publish(maya, 'quire')).status).toBe(409);
    });

    it('lets a publisher put out a new version of an agent someone else runs', async () => {
      await entry(maya);
      expect((await install(devon, devonPod)).status).toBe(200);
      expect((await publish(maya, 'quire')).status).toBe(200);
    });
  });

  describe('what everyone shares', () => {
    it('installs a built-in agent for two people', async () => {
      await User.updateMany({}, { $set: { 'entitlements.cloudAgents': true } });
      await entry(maya, { registry: 'commonly-official' });
      const body = { config: { runtime: { runtimeType: 'internal' } } };
      expect((await install(maya, mayaPod, body)).status).toBe(200);
      expect((await install(devon, devonPod, body)).status).toBe(200);
    });

    describe('an agent that runs in process', () => {
      const native = { config: { runtime: { runtimeType: 'native' } } };
      const declared = { manifest: { name: 'quire', version: '1.0.0', runtime: { runtimeType: 'native' } } };
      let engine;
      beforeEach(() => { engine = process.env.HOSTED_ENGINE; });
      afterEach(() => {
        if (engine === undefined) delete process.env.HOSTED_ENGINE;
        else process.env.HOSTED_ENGINE = engine;
      });

      it.each([
        ['asked for as native', {}, native],
        ['declared by its entry', declared, { config: {} }],
        ['hosted here', {}, { config: { runtime: { runtimeType: 'hosted' } } }],
      ])('installs for two people, %s, and records neither as its owner', async (_label, extra, body) => {
        process.env.HOSTED_ENGINE = 'native';
        await User.updateMany({}, { $set: { 'entitlements.cloudAgents': true } });
        await entry(maya, extra);
        expect((await install(maya, mayaPod, body)).status).toBe(200);
        expect((await install(devon, devonPod, body)).status).toBe(200);
        expect((await User.findOne({ username: 'quire' }).lean()).botMetadata.ownerUserId).toBeUndefined();
      });

      describe('from before the installer ledger', () => {
        const hosted = { config: { runtime: { runtimeType: 'hosted' } } };
        beforeEach(async () => {
          process.env.HOSTED_ENGINE = 'native';
          await entry(maya, { _id: Types.ObjectId.createFromTime(Math.floor(Date.now() / 1000) - 60) });
          await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default' });
          jest.spyOn(ledger, 'installersOf').mockResolvedValue({
            since: new Date(Date.now() + 60000), installers: [String(maya._id)], pods: [],
          });
        });

        it('installs for a second person', async () => {
          await row(mayaPod, maya, { config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native' } } });
          expect((await install(devon, devonPod, hosted)).status).toBe(200);
        });

        it('installs once the first person\'s row is gone', async () => {
          expect((await install(devon, devonPod, hosted)).status).toBe(200);
        });

        it('stays held if it ever had a key of its own', async () => {
          const bot = await User.findOne({ username: 'quire' });
          await AgentCredential.create({
            tokenHash: 'ended', kind: 'runtime', ownerUserId: maya._id, agentUserId: bot._id, status: 'revoked',
          });
          expect((await install(devon, devonPod, hosted)).status).toBe(409);
        });
      });

      it.each(['active', 'uninstalled'])('is not taken onto a runtime of their own by one of them, their row %s', async (status) => {
        await entry(devon);
        await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default' });
        await row(mayaPod, maya, native);
        await row(devonPod, devon, { ...native, status });
        expect((await install(devon, await podOf(devon))).body.code).toBe('agent_name_taken');
      });

      it('moves to a runtime of their own for the one person who has it', async () => {
        await entry(maya);
        await AgentIdentityService.getOrCreateAgentUser('quire', { instanceId: 'default' });
        await row(mayaPod, maya, { ...native, status: 'uninstalled' });
        expect((await install(maya, await podOf(maya))).status).toBe(200);
      });
    });
  });
});
