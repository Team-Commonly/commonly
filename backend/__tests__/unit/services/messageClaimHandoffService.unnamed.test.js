/**
 * F842: a message that named nobody goes to one agent first, and everyone else
 * has it as a digest. When that agent doesn't answer, the pod's host is asked,
 * then the next listener, and what they read is the whole message.
 *
 * The hand-over to the host runs for real, so its frame is what is checked.
 */
const mockReactedBy = jest.fn();
jest.mock('../../../models/pg/MessageReaction', () => ({ hasReactionBy: (...args) => mockReactedBy(...args) }));
const mockEvent = {
  find: jest.fn(), findOne: jest.fn(), updateOne: jest.fn(), exists: jest.fn(),
};
jest.mock('../../../models/AgentEvent', () => ({
  find: (...args) => mockEvent.find(...args),
  findOne: (...args) => mockEvent.findOne(...args),
  updateOne: (...args) => mockEvent.updateOne(...args),
  exists: (...args) => mockEvent.exists(...args),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn() },
}));
jest.mock('../../../models/User', () => ({ find: jest.fn(), findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn() }));
jest.mock('../../../services/agentEventService', () => ({ enqueue: jest.fn() }));
jest.mock('../../../services/messageClaimService', () => ({ release: jest.fn(), holder: jest.fn() }));
jest.mock('../../../services/neverConnectedMentionService', () => ({ agentReach: jest.fn() }));
jest.mock('../../../services/runRequestService', () => ({ approverFor: jest.fn() }));
jest.mock('../../../services/unansweredMentionService', () => ({
  ...jest.requireActual('../../../services/unansweredMentionService'),
  rowsPostedSince: jest.fn(),
}));

const { AgentInstallation } = require('../../../models/AgentRegistry');
const User = require('../../../models/User');
const Pod = require('../../../models/Pod');
const { enqueue } = require('../../../services/agentEventService');
const MessageClaimService = require('../../../services/messageClaimService');
const { agentReach } = require('../../../services/neverConnectedMentionService');
const { approverFor } = require('../../../services/runRequestService');
const { resetHandoffsForTest } = require('../../../services/askFallbackService');
const { rowsPostedSince } = require('../../../services/unansweredMentionService');
const {
  release, passUnnamedOn, passDeclinedOn, passOnUnheard,
} = require('../../../services/messageClaimHandoffService');

const PRIYA = '64b000000000000000000001';
const MAYA = '64b000000000000000000002';
const SCOUT_BOT = '64b000000000000000000009';
const NOVA_BOT = '64b00000000000000000000a';
const LONG = `${'Here is the background. '.repeat(40)}The last line matters.`;

const lean = (value) => ({
  select: jest.fn().mockReturnThis(), sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(),
  lean: jest.fn(async () => value),
});

const row = (agentName, payload = {}, extra = {}) => ({
  _id: `event-${agentName}`,
  agentName,
  instanceId: 'default',
  podId: 'pod-1',
  type: 'chat.mention',
  deliveryMode: 'wake',
  payload: {
    messageId: '901', content: `[a frame for ${agentName}]\n\n${LONG}`, rawContent: LONG, userId: PRIYA, username: 'priya',
    senderIsHuman: true, wakeOnMessage: false, unnamed: 'own', ...payload,
  },
  ...extra,
});
const digest = (agentName) => row(agentName, {
  content: LONG.slice(0, 500), wakeOnMessage: true, unnamed: undefined,
}, { type: 'message.posted', deliveryMode: 'digest' });

