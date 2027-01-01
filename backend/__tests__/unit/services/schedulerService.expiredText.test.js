// A server's first cleanup runs 8 seconds after it starts, and what it removes is
// gone for good. So the start says what will go, and that pass says what went.
jest.mock('node-cron', () => ({
  schedule: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })),
}));

const AgentEventService = require('../../../services/agentEventService');
const externalFeedService = require('../../../services/externalFeedService');
const scheduler = require('../../../services/schedulerService');

const FROM = 'AGENT_EVENT_CLEAR_EXPIRED_TEXT_FROM';
const KEEP = 'AGENT_EVENT_KEEP_EXPIRED_TEXT_PODS';

describe('scheduler: the text of expired events', () => {
  const before = { [FROM]: process.env[FROM], [KEEP]: process.env[KEEP] };
  let log;
  let warn;
  beforeEach(() => {
    jest.useFakeTimers();
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env[KEEP];
  });
  afterEach(() => {
    scheduler.stop();
    jest.clearAllTimers();
    jest.useRealTimers();
    Object.entries(before).forEach(([name, value]) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  });

  it('the start names the date and the number of pods left alone', () => {
    process.env[FROM] = '2026-01-31T00:00:00Z';
    process.env[KEEP] = '64b7f0a1c2d3e4f5a6b7c8d9';
    scheduler.start();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[agent-event\] .*2026-01-31T00:00:00\.000Z.*: 1$/));
  });

  it('the start warns when no text will go', () => {
    delete process.env[FROM];
    scheduler.start();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${FROM} is not set`));
  });

  it('the first pass after a start says what it removed', async () => {
    const collect = jest.spyOn(AgentEventService, 'garbageCollect')
      .mockResolvedValue({ totalDeleted: 0, expiredPending: 0, expiredTextCleared: 3 });
    jest.spyOn(scheduler.constructor, 'runStartupSummarizer').mockResolvedValue(undefined);
    jest.spyOn(externalFeedService, 'syncExternalFeeds').mockResolvedValue(undefined);
    scheduler.start();
    await jest.advanceTimersByTimeAsync(8001);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('Agent event GC removed the text of 3 expired event(s)');
  });
});
