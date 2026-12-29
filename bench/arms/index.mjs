// The five ways of working that are compared. Everything not listed here is the
// same in every arm: image, checkout, request, the hook that makes an agent
// commit, merge and test before it finishes, ask-owner, and the restart rule.
//
//   agents   1, or 2 with a part each
//   order    "together", or "in_turn": owner 2 starts from owner 1's result
//   settings where it runs: "separate_clones", "one_machine", or both
//   notes    whether the two share a notes file
//   brief    what this arm tells the agent in seat 0 or 1, as paragraphs
//   layer    what the arm adds around the agents, or null. build() makes it
//            once for a batch. prepare(), if it has one, fetches the rest before
//            a run. setUp() starts it, and returns each agent's MCP servers,
//            extra brief and environment, the mounts and commands every box
//            needs, plus its name, version, messages() and close().
//            configure(), if it has one, adds to a real tool's settings.
//            begin(), if it has one, is the last step before the clock starts
//
// concord and commonly are the git_script arm plus their layer, so what they
// gain or lose against it comes from the layer alone.
import { ARM_IDS } from '../lib/task.mjs';
import * as commonly from './commonly.mjs';
import * as concord from './concord.mjs';

const OTHER_AGENT = 'Another agent is working on the other part at the same time, in its own checkout of the same repository. You both push to main on origin.';
const INTERFACES = 'Push usable interfaces early. Fetch before you start work that depends on the other part, and fetch again before you finish.';
// When to talk is said here, for every arm that can. A layer's own brief only
// says how to use it, so a gain can't come from better advice.
const TALK = `Tell the other agent when you start, when you push something it needs, when you change something it relies on, and when you need something from it. Read what is new from it before you start, before you build on its part, and before you finish.`;
const NOTES = 'You share a notes file with it. Run: notes read, and: notes add "text".';

const BOTH = ['separate_clones', 'one_machine'];

const script = {
  agents: 2,
  order: 'together',
  settings: BOTH,
  notes: true,
  brief: () => [OTHER_AGENT, INTERFACES, TALK, NOTES],
  layer: null,
};

const ARMS = {
  one_agent: { agents: 1, order: 'together', settings: ['separate_clones'], notes: false, brief: () => [], layer: null },
  git_script: script,
  a_then_b: {
    agents: 2,
    order: 'in_turn',
    settings: BOTH,
    notes: false,
    brief: (seat) => [[
      'Another agent does the other part after you, starting from what you push to main.',
      'The other part is finished and pushed. Start from it. If the two parts don\'t work together, fix that too, wherever the problem is.',
    ][seat]],
    layer: null,
  },
  concord: { ...script, settings: ['one_machine'], layer: concord },
  commonly: { ...script, layer: commonly },
};

export function getArm(id) {
  if (!ARM_IDS.includes(id)) throw new Error(`there is no arm called ${id}; pick one of ${ARM_IDS.join(', ')}`);
  return { id, ...ARMS[id] };
}
