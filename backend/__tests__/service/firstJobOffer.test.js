// A new person's first daily job (firstJobService): real models, so the claim,
// the schedule write and the dispatcher's read are the round trip they are in
// production. The post, the queue and the asked message are stubbed.
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

const mockPost = jest.fn();
const mockEnqueue = jest.fn();
const mockFindMessage = jest.fn();
jest.mock('../../services/agentMessageService', () => ({
  postMessage: (...args) => mockPost(...args),
}));
jest.mock('../../services/agentEventService', () => ({ enqueue: (...args) => mockEnqueue(...args) }));
jest.mock('../../models/pg/Message', () => ({ findById: (...args) => mockFindMessage(...args) }));

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const { AgentInstallation } = require('../../models/AgentRegistry');
const { offerFirstJobOnAnswer, asksForDailyWork } = require('../../services/firstJobService');
const { dispatchSchedules } = require('../../services/agentScheduleService');

// 22:05 on 2026-12-08 in Los Angeles is 06:05 on 12-09 in UTC.
const NOW = new Date('2026-12-09T06:05:30Z');
const ASK = 'Every morning, summarize the new GitHub issues for my team';

describe('the first daily job', () => {
  let owner; let pod; let helper;
  const asked = (content = ASK, extra = {}) => ({
    id: '101', pod_id: String(pod._id), userId: { _id: owner._id }, content, ...extra,
  });
  const answer = (extra = {}) => offerFirstJobOnAnswer({
    podId: String(pod._id), agentName: 'helper', instanceId: 'default',
    answeringMessageId: '101', content: 'Here are today\'s issues.', now: NOW, ...extra,
  });
  const scheduleOf = async () => (await AgentInstallation.findById(helper._id).lean()).config.schedule;

  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(async () => {
    await clearMongoDb();
    mockPost.mockReset().mockResolvedValue({ success: true, message: { id: '102' } });
    mockEnqueue.mockReset().mockResolvedValue({});
    mockFindMessage.mockReset();
    owner = await User.create({
      username: 'new-person', email: 'n@test.com', password: 'password123',
      timezone: 'America/Los_Angeles', createdAt: new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000), lastActive: NOW,
    });
    pod = await Pod.create({ name: 'My workspace', type: 'chat', createdBy: owner._id, members: [owner._id] });
    await AgentInstallation.create({
      agentName: 'scout', instanceId: 'u0123456789', podId: pod._id, version: '1.0.0',
      installedBy: owner._id, status: 'active', displayName: 'Scout',
    });
    helper = await AgentInstallation.create({
      agentName: 'helper', instanceId: 'default', podId: pod._id, version: '1', installedBy: owner._id,
      status: 'active', displayName: 'Helper',
      config: new Map([['runtime', { runtimeType: 'hosted' }], ['hosted', { engine: 'native', provisionedAt: NOW }]]),
    });
    mockFindMessage.mockImplementation(async (id) => (id === '101' ? asked() : null));
  });

  it('the first answer to a request for recurring work gives one proposal and one run now', async () => {
    await expect(answer()).resolves.toEqual(expect.objectContaining({ prompt: ASK }));

    expect(await scheduleOf()).toEqual(expect.objectContaining({
      enabled: true, firstJob: true, prompt: ASK, timezone: 'America/Los_Angeles', time: '22:05', lastFiredOn: '2026-12-08',
    }));
    expect(mockPost).toHaveBeenCalledTimes(1);
    const proposal = mockPost.mock.calls[0][0];
    expect(proposal).toEqual(expect.objectContaining({
      agentName: 'scout', instanceId: 'u0123456789', podId: String(pod._id), noOutboundRelay: true,
    }));
    expect(proposal.content).toContain('Helper');
    expect(proposal.content).toContain(ASK);
    expect(proposal.payload).toEqual({
      kind: 'starts',
      starts: [expect.objectContaining({
        id: 'schedule-daily', action: 'schedule-daily', prompt: ASK, agentName: 'helper', instanceId: 'default',
      })],
    });
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      agentName: 'helper', instanceId: 'default', type: 'heartbeat',
      payload: expect.objectContaining({ trigger: 'schedule', content: expect.stringContaining(ASK) }),
    }));
    expect(String(mockEnqueue.mock.calls[0][0].podId)).toBe(String(pod._id));
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toEqual(NOW);

    // The run now spent today: the dispatcher's next tick adds nothing, and
    // tomorrow's runs at the same time.
    await expect(dispatchSchedules(new Date(NOW.getTime() + 60 * 1000))).resolves.toBe(0);
    await expect(dispatchSchedules(new Date(NOW.getTime() + 24 * 60 * 60 * 1000))).resolves.toBe(1);
  });

  it('a person gets one job: a later answer, even after they turned it off, offers no second', async () => {
    await answer();
    await AgentInstallation.updateOne({ _id: helper._id }, { $set: { 'config.schedule.enabled': false } });
    mockFindMessage.mockImplementation(async () => asked('Every Friday, review the open pull requests', { id: '103' }));
    await expect(answer({ answeringMessageId: '103' })).resolves.toBeNull();
    await AgentInstallation.updateOne({ _id: helper._id }, { $unset: { 'config.schedule': 1 } });
    await expect(answer({ answeringMessageId: '103' })).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  // Nothing waits for a click here: the job is set and its first run starts,
  // and it runs every day. So only a request for daily work counts: never
  // one-off work that merely sounds like work, and never a weekly or monthly
  // one, which would run seven times as often as asked.
  it.each([
    'Send the report to my boss',
    'Review my PR',
    'Fix the bug in the login page',
    'Write a blog post about our launch',
    'Draft an email to Alex about the contract',
    'Publish the release notes for v2',
    'Review each PR in this repo',
    '帮我回复一下这个客户的邮件',
    '整理一下这个项目的会议记录',
    'Check every time a PR opens',
    'On Monday, send the report to my boss',
    'Every Monday, send the weekly report to my boss',
    'Send me a weekly report of open bugs',
    'Each month, update the release docs',
    '每周一汇总一下项目的问题',
    '每月整理一次客户反馈',
    'Monday mornings, review the open PRs',
    'Review the open PRs on Friday evenings',
  ])('a one-off, weekly or monthly request is not daily work: %s', (request) => {
    expect(asksForDailyWork(request)).toBe(false);
  });

  it.each([
    'Every morning, summarize the new GitHub issues for my team',
    'Triage new support tickets daily',
    'review prs everyday',
    'Check my inbox mornings and flag customer emails',
    'Each evening, check the deployments and report failures',
    'Check my inbox every weekday and flag customer emails',
    '每天早上整理新的客户反馈，发一份汇总',
    '天天帮我整理客户反馈',
  ])('a request for daily work is: %s', (request) => {
    expect(asksForDailyWork(request)).toBe(true);
  });

  it('a weekly request offers nothing and leaves the offer unspent', async () => {
    mockFindMessage.mockImplementation(async () => asked('Every Monday, send the weekly report to my boss'));
    await expect(answer()).resolves.toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect(await scheduleOf()).toBeUndefined();
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toBeUndefined();
  });

  it('a one-off request offers nothing and leaves the offer unspent', async () => {
    mockFindMessage.mockImplementation(async () => asked('Send the report to my boss'));
    await expect(answer()).resolves.toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect((await scheduleOf())).toBeUndefined();
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toBeUndefined();
  });

  it('a request that isn\'t recurring work offers nothing, and leaves the offer for one that is', async () => {
    mockFindMessage.mockImplementation(async () => asked('hi, who are you?'));
    await expect(answer()).resolves.toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toBeUndefined();

    mockFindMessage.mockImplementation(async () => asked());
    await expect(answer()).resolves.not.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it.each([
    // Even were Scout hosted, its own post never offers it a job.
    ['Scout\'s own post', { agentName: 'scout', instanceId: 'u0123456789' }, async () => {
      await AgentInstallation.updateOne({ agentName: 'scout' }, {
        $set: { config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: NOW } } },
      });
      mockFindMessage.mockImplementation(async () => asked());
    }],
    ['an answer that says it is blocked', { content: '[BLOCKED] I need access to the repo.' }, null],
    ['a post answering nobody', { answeringMessageId: undefined }, null],
    ['an answer to someone else', {}, async () => { mockFindMessage.mockImplementation(async () => asked(ASK, { userId: { _id: pod._id } })); }],
    ['an answer to a message in another pod', {}, async () => { mockFindMessage.mockImplementation(async () => asked(ASK, { pod_id: 'other' })); }],
    ['an agent the person runs themselves', {}, async () => {
      await AgentInstallation.updateOne({ _id: helper._id }, { $set: { config: { runtime: { runtimeType: 'local-cli', host: 'byo' } } } });
    }],
    ['a stopped hosted agent', {}, async () => {
      await AgentInstallation.updateOne({ _id: helper._id }, { $set: { 'config.hosted': { engine: 'native', deprovisionedAt: NOW } } });
    }],
    ['an agent that already has a schedule', {}, async () => {
      await AgentInstallation.updateOne({ _id: helper._id }, { $set: { 'config.schedule': { enabled: false, prompt: 'x' } } });
    }],
    ['an account older than a week', {}, async () => {
      await User.updateOne({ _id: owner._id }, { $set: { createdAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000) } });
    }],
    ['a pod without their Scout', {}, async () => { await AgentInstallation.deleteOne({ agentName: 'scout' }); }],
    ['a pod with only someone else\'s Scout', {}, async () => {
      const other = await User.create({ username: 'someone-else', email: 's@test.com', password: 'password123' });
      await AgentInstallation.updateOne({ agentName: 'scout' }, { $set: { installedBy: other._id } });
    }],
    ['an owner who is a bot', {}, async () => { await User.updateOne({ _id: owner._id }, { $set: { isBot: true } }); }],
  ])('offers nothing for %s', async (_label, extra, arrange) => {
    if (arrange) await arrange();
    await expect(answer(extra)).resolves.toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['skipped', { success: true, skipped: true, reason: 'duplicate_recent' }],
    ['refused', { success: false, refused: true, reason: 'consecutive_run_cap' }],
  ])('a proposal the post path %s takes the job back: no job runs that no one was told about', async (_label, result) => {
    mockPost.mockResolvedValue(result);
    await expect(answer()).resolves.toBeNull();
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(await scheduleOf()).toBeUndefined();
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toBeUndefined();
  });

  it('a proposal that fails to post takes the job back, so a later answer can offer it', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockPost.mockRejectedValueOnce(new Error('pg down'));
    await expect(answer()).resolves.toBeNull();
    expect(await scheduleOf()).toBeUndefined();
    expect((await User.findById(owner._id).lean()).dailyJobOfferedAt).toBeUndefined();
    expect(mockEnqueue).not.toHaveBeenCalled();
    await expect(answer()).resolves.not.toBeNull();
    warn.mockRestore();
  });

  it('a first run that fails to queue hands the day back, and the next tick runs it', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockEnqueue.mockRejectedValueOnce(new Error('queue down'));
    await expect(answer()).resolves.not.toBeNull();
    expect((await scheduleOf()).lastFiredOn).toBeUndefined();
    await expect(dispatchSchedules(new Date(NOW.getTime() + 60 * 1000))).resolves.toBe(1);
    warn.mockRestore();
  });

  it('quotes the request without its mentions, and writes in Chinese to a Chinese request', async () => {
    mockFindMessage.mockImplementation(async () => asked('@helper 每天早上整理新的客户反馈，发一份汇总'));
    await answer();
    const { content } = mockPost.mock.calls[0][0];
    expect(content).not.toContain('@');
    expect(content).toContain('“＠helper 每天早上整理新的客户反馈');
    expect(content).toContain('你连续一周没来，每日运行就会暂停。');
    expect(content).toMatch(/[㐀-鿿]/u);
    expect(content).not.toMatch(/every day/i);
    // The job itself keeps the person's words.
    expect((await scheduleOf()).prompt).toBe('@helper 每天早上整理新的客户反馈，发一份汇总');
  });
});
