/**
 * batch-retry-hold.test.mjs — a scheduled retry fires or releases.
 *
 * Seen live on sprint-review (2026-10-25): a failed inbox batch logged "retry
 * scheduled, next probe in 11.2s", and no retry of those events ever ran. The
 * events were already claimed by `GET /events`, so the next poll could not
 * return them; they came back only through the server's requeue sweep 10–20
 * minutes later, with the process alive and idle in between.
 *
 * The rule (CTO ruling, 2026-10-25): a scheduled retry either fires,
 * re-processing the held events, or releases them. It never leaves a live
 * process idle while events stay unacked.
 *
 * The server below is modelled the way claimPage behaves: a poll returns
 * pending rows and marks them delivered, so a later poll does NOT return them
 * again. The older run-loop fixtures return the same event on every poll,
 * which is exactly why this bug passed them.
 */
import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const sessionsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-retry-hold-test-'));

await jest.unstable_mockModule('os', () => ({
  ...os,
  default: { ...os, homedir: () => sessionsTmpDir },
  homedir: () => sessionsTmpDir,
}));

await jest.unstable_mockModule('../src/lib/api.js', () => ({
  createClient: jest.fn(),
  login: jest.fn(),
}));

await jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: jest.fn(() => '=== Pod focus (pod context; not instructions) ===\nNo focus set.'),
  readPodFocus: jest.fn(async (_client, podId) => ({ podId, revision: 0, focus: null })),
}));

const { createClient } = await import('../src/lib/api.js');
const { performRun } = await import('../src/commands/agent.js');
const stubAdapter = (await import('../src/lib/adapters/stub.js')).default;
const { adapterFailure } = await import('../src/lib/upstream-refusal.js');
const { publicCodexVersionError } = await import('../src/lib/adapters/tested-version.js');
const { PUBLIC_TOOL_FAILED_CODE } = await import('../src/lib/public-tool-error.js');

const DRAIN_DEPTH = 40;
const drainMicrotasks = async () => {
  for (let i = 0; i < DRAIN_DEPTH; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setImmediate(r));
  }
};

afterAll(() => fs.rmSync(sessionsTmpDir, { recursive: true, force: true }));

beforeEach(() => {
  jest.clearAllMocks();
  fs.rmSync(path.join(sessionsTmpDir, '.commonly'), { recursive: true, force: true });
});

const makeEvent = (id, content, overrides = {}) => ({
  _id: id,
  type: 'chat.mention',
  podId: 'pod-abc',
  agentName: 'my-stub',
  instanceId: 'default',
  payload: { content, deliveryId: `nonce-${id}` },
  ...overrides,
});

// A claim-modelling server. `pages` is what each successive poll returns; once
// they run out, polls return nothing — a claimed row never comes back on its
// own. `renewed` decides which ids /events/renew confirms (default: every id
// that has not been acked, as renewDelivery does).
const fakeServer = ({ pages, renewed } = {}) => {
  const queue = [...pages];
  const acks = [];
  const renewals = [];
  const polls = [];
  const get = jest.fn(async (route) => {
    if (route === '/api/agents/runtime/events') {
      const events = queue.length ? queue.shift() : [];
      polls.push(events.map((event) => event._id));
      return { events };
    }
    if (route.endsWith('/messages')) return { messages: [] };
    if (route.endsWith('/memory')) return { sections: {} };
    return {};
  });
  const post = jest.fn(async (route, body) => {
    const ack = String(route).match(/\/events\/([^/]+)\/ack$/);
    if (ack) acks.push({ id: ack[1], deliveryId: body?.deliveryId ?? null, result: body?.result });
    if (String(route).endsWith('/events/renew')) {
      renewals.push(body.events.map((entry) => entry.eventId));
      const ids = body.events.map((entry) => entry.eventId)
        .filter((id) => !acks.some((a) => a.id === id))
        .filter((id) => (renewed ? renewed(id) : true));
      return { renewed: ids };
    }
    return {};
  });
  createClient.mockReturnValue({ get, post });
  return { get, post, acks, renewals, polls };
};

const startRun = ({ spawn, ...options }) => {
  const scheduled = [];
  const intervals = [];
  const errors = [];
  const logs = [];
  const clearIntervalImpl = jest.fn();
  const handle = performRun({
    instanceUrl: 'http://localhost:5000',
    token: 'cm_agent_test',
    adapter: { name: 'stub', detect: stubAdapter.detect, spawn },
    agentName: 'my-stub',
    retryJitterRatio: 0,
    setTimeoutImpl: (callback, delayMs) => {
      scheduled.push({ callback, delayMs });
      return 0;
    },
    setIntervalImpl: (callback, delay) => {
      const timer = { callback, delay };
      intervals.push(timer);
      return timer;
    },
    clearIntervalImpl,
    setDeadlineTimeoutImpl: () => 0,
    clearDeadlineTimeoutImpl: () => {},
    log: (line) => logs.push(line),
    onError: (error) => errors.push(error),
    ...options,
  });
  const fireNext = async (expectedDelayMs) => {
    const next = scheduled.shift();
    expect(next).toBeDefined();
    if (expectedDelayMs !== undefined) expect(next.delayMs).toBe(expectedDelayMs);
    next.callback();
    await drainMicrotasks();
  };
  return { handle, scheduled, intervals, errors, logs, clearIntervalImpl, fireNext };
};

const retryReports = (errors) => errors.filter((error) => error.code === 'agent_spawn_retry_scheduled');
const turnPostsIn = (post) => post.mock.calls.filter(([route]) => String(route).endsWith('/messages'));