let people;
let scoutInPod;
beforeEach(() => {
  jest.clearAllMocks();
  resetHandoffsForTest();
  people = [PRIYA];
  scoutInPod = true;
  mockEvent.find.mockReturnValue(lean([]));
  mockEvent.findOne.mockReturnValue(lean(row('nova')));
  mockEvent.updateOne.mockResolvedValue({ modifiedCount: 1 });
  mockEvent.exists.mockResolvedValue(null);
  AgentInstallation.find.mockImplementation(() => lean(scoutInPod ? [{ agentName: 'scout', instanceId: 'u-1', installedBy: PRIYA }] : []));
  AgentInstallation.findOne.mockImplementation(() => lean({ _id: 'install-1' }));
  User.findById.mockImplementation(() => lean({ _id: PRIYA, isBot: false }));
  User.findOne.mockImplementation(() => lean({ _id: NOVA_BOT, username: 'nova', botMetadata: { displayName: 'Nova' } }));
  User.find.mockImplementation(() => lean([
    ...people.map((id) => ({ _id: id, isBot: false })), { _id: SCOUT_BOT, isBot: true },
  ]));
  Pod.findById.mockImplementation(() => lean({ members: [...people, SCOUT_BOT] }));
  approverFor.mockResolvedValue(null);
  agentReach.mockResolvedValue({ state: 'listening' });
  enqueue.mockResolvedValue({ _id: 'new-event' });
  MessageClaimService.release.mockResolvedValue({ released: true, podId: 'pod-1', declinedBy: ['nova:default'] });
  MessageClaimService.holder.mockResolvedValue({ claimed: false });
  rowsPostedSince.mockResolvedValue(new Set());
  mockReactedBy.mockResolvedValue(false);
});

const asked = () => enqueue.mock.calls.map(([event]) => event);
const nova = {
  messageId: '901', podId: 'pod-1', agentName: 'nova', instanceId: 'default', label: 'Nova',
};

describe('the hosted agent that heard it first', () => {
  test.each([
    ['silent', 'declined', 'Nova heard it first and ended its turn without answering'],
    ['failed', 'refused', 'Nova heard it first and couldn\'t finish its turn'],
    ['spend-cap', 'refused', 'Nova heard it first and has reached its spend cap for today, and the pod already says so'],
    ['turns-used', 'refused', 'Nova heard it first and has no turns left today'],
  ])('%s: lets its claim go, then Scout is asked with the whole message and the reason', async (reason, outcome, says) => {
    expect(await passUnnamedOn({ ...nova, reason, claimHeld: true })).toBe(true);

    expect(MessageClaimService.release).toHaveBeenCalledWith({
      messageId: '901', agentName: 'nova', instanceId: 'default', outcome, reason,
    });
    expect(MessageClaimService.release.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({
      agentName: 'scout', instanceId: 'u-1', podId: 'pod-1', type: 'chat.mention',
    });
    const { payload } = asked()[0];
    expect(payload).toMatchObject({
      addressed: true, unnamed: 'handoff', handoffFrom: 'nova:default', handoffReason: reason, rawContent: LONG, mentions: [],
    });
    expect(payload.content).toContain(says);
    expect(payload.content).toContain('say in a few words why it\'s you and not Nova');
    expect(payload.content).toContain('The last line matters.');
    expect(payload.content).not.toContain('[a frame for nova]');
    expect(payload).not.toHaveProperty('wakeOnMessage');
  });

  test('Scout may stay quiet only where another person could be meant', async () => {
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(asked()[0].payload.content).not.toContain('NO_REPLY');

    resetHandoffsForTest();
    enqueue.mockClear();
    people = [PRIYA, MAYA];
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(asked()[0].payload.content).toContain('If the message is plainly meant for someone else, return NO_REPLY');
  });

  test('a turn stopped before it claimed anything is passed on too', async () => {
    expect(await passUnnamedOn({ ...nova, reason: 'spend-cap', claimHeld: false })).toBe(true);
    expect(MessageClaimService.release).not.toHaveBeenCalled();
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('its lease ran out and somebody else has the message: nobody is asked again', async () => {
    MessageClaimService.release.mockResolvedValue({ released: false });
    MessageClaimService.holder.mockResolvedValue({ claimed: true, claimedBy: 'seat-b' });
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true })).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('its lease ran out and nobody took the message: Scout is asked', async () => {
    MessageClaimService.release.mockResolvedValue({ released: false });
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true })).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('a message it was named in is not passed on', async () => {
    mockEvent.findOne.mockReturnValue(lean(null));
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockEvent.findOne).toHaveBeenCalledWith(expect.objectContaining({
      'payload.unnamed': { $in: ['own', 'talking-to', 'adjacent', 'listener'] },
    }));
  });

  test('a turn that fails again after it was passed on asks nobody else', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    mockEvent.exists.mockResolvedValue({ _id: 'the-host-row' });
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: false })).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockEvent.exists).toHaveBeenCalledWith({
      podId: 'pod-1',
      'payload.messageId': '901',
      $or: [{ 'payload.handoffFrom': 'nova:default' }, { 'payload.claimHandoff.from': 'nova:default' }],
    });
  });
});

