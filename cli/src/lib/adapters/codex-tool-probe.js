// Which built-in tools a public Codex seat is offered, read from the real binary
// before the seat answers anyone (F769).
//
// PUBLIC_BUILTIN_TOOL_FLAGS in codex.js turns tools off by name, so a tool a
// later Codex release adds is offered to strangers until someone measures it.
// There is no allowlist flag to close that gap. So, once per Codex version and
// model, the adapter runs one dry turn through its own public spawn against a
// model stub on loopback, and reads the tool list Codex sends. A name outside
// the measured set refuses the seat's turns until it is measured, and the
// refusal names the tool and the version. A release at or above the public
// floor (PUBLIC_CODEX_MIN_VERSION) that offers the same tools runs with no
// change here, whatever its version number.
//
// The dry turn uses an API key that only the stub accepts, so it measures the
// API-key route. Proxy variables point at the stub too: it refuses CONNECT, the
// tunnel to any other host, and answers only a POST ending in /responses.
// Nothing leaves this computer. It has one MCP server, a stub
// with one tool, because every real seat has Commonly's and Codex adds built-ins
// when a seat has any (tool_search, the MCP resource tools).
//
// A seat signed in with ChatGPT runs on the model catalog its Codex fetched
// from ChatGPT and cached as models_cache.json in its Codex home, and the
// catalog decides tools per model (tool_mode, experimental_supported_tools and
// others). It can change with no Codex release. The API-key route ignores a
// cached or served catalog, so the dry turn is handed the seat's own through
// `-c model_catalog_json` (measured on codex-cli 0.162.1: a catalog turning
// gpt-5.5 to code mode brought `exec` and the gpt-6 tools into the dry turn).
// A changed catalog changes the cache key, so it is read again (F791).

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import {
  mkdtemp, mkdir, readFile, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NPM } from '../cli-hint.js';
import { resolveOnPath } from '../resolve-on-path.js';

// The Codex versions the set below was measured on, oldest first. A refusal on
// any other version names the newest of these, since it is known to work.
export const MEASURED_CODEX_VERSIONS = Object.freeze(['0.159.3', '0.162.1', '0.180.0']);

// Every built-in tool a public seat was offered, measured on those versions
// through this adapter's public flags, with an MCP server, for gpt-5.5, gpt-5.6
// and gpt-6 models (adapters.codex.public-tools.test.mjs). gpt-6 models nest
// some tools under `exec`; those are read by running `exec` once in the dry
// turn. The `collaboration.*` tools are listed, but the thread cap stops them
// starting an agent (see PUBLIC_BUILTIN_TOOL_FLAGS). tool_search finds the
// seat's MCP tools; the MCP resource tools read what its MCP servers publish.
export const MEASURED_PUBLIC_CODEX_TOOLS = Object.freeze([
  // gpt-5.5 and gpt-5.6
  'apply_patch', 'exec_command', 'view_image', 'write_stdin',
  // with an MCP server: every model, nested under exec on gpt-6; tool_search on gpt-5.5
  'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource', 'tool_search',
  // gpt-6, top level
  'clock.sleep', 'collaboration.followup_task', 'collaboration.interrupt_agent',
  'collaboration.list_agents', 'collaboration.send_message', 'collaboration.spawn_agent',
  'collaboration.wait_agent', 'exec', 'request_user_input_async', 'wait',
  // gpt-6, nested under exec
  'clock__curr_time',
  // gpt-6.2 and later. The model's own catalog entry brings it, so no setting
  // turns it off. It writes the message to Codex's own output and returns at
  // once: no file but Codex's record of the turn, no connection, no other
  // session. A seat posts a turn's last message, so a message sent this way is
  // the answer if nothing follows it, and otherwise nobody sees it.
  'send_message_to_user_async',
]);

export const PUBLIC_CODEX_TOOLS_CODE = 'public_codex_tools';

