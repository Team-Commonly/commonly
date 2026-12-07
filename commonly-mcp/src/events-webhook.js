/**
 * MCP Events webhook delivery: the pieces that talk to a client's callback URL.
 * The subscription state and the delivery loop live in ./events.js; this file
 * holds what must be exact or safe on its own:
 *
 * - `delivery.secret`: a Standard Webhooks symmetric secret, `whsec_` plus the
 *   base64 of 24 to 64 bytes. The client supplies it; we never make one.
 * - Signing: `v1,` + base64 HMAC-SHA256(secret, `<webhook-id>.<timestamp>.<body>`),
 *   over the exact body bytes we send. Several space-separated signatures
 *   while a rotated secret's grace window runs.
 * - The callback URL must be https. Its address is checked when we connect,
 *   not only when the client subscribed: the hostname is resolved, every
 *   address that isn't globally routable is refused (unless the operator
 *   allowed private callbacks), and the socket connects to the address that
 *   was checked, with the original hostname kept for TLS and the Host header,
 *   so DNS can't swap it in between. Redirects are never followed, and the
 *   request never goes through an HTTP proxy: a proxy would resolve the
 *   callback's hostname itself, where the check never sees it.
 * - Failures are reported only as the spec's categories (connection_refused,
 *   timeout, tls_error, http_4xx, http_5xx, challenge_failed), never with the
 *   endpoint's own response, so a callback URL can't be used as an oracle.
 *
 * Source: SEP-3415 Events extension, specification/beta/events/events.mdx in
 * modelcontextprotocol/ext-events (read 2026-12-07; unchanged since 11-20),
 * sections "Webhook-Based Delivery" and "Webhook security"; and the Standard
 * Webhooks spec (github.com/standard-webhooks/standard-webhooks).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { lookup as dnsLookup } from 'dns';
import https from 'https';
import net from 'net';

const SECRET_PREFIX = 'whsec_';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The secret's key bytes, or null when it isn't a valid `whsec_` secret. */
export const secretBytes = (secret) => {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) return null;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (!encoded || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
};

/** The `webhook-signature` value for one message, signed with each key given. */
export const signatureFor = (keys, webhookId, timestamp, body) => keys
  .map((key) => `v1,${createHmac('sha256', key).update(`${webhookId}.${timestamp}.`).update(body).digest('base64')}`)
  .join(' ');

/** A webhook-id: letters, digits, `_` and `-` only, never derived from the event. */
export const newWebhookId = (kind = '') => `msg_${kind ? `${kind}_` : ''}${randomBytes(16).toString('base64url')}`;

const blocked4 = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([address, prefix]) => blocked4.addSubnet(address, prefix, 'ipv4'));
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const blocked6 = new net.BlockList();
// Inside 2000::/3: TEREDO and other IETF assignments, documentation (RFC 3849
// and RFC 9637), 6to4.
[['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]].forEach(([address, prefix]) => blocked6.addSubnet(address, prefix, 'ipv6'));

/**
 * Is this address globally routable (IANA special-purpose registries)? An
 * IPv4-mapped IPv6 address is judged as its IPv4 address.
 */
export const isGlobalAddress = (address) => {
  const family = net.isIP(address);
  if (family === 4) return !blocked4.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isGlobalAddress(mapped[1]);
  return global6.check(address, 'ipv6') && !blocked6.check(address, 'ipv6');
};

class CallbackError extends Error {
  constructor(reason, message = reason) {
    super(message);
    this.reason = reason;
  }
}

/**
 * The `lookup` the socket uses: resolve, then refuse any answer that isn't
 * global (unless allowed). The socket connects only to addresses returned
 * here, so the check and the connection see the same address. Asked for all
 * (Node's dual-stack connect does that), it returns every address that
 * passed, so a v6 answer that won't connect still falls back to a v4 one.
 */
export const guardedLookup = ({ allowPrivate = false, resolve = dnsLookup } = {}) => (hostname, options, callback) => {
  resolve(hostname, { all: true }, (err, addresses) => {
    if (err) { callback(err); return; }
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
    const usable = list.filter((entry) => allowPrivate || isGlobalAddress(entry.address));
    if (!usable.length) {
      const refused = new Error('callback address is not globally routable');
      refused.code = 'ECONNREFUSED';
      callback(refused);
      return;
    }
    if (options?.all) {
      callback(null, usable);
      return;
    }
    const [first] = usable;
    callback(null, first.address, first.family);
  });
};

const reasonFor = (err) => {
  if (err instanceof CallbackError) return err.reason;
  const code = String(err?.code ?? '');
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || err?.name === 'TimeoutError') return 'timeout';
  if (/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL)/.test(code) || /certificate|TLS|SSL/i.test(String(err?.message))) {
    return 'tls_error';
  }
  return 'connection_refused';
};

