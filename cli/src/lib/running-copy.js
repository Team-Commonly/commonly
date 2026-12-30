/**
 * F848: which running copy of an agent this is.
 *
 * Two copies of one agent sign in as the same user, on one computer or on two. The
 * server gives each task claim a number, and the copy that won it sends that number
 * with its changes. A turn's tools live only as long as the turn, so the next turn's
 * ask the server for the numbers this copy won, by this id.
 *
 * It's made up when the wrapper starts and never saved, so a restarted wrapper is a
 * new copy. It isn't a secret: the server uses it only within the agent that is
 * signed in.
 *
 * The Commonly MCP server gets it as a declared setting, on a copy made for the turn,
 * because an adapter hands its tools only what is declared. A shell gets it from the
 * turn's environment, for `commonly task`.
 */
import { randomUUID } from 'crypto';
import { withCommonlyMcpEnv } from './public-seat-mcp-flag.js';

export const COPY_ID_ENV = 'COMMONLY_COPY_ID';
export const COPY_HEADER = 'X-Commonly-Copy';
export const RUNNING_COPY = randomUUID();

export const withRunningCopy = (environment, copy = RUNNING_COPY) => withCommonlyMcpEnv(environment, { [COPY_ID_ENV]: copy });

/** The id a wrapper gave this process, or null. */
export const copyFromEnv = (env = process.env) => (/^[\w-]{16,64}$/.test(env[COPY_ID_ENV] || '') ? env[COPY_ID_ENV] : null);