// A probe run is a few seconds of Codex start-up; one is enough per version.
const PROBE_TIMEOUT_MS = 60000;

// The script the dry turn runs through `exec`, when a model has it: it prints
// the names of the tools nested inside.
const LIST_NESTED = 'text(JSON.stringify(Object.keys(tools)))';
const LIST_CALL_ID = 'commonly-tool-probe';

// The dry turn's API key, which only the stub takes. A microVM dry turn
// reaches the stub through the host proxy, which scrubs its key from every
// response, so the key must appear nowhere in what the stub sends. It once
// equalled the listing's call id: Codex got `[redacted]` as the id, and the
// listing's output never matched.
export const TOOL_CHECK_KEY = 'commonly-tool-check-key';

// The stub MCP server's one tool. Codex offers it under a name of its own
// making (`mcp__commonly.commonly_tool_probe`, `mcp__commonly__commonly_tool_probe`),
// so any offered name holding it is the stub's, not a built-in.
const PROBE_MCP_TOOL = 'commonly_tool_probe';
const PROBE_MCP_SERVER = `let buffer = '';
process.stdin.on('data', (data) => {
  buffer += data;
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message;
    if (id === undefined) continue;
    const result = method === 'initialize'
      ? { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'commonly', version: '0' } }
      : method === 'tools/list'
        ? { tools: [{ name: '${PROBE_MCP_TOOL}', description: 'Unused.', inputSchema: { type: 'object' } }] }
        : {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  }
});
`;

const builtIn = (names) => names.filter((name) => !name.includes(PROBE_MCP_TOOL));

// How far the `exec` listing got, for the log of a check that couldn't read it.
// What it printed is the stub's own script running, so it holds no secret.
const listingOutcome = (requests, listed) => {
  if (requests.length < 2) return 'Codex sent nothing after asking exec to list them';
  if (!listed) {
    // What it sent instead, by kind and call id only, never content.
    const last = (requests.at(-1)?.input || []).slice(-5)
      .map((item) => [item?.type || 'message', item?.name, item?.call_id].filter(Boolean).join(' '));
    return `Codex answered without the listing's output, in ${requests.length - 1} more request(s), `
      + `the last ending with: ${last.join(', ') || 'nothing'}`;
  }
  const text = (Array.isArray(listed.output) ? listed.output : [listed.output])
    .map((part) => (typeof part === 'string' ? part : part?.text))
    .filter((part) => typeof part === 'string')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `the listing printed ${text ? JSON.stringify(text.slice(0, 300)) : 'nothing'}`;
};

/** Every tool name a Responses request offers, with namespaces as `ns.name`. */
export const offeredToolNames = (body) => {
  const name = (tool) => (tool?.type === 'namespace'
    ? (tool.tools || []).flatMap((inner) => (tool.name === 'functions'
      ? name(inner)
      : name(inner).map((innerName) => `${tool.name}.${innerName}`)))
    : [tool?.name || tool?.type].filter(Boolean));
  const additional = (body?.input || [])
    .filter((item) => item?.type === 'additional_tools')
    .flatMap((item) => item.tools || []);
  return [...(body?.tools || []), ...additional].flatMap(name);
};

// The names the `exec` listing printed, or null when the output isn't one: a
// JSON array of strings, the last one in the output text.
export const nestedToolNames = (output) => {
  const texts = (Array.isArray(output) ? output : [output])
    .map((part) => (typeof part === 'string' ? part : part?.text))
    .filter((text) => typeof text === 'string');
  for (const text of texts.reverse()) {
    const arrays = text.match(/\[[^[\]]*\]/g) || [];
    for (const candidate of arrays.reverse()) {
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
      } catch { /* not this one */ }
    }
  }
  return null;
};

