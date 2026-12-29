// F850: the pass over records about a person runs every day, and only counts
// until the deployment sets PERSON_RECORD_RETENTION_APPLY to exactly 'true'.
jest.mock('node-cron', () => ({
  schedule: jest.fn((expression, task, options) => ({
    expression, task, options, start: jest.fn(), stop: jest.fn(),
  })),
}));
jest.mock('../../../services/personRecordRetention', () => ({
  expirePersonRecords: jest.fn(async ({ apply }) => ({
    cutoff: new Date(0), applied: apply, counts: { securityLog: 2, podVisits: 0 }, failed: [],
  })),
}));

const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const { expirePersonRecords } = require('../../../services/personRecordRetention');

const NAME = 'PERSON_RECORD_RETENTION_APPLY';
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

  it.each([[undefined, false], ['false', false], ['TRUE', false], ['1', false], ['true', true]])(
    'with the switch %p, the daily pass runs with apply=%p',
    async (value, apply) => {
      if (value === undefined) delete process.env[NAME];
      else process.env[NAME] = value;
      scheduler.start();
      expect(job().options).toMatchObject({ scheduled: false });
      expect(job().start).toHaveBeenCalledTimes(1);
      expect(expirePersonRecords).not.toHaveBeenCalled();
      await job().task();
      expect(expirePersonRecords).toHaveBeenCalledWith({ apply });
      expect(log).toHaveBeenCalledWith(expect.stringMatching(
        new RegExp(`^\\[person-records\\] ${apply ? 'deleted' : 'would delete'} securityLog=2 podVisits=0 failed=none cutoff=`),
      ));
    },
  );
});
