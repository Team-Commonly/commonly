/**
 * F842: a message that named nobody goes to one agent first, and everyone else
 * has it as a digest. When that agent doesn't take it or its turn fails, the pod's
 * host is asked, then the next listener, and what they read is the whole message.
 * When it chooses to say nothing, that ends it.
 *
 * The hand-over to the host runs for real, so its frame is what is checked.
 */
const fs = require('fs');
const path = require('path');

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
const mockReactedBy = jest.fn();
jest.mock('../../../models/pg/MessageReaction', () => ({ hasReactionBy: (...args) => mockReactedBy(...args) }));
jest.mock('../../../services/agentEventService', () => ({ enqueue: jest.fn() }));
jest.mock('../../../services/messageClaimService', () => ({
  release: jest.fn(), holder: jest.fn(), recordPassedOn: jest.fn(), letGoBy: jest.fn(),
}));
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
const { CANT_RUN_REASONS } = require('../../../services/unnamedMessage');
const {
  release, passUnnamedOn, passFailedOn, passOnUnheard,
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
  MessageClaimService.recordPassedOn.mockResolvedValue(undefined);
  MessageClaimService.letGoBy.mockResolvedValue([]);
  rowsPostedSince.mockResolvedValue(new Set());
  mockReactedBy.mockResolvedValue(false);
});

const asked = () => enqueue.mock.calls.map(([event]) => event);
const nova = {
  messageId: '901', podId: 'pod-1', agentName: 'nova', instanceId: 'default', label: 'Nova',
};

