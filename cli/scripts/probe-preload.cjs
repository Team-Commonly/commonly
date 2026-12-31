const fs = require('fs');
const cp = require('child_process');

const isRun = process.argv.includes('agent') && process.argv.includes('run') && process.env.PROBE_LOG;
if (isRun) {
  const note = (entry) => fs.appendFileSync(process.env.PROBE_LOG, `${new Date().toISOString()} ${JSON.stringify(entry)}\n`);
  for (const name of ['spawn', 'spawnSync']) {
    const real = cp[name];
    cp[name] = function probed(command, args, ...rest) {
      const list = Array.isArray(args) ? args : [];
      const entry = {
        name,
        command: String(command).slice(-60),
        argc: list.length,
        chars: String(command).length + list.reduce((sum, arg) => sum + String(arg).length + 1, 0),
        biggest: list.map((arg, i) => [String(list[i - 1] || '').slice(0, 24), String(arg).length]).sort((a, b) => b[1] - a[1]).slice(0, 4),
      };
      try {
        const started = Date.now();
        const child = real.call(this, command, args, ...rest);
        entry.took = Date.now() - started;
        if (child?.error) entry.error = child.error.code;
        note(entry);
        child?.on?.('error', (error) => note({ name, late: error.code }));
        return child;
      } catch (error) {
        note({ ...entry, threw: error.code });
        throw error;
      }
    };
  }
  require('module').syncBuiltinESMExports();
}
