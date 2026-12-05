// F693: `daemon setup --code` tells the page that minted the code how far
// setup got, before it has signed in. Fixed stages and reasons only, in order,
// and never in setup's way: no code, a switched-off machine or a failing
// network means no report and no error.
import { jest } from '@jest/globals';

import { createSetupReporter, SETUP_CODE_PATTERN } from '../src/lib/setup-report.js';
import { orchestrateDaemonSetup, stableCliEntry } from '../src/lib/stable-install.js';

const CODE = 'Abc_def-123456XY';
const okFetch = () => jest.fn(async () => ({ ok: true, status: 204 }));
const bodies = (fetchImpl) => fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body));

describe('createSetupReporter', () => {
  it('posts each stage to the instance, in order, with no key', async () => {
    const fetchImpl = okFetch();
    const report = createSetupReporter({
      instanceUrl: 'https://api.example.test/', code: CODE, fetchImpl, env: {}, platform: 'darwin', nodeVersion: 'v20.11.0',
    });
    report('started');
    report('stopped', 'node-too-old');
    await report.flush();

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://api.example.test/api/machines/setup-report',
      'https://api.example.test/api/machines/setup-report',
    ]);
    expect(bodies(fetchImpl)).toEqual([
      { code: CODE, stage: 'started', platform: 'darwin', nodeMajor: 20 },
      { code: CODE, stage: 'stopped', reason: 'node-too-old', platform: 'darwin', nodeMajor: 20 },
    ]);
    const { headers } = fetchImpl.mock.calls[0][1];
    expect(headers.Authorization).toBeUndefined();
    expect(headers['User-Agent']).toMatch(/^commonly-cli\//);
  });

  it('sends the next report only after the one before it settles', async () => {
    let release;
    const fetchImpl = jest.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockImplementation(async () => ({ ok: true }));
    const report = createSetupReporter({ instanceUrl: 'https://api.example.test', code: CODE, fetchImpl, env: {} });
    report('started');
    report('signing-in');
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await report.flush();
    expect(bodies(fetchImpl).map((b) => b.stage)).toEqual(['started', 'signing-in']);
  });

  it('does nothing with no code, a malformed code, or no instance', async () => {
    for (const opts of [{ code: undefined }, { code: 'short' }, { code: 'has spaces in it!' }, { instanceUrl: '' }]) {
      const fetchImpl = okFetch();
      const report = createSetupReporter({
        instanceUrl: 'https://api.example.test', code: CODE, fetchImpl, env: {}, ...opts,
      });
      report('started');
      // eslint-disable-next-line no-await-in-loop
      await report.flush();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('stays off when the machine says not to track', async () => {
    for (const env of [{ DO_NOT_TRACK: '1' }, { DO_NOT_TRACK: 'true' }, { COMMONLY_TELEMETRY: '0' }]) {
      const fetchImpl = okFetch();
      const report = createSetupReporter({ instanceUrl: 'https://api.example.test', code: CODE, fetchImpl, env });
      report('started');
      // eslint-disable-next-line no-await-in-loop
      await report.flush();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
    const fetchImpl = okFetch();
    const report = createSetupReporter({
      instanceUrl: 'https://api.example.test', code: CODE, fetchImpl, env: { DO_NOT_TRACK: '0' },
    });
    report('started');
    await report.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('never throws: a failing network, a hung one, or no fetch at all', async () => {
    const failing = createSetupReporter({
      instanceUrl: 'https://api.example.test', code: CODE, env: {}, fetchImpl: jest.fn(async () => { throw new Error('ECONNREFUSED'); }),
    });
    failing('started');
    await expect(failing.flush()).resolves.toBeUndefined();

    const hung = createSetupReporter({
      instanceUrl: 'https://api.example.test',
      code: CODE,
      env: {},
      timeoutMs: 20,
      fetchImpl: jest.fn((_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      })),
    });
    hung('started');
    await expect(hung.flush()).resolves.toBeUndefined();

    // No fetch at all (null, so the global default isn't taken): nothing is
    // sent, and nothing throws.
    const realFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async () => ({ ok: true }));
    try {
      const none = createSetupReporter({ instanceUrl: 'https://api.example.test', code: CODE, env: {}, fetchImpl: null });
      expect(() => none('started')).not.toThrow();
      await expect(none.flush()).resolves.toBeUndefined();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('cancels each answer\'s body, and a cancel that never settles holds nothing up', async () => {
    const cancel = jest.fn(() => new Promise(() => {}));
    const report = createSetupReporter({
      instanceUrl: 'https://api.example.test', code: CODE, env: {}, fetchImpl: jest.fn(async () => ({ status: 204, body: { cancel } })),
    });
    report('started');
    report('done');
    await expect(report.flush()).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('accepts the code shape the page mints', () => {
    expect(SETUP_CODE_PATTERN.test(CODE)).toBe(true);
    expect(SETUP_CODE_PATTERN.test(`${CODE}x`)).toBe(false);
  });
});

describe('the stages setup reports', () => {
  const HOME = '/home/tester';
  const ensureStable = jest.fn(async () => ({ entry: stableCliEntry(HOME) }));
  const run = async (opts = {}) => {
    const stages = [];
    const report = (stage, reason) => stages.push(reason ? `${stage}:${reason}` : stage);
    const error = await orchestrateDaemonSetup({
      version: '0.1.400',
      instanceUrl: 'https://x.example',
      runCli: jest.fn(async () => {}),
      nodeVersion: 'v22.0.0',
      ensureStable,
      home: HOME,
      report,
      ...opts,
    }).then(() => null, (e) => e);
    return { stages, error };
  };
  const failOn = (step) => jest.fn(async (_entry, args) => {
    if (args.join(' ').startsWith(step)) throw new Error(`\`commonly ${args.join(' ')}\` exited with code 1`);
  });

  it('a setup that finishes: started, signing in, registering, installing, done', async () => {
    const { stages, error } = await run();
    expect(error).toBeNull();
    expect(stages).toEqual(['started', 'signing-in', 'registering', 'installing', 'done']);
  });

  it('an update of a registered computer: started, installing, done', async () => {
    const { stages } = await run({ alreadyRegistered: async () => true });
    expect(stages).toEqual(['started', 'installing', 'done']);
  });

  it('each stop names its reason, and setup still fails with its own message', async () => {
    const cases = [
      [{ nodeVersion: 'v20.11.0' }, ['started', 'stopped:node-too-old'], /too old/],
      [{ foreignDaemon: async () => 'Another account runs a daemon here.' }, ['started', 'stopped:foreign-daemon'], /Another account/],
      [{ ensureStable: jest.fn(async () => { throw new Error('npm install exited with code 1'); }) }, ['started', 'stopped:cli-install-failed'], /npm install/],
      [{ runCli: failOn('login') }, ['started', 'signing-in', 'stopped:login-failed'], /login/],
      [{ runCli: failOn('daemon register') }, ['started', 'signing-in', 'registering', 'stopped:register-failed'], /register/],
      [{ runCli: failOn('daemon install') }, ['started', 'signing-in', 'registering', 'installing', 'stopped:daemon-install-failed'], /finish with/],
    ];
    for (const [opts, expected, message] of cases) {
      // eslint-disable-next-line no-await-in-loop
      const { stages, error } = await run(opts);
      expect(stages).toEqual(expected);
      expect(error.message).toMatch(message);
    }
  });

  // A check outside the named steps: the registration read throws when the
  // daemon record's credential file has loose permissions.
  it('a check outside the named steps that throws still reports one stop, with its own message', async () => {
    const refused = new Error('~/.commonly/daemon.json is readable by others; run chmod 600 on it');
    const { stages, error } = await run({ alreadyRegistered: async () => { throw refused; } });
    expect(stages).toEqual(['started', 'stopped:unknown']);
    expect(error).toBe(refused);
    const foreignCheckBroke = await run({ foreignDaemon: async () => { throw new Error('launchctl not found'); } });
    expect(foreignCheckBroke.stages).toEqual(['started', 'stopped:unknown']);
  });

  it('a step that already said why it stopped is not reported twice', async () => {
    const { stages } = await run({ runCli: failOn('daemon register') });
    expect(stages.filter((stage) => stage.startsWith('stopped'))).toEqual(['stopped:register-failed']);
  });

  it('a report that throws never stops setup', async () => {
    const { error } = await run({ report: () => { throw new Error('report broke'); } });
    expect(error).toBeNull();
  });
});
