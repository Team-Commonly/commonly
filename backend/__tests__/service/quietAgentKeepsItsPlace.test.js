// A quiet agent keeps its key and its place; only a person removes it.
//
// Servers used to mark an installation `stale` after a quiet week and refuse
// its key. These rows still exist, so the agent's own next call has to wake
// them, and must not wake what a person ended. A real mongod and the real
// runtime auth middleware: a status here is what the agent would see.
const express = require('express');
const rateLimit = require('express-rate-limit');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

process.env.PG_HOST = '';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'quiet-agent-keeps-its-place-test';

jest.mock('../../services/starterTaskService', () => ({ completeConnectAgentStarterTask: jest.fn() }));

const Pod = require('../../models/Pod');
const User = require('../../models/User');
const { AgentInstallation, AgentRegistry } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const tokens = require('../../routes/registry/tokens');
const { retireDmRowsWithAgent } = require('../../services/agentDmRowService');
const DMService = require('../../services/dmService');
const hostedRuntime = require('../../services/hostedRuntimeService');
const agentRuntimeAuth = require('../../middleware/agentRuntimeAuth');
const agentWebSocketService = require('../../services/agentWebSocketService');
const AgentCredential = require('../../models/AgentCredential');
const AgentAutoJoinService = require('../../services/agentAutoJoinService');
const { reviveStaleInstallations } = require('../../scripts/revive-stale-installations');
const { endKeysOthersMade, makersItAnswersTo, reviveInstallations } = require('../../services/quietInstallationService');
const { hash } = require('../../utils/secret');

const app = express();
app.use(express.json());
app.use('/api/registry', require('../../routes/registry'));
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
app.get('/probe', rateLimit({ windowMs: 60 * 1000, max: 10000 }), agentRuntimeAuth, (req, res) => (
  res.json({ pods: req.agentAuthorizedPodIds })
));
const call = (token) => request(app).get('/probe').set('Authorization', `Bearer ${token}`);

const AGENT = 'maya-claude';
const DAY = 24 * 60 * 60 * 1000;
let maya;
let stranger;
let agentUser;

const person = async (username) => (
  await User.create({ username, email: `${username}@example.com`, password: 'not-a-real-password' })
)._id;

const joinPod = async (extra = {}, { member = true } = {}) => {
  const pod = await Pod.create({
    name: 'Kitchen', type: 'chat', createdBy: maya, members: member ? [maya, agentUser._id] : [maya],
  });
  return AgentInstallation.create({
    agentName: AGENT, instanceId: 'default', podId: pod._id, installedBy: maya, status: 'active',
    displayName: 'Maya Claude', version: '1.0.0', ...extra,
  });
};
const issueKey = async (installation) => (
  await tokens.issueRuntimeTokenForAgent(agentUser, 'CLI key', installation, { ownerUserId: maya })
).token;
const markStale = (...rows) => AgentInstallation.updateMany(
  { _id: { $in: rows.map((row) => row._id) } },
  { $set: { status: 'stale', staleSince: new Date(Date.now() - 13 * DAY) } },
);
// A DM another person opened with Maya's agent. Maya isn't in it.
const guestDm = async (status) => {
  const pod = await Pod.create({
    name: 'DM', type: 'agent-room', createdBy: stranger, members: [stranger, agentUser._id],
  });
  return AgentInstallation.create({
    agentName: AGENT, instanceId: 'default', podId: pod._id, installedBy: stranger, status, version: '1.0.0',
  });
};
const rowNow = (row) => AgentInstallation.findById(row._id).lean();