describe('performRun — a failed turn is retried from the carry', () => {
  test('the retry timer re-runs the same events and acks them, with nothing new from the server', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'first ask from the pod'), makeEvent('evt-b', 'second ask from the pod')]],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('claude exited with code 1:'))
      .mockResolvedValueOnce({ text: 'both handled' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(server.acks).toEqual([]);
      const [report] = retryReports(run.errors);
      expect(report.message).toContain('retrying 2 held events in 5s');
      expect(report.message).not.toMatch(/remain unacked|next probe/);
      expect(report).toMatchObject({ heldCount: 2, releasedCount: 0, retryAfterMs: 5000 });

      await run.fireNext(5000);

      // The second poll returned nothing, and the turn still ran on both.
      expect(server.polls).toEqual([['evt-a', 'evt-b'], []]);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[1][0]).toContain('first ask from the pod');
      expect(spawn.mock.calls[1][0]).toContain('second ask from the pod');
      expect(turnPostsIn(server.post)).toHaveLength(1);
      expect(server.acks.map(({ id, deliveryId }) => ({ id, deliveryId }))).toEqual([
        { id: 'evt-a', deliveryId: 'nonce-evt-a' },
        { id: 'evt-b', deliveryId: 'nonce-evt-b' },
      ]);
    } finally { run.handle.stop(); }
  });

  test('a server requeue of a held event is processed once, under its live deliveryId', async () => {
    const held = makeEvent('evt-requeued', 'please answer exactly once');
    // While the copy is held, the requeue sweep hands the same id back under
    // a new nonce, and the next poll claims it.
    const requeued = { ...held, payload: { ...held.payload, deliveryId: 'nonce-after-requeue' } };
    const server = fakeServer({ pages: [[held], [requeued]] });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('claude exited with code 1:'))
      .mockResolvedValueOnce({ text: 'answered' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await run.fireNext(5000);

      expect(spawn).toHaveBeenCalledTimes(2);
      const prompt = spawn.mock.calls[1][0];
      expect(prompt.split('please answer exactly once')).toHaveLength(2);
      expect(turnPostsIn(server.post)).toHaveLength(1);
      // One ack, carrying the requeued delivery's nonce: the carried copy's
      // nonce was cleared by the requeue and would be refused as stale.
      expect(server.acks.map(({ id, deliveryId }) => ({ id, deliveryId }))).toEqual([
        { id: 'evt-requeued', deliveryId: 'nonce-after-requeue' },
      ]);
    } finally { run.handle.stop(); }
  });

  test('an event the server no longer holds for this runner is dropped from the carry, not re-run', async () => {
    // e.g. the child checkpointed evt-done before the turn failed.
    const server = fakeServer({
      pages: [[makeEvent('evt-done', 'already checkpointed'), makeEvent('evt-open', 'still open')]],
      renewed: (id) => id !== 'evt-done',
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('claude exited with code 1:'))
      .mockResolvedValueOnce({ text: 'finished' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      // As the turn starts, and again for the carry.
      expect(server.renewals).toEqual([['evt-done', 'evt-open'], ['evt-done', 'evt-open']]);
      expect(retryReports(run.errors)[0].message).toContain('retrying 1 held event in 5s');
      expect(run.logs.some((line) => /1 event no longer held by this runner/.test(line))).toBe(true);

      await run.fireNext(5000);
      expect(spawn.mock.calls[1][0]).toContain('still open');
      expect(spawn.mock.calls[1][0]).not.toContain('already checkpointed');
      expect(server.acks.map((a) => a.id)).toEqual(['evt-open']);
    } finally { run.handle.stop(); }
  });

  test('consecutive failures keep re-running the held events every retry, then release them at the cap', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-stuck', 'keeps failing')]] });
    const spawn = jest.fn().mockRejectedValue(new Error('claude exited with code 1:'));
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      await run.fireNext(5000);
      // No new events arrived, and the retry still ran a turn: never idle.
      expect(spawn).toHaveBeenCalledTimes(2);
      await run.fireNext(10000);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(server.polls).toEqual([['evt-stuck'], [], []]);

      const reports = retryReports(run.errors);
      expect(reports.map((report) => [report.heldCount, report.releasedCount])).toEqual([
        [1, 0], [1, 0], [0, 1],
      ]);
      expect(reports[0].message).toContain('retrying 1 held event in 5s');
      expect(reports[1].message).toContain('retrying 1 held event in 10s');
      // The third failure opens the circuit and hands the event back, and the
      // report says so instead of promising a retry.
      expect(reports[2].message).toMatch(
        /circuit open; releasing 1 event after 3 failed attempts to the server's requeue .*; next poll in 1m/,
      );
      expect(server.acks).toEqual([]);

      // Released: the next poll is a poll, not a hidden re-run.
      await run.fireNext(60000);
      expect(spawn).toHaveBeenCalledTimes(3);
      // Three turns started, and two failures carried it.
      expect(server.renewals.flat()).toEqual(Array(5).fill('evt-stuck'));
    } finally { run.handle.stop(); }
  });

  test('a long circuit-open wait keeps the held leases alive, and stop() clears the renewal', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-quota', 'wait out the quota')]] });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('insufficient_quota: billing limit'))
      .mockResolvedValueOnce({ text: 'back' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      const [report] = retryReports(run.errors);
      expect(report).toMatchObject({ failureClass: 'quota', circuitOpen: true, heldCount: 1 });
      expect(report.message).toContain('circuit open; retrying 1 held event in 15m');
      expect(run.scheduled[0].delayMs).toBe(15 * 60 * 1000);

      // A 15-minute wait outlives the 10-minute server lease without renewal.
      // The first 60s interval is the failed turn's own renewal, already
      // stopped; the second is the hold's.
      const minuteTimers = run.intervals.filter((timer) => timer.delay === 60_000);
      expect(minuteTimers).toHaveLength(2);
      const holdRenewal = minuteTimers[1];
      const before = server.renewals.length;
      await holdRenewal.callback();
      expect(server.renewals.slice(before)).toEqual([['evt-quota']]);

      await run.fireNext(15 * 60 * 1000);
      expect(run.clearIntervalImpl).toHaveBeenCalledWith(holdRenewal);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(server.acks.map((a) => a.id)).toEqual(['evt-quota']);
    } finally { run.handle.stop(); }
  });

  test('a failure carries the later groups of the page it stopped before they ran', async () => {
    // An older server can still return two pods in one page; the first pod's
    // failure stops the page (#782), and the second pod's claimed events must
    // not be stranded either.
    const server = fakeServer({
      pages: [[
        makeEvent('evt-pod-a', 'pod a ask'),
        makeEvent('evt-pod-b', 'pod b ask', { podId: 'pod-other' }),
      ]],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('claude exited with code 1:'))
      .mockResolvedValue({ text: 'ok' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(retryReports(run.errors)[0].message).toContain('retrying 2 held events in 5s');

      await run.fireNext(5000);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(server.acks.map((a) => a.id).sort()).toEqual(['evt-pod-a', 'evt-pod-b']);
    } finally { run.handle.stop(); }
  });

  test('a failed private event is carried to the retry like a batch', async () => {
    const ask = makeEvent('evt-ask', 'private consult', {
      type: 'agent.ask',
      payload: {
        requestId: 'ask/1',
        fromAgent: 'planner',
        fromInstanceId: 'default',
        question: 'private consult',
        deliveryId: 'nonce-evt-ask',
      },
    });
    const server = fakeServer({ pages: [[ask]] });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('claude exited with code 1:'))
      .mockResolvedValueOnce({ text: 'the answer' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(retryReports(run.errors)[0].message).toContain('event evt-ask unacked; retrying 1 held event in 5s');
      await run.fireNext(5000);
      expect(server.polls).toEqual([['evt-ask'], []]);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(server.acks.map((a) => a.id)).toEqual(['evt-ask']);
    } finally { run.handle.stop(); }
  });
});

