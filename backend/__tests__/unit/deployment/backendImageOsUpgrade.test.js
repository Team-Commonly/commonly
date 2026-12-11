/**
 * The backend image's runtime stage installs Debian's security fixes itself.
 *
 * The node:22-bookworm-slim tag floats, but upstream rebuilds it on its own
 * schedule, so a fresh build could still ship Debian packages with fixed
 * advisories (16 fixable highs on one live image: util-linux, glibc, PAM, zlib,
 * zstd). `apt-get upgrade` in the runtime stage takes the current fixes at
 * build time. Nothing builds or scans this image on a pull request, so this
 * test keeps the step from being dropped by accident.
 */
const fs = require('node:fs');
const path = require('node:path');

const DOCKERFILE = fs.readFileSync(path.join(__dirname, '../../../Dockerfile'), 'utf8');

// Join continuation lines so each RUN is one string.
const instructions = DOCKERFILE.replace(/\\\n/g, ' ').split('\n').map((line) => line.trim());
const lastFrom = instructions.map((line) => /^FROM\s/i.test(line)).lastIndexOf(true);
const runtimeRuns = instructions.slice(lastFrom + 1).filter((line) => /^RUN\s/i.test(line));

test('the runtime stage is the slim Debian base', () => {
  expect(instructions[lastFrom]).toMatch(/^FROM node:22-bookworm-slim\b/);
});

test('the runtime stage upgrades the installed Debian packages after refreshing the index', () => {
  const apt = runtimeRuns.find((line) => line.includes('apt-get update'));
  expect(apt).toBeDefined();
  const update = apt.indexOf('apt-get update');
  const upgrade = apt.search(/apt-get (-y )?upgrade -y|apt-get upgrade (-y|--yes)/);
  expect(upgrade).toBeGreaterThan(update);
  // The package lists are still removed afterwards, in the same layer.
  expect(apt.lastIndexOf('rm -rf /var/lib/apt/lists/*')).toBeGreaterThan(upgrade);
});
