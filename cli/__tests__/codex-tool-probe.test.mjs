/**
 * The start check of what a public Codex seat is offered (F769), without Codex:
 * a fake turn talks to the probe's model stub the way Codex does. The real
 * binary is in adapters.codex.public-tools.test.mjs, and the adapter's wiring
 * in adapters.codex.test.mjs.
 */
import {
  afterEach, beforeEach, describe, expect, jest, test,
} from '@jest/globals';
import { spawn, spawnSync } from 'child_process';
import {
  mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile,
} from 'fs/promises';
import http from 'http';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import {
  MEASURED_CODEX_VERSIONS,
  MEASURED_PUBLIC_CODEX_TOOLS,
  PUBLIC_CODEX_TOOLS_CODE,
  TOOL_CHECK_KEY,
  catalogReplacesCodexOwn,
  checkOfferedTools,
  codexCatalogEntry,
  forgetOfferedTools,
  nestedToolNames,
  offeredToolNames,
  publicCodexToolsError,
  readOfferedTools,
  readSeatModelCatalog,
  signedInDefaultModel,
  unmeasuredTools,
} from '../src/lib/adapters/codex-tool-probe.js';
import { SPAWN_FAILURE_CLASS, classifySpawnFailure } from '../src/lib/spawn-retry.js';
import { redactProviderMaterial } from '../src/lib/provider-proxy.js';
import { NPM } from '../src/lib/cli-hint.js';

// The stub's own MCP tool, as Codex names it on each model.
const STUB_TOOL_FLAT = 'mcp__commonly__commonly_tool_probe';
const fn = (name) => ({ type: 'function', name });