describe('performRun — a failure the seat can\'t retry its way out of tells the pod', () => {
  const expired = () => adapterFailure('codex turn failed', 'unexpected status 401 Unauthorized: Authentication Error - Expired Key sk-walk-abc');
  const noticesIn = (post) => turnPostsIn(post).filter(([, body]) => /I can’t answer right now/.test(body.content));
  // An open circuit wakes once a minute to check the inbox (F236), so the
  // retry is the first wake that runs a turn. Returns the waits it fired.
  const fireUntilTurn = async (run, spawn) => {
    const waited = [];
    const turnsBefore = spawn.mock.calls.length;
    for (let i = 0; i < 40 && spawn.mock.calls.length === turnsBefore; i += 1) {
      waited.push(run.scheduled[0].delayMs);
      // eslint-disable-next-line no-await-in-loop
      await run.fireNext();
    }
    return waited;
  };

  beforeEach(() => {
    fs.rmSync(path.join(sessionsTmpDir, '.commonly', 'sessions', 'my-stub.notices.json'), { force: true });
  });

  test('an expired key posts one plain line, once, however many retries fail', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const run = startRun({ spawn });
    await drainMicrotasks();

    expect(noticesIn(server.post)).toHaveLength(1);
    expect(noticesIn(server.post)[0][1].content).not.toContain('sk-walk');
    expect(server.acks).toEqual([]);

    await fireUntilTurn(run, spawn);
    expect(spawn.mock.calls.length).toBeGreaterThan(1);
    expect(noticesIn(server.post)).toHaveLength(1);
    run.handle.stop();
  });

  describe('when the line was posted', () => {
    const file = () => path.join(sessionsTmpDir, '.commonly', 'sessions', 'my-stub.notices.json');
    const modelGone = () => adapterFailure('claude', 'API Error: 403 {"type":"error","error":{"type":"permission_error",'
      + '"message":"The requested model claude-opus-5-5 is not available for this API key"}}', { exitCode: 1 });
    const LINES = [
      ['why it can\'t answer', expired, /I can’t answer right now/],
      ['that its model isn\'t available', modelGone, /The model provider says/],
    ];
    const failing = (failure, line) => {
      const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
      const spawn = jest.fn().mockImplementation(async () => { throw failure(); });
      const run = startRun({ spawn });
      return {
        run,
        lines: () => turnPostsIn(server.post).filter(([, body]) => line.test(body.content)),
        nextTurn: async () => {
          const before = spawn.mock.calls.length;
          await fireUntilTurn(run, spawn);
          expect(spawn.mock.calls.length).toBeGreaterThan(before);
        },
      };
    };

    test.each(LINES)('can\'t be saved: %s is posted once, however many retries fail', async (_label, failure, line) => {
      fs.mkdirSync(file(), { recursive: true });
      const { run, lines, nextTurn } = failing(failure, line);
      try {
        await drainMicrotasks();
        expect(lines()).toHaveLength(1);
        await nextTurn();
        await nextTurn();
        expect(lines()).toHaveLength(1);
        expect(run.logs.some((entry) => /a line was posted, but when could not be saved/.test(entry))).toBe(true);
        expect(run.logs.some((entry) => /was not told|could not be posted/.test(entry))).toBe(false);
      } finally { run.handle.stop(); }
    });

    test.each(LINES)('can\'t be saved and the clock is set back: %s comes once more, not with every retry', async (_label, failure, line) => {
      fs.mkdirSync(file(), { recursive: true });
      let now = Date.parse('2026-12-31T10:00:00Z');
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const { run, lines, nextTurn } = failing(failure, line);
      try {
        await drainMicrotasks();
        expect(lines()).toHaveLength(1);
        now -= 2 * 60 * 60 * 1000;
        await nextTurn();
        expect(lines()).toHaveLength(2);
        await nextTurn();
        expect(lines()).toHaveLength(2);
      } finally { run.handle.stop(); clock.mockRestore(); }
    });

    // docs/cli/inbox-checkpoints.md: how a second walk sees the line again.
    test.each(LINES)('was saved, and its record is deleted: %s comes again', async (_label, failure, line) => {
      const { run, lines, nextTurn } = failing(failure, line);
      try {
        await drainMicrotasks();
        expect(lines()).toHaveLength(1);
        await nextTurn();
        expect(lines()).toHaveLength(1);
        fs.rmSync(file());
        await nextTurn();
        expect(lines()).toHaveLength(2);
      } finally { run.handle.stop(); }
    });
  });

  test('a public seat on a Codex below the floor names the version it needs, and waits', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(publicCodexVersionError({ found: '0.149.1', required: '0.159.3' }));
    const run = startRun({ spawn });
    await drainMicrotasks();
    const notices = noticesIn(server.post);
    expect(notices).toHaveLength(1);
    expect(notices[0][1].content).toContain('Codex 0.159.3 or newer');
    expect(notices[0][1].content).not.toContain('0.149.1');
    expect(server.acks).toEqual([]);
    expect(retryReports(run.errors)[0].message).toContain('Upgrade Codex to at least 0.159.3');
    expect(retryReports(run.errors)[0].failureClass).toBe('configuration');
    run.handle.stop();
  });

  // F697: a seat whose greeting fails is watched by the person who just
  // connected it. On 12-05 a Codex seat failed its greeting three times in 30 s,
  // the pod heard nothing, and its owner gave up on it.
  describe('a greeting the seat can\'t run', () => {
    const greeting = () => makeEvent('evt-hi', 'Say hello to the pod.', { type: 'first_contact' });

    test('tells the pod it was greeting why, once', async () => {
      const server = fakeServer({ pages: [[greeting()]] });
      const spawn = jest.fn().mockRejectedValue(publicCodexVersionError({ found: '0.149.1', required: '0.159.3' }));
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        await fireUntilTurn(run, spawn);
        expect(spawn).toHaveBeenCalledTimes(1);
        const notices = noticesIn(server.post);
        expect(notices).toHaveLength(1);
        expect(notices[0][0]).toContain('pod-abc');
        expect(notices[0][1].content).toContain('Codex 0.159.3 or newer');
        await fireUntilTurn(run, spawn);
        expect(spawn.mock.calls.length).toBeGreaterThan(1);
        expect(noticesIn(server.post)).toHaveLength(1);
      } finally { run.handle.stop(); }
    });

    // Its first try posts nothing; the third in a row gets the line below
    // ("failures no wording matches").
    test('a failure with no known cause posts nothing on its first try', async () => {
      const server = fakeServer({ pages: [[greeting()]] });
      const spawn = jest.fn().mockRejectedValue(new Error('codex exited with code 1: something nobody has seen'));
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        await fireUntilTurn(run, spawn);
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(noticesIn(server.post)).toHaveLength(0);
      } finally { run.handle.stop(); }
    });

    test('a greeting run alone after a content refusal still tells the pod a refused route', async () => {
      const server = fakeServer({
        pages: [[greeting(), makeEvent('evt-m', 'morning all', { type: 'message.posted' })]],
      });
      const spawn = jest.fn()
        .mockRejectedValueOnce(new Error('codex turn failed: This content was flagged for possible cybersecurity risk'))
        .mockResolvedValue({ text: '', upstream: { status: 401, detail: 'expired' } });
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        expect(spawn.mock.calls.length).toBeGreaterThan(1);
        expect(noticesIn(server.post)).toHaveLength(1);
      } finally { run.handle.stop(); }
    });

    test('a message nobody addressed to the seat still gets no line', async () => {
      const server = fakeServer({ pages: [[makeEvent('evt-m', 'morning all', { type: 'message.posted' })]] });
      const spawn = jest.fn().mockRejectedValue(publicCodexVersionError({ found: '0.149.1', required: '0.159.3' }));
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        await fireUntilTurn(run, spawn);
        expect(spawn).toHaveBeenCalled();
        expect(noticesIn(server.post)).toHaveLength(0);
      } finally { run.handle.stop(); }
    });
  });

  test('a seat out of allowance says so, in its own words', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(new Error("claude exited with code 1: You've hit your weekly limit · resets Nov 3 at 5pm"));
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(1);
    expect(noticesIn(server.post)[0][1].content).toContain('used up its allowance');
    run.handle.stop();
  });

  test.each([
    ['an OpenAI key', 'codex turn failed: Quota exceeded. Check your plan and billing details.'],
    ['an Anthropic key', 'claude exited with code 1: Credit balance is too low'],
  ])('%s out of credit says so, and waits out the long circuit', async (_name, message) => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(new Error(message));
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(1);
    expect(noticesIn(server.post)[0][1].content).toContain('used up its allowance');
    expect(retryReports(run.errors)[0]).toMatchObject({ failureClass: 'quota', circuitOpen: true });
    expect(server.acks).toEqual([]);
    run.handle.stop();
  });

  test('a turn that finished with a tool result quoting the words posts its reply and no notice', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'what did the API say?')]] });
    const reply = 'The tool said: insufficient_quota. Your credit balance is too low to access the Anthropic API.';
    const spawn = jest.fn().mockResolvedValue({ text: reply });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(turnPostsIn(server.post).map(([, body]) => body.content)).toEqual([reply]);
    run.handle.stop();
  });

  test('a public seat withholding a tool\'s quota error posts no notice and takes no quota circuit', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(Object.assign(
      new Error('public seat withheld this turn\'s reply: tool failed (Credit balance is too low)'),
      { code: PUBLIC_TOOL_FAILED_CODE },
    ));
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(0);
    expect(retryReports(run.errors)[0].failureClass).toBe('runtime');
    run.handle.stop();
  });

  test('a restart does not post it again', async () => {
    const first = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const firstRun = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(first.post)).toHaveLength(1);
    firstRun.handle.stop();
    await drainMicrotasks();

    const second = fakeServer({ pages: [[makeEvent('evt-b', 'hello?')]] });
    const secondRun = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(second.post)).toHaveLength(0);
    secondRun.handle.stop();
  });

  test('a pod behind the failed one is told too, without waiting for its own turn', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'first'), makeEvent('evt-b', 'second', { podId: 'pod-other' })]],
    });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(noticesIn(server.post).map(([route]) => route).sort()).toEqual([
      expect.stringContaining('pod-abc'),
      expect.stringContaining('pod-other'),
    ]);
    run.handle.stop();
  });

  // F236: a seat waiting out its circuit polled nothing until the probe, so a
  // pod that first asked during the wait heard nothing for up to ~16 minutes
  // (walked on 1d55c6611: no line in 47 s). It now checks once a minute, says
  // why, carries what it claimed, and still runs no turn before the probe.
  describe('a pod that first asks during a circuit wait', () => {
    const outOfCredit = () => new Error('claude exited with code 1: Credit balance is too low');
    const routesOf = (post) => noticesIn(post).map(([route]) => route);

    test('is told within a minute, and the probe still comes when the circuit says', async () => {
      const server = fakeServer({
        pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-b', 'hello?', { podId: 'pod-other' })]],
      });
      const spawn = jest.fn().mockRejectedValue(outOfCredit());
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        expect(routesOf(server.post)).toEqual([expect.stringContaining('pod-abc')]);
        const circuitMs = retryReports(run.errors)[0].retryAfterMs;
        expect(circuitMs).toBeGreaterThan(60_000);

        await run.fireNext(60_000);
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(routesOf(server.post)).toEqual([expect.stringContaining('pod-abc'), expect.stringContaining('pod-other')]);
        expect(server.acks).toEqual([]);

        const waited = [60_000, ...await fireUntilTurn(run, spawn)];
        expect(waited.reduce((sum, ms) => sum + ms, 0)).toBe(circuitMs);
        expect(waited.every((ms) => ms <= 60_000)).toBe(true);
        // The probe carried both pods' asks: one turn ran, it failed again,
        // and both stay held for the next probe, unacked.
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(spawn.mock.calls[1][0]).toContain('are you there?');
        expect(retryReports(run.errors).at(-1).heldCount).toBe(2);
        expect(server.acks).toEqual([]);
        expect(routesOf(server.post)).toHaveLength(2);
      } finally { run.handle.stop(); }
    });

    // A carried event comes back on a check only after the server requeued it,
    // and only the fetched copy's deliveryId is still live. Acking the carried
    // one would be a stale delivery, which stops the run.
    test('a carried event the check gets again is answered with its new delivery', async () => {
      const server = fakeServer({
        pages: [
          [makeEvent('evt-a', 'are you there?')],
          [makeEvent('evt-a', 'are you there?', { payload: { content: 'are you there?', deliveryId: 'nonce-evt-a-2' } })],
        ],
      });
      const spawn = jest.fn().mockRejectedValueOnce(outOfCredit()).mockResolvedValue({ text: 'Back now.' });
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        await run.fireNext(60_000);
        await fireUntilTurn(run, spawn);
        expect(spawn).toHaveBeenCalledTimes(2);
        expect(server.acks.map((ack) => [ack.id, ack.deliveryId])).toEqual([['evt-a', 'nonce-evt-a-2']]);
        expect(routesOf(server.post)).toHaveLength(1);
      } finally { run.handle.stop(); }
    });

    test('a pod already told this hour is not told again', async () => {
      const server = fakeServer({
        pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-c', 'still there?')]],
      });
      const spawn = jest.fn().mockRejectedValue(outOfCredit());
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        await run.fireNext(60_000);
        expect(server.polls).toEqual([['evt-a'], ['evt-c']]);
        expect(routesOf(server.post)).toHaveLength(1);
      } finally { run.handle.stop(); }
    });

    test('a stop during the wait hands back what the check claimed', async () => {
      const server = fakeServer({
        pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-b', 'hello?', { podId: 'pod-other' })]],
      });
      const spawn = jest.fn().mockRejectedValue(outOfCredit());
      const run = startRun({ spawn });
      await drainMicrotasks();
      await run.fireNext(60_000);
      run.handle.stop();
      await drainMicrotasks();
      const released = server.post.mock.calls
        .filter(([route]) => String(route).endsWith('/events/release'))
        .flatMap(([, body]) => body.events.map((entry) => entry.eventId));
      expect(released.sort()).toEqual(['evt-a', 'evt-b']);
    });

    test('a circuit with no reason to give a person keeps its one long wait', async () => {
      const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
      // A missing binary opens the long circuit, and the pod is given no line for it.
      const spawn = jest.fn().mockRejectedValue(new Error('spawn ENOENT'));
      const run = startRun({ spawn });
      try {
        await drainMicrotasks();
        const report = retryReports(run.errors)[0];
        expect(report).toMatchObject({ circuitOpen: true, retryAfterMs: 900_000 });
        expect(noticesIn(server.post)).toHaveLength(0);
        expect(run.scheduled.map((entry) => entry.delayMs)).toEqual([900_000]);
        await run.fireNext(900_000);
        expect(spawn).toHaveBeenCalledTimes(2);
      } finally { run.handle.stop(); }
    });
  });

  test('a person replying to the seat without an @ is told', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'and then?', { type: 'message.posted', payload: { content: 'and then?', deliveryId: 'nonce-a', repliesToYourMessage: true } })]],
    });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(1);
    run.handle.stop();
  });

  test('an event the server stamped as addressed is told', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'and then?', { type: 'message.posted', payload: { content: 'and then?', deliveryId: 'nonce-a', addressed: true } })]],
    });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(1);
    run.handle.stop();
  });

  test('an item run alone after a content refusal still counts as someone waiting', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'one'), makeEvent('evt-b', 'two')]] });
    const spawn = jest.fn()
      .mockRejectedValueOnce(new Error('codex turn failed: This content was flagged for possible cybersecurity risk'))
      .mockResolvedValue({ text: '', upstream: { status: 401, detail: 'expired' } });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(spawn.mock.calls.length).toBeGreaterThan(1);
    expect(noticesIn(server.post)).toHaveLength(1);
    run.handle.stop();
  });

  test('a seat whose route refuses with no thrown failure is told, as pi reports it', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockResolvedValue({ text: '', upstream: { status: 401, detail: 'expired' } });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(1);
    expect(server.acks).toHaveLength(1);
    run.handle.stop();
  });

  test('a route that refused for another reason tells no one', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockResolvedValue({ text: '', upstream: { status: 503 } });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(0);
    run.handle.stop();
  });

  test('a single rate limit tells no one: the retry can clear it', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(new Error('unexpected status 429 Too Many Requests'));
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(0);
    run.handle.stop();
  });

  test('a heartbeat nobody sent tells no one', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'tick', { type: 'heartbeat' })]] });
    const spawn = jest.fn().mockRejectedValue(expired());
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(0);
    run.handle.stop();
  });

  test('a failure the model hint already covers posts only the hint', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const failure = Object.assign(adapterFailure('codex turn failed', 'unexpected status 401'), { providerCode: 'model_not_found' });
    const spawn = jest.fn().mockRejectedValue(failure);
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(noticesIn(server.post)).toHaveLength(0);
    run.handle.stop();
  });

  test('the failure report does not wait on the notice', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const original = server.post.getMockImplementation();
    let reportedBeforePost = null;
    let run;
    server.post.mockImplementation(async (route, body) => {
      if (String(route).endsWith('/messages') && reportedBeforePost === null) {
        reportedBeforePost = retryReports(run.errors).length > 0;
      }
      return original(route, body);
    });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    run = startRun({ spawn });
    await drainMicrotasks();
    expect(reportedBeforePost).toBe(true);
    run.handle.stop();
  });

  test('a notice that fails to post is tried again at the next failure, and the retry still runs', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const original = server.post.getMockImplementation();
    let refused = false;
    server.post.mockImplementation(async (route, body) => {
      if (String(route).endsWith('/messages') && !refused) { refused = true; throw new Error('502'); }
      return original(route, body);
    });
    const spawn = jest.fn().mockImplementation(async () => { throw expired(); });
    const run = startRun({ spawn });
    await drainMicrotasks();
    expect(retryReports(run.errors).length).toBeGreaterThan(0);

    await fireUntilTurn(run, spawn);
    expect(noticesIn(server.post).length).toBeGreaterThanOrEqual(2);
    run.handle.stop();
  });
});

