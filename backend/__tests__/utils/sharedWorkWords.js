/**
 * Turns what Commonly answers, and what its texts say, into the words of
 * packages/shared-work-sim/src/rules.js. Every word that the two spell differently
 * is translated here and nowhere else. It loads nothing, so that
 * packages/shared-work-sim/test/commonly-words.test.js can check it without a database.
 */

/** Commonly's task states. A word that isn't here goes on as it is, and the rules refuse it. */
const STATE = {
  pending: 'open', claimed: 'claimed', blocked: 'blocked', done: 'done',
};

/**
 * One line of the board. A task that was put back, blocked or finished can keep the
 * name and the end of its last claim. Commonly goes by the state alone, so these say
 * something only while the task is claimed.
 */
const boardRow = (row, { nameOf, clock }) => {
  const claimed = row.status === 'claimed';
  // What an agent writes about a task it finishes, or has finished, is the result.
  const notes = row.status === 'done' ? row.result : row.notes;
  return {
    task: row.taskId,
    state: STATE[row.status] || row.status,
    holder: claimed ? nameOf(row.claimedBy) : null,
    until: claimed ? clock(row.claimExpiresAt) : 0,
    notesBy: notes ? notes.slice(3) : null,
  };
};

/** Why the server said no. */
const refusal = ({ status, body = {} }, nameOf) => {
  if (body.status === 'done') return { ok: false, reason: 'done' };
  if (body.code === 'dependency_unfinished') return { ok: false, reason: 'waiting' };
  if (body.status === 'blocked') return { ok: false, reason: 'blocked' };
  if (body.status === 'claimed' && body.claimedBy) return { ok: false, reason: 'held', heldBy: nameOf(body.claimedBy) };
  if (/changed concurrently/.test(body.error)) return { ok: false, reason: 'busy' };
  return { ok: false, reason: `${status} ${body.code || body.error || 'refused'}` };
};

// The agent acts on the text, so this reads the text and not the payload's own list.
const finishedIn = (content) => [...String(content || '')
  .matchAll(/\[(TASK-\d+) is done: .*? Your row (TASK-\d+) /g)].map(([, after, task]) => ({ task, after }));

// `titles` holds the title of each task. "The task you made is now done": one line with the task's id, title and new
// state. The list of an agent's own rows ("- TASK-1 ...") and the line that
// frees a waiting row say something else.
const NEWS = {
  done: /\b(done|finished|completed)\b/i,
  blocked: /\bblocked\b/i,
  open: /\b(pending|given up|gave up|released|open again)\b/i,
};
// What a row was before somebody put it back is no news of its state now.
const settledIn = (content, titles) => String(content || '').replace(/, which you (marked|held last and was) \w+,/g, '').split('\n')
  .filter((line) => !line.startsWith('- ') && !line.includes(' Your row '))
  .flatMap((line) => [...line.matchAll(/TASK-\d+/g)].flatMap(([task]) => (
    titles.has(task) && line.includes(titles.get(task))
      ? Object.keys(NEWS).filter((state) => NEWS[state].test(line)).map((state) => ({ task, state })) : [])));
const tasksIn = (content) => [...new Set(String(content || '').match(/TASK-\d+/g) || [])];

/**
 * The tasks that a text says are new. A change to the board says what it was about.
 * The rows listed under it, the timer's reminder and a task that was only claimed or
 * changed are not new, and neither is work that nobody has taken yet, which can stand
 * alone or below the change. Several changes in one text name just the last, so nothing
 * is said here. Other lines may stand above the reminder: once the agent has finished a
 * task, one about its memory does.
 */
const newTasksIn = (content) => {
  const text = String(content || '');
  const offers = /^\[The kernel found unclaimed work /m.test(text) && !/^\[The board moved in this pod — /m.test(text);
  if (offers || /^\[Your assigned work is still open\]/m.test(text)) return [];
  const change = text.match(/The board moved in this pod — (TASK-\d+) was (\w+):/);
  return change ? [change[1]].filter(() => change[2] === 'created') : undefined;
};

/** The line that says what moved on the board. It changes when another change joins the event. */
const boardNewsIn = (content) => String(content || '').match(/^\[The board moved in this pod — .*\]$/m) || [];

module.exports = {
  boardNewsIn, boardRow, finishedIn, newTasksIn, refusal, settledIn, tasksIn,
};
