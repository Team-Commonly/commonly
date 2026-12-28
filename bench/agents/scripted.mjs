// Agents without a model. They type in the reference solution, split between
// the two owners, so a run has a known right answer and a failure means the
// runner is broken. Nothing here says anything about success or cost.

const SECTION = /^(?=diff --git )/m;

// New files go to owner 1 and changes to existing files to owner 2, because new
// files alone rarely break a project's tests. With only one kind, files
// alternate. The two halves never touch the same file.
export function splitPatch(patch) {
  const sections = patch.split(SECTION).filter((s) => s.startsWith('diff --git '));
  if (sections.length < 2) throw new Error('the reference changes one file, so there is nothing to split between two agents');
  const isNew = (s) => /^new file mode /m.test(s.split('\n@@')[0]);
  const added = sections.filter(isNew);
  const changed = sections.filter((s) => !isNew(s));
  const halves = added.length && changed.length ? [added, changed] : [0, 1].map((half) => sections.filter((_, i) => i % 2 === half));
  return halves.map((half) => half.join(''));
}

export function scriptedAgents(reference) {
  return {
    model: false,
    label: 'NO MODEL. Scripted agents typed in the reference solution. This shows that the runner works. It says nothing about success, time or cost.',
    // What an agent of this kind needs inside its box.
    files: ['scripted-agent.mjs'],

    async open({ seats, arm }) {
      const patches = seats.length === 1 ? [reference] : splitPatch(reference);
      return {
        env: {},
        mounts: [],
        about: {},

        // One turn. A restarted agent has nothing left to type in, so it only
        // takes in what is new and finishes again.
        async turn(box, { i, news, servers, layerScript, timeoutMs }) {
          const script = {
            patch: news ? null : patches[i],
            question: !news && i === 0 ? 'Is there anything else to know?' : null,
            commands: arm.notes ? [['notes', 'add', news ? 'Looking at the news.' : 'Starting on my part.'], ['notes', 'read']] : [],
            servers,
            ...(!news && layerScript),
          };
          const run = await box.exec('exec /bench/node/bin/node /bench/bin/scripted-agent.mjs', { input: JSON.stringify(script), timeoutMs });
          return { exit: run.code, timedOut: run.timedOut, log: run.out + run.err, serviceFailed: false };
        },

        capReached: () => false,
        // No model was called, so there is nothing to count. That isn't zero.
        usageOf: () => null,
        close() {},
      };
    },
  };
}
