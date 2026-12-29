/**
 * What an agent's own CLI says it runs on, recorded from its events poll. It is
 * display only, so nothing here is refused or allowed by it. Real Mongo and the
 * real poll, admin and roster routes.
 */
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, generateTestToken } = require('../utils/testUtils');
const { hash } = require('../../utils/secret');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { recordReportedAccount } = require('../../services/reportedAccount');

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
app.use('/api/admin/analytics', require('../../routes/admin/analytics'));
app.use('/api/registry', require('../../routes/registry/pod-agents'));

jest.setTimeout(60_000);

let owner;
const BYO = { runtimeType: 'webhook', host: 'byo' };
const MINUTE = 60_000;

const person = (extra = {}) => User.create({
  username: `p-${new mongoose.Types.ObjectId()}`, email: `${new mongoose.Types.ObjectId()}@example.test`, password: 'Password123!', verified: true, ...extra,
});

let count = 0;
// `where: 'installation'` keeps the key on the installation row, the older shape.
const seat = async (runtime = BYO, { pods = 1, where = 'user' } = {}) => {
  count += 1;
  const agentName = `seat-${count}`;
  const token = `cm_agent_${agentName}`;
  const key = { tokenHash: hash(token), label: 'test' };
  const bot = await User.create({
    username: agentName,
    email: `${agentName}@example.test`,
    password: 'Password123!',
    isBot: true,
    botMetadata: { agentName, instanceId: 'default' },
    agentRuntimeTokens: where === 'user' ? [key] : [],
  });
  const rows = [];
  for (let i = 0; i < pods; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const pod = await Pod.create({
      name: 'Team', type: 'chat', joinPolicy: 'invite-only', createdBy: owner._id, members: [owner._id, bot._id],
    });
    // eslint-disable-next-line no-await-in-loop
    rows.push(await AgentInstallation.create({
      agentName, instanceId: 'default', podId: pod._id, installedBy: owner._id, status: 'active', version: '1.0.0', config: { runtime }, runtimeTokens: where === 'installation' && i === 0 ? [key] : [],
    }));
  }
  return { agentName, token, rows };
};

const poll = (agent, query = {}) => request(app).get('/api/agents/runtime/events').query(query)
  .set('Authorization', `Bearer ${agent.token}`).expect(200);
const rowOf = (agent, i = 0) => AgentInstallation.findById(agent.rows[i]._id).lean();
const reportOf = async (agent, i = 0) => (await rowOf(agent, i)).config.runtime?.reportedAccount;
// The write isn't waited on by the poll, so wait for it here.
const until = async (check) => {
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await check()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  throw new Error('never happened');
};
const settle = () => new Promise((resolve) => { setTimeout(resolve, 150); });
const setReport = (agent, report) => AgentInstallation.updateMany(
  { agentName: agent.agentName }, { $set: { 'config.runtime.reportedAccount': report } },
);

beforeAll(async () => {
  await setupMongoDb();
  owner = await person();
});
afterAll(closeMongoDb);
beforeEach(() => AgentInstallation.deleteMany({}));
afterEach(() => jest.restoreAllMocks());

