/**
 * attach.test.mjs — ADR-005 Phase 1a
 *
 * Covers the pure attach core + the token-file persistence helpers.
 * - performAttach:   detect → publish → install → mint runtime token
 * - saveAgentToken / loadAgentToken:  ~/.commonly/tokens/<name>.json round trip
 *
 * We stub `homedir` so all token writes land in a throwaway temp dir, and pass
 * a hand-rolled `client` with jest.fn() for get/post — no HTTP.
 */

import { jest } from '@jest/globals';
import os from 'os';
import path from 'path';
import fs from 'fs';

const tokensTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-attach-test-'));

await jest.unstable_mockModule('os', () => {
  const actual = os;
  return {
    ...actual,
    default: { ...actual, homedir: () => tokensTmpDir },
    homedir: () => tokensTmpDir,
  };
});

const {
  performAttach,
  clearUnsandboxedMark,
  setWakeOnMessage,
  updateAgentConfiguration,
  saveAgentToken,
  loadAgentToken,
  buildDefaultEnvironment,
  adoptEnvToken,
  bootstrapAgentRecordFromEnv,
  parseAllowGrants,
  checkRunAllowRequest,
  NO_AGENT_CLI_CODE,
  savedSeatLacksDefaultSandbox,
  BOOTSTRAP_ADAPTER_DETECT_ORDER,
  runtimeAdapterForInstallation,
  adapterRequiresServerBinding,
  serverAdapterBindingRefusal,
  checkAttachedAdapterBinding,
  printAttachRunGuidance,
  resolveAttachSandbox,
  assertSandboxDeclaredForPublicPod,
} = await import('../src/commands/agent.js');
const {
  ADAPTERS_WITH_DEFAULT_SANDBOX, ADAPTERS_WITH_GRANT_BROKER, ADAPTERS_WITH_SANDBOX_ENFORCEMENT, commonlyMcpServer, seatBaseline,
} = await import('../src/lib/default-environment.js');
const { windowsSandboxMessage } = await import('../src/lib/sandbox/host-check.js');

describe('resolveAttachSandbox — the sandbox an attach runs under (TASK-113)', () => {
  test('a legacy internal trust resolves a confining mode here, on both hosts', () => {
    // Named for what this returns — a DECLARATION — not for confinement itself:
    // the adapters re-derive from the environment and confine either way. What
    // was wrong is that this gate's verdict contradicted theirs.
    expect(resolveAttachSandbox({
      environment: { sandbox: { trust: 'internal' } }, adapterName: 'claude', platform: 'darwin',
    })).toEqual({ mode: 'workspace', trust: 'public' });
    expect(resolveAttachSandbox({
      environment: { sandbox: { trust: 'internal' } }, adapterName: 'claude', platform: 'linux',
    })).toEqual({ mode: 'bwrap', trust: 'public' });
  });

  test('a legacy internal trust beside mode none is refused, not silently run', () => {
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { mode: 'none', trust: 'internal' } },
    })).toThrow(/refusing to attach unsandboxed/);
  });

  test("a legacy internal record beside mode 'workspace' attaches, it does not throw ", () => {
    // The raw compare failed CLOSED here: `sandboxTrust !== 'public'` was true,
    // so attach refused a record both adapters confine — the adapter suites pin
    // that on this exact shape (adapters.claude.environment.test.mjs:444 spawns
    // sandbox-exec; adapters.codex.test.mjs:257 asserts no bypass flag).
    for (const adapterName of ['claude', 'codex']) {
      expect(resolveAttachSandbox({
        environment: { sandbox: { mode: 'workspace', trust: 'internal' } },
        adapterName,
        platform: 'darwin',
      })).toEqual({ mode: 'workspace', trust: 'public' });
    }
  });

  test('that same record is still refused on an adapter that cannot honour it', () => {
    // The support check moved into the derivation must not become a no-op.
    // (pi was the witness here until it gained Seatbelt in F113b.)
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { mode: 'workspace', trust: 'internal' } }, adapterName: 'stub',
    })).toThrow(/stub adapter can't enforce sandbox\.mode=workspace\. On macOS, these adapters can: claude, codex, goose, opencode, pi, qwen\./);
  });

  test('a public seat on an adapter that cannot enforce it is not told to set public trust (F112)', () => {
    let message = '';
    try {
      resolveAttachSandbox({ environment: { sandbox: { mode: 'read-only', trust: 'public' } }, adapterName: 'stub' });
    } catch (err) {
      ({ message } = err);
    }
    expect(message).toContain("The stub adapter can't enforce sandbox.mode=read-only");
    expect(message).not.toMatch(/needs sandbox\.trust/);
  });

  test('a public Goose seat attaches under the sandbox its adapter enforces (F113)', () => {
    // Goose confines public turns with Seatbelt or bwrap (adapters/goose.js),
    // but this gate read ADAPTERS_WITH_DEFAULT_SANDBOX, the set that receives
    // the daemon's default block. Goose is left out of that set only because a
    // default cannot supply its provider and model, so the 11-04 walk's public
    // Goose seat was refused here before its adapter ever ran.
    const environment = { provider: { name: 'litellm' }, model: 'm', sandbox: { trust: 'public' } };
    expect(resolveAttachSandbox({ environment, adapterName: 'goose', platform: 'darwin' }))
      .toEqual({ mode: 'workspace', trust: 'public' });
    expect(resolveAttachSandbox({ environment, adapterName: 'goose', platform: 'linux' }))
      .toEqual({ mode: 'bwrap', trust: 'public' });
    // Enforcement is still required: a Goose mode with no confined trust stays
    // refused.
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { mode: 'workspace' } }, adapterName: 'goose',
    })).toThrow(/needs sandbox\.trust=public/);
  });

  test('a public pi seat attaches under the Seatbelt sandbox its adapter now enforces (F113b)', () => {
    // pi runs a public turn as sandbox-exec around pi itself (adapters/pi.js),
    // so the gate admits it the way it admits Goose: on an explicit public
    // declaration, not as a derived default.
    expect(resolveAttachSandbox({
      environment: { model: 'm', sandbox: { trust: 'public' } }, adapterName: 'pi', platform: 'darwin',
    })).toEqual({ mode: 'workspace', trust: 'public' });
    expect(resolveAttachSandbox({
      environment: { model: 'm', sandbox: { trust: 'public', mode: 'read-only' } }, adapterName: 'pi', platform: 'darwin',
    })).toEqual({ mode: 'read-only', trust: 'public' });
    // A mode with no confined trust is still refused for pi.
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { mode: 'workspace' } }, adapterName: 'pi', platform: 'darwin',
    })).toThrow(/needs sandbox\.trust=public/);
  });

  test('the enforcement set is the default-sandbox set plus Goose and pi; pi is never a derived default', () => {
    expect([...ADAPTERS_WITH_SANDBOX_ENFORCEMENT].sort())
      .toEqual([...ADAPTERS_WITH_DEFAULT_SANDBOX, 'goose', 'pi'].sort());
    expect(ADAPTERS_WITH_SANDBOX_ENFORCEMENT.has('pi')).toBe(true);
    expect(ADAPTERS_WITH_DEFAULT_SANDBOX.has('pi')).toBe(false);
  });

  test('an explicit mode is taken as declared, and a public one is guarded', () => {
    const workspace = resolveAttachSandbox({
      environment: { sandbox: { mode: 'read-only', trust: 'internal' } },
      adapterName: 'claude',
      platform: 'darwin',
    });
    expect(workspace).toEqual({ mode: 'read-only', trust: 'public' });
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { mode: 'none', trust: 'public' } },
    })).toThrow(/refusing to attach unsandboxed/);
  });

  test('an absent or unrecognised trust is left alone and is not refused', () => {
    // The regression witness: this gate must keep allowing a seat that never
    // asked to be confined, or every private agent stops attaching.
    expect(resolveAttachSandbox({ environment: { model: 'gpt-5.4' } }))
      .toEqual({ mode: 'none', trust: undefined });
    expect(resolveAttachSandbox({
      environment: { sandbox: { mode: 'none', trust: 'private' } },
    })).toEqual({ mode: 'none', trust: 'private' });
  });
});

const { default: dsh, TESTED_DSH_VERSIONS } = await import('../src/lib/adapters/dsh.js');

describe("resolveAttachSandbox — dsh's confined shape", () => {
  const confined = { sandbox: { mode: 'workspace', network: { policy: 'restricted' } } };

  test('attach dsh admits the one shape the dsh adapter enforces, with no trust', () => {
    // Before this, the trust-keyed gate refused mode:'workspace' without public
    // trust, while dsh throws on public or workspace trust: no env passed both.
    expect(resolveAttachSandbox({ environment: confined, adapterName: 'dsh', adapter: dsh }))
      .toEqual({ mode: 'workspace', trust: undefined });
  });

  test('dsh still refuses every other sandbox shape at attach', () => {
    for (const sandbox of [
      { mode: 'workspace' },
      { mode: 'workspace', network: { policy: 'open' } },
      { mode: 'workspace', network: { policy: 'restricted' }, extra: 1 },
      { mode: 'read-only', network: { policy: 'restricted' } },
      { mode: 'workspace', network: { policy: 'restricted' }, trust: 'workspace' },
      { trust: 'public', mode: 'bwrap' },
      { trust: 'public', network: { policy: 'restricted' } },
    ]) {
      expect(() => resolveAttachSandbox({ environment: { sandbox }, adapterName: 'dsh', adapter: dsh }))
        .toThrow(/dsh adapter/);
    }
  });

  test('a public-trust dsh seat attaches, bare or with the confined shape spelled out (F115)', () => {
    expect(resolveAttachSandbox({ environment: { sandbox: { trust: 'public' } }, adapterName: 'dsh', adapter: dsh }))
      .toEqual({ mode: 'workspace', trust: 'public' });
    expect(resolveAttachSandbox({ environment: { sandbox: { ...confined.sandbox, trust: 'public' } }, adapterName: 'dsh', adapter: dsh }))
      .toEqual({ mode: 'workspace', trust: 'public' });
  });

  test('the same env is still refused for adapters without their own confined shape', () => {
    for (const adapterName of ['claude', 'codex', 'opencode', 'qwen', 'pi']) {
      expect(() => resolveAttachSandbox({ environment: confined, adapterName, adapter: { name: adapterName } }))
        .toThrow(/needs sandbox\.trust=public\. Add it, or remove sandbox\.mode to run without a sandbox\./);
    }
  });

  test('without the adapter object, dsh is still refused', () => {
    expect(() => resolveAttachSandbox({ environment: confined, adapterName: 'dsh' }))
      .toThrow(/needs sandbox\.trust=public/);
  });
});

describe('setWakeOnMessage', () => {
  const record = {
    agentName: 'juno', podId: 'pod-9', instanceId: 'default', runtimeToken: 'cm_agent_j',
  };

  test('PATCHes the installation config through the registry route', async () => {
    const client = { patch: jest.fn(async () => ({ success: true })) };
    const result = await setWakeOnMessage({ client, record, enabled: true });
    expect(client.patch).toHaveBeenCalledWith(
      '/api/registry/pods/pod-9/agents/juno',
      { instanceId: 'default', config: { wakeOnMessage: { enabled: true } } },
    );
    expect(result).toEqual({
      agentName: 'juno', podId: 'pod-9', instanceId: 'default', enabled: true,
    });
  });

  test('off sends enabled:false (not a delete) so the read side sees an explicit value', async () => {
    const client = { patch: jest.fn(async () => ({ success: true })) };
    await setWakeOnMessage({ client, record, enabled: false });
    expect(client.patch.mock.calls[0][1].config.wakeOnMessage).toEqual({ enabled: false });
  });

  test('refuses a token record without a pod', async () => {
    const client = { patch: jest.fn() };
    await expect(setWakeOnMessage({ client, record: { agentName: 'x' }, enabled: true }))
      .rejects.toThrow(/podId/);
    expect(client.patch).not.toHaveBeenCalled();
  });
});