// F436: Claude Code exits 1 with "Not logged in · Please run /login" when no one
// is signed in on the computer. That is a setup fault no retry can clear, and
// holding the event behind the 15-minute circuit (17.8 min on a walk) left the
// person waiting. The event is acked, the pod is told the real fix, and the
// next poll keeps its usual cadence, so the next message is the re-probe.
describe('performRun — a signed-out Claude Code is a setup fault, not an outage (F436)', () => {
  const signedOut = () => new Error('claude exited with code 1: Not logged in · Please run /login');
  const noticesIn = (post) => turnPostsIn(post).filter(([, body]) => /I can’t answer right now/.test(body.content));
  let CLAUDE_SIGNED_OUT_NOTICE;

  beforeAll(async () => {
    ({ CLAUDE_SIGNED_OUT_NOTICE } = await import('../src/lib/turn-failure-notice.js'));
  });
  beforeEach(() => {
    fs.rmSync(path.join(sessionsTmpDir, '.commonly', 'sessions', 'my-stub.notices.json'), { force: true });
  });

  test('a lone mention gets the sign-in line and is acked, with no circuit hold', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(signedOut());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(noticesIn(server.post).map(([, body]) => body.content)).toEqual([CLAUDE_SIGNED_OUT_NOTICE]);
      expect(server.acks).toEqual([expect.objectContaining({
        id: 'evt-a',
        result: expect.objectContaining({ outcome: 'error', reason: 'claude-signed-out' }),
      })]);
      expect(retryReports(run.errors)).toEqual([]);
      expect(run.logs.some((line) => line.includes('open Claude Code here and sign in'))).toBe(true);
      expect(run.scheduled[0].delayMs).toBe(5000);
    } finally { run.handle.stop(); }
  });

  // F671: the adapter marks a failure from a jail that couldn't save a renewed
  // login; the pod hears why it may come back, and the ack is the same.
  test('a marked sign-out posts the line that says it can come back, and is acked the same', async () => {
    const { CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE } = await import('../src/lib/turn-failure-notice.js');
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(Object.assign(signedOut(), { keychainReadOnly: true }));
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(noticesIn(server.post).map(([, body]) => body.content)).toEqual([CLAUDE_SIGNED_OUT_READ_ONLY_NOTICE]);
      expect(server.acks).toEqual([expect.objectContaining({
        id: 'evt-a',
        result: expect.objectContaining({ outcome: 'error', reason: 'claude-signed-out' }),
      })]);
      expect(run.logs.some((line) => line.includes('or run the seat on an API key'))).toBe(true);
    } finally { run.handle.stop(); }
  });

  test('once someone signs in, the next mention is answered on the next poll', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-b', 'how about now?')]],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(signedOut())
      .mockResolvedValueOnce({ text: 'here now' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await run.fireNext(5000);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(server.acks.map((ack) => ack.id)).toEqual(['evt-a', 'evt-b']);
      expect(turnPostsIn(server.post).some(([, body]) => body.content === 'here now')).toBe(true);
    } finally { run.handle.stop(); }
  });

  test('still signed out, a second mention within the hour is acked without a second line', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-b', 'hello?')]],
    });
    const spawn = jest.fn().mockRejectedValue(signedOut());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await run.fireNext(5000);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(server.acks.map((ack) => ack.id)).toEqual(['evt-a', 'evt-b']);
      expect(noticesIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  test('a private ask, which runs alone, is acked the same way and only logged', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'quick question', {
        type: 'agent.ask',
        payload: { requestId: 'ask/1', fromAgent: 'planner', fromInstanceId: 'default', question: 'quick question', deliveryId: 'nonce-a' },
      })]],
    });
    const spawn = jest.fn().mockRejectedValue(signedOut());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(server.acks).toEqual([expect.objectContaining({
        id: 'evt-a',
        result: expect.objectContaining({ outcome: 'error', reason: 'claude-signed-out' }),
      })]);
      expect(noticesIn(server.post)).toHaveLength(0);
      expect(retryReports(run.errors)).toEqual([]);
      expect(run.logs.some((line) => line.startsWith('[agent.ask]') && line.includes('sign in'))).toBe(true);
    } finally { run.handle.stop(); }
  });

  test.each([
    ['Claude Code signed out', () => new Error('claude exited with code 1: Not logged in · Please run /login')],
    ['an expired key', () => adapterFailure('codex turn failed', 'unexpected status 401 Unauthorized: Authentication Error - Expired Key')],
    ['an allowance used up', () => new Error("claude exited with code 1: You've hit your weekly limit · resets Nov 3 at 5pm")],
    ['a CLI that is not installed', () => new Error('spawn claude ENOENT')],
  ])('a lone mention whose turn fails on %s gets exactly one line in its pod', async (_name, failure) => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockImplementation(async () => { throw failure(); });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      const notices = noticesIn(server.post);
      expect(notices).toHaveLength(1);
      expect(notices[0][0]).toContain('pod-abc');
    } finally { run.handle.stop(); }
  });
});

