// F829: the login service starts the daemon with a short PATH: node's folder,
// Homebrew's and the system's. The installers Claude Code and Codex ship put
// their command in ~/.local/bin, which is on none of those, so a computer with
// Codex installed that way reported it missing and its agents never started.
// This runs the real `daemon run` on such a PATH and reads what it reports.
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';
import path, { delimiter } from 'path';
import { describe, expect, test } from '@jest/globals';

import { daemonPathAdditions, withHomeBin } from '../src/lib/home-bin.js';

const posixOnly = process.platform === 'win32' ? test.skip : test;

describe('withHomeBin', () => {
  test('adds ~/.local/bin last, so nothing already on PATH is shadowed', () => {
    expect(withHomeBin({ PATH: ['/a', '/b'].join(delimiter) }, '/home/maya').PATH)
      .toBe(['/a', '/b', path.join('/home/maya', '.local', 'bin')].join(delimiter));
  });

  test('adds it once, and works with no PATH at all', () => {
    const once = withHomeBin({ PATH: '/a' }, '/home/maya');
    expect(withHomeBin(once, '/home/maya')).toEqual(once);
    expect(withHomeBin({}, '/home/maya').PATH).toBe(path.join('/home/maya', '.local', 'bin'));
  });

  // A Windows child given both `Path` and a new `PATH` keeps only one of them.
  test('keeps the spelling of the key that is already there', () => {
    expect(Object.keys(withHomeBin({ Path: '/a' }, '/home/maya'))).toEqual(['Path']);
  });
});

describe('daemonPathAdditions', () => {
  const home = '/Users/maya';

  test('a Mac gets ~/.local/bin after what the service set', () => {
    expect(daemonPathAdditions({ PATH: '/usr/bin' }, { platform: 'darwin', home }))
      .toEqual({ PATH: ['/usr/bin', path.join(home, '.local', 'bin')].join(delimiter) });
  });

  // The sandbox there denies the folder that Codex's installer runs it from.
  test('Linux and Windows get nothing', () => {
    expect(daemonPathAdditions({ PATH: '/usr/bin' }, { platform: 'linux', home })).toEqual({});
    expect(daemonPathAdditions({ PATH: 'C:\\bin' }, { platform: 'win32', home })).toEqual({});
  });

  // An empty entry means the current folder: for a turn, the agent's own.
  test.each([['last', ['/usr/bin', '']], ['first', ['', '/usr/bin']], ['in between', ['/usr/bin', '', '/usr/bin']]])(
    'an empty entry %s is dropped, so no tool is started from the working folder', (_where, entries) => {
      const { PATH } = daemonPathAdditions({ PATH: entries.join(delimiter) }, { platform: 'darwin', home });
      expect(PATH.split(delimiter)).toEqual([...entries.filter(Boolean), path.join(home, '.local', 'bin')]);
    },
  );

  test('an unset PATH stays unset, so the system default still applies', () => {
    expect(daemonPathAdditions({}, { platform: 'darwin', home })).toEqual({});
  });
});

posixOnly('a daemon on the service PATH reports a Codex in ~/.local/bin on a Mac, and not on Linux', async () => {
  // Under /tmp: macOS caps the daemon's socket path near 104 bytes.
  const home = fs.mkdtempSync('/tmp/cl-');
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "codex-cli 9.8.7"\n', { mode: 0o755 });

  let reported;
  const heartbeat = new Promise((resolve) => { reported = resolve; });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url.endsWith('/heartbeat')) reported(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const daemonDir = path.join(home, '.commonly', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(home, '.commonly'), 0o700);
  fs.writeFileSync(path.join(daemonDir, 'machine.json'), JSON.stringify({
    machineDbId: '507f1f77bcf86cd799439011',
    machineId: 'e7ee6405-bb61-4e62-85b9-7c7034086feb',
    machineName: 'Test Box',
    instanceUrl: `http://127.0.0.1:${server.address().port}`,
    daemonToken: 'cm_daemon_secret',
    registeredAt: '2026-08-30T00:00:00.000Z',
  }), { mode: 0o600 });

  // Not /usr/bin: a machine with its own Codex there would answer instead.
  const servicePath = path.join(home, 'service-bin');
  fs.mkdirSync(servicePath);
  const entry = new URL('../src/index.js', import.meta.url).pathname;
  const child = spawn(process.execPath, [entry, 'daemon', 'run'], {
    env: {
      ...process.env, HOME: home, PATH: servicePath, CODEX_HOME: path.join(home, '.codex'), COMMONLY_NO_UPDATE_CHECK: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => { child.once('exit', resolve); });
  // One that neither reports nor exits is stopped here, so the cleanup below runs.
  const guard = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    const body = await Promise.race([
      heartbeat,
      exited.then((code) => { throw new Error(`daemon exited ${code} before a heartbeat:\n${out}`); }),
    ]);
    expect(body.runtimeInventory.find((row) => row.harness === 'codex'))
      .toMatchObject(process.platform === 'darwin' ? { installed: true, version: '9.8.7' } : { installed: false });
  } finally {
    clearTimeout(guard);
    child.kill('SIGKILL');
    await exited;
    await new Promise((resolve) => { server.close(resolve); });
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