describe('clearUnsandboxedMark', () => {
  const record = {
    agentName: 'juno', podId: 'pod-9', instanceId: 'work one', runtimeToken: 'cm_agent_j',
  };

  test('DELETEs the mark for this instance and reports what the machine still says', async () => {
    const client = { del: jest.fn(async () => ({ cleared: true, machineUnconfined: true })) };
    const result = await clearUnsandboxedMark({ client, record });
    expect(client.del).toHaveBeenCalledWith(
      '/api/registry/pods/pod-9/agents/juno/host-unconfined?instanceId=work%20one',
    );
    expect(result).toEqual({ agentName: 'juno', machineUnconfined: true });
  });

  test('a record with no instance clears the default one', async () => {
    const client = { del: jest.fn(async () => ({ cleared: true, machineUnconfined: false })) };
    const result = await clearUnsandboxedMark({ client, record: { agentName: 'juno', podId: 'pod-9' } });
    expect(client.del.mock.calls[0][0]).toMatch(/\?instanceId=default$/);
    expect(result.machineUnconfined).toBe(false);
  });

  test('refuses a token record without a pod', async () => {
    const client = { del: jest.fn() };
    await expect(clearUnsandboxedMark({ client, record: { agentName: 'x' } })).rejects.toThrow(/podId/);
    expect(client.del).not.toHaveBeenCalled();
  });
});

describe('updateAgentConfiguration', () => {
  const record = {
    agentName: 'juno', podId: 'pod-9', instanceId: 'writer', runtimeToken: 'cm_agent_j',
  };

  test('page key edits only model controls and preserves the local environment', async () => {
    const client = { get: jest.fn(), patch: jest.fn(async () => ({ podId: 'owned-pod' })) };
    const environment = { workspace: { path: './own' }, sandbox: { trust: 'public', mode: 'workspace' }, model: 'old' };
    const result = await updateAgentConfiguration({ client, record: { ...record, environment }, runtimeKey: true, model: 'new', effort: 'high' });
    expect(client.get).not.toHaveBeenCalled();
    expect(client.patch).toHaveBeenCalledWith('/api/agents/runtime/configuration', {
      agentName: 'juno', instanceId: 'writer', model: 'new', effort: 'high',
    });
    expect(result.environment).toEqual({ ...environment, model: 'new', effort: 'high' });
    expect(result.podId).toBe('owned-pod');
  });

  test.each([{ adapter: 'claude' }, { envPath: '/tmp/env.json' }])('page key cannot edit broader runtime declarations: %j', async (options) => {
    const client = { patch: jest.fn() };
    await expect(updateAgentConfiguration({ client, record, runtimeKey: true, model: 'new', ...options })).rejects.toThrow('owner login');
    expect(client.patch).not.toHaveBeenCalled();
  });

  test('reuses the registry PATCH route for runtime controls and full env specs', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const environment = {
      version: 1,
      workspace: { path: './workspace' },
      sandbox: { mode: 'workspace', trust: 'internal' },
      mcp: [{ name: 'commonly', command: ['npx', 'commonly-mcp'] }],
      effort: 'xhigh',
      model: 'gpt-5.4',
    };
    await expect(updateAgentConfiguration({
      client,
      record,
      model: 'gpt-5.4',
      effort: 'xhigh',
      envPath: '/tmp/runtime.json',
      parseEnv: jest.fn(async () => environment),
    })).resolves.toEqual({
      agentName: 'juno', podId: 'pod-9', instanceId: 'writer', changed: ['runtime', 'environment'],
      environment,
    });
    expect(client.patch).toHaveBeenCalledWith(
      '/api/registry/pods/pod-9/agents/juno',
      {
        instanceId: 'writer',
        config: {
          runtime: { model: 'gpt-5.4', effort: 'xhigh' },
          environment,
        },
      },
    );
  });

  test('keeps the complete provider block local while PATCHing environment fields', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const environment = {
      model: 'gpt-5.4',
      provider: {
        id: 'litellm',
        baseURL: 'https://llm.example.test/v1',
        keyFile: '/Users/kai/.config/commonly/llm-key',
      },
    };
    const result = await updateAgentConfiguration({
      client,
      record: { ...record, adapter: 'opencode' },
      envPath: '/tmp/provider-env.json',
      parseEnv: jest.fn(async () => environment),
    });
    // The provider stays local; the kernel server is added, as at attach.
    expect(client.patch.mock.calls[0][1].config.environment).toEqual({ model: 'gpt-5.4', mcp: [commonlyMcpServer()] });
    expect(result.environment).toEqual({ ...environment, mcp: [commonlyMcpServer()] });
  });

  // A replacement spec keeps the Commonly kernel server, as attach does: a
  // foreground `agent run` applies no daemon baseline, so a spec without it
  // ran the seat with no commonly_* tools at all.
  test('agent config --env keeps the commonly MCP server; a declared one is left as written', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const bare = { model: 'gemini-3.6-flash' };
    const added = await updateAgentConfiguration({
      client, record: { ...record, adapter: 'opencode' }, envPath: '/tmp/env.json', parseEnv: jest.fn(async () => bare),
    });
    expect(added.environment.mcp).toEqual([commonlyMcpServer()]);
    const pinned = { model: 'm', mcp: [{ name: 'commonly', transport: 'stdio', command: ['node', '/opt/mcp.js'] }] };
    const kept = await updateAgentConfiguration({
      client, record: { ...record, adapter: 'opencode' }, envPath: '/tmp/env.json', parseEnv: jest.fn(async () => pinned),
    });
    expect(kept.environment.mcp).toEqual(pinned.mcp);
  });

  test('refuses provider configuration when the local token record is not OpenCode-bound', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn() };
    await expect(updateAgentConfiguration({
      client,
      record,
      envPath: '/tmp/provider-env.json',
      parseEnv: jest.fn(async () => ({
        model: 'gpt-5.4',
        provider: {
          id: 'litellm', baseURL: 'https://llm.example.test/v1', keyFile: '/tmp/provider-key',
        },
      })),
    })).rejects.toThrow(/requires a provider-capable adapter/);
    expect(client.patch).not.toHaveBeenCalled();
  });

  test('agent config writes the adapter binding explicitly', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const adapterRegistry = {
      listAdapterNames: () => ['opencode'],
      getAdapter: () => ({ detect: async () => ({ path: '/bin/opencode', version: '1.18.35' }) }),
    };
    await updateAgentConfiguration({ client, record, adapter: 'opencode', adapterRegistry });
    expect(client.patch).toHaveBeenCalledWith(
      '/api/registry/pods/pod-9/agents/juno',
      { instanceId: 'writer', config: { runtime: { adapter: 'opencode' } } },
    );
  });

  test('rejects an empty edit and an incomplete token record before making a request', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn() };
    await expect(updateAgentConfiguration({ client, record })).rejects.toThrow(/at least one/);
    await expect(updateAgentConfiguration({ client, record, effort: 'turbo' }))
      .rejects.toThrow(/effort must be one of/);
    await expect(updateAgentConfiguration({ client, record: { podId: 'pod-9' }, model: 'opus' }))
      .rejects.toThrow(/agentName/);
    expect(client.patch).not.toHaveBeenCalled();
  });

  test('updates an existing declared environment when only model/effort flags change', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const localRecord = {
      ...record,
      environment: {
        workspace: { path: './workspace' },
        sandbox: { mode: 'workspace', trust: 'internal' },
        model: 'old-model',
        effort: 'medium',
      },
    };
    await updateAgentConfiguration({ client, record: localRecord, model: 'new-model', effort: 'high' });
    expect(client.patch.mock.calls[0][1].config.environment).toEqual({
      ...localRecord.environment, model: 'new-model', effort: 'high',
    });
  });

  test('materializes runtime edits into the declared environment when none exists', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const result = await updateAgentConfiguration({ client, record, model: 'new-model', effort: 'high' });
    expect(result.environment).toEqual({ model: 'new-model', effort: 'high' });
    expect(client.patch.mock.calls[0][1].config).toEqual({
      runtime: { model: 'new-model', effort: 'high' },
      environment: { model: 'new-model', effort: 'high' },
    });
  });

  test('validates and persists a detected adapter without leaking it into ADR-008 environment', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn(async () => ({ success: true })) };
    const adapter = { detect: jest.fn(async () => ({ path: '/usr/local/bin/claude' })) };
    const result = await updateAgentConfiguration({
      client,
      record,
      adapter: 'claude',
      adapterRegistry: {
        getAdapter: jest.fn((name) => (name === 'claude' ? adapter : null)),
        listAdapterNames: jest.fn(() => ['claude', 'codex']),
      },
    });

    expect(result).toEqual({
      agentName: 'juno', podId: 'pod-9', instanceId: 'writer', changed: ['runtime'], adapter: 'claude',
    });
    expect(adapter.detect).toHaveBeenCalledTimes(1);
    expect(client.patch).toHaveBeenCalledWith(
      '/api/registry/pods/pod-9/agents/juno',
      { instanceId: 'writer', config: { runtime: { adapter: 'claude' } } },
    );
  });

  test('rejects an unknown or unavailable adapter before PATCH', async () => {
    const client = { get: jest.fn(async () => ({ writablePodId: 'pod-9' })), patch: jest.fn() };
    const adapter = { detect: jest.fn(async () => null) };
    const adapterRegistry = {
      getAdapter: jest.fn((name) => (name === 'claude' ? adapter : null)),
      listAdapterNames: jest.fn(() => ['claude', 'codex']),
    };
    await expect(updateAgentConfiguration({ client, record, adapter: 'unknown', adapterRegistry }))
      .rejects.toThrow(/Unknown adapter/);
    await expect(updateAgentConfiguration({ client, record, adapter: 'claude', adapterRegistry }))
      .rejects.toThrow(/not found on PATH/);
    expect(client.patch).not.toHaveBeenCalled();
  });
  test('resolves a managed seat from the server source instead of its attention pod', async () => {
    const client = {
      get: jest.fn(async () => ({ runtimeManaged: true, runtimeSourcePodId: 'source-pod', writablePodId: 'other-pod' })),
      patch: jest.fn(async () => ({})),
    };
    const result = await updateAgentConfiguration({ client, record, model: 'new-model' });
    expect(client.get).toHaveBeenCalledWith('/api/registry/agents/juno/manage-settings?instanceId=writer');
    expect(client.patch.mock.calls[0][0]).toBe('/api/registry/pods/source-pod/agents/juno');
    expect(result.podId).toBe('source-pod');
  });

  test('a stale or absent local pod is not used when the server has a writable installation', async () => {
    const client = {
      get: jest.fn(async () => ({ writablePodId: 'real-pod' })),
      patch: jest.fn(async () => ({})),
    };
    await updateAgentConfiguration({ client, record: { ...record, podId: undefined }, model: 'new-model' });
    expect(client.patch.mock.calls[0][0]).toBe('/api/registry/pods/real-pod/agents/juno');
  });

  test.each([
    {},
    { writablePodId: null },
    { runtimeManaged: true, runtimeSourcePodId: null, writablePodId: 'other-pod' },
  ])('refuses a missing server target without PATCHing the token pod: %j', async (settings) => {
    const client = { get: jest.fn(async () => settings), patch: jest.fn() };
    await expect(updateAgentConfiguration({ client, record, model: 'new-model' }))
      .rejects.toThrow(/No writable runtime installation/);
    expect(client.patch).not.toHaveBeenCalled();
  });

  test('a failed installation lookup never falls back to the token pod', async () => {
    const client = { get: jest.fn(async () => { throw new Error('Forbidden'); }), patch: jest.fn() };
    await expect(updateAgentConfiguration({ client, record, model: 'new-model' })).rejects.toThrow('Forbidden');
    expect(client.patch).not.toHaveBeenCalled();
  });

});

const makeClient = ({ publishOk = true, runtimeToken = null } = {}) => {
  const post = jest.fn(async (route, body) => {
    if (route === '/api/registry/publish') {
      if (!publishOk) throw new Error('already published');
      return { ok: true };
    }
    if (route === '/api/registry/install') {
      return {
        installation: {
          agentName: body.agentName,
          instanceId: 'default',
          podId: body.podId,
        },
        ...(runtimeToken ? { runtimeToken } : {}),
      };
    }
    if (route.endsWith('/runtime-tokens')) {
      return { token: 'cm_agent_from_tokens_route' };
    }
    throw new Error(`unexpected POST to ${route}`);
  });
  // A seat with no sandbox attaches only to a pod confirmed private, so the
  // pod these attaches target says it is.
  const CONFIRMED_PRIVATE = { publicRead: false, communityListed: false, joinPolicy: 'invite-only' };
  return {
    post,
    get: jest.fn(async (route) => {
      if (route === '/api/registry/install/memory-handoff') return { installTimeMemoryHandoff: true };
      if (/^\/api\/pods\/[^/]+$/.test(route)) return CONFIRMED_PRIVATE;
      return undefined;
    }),
  };
};

