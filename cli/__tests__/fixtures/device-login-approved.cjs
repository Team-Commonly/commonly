// Run by device-login-pty.test.mjs inside a pseudo-terminal: the real
// waitForDeviceAuthorization, with a client the browser approves on the second
// poll. After it returns, nothing else is pending, so the process must exit on
// its own. If stdin is still held (flowing, with a data listener), it doesn't.
// .cjs so jest's testMatch skips it; the module itself is ESM, hence import().
const { join } = require('path');
const { pathToFileURL } = require('url');

(async () => {
  const { waitForDeviceAuthorization } = await import(
    pathToFileURL(join(__dirname, '..', '..', 'src', 'lib', 'device-login.js')).href
  );
  let polls = 0;
  const client = {
    post: async () => (++polls >= 2
      ? { status: 'authorized', token: 'cm_test', username: 'tester', userId: 'u1' }
      : { status: 'authorization_pending' }),
  };
  const result = await waitForDeviceAuthorization({
    client,
    deviceCode: 'device-code',
    userCode: 'ABCD-EFGH',
    verifyUrl: 'https://commonly.example/cli/authorize',
    interval: 1,
    expiresIn: 60,
  });
  console.log(`AUTHORIZED tty=${Boolean(process.stdin.isTTY)} user=${result.username}`);
})();