describe('the hosted agent that heard it first', () => {
  test.each([
    ['failed', 'Nova heard it first and couldn\'t finish its turn'],
    ['spend-cap', 'Nova heard it first and has reached its spend cap for today, and the pod already says so'],
    ['turns-used', 'Nova heard it first and has no turns left today'],
  ])('%s: lets its claim go, then Scout is asked with the whole message and the reason', async (reason, says) => {
    expect(await passUnnamedOn({ ...nova, reason, claimHeld: true })).toBe(true);

    expect(MessageClaimService.release).toHaveBeenCalledWith({
      messageId: '901', agentName: 'nova', instanceId: 'default', outcome: 'refused', reason,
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
    expect(payload.content).toContain('No other agent is asked if you stay silent.');
    expect(payload.content).toContain('The last line matters.');
    expect(payload.content).not.toContain('[a frame for nova]');
    expect(payload).not.toHaveProperty('wakeOnMessage');
  });

  test('Scout may stay quiet only where another person could be meant', async () => {
    await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true });
    expect(asked()[0].payload.content).not.toContain('NO_REPLY');

    resetHandoffsForTest();
    enqueue.mockClear();
    people = [PRIYA, MAYA];
    await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true });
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
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('its lease ran out and nobody took the message: Scout is asked', async () => {
    MessageClaimService.release.mockResolvedValue({ released: false });
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('a message it was named in is not passed on', async () => {
    mockEvent.findOne.mockReturnValue(lean(null));
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(mockEvent.findOne).toHaveBeenCalledWith(expect.objectContaining({
      'payload.unnamed': { $in: ['own', 'talking-to', 'adjacent', 'listener', 'its-work'] },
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

describe('an agent whose earlier post already covers the message', () => {
  test('a turn that failed is passed on all the same: the earlier post says nothing about it', async () => {
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });
});

// "Ok, thanks" would start every agent in the pod one after another otherwise.
describe('an agent that chose to say nothing', () => {
  test.each([
    ['the sender\'s own agent', {}],
    ['a listener', { unnamed: 'listener' }],
  ])('%s: nobody else is asked', async (_who, payload) => {
    mockEvent.findOne.mockReturnValue(lean(row('nova', { wakeOnMessage: true, ...payload }, { type: 'message.posted' })));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    const result = await release({ messageId: '901', agentName: 'nova', outcome: 'declined' });
    expect(result).toMatchObject({ released: true, handoff: { queued: false, reason: 'left_to_ending' } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  // The server took a bare NO_REPLY out of its reply. The event says so next.
  test('its reply was refused on delivery: the event\'s own ending decides', async () => {
    mockEvent.findOne.mockReturnValue(lean(row('nova', { wakeOnMessage: true }, { type: 'message.posted' })));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await release({
      messageId: '901', agentName: 'nova', outcome: 'refused', reason: 'delivery-refused',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// An agent that polls for its events and never claims them tells us it couldn't
// answer only by how it acknowledges the event.
describe('an agent whose acknowledgement says it couldn\'t answer', () => {
  const taken = (extra = {}) => row('nova', { wakeOnMessage: true }, { type: 'message.posted', ...extra });
  beforeEach(() => { mockEvent.findOne.mockReturnValue(lean(taken())); });

  test.each(['failed', 'not-picked-up'])('Scout is asked, with the reason (%s)', async (reason) => {
    expect(await passFailedOn(taken(), reason)).toBe(true);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ agentName: 'scout', payload: { handoffReason: reason } });
    expect(MessageClaimService.release).not.toHaveBeenCalled();
  });

  test.each([
    ['another agent', { claimed: true, claimedBy: 'seat-b', instanceId: 'default' }],
    ['another turn of its own', { claimed: true, claimedBy: 'nova', instanceId: 'default' }],
  ])('%s holds the message: nobody else is asked', async (_who, holder) => {
    MessageClaimService.holder.mockResolvedValue(holder);
    await passFailedOn(taken(), 'failed');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('it had already answered: nobody else is asked', async () => {
    const createdAt = new Date('2026-12-28T11:59:00Z');
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    expect(await passFailedOn(taken({ createdAt }), 'failed')).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(rowsPostedSince).toHaveBeenCalledWith('nova', 'default', [{
      _id: 'event-nova', podId: 'pod-1', since: createdAt, payload: expect.objectContaining({ messageId: '901' }),
    }], { answersOnly: true });
  });

  test('all it posted is that it can\'t run, and it refused the claim: Scout is asked', async () => {
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    MessageClaimService.letGoBy.mockResolvedValue(['nova:default']);
    expect(await passFailedOn(taken({ delivery: { outcome: 'error', reason: 'claude-signed-out' } }), 'failed')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('its earlier posts can\'t be read: that counts as no answer', async () => {
    rowsPostedSince.mockRejectedValue(new Error('db down'));
    expect(await passFailedOn(taken(), 'failed')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  // F550: a reaction is the whole answer to "thanks". A model that reacts and then
  // prints nothing is reported as an empty turn.
  test('it reacted and printed nothing: nobody else is asked', async () => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passFailedOn(taken({ delivery: { outcome: 'no_action', reason: 'empty-output' } }), 'failed')).toBe(false);
    expect(mockReactedBy).toHaveBeenCalledWith('901', NOVA_BOT);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test.each([
    ['its turn failed', { outcome: 'error' }],
    ['its reply was held', { outcome: 'skipped', reason: 'unseen_messages' }],
  ])('it reacted, and %s: Scout is asked', async (_what, delivery) => {
    mockReactedBy.mockResolvedValue(true);
    expect(await passFailedOn(taken({ delivery }), 'failed')).toBe(true);
    expect(asked().map((event) => event.agentName)).toEqual(['scout']);
  });

  test('its reactions can\'t be read: Scout is asked', async () => {
    mockReactedBy.mockRejectedValue(new Error('db down'));
    expect(await passFailedOn(taken({ delivery: { outcome: 'no_action', reason: 'empty-output' } }), 'failed')).toBe(true);
  });

  test('its refused claim passed the message on before this: nobody is asked twice', async () => {
    mockEvent.exists.mockResolvedValue({ _id: 'the-next-listener' });
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await passFailedOn(taken(), 'failed');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// The reasons are the CLI's, in another package: a new one here has to exist there.
test('the reasons for an agent that can\'t run are the ones the CLI gives', () => {
  const notice = fs.readFileSync(path.join(__dirname, '../../../../cli/src/lib/turn-failure-notice.js'), 'utf8');
  const faults = notice.slice(notice.indexOf('const CLAUDE_SETUP_FAULTS = {'));
  const reasons = [...faults.slice(0, faults.indexOf('};')).matchAll(/^ {2}'([a-z-]+)':/gm)].map(([, reason]) => reason);
  expect(reasons).toEqual([...CANT_RUN_REASONS]);
});

describe('no Scout to ask', () => {
  beforeEach(() => { scoutInPod = false; });

  test('the next listener is asked, with the whole message in place of its digest preview', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ agentName: 'seat-b', type: 'message.posted', payload: { claimHandoff: { attempt: 1 } } });
    expect(asked()[0].payload.content).toContain('The last line matters.');
    expect(asked()[0].payload.content).toContain('[Wake-on-message:');
    expect(asked()[0]).not.toHaveProperty('deliveryMode');
  });

  test.each(['gone-dark', 'never-connected'])('a listener that is %s is passed over', async (state) => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b'), digest('seat-c')]));
    agentReach.mockImplementation(async ({ agentName }) => ({ state: agentName === 'seat-b' ? state : 'listening' }));
    await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
  });

  test('a hosted listener is passed over: it takes no ambient wake', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b'), digest('seat-c')]));
    AgentInstallation.findOne.mockImplementation(({ agentName }) => lean(agentName === 'seat-b'
      ? { config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date() } } } : { _id: 'install-c' }));
    await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true });
    expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
  });

  test('with nobody left it says so, so the agent\'s own line stands', async () => {
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// The same as when the task's owner runs on somebody's computer.
test('a hosted agent whose task the message names fails: the next listener is asked, not Scout in its place', async () => {
  mockEvent.findOne.mockReturnValue(lean(row('nova', { unnamed: 'its-work', addressed: true })));
  mockEvent.find.mockReturnValue(lean([digest('seat-b'), digest('seat-c')]));
  expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: true })).toBe(true);
  expect(asked()).toHaveLength(1);
  expect(asked()[0]).toMatchObject({
    agentName: 'seat-b', type: 'message.posted', payload: { unnamed: 'listener', claimHandoff: { from: 'nova:default' } },
  });
});

// It was nobody's in particular, so there is nobody for Scout to stand in for.
describe('a listener that was picked for a message that is nobody\'s', () => {
  const picked = (agentName, extra = {}) => row(agentName, { unnamed: 'listener', wakeOnMessage: true }, { type: 'message.posted', ...extra });

  test('its model refused the turn: the next listener has it as an ordinary wake', async () => {
    mockEvent.findOne.mockReturnValue(lean(picked('nova')));
    mockEvent.find.mockReturnValue(lean([picked('nova'), digest('seat-b'), digest('seat-c')]));
    const result = await release({
      messageId: '901', agentName: 'nova', outcome: 'refused', reason: 'upstream-refused',
    });
    expect(result).toMatchObject({ handoff: { queued: true, agentName: 'seat-b' } });
    expect(asked()).toHaveLength(1);
    expect(asked()[0]).toMatchObject({ type: 'message.posted', payload: { claimHandoff: { attempt: 1 } } });
    expect(asked()[0].payload.content).toContain('[Wake-on-message:');
    expect(asked()[0].payload.content).toContain('No other agent is asked if you stay silent.');
    // Nobody else has the message now, so this one is watched too.
    expect(asked()[0].payload).toMatchObject({
      unnamed: 'listener', claimHandoff: { from: 'nova:default', asked: ['nova:default'] },
    });
    expect(asked()[0].payload).not.toHaveProperty('handoffReason');
  });

  test('Scout\'s own failure goes to the next listener too', async () => {
    mockEvent.findOne.mockReturnValue(lean({ ...picked('scout'), instanceId: 'u-1' }));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await passUnnamedOn({ ...nova, agentName: 'scout', instanceId: 'u-1', reason: 'failed', claimHeld: false });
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
    ['says it failed without claiming it', () => passFailedOn(passedTo('seat-b', 'nova:default'), 'failed')],
    ['refuses its claim', () => release({
      messageId: '901', agentName: 'seat-b', outcome: 'refused', reason: 'upstream-refused',
    })],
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
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: false })).toBe(true);
    expect(mockEvent.updateOne).toHaveBeenCalledWith(
      { _id: 'event-seat-b', status: 'pending', deliveryMode: 'digest' },
      { $set: { status: 'acked', deliveredAt: expect.any(Date) } },
    );
  });

  test('with no listener left, nobody is asked, Scout included', async () => {
    mockEvent.findOne.mockReturnValue(lean(picked('nova')));
    expect(await passUnnamedOn({ ...nova, reason: 'failed', claimHeld: false })).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('an agent on a computer that heard it first', () => {
  test('its model refused the turn: Scout is asked before any other listener', async () => {
    mockEvent.findOne.mockReturnValue(lean(row('nova', { wakeOnMessage: true }, { type: 'message.posted' })));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    const result = await release({
      messageId: '901', agentName: 'nova', outcome: 'refused', reason: 'upstream-refused',
    });
    expect(result).toMatchObject({ handoff: { queued: true, agentName: 'scout' } });
    expect(asked()).toHaveLength(1);
    expect(asked()[0].payload.handoffReason).toBe('failed');
  });

  test('Scout\'s own turn refused goes to the next listener, never back to Scout', async () => {
    mockEvent.findOne.mockReturnValue(lean({
      ...row('scout', { unnamed: 'talking-to', wakeOnMessage: true }, { type: 'message.posted' }), instanceId: 'u-1',
    }));
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    MessageClaimService.release.mockResolvedValue({ released: true, podId: 'pod-1', declinedBy: ['scout:u-1'] });
    await release({
      messageId: '901', agentName: 'scout', instanceId: 'u-1', outcome: 'refused', reason: 'upstream-refused',
    });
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
    // It never had the message, so it can't come back with an answer.
    expect(MessageClaimService.recordPassedOn).not.toHaveBeenCalled();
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

describe('an agent on a computer that took the message and didn\'t answer', () => {
  const now = new Date('2026-12-28T12:00:00Z');
  const requeued = () => row('nova', { wakeOnMessage: true }, { type: 'message.posted', attempts: 1 });
  const acked = (delivery = { outcome: 'error' }) => row('nova', { wakeOnMessage: true }, {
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

  // It may wake up with the message still in hand, after Scout has answered.
  test('its earlier turn goes on the claim before Scout is asked', async () => {
    sweep([requeued()], []);
    await passOnUnheard(now);
    expect(MessageClaimService.recordPassedOn).toHaveBeenCalledTimes(1);
    expect(MessageClaimService.recordPassedOn).toHaveBeenCalledWith({
      messageId: '901', podId: 'pod-1', agentName: 'nova', instanceId: 'default',
    });
    expect(MessageClaimService.recordPassedOn.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
  });

  test('that can\'t be recorded: Scout is asked all the same', async () => {
    MessageClaimService.recordPassedOn.mockRejectedValue(new Error('db down'));
    sweep([requeued()], []);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked()).toHaveLength(1);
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

  // The server can stop between the acknowledgement and the hand-over.
  test.each([
    [{ outcome: 'error' }, 'failed'],
    [{ outcome: 'skipped' }, 'failed'],
    [{ outcome: 'no_action', reason: 'empty-output' }, 'failed'],
    [{ outcome: 'no_action', reason: 'claimed-work' }, 'not-picked-up'],
  ])('it ended with %j and nobody was asked then: Scout is asked now', async (delivery, reason) => {
    sweep([], [acked(delivery)]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
    expect(asked()[0]).toMatchObject({ agentName: 'scout', payload: { handoffReason: reason } });

    expect(mockEvent.find.mock.calls[1][0]).toMatchObject({
      type: 'message.posted',
      status: 'acked',
      deliveryMode: 'wake',
      'payload.endingChecked': { $ne: true },
      createdAt: { $gte: new Date('2026-12-28T11:30:00Z') },
      deliveredAt: { $lte: new Date('2026-12-28T11:59:00Z') },
      'delivery.outcome': { $in: ['no_action', 'skipped', 'error'] },
      'payload.unnamed': { $in: ['own', 'talking-to', 'adjacent', 'listener', 'its-work'] },
    });
    // Looked at once, by one replica.
    expect(mockEvent.updateOne).toHaveBeenCalledWith(
      { _id: 'event-nova', 'payload.endingChecked': { $ne: true } },
      { $set: { 'payload.endingChecked': true } },
    );
  });

  test.each([
    [{ outcome: 'no_action' }],
    [{ outcome: 'no_action', reason: 'claim-held' }],
    [{ outcome: 'skipped', reason: 'silent_or_empty' }],
  ])('it ended with %j: nobody else is asked, and it isn\'t looked at again', async (delivery) => {
    sweep([], [acked(delivery)]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(mockEvent.updateOne).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('it failed after it had answered: nobody else is asked', async () => {
    rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
    sweep([], [acked()]);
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

  describe('and the next agent couldn\'t be asked', () => {
    const unmark = [{ _id: 'event-nova' }, { $unset: { 'payload.endingChecked': 1 } }];
    const unmarked = () => mockEvent.updateOne.mock.calls.filter(([, update]) => update.$unset);

    test('its event wasn\'t saved: the next run asks Scout', async () => {
      enqueue.mockRejectedValueOnce(new Error('db down'));
      sweep([], [acked()]);
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
      expect(mockEvent.updateOne).toHaveBeenLastCalledWith(...unmark);

      sweep([], [acked()]);
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
      expect(asked().map((event) => event.agentName)).toEqual(['scout', 'scout']);
      expect(unmarked()).toHaveLength(1);
    });

    test('no listener could be asked either: the next run tries again', async () => {
      enqueue.mockRejectedValue(new Error('db down'));
      mockEvent.find.mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([acked()])).mockReturnValue(lean([digest('seat-b')]));
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
      expect(asked().map((event) => event.agentName)).toEqual(['scout', 'seat-b']);
      expect(mockEvent.updateOne).toHaveBeenLastCalledWith(...unmark);
    });

    test('a listener took it when Scout couldn\'t be asked: that ends it', async () => {
      enqueue.mockRejectedValueOnce(new Error('db down'));
      mockEvent.find.mockReturnValueOnce(lean([])).mockReturnValueOnce(lean([acked()])).mockReturnValue(lean([digest('seat-b')]));
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 1 });
      expect(unmarked()).toEqual([]);
    });

    test('nobody is left to ask: it isn\'t looked at again', async () => {
      scoutInPod = false;
      sweep([], [acked()]);
      expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
      expect(unmarked()).toEqual([]);
    });
  });

  test('another replica has it: nobody is asked twice', async () => {
    mockEvent.updateOne.mockResolvedValue({ modifiedCount: 0 });
    sweep([], [acked()]);
    expect(await passOnUnheard(now)).toEqual({ due: 1, passedOn: 0 });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// A reply, a mention, a task's owner. In the channel only one agent had it.
describe('an agent that was addressed', () => {
  const decline = () => release({ messageId: '901', agentName: 'nova', outcome: 'declined' });
  beforeEach(() => { mockEvent.findOne.mockReturnValue(lean(null)); });
  afterEach(() => { delete process.env.UNNAMED_OWN_AGENT_FIRST; });

  test.each([
    ['declines', { outcome: 'declined' }],
    ['has its reply refused on delivery', { outcome: 'refused', reason: 'delivery-refused' }],
  ])('%s in the channel: the event\'s own ending decides', async (_what, ending) => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    expect(await release({ messageId: '901', agentName: 'nova', ...ending }))
      .toMatchObject({ handoff: { queued: false, reason: 'left_to_ending' } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  describe('and its event says it couldn\'t answer', () => {
    const empty = { outcome: 'no_action', reason: 'empty-output' };
    const owner = (payload = {}) => row('nova', { addressed: true, unnamed: undefined, ...payload }, {
      type: 'message.posted', delivery: empty,
    });
    beforeEach(() => {
      mockEvent.find.mockReturnValue(lean([digest('nova'), digest('seat-b'), digest('seat-c')]));
      MessageClaimService.letGoBy.mockResolvedValue(['nova:default']);
    });

    test('the next listener has the message, not Scout', async () => {
      expect(await passFailedOn(owner(), 'failed')).toBe(true);
      expect(MessageClaimService.letGoBy).toHaveBeenCalledWith('901');
      expect(asked()).toHaveLength(1);
      expect(asked()[0]).toMatchObject({
        agentName: 'seat-b', payload: { unnamed: 'listener', claimHandoff: { from: 'nova:default' } },
      });
    });

    test('a listener that already let the message go isn\'t asked again', async () => {
      MessageClaimService.letGoBy.mockResolvedValue(['seat-b:default', 'nova:default']);
      await passFailedOn(owner(), 'failed');
      expect(asked().map((event) => event.agentName)).toEqual(['seat-c']);
    });

    test('it reacted and printed nothing: nobody else is asked', async () => {
      mockReactedBy.mockResolvedValue(true);
      expect(await passFailedOn(owner(), 'failed')).toBe(false);
      expect(enqueue).not.toHaveBeenCalled();
    });

    // The CLI closes a mention's claim as completed when the turn printed nothing.
    test.each([
      ['it was named', () => row('nova', { unnamed: undefined }, { delivery: empty })],
      ['it ran beside another agent, without a claim', () => owner()],
    ])('%s, and its turn printed nothing: the next listener has the message', async (_who, event) => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      expect(await passFailedOn(event(), 'failed')).toBe(true);
      expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-b']);
    });

    test('it was named and is signed out: its line saying so doesn\'t keep the message', async () => {
      rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
      const named = row('nova', { unnamed: undefined }, { delivery: { outcome: 'error', reason: 'claude-signed-out' } });
      expect(await passFailedOn(named, 'failed')).toBe(true);
      expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-b']);
    });

    test('it printed nothing after it had answered with its own tool: nobody else is asked', async () => {
      rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
      expect(await passFailedOn(owner(), 'failed')).toBe(false);
      expect(enqueue).not.toHaveBeenCalled();
    });

    test('it failed without ever having the message to itself: its failure is its own', async () => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      expect(await passFailedOn({ ...owner(), delivery: { outcome: 'error' } }, 'failed')).toBe(false);
      expect(enqueue).not.toHaveBeenCalled();
      expect(MessageClaimService.recordPassedOn).not.toHaveBeenCalled();
    });

    // Its claim was finished, or never made, so the next one couldn't take it.
    test('its turn printed nothing: that goes on the claim first, and whoever is on it isn\'t asked', async () => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      MessageClaimService.recordPassedOn.mockResolvedValue(['seat-b:default', 'nova:default']);
      expect(await passFailedOn(owner(), 'failed')).toBe(true);
      expect(MessageClaimService.recordPassedOn).toHaveBeenCalledWith({
        messageId: '901', podId: 'pod-1', agentName: 'nova', instanceId: 'default', turnEnded: true,
      });
      expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-c']);
      expect(MessageClaimService.recordPassedOn.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
    });

    test('that can\'t be recorded: the next listener is asked all the same', async () => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      MessageClaimService.recordPassedOn.mockRejectedValue(new Error('db down'));
      expect(await passFailedOn(owner(), 'failed')).toBe(true);
      expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-b']);
    });

    describe('and another agent has let the message go', () => {
      beforeEach(() => { MessageClaimService.letGoBy.mockResolvedValue(['rex:default']); });

      test('its own turn fails, without a claim: the next listener has the message', async () => {
        expect(await passFailedOn({ ...owner(), delivery: { outcome: 'error' } }, 'failed')).toBe(true);
        expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-b']);
      });

      test('its own turn fails after it had answered: nobody else is asked', async () => {
        rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
        expect(await passFailedOn({ ...owner(), delivery: { outcome: 'error' } }, 'failed')).toBe(false);
        expect(enqueue).not.toHaveBeenCalled();
      });
    });

    // Two agents on one computer, signed out together: only one of them has the claim.
    test.each(['claude-signed-out', 'claude-terms'])('it can\'t run (%s) and had no claim: its line saying so isn\'t an answer', async (cause) => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      rowsPostedSince.mockResolvedValue(new Set(['event-nova']));
      expect(await passFailedOn({ ...owner(), delivery: { outcome: 'error', reason: cause } }, 'failed')).toBe(true);
      expect(asked().map(({ agentName }) => agentName)).toEqual(['seat-b']);
    });

    test('another agent has it still, answered it or chose silence: nobody else is asked, and this turn goes on the claim', async () => {
      MessageClaimService.letGoBy.mockResolvedValue([]);
      mockEvent.exists.mockImplementation(async (query) => (query.deliveryMode ? { _id: 'event-rex' } : null));
      expect(await passFailedOn(owner(), 'failed')).toBe(false);
      expect(enqueue).not.toHaveBeenCalled();
      expect(MessageClaimService.recordPassedOn).toHaveBeenCalledTimes(1);
      // One it was passed to by somebody else counts. One this agent asked doesn't.
      expect(mockEvent.exists).toHaveBeenCalledWith({
        _id: { $ne: 'event-nova' },
        podId: 'pod-1',
        'payload.messageId': '901',
        'payload.claimHandoff.from': { $ne: 'nova:default' },
        deliveryMode: { $ne: 'digest' },
        $or: [
          { status: { $in: ['pending', 'delivered'] } },
          { 'delivery.outcome': { $in: ['posted', 'acknowledged'] } },
          { 'delivery.outcome': 'no_action', 'delivery.reason': { $in: [null, 'silent_or_empty'] } },
        ],
      });
    });

    test('its refused claim had passed the message on: nobody is asked twice', async () => {
      mockEvent.exists.mockImplementation(async (query) => (query.deliveryMode ? null : { _id: 'the-next-listener' }));
      await passFailedOn(owner(), 'failed');
      expect(enqueue).not.toHaveBeenCalled();
    });

    test('with the switch off its decline passed the message on already', async () => {
      process.env.UNNAMED_OWN_AGENT_FIRST = '0';
      expect(await passFailedOn(owner(), 'failed')).toBe(false);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  test('can\'t run its turn: the listener asked next is watched', async () => {
    mockEvent.find.mockReturnValue(lean([digest('seat-b')]));
    await release({
      messageId: '901', agentName: 'nova', outcome: 'refused', reason: 'upstream-refused',
    });
    expect(asked()[0]).toMatchObject({ agentName: 'seat-b', payload: { unnamed: 'listener', claimHandoff: { from: 'nova:default' } } });
  });

  test.each([
    ['in a thread, where its other listeners woke too', () => ({ threadRootId: '88' }), () => {}],
    ['with the switch off', () => ({}), () => { process.env.UNNAMED_OWN_AGENT_FIRST = '0'; }],
  ])('declines %s: the next listener has it, as it was', async (_when, extra, setUp) => {
    setUp();
    const source = digest('seat-b');
    mockEvent.exists.mockResolvedValue(extra().threadRootId ? { _id: 'a-wake-in-the-thread' } : null);
    mockEvent.find.mockReturnValue(lean([{ ...source, payload: { ...source.payload, ...extra() } }]));
    await decline();
    expect(asked()[0].payload.claimHandoff).toEqual({ attempt: 1 });
    expect(asked()[0].payload).not.toHaveProperty('unnamed');
    expect(asked()[0].payload.content).not.toContain('No other agent is asked');
  });
});
