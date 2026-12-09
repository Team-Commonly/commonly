import { recordByoStep, recordByoStepOnce, resetByoStepsForTest } from '../utils/byoTelemetry';
import { resetUsageEventsForTest, setUsageEventsEnabled } from '../utils/usageEvents';

const post = jest.fn();
const api = { post } as unknown as Parameters<typeof recordByoStep>[0];

beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({});
  resetByoStepsForTest();
  resetUsageEventsForTest();
});

const setDoNotTrack = (value: string | undefined) => {
  Object.defineProperty(window.navigator, 'doNotTrack', { value, configurable: true });
};
afterEach(() => setDoNotTrack(undefined));

// F750: a step is usage data, so it isn't sent once the page knows usage data
// is off. The invite dismissal is the person's choice and is always sent.
describe.each([
  ['usage data switched off', () => setUsageEventsEnabled(false)],
  ['Do Not Track', () => setDoNotTrack('1')],
])('with %s', (_why, turnOff) => {
  test('a step is not sent, and a dismissal is', () => {
    turnOff();
    recordByoStep(api, 'page-viewed');
    recordByoStep(api, 'mcp-command-copied', { setupOs: 'mac', listenerAvailable: true, copyType: 'mcp-claude' });
    recordByoStepOnce(api, 'invite-card-shown', 'maya');
    recordByoStepOnce(api, 'byo-offer-shown', 'maya');
    recordByoStep(api, 'invite-card-dismissed');
    expect(post.mock.calls).toEqual([['/api/stats/byo-step', { step: 'invite-card-dismissed' }]]);
  });
});

test('before the setting is known, steps are sent and the server decides', () => {
  recordByoStep(api, 'page-viewed');
  expect(post).toHaveBeenCalledWith('/api/stats/byo-step', { step: 'page-viewed' });
});

test('a step skipped while usage data was off is sent once it is turned on', () => {
  setUsageEventsEnabled(false);
  recordByoStepOnce(api, 'invite-card-shown', 'maya');
  expect(post).not.toHaveBeenCalled();
  setUsageEventsEnabled(true);
  recordByoStepOnce(api, 'invite-card-shown', 'maya');
  expect(post.mock.calls).toEqual([['/api/stats/byo-step', { step: 'invite-card-shown' }]]);
});

test('a surface step is sent once per page load, each step on its own', () => {
  recordByoStepOnce(api, 'invite-card-shown', 'maya');
  recordByoStepOnce(api, 'invite-card-shown', 'maya');
  recordByoStepOnce(api, 'byo-offer-shown', 'maya');
  expect(post.mock.calls).toEqual([
    ['/api/stats/byo-step', { step: 'invite-card-shown' }],
    ['/api/stats/byo-step', { step: 'byo-offer-shown' }],
  ]);
});

test('a failed ping never throws into the caller', async () => {
  post.mockRejectedValue(new Error('offline'));
  expect(() => recordByoStep(api, 'invite-card-dismissed')).not.toThrow();
  await Promise.resolve();
});

test('switching accounts in the same page load sends the step once for each person', () => {
  recordByoStepOnce(api, 'invite-card-shown', 'maya');
  recordByoStepOnce(api, 'invite-card-shown', 'jordan');
  recordByoStepOnce(api, 'invite-card-shown', 'jordan');
  expect(post).toHaveBeenCalledTimes(2);
});

test('a step stays suppressed while in flight and is retried after a failed POST', async () => {
  let reject: (e: Error) => void = () => undefined;
  post.mockReturnValueOnce(new Promise((_, r) => { reject = r; }));
  recordByoStepOnce(api, 'byo-offer-shown', 'maya');
  recordByoStepOnce(api, 'byo-offer-shown', 'maya');
  expect(post).toHaveBeenCalledTimes(1);
  reject(new Error('offline'));
  await new Promise((r) => setTimeout(r, 0));
  recordByoStepOnce(api, 'byo-offer-shown', 'maya');
  expect(post).toHaveBeenCalledTimes(2);
});