describe('recording it from the poll', () => {
  test.each(['user', 'installation'])('kept on every installation of the agent, whose key is on the %s row', async (where) => {
    const agent = await seat(BYO, { pods: 2, where });
    await poll(agent, { reportedAccount: 'login', accountGuard: '1' });
    await until(async () => (await Promise.all([reportOf(agent, 0), reportOf(agent, 1)])).every(Boolean));
    expect(await reportOf(agent, 1)).toEqual({ kind: 'login', guard: true, at: expect.any(Date) });
    expect((await rowOf(agent)).config.runtime).toMatchObject(BYO);
  });

  test('a changed kind is written at once, there and back again', async () => {
    const agent = await seat();
    for (const kind of ['login', 'key', 'login']) {
      // eslint-disable-next-line no-await-in-loop
      await poll(agent, { reportedAccount: kind, accountGuard: '1' });
      // eslint-disable-next-line no-await-in-loop
      await until(async () => (await reportOf(agent))?.kind === kind);
    }
  });

  test('the same report is written again only once it is ten minutes old', async () => {
    const agent = await seat();
    const recent = new Date(Date.now() - 9 * MINUTE);
    await setReport(agent, { kind: 'key', guard: true, at: recent });
    await poll(agent, { reportedAccount: 'key', accountGuard: '1' });
    await settle();
    expect((await reportOf(agent)).at).toEqual(recent);

    const old = new Date(Date.now() - 11 * MINUTE);
    await setReport(agent, { kind: 'key', guard: true, at: old });
    await poll(agent, { reportedAccount: 'key', accountGuard: '1' });
    await until(async () => (await reportOf(agent)).at > old);
  });

  test('a CLI that can\'t tell clears a kind it told before', async () => {
    const agent = await seat();
    await setReport(agent, { kind: 'key', guard: true, at: new Date() });
    await poll(agent, { accountGuard: '1' });
    await until(async () => (await reportOf(agent)).kind === null);
    expect((await reportOf(agent)).guard).toBe(true);
  });

  test('only login and key are kept, whatever is sent', async () => {
    const agent = await seat();
    await poll(agent, { reportedAccount: 'sk-secret', accountGuard: 'yes' });
    await until(() => reportOf(agent));
    expect(await reportOf(agent)).toEqual({ kind: null, guard: false, at: expect.any(Date) });
  });

  test('nothing on an agent Commonly runs, or on a push webhook', async () => {
    const hosted = await seat({ runtimeType: 'hosted', host: 'cloud' });
    const push = await seat({ runtimeType: 'webhook', webhookUrl: 'https://example.test/hook' });
    const update = jest.spyOn(AgentInstallation, 'updateMany');
    recordReportedAccount([hosted.rows[0], push.rows[0]], { reportedAccount: 'login', accountGuard: '1' });
    expect(update).not.toHaveBeenCalled();
  });

  test('a write that fails or throws never reaches the poll', async () => {
    const { rows } = await seat();
    const update = jest.spyOn(AgentInstallation, 'updateMany').mockRejectedValueOnce(new Error('no database'));
    expect(() => recordReportedAccount(rows, { accountGuard: '1' })).not.toThrow();
    update.mockImplementationOnce(() => { throw new Error('no database'); });
    expect(() => recordReportedAccount(rows, { accountGuard: '1' })).not.toThrow();
    expect(() => recordReportedAccount(undefined, {})).not.toThrow();
  });
});

test('other members of the pod can\'t read it, nor whose tasks the agent takes', async () => {
  const agent = await seat({
    ...BYO, adapter: 'claude', tasksOnlyFrom: String(owner._id), reportedAccount: { kind: 'login', guard: true, at: new Date() },
  });
  const member = await person();
  await Pod.updateOne({ _id: agent.rows[0].podId }, { $addToSet: { members: member._id } });
  const read = (path) => request(app).get(`/api/registry/pods/${agent.rows[0].podId}/agents${path}`)
    .set('Authorization', `Bearer ${generateTestToken(member._id)}`).expect(200);
  const listed = (await read('')).body.agents[0];
  const one = (await read(`/${agent.agentName}`)).body.agent;
  for (const row of [listed, one]) {
    expect(row.runtime.adapter).toBe('claude');
    expect(row.runtime).not.toHaveProperty('reportedAccount');
    expect(row.runtime).not.toHaveProperty('tasksOnlyFrom');
  }
});

test('admins see how many agents polled in the last day without saying they have the guard', async () => {
  const old = await seat(BYO, { pods: 2 });
  const current = await seat();
  const gone = await seat();
  await poll(old);
  await poll(current, { reportedAccount: 'login', accountGuard: '1' });
  await until(async () => (await Promise.all([reportOf(old, 1), reportOf(current)])).every(Boolean));
  await setReport(gone, { kind: null, guard: false, at: new Date(Date.now() - 25 * 60 * MINUTE) });

  const admin = await person({ role: 'admin' });
  const res = await request(app).get('/api/admin/analytics/machines')
    .set('Authorization', `Bearer ${generateTestToken(admin._id)}`).expect(200);
  // Two installations of one agent count once.
  expect(res.body.agentsWithoutAccountGuard).toBe(1);
});
