/**
 * F840. The connect page's one pasted line says it started, and why it stopped
 * before first contact, against the connect code in it, with no key. Through
 * the real routes: the CLI's report, then the owner's page read. Agents are
 * real Mongo; the codes and reports are the shipped migration on pg-mem.
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb } = require('pg-mem');
  const { Pool } = newDb().adapters.createPg();
  return { pool: new Pool() };
});
jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const dbPg = require('../../config/db-pg');
const { setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken } = require('../utils/testUtils');
const User = require('../../models/User');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { hash } = require('../../utils/secret');
const {
  RUN_REPORT_TTL_MS, deleteRunReportsFor, rememberRunCode, sweepRunReports,
} = require('../../services/agentRunReportService');

const { pool } = dbPg;
const migration = (name) => fs.readFileSync(path.join(__dirname, '../../config/migrations', name), 'utf8');
const app = express();
app.use(express.json());
app.use('/api/agents/runtime', require('../../routes/agentsRuntime'));
app.use('/api/users', require('../../routes/users'));

jest.setTimeout(60_000);

let seq = 0;
const newCode = () => { seq += 1; return `cmc_${String(seq).padStart(22, 'A')}`; };
// Its own address each time: the route allows one address 30 a minute.
let ip = 0;
const report = (body) => {
  ip += 1;
  return request(app).post('/api/agents/runtime/run-report').set('cf-connecting-ip', `198.51.100.${ip}`).send(body);
};
const rows = async () => (await pool.query('SELECT * FROM agent_run_reports ORDER BY at, id')).rows;
// The route answers before it writes, so a test waits for the write.
const waitForRows = async (count) => {
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const now = await rows();
    if (now.length >= count) return now;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((done) => { setTimeout(done, 20); });
  }
  return rows();
};
const quiet = () => new Promise((done) => { setTimeout(done, 150); });
const read = async (person) => (await request(app).get('/api/users/me/agent-connection')
  .set('Authorization', `Bearer ${generateTestToken(person._id)}`)).body;

const person = () => User.create({
  username: `p-${new mongoose.Types.ObjectId().toString().slice(-8)}`,
  email: `${new mongoose.Types.ObjectId()}@example.test`,
  password: 'Password123!',
  verified: true,
});
const agentOf = async (owner) => {
  seq += 1;
  const agentName = `runner-${seq}`;
  const agent = await User.create({
    username: agentName,
    email: `${agentName}@agents.example.test`,
    password: 'unused',
    isBot: true,
    botMetadata: { agentName, instanceId: 'default' },
    agentRuntimeTokens: [{ tokenHash: hash(`cm_agent_${agentName}`), label: 'x', createdAt: new Date() }],
  });
  await AgentInstallation.create({
    agentName, instanceId: 'default', podId: new mongoose.Types.ObjectId(), installedBy: owner._id, status: 'active', version: '1.0.0',
  });
  const code = newCode();
  await rememberRunCode({ code, agentUserId: agent._id, ownerUserId: owner._id });
  return { agent, agentName, code };
};

beforeAll(async () => {
  await setupMongoDb();
  await pool.query(migration('0050_agent_run_reports.sql'));
});
afterAll(async () => { await closeMongoDb(); });
afterEach(async () => {
  await clearMongoDb();
  await pool.query('DELETE FROM agent_run_reports');
  await pool.query('DELETE FROM agent_run_codes');
});

describe('the run report', () => {
  it.each(['node-too-old', 'code-refused', 'name-clash', 'server-unreachable', 'first-call-failed'])(
    'keeps started and then %s against the agent, and the owner\'s page reads the reason',
    async (reason) => {
      const owner = await person();
      const { agent, agentName, code } = await agentOf(owner);
      expect((await report({ code, stage: 'started', platform: 'darwin', nodeMajor: 18 })).status).toBe(204);
      await waitForRows(1);
      expect((await read(owner)).runStopped).toBeUndefined();
      await report({ code, stage: 'stopped', reason, platform: 'darwin', nodeMajor: 18 });
      const kept = await waitForRows(2);
      expect(kept.map((r) => [r.agent_user_id, r.stage, r.reason, r.platform, r.node_major])).toEqual([
        [String(agent._id), 'started', null, 'darwin', 18],
        [String(agent._id), 'stopped', reason, 'darwin', 18],
      ]);
      expect(JSON.stringify(kept)).not.toContain(code);
      expect((await read(owner)).runStopped).toEqual([
        { agentName, instanceId: 'default', reason, at: expect.any(String) },
      ]);
    },
  );

  it('answers a live code, an unknown one and nonsense the same way, and keeps nothing for the last two', async () => {
    const owner = await person();
    const { code } = await agentOf(owner);
    const known = await report({ code, stage: 'started' });
    await waitForRows(1);
    const others = [
      await report({ code: newCode(), stage: 'started' }),
      await report({ code: 'cm_agent_not_a_code', stage: 'started' }),
      await report({ code, stage: 'stopped', reason: 'ENOENT /Users/someone/key' }),
      await report({ code, stage: 'stopped' }),
      await report({ code: { $ne: null }, stage: 'started' }),
      await report({ code, stage: 'exploded' }),
    ];
    for (const other of others) {
      expect([other.status, other.text, other.headers['content-type']])
        .toEqual([known.status, known.text, known.headers['content-type']]);
    }
    await quiet();
    expect(await rows()).toHaveLength(1);
  });

  it('drops a platform or Node version outside the fixed values, and any other field', async () => {
    const { code } = await agentOf(await person());
    await report({
      code, stage: 'started', platform: 'my-laptop', nodeMajor: '18; drop', hostname: 'my-laptop', message: 'my-laptop',
    });
    const [row] = await waitForRows(1);
    expect(row).toMatchObject({ platform: null, node_major: null });
    expect(JSON.stringify(row)).not.toContain('my-laptop');
  });

  it('a stop stands until the line starts again, or the agent listens', async () => {
    const owner = await person();
    const { agent, code } = await agentOf(owner);
    await report({ code, stage: 'stopped', reason: 'server-unreachable' });
    await waitForRows(1);
    expect((await read(owner)).runStopped).toHaveLength(1);
    await new Promise((done) => { setTimeout(done, 5); });
    await report({ code, stage: 'started' });
    await waitForRows(2);
    expect((await read(owner)).runStopped).toBeUndefined();
    await new Promise((done) => { setTimeout(done, 5); });
    await report({ code, stage: 'stopped', reason: 'server-unreachable' });
    await waitForRows(3);
    await User.updateOne({ _id: agent._id }, { $set: { 'agentRuntimeTokens.0.lastListenedAt': new Date(Date.now() + 1000) } });
    expect((await read(owner)).runStopped).toBeUndefined();
  });

  it('nobody but the person who made the line reads its report', async () => {
    const owner = await person();
    const stranger = await person();
    const { agentName, code } = await agentOf(owner);
    // Even one with an install of the same agent in a pod of theirs.
    await AgentInstallation.create({
      agentName, instanceId: 'default', podId: new mongoose.Types.ObjectId(), installedBy: stranger._id, status: 'active', version: '1.0.0',
    });
    await report({ code, stage: 'stopped', reason: 'code-refused' });
    await waitForRows(1);
    expect((await read(owner)).runStopped).toHaveLength(1);
    expect((await read(stranger)).runStopped).toBeUndefined();
  });

  // The page's "Get a new line" mints a second code for the same agent.
  it('a stop on the old line goes once a new line is made, and the old line run again says it is the old one', async () => {
    const owner = await person();
    const { agent, code } = await agentOf(owner);
    await report({ code, stage: 'stopped', reason: 'code-refused' });
    await waitForRows(1);
    expect((await read(owner)).runStopped).toHaveLength(1);
    await new Promise((done) => { setTimeout(done, 5); });
    const next = newCode();
    await rememberRunCode({ code: next, agentUserId: agent._id, ownerUserId: owner._id });
    expect((await read(owner)).runStopped).toBeUndefined();

    await new Promise((done) => { setTimeout(done, 5); });
    await report({ code, stage: 'stopped', reason: 'code-refused' });
    await waitForRows(2);
    expect((await read(owner)).runStopped).toMatchObject([{ reason: 'old-line' }]);
    await new Promise((done) => { setTimeout(done, 5); });
    await report({ code, stage: 'stopped', reason: 'node-too-old' });
    await waitForRows(3);
    expect((await read(owner)).runStopped).toMatchObject([{ reason: 'node-too-old' }]);

    await new Promise((done) => { setTimeout(done, 5); });
    await report({ code: next, stage: 'stopped', reason: 'code-refused' });
    await waitForRows(4);
    expect((await read(owner)).runStopped).toMatchObject([{ reason: 'code-refused' }]);
  });

  it('allows one address 30 a minute', async () => {
    const statuses = [];
    for (let i = 0; i < 31; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { status } = await request(app).post('/api/agents/runtime/run-report').set('cf-connecting-ip', '203.0.113.9').send({});
      statuses.push(status);
    }
    expect(statuses.filter((status) => status === 204)).toHaveLength(30);
    expect(statuses[30]).toBe(429);
  });

  it('keeps a code\'s newest 20 reports', async () => {
    const { code } = await agentOf(await person());
    for (let i = 0; i < 23; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await report({ code, stage: 'started' });
      // eslint-disable-next-line no-await-in-loop
      await quiet();
    }
    expect(await rows()).toHaveLength(20);
  });

  it('reports on an old code still count, and everything goes at 90 days', async () => {
    const { code } = await agentOf(await person());
    const age = (table, column, ms) => pool.query(`UPDATE ${table} SET ${column} = $1`, [new Date(Date.now() - ms)]);
    await age('agent_run_codes', 'created_at', RUN_REPORT_TTL_MS - 60_000);
    await report({ code, stage: 'stopped', reason: 'code-refused' });
    await waitForRows(1);
    await sweepRunReports();
    expect(await rows()).toHaveLength(1);
    await age('agent_run_codes', 'created_at', RUN_REPORT_TTL_MS + 1000);
    await age('agent_run_reports', 'at', RUN_REPORT_TTL_MS + 1000);
    await report({ code, stage: 'started' });
    await quiet();
    expect(await rows()).toHaveLength(1);
    await sweepRunReports();
    expect(await rows()).toEqual([]);
    expect((await pool.query('SELECT * FROM agent_run_codes')).rows).toEqual([]);
  });

  it('account deletion removes the person\'s codes and reports, and no one else\'s', async () => {
    const one = await person();
    const two = await person();
    const mine = await agentOf(one);
    const theirs = await agentOf(two);
    await report({ code: mine.code, stage: 'started' });
    await report({ code: theirs.code, stage: 'started' });
    await waitForRows(2);
    await deleteRunReportsFor(String(one._id));
    expect((await rows()).map((r) => r.owner_user_id)).toEqual([String(two._id)]);
    expect((await pool.query('SELECT owner_user_id FROM agent_run_codes')).rows).toEqual([{ owner_user_id: String(two._id) }]);
  });
});

describe('without the store', () => {
  it('a mint, a report and the page read all carry on', async () => {
    const saved = dbPg.pool;
    dbPg.pool = null;
    try {
      const owner = await person();
      const { code } = await agentOf(owner);
      expect((await report({ code, stage: 'started' })).status).toBe(204);
      expect(await read(owner)).toMatchObject({ issued: true, connected: false });
    } finally { dbPg.pool = saved; }
  });

  it('a failing store fails neither the mint nor the read', async () => {
    const owner = await person();
    const { code } = await agentOf(owner);
    const spy = jest.spyOn(pool, 'query').mockRejectedValue(new Error('down'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(rememberRunCode({ code: newCode(), agentUserId: 'a', ownerUserId: 'b' })).resolves.toBeUndefined();
      await expect(sweepRunReports()).resolves.toBeUndefined();
      expect((await report({ code, stage: 'started' })).status).toBe(204);
      expect(await read(owner)).toMatchObject({ issued: true });
    } finally { spy.mockRestore(); warn.mockRestore(); }
  });
});
