// The shared afterAll stops every in-memory server a suite started itself, and it
// runs before the suite's own afterAll. Stopped under a live client, driver 7's
// close sent endSessions to a server it still read as up, then waited 30 s for
// it once the monitor marked it down: the suite's teardown hit the hook timeout
// on Linux runners. So the hook closes those clients first.
const {
  stopUnownedServers,
  markMongoMemoryServerSuiteManaged,
} = require('../../utils/mongoCleanup');

const fakeServer = (port, order) => ({
  getUri: () => `mongodb://127.0.0.1:${port}/`,
  stop: jest.fn(async () => { order.push(`stop ${port}`); }),
});
const fakeConnection = (port, order, readyState = 1) => ({
  host: '127.0.0.1',
  port,
  readyState,
  close: jest.fn(async () => { order.push(`close ${port}`); }),
});

describe('stopUnownedServers', () => {
  it('closes the connection to a server before it stops that server', async () => {
    const order = [];
    const server = fakeServer(41001, order);
    const conn = fakeConnection(41001, order);

    await stopUnownedServers(new Set([server]), { connections: [conn] });

    expect(order).toEqual(['close 41001', 'stop 41001']);
    expect(server.stop).toHaveBeenCalledWith({ doCleanup: true, force: true });
  });

  it('leaves a connection to another server open', async () => {
    const order = [];
    const server = fakeServer(41002, order);
    const elsewhere = fakeConnection(41999, order);

    await stopUnownedServers(new Set([server]), { connections: [elsewhere] });

    expect(elsewhere.close).not.toHaveBeenCalled();
    expect(order).toEqual(['stop 41002']);
  });

  it('closes a connection the driver already reads as disconnected, since its client is still open', async () => {
    const order = [];
    const server = fakeServer(41003, order);
    const conn = fakeConnection(41003, order, 0);

    await stopUnownedServers(new Set([server]), { connections: [conn] });

    expect(order).toEqual(['close 41003', 'stop 41003']);
  });

  it('touches neither the server nor its connection when the suite manages them', async () => {
    const order = [];
    const server = markMongoMemoryServerSuiteManaged(fakeServer(41004, order));
    const conn = fakeConnection(41004, order);

    await stopUnownedServers(new Set([server]), { connections: [conn] });

    expect(order).toEqual([]);
  });

  it('still stops the server when closing its client fails', async () => {
    const order = [];
    const server = fakeServer(41005, order);
    const conn = fakeConnection(41005, order);
    conn.close.mockRejectedValueOnce(new Error('already closing'));

    await stopUnownedServers(new Set([server]), { connections: [conn] });

    expect(server.stop).toHaveBeenCalled();
  });
});
