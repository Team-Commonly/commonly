const mockIntegrationFind = jest.fn();
const mockTaskUpdate = jest.fn();
const mockPost = jest.fn();
const mockEmit = jest.fn();
const mockCardExists = jest.fn();
const mockQuery = jest.fn();
jest.mock('../../../models/GithubGigBinding', () => ({ findOne: (...args) => mockIntegrationFind(...args) }));
jest.mock('../../../models/Task', () => ({ findOneAndUpdate: (...args) => mockTaskUpdate(...args) }));
jest.mock('../../../models/Message', () => ({ exists: (...args) => mockCardExists(...args) }));
jest.mock('../../../config/db-pg', () => ({ pool: { query: (...args) => mockQuery(...args) } }));
jest.mock('../../../services/agentIdentityService', () => ({ getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot' }) }));
jest.mock('../../../services/agentMessageService', () => ({ _postToTarget: (...args) => mockPost(...args) }));
jest.mock('../../../services/taskEventService', () => ({ emitTaskUpdated: (...args) => mockEmit(...args), notifyPodAgents: jest.fn(async () => true) }));

const {
  githubLocation, boundPodForGithubEvent, buildGithubGigCard,
  completeTaskForMergedPull, handleGithubGig,
} = require('../../../services/githubGigService');

const podId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const location = { installationId: '7654321', owner: 'Team-Commonly', repo: 'commonly', number: '42' };
const payload = {
  action: 'closed', installation: { id: 7654321 },
  repository: { owner: { login: 'Team-Commonly' }, name: 'commonly' },
  pull_request: { number: 42, merged: true, title: '<script>outsider</script>' },
};
const receivedAt = new Date('2026-05-04T03:02:01Z');
const run = () => handleGithubGig({
  eventType: 'pull_request', payload, podId, location, deliveryId: 'delivery-1', receivedAt,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockResolvedValue({ message: { id: 'm1' } });
  mockTaskUpdate.mockResolvedValue(null);
  mockCardExists.mockResolvedValue(null);
});

test('accepts only structural repository coordinates and numeric ids', () => {
  expect(githubLocation(payload)).toEqual(location);
  expect(githubLocation({ ...payload, repository: { owner: { login: 'github.com.evil' }, name: 'repo/x' } })).toBeNull();
  expect(githubLocation({ ...payload, pull_request: { number: '1/../../admin' } })).toBeNull();
});

test('one indexed connection lookup selects an explicitly bound pod', async () => {
  mockIntegrationFind.mockReturnValue({ select: () => ({ lean: async () => ({ podId }) }) });
  expect(await boundPodForGithubEvent({ ...location, repo: 'COMMONLY' })).toBe(podId);
  expect(mockIntegrationFind).toHaveBeenCalledWith(expect.objectContaining({
    installationId: location.installationId, owner: 'team-commonly', repo: 'commonly',
  }));
});

test('card excludes outsider text and builds a canonical GitHub URL', () => {
  const card = buildGithubGigCard('pull_request', payload, location);
  expect(JSON.stringify(card)).not.toContain('outsider');
  expect(card.elements[2].href).toBe('https://github.com/Team-Commonly/commonly/pull/42');
  expect(card.elements[0].children[0].text).toBe('Merged');
});

test('a merged PR completes only its matching open task and emits a board update', async () => {
  const task = { taskId: 'TASK-11', status: 'done' };
  mockTaskUpdate.mockResolvedValueOnce(task);
  const href = 'https://github.com/Team-Commonly/commonly/pull/42';
  await completeTaskForMergedPull(podId, href);
  const [filter, update] = mockTaskUpdate.mock.calls[0];
  expect(String(filter.podId)).toBe(podId);
  expect(filter.prUrl).toBe(href);
  expect(filter.status).toEqual({ $in: ['pending', 'claimed'] });
  expect(update.$set.status).toBe('done');
  expect(mockEmit).toHaveBeenCalledWith(podId, task, 'updated');
});

test('a merged PR gives every open task sharing its URL its own merge record', async () => {
  const first = { taskId: 'TASK-11', status: 'done' };
  const second = { taskId: 'TASK-12', status: 'done' };
  mockTaskUpdate.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  await completeTaskForMergedPull(podId, 'https://github.com/Team-Commonly/commonly/pull/42');
  expect(mockTaskUpdate).toHaveBeenCalledTimes(3);
  mockTaskUpdate.mock.calls.forEach(([, update]) => {
    expect(update.$push.updates.text).toBe('Completed automatically — linked pull request merged');
  });
  expect(mockEmit.mock.calls.map(([, t]) => t.taskId)).toEqual(['TASK-11', 'TASK-12']);
});

test('posts a display card while agent-visible content stays fixed', async () => {
  await run();
  const posted = mockPost.mock.calls[0][0];
  expect(posted.content).toBe('[GitHub activity]');
  expect(posted.payload).toMatchObject({ kind: 'gig-card', deliveryId: 'delivery-1' });
  expect(posted.noOutboundRelay).toBe(true);
  expect(JSON.stringify(posted.payload)).not.toContain('outsider');
  expect(mockTaskUpdate).toHaveBeenCalledTimes(1);
  expect(mockTaskUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockPost.mock.invocationCallOrder[0]);
});

test('a task write failure prevents the card post, allowing a retry', async () => {
  mockTaskUpdate.mockRejectedValueOnce(new Error('temporary task write failure'));
  await expect(run()).rejects.toThrow('temporary');
  expect(mockPost).not.toHaveBeenCalled();
});

describe('a card that an earlier run posted', () => {
  const since = new Date('2026-05-04T03:01:01Z');

  test('is not posted again', async () => {
    mockCardExists.mockResolvedValueOnce({ _id: 'm1' });
    await run();
    expect(mockCardExists).toHaveBeenCalledWith({
      podId, createdAt: { $gte: since }, 'payload.deliveryId': 'delivery-1',
    });
    expect(mockTaskUpdate).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
  });

  test('is looked for in Postgres where the chat is there', async () => {
    process.env.PG_HOST = 'db.test';
    try {
      mockQuery.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
      await run();
      expect(mockPost).not.toHaveBeenCalled();
      await run();
    } finally { delete process.env.PG_HOST; }
    expect(mockQuery.mock.calls.map(([, params]) => params)).toEqual([[podId, since, 'delivery-1'], [podId, since, 'delivery-1']]);
    expect(mockCardExists).not.toHaveBeenCalled();
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  test('that cannot be looked for leaves the event to a later run', async () => {
    mockCardExists.mockRejectedValueOnce(new Error('store away'));
    await expect(run()).rejects.toThrow('store away');
    expect(mockPost).not.toHaveBeenCalled();
  });
});
