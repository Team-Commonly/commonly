// Fetches a task's own files from its public repository at the pinned commit.
// Nothing of a dataset is kept in this repository.
import { join } from 'node:path';
import { DownloadFailed } from './box.mjs';
import { must } from './sh.mjs';

// ParallACT's grader sits beside its data, so it comes along from the same commit.
const EXTRA = { parallact: ['/eval/'] };

export async function fetchUpstream(source, dir) {
  const git = (...args) => must('git', ['-C', dir, ...args], { timeoutMs: 600_000 });
  await must('git', ['init', '-q', dir]);
  await git('remote', 'add', 'origin', `https://github.com/${source.repo}`);
  await git('sparse-checkout', 'set', '--no-cone', `/${source.path}`, ...(EXTRA[source.kind] || []));
  try {
    await git('fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', source.commit);
    // The files themselves only come down now.
    await git('checkout', '-q', 'FETCH_HEAD');
  } catch (error) {
    throw new DownloadFailed(`${source.repo}: ${error.message}`);
  }
  return { root: dir, task: join(dir, source.path) };
}
