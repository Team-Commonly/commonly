import { jest } from '@jest/globals';
import * as os from 'os';

const createClient = jest.fn();
const saveInstance = jest.fn();
const resolveInstance = jest.fn(() => null);
const listInstances = jest.fn();
const waitForDeviceAuthorization = jest.fn();

await jest.unstable_mockModule('../src/lib/api.js', () => ({
  createClient,
  login: jest.fn(),
}));
await jest.unstable_mockModule('../src/lib/config.js', () => ({
  DEFAULT_URL: 'https://api.commonly.me',
  resolveInstance,
  saveInstance,
  listInstances,
}));
await jest.unstable_mockModule('../src/lib/device-login.js', () => ({
  DeviceLoginCancelledError: class DeviceLoginCancelledError extends Error {},
  DeviceLoginDeniedError: class DeviceLoginDeniedError extends Error {},
  DeviceLoginExpiredError: class DeviceLoginExpiredError extends Error {},
  waitForDeviceAuthorization,
}));
await jest.unstable_mockModule('os', () => ({ ...os, hostname: () => 'sam-laptop' }));

const { registerLogin, registerWhoami } = await import('../src/commands/login.js');

const fakeProgram = () => {
  const commands = [];
  const program = {
    version: () => '0.1.27',
    command: jest.fn(() => {
      const command = {
        description: () => command,
        option: () => command,
        addHelpText: () => command,
        action: (handler) => { command.handler = handler; return command; },
      };
      commands.push(command);
      return command;
    }),
  };
  return { program, commands };
};

// A successful device login exits on its own (see login.js); keep that from
// ending the test run.
let exit;
beforeEach(() => {
  exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
});

afterEach(() => {
  exit.mockRestore();
  jest.clearAllMocks();
});

test('prints the device-login and mixed-profile expiry transcript', async () => {
  const { program, commands } = fakeProgram();
  const client = { post: jest.fn().mockResolvedValue({
    deviceCode: 'private-device-code',
    userCode: 'ABCD-EFGH',
    verifyUrl: 'https://commonly.example/cli/authorize',
    expiresIn: 600,
    interval: 5,
  }) };
  createClient.mockReturnValue(client);
  waitForDeviceAuthorization.mockResolvedValue({ token: 'cm_once', username: 'lily', userId: 'u1' });
  listInstances.mockReturnValue([
    { key: 'dev', url: 'https://api.example.test', username: 'lily', active: true, token: 'cm_once', tokenType: 'device' },
    { key: 'legacy', url: 'https://legacy.example.test', username: 'lily', active: false, token: `h.${Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url')}.s`, tokenType: 'jwt' },
  ]);
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

  registerLogin(program);
  registerWhoami(program);
  await commands[0].handler({ instance: 'https://api.example.test', key: 'dev' });
  await commands[1].handler();

  const transcript = log.mock.calls.flat().join('\n');
  [
    'Logging in to https://api.example.test as a new device.',
    '  Open   https://commonly.example/cli/authorize',
    '  Code   ABCD-EFGH',
    'Waiting for approval… (expires in 10:00)',
    '✓ Authorized as @lily on dev (https://api.example.test)',
    'manage devices at https://commonly.example/settings/devices',
    '→ dev  lily@https://api.example.test  (device token · no expiry)',
    '  legacy  lily@https://legacy.example.test  (expired — commonly login --instance legacy)',
  ].forEach((line) => expect(transcript).toContain(line));
  expect(saveInstance).toHaveBeenCalledWith(expect.objectContaining({ token: 'cm_once', tokenType: 'device' }));
  expect(client.post).toHaveBeenCalledWith('/api/auth/device/start', expect.objectContaining({ hostname: 'sam-laptop' }));
  // `daemon setup` waits for login to exit before it registers the computer.
  expect(exit).toHaveBeenCalledWith(0);
  expect(exit.mock.invocationCallOrder[0]).toBeGreaterThan(saveInstance.mock.invocationCallOrder[0]);
});

test('a device login exits only after its output has flushed', async () => {
  const { program, commands } = fakeProgram();
  createClient.mockReturnValue({ post: jest.fn().mockResolvedValue({
    deviceCode: 'private-device-code',
    userCode: 'ABCD-EFGH',
    verifyUrl: 'https://commonly.example/cli/authorize',
    expiresIn: 600,
    interval: 5,
  }) });
  waitForDeviceAuthorization.mockResolvedValue({ token: 'cm_once', username: 'lily', userId: 'u1' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  // Hold the flush: the empty write's callback is what login waits on.
  let flushed;
  const write = jest.spyOn(process.stdout, 'write').mockImplementation((chunk, callback) => {
    if (chunk === '' && typeof callback === 'function') flushed = callback;
    return true;
  });

  try {
    registerLogin(program);
    const done = commands[0].handler({ instance: 'https://api.example.test', key: 'dev' });
    for (let i = 0; i < 10 && !flushed; i += 1) await new Promise((resolve) => setImmediate(resolve));

    expect(typeof flushed).toBe('function');
    expect(exit).not.toHaveBeenCalled();
    flushed();
    await done;
    expect(exit).toHaveBeenCalledWith(0);
  } finally {
    write.mockRestore();
  }
});

test('resolves a saved profile key before the device flow and config write', async () => {
  const { program, commands } = fakeProgram();
  const client = { post: jest.fn().mockResolvedValue({
    deviceCode: 'private-device-code',
    userCode: 'ABCD-EFGH',
    verifyUrl: 'https://commonly.example/cli/authorize',
    expiresIn: 600,
    interval: 5,
  }) };
  createClient.mockReturnValue(client);
  resolveInstance.mockReturnValue({ key: 'default', url: 'https://api.example.test' });
  waitForDeviceAuthorization.mockResolvedValue({ token: 'cm_once', username: 'lily', userId: 'u1' });

  registerLogin(program);
  await commands[0].handler({ instance: 'default' });

  expect(createClient).toHaveBeenCalledWith({ instance: 'https://api.example.test', token: null });
  expect(saveInstance).toHaveBeenCalledWith(expect.objectContaining({
    key: 'default',
    url: 'https://api.example.test',
    token: 'cm_once',
  }));
});
