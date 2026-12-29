jest.mock('node-cron', () => ({
  schedule: jest.fn((expression, tick) => ({ expression, tick, start: jest.fn(), stop: jest.fn() })),
}));
jest.mock('../../../services/assignedTaskWakeService', () => ({
  dispatchAssignedTaskWakes: jest.fn().mockResolvedValue({ eligible: 0, woken: 0 }),
}));
jest.mock('../../../services/taskOwedWakes', () => ({ sendDueWakes: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/messageOwedWakes', () => ({ sendDueMessageWakes: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/accountDeletionService', () => ({
  sweepAccountDeletions: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../services/slackInboundRetryService', () => ({
  sweepSlackInboundRetries: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../../services/messageClaimHandoffService', () => ({
  passOnUnheard: jest.fn().mockResolvedValue({ due: 0, passedOn: 0 }),
}));
jest.mock('../../../services/heldWakePassService', () => ({
  runHeldWakePass: jest.fn().mockResolvedValue({}),
}));
const { runHeldWakePass } = require('../../../services/heldWakePassService');
const { passOnUnheard } = require('../../../services/messageClaimHandoffService');
const { sweepAccountDeletions } = require('../../../services/accountDeletionService');
const { sweepSlackInboundRetries } = require('../../../services/slackInboundRetryService');
const { sendDueWakes } = require('../../../services/taskOwedWakes');
const { sendDueMessageWakes } = require('../../../services/messageOwedWakes');
const cron = require('node-cron');
const scheduler = require('../../../services/schedulerService');
const AgentEventService = require('../../../services/agentEventService');
const { dispatchAssignedTaskWakes } = require('../../../services/assignedTaskWakeService');

it('starts the assigned-row dispatcher on the one-minute clock and stops it with the scheduler', async () => {
  jest.useFakeTimers();
  const heartbeat = jest.spyOn(scheduler.constructor, 'dispatchScheduledAgentHeartbeats').mockResolvedValue({});
  const requeue = jest.spyOn(AgentEventService, 'requeueSilentRenewed').mockResolvedValue(0);
  try {
    scheduler.start();
    const minuteJobs = cron.schedule.mock.results.map((result) => result.value)
      .filter((job) => job.expression === '* * * * *');
    for (const job of minuteJobs) {
      expect(job.start).toHaveBeenCalledTimes(1);
      await job.tick();
    }
    expect(dispatchAssignedTaskWakes).toHaveBeenCalledTimes(1);
    expect(sendDueWakes).toHaveBeenCalledTimes(1);
    expect(sendDueMessageWakes).toHaveBeenCalledTimes(1);
    expect(sweepAccountDeletions).toHaveBeenCalledTimes(1);
    expect(sweepSlackInboundRetries).toHaveBeenCalledTimes(1);
    expect(passOnUnheard).toHaveBeenCalledTimes(1);
    expect(runHeldWakePass).toHaveBeenCalledTimes(1);
    scheduler.stop();
    expect(minuteJobs.every((job) => job.stop.mock.calls.length === 1)).toBe(true);
  } finally {
    scheduler.stop();
    heartbeat.mockRestore();
    requeue.mockRestore();
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});
