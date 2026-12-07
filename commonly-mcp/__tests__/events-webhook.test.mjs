/**
 * The webhook callback path (src/events-webhook.js): the Standard Webhooks
 * secret and signature, the address guard, and POSTs to a real https server
 * on this machine. The hub's use of it is in events.test.mjs.
 */
import { execFileSync, spawn } from 'child_process';
import { createHmac } from 'crypto';
import fs from 'fs';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  echoesChallenge, guardedLookup, isGlobalAddress, newWebhookId, postToCallback, secretBytes, signatureFor, statusReason,
} from '../src/events-webhook.js';

const b64 = (n, fill = 1) => Buffer.alloc(n, fill).toString('base64');

describe('the whsec_ secret', () => {
  it('takes whsec_ plus the base64 of 24 to 64 bytes, and nothing else', () => {
    expect(secretBytes(`whsec_${b64(24)}`)).toHaveLength(24);
    expect(secretBytes(`whsec_${b64(64)}`)).toHaveLength(64);
    expect(secretBytes(`whsec_${b64(23)}`)).toBeNull();
    expect(secretBytes(`whsec_${b64(65)}`)).toBeNull();
    expect(secretBytes(b64(32))).toBeNull();
    expect(secretBytes(`whsk_${b64(32)}`)).toBeNull();
    expect(secretBytes(`whsec_${b64(32).slice(0, -1)}`)).toBeNull();
    expect(secretBytes(`whsec_${'a'.repeat(31)}!`)).toBeNull();
    expect(secretBytes('whsec_')).toBeNull();
    expect(secretBytes(undefined)).toBeNull();
    expect(secretBytes(42)).toBeNull();
  });
});

describe('signing', () => {
  it('matches the Standard Webhooks test vector', () => {
    // libraries/go/webhook_test.go in standard-webhooks/standard-webhooks.
    const key = secretBytes('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    expect(signatureFor([key], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'))
      .toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('signs with every key given, space-separated, over the exact body bytes', () => {
    const a = Buffer.alloc(32, 1);
    const b = Buffer.alloc(32, 2);
    const body = '{"x":"é"}';
    const one = (key) => `v1,${createHmac('sha256', key).update(`msg_1.5.${body}`).digest('base64')}`;
    expect(signatureFor([a, b], 'msg_1', 5, body)).toBe(`${one(a)} ${one(b)}`);
  });

  it('makes header-safe, unique webhook-ids, with the control type when there is one', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newWebhookId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^msg_[A-Za-z0-9_-]{16,}$/);
    expect(newWebhookId('verification')).toMatch(/^msg_verification_[A-Za-z0-9_-]+$/);
  });

  it('accepts an echoed challenge only when it is exactly the one sent', () => {
    expect(echoesChallenge('{"challenge":"abc"}', 'abc')).toBe(true);
    expect(echoesChallenge('{"challenge":"abd"}', 'abc')).toBe(false);
    expect(echoesChallenge('{"challenge":"abcd"}', 'abc')).toBe(false);
    expect(echoesChallenge('abc', 'abc')).toBe(false);
    expect(echoesChallenge('{"challenge":1}', '1')).toBe(false);
    expect(echoesChallenge('', 'abc')).toBe(false);
  });

  it('puts a status in its category', () => {
    expect(statusReason(404)).toBe('http_4xx');
    expect(statusReason(302)).toBe('http_4xx');
    expect(statusReason(500)).toBe('http_5xx');
    expect(statusReason(503)).toBe('http_5xx');
  });
});

