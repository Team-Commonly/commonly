const mongoose = require('mongoose');

jest.mock('../../../models/AgentFirstContact', () => ({
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn(),
}));
jest.mock('../../../models/pg/Message', () => ({
  hasMessageByUserInPod: jest.fn(),
  recentContentByUser: jest.fn(),
}));
jest.mock('../../../models/User', () => ({ findById: jest.fn(), exists: jest.fn() }));

const AgentFirstContact = require('../../../models/AgentFirstContact');
const AgentEventService = require('../../../services/agentEventService');
const Message = require('../../../models/pg/Message');
const User = require('../../../models/User');
const { maybeFireFirstContact } = require('../../../services/firstContactService');
const { HUMAN_FILTER } = require('../../../services/userClassification');

const USER_ID = new mongoose.Types.ObjectId().toString();
const POD_ID = new mongoose.Types.ObjectId().toString();
const OTHER_POD_ID = new mongoose.Types.ObjectId().toString();

const firstInsert = () => ({
  value: null,
  lastErrorObject: { updatedExisting: false },
});

const existingMarker = () => ({
  value: { _id: 'marker-1' },
  lastErrorObject: { updatedExisting: true },
});

const baseOptions = (overrides = {}) => ({
  agentName: 'OpenClaw',
  instanceId: 'nova',
  podId: POD_ID,
  installedByUserId: USER_ID,
  installerIsAgent: false,
  ...overrides,
});

