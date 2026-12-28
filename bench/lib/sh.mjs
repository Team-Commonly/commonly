// Runs one command and waits for it. Never throws for a failing command unless
// asked to: a grader that exits 1 is a result, not an error.
import { spawn } from 'node:child_process';

export function sh(cmd, args, { cwd, env, input, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs) : null;
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, ms: Date.now() - started, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') });
    });
    // A child that exits before reading its input closes the pipe. Its exit code says why.
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

export const tail = (text, lines = 40) => text.trimEnd().split('\n').slice(-lines).join('\n');

export async function must(cmd, args, options) {
  const r = await sh(cmd, args, options);
  if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 6).join(' ')} ${r.timedOut ? 'timed out' : `exited ${r.code}`}\n${tail(r.err || r.out)}`);
  return r.out;
}