describe('the address guard', () => {
  it.each([
    ['127.0.0.1', false], ['10.1.2.3', false], ['172.16.0.1', false], ['172.31.255.255', false],
    ['192.168.1.1', false], ['169.254.169.254', false], ['100.64.0.1', false], ['0.0.0.0', false],
    ['192.0.2.1', false], ['198.18.0.1', false], ['224.0.0.1', false], ['255.255.255.255', false],
    ['8.8.8.8', true], ['1.1.1.1', true], ['172.32.0.1', true],
    ['::1', false], ['::', false], ['fe80::1', false], ['fc00::1', false], ['fd12:3456::1', false],
    ['::ffff:127.0.0.1', false], ['::ffff:10.0.0.1', false], ['::ffff:8.8.8.8', true],
    ['2001:db8::1', false], ['2002::1', false], ['3fff::1', false], ['64:ff9b::a00:1', false],
    ['2606:4700:4700::1111', true], ['not-an-address', false], ['', false],
  ])('%s is global: %s', (address, global) => {
    expect(isGlobalAddress(address)).toBe(global);
  });

  const resolving = (answers) => (hostname, options, callback) => callback(null, answers);
  const lookup = (resolve, options = {}, allowPrivate = false) => new Promise((done) => {
    guardedLookup({ allowPrivate, resolve })('hooks.example', options, (err, address, family) => done({ err, address, family }));
  });

  it('refuses a name that resolves only to private addresses, and connects to the global one it checked', async () => {
    const privateOnly = await lookup(resolving([{ address: '10.0.0.7', family: 4 }, { address: '::1', family: 6 }]));
    expect(privateOnly.err).toMatchObject({ code: 'ECONNREFUSED' });
    const mixed = await lookup(resolving([{ address: '10.0.0.7', family: 4 }, { address: '93.184.216.34', family: 4 }]));
    expect(mixed).toEqual({ err: null, address: '93.184.216.34', family: 4 });
    const all = await lookup(resolving([
      { address: '2606:4700:4700::1111', family: 6 }, { address: 'fe80::1', family: 6 }, { address: '93.184.216.34', family: 4 },
    ]), { all: true });
    expect(all.address).toEqual([{ address: '2606:4700:4700::1111', family: 6 }, { address: '93.184.216.34', family: 4 }]);
    const allowed = await lookup(resolving([{ address: '10.0.0.7', family: 4 }]), {}, true);
    expect(allowed.address).toBe('10.0.0.7');
  });
});

