jest.mock('../../../services/systemActionLineService', () => ({ emitUnansweredMentionLine: jest.fn() }));
// F873: the line for an agent that couldn't start. Its own tests: service/turnNotStarted.test.js.
jest.mock('../../../services/turnNotStartedLineService', () => ({ tellGivenUp: jest.fn() }));
jest.mock('../../../services/agentIdentityService', () => ({
  resolveAgentType: (name) => name,
  resolveAgentDisplayLabel: () => 'Nova',
}));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../config/db-pg', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../models/Post', () => ({ findById: jest.fn() }));

const { noteUnansweredMention, rowsPostedSince } = require('../../../services/unansweredMentionService');
const { coalescedEntry } = require('../../../services/mentionCoalesce');
const { emitUnansweredMentionLine } = require('../../../services/systemActionLineService');
const User = require('../../../models/User');
const Post = require('../../../models/Post');
const { pool } = require('../../../config/db-pg');

const lean = (value) => ({ select: () => ({ lean: async () => value }) });
const event = (payload) => ({
  agentName: 'nova',
  instanceId: 'default',
  podId: 'pod-1',
  createdAt: new Date(0),
  payload: { userId: 'a'.repeat(24), ...payload },
});

beforeEach(() => {
  jest.clearAllMocks();
  User.findById.mockReturnValue(lean({ isBot: false }));
  User.findOne.mockReturnValue(lean({ _id: 'bot-1', username: 'nova' }));
  pool.query.mockResolvedValue({ rows: [] });
  Post.findById.mockReturnValue(lean({ comments: [] }));
});

describe('a comment that closes unanswered', () => {
  it('stays quiet when its post has no pod, since podId is just some pod of theirs', async () => {
    expect(await noteUnansweredMention(event({ thread: { postId: 'p1', commentId: 'c1' } }))).toBe(false);
    expect(emitUnansweredMentionLine).not.toHaveBeenCalled();
  });

  it('tells them when the post is in a pod', async () => {
    expect(await noteUnansweredMention(event({ thread: { postId: 'p1', postPodId: 'pod-1' } }))).toBe(true);
    expect(emitUnansweredMentionLine).toHaveBeenCalledTimes(1);
  });

  // F474: a comment is answered on its post, which no chat row shows.
  const POST = 'b'.repeat(24);
  const ASKED = 'c'.repeat(24);
  const onPost = { thread: { postId: POST, postPodId: 'pod-1', commentId: ASKED } };

  it('stays quiet when the agent commented on that post since, standing alone', async () => {
    Post.findById.mockReturnValue(lean({ comments: [{ userId: 'bot-1', createdAt: new Date(5) }] }));
    expect(await noteUnansweredMention(event(onPost))).toBe(false);
    expect(Post.findById).toHaveBeenCalledWith(POST);
    expect(emitUnansweredMentionLine).not.toHaveBeenCalled();
  });

  it('stays quiet when the agent replied to that comment', async () => {
    Post.findById.mockReturnValue(lean({ comments: [{ userId: 'bot-1', createdAt: new Date(5), replyTo: ASKED }] }));
    expect(await noteUnansweredMention(event(onPost))).toBe(false);
  });

  it('still tells them when the agent replied only to someone else\'s comment', async () => {
    Post.findById.mockReturnValue(lean({ comments: [{ userId: 'bot-1', createdAt: new Date(5), replyTo: 'd'.repeat(24) }] }));
    expect(await noteUnansweredMention(event(onPost))).toBe(true);
  });

  it('still tells them when the agent\'s only comment there came before theirs', async () => {
    Post.findById.mockReturnValue(lean({ comments: [{ userId: 'bot-1', createdAt: new Date(-5) }] }));
    expect(await noteUnansweredMention(event(onPost))).toBe(true);
  });

  it('still tells them when someone else commented there since', async () => {
    Post.findById.mockReturnValue(lean({ comments: [{ userId: 'bot-2', createdAt: new Date(5) }] }));
    expect(await noteUnansweredMention(event(onPost))).toBe(true);
  });

  it('a failed post read still lets the line go out', async () => {
    Post.findById.mockReturnValue({ select: () => ({ lean: async () => { throw new Error('mongo down'); } }) });
    expect(await noteUnansweredMention(event(onPost))).toBe(true);
    expect(emitUnansweredMentionLine).toHaveBeenCalledTimes(1);
  });

  it('a post id that is not an ObjectId is never read, and the line still goes out', async () => {
    expect(await noteUnansweredMention(event({ thread: { postId: 'x', postPodId: 'pod-1' } }))).toBe(true);
    expect(Post.findById).not.toHaveBeenCalled();
  });

  it('never reads a post for a chat message', async () => {
    await noteUnansweredMention(event({ messageId: '900' }));
    expect(Post.findById).not.toHaveBeenCalled();
  });
});