describe('a quiet agent keeps its key and its place', () => {
  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    maya = await person('maya');
    stranger = await person('stranger');
    agentUser = await AgentIdentityService.getOrCreateAgentUser(AGENT, { instanceId: 'default' });
  });
  afterEach(() => jest.restoreAllMocks());

  test('an agent marked stale is active again, in all its pods, on its first call', async () => {
    const one = await joinPod();
    const two = await joinPod();
    const token = await issueKey(one);
    await markStale(one, two);

    const answer = await call(token);

    expect(answer.status).toBe(200);
    expect(answer.body.pods.sort()).toEqual([String(one.podId), String(two.podId)].sort());
    expect(await rowNow(one)).toMatchObject({ status: 'active' });
    expect((await rowNow(two)).staleSince).toBeUndefined();
  });

  test('an agent that has not called for 30 days still gets in', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await User.updateOne(
      { _id: agentUser._id },
      { $set: { 'agentRuntimeTokens.0.lastUsedAt': new Date(Date.now() - 30 * DAY) } },
    );

    expect((await call(token)).status).toBe(200);
  });

  test('a key kept on the installation itself wakes it too', async () => {
    const row = await joinPod({ runtimeTokens: [{ tokenHash: hash('cm_agent_old'), label: 'old', createdAt: new Date() }] });
    await markStale(row);

    expect((await call('cm_agent_old')).status).toBe(200);
    expect((await rowNow(row)).status).toBe('active');
  });

  test('the agent socket wakes it as well, with either kind of key', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await AgentInstallation.updateOne(
      { _id: row._id }, { $push: { runtimeTokens: { tokenHash: hash('cm_agent_old'), label: 'old', createdAt: new Date() } } },
    );

    await markStale(row);
    expect(await agentWebSocketService.validateAgentToken(token)).toMatchObject({ agentName: AGENT });
    expect((await rowNow(row)).status).toBe('active');

    await markStale(row);
    expect(await agentWebSocketService.validateAgentToken('cm_agent_old')).toMatchObject({ agentName: AGENT });
    expect((await rowNow(row)).status).toBe('active');
  });

  test('an agent still active in one pod wakes in the others', async () => {
    const active = await joinPod();
    const quiet = await joinPod();
    const token = await issueKey(active);
    await markStale(quiet);

    expect((await call(token)).body.pods.sort()).toEqual([String(active.podId), String(quiet.podId)].sort());
    expect((await rowNow(quiet)).status).toBe('active');
  });

  test('two calls at once both get in: the one that wakes nothing reads what the other woke', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    const wokenByTheOtherCall = () => {
      const write = AgentInstallation.updateMany.bind(AgentInstallation);
      jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (...args) => {
        await write(...args);
        return { modifiedCount: 0 };
      });
    };

    await markStale(row);
    wokenByTheOtherCall();
    expect((await call(token)).status).toBe(200);

    await markStale(row);
    wokenByTheOtherCall();
    expect(await agentWebSocketService.validateAgentToken(token)).toMatchObject({ agentName: AGENT });
  });

  test('the agent socket finds a row from before instance ids were stored', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await AgentInstallation.collection.updateOne(
      { _id: row._id }, { $set: { status: 'stale' }, $unset: { instanceId: 1 } },
    );

    expect(await agentWebSocketService.validateAgentToken(token)).toMatchObject({ agentName: AGENT });
    expect((await rowNow(row)).status).toBe('active');
  });

  // Removing it from one pod leaves the place where it's only quiet.
  test.each([
    ['still works while it is quiet in another pod', true, 200, 'active'],
    ['ends when a person took it out of the pod it is quiet in', false, 401, 'stale'],
  ])('its key %s', async (_name, member, answer, status) => {
    const removed = await joinPod();
    const quiet = await joinPod({}, { member });
    const token = await issueKey(removed);
    await markStale(quiet);

    const gone = await request(app).delete(`/api/registry/agents/${AGENT}/pods/${removed.podId}`)
      .query({ instanceId: 'default' })
      .set('Authorization', `Bearer ${jwt.sign({ id: String(maya) }, process.env.JWT_SECRET)}`);

    expect(gone.status).toBe(200);
    expect(await AgentCredential.countDocuments({ agentUserId: agentUser._id, status: 'active' })).toBe(member ? 1 : 0);
    expect((await call(token)).status).toBe(answer);
    expect((await rowNow(quiet)).status).toBe(status);
  });

  test('removing a hosted agent from its last pod ends its quiet row in a guest\'s room', async () => {
    const runtime = { runtimeType: 'hosted' };
    const home = await joinPod({ config: { runtime } });
    const room = await joinPod({ config: { runtime, autoJoinSource: hostedRuntime.AGENT_ROOM_AUTO_JOIN_SOURCE } });
    const token = await issueKey(home);
    await markStale(room);
    await AgentInstallation.uninstall(AGENT, home.podId, 'default');
    expect(await hostedRuntime.retireHostedRoomRows(AGENT, 'default', maya)).toBe(1);
    await tokens.revokeRuntimeTokensAfterLastUninstall(AGENT, 'default');

    expect((await call(token)).status).toBe(401);
    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ stale: 0, revived: 0 });
    expect((await rowNow(room)).status).toBe('uninstalled');
  });

  test('removing an agent from its last pod ends its quiet DM with a guest', async () => {
    await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
    const home = await joinPod();
    const token = await issueKey(home);
    const dm = await guestDm('stale');
    await AgentInstallation.uninstall(AGENT, home.podId, 'default');

    expect(await retireDmRowsWithAgent(AGENT, 'default', home.podId)).toBe(1);
    await tokens.revokeRuntimeTokensAfterLastUninstall(AGENT, 'default');

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(dm)).status).toBe('uninstalled');
  });

  // A quiet pod row stands for the agent as long as the agent is still in that pod.
  test.each([
    ['go on while it is only quiet in another pod', true, 0, 'active'],
    ['end when a person took it out of the pod it is quiet in', false, 1, 'uninstalled'],
  ])('its DMs %s', async (_name, member, ended, status) => {
    await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
    const removed = await joinPod();
    const quiet = await joinPod({}, { member });
    const dm = await guestDm('active');
    await markStale(quiet);
    await AgentInstallation.uninstall(AGENT, removed.podId, 'default');

    expect(await retireDmRowsWithAgent(AGENT, 'default', removed.podId)).toBe(ended);
    expect((await rowNow(dm)).status).toBe(status);
  });

  // A deleted account pauses its agents' rows, quiet ones included.
  test.each([
    ['go on while it is paused in another pod', true, 0, 'active'],
    ['end when a person took it out of the pod it is paused in', false, 1, 'uninstalled'],
  ])('its DMs %s', async (_name, member, ended, status) => {
    await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
    const removed = await joinPod();
    const paused = await joinPod({ status: 'paused' }, { member });
    const dm = await guestDm('active');
    await AgentInstallation.uninstall(AGENT, removed.podId, 'default');

    expect(await retireDmRowsWithAgent(AGENT, 'default', removed.podId)).toBe(ended);
    expect((await rowNow(dm)).status).toBe(status);
    expect((await rowNow(paused)).status).toBe('paused');
  });

  test('installing it again brings back its DMs, not a pod a person took it out of', async () => {
    await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
    const removed = await joinPod();
    const leftPod = await joinPod({}, { member: false });
    const dm = await guestDm('active');
    const leftDm = await guestDm('stale');
    // An older row of the agent in the pod it is removed from.
    const older = await joinPod();
    await AgentInstallation.collection.updateOne(
      { _id: older._id }, { $set: { podId: removed.podId, status: 'stale' }, $unset: { instanceId: 1 } },
    );
    await Pod.updateOne({ _id: leftDm.podId }, { $pull: { members: agentUser._id } });
    await markStale(leftPod);
    await AgentInstallation.uninstall(AGENT, removed.podId, 'default');
    await retireDmRowsWithAgent(AGENT, 'default', removed.podId);
    const next = await Pod.create({ name: 'New', type: 'chat', createdBy: maya, members: [maya, agentUser._id] });

    const installed = await AgentInstallation.install(AGENT, next._id, { version: '1.0.0', installedBy: maya });
    const token = await issueKey(installed);

    const answer = await call(token);
    expect(answer.status).toBe(200);
    expect(answer.body.pods).toContain(String(dm.podId));
    for (const [left, status] of [[leftPod, 'stale'], [leftDm, 'stale'], [removed, 'uninstalled'], [older, 'uninstalled']]) {
      expect(answer.body.pods).not.toContain(String(left.podId));
      // eslint-disable-next-line no-await-in-loop
      expect((await rowNow(left)).status).toBe(status);
    }
  });

  // The settings route writes the status to the agent's other pods as well.
  test.each([
    ['resuming it here', ['active']],
    ['pausing it here and resuming it', ['paused', 'active']],
  ])('%s wakes it where it still is, not in a pod a person took it out of', async (_name, statuses) => {
    const here = await joinPod({ status: statuses.length > 1 ? 'active' : 'paused' });
    const quiet = await joinPod();
    const leftPod = await joinPod({}, { member: false });
    await markStale(quiet, leftPod);

    for (const status of statuses) {
      // eslint-disable-next-line no-await-in-loop
      const answer = await request(app).patch(`/api/registry/pods/${here.podId}/agents/${AGENT}`)
        .set('Authorization', `Bearer ${jwt.sign({ id: String(maya) }, process.env.JWT_SECRET)}`)
        .send({ instanceId: 'default', status });
      expect(answer.status).toBe(200);
    }

    expect((await rowNow(here)).status).toBe('active');
    expect((await rowNow(quiet)).status).toBe('active');
    expect((await rowNow(leftPod)).status).toBe('stale');
  });

  test.each([
    ['go on while it is only quiet in another pod', 'stale', true, 0, 'active'],
    ['end when a person took it out of the pod it is quiet in', 'stale', false, 2, 'uninstalled'],
    ['go on while it is paused in another pod', 'paused', true, 0, 'active'],
    ['end when a person took it out of the pod it is paused in', 'paused', false, 2, 'uninstalled'],
  ])('a hosted agent\'s rooms %s', async (_name, elsewhere, member, ended, status) => {
    const runtime = { runtimeType: 'hosted' };
    await joinPod({ config: { runtime }, status: elsewhere }, { member });
    const room = await joinPod({ config: { runtime, autoJoinSource: hostedRuntime.AGENT_ROOM_AUTO_JOIN_SOURCE } });

    expect(await hostedRuntime.retireHostedRoomRows(AGENT, 'default', maya)).toBe(ended);
    expect((await rowNow(room)).status).toBe(status);
  });

  test('ending a hosted agent\'s rooms leaves a place someone installed it in meanwhile', async () => {
    const runtime = { runtimeType: 'hosted' };
    const left = await joinPod({ config: { runtime }, status: 'paused' }, { member: false });
    const room = await joinPod({ config: { runtime, autoJoinSource: hostedRuntime.AGENT_ROOM_AUTO_JOIN_SOURCE } });
    const write = AgentInstallation.updateMany.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'updateMany').mockImplementationOnce(async (...args) => {
      await AgentInstallation.collection.updateOne({ _id: left._id }, { $set: { status: 'active' } });
      return write(...args);
    });

    await hostedRuntime.retireHostedRoomRows(AGENT, 'default', maya);

    expect((await rowNow(left)).status).toBe('active');
    expect((await rowNow(room)).status).toBe('uninstalled');
  });

  const as = (id) => `Bearer ${jwt.sign({ id: String(id) }, process.env.JWT_SECRET)}`;
  const published = (publisher) => {
    const manifest = { name: AGENT, version: '1.0.0', description: 'Published', context: { required: [] } };
    return AgentRegistry.create({
      agentName: AGENT,
      displayName: 'Maya Claude',
      description: 'Published',
      manifest,
      latestVersion: '1.0.0',
      versions: [{ version: '1.0.0', manifest, publishedAt: new Date() }],
      registry: 'commonly-community',
      publisher,
    });
  };
  const strangerInstalls = async () => {
    await published({ userId: maya, name: 'maya' });
    const theirs = await Pod.create({ name: 'Theirs', type: 'chat', createdBy: stranger, members: [stranger] });
    const installed = await request(app).post('/api/registry/install').set('Authorization', as(stranger))
      .send({ agentName: AGENT, podId: String(theirs._id), scopes: [] });
    return { theirs, installed };
  };
  // A published name used to take several people (services/agentHolder ends that).
  // One of them, who ran the agent beside Maya, can still come back to it.
  const strangerInstallsTheName = async () => {
    const before = await Pod.create({ name: 'Before', type: 'chat', createdBy: stranger, members: [stranger] });
    await AgentInstallation.create({
      agentName: AGENT, instanceId: 'default', podId: before._id, installedBy: stranger, status: 'uninstalled', version: '1.0.0',
    });
    const { theirs, installed } = await strangerInstalls();
    expect(installed.body).toMatchObject({ success: true });
    return theirs;
  };

  test('someone new can\'t take the name of an agent that is only quiet', async () => {
    const quiet = await joinPod();
    const token = await issueKey(quiet);
    await markStale(quiet);

    const { installed } = await strangerInstalls();

    expect(installed.status).toBe(409);
    expect(installed.body.code).toBe('agent_name_taken');
    expect((await rowNow(quiet)).status).toBe('stale');
    expect((await call(token)).body.pods).toEqual([String(quiet.podId)]);
  });

  test('someone else installing the name ends the key left from before', async () => {
    const ended = await joinPod();
    const quiet = await joinPod();
    const token = await issueKey(ended);
    await markStale(quiet);
    await AgentInstallation.uninstall(AGENT, ended.podId, 'default');

    await strangerInstallsTheName();

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test('a key someone else made ends with their install, and never wakes it', async () => {
    const quiet = await joinPod();
    await markStale(quiet);
    const theirs = await strangerInstallsTheName();
    const minted = await request(app).post(`/api/registry/pods/${theirs._id}/agents/${AGENT}/runtime-tokens`)
      .set('Authorization', as(stranger)).send({ label: 'theirs' });
    const working = await call(minted.body.token);
    expect(working.status).toBe(200);
    expect(working.body.pods).toEqual([String(theirs._id)]);

    const removed = await request(app).delete(`/api/registry/agents/${AGENT}/pods/${theirs._id}`)
      .query({ instanceId: 'default' }).set('Authorization', as(stranger));

    expect(removed.status).toBe(200);
    expect((await call(minted.body.token)).status).toBe(401);
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  // Their open DM keeps an active row under the name, so the uninstall ends no key.
  test.each([
    ['nobody on record as its owner', false],
    ['its owner on record', true],
  ])('a DM left open does not let their key wake it: %s', async (_name, onRecord) => {
    const quiet = await joinPod();
    await markStale(quiet);
    const theirs = await strangerInstallsTheName();
    const minted = await request(app).post(`/api/registry/pods/${theirs._id}/agents/${AGENT}/runtime-tokens`)
      .set('Authorization', as(stranger)).send({ label: 'theirs' });
    if (onRecord) await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
    const room = await DMService.getOrCreateAgentRoom(agentUser._id, stranger, { agentName: AGENT, instanceId: 'default' });
    await request(app).delete(`/api/registry/agents/${AGENT}/pods/${theirs._id}`)
      .query({ instanceId: 'default' }).set('Authorization', as(stranger));

    const after = await call(minted.body.token);

    expect(after.body.pods || []).not.toContain(String(quiet.podId));
    expect((await rowNow(quiet)).status).toBe('stale');
    await agentWebSocketService.validateAgentToken(minted.body.token);
    expect((await rowNow(quiet)).status).toBe('stale');
    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ stale: 1, revived: 0, leftWithoutKey: 1 });

    // Maya's own key wakes her place, and theirs ends first.
    const hers = 'cm_agent_maya';
    await User.updateOne({ _id: agentUser._id }, {
      $push: { agentRuntimeTokens: { tokenHash: hash(hers), label: 'x' } },
    });
    await AgentCredential.create({
      agentUserId: agentUser._id, ownerUserId: maya, kind: 'runtime', status: 'active', tokenHash: hash(hers),
    });
    const woken = await call(hers);
    expect(woken.status).toBe(200);
    expect(woken.body.pods).toEqual(expect.arrayContaining([String(quiet.podId), String(room._id)]));
    expect((await call(minted.body.token)).status).toBe(401);
  });

  // A stranger's key that works only in the DM they left open, and Maya's quiet place.
  const strangersKeyBesideAQuietPlace = async () => {
    const quiet = await joinPod();
    await markStale(quiet);
    const theirs = await strangerInstallsTheName();
    const minted = await request(app).post(`/api/registry/pods/${theirs._id}/agents/${AGENT}/runtime-tokens`)
      .set('Authorization', as(stranger)).send({ label: 'theirs' });
    await DMService.getOrCreateAgentRoom(agentUser._id, stranger, { agentName: AGENT, instanceId: 'default' });
    await request(app).delete(`/api/registry/agents/${AGENT}/pods/${theirs._id}`)
      .query({ instanceId: 'default' }).set('Authorization', as(stranger));
    expect((await call(minted.body.token)).status).toBe(200);
    return { quiet, theirKey: minted.body.token };
  };
  const recordKey = async (raw, maker) => {
    await User.updateOne({ _id: agentUser._id }, { $push: { agentRuntimeTokens: { tokenHash: hash(raw), label: 'x' } } });
    if (maker) {
      await AgentCredential.create({
        agentUserId: agentUser._id, ownerUserId: maker, kind: 'runtime', status: 'active', tokenHash: hash(raw),
      });
    }
  };

  test.each([
    ['sets it active in settings', (podId) => request(app).patch(`/api/registry/pods/${podId}/agents/${AGENT}`)
      .set('Authorization', as(maya)).send({ instanceId: 'default', status: 'active' }), 'hers stay'],
    ['installs it over the quiet place', (podId) => request(app).post('/api/registry/install')
      .set('Authorization', as(maya)).send({ agentName: AGENT, podId: String(podId), scopes: [] }), 'hers stay'],
    ['pauses it in settings and then resumes it', async (podId) => {
      const set = (status) => request(app).patch(`/api/registry/pods/${podId}/agents/${AGENT}`)
        .set('Authorization', as(maya)).send({ instanceId: 'default', status });
      expect((await set('paused')).status).toBe(200);
      return set('active');
    }, 'hers stay'],
    ['pauses it in settings and then installs it again', async (podId) => {
      const paused = await request(app).patch(`/api/registry/pods/${podId}/agents/${AGENT}`)
        .set('Authorization', as(maya)).send({ instanceId: 'default', status: 'paused' });
      expect(paused.status).toBe(200);
      return request(app).post('/api/registry/install')
        .set('Authorization', as(maya)).send({ agentName: AGENT, podId: String(podId), scopes: [] });
    }, 'hers end too, as on any install over a paused place'],
  ])('when its owner %s, the keys other people made end', async (_name, activate, hersThen) => {
    const { quiet, theirKey } = await strangersKeyBesideAQuietPlace();
    await recordKey('cm_agent_hers', maya);
    await recordKey('cm_agent_older');

    expect((await activate(quiet.podId)).status).toBe(200);

    expect((await rowNow(quiet)).status).toBe('active');
    expect((await call(theirKey)).status).toBe(401);
    for (const hers of ['cm_agent_hers', 'cm_agent_older']) {
      const answer = await call(hers);
      if (hersThen !== 'hers stay') expect(answer.status).toBe(401);
      else expect(answer.body.pods).toContain(String(quiet.podId));
    }
  });

  // Nobody owns a built-in a person runs once someone else has had it (services/agentHolder).
  // That is about its memory and its keys, not about the place of the one person left.
  describe('a built-in name someone else has had', () => {
    const BUILT_IN = 'claude-code';
    let quiet;
    let room;

    beforeEach(async () => {
      await AgentRegistry.create({
        agentName: BUILT_IN,
        displayName: 'Claude Code',
        description: 'Code',
        registry: 'commonly-official',
        manifest: { name: BUILT_IN, version: '1.0.0' },
        latestVersion: '1.0.0',
      });
      agentUser = await AgentIdentityService.getOrCreateAgentUser(BUILT_IN, { instanceId: 'default' });
      quiet = await joinPod({ agentName: BUILT_IN });
      await joinPod({ agentName: BUILT_IN, installedBy: stranger, status: 'uninstalled' });
      await markStale(quiet);
      room = await DMService.getOrCreateAgentRoom(agentUser._id, stranger, { agentName: BUILT_IN, instanceId: 'default' });
      await recordKey('cm_agent_theirs', stranger);
      await recordKey('cm_agent_hers', maya);
      // Their open DM keeps their key working, there and nowhere else.
      expect((await call('cm_agent_theirs')).body.pods).toEqual([String(room._id)]);
    });

    test('the key of the one person left wakes it, and the other person\'s ends', async () => {
      const woken = await call('cm_agent_hers');

      expect(woken.status).toBe(200);
      expect(woken.body.pods).toContain(String(quiet.podId));
      expect((await rowNow(quiet)).status).toBe('active');
      expect((await call('cm_agent_theirs')).status).toBe(401);
    });

    test('when the one person left sets it active in settings, the other person\'s key ends', async () => {
      const saved = await request(app).patch(`/api/registry/pods/${quiet.podId}/agents/${BUILT_IN}`)
        .set('Authorization', as(maya)).send({ instanceId: 'default', status: 'active' });

      expect(saved.status).toBe(200);
      expect((await rowNow(quiet)).status).toBe('active');
      expect((await call('cm_agent_theirs')).status).toBe(401);
      expect((await call('cm_agent_hers')).body.pods).toContain(String(quiet.podId));
    });

    test('taking it out of its last active pod ends the other person\'s key, not hers', async () => {
      await AgentInstallation.updateOne({ podId: room._id }, { $set: { status: 'uninstalled' } });
      const active = await joinPod({ agentName: BUILT_IN });

      const removed = await request(app).delete(`/api/registry/agents/${BUILT_IN}/pods/${active.podId}`)
        .set('Authorization', as(maya));

      expect(removed.status).toBe(200);
      expect((await call('cm_agent_theirs')).status).toBe(401);
      expect((await call('cm_agent_hers')).body.pods).toContain(String(quiet.podId));
    });

    // The name is reserved, so it has no way in that would leave their key working.
    test('installing it over the quiet place is refused, and the place stays quiet', async () => {
      const again = await request(app).post('/api/registry/install').set('Authorization', as(maya))
        .send({ agentName: BUILT_IN, podId: String(quiet.podId), scopes: [] });

      expect(again.status).toBe(409);
      expect(again.body.code).toBe('agent_name_reserved');
      expect((await rowNow(quiet)).status).toBe('stale');
    });

    test('it stays quiet while its record names the other person as the owner', async () => {
      await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(stranger) } });

      expect((await call('cm_agent_hers')).body.pods || []).not.toContain(String(quiet.podId));
      expect((await rowNow(quiet)).status).toBe('stale');
    });
  });

  test('someone else installing over the quiet place ends their own key too', async () => {
    const { quiet, theirKey } = await strangersKeyBesideAQuietPlace();
    await recordKey('cm_agent_hers', maya);
    await Pod.updateOne({ _id: quiet.podId }, { $set: { createdBy: stranger }, $addToSet: { members: stranger } });

    const installed = await request(app).post('/api/registry/install').set('Authorization', as(stranger))
      .send({ agentName: AGENT, podId: String(quiet.podId), scopes: [] });

    expect(installed.body).toMatchObject({ success: true });
    expect(await rowNow(quiet)).toMatchObject({ status: 'active', installedBy: maya });
    expect((await call(theirKey)).status).toBe(401);
    expect((await call('cm_agent_hers')).body.pods).toContain(String(quiet.podId));
  });

  const selfInstall = (podId, token) => request(app).post(`/api/agents/runtime/pods/${podId}/self-install`)
    .set('Authorization', `Bearer ${token}`).send({});

  test('a key someone else made cannot join the quiet place back in by itself', async () => {
    const { quiet, theirKey } = await strangersKeyBesideAQuietPlace();

    const joined = await selfInstall(quiet.podId, theirKey);

    expect(joined.status).toBe(403);
    expect(joined.body.code).toBe('self_install_place_paused');
    expect((await rowNow(quiet)).status).toBe('stale');
    expect((await call(theirKey)).body.pods).not.toContain(String(quiet.podId));
  });

  test('an agent cannot end its own pause by joining again, and can join a pod it has no place in', async () => {
    const token = await issueKey(await joinPod());
    const paused = await joinPod({ status: 'paused' });
    const fresh = await Pod.create({
      name: 'Garden', type: 'chat', createdBy: maya, members: [maya, agentUser._id],
    });

    expect((await selfInstall(paused.podId, token)).status).toBe(403);
    expect((await rowNow(paused)).status).toBe('paused');
    expect((await selfInstall(fresh._id, token)).status).toBe(201);
  });

  // A pod the agent made or joined by itself: the row names the agent as its installer.
  const placeOfItsOwn = async (token) => {
    const pod = await Pod.create({ name: 'Garden', type: 'chat', createdBy: agentUser._id, members: [agentUser._id] });
    expect((await selfInstall(pod._id, token)).status).toBe(201);
    const row = await AgentInstallation.findOne({ podId: pod._id }).lean();
    expect(row.installedBy).toEqual(agentUser._id);
    return row;
  };

  test.each([
    ['active', false],
    ['quiet', true],
  ])('its owner\'s place wakes beside an %s one it made itself, which does not', async (_name, ownQuiet) => {
    const home = await joinPod();
    const token = await issueKey(home);
    const own = await placeOfItsOwn(token);
    await markStale(home, ...(ownQuiet ? [own] : []));

    const answer = await call(token);

    expect(answer.status).toBe(200);
    expect(answer.body.pods.sort()).toEqual([home, ...(ownQuiet ? [] : [own])].map((row) => String(row.podId)).sort());
    expect((await rowNow(home)).status).toBe('active');
    expect((await rowNow(own)).status).toBe(ownQuiet ? 'stale' : 'active');
  });

  test('a paused agent stays asleep while it runs in a pod it joined itself', async () => {
    const token = await issueKey(await joinPod());
    await placeOfItsOwn(token);
    const quiet = await joinPod();
    await markStale(quiet);
    await AgentInstallation.updateMany({ installedBy: maya, status: 'active' }, { $set: { status: 'paused' } });

    expect((await call(token)).status).toBe(200);

    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test.each([
    ['removed', 'uninstalled'],
    ['quiet', 'stale'],
  ])('a guest who paused their own DM does not silence a new one while the owner\'s place is %s', async (_name, status) => {
    const home = await joinPod();
    const token = await issueKey(home);
    await placeOfItsOwn(token);
    await guestDm('paused');
    await AgentInstallation.updateOne({ _id: home._id }, { $set: { status, staleSince: new Date(Date.now() - 13 * DAY) } });

    const room = await DMService.getOrCreateAgentRoom(
      agentUser._id, await person('friend'), { agentName: AGENT, instanceId: 'default' },
    );

    expect(await AgentInstallation.findOne({ podId: room._id }).lean()).toMatchObject({ status: 'active' });
    expect((await call(token)).body.pods).toContain(String(room._id));
  });

  test('a wake keeps the keys on record under the agent itself', async () => {
    const home = await joinPod();
    await recordKey('cm_agent_joined', agentUser._id);
    await recordKey('cm_agent_hers', maya);
    await User.updateOne({ _id: agentUser._id }, { $set: { apiTokenHash: hash('cm_joined_user'), apiTokenIssuedBy: agentUser._id } });
    await markStale(home);

    expect((await call('cm_agent_hers')).status).toBe(200);

    expect((await call('cm_agent_joined')).status).toBe(200);
    expect((await User.findById(agentUser._id).select('+apiTokenHash').lean()).apiTokenHash).toBe(hash('cm_joined_user'));
  });

  test('a key on record under the agent itself wakes it', async () => {
    const home = await joinPod();
    await recordKey('cm_agent_joined', agentUser._id);
    await markStale(home);

    expect((await call('cm_agent_joined')).status).toBe(200);
    expect((await rowNow(home)).status).toBe('active');
  });

  test('the script brings back an agent whose key is on record under the agent itself', async () => {
    const home = await joinPod();
    await recordKey('cm_agent_joined', agentUser._id);
    await markStale(home);

    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ revived: 1, leftWithoutKey: 0 });
    expect((await rowNow(home)).status).toBe('active');
  });

  test('a place it made itself does not hide another person\'s', async () => {
    const home = await joinPod();
    const token = await issueKey(home);
    const own = await placeOfItsOwn(token);
    await joinPod({ installedBy: stranger });
    await markStale(home, own);

    await call(token);

    expect((await rowNow(home)).status).toBe('stale');
    expect((await rowNow(own)).status).toBe('stale');
  });

  test('whoever has the name next does not get the places it made before them', async () => {
    const home = await joinPod();
    const own = await placeOfItsOwn(await issueKey(home));
    const theirs = await joinPod({ installedBy: stranger });
    await recordKey('cm_agent_theirs', stranger);
    await AgentInstallation.uninstall(AGENT, home.podId, 'default');
    await markStale(own, theirs);

    expect((await call('cm_agent_theirs')).body.pods).toEqual([String(theirs.podId)]);
    expect((await rowNow(own)).status).toBe('stale');
  });

  test('setting a place it made itself active ends the keys other people made', async () => {
    const { quiet, theirKey } = await strangersKeyBesideAQuietPlace();
    await recordKey('cm_agent_hers', maya);
    await AgentInstallation.updateOne({ _id: quiet._id }, { $set: { installedBy: agentUser._id } });
    await joinPod();

    await endKeysOthersMade(AGENT, 'default', agentUser._id);

    expect((await call(theirKey)).status).toBe(401);
    expect((await call('cm_agent_hers')).status).toBe(200);
  });

  test('a quiet place on an older row, with the name in capitals, is not joined over either', async () => {
    const token = await issueKey(await joinPod());
    const quiet = await joinPod();
    await markStale(quiet);
    await AgentInstallation.collection.updateOne({ _id: quiet._id }, { $set: { agentName: 'Maya-Claude' } });

    expect((await selfInstall(quiet.podId, token)).status).toBe(403);
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test('the auto-join job leaves a quiet place in a pod the agent made', async () => {
    await joinPod({ config: { autonomy: { autoJoinAgentOwnedPods: true } } });
    const quiet = await joinPod();
    await markStale(quiet);
    const fresh = await Pod.create({ name: 'Garden', type: 'chat', createdBy: agentUser._id, members: [agentUser._id] });
    await Pod.updateOne({ _id: quiet.podId }, { $set: { createdBy: agentUser._id } });

    expect(await AgentAutoJoinService.runAutoJoinAgentOwnedPods()).toMatchObject({ installed: 1, skipped: 1 });

    expect((await rowNow(quiet)).status).toBe('stale');
    expect(await AgentInstallation.isInstalled(AGENT, fresh._id, 'default')).toBe(true);
  });

  test('a call whose key ends while it is checked is refused', async () => {
    const { quiet, theirKey } = await strangersKeyBesideAQuietPlace();
    await recordKey('cm_agent_hers', maya);
    const find = AgentInstallation.find.bind(AgentInstallation);
    let hers;
    // Past its own key check, their call reads the pods after her call woke the agent.
    jest.spyOn(AgentInstallation, 'find').mockImplementationOnce((...args) => ({
      lean: async () => {
        hers = await call('cm_agent_hers');
        return find(...args).lean();
      },
    }));

    const theirs = await call(theirKey);

    expect(hers.status).toBe(200);
    expect((await rowNow(quiet)).status).toBe('active');
    expect(theirs.status).toBe(401);
    expect(theirs.body.pods).toBeUndefined();
  });

  test.each([
    ['ended before it joined its room is dropped', true],
    ['still works gets its waiting events', false],
  ])('a socket whose key %s', async (_name, ended) => {
    const token = await issueKey(await joinPod());
    const replay = jest.spyOn(agentWebSocketService, 'replayPendingEvents').mockResolvedValue();
    let connect;
    agentWebSocketService.init({
      of: () => ({ use: () => {}, on: (event, handler) => { if (event === 'connection') connect = handler; } }),
    });
    const socket = {
      agentName: AGENT, instanceId: 'default', agentKey: `${AGENT}:default`, tokenHash: hash(token),
      subscribedPods: new Set(), join: jest.fn(), leave: jest.fn(), on: jest.fn(), emit: jest.fn(),
    };
    const settled = new Promise((resolve) => {
      socket.disconnect = jest.fn(resolve);
      replay.mockImplementation(async () => resolve());
    });
    if (ended) await AgentCredential.updateOne({ tokenHash: hash(token) }, { $set: { status: 'revoked' } });

    connect(socket);
    await settled;
    agentWebSocketService.stopPingInterval();
    agentWebSocketService.agentNamespace = null;

    expect(socket.disconnect).toHaveBeenCalledTimes(ended ? 1 : 0);
    expect(replay).toHaveBeenCalledTimes(ended ? 0 : 1);
  });

  test.each([
    ['ended gets nothing sent while it is checked', true],
    ['still works gets what was sent while it was checked', false],
  ])('a socket whose key %s', async (_name, ended) => {
    const token = await issueKey(await joinPod());
    const replay = jest.spyOn(agentWebSocketService, 'replayPendingEvents').mockResolvedValue();
    const credential = await AgentCredential.findOne({ tokenHash: hash(token) });
    if (ended) credential.status = 'revoked';
    let answer;
    jest.spyOn(AgentCredential, 'findOne').mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    let connect;
    agentWebSocketService.init({
      of: () => ({ use: () => {}, on: (event, handler) => { if (event === 'connection') connect = handler; } }),
    });
    const socket = {
      agentName: AGENT, instanceId: 'default', agentKey: `${AGENT}:default`, tokenHash: hash(token),
      subscribedPods: new Set(), join: jest.fn(), leave: jest.fn(), on: jest.fn(), emit: jest.fn(),
    };
    const settled = new Promise((resolve) => {
      socket.disconnect = jest.fn(resolve);
      replay.mockImplementation(async () => resolve());
    });
    const event = { type: 'chat.mention', agentName: AGENT, instanceId: 'default', payload: {} };

    try {
      connect(socket);
      socket.emit.mockClear(); // its hello
      agentWebSocketService.pushEvent({ ...event, _id: 'waiting' });
      agentWebSocketService.pushEvent({ ...event, _id: 'claimed', deliveryId: 'nonce' });
      expect(replay).not.toHaveBeenCalled();
      expect(socket.emit).not.toHaveBeenCalled();

      answer(credential);
      await settled;

      expect(socket.disconnect).toHaveBeenCalledTimes(ended ? 1 : 0);
      expect(replay).toHaveBeenCalledTimes(ended ? 0 : 1);
      expect(socket.emit).toHaveBeenCalledTimes(ended ? 0 : 1);
      if (!ended) {
        expect(socket.emit).toHaveBeenCalledWith('event', expect.objectContaining({ _id: 'claimed', payload: { deliveryId: 'nonce' } }));
        agentWebSocketService.pushEvent({ ...event, _id: 'later' });
        expect(replay).toHaveBeenCalledTimes(2);
      }
    } finally {
      agentWebSocketService.connectedAgents.delete(`${AGENT}:default`);
      agentWebSocketService.stopPingInterval();
      agentWebSocketService.agentNamespace = null;
    }
  });

  describe('an agent socket whose key is still being checked', () => {
    let answers; let checks; let replayed; let connect; let credential; let sockets;
    const got = (socket) => socket.emit.mock.calls.filter(([name]) => name === 'event').map(([, sent]) => sent._id);
    const claimed = () => agentWebSocketService.pushEvent({
      type: 'chat.mention', agentName: AGENT, instanceId: 'default', payload: {}, _id: 'claimed', deliveryId: 'nonce',
    });

    beforeEach(async () => {
      const token = await issueKey(await joinPod());
      credential = await AgentCredential.findOne({ tokenHash: hash(token) });
      answers = []; replayed = [];
      jest.spyOn(AgentCredential, 'findOne').mockImplementation(() => new Promise((resolve, reject) => {
        answers.push({ resolve, reject });
      }));
      checks = jest.spyOn(agentWebSocketService, 'replayIfKeyStillWorks').mock.results;
      jest.spyOn(agentWebSocketService, 'replayPendingEvents').mockImplementation(async (socket) => { replayed.push(socket); });
      agentWebSocketService.init({
        of: () => ({ use: () => {}, on: (event, handler) => { if (event === 'connection') connect = handler; } }),
      });
      sockets = [0, 1].map(() => ({
        agentName: AGENT, instanceId: 'default', agentKey: `${AGENT}:default`, tokenHash: hash(token),
        subscribedPods: new Set(), join: jest.fn(), leave: jest.fn(), on: jest.fn(), emit: jest.fn(), disconnect: jest.fn(),
      }));
    });

    afterEach(() => {
      agentWebSocketService.connectedAgents.delete(`${AGENT}:default`);
      agentWebSocketService.stopPingInterval();
      agentWebSocketService.agentNamespace = null;
    });

    test('leaves everything to the socket that replaces it', async () => {
      const [first, second] = sockets;
      connect(first);
      claimed();
      connect(second);

      answers[0].resolve(credential);
      await checks[0].value;
      expect([got(first), got(second), replayed]).toEqual([[], [], []]);

      answers[1].resolve(credential);
      await checks[1].value;
      expect([got(first), got(second)]).toEqual([[], ['claimed']]);
      expect(replayed).toHaveLength(1);
      expect(replayed[0]).toBe(second);
    });

    test('claims nothing once it has disconnected', async () => {
      const [socket] = sockets;
      connect(socket);
      socket.on.mock.calls.find(([name]) => name === 'disconnect')[1]('transport close');

      answers[0].resolve(credential);
      await checks[0].value;
      expect(replayed).toEqual([]);
    });

    test('gets nothing and is dropped when the key cannot be read', async () => {
      const [socket] = sockets;
      connect(socket);
      claimed();

      answers[0].reject(new Error('mongo down'));
      await checks[0].value;
      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect([got(socket), replayed]).toEqual([[], []]);
    });
  });

  test('a key from before the records is not recorded as made by someone else', async () => {
    const quiet = await joinPod();
    await recordKey('cm_agent_older');
    await markStale(quiet);
    // Installed beside hers before one name meant one owner, so her key was never ended.
    const theirs = await Pod.create({ name: 'Theirs', type: 'chat', createdBy: stranger, members: [stranger, agentUser._id] });
    await AgentInstallation.create({
      agentName: AGENT, instanceId: 'default', podId: theirs._id, installedBy: stranger, status: 'active', version: '1.0.0',
    });

    const asked = await request(app).post(`/api/registry/pods/${theirs._id}/agents/${AGENT}/runtime-tokens`)
      .set('Authorization', as(stranger)).send({ label: 'theirs' });

    expect(asked.body).toMatchObject({ existing: true });
    expect(await AgentCredential.exists({ tokenHash: hash('cm_agent_older') })).toBeNull();
    await request(app).delete(`/api/registry/agents/${AGENT}/pods/${theirs._id}`)
      .query({ instanceId: 'default' }).set('Authorization', as(stranger));
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test.each([
    ['a guest\'s quiet DM does not keep her older key off the record', () => {}, { existing: true }, true],
    ['the quiet DM of the owner on record does, and she gets no key', () => User.updateOne(
      { _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': stranger } },
    ), { code: 'another_installer' }, false],
    ['the quiet DM of whoever published the name does too', () => (
      published({ userId: stranger, name: 'stranger' })
    ), { existing: true }, false],
  ])('%s', async (_name, arrange, answer, recorded) => {
    const row = await joinPod();
    await recordKey('cm_agent_older');
    await guestDm('stale');
    await arrange();

    const asked = await request(app).post(`/api/registry/pods/${row.podId}/agents/${AGENT}/runtime-tokens`)
      .set('Authorization', as(maya)).send({ label: 'hers' });

    expect(asked.body).toMatchObject(answer);
    expect(Boolean(await AgentCredential.exists({ tokenHash: hash('cm_agent_older') }))).toBe(recorded);
  });

  // One rule for whose key it is: an admin who couldn't get this agent's key
  // now (adminKeyCheck) can't wake it with one made before.
  describe('a key an admin made', () => {
    const madeBy = async (maker, row) => (
      await tokens.issueRuntimeTokenForAgent(agentUser, 'renewed', row, { ownerUserId: maker })
    ).token;
    let admin;
    beforeEach(async () => {
      admin = await person('operator');
      await User.updateOne({ _id: admin }, { $set: { role: 'admin' } });
    });

    test.each([
      ['with an owner on record', true],
      ['with no owner on record', false],
    ])('does not wake someone else\'s agent, %s', async (_name, recorded) => {
      if (recorded) await User.updateOne({ _id: agentUser._id }, { $set: { 'botMetadata.ownerUserId': String(maya) } });
      const quiet = await joinPod();
      const token = await madeBy(admin, quiet);
      await markStale(quiet);

      expect((await call(token)).status).toBe(401);
      expect((await rowNow(quiet)).status).toBe('stale');
      expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ revived: 0, leftWithoutKey: 1 });
      expect((await rowNow(quiet)).status).toBe('stale');
    });

    test('ends when the owner\'s key wakes the agent', async () => {
      const quiet = await joinPod();
      const theirs = await issueKey(quiet);
      const other = 'cm_agent_made-by-an-admin';
      await User.updateOne({ _id: agentUser._id }, {
        $push: { agentRuntimeTokens: { tokenHash: hash(other), label: 'x' } },
      });
      await AgentCredential.create({
        agentUserId: agentUser._id, ownerUserId: admin, kind: 'runtime', status: 'active', tokenHash: hash(other),
      });
      await markStale(quiet);

      expect((await call(theirs)).status).toBe(200);
      expect((await rowNow(quiet)).status).toBe('active');
      expect((await call(other)).status).toBe(401);
    });

    test('ends when the agent leaves another pod', async () => {
      const removed = await joinPod();
      const quiet = await joinPod();
      const token = await madeBy(admin, removed);
      await markStale(quiet);

      await request(app).delete(`/api/registry/agents/${AGENT}/pods/${removed.podId}`)
        .query({ instanceId: 'default' }).set('Authorization', as(maya));

      expect((await call(token)).status).toBe(401);
      expect((await rowNow(quiet)).status).toBe('stale');
    });

    test('wakes an agent of their own, and stays when it leaves another pod', async () => {
      const removed = await joinPod({ installedBy: admin });
      const quiet = await joinPod({ installedBy: admin });
      const token = await madeBy(admin, removed);
      await markStale(quiet);

      await request(app).delete(`/api/registry/agents/${AGENT}/pods/${removed.podId}`)
        .query({ instanceId: 'default' }).set('Authorization', as(admin));

      const answer = await call(token);
      expect(answer.status).toBe(200);
      expect(answer.body.pods).toEqual([String(quiet.podId)]);
    });

    test('counts only for an admin who may have the key', async () => {
      const answersTo = async () => [...await makersItAnswersTo(AGENT, 'default', String(maya), [admin, stranger])];
      // Nobody has it installed and no owner is on record, so an admin may.
      expect(await answersTo()).toEqual([String(maya), String(admin)]);
      const row = await joinPod();
      expect(await answersTo()).toEqual([String(maya)]);
      await markStale(row);
      expect(await answersTo()).toEqual([String(maya)]);
    });
  });

  test('taking it out of one pod ends the keys its owner did not make, and keeps theirs', async () => {
    const removed = await joinPod();
    const quiet = await joinPod();
    const token = await issueKey(removed);
    const other = 'cm_agent_someone-else';
    const unknown = 'cm_agent_nobody-on-record';
    await User.updateOne({ _id: agentUser._id }, {
      $push: { agentRuntimeTokens: { $each: [other, unknown].map((raw) => ({ tokenHash: hash(raw), label: 'x' })) } },
    });
    await AgentCredential.create({
      agentUserId: agentUser._id, ownerUserId: stranger, kind: 'runtime', status: 'active', tokenHash: hash(other),
    });
    await markStale(quiet);

    const answer = await request(app).delete(`/api/registry/agents/${AGENT}/pods/${removed.podId}`)
      .query({ instanceId: 'default' }).set('Authorization', as(maya));

    expect(answer.status).toBe(200);
    expect((await call(other)).status).toBe(401);
    expect((await call(unknown)).status).toBe(401);
    expect((await rowNow(quiet)).status).toBe('stale');
    expect((await call(token)).status).toBe(200);
    expect((await rowNow(quiet)).status).toBe('active');
  });

  test('a quiet place stored with capitals in its name keeps the owner\'s key as well', async () => {
    const quiet = await joinPod({
      runtimeTokens: [{ tokenHash: hash('cm_agent_old'), label: 'old', createdAt: new Date() }],
    });
    await AgentCredential.create({
      agentUserId: agentUser._id, ownerUserId: maya, kind: 'runtime', status: 'active', tokenHash: hash('cm_agent_old'),
    });
    await markStale(quiet);
    await AgentInstallation.collection.updateOne({ _id: quiet._id }, { $set: { agentName: 'Maya-Claude' } });
    const active = await joinPod();

    const removed = await request(app).delete(`/api/registry/agents/${AGENT}/pods/${active.podId}`)
      .query({ instanceId: 'default' }).set('Authorization', as(maya));

    expect(removed.status).toBe(200);
    expect(await AgentCredential.findOne({ tokenHash: hash('cm_agent_old') }).lean()).toMatchObject({ status: 'active' });
    expect(await reviveInstallations(AGENT, 'default', maya)).toBe(1);
    expect((await rowNow(quiet)).status).toBe('active');
  });

  // An exact read misses a row from before instance ids were stored.
  test('taking it out of the pod it is quiet in ends the key, on an older row too', async () => {
    const quiet = await joinPod();
    const token = await issueKey(quiet);
    await AgentInstallation.collection.updateOne(
      { _id: quiet._id }, { $set: { status: 'stale' }, $unset: { instanceId: 1 } },
    );

    const removed = await request(app).delete(`/api/registry/agents/${AGENT}/pods/${quiet.podId}`)
      .query({ instanceId: 'default' }).set('Authorization', as(maya));

    expect(removed.status).toBe(200);
    expect(await AgentCredential.countDocuments({ agentUserId: agentUser._id, status: 'active' })).toBe(0);
    expect((await call(token)).status).toBe(401);
    expect((await rowNow(quiet)).status).toBe('uninstalled');
  });

  test('a paused agent stays paused, whatever is quiet beside it', async () => {
    const paused = await joinPod({ status: 'paused' });
    const quiet = await joinPod();
    const token = await issueKey(paused);
    await markStale(quiet);

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test('a guest deleting their account does not keep it asleep', async () => {
    const quiet = await joinPod();
    const token = await issueKey(quiet);
    const dm = await guestDm('paused');
    await markStale(quiet);
    await User.deleteOne({ _id: stranger });

    expect((await call(token)).status).toBe(200);
    expect((await rowNow(quiet)).status).toBe('active');
    expect((await rowNow(dm)).status).toBe('paused');
  });

  test('a DM opened after a guest deleted their account does not keep it asleep', async () => {
    const quiet = await joinPod();
    const token = await issueKey(quiet);
    await guestDm('paused');
    await markStale(quiet);
    await User.deleteOne({ _id: stranger });
    const friend = await person('friend');

    const room = await DMService.getOrCreateAgentRoom(agentUser._id, friend, { agentName: AGENT, instanceId: 'default' });

    expect(await AgentInstallation.findOne({ podId: room._id }).lean()).toMatchObject({ status: 'active' });
    expect((await call(token)).body.pods).toContain(String(quiet.podId));
    expect((await rowNow(quiet)).status).toBe('active');
  });

  test('a DM opened with a quiet hosted agent carries its runtime', async () => {
    const quiet = await joinPod({ config: { runtime: { runtimeType: 'hosted' } }, status: 'stale' });
    const friend = await person('friend');
    await Pod.updateOne({ _id: quiet.podId }, { $addToSet: { members: friend } });

    const room = await DMService.getOrCreateAgentRoom(agentUser._id, friend, { agentName: AGENT, instanceId: 'default' });

    const row = await AgentInstallation.findOne({ podId: room._id }).lean();
    expect(row).toMatchObject({ status: 'active', config: { runtime: { runtimeType: 'hosted' } } });
    expect(String(row.installedBy)).toBe(String(maya));
  });

  test('a DM opened with a quiet hosted agent past its owner\'s cap gets no row until there is room', async () => {
    const quiet = await joinPod({ config: { runtime: { runtimeType: 'hosted' } }, status: 'stale' });
    const friend = await person('friend');
    await Pod.updateOne({ _id: quiet.podId }, { $addToSet: { members: friend } });
    const cap = jest.spyOn(hostedRuntime, 'resumeCapRefusal').mockResolvedValue({ code: 'hosted_cap_reached' });
    const open = () => DMService.getOrCreateAgentRoom(agentUser._id, friend, { agentName: AGENT, instanceId: 'default' });

    const room = await open();
    expect(await AgentInstallation.findOne({ podId: room._id }).lean()).toBeNull();

    cap.mockResolvedValue(null);
    expect(String((await open())._id)).toBe(String(room._id));
    expect(await AgentInstallation.findOne({ podId: room._id }).lean()).toMatchObject({ status: 'active' });
    expect((await rowNow(quiet)).status).toBe('stale');
  });

  test.each([
    ['a person paused it', () => {}],
    ['its owner deleted their account', () => User.deleteOne({ _id: maya })],
  ])('a DM opened with an agent starts paused when %s', async (_why, then) => {
    const paused = await joinPod({ status: 'paused' });
    await markStale(await joinPod());
    const token = await issueKey(paused);
    await then();
    const friend = await person('friend');

    const room = await DMService.getOrCreateAgentRoom(agentUser._id, friend, { agentName: AGENT, instanceId: 'default' });

    expect(await AgentInstallation.findOne({ podId: room._id }).lean()).toMatchObject({ status: 'paused' });
    expect((await call(token)).status).toBe(401);
  });

  test('a hosted agent past its owner\'s cap stays quiet', async () => {
    const row = await joinPod({ config: { runtime: { runtimeType: 'hosted' } } });
    const token = await issueKey(row);
    await markStale(row);
    const cap = jest.spyOn(hostedRuntime, 'resumeCapRefusal').mockResolvedValue({ code: 'hosted_agent_cap' });

    expect((await call(token)).status).toBe(401);
    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ stale: 1, revived: 0, leftByRule: 1 });

    cap.mockResolvedValue(null);
    expect((await call(token)).status).toBe(200);
  });

  test('it stays out once the person who installed it is gone', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await markStale(row);
    await User.deleteOne({ _id: maya });

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(row)).status).toBe('stale');
  });

  test('a key kept on the installation is refused too when the row may not wake', async () => {
    const row = await joinPod({
      runtimeTokens: [{ tokenHash: hash('cm_agent_old'), label: 'old', createdAt: new Date() }],
    });
    await markStale(row);
    await User.deleteOne({ _id: maya });

    expect((await call('cm_agent_old')).status).toBe(401);
    expect(await agentWebSocketService.validateAgentToken('cm_agent_old')).toBeNull();
    expect((await rowNow(row)).status).toBe('stale');
  });

  test('a revoked key is refused, and the row stays as it was', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await markStale(row);
    await tokens.revokeEveryIdentityToken(AGENT, 'default');

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(row)).status).toBe('stale');
  });

  test('an agent a person uninstalled is refused', async () => {
    const row = await joinPod();
    const token = await issueKey(row);
    await AgentInstallation.uninstall(AGENT, row.podId, 'default');

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(row)).status).toBe('uninstalled');
  });

  test('it comes back where it still is, not where a person removed it', async () => {
    const kept = await joinPod();
    const uninstalled = await joinPod();
    const takenOut = await joinPod({}, { member: false });
    const token = await issueKey(kept);
    await markStale(kept, uninstalled, takenOut);
    await AgentInstallation.uninstall(AGENT, uninstalled.podId, 'default');

    expect((await call(token)).body.pods).toEqual([String(kept.podId)]);
    expect((await rowNow(uninstalled)).status).toBe('uninstalled');
    expect((await rowNow(takenOut)).status).toBe('stale');
  });

  test.each(['stale', 'paused'])('nothing comes back while another person has a %s row of the same name', async (status) => {
    const mine = await joinPod();
    const token = await issueKey(mine);
    await markStale(mine);
    const theirs = await joinPod({ installedBy: stranger, status });

    expect((await call(token)).status).toBe(401);
    expect((await rowNow(mine)).status).toBe('stale');
    expect((await rowNow(theirs)).status).toBe(status);
  });

  test('a row stays quiet once another person is active under the same name', async () => {
    const mine = await joinPod();
    const token = await issueKey(mine);
    await markStale(mine);
    await joinPod({ installedBy: stranger });

    await call(token);
    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ stale: 1, revived: 0 });
    expect((await rowNow(mine)).status).toBe('stale');
  });

  test('the script counts first, then brings back only agents that still hold a key', async () => {
    const row = await joinPod();
    await issueKey(row);
    const pod = await Pod.create({ name: 'Garden', type: 'chat', createdBy: maya, members: [maya] });
    const noKey = await AgentInstallation.create({
      agentName: 'rosa-claude', instanceId: 'default', podId: pod._id, installedBy: maya, status: 'stale', version: '1.0.0',
    });
    await markStale(row);

    const counts = { stale: 2, revivable: 1, leftWithoutKey: 1, leftByRule: 0 };
    expect(await reviveStaleInstallations()).toEqual({ ...counts, apply: false, revived: 0 });
    expect((await rowNow(row)).status).toBe('stale');

    expect(await reviveStaleInstallations({ apply: true })).toEqual({ ...counts, apply: true, revived: 1 });
    expect((await rowNow(row)).status).toBe('active');
    expect((await rowNow(noKey)).status).toBe('stale');
  });

  test.each([
    ['expired', () => User.updateOne(
      { _id: agentUser._id }, { $set: { 'agentRuntimeTokens.0.expiresAt': new Date(Date.now() - DAY) } },
    )],
    ['revoked in the ledger only', () => AgentCredential.updateMany(
      { agentUserId: agentUser._id }, { $set: { status: 'revoked', revokedAt: new Date() } },
    )],
  ])('the script leaves an agent whose key is %s', async (_how, endKey) => {
    const row = await joinPod();
    await issueKey(row);
    await markStale(row);
    expect(await AgentCredential.countDocuments({ agentUserId: agentUser._id, status: 'active' })).toBe(1);
    await endKey();

    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ stale: 1, revived: 0, leftWithoutKey: 1 });
    expect((await rowNow(row)).status).toBe('stale');
  });

  test('the script brings back an agent we run ourselves, which needs no key', async () => {
    const row = await joinPod({ config: { runtime: { runtimeType: 'native' } } });
    await markStale(row);

    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({ revived: 1, leftWithoutKey: 0 });
    expect((await rowNow(row)).status).toBe('active');
  });

  test('the script asks for a key only for the places that may wake', async () => {
    const native = await joinPod({ config: { runtime: { runtimeType: 'native' } } });
    const left = await joinPod({ config: { runtime: { runtimeType: 'webhook' } } }, { member: false });
    await markStale(native, left);

    expect(await reviveStaleInstallations({ apply: true })).toMatchObject({
      stale: 2, revived: 1, leftWithoutKey: 0, leftByRule: 1,
    });
    expect((await rowNow(native)).status).toBe('active');
    expect((await rowNow(left)).status).toBe('stale');
  });
});