describe('performAttach', () => {
  beforeEach(() => {
    fs.rmSync(path.join(tokensTmpDir, '.commonly'), { recursive: true, force: true });
  });

  test('dsh attach refuses an unconfigured seat before publishing', async () => {
    const client = makeClient();
    await expect(performAttach({
      client, adapterName: 'dsh', agentName: 'dsh-seat', podId: 'pod-private',
      adapterRegistry: {
        getAdapter: () => ({ name: 'dsh', detect: async () => ({ path: '/bin/dsh', version: '0.2.1-rc.2' }) }),
        listAdapterNames: () => ['dsh'],
      },
    })).rejects.toThrow(/requires an environment file/);
    expect(client.post).not.toHaveBeenCalled();
  });

  test('dsh attach requires confirmed private pod visibility', async () => {
    const client = { get: jest.fn(async () => ({ publicRead: true, communityListed: false })) };
    await expect(assertSandboxDeclaredForPublicPod({ client, podId: 'pod-public', adapterName: 'dsh' }))
      .rejects.toThrow(/publicly readable\. A dsh seat attaches to it only with "sandbox": \{ "trust": "public" \}/);
    client.get.mockRejectedValueOnce(new Error('visibility unavailable'));
    await expect(assertSandboxDeclaredForPublicPod({ client, podId: 'pod-unknown', adapterName: 'dsh' }))
      .rejects.toThrow(/confirmed private pod visibility/);
    client.get.mockResolvedValueOnce({});
    await expect(assertSandboxDeclaredForPublicPod({ client, podId: 'pod-unknown', adapterName: 'dsh' }))
      .rejects.toThrow(/confirmed private pod visibility/);
    // Confined dsh needs only a pod that is not public.
    const confined = { sandbox: { mode: 'workspace', network: { policy: 'restricted' } } };
    client.get.mockResolvedValueOnce({ publicRead: false, communityListed: false });
    await expect(assertSandboxDeclaredForPublicPod({
      client, podId: 'pod-private', adapterName: 'dsh', environment: confined,
    })).resolves.toBeUndefined();
  });

  test('a public-trust dsh seat attaches to a public pod without a visibility read (F115)', async () => {
    const client = { get: jest.fn(async () => ({ publicRead: true, communityListed: true })) };
    for (const sandbox of [{ trust: 'public' }, { trust: 'internal' }]) {
      await expect(assertSandboxDeclaredForPublicPod({
        client, podId: 'pod-public', adapterName: 'dsh', environment: { sandbox },
      })).resolves.toBeUndefined();
    }
  });

  test('an unconfined dsh runs as its owner, so it also needs the pod invite-only', async () => {
    const client = { get: jest.fn(async () => ({ name: 'Team', publicRead: false, communityListed: false, joinPolicy: 'open' })) };
    await expect(assertSandboxDeclaredForPublicPod({ client, podId: 'pod-team', adapterName: 'dsh' }))
      .rejects.toThrow(/"Team" is open to join/);
    client.get.mockResolvedValue({ publicRead: false, communityListed: false, joinPolicy: 'invite-only' });
    await expect(assertSandboxDeclaredForPublicPod({ client, podId: 'pod-team', adapterName: 'dsh' }))
      .resolves.toBeUndefined();
  });

  // performAttach must hand the adapter to resolveAttachSandbox, or the
  // confined dsh shape meets the trust-keyed refusal. dsh's real validator runs
  // (only detection is stubbed), and the Seatbelt probe is injected so both of
  // its outcomes are pinned on every host.
  const attachConfinedDsh = async (seatbelt, sandbox = { mode: 'workspace', network: { policy: 'restricted' } }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-dsh-attach-'));
    try {
      const keyFile = path.join(root, 'provider-key');
      const envPath = path.join(root, 'environment.json');
      fs.writeFileSync(keyFile, 'provider-key', { mode: 0o600 });
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        workspace: { path: path.join(root, 'workspace') },
        model: 'deepseek-chat',
        provider: { id: 'litellm', baseURL: 'https://llm.example.test/v1', keyFile },
        sandbox,
      }));
      const client = makeClient({ runtimeToken: 'cm_agent_dsh' });
      client.get = jest.fn(async () => ({ publicRead: false, communityListed: false }));
      const adapter = { ...dsh, detect: async () => ({ path: '/usr/local/bin/dsh', version: TESTED_DSH_VERSIONS[0] }) };
      const logs = [];
      const error = await performAttach({
        client, adapterName: 'dsh', agentName: 'dsh-seat', podId: 'pod-private', envPath,
        log: (line) => logs.push(line),
        seatbelt: () => seatbelt,
        adapterRegistry: { getAdapter: () => adapter, listAdapterNames: () => ['dsh'] },
      }).then(() => null, (e) => e);
      return { error, logs };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  test('attach --env admits confined dsh and logs its Seatbelt confinement', async () => {
    const { error, logs } = await attachConfinedDsh({ available: true });
    expect(error).toBeNull();
    expect(logs).toContain('sandbox: confined dsh workspace via macOS Seatbelt (restricted network)');
  });

  // F115 (CodeRabbit on #4021): a bare public dsh seat names no mode, and still
  // meets the Seatbelt check at attach, not first at its spawn.
  test('a bare public dsh seat is refused at attach where Seatbelt is missing', async () => {
    const { error } = await attachConfinedDsh({ available: false, error: 'sandbox-exec not found' }, { trust: 'public' });
    expect(error?.message).toBe('confined dsh sandbox.mode=workspace requires macOS Seatbelt: sandbox-exec not found.');
  });

  test('a bare public dsh seat attaches with Seatbelt and logs it', async () => {
    const { error, logs } = await attachConfinedDsh({ available: true }, { trust: 'public' });
    expect(error).toBeNull();
    expect(logs).toContain('sandbox: confined dsh workspace via macOS Seatbelt (restricted network)');
  });

  test('attach --env carries confined dsh to the Seatbelt check, not the trust refusal', async () => {
    const { error } = await attachConfinedDsh({ available: false, error: 'sandbox-exec not found' });
    expect(error.message).toBe('confined dsh sandbox.mode=workspace requires macOS Seatbelt: sandbox-exec not found.');
  });

  // On native Windows a confined --env names Windows and the user's own
  // opt-in, never macOS or bwrap advice. Attach still refuses there: only the
  // message changes.
  const attachConfined = async ({ adapterName, mode, platform, seatbelt, bwrap }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-win-attach-'));
    try {
      const envPath = path.join(root, 'environment.json');
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        workspace: { path: path.join(root, 'workspace') },
        sandbox: { trust: 'public', ...(mode ? { mode } : {}) },
      }));
      const client = makeClient();
      const error = await performAttach({
        client, adapterName, agentName: `${adapterName}-seat`, podId: 'pod-private', envPath,
        platform,
        seatbelt: () => seatbelt,
        bwrap: () => bwrap,
        adapterRegistry: {
          getAdapter: () => ({ name: adapterName, detect: async () => ({ path: `/bin/${adapterName}`, version: '1.0.0' }) }),
          listAdapterNames: () => [adapterName],
        },
      }).then(() => null, (e) => e);
      return { error, client };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const noSeatbelt = { available: false, error: 'sandbox-exec not found' };
  const noBwrap = { available: false, error: 'bwrap not found' };

  test('on win32, a confined Claude --env refuses with Windows and --unsandboxed, not Seatbelt or bwrap', async () => {
    for (const mode of ['workspace', 'read-only', 'bwrap']) {
      const { error, client } = await attachConfined({
        adapterName: 'claude', mode, platform: 'win32', seatbelt: noSeatbelt, bwrap: noBwrap,
      });
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain(`sandbox.mode=${mode}`);
      // This attach made no agent, so the run option is the Connect page's commands, which
      // set the two env vars and run with the flag (keeping the public trust and policy),
      // never "attach without --env", which drops the sandbox block (#3407 review B1).
      expect(error.message).toContain('use the commands on the Connect page');
      expect(error.message).toContain('COMMONLY_API_URL and COMMONLY_AGENT_TOKEN');
      expect(error.message).toContain('commonly agent run <name> --adapter claude --unsandboxed');
      // agent run prefers a saved record over the env vars, so the promise holds only for a
      // fresh agent: the message says to remove an older one first (#3407, CodeRabbit).
      expect(error.message).toContain('commonly agent detach <name> --force');
      expect(error.message).toContain('Run it here');
      expect(error.message).not.toMatch(/without --env|commonly agent run <name> --unsandboxed/);
      expect(error.message).not.toMatch(/macOS|Seatbelt|On Linux|requested but unavailable/);
      expect(client.post).not.toHaveBeenCalled();
    }
  });

  test('on win32, other adapters get the existing Windows text, with no --unsandboxed offer', async () => {
    for (const mode of ['workspace', 'bwrap']) {
      const { error } = await attachConfined({
        adapterName: 'opencode', mode, platform: 'win32', seatbelt: noSeatbelt, bwrap: noBwrap,
      });
      expect(error.message).toContain(windowsSandboxMessage('opencode'));
      expect(error.message).not.toContain('--unsandboxed');
      expect(error.message).not.toMatch(/macOS|Seatbelt|requested but unavailable/);
    }
  });

  // Opt-in microVM (COMMONLY_SANDBOX_MICROVM=1): a public seat with no declared
  // mode resolves to it on win32. Claude attaches only with WHP on; every other
  // adapter refuses before anything is published.
  const attachMicrovm = async ({
    adapterName, whp, mode, mcp,
  }) => {
    const before = process.env.COMMONLY_SANDBOX_MICROVM;
    process.env.COMMONLY_SANDBOX_MICROVM = '1';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-mv-attach-'));
    try {
      const envPath = path.join(root, 'environment.json');
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        workspace: { path: path.join(root, 'workspace') },
        sandbox: { trust: 'public', ...(mode ? { mode } : {}) },
        ...(mcp ? { mcp } : {}),
      }));
      const client = makeClient();
      const logs = [];
      const error = await performAttach({
        client, adapterName, agentName: `${adapterName}-mv`, podId: 'pod-private', envPath,
        platform: 'win32',
        log: (line) => logs.push(line),
        seatbelt: () => noSeatbelt,
        bwrap: () => noBwrap,
        whp: () => whp,
        adapterRegistry: {
          getAdapter: () => ({ name: adapterName, detect: async () => ({ path: `/bin/${adapterName}`, version: '1.0.0' }) }),
          listAdapterNames: () => [adapterName],
        },
      }).then(() => null, (e) => e);
      return { error, client, logs };
    } finally {
      if (before === undefined) delete process.env.COMMONLY_SANDBOX_MICROVM;
      else process.env.COMMONLY_SANDBOX_MICROVM = before;
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  test('on win32 with the microVM flag, a public Claude seat attaches when WHP is on', async () => {
    const { error, logs } = await attachMicrovm({ adapterName: 'claude', whp: { available: true } });
    expect(error).toBeNull();
    expect(logs).toContain('sandbox: microVM via microsandbox (network fenced to the model proxy and the MCP bridge)');
  });

  test('on win32 with the microVM flag, WHP off refuses with the command to turn it on', async () => {
    const { error, client } = await attachMicrovm({
      adapterName: 'claude', whp: { available: false, error: 'WinHvPlatform.dll is missing' },
    });
    expect(error.message).toContain('Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform');
    expect(client.post).not.toHaveBeenCalled();
  });

  test.each([undefined, 'workspace', 'read-only'])('on win32 with the microVM flag, a public Codex seat (mode %s) attaches when WHP is on', async (mode) => {
    const { error, logs } = await attachMicrovm({ adapterName: 'codex', whp: { available: true }, mode });
    expect(error).toBeNull();
    expect(logs).toContain('sandbox: microVM via microsandbox (network fenced to the model proxy and the MCP bridge)');
    expect(logs.join('\n')).not.toMatch(/Codex native permission profile/);
  });

  test('on win32 with the microVM flag, a public Codex seat declaring an HTTP MCP server refuses before publishing', async () => {
    const { error, client } = await attachMicrovm({
      adapterName: 'codex',
      whp: { available: true },
      mcp: [{ name: 'broker', transport: 'http', url: 'http://127.0.0.1:9/api/mcp/grants/g' }],
    });
    expect(error?.message).toMatch(/over stdio, and broker is a http server/);
    expect(client.post).not.toHaveBeenCalled();
  });

  test('on win32 with the microVM flag, a public Codex seat declaring a third-party stdio server refuses before publishing', async () => {
    const { error, client } = await attachMicrovm({
      adapterName: 'codex',
      whp: { available: true },
      mcp: [{ name: 'files', command: ['npx', '-y', '@modelcontextprotocol/server-filesystem', '/'] }],
    });
    expect(error?.message).toMatch(/only the Commonly MCP server, on this computer, and files is another server/);
    expect(client.post).not.toHaveBeenCalled();
  });

  test('on win32 with the microVM flag, the shipped Commonly MCP spec passes the declaration check', async () => {
    const { error } = await attachMicrovm({
      adapterName: 'codex',
      whp: { available: true },
      mcp: [{ name: 'commonly', command: ['npx', '-y', '@commonlyai/mcp'] }],
    });
    expect(error?.message || '').not.toMatch(/only the Commonly MCP server/);
  });

  test('on win32 with the microVM flag, a public Codex seat with WHP off refuses before publishing', async () => {
    const { error, client } = await attachMicrovm({
      adapterName: 'codex', whp: { available: false, error: 'WinHvPlatform.dll is missing' },
    });
    expect(error.message).toContain('Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform');
    expect(client.post).not.toHaveBeenCalled();
  });

  test.each(['opencode', 'qwen'])('on win32 with the microVM flag, %s refuses before publishing', async (adapterName) => {
    const { error, client } = await attachMicrovm({ adapterName, whp: { available: true } });
    expect(error.message).toMatch(/only the claude adapter/);
    expect(client.post).not.toHaveBeenCalled();
  });

  // CTO review of #3501: a Codex env file naming workspace or read-only took
  // the Codex-profile branch, which checked only the Codex version, and the
  // agent was published before `agent run` refused it.
  test.each([
    ['no mode', undefined],
    ['workspace', 'workspace'],
    ['read-only', 'read-only'],
  ])('on win32, a public Codex --env with %s refuses with the Codex line and WSL, before anything is published', async (_label, mode) => {
    const { error, client } = await attachConfined({
      adapterName: 'codex', mode, platform: 'win32', seatbelt: noSeatbelt, bwrap: noBwrap,
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("A public agent needs a sandbox, which Codex can't enforce on Windows without its elevated setup");
    expect(error.message).toContain('WSL 2');
    expect(error.message).not.toContain('--unsandboxed');
    expect(client.post).not.toHaveBeenCalled();
  });

  test('on darwin and linux, the Seatbelt and bwrap refusals keep their text', async () => {
    for (const platform of ['darwin', 'linux']) {
      const seat = await attachConfined({ adapterName: 'claude', mode: 'workspace', platform, seatbelt: noSeatbelt, bwrap: noBwrap });
      expect(seat.error.message).toBe('public Claude sandbox.mode=workspace requires macOS Seatbelt: sandbox-exec not found. On Linux use sandbox.mode=bwrap.');
      const jail = await attachConfined({ adapterName: 'claude', mode: 'bwrap', platform, seatbelt: noSeatbelt, bwrap: noBwrap });
      expect(jail.error.message).toBe('sandbox.mode=bwrap requested but unavailable: bwrap not found');
    }
  });

  test('attach --env gives provider-backed Qwen the same Commonly MCP baseline as the daemon', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-qwen-attach-'));
    try {
      const keyFile = path.join(root, 'provider-key');
      const envPath = path.join(root, 'environment.json');
      fs.writeFileSync(keyFile, 'provider-key', { mode: 0o600 });
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        workspace: { path: path.join(root, 'workspace') },
        model: 'gpt-5.4',
        provider: { id: 'litellm', baseURL: 'https://llm.example.test/v1', keyFile },
        mcp: [{ name: 'other', transport: 'http', url: 'https://other.example.test/mcp' }],
      }));
      const client = makeClient({ runtimeToken: 'cm_agent_qwen' });
      const result = await performAttach({
        client, adapterName: 'qwen', agentName: 'qwen-seat', podId: 'pod-qwen', envPath,
        adapterRegistry: {
          getAdapter: () => ({
            name: 'qwen', supportsProvider: true,
            detect: async () => ({ path: '/usr/local/bin/qwen', version: '0.25.1' }),
            validateEnvironment: async () => {},
          }),
          listAdapterNames: () => ['qwen'],
        },
      });
      const installed = client.post.mock.calls.find(([route]) => route === '/api/registry/install')[1];
      expect(result.environment.mcp.map(({ name }) => name)).toEqual(['other', 'commonly']);
      expect(result.environment.mcp[1].env.COMMONLY_AGENT_TOKEN).toBe('${COMMONLY_AGENT_TOKEN}');
      expect(installed.config.environment.mcp).toEqual(result.environment.mcp);
      expect(installed.config.environment).not.toHaveProperty('provider');
      expect(result.environment.mcp).toEqual(seatBaseline({ mcp: result.environment.mcp.slice(0, 1) }, 'qwen').mcp);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('detects the adapter, publishes, installs, and returns a runtime token', async () => {
    const client = makeClient({ runtimeToken: 'cm_agent_from_install' });
    const result = await performAttach({
      client,
      adapterName: 'stub',
      agentName: 'my-stub',
      podId: 'pod-1',
      displayName: 'My Stub',
    });

    expect(result.runtimeToken).toBe('cm_agent_from_install');
    expect(result.wrappedCli).toBe('stub');
    expect(result.installation.agentName).toBe('my-stub');
    expect(result.instanceId).toBe('default');
    expect(result.detected.path).toBe('(builtin)');

    // Post-refactor: runtimeType is per-adapter (e.g. 'stub', 'claude-code',
    // 'codex'); the legacy `wrappedCli` slot is folded into `runtimeType` and
    // 'host: byo' distinguishes a CLI-attached agent from a hosted one of the
    // same identity. The stub adapter declares runtimeType='stub'.
    expect(client.post).toHaveBeenCalledWith(
      '/api/registry/publish',
      expect.objectContaining({
        manifest: expect.objectContaining({
          name: 'my-stub',
          runtimeType: 'stub',
        }),
      }),
    );
    expect(client.post).toHaveBeenCalledWith(
      '/api/registry/install',
      expect.objectContaining({
        agentName: 'my-stub',
        podId: 'pod-1',
        config: expect.objectContaining({
          runtime: expect.objectContaining({
            runtimeType: 'stub',
            adapter: 'stub',
            host: 'byo',
          }),
        }),
      }),
    );
  });

  // F662: a wrapped Claude Code or Codex agent runs on its owner's account, so
  // attach says so before it connects. It never refuses.
  describe('the account line', () => {
    const attachAs = async (name, pod = null, environment = null) => {
      const client = makeClient({ runtimeToken: 'cm_agent_acct' });
      let envPath = null;
      if (environment) {
        envPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-acct-env-')), 'environment.json');
        fs.writeFileSync(envPath, JSON.stringify({ version: 1, ...environment }));
      }
      if (pod) {
        const baseGet = client.get;
        client.get = jest.fn(async (route) => (/^\/api\/pods\/[^/]+$/.test(route) ? pod : baseGet(route)));
      }
      const logs = [];
      await performAttach({
        client, adapterName: name, agentName: `${name}-seat`, podId: 'pod-acct', envPath,
        log: (line) => logs.push(line),
        seatbelt: () => ({ available: true }),
        bwrap: () => ({ available: true }),
        adapterRegistry: {
          // Like the real claude and codex adapters, it settles its credential at turn time.
          getAdapter: () => ({
            name, detect: async () => ({ path: `/bin/${name}`, version: '1' }), turnCredential: async () => 'login',
          }),
          listAdapterNames: () => [name],
        },
      });
      return logs;
    };

    test.each([['claude', 'Claude Code'], ['codex', 'Codex']])('%s attach prints the team line', async (name, tool) => {
      const logs = await attachAs(name);
      expect(logs).toContain(`On your own login, ${tool} answers only you. On an API key, anyone in this pod can start a turn on it, `
        + 'and in public or listed pods it still answers only you.');
    });

    test('a listed pod gets the open line', async () => {
      // A listed pod takes a seat that declares public trust.
      const logs = await attachAs('claude', {
        publicRead: false, communityListed: true, joinPolicy: 'invite-only',
      }, { sandbox: { trust: 'public' } });
      expect(logs).toContain('This pod is open to people outside your team, so this agent will answer only you here. '
        + 'Others can bring their own agent on their own login or key.');
    });

    test('other adapters print neither line', async () => {
      const logs = await attachAs('stub');
      expect(logs.join('\n')).not.toMatch(/login or API key|open to people outside your team/);
    });

    // F684, CodeRabbit on #4498: an adapter bound by this change prints its
    // line too, worded by its real declaration (the three-adapter guard printed
    // none for these).
    const attachReal = async (name, environment) => {
      const real = (await import(`../src/lib/adapters/${name}.js`)).default;
      const client = makeClient({ runtimeToken: 'cm_agent_acct' });
      const logs = [];
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-acct-attach-'));
      const envPath = environment ? path.join(root, 'environment.json') : null;
      if (environment) {
        const keyFile = path.join(root, 'provider-key');
        fs.writeFileSync(keyFile, 'k', { mode: 0o600 });
        fs.writeFileSync(envPath, JSON.stringify({ ...environment, provider: { ...environment.provider, keyFile } }));
      }
      await performAttach({
        client, adapterName: name, agentName: `${name}-seat`, podId: 'pod-acct', envPath,
        log: (line) => logs.push(line),
        seatbelt: () => ({ available: true }),
        bwrap: () => ({ available: true }),
        adapterRegistry: {
          getAdapter: () => ({ ...real, detect: async () => ({ path: `/bin/${name}`, version: '1' }) }),
          listAdapterNames: () => [name],
        },
      }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
      return logs;
    };

    test('a goose attach with a provider says it runs on an API key', async () => {
      const environment = { model: 'm', provider: { id: 'mine', baseURL: 'https://models.example/v1' } };
      expect(await attachReal('goose', environment)).toContain('This Goose agent runs on an API key, so anyone in this pod can start a '
        + 'turn on it; in public or listed pods it answers only you.');
    });

    test.each(['pi', 'goose'])('a %s attach with no provider anywhere publishes nothing and says what to set', async (name) => {
      const real = (await import(`../src/lib/adapters/${name}.js`)).default;
      const client = makeClient({ runtimeToken: 'cm_agent_acct' });
      const attach = performAttach({
        client, adapterName: name, agentName: `${name}-seat`, podId: 'pod-acct', log: () => {},
        adapterRegistry: {
          getAdapter: () => ({
            ...real,
            detect: async () => ({ path: `/bin/${name}`, version: '1' }),
            requireProvider: (args) => real.requireProvider({ ...args, _hasOwnProvider: async () => false }),
          }),
          listAdapterNames: () => [name],
        },
      });
      await expect(attach).rejects.toMatchObject({ code: 'seat_provider_missing' });
      await expect(attach).rejects.toThrow(/no model provider is set.*"baseURL"/);
      expect(client.post).not.toHaveBeenCalled();
    });

    test('an opencode attach with no provider block counts as a login, and says how to open it', async () => {
      const logs = await attachReal('opencode');
      expect(logs.join('\n')).toMatch(/^Commonly can't tell which login this OpenCode agent signs in with, so it counts as your own login and answers only you\. To run it on an API key, give it a provider block/m);
    });
  });

  test('attach sends the handoff in the install request and consumes its result', async () => {
    const client = makeClient({ runtimeToken: 'cm_agent_local' });
    const post = client.post;
    client.post = jest.fn(async (route, body) => {
      const result = await post(route, body);
      return route === '/api/registry/install' ? { ...result, memoryCopy: { copied: true } } : result;
    });
    const result = await performAttach({ client, adapterName: 'stub', agentName: 'local', podId: 'pod-1',
      memoryFrom: 'hosted', memoryInstance: 'source-1' });
    expect(result.runtimeToken).toBe('cm_agent_local');
    expect(client.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      resumeExisting: true, memoryFrom: { agentName: 'hosted', instanceId: 'source-1' },
    }));
    expect(client.get.mock.calls.some(([route]) => route.startsWith('/api/agent-memory'))).toBe(false);
  });

  test.each([undefined, {}, { installTimeMemoryHandoff: false }])('an older server refuses before publish or install: %j', async (capability) => {
    const client = makeClient();
    const answer = client.get.getMockImplementation();
    client.get.mockImplementation(async (route) => (route === '/api/registry/install/memory-handoff' ? capability : answer(route)));
    await expect(performAttach({ client, adapterName: 'stub', agentName: 'local', podId: 'pod-1', memoryFrom: 'hosted' }))
      .rejects.toThrow(/upgrade the server/);
    expect(client.post).not.toHaveBeenCalled();
  });

  test('a missing capability endpoint refuses before publish or install', async () => {
    const client = makeClient();
    const answer = client.get.getMockImplementation();
    client.get.mockImplementation(async (route) => {
      if (route === '/api/registry/install/memory-handoff') throw new Error('Not found');
      return answer(route);
    });
    await expect(performAttach({ client, adapterName: 'stub', agentName: 'local', podId: 'pod-1', memoryFrom: 'hosted' }))
      .rejects.toThrow('Not found');
    expect(client.post).not.toHaveBeenCalled();
  });

  test('a refused install-time copy preserves the saved token and never mints another', async () => {
    saveAgentToken('local', { agentName: 'local', runtimeToken: 'cm_agent_old' });
    const client = makeClient();
    const post = client.post;
    client.post = jest.fn(async (route, body) => {
      if (route === '/api/registry/install') throw new Error('Local agent already has different memory');
      return post(route, body);
    });
    await expect(performAttach({ client, adapterName: 'stub', agentName: 'local', podId: 'pod-1', memoryFrom: 'hosted' }))
      .rejects.toThrow(/different memory/);
    expect(loadAgentToken('local').runtimeToken).toBe('cm_agent_old');
    expect(client.post.mock.calls.some(([route]) => route.endsWith('/runtime-tokens'))).toBe(false);
  });

  // F167: the narrowing confirmation the install route asks for.
  test('--confirm-narrowing sends confirmNarrowing: true, and attach omits it by default', async () => {
    const plain = makeClient({ runtimeToken: 'cm_agent_x' });
    await performAttach({ client: plain, adapterName: 'stub', agentName: 'plain', podId: 'pod-1' });
    const plainBody = plain.post.mock.calls.find(([route]) => route === '/api/registry/install')[1];
    expect(plainBody).not.toHaveProperty('confirmNarrowing');

    const confirmed = makeClient({ runtimeToken: 'cm_agent_x' });
    await performAttach({
      client: confirmed, adapterName: 'stub', agentName: 'ok', podId: 'pod-1', confirmNarrowing: true,
    });
    expect(confirmed.post).toHaveBeenCalledWith('/api/registry/install', expect.objectContaining({
      confirmNarrowing: true,
    }));
  });

  test('a narrowing refusal tells the person the flag, not the API field', async () => {
    const client = makeClient();
    const post = client.post;
    client.post = jest.fn(async (route, body) => {
      if (route === '/api/registry/install') {
        throw Object.assign(new Error('x'), {
          status: 409,
          body: {
            code: 'outsider_grant_narrowing_confirm_required',
            message: 'It would stop writing in Ops. Send confirmNarrowing: true to install anyway.',
          },
        });
      }
      return post(route, body);
    });
    await expect(performAttach({ client, adapterName: 'stub', agentName: 'narrow', podId: 'pod-1' }))
      .rejects.toThrow('It would stop writing in Ops. Re-run with --confirm-narrowing to install anyway.');
  });

  test('omits config.wakeOnMessage by default (ADR-018 ambient wake is opt-in)', async () => {
    const client = makeClient({ runtimeToken: 'cm_agent_x' });
    await performAttach({
      client, adapterName: 'stub', agentName: 'quiet', podId: 'pod-1',
    });
    const installBody = client.post.mock.calls.find(([route]) => route === '/api/registry/install')[1];
    expect(installBody.config).not.toHaveProperty('wakeOnMessage');
  });

  test('--wake-on-message sets config.wakeOnMessage.enabled on install', async () => {
    const client = makeClient({ runtimeToken: 'cm_agent_x' });
    await performAttach({
      client, adapterName: 'stub', agentName: 'ambient', podId: 'pod-1', wakeOnMessage: true,
    });
    expect(client.post).toHaveBeenCalledWith(
      '/api/registry/install',
      expect.objectContaining({
        config: expect.objectContaining({ wakeOnMessage: { enabled: true } }),
      }),
    );
  });

  test('keeps the provider block in the local attach result, not the install request', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-provider-attach-'));
    try {
      const workspace = path.join(root, 'workspace');
      const keyFile = path.join(root, 'provider-key');
      const envPath = path.join(root, 'environment.json');
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(keyFile, 'provider-key', { mode: 0o600 });
      fs.chmodSync(keyFile, 0o600);
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        workspace: { path: workspace },
        model: 'gpt-5.4',
        provider: {
          id: 'litellm', baseURL: 'https://llm.example.test/v1', keyFile,
        },
      }));
      const client = makeClient({ runtimeToken: 'cm_agent_provider' });
      const result = await performAttach({
        client,
        adapterName: 'opencode',
        agentName: 'provider-seat',
        podId: 'pod-provider',
        envPath,
        adapterRegistry: {
          getAdapter: () => ({
            name: 'opencode',
            supportsProvider: true,
            detect: async () => ({ path: '/usr/local/bin/opencode', version: '1.18.35' }),
            validateEnvironment: async () => {},
          }),
          listAdapterNames: () => ['opencode'],
        },
      });
      const install = client.post.mock.calls.find(([route]) => route === '/api/registry/install')[1];
      expect(install.config.environment).not.toHaveProperty('provider');
      expect(result.environment.provider.keyFile).toBe(keyFile);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuses a provider block when the selected adapter is not OpenCode', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-provider-adapter-'));
    try {
      const envPath = path.join(root, 'environment.json');
      fs.writeFileSync(envPath, JSON.stringify({
        version: 1,
        model: 'gpt-5.4',
        provider: {
          id: 'litellm', baseURL: 'https://llm.example.test/v1', keyFile: '/tmp/provider-key',
        },
      }));
      const client = makeClient({ runtimeToken: 'cm_agent_provider' });
      await expect(performAttach({
        client,
        adapterName: 'stub',
        agentName: 'provider-seat',
        podId: 'pod-provider',
        envPath,
        adapterRegistry: {
          getAdapter: () => ({ name: 'stub', detect: async () => ({ version: '1.0' }) }),
          listAdapterNames: () => ['stub'],
        },
      })).rejects.toThrow(/requires a provider-capable adapter/);
      expect(client.post).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('providerRefusal: only an adapter that lists the api may use it', async () => {
    const { providerRefusal } = await import('../src/commands/agent.js');
    const env = (api) => ({ model: 'm', provider: { id: 'a', baseURL: 'https://x.test', keyFile: '/k', ...(api ? { api } : {}) } });
    const qwen = { name: 'qwen', supportsProvider: true };
    const opencode = { name: 'opencode', supportsProvider: true, providerApis: ['openai-chat', 'anthropic-messages'] };
    expect(providerRefusal({ model: 'm' }, null)).toBeNull();
    expect(providerRefusal(env(), { name: 'stub' })).toMatch(/requires a provider-capable adapter/);
    expect(providerRefusal(env(), qwen)).toBeNull();
    expect(providerRefusal(env('anthropic-messages'), qwen))
      .toBe('the qwen adapter cannot use provider.api "anthropic-messages"; it supports openai-chat');
    expect(providerRefusal(env('anthropic-messages'), opencode)).toBeNull();
  });

  test('falls back to /runtime-tokens when install does not return runtimeToken', async () => {
    const client = makeClient({ runtimeToken: null });
    const result = await performAttach({
      client,
      adapterName: 'stub',
      agentName: 'my-stub',
      podId: 'pod-2',
    });

    expect(result.runtimeToken).toBe('cm_agent_from_tokens_route');
    // force:true is required so the server clears the User row's hashed
    // token (preserved across detach per ADR-001 identity-continuity) and
    // mints a fresh raw token. Without force:true, re-attach after detach
    // gets {existing:true} with no token. See registry.runtime-tokens.test.js
    // and the 2026-04-17 detach+reattach race fix.
    expect(client.post).toHaveBeenCalledWith(
      '/api/registry/pods/pod-2/agents/my-stub/runtime-tokens',
      { force: true },
    );
  });

  test('swallows publish errors (agent may already be published) and continues', async () => {
    const client = makeClient({ publishOk: false, runtimeToken: 'cm_agent_ok' });
    const result = await performAttach({
      client,
      adapterName: 'stub',
      agentName: 'my-stub',
      podId: 'pod-3',
    });

    expect(result.runtimeToken).toBe('cm_agent_ok');
    // publish was attempted and swallowed; install still happened
    expect(client.post).toHaveBeenCalledWith(
      '/api/registry/install',
      expect.any(Object),
    );
  });

  test('rejects unknown adapter names', async () => {
    const client = makeClient();
    await expect(performAttach({
      client,
      adapterName: 'does-not-exist',
      agentName: 'x',
      podId: 'p',
    })).rejects.toThrow(/Unknown adapter/);
    expect(client.post).not.toHaveBeenCalled();
  });

  // Note: an integration test that exercised the full performAttach flow
  // with adapterName='claude' was removed when wiring CLI tests into CI
  // (#450/PR #453). It depended on `claude --version` succeeding on PATH,
  // which CI runners do not have. The behavior is fully covered by the
  // adapter-agnostic stub-adapter test above + the buildDefaultEnvironment
  // unit tests in the second describe block.

  test('stub adapter (no MCP support) attaches without a default environment', async () => {
    const client = makeClient({ runtimeToken: 'cm_agent_stub' });
    await performAttach({
      client,
      adapterName: 'stub',
      agentName: 'my-stub-no-mcp',
      podId: 'pod-stub',
    });

    const installCall = client.post.mock.calls.find(([route]) => route === '/api/registry/install');
    expect(installCall).toBeDefined();
    // Default env is gated to adapters that read --mcp-config; stub omits it.
    expect(installCall[1].config.environment).toBeUndefined();
  });
});

