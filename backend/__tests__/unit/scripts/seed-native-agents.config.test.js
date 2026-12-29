/**
 * buildInstallationConfig — the manifest→installation config projection.
 *
 * The heartbeat block is the regression under test. #833 made heartbeat
 * dispatch opt-in (`config.heartbeat.enabled === true`); the seeder never
 * projected the manifest's declared heartbeat into that flag, so
 * pod-summarizer — whose ONLY trigger is the heartbeat — stopped running
 * entirely at the 2026-08-04 deploy: an 8-day silent first-party outage,
 * surfaced by the #891 reviews. A manifest that declares
 * `triggers: ['heartbeat']` IS the owner's choice; the projection makes the
 * scheduler see it.
 */

const {
  buildInstallationConfig, buildRegistryManifest, MANIFEST_CONFIG_KEYS, INSTALL_TIME_ONLY_CONFIG_KEYS,
} = require('../../../scripts/seed-native-agents');
const { FIRST_PARTY_APPS } = require('../../../config/native-agents/apps');

const baseApp = {
  agentName: 'test-app',
  displayName: 'Test App',
  description: 'x',
  systemPrompt: 'do the thing',
  model: 'test/model',
  tools: ['post_message'],
};

describe('buildInstallationConfig', () => {
  test('a manifest-declared heartbeat trigger opts the install in, interval on the key the scheduler reads', () => {
    const config = buildInstallationConfig({
      ...baseApp,
      triggers: ['heartbeat'],
      heartbeatIntervalMinutes: 360,
    });
    // `enabled: true` is the only value schedulerService dispatches on (#833),
    // and `everyMinutes` is what resolveHeartbeatIntervalMinutes reads —
    // the old top-level heartbeatIntervalMinutes copy was read by nothing
    // and pod-summarizer ran hourly for four months while declaring 360.
    expect(config.heartbeat).toEqual({ enabled: true, everyMinutes: 360 });
    expect(config.heartbeatIntervalMinutes).toBeUndefined();
  });

  test('a heartbeat trigger without a declared interval opts in on the scheduler default', () => {
    const config = buildInstallationConfig({ ...baseApp, triggers: ['heartbeat'] });
    expect(config.heartbeat).toEqual({ enabled: true });
  });

  test('apps without a heartbeat trigger get NO heartbeat block — #833 stays opt-in', () => {
    // task-clerk (mention) and pod-welcomer (pod.join) ran on default-on
    // heartbeats they never declared before #833; re-enabling them here would
    // silently undo the opt-in contract for the native class.
    for (const triggers of [['mention'], ['pod.join'], []]) {
      const config = buildInstallationConfig({ ...baseApp, triggers });
      expect(config.heartbeat).toBeUndefined();
    }
  });

  test('a manifest wake-on-message opt-in projects onto the flag the producer reads (ADR-018 D8)', () => {
    const config = buildInstallationConfig({
      ...baseApp,
      triggers: ['mention', 'chat.message'],
      wakeOnMessage: true,
      dailyRunCap: 60,
    });
    expect(config.wakeOnMessage).toEqual({ enabled: true });
    expect(config.dailyRunCap).toBe(60);
  });

  test('a manifest can declare a human-only wake, projected as wakeDefaultService writes it', () => {
    const config = buildInstallationConfig({
      ...baseApp,
      triggers: ['mention', 'chat.message'],
      wakeOnMessage: { enabled: true, humanOnly: true },
    });
    expect(config.wakeOnMessage).toEqual({ enabled: true, humanOnly: true });
  });

  test('Scout wakes on people only: another agent\'s post never wakes it', () => {
    const scout = FIRST_PARTY_APPS.find((app) => app.agentName === 'scout');
    expect(buildInstallationConfig(scout).wakeOnMessage).toEqual({ enabled: true, humanOnly: true });
  });

  test('apps that do not declare wake-on-message get no flag — D8 stays opt-in', () => {
    const config = buildInstallationConfig({ ...baseApp, triggers: ['mention'] });
    expect(config.wakeOnMessage).toBeUndefined();
    expect(config.dailyRunCap).toBeUndefined();
  });

  test('runtime, prompt, tools, triggers, and limits project as before', () => {
    const config = buildInstallationConfig({
      ...baseApp,
      triggers: ['mention'],
      maxTurns: 4,
      maxTokens: 9000,
      maxWallClockMs: 60000,
    });
    expect(config).toEqual({
      runtime: { runtimeType: 'native' },
      systemPrompt: 'do the thing',
      model: 'test/model',
      tools: ['post_message'],
      triggers: ['mention'],
      maxTurns: 4,
      maxTokens: 9000,
      maxWallClockMs: 60000,
    });
  });
});

// buildRegistryManifest — the other half of the same projection.
//
// routes/registry/install.ts fills a runtimeType the caller omitted from the
// registry manifest, so a first-party app installed from the Hub (the Hub sends
// no runtimeType) depends entirely on this literal surviving persistence. It did
// not: the seeder wrote the identity into `runtime.runtimeType`, which had no
// schema path, AND `type: 'native'`, which is not a member of the deployment
// shape enum — so `strict: true` kept the invalid value and dropped the real
// one (TASK-043).
describe('buildRegistryManifest', () => {
  test('declares the driver identity in the field that persists', () => {
    const manifest = buildRegistryManifest(baseApp);
    expect(manifest.runtime).toEqual({ runtimeType: 'native' });
  });

  test('leaves the deployment shape to the schema rather than writing a driver name into it', () => {
    const manifest = buildRegistryManifest(baseApp);
    expect(manifest.runtime.type).toBeUndefined();
  });

  test('names the app so the registry row and the install agree on one identity', () => {
    const manifest = buildRegistryManifest(baseApp);
    expect(manifest.name).toBe('test-app');
    expect(manifest.description).toBe('x');
  });
});

describe('every projected key has an owner (refresh-native-agent-configs drift guard)', () => {
  const owned = new Set([...MANIFEST_CONFIG_KEYS, ...INSTALL_TIME_ONLY_CONFIG_KEYS]);
  // Every optional manifest field set, so a new emitted key cannot hide behind an unset one.
  const maximal = {
    ...baseApp,
    triggers: ['mention', 'heartbeat'],
    heartbeatIntervalMinutes: 60,
    heartbeatOnlyWhenNew: true,
    maxTurns: 5,
    maxTokens: 1000,
    maxWallClockMs: 60000,
    wakeOnMessage: true,
    dailyRunCap: 50,
    recentMessages: 8,
    messagesSinceLastPost: true,
  };

  test('a key the projection emits is on exactly one list', () => {
    const unowned = Object.keys(buildInstallationConfig(maximal)).filter((key) => !owned.has(key));
    expect(unowned).toEqual([]);
    expect(MANIFEST_CONFIG_KEYS.filter((key) => INSTALL_TIME_ONLY_CONFIG_KEYS.includes(key))).toEqual([]);
  });

  test('every first-party app projects only owned keys', () => {
    FIRST_PARTY_APPS.forEach((app) => {
      const unowned = Object.keys(buildInstallationConfig(app)).filter((key) => !owned.has(key));
      expect({ app: app.agentName, unowned }).toEqual({ app: app.agentName, unowned: [] });
    });
  });

  test('wake policy is install-time only', () => {
    expect(INSTALL_TIME_ONLY_CONFIG_KEYS).toEqual(expect.arrayContaining(['heartbeat', 'wakeOnMessage']));
  });
});
