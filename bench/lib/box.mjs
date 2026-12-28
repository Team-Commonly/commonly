// Containers for one run. Every box starts from the task's own image, so the
// tools and dependencies are the same in every arm. Boxes share one network
// that has no way out: they reach each other and nothing else.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { must, sh, tail } from './sh.mjs';

const IN_CONTAINER = fileURLToPath(new URL('../in-container', import.meta.url));
const BARE = '/srv/repo.git';

export async function openNetwork(name) {
  await must('docker', ['network', 'create', '--internal', name]);
  return { name, close: () => sh('docker', ['network', 'rm', name]) };
}

// Starts on the open network, because a task's setup may install packages.
// joinPrivate() then moves the box to the private one for good.
export async function openBox({ name, image, mounts = [], env = {}, cpus = 2, memoryMb = 8192 }) {
  const flags = [
    ...mounts.flatMap((m) => ['-v', m]),
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
  ];
  await must('docker', ['run', '-d', '--init', '--name', name, '--cpus', String(cpus), '--memory', `${memoryMb}m`,
    '-v', `${IN_CONTAINER}:/bench/bin:ro`, ...flags, '--entrypoint', 'sleep', image, 'infinity'], { timeoutMs: 600_000 });
  const exec = (script, { env: extra = {}, timeoutMs, input } = {}) => sh('docker', ['exec', '-i', '-w', '/app',
    ...Object.entries(extra).flatMap(([key, value]) => ['-e', `${key}=${value}`]), name, 'bash', '-c', script], { timeoutMs, input });
  return {
    name,
    exec,
    async mustExec(script, options) {
      const r = await exec(script, options);
      if (r.code !== 0) throw new Error(`${name}: ${script.slice(0, 120)} ${r.timedOut ? 'timed out' : `exited ${r.code}`}\n${tail(`${r.out}\n${r.err}`)}`);
      return r.out;
    },
    async joinPrivate(network) {
      await must('docker', ['network', 'connect', network.name, name]);
      await must('docker', ['network', 'disconnect', 'bridge', name]);
    },
    close: () => sh('docker', ['rm', '-f', '-v', name]),
  };
}

// The git remote both agents push to, served from the task image itself.
export async function openRemote(task, network, name) {
  const box = await openBox({ name, image: task.image, cpus: 1, memoryMb: 1024 });
  await box.mustExec(`bash /bench/bin/start-repo.sh remote ${task.base_commit} ${BARE}`);
  await box.joinPrivate(network);
  await box.mustExec('git daemon --reuseaddr --detach --export-all --enable=receive-pack --base-path=/srv /srv');
  return { ...box, url: `git://${name}/repo.git`, bare: BARE };
}

// One agent's checkout: the task's setup command, then a repository that holds
// the base commit and nothing older.
export async function openWorkspace(task, { network, remote, name, branch, mounts, env }) {
  const box = await openBox({ name, image: task.image, mounts, env });
  if (task.test_setup !== null) await box.mustExec(task.test_setup, { timeoutMs: 1_800_000 });
  await box.joinPrivate(network);
  await box.mustExec(`bash /bench/bin/start-repo.sh agent ${remote.url} ${branch}`);
  // Files the image or the setup changed would keep an agent from ever
  // finishing, because the landing hook wants a clean checkout.
  const dirty = (await box.mustExec('git status --porcelain')).trim();
  return { ...box, branch, dirty: dirty ? dirty.split('\n') : [] };
}

export const makeDir = (dir) => { mkdirSync(dir, { recursive: true }); return dir; };
