/**
 * F877: what a run loop remembers while its agent's Commonly tools aren't ready.
 * The wait as a whole is in tools-wait-run-loop.test.mjs.
 */
import { jest } from '@jest/globals';
import { commonlyMcpServer } from '../src/lib/default-environment.js';
import { STALE_LOCK_MS, WARM_RESULTS, publicMcpUnavailableError, resolveHomeDir } from '../src/lib/mcp-home.js';
import {
  TOOLS_PREPARE_EVERY_MS, canGoToAnother, createToolsWait, mayAnswerLater, repeatedCheckIns, toolsToWaitFor,
} from '../src/lib/tools-wait.js';

const OURS = commonlyMcpServer();
const MINUTE = 60 * 1000;

describe('which refused turn waits for its tools', () => {
  const pinned = { ...OURS, command: ['npx', '-y', '@commonlyai/mcp@0.3.70'] };
  const own = { ...OURS, command: ['node', '/srv/my-commonly-mcp.js'] };
  const refused = publicMcpUnavailableError(['commonly']);

  test('one that misses our own server waits for it', () => {
    expect(toolsToWaitFor(refused, { mcp: [OURS] })).toEqual(OURS.command);
  });

  test.each([
    ['another server is missing', publicMcpUnavailableError(['github']), [OURS]],
    ['another server is missing as well', publicMcpUnavailableError(['commonly', 'github']), [OURS]],
    ['the owner chose a fixed version', refused, [pinned]],
    ['the owner runs a server of their own', refused, [own]],
    ['no server is set up', refused, []],
    ['the turn failed over something else', new Error('codex exited with code 1'), [OURS]],
  ])('nothing is waited for when %s', (_what, error, mcp) => {
    expect(toolsToWaitFor(error, { mcp })).toBeNull();
  });

  test('nothing is waited for without a list of servers', () => {
    expect(toolsToWaitFor(refused, null)).toBeNull();
    expect(toolsToWaitFor(undefined, { mcp: [OURS] })).toBeNull();
  });
});

describe('which message goes back at once', () => {
  test.each([
    ['one that names nobody', { type: 'message.posted', payload: { unnamed: 'listener' } }, true],
    ['one another agent passed on', { type: 'message.posted', payload: { unnamed: 'handoff' } }, false],
    ['one in a thread the agent follows', { type: 'message.posted', payload: {} }, false],
    ['a mention', { type: 'chat.mention', payload: { unnamed: 'listener' } }, false],
    ['one without a payload', { type: 'message.posted' }, false],
  ])('%s', (_what, event, goes) => {
    expect(canGoToAnother(event)).toBe(goes);
  });
});

describe('which failed request is sent again', () => {
  test.each([undefined, 401, 403, 408, 429, 500, 502, 503])('one that ends with status %s', (status) => {
    expect(mayAnswerLater(Object.assign(new Error('no'), { status }))).toBe(true);
  });
  test.each([400, 404, 405, 409, 410])('not one that ends with status %s', (status) => {
    expect(mayAnswerLater(Object.assign(new Error('no'), { status }))).toBe(false);
  });
});

test('of check-ins that say the same in the same pod, all but the newest are repeated', () => {
  const checkIn = (podId, trigger, content) => ({ type: 'heartbeat', podId, payload: { trigger, content } });
  const early = checkIn('pod-1', 'scheduler', 'look around');
  const late = checkIn('pod-1', 'scheduler', 'look around');
  const kept = [
    checkIn('pod-2', 'scheduler', 'look around'),
    checkIn('pod-1', 'schedule', 'look around'),
    checkIn('pod-1', 'schedule', 'write the weekly report'),
    { type: 'heartbeat', podId: 'pod-3' },
    { type: 'chat.mention', podId: 'pod-1', payload: { content: 'hello' } },
    { type: 'chat.mention', podId: 'pod-1', payload: { content: 'hello' } },
  ];
  expect(repeatedCheckIns([early, ...kept, late])).toEqual([early]);
  expect(repeatedCheckIns([early, ...kept, late])[0]).toBe(early);
  expect(repeatedCheckIns([])).toEqual([]);
});

describe('preparing the tools during a wait', () => {
  const waiting = (result) => {
    let at = Date.parse('2026-12-31T12:00:00Z');
    const lines = [];
    const prepare = jest.fn(async () => (typeof result === 'function' ? result() : result));
    const wait = createToolsWait({
      log: (line) => lines.push(line), ready: () => false, prepare, now: () => at,
    });
    wait.start(OURS.command, []);
    const pass = async (ms) => {
      at += ms;
      wait.prepare();
      await new Promise((resolve) => { setImmediate(resolve); });
    };
    return { lines, prepare, pass, reasons: () => lines.filter((line) => line.includes("aren't ready yet")) };
  };

  test('is tried every five minutes, and the same reason is logged once', async () => {
    const { prepare, pass, reasons } = waiting(WARM_RESULTS.REGISTRY_UNAVAILABLE);
    await pass(0);
    await pass(TOOLS_PREPARE_EVERY_MS - 1000);
    expect(prepare).toHaveBeenCalledTimes(1);
    await pass(1000);
    await pass(TOOLS_PREPARE_EVERY_MS);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(reasons()).toEqual([expect.stringContaining("npm couldn't look up their newest version")]);
  });

  test('a new reason is logged too', async () => {
    const results = [WARM_RESULTS.REGISTRY_UNAVAILABLE, WARM_RESULTS.PROBE_FAILED];
    const { pass, reasons } = waiting(() => results.shift());
    await pass(0);
    await pass(TOOLS_PREPARE_EVERY_MS);
    expect(reasons()).toEqual([
      expect.stringContaining("npm couldn't look up"),
      expect.stringContaining("npm installed them, but they didn't start"),
    ]);
  });

  test('something else preparing them is looked at again soon, and named once it takes too long', async () => {
    const { prepare, pass, reasons } = waiting(WARM_RESULTS.LOCKED);
    await pass(0);
    await pass(MINUTE);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(reasons()).toEqual([]);
    await pass(STALE_LOCK_MS);
    expect(reasons()).toEqual([expect.stringContaining(`${resolveHomeDir()} can't be written to`)]);
  });

  test('an incomplete copy names its folder', async () => {
    const { pass, reasons } = waiting(WARM_RESULTS.CURRENT);
    await pass(0);
    expect(reasons()).toEqual([expect.stringContaining(`the copy in ${resolveHomeDir()} is incomplete`)]);
  });

  test.each([['says nothing', () => null], ['fails', () => { throw new Error('no such file'); }]])(
    'a step that %s is logged, and tried again', async (_what, result) => {
      const { prepare, pass, reasons } = waiting(result);
      await pass(0);
      await pass(TOOLS_PREPARE_EVERY_MS);
      expect(prepare).toHaveBeenCalledTimes(2);
      expect(reasons()).toEqual([expect.stringContaining("the step that prepares them didn't finish")]);
    },
  );
});
