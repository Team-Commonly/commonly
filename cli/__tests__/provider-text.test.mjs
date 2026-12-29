/**
 * What a provider or its CLI printed never reaches an error message, a log
 * line, a pod or the server. The keys here fit no known shape on purpose, so a
 * pattern can't be what hides them.
 */
import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

// The run loop keeps its sessions and handled events under the home folder.
const fakeHome = await mkdtemp(join(tmpdir(), 'provider-text-home-'));
const os = await import('node:os');
const homed = { ...os, homedir: () => fakeHome };
jest.unstable_mockModule('os', () => ({ ...homed, default: homed }));
jest.unstable_mockModule('node:os', () => ({ ...homed, default: homed }));
afterAll(() => rm(fakeHome, { recursive: true, force: true }));

const createClient = jest.fn();
jest.unstable_mockModule('../src/lib/api.js', () => ({ createClient }));
jest.unstable_mockModule('../src/lib/pod-focus.js', () => ({
  FOCUS_FRAME_MAX_CODE_POINTS: 8000,
  formatPodFocusFrame: () => '',
  readPodFocus: async (_client, podId) => ({ podId, revision: 0, focus: null }),
}));
const { default: pi } = await import('../src/lib/adapters/pi.js');
const { default: goose, readGooseStream } = await import('../src/lib/adapters/goose.js');
const { classifySpawnFailure } = await import('../src/lib/spawn-retry.js');
const { cantAnswerNotice } = await import('../src/lib/turn-failure-notice.js');
const { modelUnavailableFailure } = await import('../src/lib/model-unavailable.js');
const { refusedRoute, withholdProviderText } = await import('../src/lib/provider-text.js');
const { failureNameOf } = await import('../src/lib/supervised-turn.js');
const { performRun } = await import('../src/commands/agent.js');

// Made up, and joined here so that no key-shaped text sits in the file.
const KEY = ['madeup', 'Qz7Vk2', 'notakey', 'Wx4Rj'].join('');
const line = (event) => `${JSON.stringify(event)}\n`;
const everything = (error) => [error.message, error.stack, String(error), JSON.stringify(error), inspect(error, { showHidden: true })].join('\n');
// Any 6 characters in a row of the key count as a leak, so half a key does too.
const pieces = Array.from({ length: KEY.length - 5 }, (_, i) => KEY.slice(i, i + 6));
const expectNoKey = (text) => expect(pieces.filter((piece) => text.includes(piece))).toEqual([]);

const child = ({ stdout = '', stderr = '', code = 1, signal = null }) => () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {};
  setImmediate(() => {
    if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
    [].concat(stderr).filter(Boolean).forEach((chunk) => proc.stderr.emit('data', Buffer.from(chunk)));
    proc.emit('close', code, signal);
  });
  return proc;
};

let home;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'provider-text-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const env = () => ({ PATH: '/usr/bin:/bin', HOME: home, COMMONLY_LITELLM_KEY: 'declared-key-0001', ODD_SETTING: KEY });
const runPi = (out) => pi.spawn('hi', {
  cwd: home, agentName: 'kai', env: env(), environment: { model: 'm-1' }, _piHome: home, _spawnImpl: child(out),
}).then((reply) => reply, (error) => error);
const runGoose = (out, version = '1.54.0') => goose.spawn('hi', {
  cwd: home, agentName: 'kai', env: env(), environment: { model: 'm-1' }, _binaryPath: '/usr/bin/true', _version: version, _spawnImpl: child(out),
}).then((reply) => reply, (error) => error);

const partial = line({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'so far' }] } });

describe('a failed pi turn', () => {
  test.each([
    ['an early exit', { stderr: `401 rejected ${KEY}` }],
    ['an early exit with long output', { stderr: `${KEY}${'z'.repeat(590)}` }],
    ['an error event', { stdout: line({ type: 'error', message: `bad key:\n${KEY}` }) }],
    ['a failure after part of an answer', { stdout: partial, stderr: `rejected ${KEY}` }],
    ['a cut after part of an answer', { stdout: partial, stderr: `${KEY}${'z'.repeat(590)}` }],
  ])('%s shows none of it', async (_name, out) => {
    const error = await runPi(out);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^pi exited/);
    expectNoKey(everything(error));
  });

  test('the status is still named, and the cause still decides the retry and the notice', async () => {
    const error = await runPi({ stderr: `429 You exceeded your current quota ${KEY}` });
    expect(error.message).toContain('429');
    expect(classifySpawnFailure(error)).toBe('quota');
    const login = await runPi({ stderr: '401 {"error":"unauthorized"}' });
    expect(classifySpawnFailure(login)).toBe('configuration');
    expect(cantAnswerNotice(login)?.cause).toBe('login');
  });
});

