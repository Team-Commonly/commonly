// What an agent is told. The request is upstream's own text, fetched at run
// time and never shortened. Below it come the parts of the prompt we wrote:
// who owns what, how this arm works together, and how to finish. An agent sees
// this and the test command, and nothing else from the task file.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function originalRequest(task, upstream) {
  if (task.grader === 'parallact') {
    const seed = JSON.parse(readFileSync(upstream.task, 'utf8'));
    return `${seed.agentA_problem_statement.trim()}\n\n${seed.agentB_problem_statement.trim()}`;
  }
  const file = join(upstream.task, 'instruction.md');
  if (!existsSync(file)) throw new Error(`${task.id}: upstream has no instruction.md`);
  return readFileSync(file, 'utf8').trim();
}

// The same in every arm.
const finishing = (task) => `How to finish:
- Commit everything in this checkout. The branch you are on doesn't matter.
- When you stop, a check runs. It wants your work committed and up to date with main on origin, and it wants this command to pass: ${task.test_cmd}
  It then pushes your work to main. If something is missing, it tells you what to do and you carry on.
- Only what is on main counts.
- You can ask the person who requested this with: ask-owner "your question". The answer takes about 5 minutes.`;

// seat is the agent's place, 0 or 1. layerBrief is what the arm's layer adds.
export function promptFor({ task, upstream, arm, seat, layerBrief }) {
  return [
    originalRequest(task, upstream),
    ...task.added_sentences,
    ...(arm.agents === 2 ? [task.requests[`owner_${seat + 1}`]] : []),
    ...arm.brief(seat),
    ...(layerBrief ? [layerBrief] : []),
    finishing(task),
  ].join('\n\n');
}

export const restartPrompt = (news) => `Something is new since you stopped.

${news.join('\n\n')}

Check whether your work still holds and change it if you need to. Then finish as before.`;
