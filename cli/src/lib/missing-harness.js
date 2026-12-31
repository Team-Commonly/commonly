// F457: what a quick-try run says when the harness it needs isn't on PATH, and
// the report it leaves first. The run exits before it ever checks in, so
// without the report the connect page waits for it forever.

import { NPM } from './cli-hint.js';

// Only harnesses whose install command we have run ourselves get one here.
const INSTALL = {
  claude: { label: 'Claude Code', command: `${NPM} i -g @anthropic-ai/claude-code`, signIn: 'claude' },
  codex: { label: 'Codex', command: `${NPM} i -g @openai/codex`, signIn: 'codex' },
};

/** The tool's own name, as people know it. */
export const toolLabel = (name) => INSTALL[name]?.label || name;

/** The code of a turn whose tool is in a folder an agent can change (tool-path.js). */
export const TOOL_FOLDER_CODE = 'tool_in_agent_folder';

/** One sentence on how to get the named harness, ending with "run this line again". */
export const missingHarnessHint = (name) => {
  const known = INSTALL[name];
  if (!known) return `Install ${name}, then run this line again.`;
  return `Install ${known.label} (${known.command}), sign in once by running ${known.signIn}, then run this line again.`;
};

/**
 * The note setup and register end on when none of `names` is installed here, or
 * null when one is. Without it, setup says all is well and the first agent added
 * to this computer can't run. `detect(name)` resolves truthy when installed.
 */
export const noHarnessNote = async ({ detect, names }) => {
  for (const name of names) {
    try { if (await detect(name)) return null; } catch { /* not installed */ }
  }
  return 'Note: no coding agent was found on this computer, so an agent you add can\'t run here yet. '
    + `Install Claude Code (${INSTALL.claude.command}) or Codex (${INSTALL.codex.command}), and sign in once by running ${INSTALL.claude.signIn} or ${INSTALL.codex.signIn}.`;
};

/** The install command, which also updates an installed harness; null when we have none. */
export const harnessUpdateCommand = (name) => INSTALL[name]?.command || null;

/**
 * Tell the instance what this run looked for (a harness id, or null for none
 * of the ones it probes). Best effort: an older instance without the route, or
 * a failed call, must not hide the message the person needs in the terminal.
 */
export const reportMissingHarness = async (client, harness) => {
  try {
    await client?.post?.('/api/agents/runtime/harness-missing', { harness });
  } catch {
    // The terminal message below is the answer either way.
  }
};
