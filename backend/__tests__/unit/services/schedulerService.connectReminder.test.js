// The finish-connecting reminder rides the waiting-owner email's five-minute
// job. The service's own tests call the sweep directly, so this one runs the job.
jest.mock('node-cron', () => ({
  ...jest.requireActual('node-cron'),
  schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
}));
jest.mock('../../../services/waitingOwnerEmailService', () => ({ sweepWaitingOwnerEmails: jest.fn() }));
jest.mock('../../../services/connectReminderService', () => ({ sweepConnectReminders: jest.fn() }));

const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const { sweepWaitingOwnerEmails } = require('../../../services/waitingOwnerEmailService');
const { sweepConnectReminders } = require('../../../services/connectReminderService');

const NOTHING = { scanned: 0, sent: 0, skipped: 0, failed: 0 };
let job;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  sweepWaitingOwnerEmails.mockReset().mockResolvedValue(NOTHING);
  sweepConnectReminders.mockReset().mockResolvedValue(NOTHING);
  cron.schedule.mockClear();
  scheduler.start();
  const jobs = cron.schedule.mock.calls.filter(([, fn]) => String(fn).includes('sweepConnectReminders'));
  scheduler.stop();
  expect(jobs).toHaveLength(1);
  expect(jobs[0][0]).toBe('*/5 * * * *');
  [[, job]] = jobs;
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['beside the waiting-owner email', () => {}],
  ['also when the waiting-owner email fails', () => sweepWaitingOwnerEmails.mockRejectedValue(new Error('down'))],
])('the five-minute job runs the reminder %s', async (_when, arrange) => {
  arrange();
  await job();
  expect(sweepWaitingOwnerEmails).toHaveBeenCalledTimes(1);
  expect(sweepConnectReminders).toHaveBeenCalledTimes(1);
});

test('a reminder that fails doesn\'t fail the job', async () => {
  sweepConnectReminders.mockRejectedValue(new Error('down'));
  await expect(job()).resolves.toBeUndefined();
});
