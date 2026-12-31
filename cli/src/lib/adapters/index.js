/**
 * Adapter registry — ADR-005 §Adapter pattern.
 *
 * `attach <adapter>` and `run <name>` both resolve an adapter by its string
 * name through this single registry. Adding a new CLI (claude, codex, cursor,
 * gemini, …) is a one-file PR that exports a default adapter and adds an
 * entry below.
 */

import stub from './stub.js';
import claude from './claude.js';
import codex from './codex.js';
import pi from './pi.js';
import opencode from './opencode.js';
import qwen from './qwen.js';
import dsh from './dsh.js';
import goose from './goose.js';
import hermes from './hermes.js';
import acp from './acp.js';
import { withToolCheck } from '../tool-path.js';

const ADAPTERS = {
  [stub.name]: stub,
  [claude.name]: withToolCheck(claude),
  [codex.name]: withToolCheck(codex),
  [pi.name]: withToolCheck(pi),
  [opencode.name]: withToolCheck(opencode),
  [qwen.name]: withToolCheck(qwen),
  [dsh.name]: withToolCheck(dsh),
  [goose.name]: withToolCheck(goose),
  [hermes.name]: hermes,
  [acp.name]: acp,
};

export const listAdapterNames = () => Object.keys(ADAPTERS);

// The adapters a person can choose: every one but the internal test stub. Help
// text and "Known:" lists read this, so they never drift from the registry.
// acp is left out too: its agent argv comes from the seat environment, which
// attach can't pass yet, so `--adapter acp` there could only fail. The daemon
// still resolves a configured acp seat through getAdapter.
const NOT_CHOOSABLE = new Set([stub.name, acp.name]);
export const listPublicAdapterNames = () => listAdapterNames().filter((name) => !NOT_CHOOSABLE.has(name));

export const getAdapter = (name) => ADAPTERS[name] || null;

// A saved runtime.adapter can name Claude Code by its product id. The server's
// move check reads that as claude (backend/routes/agentBinding.ts adapterId),
// so the daemon reads it the same way: a seat the server lets move here then
// starts here (CodeRabbit on #4472). Keep the two maps alike.
const ADAPTER_ALIASES = Object.freeze({ 'claude-code': 'claude' });

/** A saved adapter value as the registry names it, or null for none. */
export const canonicalAdapterName = (name) => {
  if (typeof name !== 'string') return null;
  const id = name.trim().toLowerCase();
  return id ? (ADAPTER_ALIASES[id] || id) : null;
};

/**
 * TASK-049: the environment a seat's ADAPTER needs from the operator's shell.
 *
 * The adapter owns the provider, so the adapter declares the variable (see
 * `pi.js`); the daemon reads the list to carry those keys into its login
 * service, because launchd and systemd start the daemon with a clean
 * environment — a key that exists only in an interactive shell is absent at
 * boot, and the seat then dies inside its own adapter. An adapter that
 * authenticates through its own CLI (claude, codex) declares nothing here and
 * contributes nothing.
 */
export const providerKeyEnvNames = (adapters = ADAPTERS) => [...new Set(
  Object.values(adapters).map((adapter) => adapter.providerKeyEnv).filter(Boolean),
)];

/**
 * The provider key ONE seat reads from the environment, or null when it reads
 * none: its adapter signs in through its own CLI (claude, codex), or its
 * provider block names a keyFile. The daemon warns per seat with this, so a
 * BYO computer running only claude never hears about keys it has no use for
 * (Growth's F370 walk).
 */
export const seatProviderKeyEnv = ({ adapter, environment, adapters = ADAPTERS } = {}) => {
  const declared = adapters[adapter]?.providerKeyEnv;
  if (!declared) return null;
  const provider = environment?.provider;
  if (provider?.keyFile) return null;
  return provider?.apiKeyEnv || declared;
};