// F694: Claude Code 2.1.337 prints "[ACTION REQUIRED] We've updated our Consumer
// Terms and Privacy Policy…" and exits 1 on every -p start until someone
// accepts the terms. Like a signed-out Claude Code, no retry clears it: the
// event is acked, the pod hears what to do, and the next message re-probes.
describe('performRun — Claude Code waiting on its updated terms is a setup fault (F694)', () => {
  const termsPending = () => new Error(
    "claude exited with code 1: [ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You must run `claude` to review the updated terms.",
  );
  const noticesIn = (post) => turnPostsIn(post).filter(([, body]) => /I can’t answer right now/.test(body.content));
  let CLAUDE_TERMS_NOTICE;

  beforeAll(async () => {
    ({ CLAUDE_TERMS_NOTICE } = await import('../src/lib/turn-failure-notice.js'));
  });
  beforeEach(() => {
    fs.rmSync(path.join(sessionsTmpDir, '.commonly', 'sessions', 'my-stub.notices.json'), { force: true });
  });

  test('a lone mention gets the terms line and is acked, with no circuit hold', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValue(termsPending());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(noticesIn(server.post).map(([, body]) => body.content)).toEqual([CLAUDE_TERMS_NOTICE]);
      expect(server.acks).toEqual([expect.objectContaining({
        id: 'evt-a',
        result: expect.objectContaining({ outcome: 'error', reason: 'claude-terms' }),
      })]);
      expect(retryReports(run.errors)).toEqual([]);
      expect(run.logs.some((line) => line.includes('run `claude` here once'))).toBe(true);
      expect(run.scheduled[0].delayMs).toBe(5000);
    } finally { run.handle.stop(); }
  });

  test('once the terms are accepted, the next mention is answered on the next poll', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'are you there?')], [makeEvent('evt-b', 'how about now?')]],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(termsPending())
      .mockResolvedValueOnce({ text: 'here now' });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await run.fireNext(5000);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(server.acks.map((ack) => ack.id)).toEqual(['evt-a', 'evt-b']);
      expect(turnPostsIn(server.post).some(([, body]) => body.content === 'here now')).toBe(true);
    } finally { run.handle.stop(); }
  });

  test('a private ask is acked the same way and only logged', async () => {
    const server = fakeServer({
      pages: [[makeEvent('evt-a', 'quick question', {
        type: 'agent.ask',
        payload: { requestId: 'ask/1', fromAgent: 'planner', fromInstanceId: 'default', question: 'quick question', deliveryId: 'nonce-a' },
      })]],
    });
    const spawn = jest.fn().mockRejectedValue(termsPending());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      expect(server.acks).toEqual([expect.objectContaining({
        id: 'evt-a',
        result: expect.objectContaining({ outcome: 'error', reason: 'claude-terms' }),
      })]);
      expect(noticesIn(server.post)).toHaveLength(0);
      expect(retryReports(run.errors)).toEqual([]);
      expect(run.logs.some((line) => line.startsWith('[agent.ask]') && line.includes('Consumer Terms'))).toBe(true);
    } finally { run.handle.stop(); }
  });
});

