// F668: on 2026-11-26 the prod event loop stalled 3-4 s at 15:00:12 and
// 15:00:22 with nothing else on the box. Every job that ran hourly or every
// 10/15 minutes fired on :00 together: the hourly summarizer, the social-feed
// sync, agent-event GC and the spend alarm, on top of the per-minute and
// five-minute passes. These tests pin the cron table so the sparse jobs (six
// or fewer runs in an hour) each own their minutes. Schedules are read through
// node-cron's own matcher, the code that decides when a job fires.
jest.mock('node-cron', () => ({
  ...jest.requireActual('node-cron'),
  schedule: jest.fn((expression, fn) => ({
    expression, fn, start: jest.fn(), stop: jest.fn(),
  })),
}));

const TimeMatcher = require('node-cron/src/time-matcher');
const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const AgentEventService = require('../../../services/agentEventService');

const minutesIn = (expression, hour) => {
  const matcher = new TimeMatcher(expression, 'UTC');
  const minutes = [];
  for (let m = 0; m < 60; m += 1) {
    if (matcher.match(new Date(Date.UTC(2026, 10, 26, hour, m, 0)))) minutes.push(m);
  }
  return minutes;
};

let expressions;
let jobs;
beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  cron.schedule.mockClear();
  scheduler.start();
  // Read here: the calls are cleared before each test.
  jobs = [...cron.schedule.mock.calls];
  expressions = jobs.map(([expression]) => expression);
  scheduler.stop();
});
afterAll(() => jest.restoreAllMocks());

describe('cron table (F668)', () => {
  it('registered the jobs this test reasons about', () => {
    expect(expressions.length).toBeGreaterThanOrEqual(20);
  });

  // F846: silent renewed deliveries are checked each minute; the full GC, which
  // does far more, keeps its ten-minute cadence.
  it('checks silent renewed deliveries every minute, without the full GC', async () => {
    const [job] = jobs.filter(([, fn]) => String(fn).includes('requeueSilentRenewed'));
    expect(job?.[0]).toBe('* * * * *');
    const requeue = jest.spyOn(AgentEventService, 'requeueSilentRenewed').mockResolvedValue(0);
    const collect = jest.spyOn(AgentEventService, 'garbageCollect').mockResolvedValue({});
    const uptime = jest.spyOn(process, 'uptime').mockReturnValue(179);
    await job[1]();
    expect(requeue).not.toHaveBeenCalled(); // clients renew first after a restart
    uptime.mockReturnValue(180);
    await job[1]();
    uptime.mockRestore();
    expect(requeue).toHaveBeenCalledTimes(1);
    expect(collect).not.toHaveBeenCalled();
  });

  it('no two sparse jobs start in the same minute, in any hour of the day', () => {
    for (let hour = 0; hour < 24; hour += 1) {
      const owner = new Map();
      expressions.forEach((expression, index) => {
        const minutes = minutesIn(expression, hour);
        if (minutes.length === 0 || minutes.length > 6) return;
        for (const m of minutes) {
          expect({ hour, minute: m, also: owner.get(m) || null, expression })
            .toEqual({ hour, minute: m, also: null, expression });
          owner.set(m, `${index}:${expression}`);
        }
      });
    }
  });

  it('no job that runs every hour, every 10 or every 15 minutes starts on :00', () => {
    expressions.forEach((expression) => {
      const perHour = Array.from({ length: 24 }, (_, h) => minutesIn(expression, h));
      const everyHour = perHour.every((ms) => ms.length > 0);
      const sparse = perHour.every((ms) => ms.length <= 6);
      if (!everyHour || !sparse) return;
      expect({ expression, onTheHour: perHour[0].includes(0) }).toEqual({ expression, onTheHour: false });
    });
  });

  it('keeps each moved job at its frequency, evenly spaced', () => {
    const { SPREAD_JOB_SCHEDULES } = scheduler;
    const expected = {
      summarizer: 1, externalFeed: 6, agentEventGc: 6, spendAlarm: 4,
    };
    for (const [name, count] of Object.entries(expected)) {
      const minutes = minutesIn(SPREAD_JOB_SCHEDULES[name], 3);
      expect({ name, count: minutes.length }).toEqual({ name, count });
      const gap = 60 / count;
      expect(minutes.slice(1).map((m, i) => m - minutes[i])).toEqual(Array(count - 1).fill(gap));
      expect(expressions).toContain(SPREAD_JOB_SCHEDULES[name]);
    }
  });

  // The kill test shortens this through AGENT_EVENT_GC_CRON; unset, it stays put.
  it('returns silent deliveries on the same minutes when the setting is unset', () => {
    expect(process.env.AGENT_EVENT_GC_CRON).toBeUndefined();
    expect(scheduler.SPREAD_JOB_SCHEDULES.agentEventGc).toBe('8,18,28,38,48,58 * * * *');
  });

  it('returns them on the schedule in the setting when there is one', () => {
    const often = '*/10 * * * * *';
    process.env.AGENT_EVENT_GC_CRON = often;
    try {
      jest.isolateModules(() => {
        const ownCron = require('node-cron');
        const own = require('../../../services/schedulerService');
        own.start();
        const asked = ownCron.schedule.mock.calls.map(([expression]) => expression);
        own.stop();
        expect(asked).toContain(often);
        expect(asked).not.toContain('8,18,28,38,48,58 * * * *');
      });
    } finally {
      delete process.env.AGENT_EVENT_GC_CRON;
    }
  });
});
