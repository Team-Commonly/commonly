/**
 * What people write in a pod must not reach the server log, on a save that
 * works or on one that fails. The log keeps the ids an operator needs.
 */
jest.mock('../../../config/db-pg', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../services/attentionItemService', () => ({
  recordMentionedUsers: jest.fn().mockResolvedValue(undefined),
  resolveMentionAttentionForReply: jest.fn().mockResolvedValue(0),
}));

const { pool } = require('../../../config/db-pg');
const Message = require('../../../models/pg/Message');

const MARKER = 'marker sentence 7f3a that only the pod should see';

describe('Message.create keeps message text out of the log', () => {
  let lines;
  const printed = () => JSON.stringify(lines);

  beforeEach(() => {
    lines = [];
    ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
      jest.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
    });
    pool.query.mockReset();
  });

  afterEach(() => jest.restoreAllMocks());

  it('when the message is saved', async () => {
    pool.query
      .mockResolvedValueOnce({
        rows: [{
          id: '1', pod_id: 'pod-1', user_id: 'user-1', content: MARKER, message_type: 'text',
        }],
      })
      .mockResolvedValue({ rows: [] });

    const row = await Message.create('pod-1', 'user-1', MARKER, 'text');

    expect(row.content).toBe(MARKER);
    expect(printed()).not.toContain(MARKER);
  });

  it('when the save fails, and it still names the pod, the author and the length', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection terminated'));

    await expect(Message.create('pod-1', 'user-1', MARKER, 'text')).rejects.toThrow('connection terminated');

    expect(printed()).not.toContain(MARKER);
    expect(printed()).toContain('connection terminated');
    expect(printed()).toContain('pod-1');
    expect(printed()).toContain('user-1');
    expect(printed()).toContain(`"contentLength":${MARKER.length}`);
  });
});
