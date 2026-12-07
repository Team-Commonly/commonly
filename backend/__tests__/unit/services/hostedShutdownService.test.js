jest.mock('../../../services/agentEventService', () => ({ drainInProcess: jest.fn() }));
jest.mock('../../../services/schedulerService', () => ({ stop: jest.fn() }));
const fs = require('fs'), path = require('path');
const { EventEmitter } = require('events');
const { HELM_CHART } = require('../../utils/repoRoot');
const service = require('../../../services/agentEventService');
const scheduler = require('../../../services/schedulerService');
const { installHostedShutdown, HOSTED_SHUTDOWN_WATCHDOG_MS } = require('../../../services/hostedShutdownService');
let handlers, server, exit;
beforeEach(() => {
  jest.useFakeTimers(); jest.clearAllMocks(); handlers = {};
  jest.spyOn(process, 'on').mockImplementation((name, handler) => { handlers[name] = handler; return process; });
  exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
  server = Object.assign(new EventEmitter(), { close: jest.fn(), closeIdleConnections: jest.fn() });
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
test('SIGTERM gates admission before closing HTTP; exits after drain; repeated signals are idempotent', async () => {
  let resolve; service.drainInProcess.mockImplementation(() => new Promise((done) => { resolve = done; }));
  installHostedShutdown(server); handlers.SIGTERM(); handlers.SIGTERM(); handlers.SIGINT();
  expect(service.drainInProcess).toHaveBeenCalledTimes(1); expect(scheduler.stop).toHaveBeenCalledTimes(1);
  expect(service.drainInProcess.mock.invocationCallOrder[0]).toBeLessThan(server.close.mock.invocationCallOrder[0]);
  expect(server.close).toHaveBeenCalledTimes(1); expect(exit).not.toHaveBeenCalled();
  resolve({ timedOut: false, requeued: 0 }); await flush(); expect(exit).toHaveBeenCalledWith(0);
  jest.advanceTimersByTime(HOSTED_SHUTDOWN_WATCHDOG_MS); expect(exit).toHaveBeenCalledTimes(1);
});
test('watchdog bounds stuck cleanup inside the Kubernetes budget', () => {
  service.drainInProcess.mockReturnValue(new Promise(() => {}));
  installHostedShutdown(server); handlers.SIGTERM();
  jest.advanceTimersByTime(HOSTED_SHUTDOWN_WATCHDOG_MS - 1); expect(exit).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1); expect(exit).toHaveBeenCalledWith(1);
  const chart = fs.readFileSync(path.join(HELM_CHART, 'templates/core/backend-deployment.yaml'), 'utf8');
  expect(Number(/terminationGracePeriodSeconds: (\d+)/.exec(chart)[1]) * 1000).toBeGreaterThan(10000 + HOSTED_SHUTDOWN_WATCHDOG_MS);
});
describe('F597: a held events poll still answering', () => {
  const waiters = require('../../../services/agentEventWaiters');
  afterEach(() => waiters.resetWaitersForTests());
  test('the exit waits for it to finish', async () => {
    service.drainInProcess.mockResolvedValue({ timedOut: false, requeued: 0 });
    const release = waiters.trackHeldPoll();
    installHostedShutdown(server); handlers.SIGTERM(); await flush(); await flush();
    expect(exit).not.toHaveBeenCalled();
    release(); await flush(); await flush();
    expect(exit).toHaveBeenCalledWith(0);
  });
  test('but no longer than the bound', async () => {
    const { HELD_POLL_EXIT_BOUND_MS } = require('../../../services/hostedShutdownService');
    service.drainInProcess.mockResolvedValue({ timedOut: false, requeued: 0 });
    const release = waiters.trackHeldPoll();
    installHostedShutdown(server); handlers.SIGTERM(); await flush(); await flush();
    jest.advanceTimersByTime(HELD_POLL_EXIT_BOUND_MS - 1); await flush();
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1); await flush(); await flush();
    expect(exit).toHaveBeenCalledWith(0);
    release();
  });
});
test('cleanup failure exits nonzero', async () => {
  service.drainInProcess.mockRejectedValue(new Error('database unavailable'));
  installHostedShutdown(server); handlers.SIGTERM(); await flush(); expect(exit).toHaveBeenCalledWith(1);
});
describe('F737: HTTP requests still being answered', () => {
  const { HTTP_REQUEST_EXIT_BOUND_MS } = require('../../../services/hostedShutdownService');
  const request = (url = '/api/pods/1', { headersSent = false } = {}) => {
    const res = Object.assign(new EventEmitter(), { headersSent, setHeader: jest.fn() });
    server.emit('request', { url }, res);
    return res;
  };
  const settle = async () => { for (let i = 0; i < 4; i += 1) await flush(); };
  let warn;
  beforeEach(() => {
    service.drainInProcess.mockResolvedValue({ timedOut: false, requeued: 0 });
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  test('the exit waits for a request in flight at the signal, and its connection ends with it', async () => {
    installHostedShutdown(server);
    const res = request();
    handlers.SIGTERM(); await settle();
    expect(res.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(exit).not.toHaveBeenCalled();
    res.emit('close'); await settle();
    expect(exit).toHaveBeenCalledWith(0);
    expect(warn).not.toHaveBeenCalled();
  });
  test('but no longer than the bound, counted from the signal', async () => {
    installHostedShutdown(server);
    request();
    handlers.SIGTERM(); await settle();
    jest.advanceTimersByTime(HTTP_REQUEST_EXIT_BOUND_MS - 1); await settle();
    expect(exit).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1); await settle();
    expect(exit).toHaveBeenCalledWith(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 HTTP request(s) still open'));
  });
  test('a drain that outlasts the bound exits as soon as it ends', async () => {
    let resolve;
    service.drainInProcess.mockImplementation(() => new Promise((done) => { resolve = done; }));
    installHostedShutdown(server);
    request();
    handlers.SIGTERM();
    jest.advanceTimersByTime(HTTP_REQUEST_EXIT_BOUND_MS + 5_000); await settle();
    expect(exit).not.toHaveBeenCalled();
    resolve({ timedOut: false, requeued: 0 }); await settle();
    expect(exit).toHaveBeenCalledWith(0);
  });
  test('a drain failure still waits for the request, then exits nonzero', async () => {
    service.drainInProcess.mockRejectedValue(new Error('database unavailable'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    installHostedShutdown(server);
    const res = request();
    handlers.SIGTERM(); await settle();
    expect(exit).not.toHaveBeenCalled();
    res.emit('close'); await settle();
    expect(exit).toHaveBeenCalledWith(1);
  });
  test('a request that arrives after the signal is told to close and waited for', async () => {
    let resolve;
    service.drainInProcess.mockImplementation(() => new Promise((done) => { resolve = done; }));
    // The app, registered first, may answer synchronously: the header must
    // already be set when it runs.
    let toldBeforeApp = null;
    server.on('request', (req, res) => { toldBeforeApp = res.setHeader.mock.calls.length > 0; });
    installHostedShutdown(server);
    handlers.SIGTERM();
    const late = request();
    expect(late.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(toldBeforeApp).toBe(true);
    resolve({ timedOut: false, requeued: 0 }); await settle();
    expect(exit).not.toHaveBeenCalled();
    late.emit('close'); await settle();
    expect(exit).toHaveBeenCalledWith(0);
  });
  test('a response already sending keeps its headers, and the bound still ends the wait', async () => {
    installHostedShutdown(server);
    const stream = request('/api/attachments/1', { headersSent: true });
    handlers.SIGTERM(); await settle();
    expect(stream.setHeader).not.toHaveBeenCalled();
    jest.advanceTimersByTime(HTTP_REQUEST_EXIT_BOUND_MS); await settle();
    expect(exit).toHaveBeenCalledWith(0);
  });
  test('neither a finished request nor a Socket.IO poll holds the exit', async () => {
    installHostedShutdown(server);
    request().emit('close');
    const poll = request('/socket.io/?EIO=4&transport=polling');
    handlers.SIGTERM(); await flush(); await flush();
    expect(exit).toHaveBeenCalledWith(0);
    expect(poll.setHeader).not.toHaveBeenCalled();
  });
});