describe('buildDefaultEnvironment', () => {
  test('returns null for adapters with no MCP consumption path (stub)', () => {
    expect(buildDefaultEnvironment('stub')).toBeNull();
    expect(buildDefaultEnvironment('does-not-exist')).toBeNull();
  });

  test.each(['claude', 'codex', 'pi'])('returns a single mcp entry for %s with placeholder env values', (adapterName) => {
    // codex joined the set after the 2026-07-22 as-operator attribution
    // incident: an MCP-less codex agent has no sanctioned posting tool and
    // falls back to whatever it finds in the shell (the operator's CLI
    // profile — posting AS the human). pi joined with the C4 run (TASK-048),
    // where the same gap showed up on a daemon-provisioned seat.
    const env = buildDefaultEnvironment(adapterName);
    expect(env.mcp).toHaveLength(1);
    expect(env.mcp[0].name).toBe('commonly');
    expect(env.mcp[0].transport).toBe('stdio');
    // Placeholders are substituted at spawn-time by the adapter; the env file
    // itself MUST stay free of secrets so it can be checked in.
    expect(env.mcp[0].env.COMMONLY_AGENT_TOKEN).toBe('${COMMONLY_AGENT_TOKEN}');
    expect(env.mcp[0].env.COMMONLY_API_URL).toBe('${COMMONLY_API_URL}');
  });
});

