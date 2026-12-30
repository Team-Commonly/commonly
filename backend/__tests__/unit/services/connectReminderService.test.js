// One email about two hours after a person made a key nothing has used, in
// place of the digest's first line about it. One per person ever, and never
// to someone who has connected an agent. Off unless CONNECT_REMINDER_EMAIL=on.
const mockSendEmail = jest.fn();
jest.mock('../../../services/emailService', () => ({ sendEmail: mockSendEmail }));

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentCredential = require('../../../models/AgentCredential');
const StalledConnectEpisode = require('../../../models/StalledConnectEpisode');
const emailReturns = require('../../../services/emailReturnService');
const SystemSetting = require('../../../models/SystemSetting');
const { DIGEST_SENDING_KEY } = require('../../../services/digestEmailService');
const { DailyDigestService } = require('../../../services/dailyDigestService');
const { sweepConnectReminders } = require('../../../services/connectReminderService');

const HOUR = 3600000;
const NOW = new Date('2026-12-20T12:00:00Z');
const ago = (hours) => new Date(NOW.getTime() - hours * HOUR);
const ACCEPTED = { data: { data: { succeeded: 1, failed: 0, failures: [] } } };
const originalEnv = process.env;
let serial = 0;

const person = (extra = {}) => {
  serial += 1;
  return User.create({
    username: `mk${serial}`, email: `mk-${serial}@example.com`, password: 'Password123!', verified: true, ...extra,
  });
};
const podOf = (owner) => Pod.create({ name: 'Launch', createdBy: owner._id, members: [owner._id] });
const BYO = { runtime: { runtimeType: 'webhook', host: 'byo' } };
const key = (hours, extra = {}) => {
  serial += 1;
  return { tokenHash: `hash-${serial}`, label: 'key', createdAt: ago(hours), ...extra };
};
const install = async (owner, pod, { name = 'codex', hours = 2, row = {} } = {}) => {
  const installation = await AgentInstallation.create({
    agentName: name, instanceId: 'mk', podId: pod._id, version: '1.0.0', status: 'active', installedBy: owner._id,
    config: BYO, runtimeTokens: [key(hours)], ...row,
  });
  const episode = await StalledConnectEpisode.create({
    installationId: installation._id, podId: String(pod._id), installedBy: owner._id, agentName: name, instanceId: 'mk',
    displayName: `mk ${name}`, tokenIssuedAt: ago(hours), nudgedAt: ago(hours - 0.25),
  });
  return { installation, episode };
};
const setup = async ({ owner: extra, ...rest } = {}) => {
  const owner = await person(extra);
  const pod = await podOf(owner);
  return { owner, pod, ...await install(owner, pod, rest) };
};
const sweep = (now = NOW) => sweepConnectReminders({ now });
const reminded = async (owner) => (await User.findById(owner._id).lean()).onboarding?.connectReminderAt;

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
beforeEach(() => {
  process.env = {
    ...originalEnv, CONNECT_REMINDER_EMAIL: 'on', SMTP2GO_API_KEY: 'smtp-key', SMTP2GO_FROM_EMAIL: 'hello@commonly.me',
    FRONTEND_URL: 'https://commonly.me', BACKEND_URL: 'https://api.commonly.me',
  };
  mockSendEmail.mockReset().mockResolvedValue(ACCEPTED);
  jest.spyOn(emailReturns, 'noteSend').mockResolvedValue(undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => { process.env = originalEnv; jest.restoreAllMocks(); await clearMongoDb(); });

test.each([undefined, '', 'off', 'true'])('sends nothing with the setting at %p', async (value) => {
  const { owner } = await setup();
  if (value === undefined) delete process.env.CONNECT_REMINDER_EMAIL;
  else process.env.CONNECT_REMINDER_EMAIL = value;
  expect(await sweep()).toMatchObject({ disabled: true, sent: 0 });
  expect(mockSendEmail).not.toHaveBeenCalled();
  expect(await reminded(owner)).toBeUndefined();
});

test('two hours after the key, says what is left to do, with the connect link and a tag', async () => {
  const { owner, pod } = await setup();
  expect(await sweep()).toMatchObject({ scanned: 1, sent: 1 });
  const mail = mockSendEmail.mock.calls[0][0];
  expect(mail.to).toBe(owner.email);
  expect(mail.subject).toBe("mk codex isn't connected yet");
  expect(mail.textBody).toContain("You set up mk codex in Launch, but it hasn't connected. The last step is a command you run in a "
    + "terminal on your computer. If you're on your phone, open this again when you're at your computer.");
  expect(mail.textBody).toContain('Finish connecting mk codex: '
    + `https://commonly.me/v2/agents/byo?pod=${pod._id}&name=codex&instanceId=mk&reconnect=1&em=connect.`);
  expect(mail.textBody).toContain('/api/email/unsubscribe/');
  const [, sendId] = /em=connect\.([a-f0-9]{24})/.exec(mail.textBody);
  expect(emailReturns.parseTag(`connect.${sendId}`)).toEqual({ kind: 'connect', sendId });
  expect(emailReturns.noteSend).toHaveBeenCalledWith(expect.objectContaining({ sendId, kind: 'connect', recipientUserId: owner._id }));
});

test.each([[1.9, 0], [2, 1], [23.9, 1], [24, 0]])('a key made %p hours ago gets %p', async (hours, sent) => {
  await setup({ hours });
  expect((await sweep()).sent).toBe(sent);
});

test('one per person ever: not for a second agent, a new key, or a second pass at the same time', async () => {
  const { owner, pod, installation } = await setup();
  const later = await install(owner, pod, { name: 'claude', hours: 3 });
  // Both passes reach the claim before either writes it, at two different times,
  // so only the claim's own condition can keep the second from sending.
  const updateOne = User.updateOne.bind(User);
  const claims = [];
  const spy = jest.spyOn(User, 'updateOne').mockImplementation(async (...args) => {
    await new Promise((resolve) => { claims.push(resolve); if (claims.length >= 2) claims.forEach((go) => go()); });
    return updateOne(...args);
  });
  // The second agent's episode is left for the passes below.
  await StalledConnectEpisode.updateOne({ _id: later.episode._id }, { $set: { status: 'resolved' } });
  const both = await Promise.all([sweep(), sweep(new Date(NOW.getTime() + 1000))]);
  spy.mockRestore();
  await StalledConnectEpisode.updateOne({ _id: later.episode._id }, { $set: { status: 'open' } });
  expect(claims.length).toBeGreaterThanOrEqual(2);
  expect(both[0].sent + both[1].sent).toBe(1);
  expect((await sweep()).sent).toBe(0);
  await StalledConnectEpisode.create({
    installationId: installation._id, podId: String(pod._id), installedBy: owner._id, agentName: 'codex',
    instanceId: 'mk', tokenIssuedAt: NOW, nudgedAt: NOW,
  });
  expect((await sweep(new Date(NOW.getTime() + 3 * HOUR))).sent).toBe(0);
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
});

test('a new key starts its own two hours, before it has an episode and after', async () => {
  const { owner, pod, installation } = await setup();
  await AgentInstallation.updateOne({ _id: installation._id }, { $push: { runtimeTokens: key(0.1) } });
  expect(await sweep()).toMatchObject({ scanned: 1, sent: 0 });
  await StalledConnectEpisode.create({
    installationId: installation._id, podId: String(pod._id), installedBy: owner._id, agentName: 'codex',
    instanceId: 'mk', tokenIssuedAt: ago(0.1), nudgedAt: NOW,
  });
  expect(await sweep(new Date(NOW.getTime() + HOUR))).toMatchObject({ scanned: 0, sent: 0 });
  expect((await sweep(new Date(NOW.getTime() + 2 * HOUR))).sent).toBe(1);
});

// The account's mark began on 2026-10-22 and can be lost, so the keys are read too.
test.each([
  ['listened', { runtimeTokens: [key(5000, { lastListenedAt: ago(1) })] }],
  ['called from an MCP client', { runtimeTokens: [key(5000, { lastMcpSeenAt: ago(4000) })] }],
  ['a key that was used, from before keys had a ledger', { runtimeTokens: [key(5000, { lastUsedAt: ago(4000) })] }],
  ['listened, and was removed since', { status: 'uninstalled', runtimeTokens: [key(5000, { lastListenedAt: ago(4000) })] }],
  ['listened on a computer it was placed on', { runtimeTokens: [key(5000, { lastListenedAt: ago(1) })], config: { runtime: { runtimeType: 'wrapper' } } }],
  ['answers at a web address', { runtimeTokens: [], config: { runtime: { runtimeType: 'webhook', webhookUrl: 'https://agent.example/hook' } } }],
])('sends nothing to someone with no mark whose other agent has %s', async (_what, row) => {
  const { owner } = await setup();
  await install(owner, await podOf(owner), { name: 'claude', hours: 5000, row });
  expect(await sweep()).toMatchObject({ scanned: 1, sent: 0 });
  expect(await reminded(owner)).toBeUndefined();
});

test('a key on the agent\'s own account counts as connected too', async () => {
  const { owner } = await setup();
  await install(owner, await podOf(owner), { name: 'claude', hours: 5000, row: { runtimeTokens: [] } });
  await person({ isBot: true, botMetadata: { agentName: 'claude', instanceId: 'mk' }, agentRuntimeTokens: [key(5000, { lastListenedAt: ago(1) })] });
  expect((await sweep()).sent).toBe(0);
});

test.each([
  ['used and since replaced', { lastUsedAt: ago(3) }, 0],
  ['never used', {}, 1],
  ['ours, from when we hosted it', { lastUsedAt: ago(3), label: 'Hosted runtime' }, 1],
])('an earlier key that was %s', async (_what, row, sent) => {
  const { owner } = await setup();
  const bot = await person({ isBot: true, botMetadata: { agentName: 'codex', instanceId: 'mk' } });
  await AgentCredential.create({
    tokenHash: 'gone', kind: 'runtime', ownerUserId: owner._id, agentUserId: bot._id, status: 'revoked', ...row,
  });
  expect((await sweep()).sent).toBe(sent);
});

test('an agent of ours, or a room with someone else\'s, isn\'t one they connected', async () => {
  const { owner } = await setup();
  const listened = [key(100, { lastListenedAt: ago(1) })];
  await install(owner, await podOf(owner), { name: 'scout', hours: 100, row: { config: { runtime: { runtimeType: 'native' } }, runtimeTokens: listened } });
  await install(owner, await podOf(owner), {
    name: 'claude', hours: 100, row: { config: { ...BYO, autoJoinSource: 'agent-room-create' }, runtimeTokens: listened },
  });
  expect((await sweep()).sent).toBe(1);
});

test.each([
  ['its install', true],
  ['its own account', false],
])('a key of ours, kept on %s, isn\'t one they used', async (_where, onInstall) => {
  const { owner } = await setup();
  const ours = [key(100, { label: 'Hosted runtime', lastUsedAt: ago(90) })];
  await install(owner, await podOf(owner), { name: 'claude', hours: 100, row: { runtimeTokens: onInstall ? ours : [] } });
  await person({ isBot: true, botMetadata: { agentName: 'claude', instanceId: 'mk' }, agentRuntimeTokens: onInstall ? [] : ours });
  expect((await sweep()).sent).toBe(1);
});

test('sends nothing about an agent bound to a computer, which starts it itself', async () => {
  const { owner } = await setup();
  await person({ isBot: true, botMetadata: { agentName: 'codex', instanceId: 'mk', machineId: 'mac-1' } });
  expect(await sweep()).toMatchObject({ scanned: 1, sent: 0 });
  expect(await reminded(owner)).toBeUndefined();
});

test('a send whose digest mark fails still counts as sent, and is not sent again', async () => {
  const { owner, pod } = await setup();
  const mark = jest.spyOn(StalledConnectEpisode, 'updateOne').mockImplementationOnce(() => { throw new Error('write failed'); });
  expect(await sweep()).toMatchObject({ sent: 1, failed: 0 });
  expect(mark).toHaveBeenCalledTimes(1);
  mark.mockRestore();
  expect(await reminded(owner)).toEqual(NOW);
  expect((await sweep()).sent).toBe(0);
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
  expect((await DailyDigestService.stalledLines(owner._id, [pod], new Date(NOW.getTime() + 24 * HOUR))).lines).toHaveLength(1);
});

test('takes the place of the digest\'s first line, and leaves the one a week on', async () => {
  const { owner, pod } = await setup();
  const lines = (hours) => DailyDigestService.stalledLines(owner._id, [pod], new Date(NOW.getTime() + hours * HOUR));
  expect((await lines(24)).lines).toHaveLength(1);
  await sweep();
  expect((await lines(24)).lines).toEqual([]);
  expect((await lines(7 * 24)).marks[0].fields).toEqual(['digestedAgainAt']);
});

test.each([
  ['someone who has connected an agent', { owner: { onboarding: { byoFirstConnectionAttemptAt: ago(100) } } }],
  ['someone who turned these emails off', { owner: { emailPreferences: { dailyDigest: false } } }],
  ['an unverified account', { owner: { verified: false } }],
  ['an agent that was removed', { row: { status: 'uninstalled' } }],
  ['someone already told a teammate is waiting on it', { row: { waitingEmailAt: ago(1) } }],
  ['an agent we run by now', { row: { config: { runtime: { runtimeType: 'native' } } } }],
  ['an agent placed on a computer by now', { row: { config: { runtime: { runtimeType: 'wrapper' } } } }],
  ['a key that was revoked', { row: { runtimeTokens: [] } }],
])('sends nothing to or about %s', async (_who, options) => {
  const { owner } = await setup(options);
  expect(await sweep()).toMatchObject({ sent: 0, skipped: 1 });
  expect(await reminded(owner)).toBeUndefined();
});

test('sends nothing once the agent connected, or to someone who left the pod', async () => {
  const connected = await setup();
  await StalledConnectEpisode.updateOne({ _id: connected.episode._id }, { $set: { status: 'resolved' } });
  const left = await setup();
  await Pod.updateOne({ _id: left.pod._id }, { $set: { members: [] } });
  expect((await sweep()).sent).toBe(0);
});

test.each([
  ['refused', () => Promise.resolve({ data: { data: { succeeded: 0, failed: 1, failures: ['x'] } } })],
  ['unanswered', () => Promise.reject(new Error('timeout'))],
])('a %s send is not tried again, and the digest still says it', async (_what, answer) => {
  const { owner, pod } = await setup();
  mockSendEmail.mockImplementationOnce(answer);
  expect((await sweep()).failed).toBe(1);
  expect((await sweep()).sent).toBe(0);
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
  expect((await DailyDigestService.stalledLines(owner._id, [pod], new Date(NOW.getTime() + 24 * HOUR))).lines).toHaveLength(1);
});

test('someone whose agent connects while the pass runs is not written to', async () => {
  const { owner } = await setup();
  const updateOne = User.updateOne.bind(User);
  jest.spyOn(User, 'updateOne').mockImplementationOnce((...args) => (
    updateOne({ _id: owner._id }, { $set: { 'onboarding.byoFirstConnectionAttemptAt': NOW } }).then(() => updateOne(...args))
  ));
  expect((await sweep()).sent).toBe(0);
  expect(mockSendEmail).not.toHaveBeenCalled();
});

test('sends nothing with the sending switch off or no email provider', async () => {
  await setup();
  await SystemSetting.create({ key: DIGEST_SENDING_KEY, value: { enabled: false } });
  expect(await sweep()).toMatchObject({ disabled: true });
  await SystemSetting.deleteMany({});
  delete process.env.SMTP2GO_API_KEY;
  expect(await sweep()).toMatchObject({ disabled: true });
  expect(mockSendEmail).not.toHaveBeenCalled();
});