// A message that arrives during a turn, or after a post, is delivered with "if
// your reply covers this, return NO_REPLY". That silence is an answer.
describe('an agent whose earlier post already covers the message', () => {
  beforeEach(() => { rowsPostedSince.mockResolvedValue(new Set(['event-nova'])); });

  test('a hosted agent stays silent: nobody is asked to answer it twice', async () => {
    const createdAt = new Date('2026-12-28T11:59:00Z');
    mockEvent.findOne.mockReturnValue(lean(row('nova', {}, { createdAt })));
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(enqueue).not.toHaveBeenCalled();
    expect(rowsPostedSince).toHaveBeenCalledWith('nova', 'default', [{
      _id: 'event-nova', podId: 'pod-1', since: createdAt, payload: expect.objectContaining({ messageId: '901' }),
    }], { answersOnly: true });
    // Its claim is still let go.
    expect(MessageClaimService.release).toHaveBeenCalledTimes(1);
  });

  test('so does one on a computer', async () => {
    mockEvent.findOne.mockReturnValue(lean(row('nova', { wakeOnMessage: true }, { type: 'message.posted' })));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    const result = await release({ messageId: '901', agentName: 'nova', outcome: 'declined' });
    expect(result).toMatchObject({ released: true, handoff: { queued: false, reason: 'already_answered' } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('a turn that failed is passed on all the same: the earlier post says nothing about it', async () => {
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('a lookup that fails counts as no answer', async () => {
    rowsPostedSince.mockRejectedValue(new Error('db down'));
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });
});

// An agent that polls for its events and never claims them tells us it won't
// answer only by how it acknowledges the event.
describe('an agent that acknowledged the message without answering', () => {
  const taken = (extra = {}) => row('nova', { wakeOnMessage: true }, { type: 'message.posted', ...extra });
  beforeEach(() => { mockEvent.findOne.mockReturnValue(lean(taken())); });

  test('Scout is asked, with the reason', async () => {
    expect(await passDeclinedOn(taken(), 'silent')).toBe(true);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ agentName: 'scout', payload: { handoffReason: 'silent' } });
    expect(MessageClaimService.release).not.toHaveBeenCalled();
  });

  test.each([
    ['another agent', { claimed: true, claimedBy: 'seat-b', instanceId: 'default' }],
    ['another turn of its own', { claimed: true, claimedBy: 'nova', instanceId: 'default' }],
  ])('%s holds the message: nobody else is asked', async (_who, holder) => {
    MessageClaimService.holder.mockResolvedValue(holder);
    await passDeclinedOn(taken(), 'silent');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test.each(['silent', 'failed'])('it had already answered (%s): nobody else is asked', async (reason) => {
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    await passDeclinedOn(taken(), reason);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // F550: a reaction is the whole answer to "thanks", and closes the wake.
  test('it reacted to the message and said nothing more: nobody else is asked', async () => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passDeclinedOn(taken(), 'silent')).toBe(false);
    expect(mockReactedBy).toHaveBeenCalledWith('901', NOVA_BOT);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // It had an answer, so the reaction wasn't the whole of it.
  test('it reacted, and its reply was held: Scout is asked', async () => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passDeclinedOn(taken({ delivery: { outcome: 'skipped', reason: 'unseen_messages' } }), 'silent')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('it reacted, and its reply was a bare NO_REPLY: nobody else is asked', async () => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passDeclinedOn(taken({ delivery: { outcome: 'skipped', reason: 'silent_or_empty' } }), 'silent')).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('it reacted, and its turn failed: Scout is asked', async () => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passDeclinedOn(taken(), 'failed')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('its reactions can\'t be read: Scout is asked', async () => {
    mockReactedBy.mockRejectedValue(new Error('db down'));
    expect(await passDeclinedOn(taken(), 'silent')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('its declined claim passed the message on before this: nobody is asked twice', async () => {
    mockEvent.exists.mockResolvedValue({ _id: 'the-next-listener' });
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await passDeclinedOn(taken(), 'silent');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('no Scout to ask', () => {
  beforeEach(() => { scoutInPod = false; });

  test('the next listener is asked, with the whole message in place of its digest preview', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true })).toBe(true);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ agentName: 'seat-b', type: 'message.posted', payload: { claimHandoff: { attempt: 1 } } });
    expect(asked()[0].payload.content).toContain('The last line matters.');
    expect(asked()[0].payload.content).toContain('[Wake-on-message:');
    expect(asked()[0]).not.toHaveProperty('deliveryMode');
  });

  test.each(['gone-dark', 'never-connected'])('a listener that is %s is passed over', async (state) => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b'), digest('seat-c')]));
    agentReach.mockImplementation(async ({ agentName }) => ({ state: agentName === 'seat-b' ? state : 'listening' }));
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
  });

  test('a hosted listener is passed over: it takes no ambient wake', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b'), digest('seat-c')]));
    AgentInstallation.findOne.mockImplementation(({ agentName }) => lean(agentName === 'seat-b'
      ? { config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } } } : { _id: 'install-c' }));
    await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: true });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
  });

  test('with nobody left it says so, so the agent\'s own line stands', async () => {
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// It was nobody's in particular, so there is nobody for Scout to stand in for.
describe('a listener that was picked for a message that is nobody\'s', () => {
  const picked = (agentName, extra = {}) => row(agentName, { unnamed: 'listener', wakeOnMessage: true }, { type: 'message.posted', ...extra });

  test.each([['declined'], ['refused']])('%s: the next listener has it as an ordinary wake', async (outcome) => {
    mockEvent.findOne.mockReturnValue(lean(picked('nova')));
    mockEvent.find.mockReturnValue(lean([picked('nova'), digest('seat-b'), digest('seat-c')]));
    const result = await release({ messageId: '901', agentName: 'nova', outcome });
    expect(result).toMatchObject({ handoff: { queued: true, agentName: 'seat-b' } });
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ type: 'message.posted', payload: { claimHandoff: { attempt: 1 } } });
    expect(asked()[0].payload.content).toContain('[Wake-on-message:');
    // Nobody else has the message now, so this one is watched too.
    expect(asked()[0].payload).toMatchObject({
      unnamed: 'listener', claimHandoff: { from: 'nova:default', asked: ['nova:default'] },
    });
    expect(asked()[0].payload).not.toHaveProperty('handoffReason');
  });

  test('Scout staying quiet goes to the next listener too', async () => {
    mockEvent.findOne.mockReturnValue(lean({ ...picked('scout'), instanceId: 'u-1' }));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await passUnnamedOn({ ...nova, agentName: 'scout', instanceId: 'u-1', reason: 'silent', claimHeld: false });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-b']);
  });

  test('never picked up: the next listener has it after a minute', async () => {
    mockEvent.find.mockReturnValueOnce(lean([picked('nova')])).mockReturnValueOnce(lean([digest('seat-b')]));
    expect(await passOnUnheard(new Date('2026-12-28T12:00:00Z'))).toEqual({ due: 1, passedOn: 1 });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-b']);
  });

  // The second one's copy: Scout failed, so seat-b was asked.
  const passedTo = (agentName, ...before) => picked(agentName, {
    _id: `event-${agentName}-asked`,
    payload: { ...picked(agentName).payload, claimHandoff: { attempt: before.length, from: before[before.length - 1], asked: before } },
  });

  test('the second one never picks it up: the third has it, and neither is asked again', async () => {
    mockEvent.find.mockReturnValueOnce(lean([passedTo('seat-b', 'scout:u-1')]))
      .mockReturnValueOnce(lean([{ ...picked('scout'), instanceId: 'u-1' }, digest('seat-b'), digest('seat-c')]));
    expect(await passOnUnheard(new Date('2026-12-28T12:00:00Z'))).toEqual({ due: 1, passedOn: 1 });
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({
      agentName: 'seat-c',
      payload: { unnamed: 'listener', claimHandoff: { attempt: 2, from: 'seat-b:default', asked: ['scout:u-1', 'seat-b:default'] } },
    });
  });

  test.each([
    ['says so without claiming it', () => passDeclinedOn(passedTo('seat-b', 'nova:default'), 'silent')],
    ['declines its claim', () => release({ messageId: '901', agentName: 'seat-b', outcome: 'declined' })],
  ])('the second one %s: the third has it, though the first never claimed either', async (_how, end) => {
    mockEvent.findOne.mockReturnValue(lean(passedTo('seat-b', 'nova:default')));
    mockEvent.find.mockReturnValue(lean([picked('nova'), digest('seat-b'), digest('seat-c')]));
    MessageClaimService.release.mockResolvedValue({ released: true, podId: 'pod-1', declinedBy: ['seat-b:default'] });
    await end();
    expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
  });

  test('a listener asked now keeps one copy of the message, not its digest too', async () => {
    mockEvent.findOne.mockReturnValue(lean(picked('nova')));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    mockEvent.updateOne.mockRejectedValueOnce(new Error('db down'));
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: false })).toBe(true);
    expect(mockEvent.updateOne).toHaveBeenCalledWith(
      { _id: 'event-seat-b', status: 'pending', deliveryMode: 'digest' },
      { $set: { status: 'acked', deliveredAt: expect.any(Date) } },
    );
  });

  test('with no listener left, nobody is asked, Scout included', async () => {
    mockEvent.findOne.mockReturnValue(lean(picked('nova')));
    expect(await passUnnamedOn({ ...nova, reason: 'silent', claimHeld: false })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('an agent on a computer that heard it first', () => {
  test.each([['declined', 'silent'], ['refused', 'failed']])('released as %s: Scout is asked before any other listener', async (outcome, reason) => {
    mockEvent.findOne.mockReturnValue(lean(row('nova', { wakeOnMessage: true }, { type: 'message.posted' })));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    const result = await release({ messageId: '901', agentName: 'nova', outcome });
    expect(result).toMatchObject({ handoff: { queued: true, agentName: 'scout' } });
    expect(asked()).toHaveLength(1);
    expect(asked()[0].payload.handoffReason).toBe(reason);
  });

  test('Scout staying quiet itself goes to the next listener, never back to Scout', async () => {
    mockEvent.findOne.mockReturnValue(lean({
      ...row('scout', { unnamed: 'talking-to', wakeOnMessage: true }, { type: 'message.posted' }), instanceId: 'u-1',
    }));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    MessageClaimService.release.mockResolvedValue({ released: true, podId: 'pod-1', declinedBy: ['scout:u-1'] });
    await release({ messageId: '901', agentName: 'scout', instanceId: 'u-1', outcome: 'declined' });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-b']);
  });
});

describe('an agent on a computer that never picked it up', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const waiting = () => row('nova', { wakeOnMessage: true }, { type: 'message.posted' });

  test('after a minute the message becomes its digest and Scout is asked', async () => {
    mockEvent.find.mockReturnValueOnce(lean([waiting()]));
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });

    expect(mockEvent.find.mock.calls[0][0]).toMatchObject({
      type: 'message.posted',
      status: 'pending',
      deliveryMode: 'wake',
      createdAt: { $lte: new Date('2026-12-28T11:59:00Z'), $gte: new Date('2026-12-28T11:30:00Z') },
    });
    const [filter, update] = mockEvent.updateOne.mock.calls[0];
    expect(filter).toMatchObject({ _id: 'event-nova', status: 'pending', deliveryMode: 'wake' });
    expect(update.$set.deliveryMode).toBe('digest');
    expect(update.$set['payload.content']).toHaveLength(500);
    expect(asked()).toHaveLength(1);
    expect(asked()[0].payload.content).toContain('Nova heard it first and hasn\'t got to it yet');
  });

  test('picked up in the meantime: nobody else is asked', async () => {
    mockEvent.find.mockReturnValueOnce(lean([waiting()]));
    mockEvent.updateOne.mockResolvedValue({ modifiedCount: 0 });
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('nobody else to ask: its wake is put back as it was', async () => {
    scoutInPod = false;
    const event = waiting();
    mockEvent.find.mockReturnValueOnce(lean([event])).mockReturnValue(lean([]));
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).toHaveBeenLastCalledWith(
      { _id: 'event-nova', status: 'pending', deliveryMode: 'digest' },
      { $set: { deliveryMode: 'wake', 'payload.content': event.payload.content, 'payload.unnamed': 'own' } },
    );
  });
});

describe('an agent on a computer that took the message and went quiet', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const requeued = () => row('nova', { wakeOnMessage: true }, { type: 'message.posted', attempts: 1 });
  const acked = (delivery = { outcome: 'acknowledged' }) => row('nova', { wakeOnMessage: true }, {
    type: 'message.posted', status: 'acked', attempts: 1, delivery,
  });
  const sweep = (pending, done) => mockEvent.find
    .mockReturnValueOnce(lean(pending)).mockReturnValueOnce(lean(done)).mockReturnValue(lean([]));

  test('its computer died mid-turn: once the message is waiting again, Scout is asked', async () => {
    sweep([requeued()], []);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ agentName: 'scout', payload: { handoffReason: 'not-picked-up' } });
  });

  test('that turn still holds the message: it is left alone', async () => {
    MessageClaimService.holder.mockResolvedValue({ claimed: true, claimedBy: 'nova', instanceId: 'default' });
    sweep([requeued()], []);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('that turn had answered: it is left alone', async () => {
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    sweep([requeued()], []);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('it said "received" and nothing after that for five minutes: Scout is asked', async () => {
    mockEvent.findOne.mockReturnValue(lean(acked()));
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
    expect(asked()[0].payload.handoffReason).toBe('silent');

    expect(mockEvent.find.mock.calls[1][0]).toMatchObject({
      // A hosted agent hears it as a mention, and only a turn of its that left
      // the message with nobody says `false`.
      $or: [
        { type: 'message.posted', 'payload.silenceChecked': { $ne: true } },
        { type: 'chat.mention', 'payload.silenceChecked': false },
      ],
      status: 'acked',
      deliveryMode: 'wake',
      createdAt: { $gte: new Date('2026-12-28T11:00:00Z') },
      deliveredAt: { $lte: new Date('2026-12-28T11:55:00Z') },
      'delivery.outcome': { $ne: 'posted' },
      'delivery.reason': { $ne: 'claim-held' },
      'payload.unnamed': { $in: ['own', 'talking-to', 'adjacent', 'listener'] },
    });
    // Looked at once, by one replica.
    expect(mockEvent.updateOne).toHaveBeenCalledWith(
      { _id: 'event-nova', 'payload.silenceChecked': { $ne: true } },
      { $set: { 'payload.silenceChecked': true } },
    );
  });

  test('a hosted agent said nothing, and nobody could be asked then: Scout is asked now', async () => {
    const quiet = acked({ outcome: 'acknowledged', reason: 'native-runtime-completed' });
    const row = { ...quiet, type: 'chat.mention', payload: { ...quiet.payload, silenceChecked: false } };
    mockEvent.findOne.mockReturnValue(lean(row));
    sweep([], [row]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
    expect(asked()[0].payload).not.toHaveProperty('silenceChecked');
  });

  test('Scout\'s own event could not be saved the first time: Scout is still asked the second time', async () => {
    const quiet = acked({ outcome: 'acknowledged', reason: 'native-runtime-completed' });
    const row = { ...quiet, type: 'chat.mention', payload: { ...quiet.payload, silenceChecked: false } };
    mockEvent.findOne.mockReturnValue(lean(row));
    enqueue.mockRejectedValue(new Error('db down'));
    sweep([], [row]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    enqueue.mockReset();
    enqueue.mockResolvedValue({});
    sweep([], [row]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('it answered after saying "received": nobody else is asked, and it isn\'t looked at again', async () => {
    mockEvent.findOne.mockReturnValue(lean(acked()));
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Only "received" was said. An "I'll look" reaction promises an answer; it isn't one.
  test('it reacted, and never came back: Scout is asked', async () => {
    mockEvent.findOne.mockReturnValue(lean(acked()));
    mockReactedBy.mockResolvedValue(true);
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
  });

  // The server can stop between the acknowledgement and the hand-over.
  test.each([['no_action', 'silent'], ['skipped', 'silent'], ['error', 'failed']])(
    'it said %s and nobody was asked then: Scout is asked now',
    async (outcome, reason) => {
      sweep([], [acked({ outcome })]);
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
      expect(asked()[0]).toMatchObject({ agentName: 'scout', payload: { handoffReason: reason } });
    },
  );

  test('it reacted, and said it had nothing to add: nobody is asked five minutes later either', async () => {
    mockReactedBy.mockResolvedValue(true);
    sweep([], [acked({ outcome: 'no_action' })]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('it is still working on it: looked at again next time', async () => {
    MessageClaimService.holder.mockResolvedValue({ claimed: true, claimedBy: 'nova', instanceId: 'default' });
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('another replica has it: nobody is asked twice', async () => {
    mockEvent.updateOne.mockResolvedValue({ modifiedCount: 0 });
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// Every other message a listener is handed after a declined claim: a reply, a
// mention, a task's owner. In the channel only one agent had it.
describe('an agent that was addressed and declined', () => {
  const decline = () => release({ messageId: '901', agentName: 'nova', outcome: 'declined' });
  beforeEach(() => { mockEvent.findOne.mockReturnValue(lean(null)); });
  afterEach(() => { delete process.env.UNNAMED_OWN_AGENT_FIRST; });

  test('the listener asked next is watched', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await decline();
    expect(asked()[0]).toMatchObject({ agentName: 'seat-b', payload: { unnamed: 'listener', claimHandoff: { from: 'nova:default' } } });
  });

  test.each([
    ['in a thread, where its other listeners woke too', () => ({ threadRootId: '88' }), () => {}],
    ['with the switch off', () => ({}), () => { process.env.UNNAMED_OWN_AGENT_FIRST = '0'; }],
  ])('%s, the re-offer is as it was', async (_when, extra, setUp) => {
    setUp();
    const source = digest('seat-b');
    mockEvent.find.mockReturnValue(lean([{ ...source, payload: { ...source.payload, ...extra() } }]));
    await decline();
    expect(asked()[0].payload.claimHandoff).toEqual({ attempt: 1 });
    expect(asked()[0].payload).not.toHaveProperty('unnamed');
  });
});
