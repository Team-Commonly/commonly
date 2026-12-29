/**
 * F253: the logic of "a person asked this agent and that ask is still open".
 * What the event query actually matches is proved against real Mongo in
 * __tests__/service/duplicateAnswer.test.js; here the rows are stubbed so each
 * ordering and failure rule can be named on its own.
 */
jest.mock('../../../models/AgentEvent', () => ({ find: jest.fn() }));
jest.mock('../../../models/User', () => ({ exists: jest.fn() }));

const AgentEvent = require('../../../models/AgentEvent');
const User = require('../../../models/User');
const AgentMessageService = require('../../../services/agentMessageService');

const SEAT = 'seat-user';
const PERSON = 'person-user';
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60 * 1000).toISOString();
const row = (id, author, content, minutesAgo) => ({
  id, content, createdAt: at(minutesAgo), userId: { _id: author },
});
const eventRows = (rows) => AgentEvent.find.mockReturnValue({
  select: () => ({ lean: () => Promise.resolve(rows) }),
});

const check = (rows) => {
  AgentMessageService.getRecentMessages = jest.fn().mockResolvedValue(rows);
  return AgentMessageService.findRecentDuplicate({
    podId: 'pod-1', userId: SEAT, content: 'Blue', agentName: 'Claude-Code', instanceId: 'seat-1',
  });
};

