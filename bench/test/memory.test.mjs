import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { watchMemory } from '../lib/memory.mjs';

const MB = 1024 * 1024;

function container(root) {
  const folder = join(root, 'system.slice', 'docker-abc.scope');
  mkdirSync(folder, { recursive: true });
  const write = ({ current, file, shmem, slab = 0, peak, killed = 0 }) => {
    writeFileSync(join(folder, 'memory.stat'), `anon 1\nfile ${file * MB}\nshmem ${shmem * MB}\nslab_reclaimable ${slab * MB}\n`);
    writeFileSync(join(folder, 'memory.current'), `${current * MB}\n`);
    writeFileSync(join(folder, 'memory.peak'), `${peak * MB}\n`);
    writeFileSync(join(folder, 'memory.events'), `low 0\noom_kill ${killed}\n`);
  };
  return { folder, write };
}
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

test('the peak leaves out cached files, and outlives the container', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bench-memory-'));
  let id = '';
  const watch = watchMemory('box', { everyMs: 5, root, findId: async () => id });
  await pause(20);
  const { folder, write } = container(root);
  write({ current: 3000, file: 1200, shmem: 200, slab: 100, peak: 3500 });
  id = 'abc';
  await pause(40);
  write({ current: 500, file: 100, shmem: 0, peak: 3500, killed: 1 });
  await pause(40);
  rmSync(folder, { recursive: true });
  assert.deepEqual(await watch.stop(), { in_use_mb: 1900, with_cache_mb: 3500, killed: 1 });
});

test('where the kernel keeps no such files, the peak is unknown', async () => {
  const watch = watchMemory('box', { everyMs: 5, root: mkdtempSync(join(tmpdir(), 'bench-memory-')), findId: async () => 'abc' });
  await pause(20);
  assert.equal(await watch.stop(), null);
});
