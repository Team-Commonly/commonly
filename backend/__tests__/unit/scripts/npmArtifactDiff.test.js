/**
 * Guards scripts/npm-artifact-diff.sh, which decides whether main holds
 * anything npm does not (TASK-466). npm-publish.yml reads exit 1 as permission
 * to publish, so exit 1 must mean ONLY "compared, and the files differ". A review
 * HOLD on #2610 reproduced the opposite: a failing prepublishOnly and a diff
 * I/O error both came out as 1, and the decision step published on a
 * comparison that never finished. Every failure before the verdict is a 2.
 *
 * `npm`, `diff` and `mktemp` are stubs on PATH, driven by env, so each case
 * states the condition rather than mocking the script. `tar` and `node` are real.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'npm-artifact-diff.sh');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'npm-publish.yml');
const GUARD = path.join(REPO_ROOT, '.github', 'workflows', 'package-version-guard.yml');
const REAL_MKTEMP = fs.existsSync('/usr/bin/mktemp') ? '/usr/bin/mktemp' : 'mktemp';
const REAL_DIFF = fs.existsSync('/usr/bin/diff') ? '/usr/bin/diff' : 'diff';

// `npm pack` from the package dir packs it; `npm pack <name>@<v>` "fetches" the
// registry fixture. Either can be made to fail, as can `npm run`.
const npmStub = [
  '#!/usr/bin/env bash',
  'if [ "$1" = run ]; then [ -n "${STUB_PREPUBLISH_FAIL:-}" ] && exit 1; exit 0; fi',
  'if [ "$1" != pack ]; then echo "stub: unexpected npm $*" >&2; exit 1; fi',
  'dest=""; spec=""; shift',
  'while [ $# -gt 0 ]; do case "$1" in --pack-destination) dest="$2"; shift 2;; --silent) shift;; *) spec="$1"; shift;; esac; done',
  'if [ -z "$spec" ]; then [ -n "${STUB_PACK_FAIL:-}" ] && exit 1; src="$PWD"',
  'else [ -n "${STUB_FETCH_FAIL:-}" ] && exit 1',
  // STUB_FETCH_FAIL_TIMES=N: the first N fetches fail (a version npm does not serve yet).
  '  if [ -n "${STUB_FETCH_FAIL_TIMES:-}" ]; then n=$(( $(cat "$STUB_REGISTRY_DIR.count" 2>/dev/null || echo 0) + 1 ))',
  // STUB_FETCH_PARTIAL: a failed fetch leaves a broken partial-<n>.tgz behind, as an
  // interrupted download can.
  '    echo "$n" > "$STUB_REGISTRY_DIR.count"',
  '    if [ "$n" -le "$STUB_FETCH_FAIL_TIMES" ]; then',
  '      [ -n "${STUB_FETCH_PARTIAL:-}" ] && echo partial > "$dest/partial-$n.tgz"',
  '      exit 1',
  '    fi',
  '  fi',
  '  src="$STUB_REGISTRY_DIR"; fi',
  't=$(mktemp -d); mkdir "$t/package"; cp -R "$src"/. "$t/package/"',
  'tar -czf "$dest/pkg.tgz" -C "$t" package',
].join('\n');

const diffStub = [
  '#!/usr/bin/env bash',
  '[ -n "${STUB_DIFF_EXIT:-}" ] && exit "$STUB_DIFF_EXIT"',
  `exec ${REAL_DIFF} "$@"`,
].join('\n');

// STUB_DIFF_OUT_BLOCKED makes diff.txt unopenable (a directory) before the
// script writes it, so its redirect fails without diff ever running.
const mktempStub = [
  '#!/usr/bin/env bash',
  `d=$(${REAL_MKTEMP} "$@") || exit $?`,
  '[ -n "${STUB_DIFF_OUT_BLOCKED:-}" ] && mkdir "$d/diff.txt"',
  'echo "$d"',
].join('\n');

function setup({ localVersion = '0.1.4', registryVersion = '0.1.3', registryText = 'same\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-artifact-diff-'));
  const bin = path.join(root, 'bin');
  const pkg = path.join(root, 'pkg');
  const reg = path.join(root, 'reg');
  for (const d of [bin, pkg, reg]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'npm'), npmStub, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'diff'), diffStub, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'mktemp'), mktempStub, { mode: 0o755 });
  const manifest = (version) => JSON.stringify({ name: '@x/fixture', version }, null, 2);
  fs.writeFileSync(path.join(pkg, 'package.json'), manifest(localVersion));
  fs.writeFileSync(path.join(pkg, 'index.js'), 'same\n');
  fs.writeFileSync(path.join(reg, 'package.json'), manifest(registryVersion));
  fs.writeFileSync(path.join(reg, 'index.js'), registryText);
  return { root, bin, pkg, reg };
}

function run(fx, env = {}) {
  const r = spawnSync('bash', [SCRIPT, fx.pkg, '0.1.3'], {
    encoding: 'utf8',
    // No real waiting between fetch attempts in tests.
    env: {
      ...process.env, PATH: `${fx.bin}:${process.env.PATH}`, STUB_REGISTRY_DIR: fx.reg, NPM_FETCH_RETRY_DELAY: '0', ...env,
    },
  });
  r.fetches = Number(fs.existsSync(`${fx.reg}.count`) ? fs.readFileSync(`${fx.reg}.count`, 'utf8') : 0);
  fs.rmSync(fx.root, { recursive: true, force: true });
  return r;
}

describe('npm-artifact-diff.sh', () => {
  test('identical files apart from the version exit 0', () => {
    expect(run(setup()).status).toBe(0);
  });

  test('a real difference exits 1 and names the file', () => {
    const r = run(setup({ registryText: 'other\n' }));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/index\.js/);
  });

  test.each([
    ['prepublishOnly fails', { STUB_PREPUBLISH_FAIL: '1' }],
    ['local npm pack fails', { STUB_PACK_FAIL: '1' }],
    ['the registry tarball cannot be fetched', { STUB_FETCH_FAIL: '1' }],
    ['diff hits an I/O error (exit 2)', { STUB_DIFF_EXIT: '2' }],
    ['diff exits with anything else', { STUB_DIFF_EXIT: '3' }],
    // The redirect failing returns 1 without diff.
    ['the diff output cannot be opened', { STUB_DIFF_OUT_BLOCKED: '1' }],
  ])('%s: exit 2, never 1', (_label, env) => {
    expect(run(setup(), env).status).toBe(2);
  });

  // The guard runs right after a publish, before npm serves the new version
  // (main went red twice on 11-26, once per cli publish). A fetch that fails
  // is retried; only a version still missing after every attempt is a 2.
  test('a version npm serves only after a few tries is fetched, not a 2', () => {
    const r = run(setup(), { STUB_FETCH_FAIL_TIMES: '2' });
    expect(r.status).toBe(0);
    expect(r.fetches).toBe(3);
  });

  // A failed attempt's leftover file would sit beside the good tarball, and
  // extracting `tgz-registry/*.tgz` would then read the broken one.
  test('a failed fetch that leaves a partial tarball is cleared before the retry', () => {
    const r = run(setup(), { STUB_FETCH_FAIL_TIMES: '2', STUB_FETCH_PARTIAL: '1' });
    expect(r.status).toBe(0);
    expect(r.fetches).toBe(3);
  });

  test('a version still missing after every attempt exits 2, after exactly that many tries', () => {
    const r = run(setup(), { STUB_FETCH_FAIL_TIMES: '99', NPM_FETCH_ATTEMPTS: '4' });
    expect(r.status).toBe(2);
    expect(r.fetches).toBe(4);
    expect(r.stdout).toMatch(/could not fetch @x\/fixture@0\.1\.3 from npm after 4 attempts/);
  });

  // A bad setting must fail at once, not loop: `[ -ge ]` on a non-number
  // errors, which would keep the retry loop from ever reaching its last try.
  test.each([
    ['attempts', { NPM_FETCH_ATTEMPTS: 'ten' }],
    ['attempts zero', { NPM_FETCH_ATTEMPTS: '0' }],
    ['delay', { NPM_FETCH_RETRY_DELAY: '30s' }],
  ])('a non-numeric retry %s setting exits 2 before any fetch', (_label, env) => {
    const r = run(setup(), { STUB_FETCH_FAIL_TIMES: '99', ...env });
    expect(r.status).toBe(2);
    expect(r.fetches).toBe(0);
  });

  test('missing arguments are a 2, not a difference', () => {
    const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});

describe('npm-publish.yml decision step', () => {
  const body = () => fs.readFileSync(WORKFLOW, 'utf8');

  test('only a completed difference (1) may continue to publish', () => {
    const step = body();
    expect(step).toMatch(/0\) echo "version=\$reg_v"/);
    expect(step).toMatch(/\n\s+1\) ;;\n/);
    expect(step).toMatch(/\*\) echo "::error::\$name: could not compare/);
  });

  test('only a confirmed-absent tag (ls-remote exit 2) may publish', () => {
    const step = body();
    expect(step).toMatch(/git ls-remote --exit-code --tags origin "refs\/tags\/\$TAG_PREFIX\$next" >\/dev\/null; t=\$\?/);
    expect(step).toMatch(/case "\$t" in\n\s+2\) ;;/);
    expect(step).toMatch(/could not read tag/);
  });

  test('the stamp step also runs on the already-published path, for the registry retry', () => {
    const step = body();
    expect(step).toContain("if: steps.cmp.outputs.version != ''");
    expect(step).toContain('VERSION: ${{ steps.cmp.outputs.version }}');
  });

  test('an already-published version missing its tag is retagged, not skipped', () => {
    const step = body();
    expect(step).toMatch(/git ls-remote --exit-code --tags origin "refs\/tags\/\$TAG_PREFIX\$reg_v" >\/dev\/null; t=\$\?/);
    expect(step).toContain('echo "action=retag" >> "$GITHUB_OUTPUT"');
    expect(step).toMatch(/could not read tag \$TAG_PREFIX\$reg_v/);
    // The tag and assert steps run on a retag and name the published version.
    expect(step).toContain("if: steps.cmp.outputs.action == 'publish' || steps.cmp.outputs.action == 'retag'");
    expect(step).toContain('TAG: ${{ env.TAG_PREFIX }}${{ steps.cmp.outputs.version }}');
  });

  test('a missing tag is retagged even when no tag with that prefix exists yet', () => {
    // "no tags at all" is also the state after the
    // first publish whose tag push failed, so it must not mean "skip".
    const step = body();
    expect(step).toMatch(/case "\$t" in\n\s+0\) echo "action=skip" >> "\$GITHUB_OUTPUT" ;;\n(\s+#.*\n)*\s+2\) echo "· \$name: \$reg_v is published but/);
    expect(step).not.toContain('git ls-remote --tags origin "refs/tags/$TAG_PREFIX*"');
  });

  test('publishes and tags only from main', () => {
    expect(body()).toContain('if [ "$GITHUB_REF" != "refs/heads/main" ]; then');
  });
});

describe('package-version-guard.yml', () => {
  const body = () => fs.readFileSync(GUARD, 'utf8');

  test('only the pinned last pre-TASK-466 version may be untagged', () => {
    const guard = body();
    expect(guard).toContain('untagged: 0.1.155');
    expect(guard).toContain('untagged: 0.3.16');
    expect(guard).toContain('if [ "$reg_v" = "$UNTAGGED" ]; then');
    expect(guard).not.toContain('git tag --list "$PREFIX*"');
  });
});

// Every package in both workflows is on npm: provider-proxy, cap-spec and the
// SDK had their first version published by hand (2026-12-17), and a new
// package joins the matrix only after that. So an E404 is a failure on every
// row, as a registry that lost a published package should be.
describe('a package missing from npm', () => {
  test('neither workflow keeps an E404 skip', () => {
    for (const file of [WORKFLOW, GUARD]) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text).not.toMatch(/may_be_absent|MAY_BE_ABSENT/);
      expect(text).not.toMatch(/grep -q 'E404'/);
      expect(text).not.toContain('is not on npm yet');
    }
  });
});

// The same rule, run: each step's own `run:` block from the workflow file,
// executed by bash against an `npm view` stub, so a branch put back fails here
// and not just a missing line of text (CodeRabbit on #4495).
describe('a package missing from npm, run for real', () => {
  // eslint-disable-next-line global-require
  const yaml = require('js-yaml');
  const publishJob = yaml.load(fs.readFileSync(WORKFLOW, 'utf8')).jobs.publish;
  const guardJob = yaml.load(fs.readFileSync(GUARD, 'utf8')).jobs['published-matches-tag'];
  const decide = publishJob.steps.find((step) => step.name === 'Decide whether this tree holds anything unpublished');
  const guardStep = guardJob.steps.find((step) => step.name === 'Tagged commit packs to exactly what npm serves');
  // A `${{ }}` value, evaluated for one matrix row on a push (no dispatch
  // inputs). GitHub's && and || short-circuit to a value as JavaScript's do,
  // and its == on strings is ===. Anything else is a literal.
  const evaluate = (value, matrix, inputs = {}) => {
    if (!/^\$\{\{.*\}\}$/s.test(String(value))) return String(value);
    const body = value.replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/==/g, '===');
    // eslint-disable-next-line no-new-func
    const result = new Function('matrix', 'github', `return (${body});`)(matrix, { event: { inputs } });
    // A missing key is null in GitHub's expressions, and an env value of null is ''.
    return result === undefined || result === null ? '' : String(result);
  };
  const evalForRow = (expression, pkg) => evaluate(expression, { pkg });
  // A step's environment as the runner builds it from the workflow: the job's
  // env, then the step's, each bound for the row. A binding removed from the
  // YAML is unset here too, and the scripts' `set -u` stops on it.
  const envFor = (job, step, matrix, inputs) => Object.fromEntries(Object.entries({ ...job.env, ...step.env })
    .map(([key, value]) => [key, evaluate(value, matrix, inputs)]));

  const viewStub = [
    '#!/usr/bin/env bash',
    'if [ "$1" != view ]; then echo "stub: unexpected npm $*" >&2; exit 97; fi',
    'case "$STUB_VIEW" in',
    '  e404) echo "npm error code E404" >&2; echo "npm error 404 Not Found - GET https://registry.npmjs.org/@commonlyai%2fprovider-proxy - Not found" >&2; exit 1;;',
    '  e500) echo "npm error code E500" >&2; echo "npm error 500 Internal Server Error" >&2; exit 1;;',
    '  *) echo "$STUB_VIEW";;',
    'esac',
  ].join('\n');
  // Only the tag lookup and the clean-up after the compare: anything else is a surprise.
  const gitStub = [
    '#!/usr/bin/env bash',
    'case "$1" in',
    '  ls-remote) exit "${STUB_TAG:-2}";;',
    '  checkout|clean) exit 0;;',
    '  *) echo "stub: unexpected git $*" >&2; exit 97;;',
    'esac',
  ].join('\n');

  // Runs a step's script in a fresh directory holding <pkgDir>/package.json.
  // STUB_DIFF is what the compare with npm's files answers (1: they differ).
  const runStep = (script, {
    pkgDir, name, workingDirectory, env,
  }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-view-e404-'));
    try {
      fs.mkdirSync(path.join(root, 'bin'));
      fs.writeFileSync(path.join(root, 'bin', 'npm'), viewStub, { mode: 0o755 });
      fs.writeFileSync(path.join(root, 'bin', 'git'), gitStub, { mode: 0o755 });
      fs.mkdirSync(path.join(root, 'scripts'));
      fs.writeFileSync(path.join(root, 'scripts', 'npm-artifact-diff.sh'), 'exit "${STUB_DIFF:-1}"\n');
      fs.mkdirSync(path.join(root, pkgDir), { recursive: true });
      fs.writeFileSync(path.join(root, pkgDir, 'package.json'), JSON.stringify({ name, version: '0.1.0' }));
      const output = path.join(root, 'github-output');
      const summary = path.join(root, 'github-summary');
      fs.writeFileSync(output, '');
      fs.writeFileSync(summary, '');
      const r = spawnSync('bash', ['-c', script], {
        cwd: path.join(root, workingDirectory),
        encoding: 'utf8',
        env: {
          PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
          HOME: process.env.HOME,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_WORKSPACE: root,
          ...env,
        },
      });
      return {
        status: r.status,
        stdout: r.stdout,
        stderr: r.stderr,
        output: fs.readFileSync(output, 'utf8'),
        summary: fs.readFileSync(summary, 'utf8'),
      };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  const decideFor = (pkg, name, view, { inputs, ...stubs } = {}) => {
    const matrix = { pkg };
    return runStep(decide.run, {
      pkgDir: pkg,
      name,
      workingDirectory: evaluate(publishJob.defaults.run['working-directory'], matrix),
      env: {
        ...envFor(publishJob, decide, matrix, inputs), GITHUB_REF: 'refs/heads/main', STUB_VIEW: view, ...stubs,
      },
    });
  };
  const guardFor = (pkg, name, view) => {
    const row = guardJob.strategy.matrix.include.find((r) => r.pkg === pkg);
    return runStep(guardStep.run, {
      pkgDir: pkg, name, workingDirectory: '.', env: { ...envFor(guardJob, guardStep, row), STUB_VIEW: view },
    });
  };

  const PACKAGES = [
    ['cli', '@commonlyai/cli'],
    ['commonly-mcp', '@commonlyai/mcp'],
    ['packages/provider-proxy', '@commonlyai/provider-proxy'],
    ['packages/cap-spec', '@commonlyai/cap-spec'],
    ['packages/sdk-js', '@commonlyai/sdk'],
  ];

  test('both workflows cover the same five packages', () => {
    expect([...publishJob.strategy.matrix.pkg].sort()).toEqual(PACKAGES.map(([pkg]) => pkg).sort());
    expect(guardJob.strategy.matrix.include.map((r) => r.pkg).sort()).toEqual(PACKAGES.map(([pkg]) => pkg).sort());
  });

  test.each(PACKAGES)('publish: an E404 for %s stops the run, with nothing to publish or tag', (pkg, name) => {
    const r = decideFor(pkg, name, 'e404');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain(`::error::${name}: npm view failed (an E404 is an error for a package that's already published)`);
    expect(r.stdout).not.toContain('::notice::');
    expect(r.output).not.toMatch(/action=|version=/);
  });

  test.each(PACKAGES)('publish: any other registry failure stops the run for %s too', (pkg, name) => {
    const r = decideFor(pkg, name, 'e500');
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain(`::error::${name}: npm view failed`);
    expect(r.output).not.toMatch(/action=|version=/);
  });

  test.each(PACKAGES)('guard: an E404 or an E500 for %s fails', (pkg, name) => {
    const absent = guardFor(pkg, name, 'e404');
    expect(absent.status).toBe(1);
    expect(absent.stdout).not.toContain('::notice::');
    expect(guardFor(pkg, name, 'e500').status).toBe(1);
  });

  // npm refuses this workflow for a package until its trusted publisher is set
  // up. Such a package is listed in AWAITING_TRUSTED_PUBLISHER, and a push that
  // changes it passes with a note instead of ending red.
  describe('a package waiting for its npm setup', () => {
    const [pkg, name] = PACKAGES.find(([dir]) => dir === 'packages/cap-spec');

    test('only cap-spec is listed', () => {
      expect(publishJob.env.AWAITING_TRUSTED_PUBLISHER.split(' ')).toEqual([pkg]);
    });

    test('a push says it was not published and sets no version', () => {
      const r = decideFor(pkg, name, '0.1.0');
      expect(r.status).toBe(0);
      expect(r.output).toBe(`name=${name}\naction=skip\n`);
      expect(r.stdout).toContain(`::warning title=Not published::${name}@0.1.1 is ready but was not published`);
      expect(r.summary).toContain(`${name}@0.1.1 is ready but was not published`);
    });

    test('a run by hand that picks it goes on to publish', () => {
      const r = decideFor(pkg, name, '0.1.0', { inputs: { package: pkg } });
      expect(r.status).toBe(0);
      expect(r.output).toBe(`name=${name}\nnext=0.1.1\nversion=0.1.1\naction=publish\n`);
      expect(r.summary).toBe('');
    });

    test('a run by hand for every package still skips it', () => {
      expect(decideFor(pkg, name, '0.1.0', { inputs: { package: 'all' } }).output).toContain('action=skip');
    });

    test('a package that is not listed publishes on a push', () => {
      const r = decideFor('commonly-mcp', '@commonlyai/mcp', '0.1.0');
      expect(r.status).toBe(0);
      expect(r.output).toContain('version=0.1.1\naction=publish\n');
      expect(r.stdout).not.toContain('::warning');
    });

    test('files npm already serves are not reported as waiting', () => {
      const r = decideFor(pkg, name, '0.1.0', { STUB_DIFF: '0', STUB_TAG: '0' });
      expect(r.status).toBe(0);
      expect(r.output).toBe(`name=${name}\nversion=0.1.0\naction=skip\n`);
      expect(r.stdout).not.toContain('::warning');
    });

    test('a tag that is already there for the next version still stops the run', () => {
      const r = decideFor(pkg, name, '0.1.0', { STUB_TAG: '0' });
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain('already exists but npm serves 0.1.0');
      expect(r.output).not.toMatch(/action=/);
    });
  });

  // A run that stops before the decision has set no action, and every later
  // step that publishes or tags runs only on publish or retag.
  test('every step that publishes or tags is gated on the decision', () => {
    const later = publishJob.steps.slice(publishJob.steps.indexOf(decide) + 1);
    const gated = later.filter((s) => /Publish|Tag the commit|Assert tag|Read it back/.test(s.name || ''));
    expect(gated.map((s) => s.name)).toEqual([
      'Publish', 'Read it back from the registry', 'Tag the commit that was built', 'Assert tag → this commit and registry → this version',
    ]);
    for (const step of gated) {
      expect(step.if).toMatch(/^steps\.cmp\.outputs\.action == 'publish'( \|\| steps\.cmp\.outputs\.action == 'retag')?$/);
    }
    expect(later.find((s) => s.name === 'Stamp the version into the working copy').if).toBe("steps.cmp.outputs.version != ''");
  });

  test.each([
    ['cli', 'cli-v', '0.1.155'],
    ['commonly-mcp', 'mcp-v', '0.3.16'],
    ['packages/provider-proxy', 'provider-proxy-v', '0.1.0'],
    ['packages/cap-spec', 'cap-spec-v', '0.1.0'],
    ['packages/sdk-js', 'sdk-js-v', '0.1.0'],
  ])('%s releases are tagged %s in both workflows, and only %s may be untagged', (pkg, prefix, untagged) => {
    expect(evalForRow(publishJob.env.TAG_PREFIX, pkg)).toBe(prefix);
    const row = guardJob.strategy.matrix.include.find((r) => r.pkg === pkg);
    expect(row).toEqual({ pkg, prefix, untagged });
  });
});
