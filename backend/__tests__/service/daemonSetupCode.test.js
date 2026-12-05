/**
 * F693. Setup that stops on a person's computer leaves the page guessing: a
 * stop before `commonly login` reaches nothing on the server. The page now
 * mints a setup code for the copied line, and `daemon setup --code` reports
 * fixed stages and stop reasons against it with no sign-in, which the owner's
 * page reads back.
 *
 * Through the real routes: mint, report, read. People are real Mongo users;
 * the codes and reports are the shipped migration on pg-mem (ADR-034 D4).
 */
jest.mock('../../config/db-pg', () => {
  // eslint-disable-next-line global-require
  const { newDb, DataType } = require('pg-mem');
  const db = newDb();
  // A mint holds the person's advisory lock; pg-mem runs one query at a time,
  // so the lock itself is real-Postgres only (daemonSetupCode.realPg.test.js).
  db.public.registerFunction({
    name: 'pg_advisory_xact_lock',
    args: [DataType.integer, DataType.integer],
    returns: DataType.integer,
    implementation: () => 1,
  });
  const { Pool } = db.adapters.createPg();
  return { pool: new Pool() };
});

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const dbPg = require('../../config/db-pg');
const { setupMongoDb, closeMongoDb, generateTestToken } = require('../utils/testUtils');
const User = require('../../models/User');

const { pool } = dbPg;
const MIGRATION = fs.readFileSync(path.join(__dirname, '../../config/migrations/0031_daemon_setup_codes.sql'), 'utf8');
const DAY = 24 * 60 * 60 * 1000;
const age = (code, ms) => pool.query('UPDATE daemon_setup_codes SET created_at = $2 WHERE code = $1', [code, new Date(Date.now() - ms)]);
const reportRows = async (code) => (await pool.query('SELECT stage FROM daemon_setup_reports WHERE code = $1', [code])).rows;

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

beforeAll(async () => {
  await setupMongoDb();
  await pool.query(MIGRATION);
});
afterAll(closeMongoDb);
beforeEach(async () => {
  await pool.query('DELETE FROM daemon_setup_reports');
  await pool.query('DELETE FROM daemon_setup_codes');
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

    await age(first.body.code, 25 * 60 * 60 * 1000);
    const next = await mint(sam);
    expect(next.body.code).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(next.body.code).not.toBe(first.body.code);

    const other = await mint(await person());
    expect(other.body.code).not.toBe(next.body.code);
  });

  it('a new code sweeps codes and reports past the week, and keeps younger ones', async () => {
    const sam = await person();
    const { code: old } = (await mint(sam)).body;
    await report({ code: old, stage: 'started' });
    await pool.query('UPDATE daemon_setup_reports SET at = $2 WHERE code = $1', [old, new Date(Date.now() - 8 * DAY)]);
    await age(old, 8 * DAY);
    const { code: young } = (await mint(await person())).body;
    await report({ code: young, stage: 'started' });

    const fresh = (await mint(sam)).body.code;
    expect(fresh).not.toBe(old);
    expect((await read(sam, old)).status).toBe(404);
    expect(await reportRows(old)).toEqual([]);
    expect(await reportRows(young)).toHaveLength(1);
  });

  it('on an instance without Postgres, minting answers 503 with its code, and a report is still 204', async () => {
    const sam = await person();
    const real = dbPg.pool;
    dbPg.pool = null;
    try {
      const res = await mint(sam);
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ code: 'setup_code_store_unavailable' });
      expect((await report({ code: 'AAAAAAAAAAAAAAAA', stage: 'started' })).status).toBe(204);
    } finally {
      dbPg.pool = real;
    }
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
    await age(code, 8 * DAY);
    await report({ code, stage: 'started' });
    expect(await reportRows(code)).toEqual([]);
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

  it('a code past its week reads as gone, even with no mint since to sweep it', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    await report({ code, stage: 'started' });
    expect((await read(sam, code)).status).toBe(200);
    await age(code, 8 * DAY);
    expect((await read(sam, code)).status).toBe(404);
  });

  // The route answers 204 before it writes, so a report that arrived later can
  // be stored first. The owner still reads them in the order they arrived.
  it('keeps the order reports arrived in when a later one is stored first', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    const { recordSetupReport, setupReportsFor } = require('../../services/daemonSetupCode');
    const realQuery = pool.query.bind(pool);
    let releaseFirst;
    const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
    let held = false;
    const spy = jest.spyOn(pool, 'query').mockImplementation(async (text, values) => {
      if (!held && String(text).startsWith('SELECT 1 AS ok FROM daemon_setup_codes')) {
        held = true;
        await firstHeld;
      }
      return realQuery(text, values);
    });
    try {
      const started = recordSetupReport(code, { stage: 'started', at: new Date(Date.now() - 1000) });
      await recordSetupReport(code, { stage: 'done', at: new Date() });
      releaseFirst();
      await started;
    } finally {
      spy.mockRestore();
    }
    expect((await realQuery('SELECT stage FROM daemon_setup_reports WHERE code = $1 ORDER BY id', [code])).rows
      .map((row) => row.stage)).toEqual(['done', 'started']);
    expect((await setupReportsFor(String(sam._id), code)).map((r) => r.stage)).toEqual(['started', 'done']);
  });

  it('trims to the newest 20 by arrival, not by when each was stored', async () => {
    const sam = await person();
    const { code } = (await mint(sam)).body;
    const { recordSetupReport, setupReportsFor } = require('../../services/daemonSetupCode');
    const base = Date.now() - 60_000;
    // Stored newest first: the oldest by arrival get the highest ids.
    for (let i = 24; i >= 0; i -= 1) {
      // eslint-disable-next-line no-await-in-loop
      await recordSetupReport(code, { stage: i === 24 ? 'done' : 'started', at: new Date(base + i * 1000) });
    }
    const reports = await setupReportsFor(String(sam._id), code);
    expect(reports).toHaveLength(20);
    expect(reports[0].at.getTime()).toBe(base + 5 * 1000);
    expect(reports[19].stage).toBe('done');
  });
});
