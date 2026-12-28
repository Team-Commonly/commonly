// Which runs make up the test. Job names, times and dollars are public while
// the test is going on, so a run's number must not give away its arm or task.
// The plan is shuffled with a seed that stays secret until the end, and anyone
// can then rebuild it from the seed.
import { sha256, toolsFor } from './task.mjs';

const HALF = 15; // tasks that steps 1 and 4 use
const SCRIPT_PAIR = ['commonly', 'git_script'];
const APART = 'separate_clones';

const cells = (tasks, arms, ns, more = {}) => tasks.flatMap((task) => arms.flatMap((arm) => ns.map((n) => ({ task, arm, setting: APART, n, extra: false, ...more }))));

// counted and pilot are task ids in order, repeated the pilot task that gets
// three more runs to measure how far two runs of the same thing are apart.
const STEPS = {
  pilot: ({ pilot, repeated }) => [
    // Which tool goes first alternates from task to task.
    ...pilot.flatMap((task, i) => cells([task], ['git_script', 'a_then_b', 'commonly'], [1 + (i % 2)])),
    ...cells(pilot, ['one_agent'], [1, 2]),
    ...cells([repeated], SCRIPT_PAIR, [1, 2, 3, 4].filter((n) => n !== 1 + (pilot.indexOf(repeated) % 2))),
  ],
  1: ({ counted }) => cells(counted.slice(0, HALF), SCRIPT_PAIR, [1, 2, 3, 4]),
  // When two runs of the same thing turn out to be too far apart, 4 become 6.
  '1-extra': ({ counted }) => cells(counted.slice(0, HALF), SCRIPT_PAIR, [5, 6], { extra: true }),
  2: ({ counted }) => cells(counted.slice(HALF), SCRIPT_PAIR, [1, 2, 3, 4]),
  '2-of-6': ({ counted }) => cells(counted.slice(HALF), SCRIPT_PAIR, [1, 2, 3, 4, 5, 6]),
  3: ({ counted }) => cells(counted, ['commonly', 'a_then_b', 'one_agent'], [1, 2, 3, 4]),
  4: ({ counted }) => cells(counted.slice(0, HALF), ['commonly', 'concord'], [1, 2, 3, 4], { setting: 'one_machine' }),
};
export const STEP_NAMES = Object.keys(STEPS);

export function planStep(step, { seed, ...tasks }) {
  if (!Object.hasOwn(STEPS, step)) throw new Error(`there is no step ${step}; pick one of ${STEP_NAMES.join(', ')}`);
  const at = (cell) => sha256([seed, step, cell.task, cell.arm, cell.n].join('\n'));
  return STEPS[step](tasks)
    .map((cell) => ({ cell, key: at(cell) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ cell }, i) => ({ run: `${step}-${String(i + 1).padStart(3, '0')}`, step, ...cell, replaces: null }));
}

// A lost run is repeated under its own number with -r1, -r2 and so on.
export function findRun(id, tasks) {
  const [, first, step, repeat] = id.match(/^((.+)-\d{3})(?:-r([1-9]))?$/) ?? [];
  const planned = STEP_NAMES.includes(step) && planStep(step, tasks).find((r) => r.run === first);
  if (!planned) throw new Error(`there is no run ${id}`);
  if (!repeat) return planned;
  return { ...planned, run: id, replaces: repeat === '1' ? first : `${first}-r${repeat - 1}` };
}

// "all", or run ids with commas between them. A range is two ids with two dots.
export function pickRuns(step, which, tasks) {
  const all = planStep(step, tasks).map((r) => r.run);
  if (which === 'all') return all;
  return which.split(',').map((part) => part.trim()).flatMap((part) => {
    const [from, to] = part.split('..');
    if (to === undefined) return [findRun(part, tasks).run];
    const [a, b] = [all.indexOf(from), all.indexOf(to)];
    if (a < 0 || b < a) throw new Error(`${part} is not a range of runs in step ${step}`);
    return all.slice(a, b + 1);
  });
}

const SHORT = { 'claude-code': 'claude', codex: 'codex' };
export const orderOf = ({ arm, n }) => {
  const { owner_1: first, owner_2: second } = toolsFor(n);
  return arm === 'one_agent' ? SHORT[first] : `${SHORT[first]}-${SHORT[second]}`;
};
