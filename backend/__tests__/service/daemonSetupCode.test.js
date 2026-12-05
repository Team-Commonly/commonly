/**
 * F693. Setup that stops on a person's computer leaves the page guessing: a
 * stop before `commonly login` reaches nothing on the server. The page now
 * mints a setup code for the copied line, and `daemon setup --code` reports
 * fixed stages and stop reasons against it with no sign-in, which the owner's
 * page reads back.
 *
 * Real Mongo through the real routes: mint, report, read.
 */
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb, generateTestToken } = require('../utils/testUtils');
const User = require('../../models/User');
const DaemonSetupCode = require('../../models/DaemonSetupCode');

jest.mock('../../config/socket', () => ({ getIO: () => ({ to: () => ({ emit: jest.fn() }) }) }));

const app = express();
app.use(express.json());
app.use('/api/machines', require('../../routes/machines'));

jest.setTimeout(60_000);

const person = async () => User.create({
  username: `p-${new mongoose.Types.ObjectId().toString().slice(-8)}`,
  email: `${new mongoose.Types.ObjectId()}@example.test`,
  password: 'Password123!',
  verified: true,
});

const mint = (user) => request(app)
  .post('/api/machines/setup-code')
  .set('Authorization', `Bearer ${generateTestToken(user._id)}`);

const read = (user, code) => request(app)
  .get(`/api/machines/setup-code/${code}`)
  .set('Authorization', `Bearer ${generateTestToken(user._id)}`);

// The CLI's call: no Authorization header at all.
const report = (body) => request(app).post('/api/machines/setup-report').send(body);

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(async () => {
  await DaemonSetupCode.deleteMany({});
});

describe('the setup code', () => {
  it('takes a sign-in to mint', async () => {
    const res = await request(app).post('/api/machines/setup-code');
    expect(res.status).toBe(401);
  });

  it('is one code per person for a day, then a new one', async () => {
    const sam = await person();
    const first = await mint(sam);
    expect(first.status).toBe(200);
    expect(first.body.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect((await mint(sam)).body.code).toBe(first.body.code);

    await DaemonSetupCode.updateOne(
      { code: first.body.code },
      { $set: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } },
    );
    const next = await mint(sam);
    expect(next.body.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(next.body.code).not.toBe(first.body.code);

    const other = await mint(await person());
    expect(other.body.code).not.toBe(next.body.code);
  });
});

describe('reports from setup, with no sign-in', () => {
  it('keeps fixed stages and reasons, which the owner reads back in order', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    expect((await report({ code, stage: 'started', platform: 'darwin', nodeMajor: 20 })).status).toBe(204);
    expect((await report({
      code, stage: 'stopped', reason: 'node-too-old', platform: 'darwin', nodeMajor: 20,
    })).status).toBe(204);

    const res = await read(sam, code);
    expect(res.status).toBe(200);
    expect(res.body.reports.map((r) => [r.stage, r.reason || null])).toEqual([
      ['started', null],
      ['stopped', 'node-too-old'],
    ]);
    expect(res.body.reports[1]).toEqual(expect.objectContaining({ platform: 'darwin', nodeMajor: 20 }));
    expect(new Date(res.body.reports[1].at).getTime()).toBeGreaterThan(0);
  });

  it('answers 204 to anything it drops, and stores nothing for it', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    const dropped = [
      { code: 'AAAAAAAAAAAAAAAA', stage: 'started' }, // no such code
      { code, stage: 'rm -rf' }, // not a stage
      { code: { $ne: null }, stage: 'started' }, // not a string
      { code, stage: { toString: null } },
      {},
    ];
    for (const body of dropped) {
      // eslint-disable-next-line no-await-in-loop
      expect((await report(body)).status).toBe(204);
    }
    expect((await read(sam, code)).body.reports).toEqual([]);
  });

  it('keeps a reason only on a stop, from the fixed list, and drops unknown fields', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    await report({ code, stage: 'signing-in', reason: 'login-failed' });
    await report({
      code, stage: 'stopped', reason: 'free text here', platform: 'plan9', nodeMajor: 'v22', hostname: 'sams-mac',
    });
    const { reports } = (await read(sam, code)).body;
    expect(reports[0].reason).toBeUndefined();
    expect(reports[1].reason).toBe('unknown');
    expect(reports[1].platform).toBeUndefined();
    expect(reports[1].nodeMajor).toBeUndefined();
    expect(JSON.stringify(reports)).not.toContain('sams-mac');
  });

  it('keeps the last 20 reports', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    for (let i = 0; i < 25; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await report({ code, stage: i === 24 ? 'done' : 'started' });
    }
    const { reports } = (await read(sam, code)).body;
    expect(reports).toHaveLength(20);
    expect(reports[19].stage).toBe('done');
  });

  it('ignores a report for a code more than a week old', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    await DaemonSetupCode.updateOne({ code }, { $set: { createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) } });
    await report({ code, stage: 'started' });
    const row = await DaemonSetupCode.findOne({ code }).lean();
    expect(row.reports).toEqual([]);
  });
});

describe('reading the reports', () => {
  it('is for the code\'s owner only', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    await report({ code, stage: 'started' });
    expect((await read(await person(), code)).status).toBe(404);
    expect((await request(app).get(`/api/machines/setup-code/${code}`)).status).toBe(401);
  });
});
