// Unit test for SchedulerService.dispatchPodSummaryRequests chunking
// (#454 follow-up). The previous bare Promise.all fanned out all
// installations in a single tick — see project-2026-05-26-pg-pool-
// exhaustion-incident memory for the live incident this prevents.

jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn().mockResolvedValue({ _id: 'evt' }),
}));

jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: {
    find: jest.fn(),
  },
}));

jest.mock('../../../services/summaryFreshness', () => ({
  summaryBotUserIds: jest.fn(async () => new Set()),
  hasUnsummarisedMessages: jest.fn(async () => true),
}));

const AgentEventService = require('../../../services/agentEventService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
// schedulerService is exported as `new SchedulerService()` instance via
// CJS compat (`module.exports = exports["default"]`). The class lives
// on `.constructor` of that instance — same pattern routes/summaries.ts
// uses to access SchedulerService.runSummarizer.
const schedulerServiceInstance = require('../../../services/schedulerService');
const SchedulerService = schedulerServiceInstance.constructor;

const makeFindChain = (installations) => {
  const lean = jest.fn().mockResolvedValue(installations);
  const select = jest.fn().mockReturnValue({ lean });
  AgentInstallation.find.mockReturnValue({ select });
};

describe('SchedulerService.dispatchPodSummaryRequests chunking', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SUMMARIZER_FANOUT_BATCH_SIZE: '10',
      SUMMARIZER_FANOUT_BATCH_PAUSE_MS: '0',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['0', []],
    ['', [500]],
    [undefined, [500]],
    ['invalid', [500]],
    ['7', [7]],
  ])('uses the expected pause between batches for %s', async (pause, delays) => {
    if (pause === undefined) {
      delete process.env.SUMMARIZER_FANOUT_BATCH_PAUSE_MS;
    } else {
      process.env.SUMMARIZER_FANOUT_BATCH_PAUSE_MS = pause;
    }
    makeFindChain(Array.from({ length: 11 }, (_, i) => ({ podId: i })));
    const timer = jest.spyOn(global, 'setTimeout').mockImplementation((resolve) => resolve());

    await SchedulerService.dispatchPodSummaryRequests();

    expect(timer.mock.calls.map(([, delay]) => delay)).toEqual(delays);
  });

  it.each([['0', 10], ['-2', 1]])('uses a positive batch size for %s', async (size, step) => {
    process.env.SUMMARIZER_FANOUT_BATCH_SIZE = size;
    const installs = Array.from({ length: 11 }, (_, i) => ({ podId: i }));
    const slice = jest.spyOn(installs, 'slice').mockImplementation((start, end) => {
      expect(end - start).toBeGreaterThan(0);
      return Array.prototype.slice.call(installs, start, end);
    });
    makeFindChain(installs);

    expect(await SchedulerService.dispatchPodSummaryRequests()).toEqual({ enqueued: 11 });
    expect(slice).toHaveBeenNthCalledWith(1, 0, step);
  });

  it('returns 0 enqueued when no installations exist', async () => {
    makeFindChain([]);
    const result = await SchedulerService.dispatchPodSummaryRequests();
    expect(result).toEqual({ enqueued: 0 });
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  it('enqueues every installation when count <= batch size', async () => {
    const installs = Array.from({ length: 5 }, (_, i) => ({ podId: `pod-${i}`, instanceId: 'default' }));
    makeFindChain(installs);
    const result = await SchedulerService.dispatchPodSummaryRequests();
    expect(result).toEqual({ enqueued: 5 });
    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(5);
  });

  it('chunks the fanout when count exceeds batch size (no all-at-once burst)', async () => {
    const installs = Array.from({ length: 60 }, (_, i) => ({ podId: `pod-${i}`, instanceId: 'default' }));
    makeFindChain(installs);

    // Snapshot the order of calls so we can verify they came in
    // batches, not one big Promise.all over 60 items. With
    // BATCH_PAUSE_MS=0 each batch still awaits its Promise.all before
    // the next batch starts — verified by call ordering.
    const callOrder = [];
    AgentEventService.enqueue.mockImplementation(async ({ podId }) => {
      callOrder.push(String(podId));
      return { _id: 'evt' };
    });

    const result = await SchedulerService.dispatchPodSummaryRequests();
    expect(result).toEqual({ enqueued: 60 });
    expect(callOrder).toHaveLength(60);
    // First 10 calls should be the first batch (pod-0 through pod-9),
    // demonstrating sequential batching. With a single Promise.all over
    // all 60 the order is non-deterministic.
    expect(callOrder.slice(0, 10)).toEqual(
      Array.from({ length: 10 }, (_, i) => `pod-${i}`),
    );
    expect(callOrder.slice(10, 20)).toEqual(
      Array.from({ length: 10 }, (_, i) => `pod-${10 + i}`),
    );
  });

  it('forwards trigger + windowMinutes options into the payload', async () => {
    makeFindChain([{ podId: 'pod-x', instanceId: 'default' }]);
    await SchedulerService.dispatchPodSummaryRequests({ trigger: 'manual-test', windowMinutes: 15 });
    expect(AgentEventService.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'commonly-bot',
      podId: 'pod-x',
      type: 'summary.request',
      payload: expect.objectContaining({
        trigger: 'manual-test',
        windowMinutes: 15,
      }),
    }));
  });
});