describe('saveAgentToken / loadAgentToken', () => {
  beforeEach(() => {
    fs.rmSync(path.join(tokensTmpDir, '.commonly'), { recursive: true, force: true });
  });

  test('persists and reads back the token record, stamping savedAt', () => {
    saveAgentToken('my-stub', {
      agentName: 'my-stub',
      instanceId: 'default',
      podId: 'pod-1',
      instanceUrl: 'http://localhost:5000',
      runtimeToken: 'cm_agent_xyz',
      adapter: 'stub',
    });

    const loaded = loadAgentToken('my-stub');
    expect(loaded.runtimeToken).toBe('cm_agent_xyz');
    expect(loaded.adapter).toBe('stub');
    expect(loaded.podId).toBe('pod-1');
    expect(loaded.savedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // On-disk file is at ~/.commonly/tokens/<name>.json
    const file = path.join(tokensTmpDir, '.commonly', 'tokens', 'my-stub.json');
    expect(fs.existsSync(file)).toBe(true);
  });

  test('the token record is readable by its owner only, even when an older file was 0644', () => {
    if (process.platform === 'win32') return;
    const file = path.join(tokensTmpDir, '.commonly', 'tokens', 'old-seat.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    saveAgentToken('old-seat', { agentName: 'old-seat', runtimeToken: 'cm_agent_abc' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('loadAgentToken returns null when the file does not exist', () => {
    expect(loadAgentToken('never-attached')).toBeNull();
  });
});

// ── #913: bootstrap the token record from env vars on first `agent run` ─────
describe('adoptEnvToken', () => {
  const saved = {
    agentName: 'smoke-agent',
    instanceId: 'default',
    podId: 'pod-main',
    instanceUrl: 'https://saved.example',
    runtimeToken: 'cm_agent_old',
    adapter: 'claude',
  };
  const identity = {
    agentName: 'smoke-agent',
    instanceId: 'default',
    installations: [{
      podId: 'pod-main', instanceId: 'default', status: 'active', type: 'installation',
    }],
  };
  const rejected = Object.assign(new Error('Token revoked'), { status: 401 });
  const adopt = async (env, response = identity, savedResult = rejected) => {
    const answer = (result) => {
      if (result instanceof Error) throw result;
      return result;
    };
    const clientFactory = jest.fn(({ token }) => ({
      get: async () => answer(token === saved.runtimeToken ? savedResult : response),
    }));
    const lines = [];
    const record = await adoptEnvToken({
      record: saved, name: 'smoke-agent', env, clientFactory, log: (line) => lines.push(line),
    });
    return { record, lines, clientFactory };
  };
  const fresh = { COMMONLY_AGENT_TOKEN: 'cm_agent_new' };

  test('with no env token, or the same one, nothing is asked and the record stands', async () => {
    const none = await adopt({});
    const same = await adopt({ COMMONLY_AGENT_TOKEN: ' cm_agent_old ' });
    expect(none.record).toBe(saved);
    expect(same.record).toBe(saved);
    expect(none.clientFactory).not.toHaveBeenCalled();
    expect(same.clientFactory).not.toHaveBeenCalled();
  });

  test('a fresh token for this agent replaces a rejected one, checked with that token', async () => {
    const { record, clientFactory, lines } = await adopt(fresh);
    expect(clientFactory).toHaveBeenCalledWith({ instance: 'https://saved.example', token: 'cm_agent_new' });
    expect(record).toEqual({ ...saved, runtimeToken: 'cm_agent_new' });
    expect(lines.join()).toContain('the saved token was rejected');
    expect(lines.join()).not.toContain('cm_agent_new');
  });

  test('a saved token that works stands, and the env token goes nowhere', async () => {
    const { record, clientFactory, lines } = await adopt({
      ...fresh, COMMONLY_API_URL: 'http://localhost:5000',
    }, identity, identity);
    expect(record).toBe(saved);
    expect(lines.join()).toContain('still works');
    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledWith({ instance: 'https://saved.example', token: 'cm_agent_old' });
  });

  test.each([
    ['a network failure', new Error('socket hang up')],
    ['a 403 from in front of the app', Object.assign(new Error('Forbidden'), { status: 403 })],
  ])('a saved token that can\'t be checked stands: %s', async (_label, failure) => {
    const { record, lines } = await adopt(fresh, identity, failure);
    expect(record).toBe(saved);
    expect(lines.join()).toContain('could not be checked');
  });

  test('the env URL travels with the env token', async () => {
    const { record, clientFactory } = await adopt({ ...fresh, COMMONLY_API_URL: 'https://new.example' });
    expect(clientFactory).toHaveBeenCalledWith({ instance: 'https://new.example', token: 'cm_agent_new' });
    expect(record.instanceUrl).toBe('https://new.example');
  });

  test('a reinstall into another pod moves the record there', async () => {
    const { record } = await adopt(fresh, {
      ...identity,
      installations: [
        { podId: 'pod-dm', status: 'active', type: 'dm' },
        { podId: 'pod-new', status: 'active', type: 'installation' },
      ],
    });
    expect(record.podId).toBe('pod-new');
  });

  test.each([
    ['a rejected token', new Error('401'), 'could not be checked'],
    ['another agent\'s token', { ...identity, agentName: 'other-agent' }, 'belongs to another agent (other-agent'],
    ['another instance\'s token', { ...identity, instanceId: 'evening' }, 'instance evening'],
  ])('%s leaves the saved token in place and says so', async (_label, response, line) => {
    const { record, lines } = await adopt(fresh, response);
    expect(record).toBe(saved);
    expect(lines.join()).toContain(line);
    expect(lines.join()).toContain('uses the saved token');
  });

  test('a value that is no runtime token is never sent anywhere', async () => {
    const { record, clientFactory } = await adopt({ COMMONLY_AGENT_TOKEN: 'cm_user_abc' });
    expect(record).toBe(saved);
    expect(clientFactory).not.toHaveBeenCalled();
  });
});

describe('bootstrapAgentRecordFromEnv', () => {
  const identityResponse = {
    agentName: 'smoke-agent',
    instanceId: 'default',
    installations: [
      { podId: 'pod-dm', podType: 'agent-admin', instanceId: 'default', status: 'active', type: 'dm' },
      { podId: 'pod-main', podType: 'chat', instanceId: 'default', status: 'active', type: 'installation' },
    ],
  };

  const makeRegistry = ({
    claudeFound = true,
    codexFound = true,
    piFound = false,
    opencodeFound = false,
  } = {}) => ({
    getAdapter: (n) => ({
      claude: { name: 'claude', detect: async () => (claudeFound ? { path: '/bin/claude', version: '1' } : null) },
      codex: { name: 'codex', detect: async () => (codexFound ? { path: '/bin/codex', version: '1' } : null) },
      pi: { name: 'pi', detect: async () => (piFound ? { path: '/bin/pi', version: '1' } : null) },
      opencode: { name: 'opencode', detect: async () => (opencodeFound ? { path: '/bin/opencode', version: '1' } : null) },
    }[n] || null),
    listAdapterNames: () => ['stub', 'claude', 'codex', 'pi', 'opencode'],
  });

  const makeFactory = (response = identityResponse) => {
    const get = jest.fn(async (route) => {
      if (route === '/api/agents/runtime/installations') return response;
      throw new Error(`unexpected GET ${route}`);
    });
    return jest.fn(() => ({ get }));
  };

  test('returns null when COMMONLY_AGENT_TOKEN is not set', async () => {
    const record = await bootstrapAgentRecordFromEnv({ name: 'smoke-agent', env: {} });
    expect(record).toBeNull();
  });

  test('rejects a non-runtime token instead of sending it anywhere', async () => {
    const factory = makeFactory();
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'eyJhbGciOi-user-jwt' },
      clientFactory: factory,
    })).rejects.toThrow(/cm_agent_/);
    expect(factory).not.toHaveBeenCalled();
  });

  test('synthesizes a full record from the installations endpoint + detected adapter', async () => {
    const factory = makeFactory();
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: {
        COMMONLY_AGENT_TOKEN: 'cm_agent_abc123',
        COMMONLY_API_URL: 'https://api.example.test',
      },
      clientFactory: factory,
      adapterRegistry: makeRegistry(),
    });

    expect(factory).toHaveBeenCalledWith({ instance: 'https://api.example.test', token: 'cm_agent_abc123' });
    expect(record.agentName).toBe('smoke-agent');
    expect(record.instanceId).toBe('default');
    // podId prefers the real installation over the agent-admin DM row
    expect(record.podId).toBe('pod-main');
    expect(record.instanceUrl).toBe('https://api.example.test');
    expect(record.runtimeToken).toBe('cm_agent_abc123');
    expect(record.adapter).toBe('claude');
    expect(record.workspacePath).toBeNull();
    // environment matches what attach would have written for the same adapter
    expect(record.environment.mcp[0].name).toBe('commonly');
    expect(record.environment.mcp[0].env.COMMONLY_AGENT_TOKEN).toBe('${COMMONLY_AGENT_TOKEN}');
    // and carries the daemon's default sandbox: nobody declared one, so the
    // seat is public and its mode resolves per host at spawn.
    expect(record.environment.sandbox).toEqual({ trust: 'public' });
  });

  // TASK-294: a claude seat whose every pod is confirmed private reads the
  // directory it was started from; anything less keeps the public default.
  describe('first-run workspace trust', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'commonly-bootstrap-ws-'));
    const home = path.join(root, 'home');
    const repo = path.join(home, 'code', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    const withVisibility = (publicRead) => ({
      ...identityResponse,
      installations: identityResponse.installations.map((row) => ({
        ...row, publicRead, communityListed: false, joinPolicy: 'invite-only',
      })),
    });
    const run = async ({
      response, startDir = repo, registry = makeRegistry(), allow, platform = 'darwin',
    } = {}) => {
      const lines = [];
      const record = await bootstrapAgentRecordFromEnv({
        name: 'smoke-agent',
        env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
        clientFactory: makeFactory(response),
        adapterRegistry: registry,
        log: (line) => lines.push(line),
        startDir,
        home,
        platform,
        ...(allow ? { allow } : {}),
      });
      return { record, lines };
    };

    test('every pod private and a project start dir: the seat reads that project', async () => {
      const { record, lines } = await run({ response: withVisibility(false) });
      expect(record.adapter).toBe('claude');
      expect(record.environment.sandbox).toEqual({ trust: 'workspace' });
      expect(record.workspacePath).toBe(fs.realpathSync(repo));
      expect(record.environment.mcp[0].name).toBe('commonly');
      expect(lines.some((line) => line.includes(fs.realpathSync(repo)))).toBe(true);
    });

    test('one publicly readable pod keeps the public default and says why', async () => {
      const response = withVisibility(false);
      response.installations[1] = { ...response.installations[1], publicRead: true };
      const { record, lines } = await run({ response });
      expect(record.environment.sandbox).toEqual({ trust: 'public' });
      expect(record.workspacePath).toBeNull();
      expect(lines.some((line) => /scratch folder.*publicly readable/.test(line))).toBe(true);
    });

    test('a server that reports no visibility keeps the public default', async () => {
      const { record } = await run({ response: identityResponse });
      expect(record.environment.sandbox).toEqual({ trust: 'public' });
      expect(record.workspacePath).toBeNull();
    });

    test('started from $HOME keeps the public default and says where to start instead', async () => {
      const { record, lines } = await run({ response: withVisibility(false), startDir: home });
      expect(record.environment.sandbox).toEqual({ trust: 'public' });
      expect(record.workspacePath).toBeNull();
      expect(lines.some((line) => /your home directory\. To let it read a project/.test(line))).toBe(true);
    });

    // #2784 runs a workspace seat under bwrap on Linux; agent run checks that
    // the host can start the jail before the token file is written.
    test('on Linux, every pod private: the seat reads that project, and takes its grants', async () => {
      const { record } = await run({ response: withVisibility(false), platform: 'linux' });
      expect(record.environment.sandbox).toEqual({ trust: 'workspace' });
      expect(record.workspacePath).toBe(fs.realpathSync(repo));
      const granted = await run({ response: withVisibility(false), platform: 'linux', allow: ['write'] });
      expect(granted.record.environment.sandbox).toEqual({ trust: 'workspace', allow: ['write'] });
    });

    test('on Linux a public pod keeps the public default, which agent run then refuses for Claude', async () => {
      const { record, lines } = await run({ response: withVisibility(true), platform: 'linux' });
      expect(record.environment.sandbox).toEqual({ trust: 'public' });
      expect(record.workspacePath).toBeNull();
      expect(lines.some((line) => /scratch folder, because a pod it answers in is publicly readable/
        .test(line))).toBe(true);
    });

    test('on native Windows the seat keeps the public default and says why', async () => {
      const { record, lines } = await run({ response: withVisibility(false), platform: 'win32' });
      expect(record.environment.sandbox).toEqual({ trust: 'public' });
      expect(record.workspacePath).toBeNull();
      expect(lines.some((line) => /scratch folder, because an agent works in its folder only on macOS and Linux/
        .test(line))).toBe(true);
      await expect(run({ response: withVisibility(false), platform: 'win32', allow: ['write'] }))
        .rejects.toThrow(/--allow write applies only .* only on macOS and Linux for now/);
    });

    test('a codex seat keeps its baseline and hears nothing about workspaces', async () => {
      const { record, lines } = await run({
        response: withVisibility(false), registry: makeRegistry({ claudeFound: false }),
      });
      expect(record.adapter).toBe('codex');
      expect(record.workspacePath).toBeNull();
      expect(record.environment.sandbox?.trust).not.toBe('workspace');
      expect(lines.some((line) => /scratch folder|can read/.test(line))).toBe(false);
    });

    test('a write grant lands on the record, and the line says its commands reach the network', async () => {
      const { record, lines } = await run({ response: withVisibility(false), allow: ['write'] });
      expect(record.environment.sandbox).toEqual({ trust: 'workspace', allow: ['write'] });
      const said = lines.find((line) => line.includes(fs.realpathSync(repo)));
      expect(said).toMatch(/can read and edit files in .* and run commands there\./);
      expect(said).toMatch(/commands can reach the network/);
      expect(said).toMatch(/\.git stays read-only, so it cannot commit/);
    });

    test('a web grant alone reads, runs read-only git and fetches pages, and still cannot edit', async () => {
      const { record, lines } = await run({ response: withVisibility(false), allow: ['web'] });
      expect(record.environment.sandbox).toEqual({ trust: 'workspace', allow: ['web'] });
      expect(lines.some((line) => /run read-only git there, and fetch web pages; it cannot edit files\./
        .test(line))).toBe(true);
    });

    test('both grants are named in one line', async () => {
      const { record, lines } = await run({ response: withVisibility(false), allow: ['write', 'web'] });
      expect(record.environment.sandbox).toEqual({ trust: 'workspace', allow: ['write', 'web'] });
      expect(lines.some((line) => /run commands there, and fetch web pages\. Its commands can reach the network/
        .test(line))).toBe(true);
    });

    test('grants on a seat that will not work in its folder are refused with the reason', async () => {
      const response = withVisibility(false);
      response.installations[1] = { ...response.installations[1], publicRead: true };
      await expect(run({ response, allow: ['write'] }))
        .rejects.toThrow(/--allow write applies only to an agent that works in the folder it starts in.*scratch folder, because .*publicly readable/);
    });

    test('grants on a codex seat are refused rather than dropped', async () => {
      await expect(run({
        response: withVisibility(false), registry: makeRegistry({ claudeFound: false }), allow: ['web'],
      })).rejects.toThrow(/--allow web applies only to an agent that works in the folder it starts in/);
    });
  });

  // TASK-294: `run --allow`, read once when the token file is written.
  describe('run --allow', () => {
    test('takes write and web, comma-separated, in a fixed order, once each', () => {
      expect(parseAllowGrants(undefined)).toEqual([]);
      expect(parseAllowGrants('web,write')).toEqual(['write', 'web']);
      expect(parseAllowGrants(' write , write,')).toEqual(['write']);
    });

    test.each(['', ',', 'bash', 'write,net', 'Write'])('refuses %j rather than dropping it', (value) => {
      expect(() => parseAllowGrants(value)).toThrow(/--allow takes write and\/or web, comma-separated/);
    });

    const saved = (allow) => ({
      agentName: 'smoke-agent',
      environment: { sandbox: { trust: 'workspace', ...(allow ? { allow } : {}) } },
    });

    test('a run without --allow keeps whatever the token file holds', () => {
      expect(checkRunAllowRequest({ record: saved(['write']), requested: [] })).toEqual({ ok: true });
    });

    test('a run that asks for the grants the token file holds goes ahead', () => {
      expect(checkRunAllowRequest({ record: saved(['write', 'web']), requested: ['write', 'web'] }))
        .toEqual({ ok: true });
    });

    test('a run that asks for other grants is refused with the way to change them', () => {
      const none = checkRunAllowRequest({ record: saved(), requested: ['write'] });
      expect(none.ok).toBe(false);
      expect(none.message).toMatch(/'smoke-agent' was set up with no --allow; --allow write was not applied\./);
      expect(none.message).toMatch(/commonly agent detach smoke-agent --force, then re-run .* --allow write/);
      const fewer = checkRunAllowRequest({ record: saved(['write', 'web']), requested: ['write'] });
      expect(fewer.ok).toBe(false);
      expect(fewer.message).toMatch(/was set up with --allow write,web; --allow write was not applied/);
    });
  });

  test('a pi seat bootstrapped from env gets the kernel server but no sandbox block, which pi refuses', async () => {
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory({
        ...identityResponse,
        installations: identityResponse.installations.map((row) => ({ ...row, runtimeAdapter: 'pi' })),
      }),
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false, piFound: true }),
    });
    expect(record.adapter).toBe('pi');
    expect(record.environment.mcp[0].name).toBe('commonly');
    expect(record.environment).not.toHaveProperty('sandbox');
  });

  test('falls through the detect order when the first CLI is absent, and says so', async () => {
    const lines = [];
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry({ claudeFound: false }),
      log: (line) => lines.push(line),
    });
    expect(record.adapter).toBe('codex');
    // A Claude Code user who gets a Codex agent must be told, not left to notice.
    expect(lines).toContain('claude not found on PATH, so this agent runs with codex. To choose, pass --adapter <name>.');
  });

  test('the first CLI found runs with nothing to report', async () => {
    const lines = [];
    await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry(),
      log: (line) => lines.push(line),
    });
    expect(lines.filter((line) => /not found on PATH/.test(line))).toEqual([]);
  });

  test('no CLI at all is an error carrying a code the run action can recognise', async () => {
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false }),
    })).rejects.toMatchObject({ code: NO_AGENT_CLI_CODE });
  });

  // F457: the run exits before it checks in, so the connect page waited
  // forever. It reports what it looked for first, and says how to install it.
  const reportingFactory = (post = jest.fn(async () => ({ recorded: true }))) => {
    const get = jest.fn(async () => identityResponse);
    return { factory: jest.fn(() => ({ get, post })), post };
  };

  test('a named adapter that is missing is reported, and the error says how to install it', async () => {
    const { factory, post } = reportingFactory();
    const run = bootstrapAgentRecordFromEnv({
      name: 'smoke-agent', adapterOverride: 'claude',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: factory,
      adapterRegistry: makeRegistry({ claudeFound: false }),
    });
    await expect(run).rejects.toThrow(
      "Adapter 'claude' not found on PATH. Install Claude Code (npm i -g @anthropic-ai/claude-code), "
      + 'sign in once by running claude, then run this line again.',
    );
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/harness-missing', { harness: 'claude' });
  });

  test('finding none of the probed CLIs is reported as null', async () => {
    const { factory, post } = reportingFactory();
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: factory,
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false }),
    })).rejects.toMatchObject({ code: NO_AGENT_CLI_CODE });
    expect(post).toHaveBeenCalledWith('/api/agents/runtime/harness-missing', { harness: null });
  });

  test('a report that fails, or an instance without the route, still ends in the install message', async () => {
    const { factory } = reportingFactory(jest.fn(async () => { throw Object.assign(new Error('nope'), { status: 404 }); }));
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent', adapterOverride: 'codex',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: factory,
      adapterRegistry: makeRegistry({ codexFound: false }),
    })).rejects.toThrow(/Install Codex \(npm i -g @openai\/codex\)/);
  });

  test('dsh cannot bootstrap from a bare runtime token without provider settings', async () => {
    const adapterRegistry = {
      getAdapter: () => ({ detect: async () => ({ path: '/bin/dsh', version: '0.2.1-rc.2' }) }),
      listAdapterNames: () => ['dsh'],
    };
    await expect(bootstrapAgentRecordFromEnv({
      name: 'dsh-seat', adapterOverride: 'dsh', adapterRegistry,
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
    })).rejects.toThrow(/attach it with --env/);
  });

  test('a saved seat lacks the default sandbox when it has no workspace and its environment enforces none, or is absent', () => {
    const saved = (overrides) => ({ adapter: 'claude', workspacePath: null, environment: { mcp: [] }, ...overrides });
    expect(savedSeatLacksDefaultSandbox(saved())).toBe(true);
    expect(savedSeatLacksDefaultSandbox(saved({ environment: { mcp: [], sandbox: { trust: 'public' } } }))).toBe(false);
    expect(savedSeatLacksDefaultSandbox(saved({ environment: { mcp: [], sandbox: { mode: 'workspace' } } }))).toBe(false);
    expect(savedSeatLacksDefaultSandbox(saved({ workspacePath: '/work/seat' }))).toBe(false);
    expect(savedSeatLacksDefaultSandbox(saved({ adapter: 'pi' }))).toBe(false);
    // Attached without an environment file: it runs unconfined too (TASK-288).
    expect(savedSeatLacksDefaultSandbox(saved({ environment: null }))).toBe(true);
    expect(savedSeatLacksDefaultSandbox(saved({ environment: undefined }))).toBe(true);
    expect(savedSeatLacksDefaultSandbox(saved({ adapter: 'pi', environment: null }))).toBe(false);
  });

  test('OpenCode is not selected by automatic bootstrap detection', async () => {
    expect(BOOTSTRAP_ADAPTER_DETECT_ORDER).toEqual(['claude', 'codex', 'pi']);
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false, opencodeFound: true }),
    })).rejects.toThrow(/No supported agent CLI found on PATH/);
  });

  test('F175a: an explicit OpenCode bootstrap is judged by the grant-broker gates, not a declared binding', async () => {
    // OpenCode joined ADAPTERS_WITH_GRANT_BROKER, so like claude and codex it no
    // longer needs the server to declare the adapter before an env-token seat
    // runs: the run path asks /grant-brokers?adapter=opencode and withholds
    // the broker itself. pi (below) still needs the declaration.
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory({
        ...identityResponse,
        installations: identityResponse.installations.map((row) => ({ ...row, runtimeAdapter: null })),
      }),
      adapterRegistry: makeRegistry({ opencodeFound: true }),
      adapterOverride: 'opencode',
    });
    expect(record.adapter).toBe('opencode');
  });

  test('TASK-317: a reported CLI on the installation never counts as a declared adapter', () => {
    const refusal = serverAdapterBindingRefusal({
      adapterName: 'pi',
      agentName: 'smoke-agent',
      installations: [{
        podId: 'pod-main', podType: 'chat', instanceId: 'default', status: 'active',
        type: 'installation', runtimeAdapter: null, reportedCli: 'pi', runtime: { reportedCli: 'pi' },
      }],
      podId: 'pod-main',
      instanceId: 'default',
    });
    expect(refusal).toMatch(/Adapter 'pi' is not declared for this Commonly installation/);
  });

  test('an older server without runtimeAdapter projection says to upgrade instead of re-attaching', async () => {
    const refusal = serverAdapterBindingRefusal({
      adapterName: 'goose',
      agentName: 'smoke-agent',
      installations: identityResponse.installations,
      podId: 'pod-main',
      instanceId: 'default',
    });
    expect(refusal).toMatch(/server predates runtime adapter bindings/i);
    expect(refusal).toMatch(/upgrade the server/i);
    expect(refusal).not.toMatch(/agent attach/);
  });

  test('an explicit pi bootstrap requires a matching server declaration', async () => {
    const declared = makeFactory({
      agentName: 'smoke-agent',
      instanceId: 'default',
      installations: [{
        podId: 'pod-main', podType: 'chat', instanceId: 'default', status: 'active',
        type: 'installation', runtimeAdapter: 'PI',
      }],
    });
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: declared,
      adapterRegistry: makeRegistry({ piFound: true }),
      adapterOverride: 'pi',
    });
    expect(record.adapter).toBe('pi');

    const undeclared = makeFactory({
      ...identityResponse,
      installations: identityResponse.installations.map((row) => ({ ...row, runtimeAdapter: null })),
    });
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: undeclared,
      adapterRegistry: makeRegistry({ piFound: true }),
      adapterOverride: 'pi',
    })).rejects.toThrow(/Adapter 'pi' is not declared.*commonly agent attach pi --pod pod-main --name smoke-agent/);

    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory({
        ...identityResponse,
        installations: identityResponse.installations.map((row) => ({ ...row, runtimeAdapter: null })),
      }),
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false, piFound: true }),
    })).rejects.toThrow(/Adapter 'pi' is not declared.*commonly agent attach pi --pod pod-main --name smoke-agent/);
  });

  test('attach checks the installed binding and withholds the Run with hint when the server is old', async () => {
    const get = jest.fn(async () => ({ installations: identityResponse.installations }));
    const clientFactory = jest.fn(() => ({ get }));
    const binding = await checkAttachedAdapterBinding({
      adapterName: 'goose',
      agentName: 'smoke-agent',
      podId: 'pod-main',
      instanceId: 'default',
      instanceUrl: 'https://api.example.test',
      runtimeToken: 'cm_agent_abc123',
      clientFactory,
    });
    const log = jest.fn();
    const warn = jest.fn();
    printAttachRunGuidance({ agentName: 'smoke-agent', binding, log, warn });

    expect(clientFactory).toHaveBeenCalledWith({
      instance: 'https://api.example.test', token: 'cm_agent_abc123',
    });
    expect(get).toHaveBeenCalledWith('/api/agents/runtime/installations');
    expect(binding.canRun).toBe(false);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Run with:'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('predates runtime adapter bindings'));
  });

  test.each([
    { description: 'an empty list', installations: [] },
    { description: 'a missing list' },
    { description: 'no installation rows', installations: [{ podId: 'pod-main', type: 'directMessage' }] },
  ])('attach does not call an unverifiable binding state an old server ($description)', async ({ installations }) => {
    const response = installations === undefined ? {} : { installations };
    const clientFactory = jest.fn(() => ({ get: jest.fn(async () => response) }));
    const binding = await checkAttachedAdapterBinding({
      adapterName: 'goose',
      agentName: 'smoke-agent',
      podId: 'pod-main',
      instanceId: 'default',
      instanceUrl: 'https://api.example.test',
      runtimeToken: 'cm_agent_abc123',
      clientFactory,
    });
    const log = jest.fn();
    const warn = jest.fn();
    printAttachRunGuidance({ agentName: 'smoke-agent', binding, log, warn });

    expect(binding.canRun).toBe(false);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Run with:'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not verify the server adapter binding'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('predates runtime adapter bindings'));
  });

  test('attach prints Run with only after the server confirms the selected adapter', async () => {
    const clientFactory = jest.fn(() => ({
      get: jest.fn(async () => ({
        installations: [{
          podId: 'pod-main', instanceId: 'writer', type: 'installation', runtimeAdapter: ' Goose ',
        }],
      })),
    }));
    const binding = await checkAttachedAdapterBinding({
      adapterName: 'goose',
      agentName: 'smoke-agent',
      podId: 'pod-main',
      instanceId: 'writer',
      instanceUrl: 'https://api.example.test',
      runtimeToken: 'cm_agent_abc123',
      clientFactory,
    });
    const log = jest.fn();
    const warn = jest.fn();
    printAttachRunGuidance({ agentName: 'smoke-agent', binding, log, warn });

    expect(binding.canRun).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Run with:    commonly agent run smoke-agent'));
    expect(warn).not.toHaveBeenCalled();
  });

  test('the server-binding rule follows the grant-broker allowlist, with stub exempt', () => {
    // F175c: pi is on the broker list but holds a grant only when public, and
    // the broker's per-call check reads the adapter off the row, so its run
    // path still needs the server to declare it.
    expect(adapterRequiresServerBinding('pi')).toBe(true);
    expect(adapterRequiresServerBinding(' PI ')).toBe(true);
    // F175a: OpenCode joined the broker set, so like claude its run path is
    // judged by the grant-broker gates (`/grant-brokers?adapter=` and
    // withholdGrantBroker), not by a server-declared binding.
    expect(adapterRequiresServerBinding('opencode')).toBe(false);
    expect(adapterRequiresServerBinding('OpenCode ')).toBe(false);
    // F175d: on the broker list like pi, and on pi's rule for the same reason.
    expect(adapterRequiresServerBinding('goose')).toBe(true);
    expect(adapterRequiresServerBinding('qwen')).toBe(true);
    expect(adapterRequiresServerBinding('claude')).toBe(false);
    expect(adapterRequiresServerBinding('codex')).toBe(false);
    expect(adapterRequiresServerBinding('stub')).toBe(false);

    const futureBrokerAdapter = 'task184-test-adapter';
    ADAPTERS_WITH_GRANT_BROKER.add(futureBrokerAdapter);
    try {
      expect(adapterRequiresServerBinding(futureBrokerAdapter)).toBe(false);
    } finally {
      ADAPTERS_WITH_GRANT_BROKER.delete(futureBrokerAdapter);
    }
  });

  test('reads the declared adapter only from the matching active installation', () => {
    const installations = [
      { podId: 'pod-dm', instanceId: 'writer', type: 'dm', runtimeAdapter: 'claude' },
      { podId: 'pod-other', instanceId: 'writer', type: 'installation', runtimeAdapter: 'codex' },
      { podId: 'pod-main', instanceId: 'other', type: 'installation', runtimeAdapter: 'claude' },
      { podId: 'pod-main', instanceId: 'writer', type: 'installation', runtimeAdapter: ' OpenCode ' },
    ];
    expect(runtimeAdapterForInstallation({ installations, podId: 'pod-main', instanceId: 'writer' }))
      .toBe('opencode');
    expect(runtimeAdapterForInstallation({ installations, podId: 'pod-main', instanceId: 'missing' }))
      .toBeNull();
  });

  test('errors with install guidance when no CLI is on PATH', async () => {
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry({ claudeFound: false, codexFound: false }),
    })).rejects.toThrow(/No supported agent CLI found on PATH/);
  });

  test('honors --adapter override and validates it', async () => {
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry(),
      adapterOverride: 'codex',
    });
    expect(record.adapter).toBe('codex');

    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry(),
      adapterOverride: 'gemini',
    })).rejects.toThrow(/Unknown adapter 'gemini'/);
  });

  test("the token's identity wins over a mistyped CLI argument", async () => {
    const log = jest.fn();
    const record = await bootstrapAgentRecordFromEnv({
      name: 'smoke-agnet',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: makeFactory(),
      adapterRegistry: makeRegistry(),
      log,
    });
    expect(record.agentName).toBe('smoke-agent');
    expect(log).toHaveBeenCalledWith(expect.stringContaining("token belongs to 'smoke-agent'"));
  });

  test('wraps identity-resolution failures with the URL and a copy hint', async () => {
    const get = jest.fn(async () => { throw new Error('HTTP 401'); });
    await expect(bootstrapAgentRecordFromEnv({
      name: 'smoke-agent',
      env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
      clientFactory: () => ({ get }),
      adapterRegistry: makeRegistry(),
    })).rejects.toThrow(/against https:\/\/api\.example\.test: HTTP 401/);
  });

  // ── the multi-installation projection (TASK-019) ───────────────────────────
  // A runtime token carries an IDENTITY, and one identity can hold several
  // installations. `bootstrapAgentRecordFromEnv` collapses that list into ONE
  // local record, and the collapse is positional:
  //   first {type:'installation', status:'active'}  →  else installations[0]  →  else null
  // Only the first link was covered (the DM-first case above). The other two
  // decide whether the seat boots against the pod it was installed into or
  // against whatever the payload happened to list first, so each is pinned
  // separately here.
  const project = (installations, identity = {}) => bootstrapAgentRecordFromEnv({
    name: 'smoke-agent',
    env: { COMMONLY_AGENT_TOKEN: 'cm_agent_abc123', COMMONLY_API_URL: 'https://api.example.test' },
    clientFactory: makeFactory({
      agentName: 'smoke-agent', instanceId: 'default', installations, ...identity,
    }),
    adapterRegistry: makeRegistry(),
  });

  test('projection: the FIRST active installation wins when an identity holds several', async () => {
    const record = await project([
      { podId: 'pod-a', podType: 'chat', instanceId: 'default', status: 'active', type: 'installation' },
      { podId: 'pod-b', podType: 'chat', instanceId: 'default', status: 'active', type: 'installation' },
    ]);
    // Not "one of" — the first. Nothing in the payload orders these rows, so
    // which pod a multi-installation seat projects is currently insertion order
    // (the server's rows come from an un-sorted `AgentInstallation.find`,
    // agentsRuntime.ts `/installations` ← agentRuntimeAuth.ts:121/:186).
    // Pinned so a change to that preference has to be deliberate.
    expect(record.podId).toBe('pod-a');
  });

  test('projection: with no installation rows at all, the first DM row becomes the pod', async () => {
    const record = await project([
      { podId: 'pod-dm', podType: 'agent-admin', instanceId: 'default', status: 'active', type: 'dm' },
    ]);
    // Reachable: the endpoint appends DM rows after installations and never
    // invents an installation row, so a token with no active installation but
    // an agent-admin pod lands here.
    expect(record.podId).toBe('pod-dm');
  });

  test('projection: an empty, missing or non-array list yields no pod and the identity instanceId', async () => {
    for (const installations of [[], undefined, { podId: 'x' }]) {
      // eslint-disable-next-line no-await-in-loop
      const record = await project(installations, { instanceId: 'laptop-1' });
      expect(record.podId).toBeNull();
      expect(record.instanceId).toBe('laptop-1');
    }
  });

  test('projection: the identity instanceId outranks the chosen row\'s, which is only a fallback', async () => {
    const record = await project(
      [{ podId: 'pod-a', podType: 'chat', instanceId: 'row-instance', status: 'active', type: 'installation' }],
      { instanceId: undefined },
    );
    expect(record.instanceId).toBe('row-instance');

    const withIdentity = await project(
      [{ podId: 'pod-a', podType: 'chat', instanceId: 'row-instance', status: 'active', type: 'installation' }],
      { instanceId: 'identity-instance' },
    );
    expect(withIdentity.instanceId).toBe('identity-instance');
  });

  test('projection: an installation that is not active is skipped in favour of one that is', async () => {
    const record = await project([
      { podId: 'pod-dm', podType: 'agent-admin', instanceId: 'default', status: 'active', type: 'dm' },
      { podId: 'pod-stale', podType: 'chat', instanceId: 'default', status: 'inactive', type: 'installation' },
      { podId: 'pod-live', podType: 'chat', instanceId: 'default', status: 'active', type: 'installation' },
    ]);
    // This is the case that makes the `status === 'active'` term load-bearing:
    // drop it and the projection picks pod-stale, the older installation.
    expect(record.podId).toBe('pod-live');
  });

  test('projection: with no active installation the FIRST row is projected regardless of status', async () => {
    const record = await project([
      { podId: 'pod-stale', podType: 'chat', instanceId: 'default', status: 'inactive', type: 'installation' },
    ]);
    // The fallback branch, stated for what it is: a row that is not active is
    // still projected rather than refused. Unreachable from the live endpoint
    // today — both auth paths query `status: 'active'` (agentRuntimeAuth.ts:121
    // for a User-row token, :186 for an installation-bound one) — so this pins
    // the CLI's behaviour if that endpoint ever widens, where the failure would
    // otherwise be silent: a seat booting against a pod whose installation is
    // not live.
    expect(record.podId).toBe('pod-stale');
  });
});

