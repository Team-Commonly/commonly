// One email about two hours after a person made a key nothing has used, in
// place of the digest's first line about it. One per person ever, and never
// to someone who has connected an agent. Off unless CONNECT_REMINDER_EMAIL=on.
const mockSendEmail = jest.fn();
jest.mock('../../../services/emailService', () => ({ sendEmail: mockSendEmail }));

const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../../utils/testUtils');
const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const StalledConnectEpisode = require('../../../models/StalledConnectEpisode');
const emailReturns = require('../../../services/emailReturnService');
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
const install = async (owner, pod, { name = 'codex', hours = 2, row = {} } = {}) => {
  const installation = await AgentInstallation.create({
    agentName: name, instanceId: 'mk', podId: pod._id, version: '1.0.0', status: 'active', installedBy: owner._id, ...row,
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
  await install(owner, pod, { name: 'claude', hours: 3 });
  const both = await Promise.all([sweep(), sweep()]);
  expect(both[0].sent + both[1].sent).toBe(1);
  await StalledConnectEpisode.create({
    installationId: installation._id, podId: String(pod._id), installedBy: owner._id, agentName: 'codex',
    instanceId: 'mk', tokenIssuedAt: NOW, nudgedAt: NOW,
  });
  expect((await sweep(new Date(NOW.getTime() + 3 * HOUR))).sent).toBe(0);
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
});

test('a new key starts its own two hours', async () => {
  const { owner, pod, installation } = await setup({ hours: 5 });
  await StalledConnectEpisode.create({
    installationId: installation._id, podId: String(pod._id), installedBy: owner._id, agentName: 'codex',
    instanceId: 'mk', tokenIssuedAt: ago(1), nudgedAt: ago(0.75),
  });
  expect(await sweep()).toMatchObject({ scanned: 0, sent: 0 });
  expect((await sweep(new Date(NOW.getTime() + HOUR))).sent).toBe(1);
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
