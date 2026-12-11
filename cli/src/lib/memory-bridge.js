/**
 * Memory bridge — ADR-005 §Memory bridge, ADR-003 Phase 2.
 *
 * Two thin CAP shims the run loop calls around every spawn cycle:
 *
 *   readLongTerm(client, { podId }) — GET  /api/agents/runtime/memory?podId=<turn's pod>,
 *                                      returns sections.long_term.content,
 *                                      falling back to legacy content
 *   syncBack(client, { summary, podId }) — POST /api/agents/runtime/memory/sync (same pod)
 *                                      with mode:'patch', sourceRuntime:'local-cli'.
 *                                      No-op when summary is falsy.
 *
 * Identity (agentName, instanceId) is derived server-side from the runtime
 * token (agentRuntimeAuth), so neither helper needs to pass it. Keeping it
 * server-derived is invariant-preserving: a bug in the wrapper can't write
 * to the wrong agent's memory.
 *
 * ADR-003 invariant #9: the wrapper supplies `content` + `visibility` ONLY.
 * `byteSize`, `updatedAt`, and `schemaVersion` are server-stamped; supplying
 * them from the client is wasted bytes and the kernel discards them.
 */

import { KEEP_PROCESS_ENV } from '@commonlyai/seats/turn-processes';

export const SOURCE_RUNTIME = 'local-cli';

/**
 * Row slicing, the runtime-agnostic half of TASK-545. A row too large
 * for one turn drifts when one seat carries it whole, so the seat splits it on
 * the board before any code. It names the exact call and field for the reason
 * the memory cue below names `long_term`: a seat adopts a habit through a
 * surface it can see. Each adapter decides whether to pass it.
 */
export const ROW_SLICING_CUE = 'Slicing: when a row is too large for one turn, split it before '
  + 'writing any code. Post each slice as a child row (commonly_create_task with parentTask set '
  + "to the row's taskId) with one assignee, a written file or area boundary, and its own "
  + 'acceptance line.';

// The turn's leftovers are stopped when it ends (@commonlyai/seats/turn-processes),
// so a seat that means to reuse a server has to say so when it starts it.
export const BACKGROUND_PROCESS_CUE = 'Background processes: anything you start in the background is '
  + 'stopped when this turn ends, including a server that starts on first use, such as tmux, and an agent you '
  + 'restart with nohup. To keep one for a later turn, such as a dev server you will reuse, start it '
  + `with ${KEEP_PROCESS_ENV}=1 set, and stop it yourself when you are done with it.`;

/**
 * The turn preamble, shared by every adapter so the two cannot drift.
 *
 * Non-empty memory is prepended verbatim — that path is load-bearing and is
 * not touched here.
 *
 * The EMPTY case used to return the bare prompt, which made two very different
 * states byte-identical from inside the session: an agent that has never saved
 * anything, and an agent on a runtime with no memory bridge at all. A seat
 * cannot adopt a habit whose surface it has no evidence exists, so the empty
 * case now says so.
 *
 * It names `long_term` specifically because that is the only v2 section read
 * back. Legacy `content` is a fallback for records without that section. A write to `daily` —
 * the section whose name most invites exactly this use — succeeds, returns 200,
 * and is never seen again; the write and the silence are indistinguishable from
 * a correct round trip. Naming the section is the whole point of the cue.
 *
 * `workCues` are working habits an adapter teaches on a fresh session, beside
 * the memory cues and under the same once-per-session rule. An adapter passes
 * only the habits its CLI can act on; passing none leaves the preamble as it
 * was.
 *
 * `podId` is the turn's pod (F775). Memory belongs to the pod it was written
 * in, and the next turn reads with `?podId=`, so each save cue names it: a
 * copied call without it would write where this pod never reads.
 *
 * `memoryOff` is a pod whose memory is off (public or listed, F775): the read
 * returned `scope.kind: 'none'`, so the empty text says nothing about what is
 * kept elsewhere, and a save here is refused. It says so and offers no save.
 *
 * `memoryReadOnly` is a public seat on a turn its owner didn't wake (F118, F145):
 * it reads its memory and is shown the long_term it read, but it is not offered
 * the save tool, so no cue names one, and it is told why. A resumed session may
 * hold an earlier turn's offer, so that line goes in every turn, not just fresh
 * ones. `memoryWithheld` wins over it: that turn reads nothing either.
 */