const MAX_RESPONSE_BYTES = 4096;

// Callbacks never use Node's global agent. With NODE_USE_ENV_PROXY (or
// --use-env-proxy) and HTTPS_PROXY set, the global agent sends the request
// through the proxy as `CONNECT <hostname>:443`, so the proxy resolves the
// callback's name inside its own network and guardedLookup never runs. An
// agent of our own ignores the proxy environment. No keep-alive: every
// request resolves and checks the address afresh.
const directAgent = new https.Agent({ keepAlive: false });

/**
 * POST one signed body to an https callback. Resolves `{ status, text }` for
 * any HTTP answer (a redirect is an answer, not followed); rejects with
 * `{ reason }` for a connection that failed. `text` holds at most 4 KiB, and
 * only the verification handshake reads it: past that the connection is
 * dropped. `timeoutMs` bounds the whole exchange, not just a quiet socket, so
 * an endpoint that answers a byte at a time can't hold a delivery open.
 */
export const postToCallback = ({
  url, headers, body, timeoutMs = 5000, allowPrivate = false, resolve, signal, agent,
}) => new Promise((done, fail) => {
  let target;
  try {
    target = new URL(url);
  } catch {
    fail(new CallbackError('connection_refused', 'callback URL is not valid'));
    return;
  }
  if (target.protocol !== 'https:') {
    fail(new CallbackError('tls_error', 'callback URL is not https'));
    return;
  }
  // A host written as an address never reaches `lookup`, so it is checked here.
  const literal = target.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && !allowPrivate && !isGlobalAddress(literal)) {
    fail(new CallbackError('connection_refused', 'callback address is not globally routable'));
    return;
  }
  let settled = false;
  let deadline = null;
  const settle = (finish, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    finish(value);
  };
  const request = https.request(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers },
    lookup: guardedLookup({ allowPrivate, resolve }),
    timeout: timeoutMs,
    signal,
    agent: agent ?? directAgent,
  }, (response) => {
    const chunks = [];
    let size = 0;
    const answer = () => settle(done, { status: response.statusCode, text: Buffer.concat(chunks).toString('utf8') });
    response.on('data', (chunk) => {
      if (size < MAX_RESPONSE_BYTES) chunks.push(chunk.subarray(0, MAX_RESPONSE_BYTES - size));
      size += chunk.length;
      if (size >= MAX_RESPONSE_BYTES) {
        answer();
        request.destroy();
      }
    });
    response.on('end', answer);
    response.on('error', (err) => settle(fail, new CallbackError(reasonFor(err), err.message)));
  });
  const timedOut = () => {
    settle(fail, new CallbackError('timeout'));
    request.destroy();
  };
  deadline = setTimeout(timedOut, timeoutMs);
  request.on('timeout', timedOut);
  request.on('error', (err) => settle(fail, err instanceof CallbackError ? err : new CallbackError(reasonFor(err), err.message)));
  request.end(body);
});

/**
 * The category for an HTTP status that isn't a 2xx. The spec's categories
 * have none for 3xx: a redirect we don't follow is the receiver's setup, so
 * it counts with the 4xx answers.
 */
export const statusReason = (status) => (status >= 500 ? 'http_5xx' : 'http_4xx');

/** Did the endpoint echo the challenge? Constant-time on the nonce. */
export const echoesChallenge = (text, challenge) => {
  let echoed;
  try {
    echoed = JSON.parse(text)?.challenge;
  } catch {
    return false;
  }
  if (typeof echoed !== 'string') return false;
  const a = Buffer.from(echoed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
};
