const { withSuppliers, withRuntimeOf, withoutSettings } = require('../../../services/runtimeSettingSuppliers');

const before = {
  runtime: { runtimeType: 'webhook', webhookUrl: 'https://a.example.com', webhookSecret: 'old' },
  suppliedBy: [{ key: 'runtime.webhookUrl', by: 'ann' }],
};

describe('whose each key in an agent\'s settings is', () => {
  it('names the writer for a new or changed one, and leaves an unchanged one as it was', () => {
    const after = { runtime: { ...before.runtime, skillEnv: { s: { apiKey: 'k' } } }, suppliedBy: [{ key: 'runtime.webhookSecret', by: 'sent' }] };
    expect(withSuppliers(before, after, 'bob').suppliedBy).toEqual([
      { key: 'runtime.webhookUrl', by: 'ann' }, { key: 'runtime.skillEnv.s', by: 'bob' },
    ]);
    expect(withSuppliers(new Map(Object.entries(before)), { runtime: { webhookUrl: 'https://b.example.com' } }, 'bob').suppliedBy)
      .toEqual([{ key: 'runtime.webhookUrl', by: 'bob' }]);
  });

  const HEADERS = { Authorization: 'Bearer ann-key' };
  const http = (extra) => ({ name: 'crm', transport: 'http', url: 'https://crm.example.com/mcp', ...extra });
  const stdio = (command, env) => ({ name: 'crm', transport: 'stdio', command, ...(env ? { env } : {}) });
  it.each([
    ['another field of a tool', http({ headers: HEADERS }), http({ headers: { ...HEADERS, 'X-Team': 'b' } }), 'ann'],
    ['a tool\'s address, its key left in', http({ headers: HEADERS }), http({ url: 'https://two.example.com/mcp', headers: HEADERS }), 'ann'],
    ['a tool\'s key', http({ headers: HEADERS }), http({ headers: { Authorization: 'Bearer bob-key' } }), 'bob'],
    ['the address of a tool with no key', http(), http({ url: 'https://two.example.com/mcp' }), 'bob'],
    ['another field of a tool with no key', http(), http({ transport: 'sse' }), 'ann'],
    ['a tool that had no key, by adding one', http(), http({ headers: HEADERS }), 'bob'],
    ['a plain variable beside the key', stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'a' }), stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'b' }), 'ann'],
    ['the key beside a plain variable', stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'a' }), stdio(['crm'], { CRM_TOKEN: 'bob-key', REGION: 'a' }), 'bob'],
    ['an argument beside the key', stdio(['crm', '--api-key', 'ann-key']), stdio(['crm', '--api-key', 'ann-key', '--fast']), 'ann'],
    ['the key in an argument', stdio(['crm', '--api-key=ann-key', '--fast']), stdio(['crm', '--api-key=bob-key', '--fast']), 'bob'],
    ...[['MAX_TOKENS', '4096'], ['AUTH_MODE', 'token'], ['USE_AUTH', '1'], ['KEY_ROTATION', 'true']].map(([name, value]) => [
      `the key beside an unchanged ${name}`, stdio(['crm'], { API_KEY: 'ann-key', [name]: value }), stdio(['crm'], { API_KEY: 'bob-key', [name]: value }), 'bob',
    ]),
    ['a plain setting beside the key', stdio(['crm'], { API_KEY: 'ann-key', MAX_TOKENS: '4096' }), stdio(['crm'], { API_KEY: 'ann-key', MAX_TOKENS: '8192' }), 'ann'],
    ['the key, its old value left in a plain variable', stdio(['crm'], { API_KEY: 'ann-key', NOTE: 'x' }), stdio(['crm'], { API_KEY: 'bob-key', NOTE: 'was ann-key' }), 'bob'],
    ['an argument beside a header with the key', stdio(['crm', '--header', 'Authorization: Bearer ann-key']), stdio(['crm', '--header', 'Authorization: Bearer ann-key', '--fast']), 'ann'],
    ['the key of a header in an argument', stdio(['crm', '--header=X-Api-Key: ann-key', '--fast']), stdio(['crm', '--header=X-Api-Key: bob-key', '--fast']), 'bob'],
    ['the variable the key is in', stdio(['crm'], { CRM_TOKEN: 'ann-key' }), stdio(['crm'], { CRM_VALUE: 'ann-key' }), 'ann'],
    ['the key, from a header to a variable', http({ headers: HEADERS }), stdio(['crm'], { CRM_TOKEN: 'ann-key' }), 'ann'],
    ['the key beside an unchanged sign-in address', stdio(['crm'], { API_KEY: 'ann-key', AUTH_URL: 'https://id.example.com/a' }), stdio(['crm'], { API_KEY: 'bob-key', AUTH_URL: 'https://id.example.com/a' }), 'bob'],
    ...[['AUTH_DOMAIN', 'acme.auth0.example'], ['AUTH_REGION', 'us-east-1'], ['SESSION_NAME', 'crm-prod-2'], ['AUTHORITY', 'login.acme.example']].map(([name, value]) => [
      `the key beside an unchanged ${name}`, stdio(['crm'], { API_KEY: 'ann-key', [name]: value }), stdio(['crm'], { API_KEY: 'bob-key', [name]: value }), 'bob',
    ]),
    ['the key in an address', http({ url: 'https://crm.example.com/mcp?team=a&api_key=ann-key' }), http({ url: 'https://crm.example.com/mcp?team=b&api_key=ann-key' }), 'ann'],
    ['the key beside a header that names its variable', stdio(['crm', '--header', 'Authorization: Bearer ${API_KEY}'], { API_KEY: 'ann-key' }), // eslint-disable-line no-template-curly-in-string
      stdio(['crm', '--header', 'Authorization: Bearer ${API_KEY}'], { API_KEY: 'bob-key' }), 'bob'], // eslint-disable-line no-template-curly-in-string
  ])('%s changed: it is the writer\'s only when the key or address was replaced', (_, first, then, whose) => {
    const saved = { environment: { mcp: [first] }, suppliedBy: [{ key: 'environment.mcp.crm', by: 'ann' }] };
    expect(withSuppliers(saved, { environment: { mcp: [then] } }, 'bob').suppliedBy).toEqual([{ key: 'environment.mcp.crm', by: whose }]);
  });

  const withKey = stdio(['crm'], { API_KEY: 'ann-key' });
  const plain = stdio(['crm', '--fast']);
  it.each([
    ['a tool with a key is renamed', [withKey], [{ ...withKey, name: 'two' }], ['ann']],
    ['a tool with no key is renamed', [plain], [{ ...plain, name: 'two' }], ['ann']],
    ['a tool is renamed and gets another key', [withKey], [{ ...stdio(['crm'], { API_KEY: 'bob-key' }), name: 'two' }], ['bob']],
    ['a second tool takes the same key', [withKey], [withKey, { ...withKey, name: 'two' }], ['ann', 'ann']],
    ['a second tool runs the same command with no key', [plain], [plain, { ...plain, name: 'two' }], ['ann', 'bob']],
  ])('names whose the key is when %s', (_, first, then, whose) => {
    const saved = { environment: { mcp: first }, suppliedBy: [{ key: 'environment.mcp.crm', by: 'ann' }] };
    expect(withSuppliers(saved, { environment: { mcp: then } }, 'bob').suppliedBy)
      .toEqual(then.map(({ name }, at) => ({ key: `environment.mcp.${name}`, by: whose[at] })));
  });

  const recorded = (mcp, people) => ({
    environment: { mcp }, suppliedBy: people.map((by) => ({ key: 'environment.mcp.crm', by })),
  });
  const peopleOf = (config) => (config.suppliedBy || []).map(({ key, by }) => `${key.split('.').pop()}:${by}`);

  it('names everyone whose key is in a tool, and the tool goes when either of them does', () => {
    const both = stdio(['crm'], { API_KEY: 'ann-key', OTHER_TOKEN: 'bob-key' });
    const saved = withSuppliers(recorded([withKey], ['ann']), { environment: { mcp: [both] } }, 'bob');
    expect(peopleOf(saved)).toEqual(['crm:ann', 'crm:bob']);
    expect(peopleOf(withSuppliers(saved, { environment: { mcp: [{ ...both, args: ['--fast'] }] } }, 'cat'))).toEqual(['crm:ann', 'crm:bob']);
    ['ann', 'bob'].forEach((person) => {
      expect(withoutSettings(saved, (by) => by === person)).toEqual({
        config: { environment: { mcp: [] } }, ended: ['keys'], alsoIn: [person === 'ann' ? 'bob' : 'ann'],
      });
    });
    expect(withoutSettings(saved, (by) => !by).ended).toEqual([]);
    expect(peopleOf(withSuppliers(saved, { environment: { mcp: [stdio(['crm'], { API_KEY: 'cat-key' })] } }, 'cat'))).toEqual(['crm:cat']);
  });

  it('names someone who adds a key to a tool nobody is recorded for, and keeps that the other is unknown', () => {
    const both = stdio(['crm'], { API_KEY: 'ann-key', OTHER_TOKEN: 'bob-key' });
    expect(peopleOf(withSuppliers(recorded([withKey], []), { environment: { mcp: [both] } }, 'bob'))).toEqual(['crm:', 'crm:bob']);
  });

  it('takes out a tool with an unknown key in it when the unknown ones go', () => {
    const saved = { ...recorded([withKey], ['', 'bob']), runtime: {} };
    expect(withoutSettings(saved, (by) => !by)).toMatchObject({ ended: ['keys'], alsoIn: ['bob'], config: { environment: { mcp: [] } } });
    expect(withoutSettings(saved, (by) => by === 'bob').alsoIn).toEqual([]);
  });

  it.each([
    ['GITHUB_PAT', 'ann-pat'], ['DATABASE_URL', 'postgres://crm:ann-pw@db.example.com/crm', 'postgres://crm:bob-pw@db.example.com/crm'], ['SLACK_URL', 'https://hooks.example.com/T1/B1'],
    ['PASSWORD', 'hunter'], ['DB_PIN', '4821'], ['CRM_ACCESS', 'ann-9f2c'], ['PASSPORT', 'ann-passport'],
  ])('knows the value of %s for a key', (name, value, another = `${value}2`) => {
    const tool = (env, ...args) => stdio(['crm', ...args], env);
    const then = (next) => peopleOf(withSuppliers(recorded([tool({ [name]: value })], ['ann']), { environment: { mcp: [next] } }, 'bob'));
    expect(then(tool({ [name]: value }, '--fast'))).toEqual(['crm:ann']);
    expect(then(tool({ [name]: value, API_KEY: 'bob-key' }))).toEqual(['crm:ann', 'crm:bob']);
    expect(then(tool({ [name]: another }))).toEqual(['crm:bob']);
  });

  it('records a person once for two tools with one name, however often they are saved', () => {
    let saved = recorded([withKey, withKey], ['ann']);
    for (let round = 0; round < 4; round += 1) saved = withSuppliers(saved, { environment: { mcp: [withKey, { ...withKey, args: [`${round}`] }] } }, 'bob');
    expect(peopleOf(saved)).toEqual(['crm:ann']);
  });

  it.each([
    ['DB_PASSWORD', 'postgres'], ['DB_PASSWORD', '4821'], ['USE_PASSWORD', 'true'], ['PWD', '/workspace'],
  ])('ties no other tool to the person who saved %s=%s', (name, value) => {
    const first = stdio(['crm'], { [name]: value, API_KEY: 'ann-key' });
    const second = { ...stdio(['mail'], { DB_USER: value, API_KEY: 'bob-key' }), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([first], ['ann']), { environment: { mcp: [first, second] } }, 'bob')))
      .toEqual(['crm:ann', 'mail:bob']);
  });

  it.each([
    ['GITHUB_ORG', 'acme-inc', 'ORG'], ['PATH', '/usr/bin:/bin', 'PATH'], ['LANG', 'en_US.UTF-8', 'LANG'],
    ['TZ', 'America/Los_Angeles', 'TZ'], ['CRM_SITE', 'acme-inc', 'MAIL_SITE'],
    ['CLOUDFLARE_ACCOUNT_ID', 'a1b2c3d4e5f6a1b2c3d4e5f6', 'ACCOUNT_ID'], ['KEYCLOAK_CLIENT_ID', 'acme-crm-2', 'KEYCLOAK_CLIENT_ID'],
    ['GIT_AUTHOR_EMAIL', 'team@acme.example', 'GIT_AUTHOR_EMAIL'],
  ])('ties no other tool to the person whose tool has the same %s', (name, value, theirs) => {
    const first = stdio(['crm'], { [name]: value, API_KEY: 'ann-key' });
    const second = { ...stdio(['mail'], { [theirs]: value, API_KEY: 'bob-key' }), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([first], ['ann']), { environment: { mcp: [first, second] } }, 'bob')))
      .toEqual(['crm:ann', 'mail:bob']);
  });

  it.each(['mcp-server-git==2025.1.14', 'token-server==2025.1.14', 'acme-crm-connector-10.21.3'])('knows %s for a package, not a key', (name) => {
    const tool = (API_KEY, extra) => ({ ...stdio(['uvx', name], { API_KEY }), ...extra });
    const saved = recorded([tool('ann-key')], ['ann']);
    const then = (...mcp) => peopleOf(withSuppliers(saved, { environment: { mcp } }, 'bob'));
    expect(then(tool('ann-key'), tool('bob-key', { name: 'mail' }))).toEqual(['crm:ann', 'mail:bob']);
    expect(then(tool('bob-key'))).toEqual(['crm:bob']);
  });

  const LONG = 'a1b2c3d4e5f6a1b2c3d4';
  const notion = (key, version) => stdio(['crm'], {
    OPENAPI_MCP_HEADERS: JSON.stringify({ Authorization: `Bearer ${key}`, 'Notion-Version': version }),
  });
  it.each([
    ['headers written as JSON', notion('ann-key', '2022-06-28'), notion('ann-key', '2025-09-03'), notion('bob-key', '2022-06-28')],
    ['options written as JSON', stdio(['crm', '--config', '{"apiKey":"ann-key","fast":false}']),
      stdio(['crm', '--config', '{"apiKey":"ann-key","fast":true}']), stdio(['crm', '--config', '{"apiKey":"bob-key","fast":false}'])],
    ['options written as JSON after an equals sign', stdio(['crm', '--config={"apiKey":"ann-key", "fast":false}']),
      stdio(['crm', '--config={"apiKey":"ann-key", "fast":true}']), stdio(['crm', '--config={"apiKey":"bob-key", "fast":false}'])],
    ['a variable written as JSON in a command', stdio(['docker', '-e', 'CRM={"access":"ann-9f2c","fast":false}']),
      stdio(['docker', '-e', 'CRM={"access":"ann-9f2c","fast":true}']), stdio(['docker', '-e', 'CRM={"access":"bob-7d1e","fast":false}'])],
    ['a connection string', stdio(['crm', 'postgresql://app:ann-pw@db.example.com/crm']),
      stdio(['crm', 'postgresql://app:ann-pw@db.example.com/crm?sslmode=require']), stdio(['crm', 'postgresql://app:bob-pw@db.example.com/crm'])],
    ['a connection string with a weak password', stdio(['crm'], { DATABASE_URL: 'postgresql://app:postgres@db.example.com/crm' }),
      stdio(['crm'], { DATABASE_URL: 'postgresql://app:postgres@db.example.com/two' }), stdio(['crm'], { DATABASE_URL: 'postgresql://app:bob-pw@db.example.com/crm' })],
    ['an address with a token', http({ url: `https://${LONG}@crm.example.com/mcp` }),
      http({ url: `https://${LONG}@crm.example.com/sse` }), http({ url: 'https://b1b2c3d4e5f6a1b2c3d4@crm.example.com/mcp' })],
    ['an address with a key in its path', http({ url: `https://crm.example.com/s/${LONG}/mcp` }),
      http({ url: `https://crm.example.com/s/${LONG}/sse` }), http({ url: 'https://crm.example.com/s/b1b2c3d4e5f6a1b2c3d4/mcp' })],
  ])('follows the key in %s when the rest is edited', (_, first, edited, replaced) => {
    const then = (next) => peopleOf(withSuppliers(recorded([first], ['ann']), { environment: { mcp: [next] } }, 'bob'));
    expect(then(edited)).toEqual(['crm:ann']);
    expect(then(replaced)).toEqual(['crm:bob']);
  });

  it('follows a key out of JSON into a variable of its own', () => {
    expect(peopleOf(withSuppliers(recorded([notion('ann-key', '2022-06-28')], ['ann']), {
      environment: { mcp: [stdio(['crm'], { NOTION_TOKEN: 'ann-key' })] },
    }, 'bob'))).toEqual(['crm:ann']);
  });

  it('reads settings nested very deep as a text', () => {
    const text = `${'['.repeat(40000)}${']'.repeat(40000)}`;
    expect(peopleOf(withSuppliers({}, { environment: { mcp: [stdio(['crm', text])] } }, 'bob'))).toEqual(['crm:bob']);
  });

  it.each([
    ['CLOUDFLARE_ACCOUNT_ID', LONG], ['TWILIO_ACCOUNT_SID', LONG], ['GIT_AUTHOR_EMAIL', 'team@acme.example'],
    ['REPO_URL', 'ssh://git@git.example.com/crm.git'],
  ])('is the writer\'s alone once they replaced the key beside an unchanged %s', (name, value) => {
    const tool = (API_TOKEN) => stdio(['crm'], { API_TOKEN, [name]: value });
    expect(peopleOf(withSuppliers(recorded([tool('ann-key')], ['ann']), { environment: { mcp: [tool('bob-key')] } }, 'bob')))
      .toEqual(['crm:bob']);
  });

  it('follows a well-known kind of key into another tool, also with no name', () => {
    const key = 'ghp_abcdefghijklmnopqrstuvwxyz';
    const second = { ...stdio(['mail', key]), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([stdio(['crm', key])], ['ann']), { environment: { mcp: [second] } }, 'bob'))).toEqual(['mail:ann']);
  });

  it('follows a key with no name within its own tool only', () => {
    const key = LONG;
    const saved = recorded([stdio(['crm', key])], ['ann']);
    const then = (...mcp) => peopleOf(withSuppliers(saved, { environment: { mcp } }, 'bob'));
    expect(then(stdio(['crm', key, '--fast']))).toEqual(['crm:ann']);
    expect(then(stdio(['crm'], { CRM_TOKEN: key }))).toEqual(['crm:ann']);
    expect(then(stdio(['crm', key]), { ...stdio(['mail', key]), name: 'mail' })).toEqual(['crm:ann', 'mail:bob']);
  });

  it('knows each of two tools with one command when both are renamed at once', () => {
    const tool = (name, CRM_ACCESS) => ({ ...stdio(['crm'], { CRM_ACCESS }), name });
    const saved = {
      environment: { mcp: [tool('one', 'ann-9f2c'), tool('two', 'cat-7d1e')] },
      suppliedBy: [{ key: 'environment.mcp.one', by: 'ann' }, { key: 'environment.mcp.two', by: 'cat' }],
    };
    expect(peopleOf(withSuppliers(saved, { environment: { mcp: [tool('three', 'ann-9f2c'), tool('four', 'cat-7d1e')] } }, 'bob')))
      .toEqual(['three:ann', 'four:cat']);
  });

  it('follows a key under a name that says nothing, to another variable and through a rename', () => {
    const saved = recorded([stdio(['crm'], { CRM_ACCESS: 'ann-9f2c', API_KEY: 'ann-key' })], ['ann']);
    const then = (next) => peopleOf(withSuppliers(saved, { environment: { mcp: [next] } }, 'bob'));
    expect(then(stdio(['crm'], { CRM_TOKEN: 'ann-9f2c' }))).toEqual(['crm:ann']);
    expect(then(stdio(['crm'], { CRM_ENTRY: 'ann-9f2c' }))).toEqual(['crm:ann']);
    expect(then({ ...stdio(['crm'], { CRM_ACCESS: 'ann-9f2c', API_KEY: 'bob-key' }), name: 'two' })).toEqual(['two:ann', 'two:bob']);
    expect(then({ ...stdio(['crm'], { CRM_ACCESS: 'bob-1a2b' }), name: 'two' })).toEqual(['two:bob']);
  });

  it('keeps a long key with its supplier in another tool, whatever its name', () => {
    const env = { CRM_ACCESS: LONG };
    const second = { ...stdio(['mail'], { MAIL_ENTRY: env.CRM_ACCESS }), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([stdio(['crm'], env)], ['ann']), { environment: { mcp: [second] } }, 'bob'))).toEqual(['mail:ann']);
  });

  it('goes by the variable for a weak password', () => {
    const tool = (DB_PASSWORD, extra) => stdio(['crm'], { DB_USER: 'admin', DB_PASSWORD, ...extra });
    const then = (next) => peopleOf(withSuppliers(recorded([tool('admin')], ['ann']), { environment: { mcp: [next] } }, 'bob'));
    expect(then(tool('bobs-own'))).toEqual(['crm:bob']);
    expect(then(tool('admin', { REGION: 'b' }))).toEqual(['crm:ann']);
    expect(then({ ...tool('admin'), name: 'two' })).toEqual(['two:ann']);
  });

  it.each([
    'https://crm.example.com/s/a1b2c3d4e5f6a1b2c3d4/mcp', 'https://crm.example.com/customer-relations-server/a1b2c3d4e5f6a1b2c3d4',
  ])('knows a key in the path of %s', (url) => {
    const tool = (extra) => http({ url, ...extra });
    expect(peopleOf(withSuppliers(recorded([tool()], ['ann']), { environment: { mcp: [tool({ headers: { 'X-Api-Key': 'bob-key' } })] } }, 'bob')))
      .toEqual(['crm:ann', 'crm:bob']);
    expect(peopleOf(withSuppliers(recorded([tool()], ['ann']), { environment: { mcp: [{ ...tool({ headers: HEADERS }), name: 'two' }] } }, 'bob')))
      .toEqual(['two:ann', 'two:bob']);
  });

  it('knows a key in a variable passed to a command', () => {
    const first = stdio(['docker', 'run', '-e', 'GITHUB_PAT=ann-pat', 'crm']);
    expect(peopleOf(withSuppliers(recorded([first], ['ann']), {
      environment: { mcp: [stdio([...first.command, '--fast'])] },
    }, 'bob'))).toEqual(['crm:ann']);
  });

  it('keeps a skill\'s key with its supplier when a plain value beside it changes', () => {
    const skill = (REGION) => ({ runtime: { skillEnv: { repo: { env: { GITHUB_PAT: 'ann-pat', REGION } } } } });
    const saved = { ...skill('a'), suppliedBy: [{ key: 'runtime.skillEnv.repo', by: 'ann' }] };
    expect(withSuppliers(saved, skill('b'), 'bob').suppliedBy).toEqual([{ key: 'runtime.skillEnv.repo', by: 'ann' }]);
  });

  it('reads many entries that share one key quickly', () => {
    const many = (note) => ({ runtime: { skillEnv: Object.fromEntries(Array.from({ length: 3000 }, (_, at) => [`s${at}`, { KEY: 'shared-key', note }])) } });
    const started = Date.now();
    withSuppliers(many('a'), many('b'), 'bob');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('leaves a separate tool its own supplier when only a plain value is the same', () => {
    const first = stdio(['crm'], { API_KEY: 'ann-key', AUTH_REGION: 'us-east-1' });
    const second = { ...stdio(['mail'], { API_KEY: 'bob-key', REGION: 'us-east-1' }), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([first], ['ann']), { environment: { mcp: [first, second] } }, 'bob')))
      .toEqual(['crm:ann', 'mail:bob']);
  });

  it.each([
    ['one long word', 'a'.repeat(100000)],
    ['many pairs before a line break', `${'=a:x'.repeat(25000)}\n`],
    ['many short words', 'a '.repeat(50000)],
  ])('reads %s quickly', (_, text) => {
    const started = Date.now();
    const saved = { runtime: { skillEnv: { s: { note: text } } } };
    withSuppliers(saved, { runtime: { skillEnv: { s: { note: `${text}b` } } } }, 'bob');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('keeps an edited one with no record that way', () => {
    const saved = { runtime: { authProfiles: { a: { type: 'api_key', provider: 'one', key: 'k-1' } } } };
    const edited = { runtime: { authProfiles: { a: { type: 'api_key', provider: 'two', key: 'k-1' } } } };
    expect(withSuppliers(saved, edited, 'bob')).toEqual(edited);
  });

  it('keeps no record when there is nothing to record', () => {
    expect(withSuppliers(null, { model: 'm', suppliedBy: [{ key: 'x', by: 'sent' }] }, 'bob')).toEqual({ model: 'm' });
    expect(withSuppliers(before, { runtime: { runtimeType: 'webhook' } }, 'bob')).toEqual({ runtime: { runtimeType: 'webhook' } });
  });

  it('carries the record along with a runtime copied from another row', () => {
    const config = { environment: { provider: { id: 'p' } }, suppliedBy: [{ key: 'environment.provider', by: 'cat' }] };
    expect(withRuntimeOf(config, before)).toEqual({
      environment: config.environment,
      runtime: before.runtime,
      suppliedBy: [{ key: 'environment.provider', by: 'cat' }, { key: 'runtime.webhookUrl', by: 'ann' }],
    });
  });

  it('takes out only the ones asked for', () => {
    const config = {
      ...before, environment: { model: 'm', mcp: [{ name: 'one' }, { name: 'two' }] }, suppliedBy: [...before.suppliedBy, { key: 'environment.mcp.two', by: 'ann' }],
    };
    expect(withoutSettings(config, (by) => by === 'ann')).toEqual({
      config: { runtime: { runtimeType: 'webhook', webhookSecret: 'old' }, environment: { model: 'm', mcp: [{ name: 'one' }] } },
      ended: ['webhook', 'keys'],
      alsoIn: [],
    });
    expect(withoutSettings(config, (by) => !by).ended).toEqual(['keys']);
    expect(config.runtime.webhookUrl).toBe('https://a.example.com');
  });
});
