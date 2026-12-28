// Loads and checks a benchmark task file. The format is described in
// bench/README.md ("Task files"). A file this loader does not fully understand
// is refused: a misspelt key would otherwise change what a run measures
// without anyone seeing it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const SCHEMA = 1;
export const ARM_IDS = ['one_agent', 'git_script', 'a_then_b', 'concord', 'commonly'];
const OWNERS = ['owner_1', 'owner_2'];
const SOURCE_KINDS = ['deepswe', 'parallact', 'terminal-bench', 'cooperbench', 'own'];
const GRADERS = ['harbor', 'parallact'];
// Only "counted" tasks decide anything. The others prove the setup.
const BANDS = ['calibration', 'pilot', 'counted'];
const REQUIRED = [
  'schema', 'id', 'band', 'source', 'image', 'base_commit', 'grader', 'test_cmd', 'test_setup', 'requests', 'edits',
  'parts', 'checks', 'decision', 'expected_winner', 'why', 'time_limit_min', 'est_tokens', 'est_usd', 'verified',
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isCommit = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function checkKeys(problems, where, value, required) {
  if (!isObject(value)) {
    problems.push(`${where} must be an object`);
    return false;
  }
  for (const key of required) if (!(key in value)) problems.push(`${where}.${key} is missing`);
  for (const key of Object.keys(value)) if (!required.includes(key)) problems.push(`${where}.${key} is not a known key`);
  return true;
}

function checkSource(problems, source) {
  if (!checkKeys(problems, 'source', source, ['kind', 'repo', 'commit', 'path', 'licence'])) return;
  if (!SOURCE_KINDS.includes(source.kind)) problems.push(`source.kind must be one of ${SOURCE_KINDS.join(', ')}`);
  if (!isText(source.path) || source.path.startsWith('/') || source.path.split('/').includes('..')) problems.push('source.path must be a path inside the repository');
  if (!isText(source.licence)) problems.push('source.licence must be text');
  if (source.kind === 'own') return;
  if (!/^[\w.-]+\/[\w.-]+$/.test(source.repo || '')) problems.push('source.repo must be owner/name');
  if (!isCommit(source.commit)) problems.push('source.commit must be a full commit id, never a branch');
}

function checkParts(problems, parts) {
  if (!Array.isArray(parts) || parts.length === 0) {
    problems.push('parts must be a list with at least one part');
    return;
  }
  const ids = new Set();
  for (const [i, part] of parts.entries()) {
    if (!checkKeys(problems, `parts[${i}]`, part, ['id', 'owner', 'what', 'needs'])) return;
    if (!isText(part.id) || ids.has(part.id)) problems.push(`parts[${i}].id must be text and used once`);
    ids.add(part.id);
    if (![1, 2].includes(part.owner)) problems.push(`parts[${i}].owner must be 1 or 2`);
    if (!Array.isArray(part.needs)) problems.push(`parts[${i}].needs must be a list`);
  }
  if (problems.length > 0) return;
  for (const owner of [1, 2]) if (!parts.some((p) => p.owner === owner)) problems.push(`no part belongs to owner ${owner}`);
  for (const part of parts) {
    for (const need of part.needs) if (!ids.has(need)) problems.push(`part ${part.id} needs ${need}, which does not exist`);
  }
  if (problems.length === 0 && partOrder(parts) === null) problems.push('parts.needs forms a loop');
}

// The parts in an order that respects needs, or null when they form a loop.
export function partOrder(parts) {
  const done = new Set();
  const ordered = [];
  while (ordered.length < parts.length) {
    const next = parts.find((p) => !done.has(p.id) && p.needs.every((n) => done.has(n)));
    if (!next) return null;
    done.add(next.id);
    ordered.push(next);
  }
  return ordered;
}

const isTextList = (v) => Array.isArray(v) && v.length > 0 && v.every(isText);

// Which tests decide. For harbor, `whole` is upstream's own test script and an
// owner's check picks tests out of its report. For parallact, both name fields
// of the upstream instance.
function checkChecks(problems, checks, grader) {
  if (!checkKeys(problems, 'checks', checks, ['whole', ...OWNERS])) return;
  if (grader === 'harbor') {
    if (checks.whole !== 'tests/test.sh') problems.push('checks.whole must be tests/test.sh, the script upstream grades with');
    for (const owner of OWNERS) {
      if (checks[owner] !== null && !isTextList(checks[owner])) problems.push(`checks.${owner} must be null or a list of test names or files`);
    }
    return;
  }
  for (const key of ['whole', ...OWNERS]) {
    if (key !== 'whole' && checks[key] === null) continue;
    if (!checkKeys(problems, `checks.${key}`, checks[key], ['test_patches', 'fail_to_pass'])) continue;
    for (const field of ['test_patches', 'fail_to_pass']) {
      if (!isTextList(checks[key][field])) problems.push(`checks.${key}.${field} must list field names of the upstream instance`);
    }
  }
}

// "upstream", or one exact replacement on top of it.
function checkReplacement(problems, where, value, keys) {
  if (value === 'upstream') return;
  if (!checkKeys(problems, where, value, keys)) return;
  for (const key of keys) if (!isText(value[key])) problems.push(`${where}.${key} must be text`);
}

function checkDecision(problems, decision) {
  if (decision === null) return;
  if (!checkKeys(problems, 'decision', decision, ['question', 'when', 'options'])) return;
  if (!isText(decision.question)) problems.push('decision.question must be text');
  if (!isText(decision.when)) problems.push('decision.when must be text');
  checkOptions(problems, decision.options);
}

function checkOptions(problems, options) {
  if (!Array.isArray(options) || options.length !== 2) {
    problems.push('decision.options must hold exactly two options');
    return;
  }
  for (const [i, option] of options.entries()) {
    const where = `decision.options[${i}]`;
    if (!checkKeys(problems, where, option, ['value', 'tests', 'reference'])) continue;
    if (!isText(option.value)) problems.push(`${where}.value must be text`);
    checkReplacement(problems, `${where}.tests`, option.tests, ['file', 'within', 'find', 'replace']);
    checkReplacement(problems, `${where}.reference`, option.reference, ['file', 'find', 'replace']);
  }
}

function checkVerified(problems, verified) {
  if (verified === null) return;
  if (!checkKeys(problems, 'verified', verified, ['reference_passes', 'empty_change_fails', 'date', 'run_url'])) return;
  if (!(verified.reference_passes >= 3)) problems.push('verified.reference_passes must be 3 or more');
  if (verified.empty_change_fails !== true) problems.push('verified.empty_change_fails must be true');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(verified.date || '')) problems.push('verified.date must be YYYY-MM-DD');
  if (!/^https:\/\//.test(verified.run_url || '')) problems.push('verified.run_url must be a link');
}

// What a grader needs: where the task comes from and how it is checked.
const SHEET_KEYS = ['schema', 'id', 'source', 'image', 'base_commit', 'grader', 'test_cmd', 'test_setup', 'checks', 'decision'];

function checkRunnable(problems, task) {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(task.id || '')) problems.push('id must be lower-case letters, digits, dots, dashes');
  checkSource(problems, task.source);
  if (!isText(task.image)) problems.push('image must be text');
  if (!isCommit(task.base_commit)) problems.push('base_commit must be a full commit id');
  if (!GRADERS.includes(task.grader)) problems.push(`grader must be one of ${GRADERS.join(', ')}`);
  if (!isText(task.test_cmd)) problems.push("test_cmd must be the repo's own visible test command");
  if (task.test_setup !== null && !isText(task.test_setup)) problems.push('test_setup must be a command, or null when none is needed');
  checkChecks(problems, task.checks, task.grader);
}

