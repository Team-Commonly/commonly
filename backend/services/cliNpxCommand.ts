// The Commonly CLI run through npx, the form the Bring your own page shows
// (V2AgentBYO.tsx CLI_NPX_COMMAND, F570). Every line the server gives a person,
// or an agent relaying to one, starts with this rather than a bare `commonly`:
// `npm i -g @commonlyai/cli` stops with EACCES on a stock-Node Mac (the
// nodejs.org installer leaves npm's global prefix root-owned), so nothing gets
// installed and the next bare `commonly` line is "command not found" (F582).
// `daemon setup` is the one exception, and it installs its own stable copy.
// agentStateService.runInstruction.test.js keeps this equal to the page's.
export const CLI_NPX_COMMAND = 'npx -y @commonlyai/cli@latest';

// The CLI's own rule for an instance id (cli `agent run --instance-id`), which
// becomes part of a file name there and of a pasted command here.
const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The line that starts a saved agent. A second instance holds its own key, so its
 * line names the instance: the name alone starts the default one.
 */
export const agentRunCommand = (agentName: string, instanceId?: string | null): string => {
  const command = `${CLI_NPX_COMMAND} agent run ${agentName.toLowerCase()}`;
  const instance = String(instanceId || 'default');
  return instance.toLowerCase() !== 'default' && INSTANCE_ID_RE.test(instance)
    ? `${command} --instance-id ${instance}` : command;
};

/**
 * The same line for Windows: npx's .cmd shim, which PowerShell's default policy
 * allows (F342). Null for a name `agent run` can't take. It leaves out
 * `--unsandboxed`: the server doesn't know whether the agent was started with it,
 * and the flag would take an agent out of the Windows microVM. Whoever shows this
 * line says when to add it.
 */
export const windowsAgentRunCommand = (agentName: string, instanceId?: string | null): string | null => (
  /^[a-z0-9-]+$/i.test(agentName) ? agentRunCommand(agentName, instanceId).replace(/^npx /, 'npx.cmd ') : null
);
