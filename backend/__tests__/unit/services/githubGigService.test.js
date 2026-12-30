const mockIntegrationFind = jest.fn();
const mockTaskUpdate = jest.fn();
const mockPost = jest.fn();
const mockEmit = jest.fn();
const mockNoteTasksDone = jest.fn();
jest.mock('../../../models/GithubGigBinding', () => ({ findOne: (...args) => mockIntegrationFind(...args) }));
jest.mock('../../../models/Task', () => ({ findOneAndUpdate: (...args) => mockTaskUpdate(...args) }));
jest.mock('../../../repositories/githubGigDeliveryRepository', () => ({
  noteGithubGigTasksDone: (...args) => mockNoteTasksDone(...args),
}));
jest.mock('../../../services/agentIdentityService', () => ({ getOrCreateAgentUser: jest.fn().mockResolvedValue({ _id: 'bot' }) }));
jest.mock('../../../services/agentMessageService', () => ({ _postToTarget: (...args) => mockPost(...args) }));
jest.mock('../../../services/taskEventService', () => ({ emitTaskUpdated: (...args) => mockEmit(...args), notifyPodAgents: jest.fn(async () => true) }));

const {
  githubLocation, boundPodForGithubEvent, buildGithubGigCard,
  completeTaskForMergedPull, handleGithubGig,
} = require('../../../services/githubGigService');
const { messageAlreadyPosted, messageStoreUnavailable } = require('../../../services/messageStoreError');
const { PodClosedError } = require('../../../services/podWriteFence');

const podId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const location = { installationId: '7654321', owner: 'Team-Commonly', repo: 'commonly', number: '42' };
const payload = {
  action: 'closed', installation: { id: 7654321 },
  repository: { owner: { login: 'Team-Commonly' }, name: 'commonly' },
  pull_request: { number: 42, merged: true, title: '<script>outsider</script>' },
};
const receivedAt = new Date('2026-05-04T03:02:01Z');
const run = (fields = {}) => handleGithubGig({
  eventType: 'pull_request', payload, podId, location, deliveryId: 'delivery-1', receivedAt, ...fields,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockResolvedValue({ message: { id: 'm1' } });
  mockTaskUpdate.mockResolvedValue(null);
  mockNoteTasksDone.mockResolvedValue(undefined);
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

test('says on the receipt that the tasks are finished, after them and before the card', async () => {
  await run();
  expect(mockNoteTasksDone.mock.calls).toEqual([['delivery-1']]);
  const [noted] = mockNoteTasksDone.mock.invocationCallOrder;
  expect(noted).toBeGreaterThan(mockTaskUpdate.mock.invocationCallOrder[0]);
  expect(noted).toBeLessThan(mockPost.mock.invocationCallOrder[0]);
});

test('a later run leaves tasks alone once they are finished, and still posts the card', async () => {
  await run({ tasksDone: true });
  expect(mockTaskUpdate).not.toHaveBeenCalled();
  expect(mockNoteTasksDone).not.toHaveBeenCalled();
  expect(mockPost).toHaveBeenCalledTimes(1);
});

test('an event that finishes no task notes nothing', async () => {
  await run({ eventType: 'issues', payload: { action: 'opened' } });
  expect(mockTaskUpdate).not.toHaveBeenCalled();
  expect(mockNoteTasksDone).not.toHaveBeenCalled();
  expect(mockPost).toHaveBeenCalledTimes(1);
});

describe('the card', () => {
  test('is posted as the one card of its delivery', async () => {
    await run();
    expect(mockPost.mock.calls[0][0].once).toEqual({ deliveryId: 'delivery-1', receivedAt });
  });

  test('that another run posted already is no failure', async () => {
    mockPost.mockRejectedValueOnce(messageAlreadyPosted());
    await expect(run()).resolves.toBeUndefined();
  });

  test('is not owed to a pod that is deleted', async () => {
    mockPost.mockRejectedValueOnce(new PodClosedError(true));
    await expect(run()).resolves.toBeUndefined();
  });

  test.each([
    ['the pod is closing, and may open again', () => new PodClosedError(false)],
    ['the store is away, or a lock took too long', () => messageStoreUnavailable('write', new Error('lock timeout'))],
  ])('is left to a later run while %s', async (_name, failure) => {
    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    const error = failure();
    mockPost.mockRejectedValueOnce(error);
    await expect(run()).rejects.toBe(error);
  });
});
