// Plays the person who owns the work. In every arm a question is answered after
// the same fixed wait, with the run's clock going, and with the same words.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const REPLY = 'Use your judgment and follow the request.';
export const REPLY_AFTER_MS = 5 * 60_000;

// Answers the questions in one mailbox that have waited long enough, and
// returns them.
export function answerMailbox(mailbox, afterMs, now = Date.now()) {
  if (!existsSync(mailbox)) return [];
  const answered = [];
  for (const file of readdirSync(mailbox).filter((f) => /^question-.+\.json$/.test(f)).sort()) {
    const { id, question, asked_at: askedAt } = JSON.parse(readFileSync(join(mailbox, file), 'utf8'));
    const answerFile = join(mailbox, `answer-${id}.json`);
    if (existsSync(answerFile) || now - Date.parse(askedAt) < afterMs) continue;
    writeFileSync(join(mailbox, `.draft-answer-${id}`), JSON.stringify({ answer: REPLY }));
    renameSync(join(mailbox, `.draft-answer-${id}`), answerFile);
    answered.push({ question, asked_at: askedAt, answered_at: new Date(now).toISOString() });
  }
  return answered;
}

// Keeps answering until stop() is called. Questions land in `asked` in order.
export function watchMailboxes(mailboxes, afterMs = REPLY_AFTER_MS, everyMs = 1000) {
  const asked = [];
  const sweep = () => {
    for (const [agent, mailbox] of Object.entries(mailboxes)) {
      for (const entry of answerMailbox(mailbox, afterMs)) asked.push({ agent, ...entry });
    }
  };
  const timer = setInterval(sweep, everyMs);
  return { asked, stop: () => { clearInterval(timer); return asked; } };
}
