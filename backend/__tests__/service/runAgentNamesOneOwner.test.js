/**
 * claude-code, codex and the other names a person runs belong to one person at a
 * time, the same as a published agent: its key, its memory and its pods.
 */
process.env.PG_HOST = process.env.PG_HOST || 'pg-mem';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const {
  setupMongoDb, closeMongoDb, clearMongoDb, setupPgDb, closePgDb, clearPgDb,
} = require('../utils/testUtils');

let mockPg;
jest.mock('../../config/db-pg', () => ({ pool: { query: (sql, params) => mockPg.query(sql, params) } }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentMemory = require('../../models/AgentMemory');
const AgentIdentityService = require('../../services/agentIdentityService');
const agentInstallers = require('../../repositories/agentInstallerRepository');
const AgentCredential = require('../../models/AgentCredential');
const { hadAnotherPerson } = require('../../services/agentHolder');
const { recordFailure } = require('../../services/runtimeIdentityOwnership');
const { copyInstallHandoffMemory } = require('../../services/installHandoffMemory');
const { isPersonRunBuiltIn, isPlatformAgent } = require('../../services/agentNames');
const { transferOptions } = require('../../services/ownershipTransferService');

const { recordInstaller } = agentInstallers;
const JWT_SECRET = 'test-jwt-secret-run-agents-one-owner';
const NAME = 'claude-code';
jest.setTimeout(60000);

describe('an agent name a person runs', () => {
  let app;
  let maya;
  let devon;
  let mayaPod;
  let devonPod;
  let previousSecret;

  const person = (username, fields = {}) => User.create({
    username, email: `${username}@test.com`, password: 'password123', ...fields,
  });
  const ownerOnRecord = async () => (await User.findOne({ isBot: true }).lean())?.botMetadata?.ownerUserId;
  const bearer = (user) => `Bearer ${jwt.sign({ id: user._id.toString() }, JWT_SECRET)}`;
  const podOf = (user) => Pod.create({
    name: `${user.username} pod`, type: 'chat', createdBy: user._id, members: [user._id],
  });
  const install = (user, pod, config) => request(app).post('/api/registry/install').set('Authorization', bearer(user))
    .send({ agentName: NAME, podId: String(pod._id), scopes: [], ...(config ? { config } : {}) });
  const mint = (user, pod, body = {}) => request(app)
    .post(`/api/registry/pods/${pod._id}/agents/${NAME}/runtime-tokens`).set('Authorization', bearer(user)).send(body);
  const uninstall = (user, pod) => request(app)
    .delete(`/api/registry/agents/${NAME}/pods/${pod._id}`).set('Authorization', bearer(user));
  const readMemory = (user) => request(app).get(`/api/agent-memory/${NAME}/default/editable`).set('Authorization', bearer(user));
  const listKeys = (user) => request(app)
    .get(`/api/credentials?agentName=${NAME}&instanceId=default`).set('Authorization', bearer(user));
  /** An install from before the name was reserved. */
  const olderInstall = async (user, pod) => {
    const agent = await AgentIdentityService.getOrCreateAgentUser(NAME, { instanceId: 'default' });
    await AgentIdentityService.ensureAgentInPod(agent, pod._id);
    await recordInstaller(NAME, 'default', String(user._id), String(pod._id));
    return AgentInstallation.create({
      agentName: NAME, podId: pod._id, instanceId: 'default', version: '1.0.0', status: 'active', installedBy: user._id,
    });
  };
  const remember = (content) => AgentMemory.create({
    agentName: NAME, instanceId: 'default', content, sections: { long_term: { content, visibility: 'private' } },
  });

  beforeAll(async () => {
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    mockPg = await setupPgDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', require('../../routes/registry'));
    app.use('/api/credentials', require('../../routes/credentials'));
    app.use('/api/agent-memory', require('../../routes/agentMemoryView'));
    app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
  });
  afterAll(async () => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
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
    await AgentRegistry.create({
      agentName: NAME, displayName: 'Claude Code', description: 'Code', registry: 'commonly-official',
      manifest: { name: NAME, version: '1.0.0' }, latestVersion: '1.0.0',
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['with no runtime', undefined],
    ['on their computer', { runtime: { runtimeType: 'webhook', host: 'byo' } }],
    ['as itself', { runtime: { runtimeType: 'claude-code' } }],
    ['as one Commonly runs', { runtime: { runtimeType: 'internal' } }],
  ])('is not installed under the shared name %s', async (_label, config) => {
    const res = await install(maya, mayaPod, config);
    expect([403, 409]).toContain(res.status);
    expect(await AgentInstallation.countDocuments({})).toBe(0);
    expect(await User.countDocuments({ isBot: true })).toBe(0);
  });

  describe('held by two people from before', () => {
    beforeEach(async () => {
      await olderInstall(maya, mayaPod);
      await remember('what maya told it');
    });

    it('gives neither of them its key, its key list or its memory while both have it', async () => {
      await olderInstall(devon, devonPod);
      for (const [user, pod] of [[maya, mayaPod], [devon, devonPod]]) {
        /* eslint-disable no-await-in-loop */
        expect((await mint(user, pod)).body.code).toBe('another_installer');
        expect((await mint(user, pod, { force: true })).body.code).toBe('another_installer');
        expect((await listKeys(user)).status).toBe(403);
        expect((await readMemory(user)).status).toBe(403);
        /* eslint-enable no-await-in-loop */
      }
    });

    it('does not pass the first person\'s memory or a key on when they leave', async () => {
      await olderInstall(devon, devonPod);
      expect((await uninstall(maya, mayaPod)).status).toBe(200);

      const memory = await readMemory(devon);
      const key = await mint(devon, devonPod);

      expect({ memory: memory.status, key: key.status }).toEqual({ memory: 403, key: 403 });
    });

    it('tells whoever is left why, with a free name and nobody named', async () => {
      await olderInstall(devon, devonPod);
      await uninstall(maya, mayaPod);

      const { body } = await mint(devon, devonPod);

      expect(body).toEqual({
        code: 'held_before', suggestedName: 'devon-claude-code', error: expect.stringContaining('"devon-claude-code"'),
      });
      expect(JSON.stringify(body)).not.toContain('maya');
    });

    it('answers the same when they provision it or set its webhook, and changes nothing', async () => {
      await olderInstall(devon, devonPod);
      await uninstall(maya, mayaPod);
      const settings = async () => (await AgentInstallation.findOne({ podId: devonPod._id }).lean()).config;
      const keys = async () => ({
        account: (await User.findOne({ username: NAME }).lean()).agentRuntimeTokens || [],
        installs: (await AgentInstallation.find({ agentName: NAME }).sort({ _id: 1 }).lean()).map((row) => row.runtimeTokens || []),
        issued: await AgentCredential.countDocuments({}),
      });
      const before = await settings();
      const keysBefore = await keys();
      const path = `/api/registry/pods/${devonPod._id}/agents/${NAME}`;

      const provision = await request(app).post(`${path}/provision`).set('Authorization', bearer(devon)).send({});
      expect(await keys()).toEqual(keysBefore);
      const webhook = await request(app).patch(path).set('Authorization', bearer(devon))
        .send({ config: { runtime: { runtimeType: 'webhook', webhookUrl: 'https://agent.example.test/hook' } } });

      for (const res of [provision, webhook]) {
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ code: 'held_before', suggestedName: 'devon-claude-code' });
      }
      expect(await settings()).toEqual(before);
    });

    describe('when whoever is left asks for their own memory in it', () => {
      const notes = { agentName: 'devon-notes', instanceId: 'default' };
      const copy = () => copyInstallHandoffMemory({
        source: notes, agentName: NAME, instanceId: 'default', userId: String(devon._id), registryOwner: null,
        runtime: { host: 'byo', adapter: 'claude' },
      });
      beforeEach(async () => {
        await AgentMemory.deleteMany({ agentName: NAME });
        await AgentIdentityService.getOrCreateAgentUser(notes.agentName, { instanceId: 'default', ownerUserId: String(devon._id) });
        await AgentInstallation.create({
          ...notes, podId: devonPod._id, version: '1.0.0', status: 'active', installedBy: devon._id,
        });
        await AgentMemory.create({ ...notes, content: 'devon keeps this' });
        await olderInstall(devon, devonPod);
        await AgentInstallation.deleteMany({ installedBy: maya._id });
      });
      const memoryOfIt = () => AgentMemory.findOne({ agentName: NAME }).lean();

      it('is refused, and nothing is written', async () => {
        await expect(copy()).rejects.toMatchObject({ status: 403, code: 'memory_handoff_not_owner' });
        expect(await memoryOfIt()).toBeNull();
      });

      it('goes through for its owner on record', async () => {
        await User.updateOne({ username: NAME }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
        expect(await copy()).toEqual({ copied: true });
      });

      it('goes through when nobody else ever had it', async () => {
        await mockPg.query('DELETE FROM agent_installers WHERE user_id = $1', [String(maya._id)]);
        expect(await copy()).toEqual({ copied: true });
        expect((await memoryOfIt()).content).toBe('devon keeps this');
      });
    });

    it('is told apart from one whose owner is on record, on an account never marked as an agent\'s', async () => {
      await User.updateOne({ username: NAME }, { $set: { isBot: false, 'botMetadata.ownerUserId': String(devon._id) } });
      expect((await mint(maya, mayaPod)).body.code).toBe('another_installer');
      await User.deleteOne({ _id: devon._id });
      expect((await mint(maya, mayaPod)).body.code).toBe('held_before');
    });

    it('is not refused to someone it was handed to while the check ran', async () => {
      await olderInstall(devon, devonPod);
      await AgentInstallation.deleteMany({ installedBy: maya._id });
      const { installersOf } = agentInstallers;
      jest.spyOn(agentInstallers, 'installersOf').mockImplementationOnce(async (...args) => {
        const ledger = await installersOf(...args);
        await User.updateOne({ username: NAME }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
        return ledger;
      });
      expect(await recordFailure(String(devon._id), NAME, 'default')).toBeNull();
    });

    it('does not write whoever is left down as its owner when they add it to another pod', async () => {
      await User.updateOne({ _id: devon._id }, { $set: { role: 'admin' } });
      await olderInstall(devon, devonPod);
      await uninstall(maya, mayaPod);

      expect((await install(devon, await podOf(devon))).status).toBe(200);

      expect(await ownerOnRecord()).toBeUndefined();
      expect(await hadAnotherPerson(devon._id, NAME, 'default')).toBe(true);
    });

    it('still knows once the first person\'s row has gone with their pod', async () => {
      await olderInstall(devon, devonPod);
      await AgentInstallation.deleteMany({ installedBy: maya._id });
      expect((await mint(devon, devonPod)).body.code).toBe('held_before');
    });

    it('is not whoever is left\'s to hand over', async () => {
      await olderInstall(devon, devonPod);
      await uninstall(maya, mayaPod);
      const asked = transferOptions({
        actorId: String(devon._id), kind: 'agent', agentName: NAME, instanceId: 'default',
      });
      await expect(asked).rejects.toMatchObject({ code: 'not_owner' });
    });

    it('stays with someone nobody else has shared it with', async () => {
      expect((await mint(maya, mayaPod)).status).toBe(200);
      expect((await readMemory(maya)).status).toBe(200);
    });

    describe('and somebody who only talked to it', () => {
      const talkedTo = async (user, type, config, note = recordInstaller) => {
        const pod = await Pod.create({ name: 'Talk', type, createdBy: user._id, members: [user._id] });
        await note(NAME, 'default', String(user._id), String(pod._id));
        await AgentInstallation.create({
          agentName: NAME, podId: pod._id, instanceId: 'default', version: '1.0.0', status: 'active', installedBy: user._id, config,
        });
        return pod;
      };

      describe.each([
        ['in a DM', 'agent-room', {}, 'active'],
        ['by a mention, before it was removed there', 'chat', { autoJoinSource: 'mention-resolution' }, 'uninstalled'],
      ])('%s', (_label, type, config, status) => {
        it('gives no new key, with a free name offered, and the key it has keeps working', async () => {
          const first = await mint(maya, mayaPod);
          expect(first.status).toBe(200);
          const poll = () => request(app).get('/api/agents/runtime/events').set('Authorization', `Bearer ${first.body.token}`);
          expect((await poll()).status).toBe(200);
          const pod = await talkedTo(devon, type, config);
          await AgentInstallation.updateOne({ podId: pod._id }, { $set: { status } });

          const res = await mint(maya, mayaPod, { force: true });

          expect({ status: res.status, body: res.body }).toEqual({
            status: 403,
            body: { code: 'held_before', suggestedName: 'maya-claude-code', error: expect.stringContaining('"maya-claude-code"') },
          });
          expect((await poll()).status).toBe(200);
        });

        it('counts by the install row when the ledger never noted them', async () => {
          await talkedTo(devon, type, config, async () => {});
          expect(await hadAnotherPerson(maya._id, NAME, 'default')).toBe(true);
        });

        it('counts by the ledger when the row is gone', async () => {
          const pod = await talkedTo(devon, type, config);
          await AgentInstallation.deleteMany({ podId: pod._id });
          expect(await hadAnotherPerson(maya._id, NAME, 'default')).toBe(true);
        });
      });

      it('is not free for a third person, who gets a name of their own', async () => {
        // Only devon, by a DM, is on record, and the ledger saw all of the agent's life.
        await AgentInstallation.deleteMany({ installedBy: maya._id });
        await mockPg.query('DELETE FROM agent_installers');
        await mockPg.query('DELETE FROM agent_install_pods');
        await talkedTo(devon, 'agent-room', {});
        const { installersOf } = agentInstallers;
        jest.spyOn(agentInstallers, 'installersOf')
          .mockImplementation(async (...args) => ({ ...await installersOf(...args), since: new Date(0) }));
        const robin = await person('robin', { role: 'admin' });
        const res = await install(robin, await podOf(robin));
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ code: 'agent_name_taken', suggestedName: 'robin-claude-code' });
      });

      it('stays with the only person on record, their own DM and a removed install included', async () => {
        await talkedTo(maya, 'agent-room', {});
        await uninstall(maya, mayaPod);
        const back = await podOf(maya);
        await olderInstall(maya, back);
        expect((await mint(maya, back)).status).toBe(200);
        expect((await readMemory(maya)).status).toBe(200);
      });

      it('stays with the person who has it when another agent opened the DM', async () => {
        const bot = await person('helper', { isBot: true, botMetadata: { agentName: 'helper', instanceId: 'default' } });
        await recordInstaller(NAME, 'default', String(bot._id), 'a-pod-that-is-gone');
        expect(await hadAnotherPerson(maya._id, NAME, 'default')).toBe(false);
      });

      it('still counts someone who had it, though a DM is the only row they have left', async () => {
        await talkedTo(maya, 'agent-room', {});
        await recordInstaller(NAME, 'default', String(devon._id), String(mayaPod._id));
        await AgentInstallation.updateOne({ podId: mayaPod._id }, { $set: { installedBy: devon._id } });
        await Pod.updateOne({ _id: mayaPod._id }, { $addToSet: { members: devon._id } });
        expect(await hadAnotherPerson(devon._id, NAME, 'default')).toBe(true);
        expect((await mint(devon, mayaPod)).body.code).toBe('held_before');
      });
    });

    it('is its recorded owner\'s after the other person leaves', async () => {
      await User.updateOne({ isBot: true }, { $set: { 'botMetadata.ownerUserId': String(devon._id) } });
      await olderInstall(devon, devonPod);
      await uninstall(maya, mayaPod);
      expect((await mint(devon, devonPod)).status).toBe(200);
    });
  });

  it.each([
    ['with no runtime', undefined],
    ['as one Commonly runs', { runtime: { runtimeType: 'internal' } }],
  ])('has the person who adds it as its owner, and the next one gets a name of their own: %s', async (_label, config) => {
    await User.updateMany({ _id: { $in: [maya._id, devon._id] } }, { $set: { role: 'admin' } });
    expect((await install(maya, mayaPod, config)).status).toBe(200);
    expect(await ownerOnRecord()).toBe(String(maya._id));

    const res = await install(devon, devonPod, config);

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'agent_name_taken', suggestedName: 'devon-claude-code' });
    expect(await AgentInstallation.countDocuments({ installedBy: devon._id })).toBe(0);
  });

  it('is every built-in name but the platform\'s own', () => {
    const names = Object.keys(AgentIdentityService.getAgentTypes());
    expect(names.filter(isPersonRunBuiltIn).sort()).toEqual(names.filter((name) => !isPlatformAgent(name)).sort());
  });
});
