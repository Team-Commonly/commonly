// One exact text change inside a patch file. When a task's owner can choose
// between two answers, the second one is graded with a changed test and a
// changed reference, and both of those live in upstream's patches.

const DEFINITION = (name) => new RegExp(`\\b(def|function|func|class)\\s+${name}\\b`);
const indent = (line) => line.slice(1).search(/\S/);

// The lines of one function: from its definition to the next line that is no
// deeper, apart from the bracket that closes a wrapped signature.
function functionRange(lines, start, end, name, fail) {
  const heads = [];
  for (let i = start; i < end; i += 1) if (lines[i].startsWith('+') && DEFINITION(name).test(lines[i])) heads.push(i);
  if (heads.length !== 1) fail(`${name} is defined ${heads.length} times`);
  const own = indent(lines[heads[0]]);
  for (let i = heads[0] + 1; i < end; i += 1) {
    if (indent(lines[i]) >= 0 && indent(lines[i]) <= own && !/^.\s*[)\]}]/.test(lines[i])) return [heads[0], i];
  }
  return [heads[0], end];
}

// Changes only lines the patch adds and keeps their number, so the hunk
// headers stay true. Anything but exactly one match is an error.
export function editPatch(patch, { file, within, find, replace }) {
  const fail = (why) => { throw new Error(`cannot edit ${file} in the patch: ${why}`); };
  if (find.split('\n').length !== replace.split('\n').length) fail('find and replace must have the same number of lines');

  const lines = patch.split('\n');
  const start = lines.indexOf(`diff --git a/${file} b/${file}`);
  if (start < 0) fail('the patch does not touch it');
  const next = lines.findIndex((line, i) => i > start && line.startsWith('diff --git '));
  const end = next < 0 ? lines.length : next;
  const [from, to] = within === undefined ? [start, end] : functionRange(lines, start, end, within, fail);

  const added = (text) => text.split('\n').join('\n+');
  const parts = lines.slice(from, to).join('\n').split(added(find));
  if (parts.length !== 2) fail(`the text to replace appears ${parts.length - 1} times, not once`);
  const lineStart = parts[0].slice(parts[0].lastIndexOf('\n') + 1);
  if (!lineStart.startsWith('+')) fail('the text to replace is not on an added line');
  return [...lines.slice(0, from), parts.join(added(replace)), ...lines.slice(to)].join('\n');
}
