/** The check that every bug planted in Commonly's code can still be planted there. It must fail loudly, or a plant would quietly stop being one. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { absent, checkEdits } = require('../../../backend/__tests__/utils/sharedWorkPlants');

const sources = { 'services/limit.ts': 'if (count > MOST) stop();\nif (all > MOST) stop();\n' };
const sourceOf = (file) => {
  if (!(file in sources)) throw new Error(`no such file: ${file}`);
  return sources[file];
};
const paths = "      - 'backend/services/limit.ts'\n";
const edit = (find, name, file = 'services/limit.ts') => [[file, find, `if (!["${name}"].includes(planted) && ${find.slice(4)}`]];
const one = { edits: edit('if (count > MOST)', 'one') };
const wrong = (plants, workflow = paths) => checkEdits(plants, sourceOf, workflow);

test('a plant that finds its text is fine, and so is one that another plant names in its edit', () => {
  assert.deepEqual(wrong({ one }), []);
  assert.deepEqual(wrong({ one: { edits: edit('if (count > MOST)', 'one","two') }, two: { edits: [] } }), []);
});

test('a text that is no longer there is an error, and so is one that is there twice', () => {
  assert.deepEqual(wrong({ one, two: { edits: edit('if (pair > MOST)', 'two') } }), ['two: services/limit.ts: found 0 of: if (pair > MOST)']);
  assert.deepEqual(wrong({ one: { edits: [['services/limit.ts', ' > MOST) stop();', ' > 9) "one"']] } }), ['one: services/limit.ts: found 2 of: > MOST) stop();']);
});

test('a file that is no longer there is an error', () => {
  const gone = wrong({ one, two: { edits: edit('if (count > MOST)', 'two', 'services/moved.ts') } });
  assert.ok(gone.includes('two: no such file: services/moved.ts'), gone.join('\n'));
});

test('a plant that no edit plants is an error', () => {
  assert.deepEqual(wrong({ one, two: { edits: [] } }), ['two: no edit plants it']);
});

test('a plant that takes away the words of another is an error', () => {
  const [found, ...more] = wrong({ two: { edits: [['services/limit.ts', 'count > MOST', '"two" || count > LESS']] }, one });
  assert.match(found, /^all together: services\/limit\.ts: found 0 of: /);
  assert.deepEqual(more, []);
});

test('a change to a planted file has to start the check', () => {
  for (const workflow of ['', paths.replace('-', '# -')]) {
    assert.deepEqual(wrong({ one }, workflow), ['services/limit.ts: not among the paths in .github/workflows/shared-work-sim.yml']);
  }
});

test('only a plant that is marked absent is left out', () => {
  const later = { absent: true, edits: edit('if (pair > MOST)', 'later', 'services/later.ts') };
  assert.deepEqual(wrong({ one, later }), []);
  assert.ok(wrong({ one, later: { ...later, absent: false } }).includes('later: no such file: services/later.ts'));
  // Its file has come, so it can't be left out any more.
  assert.deepEqual(wrong({ one, later: { ...later, edits: edit('if (pair > MOST)', 'later') } }), ['later: not planted, but its code is here: services/limit.ts']);
  // Until F849 is in, its code isn't here. Nothing else may be left out.
  assert.ok(absent.length === 0 || absent.join() === 'podLimit,heldForever', absent.join());
});