it('still tells a person in chat, who has no thread on the row', async () => {
  expect(await noteUnansweredMention(event({ messageId: '900' }))).toBe(true);
  expect(emitUnansweredMentionLine.mock.calls[0][0]).toMatchObject({ podId: 'pod-1', messageId: '900' });
});

describe('a message that asked someone else (F299)', () => {
  const askedOther = { implicitReply: true, mentions: ['pixel'] };

  it('stays quiet on a reply under the agent that @d someone else', async () => {
    expect(await noteUnansweredMention(event({ messageId: '900', ...askedOther }))).toBe(false);
    expect(emitUnansweredMentionLine).not.toHaveBeenCalled();
  });

  it('still answers a plain reply under the agent', async () => {
    expect(await noteUnansweredMention(event({ messageId: '900', implicitReply: true, mentions: [] }))).toBe(true);
  });

  it('still tells a person carrying on with the agent that just spoke', async () => {
    expect(await noteUnansweredMention(event({ messageId: '900', adjacentReply: true }))).toBe(true);
  });

  it('still tells a newcomer whose welcome went unanswered', async () => {
    expect(await noteUnansweredMention(event({ messageId: '900', welcomeWake: true }))).toBe(true);
  });

  it('skips a joined message that asked someone else, and tells the rest', async () => {
    const joined = (messageId, extra) => ({ messageId, userId: 'b'.repeat(24), createdAt: new Date(5), ...extra });
    await noteUnansweredMention(event({
      messageId: '900',
      coalesced: [
        { ...coalescedEntry({ messageId: '901', userId: 'b'.repeat(24), ...askedOther }), createdAt: new Date(5) },
        // Carried on from the agent: the server took it as addressed to it.
        { ...coalescedEntry({ messageId: '902', userId: 'b'.repeat(24), implicitReply: true, adjacentReply: true }), createdAt: new Date(5) },
        joined('903'),
      ],
    }));
    expect(emitUnansweredMentionLine.mock.calls.map(([line]) => line.messageId)).toEqual(['900', '902', '903']);
  });

  it('tells a joined ask when the lead asked someone else', async () => {
    await noteUnansweredMention(event({
      messageId: '900', ...askedOther, coalesced: [{ messageId: '901', userId: 'b'.repeat(24) }],
    }));
    expect(emitUnansweredMentionLine.mock.calls.map(([line]) => line.messageId)).toEqual(['901']);
  });
});

describe('which delivered rows the agent has posted since', () => {
  const row = { _id: 'row-1', podId: 'pod-1', since: new Date(0), payload: { messageId: '900', threadRootId: '880' } };
  const asked = () => pool.query.mock.calls[0];

  it('the mark counts any post in the pod: the agent is told to check', async () => {
    pool.query.mockResolvedValue({ rows: [{}] });
    expect([...await rowsPostedSince('nova', 'default', [row])]).toEqual(['row-1']);
    expect(asked()[0]).not.toContain('thread_root_id');
  });

  // F842: a post in some other thread doesn't answer the message.
  it('as an answer, only a post where one would sit counts', async () => {
    await rowsPostedSince('nova', 'default', [row], { answersOnly: true });
    expect(asked()[0]).toContain('thread_root_id IS NULL');
    expect(asked()[0]).toContain("author_kind <> 'kernel'");
    // Last, the wrapper's line that its tools aren't ready yet, which is no answer (F877).
    expect(asked()[1]).toEqual(['pod-1', 'bot-1', row.since, 900, 880, expect.stringContaining('I can’t answer yet')]);
    expect(asked()[0]).toContain('content <> $6');
  });
});
