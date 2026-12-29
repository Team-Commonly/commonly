// A heartbeat interval is a number. One install whose stored settings can't be
// read is skipped; every install after it still runs, unread wakes included.
jest.mock('jsonwebtoken', () => ({
  sign: ({ id }) => `test-token:${id}`,
  verify: (token) => ({ id: token.replace('test-token:', '') }),
}));

const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentEvent = require('../../../models/AgentEvent');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentEventService = require('../../../services/agentEventService');
const { heartbeatIntervalMinutes, invalidMinutes } = require('../../../services/configMinutes');
const { configWriteRefusal } = require('../../../services/configWriteGuard');
const { dispatchSchedules } = require('../../../services/agentScheduleService');
const SchedulerService = require('../../../services/schedulerService').constructor;

const NOW = new Date('2026-08-21T08:00:00.000Z');
const ago = (minutes) => new Date(NOW.getTime() - minutes * 60000);
const NOT_A_NUMBER = { toString: 'x' };

describe('a heartbeat interval must be a number', () => {
  let enqueue;

  beforeAll(async () => { await setupMongoDb(); });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(SchedulerService, 'buildHeartbeatActivityHint').mockResolvedValue(null);
    enqueue = jest.spyOn(AgentEventService, 'enqueue').mockResolvedValue({ _id: 'event' });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearMongoDb();
  });

  const install = async (agentName, config, extra = {}) => {
    const scope = { agentName, instanceId: 'default', podId: new mongoose.Types.ObjectId() };
    await AgentInstallation.collection.insertOne({
      ...scope, status: 'active', version: '1.0.0', installedBy: new mongoose.Types.ObjectId(), config, ...extra,
    });
    return { agentName, instanceId: 'default', podId: extra.podId || scope.podId };
  };
  // Its last heartbeat was two hours ago, so the next one is due.
  const beating = async (agentName, everyMinutes) => {
    const scope = await install(agentName, { heartbeat: { enabled: true, everyMinutes } });
    await AgentEvent.collection.insertOne({ ...scope, type: 'heartbeat', status: 'acked', attempts: 0, createdAt: ago(120) });
  };
  const unread = async (agentName, config) => {
    const scope = await install(agentName, config);
    await AgentEvent.collection.insertOne({
      ...scope, type: 'message.posted', status: 'pending', deliveryMode: 'digest', attempts: 0, createdAt: ago(90),
    });
  };
  const woken = () => enqueue.mock.calls.map(([event]) => event.agentName).sort();
  const run = () => SchedulerService.dispatchScheduledAgentHeartbeats({ now: NOW, respectIntervals: true });

  it('runs every heartbeat and unread wake when a stored interval is not a number', async () => {
    await beating('first', 60);
    await beating('middle', NOT_A_NUMBER);
    await beating('last', 60);
    await unread('reader', { digestWake: { afterMinutes: NOT_A_NUMBER } });
    await unread('reader-two', {});

    expect((await run()).enqueued).toBe(5);
    expect(woken()).toEqual(['first', 'last', 'middle', 'reader', 'reader-two']);
  });

  it('skips an install whose check fails, logs it once and runs the rest', async () => {
    await beating('first', 60);
    await beating('odd-one', 60);
    await beating('odd-two', 60);
    await beating('last', 60);
    await unread('reader', {});
    const real = SchedulerService.resolveHeartbeatIntervalMinutes;
    jest.spyOn(SchedulerService, 'resolveHeartbeatIntervalMinutes').mockImplementation((row) => {
      if (row.agentName.startsWith('odd')) throw new TypeError('unreadable');
      return real(row);
    });

    expect((await run()).enqueued).toBe(3);
    expect(woken()).toEqual(['first', 'last', 'reader']);
    expect(console.error.mock.calls.filter((line) => line.join(' ').includes('heartbeat check failed'))).toHaveLength(1);
  });

  it('runs the unread wakes before it raises a failed heartbeat', async () => {
    await beating('first', 60);
    await unread('reader', {});
    enqueue.mockImplementation(async (event) => {
      if (event.agentName === 'first') throw new Error('not queued');
      return { _id: 'event' };
    });

    await expect(run()).rejects.toThrow('not queued');
    expect(woken()).toEqual(['first', 'reader']);
  });

  it('an unread wake that fails or can\'t be read does not stop the others', async () => {
    await unread('first', {});
    await unread('odd-runtime', { runtime: { runtimeType: NOT_A_NUMBER } });
    await unread('odd-wait', {});
    await unread('last', {});
    const real = SchedulerService.resolveDigestWakeAfterMinutes;
    jest.spyOn(SchedulerService, 'resolveDigestWakeAfterMinutes').mockImplementation((row) => {
      if (row.agentName === 'odd-wait') throw new TypeError('unreadable');
      return real(row);
    });
    enqueue.mockRejectedValueOnce(new Error('not queued'));

    await expect(SchedulerService.dispatchUnreadDigestHeartbeats(NOW)).rejects.toThrow('not queued');
    expect(woken()).toEqual(['first', 'last']);
  });

  it('logs the heartbeat failure when the unread pass fails too', async () => {
    await beating('first', 60);
    enqueue.mockRejectedValue(new Error('not queued'));
    jest.spyOn(SchedulerService, 'dispatchUnreadDigestHeartbeats').mockRejectedValue(new Error('unread down'));

    await expect(run()).rejects.toThrow('unread down');
    expect(console.error.mock.calls.filter((line) => line.join(' ').includes('heartbeat dispatch failed'))).toHaveLength(1);
  });

  it('checking one group fails without stopping the wakes after it', async () => {
    await unread('first', {});
    await unread('last', {});
    jest.spyOn(SchedulerService, 'findDigestWakeBlockers').mockRejectedValue(new Error('batch down'));
    jest.spyOn(AgentEvent, 'exists').mockRejectedValueOnce(new Error('check down'));

    await expect(SchedulerService.dispatchUnreadDigestHeartbeats(NOW)).rejects.toThrow('check down');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('holds an unread wake when the runtime its other install holds can\'t be read', async () => {
    await unread('two-pods', {});
    await install('two-pods', { runtime: { runtimeType: NOT_A_NUMBER } });
    await unread('reader', {});

    expect(await SchedulerService.dispatchUnreadDigestHeartbeats(NOW)).toBe(1);
    expect(woken()).toEqual(['reader']);
  });

  it('a daily job runs when the install before it can\'t be read', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const schedule = { enabled: true, time: '08:00', timezone: 'UTC', prompt: 'Post the count.' };
    await install('odd-job', { schedule, runtime: { runtimeType: NOT_A_NUMBER } });
    await install('daily', { schedule, runtime: { runtimeType: 'local-cli' } });

    expect(await dispatchSchedules(NOW)).toBe(1);
    expect(woken()).toEqual(['daily']);
  });

  it('the admin page and the settings page read it as the default', async () => {
    const person = await User.create({
      username: 'interval-admin', email: 'interval-admin@test.com', password: 'Password123!', role: 'admin', verified: true,
    });
    const pod = await Pod.create({ name: 'interval', type: 'team', createdBy: person._id, members: [person._id] });
    await install('paged', { heartbeat: { enabled: true, everyMinutes: NOT_A_NUMBER } }, { podId: pod._id, installedBy: person._id });
    const app = express();
    app.use('/api/admin/agents/events', require('../../../routes/admin/agentEvents'));
    app.use('/api/registry', require('../../../routes/registry/manage-settings'));
    const get = (path) => request(app).get(path).set('Authorization', `Bearer test-token:${person._id}`);

    const events = await get('/api/admin/agents/events').expect(200);
    expect(events.body.heartbeatInstallations.map((row) => row.everyMinutes)).toEqual([60]);
    const settings = await get('/api/registry/agents/paged/manage-settings').expect(200);
    expect(settings.body.installations.map((row) => row.heartbeatMinutes)).toEqual([60]);
  });

  it('reads a number or text, and nothing else', () => {
    expect([30, '30', 0, -5, 5000, 0.5, 'soon', true, [30], NOT_A_NUMBER, null, undefined].map(heartbeatIntervalMinutes))
      .toEqual([30, 30, 60, 60, 1440, 1, 60, 60, 60, 60, 60, 60]);
  });

  it('refuses anything else in a config a request sends', () => {
    const interval = (everyMinutes) => ({ heartbeat: { enabled: true, everyMinutes } });
    [undefined, null, {}, interval(undefined), interval(null), interval(30), interval('30'), { digestWake: { afterMinutes: 90 } }]
      .forEach((config) => expect(invalidMinutes(config)).toBeNull());
    [NOT_A_NUMBER, {}, [30], true, 'soon'].forEach((value) => {
      expect(invalidMinutes(interval(value))).toEqual({
        error: 'A heartbeat interval must be a number of minutes.', fields: ['config.heartbeat.everyMinutes'],
      });
      expect(invalidMinutes({ digestWake: { afterMinutes: value } }).fields).toEqual(['config.digestWake.afterMinutes']);
    });
    // The agent config route asks this of an admin's request too.
    expect(configWriteRefusal({ requested: interval(NOT_A_NUMBER), targets: [{}], isInstanceAdmin: true }))
      .toMatchObject({ code: 'invalid_config', status: 400, fields: ['config.heartbeat.everyMinutes'] });
  });
});
