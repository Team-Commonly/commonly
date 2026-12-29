// How much memory a container needs at its peak. It is read on the machine, from
// what the kernel keeps for each container, so nothing inside it changes.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sh } from './sh.mjs';

const MB = 1024 * 1024;
const idOf = async (name) => (await sh('docker', ['inspect', '-f', '{{.Id}}', name])).out.trim();

const table = (file) => Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((line) => line.split(' ')).map(([key, value]) => [key, Number(value)]));

function look(folder) {
  const stat = table(join(folder, 'memory.stat'));
  const current = Number(readFileSync(join(folder, 'memory.current'), 'utf8'));
  return {
    // Without what the kernel gives back by itself when memory runs short:
    // cached files, apart from those that exist in memory only.
    in_use_mb: Math.round((current - (stat.file - stat.shmem) - stat.slab_reclaimable) / MB),
    with_cache_mb: Math.round(Number(readFileSync(join(folder, 'memory.peak'), 'utf8')) / MB),
    killed: table(join(folder, 'memory.events')).oom_kill,
  };
}

// Watches until stop(), which returns the highest of each number, or null when
// the kernel's files are not where they are on a CI machine. The container may
// start later than this and end earlier.
export function watchMemory(name, { everyMs = 200, root = '/sys/fs/cgroup', findId = idOf } = {}) {
  let peak = null;
  let folder = null;
  let looking = false;
  const tick = async () => {
    if (looking) return;
    looking = true;
    try {
      if (!folder) {
        const id = await findId(name);
        folder = id && [join(root, 'system.slice', `docker-${id}.scope`), join(root, 'docker', id)].find((path) => existsSync(path));
      }
      if (folder) {
        const now = look(folder);
        peak = Object.fromEntries(Object.entries(now).map(([key, value]) => [key, Math.max(value, peak?.[key] ?? 0)]));
      }
    } catch {
      // The container ended between two reads.
    } finally {
      looking = false;
    }
  };
  const timer = setInterval(tick, everyMs);
  return { async stop() { clearInterval(timer); await tick(); return peak; } };
}