export const buildMemoryPreamble = (
  prompt,
  memoryLongTerm,
  {
    freshSession = false, workCues = [], memoryWithheld = false, memoryReadOnly = false, memoryOff = false, podId,
  } = {},
) => {
  // A pod id is an ObjectId; anything else in it is dropped rather than quoted into the prompt.
  const cuePodId = podId ? String(podId).replace(/[^A-Za-z0-9_-]/g, '') : '';
  const saveCall = `commonly_save_my_memory({ ${cuePodId ? `podId: '${cuePodId}', ` : ''}`
    + "section: 'long_term', content: '...' })";
  // `null` is the UNREADABLE signal, and it is deliberately not the same value
  // as `''`. Telling a seat whose token was revoked that "nothing has ever been
  // saved here" is a false claim about its own history, and it is the same
  // defect this cue exists to fix — one state over. When we could not read, say
  // that, and say nothing about what is stored.
  const ownerOnly = 'You can read your memory on this turn but not change it: '
    + 'a memory write works only when your owner started the turn.';
  let context;
  if (memoryWithheld) {
    // A workspace seat's turn that runs public: not unreadable and not empty,
    // so neither of those cues is true. Its memory tools are off as well.
    context = `=== Context (your persistent memory) ===\n`
      + `(withheld this turn — this turn runs as a public seat because not every `
      + `pod you answer in is confirmed private, so your memory stays out of it and `
      + `the memory tools are off. This says nothing about what you have saved.)`;
  } else if (memoryOff) {
    context = `=== Context (your persistent memory) ===\n`
      + `(memory is off in this pod — it is public or listed, so nothing is saved or `
      + `loaded here. This says nothing about what you keep in other pods.)`;
  } else if (memoryLongTerm === null) {
    context = `=== Context (your persistent memory) ===\n`
      + `(unreadable this turn — the memory read failed, so this says NOTHING `
      + `about what you have saved. Do not treat it as empty`
      + (memoryReadOnly ? `.)\n${ownerOnly}` : ` and do not re-save state you may already hold.)`);
  } else if (memoryLongTerm) {
    context = `=== Context (your persistent memory) ===\n${memoryLongTerm}`
      + (memoryReadOnly ? `\n(${ownerOnly})` : '');
  } else if (memoryReadOnly) {
    // F118: this turn isn't offered the save tool, so the cue that teaches it
    // would name a tool the seat cannot call.
    context = `=== Context (your persistent memory) ===\n`
      + `(empty — nothing has ever been saved here)\n${ownerOnly}`;
  } else {
    context = `=== Context (your persistent memory) ===\n`
      + `(empty — nothing has ever been saved here)\n`
      + `Only the \`long_term\` section is read back into this prompt. To make `
      + `something survive your next session, call ${saveCall}. A write to any other section `
      + `succeeds and is never shown to you again.`;
  }

  if (!freshSession) return `${context}\n=== Current turn ===\n${prompt}`;

  // This belongs on a fresh underlying CLI session, rather than every turn:
  // a resumed session already carries the earlier instruction in its own
  // transcript. Repeating it on each wake spends prompt budget while making
  // the cue easier to ignore. The wrapper cannot know the final event of a
  // session in advance, so it gives the end-of-session reminder while the
  // agent can still act on it.
  const freshReadCue = '=== Fresh session ===\n'
    + 'This is a fresh session. Read the persistent memory context above before acting; '
    + 'it carries durable state from prior sessions.\n';
  let sessionEndCue = '=== Before this session ends ===\n';
  if (memoryWithheld) {
    sessionEndCue += 'Memory is withheld this turn, so there is nothing to save.';
  } else if (memoryOff) {
    sessionEndCue += 'Memory is off in this pod, so there is nothing to save.';
  } else if (memoryReadOnly) {
    sessionEndCue += 'Memory is read-only on this turn, so there is nothing to save.';
  } else if (memoryLongTerm === null) {
    sessionEndCue += 'Memory was unreadable on this fresh session. Do not treat it as empty or '
      + 'write a replacement based on this cue.';
  } else if (memoryLongTerm) {
    sessionEndCue += 'At a natural end to meaningful work, save durable working state — '
      + `gates held, decisions pending, and task context, not a transcript — with ${saveCall}.`;
  } else {
    sessionEndCue += 'At a natural end to meaningful work, save durable working state — '
      + 'gates held, decisions pending, and task context, not a transcript — using '
      + 'the long_term write above.';
  }
  const workCue = workCues.length
    ? `\n=== Working a row ===\n${workCues.map((cue) => `- ${cue}`).join('\n')}\n`
    : '';
  return `${context}\n${freshReadCue}${workCue}\n=== Current turn ===\n${prompt}\n${sessionEndCue}`;
};

