// How close a run came to filling its machine. An arm that starves for memory
// or processor time would lose for a reason that isn't its own.
import { statfsSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';

const MB = 1024 * 1024;
const freeDisk = (dir) => { const d = statfsSync(dir); return Math.round((d.bavail * d.bsize) / MB); };

export function watchMachine(dir, everyMs = 5000) {
  const seen = { cores: cpus().length, memory_mb: Math.round(totalmem() / MB), lowest_free_memory_mb: Infinity, lowest_free_disk_mb: Infinity, highest_load: 0 };
  const look = () => {
    seen.lowest_free_memory_mb = Math.min(seen.lowest_free_memory_mb, Math.round(freemem() / MB));
    seen.lowest_free_disk_mb = Math.min(seen.lowest_free_disk_mb, freeDisk(dir));
    seen.highest_load = Math.max(seen.highest_load, Math.round(loadavg()[0] * 100) / 100);
  };
  look();
  const timer = setInterval(look, everyMs);
  return { stop() { clearInterval(timer); look(); return seen; } };
}