describe('POSTs to the callback', () => {
  let dir;
  let cert;
  let key;
  const servers = [];

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-webhook-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    cert = fs.readFileSync(path.join(dir, 'cert.pem'));
    key = fs.readFileSync(path.join(dir, 'key.pem'));
  });
  afterAll(() => {
    for (const server of servers) server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A local https receiver; `answer(req, body, res)` writes the response. */
  const receiver = async (answer) => {
    const seen = [];
    const server = https.createServer({ key, cert }, (req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        answer(req, body, res);
      });
    });
    servers.push(server);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return { seen, port: server.address().port };
  };
  const trusting = () => new https.Agent({ ca: cert, keepAlive: false });
  const signed = {
    'webhook-id': 'msg_t', 'webhook-timestamp': '5', 'webhook-signature': 'v1,x', 'X-MCP-Subscription-Id': 'sub_1',
  };

  it('refuses http, and an address literal that is not global, before connecting', async () => {
    await expect(postToCallback({ url: 'http://hooks.example/x', body: '{}', headers: {} }))
      .rejects.toMatchObject({ reason: 'tls_error' });
    await expect(postToCallback({ url: 'https://127.0.0.1:1/x', body: '{}', headers: {} }))
      .rejects.toMatchObject({ reason: 'connection_refused', message: 'callback address is not globally routable' });
    await expect(postToCallback({ url: 'https://[::1]:1/x', body: '{}', headers: {} }))
      .rejects.toMatchObject({ reason: 'connection_refused', message: 'callback address is not globally routable' });
    await expect(postToCallback({ url: 'https://169.254.169.254/latest', body: '{}', headers: {} }))
      .rejects.toMatchObject({ reason: 'connection_refused' });
  });

  it('refuses a hostname that resolves to this machine unless private callbacks are allowed', async () => {
    const { seen, port } = await receiver((req, body, res) => { res.end('ok'); });
    await expect(postToCallback({
      url: `https://localhost:${port}/hook`, body: '{}', headers: signed, agent: trusting(),
    })).rejects.toMatchObject({ reason: 'connection_refused' });
    expect(seen).toHaveLength(0);
  });

  it('POSTs the exact body with the signed headers, keeping the hostname for TLS and Host', async () => {
    const { seen, port } = await receiver((req, body, res) => { res.writeHead(200); res.end('{"challenge":"c1"}'); });
    const body = '{"eventId":"e1","data":{"excerpt":"héllo"}}';
    const answer = await postToCallback({
      url: `https://localhost:${port}/hook?x=1`, body, headers: signed, allowPrivate: true, agent: trusting(),
    });
    expect(answer).toEqual({ status: 200, text: '{"challenge":"c1"}' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/hook?x=1', body });
    expect(seen[0].headers).toMatchObject({
      host: `localhost:${port}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'webhook-id': 'msg_t',
      'webhook-timestamp': '5',
      'webhook-signature': 'v1,x',
      'x-mcp-subscription-id': 'sub_1',
    });
  });

  it('never follows a redirect, and keeps at most 4 KiB of an answer', async () => {
    const { seen, port } = await receiver((req, body, res) => {
      if (req.url === '/moved') {
        res.writeHead(302, { location: `https://localhost:${req.socket.localPort}/elsewhere` });
        res.end();
        return;
      }
      res.writeHead(500);
      res.end('x'.repeat(10_000));
    });
    const moved = await postToCallback({
      url: `https://localhost:${port}/moved`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(),
    });
    expect(moved.status).toBe(302);
    expect(seen.map((s) => s.url)).toEqual(['/moved']);
    const big = await postToCallback({
      url: `https://localhost:${port}/big`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(),
    });
    expect(big.status).toBe(500);
    expect(big.text).toHaveLength(4096);
  });

  it('stops reading at 4 KiB and answers, even from an endpoint that never ends its response', async () => {
    const { port } = await receiver((req, body, res) => {
      res.writeHead(200);
      res.write('y'.repeat(8192));
      // ...and never ends.
    });
    const started = Date.now();
    const answer = await postToCallback({
      url: `https://localhost:${port}/`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(), timeoutMs: 3000,
    });
    expect(answer).toEqual({ status: 200, text: 'y'.repeat(4096) });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('times out the whole exchange, not just a quiet socket, so a drip of bytes cannot hold it open', async () => {
    const drips = [];
    const { port } = await receiver((req, body, res) => {
      res.writeHead(200);
      drips.push(setInterval(() => res.write('z'.repeat(50)), 100));
    });
    const started = Date.now();
    try {
      await expect(postToCallback({
        url: `https://localhost:${port}/`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(), timeoutMs: 600,
      })).rejects.toMatchObject({ reason: 'timeout' });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      drips.forEach(clearInterval);
    }
  });

  it('names a timeout, an untrusted certificate, and a refused connection by category only', async () => {
    const { port } = await receiver(() => { /* never answers */ });
    await expect(postToCallback({
      url: `https://localhost:${port}/slow`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(), timeoutMs: 100,
    })).rejects.toMatchObject({ reason: 'timeout' });
    const { port: other } = await receiver((req, body, res) => { res.end(); });
    await expect(postToCallback({
      url: `https://localhost:${other}/`, body: '{}', headers: signed, allowPrivate: true,
    })).rejects.toMatchObject({ reason: 'tls_error' });
    const closed = https.createServer({ key, cert });
    await new Promise((resolve) => { closed.listen(0, '127.0.0.1', resolve); });
    const closedPort = closed.address().port;
    await new Promise((resolve) => { closed.close(resolve); });
    await expect(postToCallback({
      url: `https://localhost:${closedPort}/`, body: '{}', headers: signed, allowPrivate: true, agent: trusting(),
    })).rejects.toMatchObject({ reason: 'connection_refused' });
  });
});

describe('an HTTP proxy in the environment', () => {
  // NODE_USE_ENV_PROXY is read when Node starts, so this runs in a child. Its
  // global agent is the control: it does go through the proxy. The callback
  // must not: through a proxy the proxy resolves the name, past the guard.
  it('never carries a callback, which is still resolved and refused by the guard', async () => {
    const lines = [];
    const proxy = net.createServer((socket) => {
      socket.once('data', (data) => { lines.push(data.toString('latin1').split('\r\n')[0]); socket.destroy(); });
    });
    await new Promise((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    const moduleUrl = new URL('../src/events-webhook.js', import.meta.url).href;
    const child = `
      import https from 'node:https';
      const { postToCallback } = await import(${JSON.stringify(moduleUrl)});
      const resolve = (hostname, options, callback) => {
        console.log('LOOKUP ' + hostname);
        callback(null, [{ address: '10.0.0.1', family: 4 }]);
      };
      try {
        await postToCallback({ url: 'https://internal.test/hook', body: '{}', headers: {}, resolve, timeoutMs: 2000 });
        console.log('ANSWERED');
      } catch (err) {
        console.log('REFUSED ' + err.reason);
      }
      const control = https.request('https://control.test/x', { method: 'POST' });
      control.on('error', () => {});
      control.end();
      setTimeout(() => process.exit(0), 500);
    `;
    let out = '';
    try {
      await new Promise((resolve, reject) => {
        const run = spawn(process.execPath, ['--input-type=module', '-e', child], {
          env: {
            ...process.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '',
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        run.stdout.on('data', (chunk) => { out += chunk; });
        run.on('error', reject);
        run.on('exit', resolve);
      });
    } finally {
      await new Promise((resolve) => { proxy.close(resolve); });
    }
    expect(out.trim().split('\n')).toEqual(['LOOKUP internal.test', 'REFUSED connection_refused']);
    expect(lines).toEqual(['CONNECT control.test:443 HTTP/1.1']);
  }, 10_000);
});
