// F737 on a real HTTP server, with real timers: what Node does with a busy
// keep-alive connection is the point here, and a stub server can't show it.
jest.mock('../../../services/agentEventService', () => ({ drainInProcess: jest.fn() }));
jest.mock('../../../services/schedulerService', () => ({ stop: jest.fn() }));
const http = require('http');
const service = require('../../../services/agentEventService');
const { installHostedShutdown } = require('../../../services/hostedShutdownService');

const waitFor = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
};

let server;
let agent;
afterEach(async () => {
  agent?.destroy();
  if (server?.listening) await new Promise((resolve) => { server.close(resolve); });
  jest.restoreAllMocks();
});

test('a request mid-answer at SIGTERM is answered before the exit, and its connection ends with it', async () => {
  const handlers = {};
  jest.spyOn(process, 'on').mockImplementation((name, handler) => { handlers[name] = handler; return process; });
  const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  service.drainInProcess.mockResolvedValue({ timedOut: false, requeued: 0 });

  let entered = false;
  let release;
  const written = new Promise((resolve) => { release = resolve; });
  server = http.createServer(async (req, res) => {
    if (req.url === '/write') {
      entered = true;
      await written; // a handler awaiting its database write
    }
    res.end(`answered ${req.url}`);
  });
  installHostedShutdown(server);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const get = (path) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path, agent }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ connection: res.headers.connection, body }));
    }).on('error', (error) => resolve({ error: error.code }));
  });

  expect(await get('/warm')).toEqual({ connection: 'keep-alive', body: 'answered /warm' });
  const write = get('/write');
  // Queued behind /write on the one kept-alive socket.
  const next = get('/next');
  await waitFor(() => entered);

  handlers.SIGTERM();
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(exit).not.toHaveBeenCalled();

  release();
  expect(await write).toEqual({ connection: 'close', body: 'answered /write' });
  await waitFor(() => exit.mock.calls.length > 0);
  expect(exit).toHaveBeenCalledWith(0);
  // Without F737, Node answers it on the same socket, with keep-alive. Now
  // that socket ends with /write, and the closed server takes no new one.
  expect(await next).toEqual({ error: 'ECONNREFUSED' });
});
