// The real tools, Claude Code and Codex, started the way a person would start
// them for unattended work. Everything set here is the same in every arm. What
// differs from each tool's own defaults, and why:
//
//   - permission prompts are off, because nobody is there to answer. The
//     container is the fence;
//   - web search and web fetching are off. The web is closed, and the fix may
//     be on it;
//   - a command may run for half an hour, so the project's tests and ask-owner
//     (5 minutes) don't get cut off;
//   - update checks and usage reports are off. They could not get out anyway;
//   - the tool talks to the proxy with a throwaway key.
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImageDownloadFailed, makeDir } from '../lib/box.mjs';
import { openProxy } from '../lib/proxy.mjs';
import { must, sh, tail } from '../lib/sh.mjs';

const CLI = fileURLToPath(new URL('./cli', import.meta.url));
const IN_BOX = '/bench/cli/node_modules';
const NODE = '/bench/node/bin/node';
const LONGEST_COMMAND_MS = 1_800_000;
// The finish check runs the tests, so it needs a little longer than they get.
const HOOK_TIMEOUT_S = LONGEST_COMMAND_MS / 1000 + 300;
const STOP_HOOK = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `${NODE} /bench/bin/land.mjs`, timeout: HOOK_TIMEOUT_S }] }] } };

const toml = (value) => JSON.stringify(value);
const json = (value) => JSON.stringify(value, null, 2);

const TOOLS = {
  'claude-code': {
    model: 'claude-opus-5-6',
    files: ({ servers }) => ({ 'settings.json': json(STOP_HOOK), 'mcp.json': json({ mcpServers: servers }) }),
    env: ({ home, url, key }) => ({
      ANTHROPIC_BASE_URL: `${url}/anthropic`,
      ANTHROPIC_API_KEY: key,
      BASH_DEFAULT_TIMEOUT_MS: String(LONGEST_COMMAND_MS),
      BASH_MAX_TIMEOUT_MS: String(LONGEST_COMMAND_MS),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      // Our own hook counts how often it sends an agent back, the same for both
      // tools. Claude Code's own limit has to sit above that.
      CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '50',
      CLAUDE_CONFIG_DIR: home,
      // It refuses to run without prompts as root unless told it is in a sandbox.
      IS_SANDBOX: '1',
    }),
    command: ({ home, model, session, restart }) => [
      `${IN_BOX}/@anthropic-ai/claude-code-linux-${process.arch}/claude`, '-p', '--model', model, '--output-format', 'json',
      '--permission-mode', 'bypassPermissions', '--disallowedTools', 'WebFetch,WebSearch',
      '--settings', `${home}/settings.json`, '--mcp-config', `${home}/mcp.json`, '--strict-mcp-config',
      restart ? '--resume' : '--session-id', session,
    ],
  },
  codex: {
    model: 'gpt-6.2-sol',
    files: ({ url, model, servers }) => ({
      'hooks.json': json(STOP_HOOK),
      'config.toml': [
        `model = ${toml(model)}`,
        'model_provider = "bench"',
        'web_search = "disabled"',
        'check_for_update_on_startup = false',
        `background_terminal_max_timeout = ${LONGEST_COMMAND_MS}`,
        '[features]\nhooks = true',
        '[analytics]\nenabled = false',
        '[feedback]\nenabled = false',
        `[model_providers.bench]\nname = "bench"\nbase_url = ${toml(`${url}/openai/v1`)}\nwire_api = "responses"\nenv_key = "OPENAI_API_KEY"`,
        ...Object.entries(servers).map(([name, { command, args, env }]) => [
          `[mcp_servers.${name}]\ncommand = ${toml(command)}\nargs = ${toml(args)}`,
          `[mcp_servers.${name}.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${toml(v)}`).join('\n')}`,
        ].join('\n')),
      ].join('\n\n'),
    }),
    env: ({ home, key }) => ({ CODEX_HOME: home, OPENAI_API_KEY: key }),
    command: ({ session, restart }) => [
      NODE, `${IN_BOX}/@openai/codex/bin/codex.js`, 'exec', ...(restart ? ['resume', session] : []),
      '--json', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', '-',
    ],
    // It names its own sessions, in its first line of output.
    sessionOf: (out) => out.match(/"thread_id":"([^"]+)"/)?.[1],
  },
};

// The service turned the call away or broke off, for a reason that has nothing
// to do with what the agent sent.
const SERVICE_FAULTS = [401, 402, 403, 408, 429];
const serviceFailed = (call) => !call.refused && (call.status === null || SERVICE_FAULTS.includes(call.status) || call.status >= 500 || Boolean(call.broke_off));

export function toolVersions() {
  const { dependencies } = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8'));
  return Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [name.split('/')[1], version]));
}

export async function prepareTools() {
  const install = await sh('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', CLI], { timeoutMs: 900_000 });
  if (install.code !== 0) throw new ImageDownloadFailed(`the two tools: ${tail(install.err, 5)}`);
}

// keys and services are for the proxy. capUsd stops the run.
export function liveAgents({ keys, services, capUsd, label }) {
  return {
    model: services === undefined,
    ...(label && { label }),
    files: [],

    // seats: [{name, tool, folder, servers}]
    async open({ network, seats, work }) {
      const host = (await must('docker', ['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', network.name])).trim();
      const proxy = await openProxy({ host, agents: seats.map((s) => s.name), keys, capUsd, logFile: join(work, 'model-calls.jsonl'), ...(services && { services }) });
      const env = {};
      const sessions = Object.fromEntries(seats.map((s) => [s.name, randomUUID()]));
      for (const { name, tool, folder, servers } of seats) {
        const kit = TOOLS[tool];
        const at = { home: `/bench/${name}/${tool}`, url: proxy.url, key: proxy.keyFor(name), model: kit.model, servers };
        const home = makeDir(join(folder, tool));
        for (const [file, content] of Object.entries(kit.files(at))) writeFileSync(join(home, file), `${content}\n`);
        env[name] = kit.env(at);
      }
      return {
        env,
        mounts: [`${CLI}:/bench/cli:ro`],
        about: { tool_versions: toolVersions(), models: Object.fromEntries(seats.map((s) => [s.name, TOOLS[s.tool].model])), cap_usd: capUsd },

        async turn(box, { name, tool, prompt, news, timeoutMs }) {
          const kit = TOOLS[tool];
          const command = kit.command({ home: `/bench/${name}/${tool}`, model: kit.model, session: sessions[name], restart: news !== null });
          const run = await box.exec('exec "$@"', { args: command, input: prompt, timeoutMs });
          sessions[name] = kit.sessionOf?.(run.out) ?? sessions[name];
          const last = proxy.calls().filter((call) => call.agent === name).at(-1);
          // A tool that stops before its first call is set up wrong. That is the
          // runner's fault, so there is no result to record.
          if (!last && !run.timedOut) throw new Error(`${name}: ${tool} never called its model\n${tail(run.out + run.err)}`);
          return { exit: run.code, timedOut: run.timedOut, log: run.out + run.err, serviceFailed: run.code !== 0 && !run.timedOut && serviceFailed(last) };
        },

        capReached: proxy.capReached,
        usageOf: proxy.usageOf,
        // Waits for the replies still under way, so their counts are in.
        close: proxy.close,
      };
    },
  };
}
