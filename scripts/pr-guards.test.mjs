// .github/workflows/pr-guards.yml holds several guards as the steps of one job.
// By default a failed step skips the ones after it, and a wrong condition skips
// a guard without a trace. This walks each job's steps with their conditions as
// written in the workflow and checks which ones run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const yml = readFileSync(join(ROOT, '.github/workflows/pr-guards.yml'), 'utf8');

const ADR = 'No two ADRs claim the same number';
const OPEN_ADR = 'No open PR is already claiming these ADR numbers';
const CHECKLIST = 'Review checklist rule numbers are unique, cited, and stable';
const MAIN_ADR = 'main carries no duplicate ADR number';
const MAIN_CHECKLIST = 'Review checklist rule numbers are unique, contiguous, cited, and unchanged';

const condition = (text, indent) => text.match(new RegExp(`^ {${indent}}if: (?:\\$\\{\\{ )?(.+?)(?: \\}\\})?$`, 'm'))?.[1];
const JOBS = yml.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:\n)/m).map((text) => ({
  id: text.match(/^ {2}([\w-]+):/)[1],
  condition: condition(text, 4),
  steps: text.split(/^ {6}- /m).slice(1).map((step) => {
    const body = `        ${step}`;
    const key = (name) => body.match(new RegExp(`^ {8}${name}: (.+)$`, 'm'))?.[1];
    return { name: key('name') ?? key('uses'), id: key('id'), condition: condition(body, 8) ?? 'success()' };
  }),
}));

// The conditions are plain && || ! == comparisons, so they evaluate as
// JavaScript once the names are bound.
const evaluate = (expression, context) => Function(...Object.keys(context), `return ${expression}`)(...Object.values(context));

// The names of the steps that run on this event, in order.
function stepsRun({ event, base = 'main', touched = {}, failing = [] }) {
  const github = { event_name: event, event: { pull_request: { base: { ref: base } } } };
  return JOBS.filter((job) => evaluate(job.condition, { github })).flatMap((job) => {
    let failed = false;
    const steps = {};
    return job.steps.filter((step) => {
      // GitHub puts success() in front of a condition that names no status.
      const expression = /\b(success|failure|cancelled|always)\(\)/.test(step.condition)
        ? step.condition : `success() && (${step.condition})`;
      const runs = evaluate(expression, {
        github, steps, success: () => !failed, failure: () => failed, cancelled: () => false, always: () => true,
      });
      const fails = runs && failing.includes(step.name);
      failed ||= fails;
      if (step.id) steps[step.id] = { outcome: runs ? (fails ? 'failure' : 'success') : 'skipped', outputs: touched };
      return runs;
    }).map((step) => step.name);
  });
}
const BOTH = { adr: 'true', checklist: 'true' };

test('the workflow runs on every PR, on a retarget, and on every push to main', () => {
  const on = yml.match(/^on:\n((?: .*\n|\n)+)/m)[1].replace(/^\s*#.*\n/gm, '').trimEnd();
  assert.equal(on, [
    '  push:',
    '    branches: [ main ]',
    '  pull_request:',
    '    types: [opened, synchronize, reopened, ready_for_review, edited]',
  ].join('\n'));
});

test('a PR runs the guards for what it touches', () => {
  const guards = (touched) => stepsRun({ event: 'pull_request', touched })
    .filter((name) => [ADR, OPEN_ADR, CHECKLIST].includes(name));
  assert.deepEqual(guards(BOTH), [ADR, OPEN_ADR, CHECKLIST]);
  assert.deepEqual(guards({ adr: 'true', checklist: 'false' }), [ADR, OPEN_ADR]);
  assert.deepEqual(guards({ adr: 'false', checklist: 'true' }), [CHECKLIST]);
  assert.deepEqual(guards({ adr: 'false', checklist: 'false' }), []);
});

test('the ADR and checklist guards follow their documents, their scripts and this workflow', () => {
  const touches = (name) => {
    const found = yml.match(new RegExp(`echo "${name}=\\$\\(touches '([^']+)'\\)"`));
    assert.ok(found, `no path pattern for ${name}`);
    return (...path) => new RegExp(found[1]).test(path.join('/'));
  };
  // The paths are given in parts because a backend test reads a whole one in
  // scripts/ as a link to a document, and the first of these doesn't exist.
  const adr = touches('adr');
  const checklist = touches('checklist');
  assert.ok(adr('docs', 'adr', 'ADR-900-example.md'));
  assert.ok(adr('scripts', 'verify-adr-numbering.js'));
  assert.ok(checklist('docs', 'development', 'review-checklist.md'));
  assert.ok(checklist('scripts', 'verify-numbered-rules.js'));
  for (const guard of [adr, checklist]) {
    assert.ok(guard('.github', 'workflows', 'pr-guards.yml'));
    assert.ok(!guard('backend', 'server.ts'));
  }
  assert.ok(!adr('docs', 'development', 'review-checklist.md'));
  assert.ok(!checklist('docs', 'adr', 'ADR-900-example.md'));
});

test('a push to main runs both number checks and none of the PR guards', () => {
  const ran = stepsRun({ event: 'push' });
  assert.deepEqual(ran.filter((name) => !name.startsWith('actions/')), [MAIN_ADR, MAIN_CHECKLIST]);
});

test('a guard that fails skips no other step', () => {
  for (const [event, jobId] of [['pull_request', 'pr-guards'], ['push', 'main-numbers']]) {
    const { steps } = JOBS.find((job) => job.id === jobId);
    const every = steps.map((step) => step.name);
    // The steps with an id, and the checkout, prepare what the guards read.
    const guards = steps.filter((step) => !step.id && !step.name.startsWith('actions/')).map((step) => step.name);
    assert.ok(guards.length >= 2);
    for (const failing of [...guards.map((name) => [name]), guards]) {
      assert.deepEqual(stepsRun({ event, touched: BOTH, failing }), every, `after "${failing.join('", "')}" failed`);
    }
  }
});

test('no guard runs on history it could not read', () => {
  const read = 'Read main and what the PR changes';
  const ran = stepsRun({ event: 'pull_request', touched: BOTH, failing: [read] });
  assert.equal(ran.at(-1), read);
  // A PR into another branch stops at the step that says so.
  assert.deepEqual(stepsRun({ event: 'pull_request', base: 'feature', touched: BOTH, failing: ['The PR targets main'] }), ['The PR targets main']);
});