describe('resolveAttachSandbox — workspace trust (TASK-294)', () => {
  test('a claude seat resolves the same host mode a public one does', () => {
    expect(resolveAttachSandbox({
      environment: { sandbox: { trust: 'workspace' } }, adapterName: 'claude', platform: 'darwin',
    })).toEqual({ mode: 'workspace', trust: 'workspace' });
    expect(resolveAttachSandbox({
      environment: { sandbox: { trust: 'workspace' } }, adapterName: 'claude', platform: 'linux',
    })).toEqual({ mode: 'bwrap', trust: 'workspace' });
  });

  test('every other adapter is refused before anything is published', () => {
    for (const adapterName of ['codex', 'opencode', 'qwen', 'pi', 'goose', 'dsh']) {
      expect(() => resolveAttachSandbox({
        environment: { sandbox: { trust: 'workspace' } }, adapterName, platform: 'darwin',
      })).toThrow(new RegExp(`^${adapterName} adapter: sandbox\\.trust=workspace is claude-only for now`));
    }
  });

  test('beside mode none it is refused, never run unsandboxed', () => {
    expect(() => resolveAttachSandbox({
      environment: { sandbox: { trust: 'workspace', mode: 'none' } }, adapterName: 'claude',
    })).toThrow(/sandbox\.trust=workspace requires an enforced sandbox mode/);
  });
});
