import http from 'http';
import https from 'https';

import { CONNECT_CODE_PATTERN } from './connect-code.js';
import { installedCliVersion } from './update-check.js';

// F840: of 18 people who never connected an agent, we couldn't tell whose
// command had run. A run that stops on an old Node, a refused code, a name
// clash or a failed first call left nothing the page could show. So the
// page's line (`agent run --connect <code>`) says it started, as its first
// act, and why it stopped if it stops before first contact.
//
// Fixed values only: a stage, a reason from the list below, the platform and
// Node's major version, against the code in the line. Never a name, an address
// or error text. Any DO_NOT_TRACK value but 0/false, or COMMONLY_TELEMETRY=0,
// turns it off, as in setup-report.js.
//
// It uses node:http(s) and not fetch: a Node without fetch is one of the stops
// it has to report.
export const RUN_STOP_REASONS = Object.freeze([
  'node-too-old', 'code-refused', 'name-clash', 'server-unreachable', 'first-call-failed',
]);

const switchedOff = (env) => {
  const dnt = String(env.DO_NOT_TRACK || '').trim().toLowerCase();
  return Boolean(dnt && dnt !== '0' && dnt !== 'false') || env.COMMONLY_TELEMETRY === '0';
};

const reportUrl = (instanceUrl) => {
  const typed = String((typeof instanceUrl === 'function' ? instanceUrl() : instanceUrl) || '').trim();
  const url = new URL(typed);
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash) return null;
  return new URL(`${typed.replace(/\/+$/, '')}/api/agents/runtime/run-report`);
};

// Settles on an answer, an error or the time limit, and never rejects.
const post = (url, payload, { timeoutMs, userAgent }) => new Promise((resolve) => {
  let request;
  const timer = setTimeout(() => { request?.destroy(); resolve(); }, timeoutMs);
  const done = () => { clearTimeout(timer); resolve(); };
  try {
    const body = JSON.stringify(payload);
    request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST',
      agent: false,
      // A non-default User-Agent: Cloudflare refuses some library defaults.
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': userAgent,
      },
    }, (response) => { response.destroy(); done(); });
    request.on('error', done);
    request.end(body);
  } catch {
    done();
  }
});

/**
 * Sends `started` at once, without anyone waiting on it, and returns
 * `{ stopped(reason) }`. `stopped` is awaited just before an exit, after the
 * person has been told, and holds that exit for `stopLimitMs` at most. With no
 * usable code or address both do nothing. Nothing here throws or prints.
 */
export const createRunReporter = ({
  instanceUrl,
  code,
  env = process.env,
  platform = process.platform,
  nodeVersion = process.version,
  timeoutMs = 2000,
  stopLimitMs = 2500,
} = {}) => {
  const typedCode = typeof code === 'string' ? code.trim() : '';
  let url = null;
  try {
    if (CONNECT_CODE_PATTERN.test(typedCode) && !switchedOff(env)) url = reportUrl(instanceUrl);
  } catch { /* no address to report to */ }
  if (!url) return { stopped: async () => {} };

  let userAgent = 'commonly-cli';
  try { userAgent = `commonly-cli/${installedCliVersion() || '0'}`; } catch { /* the bare name will do */ }
  const nodeMajor = Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10);
  const send = (stage, reason) => post(url, {
    code: typedCode,
    stage,
    ...(reason ? { reason } : {}),
    platform,
    ...(Number.isFinite(nodeMajor) ? { nodeMajor } : {}),
  }, { timeoutMs, userAgent });

  const started = send('started');
  return {
    stopped: async (reason) => {
      if (!RUN_STOP_REASONS.includes(reason)) return;
      let limit;
      await Promise.race([
        started.then(() => send('stopped', reason)),
        new Promise((resolve) => { limit = setTimeout(resolve, stopLimitMs); }),
      ]);
      clearTimeout(limit);
    },
  };
};

// The reason for a connect code that wasn't traded: no answer, or a refusal.
export const redeemStopReason = (refusal) => (
  { unreachable: 'server-unreachable', no_fetch: 'node-too-old' }[refusal] || 'code-refused'
);

// The page's line carries no COMMONLY_AGENT_TOKEN, so the bootstrap error's
// advice to check it gives this person nothing to do.
export const firstCallFailedLine = ({ refused = false } = {}) => (refused
  ? "Commonly didn't accept this agent's key. Get a new line from the Connect your own agent page."
  : "This agent's first call to Commonly failed. Check this computer is online, then run this line again. "
    + 'If it stops the same way, get a new line from the Connect your own agent page.');
