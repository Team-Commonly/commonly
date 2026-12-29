jest.mock('../../../config/db-pg', () => ({
  pool: {
    query: jest.fn(),
  },
}));

const mockRecordMentionedUsers = jest.fn();
const mockResolveMentionAttentionForReply = jest.fn();
const mockDropExcerpts = jest.fn();
const mockUpdateExcerpts = jest.fn();
jest.mock('../../../services/attentionItemService', () => ({
  recordMentionedUsers: (...args) => mockRecordMentionedUsers(...args),
  resolveMentionAttentionForReply: (...args) => mockResolveMentionAttentionForReply(...args),
  dropMessageExcerpts: (...args) => mockDropExcerpts(...args),
  updateMessageExcerpts: (...args) => mockUpdateExcerpts(...args),
}));

const mockDropRecaps = jest.fn();
jest.mock('../../../services/summaryRetention', () => ({
  dropRecapsCovering: (...args) => mockDropRecaps(...args),
}));

jest.mock('../../../services/approvalActionService', () => ({
  endRunRequestsWithCards: async () => [],
  endRunRequestsWithoutCards: async () => {},
}));

const { pool } = require('../../../config/db-pg');
const Message = require('../../../models/pg/Message');

describe('PG Message model', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRecordMentionedUsers.mockResolvedValue(undefined);
    mockResolveMentionAttentionForReply.mockResolvedValue(0);
  });

  it('create inserts message and updates pod timestamp', async () => {
    pool.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: '1',
            pod_id: 'p',
            user_id: 'u',
            content: 'c',
            message_type: 'text',
          },
        ],
      })
      .mockResolvedValueOnce({});
    const result = await Message.create('p', 'u', 'c', 'text');
    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO messages'),
      // Eighth param is the RESOLVED thread root (@ux-lead 56879): null here
      // because this call names none, which makes the SQL fall through to
      // deriving from the reply edge — the pre-existing behaviour.
      ['p', 'u', 'c', 'text', null, null, null, null],
    );
    expect(pool.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('UPDATE pods'),
      ['p'],
    );
    expect(result).toEqual({
      id: '1',
      pod_id: 'p',
      user_id: 'u',
      content: 'c',
      message_type: 'text',
    });
  });

  it('resolves only the posting recipient\'s older mention attention after the write commits', async () => {
    const createdAt = new Date('2026-09-06T08:00:00.000Z');
    pool.query
      .mockResolvedValueOnce({
        rows: [{
          id: '2', pod_id: 'pod-1', user_id: 'sam', content: 'answered', message_type: 'text', created_at: createdAt,
        }],
      })
      .mockResolvedValueOnce({});

    await Message.create('pod-1', 'sam', 'answered', 'text');

    expect(mockResolveMentionAttentionForReply).toHaveBeenCalledWith({
      podId: 'pod-1', recipientUserId: 'sam', repliedAt: createdAt, content: 'answered',
    });
  });

  // The message the posting run is answering (agentAnswerService) reaches the
  // attention writer with the row and is never stored: the INSERT carries the
  // same eight parameters, and no reply edge.
  it("hands the run's answeringMessageId to the attention writer without storing it", async () => {
    pool.query
      .mockResolvedValueOnce({
        rows: [{
          id: '3', pod_id: 'pod-1', user_id: 'agent', content: '@lee done', message_type: 'text',
        }],
      })
      .mockResolvedValueOnce({});

    await Message.create('pod-1', 'agent', '@lee done', 'text', null, null, null, '78385');

    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO messages'),
      ['pod-1', 'agent', '@lee done', 'text', null, null, null, null],
    );
    expect(mockRecordMentionedUsers).toHaveBeenCalledWith(expect.objectContaining({
      id: '3', answeringMessageId: '78385',
    }));
  });

  it('findByPodId formats returned rows', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          id: '1',
          pod_id: 'p',
          user_id: 'u',
          content: 'hi',
          message_type: 'text',
          created_at: new Date(),
          username: 'name',
          profile_picture: 'pic',
        },
      ],
    });
    const res = await Message.findByPodId('p');
    expect(pool.query).toHaveBeenCalled();
    expect(pool.query.mock.calls[0][0]).toContain('m.author_kind');
    expect(res[0]).toHaveProperty('_id', '1');
    expect(res[0]).toHaveProperty('userId');
    expect(res[0]).toHaveProperty('messageType', 'text');
  });

  it('findByPodId applies the exclusive before cursor', async () => {
    const before = '2026-08-01T00:00:00.000Z';
    pool.query.mockResolvedValueOnce({ rows: [] });

    await Message.findByPodId('p', 5, before);

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('m.created_at < $2'),
      ['p', before, 5],
    );
  });

  it('findById returns formatted message', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          id: '1',
          pod_id: 'p',
          user_id: 'u',
          content: 'hi',
          message_type: 'text',
          created_at: new Date(),
          username: 'name',
          profile_picture: 'pic',
        },
      ],
    });
    const msg = await Message.findById('1');
    expect(pool.query).toHaveBeenCalledWith(expect.any(String), ['1']);
    expect(pool.query.mock.calls[0][0]).toContain('m.author_kind');
    expect(msg).toHaveProperty('id', '1');
    expect(msg).toHaveProperty('messageType');
  });

  // F734: a ruling quoted its card cut mid-word ("…since it touches sandbo").
  it('quotes the message a reply answers cut at a word, with an ellipsis', async () => {
    const card = 'Which merged PR should Codex review first?\n\nWhich of this week\'s merged PRs should '
      + 'Codex review first? Recommendation: #4349, since it touches sandbox code and is the riskiest.'
      + '\n\nOptions:\n- #4349 Windows sandbox\n- #4350 Docs';
    pool.query.mockResolvedValueOnce({
      rows: [{
        id: '2', pod_id: 'p', user_id: 'u', content: '#4349 Windows sandbox', message_type: 'text',
        created_at: new Date(), username: 'name',
        reply_msg_id: '1', reply_content: card, reply_user_id: 'a', reply_username: 'claude',
      }],
    });
    const msg = await Message.findById('2');
    expect(msg.replyTo.content).toBe('Which merged PR should Codex review first?\n\nWhich of this week\'s merged '
      + 'PRs should Codex review first? Recommendation: #4349, since it touches…');
  });

  it('checks for a later scoped reply without paging the pod history', async () => {
    const after = new Date('2026-09-06T08:00:00.000Z');
    pool.query.mockResolvedValueOnce({ rows: [{ found: 1 }] });

    await expect(Message.hasReplyByUserAfter('pod-1', 'user-1', after, { messageId: '42', threadRootId: '40' })).resolves.toBe(true);
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('created_at > $3'),
      ['pod-1', 'user-1', after, '42', '40'],
    );
  });

  it('update runs update query', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '1' }] });
    await Message.update('1', 'new');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE messages'),
      ['new', '1'],
    );
  });

  // What is left of the row in each case is checked on a real Postgres, in
  // service/deleteMessage.pg.test.js.
  it('empties a message before it tries to remove the row, and does neither twice', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '1' }] });
    expect(await Message.delete('1')).toEqual({ id: '1' });
    const [emptied, removed] = pool.query.mock.calls;
    expect(emptied[0]).toContain('UPDATE messages');
    expect(emptied[1]).toEqual(expect.arrayContaining(['1', 'This message was deleted.']));
    expect(removed[0]).toContain('DELETE FROM messages');

    pool.query.mockClear();
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await Message.delete('1')).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  // F819: every Postgres edit and delete passes through the model.
  it('drops the recaps that read a message it edits or deletes', async () => {
    const at = new Date('2026-01-02T00:00:00Z');
    pool.query.mockResolvedValueOnce({ rows: [{ id: '1', pod_id: 'p', created_at: at }] });
    await Message.update('1', 'new');
    expect(mockDropRecaps).toHaveBeenLastCalledWith('p', at);
    pool.query.mockResolvedValueOnce({ rows: [{ id: '1', pod_id: 'q', created_at: at }] });
    await Message.delete('1');
    expect(mockDropRecaps).toHaveBeenLastCalledWith('q', at);
  });

  it('drops them after a retention delete, once per pod, with the span it lost', async () => {
    const older = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-01-02T00:00:00Z');
    pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
    pool.query.mockResolvedValueOnce({ rows: [{ cutoff: new Date('2026-01-03T00:00:00Z') }] });
    pool.query.mockResolvedValueOnce({ rows: [] }); // no run-request cards in the span
    pool.query.mockResolvedValueOnce({
      rowCount: 2,
      rows: [{ id: '1', pod_id: 'p', created_at: newer }, { id: '2', pod_id: 'p', created_at: older }],
    });
    await Message.deleteOlderThan(30);
    expect(mockDropRecaps.mock.calls).toEqual([['p', older, newer]]);
  });

  it('tells the inbox which messages it edited or deleted, by both ids', async () => {
    const row = { id: '1', legacy_mongo_id: 'm1', pod_id: 'p', created_at: new Date(), content: 'new' };
    pool.query.mockResolvedValueOnce({ rows: [row] });
    await Message.update('1', 'new');
    expect(mockUpdateExcerpts.mock.calls).toEqual([[['1', 'm1'], 'new']]);
    pool.query.mockResolvedValueOnce({ rows: [] });
    await Message.update('2', 'no such message');
    expect(mockUpdateExcerpts).toHaveBeenCalledTimes(1);

    pool.query.mockResolvedValueOnce({ rows: [row] });
    await Message.delete('1');
    pool.query.mockResolvedValueOnce({ rows: [row] });
    await Message.deleteByPodId('p');
    expect(mockDropExcerpts.mock.calls).toEqual([[['1', 'm1']], [['1', 'm1']]]);
  });

  it('deleteByPodId runs delete by pod query', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await Message.deleteByPodId('p');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM messages'),
      ['p'],
    );
  });
});
