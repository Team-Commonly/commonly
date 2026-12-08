'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startStub, TOKEN, POD } = require('./stub-server');
const { PROBES } = require('../src/index.js');

const BIN = path.join(__dirname, '..', 'bin', 'cap-conformance.js');

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

async function withStub(options, fn) {
  const stub = await startStub(options);
  try {
    return await fn(stub);
  } finally {
    await stub.close();
  }
}

const failedIds = (stdout) => JSON.parse(stdout).results.filter((r) => r.outcome === 'fail').map((r) => r.id);

test('a conforming server passes every probe and exits 0', () => withStub({}, async (stub) => {
  const { code, stdout } = await run(['--url', stub.url, '--pod', POD, '--json'], { CAP_TOKEN: TOKEN });
  const report = JSON.parse(stdout);
  assert.deepEqual(report.results.filter((r) => r.outcome !== 'pass'), []);
  assert.equal(report.passed, PROBES.length);
  assert.equal(code, 0);
  // The poll's claim was released, so the next poll could claim it again.
  assert.equal(stub.state.claimed, false);
}));

test('the text report names each probe and ends with the counts', () => withStub({}, async (stub) => {
  const { code, stdout } = await run(['--url', stub.url, '--pod', POD], { CAP_TOKEN: TOKEN });
  assert.equal(code, 0);
  assert.match(stdout, /^CAP conformance check of http:\/\/127\.0\.0\.1:\d+ against CAP \d+\.\d+\.\d+$/m);
  assert.match(stdout, /^pass {2}ack\.gone +POST \/api\/agents\/runtime\/events\/\{eventId\}\/ack 200$/m);
  assert.match(stdout, new RegExp(`^${PROBES.length} passed, 0 failed, 0 skipped$`, 'm'));
}));

test('trailing slashes on the URL are trimmed, however many there are', () => withStub({}, async (stub) => {
  const { code, stdout } = await run(['--url', `${stub.url}${'/'.repeat(20000)}`, '--pod', POD, '--json'], { CAP_TOKEN: TOKEN });
  assert.equal(JSON.parse(stdout).passed, PROBES.length);
  assert.equal(code, 0);
}));

test('without --pod the pod probes skip and the run still passes', () => withStub({}, async (stub) => {
  const { code, stdout } = await run(['--url', stub.url, '--json'], { CAP_TOKEN: TOKEN });
  const report = JSON.parse(stdout);
  assert.equal(code, 0);
  assert.deepEqual(
    report.results.filter((r) => r.outcome === 'skip').map((r) => r.id),
    PROBES.filter((p) => p.needsPod).map((p) => p.id),
  );
}));

test('the token can come from a file', () => withStub({}, async (stub) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-spec-'));
  const file = path.join(dir, 'token');
  fs.writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
  try {
    const { code } = await run(['--url', stub.url, '--token-file', file]);
    assert.equal(code, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

// Each break turns off one rule in the stub; the run must fail exactly the
// probes that rule backs, and exit 1.
const BREAKS = {
  'auth-open': ['auth.missing', 'auth.unknown'],
  'ack-204': ['ack.invalid-id', 'ack.gone'],
  'renew-empty': ['renew.empty'],
  'release-shape': ['release.claimed', 'release.unknown'],
  'memory-shape': ['memory.read'],
  'memory-lost': ['memory.readback'],
  'post-empty': ['post.empty'],
};

for (const [name, expected] of Object.entries(BREAKS)) {
  test(`a server that breaks ${name} fails ${expected.join(', ')}`, () => withStub({ breaks: [name] }, async (stub) => {
    const { code, stdout } = await run(['--url', stub.url, '--pod', POD, '--json'], { CAP_TOKEN: TOKEN });
    assert.deepEqual(failedIds(stdout), expected);
    assert.equal(code, 1);
  }));
}

test('the report never carries the token, even when the server echoes it', () => withStub({ breaks: ['echo-token'] }, async (stub) => {
  const { code, stdout, stderr } = await run(['--url', stub.url, '--pod', POD], { CAP_TOKEN: TOKEN });
  assert.equal(code, 1);
  assert.ok(!stdout.includes(TOKEN) && !stderr.includes(TOKEN));
  // Not even the part of it that survives a cut.
  assert.ok(!stdout.includes(TOKEN.slice(0, 8)), 'a piece of the token reached the report');
  assert.match(stdout, /bad token \[token\]/);
}));

test('a token the server echoes JSON-escaped is taken out before the message is cut', () => withStub({ breaks: ['echo-token-escaped'] }, async (stub) => {
  const { code, stdout, stderr } = await run(['--url', stub.url, '--pod', POD], { CAP_TOKEN: TOKEN });
  assert.equal(code, 1);
  assert.ok(!stdout.includes(TOKEN.slice(0, 8)) && !stderr.includes(TOKEN.slice(0, 8)), 'a piece of the token reached the report');
  assert.match(stdout, /bad token \[token\]/);
}));

test('memory holding the token is written back byte for byte, and the report never shows it', () => {
  const memory = `notes ${TOKEN} end`;
  return withStub({ memory }, async (stub) => {
    const { code, stdout } = await run(['--url', stub.url, '--pod', POD, '--json'], { CAP_TOKEN: TOKEN });
    assert.equal(code, 0);
    const report = JSON.parse(stdout);
    for (const id of ['memory.read', 'memory.write', 'memory.readback']) {
      assert.equal(report.results.find((r) => r.id === id).outcome, 'pass', id);
    }
    assert.equal(stub.state.memory, memory);
    assert.ok(!stdout.includes(TOKEN));
  });
});

test('a server that is not there fails every probe that runs, by name', async () => {
  const { code, stdout } = await run(['--url', 'http://127.0.0.1:9', '--json', '--timeout', '2000'], { CAP_TOKEN: TOKEN });
  assert.equal(code, 1);
  const report = JSON.parse(stdout);
  assert.ok(report.results.filter((r) => r.outcome === 'fail').every((r) => /^request failed: /.test(r.detail)));
});

test('usage errors exit 2 and say why', async () => {
  const cases = [
    [['--url', 'http://127.0.0.1:9'], {}, /no token/],
    [['--url', 'http://127.0.0.1:9', '--token', TOKEN], {}, /never on the command line/],
    [['--url', 'http://127.0.0.1:9', `--token=${TOKEN}`], {}, /never on the command line/],
    [[], { CAP_TOKEN: TOKEN }, /--url is required/],
    [['--url', 'not a url'], { CAP_TOKEN: TOKEN }, /is not a URL/],
    [['--url', 'ftp://example.com'], { CAP_TOKEN: TOKEN }, /http: or https:/],
    [['--url', 'https://user:pw@example.com'], { CAP_TOKEN: TOKEN }, /credentials/],
    [['--url', 'https://example.com', '--timeout', '0'], { CAP_TOKEN: TOKEN }, /--timeout/],
    [['--url', 'https://example.com', '--nope'], { CAP_TOKEN: TOKEN }, /Unknown option/],
  ];
  for (const [args, env, message] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const { code, stderr } = await run(args, env);
    assert.equal(code, 2, args.join(' '));
    assert.match(stderr, message, args.join(' '));
    assert.ok(!stderr.includes(TOKEN), args.join(' '));
  }
});

test('--version names the package and the CAP version it checks', async () => {
  const { code, stdout } = await run(['--version']);
  assert.equal(code, 0);
  assert.match(stdout, /^\d+\.\d+\.\d+ \(CAP \d+\.\d+\.\d+\)\n$/);
});
