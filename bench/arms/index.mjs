// The five ways of working that are compared. Everything not listed here is the
// same in every arm: image, checkout, request, the hook that makes an agent
// commit, merge and test before it finishes, ask-owner, and the restart rule.
//
//   agents   1, or 2 with a part each
//   order    "together", or "in_turn": owner 2 starts from owner 1's result
//   notes    whether the two share a notes file
//   brief    what this arm tells the agent in seat 0 or 1, as paragraphs
//   layer    what the arm adds around the agents, or null. Its setUp returns
//            the MCP servers, the extra brief and the extra mounts of each
//            agent, plus its name, messages(), version and close()
//
// concord and commonly are the git_script arm plus their layer, so what they
// gain or lose against it comes from the layer alone.
import { ARM_IDS } from '../lib/task.mjs';
import * as commonly from './commonly.mjs';

const OTHER_AGENT = 'Another agent is working on the other part at the same time, in its own checkout of the same repository. You both push to main on origin.';
const INTERFACES = 'Push usable interfaces early. Fetch before you start work that depends on the other part, and fetch again before you finish.';
const NOTES = `You share a notes file. Run: notes read, and: notes add "text".
Read it before you start and before you finish. Write down what you are changing and anything the other agent needs to know.`;

const script = {
  agents: 2,
  order: 'together',
  notes: true,
  brief: () => [OTHER_AGENT, INTERFACES, NOTES],
  layer: null,
};

const ARMS = {
  one_agent: { agents: 1, order: 'together', notes: false, brief: () => [], layer: null },
  git_script: script,
  a_then_b: {
    agents: 2,
    order: 'in_turn',
    notes: false,
    brief: (seat) => [[
      'Another agent does the other part after you, starting from what you push to main.',
      'The other part is finished and pushed. Start from it. If the two parts don\'t work together, fix that too, wherever the problem is.',
    ][seat]],
    layer: null,
  },
  commonly: { ...script, layer: commonly },
};

export function getArm(id) {
  if (!ARM_IDS.includes(id)) throw new Error(`there is no arm called ${id}; pick one of ${ARM_IDS.join(', ')}`);
  if (!ARMS[id]) throw new Error(`the ${id} arm cannot run yet`);
  return { id, ...ARMS[id] };
}
