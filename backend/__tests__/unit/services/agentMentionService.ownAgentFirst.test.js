/**
 * F842: a person's message that names nobody goes to one agent first.
 *
 * It used to wake every listening agent, and a hosted agent only read it later,
 * so a person who had added their own agent was answered by Scout. In order: who
 * they are already talking to (Scout included), then their own agent when it
 * can run now, then one of the pod's listeners. Whoever is picked gets the
 * whole message, the rest read it later, and two people's agents never both get it.
 */
jest.mock('../../../services/agentEventService', () => ({
  enqueue: jest.fn(),
  resolveEffectiveInstallation: jest.fn(),
}));
jest.mock('../../../models/AgentRegistry', () => ({
  AgentInstallation: { find: jest.fn(), findOne: jest.fn() },
}));
jest.mock('../../../models/AgentProfile', () => ({ find: jest.fn() }));
jest.mock('../../../models/Pod', () => ({ findById: jest.fn(), find: jest.fn() }));
jest.mock('../../../models/User', () => ({ find: jest.fn(), findById: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../services/chatSummarizerService', () => ({
  constructor: { getLatestPodSummary: jest.fn() },
  summarizePodMessages: jest.fn(),
}));
jest.mock('../../../models/AgentEvent', () => ({ countDocuments: jest.fn() }));
jest.mock('../../../services/cloudRuntimeOwnership', () => ({ cloudRuntimeMayRun: jest.fn() }));
jest.mock('../../../services/welcomeWakeService', () => ({ maybeFireWelcomeWake: jest.fn() }));
jest.mock('../../../models/pg/Message', () => ({
  findById: jest.fn(async () => null),
  findPreviousTopLevel: jest.fn(async () => null),
  recentTopLevelBefore: jest.fn(async () => []),
  findLastMessagePerUserInPod: jest.fn(async () => []),
}));
jest.mock('../../../models/pg/ThreadUserState', () => ({
  followByParticipation: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../services/neverConnectedMentionService', () => ({
  noteNeverConnectedMention: jest.fn().mockResolvedValue(false),
  noteOfflineMention: jest.fn().mockResolvedValue(false),
  isNeverConnectedAgent: jest.fn().mockResolvedValue(false),
  agentReach: jest.fn(),
}));

const AgentMentionService = require('../../../services/agentMentionService');
const messageDeliveryModeService = require('../../../services/messageDeliveryModeService');
const { maybeFireWelcomeWake } = require('../../../services/welcomeWakeService');
const AgentEventService = require('../../../services/agentEventService');
const { AgentInstallation } = require('../../../models/AgentRegistry');
const AgentProfile = require('../../../models/AgentProfile');
const Pod = require('../../../models/Pod');
const User = require('../../../models/User');
const AgentEvent = require('../../../models/AgentEvent');
const PGMessage = require('../../../models/pg/Message');
const { agentReach, isNeverConnectedAgent } = require('../../../services/neverConnectedMentionService');
const { cloudRuntimeMayRun } = require('../../../services/cloudRuntimeOwnership');
const { resetHandoffsForTest } = require('../../../services/askFallbackService');

// The pod id has the real shape, because workCueMarkerFor skips any other. People
// and agents keep readable ids: here those are only compared as strings.
const POD = '6a00000000000000000000a1';
const maya = { _id: 'maya', username: 'maya', isBot: false };
const omar = { _id: 'omar', username: 'omar', isBot: false };
const bot = (agentName, ownerUserId) => ({
  _id: `bot-${agentName}`, username: agentName, isBot: true, botMetadata: { agentName, instanceId: 'default', ownerUserId },
});
const hosted = (agentName, installedBy, hostedConfig = {}) => ({
  agentName,
  instanceId: 'default',
  displayName: agentName,
  status: 'active',
  installedBy,
  config: { runtime: { runtimeType: 'hosted' }, hosted: { engine: 'native', provisionedAt: new Date(), ...hostedConfig } },
});
const onComputer = (agentName, installedBy, wakeOnMessage = { enabled: true, humanOnly: true }) => ({
  agentName,
  instanceId: 'default',
  displayName: agentName,
  status: 'active',
  installedBy,
  config: { runtime: { runtimeType: 'local-cli', host: 'byo' }, wakeOnMessage },
});
const scoutInstall = {
  agentName: 'scout',
  instanceId: 'default',
  displayName: 'Scout',
  status: 'active',
  installedBy: 'maya',
  config: { runtime: { runtimeType: 'native' }, wakeOnMessage: { enabled: true, humanOnly: true } },
};

