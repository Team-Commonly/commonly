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
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

let server;
let agent;
let exit;
let finishDrain;
afterEach(async () => {
  agent?.destroy();
  // A failed run can leave a handler waiting: drop its socket, or close never ends.
  server?.closeAllConnections();
  // A run that failed after the signal leaves the drain pending, and with it
  // the shutdown's real 165 s watchdog, which calls process.exit(1). End the
  // drain and wait for the mocked exit, which clears the watchdog, before the
  // real process.exit comes back.
  if (finishDrain) {
    finishDrain({ timedOut: false, requeued: 0 });
    await waitFor(() => exit.mock.calls.length > 0, 5000);
  }
  if (server?.listening) await new Promise((resolve) => { server.close(resolve); });
  jest.restoreAllMocks();
  exit = undefined;
  finishDrain = undefined;
});

test('a connection busy at SIGTERM answers through the drain; a request mid-answer then finishes first', async () => {
  const handlers = {};
  jest.spyOn(process, 'on').mockImplementation((name, handler) => { handlers[name] = handler; return process; });
  exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  service.drainInProcess.mockImplementation(() => new Promise((done) => { finishDrain = done; }));

  // A handler awaiting its database write, one gate per path. Each response
  // is told apart by the request that awaits it, so the body is fixed.
  const gates = {};
  const entered = new Set();
  const gate = (path) => {
    let open;
    gates[path] = new Promise((resolve) => { open = resolve; });
    return open;
  };
  server = http.createServer(async (req, res) => {
    entered.add(req.url);
    await gates[req.url];
    res.end('answered');
  });
  installHostedShutdown(server);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const get = (path) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ connection: res.headers.connection, body }));
    }).on('error', (error) => resolve({ error: error.code }));
  });

  const openPoll = gate('/poll');
  const poll = get('/poll');
  await waitFor(() => entered.has('/poll'));

  handlers.SIGTERM();
  // The drain is running. The connection that was busy at the signal is still
  // answered with keep-alive, and carries the next request too.
  openPoll();
  expect(await poll).toEqual({ connection: 'keep-alive', body: 'answered' });
  gate('/during')();
  expect(await get('/during')).toEqual({ connection: 'keep-alive', body: 'answered' });

  const openWrite = gate('/write');
  const write = get('/write');
  // Queued behind /write on the one kept-alive socket.
  gate('/next')();
  const next = get('/next');
  await waitFor(() => entered.has('/write'));

  finishDrain({ timedOut: false, requeued: 0 });
  await pause(50);
  expect(exit).not.toHaveBeenCalled();

  openWrite();
  expect(await write).toEqual({ connection: 'close', body: 'answered' });
  await waitFor(() => exit.mock.calls.length > 0);
  expect(exit).toHaveBeenCalledWith(0);
  // Without F737, Node answers it on the same socket, with keep-alive. Now
  // that socket ends with /write, and the closed server takes no new one.
  expect(await next).toEqual({ error: 'ECONNREFUSED' });
  expect(entered.has('/next')).toBe(false);
});