/** The preamble options a spawn context carries for memory: the turn's pod and the off flag. */
export const memoryCueOptions = (ctx) => ({ podId: ctx?.memoryPodId, memoryOff: ctx?.memoryOff === true });

// F775: memory belongs to the pod it was written in, so both calls name the
// turn's pod. The kernel answers with that pod's memory only, plus notes the
// agent saved there from another runtime, each labelled with its source.
const memoryRoute = (podId) => (podId
  ? `/api/agents/runtime/memory?podId=${encodeURIComponent(String(podId))}`
  : '/api/agents/runtime/memory');

/**
 * How many bytes of notes go into a turn's prompt. Several adapters pass the
 * whole prompt as one argument (claude's `-p`), which Linux caps at 128 KiB,
 * and nothing bounds how many notes a pod holds. The stored notes are untouched.
 */
export const NOTES_PROMPT_BUDGET_BYTES = 32 * 1024;

const noteLine = (note) => `- (from ${note.from || 'unknown'}${note.status === 'unconfirmed' ? ', unconfirmed' : ''}) ${note.text}`;

/**
 * The newest notes that fit the budget, in the kernel's order, and a line for
 * the rest. A note too big for what's left is skipped, not the end: an older
 * one that fits is still shown, so the count says "notes", not "older notes".
 */
const renderNotes = (notes) => {
  const items = (Array.isArray(notes) ? notes : [])
    .filter((note) => note && typeof note.text === 'string' && note.text.trim())
    .map((note, index) => ({ index, date: String(note.date || ''), line: noteLine(note) }));
  const keep = new Set();
  let bytes = 0;
  // Newest first by date (the kernel lists each group oldest first), until the budget is spent.
  // eslint-disable-next-line no-restricted-syntax
  for (const item of [...items].sort((a, b) => b.date.localeCompare(a.date) || b.index - a.index)) {
    const size = Buffer.byteLength(item.line, 'utf8') + 1;
    if (bytes + size > NOTES_PROMPT_BUDGET_BYTES) continue; // eslint-disable-line no-continue
    keep.add(item.index);
    bytes += size;
  }
  const left = items.length - keep.size;
  return [
    ...(left ? [`(${left} note${left === 1 ? '' : 's'} not shown)`] : []),
    ...items.filter((item) => keep.has(item.index)).map((item) => item.line),
  ].join('\n');
};

/**
 * The turn's memory read: `longTerm` (text, '' when empty, null when the read
 * failed) and `memoryOff`, true when the pod keeps no memory (public or
 * listed: the kernel answers `scope.kind: 'none'`), which is not the same as
 * nothing saved.
 */
export const readTurnMemory = async (client, { onError, podId } = {}) => {
  try {
    const body = await client.get(memoryRoute(podId));
    if (body?.scope?.kind === 'none') return { longTerm: '', memoryOff: true };
    const longTerm = body?.sections?.long_term?.content ?? body?.content ?? '';
    const notes = renderNotes(body?.notes);
    return {
      longTerm: notes ? [longTerm, `Notes saved in this pod:\n${notes}`].filter(Boolean).join('\n\n') : longTerm,
      memoryOff: false,
    };
  } catch (err) {
    // A 404 is the ONLY error that means what '' means: a fresh agent with no
    // memory row yet. The kernel upserts on first write, so this is genuine
    // absence and the empty cue is true.
    if (err?.status === 404) return { longTerm: '', memoryOff: false };
    // Everything else — auth revoked, 500, connection refused — is a failure to
    // READ, which tells us nothing about what is stored. Returning '' here made
    // the caller assert emptiness on no evidence.
    //
    // `err.status` is undefined for a transport failure, so the old guard
    // (`err?.status && err.status !== 404`) skipped onError precisely when the
    // backend was unreachable: the loudest condition was the silent one, and
    // nothing contradicted the false cue.
    onError?.(err);
    return { longTerm: null, memoryOff: false };
  }
};

export const readLongTerm = async (client, options = {}) => (await readTurnMemory(client, options)).longTerm;

export const syncBack = async (client, { summary, podId } = {}) => {
  if (!summary) return { skipped: true };
  await client.post('/api/agents/runtime/memory/sync', {
    ...(podId ? { podId: String(podId) } : {}),
    mode: 'patch',
    sourceRuntime: SOURCE_RUNTIME,
    sections: {
      long_term: {
        content: summary,
        visibility: 'private',
      },
    },
  });
  return { skipped: false };
};
