// F727: a caller that stops waiting for a Slack send aborts it, so postMessage
// hands its signal to the HTTP request rather than dropping it.
const mockPost = jest.fn();
jest.mock('axios', () => ({ create: jest.fn(() => ({ post: mockPost })) }));

const SlackApi = require('../../../services/slackApi');

describe('SlackApi.postMessage', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockPost.mockResolvedValue({ data: { ok: true, ts: '1.0' } });
  });

  test('passes the abort signal to the request', async () => {
    const controller = new AbortController();
    await new SlackApi('xoxb-test').postMessage('D1', 'hi', undefined, '42.001', controller.signal);
    expect(mockPost).toHaveBeenCalledWith(
      '/chat.postMessage',
      { channel: 'D1', text: 'hi', blocks: undefined, thread_ts: '42.001' },
      { signal: controller.signal },
    );
  });

  test('a send without a signal makes the same request as before', async () => {
    await expect(new SlackApi('xoxb-test').postMessage('D1', 'hi')).resolves.toEqual({ ok: true, ts: '1.0' });
    expect(mockPost).toHaveBeenCalledWith('/chat.postMessage', { channel: 'D1', text: 'hi', blocks: undefined });
  });
});