const chain = (value) => ({
  select: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(value),
});

/** A pod with these installs and people; `reach` overrides one agent's state. */
const room = (installs, { people = [maya], reach = {} } = {}) => {
  const members = [...people, ...installs.map((i) => bot(i.agentName, i.installedBy))];
  AgentInstallation.find.mockImplementation((q) => chain(
    typeof q?.agentName === 'string' ? installs.filter((i) => i.agentName === q.agentName) : installs,
  ));
  AgentInstallation.findOne.mockImplementation((q) => chain(installs.find((i) => i.agentName === q?.agentName) || null));
  AgentProfile.find.mockReturnValue(chain([]));
  const pod = { _id: POD, type: 'chat', members: members.map((m) => m._id) };
  Pod.findById.mockReturnValue(chain(pod));
  Pod.find.mockReturnValue(chain([]));
  const named = (q) => people.filter((m) => !q.$or || q.$or.some(({ username }) => username.test(m.username)));
  User.find.mockImplementation((q) => {
    if (q?.isBot) return chain(members.filter((m) => m.isBot));
    return chain(q?.isBot === false ? named(q) : members);
  });
  User.findById.mockImplementation((id) => chain(members.find((m) => m._id === String(id)) || null));
  User.findOne.mockImplementation((q) => chain(
    members.find((m) => m.botMetadata?.agentName === q?.['botMetadata.agentName']) || null,
  ));
  agentReach.mockImplementation(async ({ agentName }) => {
    const install = installs.find((i) => i.agentName === agentName);
    if (!install) return null;
    const state = reach[agentName] || (install.config.runtime.host === 'byo' ? 'listening' : 'reachable');
    return { agent: bot(agentName), state };
  });
};

/** Top-level messages before this one, oldest first, as [who, text]. */
const earlier = (...lines) => PGMessage.recentTopLevelBefore.mockResolvedValue(
  lines.map(([by, content], i) => ({
    id: i + 1, user_id: by, content, message_type: 'text',
  })).reverse(),
);

const say = (content = 'can you check my deck?', { sender = maya, ...message } = {}) => AgentMentionService.enqueueMentions({
  podId: POD,
  message: {
    _id: '900', content, createdAt: new Date(), ...message,
  },
  userId: sender._id,
  username: sender.username,
});

const sent = () => AgentEventService.enqueue.mock.calls.map(([event]) => event);
const to = (agentName) => sent().filter((event) => event.agentName === agentName);
/** Who got a turn; everyone else only reads it later. */
const heard = () => sent().filter((event) => event.deliveryMode !== 'digest').map((event) => event.agentName).sort();

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.UNNAMED_OWN_AGENT_FIRST;
  PGMessage.recentTopLevelBefore.mockResolvedValue([]);
  PGMessage.findPreviousTopLevel.mockResolvedValue(null);
  PGMessage.findLastMessagePerUserInPod.mockResolvedValue([]);
  AgentEvent.countDocuments.mockResolvedValue(0);
  AgentEventService.enqueue.mockResolvedValue({});
  AgentEventService.resolveEffectiveInstallation.mockResolvedValue(null);
  cloudRuntimeMayRun.mockResolvedValue(true);
  isNeverConnectedAgent.mockResolvedValue(false);
  resetHandoffsForTest();
});

