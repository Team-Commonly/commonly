// A small HTTP client for the backend. A request may carry a kill point.
import { randomInt, randomUUID } from 'node:crypto';

// The unit tests run the same cases against a stand-in, with the waits shortened.
export const pace = { factor: 1 };
export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms * pace.factor); });
// Each person and agent keeps one made-up address, so per-address limits never bind.
export const newAddress = () => `10.${randomInt(1, 250)}.${randomInt(1, 250)}.${randomInt(1, 250)}`;

export async function call(base, method, path, { token, body, ip, killId, killAt, client = 'commonly-kill-test/1', timeoutMs = 20000 } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': client };
  if (token) headers.authorization = `Bearer ${token}`;
  if (ip) { headers['cf-connecting-ip'] = ip; headers['x-forwarded-for'] = ip; }
  if (killId) headers['x-kill-id'] = killId;
  if (killAt) headers['x-kill-at'] = killAt;
  try {
    const response = await fetch(base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, ok: response.ok, json };
  } catch (error) {
    // The server went away, or never answered.
    return { status: 0, ok: false, json: null, error: error.cause?.code || error.name };
  }
}

/**
 * For setup steps, with every server up: retries a busy answer, then fails loudly.
 * `allow` lists refusals that are an answer too; with it the whole answer is returned.
 */
export async function must(base, method, path, { allow, ...options } = {}) {
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    last = await call(base, method, path, options);
    if (allow && (last.ok || allow.includes(last.status))) return last;
    if (last.ok) return last.json;
    if (last.status !== 429 && last.status !== 0 && last.status < 500) break;
    await sleep(1000 * (attempt + 1));
  }
  const reason = last.json?.error || last.json?.msg || last.json?.message || last.error || '';
  throw new Error(`setup: ${method} ${path.replace(/[a-f0-9]{24}/g, ':id')} answered ${last.status} ${reason}`);
}

export const newId = () => randomUUID();
