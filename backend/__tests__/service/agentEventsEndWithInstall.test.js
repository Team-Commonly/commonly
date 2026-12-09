/**
 * F741: an uninstall, or a pod delete, ends the events still waiting for the
 * agent in that pod. On prod (12-07) a walk's teardown uninstalled two agents
 * and deleted their pod, and twelve of their events stayed pending with
 * nothing left to drain them: the GC expires a pending event only after a
 * week, and never a first_contact.
 *
 * Real routes and real Mongo. Events are seeded as rows, so each assertion
 * reads exactly the rows it made.
 */
process.env.PG_HOST = '';

const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentEvent = require('../../models/AgentEvent');
const AgentProfile = require('../../models/AgentProfile');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentEventService = require('../../services/agentEventService');
const { deletePodCascade } = require('../../services/podDeletionService');
const registryRoutes = require('../../routes/registry');
const { buildAgentProfileId } = require('../../routes/registry/helpers');
const AgentIdentityService = require('../../services/agentIdentityService');

const JWT_SECRET = 'test-jwt-secret-for-f741';

jest.setTimeout(60_000);

describe('an uninstall or a pod delete ends the agent\'s waiting events (F741)', () => {
  let app;
  let admin;
  let token;
  let pod;
  let otherPod;

  const registryRow = (agentName) => ({
    agentName,
    displayName: agentName,
    description: `Test agent ${agentName}`,
    registry: 'commonly-official',
    verified: true,
    manifest: {
      name: agentName,
      version: '1.0.0',
      capabilities: [{ name: 'memory', description: 'memory' }],
      context: { required: ['context:read'] },
      runtime: { type: 'standalone', connection: 'rest' },
    },
    latestVersion: '1.0.0',
    versions: [{ version: '1.0.0', publishedAt: new Date() }],
  });

  const install = (agentName, podId = pod._id) => request(app)
    .post('/api/registry/install')
    .set('Authorization', `Bearer ${token}`)
    .send({ agentName, podId: podId.toString(), scopes: ['context:read'] });
  const uninstallAsAdmin = async (agentName) => {
    const installation = await AgentInstallation.findOne({ agentName, podId: pod._id }).lean();
    return request(app)
      .delete(`/api/registry/admin/installations/${installation._id}`)
      .set('Authorization', `Bearer ${token}`);
  };
  const uninstallFromPod = (agentName) => request(app)
    .delete(`/api/registry/agents/${agentName}/pods/${pod._id}`)
    .set('Authorization', `Bearer ${token}`);

  const seed = async (agentName, podId, fields = {}) => (await AgentEvent.create({
    agentName, instanceId: 'default', podId, type: 'chat.mention', payload: { content: 'hi' }, ...fields,
  }))._id;
  const statusOf = async (id) => (await AgentEvent.findById(id).lean())?.status;
  const isMember = async (agentName) => {
    const [current, agent] = await Promise.all([
      Pod.findById(pod._id).lean(),
      User.findOne({ username: AgentIdentityService.buildAgentUsername(agentName, 'default') }).lean(),
    ]);
    return (current.members || []).some((member) => String(member) === String(agent._id));
  };
  const expiredAtOf = async (id) => (await AgentEvent.findById(id).lean())?.expiredAt;

  // Everything the agent could still be handed in this pod, and the rows that
  // are already settled.
  const seedScoutInPod = async () => ({
    mention: await seed('scout', pod._id),
    firstContact: await seed('scout', pod._id, { type: 'first_contact' }),
    inFlight: await seed('scout', pod._id, { type: 'message.posted', status: 'delivered', deliveryNonce: 'n-1' }),
    digest: await seed('scout', pod._id, { type: 'message.posted', deliveryMode: 'digest' }),
    acked: await seed('scout', pod._id, { status: 'acked' }),
    failed: await seed('scout', pod._id, { status: 'failed' }),
    // A digest row the GC is folding: the fold deletes it.
    folding: await seed('scout', pod._id, { type: 'message.posted', deliveryMode: 'digest', status: 'folding' }),
  });

  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET;
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/registry', registryRoutes);
  });

  afterAll(async () => {
    await closeMongoDb();
  });

  beforeEach(async () => {
    await clearMongoDb();
    jest.restoreAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    admin = await User.create({
      username: 'f741-admin', email: 'f741-admin@test.com', password: 'password123', role: 'admin',
    });
    token = jwt.sign({ id: admin._id.toString() }, JWT_SECRET);
    pod = await Pod.create({ name: 'F741 pod', type: 'chat', createdBy: admin._id, members: [admin._id] });
    otherPod = await Pod.create({ name: 'F741 other', type: 'chat', createdBy: admin._id, members: [admin._id] });
    await AgentRegistry.create(registryRow('scout'));
    await AgentRegistry.create(registryRow('ranger'));
    expect((await install('scout')).status).toBe(200);
    expect((await install('ranger')).status).toBe(200);
    expect((await install('scout', otherPod._id)).status).toBe(200);
  });

  test.each([
    ['the admin route', uninstallAsAdmin],
    ['the pod route', uninstallFromPod],
  ])('%s expires every event still waiting for the agent in that pod, first_contact too', async (_label, uninstall) => {
    const scout = await seedScoutInPod();
    const ranger = await seed('ranger', pod._id);
    const scoutElsewhere = await seed('scout', otherPod._id, { type: 'first_contact' });

    expect((await uninstall('scout')).status).toBe(200);

    for (const id of [scout.mention, scout.firstContact, scout.inFlight, scout.digest]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await statusOf(id)).toBe('expired');
      // eslint-disable-next-line no-await-in-loop
      expect(await expiredAtOf(id)).toBeInstanceOf(Date);
    }
    // Settled rows keep their outcome, and no other agent or pod is touched.
    expect(await statusOf(scout.acked)).toBe('acked');
    expect(await statusOf(scout.failed)).toBe('failed');
    expect(await statusOf(scout.folding)).toBe('folding');
    expect(await statusOf(ranger)).toBe('pending');
    expect(await statusOf(scoutElsewhere)).toBe('pending');
  });

  test('a reinstall that lands before the cleanup reads the row keeps the events', async () => {
    const scout = await seedScoutInPod();
    const original = AgentInstallation.rowInPod.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'rowInPod').mockImplementationOnce(async (...args) => {
      expect((await install('scout')).status).toBe(200);
      return original(...args);
    });

    expect((await uninstallFromPod('scout')).status).toBe(200);

    expect((await AgentInstallation.findOne({ agentName: 'scout', podId: pod._id }).lean()).status).toBe('active');
    expect(await statusOf(scout.mention)).toBe('pending');
    expect(await statusOf(scout.firstContact)).toBe('pending');
    expect(await statusOf(scout.inFlight)).toBe('delivered');
  });

  test('a reinstall after the cleanup read the row keeps the events it brings; the old ones go', async () => {
    const old = await seed('scout', pod._id);
    let brought;
    const original = AgentEventService.expireWaitingInPod.bind(AgentEventService);
    jest.spyOn(AgentEventService, 'expireWaitingInPod').mockImplementationOnce(async (...args) => {
      expect((await install('scout')).status).toBe(200);
      brought = await seed('scout', pod._id, { type: 'first_contact' });
      return original(...args);
    });

    expect((await uninstallFromPod('scout')).status).toBe(200);

    expect(brought).toBeDefined();
    expect((await AgentInstallation.findOne({ agentName: 'scout', podId: pod._id }).lean()).status).toBe('active');
    expect(await statusOf(old)).toBe('expired');
    expect(await statusOf(brought)).toBe('pending');
  });

  // A mention from the same person joins a young pending row instead of
  // making a row of its own (ADR-018 D6.5), and the join keeps the row's
  // createdAt. Here the reinstall and the join land right after the cleanup
  // read the row as uninstalled; its read of the waiting events came first.
  test('a mention that joins an older row after the cleanup read keeps that row', async () => {
    const mention = (messageId) => ({
      messageId, userId: String(admin._id), username: admin.username, rawContent: 'hi', content: 'hi',
    });
    const old = await seed('scout', pod._id, { payload: mention('m-1') });
    const original = AgentInstallation.rowInPod.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'rowInPod').mockImplementationOnce(async (...args) => {
      const read = await original(...args);
      expect(read.status).toBe('uninstalled');
      expect((await install('scout')).status).toBe(200);
      const joined = await AgentEventService.enqueue({
        agentName: 'scout', instanceId: 'default', podId: pod._id, type: 'chat.mention', payload: mention('m-2'),
      });
      expect(String(joined._id)).toBe(String(old));
      return read;
    });

    expect((await uninstallFromPod('scout')).status).toBe(200);

    const row = await AgentEvent.findById(old).lean();
    expect(row.status).toBe('pending');
    expect(row.payload.coalesced.map((entry) => entry.messageId)).toEqual(['m-2']);
  });

  // The expiry goes first and isn't caught: a failure answers 500 with the
  // profile and membership still in the pod, so the retry reaches it again.
  // Nothing else would expire a first_contact.
  test.each([
    ['the admin route', uninstallAsAdmin],
    ['the pod route', uninstallFromPod],
  ])('%s: an expiry that fails stops the cleanup, and a retry expires the events', async (_label, uninstall) => {
    const scout = await seedScoutInPod();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(AgentEventService, 'expireWaitingInPod').mockRejectedValueOnce(new Error('expiry failed'));
    const scoutProfile = { agentId: buildAgentProfileId('scout', 'default'), podId: pod._id };
    expect(await AgentProfile.exists(scoutProfile)).toBeTruthy();
    expect(await isMember('scout')).toBe(true);

    expect((await uninstall('scout')).status).toBe(500);
    expect(await statusOf(scout.firstContact)).toBe('pending');
    expect(await AgentProfile.exists(scoutProfile)).toBeTruthy();
    expect(await isMember('scout')).toBe(true);

    expect((await uninstall('scout')).status).toBe(200);
    for (const id of [scout.mention, scout.firstContact, scout.inFlight]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await statusOf(id)).toBe('expired');
    }
    expect(await AgentProfile.exists(scoutProfile)).toBeFalsy();
    expect(await isMember('scout')).toBe(false);
  });

  // The pod route's no-installation branch is for the pod's creator and
  // admins. The installer of the row an uninstall left uninstalled finishes
  // its cleanup through that row; any other member still gets the 404.
  test('an installer who is neither creator nor admin can retry a failed cleanup; another member can\'t', async () => {
    const member = await User.create({
      username: 'f741-member', email: 'f741-member@test.com', password: 'password123',
    });
    const other = await User.create({ username: 'f741-other', email: 'f741-other@test.com', password: 'password123' });
    await Pod.updateOne({ _id: pod._id }, { $push: { members: { $each: [member._id, other._id] } } });
    const bearer = (user) => `Bearer ${jwt.sign({ id: user._id.toString() }, JWT_SECRET)}`;
    await AgentRegistry.create(registryRow('tracker'));
    const installed = await request(app).post('/api/registry/install').set('Authorization', bearer(member))
      .send({ agentName: 'tracker', podId: pod._id.toString(), scopes: ['context:read'] });
    expect(installed.status).toBe(200);
    const waiting = await seed('tracker', pod._id, { type: 'first_contact' });
    const trackerProfile = { agentId: buildAgentProfileId('tracker', 'default'), podId: pod._id };
    const removeAs = (user) => request(app)
      .delete(`/api/registry/agents/tracker/pods/${pod._id}`)
      .set('Authorization', bearer(user));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(AgentEventService, 'expireWaitingInPod').mockRejectedValueOnce(new Error('expiry failed'));

    expect((await removeAs(member)).status).toBe(500);
    expect((await AgentInstallation.findOne({ agentName: 'tracker', podId: pod._id }).lean()).status)
      .toBe('uninstalled');

    expect((await removeAs(other)).status).toBe(404);
    expect(await statusOf(waiting)).toBe('pending');
    expect(await AgentProfile.exists(trackerProfile)).toBeTruthy();
    expect(await isMember('tracker')).toBe(true);

    const res = await removeAs(member);
    expect(res.status).toBe(200);
    expect(res.body.alreadyUninstalled).toBe(true);
    expect(await statusOf(waiting)).toBe('expired');
    expect(await AgentProfile.exists(trackerProfile)).toBeFalsy();
    expect(await isMember('tracker')).toBe(false);
  });

  // The installer's retry runs the pod step, which takes the agent user out
  // of the pod. Under an alias that user is the other name's, so a live
  // install under that name keeps its membership and events.
  test('the installer\'s retry under an alias leaves a live install under the other name alone', async () => {
    const member = await User.create({
      username: 'f741-member', email: 'f741-member@test.com', password: 'password123',
    });
    await Pod.updateOne({ _id: pod._id }, { $push: { members: member._id } });
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const live = await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean();
    const { _id: liveId, ...copy } = live;
    await AgentInstallation.create({
      ...copy, agentName: 'commonly-summarizer', status: 'uninstalled', installedBy: member._id,
    });
    const waiting = await seed('commonly-bot', pod._id, { type: 'first_contact' });
    expect(await isMember('commonly-bot')).toBe(true);

    const res = await request(app)
      .delete(`/api/registry/agents/commonly-summarizer/pods/${pod._id}`)
      .set('Authorization', `Bearer ${jwt.sign({ id: member._id.toString() }, JWT_SECRET)}`);

    expect(res.status).toBe(404);
    expect(await isMember('commonly-bot')).toBe(true);
    expect(await statusOf(waiting)).toBe('pending');
    expect((await AgentInstallation.findById(liveId).lean()).status).toBe('active');
  });

  // The other direction: the retry names the canonical commonly-bot while
  // an install under the legacy commonly-summarizer, which shares its user,
  // is live. With no live install under either name the retry still cleans.
  test.each(['active', 'paused', 'none'])(
    'the installer\'s retry under the canonical name with a legacy-name install %s',
    async (legacy) => {
      const member = await User.create({
        username: 'f741-member', email: 'f741-member@test.com', password: 'password123',
      });
      await Pod.updateOne({ _id: pod._id }, { $push: { members: member._id } });
      await AgentRegistry.create(registryRow('commonly-bot'));
      expect((await install('commonly-bot')).status).toBe(200);
      const row = await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean();
      await AgentInstallation.updateOne({ _id: row._id }, { $set: { status: 'uninstalled', installedBy: member._id } });
      if (legacy !== 'none') {
        const { _id: rowId, ...copy } = row;
        await AgentInstallation.create({ ...copy, agentName: 'commonly-summarizer', status: legacy });
      }
      const waiting = await seed('commonly-bot', pod._id, { type: 'first_contact' });
      expect(await isMember('commonly-bot')).toBe(true);

      const res = await request(app)
        .delete(`/api/registry/agents/commonly-bot/pods/${pod._id}`)
        .set('Authorization', `Bearer ${jwt.sign({ id: member._id.toString() }, JWT_SECRET)}`);

      if (legacy === 'none') {
        expect(res.status).toBe(200);
        expect(res.body.alreadyUninstalled).toBe(true);
        expect(await isMember('commonly-bot')).toBe(false);
        expect(await statusOf(waiting)).toBe('expired');
      } else {
        expect(res.status).toBe(404);
        expect(res.body.error).toContain('Use agentName commonly-summarizer');
        expect(await isMember('commonly-bot')).toBe(true);
        expect(await statusOf(waiting)).toBe('pending');
      }
    },
  );

  // An install answers to its alias too (commonly-summarizer is commonly-bot).
  // The pod route under the other name finds no row by its exact name, and
  // must still leave an installed agent's events alone, a paused one's
  // included: it resumes into them.
  test.each(['active', 'paused'])('the pod route under an alias leaves the events of an install that is %s', async (
    status,
  ) => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    await AgentInstallation.updateOne({ agentName: 'commonly-bot', podId: pod._id }, { $set: { status } });
    const waiting = await seed('commonly-bot', pod._id, { type: 'first_contact' });

    const res = await request(app)
      .delete(`/api/registry/agents/commonly-summarizer/pods/${pod._id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    expect(await statusOf(waiting)).toBe('pending');
    expect((await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean()).status)
      .toBe(status);
  });

  // F754: commonly-summarizer is commonly-bot's legacy name, and the two share
  // one agent user. Uninstalling either name, by either route, leaves that user
  // in the pod while the other name is installed there, and expires only the
  // uninstalled name's events. Uninstalling the second name then takes it out.
  const installBothNames = async (secondStatus = 'active') => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const row = await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean();
    const { _id: rowId, ...copy } = row;
    await AgentInstallation.create({ ...copy, agentName: 'commonly-summarizer', status: secondStatus });
  };
  test.each([
    ['the admin route', 'commonly-summarizer', 'commonly-bot', uninstallAsAdmin],
    ['the admin route', 'commonly-bot', 'commonly-summarizer', uninstallAsAdmin],
    ['the pod route', 'commonly-summarizer', 'commonly-bot', uninstallFromPod],
    ['the pod route', 'commonly-bot', 'commonly-summarizer', uninstallFromPod],
  ])('%s uninstalling %s keeps the agent in the pod while %s is installed there (F754)', async (
    _label, first, second, uninstall,
  ) => {
    await installBothNames();
    const firstWaiting = await seed(first, pod._id);
    const secondWaiting = await seed(second, pod._id);

    expect((await uninstall(first)).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
    expect(await statusOf(firstWaiting)).toBe('expired');
    expect(await statusOf(secondWaiting)).toBe('pending');

    expect((await uninstall(second)).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(false);
    expect(await statusOf(secondWaiting)).toBe('expired');
  });

  test('a paused install under the other name keeps the agent in the pod too (F754)', async () => {
    await installBothNames('paused');
    expect((await uninstallFromPod('commonly-bot')).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
  });

  test('a failed read of the other name answers 500, the agent still a member; a retry finishes (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const original = AgentInstallation.installedInPod.bind(AgentInstallation);
    let failed = false;
    jest.spyOn(AgentInstallation, 'installedInPod').mockImplementation(async (name, ...rest) => {
      if (name === 'commonly-summarizer' && !failed) {
        failed = true;
        throw new Error('read failed');
      }
      return original(name, ...rest);
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});

    expect((await uninstallAsAdmin('commonly-bot')).status).toBe(500);
    expect(failed).toBe(true);
    expect(await isMember('commonly-bot')).toBe(true);

    expect((await uninstallAsAdmin('commonly-bot')).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(false);
  });

  // CodeRabbit on e06e621a: the put-back read every name at once, so one failed
  // read hid a reinstall another read confirmed, and the agent stayed out.
  test('a failed read of the other name doesn\'t stop a reinstall being put back (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const original = AgentInstallation.installedInPod.bind(AgentInstallation);
    let removed = false;
    jest.spyOn(AgentInstallation, 'installedInPod').mockImplementation(async (name, ...rest) => {
      if (removed && name === 'commonly-summarizer') throw new Error('read failed');
      return original(name, ...rest);
    });
    const remove = AgentIdentityService.removeAgentFromPod.bind(AgentIdentityService);
    jest.spyOn(AgentIdentityService, 'removeAgentFromPod').mockImplementationOnce(async (...args) => {
      // The reinstall lands, its own add done, just before the cleanup removes the member.
      await AgentInstallation.updateOne({ agentName: 'commonly-bot', podId: pod._id }, { $set: { status: 'active' } });
      removed = true;
      return remove(...args);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await uninstallFromPod('commonly-bot')).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
    expect(warn.mock.calls.some(([line, reason]) => String(line).includes('putting it back')
      && reason === 'read failed')).toBe(true);
  });

  // CodeRabbit on 521ea04c: the reinstalled name's own reread fails and the
  // other name's answers "not installed". The failed read may be the
  // reinstall's, so the agent goes back.
  test('a failed read of the reinstalled name itself puts the agent back (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const original = AgentInstallation.installedInPod.bind(AgentInstallation);
    let removed = false;
    jest.spyOn(AgentInstallation, 'installedInPod').mockImplementation(async (name, ...rest) => {
      if (removed && name === 'commonly-bot') throw new Error('read failed');
      return original(name, ...rest);
    });
    const remove = AgentIdentityService.removeAgentFromPod.bind(AgentIdentityService);
    jest.spyOn(AgentIdentityService, 'removeAgentFromPod').mockImplementationOnce(async (...args) => {
      await AgentInstallation.updateOne({ agentName: 'commonly-bot', podId: pod._id }, { $set: { status: 'active' } });
      removed = true;
      return remove(...args);
    });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await uninstallFromPod('commonly-bot')).status).toBe(200);
    expect(removed).toBe(true);
    expect(await isMember('commonly-bot')).toBe(true);
  });

  // CodeRabbit on 521ea04c: a cleanup that removed the membership after a
  // reinstall's add left an active row with its agent out of the pod. A
  // retry finds the row active and takes nothing out; it now puts the agent
  // back as well.
  test('a retry that finds the row installed puts back a membership an earlier run removed (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const installation = await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean();
    await AgentInstallation.updateOne({ _id: installation._id }, { $set: { status: 'uninstalled' } });
    const username = AgentIdentityService.buildAgentUsername('commonly-bot', 'default');
    await AgentIdentityService.removeAgentFromPod(username, pod._id);
    await AgentInstallation.updateOne({ _id: installation._id }, { $set: { status: 'active' } });
    expect(await isMember('commonly-bot')).toBe(false);

    // The admin route's retry of an uninstalled row of this name (an older one
    // with no instanceId, since the current row is active again).
    const legacyId = new mongoose.Types.ObjectId('000000000000000000000002');
    const { _id: currentId, ...copy } = installation;
    await AgentInstallation.collection.insertOne({ ...copy, _id: legacyId, instanceId: null, status: 'uninstalled' });
    const res = await request(app)
      .delete(`/api/registry/admin/installations/${legacyId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
  });

  // CodeRabbit on e06e621a: rowInPod picks one row, and beside a legacy row (no
  // instanceId, from before ids were stored) it picks the older uninstalled one
  // over a paused install. The cleanup reads every row instead.
  const legacyRowBeside = async (agentName) => {
    const current = await AgentInstallation.findOne({ agentName, podId: pod._id }).lean();
    const { _id: currentId, ...copy } = current;
    await AgentInstallation.collection.insertOne({
      ...copy, _id: new mongoose.Types.ObjectId('000000000000000000000001'), instanceId: null, status: 'uninstalled',
    });
    const picked = await AgentInstallation.rowInPod(agentName, pod._id, 'default');
    expect(picked.status).toBe('uninstalled');
    return currentId;
  };

  test('a paused install of the other name beside its older legacy row keeps the agent in the pod (F754)', async () => {
    await installBothNames('paused');
    await legacyRowBeside('commonly-summarizer');

    expect((await uninstallFromPod('commonly-bot')).status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
  });

  test('a cleanup of a legacy row leaves the paused install of the same name beside it alone (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    await AgentInstallation.updateOne({ agentName: 'commonly-bot', podId: pod._id }, { $set: { status: 'paused' } });
    await legacyRowBeside('commonly-bot');
    const profileId = buildAgentProfileId('commonly-bot', 'default');
    const waiting = await seed('commonly-bot', pod._id);
    expect(await AgentProfile.findOne({ agentId: profileId, podId: pod._id }).lean()).toBeTruthy();

    // The admin route's retry of the legacy row, already uninstalled. Its
    // missing instanceId reads as the default instance (it used to 500).
    const res = await request(app)
      .delete('/api/registry/admin/installations/000000000000000000000001')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(await isMember('commonly-bot')).toBe(true);
    expect(await AgentProfile.findOne({ agentId: profileId, podId: pod._id }).lean()).toBeTruthy();
    expect(await statusOf(waiting)).toBe('pending');
  });

  test('an install under the other name just before the membership removal is put back (F754)', async () => {
    await AgentRegistry.create(registryRow('commonly-bot'));
    expect((await install('commonly-bot')).status).toBe(200);
    const row = await AgentInstallation.findOne({ agentName: 'commonly-bot', podId: pod._id }).lean();
    const original = AgentIdentityService.removeAgentFromPod.bind(AgentIdentityService);
    jest.spyOn(AgentIdentityService, 'removeAgentFromPod').mockImplementationOnce(async (...args) => {
      const { _id: rowId, ...copy } = row;
      await AgentInstallation.create({ ...copy, agentName: 'commonly-summarizer', status: 'active' });
      return original(...args);
    });

    expect((await uninstallFromPod('commonly-bot')).status).toBe(200);
    expect(AgentIdentityService.removeAgentFromPod).toHaveBeenCalledTimes(1);
    expect(await isMember('commonly-bot')).toBe(true);
  });

  // An uninstall from before F741 left its row uninstalled and its profile,
  // membership and events behind. The pod route's no-installation branch
  // clears what is left, the events now included.
  test('the pod route\'s cleanup after an older uninstall expires the events it left', async () => {
    const scout = await seedScoutInPod();
    await AgentInstallation.updateOne({ agentName: 'scout', podId: pod._id }, { $set: { status: 'uninstalled' } });

    const res = await uninstallFromPod('scout');
    expect(res.status).toBe(200);
    expect(res.body.removedOrphan).toBe(true);

    expect(await statusOf(scout.mention)).toBe('expired');
    expect(await statusOf(scout.firstContact)).toBe('expired');
    expect(await statusOf(scout.inFlight)).toBe('expired');
    expect(await statusOf(scout.acked)).toBe('acked');
    expect(await statusOf(scout.folding)).toBe('folding');
  });

  test('that cleanup stops at a failed expiry, so a retry finds the profile and expires the events', async () => {
    const scout = await seedScoutInPod();
    await AgentInstallation.updateOne({ agentName: 'scout', podId: pod._id }, { $set: { status: 'uninstalled' } });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(AgentEventService, 'expireWaitingInPod').mockRejectedValueOnce(new Error('expiry failed'));
    const scoutProfile = { agentId: buildAgentProfileId('scout', 'default'), podId: pod._id };

    expect((await uninstallFromPod('scout')).status).toBe(500);
    expect(await AgentProfile.exists(scoutProfile)).toBeTruthy();
    expect(await statusOf(scout.firstContact)).toBe('pending');

    const res = await uninstallFromPod('scout');
    expect(res.status).toBe(200);
    expect(res.body.removedOrphan).toBe(true);
    expect(await statusOf(scout.firstContact)).toBe('expired');
    expect(await AgentProfile.exists(scoutProfile)).toBeFalsy();
  });

  test('deleting the pod expires every agent\'s waiting events there, and none elsewhere', async () => {
    const scout = await seedScoutInPod();
    const ranger = await seed('ranger', pod._id, { type: 'first_contact' });
    const scoutElsewhere = await seed('scout', otherPod._id);

    await deletePodCascade(String(pod._id));

    for (const id of [scout.mention, scout.firstContact, scout.inFlight, scout.digest, ranger]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await statusOf(id)).toBe('expired');
    }
    expect(await statusOf(scout.acked)).toBe('acked');
    expect(await statusOf(scout.folding)).toBe('folding');
    expect(await statusOf(scoutElsewhere)).toBe('pending');
  });

  test('a delete that takes the leftovers removes the waiting events; its copy has them as they were', async () => {
    // Account deletion's solo pods: the events are removed with the pod's
    // other leftovers, so they aren't expired first, and the copy holds them
    // as they waited.
    const scout = await seedScoutInPod();
    const scoutElsewhere = await seed('scout', otherPod._id);
    const copied = [];
    const copy = async (part, rows) => {
      if (part === 'AgentEvent') copied.push(...rows);
    };

    await deletePodCascade(String(pod._id), { requireAll: true, copy, withLeftovers: true });

    expect(await AgentEvent.countDocuments({ podId: pod._id })).toBe(0);
    const statusById = new Map(copied.map((row) => [String(row._id), row.status]));
    expect(statusById.get(String(scout.mention))).toBe('pending');
    expect(statusById.get(String(scout.firstContact))).toBe('pending');
    expect(statusById.get(String(scout.inFlight))).toBe('delivered');
    expect([...statusById.values()]).not.toContain('expired');
    expect(await statusOf(scoutElsewhere)).toBe('pending');
  });

  describe('AgentEventService.waitingInPod and expireWaitingInPod', () => {
    // The installs above queue events of their own; these tests count only
    // the rows they make.
    beforeEach(async () => {
      await AgentEvent.deleteMany({});
    });
    const read = () => AgentEventService.waitingInPod(pod._id, { agentName: 'scout', instanceId: 'default' });
    const mentionFrom = (messageId) => ({
      messageId, userId: String(admin._id), username: admin.username, rawContent: 'hi', content: 'hi',
    });

    test('expires only the rows it read, so an event made after the read stays', async () => {
      const before = await seed('scout', pod._id);
      const waiting = await read();
      const after = await seed('scout', pod._id);

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(1);
      expect(await statusOf(before)).toBe('expired');
      expect(await statusOf(after)).toBe('pending');
    });

    // A join needs no clock: one stamped with the very updatedAt the row
    // already had (all in one millisecond), or a minute behind the read by a
    // clock that runs behind, still keeps its row.
    test.each([
      ['with the updatedAt the row already had', null],
      ['by a clock a minute behind the read', -60_000],
    ])('a row a mention joined after the read stays when the join is stamped %s; an unchanged one goes', async (
      _label, skewMs,
    ) => {
      const joined = await seed('scout', pod._id, { payload: mentionFrom('m-1') });
      const unchanged = await seed('scout', pod._id, { payload: mentionFrom('m-0') });
      const readAt = new Date();
      const waiting = await read();
      const had = (await AgentEvent.findById(joined).lean()).updatedAt;
      const stamp = skewMs === null ? had : new Date(readAt.getTime() + skewMs);
      await AgentEvent.collection.updateOne({ _id: joined }, {
        $push: { 'payload.coalesced': { messageId: 'm-2', userId: String(admin._id) } },
        $set: { updatedAt: stamp },
      });

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(1);
      expect(await statusOf(joined)).toBe('pending');
      expect(await statusOf(unchanged)).toBe('expired');
    });

    test('a row joined before the read and not since goes', async () => {
      const id = await seed('scout', pod._id, {
        payload: { ...mentionFrom('m-1'), coalesced: [{ messageId: 'm-2', userId: String(admin._id) }] },
      });
      const waiting = await read();
      expect(waiting.map((row) => row.joined)).toEqual([1]);

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(1);
      expect(await statusOf(id)).toBe('expired');
    });

    // A fold into a waiting board wake changes none of the counters; the
    // write's own updatedAt keeps the row.
    test('a row some other write touched after the read stays', async () => {
      const folded = await seed('scout', pod._id, { payload: { content: 'board', boardChanges: 1 } });
      await AgentEvent.collection.updateOne({ _id: folded }, { $set: { updatedAt: new Date(Date.now() - 60_000) } });
      const waiting = await read();
      await AgentEvent.updateOne({ _id: folded }, { $inc: { 'payload.boardChanges': 1 } });

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(0);
      expect(await statusOf(folded)).toBe('pending');
    });

    // A stuck in-process row is claimed again in place: still delivered,
    // a new nonce, and nothing else the fence reads has to move.
    test('a delivered row claimed again after the read stays; an unchanged delivered row goes', async () => {
      const reclaimed = await seed('scout', pod._id, { status: 'delivered', deliveryNonce: 'n-1' });
      const unchanged = await seed('scout', pod._id, { status: 'delivered', deliveryNonce: 'n-0' });
      const waiting = await read();
      const before = (await AgentEvent.findById(reclaimed).lean()).updatedAt;
      await AgentEvent.collection.updateOne({ _id: reclaimed }, { $set: { deliveryNonce: 'n-2' } });
      expect((await AgentEvent.findById(reclaimed).lean()).updatedAt).toEqual(before);

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(1);
      expect(await statusOf(reclaimed)).toBe('delivered');
      expect(await statusOf(unchanged)).toBe('expired');
    });

    test('a row its agent claimed after the read stays with it', async () => {
      const claimed = await seed('scout', pod._id);
      const waiting = await read();
      await AgentEvent.collection.updateOne({ _id: claimed }, {
        $set: { status: 'delivered', deliveryNonce: 'n-after' }, $inc: { attempts: 1 },
      });

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: waiting })).toBe(0);
      expect(await statusOf(claimed)).toBe('delivered');
    });

    test('reads an agent by its stored lowercase name, and a missing instanceId as default', async () => {
      const id = await seed('scout', pod._id);
      const waiting = await AgentEventService.waitingInPod(pod._id, { agentName: 'Scout' });
      expect(waiting.map((row) => String(row._id))).toEqual([String(id)]);
    });

    test('reads one instance of an agent, so expiring its rows leaves another instance\'s pending', async () => {
      const mine = await seed('scout', pod._id);
      const sibling = await seed('scout', pod._id, { instanceId: 'worker-2' });

      expect((await read()).map((row) => String(row._id))).toEqual([String(mine)]);
      const unnamed = await AgentEventService.waitingInPod(pod._id, { agentName: 'scout' });
      expect(unnamed.map((row) => String(row._id))).toEqual([String(mine)]);

      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: await read() })).toBe(1);
      expect(await statusOf(mine)).toBe('expired');
      expect(await statusOf(sibling)).toBe('pending');
    });

    test('a pod id that is not one reads and expires nothing', async () => {
      const id = await seed('scout', pod._id);
      for (const bad of [{ $ne: null }, 'not-an-id', new mongoose.Types.ObjectId()]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await AgentEventService.waitingInPod(bad, { agentName: 'scout' })).toEqual([]);
        // eslint-disable-next-line no-await-in-loop
        expect(await AgentEventService.expireWaitingInPod(bad)).toBe(0);
      }
      expect(await AgentEventService.expireWaitingInPod(pod._id, { only: [] })).toBe(0);
      expect(await statusOf(id)).toBe('pending');
    });
  });
});