describe('a message that names nobody goes to the sender\'s own agent (F842)', () => {
  it('gives a hosted agent a turn with the whole message, and Scout reads it later', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    const long = `${'a long brief about the launch deck, line after line. '.repeat(20)}The last line matters.`;
    const result = await say(long);

    expect(heard()).toEqual(['kit']);
    const [event] = to('kit');
    // An ambient wake is acked without a turn on the hosted runtime.
    expect(event.type).toBe('chat.mention');
    expect(event.payload).toMatchObject({ unnamed: 'own', senderIsHuman: true });
    expect(event.payload.mentions).toBeUndefined();
    expect(event.payload.content).toContain('The last line matters.');
    expect(event.payload.content).toContain('you are this person\'s own agent in this pod');
    expect(to('scout')).toEqual([expect.objectContaining({ deliveryMode: 'digest' })]);
    // The client shows "nobody was notified" only when nobody heard it.
    expect(result.implicit).toContain('kit');
  });

  // A native agent runs on Commonly's model account, so its turn is refused
  // before it starts when its installer may no longer have one.
  it('passes over an agent whose account may not run it here', async () => {
    room([scoutInstall, { ...hosted('kit', 'maya'), config: { runtime: { runtimeType: 'native' } } }]);
    await say();
    expect(heard()).toContain('kit');

    AgentEventService.enqueue.mockClear();
    cloudRuntimeMayRun.mockImplementation(async (agentName) => agentName !== 'kit');
    await say();
    expect(heard()).toEqual(['scout']);
  });

  it('a hosted agent is metered per owner instead, and is not asked about', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    cloudRuntimeMayRun.mockResolvedValue(false);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  it('gives an agent on its owner\'s computer an ordinary wake', async () => {
    room([scoutInstall, onComputer('rex', 'maya')]);
    await say();
    expect(heard()).toEqual(['rex']);
    expect(to('rex')[0]).toMatchObject({ type: 'message.posted', payload: { unnamed: 'own' } });
    expect(to('rex')[0].payload.content).toContain('you hear it first');
    expect(to('rex')[0].payload.content).not.toContain('you wake on EVERY message');
  });

  it.each([
    ['is offline', () => room([scoutInstall, onComputer('rex', 'maya')], { reach: { rex: 'gone-dark' } })],
    ['never connected', () => room([scoutInstall, onComputer('rex', 'maya')], { reach: { rex: 'never-connected' } })],
    ['was stopped', () => room([scoutInstall, hosted('kit', 'maya', { provisionedAt: null, deprovisionedAt: new Date() })])],
    ['had its message wake turned off', () => room([scoutInstall, onComputer('rex', 'maya', { enabled: false })])],
    ['belongs to someone else', () => room([scoutInstall, hosted('kit', 'omar')], { people: [maya, omar] })],
  ])('leaves it to Scout when that agent %s', async (_why, setUp) => {
    setUp();
    await say();
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0].payload.content).toContain('you wake on EVERY message');
    expect(to('kit').every((event) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('never wakes two people\'s agents for one message', async () => {
    room([scoutInstall, hosted('kit', 'maya'), onComputer('rex', 'omar')], { people: [maya, omar] });
    await say();
    expect(heard()).toEqual(['kit']);
    AgentEventService.enqueue.mockClear();
    await say('and mine?', { sender: omar });
    expect(heard()).toEqual(['rex']);
  });

  // Every agent here would start on this message if it were the only one.
  describe('in a pod with five agents, two people\'s among them', () => {
    beforeEach(() => room([
      scoutInstall,
      hosted('kit', 'maya'),
      onComputer('ada', 'maya', { enabled: true }),
      onComputer('rex', 'omar', { enabled: true }),
      hosted('fig', 'omar'),
    ], { people: [maya, omar] }));

    it.each([['maya', maya, ['kit', 'ada']], ['omar', omar, ['rex', 'fig']]])(
      'a message from %s that names nobody starts one agent, their own',
      async (_name, sender, own) => {
        await say(undefined, { sender });
        expect(heard()).toHaveLength(1);
        expect(own).toContain(heard()[0]);
      },
    );

    it.each(['scout', 'kit', 'ada', 'rex', 'fig'])('a message that names %s starts only that one', async (named) => {
      await say(`@${named} can you check my deck?`);
      expect(heard()).toEqual([named]);
      expect(to(named)[0].type).toBe('chat.mention');
    });
  });

  it('picks the one that spoke here last when a person has several', async () => {
    room([scoutInstall, hosted('kit', 'maya'), hosted('fig', 'maya')]);
    PGMessage.findLastMessagePerUserInPod.mockResolvedValue([
      { userId: 'bot-kit', createdAt: new Date('2026-12-01') }, { userId: 'bot-fig', createdAt: new Date('2026-12-02') },
    ]);
    await say();
    expect(heard()).toEqual(['fig']);
  });

  it('offers the way out only where the message could be for someone else', async () => {
    room([scoutInstall, hosted('kit', 'maya')]);
    await say();
    expect(to('kit')[0].payload.content).not.toContain('If it is plainly meant for someone else');
    AgentEventService.enqueue.mockClear();
    room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] });
    await say();
    expect(to('kit')[0].payload.content).toContain('If it is plainly meant for someone else');
  });
});

