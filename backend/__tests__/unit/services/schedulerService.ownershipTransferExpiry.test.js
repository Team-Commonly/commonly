// F659: an hourly job at :29 carries on handovers whose accept stopped partway,
// shows the recipient any offer whose card is missing, and expires offers past
// their date. Without the job nothing does any of that, so this test fails if
// the job stops being registered, stops being started, or stops calling the
// service.
jest.mock('node-cron', () => ({
  schedule: jest.fn((expression, task, options) => ({
    expression, task, options, start: jest.fn(), stop: jest.fn(),
  })),
}));
jest.mock('../../../services/ownershipTransferService', () => ({
  expireTransfers: jest.fn(async () => 0),
}));

const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const ownershipTransferService = require('../../../services/ownershipTransferService');

const SCHEDULE = '29 * * * *';
const jobs = () => cron.schedule.mock.results.map((r) => r.value).filter((job) => job.expression === SCHEDULE);

describe('scheduler: the hourly handover job (F659)', () => {
  afterEach(() => {
    scheduler.stop();
    cron.schedule.mockClear();
    ownershipTransferService.expireTransfers.mockClear();
  });

  it('is scheduled at :29 UTC and started with the scheduler', () => {
    expect(scheduler.SPREAD_JOB_SCHEDULES.ownershipTransferExpiry).toBe(SCHEDULE);
    scheduler.start();
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0].options).toMatchObject({ scheduled: false, timezone: 'UTC' });
    expect(jobs()[0].start).toHaveBeenCalled();
  });

  it('runs the handover sweep on each tick, and a failed sweep does not throw out of the tick', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      scheduler.start();
      expect(ownershipTransferService.expireTransfers).not.toHaveBeenCalled();
      await jobs()[0].task();
      expect(ownershipTransferService.expireTransfers).toHaveBeenCalledTimes(1);
      ownershipTransferService.expireTransfers.mockRejectedValueOnce(new Error('store down'));
      await expect(jobs()[0].task()).resolves.toBeUndefined();
      expect(ownershipTransferService.expireTransfers).toHaveBeenCalledTimes(2);
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });
});