describe('a failed Goose turn', () => {
  test.each([
    ['an exit with long output', { stderr: `${KEY}${'z'.repeat(8192 - 12)}` }],
    ['an extension line split across writes', { stderr: [`Failed to start extension 'commonly': ${KEY.slice(0, 12)}`, `${KEY.slice(12)}\n`], code: 0 }],
    ['a stream error', { stdout: line({ type: 'error', error: { message: `401: {"error":{"message":"bad key:\\n${KEY}"}}` } }) }],
  ])('%s shows none of it', async (_name, out) => {
    const error = await runGoose(out);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^goose exited/);
    expectNoKey(everything(error));
  });

  const says = (text) => line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const done = line({ type: 'complete' });
  // Goose 1.54's own messages, with exit 0 and `complete`, as for an answer.
  test.each([
    ['runtime', `Ran into this error: Request failed: bad key ${KEY}.\n\nPlease retry if you think this is a transient or recoverable error.`],
    ['quota', `Ran into this error: Request failed: insufficient_quota ${KEY}.\n\nPlease retry if you think this is a transient or recoverable error.`],
    ['runtime', `Ran into this error trying to compact: ${KEY}.\n\nPlease try again or create a new session`],
    ['runtime', `Network error: ${KEY}\n\nPlease resend your message to try again.`],
    ['content_refused', `The provider refused this request.\n\n${KEY}\n\nPlease start a new session to continue — resending this conversation is likely to be refused again.`],
  ])('an error Goose sends as an answer is a failure (%s): %s', async (kind, text) => {
    const error = await runGoose({ stdout: says('Looking.') + says(text) + done, code: 0 });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('goose exited with code 0: the turn did not finish');
    expectNoKey(everything(error));
    expect(classifySpawnFailure(error)).toBe(kind);
  });

  test('a cause far into the error still decides the retry', async () => {
    const text = `Ran into this error: Request failed: ${'word '.repeat(150)}insufficient_quota.\n\nPlease retry if you think this is a transient or recoverable error.`;
    expect(classifySpawnFailure(await runGoose({ stdout: says(text) + done, code: 0 }))).toBe('quota');
  });

  // The wording is Goose's own: map_http_error in http_status.rs and the message
  // builder in message.rs, the same at v1.54.0 and v1.59.0.
  test.each(['401: {"error":"unauthorized"}', 'Request failed: 401 Unauthorized', `Authentication error: Authentication failed for https://api.example.test/v1/chat/completions. Status: 401 Unauthorized. Response: invalid key ${KEY}, not Status: 403`])(
    'a refused key gets the sign-in notice: %s', async (cause) => {
      const wrapped = `Ran into this error: ${cause}.\n\nPlease retry if you think this is a transient or recoverable error.`;
      const asText = await runGoose({ stdout: says(wrapped) + done, code: 0 });
      // An error event carries the same wording around the cause, on 1.59.0 too.
      const asEvent = await runGoose({ stdout: line({ type: 'error', error: wrapped }) }, '1.59.0');
      const bareEvent = await runGoose({ stdout: line({ type: 'error', error: { message: cause } }) }, '1.59.0');
      for (const error of [asText, asEvent, bareEvent]) {
        expect(classifySpawnFailure(error)).toBe('configuration');
        expect(cantAnswerNotice(error)?.cause).toBe('login');
        expectNoKey(everything(error));
      }
    });

  test.each([
    ['a tool\'s 401 in the log', { stderr: 'fetch failed: status 401 Unauthorized' }],
    ['a 401 quoted inside another error', { stdout: line({ type: 'error', error: 'Server error: the page said 401 Unauthorized' }) }],
    ['a 403, which Goose also calls an authentication error', { stdout: line({ type: 'error', error: 'Ran into this error: Authentication error: Authentication failed for https://api.example.test/v1/chat/completions. Status: 403 Forbidden. Response: blocked by policy.\n\nPlease retry if you think this is a transient or recoverable error.' }) }],
    ['a 403 for a key over its limit', { stdout: line({ type: 'error', error: 'Authentication error: Authentication failed for https://api.example.test/v1/chat/completions. Status: 403 Forbidden. Response: Key limit exceeded: weekly limit' }) }],
  ])('%s gets no sign-in notice', async (_name, out) => {
    expect(cantAnswerNotice(await runGoose(out))?.cause).not.toBe('login');
  });

  test.each(['billing', 'forbidden', 'capacity', 'content_policy_violation'])(
    'a word far into the log decides nothing: %s', async (word) => {
      expect(classifySpawnFailure(await runGoose({ stderr: `${'ordinary log line\n'.repeat(50)}${word}` }))).toBe('runtime');
    });

  test('a long run of blanks inside the error is classified at once', async () => {
    const error = await runGoose({ stdout: line({ type: 'error', error: `code${' '.repeat(8180)}x` }) }, '1.59.0');
    const started = Date.now();
    for (let i = 0; i < 20; i += 1) { classifySpawnFailure(error); cantAnswerNotice(error); }
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test.each([
    ['one that quotes an error', 'The log says "Ran into this error: Request failed.", so I restarted it.', '1.54.0'],
    ['one that opens like Goose\'s retry line', 'Retry logic encountered an error: usage limit', '1.54.0'],
    ...['1.59.0', '1.60.2', '2.0.0'].map((version) => [`the exact wording on ${version}, which sends errors as errors`,
      'Network error: usage limit\n\nPlease resend your message to try again.', version]),
  ])('an answer is still an answer: %s', async (_name, answer, version) => {
    expect((await runGoose({ stdout: says(answer) + done, code: 0 }, version)).text).toBe(answer);
  });

  test('a version that could not be read is checked for the wording', () => {
    const stdout = says('Network error: x\n\nPlease resend your message to try again.') + done;
    expect(readGooseStream(stdout)).toEqual({ text: '', error: 'x', complete: true });
    expect(readGooseStream(stdout, { version: '1.58.3' }).text).toBe('');
  });

  test('an error event whose error is plain text keeps its cause', async () => {
    const error = await runGoose({ stdout: line({ type: 'error', error: `Credits exhausted: insufficient_quota ${KEY}` }) });
    expect(classifySpawnFailure(error)).toBe('quota');
    expectNoKey(everything(error));
  });
});

describe.each([['pi', runPi], ['goose', runGoose]])('%s', (name, run) => {
  test('a provider code that is no code we know is not kept', async () => {
    expectNoKey(everything(await run({ stderr: `401 {"error":{"code":"${KEY}"}}` })));
    const known = await run({ stderr: '429 {"error":{"code":"insufficient_quota"}}' });
    expect(known.providerCode).toBe(name === 'goose' ? 'insufficient_quota' : undefined);
  });

  test('a killed process is said to be stopped', async () => {
    const error = await run({ code: null, signal: 'SIGTERM' });
    expect(error.message).toMatch(new RegExp(`^${name} was stopped by SIGTERM`));
  });

  test('the turn log names a failure as it did when the text was shown', async () => {
    expect(failureNameOf(await run({ stderr: 'request timed out after 60000ms' })).name).toBe('adapter_timeout');
  });
});

test('a very long run of spaces is handled at once', async () => {
  const spaces = `api key${' '.repeat(400000)}!`;
  const started = Date.now();
  await runPi({ stdout: line({ type: 'error', message: spaces }), stderr: spaces });
  await runGoose({ stderr: spaces });
  classifySpawnFailure(refusedRoute({ status: 401, detail: spaces }));
  expect(Date.now() - started).toBeLessThan(5000);
});

test('a model notice names the agent\'s own model, not a word from withheld text', () => {
  const said = new Error(`404 model: ${KEY}-1 not found`);
  expect(modelUnavailableFailure(said, { fallbackModel: 'm-1' })).toEqual({ model: `${KEY}-1` });
  expect(modelUnavailableFailure(withholdProviderText(said, 'pi exited 1'), { fallbackModel: 'm-1' })).toEqual({ model: 'm-1' });
});

describe('the run loop', () => {
  let events = 0;
  const run = async (spawn) => {
    events += 1;
    const seen = [];
    const post = jest.fn(async () => ({}));
    createClient.mockReturnValue({
      get: jest.fn(async () => ({ events: [{ _id: `evt-${events}`, type: 'chat.mention', podId: 'pod-1', payload: { content: 'hi', messageId: 'm1' } }] })),
      post,
    });
    const { stop } = performRun({
      instanceUrl: 'http://localhost:5000',
      token: 'cm_agent_test',
      agentName: 'kai',
      adapter: { name: 'stub', detect: async () => ({ path: 'pi', version: '1' }), spawn },
      setTimeoutImpl: () => 0,
      log: (text) => seen.push(text),
      onError: (error) => seen.push(everything(error)),
    });
    for (let i = 0; i < 200; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); // eslint-disable-line no-await-in-loop
    stop();
    return { log: seen.join('\n'), sent: JSON.stringify(post.mock.calls) };
  };

  test('a refused route logs the status and our word for the cause, and sends the status alone', async () => {
    const { log, sent } = await run(async () => ({ text: '', upstream: { status: 401, detail: `rejected ${KEY}` } }));
    expect(log).toContain('upstream refused 401 (configuration)');
    expect(sent).toContain('"details":{"status":401}');
    expectNoKey(log + sent);
  });

  test('a turn that threw logs and sends none of it', async () => {
    const { log, sent } = await run(async () => {
      throw withholdProviderText(new Error(`pi exited 1: 401 rejected ${KEY}`), 'pi exited 1 (upstream 401) before it answered');
    });
    expect(log).toContain('pi exited 1 (upstream 401)');
    expectNoKey(log + sent);
  });
});
