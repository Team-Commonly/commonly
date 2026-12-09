// install.sh reports where the instance listens and who can sign up. The
// report must match what Compose uses: a value exported in the shell wins
// over .env (Compose's own precedence), and whitespace around a value is
// trimmed, so `REGISTRATION_INVITE_ONLY= false` reads as false, as Compose
// supplies it. This runs install.sh's own env_value function in bash.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const INSTALL = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
const ENV_VALUE = INSTALL.match(/^env_value\(\) \{[\s\S]*?^\}$/m)?.[0];

const read = (envText, name, exported = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-env-value-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, envText);
  try {
    return execFileSync('bash', ['-c', `${ENV_VALUE}\nenv_value "$1"`, 'bash', name], {
      env: { PATH: process.env.PATH, ENV_FILE: envFile, ...exported },
      encoding: 'utf8',
    }).replace(/\n$/, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('install.sh env_value reads what Compose uses', () => {
  test('the function is there to test', () => {
    expect(ENV_VALUE).toBeTruthy();
  });

  test.each([
    ['REGISTRATION_INVITE_ONLY=false\n'],
    ['REGISTRATION_INVITE_ONLY= false\n'],
    ['REGISTRATION_INVITE_ONLY=false   \n'],
    ['REGISTRATION_INVITE_ONLY= false # keep sign-ups open\n'],
    ['REGISTRATION_INVITE_ONLY="false"\n'],
    // Compose passes the quoted spaces through; the backend trims them
    // (parseBooleanEnv), so sign-ups are open and the report must say so.
    ['REGISTRATION_INVITE_ONLY=" false "\n'],
    ["REGISTRATION_INVITE_ONLY=' false'\n"],
    ['REGISTRATION_INVITE_ONLY=true\nREGISTRATION_INVITE_ONLY= false\n'],
    // Forms Compose also accepts (checked with `docker compose config`).
    ['REGISTRATION_INVITE_ONLY = false\n'],
    ['  REGISTRATION_INVITE_ONLY=false\n'],
    ['export REGISTRATION_INVITE_ONLY=false\n'],
    ['REGISTRATION_INVITE_ONLY: false\n'],
  ])('%j reads as false', (envText) => {
    expect(read(envText, 'REGISTRATION_INVITE_ONLY')).toBe('false');
  });

  test('an address with spaces around its = is read, so the report never claims 127.0.0.1 for an open port', () => {
    expect(read('COMMONLY_BIND_ADDRESS = 0.0.0.0\n', 'COMMONLY_BIND_ADDRESS')).toBe('0.0.0.0');
    expect(read('COMMONLY_BIND_ADDRESS=0.0.0.0\n', 'COMMONLY_BIND_ADDRESS')).toBe('0.0.0.0');
    expect(read('COMMONLY_BIND_ADDRESS: 0.0.0.0\n', 'COMMONLY_BIND_ADDRESS')).toBe('0.0.0.0');
  });

  test('a URL keeps its own colons', () => {
    expect(read('COMMONLY_API_URL=http://100.64.0.10:5000\n', 'COMMONLY_API_URL')).toBe('http://100.64.0.10:5000');
    expect(read('COMMONLY_API_URL: http://100.64.0.10:5000\n', 'COMMONLY_API_URL')).toBe('http://100.64.0.10:5000');
  });

  test('a longer name that starts with the same letters is not read', () => {
    expect(read('COMMONLY_BIND_ADDRESS_OLD=0.0.0.0\n', 'COMMONLY_BIND_ADDRESS')).toBe('');
  });

  test('a URL loses the whitespace around it', () => {
    expect(read('COMMONLY_APP_URL=  http://100.64.0.10:3000  \n', 'COMMONLY_APP_URL')).toBe('http://100.64.0.10:3000');
  });

  test('a value exported in the shell wins over .env, as it does for Compose', () => {
    expect(read('COMMONLY_BIND_ADDRESS=127.0.0.1\n', 'COMMONLY_BIND_ADDRESS', { COMMONLY_BIND_ADDRESS: '0.0.0.0' }))
      .toBe('0.0.0.0');
    expect(read('JWT_SECRET=x\n', 'COMMONLY_BIND_ADDRESS', { COMMONLY_BIND_ADDRESS: '0.0.0.0' })).toBe('0.0.0.0');
    expect(read('JWT_SECRET=x\n', 'REGISTRATION_INVITE_ONLY', { REGISTRATION_INVITE_ONLY: ' false ' })).toBe('false');
  });

  // Compose reads an exported empty value as empty, so `${VAR:-default}`
  // takes the default; install.sh then prints the same default.
  test('an exported empty value reads as empty, not as .env', () => {
    expect(read('COMMONLY_BIND_ADDRESS=0.0.0.0\n', 'COMMONLY_BIND_ADDRESS', { COMMONLY_BIND_ADDRESS: '' })).toBe('');
  });

  test('unset everywhere reads as empty, so the caller prints the compose default', () => {
    expect(read('JWT_SECRET=x\n', 'COMMONLY_BIND_ADDRESS')).toBe('');
  });
});