const sse = (res, id, items) => {
  const events = [
    { type: 'response.created', response: { id } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
};

const done = { type: 'message', role: 'assistant', id: 'done', content: [{ type: 'output_text', text: 'done' }] };

// The model stub: it records what Codex sends, asks `exec` for its nested tools
// when the first request offers it, and otherwise ends the turn.
const startStub = async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !/\/responses$/.test(req.url || '')) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* recorded as null */ }
      requests.push(body);
      const askNested = requests.length === 1 && offeredToolNames(body).includes('exec');
      sse(res, `probe-${requests.length}`, askNested
        ? [{ type: 'custom_tool_call', call_id: LIST_CALL_ID, namespace: 'functions', name: 'exec', input: LIST_NESTED }]
        : [done]);
    });
  });
  // A tunnel Codex opens through the proxy variables is refused.
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
};

const probeFailure = (version, model, why) => {
  const error = new Error(`public seat refused this turn: could not read which tools Codex ${version || '(unknown)'} `
    + `offers${model ? ` ${model}` : ''} (${why}). It is checked before a public seat answers anyone.`);
  error.code = PUBLIC_CODEX_TOOLS_CODE;
  error.unmeasuredTools = [];
  return error;
};

// A setup step that failed is a check that couldn't run, retried like any
// other failed read. A raw ENOENT would be read as a missing binary and wait
// behind the 15-minute circuit (CodeRabbit on #4543). Only the error's code is
// named: its message holds the scratch path.
const setupFailure = (version, model, step, error) => Object.assign(
  probeFailure(version, model, `${step}: ${error?.code || 'an unknown error'}`),
  { cause: error },
);

// Codex's pick of a catalog entry for a model (codex-rs/models-manager,
// manager.rs, 0.162.1): the longest slug the model starts with, the first of
// equal length, so `gpt-5.5-2026-12-01` runs on `gpt-5.5`'s entry. Failing
// that, the same for a model named `<namespace>/<model>`, with one namespace
// of ASCII letters, digits, `_` and `-`.
const longestPrefixEntry = (model, models) => {
  let best = null;
  for (const entry of models) {
    const slug = entry?.slug;
    if (typeof slug !== 'string' || !model.startsWith(slug)) continue;
    if (!best || slug.length > best.slug.length) best = entry;
  }
  return best;
};

export const codexCatalogEntry = (model, models) => {
  if (typeof model !== 'string' || !model || !Array.isArray(models)) return null;
  const entry = longestPrefixEntry(model, models);
  if (entry) return entry;
  const cut = model.indexOf('/');
  if (cut < 0) return null;
  const suffix = model.slice(cut + 1);
  if (suffix.includes('/') || !/^[A-Za-z0-9_-]+$/.test(model.slice(0, cut))) return null;
  return longestPrefixEntry(suffix, models);
};

/** A fetched list that lists a model: Codex runs on it alone, in place of its own. */
export const catalogReplacesCodexOwn = (models) => Array.isArray(models)
  && models.some((entry) => entry?.visibility === 'list');

/**
 * The model a Codex signed in with ChatGPT starts on when the seat names none
 * (models-manager, 0.162.1: build_available_models, then
 * mark_default_by_picker_visibility): the catalog in order of `priority`, the
 * first one it lists, or the first if it lists none. A ChatGPT sign-in keeps
 * every model. An API key keeps only those with `supported_in_api`, so the dry
 * turn left to pick would start on another, or on none ("No models are
 * available"), and is told this one instead (CodeRabbit on #4558).
 */
export const signedInDefaultModel = (models) => {
  if (!Array.isArray(models)) return null;
  const rank = (entry) => (Number.isFinite(entry?.priority) ? entry.priority : 0);
  const ordered = models.map((entry, at) => ({ entry, at }))
    .sort((a, b) => (rank(a.entry) - rank(b.entry)) || (a.at - b.at))
    .map(({ entry }) => entry);
  const pick = ordered.find((entry) => entry?.visibility === 'list') || ordered[0];
  return typeof pick?.slug === 'string' && pick.slug ? pick.slug : null;
};

