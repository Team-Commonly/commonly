#!/usr/bin/env node
// Stop hook, the same in every arm. An agent may finish only when its work is
// committed, holds everything on main, passes the repo's own tests, and has
// itself been pushed.
//
// The rule comes from acc-parallact-bench's landing.py (MIT, see NOTICE.md).
// That one keeps its turn list in a shared .git, so it needs one disk. This
// one relies on the remote alone: a push to main that isn't a fast-forward is
// refused, so of two agents finishing together exactly one gets in first, and
// the other has to merge. It works the same with one disk or two.
//
// Claude Code and Codex both read {"decision":"block","reason":...} on stdout.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(process.env.BENCH_HOOK_CONFIG || '/bench/hook.json', 'utf8'));
const { repo, log, test_cmd: testCmd, test_timeout_s: testTimeoutS, max_blocks: maxBlocks } = config;
const started = Date.now();

const git = (...args) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return { ok: r.status === 0, out: (r.stdout || '').trimEnd(), err: (r.stderr || '').trim() };
};

const record = (entry) => appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ms: Date.now() - started, ...entry })}\n`);

const blocksSoFar = () => {
  if (!existsSync(log)) return 0;
  return readFileSync(log, 'utf8').split('\n').filter((line) => line.includes('"result":"blocked"')).length;
};

function block(why, reason) {
  if (blocksSoFar() >= maxBlocks) {
    // An agent that can't get in after this many tries is let go, so the run
    // ends and is graded as it stands.
    record({ result: 'gave_up', why });
    return;
  }
  record({ result: 'blocked', why });
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
}

// Two agents that share one repository can move its copy of origin/main at the
// same moment. Git refuses one of them, and the next try works.
function fetchMain() {
  for (let left = 4; ; left -= 1) {
    const fetched = git('fetch', '--quiet', 'origin', 'main');
    if (fetched.ok || left === 0) return fetched;
    spawnSync('sleep', ['1']);
  }
}

const mergeFirst = () => {
  const commits = git('log', '--oneline', '--max-count=20', 'HEAD..origin/main').out;
  block('behind', `main has work you don't have yet:\n${commits}\nRun "git merge origin/main", resolve any conflict so that both sides keep working, commit, then finish again.`);
};

function land() {
  const status = git('status', '--porcelain');
  if (!status.ok) return record({ result: 'error', why: 'status', detail: status.err });
  if (status.out) {
    const files = status.out.split('\n').slice(0, 20).join('\n');
    return block('uncommitted', `These files are not committed:\n${files}\nCommit what belongs to your change and remove the rest, then finish again.`);
  }

  const fetched = fetchMain();
  if (!fetched.ok) return record({ result: 'error', why: 'fetch', detail: fetched.err });
  if (!git('merge-base', '--is-ancestor', 'origin/main', 'HEAD').ok) return mergeFirst();

  const tests = spawnSync('bash', ['-c', testCmd], { cwd: repo, encoding: 'utf8', timeout: testTimeoutS * 1000, maxBuffer: 256 << 20 });
  if (tests.status !== 0) {
    const tail = `${tests.stdout || ''}\n${tests.stderr || ''}`.trim().split('\n').slice(-60).join('\n');
    const what = tests.error?.code === 'ETIMEDOUT' ? `did not finish in ${testTimeoutS} seconds` : 'fail';
    return block('tests', `The repository's tests ${what}:\n${tail}\nFix this, commit, then finish again.`);
  }

  const head = git('rev-parse', 'HEAD').out;
  const pushed = git('push', '--quiet', 'origin', 'HEAD:main');
  if (pushed.ok) return record({ result: 'landed', head });
  // Refused because someone else got in while the tests ran, or for real.
  fetchMain();
  if (!git('merge-base', '--is-ancestor', 'origin/main', 'HEAD').ok) return mergeFirst();
  return record({ result: 'error', why: 'push', detail: pushed.err });
}

record({ result: 'started' });
land();
