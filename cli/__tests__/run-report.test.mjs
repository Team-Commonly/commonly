/**
 * F840: `agent run --connect` says it started, and why it stopped, against the
 * code in its line. The report must never slow, stop or speak over the run,
 * and only fixed values may leave the computer.
 */
import http from 'http';
import { createRunReporter, firstCallFailedLine, RUN_STOP_REASONS } from '../src/lib/run-report.js';

const CODE = `cmc_${'Q'.repeat(22)}`;

const stub = async (answer = (_req, res) => { res.writeHead(204); res.end(); }) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(body) });
      answer(req, res);
    });
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }),
  };
};
const base = { code: CODE, env: {}, platform: 'darwin', nodeVersion: 'v18.20.4' };

describe('createRunReporter', () => {
  test('sends started, then stopped with its reason, and nothing but fixed values', async () => {
    const s = await stub();
    try {
      const report = createRunReporter({ ...base, instanceUrl: `${s.url}/` });
      await report.stopped('node-too-old');
      expect(s.seen.map((r) => [r.method, r.path, r.body])).toEqual([
        ['POST', '/api/agents/runtime/run-report', { code: CODE, stage: 'started', platform: 'darwin', nodeMajor: 18 }],
        ['POST', '/api/agents/runtime/run-report', {
          code: CODE, stage: 'stopped', reason: 'node-too-old', platform: 'darwin', nodeMajor: 18,
        }],
      ]);
      expect(s.seen[0].headers.authorization).toBeUndefined();
      expect(s.seen[0].headers['user-agent']).toMatch(/^commonly-cli/);
    } finally { await s.close(); }
  });

  test('works on a Node with no fetch', async () => {
    const s = await stub();
    const saved = globalThis.fetch;
    try {
      delete globalThis.fetch;
      await createRunReporter({ ...base, instanceUrl: s.url }).stopped('node-too-old');
      expect(s.seen).toHaveLength(2);
    } finally { globalThis.fetch = saved; await s.close(); }
  });

  test('a reason outside the list is never sent', async () => {
    const s = await stub();
    try {
      const report = createRunReporter({ ...base, instanceUrl: s.url });
      await report.stopped('/Users/someone/secret');
      for (let i = 0; i < 50 && !s.seen.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((done) => { setTimeout(done, 10); });
      }
      expect(s.seen.map((r) => r.body.stage)).toEqual(['started']);
      expect(RUN_STOP_REASONS).toEqual(['node-too-old', 'code-refused', 'name-clash', 'server-unreachable', 'first-call-failed']);
    } finally { await s.close(); }
  });

  test('a server that never answers holds an exit only for the limit, and starting not at all', async () => {
    const s = await stub(() => {});
    try {
      const began = Date.now();
      const report = createRunReporter({ ...base, instanceUrl: s.url, timeoutMs: 150, stopLimitMs: 250 });
      expect(Date.now() - began).toBeLessThan(100);
      await report.stopped('server-unreachable');
      expect(Date.now() - began).toBeLessThan(1500);
    } finally { await s.close(); }
  });

  test('a refused connection, a 500 and a bad address all pass in silence', async () => {
    const s = await stub((_req, res) => { res.writeHead(500); res.end('no'); });
    const { url } = s;
    await createRunReporter({ ...base, instanceUrl: url }).stopped('code-refused');
    await s.close();
    await createRunReporter({ ...base, instanceUrl: url }).stopped('code-refused');
    for (const instanceUrl of ['not a url', 'file:///etc/passwd', '', undefined, 'http://x.test/?a=1']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(createRunReporter({ ...base, instanceUrl }).stopped('code-refused')).resolves.toBeUndefined();
    }
    await expect(createRunReporter({ ...base, instanceUrl: () => { throw new Error('bad config'); } })
      .stopped('code-refused')).resolves.toBeUndefined();
  });

  test.each([
    ['no code', { code: undefined }],
    ['a code of the wrong shape', { code: 'cm_agent_a_real_key' }],
    ['DO_NOT_TRACK=1', { env: { DO_NOT_TRACK: '1' } }],
    ['COMMONLY_TELEMETRY=0', { env: { COMMONLY_TELEMETRY: '0' } }],
  ])('sends nothing with %s', async (_name, over) => {
    const s = await stub();
    try {
      await createRunReporter({ ...base, instanceUrl: s.url, ...over }).stopped('code-refused');
      expect(s.seen).toEqual([]);
    } finally { await s.close(); }
  });
});

test('a failed first call reads as a next step, with no key variable in it', () => {
  const line = firstCallFailedLine();
  expect(line).toMatch(/run this line again/i);
  expect(line).toMatch(/new line/i);
  expect(line).not.toMatch(/COMMONLY_AGENT_TOKEN/);
  const refused = firstCallFailedLine({ refused: true });
  expect(refused).toMatch(/new line/i);
  expect(refused).not.toMatch(/online/i);
});