/**
 * The model catalog a seat's Codex cached in its home (`models_cache.json`),
 * as its `models` list, or null when the seat's model runs on Codex's own
 * entry: no file, one that isn't JSON or has no list, one another Codex
 * version wrote, or one that neither lists a model nor has an entry Codex
 * would pick for the seat's (codexCatalogEntry). The dry turn then runs on
 * Codex's own catalog. Only `models` is kept; the file's other fields (the
 * account it was fetched for among them) are never copied.
 *
 * By Codex's own rules (codex-rs/models-manager, 0.162.1): it skips a cache
 * another version wrote, and fetches again (cache.rs). A fetched list that
 * lists a model replaces its own catalog (catalogReplacesCodexOwn), and the
 * dry turn is handed it whole (`model_catalog_json`). One that lists none is
 * merged into it, each entry replacing Codex's own of the same name
 * (manager.rs, apply_remote_models), and the seat's model runs on the entry
 * whose name is the longest the model starts with, from either list. That may
 * be the cached one or Codex's own, so the caller checks the model on both.
 * An empty list, which the dry turn's override refuses outright, is never
 * handed over.
 */
export const readSeatModelCatalog = async (codexHome, { version = null, model = null } = {}) => {
  if (!codexHome) return null;
  let text;
  try {
    text = await readFile(join(codexHome, 'models_cache.json'), 'utf8');
  } catch {
    return null;
  }
  let cached;
  try {
    cached = JSON.parse(text);
  } catch {
    return null;
  }
  const models = cached?.models;
  if (!Array.isArray(models)) return null;
  const replaces = catalogReplacesCodexOwn(models);
  if (!replaces && !codexCatalogEntry(model, models)) return null;
  // Codex compares its version without a pre-release part (client_version_to_whole).
  const whole = typeof version === 'string' ? version.split(/[-+]/)[0] : null;
  if (whole && cached.client_version !== whole) return null;
  return replaces ? models : lastOfEachName(models);
};

// Codex merges a list that lists no model into its own one entry at a time,
// each replacing the entry of its name already there, so of two with one name
// the last is kept, where the first was. The dry turn would pick the first.
const lastOfEachName = (models) => {
  const kept = [];
  const at = new Map();
  for (const entry of models) {
    const slug = entry?.slug;
    if (at.has(slug)) {
      kept[at.get(slug)] = entry;
    } else {
      at.set(slug, kept.length);
      kept.push(entry);
    }
  }
  return kept;
};

const catalogHash = (models) => (models
  ? createHash('sha256').update(JSON.stringify(models)).digest('hex').slice(0, 32)
  : '');

/**
 * Runs the dry turn and returns the built-in tool names Codex offered, top
 * level and nested. `runTurn({ env, root, timeoutMs, mcp, modelCatalog })`
 * is the adapter's own public spawn: `env` routes the model to the stub, `root`
 * is a scratch folder holding `workspace`, `mcp` is the stub MCP server to
 * declare, and `modelCatalog` is the path of the seat's catalog, or null.
 * `catalog` is that catalog's `models` list. `scratchParent` is where the
 * folder is made, and `startModelStub` starts the model stub (tests replace it).
 */