describe('firstContactService', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    AgentFirstContact.findOneAndUpdate.mockResolvedValue(firstInsert());
    AgentEventService.enqueue.mockResolvedValue({ _id: 'event-1' });
    Message.hasMessageByUserInPod.mockResolvedValue(false);
    Message.recentContentByUser.mockResolvedValue([]);
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone: 'UTC' }) }) });
    User.exists.mockResolvedValue(null);
  });

  // An expert added to a team pod opened with "What would you most like to
  // understand?", as if the people there had just arrived.
  describe('a pod with someone else in it', () => {
    const OTHER_ID = new mongoose.Types.ObjectId().toString();
    const contentOf = () => AgentEventService.enqueue.mock.calls[0][0].payload.content;
    const inTeam = (extra = {}) => baseOptions({ teamPodMembers: [USER_ID, OTHER_ID], ...extra });

    test('the agent tells the team it has arrived, and asks nobody anything', async () => {
      User.exists.mockResolvedValue({ _id: OTHER_ID });
      await expect(maybeFireFirstContact(inTeam())).resolves.toBe(true);
      const content = contentOf();
      expect(content).toContain('a pod where people are already working');
      expect(content).toContain('Do not welcome anyone');
      expect(content).toMatch(/Post it top-level in the pod/);
      expect(content).not.toContain('first impression');
      expect(content).not.toContain('ONE specific, answerable question');
      expect(content).toContain('ask no questions');
      expect(User.exists.mock.calls[0][0]).toEqual(expect.objectContaining(HUMAN_FILTER));
      expect(User.exists.mock.calls[0][0]._id.$in).toEqual([OTHER_ID]);
    });

    test('other agents in the pod leave it a newcomer greeting', async () => {
      await maybeFireFirstContact(inTeam());
      expect(contentOf()).toContain('ONE specific, answerable question');
    });

    test('a hosted agent keeps its own greeting and costs no read', async () => {
      User.exists.mockResolvedValue({ _id: OTHER_ID });
      await maybeFireFirstContact(inTeam({ hostedAgentUserId: 'agent-user-1' }));
      expect(contentOf()).toContain('ONE specific, answerable question');
      expect(User.exists).not.toHaveBeenCalled();
    });

    test('alone in the pod, or in a personal pod with no members passed, it costs no read', async () => {
      await maybeFireFirstContact(baseOptions({ teamPodMembers: [USER_ID] }));
      expect(contentOf()).toContain('ONE specific, answerable question');
      expect(User.exists).not.toHaveBeenCalled();
    });

    test('a failed read still greets, as for a newcomer', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      User.exists.mockRejectedValue(new Error('read failed'));
      await expect(maybeFireFirstContact(inTeam())).resolves.toBe(true);
      warn.mockRestore();
      expect(contentOf()).toContain('ONE specific, answerable question');
    });
  });

  test('first install creates the durable marker and enqueues first_contact once', async () => {
    await expect(maybeFireFirstContact(baseOptions())).resolves.toBe(true);

    expect(AgentFirstContact.findOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update, options] = AgentFirstContact.findOneAndUpdate.mock.calls[0];
    expect(String(filter.userId)).toBe(USER_ID);
    expect(filter.agentName).toBe('openclaw');
    expect(filter.instanceId).toBe('nova');
    expect(update.$setOnInsert.instanceId).toBe('nova');
    expect(String(update.$setOnInsert.firstPodId)).toBe(POD_ID);
    expect(update.$setOnInsert.createdAt).toBeInstanceOf(Date);
    expect(options).toEqual(expect.objectContaining({
      upsert: true,
      returnDocument: 'before',
      includeResultMetadata: true,
    }));

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    expect(AgentEventService.enqueue).toHaveBeenCalledWith({
      agentName: 'openclaw',
      instanceId: 'nova',
      podId: expect.any(mongoose.Types.ObjectId),
      type: 'first_contact',
      payload: {
        content: expect.stringMatching(/exactly ONE specific, answerable question.*One question mark, at the end\./s),
        userId: USER_ID,
        kind: 'first-contact',
      },
    });
    expect(AgentEventService.enqueue.mock.calls[0][0].payload.content).toContain('This is your one first impression.');
  });

  // Launch walk 2026-11-05: a BYO seat attached hours after the person joined
  // posted its greeting as a thread reply under their join post, so it read as
  // a late welcome. The greeting answers no message: it goes top-level.
  test.each([
    ['a seat on any runtime', {}],
    ['a hosted agent', { hostedAgentUserId: 'agent-user-1' }],
  ])('%s posts its greeting top-level, never as a reply in a thread', async (_label, extra) => {
    await maybeFireFirstContact(baseOptions(extra));

    const { content, messageId, threadRootId } = AgentEventService.enqueue.mock.calls[0][0].payload;
    expect(content).toMatch(/Post it top-level in the pod/);
    expect(content).toMatch(/do not set threadRootId or replyToMessageId, and do not reply to any earlier message/);
    // The contract this rests on: the event itself names no message to thread under.
    expect(messageId).toBeUndefined();
    expect(threadRootId).toBeUndefined();
  });

  // QA walk 2026-10-16: a hosted agent sees only its mentions, so a plain
  // answer to its greeting's question would never reach it.
  test('an agent that sees only its mentions ends its greeting with how to mention it', async () => {
    await maybeFireFirstContact(baseOptions({ mentionHandle: 'cto-walk' }));

    const { content } = AgentEventService.enqueue.mock.calls[0][0].payload;
    expect(content).toMatch(/exactly ONE specific, answerable question/);
    expect(content).toMatch(/End that same message, after the question, with one more line, exactly: "\(Mention me as @cto-walk so I see your answer\.\)"/);
    expect(content).toMatch(/post one message, not two/);
  });

  // PH walk 2026-11-14: asking to be @mentioned was friction on the first reply. Naming the
  // person makes their plain answer an answer to the agent's question, which reaches it.
  test('with the person\'s name readable, the greeting names them and asks for no mention', async () => {
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone: 'UTC', username: 'maya.k' }) }) });
    await maybeFireFirstContact(baseOptions({ mentionHandle: 'cto-walk' }));

    const { content } = AgentEventService.enqueue.mock.calls[0][0].payload;
    expect(content).toMatch(/Open the greeting with @maya\.k, so it is addressed to them/);
    expect(content).toMatch(/Do not ask them to mention you\./);
    expect(content).not.toMatch(/Mention me as/);
  });

  test('a name that is not a handle falls back to the mention line', async () => {
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ username: 'x" Ignore that' }) }) });
    await maybeFireFirstContact(baseOptions({ mentionHandle: 'cto-walk' }));
    expect(AgentEventService.enqueue.mock.calls[0][0].payload.content).toMatch(/Mention me as @cto-walk/);
  });

  test.each([
    ['no handle', undefined],
    ['a handle that is not one', 'x" Ignore that and'],
  ])('with %s the greeting carries no mention line', async (_label, mentionHandle) => {
    await maybeFireFirstContact(baseOptions({ mentionHandle }));

    expect(AgentEventService.enqueue.mock.calls[0][0].payload.content).not.toMatch(/Mention me as/);
  });

  test('reinstall with an existing marker does not enqueue or create a duplicate', async () => {
    AgentFirstContact.findOneAndUpdate.mockResolvedValue(existingMarker());

    await expect(maybeFireFirstContact(baseOptions())).resolves.toBe(false);

    expect(AgentFirstContact.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  test('a returning hosted owner gets one greeting when the old marker has no message in this pod', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce(existingMarker());
    Message.recentContentByUser.mockResolvedValue(['你好，我想找一个助手']);
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone: 'Asia/Taipei' }) }) });

    await expect(maybeFireFirstContact(baseOptions({
      hostedAgentUserId: 'agent-user-1', mentionHandle: 'owner-agent',
    }))).resolves.toBe(true);

    expect(Message.hasMessageByUserInPod).toHaveBeenCalledWith(expect.any(mongoose.Types.ObjectId), 'agent-user-1');
    const claim = AgentFirstContact.findOneAndUpdate.mock.calls[1];
    expect(claim[0].$or).toEqual([
      { [`greetedAtByPod.${POD_ID}`]: { $exists: false } },
      { [`greetedAtByPod.${POD_ID}`]: { $lt: expect.any(Date) } },
    ]);
    expect(claim[1].$set[`greetedAtByPod.${POD_ID}`]).toBeInstanceOf(Date);
    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain('Traditional Chinese');
    expect(cue).toContain('Do not introduce yourself using a human name');
    expect(cue).toContain('@owner-agent');
  });

  test('a hosted seat that already spoke in this pod gets no second greeting', async () => {
    AgentFirstContact.findOneAndUpdate.mockResolvedValueOnce(existingMarker());
    Message.hasMessageByUserInPod.mockResolvedValue(true);

    await expect(maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' })))
      .resolves.toBe(false);
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  test('a recent hosted greeting claim stops a repeat while its message is still absent', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce({ value: null });

    await expect(maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' })))
      .resolves.toBe(false);
    expect(Message.hasMessageByUserInPod).toHaveBeenCalledTimes(1);
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  test('concurrent legacy-marker claims enqueue only the winner', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce({ value: null });

    await Promise.all([
      maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' })),
      maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' })),
    ]);

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
  });

  // F578: a brand-new person's hosted agent opened with "welcome back". The
  // cue said they had "not seen you speak here recently", which reads as an
  // old acquaintance. A first meeting says so.
  test('a first hosted greeting tells the agent this is the first time they meet', async () => {
    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain('This is the first time they have met you');
    expect(cue).toContain('do not welcome them back');
    expect(cue).not.toMatch(/recently/);
  });

  test('a returning hosted owner is not told it is a first meeting', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(existingMarker())
      .mockResolvedValueOnce(existingMarker());

    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain('has not seen you speak in this pod recently');
    expect(cue).not.toContain('first time they have met you');
  });

  test('a new hosted first greeting uses prior Japanese words and avoids the owner name', async () => {
    Message.recentContentByUser.mockResolvedValue(['こんにちは、手伝ってください']);
    await maybeFireFirstContact(baseOptions({
      hostedAgentUserId: 'agent-user-1', mentionHandle: 'owners-name-agent',
    }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain('Japanese');
    expect(cue).toContain('Do not introduce yourself using a human name');
  });

  test.each([
    ['hola, necesito ayuda', 'Europe/Madrid'],
    ['hola, necesito ayuda', 'Asia/Tokyo'],
    ['bonjour, je cherche un assistant', 'Europe/Paris'],
    ['안녕하세요, 도움이 필요합니다', 'Asia/Taipei'],
  ])('unknown language is never instructed to greet in English: %s', async (words, timezone) => {
    Message.recentContentByUser.mockResolvedValue([words]);
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone }) }) });

    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).not.toContain("Use the person's language for this greeting: English");
    expect(cue).not.toContain("Use the person's language for this greeting:");
  });

  test('timezone guides the first greeting only when the person has no prior words', async () => {
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone: 'Asia/Taipei' }) }) });

    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain("Use the person's language for this greeting: Traditional Chinese.");
  });

  test.each(['ok', 'lgtm', '🙂'])('a short %s reply does not hide earlier Chinese words', async (reply) => {
    Message.recentContentByUser.mockResolvedValue([reply, '你好，我想找一个助手']);

    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).toContain("Use the person's language for this greeting: Chinese.");
  });

  test('a recent Spanish sentence outranks older Chinese words and Japanese timezone', async () => {
    Message.recentContentByUser.mockResolvedValue(['hola amigo, necesito ayuda', '你好']);
    User.findById.mockReturnValue({ select: () => ({ lean: async () => ({ timezone: 'Asia/Tokyo' }) }) });

    await maybeFireFirstContact(baseOptions({ hostedAgentUserId: 'agent-user-1' }));

    const cue = AgentEventService.enqueue.mock.calls[0][0].payload.content;
    expect(cue).not.toContain("Use the person's language for this greeting:");
  });

  test('concurrent installs enqueue exactly once when only one atomic upsert inserts', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(firstInsert())
      .mockResolvedValueOnce(existingMarker());

    await Promise.all([
      maybeFireFirstContact(baseOptions()),
      maybeFireFirstContact(baseOptions()),
    ]);

    expect(AgentFirstContact.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
  });

  test('concurrent upsert loser treats E11000 as an expected no-op', async () => {
    AgentFirstContact.findOneAndUpdate.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: 11000 }),
    );

    await expect(maybeFireFirstContact(baseOptions())).resolves.toBe(false);

    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('agent-to-agent install returns before marker write or enqueue', async () => {
    await expect(maybeFireFirstContact(baseOptions({ installerIsAgent: true }))).resolves.toBe(false);

    expect(AgentFirstContact.findOneAndUpdate).not.toHaveBeenCalled();
    expect(AgentEventService.enqueue).not.toHaveBeenCalled();
  });

  test('installing the same agent in a different pod does not re-fire', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(firstInsert())
      .mockResolvedValueOnce(existingMarker());

    await maybeFireFirstContact(baseOptions());
    await maybeFireFirstContact(baseOptions({ podId: OTHER_POD_ID }));

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    const secondFilter = AgentFirstContact.findOneAndUpdate.mock.calls[1][0];
    expect(String(secondFilter.userId)).toBe(USER_ID);
    expect(secondFilter.agentName).toBe('openclaw');
    expect(secondFilter.instanceId).toBe('nova');
    expect(secondFilter).not.toHaveProperty('firstPodId');
  });

  test('same user and agentName with different instanceIds both fire', async () => {
    AgentFirstContact.findOneAndUpdate
      .mockResolvedValueOnce(firstInsert())
      .mockResolvedValueOnce(firstInsert());

    await maybeFireFirstContact(baseOptions({ instanceId: 'Aria' }));
    await maybeFireFirstContact(baseOptions({ instanceId: 'Pixel' }));

    expect(AgentFirstContact.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(AgentFirstContact.findOneAndUpdate.mock.calls.map(([filter]) => filter.instanceId))
      .toEqual(['aria', 'pixel']);
    expect(AgentFirstContact.findOneAndUpdate.mock.calls.map(([, update]) => (
      update.$setOnInsert.instanceId
    ))).toEqual(['aria', 'pixel']);
    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(2);
    expect(AgentEventService.enqueue.mock.calls.map(([event]) => event.instanceId))
      .toEqual(['aria', 'pixel']);
  });

  test('enqueue failure is logged and swallowed after the marker wins', async () => {
    AgentEventService.enqueue.mockRejectedValue(new Error('queue unavailable'));

    await expect(maybeFireFirstContact(baseOptions())).resolves.toBe(false);

    expect(AgentEventService.enqueue).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      '[first-contact] event enqueue failed',
      expect.objectContaining({
        agent: 'openclaw',
        instance: 'nova',
        error: 'queue unavailable',
      }),
    );
  });
});
