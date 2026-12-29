// F850: the pass over records about a person runs every day. It deletes only
// what was made since PERSON_RECORDS_END_FROM, so without a valid one it counts.
jest.mock('node-cron', () => ({
  schedule: jest.fn((expression, task, options) => ({
    expression, task, options, start: jest.fn(), stop: jest.fn(),
  })),
}));
jest.mock('../../../services/personRecordRetention', () => ({
  personRecordsEndFrom: jest.requireActual('../../../services/personRecordRetention').personRecordsEndFrom,
  expirePersonRecords: jest.fn(async ({ from }) => ({
    cutoff: new Date(0), from, deleted: from ? { securityLog: 2 } : {}, waiting: { securityLog: 5 }, failed: [],
  })),
}));

const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const { expirePersonRecords } = require('../../../services/personRecordRetention');

const NAME = 'PERSON_RECORDS_END_FROM';
const job = () => cron.schedule.mock.results.map((r) => r.value).find((j) => j.expression === '37 4 * * *');

describe('scheduler: records about a person', () => {
  const original = process.env[NAME];
  let log;
  beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => {
    scheduler.stop();
    cron.schedule.mockClear();
    expirePersonRecords.mockClear();
    log.mockRestore();
    if (original === undefined) delete process.env[NAME];
    else process.env[NAME] = original;
  });

  it.each([
    [undefined, null, 'nothing', 'not set'],
    ['true', null, 'nothing', 'not set'],
    ['2026-12-31T00:00:00Z', new Date('2026-12-31T00:00:00Z'), 'securityLog=2', '2026-12-31T00:00:00.000Z'],
  ])('with the start date %p, the daily pass runs from %p', async (value, from, deleted, logged) => {
    if (value === undefined) delete process.env[NAME];
    else process.env[NAME] = value;
    scheduler.start();
    expect(job().options).toMatchObject({ scheduled: false });
    expect(job().start).toHaveBeenCalledTimes(1);
    expect(expirePersonRecords).not.toHaveBeenCalled();
    await job().task();
    expect(expirePersonRecords).toHaveBeenCalledWith({ from });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(
      `[person-records] deleted ${deleted}; older, only counted securityLog=5; from=${logged} failed=none cutoff=`,
    ));
  });
});