export const readOfferedTools = async ({
  runTurn, version, model, timeoutMs = PROBE_TIMEOUT_MS, path, node = process.execPath, scratchParent = tmpdir(),
  startModelStub = startStub, catalog = null,
}) => {
  // The folder first, so a failure making it leaves no stub listening.
  const root = await mkdtemp(join(scratchParent, 'commonly-codex-tool-probe-')).catch((error) => {
    throw setupFailure(version, model, 'its scratch folder could not be made', error);
  });
  let stub = null;
  const modelCatalog = catalog ? join(root, 'catalog.json') : null;
  try {
    stub = await startModelStub().catch((error) => {
      throw setupFailure(version, model, 'its model stub could not start', error);
    });
    try {
      await Promise.all(['workspace', 'home', 'operator'].map((dir) => mkdir(join(root, dir))));
      await writeFile(
        join(root, 'operator', 'auth.json'),
        JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: TOOL_CHECK_KEY }),
      );
      await writeFile(join(root, 'mcp.mjs'), PROBE_MCP_SERVER);
      if (modelCatalog) await writeFile(modelCatalog, JSON.stringify({ models: catalog }));
    } catch (error) {
      throw setupFailure(version, model, 'the dry turn\'s files could not be written', error);
    }
    const mcp = [{ name: 'commonly', transport: 'stdio', command: [node, join(root, 'mcp.mjs')] }];
    const env = {
      PATH: path ?? process.env.PATH,
      HOME: join(root, 'home'),
      TMPDIR: tmpdir(),
      CODEX_HOME: join(root, 'operator'),
      OPENAI_BASE_URL: `${stub.url}/v1`,
      HTTPS_PROXY: stub.url,
      HTTP_PROXY: stub.url,
      ALL_PROXY: stub.url,
      NO_PROXY: '127.0.0.1,localhost',
    };
    try {
      await runTurn({
        env, root, timeoutMs, mcp, modelCatalog,
      });
    } catch (error) {
      // A turn that sent its requests and then failed still showed its tools.
      if (stub.requests.length === 0) throw probeFailure(version, model, error?.message || 'the dry turn failed');
    }
    const [first] = stub.requests;
    if (!first) throw probeFailure(version, model, 'Codex sent no request');
    const top = offeredToolNames(first);
    if (!top.includes('exec')) return builtIn(top);
    const listed = stub.requests.slice(1)
      .flatMap((body) => body?.input || [])
      .find((item) => item?.call_id === LIST_CALL_ID && /output/.test(String(item?.type)));
    const nested = listed ? nestedToolNames(listed.output) : null;
    if (!nested) {
      throw Object.assign(
        probeFailure(version, model, `the tools nested under exec could not be listed: ${listingOutcome(stub.requests, listed)}`),
        { offered: builtIn(top) },
      );
    }
    return builtIn([...top, ...nested]);
  } finally {
    // A close that fails must not replace the turn's own outcome, nor skip the rm.
    try {
      await stub?.close();
    } catch { /* the listener goes with the process */ }
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
};

/** The offered names that were never measured, in order, once each. */
export const unmeasuredTools = (names, measured = MEASURED_PUBLIC_CODEX_TOOLS) => {
  const known = new Set(measured);
  return [...new Set(names)].filter((name) => !known.has(name));
};

// Where npm and OpenAI's own installer keep the Codex their `codex` links to.
const FROM_NPM = /^(.+)\/lib\/node_modules\/@openai\/codex\//;
const FROM_INSTALLER = /\/packages\/standalone\/releases\//;

// How to get `version` where a seat with this PATH starts Codex from. It starts
// the first `codex` there, so a copy installed another way can land behind that
// one and change nothing: the file is named, with the command that replaces it.
const installCodexHint = (version, path, platform) => {
  const which = `Codex ${version}, the newest version this Commonly CLI was checked with`;
  const npm = `${NPM} install -g @openai/codex@${version}`;
  const file = resolveOnPath('codex', path);
  if (!file) return `Install ${which} (${npm})`;
  let real = file;
  try { real = realpathSync(file); } catch { /* gone since: named as found */ }
  const starts = `This agent starts ${file}.`;
  const prefix = FROM_NPM.exec(real)?.[1];
  // That copy's own prefix, whichever npm runs the command.
  if (prefix) return `${starts} Replace it with ${which} (${npm} --prefix '${prefix.replaceAll("'", "'\\''")}')`;
  // On a Mac only: a Linux sandbox can't run that installer's copy (F832).
  if (platform === 'darwin' && FROM_INSTALLER.test(real)) {
    return `${starts} Replace it with ${which} (curl -fsSL https://chatgpt.com/codex/install.sh | sh -s -- --release ${version})`;
  }
  return `${starts} Remove that copy (from Homebrew: brew uninstall --cask codex) and install ${which} (${npm})`;
};

