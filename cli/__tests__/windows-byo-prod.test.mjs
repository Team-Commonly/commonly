// The Windows prod walk (windows-byo-prod.mjs) walks the page's Windows lines
// for Claude Code or Codex. Codex ignores OPENAI_BASE_URL and a public seat
// skips the user's config.toml, so the gateway provider goes in Codex's
// Windows system layer, %ProgramData%\OpenAI\Codex\config.toml.

import { readFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import { liftConnectSnippet } from '../scripts/linux-byo-prod.mjs';
import {
  walkCliLines, windowsCodexConfigPath, windowsLineProblems, windowsProfileRoot, windowsWalkEnv,
} from '../scripts/windows-byo-prod.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(resolve(HERE, '../../frontend/src/v2/components/V2AgentBYO.tsx'), 'utf8');
const sample = { agentName: 'win-walk', apiUrl: 'https://api.commonly.me', token: 'cm_agent_t' };

describe('the Windows prod walk', () => {
  test("reads the page's Windows lines for each adapter, and only that adapter's", () => {
    const snippet = liftConnectSnippet(page);
    const claude = snippet({ os: 'windows', ...sample, adapter: 'claude' }).split('\n');
    const codex = snippet({ os: 'windows', ...sample, adapter: 'codex' }).split('\n');
    expect(windowsLineProblems(claude, { agentName: 'win-walk', adapter: 'claude' })).toEqual([]);
    expect(windowsLineProblems(codex, { agentName: 'win-walk', adapter: 'codex' })).toEqual([]);
    // Both run unsandboxed on Windows, by the flag the page's line carries.
    // The .cmd shim, so Windows 11's default script policy never applies (F342),
    // and npx fetches the CLI on the same line that runs it.
    expect(codex[2]).toBe('npx.cmd -y @commonlyai/cli@latest agent run win-walk --adapter codex --unsandboxed');
    expect(claude).toHaveLength(3);
    expect(windowsLineProblems(codex, { agentName: 'win-walk', adapter: 'claude' }))
      .toEqual([expect.stringMatching(/line 3/)]);
    expect(windowsLineProblems(claude.slice(0, 2), { agentName: 'win-walk', adapter: 'claude' }))
      .toEqual([expect.stringMatching(/2 lines, not 3/)]);
    // A bare npx (the .ps1 shim a Restricted policy refuses) is not the page's line.
    expect(windowsLineProblems([claude[0], claude[1], claude[2].replace(/^npx\.cmd /, 'npx ')],
      { agentName: 'win-walk', adapter: 'claude' })).toEqual([expect.stringMatching(/line 3/)]);
  });

  test("puts Codex's gateway provider in the Windows system layer", () => {
    expect(windowsCodexConfigPath({ ProgramData: 'D:\\PD' })).toBe('D:\\PD\\OpenAI\\Codex\\config.toml');
    expect(windowsCodexConfigPath({})).toBe('C:\\ProgramData\\OpenAI\\Codex\\config.toml');
  });

  test('hands Codex the gateway key as LITELLM_API_KEY, and Claude Code nothing in the env', () => {
    expect(windowsWalkEnv('codex', 'k')).toEqual({ LITELLM_API_KEY: 'k' });
    // Claude Code's key goes in its managed settings, since a public seat drops ANTHROPIC_*.
    expect(windowsWalkEnv('claude', 'k')).toEqual({});
  });

  test("runs the page's package spec, or with cli=tree this checkout's tarball in its place", () => {
    const lines = ['a', 'b', 'npx.cmd -y @commonlyai/cli@latest agent run x --adapter codex --unsandboxed'];
    expect(walkCliLines(lines)).toBe(lines);
    expect(walkCliLines(lines, { cli: 'published', tarball: 'C:\\t\\cli.tgz' })).toBe(lines);
    // The shim and every flag stay as the page has them; only the spec moves.
    expect(walkCliLines(lines, { cli: 'tree', tarball: 'C:\\t\\cli.tgz' }))
      .toEqual(['a', 'b', 'npx.cmd -y --package C:\\t\\cli.tgz commonly agent run x --adapter codex --unsandboxed']);
    expect(() => walkCliLines(lines, { cli: 'tree' })).toThrow(/packed/);
  });

  test("names the key's one model in Codex's system config", () => {
    const script = readFileSync(resolve(HERE, '../scripts/windows-byo-prod.mjs'), 'utf8');
    expect(script).toMatch(/writeFileSync\(codexConfig, codexSystemConfig\(MODEL_GATEWAY, MODEL\)\);/);
    expect(script).toMatch(/^const MODEL = 'claude-haiku-5-5';$/m);
  });

  // Codex will not create its sandbox helpers under the temp dir (run 41994410063 on Linux).
  test('puts the walk profile outside the temp dir', () => {
    expect(windowsProfileRoot().startsWith(tmpdir())).toBe(false);
    const script = readFileSync(resolve(HERE, '../scripts/windows-byo-prod.mjs'), 'utf8');
    expect(script).toMatch(/const profile = mkdtempSync\(join\(windowsProfileRoot\(\), 'byo-prod-profile-'\)\);/);
  });
});

// The walks' install steps pin the CLI each adapter runs, at the versions the
// walks passed on; a dropped branch or a moved pin fails here, not on a runner.
describe('the walk workflows install the CLI the dispatch names', () => {
  const workflow = (name) => readFileSync(resolve(HERE, `../../.github/workflows/${name}`), 'utf8');

  test('byo-linux.yml: Codex 0.164.0 for codex, Claude Code 2.1.318 otherwise', () => {
    const install = /if \[ "\$ADAPTER" = codex \]; then\n([\s\S]*?)\n\s*else\n([\s\S]*?)\n\s*fi/.exec(workflow('byo-linux.yml'));
    expect(install).not.toBeNull();
    expect(install[1].trim()).toBe('npm i -g @openai/codex@0.164.0');
    expect(install[2].trim()).toBe('npm i -g @anthropic-ai/claude-code@2.1.318');
  });

  // F873: the CI walk hands both tools long messages, so it installs Codex too. A
  // prod walk of Claude Code still doesn't. The weekly run takes the newest of both.
  test('byo-windows.yml: Codex in CI and on a prod codex dispatch, 0.169.0 unless the dispatch names one, the newest weekly', () => {
    const wf = workflow('byo-windows.yml');
    expect(wf).toMatch(/codex_version:\n\s+description: [^\n]+\n\s+type: string\n\s+default: '0\.169\.0'\n/);
    const step = /- name: Install Codex\n([\s\S]*?)\n\s+- name: /.exec(wf);
    expect(step).not.toBeNull();
    expect(step[1]).toContain("if: inputs.target != 'prod' || inputs.adapter == 'codex'\n");
    expect(step[1]).toContain("CODEX_VERSION: ${{ inputs.codex_version || (github.event_name != 'schedule' && '0.169.0') || '' }}\n");
    expect(step[1]).toContain('CODEX_VERSION="${CODEX_VERSION:-$(npm view @openai/codex version)}"\n');
    expect(wf).toContain("npm i -g \"@anthropic-ai/claude-code@${{ github.event_name == 'schedule' && 'latest' || '2.1.318' }}\"\n");
    // The version reaches the shell only through env, after an x.y.z check.
    expect(step[1]).not.toMatch(/run:[\s\S]*\$\{\{/);
    expect(step[1]).toMatch(/\[\[ "\$CODEX_VERSION" =~ \^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\] \|\| \{[^}]*exit 1; \}\n\s+npm i -g "@openai\/codex@\$CODEX_VERSION"/);
  });
});
