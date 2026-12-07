/**
 * F694, on a real process: a fake `claude` that prints Claude Code's pending-
 * terms line and exits 1, run by the claude adapter through child_process. The
 * error it throws is the one the run loop acks as a setup fault, whichever
 * stream the line came on.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import claude from '../src/lib/adapters/claude.js';
import { CLAUDE_TERMS_NOTICE, cantAnswerNotice, claudeSetupFault } from '../src/lib/turn-failure-notice.js';

const posixOnly = process.platform === 'win32' ? test.skip : test;
const LINE = "[ACTION REQUIRED] We've updated our Consumer Terms and Privacy Policy. You must run \\`claude\\` to review the updated terms.";

const runFake = async (script) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-claude-terms-'));
  try {
    for (const dir of ['bin', 'home', 'workspace']) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, 'bin', 'claude'), `#!/bin/sh\n${script}\nexit 1\n`, { mode: 0o755 });
    return await claude.spawn('are you there?', {
      cwd: path.join(root, 'workspace'),
      env: { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: path.join(root, 'home') },
      agentName: 'terms-seat',
      instanceId: 'default',
    }).then(() => null, (err) => err);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

posixOnly('the pending-terms line on stderr is read as a setup fault, and the pod line names the fix', async () => {
  const error = await runFake(`printf '\\n%s\\n\\n' "${LINE}" >&2`);
  expect(error).toBeInstanceOf(Error);
  expect(claudeSetupFault(error)?.reason).toBe('claude-terms');
  expect(cantAnswerNotice(error)?.text).toBe(CLAUDE_TERMS_NOTICE);
});

posixOnly('the same line on stdout is read the same way', async () => {
  const error = await runFake(`printf '\\n%s\\n\\n' "${LINE}"`);
  expect(claudeSetupFault(error)?.reason).toBe('claude-terms');
});

// CodeRabbit on #4432: stderr of several lines before the line, on either stream.
posixOnly('the line after warnings of several lines is read the same way, on stderr or stdout', async () => {
  const onStderr = await runFake(`printf 'warning one\\nwarning two\\n' >&2; printf '\\n%s\\n\\n' "${LINE}" >&2`);
  expect(claudeSetupFault(onStderr)?.reason).toBe('claude-terms');
  const onStdout = await runFake(`printf 'warning one\\nwarning two\\n' >&2; printf '\\n%s\\n\\n' "${LINE}"`);
  expect(claudeSetupFault(onStdout)?.reason).toBe('claude-terms');
});

