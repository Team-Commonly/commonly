// The Concord arm's layer: Concord's open version, pinned in concord/package.json,
// with what its setup gives each tool by default: its MCP server, its
// instructions, and the hooks that put a message from the other agent into a
// session that is still working. Its edit gate is left out, because its setup
// leaves that out unless asked. Its reporting and its cloud stay off.
//
// It keeps its state in a file inside the repository, so it needs the two
// agents on one disk.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { must } from '../lib/sh.mjs';

export const HERE = fileURLToPath(new URL('./concord', import.meta.url));
const PACKAGE = 'node_modules/@concord-ai/concord-mcp';
const PACKAGE_IN_BOX = `/bench/concord/${PACKAGE}`;
const IN_BOX = `${PACKAGE_IN_BOX}/dist`;
const OFF = { CONCORD_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' };

export async function build() {
  // Its setup writes to the home folder of whoever runs it.
  if (!process.env.CI) throw new Error('Concord is only ever installed on a clean CI machine');
  await must('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefix', HERE], { timeoutMs: 600_000 });
}

export function version() {
  const { version: number, integrity } = JSON.parse(readFileSync(join(HERE, 'package-lock.json'), 'utf8')).packages[PACKAGE];
  return { version: number, integrity };
}

// The prompts and replies the agents sent each other, in the order they were
// first seen, so a line keeps its place as more come in.
export function talkOf() {
  const known = new Map();
  return (messages) => {
    for (const m of messages) if (!known.has(m.messageId)) known.set(m.messageId, { at: m.createdAt, from: m.senderAgentId, text: m.content });
    return [...known.values()];
  };
}

// Its own setup would do this in the home folder. Here each agent has a folder
// for its tool's settings instead. home is that folder as the runner sees it.
async function configure(tool, home) {
  if (tool === 'claude-code') {
    mkdirSync(join(home, 'skills'));
    symlinkSync(`${PACKAGE_IN_BOX}/plugin/concord-relay`, join(home, 'skills', 'concord-relay'));
    return;
  }
  const { upsertCodexHooks } = await import(join(HERE, PACKAGE, 'dist/install/codex-config.js'));
  const file = join(home, 'config.toml');
  writeFileSync(file, upsertCodexHooks(readFileSync(file, 'utf8')));
}

export async function setUp({ id, seats, requests }) {
  // Agents reach each other through sockets in this folder of /tmp.
  const sockets = `${id}-concord`;
  const { CONCORD_INSTRUCTIONS } = await import(join(HERE, PACKAGE, 'dist/install/instructions.js'));
  const talk = talkOf();
  const layer = { servers: {}, brief: {}, script: {}, env: {} };
  for (const [i, { name, tool }] of seats.entries()) {
    const env = { ...OFF, CONCORD_AGENT_ID: name, CONCORD_AGENT_KIND: tool, CONCORD_REPO_ROOT: '/app' };
    layer.env[name] = env;
    layer.servers[name] = { concord: { command: '/bench/node/bin/node', args: [`${IN_BOX}/index.js`], env } };
    layer.brief[name] = `You and the other agent also share Concord, through the concord tools. You are ${name} there, and the other agent is ${seats[1 - i].name}.\n\n${CONCORD_INSTRUCTIONS}`;
    layer.script[name] = {
      before: [
        { server: 'concord', tool: 'start_work', args: { task_id: `${name}-part`, title: requests?.[`owner_${i + 1}`] ?? `The part of ${name}`, kind: tool } },
        { server: 'concord', tool: 'inspect_work', args: {} },
      ],
      after: [
        // Concord refuses a message to an agent that hasn't started yet.
        { server: 'concord', tool: 'update_work', args: { operation: 'prompt', to_agent_id: seats[1 - i].name, content: 'My part is committed.', idempotency_key: `${name}-committed` }, tries: 30 },
      ],
    };
  }
  return {
    ...layer,
    name: 'Concord',
    version: version(),
    configure,
    mounts: [`${HERE}:/bench/concord:ro`, `${sockets}:/tmp/concord-relay-0`],
    // Concord's hooks and its instructions call it by this name.
    commands: { concord: `${IN_BOX}/cli/index.js`, 'concord-mcp': `${IN_BOX}/index.js` },
    // Both checkouts belong to one repository, so one of them sets it up.
    begin: (box) => box.mustExec('concord setup --no-adapters --no-global --no-auto-adapters', { timeoutMs: 120_000 }),
    messages: async (box) => talk(JSON.parse(await box.mustExec('concord messages --json --limit 100000', { timeoutMs: 60_000 }))),
    close: () => must('docker', ['volume', 'rm', '-f', sockets]),
  };
}
