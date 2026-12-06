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
const { codexTurnCredential, privateCodexHomePath } = codex;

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
  // A Mac seat runs from the shared home whatever its trust, so these read it
  // on any CI host; the Linux private home has its own describe below.
  const kind = (env = {}) => codexTurnCredential({ env: { CODEX_HOME: home, ...env }, platform: 'darwin' });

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

  // F700: the proxy route (publicProviderRoute) runs a public seat's turns on
  // CODEX_API_KEY through the host proxy, with no auth.json linked and every
  // Codex auth name removed, so a stored login can't be used on it.
  test('a public seat with CODEX_API_KEY is a key, whatever its home holds', async () => {
    const publicKind = (trust, env = {}) => codexTurnCredential({
      env: { CODEX_HOME: home, CODEX_API_KEY: 'k-test', ...env }, platform: 'darwin', environment: { sandbox: { trust } },
    });
    await expect(publicKind('public')).resolves.toBe('key');
    write('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
    write('config.toml', 'cli_auth_credentials_store = "keyring"\n');
    await expect(publicKind('public')).resolves.toBe('key');
    // internal is read as public, as the spawn reads it.
    await expect(publicKind('internal')).resolves.toBe('key');
    // The proxy route is public-only. Any other seat with no turn folder is
    // read from its files (F703 reads the env key with one).
    await expect(publicKind('private')).resolves.toBe('login');
    await expect(publicKind('workspace')).resolves.toBe('login');
    await expect(publicKind('public', { CODEX_API_KEY: '  ' })).resolves.toBe('login');
  });

  // F703: any other seat keeps CODEX_API_KEY in its Codex's environment, and
  // `codex exec` sends it ahead of a stored login unless a policy forbids API
  // login: a config layer, the home's, the system's or a project's from the
  // turn's folder up, or a managed source.
  describe('a seat that isn\'t public on CODEX_API_KEY', () => {
    // A ChatGPT auth.json as codex writes it: the id token is a JWT whose
    // auth claim carries the plan.
    const chatgptAuth = (plan) => {
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const claims = plan ? { 'https://api.openai.com/auth': { chatgpt_plan_type: plan } } : {};
      return JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: `${part({ alg: 'none' })}.${part(claims)}.sig`, access_token: 'a', refresh_token: 'r' },
      });
    };
    let root;
    let project;
    let cwd;
    let system;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-codex-envkey-'));
      project = path.join(root, 'project');
      cwd = path.join(project, 'sub');
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(path.join(root, 'etc'));
      system = {
        configs: [path.join(root, 'etc', 'config.toml')],
        managed: [path.join(root, 'etc', 'requirements.toml'), path.join(root, 'etc', 'codex.plist')],
      };
      // What its files say alone: a login, on a personal plan.
      write('auth.json', chatgptAuth('plus'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const envKey = (env = {}, { trust = 'private', at = cwd } = {}) => codexTurnCredential({
      env: { CODEX_HOME: home, CODEX_API_KEY: 'k-test', ...env },
      platform: 'darwin',
      environment: trust ? { sandbox: { trust } } : undefined,
      cwd: at,
      _codexSystemPolicy: system,
    });

    test('is a key over a ChatGPT login on a personal plan', async () => {
      await expect(envKey()).resolves.toBe('key');
      await expect(envKey({}, { trust: null })).resolves.toBe('key');
      for (const plan of ['free', 'go', 'pro', 'prolite', 'promax']) {
        write('auth.json', chatgptAuth(plan));
        // eslint-disable-next-line no-await-in-loop
        await expect(envKey()).resolves.toBe('key');
      }
      write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
      await expect(envKey()).resolves.toBe('key');
      fs.rmSync(path.join(home, 'auth.json'));
      await expect(envKey()).resolves.toBe('key');
      // workspace trust moves its turns to the shared home's login.
      await expect(envKey({}, { trust: 'workspace' })).resolves.toBe('login');
      await expect(envKey({ CODEX_API_KEY: '  ' })).resolves.toBe('login');
      // With no turn folder the project configs can't be read: its files decide.
      await expect(envKey({}, { at: null })).resolves.toBe('login');
    });

    test('a forced_login_method other than "api" in any config layer leaves it to its files', async () => {
      const forced = 'forced_login_method = "chatgpt"\n';
      write('config.toml', forced);
      await expect(envKey()).resolves.toBe('login');
      write('config.toml', 'forced_login_method = \'api\' # keys only\n# forced_login_method = "chatgpt"\n');
      await expect(envKey()).resolves.toBe('key');
      write('config.toml', '[profiles.work]\nforced_login_method = "chatgpt"\n');
      await expect(envKey()).resolves.toBe('login');
      write('config.toml', 'profiles = { work = { forced_login_method = "api" } }\n');
      await expect(envKey()).resolves.toBe('login');
      // A quoted key with an escape can spell it without its literal text.
      write('config.toml', '"forced\\u005flogin_method" = "chatgpt"\n');
      await expect(envKey()).resolves.toBe('login');
      write('config.toml', 'profiles = { work = { "forced\\u005flogin_method" = "chatgpt" } }\n');
      await expect(envKey()).resolves.toBe('login');
      write('config.toml', '');
      fs.writeFileSync(system.configs[0], forced);
      await expect(envKey()).resolves.toBe('login');
      fs.rmSync(system.configs[0]);
      // A project's, above the turn's folder.
      fs.mkdirSync(path.join(project, '.codex'));
      fs.writeFileSync(path.join(project, '.codex', 'config.toml'), forced);
      await expect(envKey()).resolves.toBe('login');
      // One that can't be read can't be ruled out.
      fs.rmSync(path.join(project, '.codex', 'config.toml'));
      fs.mkdirSync(path.join(project, '.codex', 'config.toml'));
      await expect(envKey()).resolves.toBe('login');
      fs.rmSync(path.join(project, '.codex'), { recursive: true });
      await expect(envKey()).resolves.toBe('key');
    });

    // Codex fetches a workspace's cloud bundle with the stored login before
    // any cache exists, so a login that may get one leaves it to its files.
    test('with no cached bundle, a login that could fetch one leaves it to its files', async () => {
      for (const plan of ['business', 'team', 'enterprise', 'hc', 'edu', 'education', 'edu_plus', 'some_new_plan', null]) {
        write('auth.json', chatgptAuth(plan));
        // eslint-disable-next-line no-await-in-loop
        await expect(envKey()).resolves.toBe('login');
      }
      write('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
      await expect(envKey()).resolves.toBe('login');
      write('auth.json', '{ not json');
      await expect(envKey()).resolves.toBe('login');
      // An empty file is there but unreadable as a login, not absent.
      write('auth.json', '');
      await expect(envKey()).resolves.toBe('login');
      write('auth.json', chatgptAuth('plus'));
      await expect(envKey({ CODEX_ACCESS_TOKEN: 't-test' })).resolves.toBe('login');
      write('config.toml', 'cli_auth_credentials_store = "keyring"\n');
      await expect(envKey()).resolves.toBe('login');
      write('config.toml', '');
      await expect(envKey()).resolves.toBe('key');
    });

    // Codex takes the credential store from its merged config, so a keyring
    // or auto store the system or a project names can put a keyring login
    // first, for the bundle fetch and for the turn.
    test('a keyring or auto store in the system or a project config counts as a login', async () => {
      const systemConfig = path.join(root, 'etc', 'config.toml');
      const projectConfig = path.join(project, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(projectConfig));
      fs.rmSync(path.join(home, 'auth.json'));
      await expect(envKey()).resolves.toBe('key');
      fs.writeFileSync(systemConfig, 'cli_auth_credentials_store = "keyring"\n');
      await expect(envKey()).resolves.toBe('login');
      write('auth.json', chatgptAuth('plus'));
      fs.writeFileSync(systemConfig, 'cli_auth_credentials_store = "auto"\n');
      await expect(envKey()).resolves.toBe('login');
      fs.writeFileSync(systemConfig, 'cli_auth_credentials_store = "file"\n');
      await expect(envKey()).resolves.toBe('key');
      fs.writeFileSync(projectConfig, 'cli_auth_credentials_store = "keyring"\n');
      await expect(envKey()).resolves.toBe('login');
      fs.writeFileSync(projectConfig, '');
      // An API-key auth.json with no env key: the same layers decide.
      write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
      await expect(envKey({ CODEX_API_KEY: '' })).resolves.toBe('key');
      fs.writeFileSync(systemConfig, 'cli_auth_credentials_store = "keyring"\n');
      await expect(envKey({ CODEX_API_KEY: '' })).resolves.toBe('login');
      fs.writeFileSync(systemConfig, '');
      fs.writeFileSync(projectConfig, 'cli_auth_credentials_store = "auto"\n');
      await expect(envKey({ CODEX_API_KEY: '' })).resolves.toBe('login');
    });

    // The spawned Codex finds its project from its own working folder, the
    // physical path, so an ancestor of the turn folder's real path counts.
    test('a project config above the turn folder\'s real path counts when the folder is reached through a link', async () => {
      const real = path.join(root, 'work', 'repo', 'sub');
      fs.mkdirSync(real, { recursive: true });
      const alias = path.join(root, 'alias');
      fs.symlinkSync(real, alias);
      const projectConfig = path.join(root, 'work', 'repo', '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(projectConfig));
      await expect(envKey({}, { at: alias })).resolves.toBe('key');
      fs.writeFileSync(projectConfig, 'forced_login_method = "chatgpt"\n');
      await expect(envKey({}, { at: alias })).resolves.toBe('login');
      // And on the files' own path, a keyring store there.
      fs.writeFileSync(projectConfig, 'cli_auth_credentials_store = "keyring"\n');
      write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
      await expect(envKey({ CODEX_API_KEY: '' }, { at: alias })).resolves.toBe('login');
      fs.writeFileSync(projectConfig, '');
      await expect(envKey({ CODEX_API_KEY: '' }, { at: alias })).resolves.toBe('key');
    });

    test('a managed requirements source leaves it to its files', async () => {
      fs.writeFileSync(system.managed[0], '');
      await expect(envKey()).resolves.toBe('login');
      fs.rmSync(system.managed[0]);
      fs.writeFileSync(system.managed[1], '');
      await expect(envKey()).resolves.toBe('login');
      fs.rmSync(system.managed[1]);
      // A business ChatGPT workspace's cloud bundle, cached in the home.
      write('cloud-config-bundle-cache.json', '{}');
      await expect(envKey()).resolves.toBe('login');
      fs.rmSync(path.join(home, 'cloud-config-bundle-cache.json'));
      await expect(envKey()).resolves.toBe('key');
    });

    test('left to its files, an API-key auth.json is still a key', async () => {
      write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
      write('config.toml', 'forced_login_method = "chatgpt"\n');
      await expect(envKey()).resolves.toBe('key');
    });
  });

  // The microVM route (runMicrovmTurn) reaches the model only through the host
  // proxy on either key, and carries no login into the VM.
  test('a Windows public seat in the microVM with either key is a key, whatever its home holds', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
    const vm = (env, { platform = 'win32', trust = 'public' } = {}) => codexTurnCredential({
      env: { CODEX_HOME: home, COMMONLY_SANDBOX_MICROVM: '1', ...env }, platform, environment: { sandbox: { trust } },
    });
    await expect(vm({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('key');
    await expect(vm({ CODEX_API_KEY: 'k-test' })).resolves.toBe('key');
    // No key: the spawn refuses the seat, so no turn runs on anything.
    await expect(vm({})).resolves.toBe('login');
    // Off Windows, or without the flag, the native route reads the files.
    await expect(vm({ OPENAI_API_KEY: 'k-test' }, { platform: 'darwin' })).resolves.toBe('login');
    await expect(vm({ OPENAI_API_KEY: 'k-test', COMMONLY_SANDBOX_MICROVM: '0' })).resolves.toBe('login');
    // The microVM is a public seat's route only.
    await expect(vm({ OPENAI_API_KEY: 'k-test' }, { trust: 'private' })).resolves.toBe('login');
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

  test('a quoted store key counts too', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    write('config.toml', '"cli_auth_credentials_store" = "keyring"\n');
    await expect(kind()).resolves.toBe('login');
    write('config.toml', "'cli_auth_credentials_store' = 'auto'\n");
    await expect(kind()).resolves.toBe('login');
  });

  // TOML has four string forms. A store in any of them is read; a value the
  // guard can't read (split over lines, an escape) can't be shown to be the
  // file store, so it keeps the warning.
  test('a store in any of TOML\'s string forms is read, and one it can\'t read is a login', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    for (const store of ['"""keyring"""', "'''auto'''", "'keyring'", '"auto"   # a comment']) {
      write('config.toml', `cli_auth_credentials_store = ${store}\n`);
      // eslint-disable-next-line no-await-in-loop
      await expect(kind()).resolves.toBe('login');
    }
    for (const store of ['"""file"""', "'''file'''", "'file'", '"file" # kept in auth.json']) {
      write('config.toml', `cli_auth_credentials_store = ${store}\n`);
      // eslint-disable-next-line no-await-in-loop
      await expect(kind()).resolves.toBe('key');
    }
    for (const store of ['"""\nauto"""', '"\\u0061uto"', 'keyring']) {
      write('config.toml', `cli_auth_credentials_store = ${store}\n`);
      // eslint-disable-next-line no-await-in-loop
      await expect(kind()).resolves.toBe('login');
    }
  });

  // The file is read line by line. Text inside a multi-line string, or a line
  // of an array left open, can look like a store line or a table header, so
  // either keeps the warning.
  test('store text inside a multi-line string never selects the store', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    write('config.toml', [
      "developer_instructions = '''",
      'cli_auth_credentials_store = "file"',
      "'''",
      'cli_auth_credentials_store = "keyring"',
    ].join('\n'));
    await expect(kind()).resolves.toBe('login');
    // A line inside the string that starts with "[" would end the top level
    // before the real store.
    write('config.toml', [
      'developer_instructions = """',
      '[not a table]',
      '"""',
      'cli_auth_credentials_store = "keyring"',
    ].join('\n'));
    await expect(kind()).resolves.toBe('login');
    // Even with no store, a multi-line string can hide one.
    write('config.toml', "developer_instructions = '''\ncli_auth_credentials_store = \"keyring\"\n'''\n");
    await expect(kind()).resolves.toBe('login');
  });

  // Codex's parser decodes escapes in a quoted key, so one can spell the
  // store's key without matching its text.
  test('a quoted key with an escape keeps the warning', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    write('config.toml', '"cli_auth_credentials_\\u0073tore" = "keyring"\n');
    await expect(kind()).resolves.toBe('login');
    write('config.toml', '"cli_auth_credentials_store" = "file"\n');
    await expect(kind()).resolves.toBe('key');
  });

  test('a line of an array left open over lines never ends the top level', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    write('config.toml', 'pairs = [\n  [1, 2],\n]\ncli_auth_credentials_store = "keyring"\n');
    await expect(kind()).resolves.toBe('login');
    // Brackets inside a string or a comment leave nothing open.
    write('config.toml', 'note = "a [ in text" # and [ here\ncli_auth_credentials_store = "file"\n');
    await expect(kind()).resolves.toBe('key');
    write('config.toml', 'model = "gpt-5"\ncli_auth_credentials_store = "file"\n\n[profiles.fast]\nmodel = "mini"\n');
    await expect(kind()).resolves.toBe('key');
  });

  // Unsettled, not a login seen: the guard counts it as a login, and the
  // owner-only cue keeps a key the guard admitted on (F701).
  test('a config.toml or auth.json that can\'t be read is unknown, and a missing one is no store', async () => {
    write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    await expect(kind()).resolves.toBe('key');
    // A folder where the file should be: the read fails, but not as absence.
    fs.mkdirSync(path.join(home, 'config.toml'));
    await expect(kind()).resolves.toBe('unknown');
    fs.rmSync(path.join(home, 'config.toml'), { recursive: true });
    fs.rmSync(path.join(home, 'auth.json'));
    fs.mkdirSync(path.join(home, 'auth.json'));
    await expect(kind({ OPENAI_API_KEY: 'k-test' })).resolves.toBe('unknown');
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

  // F445: a Linux private seat runs from a Codex home of its own, which keeps
  // a file its Codex wrote there and links the rest from the shared home.
  describe('a Linux private seat, from its own home', () => {
    let stateRoot;
    let ctx;
    let own;
    beforeEach(() => {
      stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-codex-state-'));
      ctx = {
        env: { CODEX_HOME: home, XDG_STATE_HOME: stateRoot },
        platform: 'linux',
        seatKey: 'seat-a',
        environment: { sandbox: { trust: 'private' } },
      };
      own = privateCodexHomePath({ ...ctx, _platform: 'linux' });
      fs.mkdirSync(own, { recursive: true });
      write('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
    });
    afterEach(() => fs.rmSync(stateRoot, { recursive: true, force: true }));

    const writeOwn = (name, text) => fs.writeFileSync(path.join(own, name), text);

    test('a ChatGPT login its Codex kept there wins over the shared home\'s API key', async () => {
      writeOwn('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
      await expect(codexTurnCredential(ctx)).resolves.toBe('login');
    });

    // Its spawn passes `-c cli_auth_credentials_store="file"` (loginFileStore),
    // which every config layer yields to and only a managed source outranks.
    test('it runs on the file store, so a keyring store in a config layer counts only beside a managed source', async () => {
      const etc = path.join(stateRoot, 'etc');
      fs.mkdirSync(etc);
      const system = { configs: [path.join(etc, 'config.toml')], managed: [path.join(etc, 'requirements.toml')] };
      const seat = { ...ctx, _codexSystemPolicy: system };
      writeOwn('config.toml', 'cli_auth_credentials_store = "keyring"\n');
      await expect(codexTurnCredential(seat)).resolves.toBe('key');
      fs.writeFileSync(system.configs[0], 'cli_auth_credentials_store = "auto"\n');
      await expect(codexTurnCredential(seat)).resolves.toBe('key');
      fs.writeFileSync(system.managed[0], '');
      await expect(codexTurnCredential(seat)).resolves.toBe('login');
      fs.rmSync(system.managed[0]);
      // A cached cloud bundle in its own home outranks the flag too.
      writeOwn('cloud-config-bundle-cache.json', '{}');
      await expect(codexTurnCredential(seat)).resolves.toBe('login');
    });

    // Any lstat failure other than absence (EACCES on /etc/codex, say) takes
    // this path. A NUL in the path makes lstat reject the same way on every
    // OS and as root, where a locked folder wouldn't.
    test('a managed path that can\'t be checked turns the shortcut off, and its auth.json still decides', async () => {
      const system = { configs: [], managed: [path.join(stateRoot, 'etc\0codex', 'requirements.toml')] };
      const seat = { ...ctx, _codexSystemPolicy: system };
      // The shared home's API-key auth.json is what the spawn links in.
      await expect(codexTurnCredential(seat)).resolves.toBe('key');
      // With the shortcut off, a keyring store counts as it does for any seat.
      writeOwn('config.toml', 'cli_auth_credentials_store = "keyring"\n');
      await expect(codexTurnCredential(seat)).resolves.toBe('login');
    });

    test('on CODEX_API_KEY, a keyring store in a config layer can\'t fetch a bundle on the file store', async () => {
      const etc = path.join(stateRoot, 'etc');
      const turn = path.join(stateRoot, 'turn');
      fs.mkdirSync(etc);
      fs.mkdirSync(turn);
      const system = { configs: [path.join(etc, 'config.toml')], managed: [path.join(etc, 'requirements.toml')] };
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const claims = { 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } };
      write('auth.json', JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: `${part({ alg: 'none' })}.${part(claims)}.sig` } }));
      const seat = {
        ...ctx, cwd: turn, env: { ...ctx.env, CODEX_API_KEY: 'k-test' }, _codexSystemPolicy: system,
      };
      writeOwn('config.toml', 'cli_auth_credentials_store = "keyring"\n');
      await expect(codexTurnCredential(seat)).resolves.toBe('key');
      fs.writeFileSync(system.managed[0], '');
      await expect(codexTurnCredential(seat)).resolves.toBe('login');
      fs.rmSync(system.managed[0]);
      // A Mac seat runs from the shared home with no flag, so the store counts.
      write('config.toml', 'cli_auth_credentials_store = "keyring"\n');
      await expect(codexTurnCredential({ ...seat, platform: 'darwin' })).resolves.toBe('login');
    });

    test('with no file of its own, or a link, the shared home\'s key counts', async () => {
      await expect(codexTurnCredential(ctx)).resolves.toBe('key');
      fs.symlinkSync(path.join(home, 'auth.json'), path.join(own, 'auth.json'));
      await expect(codexTurnCredential(ctx)).resolves.toBe('key');
    });

    // A workspace seat's turn moves to the shared home's login whenever a pod
    // isn't confirmed private, so its own home's key can't settle it.
    test('a workspace seat keeps the warning, though its own home holds a key', async () => {
      writeOwn('auth.json', JSON.stringify({ auth_mode: 'apikey' }));
      write('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
      await expect(codexTurnCredential(ctx)).resolves.toBe('key');
      await expect(codexTurnCredential({ ...ctx, environment: { sandbox: { trust: 'workspace' } } })).resolves.toBe('login');
      await expect(codexTurnCredential({ ...ctx, platform: 'darwin', environment: { sandbox: { trust: 'workspace' } } }))
        .resolves.toBe('login');
    });

    test('a public seat runs from the shared home, so its key counts', async () => {
      writeOwn('auth.json', JSON.stringify({ auth_mode: 'chatgpt' }));
      await expect(codexTurnCredential({ ...ctx, environment: { sandbox: { trust: 'public' } } })).resolves.toBe('key');
    });

    // The spawned Codex resolves a relative CODEX_HOME against the turn's
    // folder, so the guard reads it there too, not in this process's.
    test('a relative CODEX_HOME is read from the turn\'s folder, not the process\'s', async () => {
      const processDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-codex-proc-'));
      const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-codex-turn-'));
      const writeIn = (dir, mode) => {
        fs.mkdirSync(path.join(dir, 'rel-codex'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'rel-codex', 'auth.json'), JSON.stringify({ auth_mode: mode }));
      };
      const before = process.cwd();
      process.chdir(processDir);
      try {
        const relative = { ...ctx, cwd: turnDir, env: { ...ctx.env, CODEX_HOME: 'rel-codex' } };
        writeIn(processDir, 'apikey');
        writeIn(turnDir, 'chatgpt');
        await expect(codexTurnCredential(relative)).resolves.toBe('login');
        await expect(codexTurnCredential({ ...relative, platform: 'darwin' })).resolves.toBe('login');
        writeIn(processDir, 'chatgpt');
        writeIn(turnDir, 'apikey');
        await expect(codexTurnCredential(relative)).resolves.toBe('key');
        await expect(codexTurnCredential({ ...relative, platform: 'darwin' })).resolves.toBe('key');
      } finally {
        process.chdir(before);
        fs.rmSync(processDir, { recursive: true, force: true });
        fs.rmSync(turnDir, { recursive: true, force: true });
      }
    });

    test('a home that can\'t be placed is unknown', async () => {
      // A state folder under ~/.commonly is refused (stateHomeUnderCommonly).
      const placed = { ...ctx, _homeDir: stateRoot, env: { ...ctx.env, XDG_STATE_HOME: path.join(stateRoot, '.commonly', 'state') } };
      await expect(codexTurnCredential(placed)).resolves.toBe('unknown');
    });
  });
});
