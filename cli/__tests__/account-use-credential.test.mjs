/**
 * F662: what a wrapped Claude Code or Codex seat's turns run on, as the
 * account guard reads it. 'key' keeps the one-time warning off a seat on an API
 * key; anything the adapter can't be sure of reads as a login, so the warning
 * stays where it may be needed.
 */
import os from 'os';
import path from 'path';
import fs from 'fs';

const claude = await import('../src/lib/adapters/claude.js');
const codex = await import('../src/lib/adapters/codex.js');

const { claudeTurnCredential } = claude;
const { codexTurnCredential } = codex;

describe('claudeTurnCredential', () => {
  test('an ANTHROPIC_API_KEY alone is a key', () => {
    expect(claudeTurnCredential({ env: { ANTHROPIC_API_KEY: 'k-test' } })).toBe('key');
  });

  test('a key with a gateway base URL is still a key', () => {
    expect(claudeTurnCredential({
      env: { ANTHROPIC_API_KEY: 'k-test', ANTHROPIC_BASE_URL: 'https://gateway.example.test' },
    })).toBe('key');
  });

  test('a CLAUDE_CODE_OAUTH_TOKEN is a login, with or without a key beside it', () => {
    expect(claudeTurnCredential({ env: { CLAUDE_CODE_OAUTH_TOKEN: 't-test' } })).toBe('login');
    expect(claudeTurnCredential({
      env: { CLAUDE_CODE_OAUTH_TOKEN: 't-test', ANTHROPIC_API_KEY: 'k-test' },
    })).toBe('login');
  });

  test('no key at all is the keychain login', () => {
    expect(claudeTurnCredential({ env: {} })).toBe('login');
    expect(claudeTurnCredential({ env: { ANTHROPIC_API_KEY: '   ' } })).toBe('login');
  });

  test('a gateway token alone reads as a login', () => {
    expect(claudeTurnCredential({ env: { ANTHROPIC_AUTH_TOKEN: 'g-test' } })).toBe('login');
  });

  describe('a confined seat a Windows host runs without a jail', () => {
    const env = { ANTHROPIC_API_KEY: 'k-test' };
    const seat = (trust) => ({ model: 'm', sandbox: { trust } });

    test('never gets the key, so it is a login', () => {
      for (const trust of ['public', 'workspace', 'internal']) {
        expect(claudeTurnCredential({
          env, environment: seat(trust), hostUnconfined: true, platform: 'win32',
        })).toBe('login');
      }
    });

    test('an unconfined seat there keeps its whole environment, so the key is used', () => {
      expect(claudeTurnCredential({
        env, environment: { model: 'm' }, hostUnconfined: true, platform: 'win32',
      })).toBe('key');
    });

    test('a jailed seat elsewhere reaches the key through its proxy', () => {
      expect(claudeTurnCredential({
        env, environment: seat('public'), hostUnconfined: true, platform: 'linux',
      })).toBe('key');
      expect(claudeTurnCredential({
        env, environment: seat('public'), hostUnconfined: false, platform: 'win32',
      })).toBe('key');
    });
  });

  test('the adapter answers the guard with it', () => {
    expect(claude.default.turnCredential).toBe(claudeTurnCredential);
  });
});

describe('codexTurnCredential', () => {
  let home;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-codex-credential-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const write = (name, text) => fs.writeFileSync(path.join(home, name), text);
  const kind = (env = {}) => codexTurnCredential({ env: { CODEX_HOME: home, ...env } });

  test('an auth.json in API key mode is a key', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    await expect(kind()).resolves.toBe('key');
  });

  test('a ChatGPT sign-in is a login, whatever OPENAI_API_KEY says', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('login');
  });

  test('an auth.json that does not parse is a login', async () => {
    write('auth.json', '{ not json');
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('login');
  });

  test('with no auth.json, an OPENAI_API_KEY is a key', async () => {
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('key');
  });

  test('with no auth.json and a keyring store, a stored login can win, so it is a login', async () => {
    write('config.toml', 'cli_auth_credentials_store = "keyring"\n');
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('login');
    write('config.toml', 'cli_auth_credentials_store = "auto"\n');
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('login');
  });

  test('a keyring or auto store wins over an auth.json in API key mode, so it is a login', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    write('config.toml', 'cli_auth_credentials_store = "keyring"\n');
    await expect(kind()).resolves.toBe('login');
    write('config.toml', 'cli_auth_credentials_store = "auto"\n');
    await expect(kind()).resolves.toBe('login');
    write('config.toml', 'cli_auth_credentials_store = "file"\n');
    await expect(kind()).resolves.toBe('key');
  });

  test('a keyring store set only inside a table is not the top-level store', async () => {
    write('config.toml', '[profiles.other]\ncli_auth_credentials_store = "keyring"\n');
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('key');
  });

  test('a CODEX_ACCESS_TOKEN is a login', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    await expect(kind({ CODEX_ACCESS_TOKEN: 'a-test' })).resolves.toBe('login');
  });

  test('nothing at all reads as a login', async () => {
    await expect(kind()).resolves.toBe('login');
  });

  test('the adapter answers the guard with it', () => {
    expect(codex.default.turnCredential).toBe(codexTurnCredential);
  });
});
