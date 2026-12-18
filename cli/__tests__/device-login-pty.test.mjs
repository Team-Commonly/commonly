import { spawn, spawnSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

// `daemon setup` runs `commonly login` with the terminal attached and waits
// for it to exit before it registers the computer. On a real terminal, login
// used to stay open after the browser approved it: listening for the o/q keys
// left stdin flowing with a data listener, so the event loop never drained.
// The token was saved, register never ran, and the person saw nothing after
// "✓ Authorized". The other device-login tests pass a plain EventEmitter as
// stdin, which can't show this, so this one runs the real wait inside a
// pseudo-terminal.
//
// `script` gives the pseudo-terminal: BSD's form on macOS, util-linux's on
// Linux. There is no `script` on Windows, so the test is skipped there.

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'device-login-approved.cjs');
const EXIT_BUDGET_MS = 8000;

const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
// BSD `script` (macOS) takes the command after the log file; util-linux's
// takes it as one -c string.
const scriptCommand = () => {
  const node = `${quote(process.execPath)} ${quote(fixture)}`;
  if (process.platform === 'darwin') return `script -q /dev/null ${node}`;
  return `script -qec ${quote(node)} /dev/null`;
};

const hasScript = ['darwin', 'linux'].includes(process.platform)
  && spawnSync('sh', ['-c', 'command -v script'], { stdio: 'ignore' }).status === 0;

(hasScript ? test : test.skip)('login on a terminal exits once the browser approves it', async () => {
  // `sleep` feeds `script` a real pipe that stays open for the whole run, like
  // a person who doesn't touch the keyboard: closing stdin would end the
  // terminal and hide the bug, and macOS `script` refuses the socket Node would
  // hand it. SCRIPT_EXITED prints only once the terminal's process has exited,
  // so it marks the exit without waiting for `sleep`.
  const shell = `sleep ${Math.ceil(EXIT_BUDGET_MS / 1000) + 30} | { ${scriptCommand()}; echo SCRIPT_EXITED; }`;
  const child = spawn('sh', ['-c', shell], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), EXIT_BUDGET_MS);
    const onChunk = (chunk) => {
      output += chunk;
      if (output.includes('SCRIPT_EXITED')) { clearTimeout(timer); resolve(true); }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
  });
  // The whole group: sh, sleep, script and the node under it.
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }

  // The run must really have had a terminal, or this proves nothing.
  expect(output).toContain('AUTHORIZED tty=true user=tester');
  expect(exited).toBe(true);
}, EXIT_BUDGET_MS + 5000);