describe('findRecentDuplicate and a person\'s open ask', () => {
  const original = AgentMessageService.getRecentMessages;
  beforeEach(() => {
    jest.clearAllMocks();
    eventRows([]);
    User.exists.mockResolvedValue(null);
  });
  afterAll(() => { AgentMessageService.getRecentMessages = original; });

  it('lets the repeat through when a person addressed this agent after its copy', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)])).resolves.toBeNull();
    expect(User.exists).toHaveBeenCalledWith({ _id: { $in: [PERSON] }, isBot: { $ne: true } });
  });

  it('reads no event when nobody spoke after the copy: the common skip costs no query', async () => {
    const duplicate = await check([row(11, SEAT, 'Blue', 2)]);
    expect(duplicate).toMatchObject({ id: 11, dedupeWindowMinutes: 30 });
    expect(AgentEvent.find).not.toHaveBeenCalled();
  });

  it('measures from the newest copy, so one ask buys one repeat', async () => {
    const duplicate = await check([
      row(11, SEAT, 'Blue', 3), row(12, PERSON, '@seat again?', 2), row(13, SEAT, 'Blue', 1),
    ]);
    expect(duplicate).toMatchObject({ id: 13 });
    expect(AgentEvent.find).not.toHaveBeenCalled();
  });

  it('asks only about messages after the copy, by other authors, on this agent\'s lowercased identity', async () => {
    await check([
      row(10, PERSON, '@seat first', 4), row(11, SEAT, 'Blue', 3),
      row(12, SEAT, 'Something else', 2), row(13, PERSON, 'hello', 1),
    ]);
    const [filter] = AgentEvent.find.mock.calls[0];
    expect(filter).toMatchObject({ agentName: { $eq: 'claude-code' }, instanceId: { $eq: 'seat-1' }, podId: { $eq: 'pod-1' } });
    expect(JSON.stringify(filter.$or)).toContain('"$in":["13"]');
  });

  it('keeps the guard when the agent is addressed only by another agent', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
    User.exists.mockResolvedValue(null);
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, 'other-agent', '@seat again?', 1)]))
      .resolves.toMatchObject({ id: 11 });
    expect(User.exists).toHaveBeenCalledWith({ _id: { $in: ['other-agent'] }, isBot: { $ne: true } });
  });

  it('takes the author of the joined message, not of the row it joined', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '9', coalesced: [{ messageId: '12' }] } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)])).resolves.toBeNull();
    expect(User.exists).toHaveBeenCalledWith({ _id: { $in: [PERSON] }, isBot: { $ne: true } });
  });

  it('reads no event once the agent has posted since the ask: any post of its own closes it', async () => {
    const duplicate = await check([
      row(11, SEAT, 'Blue', 3), row(12, PERSON, '@seat hi', 2), row(13, SEAT, 'Hello!', 1),
    ]);
    expect(duplicate).toMatchObject({ id: 11 });
    expect(AgentEvent.find).not.toHaveBeenCalled();
  });

  describe('threads (F263): only a post in the ask\'s own place answers it', () => {
    const inThread = (message, root) => ({ ...message, thread_root_id: root });

    it('a post in another thread leaves the ask open', async () => {
      eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
      User.exists.mockResolvedValue({ _id: PERSON });
      await expect(check([
        row(11, SEAT, 'Blue', 3),
        inThread(row(12, PERSON, '@seat again?', 2), 5),
        inThread(row(13, SEAT, 'Hello!', 1), 7),
      ])).resolves.toBeNull();
      expect(JSON.stringify(AgentEvent.find.mock.calls[0][0].$or)).toContain('"$in":["12"]');
    });

    it('a main-channel post leaves a thread\'s ask open', async () => {
      eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
      User.exists.mockResolvedValue({ _id: PERSON });
      await expect(check([
        inThread(row(11, SEAT, 'Blue', 3), null),
        inThread(row(12, PERSON, '@seat again?', 2), 5),
        inThread(row(13, SEAT, 'Hello!', 1), null),
      ])).resolves.toBeNull();
    });

    it('a post in the same thread closes the ask, with no event read', async () => {
      const duplicate = await check([
        row(11, SEAT, 'Blue', 3),
        inThread(row(12, PERSON, '@seat again?', 2), 5),
        inThread(row(13, SEAT, 'Hello!', 1), 5),
      ]);
      expect(duplicate).toMatchObject({ id: 11 });
      expect(AgentEvent.find).not.toHaveBeenCalled();
    });

    it('a reply in the thread under the ask closes it', async () => {
      const duplicate = await check([
        inThread(row(11, SEAT, 'Blue', 3), null),
        inThread(row(12, PERSON, '@seat again?', 2), null),
        inThread(row(13, SEAT, 'Hello!', 1), 12),
      ]);
      expect(duplicate).toMatchObject({ id: 11 });
      expect(AgentEvent.find).not.toHaveBeenCalled();
    });

    it('a repeat in another place spends the ask: the next copy is held', async () => {
      eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
      User.exists.mockResolvedValue({ _id: PERSON });
      const duplicate = await check([
        inThread(row(11, SEAT, 'Blue', 3), null),
        inThread(row(12, PERSON, '@seat again?', 2), 5),
        inThread(row(13, SEAT, 'Blue', 1), null),
      ]);
      expect(duplicate).toMatchObject({ id: 13 });
      expect(AgentEvent.find).not.toHaveBeenCalled();
    });

    it('reads rows back to the oldest ask it still counts', async () => {
      await check([
        row(11, SEAT, 'Blue', 25),
        inThread(row(12, PERSON, '@seat again?', 20), 5),
        inThread(row(13, SEAT, 'Hello!', 1), 7),
      ]);
      const [filter] = AgentEvent.find.mock.calls[0];
      const askAt = new Date(at(20)).valueOf();
      expect(filter.createdAt.$gte.valueOf()).toBeLessThanOrEqual(askAt - 10 * 60 * 1000 + 1000);
      expect(filter.createdAt.$gte.valueOf()).toBeGreaterThanOrEqual(askAt - 10 * 60 * 1000 - 1000);
    });
  });

  it('a system line under the agent\'s name is not a post of its own', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([
      row(11, SEAT, 'Blue', 3), row(12, PERSON, '@seat again?', 2),
      { ...row(13, SEAT, 'took this', 1), messageType: 'system' },
    ])).resolves.toBeNull();
  });

  it.each([
    ['a welcome wake', { welcomeWake: true }],
    ['a kernel wake', { triggerAuthor: 'kernel' }],
    ['a reply that @s someone else', { implicitReply: true, mentions: ['bob'] }],
  ])('keeps the guard for %s', async (_name, payload) => {
    eventRows([{ status: 'delivered', payload: { messageId: '12', ...payload } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, 'text', 1)])).resolves.toMatchObject({ id: 11 });
  });

  // F284: a person carrying on under the agent's post, with no @. Native turns
  // let the answer through (personWaiting); a seat's post comes over HTTP and
  // can't say so. What the kernel can see is whether the turn posting holds
  // that person's row: then this post is answering it.
  describe('a person following the agent with no @ (adjacency, F284)', () => {
    const adjacent = (over) => ({ payload: { messageId: '12', adjacentReply: true, implicitReply: true }, ...over });
    const secondsAgo = (n) => new Date(Date.now() - n * 1000);
    const rows = [row(11, SEAT, 'Blue', 2), row(12, PERSON, 'and the other one?', 1)];
    beforeEach(() => User.exists.mockResolvedValue({ _id: PERSON }));

    it('lets the repeat through while the turn posting holds the row', async () => {
      eventRows([adjacent({ status: 'delivered', deliveredAt: secondsAgo(20) })]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it('lets it through when the checkpoint reached the kernel just before the post', async () => {
      eventRows([adjacent({ status: 'acked', delivery: { outcome: 'acknowledged' }, deliveredAt: secondsAgo(2) })]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it('keeps the guard while the row waits: no turn has it, so this post is not answering it', async () => {
      eventRows([adjacent({ status: 'pending' })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('keeps the guard for a row held past the running-turn window: no turn holds it now', async () => {
      eventRows([adjacent({ status: 'delivered', deliveredAt: secondsAgo(11 * 60) })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('keeps the guard once that turn is over: a later turn repeating itself crowds the room', async () => {
      eventRows([adjacent({ status: 'acked', delivery: { outcome: 'acknowledged' }, deliveredAt: secondsAgo(60) })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('keeps the guard when the turn declined it', async () => {
      eventRows([adjacent({ status: 'acked', delivery: { outcome: 'declined' }, deliveredAt: secondsAgo(2) })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    // The adjacent reply joined an earlier row of the same person's, whose own
    // message the seat's copy already answered (CodeRabbit on #4048).
    const joined = (over) => ({
      payload: { messageId: '9', coalesced: [{ messageId: '12', notAnAsk: true, adjacentReply: true }] },
      ...over,
    });

    it('counts a held adjacent reply that joined another row', async () => {
      eventRows([joined({ status: 'delivered', deliveredAt: secondsAgo(20) })]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it('keeps the guard for a joined adjacent reply on a row no turn holds', async () => {
      eventRows([joined({ status: 'pending' })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('a joined adjacent reply that @\'d someone else stays out, even held', async () => {
      eventRows([joined({
        status: 'delivered',
        deliveredAt: secondsAgo(20),
        payload: {
          messageId: '9',
          coalesced: [{
            messageId: '12', notAnAsk: true, adjacentReply: true, askedSomeoneElse: true,
          }],
        },
      })]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    // F842: the message named nobody, and this agent was picked for it.
    describe.each(['own', 'talking-to', 'adjacent', 'listener', 'its-work'])('a message it heard first (%s)', (unnamed) => {
      const picked = (over, coalesced) => ({
        type: 'message.posted', payload: { messageId: coalesced ? '9' : '12', unnamed, ...(coalesced ? { coalesced } : {}) }, ...over,
      });

      it('lets the repeat through while the turn posting holds the row', async () => {
        eventRows([picked({ status: 'delivered', deliveredAt: secondsAgo(20) })]);
        await expect(check(rows)).resolves.toBeNull();
        const [filter] = AgentEvent.find.mock.calls[0];
        expect(filter.type.$in).toContain('message.posted');
        // Every other message it only listens to stays out.
        expect(filter.$nor).toEqual([{
          type: 'message.posted', 'payload.unnamed': { $nin: expect.arrayContaining([unnamed]) },
        }]);
        expect(filter.$nor[0]['payload.unnamed'].$nin).not.toContain('handoff');
      });

      it('counts one that joined its row', async () => {
        eventRows([picked({ status: 'delivered', deliveredAt: secondsAgo(20) }, [{ messageId: '12' }])]);
        await expect(check(rows)).resolves.toBeNull();
      });

      it.each([
        ['waits', { status: 'pending' }],
        ['was held by a turn that is over', { status: 'acked', delivery: { outcome: 'acknowledged' }, deliveredAt: secondsAgo(60) }],
      ])('keeps the guard while the row %s', async (_when, over) => {
        eventRows([picked(over)]);
        await expect(check(rows)).resolves.toMatchObject({ id: 11 });
        eventRows([picked(over, [{ messageId: '12' }])]);
        await expect(check(rows)).resolves.toMatchObject({ id: 11 });
      });
    });

    it('an agent following the agent opens nothing, held or not', async () => {
      eventRows([adjacent({ status: 'delivered', deliveredAt: secondsAgo(20) })]);
      User.exists.mockResolvedValue(null);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });
  });

  it('counts a plain reply to the agent, with no @ in it', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '12', implicitReply: true, mentions: [] } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, 'and now?', 1)])).resolves.toBeNull();
  });

  it('a joined message marked as no ask does not count', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '9', coalesced: [{ messageId: '12', notAnAsk: true }] } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@bob look', 1)])).resolves.toMatchObject({ id: 11 });
  });

  it('a person\'s @ joined to a wake that would not count still counts', async () => {
    eventRows([{ status: 'delivered', payload: { messageId: '9', adjacentReply: true, coalesced: [{ messageId: '12' }] } }]);
    User.exists.mockResolvedValue({ _id: PERSON });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)])).resolves.toBeNull();
  });

  describe('an ask whose row is finished', () => {
    const acked = (delivery, secondsAgo) => ({
      status: 'acked', delivery, deliveredAt: new Date(Date.now() - secondsAgo * 1000), payload: { messageId: '12' },
    });
    const rows = [row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)];
    beforeEach(() => User.exists.mockResolvedValue({ _id: PERSON }));

    it('stays open just after a checkpoint, which acks mid-turn', async () => {
      eventRows([acked({ outcome: 'acknowledged', reason: 'handled-checkpoint' }, 2)]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it('stays open for an ack that recorded no outcome, which defaults to acknowledged', async () => {
      eventRows([acked(undefined, 2)]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it.each(['no_action', 'skipped', 'error', 'posted'])('closes on a %s ack', async (outcome) => {
      eventRows([acked({ outcome }, 2)]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('closes once a checkpointed turn cannot still be running', async () => {
      eventRows([acked({ outcome: 'acknowledged' }, 11 * 60)]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });

    it('stays open for a turn that outlives the window without a checkpoint', async () => {
      eventRows([{ status: 'delivered', deliveredAt: new Date(Date.now() - 20 * 60 * 1000), payload: { messageId: '12' } }]);
      await expect(check(rows)).resolves.toBeNull();
    });

    it('closes on a failed row', async () => {
      eventRows([{ status: 'failed', payload: { messageId: '12' } }]);
      await expect(check(rows)).resolves.toMatchObject({ id: 11 });
    });
  });

  // Review checklist rule 19: a guard that can't tell fails toward a noisier pod.
  it('lets the repeat through when the event read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    AgentEvent.find.mockImplementation(() => { throw new Error('mongo down'); });
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)])).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps the guard on a failed read when only other agents spoke', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    AgentEvent.find.mockImplementation(() => { throw new Error('mongo down'); });
    await expect(check([row(11, SEAT, 'Blue', 2), { ...row(12, PERSON, 'Blue', 1), isBot: true }]))
      .resolves.toMatchObject({ id: 11 });
    warn.mockRestore();
  });

  it('lets the repeat through when the author read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    eventRows([{ status: 'delivered', payload: { messageId: '12' } }]);
    User.exists.mockRejectedValue(new Error('mongo down'));
    await expect(check([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)])).resolves.toBeNull();
    warn.mockRestore();
  });

  it('holds the guard on no reason to look: a failed read costs nothing when nobody spoke', async () => {
    AgentEvent.find.mockImplementation(() => { throw new Error('mongo down'); });
    await expect(check([row(11, SEAT, 'Blue', 2)])).resolves.toMatchObject({ id: 11 });
  });

  it('keeps the guard for a caller that names no agent', async () => {
    AgentMessageService.getRecentMessages = jest.fn()
      .mockResolvedValue([row(11, SEAT, 'Blue', 2), row(12, PERSON, '@seat again?', 1)]);
    await expect(AgentMessageService.findRecentDuplicate({ podId: 'pod-1', userId: SEAT, content: 'Blue' }))
      .resolves.toMatchObject({ id: 11 });
    expect(AgentEvent.find).not.toHaveBeenCalled();
  });
});
