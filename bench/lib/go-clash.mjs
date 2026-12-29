// Go compiles a package's tests as one program. So a test an agent wrote can
// have the same name as a hidden one, and then nothing compiles, although
// nothing is wrong with the work. Such a change is graded once more without the
// agents' tests in that package. The rule is the same for every arm:
//
//   - the pushed work must compile with its own tests. Two owners' tests that
//     clash with each other are a merge that failed, and the fail stands;
//   - with the hidden tests on top, a name is declared twice, and one side is a
//     test file that an agent added or changed;
//   - then the test files the agents added to that package come out, and a test
//     file that was there before goes back if the compiler named it.
//
// Code that isn't a test is never touched.
import { basename, dirname } from 'node:path';

const TWICE = /redeclared in this block|already declared/;

// The files the compiler names where it says that something is declared twice.
// The line under such an error, indented, names the other side.
export function clashingFiles(errors) {
  const files = new Set();
  let inClash = false;
  for (const line of errors.split('\n')) {
    inClash = /^\s/.test(line) ? inClash : TWICE.test(line);
    if (inClash) for (const [, file] of line.matchAll(/([^\s:]+\.go):\d+/g)) files.add(basename(file));
  }
  return files;
}

// The change, file by file. It must be made without rename detection.
const sectionsOf = (patch) => patch.split(/^(?=diff --git )/m).map((text) => ({
  text,
  path: text.match(/^diff --git a\/(.+) b\/\1\n/)?.[1],
  added: /^new file mode /m.test(text.split('\n@@')[0]),
}));

// What go_compile.py prints says whether the work compiled with its own tests.
export const ownTestsCompile = ({ own }) => own.every((build) => build.ok);

// Returns null when the grade stands, or the change to grade instead and what
// was taken out of it.
export function withoutClashingTests(patch, compiled) {
  if (!ownTestsCompile(compiled)) return null;
  const hidden = new Set(compiled.hidden_files);
  const sections = sectionsOf(patch);
  const removed = new Set();
  const putBack = new Set();
  for (const { folder, errors } of compiled.with_hidden.filter((build) => !build.ok)) {
    const named = clashingFiles(errors);
    // A file that the hidden tests replace is theirs by now, not the agent's.
    const tests = sections.filter(({ path }) => path?.endsWith('_test.go') && dirname(path) === folder && !hidden.has(path));
    const isNamed = ({ path }) => named.has(basename(path));
    if (!tests.some(isNamed)) continue;
    for (const { path } of tests.filter((s) => s.added)) removed.add(path);
    for (const { path } of tests.filter((s) => !s.added && isNamed(s))) putBack.add(path);
  }
  if (removed.size + putBack.size === 0) return null;
  return { patch: sections.filter(({ path }) => !removed.has(path) && !putBack.has(path)).map((s) => s.text).join(''), removed: [...removed], put_back: [...putBack] };
}
