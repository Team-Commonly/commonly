// Containers for one run. Every box starts from the task's own image, so the
// tools and dependencies are the same in every arm. Boxes share one network
// that has no way out: they reach each other and nothing else.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { must, sh, tail } from './sh.mjs';

const IN_CONTAINER = fileURLToPath(new URL('../in-container', import.meta.url));
const START_REPO = readFileSync(new URL('./start-repo.sh', import.meta.url), 'utf8');
// The scripts inside a box run on the runner's own Node, whatever the image has.
const NODE_HOME = dirname(dirname(process.execPath));
const BARE = '/srv/repo.git';

export const makeDir = (dir) => { mkdirSync(dir, { recursive: true }); return dir; };

// Lost downloads are the one setup failure a fresh machine can fix, so they get
// a name of their own.
export class DownloadFailed extends Error {}

// The image agents work in. A task's image_setup runs here, while the network
// is still open. Nothing in a run can reach the network after this.
export async function prepareImage(task) {
  const pull = await sh('docker', ['pull', '-q', task.image], { timeoutMs: 1_800_000 });
  if (pull.code !== 0) throw new DownloadFailed(`${task.image}: ${tail(pull.err, 5)}`);
  if (task.image_setup === null) return task.image;
  const image = `bench-task-${task.id}`;
  const dockerfile = `FROM ${task.image}\nWORKDIR /app\nRUN ${JSON.stringify(['bash', '-c', task.image_setup])}\n`;
  await must('docker', ['build', '-q', '-t', image, '-'], { input: dockerfile, timeoutMs: 1_800_000 });
  return image;
}

export async function openNetwork(name) {
  await must('docker', ['network', 'create', '--internal', name]);
  return { name, close: () => sh('docker', ['network', 'rm', name]) };
}

// A named volume, made by the first box that mounts it.
export const openDisk = (name) => ({ name, close: () => sh('docker', ['volume', 'rm', '-f', name]) });

// processesOf names a box whose processes this one shares.
export async function openBox({ name, image, network, mounts = [], env = {}, processesOf = null, cpus = 2, memoryMb = 5120 }) {
  const flags = [
    ...(processesOf ? ['--pid', `container:${processesOf}`] : []),
    ...mounts.flatMap((m) => ['-v', m]),
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
  ];
  await must('docker', ['run', '-d', '--init', '--name', name, '--network', network.name, '--cpus', String(cpus), '--memory', `${memoryMb}m`,
    ...flags, '--entrypoint', 'sleep', image, 'infinity'], { timeoutMs: 600_000 });
  const exec = (script, { args = [], timeoutMs, input } = {}) => sh('docker', ['exec', '-i', '-w', '/app', name, 'bash', '-c', script, 'bash', ...args], { timeoutMs, input });
  return {
    name,
    exec,
    async mustExec(script, options) {
      const r = await exec(script, options);
      if (r.code !== 0) throw new Error(`${name}: ${script.slice(0, 120)} ${r.timedOut ? 'timed out' : `exited ${r.code}`}\n${tail(`${r.out}\n${r.err}`)}`);
      return r.out;
    },
    close: () => sh('docker', ['rm', '-f', '-v', name]),
  };
}

// The git remote both agents push to, served from the task image itself.
export async function openRemote(task, { image, network, name }) {
  const box = await openBox({ name, image, network, cpus: 1, memoryMb: 1024 });
  await box.mustExec('bash -s "$@"', { args: ['remote', task.base_commit, BARE], input: START_REPO });
  await box.mustExec('git daemon --reuseaddr --detach --export-all --enable=receive-pack --base-path=/srv /srv');
  const git = async (...args) => (await box.mustExec('git -C "$0" "$@"'.replace('$0', BARE), { args })).trimEnd();
  const start = await git('rev-parse', 'main');
  return {
    ...box,
    url: `git://${name}/repo.git`,
    // {main, notes}: where each branch is now. A branch nobody pushed is absent.
    async tips() {
      const lines = (await git('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')).split('\n');
      return Object.fromEntries(lines.map((line) => line.split(' ')));
    },
    async notes() { return git('show', 'notes:NOTES.md'); },
    // When main last moved, or null if nobody has pushed to it.
    async lastPush() {
      const [latest] = (await git('log', '-g', '--format=%H %gd', '--date=unix', 'main')).split('\n');
      const [head, when] = latest.split(' ');
      return head === start ? null : { head, at: new Date(Number(when.match(/\{(\d+)\}/)[1]) * 1000).toISOString() };
    },
    change: () => box.mustExec(`git -C ${BARE} diff --binary --no-renames ${start} main`),
  };
}

// The scripts one arm's agents get, and nothing else from this repository.
export function gatherTools(dir, files) {
  makeDir(dir);
  for (const file of files) copyFileSync(join(IN_CONTAINER, file), join(dir, file));
  return dir;
}

// One agent's checkout: a repository that holds the base commit and nothing
// older, then the task's own setup. With a shared disk, the checkout is a
// worktree of the one repository on it. commands maps a name to the script it runs.
export async function openWorkspace(task, { image, network, remote, name, box: boxName, tools, folder, disk = null, processesOf, mounts = [], env = {}, commands }) {
  const box = await openBox({
    name: boxName,
    image,
    network,
    processesOf,
    mounts: [`${tools}:/bench/bin:ro`, `${NODE_HOME}:/bench/node:ro`, `${folder}:/bench/${name}`, ...(disk ? [`${disk.name}:/shared`] : []), ...mounts],
    env: { BENCH_AGENT: name, BENCH_MAILBOX: `/bench/${name}/mail`, BENCH_HOOK_CONFIG: `/bench/${name}/hook.json`, ...env },
  });
  if (task.test_setup !== null) await box.mustExec(task.test_setup, { timeoutMs: 600_000 });
  await box.mustExec('bash -s "$@"', { args: ['agent', remote.url, name, ...(disk ? ['/shared/repo'] : [])], input: START_REPO });
  for (const [command, script] of Object.entries(commands)) {
    await box.mustExec('printf \'#!/bin/sh\\nexec /bench/node/bin/node %s "$@"\\n\' "$2" > "/usr/local/bin/$1" && chmod +x "/usr/local/bin/$1"', { args: [command, script] });
  }
  // Files the image or the setup changed would keep an agent from ever
  // finishing, because the landing hook wants a clean checkout.
  const dirty = (await box.mustExec('git status --porcelain')).trim();
  return { ...box, dirty: dirty ? dirty.split('\n') : [] };
}
