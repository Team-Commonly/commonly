// install.sh reports where the instance listens and who can sign up. The
// report must match what Compose uses: a value exported in the shell wins
// over .env (Compose's own precedence), and whitespace around a value is
// trimmed, so `REGISTRATION_INVITE_ONLY= false` reads as false, as Compose
// supplies it. This runs install.sh's own env_value function in bash.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { REPO_ROOT } = require('../../utils/repoRoot');

const INSTALL = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
const ENV_VALUE = INSTALL.match(/^env_value\(\) \{[\s\S]*?^\}$/m)?.[0];
const fn = (name) => INSTALL.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'))?.[0];
const RESOLVED = ['backend_value', 'setting', 'published_address', 'built_api_url', 'report_signups'].map(fn);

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

// The running backend holds each value as Compose resolved it, so the report
// asks it first. COMPOSE is a stub here: it answers `exec -T backend printenv
// NAME` from BACKEND_ENV (NAME=value lines), or fails as a backend that isn't
// up yet does; it answers `port backend 5000` from PUBLISHED, and `config`
// from CONFIG (failing when it's empty, as Compose does on a file it can't
// resolve).
describe('install.sh reports what the running backend has', () => {
  const run = (script, {
    envText = 'JWT_SECRET=x\n', backend = null, published = '', config = '',
  } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-resolved-'));
    const envFile = path.join(dir, '.env');
    const stub = path.join(dir, 'compose');
    fs.writeFileSync(envFile, envText);
    fs.writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'args="$*"',
      'case "$args" in',
      '  *"exec -T backend printenv "*)',
      '    [ -n "$BACKEND_ENV" ] || exit 1',
      '    name="${@: -1}"',
      '    line=$(printf "%s\\n" "$BACKEND_ENV" | grep -E "^${name}=" | tail -1) || exit 1',
      '    printf "%s\\n" "${line#*=}" ;;',
      '  *"port backend 5000"*) [ -n "$PUBLISHED" ] && printf "%s\\n" "$PUBLISHED" ;;',
      '  *" config") [ -n "$CONFIG" ] || exit 15; printf "%s\\n" "$CONFIG" ;;',
      '  *) exit 2 ;;',
      'esac',
    ].join('\n'));
    fs.chmodSync(stub, 0o755);
    try {
      return execFileSync('bash', ['-c', `${ENV_VALUE}\n${RESOLVED.join('\n')}\n${script}`], {
        env: {
          PATH: process.env.PATH, ENV_FILE: envFile, COMPOSE: stub,
          ...(backend === null ? {} : { BACKEND_ENV: backend }), PUBLISHED: published, CONFIG: config,
        },
        encoding: 'utf8',
      }).replace(/\n$/, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const inviteOnly = 'setting REGISTRATION_INVITE_ONLY REGISTRATION_INVITE_ONLY';

  test('the functions are there to test', () => {
    expect(RESOLVED.every(Boolean)).toBe(true);
  });

  test('an expression in .env reads as the backend resolved it, as a literal false does', () => {
    const envText = 'REGISTRATION_INVITE_ONLY=${SIGNUPS_CLOSED:-false}\n';
    expect(run(inviteOnly, { envText, backend: 'REGISTRATION_INVITE_ONLY=false' })).toBe('false');
    expect(run(inviteOnly, { envText: 'REGISTRATION_INVITE_ONLY=false\n', backend: 'REGISTRATION_INVITE_ONLY=false' }))
      .toBe('false');
    expect(run(`report_signups "$(${inviteOnly})"`, { envText, backend: 'REGISTRATION_INVITE_ONLY=false' }))
      .toContain('Sign-ups are open');
  });

  test('the backend wins over .env, and its spaces are trimmed as the backend trims them', () => {
    expect(run(inviteOnly, { envText: 'REGISTRATION_INVITE_ONLY=false\n', backend: 'REGISTRATION_INVITE_ONLY= true ' }))
      .toBe('true');
    expect(run('setting FRONTEND_URL COMMONLY_APP_URL', { backend: 'FRONTEND_URL=http://100.64.0.10:3000' }))
      .toBe('http://100.64.0.10:3000');
  });

  test('a backend that isn\'t answering falls back to .env', () => {
    expect(run(inviteOnly, { envText: 'REGISTRATION_INVITE_ONLY=false\n' })).toBe('false');
    expect(run('setting FRONTEND_URL COMMONLY_APP_URL', { envText: 'COMMONLY_APP_URL=http://a.test:3000\n' }))
      .toBe('http://a.test:3000');
  });

  // An expression the backend hasn't resolved for us is never read as closed.
  test('an unresolved expression sends the reader to the backend log, not to a guess', () => {
    const envText = 'REGISTRATION_INVITE_ONLY=${SIGNUPS_CLOSED:-false}\n';
    const out = run(`report_signups "$(${inviteOnly})"`, { envText });
    expect(out).toContain("isn't known yet");
    expect(out).toContain('[registration]');
    expect(out).toMatch(/logs backend$/);
    expect(out).not.toContain('need one');
    expect(run('report_signups true')).toContain('new\n  accounts need one');
  });

  // What `docker compose config` prints for the frontend's build arg (checked
  // against Compose v5 with HOST_IP=100.64.0.10 and
  // COMMONLY_API_URL=http://${HOST_IP}:5000 in .env).
  const CONFIG = [
    'services:',
    '  frontend:',
    '    build:',
    '      context: /srv/commonly/frontend',
    '      dockerfile: Dockerfile',
    '      args:',
    '        REACT_APP_API_URL: http://100.64.0.10:5000',
  ].join('\n');

  test('the API URL is the one Compose resolved for the app build, an expression included', () => {
    const envText = 'HOST_IP=100.64.0.10\nCOMMONLY_API_URL=http://${HOST_IP}:5000\n';
    expect(run('built_api_url', { envText, config: CONFIG })).toBe('http://100.64.0.10:5000');
    expect(run('built_api_url', { config: CONFIG.replace('http://100.64.0.10:5000', '"http://a.test:5000"') }))
      .toBe('http://a.test:5000');
    // Compose can't resolve the file: empty, so the caller reads .env.
    expect(run('built_api_url', { envText })).toBe('');
  });

  // The report's own lines: each setting comes from the function that resolves it.
  test('the report reads each setting through its resolver', () => {
    expect(INSTALL).toMatch(/^BIND_ADDRESS=\$\(published_address\);/m);
    expect(INSTALL).toMatch(/^APP_URL=\$\(setting FRONTEND_URL COMMONLY_APP_URL\);/m);
    expect(INSTALL).toMatch(/^API_URL=\$\(built_api_url\); API_URL=\$\{API_URL:-\$\(env_value COMMONLY_API_URL\)\}/m);
    expect(INSTALL).toMatch(/^INVITE_ONLY=\$\(setting REGISTRATION_INVITE_ONLY REGISTRATION_INVITE_ONLY /m);
  });

  test('the address is the one Docker published, without its port', () => {
    expect(run('published_address', { published: '0.0.0.0:5000' })).toBe('0.0.0.0');
    expect(run('published_address', { published: '127.0.0.1:5000' })).toBe('127.0.0.1');
    expect(run('published_address', { published: '[::]:5000' })).toBe('::');
    expect(run('published_address')).toBe('');
  });
});
