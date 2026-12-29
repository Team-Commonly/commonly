/**
 * `daemon register` run by hand ends on a note when nothing on this computer
 * can run an agent. This drives the real command in its own process, so it
 * fails if the command stops asking, not only if the sentence changes.
 */
import { spawn } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));
const posixTest = process.platform === 'win32' ? test.skip : test;

let server;
let instance;
let root;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'commonly-register-'));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, '.commonly'));
  server = createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/api/machines'
      ? { machine: { id: 'm1', machineId: 'h1', name: 'test-box' }, daemonToken: 'cm_daemon_secret' }
      : {}));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  instance = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(root, '.commonly', 'config.json'), JSON.stringify({
    active: 'default', instances: { default: { url: instance, token: 'test-user-key' } },
  }));
});

afterEach(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  rmSync(root, { recursive: true, force: true });
});

// PATH holds only this test's folder, so nothing installed here is found.
const register = () => new Promise((resolve) => {
  const child = spawn(process.execPath, [CLI, 'daemon', 'register', '--name', 'test-box', '--instance', instance], {
    env: { HOME: root, PATH: join(root, 'bin') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  child.on('close', (code) => resolve({ code, out }));
});

const install = (name, script) => {
  const file = join(root, 'bin', name);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
};

posixTest('register succeeds and ends on the note when no coding agent is installed', async () => {
  const { code, out } = await register();
  expect(out).toContain('Registered test-box.');
  expect(out.trim().split('\n').pop()).toMatch(/^Note: no coding agent was found on this computer/);
  expect(code).toBe(0);
}, 60000);

posixTest('no such note when one is installed', async () => {
  install('goose', 'echo 1.0.0');
  const { code, out } = await register();
  expect(out).toContain('Registered test-box.');
  expect(out).not.toContain('no coding agent was found');
  expect(code).toBe(0);
}, 60000);