/** `path` is the PATH the seat's turn finds `codex` on. */
export const publicCodexToolsError = ({
  version, model, tools, catalog = false, guest = false, path, platform = process.platform,
}) => {
  // On a version that was measured the tool comes with the model, so another
  // Codex wouldn't help. On any other, the newest measured one is named.
  const works = guest || MEASURED_CODEX_VERSIONS.includes(version) ? null : MEASURED_CODEX_VERSIONS.at(-1);
  const error = new Error('public seat refused this turn: '
    + `${catalog ? 'with the model catalog its ChatGPT sign-in fetched, ' : ''}`
    + `Codex ${version} offers ${model ? `${model} ` : ''}`
    + `${tools.length === 1 ? 'a tool' : 'tools'} this seat has not been checked with: ${tools.join(', ')}. `
    + 'A public seat answers strangers, so it runs only with tools that were measured. '
    + (guest
      // The microVM runs the Codex this CLI pins, so only a CLI update changes it.
      ? 'The microVM runs the Codex version this Commonly CLI pins: update the Commonly CLI, or give the agent '
        + 'a model whose tools were measured, then start it again.'
      : works
        ? `${installCodexHint(works, path, platform)}, then start the agent again. `
          + `Updating the Commonly CLI helps only if the new one was checked with Codex ${version}.`
        : catalog
          // The tool may come from the catalog or from Codex itself.
          ? 'Give the agent a model whose tools were measured, run it on an API key, or update the Commonly CLI, '
            + 'then start it again.'
          : 'Give the agent a model whose tools were measured, or update the Commonly CLI, then start it again.'));
  error.code = PUBLIC_CODEX_TOOLS_CODE;
  error.unmeasuredTools = tools;
  if (works) error.workingVersion = works;
  return error;
};

// Per process: the tools read for each Codex version and model, and the read
// in flight, so seats starting together share one dry turn. Kept in memory
// only, never on disk, where a seat's own shell might reach it. A read that
// failed is forgotten, so the next turn asks again.
const offered = new Map();

// The caller's own wait, ended by its signal. The dry turn is shared by the
// seats waiting on it, so one seat stopping doesn't stop it; its own timeout
// (PROBE_TIMEOUT_MS) bounds it.
const untilAborted = (promise, signal) => {
  if (!signal) return promise;
  const cancelled = () => signal.reason || new Error('the tool check was cancelled');
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
};

/**
 * Throws a PUBLIC_CODEX_TOOLS_CODE error when this Codex offers a public seat a
 * tool outside the measured set, or when the tools can't be read. `catalog` is
 * the seat's model catalog (readSeatModelCatalog), or null for Codex's own;
 * `sandboxMode` and `effort` are the seat's, which the dry turn runs with.
 * `signal` ends this seat's wait.
 */
export const checkOfferedTools = async ({
  version, model, runTurn, path, read = readOfferedTools, measured = MEASURED_PUBLIC_CODEX_TOOLS,
  catalog = null, sandboxMode = null, effort = null, signal, timeoutMs, guest = false,
}) => {
  // A seat already stopped starts no dry turn.
  if (signal?.aborted) throw signal.reason || new Error('the tool check was cancelled');
  const key = [version, model || '', sandboxMode || '', effort || '', catalogHash(catalog)].join('\u0000');
  let names = offered.get(key);
  if (!names) {
    names = read({
      runTurn, version, model, path, catalog, timeoutMs,
    });
    offered.set(key, names);
    names.catch(() => { if (offered.get(key) === names) offered.delete(key); });
  }
  const tools = unmeasuredTools(await untilAborted(names, signal), measured);
  if (tools.length > 0) {
    throw publicCodexToolsError({
      version, model, tools, catalog: Boolean(catalog), guest, path,
    });
  }
};

/** For tests: forget every read. */
export const forgetOfferedTools = () => offered.clear();