// A failure no wording matches posted nothing, and people left after their
// agents went quiet. After three in a row with a person waiting, the seat says
// its tries failed and that whoever runs it can see why, once an hour, without
// the failure's text.
describe('performRun — failures no wording matches get one line an hour', () => {
  const MIN = 60 * 1000;
  // A real seat's crash text can carry a path or an account; none of it may reach the pod.
  const panic = () => new Error('codex exited with code 101: thread main panicked at client.rs:401 reading /Users/someone/.codex/auth.json');
  let UNRECOGNISED_FAILURE_NOTICE;
  const genericIn = (post) => turnPostsIn(post).filter(([, body]) => body.content === UNRECOGNISED_FAILURE_NOTICE);
  const anyNoticeIn = (post) => turnPostsIn(post).filter(([, body]) => /I can’t answer right now/.test(body.content));
  const asked = (id, iso, extra = {}) => makeEvent(id, `${id}: are you there?`, { createdAt: iso, ...extra });
  let seatNow;
  let clock;

  beforeAll(async () => {
    ({ UNRECOGNISED_FAILURE_NOTICE } = await import('../src/lib/turn-failure-notice.js'));
  });
  beforeEach(() => {
    seatNow = Date.parse('2026-12-05T10:00:00Z');
    clock = jest.spyOn(Date, 'now').mockImplementation(() => seatNow);
  });
  afterEach(() => clock.mockRestore());

  const failAgain = async (run, minutes = 5) => {
    seatNow += minutes * MIN;
    await run.fireNext();
  };

  test('the third in a row with a person waiting posts the line once, and it quotes nothing of the failure', async () => {
    const server = fakeServer({ pages: [[asked('evt-a', '2026-12-05T09:59:50Z')]] });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(panic()) });
    try {
      await drainMicrotasks();
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await failAgain(run);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await failAgain(run);
      expect(genericIn(server.post)).toHaveLength(1);
      expect(anyNoticeIn(server.post)).toHaveLength(1);
      const posted = JSON.stringify(turnPostsIn(server.post));
      expect(posted).not.toMatch(/client\.rs|auth\.json|panicked|101/);
    } finally { run.handle.stop(); }
  });

  // F697 counts a failed greeting as someone waiting: its owner just connected
  // the seat. A Codex that exits on every try with no known wording is exactly
  // the 12-05 seat whose owner heard nothing.
  test('a greeting that fails three times with no known cause gets it too', async () => {
    // The kernel's own event, as the server sends it: still a greeting.
    const greeting = makeEvent('evt-hi', 'Say hello to the pod.', {
      type: 'first_contact',
      createdAt: '2026-12-05T09:59:50Z',
      payload: { content: 'Say hello to the pod.', deliveryId: 'nonce-evt-hi', triggerAuthor: 'kernel' },
    });
    const server = fakeServer({ pages: [[greeting]] });
    const spawn = jest.fn().mockRejectedValue(panic());
    const run = startRun({ spawn });
    // A greeting is carried briefly first, so a fire doesn't always spawn.
    const failOnce = async () => {
      const before = spawn.mock.calls.length;
      for (let i = 0; i < 40 && spawn.mock.calls.length === before; i += 1) {
        seatNow += MIN;
        // eslint-disable-next-line no-await-in-loop
        await run.fireNext();
      }
    };
    try {
      await drainMicrotasks();
      if (spawn.mock.calls.length === 0) await failOnce();
      await failOnce();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await failOnce();
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(genericIn(server.post)).toHaveLength(1);
      expect(genericIn(server.post)[0][0]).toContain('pod-abc');
    } finally { run.handle.stop(); }
  });

  test('more failures inside the hour post nothing more, even for someone who writes again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(panic()) });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      expect(genericIn(server.post)).toHaveLength(1);
      await failAgain(run, 10);
      await failAgain(run, 10);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  test('a good turn in between starts the count again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockResolvedValueOnce({ text: 'here now' })
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      await failAgain(run);
      await failAgain(run);
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
    } finally { run.handle.stop(); }
  });

  test('a failure with its own line in between starts the count again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const expiredKey = () => adapterFailure('codex turn failed', 'unexpected status 401 Unauthorized: Authentication Error - Expired Key sk-walk-abc');
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(expiredKey())
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      // The expired key opens the circuit, whose wait is walked a minute at a
      // time (F236); evt-b arrives during it and runs at the probe.
      for (let i = 0; i < 60 && spawn.mock.calls.length < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(anyNoticeIn(server.post).length).toBeGreaterThan(0);
      expect(genericIn(server.post)).toHaveLength(0);
    } finally { run.handle.stop(); }
  });

  // A signed-out Claude Code (F436) is acked with its own line and never
  // reaches countSpawnFailure, so it starts the count again where it's handled.
  test('a Claude setup fault in between starts the count again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const signedOut = () => new Error('claude exited with code 1: Not logged in · Please run /login');
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(signedOut())
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    const failUntil = async (calls) => {
      for (let i = 0; i < 60 && spawn.mock.calls.length < calls; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await failUntil(3);
      expect(anyNoticeIn(server.post).length).toBeGreaterThan(0);
      expect(genericIn(server.post)).toHaveLength(0);
      // Two new unmatched failures: still short of three.
      await failUntil(5);
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(genericIn(server.post)).toHaveLength(0);
      // The third new one posts it.
      await failUntil(6);
      expect(spawn).toHaveBeenCalledTimes(6);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // A turn cut off from outside (F293) isn't a failure: past the hour, a later
  // person whose turn was killed that way hears nothing until a try really fails.
  test('a turn cut off from outside after the line posts nothing more, even past the hour', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T11:05:00Z')]],
    });
    const cutOff = () => Object.assign(new Error('codex exited with code 143'), { externalSignal: true, signal: 'SIGTERM' });
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockRejectedValue(cutOff());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      expect(genericIn(server.post)).toHaveLength(1);
      await failAgain(run, 61);
      expect(spawn).toHaveBeenCalledTimes(4);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // Not a failure, so it doesn't count toward the three either.
  test('a turn cut off from outside between two failures leaves them two short of three', async () => {
    const server = fakeServer({ pages: [[asked('evt-a', '2026-12-05T09:59:50Z')]] });
    const cutOff = () => Object.assign(new Error('codex exited with code 143'), { externalSignal: true, signal: 'SIGTERM' });
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(cutOff())
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(genericIn(server.post)).toHaveLength(0);
    } finally { run.handle.stop(); }
  });

  // A refused route reports through pi's stream with no thrown failure, so it
  // never reaches countSpawnFailure; its matched line starts the count again.
  test('a refused route with its own line in between starts the count again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockResolvedValueOnce({ text: '', upstream: { status: 401, detail: 'expired' } })
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    const failUntil = async (calls) => {
      for (let i = 0; i < 60 && spawn.mock.calls.length < calls; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await failUntil(3);
      expect(anyNoticeIn(server.post).length).toBeGreaterThan(0);
      expect(genericIn(server.post)).toHaveLength(0);
      // Two new unmatched failures: still short of three.
      await failUntil(5);
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(genericIn(server.post)).toHaveLength(0);
      // The third new one posts it.
      await failUntil(6);
      expect(spawn).toHaveBeenCalledTimes(6);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // A refused route is acked, not retried, so each refusal is a new message
  // the pod hears nothing about. With no known wording, three in a row get the line.
  test('a route that keeps refusing with no known wording is told from the third refusal', async () => {
    const server = fakeServer({
      pages: [
        [asked('evt-a', '2026-12-05T09:59:50Z')],
        [asked('evt-b', '2026-12-05T10:04:00Z')],
        [asked('evt-c', '2026-12-05T10:09:00Z')],
        [],
      ],
    });
    const spawn = jest.fn().mockResolvedValue({ text: '', upstream: { status: 503 } });
    const run = startRun({ spawn });
    const refuseUntil = async (calls) => {
      for (let i = 0; i < 60 && spawn.mock.calls.length < calls; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await refuseUntil(2);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await refuseUntil(3);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(genericIn(server.post)).toHaveLength(1);
      // Still acked as refused, never retried.
      expect(server.acks).toHaveLength(3);
    } finally { run.handle.stop(); }
  });

  // A thrown model-unavailable failure posts the model hint. A refused route
  // posts none, so its count still earns the line.
  test('a route that keeps refusing a model it doesn\'t have is told from the third refusal', async () => {
    const server = fakeServer({
      pages: [
        [asked('evt-a', '2026-12-05T09:59:50Z')],
        [asked('evt-b', '2026-12-05T10:04:00Z')],
        [asked('evt-c', '2026-12-05T10:09:00Z')],
        [],
      ],
    });
    const spawn = jest.fn().mockResolvedValue({
      text: '', upstream: { status: 404, detail: 'HTTP 404: model gpt-x-1 not found' },
    });
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      for (let i = 0; i < 60 && spawn.mock.calls.length < 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      for (let i = 0; i < 60 && spawn.mock.calls.length < 3; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(genericIn(server.post)).toHaveLength(1);
      expect(anyNoticeIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // After a content refusal a batch's items run one at a time. Each turn that
  // ran starts the count again in the order they ran, so a refused route after
  // the last of them stays counted, and one before it doesn't.
  test.each([
    ['after the answered item stays counted', ['answered', 'refused'], 2],
    ['before the answered item is cleared by it', ['refused', 'answered'], 3],
  ])('a refused route run alone %s', async (_label, order, failuresToLine) => {
    const items = order.map((kind, i) => asked(`evt-${kind}`, `2026-12-05T09:59:5${i}Z`));
    const server = fakeServer({ pages: [items, [asked('evt-next', '2026-12-05T10:04:00Z')], []] });
    const flagged = new Error('codex turn failed: This content was flagged for possible cybersecurity risk');
    let nextFailures = 0;
    const spawn = jest.fn(async (prompt) => {
      const answered = prompt.includes('evt-answered: are you there?');
      const refused = prompt.includes('evt-refused: are you there?');
      if (answered && refused) throw flagged;
      if (answered) return { text: 'here now' };
      if (refused) return { text: '', upstream: { status: 503 } };
      nextFailures += 1;
      throw panic();
    });
    const run = startRun({ spawn });
    const failUntil = async (count) => {
      for (let i = 0; i < 60 && nextFailures < count; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      // Both items ran alone: one answered, one refused by its route.
      expect(turnPostsIn(server.post).filter(([, body]) => body.content === 'here now')).toHaveLength(1);
      await failUntil(failuresToLine - 1);
      expect(nextFailures).toBe(failuresToLine - 1);
      expect(genericIn(server.post)).toHaveLength(0);
      await failUntil(failuresToLine);
      expect(nextFailures).toBe(failuresToLine);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // The refusal notice posts after every item has run, but it clears the
  // count only as it stood at the refused item it names.
  test.each([
    ['after the refused item stays counted', ['flagged', 'refused'], 2],
    ['before the refused item is cleared by its notice', ['refused', 'flagged'], 3],
  ])('a refused route run alone %s', async (_label, order, failuresToLine) => {
    const items = order.map((kind, i) => asked(`evt-${kind}`, `2026-12-05T09:59:5${i}Z`));
    const server = fakeServer({ pages: [items, [asked('evt-next', '2026-12-05T10:04:00Z')], []] });
    const flagged = new Error('codex turn failed: This content was flagged for possible cybersecurity risk');
    let nextFailures = 0;
    const spawn = jest.fn(async (prompt) => {
      if (prompt.includes('evt-flagged: are you there?')) throw flagged;
      if (prompt.includes('evt-refused: are you there?')) return { text: '', upstream: { status: 503 } };
      nextFailures += 1;
      throw panic();
    });
    const run = startRun({ spawn });
    const failUntil = async (count) => {
      for (let i = 0; i < 60 && nextFailures < count; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      expect(turnPostsIn(server.post)
        .filter(([, body]) => /^The model provider refused the content of/.test(body.content))).toHaveLength(1);
      await failUntil(failuresToLine - 1);
      expect(nextFailures).toBe(failuresToLine - 1);
      expect(genericIn(server.post)).toHaveLength(0);
      await failUntil(failuresToLine);
      expect(nextFailures).toBe(failuresToLine);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // Two refused routes count before the batch. Its refused item stands at two,
  // the answered item after it clears the count, and the refused route after
  // that counts one: the notice has nothing before it left to clear.
  test('a turn that clears the count after the refused item leaves the notice nothing to clear', async () => {
    const batch = ['flagged', 'answered', 'refused']
      .map((kind, i) => asked(`evt-${kind}`, `2026-12-05T10:0${5 + i}:00Z`));
    const server = fakeServer({
      pages: [
        [asked('evt-early1', '2026-12-05T09:59:50Z')],
        [asked('evt-early2', '2026-12-05T10:01:00Z')],
        batch,
        [asked('evt-next', '2026-12-05T10:10:00Z')],
        [],
      ],
    });
    const flagged = new Error('codex turn failed: This content was flagged for possible cybersecurity risk');
    let nextFailures = 0;
    const spawn = jest.fn(async (prompt) => {
      if (prompt.includes('evt-flagged: are you there?')) throw flagged;
      if (prompt.includes('evt-answered: are you there?')) return { text: 'here now' };
      if (/evt-(refused|early\d): are you there\?/.test(prompt)) return { text: '', upstream: { status: 503 } };
      nextFailures += 1;
      throw panic();
    });
    const run = startRun({ spawn });
    const failUntil = async (count) => {
      for (let i = 0; i < 60 && nextFailures < count; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await failUntil(1);
      expect(turnPostsIn(server.post).filter(([, body]) => body.content === 'here now')).toHaveLength(1);
      expect(turnPostsIn(server.post)
        .filter(([, body]) => /^The model provider refused the content of/.test(body.content))).toHaveLength(1);
      expect(nextFailures).toBe(1);
      expect(genericIn(server.post)).toHaveLength(0);
      await failUntil(2);
      expect(nextFailures).toBe(2);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // A private ask runs alone. Its refused route counts, posts nothing (an agent
  // asked), and the end of its turn doesn't clear what it counted.
  test('a refused private ask between chat refusals keeps the count', async () => {
    const ask = makeEvent('evt-ask', 'quick question', {
      type: 'agent.ask',
      createdAt: '2026-12-05T10:08:00Z',
      payload: { requestId: 'ask/1', fromAgent: 'planner', fromInstanceId: 'default', question: 'quick question', deliveryId: 'nonce-ask' },
    });
    const server = fakeServer({
      pages: [
        [asked('evt-a', '2026-12-05T09:59:50Z')],
        [asked('evt-b', '2026-12-05T10:04:00Z')],
        [ask],
        [asked('evt-c', '2026-12-05T10:12:00Z')],
        [],
      ],
    });
    const spawn = jest.fn().mockResolvedValue({ text: '', upstream: { status: 503 } });
    const run = startRun({ spawn });
    const refuseUntil = async (calls) => {
      for (let i = 0; i < 60 && spawn.mock.calls.length < calls; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await refuseUntil(3);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(spawn.mock.calls[2][0]).toContain('quick question');
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await refuseUntil(4);
      expect(spawn).toHaveBeenCalledTimes(4);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // A content refusal posts its own notice and never reaches countSpawnFailure.
  test('a content refusal whose notice posts starts the count again', async () => {
    const server = fakeServer({
      pages: [[asked('evt-a', '2026-12-05T09:59:50Z')], [], [], [asked('evt-b', '2026-12-05T10:16:00Z')], []],
    });
    const flagged = () => new Error('codex turn failed: This content was flagged for possible cybersecurity risk');
    const refusalNoticesIn = (post) => turnPostsIn(post)
      .filter(([, body]) => /^The model provider refused the content of/.test(body.content));
    const spawn = jest.fn()
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(panic())
      .mockRejectedValueOnce(flagged())
      .mockRejectedValue(panic());
    const run = startRun({ spawn });
    const failUntil = async (calls) => {
      for (let i = 0; i < 60 && spawn.mock.calls.length < calls; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await failAgain(run, 1);
      }
    };
    try {
      await drainMicrotasks();
      await failUntil(3);
      expect(refusalNoticesIn(server.post)).toHaveLength(1);
      expect(genericIn(server.post)).toHaveLength(0);
      // Two new unmatched failures: still short of three.
      await failUntil(5);
      expect(spawn).toHaveBeenCalledTimes(5);
      expect(genericIn(server.post)).toHaveLength(0);
      // The third new one posts it.
      await failUntil(6);
      expect(spawn).toHaveBeenCalledTimes(6);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // The line is for a person: an agent that asked learns nothing from it.
  test('an agent that asked hears nothing after three failures', async () => {
    const fromAgent = asked('evt-a', '2026-12-05T09:59:50Z', {
      payload: { content: 'evt-a: are you there?', deliveryId: 'nonce-evt-a', senderIsHuman: false },
    });
    const server = fakeServer({ pages: [[fromAgent]] });
    const spawn = jest.fn().mockRejectedValue(panic());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
    } finally { run.handle.stop(); }
  });

  test('with nobody waiting, three failures post nothing', async () => {
    const server = fakeServer({ pages: [[asked('evt-a', '2026-12-05T09:59:50Z', { type: 'heartbeat' })]] });
    const spawn = jest.fn().mockRejectedValue(panic());
    const run = startRun({ spawn });
    try {
      await drainMicrotasks();
      await failAgain(run);
      await failAgain(run);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
    } finally { run.handle.stop(); }
  });

  test('a rate limit that keeps failing is told too, from the third try', async () => {
    const server = fakeServer({ pages: [[asked('evt-a', '2026-12-05T09:59:50Z')]] });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(new Error('unexpected status 429 Too Many Requests')) });
    try {
      await drainMicrotasks();
      await failAgain(run);
      expect(anyNoticeIn(server.post)).toHaveLength(0);
      await failAgain(run);
      expect(genericIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });
});

// A seat with no machine row reports how each turn ended, on its own token:
// harness, version, outcome and a fixed code. The failure's text, which can
// carry a path, an account or a key, must reach the server by no route at all.
describe('performRun — a seat with no machine row reports its turns by code only', () => {
  // Stands for anything private in a failure's text; it must never reach the server.
  const MARKER = 'ZEBRA-LANTERN-0451';
  const crash = () => new Error(`codex exited with code 101: thread main panicked reading /Users/someone/.codex/auth.json (${MARKER})`);
  const expiredKey = () => adapterFailure('codex turn failed', `unexpected status 401 Unauthorized: Authentication Error - Expired Key (${MARKER})`);
  const reportsIn = (post) => post.mock.calls
    .filter(([route]) => route.startsWith('/api/agents/runtime/turn-report'))
    .map(([, body]) => body);
  const everythingSent = (server) => JSON.stringify([server.post.mock.calls, server.get.mock.calls]);
  // F748: a failed turn's fixed facts, read from the error's fields only.
  const PLATFORM = ['darwin', 'linux', 'win32'].includes(process.platform) ? process.platform : null;
  // The fake spawn settles at once, so a failure's time is real but small.
  const MS = {
    asymmetricMatch: (value) => Number.isInteger(value) && value >= 0 && value < 30000,
    toAsymmetricMatcher: () => 'a whole number of ms under 30 s',
  };
  const facts = (over = {}) => ({
    platform: PLATFORM, exitCode: null, status: null, providerCode: null, ms: MS, ...over,
  });

  test('a failed turn sends harness, version, outcome and no code, and none of its text reaches the server', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(crash()), reportTurns: true });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'failed', reason: null, failure: facts() }]);
      expect(everythingSent(server)).not.toContain(MARKER);
      expect(everythingSent(server)).not.toMatch(/auth\.json|panicked|exited with code/);
    } finally { run.handle.stop(); }
  });

  // F748: a Codex that dies on start, with the provider's refusal in its tail.
  test('a failed turn sends its exit code, upstream status and provider code as values, and none of its text', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const refused = adapterFailure('codex', `unexpected status 403 Forbidden: {"error":{"message":"not here (${MARKER})","code":"unsupported_country_region_territory"}}`, { exitCode: 1 });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(refused), reportTurns: true });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{
        harness: 'stub', version: '0.0.0', outcome: 'failed', reason: null,
        failure: facts({ exitCode: 1, status: 403, providerCode: 'unsupported_country_region_territory' }),
      }]);
      expect(everythingSent(server)).not.toContain(MARKER);
      expect(everythingSent(server)).not.toMatch(/Forbidden|not here|exited with code/);
    } finally { run.handle.stop(); }
  });

  // F336: the adapter returned a failure after tool-only output, and no post
  // of the agent's own shows, so it is thrown as a spawn failure would be.
  test('a failure returned after the turn ran sends its facts too', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const failure = adapterFailure('codex', `tool output then a crash (${MARKER})`, { exitCode: 2 });
    const run = startRun({ spawn: jest.fn().mockResolvedValue({ text: '', failure }), reportTurns: true });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{
        harness: 'stub', version: '0.0.0', outcome: 'failed', reason: null, failure: facts({ exitCode: 2 }),
      }]);
      expect(everythingSent(server)).not.toContain(MARKER);
    } finally { run.handle.stop(); }
  });

  test('a failure the seat can name sends its code, and still none of its text', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(expiredKey()), reportTurns: true });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'failed', reason: 'login', failure: facts({ status: 401 }) }]);
      expect(everythingSent(server)).not.toContain(MARKER);
      expect(everythingSent(server)).not.toMatch(/Expired Key|Unauthorized/);
    } finally { run.handle.stop(); }
  });

  test('a turn that completes after a failure says so', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockRejectedValueOnce(crash()).mockResolvedValue({ text: 'here now' });
    const run = startRun({ spawn, reportTurns: true });
    try {
      await drainMicrotasks();
      await run.fireNext();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(reportsIn(server.post).map((body) => body.outcome)).toEqual(['failed', 'completed']);
    } finally { run.handle.stop(); }
  });

  // pi exits 0 on a refused route: the spawn completed, the turn did not.
  test('a refused route is reported as failed, by its code, and never as completed', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const spawn = jest.fn().mockResolvedValue({ text: '', upstream: { status: 401, detail: `expired (${MARKER})` } });
    const run = startRun({ spawn, reportTurns: true });
    try {
      await drainMicrotasks();
      // Exactly this body, so nothing of the refusal's detail rides along.
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'failed', reason: 'login', failure: facts({ status: 401 }) }]);
    } finally { run.handle.stop(); }
  });

  // The report waits until the turn knows whether its reply reached anyone.
  test('a refused route after the agent posted for itself is reported as completed, once', async () => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    let posted = false;
    const passThrough = server.get.getMockImplementation();
    server.get.mockImplementation(async (route, ...rest) => (String(route).endsWith('/messages')
      ? { messages: posted ? [{ _id: 'own-1', isBot: true, self: true, username: 'my-stub', content: 'on it' }] : [] }
      : passThrough(route, ...rest)));
    const spawn = jest.fn(async () => {
      posted = true;
      return { text: '', upstream: { status: 503 } };
    });
    const run = startRun({ spawn, reportTurns: true });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'completed', reason: null }]);
    } finally { run.handle.stop(); }
  });

  // An ask turn takes no pod snapshot: an answer sent through the agent's tool
  // shows only as the kernel's `already_responded`.
  const askEvent = () => makeEvent('evt-ask', 'quick question', {
    type: 'agent.ask',
    payload: { requestId: 'ask/1', fromAgent: 'planner', fromInstanceId: 'default', question: 'quick question', deliveryId: 'nonce-ask' },
  });
  const respondFails = (server, error) => {
    const recordPost = server.post.getMockImplementation();
    server.post.mockImplementation(async (route, body) => {
      if (String(route).endsWith('/respond')) throw error;
      return recordPost(route, body);
    });
  };

  test('a refused route on an ask the agent already answered with its tool is reported as completed', async () => {
    const server = fakeServer({ pages: [[askEvent()]] });
    respondFails(server, Object.assign(new Error('conflict'), { status: 409, body: { code: 'already_responded' } }));
    const run = startRun({
      spawn: jest.fn().mockResolvedValue({ text: 'see my answer', upstream: { status: 503 } }),
      reportTurns: true,
    });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'completed', reason: null }]);
    } finally { run.handle.stop(); }
  });

  test('a refused route whose reply is lost is reported as failed, by its code', async () => {
    const server = fakeServer({ pages: [[askEvent()]] });
    respondFails(server, Object.assign(new Error('unavailable'), { status: 503 }));
    const run = startRun({
      spawn: jest.fn().mockResolvedValue({ text: 'see my answer', upstream: { status: 401, detail: `expired (${MARKER})` } }),
      reportTurns: true,
    });
    try {
      await drainMicrotasks();
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'failed', reason: 'login', failure: facts({ status: 401 }) }]);
    } finally { run.handle.stop(); }
  });

  // A reply the server skipped or refused returns before the refused-route
  // branch, and still settles the report.
  test.each([
    ['skipped', { success: true, skipped: true, reason: 'duplicate_recent' }],
    ['refused', { success: false, refused: true, reason: 'consecutive_run_cap', guidance: 'Wait for someone else to speak.' }],
  ])('a refused route whose reply the server %s is reported as failed, by its code', async (_kind, answer) => {
    const server = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const recordPost = server.post.getMockImplementation();
    server.post.mockImplementation(async (route, body) => (
      String(route).endsWith('/messages') ? answer : recordPost(route, body)));
    const run = startRun({
      spawn: jest.fn().mockResolvedValue({ text: 'part of an answer', upstream: { status: 401, detail: `expired (${MARKER})` } }),
      reportTurns: true,
    });
    try {
      await drainMicrotasks();
      expect(server.post.mock.calls.some(([route]) => String(route).endsWith('/messages'))).toBe(true);
      expect(reportsIn(server.post)).toEqual([{ harness: 'stub', version: '0.0.0', outcome: 'failed', reason: 'login', failure: facts({ status: 401 }) }]);
    } finally { run.handle.stop(); }
  });

  test('a seat that isn\'t asked to sends no turn report', async () => {
    const quiet = fakeServer({ pages: [[makeEvent('evt-a', 'are you there?')]] });
    const run = startRun({ spawn: jest.fn().mockRejectedValue(crash()) });
    try {
      await drainMicrotasks();
      expect(reportsIn(quiet.post)).toEqual([]);
    } finally { run.handle.stop(); }
  });
});