const wrongSchema = (value) => `schema is ${JSON.stringify(value)}; this runner reads schema ${SCHEMA} only`;

// Every problem in the file, so an author fixes them in one go.
export function taskProblems(task) {
  if (!isObject(task)) return ['the task file must hold one object'];
  if (task.schema !== SCHEMA) return [wrongSchema(task.schema)];
  const problems = [];
  checkKeys(problems, 'task', task, REQUIRED);
  checkRunnable(problems, task);
  if (checkKeys(problems, 'requests', task.requests, [...OWNERS, 'one_agent'])) {
    for (const key of [...OWNERS, 'one_agent']) if (!isText(task.requests[key])) problems.push(`requests.${key} must be text`);
  }
  checkParts(problems, task.parts);
  checkDecision(problems, task.decision);
  if (!Array.isArray(task.edits)) problems.push('edits must list every change to the original wording, or be empty');
  if (!isText(task.why)) problems.push('why must say why that arm is expected to win');
  if (!BANDS.includes(task.band)) problems.push(`band must be one of ${BANDS.join(', ')}`);
  if (![...ARM_IDS, 'tie'].includes(task.expected_winner)) problems.push(`expected_winner must be tie or one of ${ARM_IDS.join(', ')}`);
  if (!(isCount(task.time_limit_min) && task.time_limit_min > 0)) problems.push('time_limit_min must be more than 0');
  for (const key of ['est_tokens', 'est_usd']) {
    if (task[key] !== null && !isCount(task[key])) problems.push(`${key} must be a number, or null when nobody has estimated it`);
  }
  checkVerified(problems, task.verified);
  return problems;
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function readJson(file) {
  const bytes = readFileSync(file);
  try {
    return { bytes, value: JSON.parse(bytes.toString('utf8')) };
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
}

const refuse = (file, problems) => {
  if (problems.length > 0) throw new Error(`${file} is not a task this runner can use:\n- ${problems.join('\n- ')}`);
};

export function loadTask(file) {
  const path = resolve(file);
  const { bytes, value: task } = readJson(path);
  refuse(file, taskProblems(task));
  return { task, dir: dirname(path), sha256: sha256(bytes) };
}

// A sheet lets a public CI job verify a task without showing its request text,
// the owner's question or the predicted winner. `task_sha256` ties the result
// to the exact task: everything in it except `verified`, which comes later.
export function verifySheet(task) {
  const sheet = Object.fromEntries(SHEET_KEYS.map((key) => [key, task[key]]));
  if (sheet.decision !== null) sheet.decision = { options: sheet.decision.options };
  return { ...sheet, task_sha256: sha256(JSON.stringify({ ...task, verified: null })) };
}

export function loadSheet(file) {
  const { value: sheet } = readJson(resolve(file));
  if (sheet?.schema !== SCHEMA) refuse(file, [wrongSchema(sheet?.schema)]);
  const problems = [];
  checkKeys(problems, 'sheet', sheet, [...SHEET_KEYS, 'task_sha256']);
  checkRunnable(problems, sheet);
  if (sheet.decision !== null && checkKeys(problems, 'decision', sheet.decision, ['options'])) checkOptions(problems, sheet.decision.options);
  refuse(file, problems);
  return sheet;
}

// What is fixed before run n of a task starts, the same in every arm: which
// tool holds which owner's part, and which answer the owner gives when asked.
// Four runs cover the four combinations once each. An arm with a single agent
// uses the tool that holds owner 1's part, so it gets each tool twice.
export function runSettings(task, n) {
  if (!Number.isInteger(n) || n < 1) throw new Error(`runs are numbered from 1, not ${n}`);
  const [first, second] = (n - 1) % 2 === 0 ? ['claude-code', 'codex'] : ['codex', 'claude-code'];
  const option = task.decision === null ? null : task.decision.options[Math.floor((n - 1) / 2) % 2];
  return { tools: { owner_1: first, owner_2: second }, option };
}