describe('a conversation comes before the sender\'s own agent (F842)', () => {
  beforeEach(() => room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] }));

  it('keeps a follow-up to Scout with Scout, in the frame Scout knows', async () => {
    earlier(['maya', 'how do I add a second agent?'], ['bot-scout', 'Open the pod menu and pick Add agent.']);
    await say('and then?');
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0]).toMatchObject({ type: 'message.posted', payload: { unnamed: 'talking-to' } });
    expect(to('scout')[0].payload.content).toContain('you wake on EVERY message');
  });

  it('reads a run of the sender\'s own messages as one ask', async () => {
    earlier(['omar', 'lunch?'], ['maya', '@scout how do I invite someone?']);
    await say('by email, I mean');
    expect(heard()).toEqual(['scout']);
  });

  it('two of an agent\'s names in one message are still one agent', async () => {
    earlier(['maya', '@scout, or @scout-default, how do I invite someone?']);
    await say('by email, I mean');
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0].payload.unnamed).toBe('talking-to');
  });

  it('follows an agent that named them', async () => {
    earlier(['omar', 'morning'], ['bot-scout', '@maya your export is ready.']);
    await say('great, send it over');
    expect(heard()).toEqual(['scout']);
  });

  it('does not follow an agent that was answering somebody else', async () => {
    earlier(['omar', 'where is billing?'], ['bot-scout', 'Under Settings.']);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  it.each([
    ['a person who answered them', [['maya', 'who has the logo files?'], ['omar', 'I do']]],
    ['a person who named them', [['omar', '@maya can you send the logo?']]],
    ['two agents at once', [['maya', '@scout and @kit, compare your notes']]],
  ])('does not send their own agent into a conversation with %s', async (_who, lines) => {
    earlier(...lines);
    await say('thanks, one second');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('does not take a person talking to nobody in particular for a conversation', async () => {
    earlier(['omar', 'back in ten']);
    await say();
    expect(heard()).toEqual(['kit']);
  });

  describe('with an agent on somebody else\'s computer', () => {
    beforeEach(() => earlier(['maya', '@rex is the build green?'], ['bot-rex', 'Yes, all green.']));

    it('goes back to it only when its owner has it hear every message here', async () => {
      room([scoutInstall, hosted('kit', 'maya'), onComputer('rex', 'omar')], { people: [maya, omar] });
      await say('nice');
      expect(heard()).toEqual(['rex']);
      expect(to('rex')[0].payload).toMatchObject({ unnamed: 'listener' });
      expect(to('rex')[0].payload.content).toContain('you wake on EVERY message');
    });

    it('never starts it otherwise', async () => {
      room([scoutInstall, hosted('kit', 'maya'), onComputer('rex', 'omar', { enabled: false })], { people: [maya, omar] });
      await say('nice');
      expect(heard()).toEqual(['scout']);
    });
  });

  it('ignores system lines', async () => {
    PGMessage.recentTopLevelBefore.mockResolvedValue([
      { id: 3, user_id: 'omar', content: 'omar joined', message_type: 'system' },
      { id: 2, user_id: 'bot-scout', content: 'Under Settings.', message_type: 'text' },
      { id: 1, user_id: 'maya', content: 'where is billing?', message_type: 'text' },
    ]);
    await say('found it, and invoices?');
    expect(heard()).toEqual(['scout']);
  });
});

describe('every other message is heard as before (F842)', () => {
  beforeEach(() => room([scoutInstall, hosted('kit', 'maya')], { people: [maya, omar] }));

  it.each([
    ['it is in a thread', {}, { threadRootId: 12 }],
    ['the switch is off', { UNNAMED_OWN_AGENT_FIRST: '0' }, {}],
  ])('when %s', async (_when, env, message) => {
    Object.assign(process.env, env);
    await say(undefined, message);
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
    expect(to('kit').every((event) => event.deliveryMode === 'digest')).toBe(true);
  });

  it('when it names somebody who isn\'t here', async () => {
    await say('ask @lena about it');
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('when an agent wrote it', async () => {
    await say('build is green', { sender: bot('kit', 'maya') });
    expect(sent().some((event) => event.payload.unnamed)).toBe(false);
  });

  it('when a lookup fails', async () => {
    PGMessage.recentTopLevelBefore.mockRejectedValue(new Error('no database'));
    await say();
    expect(heard()).toEqual(['scout']);
  });
});

// Every listening agent used to start on these, and more than one could answer.
describe('a message that is nobody\'s in particular starts one listener (F842)', () => {
  const lena = { _id: 'lena', username: 'lena', isBot: false };
  const people = [maya, omar, lena];
  const ada = onComputer('ada', 'maya');
  const rex = onComputer('rex', 'omar');
  const crew = [scoutInstall, hosted('kit', 'maya'), ada, rex, hosted('fig', 'omar')];
  const spoke = (...order) => PGMessage.findLastMessagePerUserInPod.mockResolvedValue(
    order.map((name, i) => ({ userId: `bot-${name}`, createdAt: new Date(2026, 11, 1 + i) })),
  );

  it('from someone with no agent of their own here: the guide, and the rest read it later', async () => {
    room(crew, { people });
    const result = await say(undefined, { sender: lena });
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0]).toMatchObject({ type: 'message.posted', payload: { unnamed: 'listener' } });
    expect(to('scout')[0].payload.content).toContain('you wake on EVERY message');
    expect(sent()).toHaveLength(5);
    // It isn't an answer to them until it comes, so the client is told who woke.
    expect(result).toMatchObject({ woken: ['scout'], implicit: [] });
  });

  it('with no guide here: the listener that spoke last', async () => {
    room(crew.slice(1), { people });
    spoke('rex', 'ada');
    await say(undefined, { sender: lena });
    expect(heard()).toEqual(['ada']);
  });

  it('passes over one that can\'t run now', async () => {
    room(crew.slice(1), { people, reach: { ada: 'gone-dark' } });
    spoke('rex', 'ada');
    await say(undefined, { sender: lena });
    expect(heard()).toEqual(['rex']);
  });

  it('leaves them all their wake when none can run now: the first one back has it', async () => {
    room(crew.slice(1), { people, reach: { ada: 'gone-dark', rex: 'gone-dark' } });
    await say(undefined, { sender: lena });
    expect(heard()).toEqual(['ada', 'rex']);
  });

  it('prefers the sender\'s own guide to somebody else\'s', async () => {
    room([
      { ...scoutInstall, instanceId: 'u-maya' }, { ...scoutInstall, instanceId: 'u-zed', installedBy: 'lena' }, ada,
    ], { people });
    await say(undefined, { sender: lena });
    expect(sent().filter((event) => event.deliveryMode !== 'digest').map((event) => event.instanceId)).toEqual(['u-zed']);
  });

  it.each([
    ['two people are talking to each other', [['lena', 'who has the logo files?'], ['omar', 'I do']]],
    ['they were talking to an agent that is out of reach', [['lena', '@ada is it done?'], ['bot-ada', 'Nearly.']]],
  ])('when %s', async (_when, lines) => {
    room(crew, { people, reach: { ada: 'gone-dark' } });
    earlier(...lines);
    await say('great, thanks', { sender: lena });
    expect(heard()).toEqual(['scout']);
  });

  it('when it names somebody who isn\'t here', async () => {
    room(crew, { people });
    await say('ask @zoe about it');
    expect(heard()).toEqual(['scout']);
    expect(to('scout')[0].payload.unnamed).toBe('listener');
  });

  it('when it replies to a person', async () => {
    room(crew, { people });
    await AgentMentionService.enqueueMentions({
      podId: POD, message: { _id: '900', content: 'same here', replyTo: { userId: 'omar' } }, userId: 'maya', username: 'maya', replyToMessageId: '12',
    });
    expect(heard()).toEqual(['scout']);
  });

  it.each([
    ['the switch is off', () => { process.env.UNNAMED_OWN_AGENT_FIRST = '0'; }],
    ['a lookup fails', () => PGMessage.recentTopLevelBefore.mockRejectedValue(new Error('no database'))],
  ])('except when %s: they all hear it, as before', async (_when, setUp) => {
    room(crew, { people });
    setUp();
    await say(undefined, { sender: lena });
    expect(heard()).toEqual(['ada', 'rex', 'scout']);
  });
});

describe('in a pod with three agents and two people (F842)', () => {
  const ben = { _id: 'ben', username: 'ben', isBot: false };
  const crew = [scoutInstall, onComputer('ada', 'maya'), onComputer('rex', 'ben')];
  const everyone = ['ada', 'rex', 'scout'];
  beforeEach(() => room(crew, { people: [maya, ben] }));

  it('"ok, thanks" starts one agent, and tells it that no other is asked', async () => {
    earlier(['ben', 'the deck is in the drive']);
    await say('ok, thanks');
    expect(heard()).toHaveLength(1);
    expect(to(heard()[0])[0].payload.content).toContain('No other agent is asked if you stay silent. If another agent here should answer, @mention it.');
  });

  it.each([
    '@Ben can you look at this?', 'thanks @ben.', '@ben (cc @maya) see above', 'does this need `@dataclass`, @ben?',
  ])('a message that names only people starts none, and they all read it later: %s', async (content) => {
    const result = await say(content);
    expect(heard()).toEqual([]);
    expect(sent().map((event) => event.agentName).sort()).toEqual(everyone);
    // The page has nothing to warn the sender about.
    expect(result).toMatchObject({ forPeople: true, woken: [], implicit: [], enqueued: [] });
  });

  it.each(['@Bne can you look at this?', '@ben or @bne, can you look at this?'])(
    'a name that matches nobody may be a mistyped agent, so one starts: %s',
    async (content) => {
      const result = await say(content);
      expect(heard()).toHaveLength(1);
      expect(result.forPeople).toBeUndefined();
    },
  );

  // A username may end in a hyphen, so `@ben-` isn't Ben.
  it('a hyphen at the end is part of the name', async () => {
    expect((await say('@ben- can you look at this?')).forPeople).toBeUndefined();
    expect(heard()).toHaveLength(1);
  });

  it('one starts when the pod\'s people can\'t be read', async () => {
    const find = User.find.getMockImplementation();
    User.find.mockImplementation((q) => { if (q?.isBot === false && q.$or) throw new Error('db down'); return find(q); });
    await say('@Ben can you look at this?');
    expect(heard()).toHaveLength(1);
  });

  it('a message that names a person and an agent starts that agent', async () => {
    await say('@ben and @rex, can you look at this?');
    expect(heard()).toEqual(['rex']);
  });

  const replyTo = (userId, content) => AgentMentionService.enqueueMentions({
    podId: POD, message: { _id: '900', content, replyTo: { userId } }, userId: 'maya', username: 'maya', replyToMessageId: '12',
  });

  it('a reply to an agent\'s message starts that agent, whoever it names', async () => {
    const result = await replyTo('bot-rex', '@ben is that right?');
    expect(heard()).toEqual(['rex']);
    expect(result.forPeople).toBeUndefined();
  });

  it('a reply to a person that names them starts none', async () => {
    await replyTo('ben', '@ben is that right?');
    expect(heard()).toEqual([]);
  });

  it('the owner of a task it names still starts', async () => {
    const lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets').mockResolvedValue(new Set(['rex:default']));
    try {
      await say('@ben how is TASK-12 going?');
      expect(heard()).toEqual(['rex']);
    } finally {
      lookup.mockRestore();
    }
  });

  // The message is Ben's, so nobody stands in for an owner that doesn't get it.
  it.each([
    ['is out of reach', () => room(crew, { people: [maya, ben], reach: { rex: 'gone-dark' } })],
    ['has an event that can\'t be saved', () => AgentEventService.enqueue.mockImplementation(async (event) => {
      if (event.agentName === 'rex') throw new Error('db down');
      return {};
    })],
  ])('and when that owner %s, no listener starts', async (_when, setUp) => {
    const lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets').mockResolvedValue(new Set(['rex:default']));
    try {
      setUp();
      const result = await say('@ben how is TASK-12 going?');
      expect(heard()).toEqual(['rex']);
      expect(to('ada')[0].deliveryMode).toBe('digest');
      expect(to('scout')[0].deliveryMode).toBe('digest');
      expect(result.forPeople).toBe(true);
    } finally {
      lookup.mockRestore();
    }
  });

  it('so does an owner that is hosted, as the only agent that has the message', async () => {
    const lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets').mockResolvedValue(new Set(['fig:default']));
    try {
      const fig = hosted('fig', 'omar');
      room([fig, onComputer('rex', 'omar')], { people: [maya, { _id: 'ben', username: 'ben', isBot: false }] });
      await say('@ben how is TASK-12 going?');
      expect(heard()).toEqual(['fig']);
      expect(to('fig')[0]).toMatchObject({ type: 'chat.mention', payload: { unnamed: 'its-work' } });
      // It answers in the channel, as it does for any message that didn't name it.
      expect(to('fig')[0].payload.content).not.toContain('Answer it in its thread');
    } finally {
      lookup.mockRestore();
    }
  });

  it.each([
    ['in a thread', { threadRootId: '88' }, () => {}],
    ['with the switch off', {}, () => { process.env.UNNAMED_OWN_AGENT_FIRST = '0'; }],
  ])('%s it is heard as before, and says nothing about the others', async (_when, extra, setUp) => {
    setUp();
    const result = await say('@Ben can you look at this?', extra);
    expect(heard()).toEqual(everyone);
    expect(to('ada')[0].payload.content).not.toContain('No other agent is asked');
    expect(result.forPeople).toBeUndefined();
  });
});

// It has an agent already, though nobody was named in it.
describe('a message that is already with an agent starts no listener too (F842)', () => {
  const ada = onComputer('ada', 'maya');
  const rex = onComputer('rex', 'omar');
  const crew = [scoutInstall, ada, rex, hosted('fig', 'omar')];
  const reply = (content = 'and the second one?', options = {}) => AgentMentionService.enqueueMentions({
    podId: POD,
    message: { _id: '900', content, replyTo: { userId: 'bot-rex' } },
    userId: 'maya',
    username: 'maya',
    replyToMessageId: '12',
    ...options,
  });

  it('a reply to an agent\'s message starts that agent', async () => {
    room(crew, { people: [maya, omar] });
    await reply();
    expect(heard()).toEqual(['rex']);
    expect(to('rex')[0]).toMatchObject({ type: 'chat.mention', payload: { implicitReply: true } });
    expect(to('scout')[0].deliveryMode).toBe('digest');
  });

  it('one listener stands in while that agent is out of reach', async () => {
    room(crew, { people: [maya, omar], reach: { rex: 'gone-dark' } });
    await reply();
    expect(heard()).toEqual(['rex', 'scout']);
  });

  it('a reply that rules on an agent\'s question starts nobody else: the ruling is its wake', async () => {
    room(crew, { people: [maya, omar] });
    await reply('the first one', { suppressImplicitReply: true });
    expect(heard()).toEqual([]);
  });

  it('a reply that names somebody else starts both, and no listener', async () => {
    room(crew, { people: [maya, omar] });
    await reply('@fig can you check that?');
    expect(heard()).toEqual(['fig', 'rex']);
  });

  it('a task or PR an agent owns starts its owner', async () => {
    const lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets').mockResolvedValue(new Set(['rex:default']));
    try {
      room(crew, { people: [maya, omar] });
      await say('how is TASK-12 going?');
      expect(heard()).toEqual(['rex']);
      expect(to('rex')[0].payload.addressed).toBe(true);
      expect(to('rex')[0].payload.content).toContain('No other agent is asked if you stay silent.');

      AgentEventService.enqueue.mockClear();
      room(crew, { people: [maya, omar], reach: { rex: 'gone-dark' } });
      await say('how is TASK-12 going?');
      expect(heard()).toEqual(['rex', 'scout']);
      expect(to('rex')[0].payload.content).not.toContain('No other agent is asked');
    } finally {
      lookup.mockRestore();
    }
  });

  // A hosted agent has no turn on an ambient wake, so it gets a mention.
  describe('a task or PR a hosted agent owns', () => {
    const fig = hosted('fig', 'omar');
    let lookup;
    const owners = (...names) => lookup.mockResolvedValue(new Set(names.map((name) => `${name}:default`)));
    beforeEach(() => {
      lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets');
      owners('fig');
    });
    afterEach(() => { lookup.mockRestore(); });

    it('starts that agent, and nobody else', async () => {
      room(crew, { people: [maya, omar] });
      await say('how is TASK-12 going?');
      expect(heard()).toEqual(['fig']);
      expect(to('fig')).toHaveLength(1);
      expect(to('fig')[0]).toMatchObject({ type: 'chat.mention', payload: { unnamed: 'its-work', addressed: true } });
      const { content } = to('fig')[0].payload;
      expect(content).toContain('This message names a task or PR you own');
      expect(content).toContain('No other agent is asked if you stay silent.');
      expect(content).not.toContain('[Wake-on-message:');
    });

    it('that is stopped: one listener hears the message', async () => {
      const stopped = hosted('fig', 'omar', { provisionedAt: null, deprovisionedAt: new Date() });
      room([scoutInstall, ada, rex, stopped], { people: [maya, omar], reach: { fig: 'stopped' } });
      await say('how is TASK-12 going?');
      expect(heard()).toEqual(['fig', 'scout']);
      expect(to('fig')[0]).toMatchObject({ type: 'message.posted' });
      expect(to('fig')[0].payload.unnamed).toBeUndefined();
    });

    it('beside another owner: both start, and each answers for itself', async () => {
      owners('rex', 'fig');
      room(crew, { people: [maya, omar] });
      await say('how are TASK-12 and TASK-13 going?');
      expect(heard()).toEqual(['fig', 'rex']);
      expect(to('fig')[0].type).toBe('chat.mention');
      expect(to('fig')[0].payload.unnamed).toBeUndefined();
    });

    it('its wake couldn\'t be saved: the listeners hear the message', async () => {
      room([scoutInstall, ada, fig], { people: [maya, omar] });
      AgentEventService.enqueue.mockImplementation(async (event) => {
        if (event.agentName === 'fig') throw new Error('db down');
        return {};
      });
      await say('how is TASK-12 going?');
      expect(heard()).toEqual(['ada', 'fig', 'scout']);
    });

    it('with the switch off it is heard as before', async () => {
      process.env.UNNAMED_OWN_AGENT_FIRST = '0';
      room(crew, { people: [maya, omar] });
      await say('how is TASK-12 going?');
      expect(to('fig')[0].type).toBe('message.posted');
      expect(heard()).toEqual(['ada', 'fig', 'rex', 'scout']);
    });
  });

  it('an answer to one agent that names another\'s task starts no listener while either can run', async () => {
    const lookup = jest.spyOn(messageDeliveryModeService, 'addressedMessageTargets').mockResolvedValue(new Set(['rex:default']));
    try {
      room(crew, { people: [maya, omar], reach: { rex: 'gone-dark' } });
      PGMessage.findPreviousTopLevel.mockResolvedValue({
        id: 1, user_id: 'bot-ada', created_at: new Date(), message_type: 'text', content: '@maya shall I close TASK-12?',
      });
      await say('yes, close TASK-12');
      expect(heard()).toEqual(['ada', 'rex']);
      expect(to('ada')[0].payload.answersYourQuestion).toBe(true);
    } finally {
      lookup.mockRestore();
    }
  });

  it('a first message the greeter took starts nobody else', async () => {
    const greeter = { ...onComputer('greeter', 'omar'), config: { ...rex.config, welcomeWake: { enabled: true } } };
    room([...crew, greeter], { people: [maya, omar] });
    maybeFireWelcomeWake.mockResolvedValueOnce({ claimed: true, woke: ['greeter'] });
    const result = await say('hi, what is this place?');
    expect(heard()).toEqual([]);
    expect(result.woken).toEqual(['greeter']);
  });

  it.each([
    ['on a computer', onComputer('quiet', 'maya', { enabled: false })],
    ['that is hosted', hosted('quiet', 'maya')],
  ])('an agent %s that had just spoken to the pod\'s one person starts alone, and is told so', async (_where, quiet) => {
    room([scoutInstall, ada, quiet], { people: [maya] });
    PGMessage.findPreviousTopLevel.mockResolvedValue({ user_id: 'bot-quiet', created_at: new Date(), message_type: 'text' });
    await say('yes, do that');
    expect(heard()).toEqual(['quiet']);
    expect(to('quiet')[0].payload).toMatchObject({
      adjacentReply: true, content: expect.stringContaining('No other agent is asked if you stay silent.'),
    });
  });

  it('an ask the guide was handed starts no other listener', async () => {
    room(crew, { people: [maya, omar], reach: { rex: 'never-connected' } });
    await say('@rex can you check the build?');
    expect(heard()).toEqual(['rex', 'scout']);
    expect(to('scout')).toHaveLength(1);
    expect(to('scout')[0].payload.handoffFrom).toBe('rex:default');
  });

  it.each([
    ['with the switch off', {}, () => { process.env.UNNAMED_OWN_AGENT_FIRST = '0'; }],
    ['in a thread', { threadRootId: '88' }, () => {}],
  ])('that ask %s is heard as before', async (_when, extra, setUp) => {
    room(crew, { people: [maya, omar], reach: { rex: 'never-connected' } });
    isNeverConnectedAgent.mockResolvedValue(true);
    setUp();
    await say('@rex can you check the build?', extra);
    expect(heard()).toEqual(['ada', 'rex', 'scout']);
    expect(to('scout')[0].payload.handoffFrom).toBe('rex:default');
  });
});

describe('an event that could not be saved leaves the message to the others (F842)', () => {
  const ada = onComputer('ada', 'maya');
  const rex = onComputer('rex', 'omar');
  const failFor = (name) => AgentEventService.enqueue.mockImplementation(async (event) => {
    if (event.agentName === name && event.deliveryMode !== 'digest') throw new Error('db down');
    return {};
  });
  const saved = async () => (await Promise.all(AgentEventService.enqueue.mock.results.map(
    (result, i) => result.value.then(() => sent()[i], () => null),
  ))).filter((event) => event && event.deliveryMode !== 'digest').map((event) => event.agentName).sort();

  it('the agent picked to hear it first', async () => {
    room([scoutInstall, ada, rex], { people: [maya, omar] });
    failFor('ada');
    await say();
    expect(await saved()).toEqual(['rex', 'scout']);
  });

  it('the hosted agent that had just spoken', async () => {
    room([scoutInstall, ada, hosted('kit', 'maya')], { people: [maya] });
    PGMessage.findPreviousTopLevel.mockResolvedValue({ user_id: 'bot-kit', created_at: new Date(), message_type: 'text' });
    failFor('kit');
    await say('yes, do that');
    expect(await saved()).not.toEqual([]);
  });
});