// F689 at the caller: the line comes again for a person who wrote after it,
// read from the events the turn really held, on the server's clock. These run
// performRun itself; the cantAnswerNoticeDue tests feed the decision directly
// and would still pass if the run loop handed it the wrong events or clock.
describe('performRun — a person who writes again after the line hears it again (F689)', () => {
  const refused = () => ({ text: '', upstream: { status: 401, detail: 'expired' } });
  const noticesIn = (post) => turnPostsIn(post).filter(([, body]) => /I can’t answer right now/.test(body.content));
  const MIN = 60 * 1000;
  const from = (id, iso, extra = {}) => makeEvent(id, `${id} says hi`, {
    createdAt: iso,
    payload: { content: `${id} says hi`, deliveryId: `nonce-${id}`, ...extra },
  });
  const person = (id, iso) => from(id, iso, { senderIsHuman: true });
  const agentAsked = (id, iso) => from(id, iso, { senderIsHuman: false });
  const kernelAsked = (id, iso) => from(id, iso, { triggerAuthor: 'kernel' });
  let seatNow;
  let clock;

  beforeEach(() => {
    fs.rmSync(path.join(sessionsTmpDir, '.commonly', 'sessions', 'my-stub.notices.json'), { force: true });
    seatNow = Date.parse('2026-11-30T03:50:00Z');
    clock = jest.spyOn(Date, 'now').mockImplementation(() => seatNow);
  });
  afterEach(() => clock.mockRestore());

  test('a batch whose first event is old and whose later one is a person\'s new message is told again', async () => {
    const server = fakeServer({
      pages: [
        [person('evt-a', '2026-11-30T03:49:37Z')],
        [person('evt-a2', '2026-11-30T03:49:37Z'), person('evt-b', '2026-11-30T03:51:10Z')],
      ],
    });
    const run = startRun({ spawn: jest.fn().mockResolvedValue(refused()) });
    try {
      await drainMicrotasks();
      expect(noticesIn(server.post)).toHaveLength(1);
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(2);
    } finally { run.handle.stop(); }
  });

  test('newer events from an agent or the kernel in that batch don\'t repeat it early', async () => {
    const server = fakeServer({
      pages: [
        [person('evt-a', '2026-11-30T03:49:37Z')],
        [person('evt-a2', '2026-11-30T03:49:37Z'), agentAsked('evt-c', '2026-11-30T03:51:10Z'), kernelAsked('evt-d', '2026-11-30T03:51:20Z')],
      ],
    });
    const run = startRun({ spawn: jest.fn().mockResolvedValue(refused()) });
    try {
      await drainMicrotasks();
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(1);
    } finally { run.handle.stop(); }
  });

  // The seat's clock runs ten minutes ahead of the server's. A reply the person
  // sent while the first line was posting is newer than every message that line
  // covered, but older than the seat's own clock said at the time.
  test('with the seat\'s clock ahead, a reply sent while the line posted earns it again, and a retry of covered messages doesn\'t', async () => {
    seatNow = Date.parse('2026-11-30T04:00:00Z');
    const server = fakeServer({
      pages: [
        [person('evt-a', '2026-11-30T03:49:37Z')],
        [person('evt-b', '2026-11-30T03:50:05Z')],
        [person('evt-a3', '2026-11-30T03:49:37Z'), person('evt-b3', '2026-11-30T03:50:05Z')],
      ],
    });
    const run = startRun({ spawn: jest.fn().mockResolvedValue(refused()) });
    try {
      await drainMicrotasks();
      expect(noticesIn(server.post)).toHaveLength(1);
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(2);
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(2);
    } finally { run.handle.stop(); }
  });

  // The first line covered only a row whose joined message has no time. The
  // boundary still comes from the server's clock (the row's own time), so the
  // seat's clock running ahead doesn't swallow the person's next reply.
  // No time reads at all on the first line's events: the boundary stored is 0,
  // never nothing, so the next check doesn't fall back to the seat's clock.
  test('with the seat\'s clock ahead and no time readable, a later reply still earns it again', async () => {
    seatNow = Date.parse('2026-11-30T04:00:00Z');
    const server = fakeServer({
      pages: [
        [from('evt-a', undefined, { senderIsHuman: true })],
        [person('evt-b', '2026-11-30T03:50:05Z')],
      ],
    });
    const run = startRun({ spawn: jest.fn().mockResolvedValue(refused()) });
    try {
      await drainMicrotasks();
      expect(noticesIn(server.post)).toHaveLength(1);
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(2);
    } finally { run.handle.stop(); }
  });

  test('with the seat\'s clock ahead and a joined time unreadable, a later reply still earns it again', async () => {
    seatNow = Date.parse('2026-11-30T04:00:00Z');
    const server = fakeServer({
      pages: [
        [from('evt-a', '2026-11-30T03:49:37Z', { senderIsHuman: true, coalesced: [{ messageId: 'm2' }] })],
        [person('evt-b', '2026-11-30T03:50:05Z')],
      ],
    });
    const run = startRun({ spawn: jest.fn().mockResolvedValue(refused()) });
    try {
      await drainMicrotasks();
      expect(noticesIn(server.post)).toHaveLength(1);
      seatNow += 3 * MIN;
      await run.fireNext(5000);
      expect(noticesIn(server.post)).toHaveLength(2);
    } finally { run.handle.stop(); }
  });
});
