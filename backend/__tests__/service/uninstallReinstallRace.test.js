/**
 * F725: an uninstall's cleanup (the agent's profile in the pod and its
 * membership) must not undo a reinstall that lands while it runs. The
 * profile is fenced on the install generation, and the membership is put
 * back by whichever of the cleanup and the reinstall lands last. Each test
 * puts a real reinstall, through the install route, at one point inside a
 * real uninstall.
 */

const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const AgentProfile = require('../../models/AgentProfile');
const { AgentRegistry, AgentInstallation } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const AgentMessageService = require('../../services/agentMessageService');

jest.mock('../../services/agentEventService', () => ({
  enqueue: jest.fn(async () => ({ _id: 'stub-event' })),
  // F741: the uninstall cleanup expires the pod's waiting events, and a
  // failure there now stops it, so the stub answers as the service would.
  waitingInPod: jest.fn(async () => []),
  expireWaitingInPod: jest.fn(async () => 0),
}));

const registryRoutes = require('../../routes/registry');
const { takeAgentOutOfPod } = require('../../routes/registry/uninstallCleanup');

const JWT_SECRET = 'test-jwt-secret-for-f725';
const AGENT = 'scout';

jest.setTimeout(60_000);

describe('an uninstall that a reinstall overtakes (F725)', () => {
  let app;
  let admin;
  let token;
  let pod;

  const install = () => request(app)
    .post('/api/registry/install')
    .set('Authorization', `Bearer ${token}`)
    .send({ agentName: AGENT, podId: pod._id.toString(), scopes: ['context:read'] });

  const row = () => AgentInstallation.findOne({ agentName: AGENT, podId: pod._id }).lean();
  const profile = () => AgentProfile.findOne({ podId: pod._id, agentName: AGENT }).lean();
  const agentUser = () => User.findOne({ username: AgentIdentityService.buildAgentUsername(AGENT, 'default') }).lean();
  const isMember = async () => {
    const [current, agent] = await Promise.all([Pod.findById(pod._id).lean(), agentUser()]);
    return (current.members || []).some((member) => String(member) === String(agent._id));
  };
  const uninstallAsAdmin = async () => {
    const installation = await row();
    return request(app)
      .delete(`/api/registry/admin/installations/${installation._id}`)
      .set('Authorization', `Bearer ${token}`);
  };
  const uninstallFromPod = () => request(app)
    .delete(`/api/registry/agents/${AGENT}/pods/${pod._id}`)
    .set('Authorization', `Bearer ${token}`);

  // Runs the real call once, with a full reinstall through the route just
  // before it, or just after it.
  const reinstallAround = (target, method, when) => {
    const original = target[method].bind(target);
    const ran = { reinstalled: false };
    jest.spyOn(target, method).mockImplementationOnce(async (...args) => {
      if (when === 'before') expect((await install()).status).toBe(200);
      const result = await original(...args);
      if (when === 'after') expect((await install()).status).toBe(200);
      ran.reinstalled = true;
      return result;
    });
    return ran;
  };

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
    admin = await User.create({
      username: 'f725-admin', email: 'f725-admin@test.com', password: 'password123', role: 'admin',
    });
    token = jwt.sign({ id: admin._id.toString() }, JWT_SECRET);
    pod = await Pod.create({ name: 'F725 pod', type: 'chat', createdBy: admin._id, members: [admin._id] });
    await AgentRegistry.create({
      agentName: AGENT,
      displayName: 'Scout',
      description: 'Test agent Scout',
      registry: 'commonly-official',
      verified: true,
      manifest: {
        name: AGENT,
        version: '1.0.0',
        capabilities: [{ name: 'memory', description: 'memory' }],
        context: { required: ['context:read'] },
        runtime: { type: 'standalone', connection: 'rest' },
      },
      latestVersion: '1.0.0',
      versions: [{ version: '1.0.0', publishedAt: new Date() }],
    });
    expect((await install()).status).toBe(200);
    expect(await isMember()).toBe(true);
    expect(await profile()).toBeTruthy();
  });

  test.each([
    ['the admin route', uninstallAsAdmin],
    ['the pod route', uninstallFromPod],
  ])('with no reinstall, %s takes the profile and the membership out, an unstamped profile too', async (_label, uninstall) => {
    await AgentProfile.updateOne({ podId: pod._id, agentName: AGENT }, { $unset: { installGeneration: 1 } });

    expect((await uninstall()).status).toBe(200);

    expect((await row()).status).toBe('uninstalled');
    expect(await profile()).toBeNull();
    expect(await isMember()).toBe(false);
  });

  test('a reinstall between the uninstall\'s write and its cleanup keeps its profile and membership', async () => {
    const ran = reinstallAround(AgentInstallation, 'updateOne', 'after');

    expect((await uninstallAsAdmin()).status).toBe(200);
    expect(ran.reinstalled).toBe(true);

    expect((await row()).status).toBe('active');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
  });

  test.each([
    ['the admin route', () => uninstallAsAdmin()],
    ['the pod route', () => uninstallFromPod()],
  ])('a reinstall just before the profile delete keeps the profile it wrote (%s)', async (_label, uninstall) => {
    const ran = reinstallAround(AgentProfile, 'deleteOne', 'before');

    expect((await uninstall()).status).toBe(200);
    expect(ran.reinstalled).toBe(true);

    const current = await row();
    expect(current.status).toBe('active');
    const kept = await profile();
    expect(kept).toBeTruthy();
    expect(kept.installGeneration).toBe(current.installGeneration);
    expect(String(kept.installationId)).toBe(String(current._id));
    expect(await isMember()).toBe(true);
  });

  // A row deleted and made again starts over at generation 0, so a profile an
  // earlier row stamped higher must not outlive this row's uninstall.
  test('a profile an earlier row wrote goes, whatever its generation', async () => {
    await AgentProfile.updateOne(
      { podId: pod._id, agentName: AGENT },
      { $set: { installationId: new mongoose.Types.ObjectId(), installGeneration: 9 } },
    );

    expect((await uninstallAsAdmin()).status).toBe(200);

    expect(await profile()).toBeNull();
    expect(await isMember()).toBe(false);
  });

  // A reread that fails can't tell a reinstall from none, so it errs toward
  // over-delivery: the agent goes back, a member beside an uninstalled row,
  // which can't post and which the pod's creator can remove (CodeRabbit on
  // #4513: the failed read may be the reinstall's own).
  test('a reread that fails once the agent is out answers the uninstall as done and puts the agent back', async () => {
    // The first read finds nothing installed; the reread after the removal fails.
    const original = AgentInstallation.installedInPod.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'installedInPod')
      .mockImplementationOnce((...args) => original(...args))
      .mockRejectedValueOnce(new Error('read failed'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await uninstallAsAdmin()).status).toBe(200);

    expect((await row()).status).toBe('uninstalled');
    expect(await profile()).toBeNull();
    expect(await isMember()).toBe(true);
    expect(warn.mock.calls.some(([line, reason]) => String(line).includes('putting it back')
      && reason === 'read failed')).toBe(true);
  });

  // CodeRabbit on #4469: a cleanup whose first read rejects fails the
  // request after the row is uninstalled, and the retry used to answer done
  // without cleaning up, leaving the agent a member.
  test('a retry after a cleanup that failed partway finishes it', async () => {
    jest.spyOn(AgentInstallation, 'rowInPod').mockRejectedValueOnce(new Error('read failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    expect((await uninstallAsAdmin()).status).toBe(500);
    expect((await row()).status).toBe('uninstalled');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
    error.mockRestore();

    const retry = await uninstallAsAdmin();
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ success: true, alreadyUninstalled: true });
    expect(await profile()).toBeNull();
    expect(await isMember()).toBe(false);
  });

  test('that retry leaves a reinstall that is active by then alone', async () => {
    const installation = await row();
    jest.spyOn(AgentInstallation, 'rowInPod').mockRejectedValueOnce(new Error('read failed'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await uninstallAsAdmin()).status).toBe(500);
    // The retry reads the row uninstalled; a reinstall turns it active before
    // the pod step reads it.
    const original = AgentInstallation.rowInPod.bind(AgentInstallation);
    jest.spyOn(AgentInstallation, 'rowInPod').mockImplementationOnce(async (...args) => {
      expect((await install()).status).toBe(200);
      return original(...args);
    });

    const retry = await request(app)
      .delete(`/api/registry/admin/installations/${installation._id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(retry.status).toBe(200);
    expect((await row()).status).toBe('active');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
  });

  // A paused install is still installed: resuming it must find its profile
  // and membership where they were (CodeRabbit on #4469).
  test('that retry leaves a reinstall paused by then alone too', async () => {
    const installation = await row();
    jest.spyOn(AgentInstallation, 'rowInPod').mockRejectedValueOnce(new Error('read failed'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await uninstallAsAdmin()).status).toBe(500);
    // The retry reads the row uninstalled; a reinstall lands and is paused
    // before the pod step reads it.
    const original = AgentInstallation.rowInPod.bind(AgentInstallation);
    let ran = false;
    jest.spyOn(AgentInstallation, 'rowInPod').mockImplementationOnce(async (...args) => {
      expect((await install()).status).toBe(200);
      await AgentInstallation.updateOne({ _id: installation._id }, { $set: { status: 'paused' } });
      ran = true;
      return original(...args);
    });

    const retry = await request(app)
      .delete(`/api/registry/admin/installations/${installation._id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(retry.status).toBe(200);
    expect(ran).toBe(true);
    expect((await row()).status).toBe('paused');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
  });

  // A DM row retired with the agent keeps the agent in the DM on purpose: a
  // reinstall brings the row back, and the 1:1 guard refuses a new member. An
  // admin DELETE of that row must not take the agent out (gate on #4469).
  test('an admin DELETE of a DM row retired with the agent leaves the agent in that DM', async () => {
    const agent = await agentUser();
    const dm = await Pod.create({ name: 'Scout DM', type: 'agent-room', createdBy: admin._id, members: [admin._id, agent._id] });
    const dmRow = await AgentInstallation.create({
      agentName: AGENT, podId: dm._id, instanceId: 'default', version: '1.0.0', installedBy: admin._id,
      status: 'uninstalled', retiredWithAgentAt: new Date(),
    });
    await AgentProfile.create({
      agentId: `${AGENT}:default`, agentName: AGENT, instanceId: 'default', podId: dm._id,
      name: 'Scout', purpose: 'test', createdBy: admin._id,
    });

    const res = await request(app)
      .delete(`/api/registry/admin/installations/${dmRow._id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyUninstalled: true });
    const after = await Pod.findById(dm._id).lean();
    expect(after.members.map(String)).toContain(String(agent._id));
    expect(await AgentProfile.findOne({ podId: dm._id, agentName: AGENT }).lean()).toBeTruthy();
    expect((await AgentInstallation.findById(dmRow._id).lean()).retiredWithAgentAt).toBeTruthy();
  });

  test('a reinstall just before the membership removal is put back in the pod', async () => {
    const ran = reinstallAround(AgentIdentityService, 'removeAgentFromPod', 'before');

    expect((await uninstallAsAdmin()).status).toBe(200);
    expect(ran.reinstalled).toBe(true);

    expect((await row()).status).toBe('active');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
  });

  test('a reinstall paused just before the membership removal is put back in the pod', async () => {
    const installation = await row();
    const original = AgentIdentityService.removeAgentFromPod.bind(AgentIdentityService);
    let ran = false;
    jest.spyOn(AgentIdentityService, 'removeAgentFromPod').mockImplementationOnce(async (...args) => {
      expect((await install()).status).toBe(200);
      await AgentInstallation.updateOne({ _id: installation._id }, { $set: { status: 'paused' } });
      ran = true;
      return original(...args);
    });

    expect((await uninstallAsAdmin()).status).toBe(200);
    expect(ran).toBe(true);
    expect((await row()).status).toBe('paused');
    expect(await isMember()).toBe(true);
  });

  test('a cleanup between a reinstall\'s first add and its row write is undone by the second add', async () => {
    // An uninstall whose cleanup hasn't run yet: the row is uninstalled, the
    // agent is still a member and its profile is still there.
    await AgentInstallation.uninstall(AGENT, pod._id, 'default');
    // The install's intro post adds its author to the pod too, but it is
    // best-effort and not every install sends one, so it is left out here:
    // only the route's second add can bring the agent back.
    jest.spyOn(AgentMessageService, 'postMessage').mockResolvedValue({ success: true });
    const original = AgentInstallation.install.bind(AgentInstallation);
    let cleanedUp = false;
    jest.spyOn(AgentInstallation, 'install').mockImplementationOnce(async (...args) => {
      // The reinstall has added the agent; the cleanup reads the row (still
      // uninstalled), takes the agent out, reads it again and puts nothing back.
      await takeAgentOutOfPod(AGENT, 'default', pod._id);
      cleanedUp = !(await isMember()) && !(await profile());
      return original(...args);
    });

    expect((await install()).status).toBe(200);
    expect(cleanedUp).toBe(true);

    expect((await row()).status).toBe('active');
    expect(await profile()).toBeTruthy();
    expect(await isMember()).toBe(true);
  });
});
