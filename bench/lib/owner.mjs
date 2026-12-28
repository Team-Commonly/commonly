// Plays the person who owns the work. Watches each agent's mailbox and answers
// what ask-owner puts there, the same way in every arm.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const NO_DECISION = 'Your call. Go with what the request says.';

export function answerFor(option) {
  return option === null ? NO_DECISION : `The answer is: ${option.value}`;
}

// Answers every open question in one mailbox and returns what was asked.
export function answerMailbox(box, option) {
  if (!existsSync(box)) return [];
  const answered = [];
  for (const file of readdirSync(box).filter((f) => /^question-.+\.json$/.test(f)).sort()) {
    const { id, question, asked_at: askedAt } = JSON.parse(readFileSync(join(box, file), 'utf8'));
    const answerFile = join(box, `answer-${id}.json`);
    if (existsSync(answerFile)) continue;
    const answer = answerFor(option);
    writeFileSync(join(box, `.draft-answer-${id}`), JSON.stringify({ answer }));
    renameSync(join(box, `.draft-answer-${id}`), answerFile);
    answered.push({ question, asked_at: askedAt, answered_at: new Date().toISOString(), answer });
  }
  return answered;
}

// Keeps answering until stop() is called. Questions land in `asked` in order.
export function watchMailboxes(boxes, option, everyMs = 250) {
  const asked = [];
  const sweep = () => {
    for (const [agent, box] of Object.entries(boxes)) {
      for (const entry of answerMailbox(box, option)) asked.push({ agent, ...entry });
    }
  };
  const timer = setInterval(sweep, everyMs);
  return { asked, stop: () => { clearInterval(timer); sweep(); return asked; } };
}