const GPT55 = [
  ...['apply_patch', 'exec_command', 'view_image', 'write_stdin', 'tool_search',
    'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].map(fn),
];

/** Reads the stub's server-sent events into the output items. */
const readItems = (text) => text.split('\n')
  .filter((line) => line.startsWith('data: '))
  .map((line) => JSON.parse(line.slice(6)))
  .filter((event) => event.type === 'response.output_item.done')
  .map((event) => event.item);

const post = async (env, body, through = async (text) => text) => {
  const res = await fetch(`${env.OPENAI_BASE_URL}/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return readItems(await through(await res.text()));
};

// What the host provider proxy does to every response on its way to Codex.
const scrubbedOf = (key) => async (text) => {
  const chunks = [];
  for await (const chunk of Readable.from([Buffer.from(text)]).pipe(redactProviderMaterial(key))) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

/**
 * A turn the way Codex runs one: it offers `tools`, and when the model calls
 * `exec`, it runs the script and sends back what `nested` lists.
 */
const fakeCodex = ({
  tools, nested = null, answer = true, output = null, through,
} = {}) => jest.fn(async ({ env }) => {
  const items = await post(env, { model: 'm', tools, input: [{ type: 'message', role: 'user', content: 'hi' }] }, through);
  const call = items.find((item) => item.type === 'custom_tool_call' && item.name === 'exec');
  if (!call || !answer) return;
  await post(env, {
    model: 'm',
    tools,
    input: [call, ...(answer === 'no-output' ? [] : [{
      type: 'custom_tool_call_output',
      call_id: call.call_id,
      output: output ?? [{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: JSON.stringify(nested) }],
    }])],
  });
});

beforeEach(() => forgetOfferedTools());

describe('offeredToolNames', () => {
  test('reads functions, namespaces and tools added in the input', () => {
    expect(offeredToolNames({
      tools: [
        fn('exec_command'),
        { type: 'namespace', name: 'functions', tools: [fn('exec')] },
        { type: 'namespace', name: 'collaboration', tools: [fn('spawn_agent')] },
        { type: 'web_search' },
      ],
      input: [{ type: 'additional_tools', tools: [fn('late_tool')] }],
    })).toEqual(['exec_command', 'exec', 'collaboration.spawn_agent', 'web_search', 'late_tool']);
  });

  test('a body without tools offers none', () => {
    expect(offeredToolNames(null)).toEqual([]);
    expect(offeredToolNames({})).toEqual([]);
  });
});

describe('nestedToolNames', () => {
  test('reads the last JSON list of names in the output', () => {
    expect(nestedToolNames([
      { type: 'input_text', text: 'Script completed\nOutput:\n' },
      { type: 'input_text', text: '["apply_patch","exec_command"]' },
    ])).toEqual(['apply_patch', 'exec_command']);
    expect(nestedToolNames('noise [1,2] then ["a"]')).toEqual(['a']);
  });

  test('output with no list of names is null', () => {
    expect(nestedToolNames('unsupported custom tool call: exec')).toBeNull();
    expect(nestedToolNames([{ type: 'input_text', text: '[1, 2]' }])).toBeNull();
    expect(nestedToolNames(undefined)).toBeNull();
  });
});

describe('readOfferedTools', () => {
  test('reads a flat tool list, leaving out the stub MCP server\'s own tool', async () => {
    const runTurn = fakeCodex({ tools: [...GPT55, fn(STUB_TOOL_FLAT)] });
    const names = await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-5.5' });
    expect(names.sort()).toEqual(GPT55.map((tool) => tool.name).sort());
  });

  test('reads the tools nested under exec by running it once', async () => {
    const runTurn = fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec'), fn('wait')] }],
      nested: ['apply_patch', 'exec_command', 'mcp__commonly__commonly_tool_probe'],
    });
    const names = await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-6-astra' });
    expect(names).toEqual(['exec', 'wait', 'apply_patch', 'exec_command']);
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  // A microVM dry turn reaches the stub through the host proxy, which scrubs
  // its key from every response. The listing's call id once was the key.
  test.each([
    ['the dry turn\'s key', TOOL_CHECK_KEY, true],
    ['a key equal to the listing\'s call id', 'commonly-tool-probe', false],
  ])('the listing through a proxy that scrubs %s', async (_label, key, listed) => {
    const runTurn = fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec')] }],
      nested: ['exec_command'],
      through: scrubbedOf(key),
    });
    const read = readOfferedTools({ runTurn, version: '0.172.0', model: 'gpt-6.1-sol' });
    if (listed) await expect(read).resolves.toEqual(['exec', 'exec_command']);
    else await expect(read).rejects.toThrow(/answered without the listing's output.*custom_tool_call exec \[redacted\]/);
  });

  test('the dry turn gets a loopback model route, a scratch root and the stub MCP server', async () => {
    let seen;
    const runTurn = jest.fn(async (turn) => {
      seen = turn;
      expect((await stat(join(turn.root, 'workspace'))).isDirectory()).toBe(true);
      await post(turn.env, { tools: [fn('exec_command')] });
    });
    await readOfferedTools({
      runTurn, version: '0.162.1', model: 'gpt-5.5', path: '/opt/codex/bin',
    });
    const { env, mcp, root } = seen;
    expect(env.OPENAI_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) expect(env[name]).toBe(env.OPENAI_BASE_URL.replace(/\/v1$/, ''));
    expect(env.PATH).toBe('/opt/codex/bin');
    expect(env.CODEX_HOME).toBe(join(root, 'operator'));
    expect(mcp).toEqual([{ name: 'commonly', transport: 'stdio', command: [process.execPath, join(root, 'mcp.mjs')] }]);
    // Nothing is left behind.
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('the stub MCP server answers as one, with its one tool', async () => {
    let listed;
    const runTurn = async ({ env, mcp }) => {
      const [command, ...args] = mcp[0].command;
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
      const replies = [];
      let buffer = '';
      const got = new Promise((resolve) => {
        child.stdout.on('data', (data) => {
          buffer += data;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          replies.push(...lines.filter(Boolean).map((line) => JSON.parse(line)));
          if (replies.length === 2) resolve();
        });
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      child.stdin.write('not json\n');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      await got;
      child.kill();
      listed = replies;
      await post(env, { tools: [fn('exec_command')] });
    };
    await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-5.5' });
    expect(listed[0]).toMatchObject({ id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
    expect(listed[1].result.tools.map((tool) => tool.name)).toEqual(['commonly_tool_probe']);
  });

  test('the stub refuses any host Codex tries through the proxy', async () => {
    let status;
    const runTurn = async ({ env }) => {
      const proxy = new URL(env.HTTPS_PROXY);
      status = await new Promise((resolve, reject) => {
        const req = http.request({
          host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: 'api.openai.com:443',
        });
        req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
      });
      await post(env, { tools: [fn('exec_command')] });
    };
    await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-5.5' });
    expect(status).toBe(403);
  });

  test('a turn that sent its request and then failed still shows its tools', async () => {
    const runTurn = async ({ env }) => {
      await post(env, { tools: [fn('exec_command')] });
      throw new Error('codex exited with code 1');
    };
    expect(await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-5.5' })).toEqual(['exec_command']);
  });

  test.each([
    ['a turn that fails before asking the model', async () => { throw new Error('spawn codex ENOENT'); }, /spawn codex ENOENT/],
    ['a turn that never asks the model', async () => {}, /Codex sent no request/],
    ['exec offered, its tools never listed', fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec')] }], answer: false,
    }), /tools nested under exec could not be listed: Codex sent nothing after asking exec to list them/],
    ['exec answered without its output', fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec')] }], answer: 'no-output',
    }), /could not be listed: Codex answered without the listing's output, in 1 more request\(s\), the last ending with: custom_tool_call exec commonly-tool-probe\)/],
    ['exec printed no list', fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec')] }],
      output: [{ type: 'input_text', text: 'Script failed:\n  ReferenceError: tools is not defined' }],
    }), /could not be listed: the listing printed "Script failed: ReferenceError: tools is not defined"/],
    ['exec printed nothing', fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec')] }], output: '',
    }), /could not be listed: the listing printed nothing/],
  ])('%s is a failed check, not an empty list', async (_name, runTurn, why) => {
    const error = await readOfferedTools({ runTurn, version: '0.170.0', model: 'gpt-6-astra' }).catch((e) => e);
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.unmeasuredTools).toEqual([]);
    expect(error.message).toMatch(why);
    expect(error.message).toContain('Codex 0.170.0');
  });

  test('a listing that failed carries the top-level tools, and quotes at most 300 characters', async () => {
    const runTurn = fakeCodex({
      tools: [{ type: 'namespace', name: 'functions', tools: [fn('exec'), fn('wait'), fn(STUB_TOOL_FLAT)] }],
      output: 'x'.repeat(400),
    });
    const error = await readOfferedTools({ runTurn, version: '0.170.0', model: 'gpt-6-astra' }).catch((e) => e);
    expect(error.offered).toEqual(['exec', 'wait']);
    expect(error.message).toContain(`printed "${'x'.repeat(300)}"`);
    expect(error.message).not.toContain('x'.repeat(301));
  });

  // A failed setup is a check that couldn't run, so it is retried as runtime.
  // A raw ENOENT would read as a missing binary and wait out the 15-minute
  // circuit (CodeRabbit on #4543).
  const expectRetriedSetupFailure = (error, cause) => {
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.unmeasuredTools).toEqual([]);
    expect(error.cause?.code).toBe(cause);
    expect(classifySpawnFailure(error)).toBe(SPAWN_FAILURE_CLASS.RUNTIME);
  };

  test('a scratch folder that cannot be made leaves no stub listening, and is retried', async () => {
    const servers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'TCPServerWrap').length;
    const before = servers();
    const runTurn = jest.fn();
    const startModelStub = jest.fn();
    const error = await readOfferedTools({
      runTurn,
      version: '0.162.1',
      model: 'gpt-5.5',
      scratchParent: join(process.cwd(), 'no-such-folder-for-the-probe'),
      startModelStub,
    }).catch((e) => e);
    expectRetriedSetupFailure(error, 'ENOENT');
    expect(error.message).toContain('its scratch folder could not be made: ENOENT');
    // The scratch path stays out of the refusal.
    expect(error.message).not.toContain('no-such-folder-for-the-probe');
    expect(startModelStub).not.toHaveBeenCalled();
    expect(runTurn).not.toHaveBeenCalled();
    expect(servers()).toBe(before);
  });

  describe('a setup step that fails after the folder is made', () => {
    let scratchParent;
    beforeEach(async () => {
      scratchParent = await mkdtemp(join(tmpdir(), 'probe-setup-'));
    });
    afterEach(async () => {
      await rm(scratchParent, { recursive: true, force: true });
    });

    test('a stub that cannot listen is retried, and its folder is removed', async () => {
      const runTurn = jest.fn();
      const startModelStub = jest.fn(async () => {
        throw Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1'), { code: 'EADDRINUSE' });
      });
      const error = await readOfferedTools({
        runTurn, version: '0.162.1', model: 'gpt-5.5', scratchParent, startModelStub,
      }).catch((e) => e);
      expectRetriedSetupFailure(error, 'EADDRINUSE');
      expect(error.message).toContain('its model stub could not start: EADDRINUSE');
      expect(runTurn).not.toHaveBeenCalled();
      expect(await readdir(scratchParent)).toEqual([]);
    });

    test('a folder removed under the stub is retried, and the stub is closed', async () => {
      const runTurn = jest.fn();
      const close = jest.fn(async () => {});
      // The stub starts, then the scratch folder goes, so its first mkdir fails.
      const startModelStub = jest.fn(async () => {
        await Promise.all((await readdir(scratchParent)).map((name) => rm(join(scratchParent, name), {
          recursive: true, force: true,
        })));
        return { requests: [], url: 'http://127.0.0.1:9', close };
      });
      const error = await readOfferedTools({
        runTurn, version: '0.162.1', model: 'gpt-5.5', scratchParent, startModelStub,
      }).catch((e) => e);
      expectRetriedSetupFailure(error, 'ENOENT');
      expect(error.message).toContain('the dry turn\'s files could not be written: ENOENT');
      expect(error.message).not.toContain(scratchParent);
      expect(close).toHaveBeenCalledTimes(1);
      expect(runTurn).not.toHaveBeenCalled();
    });

    // A close that fails can't replace what the turn showed, nor leave the folder.
    test.each([
      ['a check that passed', async () => {}, null],
      ['a turn that failed', async () => { throw new Error('codex exited 1'); }, /Codex sent no request|codex exited 1/],
    ])('a stub close that fails keeps the outcome of %s, and the folder is removed', async (_label, turn, refusal) => {
      const requests = [];
      const startModelStub = jest.fn(async () => ({
        requests,
        url: 'http://127.0.0.1:9',
        close: jest.fn(async () => { throw new Error('close failed'); }),
      }));
      const runTurn = jest.fn(async () => {
        if (!refusal) requests.push({ tools: [fn('exec_command')] });
        await turn();
      });
      const outcome = readOfferedTools({
        runTurn, version: '0.162.1', model: 'gpt-5.5', scratchParent, startModelStub,
      });
      if (refusal) {
        const error = await outcome.catch((e) => e);
        expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
        expect(error.message).toMatch(refusal);
      } else {
        await expect(outcome).resolves.toEqual(['exec_command']);
      }
      expect(await readdir(scratchParent)).toEqual([]);
    });
  });

  // F791: the seat's own model catalog reaches the dry turn as a file.
  test('a catalog is written for the dry turn, its models only, and its path handed over', async () => {
    let seen;
    let written;
    const catalog = [{ slug: 'gpt-5.5', tool_mode: 'code_mode_only' }];
    const runTurn = jest.fn(async (turn) => {
      seen = turn;
      written = JSON.parse(await readFile(turn.modelCatalog, 'utf8'));
      await post(turn.env, { tools: [fn('exec_command')] });
    });
    await readOfferedTools({
      runTurn, version: '0.162.1', model: 'gpt-5.5', catalog,
    });
    expect(seen.modelCatalog).toBe(join(seen.root, 'catalog.json'));
    expect(written).toEqual({ models: catalog });
    await expect(stat(seen.root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('with no catalog the dry turn is handed none', async () => {
    let seen;
    let files;
    const runTurn = jest.fn(async (turn) => {
      seen = turn;
      files = await readdir(turn.root);
      await post(turn.env, { tools: [fn('exec_command')] });
    });
    await readOfferedTools({ runTurn, version: '0.162.1', model: 'gpt-5.5' });
    expect(seen.modelCatalog).toBeNull();
    expect(files).toEqual(expect.arrayContaining(['mcp.mjs', 'workspace']));
    expect(files).not.toContain('catalog.json');
  });
});

describe('readSeatModelCatalog', () => {
  let home;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'seat-catalog-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const listed = { slug: 'gpt-6.1-sol', visibility: 'list', experimental_supported_tools: ['clock'] };
  const hidden = { slug: 'codex-auto-review', visibility: 'hide' };
  const cache = (fields) => writeFile(join(home, 'models_cache.json'), JSON.stringify({
    fetched_at: '2026-12-09T00:00:00Z', etag: '"e"', client_version: '0.162.1', identity: { account: 'someone' }, ...fields,
  }));

  test('reads the models list Codex cached, and nothing else from the file', async () => {
    const models = [listed, hidden];
    await cache({ models });
    await expect(readSeatModelCatalog(home, { version: '0.162.1' })).resolves.toEqual(models);
  });

  test.each([
    ['no file', null],
    ['a file that is not JSON', '{'],
    ['a file with no models list', JSON.stringify({ models: 'none' })],
  ])('%s is no catalog', async (_label, text) => {
    if (text !== null) await writeFile(join(home, 'models_cache.json'), text);
    await expect(readSeatModelCatalog(home)).resolves.toBeNull();
  });

  // Codex merges a list that lists no model into its own catalog, each entry
  // replacing its own of the same name; the dry turn's override refuses an
  // empty one before Codex sends anything.
  test.each([
    ['an empty list', [], 'gpt-5.5'],
    ['a list with no listed model and none for the seat\'s', [hidden], 'gpt-5.5'],
    ['a list with no listed model, for a seat that names none', [hidden], null],
  ])('%s is no catalog', async (_label, models, model) => {
    await cache({ models });
    await expect(readSeatModelCatalog(home, { version: '0.162.1', model })).resolves.toBeNull();
  });

  // Codex runs a model on the entry whose name is the longest the model
  // starts with, or, for `<namespace>/<model>`, the one for the rest of it.
  test.each([
    ['the seat\'s model', 'gpt-5.5'],
    ['a dated name of it', 'gpt-5.5-2026-12-01'],
    ['it under one namespace', 'custom/gpt-5.5'],
  ])('a list with no listed model is read when it has an entry Codex picks for %s', async (_label, model) => {
    const seatEntry = { slug: 'gpt-5.5', visibility: 'hide', tool_mode: 'code_mode_only' };
    await cache({ models: [hidden, seatEntry] });
    await expect(readSeatModelCatalog(home, { version: '0.162.1', model })).resolves.toEqual([hidden, seatEntry]);
  });

  test.each([
    ['a name the entry\'s does not start', 'gpt-5'],
    ['two namespaces', 'a/b/gpt-5.5'],
    ['a name with a slash after the namespace', 'a/gpt-5.5/x'],
  ])('a list with no listed model and no entry Codex picks for %s is no catalog', async (_label, model) => {
    await cache({ models: [hidden, { slug: 'gpt-5.5', visibility: 'hide' }] });
    await expect(readSeatModelCatalog(home, { version: '0.162.1', model })).resolves.toBeNull();
  });

  // Codex's merge replaces an entry of the same name as it goes, so the last
  // of two is kept, where the first was; a list it runs on alone is left be.
  test('of two entries with one name in a list that lists no model, the last is read, where the first was', async () => {
    const first = { slug: 'gpt-5.5', visibility: 'hide', tool_mode: 'code_mode_only' };
    const last = { slug: 'gpt-5.5', visibility: 'hide', tool_mode: 'code_mode' };
    await cache({ models: [first, hidden, last] });
    await expect(readSeatModelCatalog(home, { version: '0.162.1', model: 'gpt-5.5' })).resolves.toEqual([last, hidden]);
  });

  test('a list that lists a model keeps two entries with one name as they are', async () => {
    const twice = [listed, { ...listed, experimental_supported_tools: [] }];
    await cache({ models: twice });
    await expect(readSeatModelCatalog(home, { version: '0.162.1' })).resolves.toEqual(twice);
  });

  test('a list that lists a model is read whatever the seat\'s model: it replaces Codex\'s own catalog', async () => {
    await cache({ models: [listed] });
    await expect(readSeatModelCatalog(home, { version: '0.162.1', model: 'gpt-5.5' })).resolves.toEqual([listed]);
  });

  // Codex skips a cache another version wrote, and fetches again.
  test.each([
    ['another version', '0.161.0', null],
    ['the same version with a pre-release part', '0.162.1-alpha.2', [listed]],
    ['no version to compare', null, [listed]],
  ])('a seat on %s', async (_label, version, expected) => {
    await cache({ models: [listed] });
    await expect(readSeatModelCatalog(home, { version })).resolves.toEqual(expected);
  });

  test('a cache with no version is skipped when the seat\'s is known', async () => {
    await cache({ models: [listed], client_version: undefined });
    await expect(readSeatModelCatalog(home, { version: '0.162.1' })).resolves.toBeNull();
  });

  test('no home is no catalog', async () => {
    await expect(readSeatModelCatalog(null)).resolves.toBeNull();
  });
});

// Codex's own pick, from codex-rs/models-manager (manager.rs) in 0.162.1, and
// measured offline on that binary: `gpt-5.5-2026-12-01` and `custom/gpt-5.5`
// were both sent with the tools of a hidden `gpt-5.5` entry.
describe('codexCatalogEntry', () => {
  const entry = (slug, more = {}) => ({ slug, ...more });
  const models = [entry('gpt-5'), entry('gpt-5.5'), entry('gpt-5.5-mini'), entry('other')];
  test.each([
    ['an exact name', 'gpt-5.5', 'gpt-5.5'],
    ['the longest name the model starts with', 'gpt-5.5-2026-12-01', 'gpt-5.5'],
    ['a longer one when it fits', 'gpt-5.5-mini-x', 'gpt-5.5-mini'],
    ['one namespace stripped when nothing else fits', 'custom/gpt-5.5-x', 'gpt-5.5'],
    ['a namespace of letters, digits, _ and -', 'my_org-2/gpt-5.5', 'gpt-5.5'],
  ])('%s', (_label, model, slug) => {
    expect(codexCatalogEntry(model, models)?.slug).toBe(slug);
  });

  test('a name the model starts with wins over the namespace retry', () => {
    expect(codexCatalogEntry('other/gpt-5.5', models)?.slug).toBe('other');
  });

  test('of two entries with the same name, the first', () => {
    const first = entry('gpt-5.5', { n: 1 });
    expect(codexCatalogEntry('gpt-5.5-x', [first, entry('gpt-5.5', { n: 2 })])).toBe(first);
  });

  test.each([
    ['no entry it starts with', 'claude-x'],
    ['two namespaces', 'a/b/gpt-5.5'],
    ['a slash after the namespace', 'custom/gpt-5.5/x'],
    ['a namespace with another character', 'my.org/gpt-5.5'],
    ['an empty namespace', '/gpt-5.5'],
    ['no model', null],
    ['an empty model', ''],
  ])('%s is no entry', (_label, model) => {
    expect(codexCatalogEntry(model, models)).toBeNull();
  });

  test('a list that is not one has no entry', () => {
    expect(codexCatalogEntry('gpt-5.5', null)).toBeNull();
  });
});

describe('catalogReplacesCodexOwn', () => {
  test.each([
    ['a list that lists a model', [{ slug: 'a', visibility: 'hide' }, { slug: 'b', visibility: 'list' }], true],
    ['a list that lists none', [{ slug: 'a', visibility: 'hide' }], false],
    ['no list', null, false],
  ])('%s', (_label, models, expected) => {
    expect(catalogReplacesCodexOwn(models)).toBe(expected);
  });
});

// The model a ChatGPT sign-in starts on with none named. Measured offline on
// codex-cli 0.162.1 with an API key: it skipped a model with
// `supported_in_api: false` for the next, failed "No models are available"
// when every one was, and ran on one named with `--model` either way.
describe('signedInDefaultModel', () => {
  const m = (slug, priority, more = {}) => ({
    slug, priority, visibility: 'list', supported_in_api: true, ...more,
  });
  test('the first listed model by priority, whatever the catalog\'s order', () => {
    expect(signedInDefaultModel([m('b', 2), m('a', 1), m('c', 3)])).toBe('a');
  });

  test('a model only a ChatGPT sign-in can use is kept', () => {
    expect(signedInDefaultModel([m('api', 2), m('chat-only', 1, { supported_in_api: false })])).toBe('chat-only');
  });

  test('a hidden model is passed over for a listed one', () => {
    expect(signedInDefaultModel([m('hidden', 1, { visibility: 'hide' }), m('listed', 2)])).toBe('listed');
  });

  test('with none listed, the first by priority', () => {
    expect(signedInDefaultModel([m('b', 2, { visibility: 'hide' }), m('a', 1, { visibility: 'hide' })])).toBe('a');
  });

  test('of equal priority, the catalog\'s order', () => {
    expect(signedInDefaultModel([m('first', 1), m('second', 1)])).toBe('first');
  });

  test.each([
    ['an empty list', []],
    ['no list', null],
    ['an entry with no name', [{ priority: 1, visibility: 'list' }]],
  ])('%s names none', (_label, models) => {
    expect(signedInDefaultModel(models)).toBeNull();
  });
});

describe('unmeasuredTools', () => {
  test('names each tool outside the measured set once, in order', () => {
    expect(unmeasuredTools(['exec_command', 'web_fetch', 'browser', 'web_fetch'])).toEqual(['web_fetch', 'browser']);
    expect(unmeasuredTools(MEASURED_PUBLIC_CODEX_TOOLS)).toEqual([]);
  });
});

describe('checkOfferedTools', () => {
  const runTurn = () => {};

  test('a Codex offering only measured tools passes', async () => {
    const read = jest.fn(async () => ['exec_command', 'tool_search']);
    await expect(checkOfferedTools({
      version: '0.162.1', model: 'gpt-5.5', runTurn, read,
    })).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ version: '0.162.1', model: 'gpt-5.5', runTurn }));
  });

  test('one unmeasured tool refuses, naming the tool, the version and the model', async () => {
    const read = async () => ['exec_command', 'web_fetch'];
    const error = await checkOfferedTools({
      version: '0.170.0', model: 'gpt-5.5', runTurn, read,
    }).catch((e) => e);
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.unmeasuredTools).toEqual(['web_fetch']);
    expect(error.message).toContain('Codex 0.170.0 offers gpt-5.5 a tool this seat has not been checked with: web_fetch');
  });

  test('the tools are read once per version and model, and seats starting together share the read', async () => {
    let release;
    const read = jest.fn(() => new Promise((resolve) => { release = () => resolve(['exec_command']); }));
    const both = Promise.all([
      checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read }),
      checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read }),
    ]);
    release();
    await both;
    await checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read });
    expect(read).toHaveBeenCalledTimes(1);
    // Another model, or another version, is read again and judged on its own
    // tools: neither reuses the approval above.
    const otherModel = jest.fn(async () => ['exec', 'web_fetch']);
    await expect(checkOfferedTools({ version: '0.162.1', model: 'gpt-6-astra', runTurn, read: otherModel }))
      .rejects.toMatchObject({ code: PUBLIC_CODEX_TOOLS_CODE, unmeasuredTools: ['web_fetch'] });
    const otherVersion = jest.fn(async () => ['exec_command', 'web_fetch']);
    await expect(checkOfferedTools({ version: '0.163.0', model: 'gpt-5.5', runTurn, read: otherVersion }))
      .rejects.toMatchObject({ code: PUBLIC_CODEX_TOOLS_CODE, unmeasuredTools: ['web_fetch'] });
    expect(otherModel).toHaveBeenCalledWith(expect.objectContaining({ version: '0.162.1', model: 'gpt-6-astra' }));
    expect(otherVersion).toHaveBeenCalledWith(expect.objectContaining({ version: '0.163.0', model: 'gpt-5.5' }));
    expect(read).toHaveBeenCalledTimes(1);
  });

  // F791: the seat's catalog, sandbox mode and effort are part of what was read.
  test('a seat\'s catalog is handed to the read, and a changed one is read again', async () => {
    const read = jest.fn(async () => ['exec_command']);
    const catalog = [{ slug: 'gpt-5.5', tool_mode: 'code_mode_only' }];
    const check = (extra) => checkOfferedTools({
      version: '0.162.1', model: 'gpt-5.5', runTurn, read, ...extra,
    });
    await check({ catalog });
    await check({ catalog: [{ ...catalog[0] }] });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ catalog }));
    await check({ catalog: [{ slug: 'gpt-5.5', tool_mode: 'code_mode' }] });
    await check({});
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][0].catalog).toBeNull();
  });

  test.each([
    ['sandbox mode', { sandboxMode: 'workspace' }, { sandboxMode: 'bwrap' }],
    ['effort', { effort: 'low' }, { effort: 'high' }],
  ])('another %s is read again', async (_label, first, second) => {
    const read = jest.fn(async () => ['exec_command']);
    await checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read, ...first });
    await checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read, ...first });
    await checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read, ...second });
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('a tool the catalog brings is refused, and the refusal says so', async () => {
    const read = async () => ['exec', 'send_user_message_async'];
    const error = await checkOfferedTools({
      version: '0.162.1', model: 'gpt-6.1-sol', runTurn, read, catalog: [{ slug: 'gpt-6.1-sol' }],
    }).catch((e) => e);
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.unmeasuredTools).toEqual(['send_user_message_async']);
    expect(error.message).toContain('with the model catalog its ChatGPT sign-in fetched, Codex 0.162.1 offers '
      + 'gpt-6.1-sol a tool this seat has not been checked with: send_user_message_async.');
    expect(error.message).toContain('Give the agent a model whose tools were measured, run it on an API key, '
      + 'or update the Commonly CLI');
  });

  // F796: a microVM guest's dry turn boots a VM, so it takes a longer limit,
  // and its refusal names the one way its Codex changes.
  test('a timeout is handed to the read, and a guest\'s refusal says the CLI pins its Codex', async () => {
    const read = jest.fn(async () => ['exec_command', 'web_fetch']);
    const error = await checkOfferedTools({
      version: '0.172.0 (microVM guest)', model: 'gpt-5.5', runTurn, read, sandboxMode: 'microvm', timeoutMs: 300000, guest: true,
    }).catch((e) => e);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 300000 }));
    expect(error.code).toBe(PUBLIC_CODEX_TOOLS_CODE);
    expect(error.message).toContain('Codex 0.172.0 (microVM guest) offers gpt-5.5 a tool this seat has not been checked with: web_fetch.');
    expect(error.message).toContain('The microVM runs the Codex version this Commonly CLI pins: update the Commonly CLI');
    expect(error.message).not.toContain('Install a Codex version');
  });

  test('a seat that stops ends its own wait, and the read goes on for another seat', async () => {
    let release;
    const read = jest.fn(() => new Promise((resolve) => { release = () => resolve(['exec_command']); }));
    const stopping = new AbortController();
    const stopped = checkOfferedTools({
      version: '0.162.1', model: 'gpt-5.5', runTurn, read, signal: stopping.signal,
    });
    const staying = checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read });
    const reason = new Error('seat stopped');
    stopping.abort(reason);
    await expect(stopped).rejects.toBe(reason);
    release();
    await expect(staying).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('a seat already stopped is not checked', async () => {
    const read = jest.fn(async () => ['exec_command']);
    const stopping = new AbortController();
    const reason = new Error('seat stopped');
    stopping.abort(reason);
    await expect(checkOfferedTools({
      version: '0.162.1', model: 'gpt-5.5', runTurn, read, signal: stopping.signal,
    })).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
  });

  test('a refusal is remembered too, so a later turn is refused without a dry turn', async () => {
    const read = jest.fn(async () => ['web_fetch']);
    for (let turn = 0; turn < 2; turn += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(checkOfferedTools({ version: '0.170.0', model: 'gpt-5.5', runTurn, read }))
        .rejects.toMatchObject({ code: PUBLIC_CODEX_TOOLS_CODE });
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('a read that failed is forgotten, so the next turn reads again', async () => {
    const read = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('could not read'), { code: PUBLIC_CODEX_TOOLS_CODE }))
      .mockResolvedValueOnce(['exec_command']);
    await expect(checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read }))
      .rejects.toMatchObject({ code: PUBLIC_CODEX_TOOLS_CODE });
    await expect(checkOfferedTools({ version: '0.162.1', model: 'gpt-5.5', runTurn, read })).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('publicCodexToolsError', () => {
  test('names several tools', () => {
    const error = publicCodexToolsError({ version: '0.170.0', model: null, tools: ['a', 'b'] });
    expect(error.message).toContain('Codex 0.170.0 offers tools this seat has not been checked with: a, b.');
    expect(error.message).toContain('Updating the Commonly CLI helps only if');
  });

  const works = MEASURED_CODEX_VERSIONS.at(-1);

  test.each([['older', '0.170.0'], ['newer', '0.190.0'], ['newer alpha', '0.190.0-alpha.2']])(
    'on an %s version that was not measured, it names the newest one that was', (_label, version) => {
      const error = publicCodexToolsError({ version, model: null, tools: ['a'] });
      expect(error.workingVersion).toBe(works);
      expect(error.message).toContain(`Install Codex ${works}`);
      expect(error.message).toContain(`${NPM} install -g @openai/codex@${works}`);
      expect(error.message).toContain(`checked with Codex ${version}.`);
    },
  );

  test.each(MEASURED_CODEX_VERSIONS)('on %s, which was measured, it names the model instead', (version) => {
    const error = publicCodexToolsError({ version, model: 'gpt-9', tools: ['a'] });
    expect(error.workingVersion).toBeUndefined();
    expect(error.message).toContain('Give the agent a model whose tools were measured');
    expect(error.message).not.toContain('@openai/codex');
  });

  // Public seats on native Windows run the microVM's Codex.
  (process.platform === 'win32' ? describe.skip : describe)('names the codex the seat starts, and what replaces that one', () => {
    let root;
    beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'commonly-codex-hint-'))); });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    // `codex` in `<root>/<dir>`, a link to `target` when one is given.
    const put = async (dir, target) => {
      const link = join(root, dir, 'codex');
      const file = target ? join(root, target) : link;
      await Promise.all([dirname(link), dirname(file)].map((folder) => mkdir(folder, { recursive: true })));
      await writeFile(file, '#!/bin/sh\n', { mode: 0o755 });
      if (target) await symlink(file, link);
      return link;
    };
    const refusal = (dirs, platform = 'darwin') => publicCodexToolsError({
      version: '0.190.0', model: null, tools: ['a'], path: dirs.map((dir) => join(root, dir)).join(':'), platform,
    }).message;
    const npm = `${NPM} install -g @openai/codex@${works}`;
    const installers = '.codex/packages/standalone/releases/0.190.0-aarch64-apple-darwin/bin/codex';

    test('an npm copy is replaced under its own prefix', async () => {
      const codex = await put('node/bin', 'node/lib/node_modules/@openai/codex/bin/codex.js');
      expect(refusal(['node/bin'])).toContain(`This agent starts ${codex}. Replace it with Codex ${works}, `
        + `the newest version this Commonly CLI was checked with (${npm} --prefix '${join(root, 'node')}'), then start the agent again.`);
    });

    test('that prefix reaches npm whole, with a space and a quote in it', async () => {
      await put("it's node/bin", "it's node/lib/node_modules/@openai/codex/bin/codex.js");
      const command = /\((npm install .*)\), then start/.exec(refusal(["it's node/bin"]).replaceAll(NPM, 'npm'))[1];
      const { stdout } = spawnSync('/bin/sh', ['-c', `npm() { for a; do echo "$a"; done; }; ${command}`], { encoding: 'utf8' });
      expect(stdout.split('\n').slice(-3)).toEqual(['--prefix', join(root, "it's node"), '']);
    });

    test('a copy from OpenAI\'s installer is replaced by that installer, with an npm copy behind it', async () => {
      const codex = await put('.local/bin', installers);
      await put('node/bin', 'node/lib/node_modules/@openai/codex/bin/codex.js');
      const message = refusal(['.local/bin', 'node/bin']);
      expect(message).toContain(`This agent starts ${codex}. Replace it with Codex ${works}, `);
      expect(message).toContain(`(curl -fsSL https://chatgpt.com/codex/install.sh | sh -s -- --release ${works})`);
      expect(message).not.toContain(NPM);
    });

    test.each([
      ['from OpenAI\'s installer on Linux, whose sandbox can\'t run it', installers, 'linux'],
      ['from Homebrew', 'homebrew/Caskroom/codex/0.190.0/codex-aarch64-apple-darwin', 'darwin'],
      ['of its own', null, 'darwin'],
    ])('a copy %s makes way for npm\'s', async (_label, target, platform) => {
      const codex = await put('bin', target);
      expect(refusal(['bin'], platform)).toContain(`This agent starts ${codex}. Remove that copy `
        + `(from Homebrew: brew uninstall --cask codex) and install Codex ${works}, `
        + `the newest version this Commonly CLI was checked with (${npm}), then start the agent again.`);
    });

    test('the start check passes on the PATH the seat\'s turn runs with', async () => {
      const codex = await put('bin');
      await expect(checkOfferedTools({
        version: '0.190.0', model: null, runTurn: async () => {}, read: async () => ['web_fetch'], path: join(root, 'bin'),
      })).rejects.toThrow(`This agent starts ${codex}.`);
    });
  });
});

afterEach(() => forgetOfferedTools());
